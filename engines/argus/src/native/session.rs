use super::{
    connections,
    performance::OverviewSampler,
    processes::{ExecutableKeys, ProcessSampler},
    programs::ProgramCache,
};
use crate::{
    commands::{MonitorControl, MonitorSelection, ProgramTarget, parse_monitor_control},
    history::now_millis,
    protocol::{Failure, MAX_LINE, checked_encode, read_optional_line},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{self, BufRead, Write},
    sync::{Arc, Condvar, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

const INTERVAL: Duration = Duration::from_secs(1);
const MAX_PAGES: usize = 1_024;
const MAX_PROGRAM_REPLIES: usize = 3;

struct ProgramJob {
    request_id: String,
    targets: Vec<ProgramTarget>,
}

#[derive(Debug, PartialEq)]
enum Work {
    Sample(MonitorSelection),
    ProgramFrames(Vec<Vec<u8>>),
}

struct ControlState {
    selection: MonitorSelection,
    end: Option<Result<(), Failure>>,
    replies: VecDeque<Vec<Vec<u8>>>,
}

struct Control {
    state: Mutex<ControlState>,
    changed: Condvar,
    jobs: Option<mpsc::SyncSender<ProgramJob>>,
}

impl Control {
    fn new(selection: MonitorSelection, jobs: Option<mpsc::SyncSender<ProgramJob>>) -> Self {
        Self {
            state: Mutex::new(ControlState {
                selection,
                end: None,
                replies: VecDeque::new(),
            }),
            changed: Condvar::new(),
            jobs,
        }
    }

    fn read(&self, reader: &mut impl BufRead) {
        let outcome = self.read_selection(reader);
        if let Ok(mut state) = self.state.lock() {
            state.end = Some(outcome);
            self.changed.notify_one();
        }
    }

    fn read_selection(&self, reader: &mut impl BufRead) -> Result<(), Failure> {
        while let Some(line) = read_optional_line(reader).map_err(|_| Failure::InvalidInput)? {
            match parse_monitor_control(&line)? {
                MonitorControl::Select {
                    processes,
                    pid,
                    connections,
                } => {
                    // 只保留最近一次选择。切换标签不会重置下一次采样的时间。
                    self.state
                        .lock()
                        .map_err(|_| Failure::WindowsUnavailable)?
                        .selection = MonitorSelection {
                        processes,
                        pid,
                        connections,
                    };
                }
                MonitorControl::Programs {
                    request_id,
                    targets,
                } => {
                    if let Some(jobs) = &self.jobs {
                        // 程序文件读取有单独的有界队列，控制输入和采样不等待磁盘。
                        let _ = jobs.try_send(ProgramJob {
                            request_id,
                            targets,
                        });
                    }
                }
            }
        }
        Ok(())
    }

    fn publish(&self, frames: Vec<Vec<u8>>) {
        if let Ok(mut state) = self.state.lock()
            && state.end.is_none()
            && state.replies.len() < MAX_PROGRAM_REPLIES
        {
            state.replies.push_back(frames);
            self.changed.notify_one();
        }
    }

    fn wait(&self, next: Instant) -> Result<Option<Work>, Failure> {
        let mut state = self.state.lock().map_err(|_| Failure::WindowsUnavailable)?;
        loop {
            if let Some(outcome) = state.end {
                return outcome.map(|()| None);
            }
            let delay = next.saturating_duration_since(Instant::now());
            if delay.is_zero() {
                return Ok(Some(Work::Sample(state.selection)));
            }
            if let Some(frames) = state.replies.pop_front() {
                return Ok(Some(Work::ProgramFrames(frames)));
            }
            (state, _) = self
                .changed
                .wait_timeout(state, delay)
                .map_err(|_| Failure::WindowsUnavailable)?;
        }
    }
}

struct Snapshot<Row> {
    sampled_at: i64,
    overview: Value,
    selected: Option<Value>,
    rows: Vec<Row>,
    connections: Vec<Value>,
}

pub fn monitor_session(
    selection: MonitorSelection,
    output: &mut impl Write,
) -> Result<(), Failure> {
    let (jobs, program_requests) = mpsc::sync_channel(2);
    let control = Arc::new(Control::new(selection, Some(jobs)));
    let replies = Arc::downgrade(&control);
    thread::Builder::new()
        .name("程序图标读取".into())
        .spawn(move || {
            let mut cache = ProgramCache::default();
            while let Ok(ProgramJob {
                request_id,
                targets,
            }) = program_requests.recv()
            {
                let items = cache.read(targets);
                let Some(control) = replies.upgrade() else {
                    break;
                };
                if let Ok(frames) = program_frames(&request_id, items) {
                    control.publish(frames);
                }
            }
        })
        .map_err(|_| Failure::WindowsUnavailable)?;
    let input = Arc::clone(&control);
    thread::Builder::new()
        .name("实时监控控制".into())
        .spawn(move || input.read(&mut io::stdin().lock()))
        .map_err(|_| Failure::WindowsUnavailable)?;

    // 初始化计数器后再定首个时点，首轮与次轮采样也相隔完整一秒。
    let mut overview = OverviewSampler::new();
    let mut processes: Option<ProcessSampler> = None;
    let mut program_keys = ExecutableKeys::default();
    stream(&control, output, move |selection| {
        let sampled_at = now_millis()?;
        let overview = overview.sample(sampled_at)?;
        let (rows, selected) = if selection.processes || selection.pid.is_some() {
            let sampler = processes.get_or_insert_with(ProcessSampler::new);
            let measured = sampler.sample(selection.processes, selection.pid, &mut program_keys)?;
            (measured.rows, measured.detail)
        } else {
            if let Some(sampler) = &mut processes {
                sampler.pause();
            }
            (Vec::new(), None)
        };
        let connections = if selection.connections {
            connections::snapshot(&mut program_keys)?
        } else {
            Vec::new()
        };
        Ok(Snapshot {
            sampled_at,
            overview,
            selected,
            rows,
            connections,
        })
    })
}

fn stream<Row: Serialize>(
    control: &Control,
    output: &mut impl Write,
    mut sample: impl FnMut(MonitorSelection) -> Result<Snapshot<Row>, Failure>,
) -> Result<(), Failure> {
    let mut sequence = 0;
    let mut next = Instant::now();
    while let Some(work) = control.wait(next)? {
        let selection = match work {
            Work::Sample(selection) => selection,
            Work::ProgramFrames(frames) => {
                write_frames(output, &frames)?;
                continue;
            }
        };
        let snapshot = sample(selection)?;
        write_round(output, sequence, selection, snapshot)?;
        sequence += 1;
        next += INTERVAL;
        let now = Instant::now();
        if now > next {
            let late = now.duration_since(next);
            // 丢掉跨过的时点，恢复后回到原来的 1 秒节奏。
            next += Duration::from_secs(late.as_secs() + 1);
        }
    }
    Ok(())
}

fn write_round<Row: Serialize>(
    output: &mut impl Write,
    sequence: u64,
    selection: MonitorSelection,
    snapshot: Snapshot<Row>,
) -> Result<(), Failure> {
    let processes = row_pages("processes", sequence, snapshot.rows)?;
    let connections = row_pages("connections", sequence, snapshot.connections)?;
    let mut header = checked_encode(&json!({
        "type": "sample", "seq": sequence, "sampledAt": snapshot.sampled_at,
        "overview": snapshot.overview, "processesRequested": selection.processes,
        "pid": selection.pid, "process": snapshot.selected, "processPages": processes.len(),
        "connectionsRequested": selection.connections, "connectionPages": connections.len(),
    }))?;
    header.push(b'\n');
    let mut frames = Vec::with_capacity(1 + processes.len() + connections.len());
    frames.push(header);
    frames.extend(processes);
    frames.extend(connections);
    write_frames(output, &frames)
}

fn write_frames(output: &mut impl Write, frames: &[Vec<u8>]) -> Result<(), Failure> {
    for frame in frames {
        output
            .write_all(frame)
            .map_err(|_| Failure::WindowsUnavailable)?;
    }
    output.flush().map_err(|_| Failure::WindowsUnavailable)
}

fn row_pages<Row: Serialize>(
    kind: &str,
    sequence: u64,
    rows: Vec<Row>,
) -> Result<Vec<Vec<u8>>, Failure> {
    const END: &[u8] = b"]}\n";
    let prefix = |index| {
        format!(r#"{{"type":"{kind}","seq":{sequence},"index":{index},"rows":["#).into_bytes()
    };
    let mut pages = Vec::new();
    let mut page = prefix(0);
    let mut started = false;
    let mut encoded = Vec::new();
    for row in rows {
        encoded.clear();
        serde_json::to_writer(&mut encoded, &row).map_err(|_| Failure::WindowsUnavailable)?;
        if started && page.len() + 1 + encoded.len() + END.len() >= MAX_LINE {
            if pages.len() + 1 == MAX_PAGES {
                return Err(Failure::WindowsTooLarge);
            }
            page.extend_from_slice(END);
            pages.push(page);
            page = prefix(pages.len());
            started = false;
        }
        if page.len() + usize::from(started) + encoded.len() + END.len() >= MAX_LINE {
            return Err(Failure::WindowsTooLarge);
        }
        if started {
            page.push(b',');
        }
        page.extend_from_slice(&encoded);
        started = true;
    }
    if started {
        page.extend_from_slice(END);
        pages.push(page);
    }
    Ok(pages)
}

fn program_frames<Item: Serialize>(
    request_id: &str,
    items: Vec<Item>,
) -> Result<Vec<Vec<u8>>, Failure> {
    let encode = |index, last, items: &[Item]| {
        let mut frame = checked_encode(&json!({
            "type":"programs", "requestId":request_id, "index":index, "last":last, "items":items,
        }))?;
        frame.push(b'\n');
        Ok::<_, Failure>(frame)
    };
    let mut frames = Vec::new();
    let mut start = 0;
    for end in 1..=items.len() {
        // false 比 true 多一个字节，确保所有分片都满足输出上限。
        if encode(frames.len(), false, &items[start..end]).is_err() {
            if start == end - 1 {
                return Err(Failure::WindowsTooLarge);
            }
            frames.push(encode(frames.len(), false, &items[start..end - 1])?);
            start = end - 1;
        }
    }
    frames.push(encode(frames.len(), true, &items[start..])?);
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const SELECTED: MonitorSelection = MonitorSelection {
        processes: true,
        pid: Some(7),
        connections: false,
    };

    #[test]
    fn session_splits_utf8_rows_and_reuses_round_sequence() {
        let rows = (0..120)
            .map(|pid| json!({"pid":pid,"name":"中文程序".repeat(450)}))
            .collect();
        let mut bytes = Vec::new();
        write_round(
            &mut bytes,
            115,
            SELECTED,
            Snapshot {
                sampled_at: 1_760_000_000_000,
                overview: json!({"cpu":{"usagePercent":10}}),
                selected: Some(json!({"pid":7})),
                rows,
                connections: Vec::new(),
            },
        )
        .unwrap();
        let mut lines = bytes.split_inclusive(|byte| *byte == b'\n');
        let header: Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
        assert_eq!(header["seq"], 115);
        assert_eq!(header["process"]["pid"], 7);
        let pages = header["processPages"].as_u64().unwrap();
        assert!(pages > 1);
        assert_eq!(pages as usize, lines.clone().count());
        let ids = lines
            .enumerate()
            .flat_map(|(index, line)| {
                assert!(line.len() < MAX_LINE);
                let frame: Value = serde_json::from_slice(line).unwrap();
                assert_eq!(frame["type"], "processes");
                assert_eq!(frame["seq"], 115);
                assert_eq!(frame["index"], index);
                frame["rows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| row["pid"].as_u64().unwrap())
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        assert_eq!(ids, (0..120).collect::<Vec<_>>());
        assert_eq!(
            row_pages("processes", 0, vec!["x".repeat(MAX_LINE)]),
            Err(Failure::WindowsTooLarge)
        );
    }

    #[test]
    fn window_metadata_and_live_counters_fit_the_existing_process_chunks() {
        let rows = (0..12)
            .map(|pid| {
                let windows = (0..32)
                    .map(|number| json!({"id":number.to_string(), "title": "界".repeat(256)}))
                    .collect::<Vec<_>>();
                json!({
                    "pid": pid, "threadCount": 16, "handleCount": 223,
                    "ioBytesPerSecond": 19234.5, "diskReadKiBps": 4321.0,
                    "diskWriteKiBps": 543.0, "processType": "application",
                    "applicationPid": pid, "windows": windows,
                })
            })
            .collect();
        let pages = row_pages("processes", 45, rows).unwrap();
        assert!(pages.len() > 1);
        let mut pids = Vec::new();
        for (index, page) in pages.iter().enumerate() {
            assert!(page.len() < MAX_LINE);
            let frame: Value = serde_json::from_slice(page).unwrap();
            assert_eq!(frame["seq"], 45);
            assert_eq!(frame["index"], index);
            for row in frame["rows"].as_array().unwrap() {
                assert_eq!(row["windows"].as_array().unwrap().len(), 32);
                assert_eq!(row["threadCount"], 16);
                assert_eq!(row["handleCount"], 223);
                assert_eq!(row["ioBytesPerSecond"], 19234.5);
                assert_eq!(row["diskReadKiBps"], 4321.0);
                assert_eq!(row["diskWriteKiBps"], 543.0);
                pids.push(row["pid"].as_u64().unwrap());
            }
        }
        assert_eq!(pids, (0..12).collect::<Vec<_>>());
    }

    #[test]
    fn eof_stops_running_session_and_releases_its_sampler() {
        struct Sampler<'a>(&'a Cell<bool>);
        impl Sampler<'_> {
            fn is_live(&self) -> bool {
                !self.0.get()
            }
        }
        impl Drop for Sampler<'_> {
            fn drop(&mut self) {
                self.0.set(true);
            }
        }
        let control = Control::new(SELECTED, None);
        let freed = Cell::new(false);
        let resource = Sampler(&freed);
        let stopped = &control;
        let mut bytes = Vec::new();
        stream(&control, &mut bytes, move |selection| {
            assert_eq!(selection, SELECTED);
            assert!(resource.is_live());
            stopped.read(&mut &b""[..]);
            Ok(Snapshot {
                sampled_at: 10,
                overview: json!({}),
                selected: None,
                rows: Vec::<Value>::new(),
                connections: Vec::new(),
            })
        })
        .unwrap();
        assert_eq!(bytes.split_inclusive(|byte| *byte == b'\n').count(), 1);
        assert!(freed.get());
    }

    #[test]
    fn invalid_controls_end_the_session() {
        let control = Control::new(SELECTED, None);
        control.read(
            &mut &br#"{"type":"unexpected"}
"#[..],
        );
        assert_eq!(control.wait(Instant::now()), Err(Failure::InvalidInput));
    }

    #[test]
    fn connections_are_selected_explicitly_and_split_into_complete_rounds() {
        let control = Control::new(SELECTED, None);
        control
            .read_selection(
                &mut &br#"{"type":"select","processes":false,"pid":null,"connections":true}
"#[..],
            )
            .unwrap();
        let Some(Work::Sample(selection)) = control.wait(Instant::now()).unwrap() else {
            panic!("缺少采样");
        };
        assert!(selection.connections);
        assert!(!selection.processes);
        let mut bytes = Vec::new();
        write_round(
            &mut bytes,
            23,
            selection,
            Snapshot {
                sampled_at: 100,
                overview: json!({}),
                selected: None,
                rows: Vec::<Value>::new(),
                connections: (0..150)
                    .map(|i| json!({"localPort": i, "processName":"示例".repeat(500)}))
                    .collect(),
            },
        )
        .unwrap();
        let mut lines = bytes.split_inclusive(|byte| *byte == b'\n');
        let header: Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
        assert_eq!(header["connectionPages"], lines.clone().count());
        assert_eq!(header["connectionsRequested"], true);
        assert_eq!(header["processPages"], 0);
        let mut ports = Vec::new();
        for (index, line) in lines.enumerate() {
            assert!(line.len() < MAX_LINE);
            let frame: Value = serde_json::from_slice(line).unwrap();
            assert_eq!(frame["type"], "connections");
            assert_eq!(frame["seq"], 23);
            assert_eq!(frame["index"], index);
            ports.extend(
                frame["rows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| row["localPort"].as_u64().unwrap()),
            );
        }
        assert_eq!(ports, (0..150).collect::<Vec<_>>());
    }

    #[test]
    fn program_frames_are_ordered_bounded_and_do_not_preempt_due_samples() {
        let items = (0..12)
            .map(|pid| {
                json!({
                    "target":{"kind":"process","pid":pid,"startedAt":"2026-01-01T00:00:00Z"},
                    "description":"示".repeat(192),
                    "publisher":"例".repeat(192),
                    "png":"A".repeat(5_600),
                })
            })
            .collect::<Vec<_>>();
        let frames = program_frames("test-1", items).unwrap();
        assert!(frames.len() > 1);
        let control = Control::new(SELECTED, None);
        control.publish(frames);
        assert_eq!(
            control.wait(Instant::now()).unwrap(),
            Some(Work::Sample(SELECTED))
        );
        let Some(Work::ProgramFrames(frames)) = control.wait(Instant::now() + INTERVAL).unwrap()
        else {
            panic!("缺少图标分片");
        };
        let mut pids = Vec::new();
        for (index, line) in frames.iter().enumerate() {
            assert!(line.len() < MAX_LINE);
            let frame: Value = serde_json::from_slice(line).unwrap();
            assert_eq!(frame["requestId"], "test-1");
            assert_eq!(frame["type"], "programs");
            assert_eq!(frame["index"], index);
            assert_eq!(frame["last"], index + 1 == frames.len());
            pids.extend(
                frame["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| item["target"]["pid"].as_u64().unwrap()),
            );
        }
        assert_eq!(pids, (0..12).collect::<Vec<_>>());
    }
}
