use super::{performance::OverviewSampler, processes::ProcessSampler};
use crate::{
    commands::{MonitorSelection, parse_monitor_control},
    history::now_millis,
    protocol::{Failure, MAX_LINE, checked_encode, read_optional_line},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

const INTERVAL: Duration = Duration::from_secs(1);
const MAX_PROCESS_PAGES: usize = 1_024;

struct ControlState {
    selection: MonitorSelection,
    end: Option<Result<(), Failure>>,
}

struct Control {
    state: Mutex<ControlState>,
    changed: Condvar,
}

impl Control {
    fn new(selection: MonitorSelection) -> Self {
        Self {
            state: Mutex::new(ControlState {
                selection,
                end: None,
            }),
            changed: Condvar::new(),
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
            let selection = parse_monitor_control(&line)?;
            // 只保留最近一次选择。切换标签不会重置下一次采样的时间。
            self.state
                .lock()
                .map_err(|_| Failure::WindowsUnavailable)?
                .selection = selection;
        }
        Ok(())
    }

    fn wait(&self, next: Instant) -> Result<Option<MonitorSelection>, Failure> {
        let state = self.state.lock().map_err(|_| Failure::WindowsUnavailable)?;
        let delay = next.saturating_duration_since(Instant::now());
        let (state, _) = self
            .changed
            .wait_timeout_while(state, delay, |state| state.end.is_none())
            .map_err(|_| Failure::WindowsUnavailable)?;
        match state.end {
            Some(outcome) => outcome.map(|()| None),
            None => Ok(Some(state.selection)),
        }
    }
}

struct Snapshot<Row> {
    sampled_at: i64,
    overview: Value,
    selected: Option<Value>,
    rows: Vec<Row>,
}

pub fn monitor_session(
    selection: MonitorSelection,
    output: &mut impl Write,
) -> Result<(), Failure> {
    let control = Arc::new(Control::new(selection));
    let input = Arc::clone(&control);
    thread::Builder::new()
        .name("实时监控控制".into())
        .spawn(move || input.read(&mut io::stdin().lock()))
        .map_err(|_| Failure::WindowsUnavailable)?;

    // 初始化计数器后再定首个时点，首轮与次轮采样也相隔完整一秒。
    let mut overview = OverviewSampler::new();
    let mut processes: Option<ProcessSampler> = None;
    stream(&control, output, move |selection| {
        let sampled_at = now_millis()?;
        let overview = overview.sample(sampled_at)?;
        let (rows, selected) = if selection.processes || selection.pid.is_some() {
            let sampler = processes.get_or_insert_with(ProcessSampler::new);
            let measured = sampler.sample(selection.processes, selection.pid)?;
            (measured.rows, measured.detail)
        } else {
            if let Some(sampler) = &mut processes {
                sampler.pause();
            }
            (Vec::new(), None)
        };
        Ok(Snapshot {
            sampled_at,
            overview,
            selected,
            rows,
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
    while let Some(selection) = control.wait(next)? {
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
    let pages = process_pages(sequence, snapshot.rows)?;
    let mut header = checked_encode(&json!({
        "type": "sample", "seq": sequence, "sampledAt": snapshot.sampled_at,
        "overview": snapshot.overview, "processesRequested": selection.processes,
        "pid": selection.pid, "process": snapshot.selected, "processPages": pages.len(),
    }))?;
    header.push(b'\n');
    output
        .write_all(&header)
        .and_then(|()| {
            for page in pages {
                output.write_all(&page)?;
            }
            output.flush()
        })
        .map_err(|_| Failure::WindowsUnavailable)
}

fn process_pages<Row: Serialize>(sequence: u64, rows: Vec<Row>) -> Result<Vec<Vec<u8>>, Failure> {
    const END: &[u8] = b"]}\n";
    let prefix = |index| {
        format!(r#"{{"type":"processes","seq":{sequence},"index":{index},"rows":["#).into_bytes()
    };
    let mut pages = Vec::new();
    let mut page = prefix(0);
    let mut started = false;
    let mut encoded = Vec::new();
    for row in rows {
        encoded.clear();
        serde_json::to_writer(&mut encoded, &row).map_err(|_| Failure::WindowsUnavailable)?;
        if started && page.len() + 1 + encoded.len() + END.len() >= MAX_LINE {
            if pages.len() + 1 == MAX_PROCESS_PAGES {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const SELECTED: MonitorSelection = MonitorSelection {
        processes: true,
        pid: Some(7),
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
            process_pages(0, vec!["x".repeat(MAX_LINE)]),
            Err(Failure::WindowsTooLarge)
        );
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
        let control = Control::new(SELECTED);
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
            })
        })
        .unwrap();
        assert_eq!(bytes.split_inclusive(|byte| *byte == b'\n').count(), 1);
        assert!(freed.get());
    }

    #[test]
    fn invalid_controls_end_the_session() {
        let control = Control::new(SELECTED);
        control.read(
            &mut &br#"{"type":"unexpected"}
"#[..],
        );
        assert_eq!(control.wait(Instant::now()), Err(Failure::InvalidInput));
    }
}
