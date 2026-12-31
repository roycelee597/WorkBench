use argus_engine::disk_ipc::{Client, Counter, Snapshot, valid_instance, valid_sha256};
use std::{
    collections::HashMap,
    io,
    sync::mpsc::{self, Receiver, SyncSender, TryRecvError},
    thread,
    time::{Duration, Instant},
};

const RETRY: Duration = Duration::from_secs(3);
const FRESH: Duration = Duration::from_secs(2);
const MAX_SAMPLE_INTERVAL_MS: u64 = 3_500;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct DiskRate {
    pub read: Option<f64>,
    pub written: Option<f64>,
}

#[derive(Default)]
pub(super) struct DiskRates {
    observed: HashMap<u32, Option<(u64, DiskRate)>>,
}

impl DiskRates {
    pub(super) fn for_process(
        &self,
        pid: u32,
        creation: u64,
        previous_creation: Option<u64>,
    ) -> Option<DiskRate> {
        if pid == 0 || creation == 0 || previous_creation != Some(creation) {
            return None;
        }
        match self.observed.get(&pid) {
            Some(Some((identity, rate))) if *identity == creation => Some(*rate),
            Some(_) => None,
            // 同一进程经过两次本机核对，且有效 ETW 区间内没有它的磁盘事件。
            None => Some(DiskRate {
                read: Some(0.0),
                written: Some(0.0),
            }),
        }
    }
}

#[derive(Default)]
struct RateWindow {
    previous: Option<Snapshot>,
    rates: DiskRates,
    updated: Option<Instant>,
}

impl RateWindow {
    fn update(&mut self, reading: Option<Snapshot>, now: Instant) {
        self.rates.observed.clear();
        self.updated = None;
        if let Some(current) = reading.as_ref()
            && let Some(previous) = self.previous.as_ref()
            && current.epoch == previous.epoch
            && let Some(ms @ 1..=MAX_SAMPLE_INTERVAL_MS) =
                current.sampled_ms.checked_sub(previous.sampled_ms)
        {
            let base: HashMap<_, _> = previous.rows.iter().map(|row| (row.pid, row)).collect();
            self.rates
                .observed
                .extend(base.keys().map(|pid| (*pid, None)));
            self.rates.observed.extend(current.rows.iter().map(|row| {
                let observed = disk_delta(base.get(&row.pid).copied(), row, ms)
                    .map(|rate| (row.creation, rate));
                (row.pid, observed)
            }));
            self.updated = Some(now);
        }
        self.previous = reading;
    }

    fn at(&self, now: Instant) -> Option<&DiskRates> {
        self.updated.filter(|updated| now - *updated < FRESH)?;
        Some(&self.rates)
    }
}

fn disk_delta(previous: Option<&Counter>, current: &Counter, ms: u64) -> Option<DiskRate> {
    if previous.is_some_and(|previous| previous.creation != current.creation) {
        return None;
    }
    // 在同一采集轮次里未出现的标识没有已归属的累计字节。重置计数器会更换 epoch。
    let (read, written) = previous.map_or((0, 0), |previous| (previous.read, previous.written));
    let speed = |after: u64, before: u64| {
        after
            .checked_sub(before)
            .map(|bytes| bytes as f64 / 1_024.0 * 1_000.0 / ms as f64)
    };
    Some(DiskRate {
        read: speed(current.read, read),
        written: speed(current.written, written),
    })
}

pub(super) struct DiskFeed {
    request: SyncSender<()>,
    response: Receiver<(Instant, Option<Snapshot>)>,
    pending: bool,
    discard_pending: bool,
    retry_after: Instant,
    window: RateWindow,
}

impl DiskFeed {
    pub(super) fn from_environment() -> Option<Self> {
        let instance = std::env::var("WORKBENCH_DISK_INSTANCE").ok()?;
        let sha256 = std::env::var("WORKBENCH_DISK_SHA256").ok()?;
        if !valid_instance(&instance) || !valid_sha256(&sha256) {
            return None;
        }
        let mut client = None;
        Self::new(move || {
            if client.is_none() {
                client = Some(Client::new(&instance, &sha256)?);
            }
            client.as_ref().map_or(Ok(None), Client::snapshot)
        })
    }

    fn new(
        mut fetch: impl FnMut() -> io::Result<Option<Snapshot>> + Send + 'static,
    ) -> Option<Self> {
        let (request, requests) = mpsc::sync_channel(1);
        let (responses, response) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("disk-service-client".into())
            .spawn(move || {
                while requests.recv().is_ok() {
                    let reading = fetch().ok().flatten();
                    if responses.send((Instant::now(), reading)).is_err() {
                        break;
                    }
                }
            })
            .ok()?;
        Some(Self {
            request,
            response,
            pending: false,
            discard_pending: false,
            retry_after: Instant::now(),
            window: RateWindow::default(),
        })
    }

    pub(super) fn pause(&mut self) {
        self.discard_pending = self.pending;
        self.window = RateWindow::default();
    }

    pub(super) fn sample(&mut self) -> Option<&DiskRates> {
        let response = self.response.try_recv();
        let now = Instant::now();
        match response {
            Ok((received, reading)) => {
                self.pending = false;
                if std::mem::take(&mut self.discard_pending) || now - received >= FRESH {
                    self.window.update(None, now);
                } else {
                    if reading.is_none() {
                        self.retry_after = now + RETRY;
                    }
                    self.window.update(reading, received);
                }
            }
            Err(TryRecvError::Disconnected) => {
                self.window.update(None, now);
                return None;
            }
            Err(TryRecvError::Empty) => {}
        }
        if !self.pending && now >= self.retry_after {
            self.pending = self.request.try_send(()).is_ok();
        }
        self.window.at(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(epoch: u64, ms: u64, creation: u64, read: u64, written: u64) -> Option<Snapshot> {
        Some(Snapshot {
            epoch,
            sampled_ms: ms,
            rows: vec![Counter {
                pid: 42,
                creation,
                read,
                written,
            }],
        })
    }

    #[test]
    fn disk_rates_use_time_and_disk_bytes_without_crossing_pid_reuse_or_epoch() {
        let mut window = RateWindow::default();
        let now = Instant::now();
        window.update(snapshot(1, 400, 1, 2_048, 100), now);
        assert!(window.at(now).is_none());
        window.update(snapshot(1, 900, 1, 4_096, 612), now);
        assert_eq!(
            window.at(now).unwrap().for_process(42, 1, Some(1)),
            Some(DiskRate {
                read: Some(4.0),
                written: Some(1.0)
            })
        );
        assert!(window.at(now + FRESH).is_none());
        window.update(snapshot(1, 1_900, 2, 9_096, 100), now);
        assert!(
            window
                .at(now)
                .unwrap()
                .for_process(42, 2, Some(2))
                .is_none()
        );
        window.update(snapshot(2, 100, 2, 90, 40), now);
        assert!(window.at(now).is_none());
        window.update(snapshot(2, 4_000, 2, 5_000, 80), now);
        assert!(window.at(now).is_none());
        window.update(None, now);
        window.update(snapshot(2, 4_400, 2, 6_000, 80), now);
        assert!(window.at(now).is_none());
    }

    #[test]
    fn idle_intervals_report_stable_zero_only_for_twice_observed_process_identity() {
        let mut window = RateWindow::default();
        let now = Instant::now();
        let idle = |sampled_ms| {
            Some(Snapshot {
                epoch: 1,
                sampled_ms,
                rows: Vec::new(),
            })
        };
        let zero = DiskRate {
            read: Some(0.0),
            written: Some(0.0),
        };
        window.update(idle(1_000), now);
        assert!(window.at(now).is_none());
        for ms in [2_000, 3_000] {
            window.update(idle(ms), now);
            let rates = window.at(now).unwrap();
            assert_eq!(rates.for_process(42, 1, Some(1)), Some(zero));
            assert_eq!(rates.for_process(42, 1, None), None);
            assert_eq!(rates.for_process(42, 1, Some(2)), None);
        }
        window.update(snapshot(1, 4_000, 2, 1_000, 2_000), now);
        assert_eq!(window.at(now).unwrap().for_process(42, 1, Some(1)), None);
        window.update(snapshot(1, 5_000, 2, 1_000, 2_000), now);
        assert_eq!(
            window.at(now).unwrap().for_process(42, 2, Some(2)),
            Some(zero)
        );
        window.update(idle(6_000), now);
        assert_eq!(window.at(now).unwrap().for_process(42, 2, Some(2)), None);
    }

    #[test]
    fn missing_and_timed_out_service_results_leave_normal_sampling_available() {
        let (entered, started) = mpsc::sync_channel(1);
        let (finish, blocked) = mpsc::sync_channel(1);
        let mut feed = DiskFeed::new(move || {
            entered.send(()).unwrap();
            blocked.recv().unwrap();
            Err(io::Error::from(io::ErrorKind::TimedOut))
        })
        .unwrap();
        assert!(feed.sample().is_none());
        started.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(feed.pending);
        assert!(feed.sample().is_none());
        let now = Instant::now();
        feed.window.update(snapshot(1, 0, 1, 1, 1), now);
        feed.window.update(snapshot(1, 1_000, 1, 2, 2), now);
        assert!(feed.window.at(now).is_some());
        finish.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(1);
        while feed.pending && Instant::now() < deadline {
            let _ = feed.sample();
            thread::sleep(Duration::from_millis(1));
        }
        assert!(!feed.pending);
        assert!(feed.window.at(Instant::now()).is_none());
        assert!(feed.retry_after > Instant::now());
    }
}
