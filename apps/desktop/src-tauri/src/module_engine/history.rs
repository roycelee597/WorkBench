use std::sync::{Condvar, Mutex};

#[cfg(any(windows, test))]
use std::time::Instant;

#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
use super::{EngineState, StartParams, Started, TaskOrigin, start_task};
#[cfg(windows)]
use crate::module_runtime::{ARGUS_ID, ModuleState};
#[cfg(windows)]
use serde_json::json;
#[cfg(windows)]
use tauri::{AppHandle, Manager};

pub(super) const SAMPLE_COMMAND: &str = "history_sample";

#[cfg(windows)]
const SAMPLE_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct Scheduler {
    state: Mutex<ScheduleState>,
    changed: Condvar,
}

#[derive(Default)]
struct ScheduleState {
    version: u64,
    stopped: bool,
}

impl Scheduler {
    pub(super) fn wake(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.version = state.version.wrapping_add(1);
            self.changed.notify_all();
        }
    }

    pub(super) fn stop(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.stopped = true;
            self.changed.notify_all();
        }
    }

    #[cfg(any(windows, test))]
    fn ticket(&self) -> Option<u64> {
        let state = self.state.lock().ok()?;
        (!state.stopped).then_some(state.version)
    }

    #[cfg(any(windows, test))]
    fn wait(&self, ticket: u64, next: Option<Instant>) -> bool {
        let Ok(state) = self.state.lock() else {
            return false;
        };
        let unchanged = |state: &mut ScheduleState| !state.stopped && state.version == ticket;
        match next {
            Some(next) => self
                .changed
                .wait_timeout_while(
                    state,
                    next.saturating_duration_since(Instant::now()),
                    unchanged,
                )
                .is_ok_and(|(state, _)| !state.stopped),
            None => self
                .changed
                .wait_while(state, unchanged)
                .is_ok_and(|state| !state.stopped),
        }
    }
}

#[cfg(windows)]
pub(super) fn start(app: &AppHandle) {
    let app = app.clone();
    if std::thread::Builder::new()
        .name("monitor-history".into())
        .spawn(move || run(app))
        .is_err()
    {
        eprintln!("无法启动系统监控后台采样");
    }
}

#[cfg(windows)]
fn run(app: AppHandle) {
    let engine = app.state::<EngineState>();
    let modules = app.state::<ModuleState>();
    while let Some(ticket) = engine.history.ticket() {
        let enabled = modules
            .with_active(ARGUS_ID, "engine", |module| {
                Ok(module.supports_monitor_history())
            })
            .unwrap_or(false);
        let next = enabled.then(|| Instant::now() + SAMPLE_INTERVAL);
        if enabled
            && let Ok(Started::Task(task)) = start_task(
                &app,
                ARGUS_ID,
                StartParams {
                    input: json!({ "command": SAMPLE_COMMAND }),
                    paths: vec![],
                    exec_paths: vec![],
                },
                TaskOrigin::MonitorHistory,
            )
        {
            // 只有当前 Job 和管道全部结束，才考虑下一轮采样。
            drop(task.status.wait());
        }
        if !engine.history.wait(ticket, next) {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_module_can_wake_an_idle_sampler_and_shutdown_is_final() {
        let schedule = Scheduler::default();
        let idle = schedule.ticket().unwrap();
        schedule.wake();
        assert!(schedule.wait(idle, None));
        let active = schedule.ticket().unwrap();
        assert_ne!(active, idle);
        schedule.stop();
        schedule.wake();
        assert!(!schedule.wait(active, None));
        assert!(schedule.ticket().is_none());
    }
}
