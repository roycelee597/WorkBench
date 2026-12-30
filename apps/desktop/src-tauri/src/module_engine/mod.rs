mod cs2;
mod cs2_archive;
mod cs2_drop;
mod history;
pub(crate) mod monitor;
#[cfg(windows)]
mod windows_job;

use crate::{
    finance::{self, EngineInput, FinanceRun, RunControl},
    module_runtime::{
        ARGUS_ID, CS2_ID, FINANCE_ID, ModuleState, local_path, only_main, pick_path, verify_engine,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, BufReader, Write},
    num::NonZeroU32,
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow, ipc::Request};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use uuid::Uuid;

const MAX_LINE: usize = 64 * 1024;
// 金融完整回补的 done 行含 20 多条序列自 2005 年起的新日期摘要。
const MAX_FINANCE_LINE: usize = 4 * 1024 * 1024;
const MAX_CS2_LINE: usize = 4 * 1024 * 1024;
const MAX_TASKS: usize = 16;
const MAX_HANDLES: usize = 32;
const PATH_TTL: Duration = Duration::from_secs(300);
const MAX_MESSAGE: usize = 400;
const MAX_WARNINGS: usize = 128;

#[derive(Clone, Debug, Serialize)]
pub(crate) struct EngineError {
    code: String,
    message: String,
}

impl EngineError {
    pub(crate) fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn diagnostic(value: &Value) -> Self {
        let code = value["code"].as_str().filter(|code| {
            (1..=40).contains(&code.len())
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte == b'_')
        });
        if let Some(code) = code {
            let message = value["message"]
                .as_str()
                .map(|message| {
                    message
                        .chars()
                        .filter(|char| !char.is_control())
                        .take(MAX_MESSAGE)
                        .collect::<String>()
                })
                .filter(|message| !message.trim().is_empty());
            return Self::new(code, message.as_deref().unwrap_or("引擎报告错误"));
        }
        Self::new("ENGINE_ERROR", "引擎报告错误")
    }
}

impl From<String> for EngineError {
    fn from(message: String) -> Self {
        Self::new("ENGINE_ERROR", &message)
    }
}

impl From<&str> for EngineError {
    fn from(message: &str) -> Self {
        Self::new("ENGINE_ERROR", message)
    }
}

fn access_error(message: String) -> EngineError {
    if message.contains("权限") {
        EngineError::new("PERMISSION_DENIED", &message)
    } else {
        message.into()
    }
}

#[derive(Default)]
pub struct EngineState {
    modules: Mutex<HashMap<String, ModuleTasks>>,
    demo_drop: Mutex<cs2_drop::Inbox>,
    exiting: AtomicBool,
    history: history::Scheduler,
    monitor: monitor::MonitorState,
}

pub(crate) fn start_monitor_history(app: &AppHandle) {
    #[cfg(windows)]
    history::start(app);
    #[cfg(not(windows))]
    let _ = app;
}

pub(crate) fn wake_monitor_history(app: &AppHandle) {
    app.state::<EngineState>().history.wake();
}

#[derive(Default)]
struct ModuleTasks {
    paths: HashMap<String, SelectedPath>,
    cs2_paths: cs2::Authorizations,
    tasks: VecDeque<Task>,
    stopping: Option<Uuid>,
}

impl ModuleTasks {
    fn clear_paths(&mut self) {
        self.paths.clear();
        self.cs2_paths = cs2::Authorizations::default();
    }

    fn require_demo_change(&self, exiting: bool) -> Result<(), EngineError> {
        if exiting || self.stopping.is_some() {
            return Err(EngineError::new("ENGINE_BUSY", "应用或模块正在关闭"));
        }
        if self
            .tasks
            .iter()
            .any(|task| task.cs2_extract && active(task))
        {
            return Err(EngineError::new("ENGINE_BUSY", "正在解压，请稍候或先取消"));
        }
        if self
            .tasks
            .iter()
            .any(|task| task.cs2_output.is_some() && active(task))
        {
            return Err(EngineError::new(
                "ENGINE_BUSY",
                "CS2 正在录制，请等录制结束后再拖入 demo",
            ));
        }
        Ok(())
    }

    fn accept_cs2_demo(
        &mut self,
        path: &Path,
        data: &Path,
        exiting: bool,
    ) -> Result<Value, EngineError> {
        self.require_demo_change(exiting)?;
        let picked = cs2::pick_demo(path, data)?;
        cs2::save(data, &mut self.cs2_paths, cs2::Role::Demo, picked)
    }
}

struct SelectedPath {
    path: PathBuf,
    expiry: Instant,
}

#[derive(Clone)]
struct Task {
    id: String,
    origin: TaskOrigin,
    status: Arc<SharedStatus>,
    #[cfg(windows)]
    job: Arc<windows_job::Job>,
    control: Option<Arc<RunControl>>,
    cs2_output: Option<PathBuf>,
    cs2_extract: bool,
    updating: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TaskOrigin {
    Module,
    MonitorHistory,
}

#[derive(Default)]
struct SharedStatus {
    state: Mutex<TaskStatus>,
    changed: Condvar,
}

impl SharedStatus {
    fn wait(&self) -> Result<std::sync::MutexGuard<'_, TaskStatus>, String> {
        let state = self.state.lock().map_err(|_| "引擎任务状态不可用")?;
        self.changed
            .wait_while(state, |status| status.state == State::Running)
            .map_err(|_| "引擎任务状态不可用".into())
    }
}

#[derive(Default)]
struct TaskStatus {
    state: State,
    cancel_requested: bool,
    progress: Option<Value>,
    result: Option<Value>,
    error: Option<EngineError>,
    logs: VecDeque<&'static str>,
    warnings: VecDeque<EngineWarning>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "code")]
enum EngineWarning {
    #[serde(rename = "CS2_BATCH_TAKE", rename_all = "camelCase")]
    Cs2BatchTake {
        highlight_id: NonZeroU32,
        perspective: Cs2Perspective,
        take: NonZeroU32,
        reason: Cs2TakeFailure,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Cs2Perspective {
    Player,
    Victim,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Cs2TakeFailure {
    SeekTimeout,
    SeekPastStart,
    ArmedObserver,
    ArmedCrosshair,
    ArmedObserverAndCrosshair,
    ArmedPastStart,
    ViewLost,
    RewindRoundEnd,
    EncodeFailed,
    SessionFailed,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum State {
    #[default]
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl TaskStatus {
    #[cfg(windows)]
    fn finish_archive(
        &mut self,
        import: cs2_archive::Import,
        auth: Option<&mut cs2::Authorizations>,
    ) {
        if self.state != State::Succeeded {
            self.result = None;
            return;
        }
        let finished = auth
            .zip(self.result.as_mut())
            .ok_or_else(|| EngineError::new("ENGINE_PROTOCOL", "无法确认已解压的录像。"))
            .and_then(|(auth, result)| auth.finish_import(import, result));
        if let Err(error) = finished {
            self.result = None;
            self.error = Some(error);
            self.state = State::Failed;
        }
    }

    fn snapshot(&self) -> Value {
        let state = match self.state {
            State::Running => "running",
            State::Succeeded => "succeeded",
            State::Failed => "failed",
            State::Cancelled => "cancelled",
        };
        let mut value = json!({ "status": state });
        if let Some(progress) = &self.progress {
            value["progress"] = progress.clone();
        }
        if let Some(result) = &self.result {
            value["result"] = result.clone();
        }
        if let Some(error) = &self.error {
            value["error"] = json!(error);
        }
        if !self.warnings.is_empty() {
            value["warnings"] = json!(self.warnings);
        }
        value
    }

    fn log(&mut self, message: &'static str) {
        if self.logs.len() >= 128 {
            self.logs.pop_front();
        }
        self.logs.push_back(message);
    }

    fn event(&mut self, value: Value, is_cs2: bool) {
        if self.state != State::Running {
            return;
        }
        // 日志只使用宿主固定文案；引擎诊断仅出现在结果和进度中。
        match value.get("type").and_then(Value::as_str) {
            Some("hello") => self.log("引擎已连接"),
            Some("stage") => self.log("进入下一阶段"),
            Some("warning") => {
                self.log("引擎报告警告");
                // 仅传递 CS2 已知警告的有限字段，忽略引擎提供的文本和额外数据。
                if is_cs2 && let Ok(warning) = EngineWarning::deserialize(&value) {
                    if self.warnings.len() >= MAX_WARNINGS {
                        self.warnings.pop_front();
                    }
                    self.warnings.push_back(warning);
                }
            }
            Some("progress") => {
                let current = match &value["current"] {
                    Value::String(current) if current.len() <= MAX_MESSAGE => json!(current),
                    Value::Number(current) => json!(current),
                    _ => Value::Null,
                };
                self.progress = Some(json!({
                    "done": value["done"].as_u64().or_else(|| value["current"].as_u64()),
                    "total": value["total"].as_u64(),
                    "current": current,
                }));
                if let Some(progress) = &mut self.progress {
                    for field in ["stage", "message"] {
                        if let Some(text) = value[field].as_str().filter(|text| {
                            text.len() <= MAX_MESSAGE && !text.chars().any(char::is_control)
                        }) {
                            progress[field] = json!(text);
                        }
                    }
                }
            }
            Some("done" | "result") => {
                if value["status"] == "failed" {
                    self.error
                        .get_or_insert_with(|| EngineError::new("ENGINE_EXIT", "引擎报告任务失败"));
                } else {
                    self.result = Some(value);
                }
            }
            Some("error") => {
                self.error = Some(EngineError::diagnostic(&value));
                self.log("引擎报告错误");
            }
            _ => {}
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartParams {
    input: Value,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    exec_paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaskParams {
    task_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenOutputParams {
    task_id: String,
    path: Option<String>,
}

fn selected_paths(
    tasks: &mut ModuleTasks,
    params: &StartParams,
) -> Result<(Vec<PathBuf>, Vec<PathBuf>), String> {
    tasks
        .paths
        .retain(|_, selected| selected.expiry > Instant::now());
    let mut seen = HashSet::new();
    let mut resolve = |handles: &[String]| -> Result<Vec<PathBuf>, String> {
        handles
            .iter()
            .map(|handle| {
                if !seen.insert(handle.clone()) {
                    return Err("路径授权重复".into());
                }
                tasks
                    .paths
                    .get(handle)
                    .map(|entry| entry.path.clone())
                    .ok_or_else(|| "路径授权无效或过期，请重新选择".into())
            })
            .collect()
    };
    if params.paths.len() + params.exec_paths.len() > 16 {
        return Err("一次最多传入 16 个已授权路径".into());
    }
    Ok((resolve(&params.paths)?, resolve(&params.exec_paths)?))
}

#[tauri::command]
pub(crate) async fn module_dialog_open(
    window: WebviewWindow,
    id: String,
    cs2: Option<cs2::Picker>,
) -> Result<Option<Value>, EngineError> {
    only_main(&window)?;
    let app = window.app_handle();
    let modules = app.state::<ModuleState>();
    if let Some(option) = cs2 {
        let data = modules
            .with_active(&id, "dialog.open", |module| {
                Ok(
                    cs2::require(&id, &module.grants, option.role.executable().is_some())
                        .map(|()| module.data_dir.clone()),
                )
            })
            .map_err(access_error)??;
        let Some(picked) = cs2::choose(app, &data, &option).await? else {
            return Ok(None);
        };
        return modules
            .with_active(&id, "dialog.open", |module| {
                Ok((|| -> Result<Option<Value>, EngineError> {
                    cs2::require(&id, &module.grants, option.role.executable().is_some())?;
                    module.ensure_runtime_dirs()?;
                    let state = app.state::<EngineState>();
                    let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                    let tasks = all.entry(id.clone()).or_default();
                    if tasks.stopping.is_some() || state.exiting.load(Ordering::SeqCst) {
                        return Err(EngineError::new("ENGINE_BUSY", "应用或模块正在关闭"));
                    }
                    if option.role == cs2::Role::Demo {
                        tasks.require_demo_change(state.exiting.load(Ordering::SeqCst))?;
                    }
                    cs2::save(&module.data_dir, &mut tasks.cs2_paths, option.role, picked).map(Some)
                })())
            })
            .map_err(access_error)?;
    }
    modules
        .with_active(&id, "dialog.open", |_| Ok(()))
        .map_err(access_error)?;
    let Some(path) = pick_path(app, false, None).await? else {
        return Ok(None);
    };
    if !local_path(&path) {
        return Err("请选择本机磁盘上的文件".into());
    }
    let path = path.canonicalize().map_err(|_| "无法读取所选文件")?;
    if !local_path(&path) {
        return Err("所选文件不能指向网络位置".into());
    }
    if !path.is_file() {
        return Err("请选择本地文件".into());
    }
    modules
        .with_active(&id, "dialog.open", |_| {
            let state = app.state::<EngineState>();
            let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
            let tasks = all.entry(id.clone()).or_default();
            tasks
                .paths
                .retain(|_, selected| selected.expiry > Instant::now());
            if tasks.paths.len() >= MAX_HANDLES {
                return Err("待使用的路径太多，请稍后重试".into());
            }
            let handle = Uuid::new_v4().to_string();
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            tasks.paths.insert(
                handle.clone(),
                SelectedPath {
                    path,
                    expiry: Instant::now() + PATH_TTL,
                },
            );
            Ok(Some(json!({ "handle": handle, "name": name })))
        })
        .map_err(access_error)
}

pub(crate) fn notify_cs2_drop(app: &AppHandle, paths: &[PathBuf]) {
    let state = app.state::<EngineState>();
    let Ok(mut inbox) = state.demo_drop.lock() else {
        return;
    };
    let id = inbox.register(paths, Instant::now());
    drop(inbox);
    let _ = app.emit_to(
        EventTarget::webview_window("main"),
        cs2_drop::EVENT,
        id.to_string(),
    );
}

#[tauri::command]
pub(crate) fn module_accept_cs2_drop(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<Value, EngineError> {
    only_main(&window)?;
    let drop_id = cs2_drop::read_id(request.body())?;
    let app = window.app_handle();
    let state = app.state::<EngineState>();
    let path = state
        .demo_drop
        .lock()
        .map_err(|_| "拖入状态不可用")?
        .take(drop_id, Instant::now())?;
    app.state::<ModuleState>()
        .with_active(CS2_ID, "dialog.open", |module| {
            Ok((|| -> Result<Value, EngineError> {
                cs2::require(CS2_ID, &module.grants, false)?;
                let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                let tasks = all.entry(CS2_ID.into()).or_default();
                tasks.accept_cs2_demo(
                    &path,
                    &module.data_dir,
                    state.exiting.load(Ordering::SeqCst),
                )
            })())
        })
        .map_err(access_error)?
}

#[tauri::command]
pub(crate) fn module_close_cs2_demo(
    window: WebviewWindow,
    id: String,
    handle: String,
) -> Result<(), EngineError> {
    only_main(&window)?;
    let app = window.app_handle();
    app.state::<ModuleState>()
        .with_active(&id, "dialog.open", |module| {
            Ok((|| -> Result<(), EngineError> {
                cs2::require(&id, &module.grants, false)?;
                let state = app.state::<EngineState>();
                let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                if let Some(tasks) = all.get_mut(&id) {
                    // 正在使用录像的引擎仍持有缓存租约，直到读写结束。
                    tasks.cs2_paths.close_demo(&handle);
                }
                Ok(())
            })())
        })
        .map_err(access_error)?
}

pub(crate) fn clean_stale_cs2_imports(cache: &Path) {
    cs2_archive::clean_stale(cache);
}

pub(crate) fn read_event(reader: &mut impl BufRead, line: &mut Vec<u8>) -> std::io::Result<bool> {
    read_bounded_event(reader, line, MAX_LINE)
}

fn read_bounded_event(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    limit: usize,
) -> std::io::Result<bool> {
    line.clear();
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            return Ok(!line.is_empty());
        }
        let boundary = chunk.iter().position(|byte| *byte == b'\n');
        let count = boundary.map_or(chunk.len(), |index| index + 1);
        if line.len() + count > limit {
            return Err(std::io::Error::other("引擎输出行超过上限"));
        }
        line.extend_from_slice(&chunk[..count]);
        reader.consume(count);
        if boundary.is_some() {
            return Ok(true);
        }
    }
}

#[cfg(windows)]
fn wait_for_engine(
    process: &std::os::windows::io::OwnedHandle,
    job: &windows_job::Job,
    control: Option<&RunControl>,
    timeout: Option<Duration>,
    grace: Duration,
) -> (Option<u32>, bool) {
    let Some(control) = control else {
        return match windows_job::wait(process, timeout) {
            Ok(None) if timeout.is_some() => {
                let _ = job.stop();
                (windows_job::wait(process, None).ok().flatten(), true)
            }
            result => (result.ok().flatten(), false),
        };
    };
    let started = Instant::now();
    let mut timed_out = false;
    loop {
        match windows_job::wait(process, Some(Duration::from_millis(25))) {
            Ok(Some(exit)) => return (Some(exit), timed_out),
            Ok(None) => {}
            Err(_) => break,
        }
        if !timed_out
            && control.requested_at().is_none()
            && timeout.is_some_and(|limit| started.elapsed() >= limit)
        {
            timed_out = true;
            let _ = control.request_stop();
        }
        if control
            .requested_at()
            .is_some_and(|at| at.elapsed() >= grace)
        {
            break;
        }
    }
    let _ = job.stop();
    (windows_job::wait(process, None).ok().flatten(), timed_out)
}

fn redact_output(value: &mut Value, secret: &str) {
    if secret.is_empty() {
        return;
    }
    match value {
        Value::String(text) if text.contains(secret) => *text = text.replace(secret, "[已隐藏]"),
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| redact_output(item, secret)),
        Value::Object(items) => {
            if items.keys().any(|key| key.contains(secret)) {
                *items = std::mem::take(items)
                    .into_iter()
                    .map(|(key, item)| (key.replace(secret, "[已隐藏]"), item))
                    .collect();
            }
            items
                .values_mut()
                .for_each(|item| redact_output(item, secret));
        }
        _ => {}
    }
}

#[cfg(windows)]
struct Cs2Capture {
    import: Option<cs2_archive::Import>,
    demo: Option<Arc<cs2_archive::Directory>>,
}

#[cfg(windows)]
fn capture(
    app: AppHandle,
    process: std::os::windows::io::OwnedHandle,
    mut stdin: std::fs::File,
    stdout: std::fs::File,
    stderr: Option<std::fs::File>,
    input: Vec<u8>,
    shared: Arc<SharedStatus>,
    job: Arc<windows_job::Job>,
    finance: Option<FinanceRun>,
    control: Option<Arc<RunControl>>,
    cs2: Option<Cs2Capture>,
    origin: TaskOrigin,
) {
    let is_cs2 = cs2.is_some();
    let finance = finance.as_ref();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            if stdin.write_all(&input).is_err() {
                let _ = job.stop();
            }
            drop(stdin);
        });
        let output = scope.spawn(|| {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let limit = if is_cs2 {
                MAX_CS2_LINE
            } else if finance.is_some() {
                MAX_FINANCE_LINE
            } else {
                MAX_LINE
            };
            let result = (|| -> Result<(), ()> {
                while read_bounded_event(&mut reader, &mut line, limit).map_err(|_| ())? {
                    let mut value = serde_json::from_slice::<Value>(&line).map_err(|_| ())?;
                    if let Some(finance) = finance {
                        redact_output(&mut value, &finance.token);
                    }
                    let kind = value.get("type").and_then(Value::as_str).ok_or(())?;
                    if matches!(kind, "error" | "warning") {
                        let diagnostic = EngineError::diagnostic(&value);
                        value["code"] = json!(diagnostic.code);
                        value["message"] = json!(diagnostic.message);
                    }
                    if let Some(finance) = finance {
                        finance.forward(&app, &value);
                    }
                    shared.state.lock().map_err(|_| ())?.event(value, is_cs2);
                }
                Ok(())
            })();
            if result.is_err() {
                let _ = job.stop();
            }
            result
        });
        let stderr = finance
            .zip(stderr)
            .map(|(finance, stderr)| scope.spawn(move || finance.append_stderr(stderr)));
        let (exit, timed_out) = wait_for_engine(
            &process,
            &job,
            control.as_deref(),
            finance
                .filter(|run| !run.updating)
                .map(|_| finance::VERIFY_TIMEOUT)
                .or_else(|| {
                    (origin == TaskOrigin::MonitorHistory).then_some(Duration::from_secs(9))
                }),
            if is_cs2 {
                Duration::from_secs(60)
            } else {
                finance::CANCEL_GRACE
            },
        );
        // 即使主进程自行退出，也结束仍持有本次管道的后代。
        let _ = job.stop();
        let valid = output.join().is_ok_and(|result| result.is_ok());
        if let Some(stderr) = stderr {
            let _ = stderr.join();
        }
        // 发放解压结果的授权时，沿用「模块 → 任务」加锁顺序。
        let engine_state = app.state::<EngineState>();
        let mut all = cs2
            .as_ref()
            .is_some_and(|capture| capture.import.is_some())
            .then(|| engine_state.modules.lock().ok())
            .flatten();
        if let Ok(mut status) = shared.state.lock() {
            let cancelled = status.cancel_requested
                || control
                    .as_ref()
                    .is_some_and(|control| control.requested_at().is_some());
            let verify_missing_result = finance.is_some_and(|run| !run.updating)
                && !status
                    .result
                    .as_ref()
                    .is_some_and(|result| result["status"] == "ok");
            if timed_out && origin == TaskOrigin::MonitorHistory {
                status.error = Some(EngineError::new("ENGINE_TIMEOUT", "系统监控后台采样超时"));
            } else if timed_out {
                status.error = Some(EngineError::new(
                    "VERIFY_TIMEOUT",
                    "测试连接超时（约 60 秒），请检查网络后重试",
                ));
            } else if !valid {
                status.error.get_or_insert_with(|| {
                    EngineError::new(
                        "ENGINE_PROTOCOL",
                        "引擎输出不符合 JSON Lines 协议或超过大小上限",
                    )
                });
            } else if exit != Some(0) || verify_missing_result {
                status
                    .error
                    .get_or_insert_with(|| EngineError::new("ENGINE_EXIT", "引擎未正常完成"));
            }
            if let Some(control) = &control {
                control.cleanup();
            }
            if let Some(finance) = finance {
                finance.forward(
                    &app,
                    &json!({
                        "type": "engine_exit", "code": exit, "cancelled": cancelled,
                    }),
                );
            }
            status.state = if cancelled && !timed_out {
                if !is_cs2 {
                    status.result = None;
                }
                status.error = None;
                State::Cancelled
            } else if status.error.is_some() {
                State::Failed
            } else {
                State::Succeeded
            };
            if let Some(Cs2Capture { import, demo }) = cs2 {
                if let Some(import) = import {
                    let auth = all
                        .as_mut()
                        .and_then(|all| all.get_mut(CS2_ID))
                        .filter(|tasks| {
                            tasks.stopping.is_none() && !engine_state.exiting.load(Ordering::SeqCst)
                        })
                        .map(|tasks| &mut tasks.cs2_paths);
                    status.finish_archive(import, auth);
                }
                drop(demo);
            }
            let label = if status.state == State::Cancelled {
                "已取消引擎任务"
            } else {
                "引擎任务已结束"
            };
            status.log(label);
            shared.changed.notify_all();
        }
    });
}

fn active(task: &Task) -> bool {
    task.status
        .state
        .lock()
        .is_ok_and(|status| status.state == State::Running)
}

fn cancel(task: &Task, status: &mut TaskStatus) -> Result<(), EngineError> {
    if status.state != State::Running || status.cancel_requested {
        return Ok(());
    }
    if let Some(control) = &task.control {
        status.cancel_requested = true;
        control.request_stop().map_err(|_| {
            EngineError::new(
                "ENGINE_CANCEL_FAILED",
                "无法写入停止信号，将尝试强制结束引擎",
            )
        })?;
    } else {
        #[cfg(windows)]
        task.job.stop().map_err(|_| "未能结束引擎进程树")?;
        status.cancel_requested = true;
    }
    Ok(())
}

pub fn stop_module(app: &AppHandle, id: &str) -> Result<(), String> {
    let state = app.state::<EngineState>();
    if id == ARGUS_ID {
        state.monitor.stop(None, None)?;
    }
    let (marker, tasks) = {
        let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
        let Some(tasks) = all.get_mut(id) else {
            return Ok(());
        };
        let marker = *tasks.stopping.get_or_insert_with(Uuid::new_v4);
        tasks.clear_paths();
        for task in &tasks.tasks {
            // 正常退出时允许已启动的采样完成 SQLite 提交，监控线程设有硬超时。
            if task.origin == TaskOrigin::MonitorHistory && state.exiting.load(Ordering::SeqCst) {
                continue;
            }
            let mut status = task.status.state.lock().map_err(|_| "引擎任务状态不可用")?;
            // 停止文件无法写入时仍有已经启动的 Job 强制结束计时器。
            if let Err(error) = cancel(task, &mut status)
                && task.control.is_none()
            {
                return Err(error.message);
            }
        }
        (marker, tasks.tasks.clone())
    };
    // 等待子进程与读写线程结束，同时不占用模块注册表锁。
    for task in &tasks {
        drop(task.status.wait()?);
    }
    let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
    if all
        .get(id)
        .is_some_and(|tasks| tasks.stopping == Some(marker))
    {
        all.remove(id);
    }
    Ok(())
}

pub(crate) fn stop_monitor_session(app: &AppHandle) -> Result<(), String> {
    app.state::<EngineState>().monitor.stop(None, None)
}

pub(crate) fn defer_exit(app: &AppHandle, code: i32) -> bool {
    let engines = app.state::<EngineState>();
    engines.history.stop();
    let Ok(mut all) = engines.modules.lock() else {
        return false;
    };
    let already_exiting = engines.exiting.swap(true, Ordering::SeqCst);
    if !engines.monitor.active() && !all.values().any(|module| module.tasks.iter().any(active)) {
        if let Some(cs2) = all.get_mut(CS2_ID) {
            cs2.clear_paths();
        }
        return false;
    }
    if !already_exiting {
        let mut ids = all.keys().cloned().collect::<Vec<_>>();
        if !ids.iter().any(|id| id == ARGUS_ID) {
            ids.push(ARGUS_ID.to_owned());
        }
        let app = app.clone();
        std::thread::spawn(move || {
            for id in ids {
                let _ = stop_module(&app, &id);
            }
            app.exit(code);
        });
    }
    true
}

enum Started {
    Task(Task),
    AlreadyRunning(String),
}

fn start_task(
    app: &AppHandle,
    id: &str,
    params: StartParams,
    origin: TaskOrigin,
) -> Result<Started, EngineError> {
    if id == ARGUS_ID
        && params.input.get("command").and_then(Value::as_str) == Some(monitor::COMMAND)
    {
        return Err(EngineError::new(
            "INVALID_REQUEST",
            "实时采样只能由 WorkBench 会话调度",
        ));
    }
    if id == ARGUS_ID
        && params.input.get("command").and_then(Value::as_str) == Some(history::SAMPLE_COMMAND)
        && origin != TaskOrigin::MonitorHistory
    {
        return Err(EngineError::new(
            "INVALID_REQUEST",
            "后台采样只能由 WorkBench 调度",
        ));
    }
    let modules = app.state::<ModuleState>();
    let state = app.state::<EngineState>();
    let is_cs2 = id == CS2_ID;
    if id != FINANCE_ID && !is_cs2 && !params.exec_paths.is_empty() {
        let paths = modules
            .with_active(id, "engine.exec_paths", |_| {
                let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                Ok(selected_paths(all.entry(id.to_owned()).or_default(), &params)?.1)
            })
            .map_err(access_error)?;
        let paths = paths
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let confirmed = app
            .dialog()
            .message(format!(
                "允许模块 {id} 将以下文件作为可执行路径交给完全信任的引擎？\n\n{paths}"
            ))
            .title("确认引擎执行路径")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show();
        if !confirmed {
            return Err("已取消执行路径授权".into());
        }
    }

    let finance = if id == FINANCE_ID {
        if !params.paths.is_empty() || !params.exec_paths.is_empty() {
            return Err(EngineError::new(
                "INVALID_REQUEST",
                "金融引擎使用固定缓存路径",
            ));
        }
        Some(
            serde_json::from_value::<EngineInput>(params.input.clone())
                .map_err(|_| EngineError::new("INVALID_REQUEST", "金融引擎启动参数无效"))?,
        )
    } else {
        None
    };
    let started = modules
        .with_active(id, "engine", |module| {
            Ok((|| -> Result<Started, EngineError> {
                if finance.is_some() && !module.grants.iter().any(|grant| grant == "finance") {
                    return Err(EngineError::new("PERMISSION_DENIED", "金融指标权限已撤销"));
                }
                if is_cs2 {
                    let tool_operation = params.input["operation"].as_str().is_some_and(|op| {
                        !matches!(
                            op,
                            "inspect" | "demo_metadata" | "archive_list" | "archive_extract"
                        )
                    });
                    cs2::require(id, &module.grants, tool_operation)?;
                }
                if !params.exec_paths.is_empty()
                    && !module.grants.iter().any(|p| p == "engine.exec_paths")
                {
                    return Err(EngineError::new(
                        "PERMISSION_DENIED",
                        "缺少权限 engine.exec_paths",
                    ));
                }
                if (!params.paths.is_empty() || !params.exec_paths.is_empty())
                    && !module.grants.iter().any(|p| p == "dialog.open")
                {
                    return Err(EngineError::new(
                        "PERMISSION_DENIED",
                        "缺少权限 dialog.open",
                    ));
                }
                let spec = module
                    .manifest
                    .engine
                    .as_ref()
                    .ok_or("模块未声明本地引擎")?;
                let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                let tasks = all.entry(id.to_owned()).or_default();
                if state.exiting.load(Ordering::SeqCst) || tasks.stopping.is_some() {
                    return Err(EngineError::new("ENGINE_BUSY", "应用或模块正在关闭"));
                }
                // 采样只占一个独立后台槽，仍保持模块前台任务原来的并发限制。
                if tasks
                    .tasks
                    .iter()
                    .filter(|task| task.origin == origin && active(task))
                    .count()
                    >= usize::from(if is_cs2 || origin == TaskOrigin::MonitorHistory {
                        1
                    } else {
                        spec.concurrency
                    })
                {
                    if let Some(request) = &finance
                        && request.updating()
                        && let Some(task) = tasks
                            .tasks
                            .iter()
                            .find(|task| task.updating && active(task))
                    {
                        return Ok(Started::AlreadyRunning(task.id.clone()));
                    }
                    return Err(EngineError::new(
                        "ENGINE_BUSY",
                        if finance.is_some() {
                            "金融引擎正在运行，请稍后重试"
                        } else if is_cs2 {
                            "CS2 引擎已有任务运行，请在当前任务结束后再试"
                        } else {
                            "引擎已达到并发上限"
                        },
                    ));
                }
                let (paths, exec_paths) = if is_cs2 {
                    tasks.cs2_paths.paths(&params, &module.data_dir)?
                } else {
                    selected_paths(tasks, &params)?
                };
                let executable = verify_engine(&module.install_dir, spec)?;
                #[cfg(not(windows))]
                {
                    let _ = (executable, paths, exec_paths);
                    Err("本地引擎目前只支持 Windows".into())
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    let monitor_history = id == ARGUS_ID
                        && matches!(
                            params.input.get("command").and_then(Value::as_str),
                            Some("history" | "history_moment" | history::SAMPLE_COMMAND)
                        );
                    if monitor_history && !module.supports_monitor_history() {
                        return Err("当前系统监控模块版本不支持本机历史".into());
                    }
                    // 校验后直到进程成功创建，禁止覆盖或删除引擎文件。
                    let _file = std::fs::OpenOptions::new()
                        .read(true)
                        .share_mode(1)
                        .open(&executable)
                        .map_err(|_| "无法锁定待启动的引擎文件")?;
                    let executable = verify_engine(&module.install_dir, spec)?;
                    let run = finance
                        .as_ref()
                        .map(|request| FinanceRun::prepare(app, request))
                        .transpose()?;
                    module.ensure_runtime_dirs()?;
                    let cs2_extract = is_cs2 && params.input["operation"] == "archive_extract";
                    let capture_cs2 = if is_cs2 {
                        let import = if cs2_extract {
                            Some(
                                tasks
                                    .cs2_paths
                                    .begin_import(&params.paths[0], &module.cache_dir)?,
                            )
                        } else {
                            None
                        };
                        let demo = params
                            .paths
                            .first()
                            .and_then(|handle| tasks.cs2_paths.imported_directory(handle));
                        Some(Cs2Capture { import, demo })
                    } else {
                        None
                    };
                    let cs2_output = if is_cs2 && params.input["operation"] == "record" {
                        paths.get(1).cloned()
                    } else {
                        None
                    };
                    let control = if is_cs2 {
                        Some(Arc::new(
                            RunControl::new(&module.cache_dir, None)
                                .map_err(|_| "无法创建 CS2 引擎临时目录")?,
                        ))
                    } else {
                        run.as_ref().map(|run| run.control.clone())
                    };
                    let mut payload = run.as_ref().map(FinanceRun::input).unwrap_or_else(|| {
                        json!({
                            "input": params.input, "paths": paths, "execPaths": exec_paths,
                        })
                    });
                    if let Some(capture) = &capture_cs2
                        && let Some(directory) = capture
                            .import
                            .as_ref()
                            .map(|import| &import.directory)
                            .or(capture.demo.as_ref())
                    {
                        payload["archiveDirectory"] = json!(directory.path());
                    }
                    let mut environment = run
                        .as_ref()
                        .map(|run| run.environment().to_vec())
                        .unwrap_or_default();
                    if monitor_history {
                        environment.push((
                            "WORKBENCH_MONITOR_HISTORY_PATH",
                            module.monitor_history_path()?.into_os_string(),
                        ));
                    }
                    if is_cs2 && let Some(control) = &control {
                        let cancel_file = control.cancel_file();
                        payload["cancelFile"] = json!(cancel_file);
                        let scratch = cancel_file.parent().ok_or("找不到 CS2 引擎临时目录")?;
                        environment.extend([
                            ("TEMP", scratch.as_os_str().to_owned()),
                            ("TMP", scratch.as_os_str().to_owned()),
                        ]);
                        for key in ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramData"] {
                            if let Some(value) = std::env::var_os(key) {
                                environment.push((key, value));
                            }
                        }
                    }
                    let mut input = serde_json::to_vec(&payload).map_err(|_| "引擎输入无效")?;
                    if input.len() >= MAX_LINE {
                        return Err("引擎输入超过 64 KiB".into());
                    }
                    input.push(b'\n');
                    let windows_job::Process {
                        job,
                        process,
                        stdin,
                        stdout,
                        stderr,
                    } = windows_job::launch(
                        &executable,
                        &module.data_dir,
                        run.as_ref().map_or(&[], |run| run.arguments.as_slice()),
                        &environment,
                        windows_job::LaunchOptions {
                            capture_stderr: run.is_some(),
                            allow_recovery_breakaway: is_cs2,
                        },
                    )
                    .map_err(|_| {
                        EngineError::new(
                            "ENGINE_START_FAILED",
                            "无法将模块引擎作为 Windows Job 启动",
                        )
                    })?;
                    let updating = run.as_ref().is_some_and(|run| run.updating);
                    let job = Arc::new(job);
                    let status = Arc::new(SharedStatus::default());
                    let worker_status = status.clone();
                    let worker_job = job.clone();
                    let worker_app = app.clone();
                    let worker_control = control.clone();
                    std::thread::Builder::new()
                        .spawn(move || {
                            capture(
                                worker_app,
                                process,
                                stdin,
                                stdout,
                                stderr,
                                input,
                                worker_status,
                                worker_job,
                                run,
                                worker_control,
                                capture_cs2,
                                origin,
                            )
                        })
                        .map_err(|_| "无法创建引擎监控线程")?;
                    if !is_cs2 {
                        for handle in params.paths.iter().chain(&params.exec_paths) {
                            tasks.paths.remove(handle);
                        }
                    }
                    if origin == TaskOrigin::MonitorHistory {
                        tasks
                            .tasks
                            .retain(|task| task.origin != TaskOrigin::MonitorHistory);
                    } else if tasks
                        .tasks
                        .iter()
                        .filter(|task| task.origin == TaskOrigin::Module)
                        .count()
                        >= MAX_TASKS
                        && let Some(index) = tasks
                            .tasks
                            .iter()
                            .position(|task| task.origin == TaskOrigin::Module && !active(task))
                    {
                        tasks.tasks.remove(index);
                    }
                    let task = Task {
                        id: Uuid::new_v4().to_string(),
                        origin,
                        status,
                        job,
                        control,
                        cs2_output,
                        cs2_extract,
                        updating,
                    };
                    tasks.tasks.push_back(task.clone());
                    Ok(Started::Task(task))
                }
            })())
        })
        .map_err(access_error)??;
    if let Started::Task(task) = &started
        && finance.as_ref().is_some_and(|request| !request.updating())
    {
        let status = task.status.wait()?;
        if status.state != State::Succeeded {
            return Err(status
                .error
                .clone()
                .unwrap_or_else(|| EngineError::new("ENGINE_EXIT", "测试连接未完成")));
        }
    }
    Ok(started)
}

fn call(app: &AppHandle, id: &str, method: &str, params: Value) -> Result<Value, EngineError> {
    if method == "start" {
        let params = serde_json::from_value(params).map_err(|_| "引擎启动参数无效")?;
        return match start_task(app, id, params, TaskOrigin::Module)? {
            Started::AlreadyRunning(id) => Ok(json!({ "taskId": id, "alreadyRunning": true })),
            Started::Task(task) => Ok(json!({ "taskId": task.id })),
        };
    }
    app.state::<ModuleState>()
        .with_active(id, "engine", |module| {
            Ok((|| -> Result<Value, EngineError> {
                if id == FINANCE_ID && !module.grants.iter().any(|grant| grant == "finance") {
                    return Err(EngineError::new("PERMISSION_DENIED", "金融指标权限已撤销"));
                }
                if method == "probe" {
                    let probe_cs2 = params == json!({"cs2": true});
                    if probe_cs2 {
                        cs2::require(id, &module.grants, true)?;
                    } else if params != json!({}) {
                        return Err("引擎探测不接受参数".into());
                    }
                    let spec = module
                        .manifest
                        .engine
                        .as_ref()
                        .ok_or("模块未声明本地引擎")?;
                    let mut result = match verify_engine(&module.install_dir, spec) {
                        Ok(_) if cfg!(windows) => json!({ "available": true }),
                        Ok(_) => {
                            json!({ "available": false, "error": "本地引擎目前只支持 Windows" })
                        }
                        Err(error) => json!({ "available": false, "error": error }),
                    };
                    if probe_cs2 && result["available"] == true {
                        let state = app.state::<EngineState>();
                        let mut all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                        let tasks = all.entry(id.to_owned()).or_default();
                        result["cs2"] = tasks.cs2_paths.probe(&module.data_dir)?;
                    }
                    return Ok(result);
                }
                let shortcut = id == FINANCE_ID && method == "cancel" && params == json!({});
                let (task_id, output_path) = if method == "openOutput" {
                    cs2::require(id, &module.grants, false)?;
                    let parsed: OpenOutputParams =
                        serde_json::from_value(params).map_err(|_| "成品打开请求无效")?;
                    (Some(parsed.task_id), parsed.path)
                } else if shortcut {
                    (None, None)
                } else {
                    let parsed: TaskParams =
                        serde_json::from_value(params).map_err(|_| "引擎任务参数无效")?;
                    (Some(parsed.task_id), None)
                };
                let state = app.state::<EngineState>();
                let all = state.modules.lock().map_err(|_| "引擎状态不可用")?;
                let task = all.get(id).and_then(|module| {
                    module.tasks.iter().find(|task| {
                        task.origin == TaskOrigin::Module
                            && task_id.as_ref().map_or_else(
                                || task.updating && active(task),
                                |task_id| task.id == *task_id,
                            )
                    })
                });
                let Some(task) = task else {
                    return if shortcut {
                        Ok(Value::Null)
                    } else {
                        Err(EngineError::new("NOT_FOUND", "引擎任务不存在"))
                    };
                };
                let mut status = task.status.state.lock().map_err(|_| "引擎任务状态不可用")?;
                match method {
                    "progress" => Ok(status.snapshot()),
                    "logs" => Ok(json!(status.logs)),
                    "cancel" => {
                        cancel(task, &mut status)?;
                        Ok(Value::Null)
                    }
                    "openOutput" => {
                        if status.state == State::Running {
                            return Err(EngineError::new("ENGINE_BUSY", "录制任务还未结束"));
                        }
                        let folder = task.cs2_output.as_ref().ok_or("任务没有成品路径授权")?;
                        let result = status.result.as_ref().ok_or("任务没有已发布的成品")?;
                        cs2::open_result(app, folder, result, output_path.as_deref())
                    }
                    _ => Err("未知引擎方法".into()),
                }
            })())
        })
        .map_err(access_error)?
}

#[tauri::command]
pub async fn module_engine_call(
    window: WebviewWindow,
    id: String,
    method: String,
    params: Value,
) -> Result<Value, EngineError> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || call(&app, &id, &method, params))
        .await
        .map_err(|_| "引擎服务不可用")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_stop_and_exit_release_path_authorizations_without_deleting_a_leased_demo() {
        let fixture = tempfile::tempdir().unwrap();
        let module = fixture.path().join("module");
        let cache = module.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let data = module.join("data");
        let archive = fixture.path().join("fixture.zip");
        std::fs::write(&archive, b"synthetic").unwrap();
        let mut tasks = ModuleTasks::default();
        let selection = tasks.accept_cs2_demo(&archive, &data, false).unwrap();
        let import = tasks
            .cs2_paths
            .begin_import(selection["handle"].as_str().unwrap(), &cache)
            .unwrap();
        let path = import.directory.path().join("demo.dem");
        std::fs::write(&path, b"PBDEMS2\0synthetic").unwrap();
        let mut result = json!({"archiveExtract": {"name": "fixture.dem"}});
        tasks.cs2_paths.finish_import(import, &mut result).unwrap();
        let handle = result["archiveExtract"]["demo"]["handle"].as_str().unwrap();
        let active_capture = tasks.cs2_paths.imported_directory(handle).unwrap();

        tasks.clear_paths();
        assert!(tasks.cs2_paths.imported_directory(handle).is_none());
        assert!(path.is_file());
        drop(active_capture);
        assert!(!path.exists());
        assert!(archive.is_file());
    }

    #[cfg(windows)]
    #[test]
    fn demo_drop_allows_background_tasks_but_blocks_recording_and_shutdown() {
        let fixture = tempfile::tempdir().unwrap();
        let demo = fixture.path().join("fixture.dem");
        std::fs::write(&demo, b"synthetic").unwrap();
        let module = fixture.path().join("module");
        std::fs::create_dir(&module).unwrap();
        let data = module.join("data");
        let background = Task {
            id: "synthetic".into(),
            origin: TaskOrigin::Module,
            status: Arc::new(SharedStatus::default()),
            job: Arc::new(windows_job::Job::empty_for_test()),
            control: None,
            cs2_output: None,
            cs2_extract: false,
            updating: false,
        };
        let mut tasks = ModuleTasks::default();
        tasks.tasks.push_back(background);
        assert!(active(&tasks.tasks[0]));
        let selection = tasks.accept_cs2_demo(&demo, &data, false).unwrap();
        assert_eq!(selection["name"], "fixture.dem");
        assert!(Uuid::parse_str(selection["handle"].as_str().unwrap()).is_ok());

        tasks.tasks[0].cs2_extract = true;
        let error = tasks.accept_cs2_demo(&demo, &data, false).unwrap_err();
        assert_eq!(error.code, "ENGINE_BUSY");
        assert_eq!(error.message, "正在解压，请稍候或先取消");
        tasks.tasks[0].cs2_extract = false;
        tasks.tasks[0].cs2_output = Some(fixture.path().join("output"));
        assert_eq!(
            tasks.accept_cs2_demo(&demo, &data, false).unwrap_err().code,
            "ENGINE_BUSY"
        );
        tasks.tasks[0].status.state.lock().unwrap().state = State::Succeeded;
        assert!(tasks.accept_cs2_demo(&demo, &data, false).is_ok());
        assert_eq!(
            tasks.accept_cs2_demo(&demo, &data, true).unwrap_err().code,
            "ENGINE_BUSY"
        );
        tasks.stopping = Some(Uuid::new_v4());
        assert_eq!(
            tasks.accept_cs2_demo(&demo, &data, false).unwrap_err().code,
            "ENGINE_BUSY"
        );
    }

    #[test]
    fn output_limit_rejects_oversize_line_without_retaining_it() {
        let input = vec![b'x'; MAX_LINE + 1];
        let mut line = Vec::new();
        assert!(read_event(&mut BufReader::new(&input[..]), &mut line).is_err());
        assert!(line.len() <= MAX_LINE);
    }

    #[test]
    fn official_finance_completion_with_full_history_has_a_separate_bounded_limit() {
        let value = json!({ "type": "done", "status": "ok", "new_dates": {
            "valuation.test": vec!["20261123"; 6_000],
        } });
        let mut input = serde_json::to_vec(&value).unwrap();
        input.push(b'\n');
        assert!(input.len() > MAX_LINE);
        let mut line = Vec::new();
        assert!(read_event(&mut BufReader::new(input.as_slice()), &mut line).is_err());
        assert!(
            read_bounded_event(
                &mut BufReader::new(input.as_slice()),
                &mut line,
                MAX_FINANCE_LINE
            )
            .unwrap()
        );
        assert_eq!(serde_json::from_slice::<Value>(&line).unwrap(), value);
    }

    #[test]
    fn finance_output_redacts_secret_after_json_escapes_are_decoded() {
        let mut value: Value = serde_json::from_str(r#"{"type":"error","code":"TOKEN_INVALID","message":"token \u0073ynthetic", "raw":{"synthetic": ["prefix synthetic"]}}"#).unwrap();
        redact_output(&mut value, "synthetic");
        let error = EngineError::diagnostic(&value);
        assert_eq!(error.code, "TOKEN_INVALID");
        assert_eq!(error.message, "token [已隐藏]");
        assert!(!value.to_string().contains("synthetic"));
    }

    #[cfg(windows)]
    #[test]
    fn verify_timeout_requests_stop_and_background_timeout_forces_a_nonresponsive_job() {
        let fixture = tempfile::tempdir().unwrap();
        let source = fixture.path().join("fixture.rs");
        let executable = fixture.path().join("fixture.exe");
        std::fs::write(
            &source,
            r#"
use std::{path::PathBuf, time::Duration};
fn main() {
    let mut args = std::env::args_os().skip(1);
    if args.next().unwrap() == "ignore" {
        std::thread::sleep(Duration::from_secs(30));
    } else {
        let flag = PathBuf::from(args.next().unwrap());
        while !flag.is_file() { std::thread::sleep(Duration::from_millis(10)); }
    }
}
"#,
        )
        .unwrap();
        assert!(
            std::process::Command::new("rustc")
                .arg(&source)
                .arg("-o")
                .arg(&executable)
                .status()
                .unwrap()
                .success()
        );
        for (behavior, code) in [("graceful", 0), ("ignore", 1)] {
            let control = RunControl::new(fixture.path(), None).unwrap();
            let args = [behavior.into(), control.cancel_file().into_os_string()];
            let process = windows_job::launch(
                &executable,
                fixture.path(),
                &args,
                &[],
                windows_job::LaunchOptions::default(),
            )
            .unwrap();
            let (exit, timed_out) = wait_for_engine(
                &process.process,
                &process.job,
                Some(&control),
                Some(Duration::from_millis(75)),
                Duration::from_millis(650),
            );
            assert_eq!((exit, timed_out), (Some(code), true), "{behavior}");
            assert!(control.cancel_file().is_file());
            let scratch = control.cancel_file().parent().unwrap().to_owned();
            drop(control);
            assert!(!scratch.exists());
        }

        let process = windows_job::launch(
            &executable,
            fixture.path(),
            &["ignore".into()],
            &[],
            windows_job::LaunchOptions::default(),
        )
        .unwrap();
        assert_eq!(
            wait_for_engine(
                &process.process,
                &process.job,
                None,
                Some(Duration::from_millis(75)),
                Duration::ZERO,
            ),
            (Some(1), true)
        );
    }

    #[test]
    fn logs_keep_only_host_labels_and_cap_entries() {
        let mut status = TaskStatus::default();
        for _ in 0..150 {
            status.event(
                json!({ "type": "warning", "message": "synthetic-secret" }),
                false,
            );
        }
        status.event(
            json!({ "type": "error", "message": "synthetic-secret" }),
            false,
        );
        assert_eq!(status.logs.len(), 128);
        assert!(!format!("{:?}", status.logs).contains("synthetic-secret"));
        assert_eq!(status.error.unwrap().message, "引擎报告错误");
    }

    #[test]
    fn cs2_progress_keeps_only_bounded_structured_warnings() {
        let mut status = TaskStatus::default();
        let warning = |take: u32| {
            json!({
                "type": "warning",
                "code": "CS2_BATCH_TAKE",
                "highlightId": 4,
                "perspective": "victim",
                "take": take,
                "reason": "armed_crosshair",
                "message": "synthetic-secret",
                "unexpected": "ignored",
            })
        };
        status.event(warning(1), false);
        status.event(warning(0), true);
        let mut invalid = warning(1);
        invalid["reason"] = json!("synthetic-secret");
        status.event(invalid, true);
        status.event(
            json!({"type": "warning", "code": "RECORD_NOTICE", "message": "synthetic-secret"}),
            true,
        );
        assert!(status.snapshot().get("warnings").is_none());

        for take in 1..=(MAX_WARNINGS + 1) as u32 {
            status.event(warning(take), true);
        }
        status.state = State::Cancelled;
        let snapshot = status.snapshot();
        let warnings = snapshot["warnings"].as_array().unwrap();
        assert_eq!(warnings.len(), MAX_WARNINGS);
        assert_eq!(
            warnings[0],
            json!({
                "code": "CS2_BATCH_TAKE",
                "highlightId": 4,
                "perspective": "victim",
                "take": 2,
                "reason": "armed_crosshair",
            })
        );
        assert_eq!(warnings[MAX_WARNINGS - 1]["take"], json!(MAX_WARNINGS + 1));
        assert!(!snapshot.to_string().contains("synthetic-secret"));
        assert!(status.logs.iter().all(|log| *log == "引擎报告警告"));
    }

    #[test]
    fn progress_keeps_current_and_valid_error_survives_failed_done() {
        let mut status = TaskStatus::default();
        status.event(
            json!({ "type":"progress", "done":1, "total":3, "current":"20261120" }),
            false,
        );
        status.event(
            json!({ "type":"error", "code":"TOKEN_INVALID", "message":"Tushare token 无效" }),
            false,
        );
        status.event(json!({ "type":"done", "status":"failed" }), false);
        let actual = status.snapshot();
        assert_eq!(
            actual["progress"],
            json!({ "done":1, "total":3, "current":"20261120" })
        );
        assert_eq!(
            actual["error"],
            json!({ "code":"TOKEN_INVALID", "message":"Tushare token 无效" })
        );
        assert!(status.logs.iter().all(|log| !log.contains("Tushare")));
    }

    #[test]
    fn error_codes_and_messages_are_bounded() {
        for invalid in ["lowercase", "BAD-CODE", "A1", "", &"A".repeat(41)] {
            let error = EngineError::diagnostic(&json!({ "code":invalid, "message":"不显示" }));
            assert_eq!(
                (error.code.as_str(), error.message.as_str()),
                ("ENGINE_ERROR", "引擎报告错误")
            );
        }
        let error = EngineError::diagnostic(
            &json!({ "code":"PERMISSION_DENIED", "message":format!("\u{001b}{}", "积".repeat(450)) }),
        );
        assert_eq!(error.code, "PERMISSION_DENIED");
        assert_eq!(error.message, "积".repeat(400));
    }

    #[test]
    fn path_handles_are_scoped_expiring_and_cannot_repeat() {
        let mut one = ModuleTasks::default();
        one.paths.insert(
            "test".into(),
            SelectedPath {
                path: PathBuf::from("fixture.txt"),
                expiry: Instant::now() + PATH_TTL,
            },
        );
        let mut params = StartParams {
            input: Value::Null,
            paths: vec!["test".into()],
            exec_paths: vec![],
        };
        assert!(selected_paths(&mut one, &params).is_ok());
        assert!(selected_paths(&mut ModuleTasks::default(), &params).is_err());
        params.exec_paths.push("test".into());
        assert!(selected_paths(&mut one, &params).is_err());
        params.exec_paths.clear();
        one.paths.get_mut("test").unwrap().expiry = Instant::now();
        assert!(selected_paths(&mut one, &params).is_err());
    }
}
