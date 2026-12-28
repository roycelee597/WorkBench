use std::sync::Mutex;
use tauri::{
    AppHandle, Emitter, Manager, WebviewWindow,
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
};

#[derive(Default)]
pub struct ShellState(Mutex<Vec<String>>);

pub fn show(app: &AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("主窗口不存在")?;
    window.show().map_err(|error| error.to_string())?;
    window.unminimize().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())
}
pub fn request(app: &AppHandle, kind: &str) {
    if kind == "open" || kind == "new-reminder" {
        let _ = show(app);
    }
    app.state::<ShellState>()
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push(kind.to_owned());
    let _ = app.emit("shell-requests", ());
}
fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("只有主窗口可以控制桌面生命周期".into())
    }
}
#[tauri::command]
pub fn take_shell_requests(window: WebviewWindow, app: AppHandle) -> Result<Vec<String>, String> {
    main_only(&window)?;
    Ok(app
        .state::<ShellState>()
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .drain(..)
        .collect())
}
#[tauri::command]
pub fn hide_main(window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    window.hide().map_err(|error| error.to_string())
}
#[tauri::command]
pub fn show_main(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    main_only(&window)?;
    show(&app)
}
#[tauri::command]
pub fn exit_app(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    main_only(&window)?;
    app.exit(0);
    Ok(())
}

pub fn setup(app: &mut tauri::App) -> tauri::Result<()> {
    // 隔离配置会替换整个窗口列表。主窗口在这些配置下也使用同一套标题栏。
    if let Some(window) = app.get_webview_window("main") {
        if window.is_decorated()? {
            window.set_shadow(true)?;
            window.set_decorations(false)?;
        }
        #[cfg(windows)]
        window_title::observe(&window);
    }

    let open = MenuItem::with_id(app, "open", "打开 WorkBench", true, None::<&str>)?;
    let new = MenuItem::with_id(app, "new-reminder", "新建提醒", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &new, &exit])?;
    let mut tray = TrayIconBuilder::with_id("workbench-tray")
        .tooltip("WorkBench")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| request(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                request(tray.app_handle(), "open");
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    if std::env::args().any(|argument| argument == "--background") {
        if let Some(window) = app.get_webview_window("main") {
            window.hide()?;
        }
    }
    Ok(())
}

#[cfg(windows)]
mod window_title {
    use super::{AppHandle, Emitter, Manager, WebviewWindow};
    use tauri::EventTarget;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                IsIconic, IsWindowVisible, SIZE_MINIMIZED, WM_NCDESTROY, WM_SETTEXT, WM_SHOWWINDOW,
                WM_SIZE,
            },
        },
    };

    pub(super) fn observe(window: &WebviewWindow) {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let app = Box::into_raw(Box::new(window.app_handle().clone()));
        // setup 在窗口线程上运行。回调持有指针直至窗口销毁。
        if unsafe { SetWindowSubclass(hwnd.0, Some(on_message), 0, app as usize) } == 0 {
            unsafe { drop(Box::from_raw(app)) };
            eprintln!("无法监听主窗口标题变化");
        }
    }

    unsafe extern "system" fn on_message(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass: usize,
        reference: usize,
    ) -> LRESULT {
        // 先克隆句柄，默认处理可能同步进入另一条窗口消息。
        let app = matches!(message, WM_SETTEXT | WM_SIZE | WM_SHOWWINDOW | WM_NCDESTROY)
            .then(|| unsafe { (&*(reference as *const AppHandle)).clone() });
        if message == WM_NCDESTROY
            && unsafe { RemoveWindowSubclass(hwnd, Some(on_message), subclass) } != 0
        {
            unsafe { drop(Box::from_raw(reference as *mut AppHandle)) };
        }
        let result = unsafe { DefSubclassProc(hwnd, message, wparam, lparam) };
        if let Some(app) = app {
            let visible = match message {
                WM_SIZE => {
                    Some(wparam != SIZE_MINIMIZED as usize && unsafe { IsWindowVisible(hwnd) != 0 })
                }
                WM_SHOWWINDOW => Some(wparam != 0 && unsafe { IsIconic(hwnd) == 0 }),
                WM_NCDESTROY => Some(false),
                _ => None,
            };
            if let Some(visible) = visible {
                crate::module_engine::monitor::window_visibility(&app, visible);
            }
            // 在回调外发送事件，避免在原生消息处理期间重入 WebView。
            if message == WM_SETTEXT && result != 0 {
                tauri::async_runtime::spawn(async move {
                    let _ = app.emit_to(EventTarget::window("main"), "window-title-changed", ());
                });
            }
        }
        result
    }
}
