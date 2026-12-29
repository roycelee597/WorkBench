use super::{processes::process_creation, programs::stable_key};
use serde::Serialize;
use std::{
    collections::{HashMap, hash_map::Entry},
    mem::size_of,
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM},
    Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute},
    UI::WindowsAndMessaging::{
        EnumChildWindows, EnumWindows, GW_OWNER, GWL_EXSTYLE, GetClassNameW, GetShellWindow,
        GetWindow, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
        WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    },
};
use windows_sys::core::BOOL;

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const MAX_AGE: Duration = Duration::from_secs(5);
const TITLE_UNITS: usize = 256;
const MAX_PER_PROCESS: usize = 32;
const MAX_WINDOWS: usize = 1024;

#[derive(Clone, Serialize)]
pub(super) struct TaskbarWindow {
    id: String,
    title: String,
}

struct Owner {
    creation: u64,
    windows: Vec<TaskbarWindow>,
}

#[derive(Default)]
pub(super) struct TaskbarWindows(HashMap<u32, Owner>);

impl TaskbarWindows {
    pub(super) fn for_process(&self, pid: u32, creation: Option<u64>) -> &[TaskbarWindow] {
        self.0
            .get(&pid)
            .filter(|owner| Some(owner.creation) == creation)
            .map_or(&[], |owner| owner.windows.as_slice())
    }
}

pub(super) struct WindowSampler {
    requests: SyncSender<()>,
    results: Receiver<(Instant, TaskbarWindows)>,
    next: Instant,
    current: Option<(Instant, TaskbarWindows)>,
}

impl WindowSampler {
    pub(super) fn new() -> Option<Self> {
        let (requests, scan) = mpsc::sync_channel(1);
        let (snapshot, results) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("进程窗口采样".into())
            .spawn(move || {
                while scan.recv().is_ok() {
                    let windows = capture();
                    let _ = snapshot.try_send((Instant::now(), windows));
                }
            })
            .ok()?;
        Some(Self {
            requests,
            results,
            next: Instant::now(),
            current: None,
        })
    }

    pub(super) fn sample(&mut self) -> Option<&TaskbarWindows> {
        let now = Instant::now();
        if let Ok(windows) = self.results.try_recv() {
            self.current = Some(windows);
        }
        if self.next <= now {
            let _ = self.requests.try_send(());
            self.next = now + POLL_INTERVAL;
        }
        self.current
            .as_ref()
            .filter(|(at, _)| now.saturating_duration_since(*at) < MAX_AGE)
            .map(|(_, windows)| windows)
    }
}

fn taskbar_style(style: u32, owned: bool) -> bool {
    style & WS_EX_TOOLWINDOW == 0
        && (style & WS_EX_APPWINDOW != 0 || (!owned && style & WS_EX_NOACTIVATE == 0))
}

fn window_pid(window: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, &mut pid) };
    pid
}

fn class_name(window: HWND) -> String {
    let mut name = [0_u16; 96];
    let length = unsafe { GetClassNameW(window, name.as_mut_ptr(), name.len() as i32) };
    String::from_utf16_lossy(&name[..length.max(0) as usize])
}

struct HostedWindow {
    frame_pid: u32,
    app_pid: u32,
}

unsafe extern "system" fn find_hosted_content(window: HWND, state: LPARAM) -> BOOL {
    // EnumChildWindows 同步调用；state 指向当前调用栈上唯一的可变记录。
    let state = unsafe { &mut *(state as *mut HostedWindow) };
    let pid = window_pid(window);
    if pid != 0 && pid != state.frame_pid && class_name(window) == "Windows.UI.Core.CoreWindow" {
        state.app_pid = pid;
        return 0;
    }
    1
}

fn app_pid(window: HWND, class: &str) -> u32 {
    let frame_pid = window_pid(window);
    if class != "ApplicationFrameWindow" {
        return frame_pid;
    }
    // 店铺应用可能由系统窗口壳承载。把外层任务栏窗口归给实际内容进程。
    let mut state = HostedWindow {
        frame_pid,
        app_pid: frame_pid,
    };
    unsafe {
        EnumChildWindows(
            window,
            Some(find_hosted_content),
            (&mut state as *mut HostedWindow) as LPARAM,
        )
    };
    state.app_pid
}

fn clean_caption(text: &[u16]) -> String {
    String::from_utf16_lossy(text)
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .collect()
}

struct EnumeratedWindows {
    shell: HWND,
    windows: TaskbarWindows,
    accepted: usize,
}

unsafe extern "system" fn visit_window(window: HWND, state: LPARAM) -> BOOL {
    // EnumWindows 同步枚举。每次回调只持有独占引用，数据在返回后才能交给采样线程。
    let state = unsafe { &mut *(state as *mut EnumeratedWindows) };
    if window == state.shell || unsafe { IsWindowVisible(window) } == 0 {
        return 1;
    }
    let style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32;
    if !taskbar_style(style, !unsafe { GetWindow(window, GW_OWNER) }.is_null()) {
        return 1;
    }
    let mut cloaked = 0_u32;
    let status = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED as u32,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    };
    if status >= 0 && cloaked != 0 {
        return 1;
    }
    let class = class_name(window);
    if matches!(
        class.as_str(),
        "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
    ) {
        return 1;
    }
    let pid = app_pid(window, &class);
    if pid == 0 {
        return 1;
    }
    let owner = match state.windows.0.entry(pid) {
        Entry::Occupied(owner) => owner.into_mut(),
        Entry::Vacant(entry) => {
            let Some(creation) = process_creation(pid) else {
                return 1;
            };
            entry.insert(Owner {
                creation,
                windows: Vec::new(),
            })
        }
    };
    if owner.windows.len() >= MAX_PER_PROCESS {
        return 1;
    }
    let mut title = [0_u16; TITLE_UNITS + 1];
    let length = unsafe { GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32) };
    owner.windows.push(TaskbarWindow {
        id: stable_key("win", (pid, window as usize)),
        title: clean_caption(&title[..length.max(0) as usize]),
    });
    state.accepted += 1;
    i32::from(state.accepted < MAX_WINDOWS)
}

pub(super) fn capture() -> TaskbarWindows {
    let mut state = EnumeratedWindows {
        shell: unsafe { GetShellWindow() },
        windows: TaskbarWindows::default(),
        accepted: 0,
    };
    unsafe {
        EnumWindows(
            Some(visit_window),
            (&mut state as *mut EnumeratedWindows) as LPARAM,
        )
    };
    // Z 轴顺序会随焦点改变。固定顺序可避免展开的窗口行跟着焦点移动。
    for owner in state.windows.0.values_mut() {
        owner
            .windows
            .sort_unstable_by(|left, right| left.id.cmp(&right.id));
    }
    state.windows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taskbar_candidates_exclude_owned_and_hidden_button_styles() {
        assert!(taskbar_style(0, false));
        assert!(taskbar_style(WS_EX_APPWINDOW | WS_EX_NOACTIVATE, true));
        assert!(!taskbar_style(WS_EX_TOOLWINDOW, false));
        assert!(!taskbar_style(WS_EX_NOACTIVATE, false));
        assert!(!taskbar_style(0, true));
    }

    #[test]
    fn window_metadata_requires_the_same_process_instance() {
        let windows = TaskbarWindows(HashMap::from([(
            55,
            Owner {
                creation: 123,
                windows: vec![TaskbarWindow {
                    id: "fixture".into(),
                    title: String::new(),
                }],
            },
        )]));
        assert_eq!(windows.for_process(55, Some(123)).len(), 1);
        assert!(windows.for_process(55, Some(122)).is_empty());
        assert!(windows.for_process(55, None).is_empty());
        assert!(windows.for_process(56, Some(123)).is_empty());
    }
}
