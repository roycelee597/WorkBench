use serde::{Deserialize, Serialize};
use std::{
    fs,
    mem::size_of,
    path::{Path, PathBuf},
    ptr::null_mut,
    thread,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_INVALID_PARAMETER, FILETIME, GetLastError, HANDLE, HWND,
        INVALID_HANDLE_VALUE, LPARAM, POINT, RECT, SetLastError,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        },
    },
    UI::{
        HiDpi::{AreDpiAwarenessContextsEqual, GetDpiForWindow, GetWindowDpiAwarenessContext},
        WindowsAndMessaging::*,
    },
};

pub(super) type Error = String;

fn failure(action: &str) -> Error {
    format!("{action}失败（Windows 错误码 {}）", unsafe {
        GetLastError()
    })
}

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct ProcessIdentity {
    pid: u32,
    born: u64,
}

fn process(pid: u32) -> Result<Option<(ProcessIdentity, PathBuf)>, Error> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
            Ok(None)
        } else {
            Err(failure("核验 Argus 进程身份"))
        };
    }
    let handle = Handle(handle);
    let mut born = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let mut text = vec![0u16; 32_768];
    let mut len = text.len() as u32;
    if unsafe { GetProcessTimes(handle.0, &mut born, &mut exited, &mut kernel, &mut user) } == 0
        || unsafe { QueryFullProcessImageNameW(handle.0, 0, text.as_mut_ptr(), &mut len) } == 0
    {
        return Err(failure("读取 Argus 进程身份"));
    }
    if exited.dwHighDateTime != 0 || exited.dwLowDateTime != 0 {
        return Ok(None);
    }
    let image = PathBuf::from(std::ffi::OsString::from_wide(&text[..len as usize]));
    let image = fs::canonicalize(image).map_err(|_| "无法核验 Argus 程序位置".to_owned())?;
    Ok(Some((
        ProcessIdentity {
            pid,
            born: (u64::from(born.dwHighDateTime) << 32) | u64::from(born.dwLowDateTime),
        },
        image,
    )))
}

use std::os::windows::ffi::OsStringExt;

pub(super) fn running(image: &Path) -> Result<Option<u32>, Error> {
    let name = image
        .file_name()
        .ok_or("Argus 程序名无效")?
        .to_string_lossy();
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(failure("枚举本机进程"));
    }
    let snapshot = Handle(snapshot);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut has_entry = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    let mut match_pid = None;
    let mut other = false;
    while has_entry != 0 {
        let name_buffer = entry
            .szExeFile
            .split(|&unit| unit == 0)
            .next()
            .unwrap_or_default();
        if String::from_utf16_lossy(name_buffer).eq_ignore_ascii_case(&name) {
            if let Some((identity, found)) = process(entry.th32ProcessID)? {
                if found == image && match_pid.is_none() {
                    match_pid = Some(identity.pid);
                } else {
                    other = true;
                }
            }
        }
        has_entry = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    if other {
        return Err("存在无法与登记程序唯一对应的 Argus 实例，未修改窗口。".into());
    }
    Ok(match_pid)
}

fn owner(hwnd: HWND) -> (u32, u32) {
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    (pid, thread)
}

pub(super) fn main_window(pid: u32) -> Option<HWND> {
    struct Search {
        pid: u32,
        windows: Vec<(HWND, bool, bool)>,
    }
    unsafe extern "system" fn collect(hwnd: HWND, state: LPARAM) -> i32 {
        let state = unsafe { &mut *(state as *mut Search) };
        if owner(hwnd).0 != state.pid
            || !unsafe { GetWindow(hwnd, GW_OWNER) }.is_null()
            || unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_TOOLWINDOW != 0
        {
            return 1;
        }
        let mut title = [0u16; 128];
        let len = unsafe { GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) };
        let named_argus = len > 0
            && String::from_utf16_lossy(&title[..len as usize])
                .trim()
                .eq_ignore_ascii_case("Argus");
        if len > 0 {
            state.windows.push((hwnd, named_argus, visible(hwnd)));
        }
        1
    }
    let mut search = Search {
        pid,
        windows: Vec::new(),
    };
    unsafe { EnumWindows(Some(collect), (&mut search as *mut Search) as LPARAM) };
    // 单个有标题的无主窗口可包含托盘隐藏窗口；有歧义时等待而不猜测。
    for (argus, visible_only) in [(true, true), (true, false), (false, true), (false, false)] {
        let mut matching = search
            .windows
            .iter()
            .filter(|(_, named, visible)| (!argus || *named) && (!visible_only || *visible));
        let first = matching.next();
        if let Some((hwnd, _, _)) = first
            && matching.next().is_none()
        {
            return Some(*hwnd);
        }
    }
    None
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale: f64,
}

impl Bounds {
    pub(super) fn check(&self) -> Result<(), Error> {
        if !(0.0..=10_000.0).contains(&self.x)
            || !(0.0..=10_000.0).contains(&self.y)
            || !(0.01..=10_000.0).contains(&self.width)
            || !(0.01..=10_000.0).contains(&self.height)
            || !(0.5..=8.0).contains(&self.scale)
        {
            return Err("试验内容区坐标无效。".into());
        }
        Ok(())
    }

    fn pixels(self, dpi: u32, client: Rect) -> Option<Rect> {
        let scale = f64::from(dpi) / 96.0;
        if self.check().is_err() || (scale - self.scale).abs() > 0.015 {
            return None;
        }
        let px = |value: f64| (value * scale).round() as i32;
        let result = Rect {
            left: px(self.x).clamp(client.left, client.right),
            top: px(self.y).clamp(client.top, client.bottom),
            right: px(self.x + self.width).clamp(client.left, client.right),
            bottom: px(self.y + self.height).clamp(client.top, client.bottom),
        };
        (result.right > result.left && result.bottom > result.top).then_some(result)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl From<RECT> for Rect {
    fn from(rect: RECT) -> Self {
        Self {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        }
    }
}

impl From<Rect> for RECT {
    fn from(rect: Rect) -> Self {
        Self {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Placement {
    flags: u32,
    show: u32,
    min: [i32; 2],
    max: [i32; 2],
    normal: Rect,
}

impl From<WINDOWPLACEMENT> for Placement {
    fn from(position: WINDOWPLACEMENT) -> Self {
        Self {
            flags: position.flags,
            show: position.showCmd,
            min: [position.ptMinPosition.x, position.ptMinPosition.y],
            max: [position.ptMaxPosition.x, position.ptMaxPosition.y],
            normal: position.rcNormalPosition.into(),
        }
    }
}

impl Placement {
    fn restore(self, visible: bool) -> WINDOWPLACEMENT {
        WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            flags: self.flags,
            showCmd: if !visible {
                SW_HIDE as u32
            } else if self.show == SW_HIDE as u32 {
                SW_SHOWNORMAL as u32
            } else {
                self.show
            },
            ptMinPosition: POINT {
                x: self.min[0],
                y: self.min[1],
            },
            ptMaxPosition: POINT {
                x: self.max[0],
                y: self.max[1],
            },
            rcNormalPosition: self.normal.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    identity: ProcessIdentity,
    thread: u32,
    hwnd: usize,
    original_parent: usize,
    visible: bool,
    preexisting: bool,
    screen: Rect,
    placement: Placement,
    style: u32,
    ex_style: u32,
    seal: usize,
}

pub(super) fn visible(hwnd: HWND) -> bool {
    unsafe { IsWindowVisible(hwnd) != 0 }
}

pub(super) fn usable_host(host: HWND) -> bool {
    visible(host) && unsafe { IsIconic(host) == 0 }
}

fn manage_prop() -> Vec<u16> {
    "WorkBench.ArgusEmbed.Session"
        .encode_utf16()
        .chain([0])
        .collect()
}

fn responsive(hwnd: HWND) -> Result<(), Error> {
    let result = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_NULL,
            0,
            0,
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT,
            350,
            null_mut(),
        )
    };
    if result == 0 {
        return Err("Argus 窗口未及时响应，无法安全更新。".into());
    }
    Ok(())
}

fn style(hwnd: HWND, index: i32) -> Result<u32, Error> {
    unsafe { SetLastError(0) };
    let value = unsafe { GetWindowLongPtrW(hwnd, index) };
    if value == 0 && unsafe { GetLastError() } != 0 {
        return Err(failure("读取窗口样式"));
    }
    Ok(value as u32)
}

fn set_style(hwnd: HWND, index: i32, new_value: u32) -> Result<(), Error> {
    if style(hwnd, index)? != new_value {
        unsafe { SetLastError(0) };
        let old = unsafe { SetWindowLongPtrW(hwnd, index, new_value as i32 as isize) };
        if old == 0 && unsafe { GetLastError() } != 0 {
            return Err(failure("调整窗口样式"));
        }
    }
    Ok(())
}

fn set_parent(hwnd: HWND, parent: HWND) -> Result<(), Error> {
    unsafe { SetLastError(0) };
    let previous = unsafe { SetParent(hwnd, parent) };
    if previous.is_null() && unsafe { GetLastError() } != 0 {
        return Err(failure("切换窗口父级"));
    }
    Ok(())
}

fn position(hwnd: HWND, order: HWND, rect: Rect, flags: u32) -> Result<(), Error> {
    if unsafe {
        SetWindowPos(
            hwnd,
            order,
            rect.left,
            rect.top,
            rect.right.saturating_sub(rect.left),
            rect.bottom.saturating_sub(rect.top),
            flags,
        )
    } == 0
    {
        return Err(failure("调整窗口位置"));
    }
    Ok(())
}

pub(super) enum Recovery {
    Restored,
    ProcessExited,
}

pub(super) enum LayoutResult {
    Hidden,
    Placed,
    Deferred,
}

impl Snapshot {
    pub(super) fn hwnd(self) -> HWND {
        self.hwnd as HWND
    }

    pub(super) fn is_attached(self, host: HWND) -> bool {
        let prop = manage_prop();
        (unsafe { GetPropW(self.hwnd(), prop.as_ptr()) }) as usize == self.seal
            && unsafe { GetParent(self.hwnd()) } == host
    }

    pub(super) fn capture(
        hwnd: HWND,
        host: HWND,
        exe: &Path,
        preexisting: bool,
    ) -> Result<Self, Error> {
        let (pid, thread) = owner(hwnd);
        let (identity, path) = process(pid)?.ok_or("Argus 已退出。")?;
        if thread == 0 || path != exe || !unsafe { GetParent(hwnd) }.is_null() {
            return Err("无法确认独立的 Argus 主窗口。".into());
        }
        let child_context = unsafe { GetWindowDpiAwarenessContext(hwnd) };
        let parent_context = unsafe { GetWindowDpiAwarenessContext(host) };
        if child_context.is_null()
            || parent_context.is_null()
            || unsafe { AreDpiAwarenessContextsEqual(child_context, parent_context) } == 0
        {
            return Err("Argus 和 WorkBench 的 DPI 感知模式不同，Windows 可能重置 Argus 的 DPI 状态，已停止嵌入。".into());
        }
        let prop = manage_prop();
        if !unsafe { GetPropW(hwnd, prop.as_ptr()) }.is_null() {
            return Err("Argus 窗口已有嵌入记录，请先在原验收实例还原。".into());
        }
        responsive(hwnd)?;
        let mut rect = RECT::default();
        let mut placement = WINDOWPLACEMENT {
            length: size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0
            || unsafe { GetWindowPlacement(hwnd, &mut placement) } == 0
        {
            return Err(failure("记录原窗口位置"));
        }
        let seal = ((uuid::Uuid::new_v4().as_u128() & 0x7fff_ffff) as usize).max(1);
        Ok(Self {
            identity,
            thread,
            hwnd: hwnd as usize,
            original_parent: 0,
            visible: visible(hwnd),
            preexisting,
            screen: rect.into(),
            placement: placement.into(),
            style: style(hwnd, GWL_STYLE)?,
            ex_style: style(hwnd, GWL_EXSTYLE)?,
            seal,
        })
    }

    fn matching_hwnd(self, expected: &Path) -> Result<bool, Error> {
        let Some((observed, path)) = process(self.identity.pid)? else {
            return Ok(false);
        };
        if observed != self.identity || path != expected {
            return Ok(false);
        }
        if unsafe { IsWindow(self.hwnd()) } == 0
            || owner(self.hwnd()) != (observed.pid, self.thread)
        {
            return Err("Argus 仍在运行，但原窗口句柄已消失，无法还原该窗口。".into());
        }
        Ok(true)
    }

    pub(super) fn embed(self, host: HWND, exe: &Path) -> Result<(), Error> {
        if !self.matching_hwnd(exe)? {
            return Err("Argus 已退出。".into());
        }
        let hwnd = self.hwnd();
        let prop = manage_prop();
        if unsafe { SetPropW(hwnd, prop.as_ptr(), self.seal as HANDLE) } == 0 {
            return Err(failure("标记待还原的窗口"));
        }
        if unsafe { IsIconic(hwnd) != 0 || IsZoomed(hwnd) != 0 } {
            unsafe { ShowWindow(hwnd, SW_RESTORE) };
        }
        unsafe { ShowWindow(hwnd, SW_HIDE) };
        let child_style = (self.style
            & !(WS_POPUP
                | WS_CAPTION
                | WS_THICKFRAME
                | WS_SYSMENU
                | WS_MINIMIZEBOX
                | WS_MAXIMIZEBOX
                | WS_MINIMIZE
                | WS_MAXIMIZE
                | WS_VISIBLE))
            | WS_CHILD
            | WS_CLIPSIBLINGS;
        let child_extended = self.ex_style
            & !(WS_EX_APPWINDOW
                | WS_EX_WINDOWEDGE
                | WS_EX_CLIENTEDGE
                | WS_EX_DLGMODALFRAME
                | WS_EX_STATICEDGE
                | WS_EX_TOPMOST);
        set_style(hwnd, GWL_STYLE, child_style)?;
        set_style(hwnd, GWL_EXSTYLE, child_extended)?;
        set_parent(hwnd, host)?;
        position(
            hwnd,
            HWND_TOP,
            self.screen,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )?;
        Ok(())
    }

    pub(super) fn layout(
        self,
        host: HWND,
        bounds: Option<Bounds>,
        show: bool,
    ) -> Result<LayoutResult, Error> {
        let hwnd = self.hwnd();
        if !self.is_attached(host) {
            return Err("Argus 原窗口已离开嵌入会话，请还原后重试。".into());
        }
        let Some(bounds) = bounds.filter(|_| usable_host(host)) else {
            if visible(hwnd) {
                position(
                    hwnd,
                    null_mut(),
                    self.screen,
                    SWP_ASYNCWINDOWPOS
                        | SWP_NOACTIVATE
                        | SWP_NOMOVE
                        | SWP_NOSIZE
                        | SWP_NOZORDER
                        | SWP_HIDEWINDOW,
                )?;
            }
            return Ok(LayoutResult::Hidden);
        };
        let mut client = RECT::default();
        if unsafe { GetClientRect(host, &mut client) } == 0 {
            return Err(failure("读取 WorkBench 客户区"));
        }
        let Some(rect) = bounds.pixels(unsafe { GetDpiForWindow(host) }, client.into()) else {
            // DPI 切换时可以先收到旧 WebView 边界，再等待前端下一次测量。
            return Ok(LayoutResult::Deferred);
        };
        let flags = SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | if show { SWP_SHOWWINDOW } else { 0 };
        position(hwnd, HWND_TOP, rect, flags)?;
        Ok(LayoutResult::Placed)
    }

    fn restored(self, hwnd: HWND) -> Result<bool, Error> {
        if unsafe { GetParent(hwnd) } as usize != self.original_parent
            || visible(hwnd) != self.visible
            || style(hwnd, GWL_STYLE)? != self.style
            || style(hwnd, GWL_EXSTYLE)? != self.ex_style
        {
            return Ok(false);
        }
        if self.style & (WS_MINIMIZE | WS_MAXIMIZE) != 0 {
            return Ok(true);
        }
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
            return Err(failure("核验原窗口位置"));
        }
        Ok(Rect::from(rect) == self.screen)
    }

    pub(super) fn restore(self, exe: &Path) -> Result<Recovery, Error> {
        if !self.matching_hwnd(exe)? {
            return Ok(Recovery::ProcessExited);
        }
        let hwnd = self.hwnd();
        let prop = manage_prop();
        let marker = unsafe { GetPropW(hwnd, prop.as_ptr()) } as usize;
        if marker != self.seal {
            if marker == 0 && self.restored(hwnd)? {
                // 日志落盘后尚未标记，或已恢复并删去标记后进程中断。
                return Ok(Recovery::Restored);
            }
            return Err("无法确认原窗口的还原标记，未操作其他窗口。".into());
        }
        if !self.restored(hwnd)? {
            responsive(hwnd)?;
            unsafe { ShowWindow(hwnd, SW_HIDE) };
            if unsafe { GetParent(hwnd) } as usize != self.original_parent {
                set_parent(hwnd, self.original_parent as HWND)?;
            }
            set_style(hwnd, GWL_STYLE, self.style & !WS_VISIBLE)?;
            set_style(hwnd, GWL_EXSTYLE, self.ex_style)?;
            let placement = self.placement.restore(self.visible);
            if unsafe { SetWindowPlacement(hwnd, &placement) } == 0 {
                return Err(failure("还原窗口放置状态"));
            }
            let stacking = if self.ex_style & WS_EX_TOPMOST != 0 {
                HWND_TOPMOST
            } else {
                HWND_NOTOPMOST
            };
            let normal = self.style & (WS_MINIMIZE | WS_MAXIMIZE) == 0;
            let flags = SWP_FRAMECHANGED
                | SWP_NOACTIVATE
                | if normal { 0 } else { SWP_NOMOVE | SWP_NOSIZE }
                | if self.visible {
                    SWP_SHOWWINDOW
                } else {
                    SWP_HIDEWINDOW
                };
            position(hwnd, stacking, self.screen, flags)?;
        }

        // 对方的窗口线程可能在 SetWindowPos 返回后才完成样式和可见性更新。
        for attempt in 0..=16 {
            if self.restored(hwnd)? {
                if unsafe { RemovePropW(hwnd, prop.as_ptr()) } as usize != self.seal {
                    return Err(failure("清除窗口还原标记"));
                }
                return Ok(Recovery::Restored);
            }
            if attempt < 16 {
                thread::sleep(Duration::from_millis(20));
            }
        }
        Err("Argus 未保留原窗口状态，还原记录已保留。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_bounds_round_edges_for_three_scale_factors_and_clip() {
        let client = Rect {
            left: 0,
            top: 0,
            right: 1000,
            bottom: 800,
        };
        for (dpi, left, top) in [(96, 221, 51), (120, 276, 63), (144, 331, 76)] {
            let bounds = Bounds {
                x: 220.5,
                y: 50.5,
                width: 900.0,
                height: 750.0,
                scale: f64::from(dpi) / 96.0,
            };
            let rect = bounds.pixels(dpi, client).unwrap();
            assert_eq!(
                rect,
                Rect {
                    left,
                    top,
                    right: 1000,
                    bottom: 800
                }
            );
            assert!(bounds.pixels(dpi + 48, client).is_none());
        }
        let invalid = Bounds {
            x: f64::NAN,
            y: 0.0,
            width: 10.0,
            height: 10.0,
            scale: 1.0,
        };
        assert!(invalid.pixels(96, client).is_none());
    }

    #[test]
    fn saved_placement_preserves_normal_bounds_and_tray_visibility() {
        let saved = Placement {
            flags: 0,
            show: SW_SHOWMAXIMIZED as u32,
            min: [4, 9],
            max: [-3, 5],
            normal: Rect {
                left: -600,
                top: 90,
                right: -20,
                bottom: 660,
            },
        };
        let restored = saved.restore(true);
        assert_eq!(Placement::from(restored), saved);
        let hidden = saved.restore(false);
        assert_eq!(hidden.showCmd, SW_HIDE as u32);
        assert_eq!(Rect::from(hidden.rcNormalPosition), saved.normal);
    }

    #[test]
    fn recovery_record_preserves_identity_styles_and_preexisting_tray_state() {
        use super::super::{read_record, write_record};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("restore.json");
        let screen = Rect {
            left: 15,
            top: 80,
            right: 746,
            bottom: 620,
        };
        let saved = Snapshot {
            identity: ProcessIdentity {
                pid: 8,
                born: 123_456,
            },
            thread: 16,
            hwnd: 24,
            original_parent: 0,
            visible: false,
            preexisting: true,
            screen,
            placement: Placement {
                flags: 0,
                show: SW_SHOWNORMAL as u32,
                min: [-1; 2],
                max: [-1; 2],
                normal: screen,
            },
            style: WS_CAPTION | WS_SYSMENU,
            ex_style: WS_EX_APPWINDOW,
            seal: 25,
        };
        write_record(&path, &saved).unwrap();
        assert_eq!(read_record(&path).unwrap(), Some(saved));
        let changed = Snapshot {
            visible: true,
            preexisting: false,
            ..saved
        };
        assert!(write_record(&path, &changed).is_err());
        assert_eq!(read_record(&path).unwrap(), Some(saved));
    }
}
