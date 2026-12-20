mod installation;
mod window;

use serde::Serialize;
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use window::{Bounds, LayoutResult, Recovery, Snapshot};
use windows_sys::Win32::Foundation::HWND;

const JOURNAL: &str = "argus-embed-restore.json";
const LOCK_TIMEOUT: &str = "窗口正在切换，请稍后重试。";
const NOT_ISOLATED: &str = "请用 prepare_module_check 创建的隔离 WorkBench 实例进行试验。";

#[derive(Default)]
pub struct EmbedState {
    current: Mutex<Runtime>,
    generation: AtomicU64,
}

#[derive(Default)]
struct Runtime {
    starting: Option<u64>,
    session: Option<Snapshot>,
    bounds: Option<Bounds>,
    host_hidden: bool,
    notice: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedStatus {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

impl EmbedStatus {
    fn new(state: &'static str, message: Option<String>) -> Self {
        Self { state, message }
    }
}

fn state_lock(state: &EmbedState) -> MutexGuard<'_, Runtime> {
    state
        .current
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn isolation_root(app: &AppHandle) -> Option<PathBuf> {
    use tauri::utils::config::AppDirectoriesOverride;

    let suffix = app
        .config()
        .identifier
        .strip_prefix("com.royce.workbench.cs2-check-")?;
    if !(3..=16).contains(&suffix.len())
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return None;
    }
    let AppDirectoriesOverride::Root(root) = app.config().app.app_directories_override.as_ref()?
    else {
        return None;
    };
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(3)?;
    let relative = PathBuf::from("dist")
        .join(format!("cs2-module-check-{suffix}"))
        .join("app");
    // 检查原始目标后才解析实体路径，避免触及任何正式数据目录。
    if *root != repo.join(&relative) {
        return None;
    }
    let rooted = fs::canonicalize(repo).ok()?.join(relative);
    let data = fs::canonicalize(root).ok()?;
    (data == rooted && data.is_dir()).then_some(data)
}

pub fn enabled(app: &AppHandle) -> bool {
    isolation_root(app).is_some()
}

fn journal(window: &WebviewWindow) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("只有主窗口可以使用 Argus 嵌入试验。".into());
    }
    isolation_root(window.app_handle())
        .map(|root| root.join(JOURNAL))
        .ok_or_else(|| NOT_ISOLATED.into())
}

fn status(runtime: &Runtime, path: &Path, host: HWND) -> EmbedStatus {
    let state = if runtime.starting.is_some() {
        "starting"
    } else if let Some(saved) = runtime.session {
        if !saved.is_attached(host) {
            "recovery-required"
        } else if window::visible(saved.hwnd()) && !runtime.host_hidden {
            "embedded"
        } else {
            "hidden"
        }
    } else if path.exists() {
        "recovery-required"
    } else if installation::locate().is_some() {
        "idle"
    } else {
        "unavailable"
    };
    EmbedStatus::new(state, runtime.notice.clone())
}

fn write_record(path: &Path, saved: &Snapshot) -> Result<(), String> {
    const WRITE_FAILED: &str = "无法写入 Argus 窗口的还原记录。";
    let dir = path.parent().ok_or("还原记录目录不存在。")?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|_| WRITE_FAILED)?;
    serde_json::to_writer(file.as_file_mut(), saved).map_err(|_| WRITE_FAILED)?;
    file.flush().map_err(|_| WRITE_FAILED)?;
    file.as_file().sync_all().map_err(|_| WRITE_FAILED)?;
    file.persist_noclobber(path).map_err(|_| WRITE_FAILED)?;
    Ok(())
}

fn read_record(path: &Path) -> Result<Option<Snapshot>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取 Argus 窗口的还原记录。".into()),
    };
    if !metadata.is_file() || metadata.len() > 4096 {
        return Err("Argus 窗口的还原记录无效。".into());
    }
    let data = fs::read(path).map_err(|_| "无法读取 Argus 窗口的还原记录。")?;
    serde_json::from_slice(&data)
        .map(Some)
        .map_err(|_| "Argus 窗口的还原记录无效。".into())
}

fn restore_record(runtime: &mut Runtime, path: &Path) -> Result<(), String> {
    let saved = if let Some(saved) = runtime.session {
        Some(saved)
    } else {
        read_record(path)?
    };
    let Some(saved) = saved else {
        return Ok(());
    };
    let exe = installation::locate().ok_or("当前无法核验登记的 Argus 程序，已保留还原记录。")?;
    let result = saved.restore(&exe)?;
    if let Err(error) = fs::remove_file(path)
        && error.kind() != ErrorKind::NotFound
    {
        return Err("窗口已处理，但无法清除 Argus 的还原记录。".into());
    }
    runtime.session = None;
    runtime.bounds = None;
    runtime.host_hidden = false;
    runtime.notice = match result {
        Recovery::Restored => None,
        Recovery::ProcessExited => Some("记录中的 Argus 进程已退出，过期还原记录已清除。".into()),
    };
    Ok(())
}

pub fn setup(app: &AppHandle) {
    let Some(path) = isolation_root(app)
        .map(|root| root.join(JOURNAL))
        .filter(|path| path.exists())
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<EmbedState>();
        let mut runtime = state_lock(&state);
        match restore_record(&mut runtime, &path) {
            Ok(()) if runtime.notice.is_none() => {
                runtime.notice = Some("已恢复上次试验留下的 Argus 窗口。".into());
            }
            Err(error) => runtime.notice = Some(error),
            _ => {}
        }
    });
}

pub fn restore(app: &AppHandle) -> Result<(), String> {
    let Some(path) = isolation_root(app).map(|root| root.join(JOURNAL)) else {
        return Ok(());
    };
    let state = app.state::<EmbedState>();
    // 先废弃等待窗口的任务。close 可能由 Win32 操作同步重入，不等待互斥锁。
    state.generation.fetch_add(1, Ordering::SeqCst);
    let mut runtime = state.current.try_lock().map_err(|_| LOCK_TIMEOUT)?;
    runtime.starting = None;
    restore_record(&mut runtime, &path).inspect_err(|message| {
        runtime.notice = Some(message.clone());
    })
}

pub fn has_live_attachment(app: &AppHandle) -> bool {
    let Some(host) = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
    else {
        return false;
    };
    let state = app.state::<EmbedState>();
    match state.current.try_lock() {
        Ok(runtime) => runtime
            .session
            .is_some_and(|saved| saved.is_attached(host.0)),
        Err(_) => true,
    }
}

fn sync_window(runtime: &mut Runtime, host: HWND, force_show: bool) -> Result<(), String> {
    if let Some(saved) = runtime.session {
        let show = force_show || runtime.host_hidden;
        let result = saved.layout(host, runtime.bounds, show)?;
        runtime.host_hidden = needs_show(result, show);
    }
    Ok(())
}

fn needs_show(result: LayoutResult, requested: bool) -> bool {
    match result {
        LayoutResult::Hidden => true,
        LayoutResult::Placed => false,
        LayoutResult::Deferred => requested,
    }
}

pub fn window_changed(app: &AppHandle) {
    let state = app.state::<EmbedState>();
    if let Ok(runtime) = state.current.try_lock()
        && runtime.session.is_none()
    {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(host) = app
            .get_webview_window("main")
            .and_then(|window| window.hwnd().ok())
        else {
            return;
        };
        let state = app.state::<EmbedState>();
        if let Ok(mut runtime) = state.current.try_lock() {
            let _ = sync_window(&mut runtime, host.0, false);
        }
    });
}

fn wait_window(state: &EmbedState, ticket: u64, exe: &Path) -> Result<(HWND, bool), String> {
    let running = window::running(exe)?;
    if running.is_none() {
        if state.generation.load(Ordering::SeqCst) != ticket {
            return Err("嵌入请求已取消。".into());
        }
        // 启动后即放开进程句柄。退出试验不会等待或结束 Argus。
        Command::new(exe)
            .current_dir(exe.parent().ok_or("Argus 安装目录无效。")?)
            .spawn()
            .map_err(|_| "无法启动登记的 Argus 程序。")?;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if state.generation.load(Ordering::SeqCst) != ticket {
            return Err("嵌入请求已取消。".into());
        }
        let live = window::running(exe)?;
        if let Some(pid) = live
            && let Some(hwnd) = window::main_window(pid)
        {
            return Ok((hwnd, running.is_some()));
        }
        if Instant::now() >= deadline {
            return Err("等待 Argus 主窗口超时。请确认独立窗口可以正常打开。".into());
        }
        thread::sleep(Duration::from_millis(120));
    }
}

fn start(window: WebviewWindow, bounds: Bounds) -> Result<EmbedStatus, String> {
    bounds.check()?;
    let path = journal(&window)?;
    let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
    let state = window.state::<EmbedState>();
    let ticket = {
        let mut runtime = state_lock(&state);
        if runtime.session.is_some() {
            runtime.bounds = Some(bounds);
            runtime.notice = None;
            sync_window(&mut runtime, host, true)?;
            return Ok(status(&runtime, &path, host));
        }
        if runtime.starting.is_some() {
            return Ok(status(&runtime, &path, host));
        }
        restore_record(&mut runtime, &path)?;
        runtime.bounds = Some(bounds);
        let ticket = state
            .generation
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);
        runtime.starting = Some(ticket);
        runtime.notice = None;
        ticket
    };
    let exe = installation::locate();
    let found = exe
        .as_deref()
        .map(|exe| wait_window(&state, ticket, exe))
        .transpose();
    let mut runtime = state_lock(&state);
    if runtime.starting != Some(ticket) || state.generation.load(Ordering::SeqCst) != ticket {
        if runtime.starting == Some(ticket) {
            runtime.starting = None;
        }
        return Ok(status(&runtime, &path, host));
    }
    runtime.starting = None;
    if let (Some(exe), Some((hwnd, existed))) = (exe, found?) {
        let saved = Snapshot::capture(hwnd, host, &exe, existed)?;
        write_record(&path, &saved)?;
        runtime.session = Some(saved);
        runtime.host_hidden = true;
        if let Err(error) = saved
            .embed(host, &exe)
            .and_then(|()| sync_window(&mut runtime, host, true))
        {
            return match restore_record(&mut runtime, &path) {
                Ok(()) => Err(error),
                Err(rollback) => Err(format!("{error}。还原未完成：{rollback}")),
            };
        }
    }
    Ok(status(&runtime, &path, host))
}

#[tauri::command]
pub async fn argus_embed_start(
    window: WebviewWindow,
    bounds: Bounds,
) -> Result<EmbedStatus, String> {
    tauri::async_runtime::spawn_blocking(move || start(window, bounds))
        .await
        .map_err(|_| "Argus 嵌入任务中断。")?
}

#[tauri::command]
pub async fn argus_embed_status(window: WebviewWindow) -> Result<EmbedStatus, String> {
    let path = journal(&window)?;
    let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
    Ok(status(
        &state_lock(&window.state::<EmbedState>()),
        &path,
        host,
    ))
}

#[tauri::command]
pub async fn argus_embed_update(
    window: WebviewWindow,
    bounds: Option<Bounds>,
) -> Result<EmbedStatus, String> {
    if let Some(bounds) = &bounds {
        bounds.check()?;
    }
    let path = journal(&window)?;
    let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
    let state = window.state::<EmbedState>();
    let mut runtime = state_lock(&state);
    runtime.bounds = bounds;
    sync_window(&mut runtime, host, false)?;
    Ok(status(&runtime, &path, host))
}

#[tauri::command]
pub async fn argus_embed_stop(window: WebviewWindow) -> Result<EmbedStatus, String> {
    let path = journal(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        restore(&app)?;
        let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
        Ok(status(&state_lock(&app.state::<EmbedState>()), &path, host))
    })
    .await
    .map_err(|_| "Argus 还原任务中断。")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_dpi_retains_pending_visibility_change_until_layout_is_applied() {
        let hidden = needs_show(LayoutResult::Hidden, false);
        assert!(hidden);
        assert!(needs_show(LayoutResult::Deferred, hidden));
        assert!(needs_show(LayoutResult::Deferred, true));
        assert!(!needs_show(LayoutResult::Deferred, false));
        assert!(!needs_show(LayoutResult::Placed, hidden));
    }
}
