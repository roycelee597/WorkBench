use crate::module_runtime::{ARGUS_ID, ActiveModule, ModuleState, only_main};
use serde::Serialize;
use std::{
    ffi::OsString,
    fs,
    io::ErrorKind,
    path::PathBuf,
    sync::{Mutex, MutexGuard},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, async_runtime};

#[cfg(windows)]
mod windows;

const SERVICE_DIGEST: Option<&str> = option_env!("WB_DISK_SERVICE_SHA256");
const STATE_CHANGED: &str = "disk-enhanced-state-changed";

#[derive(Default)]
pub(crate) struct DiskOperations(Mutex<()>);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum DiskStatus {
    NotInstalled,
    Ready,
    Reauthorize,
    CleanupPending,
    Unavailable,
}

fn pending_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|_| "无法定位当前实例的工作台数据目录")?
        .join(".disk-service-removal"))
}

fn pending(app: &AppHandle) -> Result<bool, String> {
    match fs::symlink_metadata(pending_file(app)?) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err("无法读取增强数据清理状态".into()),
    }
}

fn change_pending(app: &AppHandle, value: bool) -> Result<(), String> {
    let path = pending_file(app)?;
    let result = if value {
        fs::File::create_new(&path).map(|_| ())
    } else {
        fs::remove_file(&path)
    };
    match result {
        Ok(()) => {
            let _ = app.emit_to("main", STATE_CHANGED, ());
            Ok(())
        }
        Err(err) if value && err.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(err) if !value && err.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法保存增强数据清理状态".into()),
    }
}

fn operation(state: &DiskOperations) -> Result<MutexGuard<'_, ()>, String> {
    state
        .0
        .try_lock()
        .map_err(|_| "增强数据操作正在进行，请稍后再试".into())
}

fn installed(app: &AppHandle) -> DiskStatus {
    #[cfg(windows)]
    return windows::status(&app.config().identifier, SERVICE_DIGEST);
    #[cfg(not(windows))]
    {
        let _ = app;
        DiskStatus::Unavailable
    }
}

#[tauri::command]
pub(crate) async fn disk_enhanced_status(window: WebviewWindow) -> Result<DiskStatus, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    async_runtime::spawn_blocking(move || {
        if pending(&app)? {
            return Ok(DiskStatus::CleanupPending);
        }
        Ok(installed(&app))
    })
    .await
    .map_err(|_| "无法读取增强数据状态")?
}

#[tauri::command]
pub(crate) async fn disk_enhanced_enable(window: WebviewWindow) -> Result<(), String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    async_runtime::spawn_blocking(move || {
        let operations = app.state::<DiskOperations>();
        let _operation = operation(&operations)?;
        if pending(&app)? {
            return Err("请先完成上次的增强数据清理".into());
        }
        app.state::<ModuleState>()
            .with_active(ARGUS_ID, "engine", |module| {
                if module.supports_disk_service() {
                    Ok(())
                } else {
                    Err("当前系统监控模块未提供增强数据".into())
                }
            })?;
        if installed(&app) == DiskStatus::Ready {
            return Ok(());
        }
        run_helper(&app, true)?;
        if installed(&app) != DiskStatus::Ready {
            return Err("无法确认增强数据服务已安装，请检查后重试".into());
        }
        let _ = app.emit_to("main", STATE_CHANGED, ());
        Ok(())
    })
    .await
    .map_err(|_| "未能完成增强数据安装")?
}

#[tauri::command]
pub(crate) async fn disk_enhanced_disable(window: WebviewWindow) -> Result<(), String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    async_runtime::spawn_blocking(move || remove(&app, true))
        .await
        .map_err(|_| "未能完成增强数据清理")?
}

pub(crate) fn remove(app: &AppHandle, interactive: bool) -> Result<(), String> {
    let operations = app.state::<DiskOperations>();
    let _operation = operation(&operations)?;
    match installed(app) {
        DiskStatus::NotInstalled => change_pending(app, false),
        DiskStatus::Unavailable if !pending(app)? => Ok(()),
        _ => {
            // 同一实例下次启动仍会提醒，等待确认期间也不会再启动服务。
            change_pending(app, true)?;
            crate::module_engine::stop_monitor_session(app)?;
            if !interactive {
                return Err("请在设置中重试关闭增强数据并确认 Windows 管理员授权".into());
            }
            run_helper(app, false)?;
            if installed(app) != DiskStatus::NotInstalled {
                return Err("增强数据服务尚未完全移除，请重试".into());
            }
            change_pending(app, false)
        }
    }
}

fn run_helper(app: &AppHandle, install: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let digest = SERVICE_DIGEST.ok_or("当前 WorkBench 安装包未内置增强数据服务")?;
        windows::run_helper(app, install, digest)
    }
    #[cfg(not(windows))]
    {
        let _ = (app, install);
        Err("此平台不支持增强磁盘数据".into())
    }
}

pub(crate) fn engine_environment(
    app: &AppHandle,
    module: &ActiveModule,
) -> Vec<(&'static str, OsString)> {
    #[cfg(windows)]
    if let Some(digest) = SERVICE_DIGEST
        && module.supports_disk_service()
        && windows::valid_instance(&app.config().identifier)
        && pending(app) == Ok(false)
    {
        return vec![
            (
                "WORKBENCH_DISK_INSTANCE",
                OsString::from(&app.config().identifier),
            ),
            ("WORKBENCH_DISK_SHA256", OsString::from(digest)),
        ];
    }
    let _ = (app, module);
    Vec::new()
}
