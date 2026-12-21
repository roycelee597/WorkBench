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
    Graphics::Gdi::{
        ClientToScreen, CreateRectRgn, DeleteObject, GetRgnBox, GetWindowRgn, SetWindowRgn,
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
        HiDpi::{
            DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow,
            SetThreadDpiAwarenessContext,
        },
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
pub(super) struct ProcessIdentity {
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

pub(super) fn running(image: &Path) -> Result<Option<ProcessIdentity>, Error> {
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
    let mut matched = None;
    let mut other = false;
    while has_entry != 0 {
        let name_buffer = entry
            .szExeFile
            .split(|&unit| unit == 0)
            .next()
            .unwrap_or_default();
        if String::from_utf16_lossy(name_buffer).eq_ignore_ascii_case(&name) {
            if let Some((identity, found)) = process(entry.th32ProcessID)? {
                if found == image && matched.is_none() {
                    matched = Some(identity);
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
    Ok(matched)
}

fn window_thread(hwnd: HWND) -> (u32, u32) {
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    (pid, thread)
}

fn owner(hwnd: HWND) -> HWND {
    unsafe { GetWindow(hwnd, GW_OWNER) }
}

fn top_level(hwnd: HWND) -> bool {
    (unsafe { GetAncestor(hwnd, GA_ROOT) }) == hwnd
        && (unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32 & WS_CHILD == 0)
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct WindowIdentity {
    hwnd: usize,
    process: ProcessIdentity,
    thread: u32,
}

impl WindowIdentity {
    fn hwnd(self) -> HWND {
        self.hwnd as HWND
    }

    fn observe(hwnd: HWND) -> Result<Self, Error> {
        let (pid, thread) = window_thread(hwnd);
        if thread == 0 || !top_level(hwnd) {
            return Err("无法确认独立的窗口。".into());
        }
        let (process, _) = process(pid)?.ok_or("窗口所属进程已退出。")?;
        Ok(Self {
            hwnd: hwnd as usize,
            process,
            thread,
        })
    }

    fn matches_handle(self) -> bool {
        top_level(self.hwnd()) && window_thread(self.hwnd()) == (self.process.pid, self.thread)
    }

    fn matches_instance(self) -> bool {
        self.matches_handle()
            && matches!(process(self.process.pid), Ok(Some((known, _))) if known == self.process)
    }
}

pub(super) fn main_window(process: ProcessIdentity) -> Result<Option<WindowIdentity>, Error> {
    struct Search {
        process: ProcessIdentity,
        windows: Vec<WindowIdentity>,
    }
    unsafe extern "system" fn collect(hwnd: HWND, state: LPARAM) -> i32 {
        let search = unsafe { &mut *(state as *mut Search) };
        let (pid, thread) = window_thread(hwnd);
        if pid != search.process.pid || thread == 0 || !top_level(hwnd) {
            return 1;
        }
        let mut title = [0u16; 32];
        let len = unsafe { GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) };
        if len > 0
            && String::from_utf16_lossy(&title[..len as usize])
                .trim()
                .eq_ignore_ascii_case("Argus")
        {
            search.windows.push(WindowIdentity {
                hwnd: hwnd as usize,
                process: search.process,
                thread,
            });
        }
        1
    }
    let mut search = Search {
        process,
        windows: Vec::new(),
    };
    if unsafe { EnumWindows(Some(collect), (&mut search as *mut Search) as LPARAM) } == 0 {
        return Err(failure("枚举顶层窗口"));
    }
    // 标题只用于识别主窗口，隐藏到托盘的主窗口也在枚举范围内。
    match search.windows.as_slice() {
        [] => Ok(None),
        [window] => Ok(Some(*window)),
        _ => Err("找到多个可能的 Argus 主窗口，未修改窗口。".into()),
    }
}

struct PhysicalDpi(DPI_AWARENESS_CONTEXT);

impl PhysicalDpi {
    fn enter() -> Result<Self, Error> {
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if previous.is_null() {
            return Err(failure("切换到物理像素坐标"));
        }
        Ok(Self(previous))
    }
}

impl Drop for PhysicalDpi {
    fn drop(&mut self) {
        unsafe { SetThreadDpiAwarenessContext(self.0) };
    }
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

    fn screen_pixels(self, dpi: u32, client: Rect, origin: POINT) -> Option<Rect> {
        let scale = f64::from(dpi) / 96.0;
        if self.check().is_err() || (scale - self.scale).abs() > 0.015 {
            return None;
        }
        let px = |value: f64| (value * scale).round() as i32;
        let result = Rect {
            left: origin
                .x
                .saturating_add(px(self.x).clamp(client.left, client.right)),
            top: origin
                .y
                .saturating_add(px(self.y).clamp(client.top, client.bottom)),
            right: origin
                .x
                .saturating_add(px(self.x + self.width).clamp(client.left, client.right)),
            bottom: origin
                .y
                .saturating_add(px(self.y + self.height).clamp(client.top, client.bottom)),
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
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Snapshot {
    target: WindowIdentity,
    host: WindowIdentity,
    original_owner: Option<WindowIdentity>,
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
    "WorkBench.ArgusOverlay.Session"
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

fn set_owner(hwnd: HWND, new_owner: HWND) -> Result<(), Error> {
    if !top_level(hwnd) {
        return Err("Argus 不再是顶层窗口，未设置窗口所有者。".into());
    }
    if owner(hwnd) == new_owner {
        return Ok(());
    }
    unsafe { SetLastError(0) };
    let previous = unsafe { SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, new_owner as isize) };
    if previous == 0 && unsafe { GetLastError() } != 0 {
        return Err(failure("切换窗口所有者"));
    }
    if owner(hwnd) != new_owner {
        return Err("Windows 未应用指定的窗口所有者。".into());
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

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RecoveryAction {
    ClearRecord,
    Restore,
    Reject,
}

fn recovery_action(mark: usize, seal: usize, original: bool, owner_known: bool) -> RecoveryAction {
    match mark {
        0 if original => RecoveryAction::ClearRecord,
        value if value == seal && value != 0 && owner_known => RecoveryAction::Restore,
        _ => RecoveryAction::Reject,
    }
}

fn crop_prop() -> Vec<u16> {
    "WorkBench.ArgusOverlay.Crop"
        .encode_utf16()
        .chain([0])
        .collect()
}

fn clear_crop(hwnd: HWND, seal: usize) -> Result<(), Error> {
    let prop = crop_prop();
    if unsafe { GetPropW(hwnd, prop.as_ptr()) } as usize == seal {
        if unsafe { SetWindowRgn(hwnd, null_mut(), 1) } == 0 {
            return Err(failure("还原标题栏裁剪"));
        }
        unsafe { RemovePropW(hwnd, prop.as_ptr()) };
    }
    Ok(())
}

fn clip_top(hwnd: HWND, seal: usize, rect: Rect, cut: i32) -> Result<(), Error> {
    let prop = crop_prop();
    let previous = unsafe { GetPropW(hwnd, prop.as_ptr()) } as usize;
    let region = unsafe { CreateRectRgn(0, 0, 0, 0) };
    if region.is_null() {
        return Err(failure("创建覆盖裁剪区域"));
    }
    let kind = unsafe { GetWindowRgn(hwnd, region) };
    let mut previous_rect = RECT::default();
    if kind != 0 {
        unsafe { GetRgnBox(region, &mut previous_rect) };
    }
    unsafe { DeleteObject(region) };
    if previous != seal && (previous != 0 || kind != 0) {
        return Err("Argus 窗口已有自定义区域，未修改标题栏。".into());
    }
    let clipped = Rect {
        left: 0,
        top: cut,
        right: rect.right - rect.left,
        bottom: rect.bottom - rect.top,
    };
    if previous == seal && kind != 0 && Rect::from(previous_rect) == clipped {
        return Ok(());
    }
    let rect_region = unsafe { CreateRectRgn(0, cut, clipped.right, clipped.bottom) };
    if rect_region.is_null() {
        return Err(failure("创建覆盖裁剪区域"));
    }
    if previous == 0 && unsafe { SetPropW(hwnd, prop.as_ptr(), seal as HANDLE) } == 0 {
        unsafe { DeleteObject(rect_region) };
        return Err(failure("登记窗口裁剪"));
    }
    if unsafe { SetWindowRgn(hwnd, rect_region, 1) } == 0 {
        unsafe { DeleteObject(rect_region) };
        return Err(failure("设置覆盖裁剪区域"));
    }
    // 设置成功后由 Windows 管理区域句柄。
    Ok(())
}

impl Snapshot {
    pub(super) fn hwnd(self) -> HWND {
        self.target.hwnd()
    }

    fn marker(self) -> usize {
        let prop = manage_prop();
        unsafe { GetPropW(self.hwnd(), prop.as_ptr()) as usize }
    }

    pub(super) fn is_overlaid(self, host: HWND) -> bool {
        self.is_marked() && self.host.hwnd() == host && owner(self.hwnd()) == host
    }

    pub(super) fn is_marked(self) -> bool {
        self.target.matches_handle() && self.marker() == self.seal
    }

    pub(super) fn capture(
        target: WindowIdentity,
        host: HWND,
        exe: &Path,
        preexisting: bool,
    ) -> Result<Self, Error> {
        let _dpi = PhysicalDpi::enter()?;
        let hwnd = target.hwnd();
        let (identity, path) = process(target.process.pid)?.ok_or("Argus 已退出。")?;
        if identity != target.process || path != exe || !target.matches_handle() {
            return Err("无法确认独立的 Argus 主窗口。".into());
        }
        let host = WindowIdentity::observe(host)?;
        let original_owner = owner(hwnd);
        let original_owner = if original_owner.is_null() {
            None
        } else {
            Some(WindowIdentity::observe(original_owner)?)
        };
        let prop = manage_prop();
        if !unsafe { GetPropW(hwnd, prop.as_ptr()) }.is_null() {
            return Err("Argus 窗口已有覆盖记录，请先在原验收实例还原。".into());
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
            target,
            host,
            original_owner,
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
        let Some((observed, path)) = process(self.target.process.pid)? else {
            return Ok(false);
        };
        if observed != self.target.process || path != expected {
            return Ok(false);
        }
        if !self.target.matches_handle() {
            return Err("Argus 仍在运行，但原窗口句柄已消失，无法还原该窗口。".into());
        }
        Ok(true)
    }

    pub(super) fn overlay(self, host: HWND, exe: &Path) -> Result<(), Error> {
        let _dpi = PhysicalDpi::enter()?;
        if !self.matching_hwnd(exe)? || self.host.hwnd() != host || !self.host.matches_instance() {
            return Err("独立窗口身份已变化，未开启覆盖。".into());
        }
        let hwnd = self.hwnd();
        if owner(hwnd) != self.original_owner()
            || self
                .original_owner
                .is_some_and(|original| !original.matches_instance())
        {
            return Err("Argus 窗口的所有者已经变化，未开启覆盖。".into());
        }
        let prop = manage_prop();
        if !unsafe { GetPropW(hwnd, prop.as_ptr()) }.is_null() {
            return Err("Argus 窗口已有覆盖记录，请先在原验收实例还原。".into());
        }
        if unsafe { SetPropW(hwnd, prop.as_ptr(), self.seal as HANDLE) } == 0 {
            return Err(failure("标记待还原的窗口"));
        }
        if unsafe { IsIconic(hwnd) != 0 || IsZoomed(hwnd) != 0 } {
            unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
        }
        unsafe { ShowWindow(hwnd, SW_HIDE) };
        let frame_style = self.style
            & !(WS_CAPTION
                | WS_THICKFRAME
                | WS_SYSMENU
                | WS_MINIMIZEBOX
                | WS_MAXIMIZEBOX
                | WS_MINIMIZE
                | WS_MAXIMIZE
                | WS_VISIBLE);
        let tool_style = (self.ex_style
            & !(WS_EX_APPWINDOW
                | WS_EX_WINDOWEDGE
                | WS_EX_CLIENTEDGE
                | WS_EX_DLGMODALFRAME
                | WS_EX_STATICEDGE
                | WS_EX_TOPMOST))
            | WS_EX_TOOLWINDOW;
        set_style(hwnd, GWL_STYLE, frame_style)?;
        set_style(hwnd, GWL_EXSTYLE, tool_style)?;
        set_owner(hwnd, host)?;
        position(
            hwnd,
            HWND_NOTOPMOST,
            self.screen,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        )?;
        Ok(())
    }

    pub(super) fn layout(
        self,
        host: HWND,
        bounds: Option<Bounds>,
        show: bool,
        crop_height: Option<u32>,
    ) -> Result<LayoutResult, Error> {
        let _dpi = PhysicalDpi::enter()?;
        let hwnd = self.hwnd();
        if !self.is_overlaid(host) {
            return Err("Argus 原窗口已离开覆盖会话，请还原后重试。".into());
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
        let mut origin = POINT::default();
        if unsafe { GetClientRect(host, &mut client) } == 0
            || unsafe { ClientToScreen(host, &mut origin) } == 0
        {
            return Err(failure("读取 WorkBench 客户区屏幕坐标"));
        }
        let dpi = unsafe { GetDpiForWindow(host) };
        let Some(mut rect) = bounds.screen_pixels(dpi, client.into(), origin) else {
            // DPI 切换时等待 WebView 用新的缩放比例重新测量。
            return Ok(LayoutResult::Deferred);
        };
        if let Some(height) = crop_height {
            let cut = (f64::from(height) * f64::from(dpi) / 96.0).round() as i32;
            rect.top = rect.top.saturating_sub(cut);
            clip_top(hwnd, self.seal, rect, cut)?;
        } else {
            clear_crop(hwnd, self.seal)?;
        }
        let mut previous = RECT::default();
        if (show && !visible(hwnd))
            || unsafe { GetWindowRect(hwnd, &mut previous) } == 0
            || Rect::from(previous) != rect
        {
            let flags = SWP_ASYNCWINDOWPOS
                | SWP_NOACTIVATE
                | SWP_NOZORDER
                | if show { SWP_SHOWWINDOW } else { 0 };
            position(hwnd, null_mut(), rect, flags)?;
        }
        Ok(LayoutResult::Placed)
    }

    fn original_owner(self) -> HWND {
        self.original_owner.map_or(null_mut(), WindowIdentity::hwnd)
    }

    fn restored(self, hwnd: HWND) -> Result<bool, Error> {
        if owner(hwnd) != self.original_owner()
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
        let _dpi = PhysicalDpi::enter()?;
        if !self.matching_hwnd(exe)? {
            return Ok(Recovery::ProcessExited);
        }
        if self
            .original_owner
            .is_some_and(|original| !original.matches_instance())
        {
            return Err("原窗口所有者已变化，未将 Argus 交给另一个窗口。".into());
        }
        let hwnd = self.hwnd();
        let prop = manage_prop();
        let already_restored = self.restored(hwnd)?;
        let current_owner = owner(hwnd);
        // 旧 WorkBench 已终止时，Windows 会把跨进程顶层窗口的所有者清空。
        let known_owner = current_owner.is_null()
            || current_owner == self.original_owner()
            || (current_owner == self.host.hwnd() && self.host.matches_instance());
        match recovery_action(self.marker(), self.seal, already_restored, known_owner) {
            RecoveryAction::ClearRecord => return Ok(Recovery::Restored),
            RecoveryAction::Reject => {
                return Err("无法确认原窗口的还原标记或所有者，未操作其他窗口。".into());
            }
            RecoveryAction::Restore => {}
        }
        responsive(hwnd)?;
        clear_crop(hwnd, self.seal)?;
        if !already_restored {
            unsafe { ShowWindow(hwnd, SW_HIDE) };
            set_owner(hwnd, self.original_owner())?;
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
                | SWP_NOOWNERZORDER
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
        let origin = POINT { x: -900, y: 130 };
        for (dpi, left, top) in [(96, 221, 51), (120, 276, 63), (144, 331, 76)] {
            let bounds = Bounds {
                x: 220.5,
                y: 50.5,
                width: 900.0,
                height: 750.0,
                scale: f64::from(dpi) / 96.0,
            };
            let rect = bounds.screen_pixels(dpi, client, origin).unwrap();
            assert_eq!(
                rect,
                Rect {
                    left: origin.x + left,
                    top: origin.y + top,
                    right: origin.x + 1000,
                    bottom: origin.y + 800
                }
            );
            assert!(bounds.screen_pixels(dpi + 48, client, origin).is_none());
        }
        let invalid = Bounds {
            x: f64::NAN,
            y: 0.0,
            width: 10.0,
            height: 10.0,
            scale: 1.0,
        };
        assert!(invalid.screen_pixels(96, client, origin).is_none());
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
        let target = WindowIdentity {
            process: ProcessIdentity {
                pid: 8,
                born: 123_456,
            },
            thread: 16,
            hwnd: 24,
        };
        let saved = Snapshot {
            target,
            host: WindowIdentity {
                process: ProcessIdentity {
                    pid: 18,
                    born: 345_678,
                },
                thread: 26,
                hwnd: 34,
            },
            original_owner: Some(WindowIdentity { hwnd: 25, ..target }),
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

    #[test]
    fn recovery_requires_matching_window_marker_and_known_owner_after_forced_exit() {
        assert_eq!(
            recovery_action(23, 23, false, true),
            RecoveryAction::Restore
        );
        assert_eq!(
            recovery_action(23, 23, false, false),
            RecoveryAction::Reject
        );
        assert_eq!(recovery_action(24, 23, false, true), RecoveryAction::Reject);
        assert_eq!(recovery_action(0, 23, false, true), RecoveryAction::Reject);
        assert_eq!(
            recovery_action(0, 23, true, true),
            RecoveryAction::ClearRecord
        );
    }
}
