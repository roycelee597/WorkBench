mod installation;
mod window;

use serde::Serialize;
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use window::{Bounds, LayoutResult, Recovery, Snapshot, WindowIdentity};
use windows_sys::Win32::Foundation::HWND;

const JOURNAL: &str = "argus-overlay-restore.json";
const LOCK_TIMEOUT: &str = "窗口正在切换，请稍后重试。";
const NOT_ISOLATED: &str = "请用 prepare_module_check 创建的隔离 WorkBench 实例进行试验。";

#[derive(Default)]
struct OverlayState {
    current: Mutex<Runtime>,
    generation: AtomicU64,
    layout_epoch: AtomicU64,
    layout_busy: AtomicBool,
    scale_epoch: AtomicU64,
}

#[derive(Default)]
struct Runtime {
    starting: Option<u64>,
    session: Option<Snapshot>,
    bounds: Option<Bounds>,
    host_hidden: bool,
    crop_height: Option<u32>,
    notice: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    crop_height: Option<u32>,
}

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("argus-overlay")
        .setup(|app, _api| {
            app.manage(OverlayState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #![plugin(argus_overlay)]
            argus_overlay_status,
            argus_overlay_start,
            argus_overlay_update,
            argus_overlay_stop,
            argus_overlay_crop,
        ])
        .build()
}

fn state_lock(state: &OverlayState) -> MutexGuard<'_, Runtime> {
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
        return Err("只有主窗口可以使用 Argus 覆盖试验。".into());
    }
    isolation_root(window.app_handle())
        .map(|root| root.join(JOURNAL))
        .ok_or_else(|| NOT_ISOLATED.into())
}

fn status(runtime: &Runtime, path: &Path, host: HWND) -> OverlayStatus {
    let state = if runtime.starting.is_some() {
        "starting"
    } else if let Some(saved) = runtime.session {
        if !saved.is_overlaid(host) {
            "recovery-required"
        } else if window::visible(saved.hwnd()) && !runtime.host_hidden {
            "overlaid"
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
    OverlayStatus {
        state,
        message: runtime.notice.clone(),
        crop_height: runtime.crop_height,
    }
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
    runtime.crop_height = None;
    runtime.notice = match result {
        Recovery::Restored => None,
        Recovery::ProcessExited => Some("记录中的 Argus 进程已退出，过期还原记录已清除。".into()),
    };
    Ok(())
}

pub fn recover_on_startup(app: &AppHandle) {
    let Some(path) = isolation_root(app)
        .map(|root| root.join(JOURNAL))
        .filter(|path| path.exists())
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<OverlayState>();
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

pub fn restore_for_main(app: &AppHandle) -> Result<(), String> {
    let Some(path) = isolation_root(app).map(|root| root.join(JOURNAL)) else {
        return Ok(());
    };
    let state = app.state::<OverlayState>();
    // 先废弃等待窗口的任务。close 可能由 Win32 操作同步重入，不等待互斥锁。
    state.generation.fetch_add(1, Ordering::SeqCst);
    let mut runtime = state.current.try_lock().map_err(|_| LOCK_TIMEOUT)?;
    runtime.starting = None;
    restore_record(&mut runtime, &path).inspect_err(|message| {
        runtime.notice = Some(message.clone());
    })
}

pub fn has_live_overlay(app: &AppHandle) -> bool {
    let state = app.state::<OverlayState>();
    match state.current.try_lock() {
        Ok(runtime) => runtime.session.is_some_and(Snapshot::is_marked),
        Err(_) => true,
    }
}

fn sync_window(runtime: &mut Runtime, host: HWND, force_show: bool) -> Result<(), String> {
    if let Some(saved) = runtime.session {
        let show = force_show || runtime.host_hidden;
        let result = saved.layout(host, runtime.bounds, show, runtime.crop_height)?;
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

pub fn sync_for_window(window: &tauri::Window) {
    if window.label() != "main" {
        return;
    }
    let app = window.app_handle();
    let state = app.state::<OverlayState>();
    if let Ok(runtime) = state.current.try_lock()
        && runtime.session.is_none()
    {
        return;
    }
    state.layout_epoch.fetch_add(1, Ordering::SeqCst);
    if state.layout_busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<OverlayState>();
        loop {
            let epoch = state.layout_epoch.load(Ordering::SeqCst);
            if let Some(host) = app
                .get_webview_window("main")
                .and_then(|window| window.hwnd().ok())
            {
                let _ = sync_window(&mut state_lock(&state), host.0, false);
            }
            // 事件重叠时只处理最新位置，最后一次移动仍会执行。
            state.layout_busy.store(false, Ordering::SeqCst);
            if epoch == state.layout_epoch.load(Ordering::SeqCst)
                || state.layout_busy.swap(true, Ordering::SeqCst)
            {
                break;
            }
        }
    });
}

pub fn sync_after_scale_change(window: &tauri::Window) {
    sync_for_window(window);
    if window.label() != "main" {
        return;
    }
    let app = window.app_handle();
    let state = app.state::<OverlayState>();
    if let Ok(runtime) = state.current.try_lock()
        && runtime.session.is_none()
    {
        return;
    }
    let ticket = state.generation.load(Ordering::SeqCst);
    let epoch = state
        .scale_epoch
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<OverlayState>();
        // Argus 收到 WM_DPICHANGED 后可能覆盖第一帧坐标，等它处理完再校正。
        for delay in [70, 170] {
            thread::sleep(Duration::from_millis(delay));
            let Some(host) = app
                .get_webview_window("main")
                .and_then(|window| window.hwnd().ok())
            else {
                return;
            };
            let runtime = state_lock(&state);
            if state.generation.load(Ordering::SeqCst) != ticket
                || state.scale_epoch.load(Ordering::SeqCst) != epoch
            {
                return;
            }
            if let Some(saved) = runtime.session
                && !runtime.host_hidden
                && window::visible(saved.hwnd())
            {
                let _ = saved.layout(host.0, runtime.bounds, false, runtime.crop_height);
            }
        }
    });
}

fn wait_window(
    state: &OverlayState,
    ticket: u64,
    exe: &Path,
) -> Result<(WindowIdentity, bool), String> {
    let running = window::running(exe)?;
    if running.is_none() {
        if state.generation.load(Ordering::SeqCst) != ticket {
            return Err("覆盖请求已取消。".into());
        }
        // 启动后即放开进程句柄。退出试验不会等待或结束 Argus。
        Command::new(exe)
            .current_dir(exe.parent().ok_or("Argus 安装目录无效。")?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "无法启动登记的 Argus 程序。")?;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if state.generation.load(Ordering::SeqCst) != ticket {
            return Err("覆盖请求已取消。".into());
        }
        let live = window::running(exe)?;
        if let Some(pid) = live
            && let Some(hwnd) = window::main_window(pid)?
        {
            return Ok((hwnd, running.is_some()));
        }
        if Instant::now() >= deadline {
            return Err("等待 Argus 主窗口超时。请确认独立窗口可以正常打开。".into());
        }
        thread::sleep(Duration::from_millis(120));
    }
}

fn start(window: WebviewWindow, bounds: Bounds) -> Result<OverlayStatus, String> {
    bounds.check()?;
    let path = journal(&window)?;
    let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
    let state = window.state::<OverlayState>();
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
            .overlay(host, &exe)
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
async fn argus_overlay_start(
    window: WebviewWindow,
    bounds: Bounds,
) -> Result<OverlayStatus, String> {
    tauri::async_runtime::spawn_blocking(move || start(window, bounds))
        .await
        .map_err(|_| "Argus 覆盖任务中断。")?
}

#[tauri::command]
async fn argus_overlay_status(window: WebviewWindow) -> Result<OverlayStatus, String> {
    let path = journal(&window)?;
    let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
    Ok(status(
        &state_lock(&window.state::<OverlayState>()),
        &path,
        host,
    ))
}

#[tauri::command]
async fn argus_overlay_update(
    window: WebviewWindow,
    bounds: Option<Bounds>,
) -> Result<OverlayStatus, String> {
    if let Some(bounds) = &bounds {
        bounds.check()?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = journal(&window)?;
        let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
        let state = window.state::<OverlayState>();
        let mut runtime = state_lock(&state);
        runtime.bounds = bounds;
        sync_window(&mut runtime, host, false)?;
        Ok(status(&runtime, &path, host))
    })
    .await
    .map_err(|_| "Argus 窗口同步任务中断。")?
}

#[tauri::command]
async fn argus_overlay_stop(window: WebviewWindow) -> Result<OverlayStatus, String> {
    let path = journal(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        restore_for_main(&app)?;
        let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
        Ok(status(
            &state_lock(&app.state::<OverlayState>()),
            &path,
            host,
        ))
    })
    .await
    .map_err(|_| "Argus 还原任务中断。")?
}

#[tauri::command]
async fn argus_overlay_crop(
    window: WebviewWindow,
    height: Option<u32>,
) -> Result<OverlayStatus, String> {
    if height.is_some_and(|height| !(24..=70).contains(&height)) {
        return Err("标题栏裁剪高度需要在 24 到 70 之间。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = journal(&window)?;
        let host = window.hwnd().map_err(|_| "无法获取 WorkBench 主窗口。")?.0;
        let state = window.state::<OverlayState>();
        let mut runtime = state_lock(&state);
        if runtime.session.is_none() || runtime.bounds.is_none() {
            return Err("请在覆盖区域可见时试验裁剪。".into());
        }
        let previous = std::mem::replace(&mut runtime.crop_height, height);
        if let Err(error) = sync_window(&mut runtime, host, false) {
            runtime.crop_height = previous;
            let _ = sync_window(&mut runtime, host, false);
            return Err(error);
        }
        Ok(status(&runtime, &path, host))
    })
    .await
    .map_err(|_| "Argus 标题栏裁剪任务中断。")?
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
