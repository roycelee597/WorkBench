use super::{ARGUS_ID, EngineError, EngineState, ModuleState, access_error, only_main};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow, ipc::Channel};

pub(super) const COMMAND: &str = "monitor_session";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selection {
    processes: bool,
    pid: Option<u32>,
    #[serde(default, skip_serializing_if = "is_false")]
    connections: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProgramRequest {
    request_id: String,
    targets: Vec<ProgramTarget>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ProgramTarget {
    Process { pid: u32, started_at: String },
    Startup { id: String },
}

impl ProgramRequest {
    fn validate(&self) -> Result<(), EngineError> {
        let valid_id = (1..=64).contains(&self.request_id.len())
            && self
                .request_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
        let valid_targets = (1..=12).contains(&self.targets.len())
            && self.targets.iter().all(|target| match target {
                ProgramTarget::Process { pid, started_at } => {
                    *pid != 0
                        && (20..=35).contains(&started_at.len())
                        && started_at.as_bytes().get(10) == Some(&b'T')
                        && started_at.bytes().all(|byte| {
                            byte.is_ascii_digit()
                                || matches!(byte, b'T' | b'Z' | b':' | b'.' | b'+' | b'-')
                        })
                }
                ProgramTarget::Startup { id } => id.strip_prefix("startup-").is_some_and(|key| {
                    key.len() == 16
                        && key
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                }),
            });
        if valid_id && valid_targets {
            Ok(())
        } else {
            Err(EngineError::new("INVALID_REQUEST", "程序信息请求无效"))
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionId {
    session_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SampleEvent {
    session_id: String,
    frame: Value,
}

#[derive(Clone, Serialize)]
struct WindowVisibility {
    visible: bool,
    epoch: u64,
}

fn require_official(id: &str, supported: bool) -> Result<(), EngineError> {
    if id == ARGUS_ID && supported {
        Ok(())
    } else {
        Err(EngineError::new(
            "PERMISSION_DENIED",
            "仅支持此功能的官方系统监控模块可以开启实时采样",
        ))
    }
}

#[tauri::command]
pub(crate) async fn module_monitor_set_session(
    window: WebviewWindow,
    id: String,
    owner: String,
    selection: Option<Selection>,
    events: Channel<SampleEvent>,
) -> Result<Option<SessionId>, EngineError> {
    only_main(&window).map_err(access_error)?;
    require_official(&id, true)?;
    let owner = uuid::Uuid::parse_str(&owner)
        .map_err(|_| EngineError::new("INVALID_REQUEST", "实时采样页面标识无效"))?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let engine = app.state::<EngineState>();
        let Some(selection) = selection else {
            engine.monitor.stop(Some(owner), None)?;
            return Ok(None);
        };
        if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
            return Err(EngineError::new("ENGINE_BUSY", "主窗口当前不可见"));
        }
        app.state::<ModuleState>()
            .with_active(&id, "engine", |module| {
                Ok((|| {
                    require_official(&id, module.supports_monitor_session())?;
                    if selection.connections && !module.supports_monitor_lists() {
                        return Err(EngineError::new(
                            "INVALID_REQUEST",
                            "当前系统监控不支持连接采样",
                        ));
                    }
                    let environment = crate::disk_service::engine_environment(&app, module);
                    engine
                        .monitor
                        .set(&engine, module, owner, selection, events, &environment)
                })())
            })
            .map_err(access_error)?
            .map(Some)
    })
    .await
    .map_err(|_| "实时采样服务不可用")?
}

#[tauri::command]
pub(crate) async fn module_monitor_request_programs(
    window: WebviewWindow,
    id: String,
    owner: String,
    request: ProgramRequest,
) -> Result<(), EngineError> {
    only_main(&window).map_err(access_error)?;
    require_official(&id, true)?;
    request.validate()?;
    let owner = uuid::Uuid::parse_str(&owner)
        .map_err(|_| EngineError::new("INVALID_REQUEST", "实时采样页面标识无效"))?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
            return Err(EngineError::new("ENGINE_BUSY", "主窗口当前不可见"));
        }
        let engine = app.state::<EngineState>();
        app.state::<ModuleState>()
            .with_active(&id, "engine", |module| {
                Ok((|| {
                    require_official(&id, module.supports_monitor_lists())?;
                    engine.monitor.request_programs(owner, request)
                })())
            })
            .map_err(access_error)?
    })
    .await
    .map_err(|_| "实时采样服务不可用")?
}

pub(crate) fn window_visibility(app: &AppHandle, visible: bool) {
    let state = app.state::<EngineState>();
    let Some(epoch) = state.monitor.set_visible(visible) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<EngineState>();
        if state.monitor.window_epoch() == epoch {
            let _ = app.emit_to(
                EventTarget::window("main"),
                "module-monitor-visibility",
                WindowVisibility { visible, epoch },
            );
        }
        if !visible {
            let _ = state.monitor.stop(None, Some(epoch));
        }
    });
}

#[cfg(not(windows))]
mod native {
    use super::*;
    use crate::module_runtime::ActiveModule;

    #[derive(Default)]
    pub(in crate::module_engine) struct MonitorState;

    impl MonitorState {
        pub(super) fn set(
            &self,
            _engine: &EngineState,
            _module: &ActiveModule,
            _owner: uuid::Uuid,
            _selection: Selection,
            _events: Channel<SampleEvent>,
            _environment: &[(&str, std::ffi::OsString)],
        ) -> Result<SessionId, EngineError> {
            Err("实时采样目前只支持 Windows".into())
        }

        pub(super) fn request_programs(
            &self,
            _owner: uuid::Uuid,
            _request: ProgramRequest,
        ) -> Result<(), EngineError> {
            Err("实时采样目前只支持 Windows".into())
        }

        pub(in crate::module_engine) fn stop(
            &self,
            _owner: Option<uuid::Uuid>,
            _before_epoch: Option<u64>,
        ) -> Result<(), String> {
            Ok(())
        }

        pub(in crate::module_engine) fn active(&self) -> bool {
            false
        }

        pub(super) fn set_visible(&self, _visible: bool) -> Option<u64> {
            None
        }

        pub(super) fn window_epoch(&self) -> u64 {
            0
        }
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use crate::{
        module_engine::{MAX_LINE, read_bounded_event, windows_job},
        module_runtime::{ActiveModule, verify_engine},
    };
    use serde_json::json;
    use std::{
        collections::VecDeque,
        fs::{File, OpenOptions},
        io::{BufReader, Write},
        os::windows::{fs::OpenOptionsExt, io::OwnedHandle},
        sync::{
            Arc, Condvar, Mutex,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        thread,
        time::Duration,
    };
    use uuid::Uuid;

    const STOP_GRACE: Duration = Duration::from_millis(700);
    const STOP_TIMEOUT: Duration = Duration::from_secs(3);

    #[derive(Default)]
    pub(in crate::module_engine) struct MonitorState {
        session: Mutex<Option<Session>>,
        epoch: AtomicU64,
    }

    struct Session {
        id: String,
        owner: Uuid,
        epoch: u64,
        selection: Selection,
        input: Arc<Input>,
        job: Arc<windows_job::Job>,
        process: Arc<OwnedHandle>,
        ended: Arc<AtomicBool>,
    }

    #[derive(Default)]
    struct Input {
        state: Mutex<InputState>,
        changed: Condvar,
    }

    #[derive(Default)]
    struct InputState {
        selection: Option<Selection>,
        programs: VecDeque<ProgramRequest>,
        closed: bool,
    }

    enum Control {
        Select(Selection),
        Programs(ProgramRequest),
    }

    impl Input {
        fn select(&self, value: Selection) -> Result<(), EngineError> {
            let mut input = self.state.lock().map_err(|_| "实时采样状态不可用")?;
            if input.closed {
                return Err("实时采样进程已退出".into());
            }
            input.selection = Some(value);
            self.changed.notify_one();
            Ok(())
        }

        fn request_programs(&self, value: ProgramRequest) -> Result<(), EngineError> {
            let mut input = self.state.lock().map_err(|_| "实时采样状态不可用")?;
            if input.closed || input.programs.len() >= 2 {
                return Err(EngineError::new("ENGINE_BUSY", "程序信息请求队列不可用"));
            }
            input.programs.push_back(value);
            self.changed.notify_one();
            Ok(())
        }

        fn close(&self) {
            let mut input = self.state.lock().unwrap_or_else(|error| error.into_inner());
            input.closed = true;
            self.changed.notify_one();
        }

        fn next(&self) -> Option<Control> {
            let input = self.state.lock().ok()?;
            let mut input = self
                .changed
                .wait_while(input, |input| {
                    !input.closed && input.selection.is_none() && input.programs.is_empty()
                })
                .ok()?;
            if input.closed {
                return None;
            }
            input
                .selection
                .take()
                .map(Control::Select)
                .or_else(|| input.programs.pop_front().map(Control::Programs))
        }

        fn send(&self, mut stdin: File, initial: Selection) {
            let mut selection = json!(initial);
            selection["command"] = json!(COMMAND);
            let startup = json!({"input": selection});
            let send = |stdin: &mut File, value: Value| -> std::io::Result<()> {
                serde_json::to_writer(&mut *stdin, &value)?;
                stdin.write_all(b"\n")
            };
            if send(&mut stdin, startup).is_ok() {
                while let Some(control) = self.next() {
                    let (kind, mut update) = match control {
                        Control::Select(selection) => ("select", json!(selection)),
                        Control::Programs(request) => ("programs", json!(request)),
                    };
                    update["type"] = json!(kind);
                    if send(&mut stdin, update).is_err() {
                        break;
                    }
                }
            }
            self.close();
        }
    }

    impl Session {
        fn start(
            module: &ActiveModule,
            owner: Uuid,
            epoch: u64,
            selection: Selection,
            events: Channel<SampleEvent>,
            environment: &[(&str, std::ffi::OsString)],
        ) -> Result<Self, EngineError> {
            let spec = module
                .manifest
                .engine
                .as_ref()
                .ok_or("模块未声明本地引擎")?;
            let executable = verify_engine(&module.install_dir, spec)?;
            let _locked = OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(executable)
                .map_err(|_| "无法锁定待启动的引擎文件")?;
            let executable = verify_engine(&module.install_dir, spec)?;
            module.ensure_runtime_dirs()?;
            let process = windows_job::launch(
                &executable,
                &module.data_dir,
                &[],
                environment,
                windows_job::LaunchOptions::default(),
            )
            .map_err(|_| EngineError::new("ENGINE_START_FAILED", "无法启动实时采样引擎"))?;
            Self::from_process(process, owner, epoch, selection, events)
        }

        fn from_process(
            process: windows_job::Process,
            owner: Uuid,
            epoch: u64,
            selection: Selection,
            events: Channel<SampleEvent>,
        ) -> Result<Self, EngineError> {
            let windows_job::Process {
                job,
                process,
                stdin,
                stdout,
                ..
            } = process;
            let session = Self {
                id: Uuid::new_v4().to_string(),
                owner,
                epoch,
                selection,
                input: Arc::new(Input::default()),
                job: Arc::new(job),
                process: Arc::new(process),
                ended: Arc::new(AtomicBool::default()),
            };
            let input = session.input.clone();
            let writer = thread::Builder::new()
                .name("monitor-stdin".into())
                .spawn(move || input.send(stdin, selection));
            let writer = match writer {
                Ok(writer) => writer,
                Err(_) => {
                    let _ = session.stop();
                    return Err("无法创建实时采样写入线程".into());
                }
            };
            let id = session.id.clone();
            let input = session.input.clone();
            let job = session.job.clone();
            let process = session.process.clone();
            let ended = session.ended.clone();
            if thread::Builder::new()
                .name("monitor-stdout".into())
                .spawn(move || {
                    let mut stdout = BufReader::new(stdout);
                    let mut line = Vec::new();
                    while let Ok(true) = read_bounded_event(&mut stdout, &mut line, MAX_LINE - 1) {
                        let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                            break;
                        };
                        if !matches!(
                            frame["type"].as_str(),
                            Some("sample" | "processes" | "connections" | "programs")
                        ) || events
                            .send(SampleEvent {
                                session_id: id.clone(),
                                frame,
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                    input.close();
                    let _ = wait_for_exit(&process, &job);
                    let _ = writer.join();
                    // 先完成程序回收，才允许同一个页面恢复采样。
                    ended.store(true, Ordering::Release);
                    let _ = events.send(SampleEvent {
                        session_id: id,
                        frame: json!({"type": "ended"}),
                    });
                })
                .is_err()
            {
                let _ = session.stop();
                return Err("无法创建实时采样读取线程".into());
            }
            Ok(session)
        }

        fn active(&self) -> bool {
            !self.ended.load(Ordering::Acquire)
        }

        fn stop(&self) -> Result<(), String> {
            self.input.close();
            wait_for_exit(&self.process, &self.job)
        }
    }

    fn wait_for_exit(process: &OwnedHandle, job: &windows_job::Job) -> Result<(), String> {
        if windows_job::wait(process, Some(STOP_GRACE)).is_ok_and(|exit| exit.is_some()) {
            return Ok(());
        }
        let _ = job.stop();
        match windows_job::wait(process, Some(STOP_TIMEOUT)) {
            Ok(Some(_)) => Ok(()),
            _ => Err("实时采样进程未能退出".into()),
        }
    }

    impl MonitorState {
        pub(super) fn set(
            &self,
            engine: &EngineState,
            module: &ActiveModule,
            owner: Uuid,
            selection: Selection,
            events: Channel<SampleEvent>,
            environment: &[(&str, std::ffi::OsString)],
        ) -> Result<SessionId, EngineError> {
            self.configure(&engine.exiting, owner, selection, |epoch| {
                Session::start(module, owner, epoch, selection, events, environment)
            })
        }

        pub(super) fn request_programs(
            &self,
            owner: Uuid,
            request: ProgramRequest,
        ) -> Result<(), EngineError> {
            let slot = self.session.lock().map_err(|_| "实时采样状态不可用")?;
            let epoch = self.window_epoch();
            let session = slot
                .as_ref()
                .filter(|session| {
                    session.owner == owner
                        && session.epoch == epoch
                        && epoch % 2 == 0
                        && session.active()
                })
                .ok_or_else(|| EngineError::new("ENGINE_BUSY", "没有可用的实时采样会话"))?;
            session.input.request_programs(request)
        }

        fn configure(
            &self,
            exiting: &AtomicBool,
            owner: Uuid,
            selection: Selection,
            launch: impl FnOnce(u64) -> Result<Session, EngineError>,
        ) -> Result<SessionId, EngineError> {
            let mut slot = self.session.lock().map_err(|_| "实时采样状态不可用")?;
            let epoch = self.window_epoch();
            let can_run = || {
                !exiting.load(Ordering::SeqCst) && self.window_epoch() == epoch && epoch % 2 == 0
            };
            if !can_run() {
                return Err(EngineError::new("ENGINE_BUSY", "应用或主窗口正在关闭"));
            }
            if let Some(current) = slot.as_mut() {
                if current.owner == owner && current.epoch == epoch && current.active() {
                    if current.selection != selection {
                        current.input.select(selection)?;
                        current.selection = selection;
                    }
                    return Ok(SessionId {
                        session_id: current.id.clone(),
                    });
                }
                current.stop()?;
            }
            if !can_run() {
                return Err(EngineError::new("ENGINE_BUSY", "应用或主窗口正在关闭"));
            }
            let session = launch(epoch)?;
            let session_id = session.id.clone();
            *slot = Some(session);
            Ok(SessionId { session_id })
        }

        pub(in crate::module_engine) fn stop(
            &self,
            owner: Option<Uuid>,
            before_epoch: Option<u64>,
        ) -> Result<(), String> {
            let mut slot = self.session.lock().map_err(|_| "实时采样状态不可用")?;
            if let Some(session) = slot.as_ref()
                && owner.is_none_or(|owner| session.owner == owner)
                && before_epoch.is_none_or(|epoch| session.epoch < epoch)
            {
                session.stop()?;
                *slot = None;
            }
            Ok(())
        }

        pub(in crate::module_engine) fn active(&self) -> bool {
            self.session
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .is_some_and(Session::active)
        }

        pub(super) fn set_visible(&self, visible: bool) -> Option<u64> {
            let mut epoch = self.window_epoch();
            while (epoch % 2 == 0) != visible {
                let next = epoch.wrapping_add(1);
                match self.epoch.compare_exchange_weak(
                    epoch,
                    next,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                ) {
                    Ok(_) => return Some(next),
                    Err(current) => epoch = current,
                }
            }
            None
        }

        pub(super) fn window_epoch(&self) -> u64 {
            self.epoch.load(Ordering::SeqCst)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{path::Path, process::Command, sync::mpsc};

        fn fixture(path: &Path) -> std::path::PathBuf {
            let source = path.join("fixture.rs");
            let binary = path.join("fixture.exe");
            std::fs::write(
                &source,
                r##"
use std::io::{self, BufRead};
fn main() {
    let mut input = io::stdin().lock().lines().map_while(Result::ok);
    assert!(input.next().unwrap().contains("monitor_session"));
    println!(r#"{{"type":"sample","seq":0}}"#);
    if std::env::args().any(|value| value == "exit") { std::process::exit(9); }
    for line in input {
        if !line.contains(r#""type":"programs""#) {
            assert!(line.contains(r#""connections":true"#));
            println!(r#"{{"type":"connections","seq":1}}"#);
        } else {
            assert!(line.contains(r#""requestId":"program-1""#));
            println!(r#"{{"type":"programs","requestId":"program-1","index":0,"last":true,"items":[]}}"#);
        }
    }
}
"##,
            )
            .unwrap();
            assert!(
                Command::new("rustc")
                    .arg(&source)
                    .arg("-o")
                    .arg(&binary)
                    .status()
                    .unwrap()
                    .success()
            );
            binary
        }

        #[test]
        fn one_owned_job_survives_selection_and_is_reaped_before_it_can_restart() {
            let dir = tempfile::tempdir().unwrap();
            let path = fixture(dir.path());
            let state = MonitorState::default();
            let exiting = AtomicBool::default();
            let owner = Uuid::new_v4();
            let selection = Selection {
                processes: true,
                pid: None,
                connections: false,
            };
            let (send, receive) = mpsc::channel();
            let launch = |owner, epoch, crash: bool| {
                let args = if crash {
                    vec!["exit".into()]
                } else {
                    Vec::new()
                };
                let process =
                    windows_job::launch(&path, dir.path(), &args, &[], Default::default()).unwrap();
                let send = send.clone();
                let events = Channel::new(move |event| {
                    send.send(event.deserialize::<Value>().unwrap()).unwrap();
                    Ok(())
                });
                Session::from_process(process, owner, epoch, selection, events)
            };
            let next = || receive.recv_timeout(Duration::from_secs(5)).unwrap();

            let first = state
                .configure(&exiting, owner, selection, |epoch| {
                    launch(owner, epoch, false)
                })
                .unwrap();
            assert_eq!(next()["sessionId"], first.session_id);
            let update = state
                .configure(
                    &exiting,
                    owner,
                    Selection {
                        processes: true,
                        pid: Some(21),
                        connections: true,
                    },
                    |_| panic!("不能启动第二个进程"),
                )
                .unwrap();
            assert_eq!(update.session_id, first.session_id);
            let connection_frame = next();
            assert_eq!(connection_frame["frame"]["type"], "connections");
            assert_eq!(connection_frame["frame"]["seq"], 1);
            let request = || ProgramRequest {
                request_id: "program-1".into(),
                targets: vec![ProgramTarget::Startup {
                    id: "startup-0123456789abcdef".into(),
                }],
            };
            assert!(state.request_programs(Uuid::new_v4(), request()).is_err());
            state.request_programs(owner, request()).unwrap();
            let program_frame = next();
            assert_eq!(program_frame["sessionId"], first.session_id);
            assert_eq!(program_frame["frame"]["requestId"], "program-1");
            state.stop(Some(Uuid::new_v4()), None).unwrap();
            assert!(state.active(), "旧页面关闭不应影响当前页面");

            let process = state
                .session
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .process
                .clone();
            let hidden = state.set_visible(false).unwrap();
            assert!(state.request_programs(owner, request()).is_err());
            assert!(
                state
                    .configure(&exiting, owner, selection, |_| panic!("隐藏时不能启动采样"))
                    .is_err()
            );
            state.stop(None, Some(hidden)).unwrap();
            assert!(!state.active());
            assert_eq!(
                windows_job::wait(&process, Some(Duration::ZERO)).unwrap(),
                Some(0)
            );
            assert_eq!(next()["frame"]["type"], "ended");

            let shown = state.set_visible(true).unwrap();
            let restart = state
                .configure(&exiting, owner, selection, |epoch| {
                    assert_eq!(epoch, shown);
                    launch(owner, epoch, true)
                })
                .unwrap();
            assert_ne!(restart.session_id, first.session_id);
            assert_eq!(next()["sessionId"], restart.session_id);
            let ended = next();
            assert_eq!(ended["sessionId"], restart.session_id);
            assert_eq!(ended["frame"]["type"], "ended");
            assert!(!state.active(), "异常退出后必须释放当前会话");

            state
                .configure(&exiting, owner, selection, |epoch| {
                    launch(owner, epoch, false)
                })
                .unwrap();
            assert_eq!(next()["frame"]["type"], "sample");
            state.stop(None, Some(hidden)).unwrap();
            assert!(state.active(), "旧的隐藏事件不能影响恢复后的进程");
            exiting.store(true, Ordering::SeqCst);
            assert!(
                state
                    .configure(&exiting, owner, selection, |_| panic!("退出时不能启动采样"))
                    .is_err()
            );
            state.stop(None, None).unwrap();
            assert_eq!(next()["frame"]["type"], "ended");
        }
    }
}

pub(super) use native::MonitorState;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_supported_official_monitor_can_configure_session() {
        assert!(require_official(ARGUS_ID, true).is_ok());
        assert!(require_official(ARGUS_ID, false).is_err());
        assert!(require_official("com.example.monitor", true).is_err());
        assert!(serde_json::from_str::<Selection>(r#"{"processes":true,"pid":-1}"#).is_err());
        assert!(
            serde_json::from_str::<Selection>(r#"{"processes":true,"pid":null,"paths":[]}"#)
                .is_err()
        );
    }

    #[test]
    fn program_request_requires_an_opaque_id_and_current_process_identity() {
        let request = |targets| -> Result<ProgramRequest, _> {
            serde_json::from_value(serde_json::json!({"requestId":"request-1","targets":targets}))
        };
        let target = serde_json::json!({"kind":"process","pid":31,"startedAt":"2026-12-28T00:00:00.123456700Z"});
        assert!(
            request(serde_json::json!([target]))
                .unwrap()
                .validate()
                .is_ok()
        );
        assert!(
            request(serde_json::json!([{"kind":"startup","id":"startup-abcdef0123456789"}]))
                .unwrap()
                .validate()
                .is_ok()
        );
        assert!(
            request(serde_json::json!([{"kind":"startup","id":"../fixture.exe"}]))
                .unwrap()
                .validate()
                .is_err()
        );
        assert!(
            request(
                serde_json::json!([{"kind":"process","pid":0,"startedAt":"2026-12-28T00:00:00Z"}])
            )
            .unwrap()
            .validate()
            .is_err()
        );
        assert!(request(serde_json::json!([{"kind":"process","pid":31,"startedAt":"2026-12-28T00:00:00Z","path":"fixture.exe"}])).is_err());
        assert!(
            request(serde_json::json!(vec![target; 13]))
                .unwrap()
                .validate()
                .is_err()
        );
    }
}
