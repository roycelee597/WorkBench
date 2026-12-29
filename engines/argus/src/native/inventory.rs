use super::programs;
use crate::protocol::Failure;
use serde_json::{Value, json};
use std::{
    ffi::{OsString, c_void},
    fs,
    io::ErrorKind,
    mem::size_of,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::{Component, Path, PathBuf, Prefix},
    ptr::{null, null_mut},
    slice,
    time::{Duration, Instant},
};
use windows_sys::{
    Win32::{
        Foundation::{
            ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_PATH_NOT_FOUND,
            ERROR_SUCCESS, GetLastError, WIN32_ERROR,
        },
        System::{
            Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
            Registry::{
                HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_WOW64_32KEY,
                KEY_WOW64_64KEY, REG_EXPAND_SZ, REG_SZ, RRF_NOEXPAND, RRF_RT_REG_BINARY,
                RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegCloseKey, RegEnumValueW, RegGetValueW,
                RegOpenKeyExW,
            },
            Services::{
                CloseServiceHandle, ENUM_SERVICE_STATUS_PROCESSW, EnumServicesStatusExW,
                OpenSCManagerW, OpenServiceW, QUERY_SERVICE_CONFIGW, QueryServiceConfig2W,
                QueryServiceConfigW, SC_ENUM_PROCESS_INFO, SC_HANDLE, SC_MANAGER_CONNECT,
                SC_MANAGER_ENUMERATE_SERVICE, SERVICE_AUTO_START, SERVICE_BOOT_START,
                SERVICE_CONFIG_DELAYED_AUTO_START_INFO, SERVICE_CONFIG_DESCRIPTION,
                SERVICE_CONTINUE_PENDING, SERVICE_DELAYED_AUTO_START_INFO, SERVICE_DEMAND_START,
                SERVICE_DESCRIPTIONW, SERVICE_DISABLED, SERVICE_DRIVER, SERVICE_PAUSE_PENDING,
                SERVICE_PAUSED, SERVICE_QUERY_CONFIG, SERVICE_RUNNING, SERVICE_START_PENDING,
                SERVICE_STATE_ALL, SERVICE_STOP_PENDING, SERVICE_STOPPED, SERVICE_SYSTEM_START,
                SERVICE_WIN32,
            },
            Threading::{GetCurrentProcess, IsWow64Process},
        },
        UI::Shell::{
            FOLDERID_CommonStartup, FOLDERID_Startup, KF_FLAG_DONT_VERIFY, SHGetKnownFolderPath,
            SHLoadIndirectString,
        },
    },
    core::GUID,
};

const ENUM_BUFFER_SIZE: usize = 256 * 1024;
const SERVICE_CONFIG_SIZE: usize = 8 * 1024;
const REGISTRY_NAME_SIZE: usize = 16_384;
const READ_BUDGET: Duration = Duration::from_secs(12);
const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const APPROVALS: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved";

fn ensure_time_remaining(deadline: Instant) -> Result<(), Failure> {
    if Instant::now() >= deadline {
        Err(Failure::WindowsTimeout)
    } else {
        Ok(())
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

struct ServiceHandle(SC_HANDLE);

impl ServiceHandle {
    fn from_raw(handle: SC_HANDLE) -> Option<Self> {
        (!handle.is_null()).then(|| Self(handle))
    }
}

impl Drop for ServiceHandle {
    fn drop(&mut self) {
        // 仅持有打开的查询句柄。
        unsafe { CloseServiceHandle(self.0) };
    }
}

// SCM 结果头含指针，按指针对齐。字符串必须处于返回缓冲区内。
struct ServiceBuffer(Vec<usize>);

impl ServiceBuffer {
    fn new(bytes: usize) -> Self {
        Self(vec![0; bytes.div_ceil(size_of::<usize>())])
    }

    fn bytes(&mut self) -> (*mut u8, u32) {
        (self.0.as_mut_ptr().cast(), self.byte_len() as u32)
    }

    fn byte_len(&self) -> usize {
        self.0.len() * size_of::<usize>()
    }

    fn text(&self, pointer: *const u16) -> Option<String> {
        let offset = (pointer as usize).checked_sub(self.0.as_ptr() as usize)?;
        if offset >= self.byte_len() || !offset.is_multiple_of(size_of::<u16>()) {
            return None;
        }
        let remaining = (self.byte_len() - offset) / size_of::<u16>();
        let start = unsafe { self.0.as_ptr().cast::<u8>().add(offset).cast::<u16>() };
        let text = unsafe { slice::from_raw_parts(start, remaining) };
        let end = text.iter().position(|&unit| unit == 0)?;
        let value = String::from_utf16_lossy(&text[..end]);
        (!value.trim().is_empty()).then_some(value)
    }
}

fn localized_text(text: String) -> Option<String> {
    if !text.starts_with('@') {
        return Some(text);
    }
    let source = wide(&text);
    let mut output = vec![0_u16; SERVICE_CONFIG_SIZE];
    let result = unsafe {
        SHLoadIndirectString(
            source.as_ptr(),
            output.as_mut_ptr(),
            output.len() as u32,
            null(),
        )
    };
    if result < 0 {
        return None;
    }
    let end = output.iter().position(|&unit| unit == 0)?;
    (end > 0).then(|| String::from_utf16_lossy(&output[..end]))
}

fn service_state(state: u32) -> Option<&'static str> {
    match state {
        SERVICE_STOPPED => Some("stopped"),
        SERVICE_START_PENDING => Some("startPending"),
        SERVICE_STOP_PENDING => Some("stopPending"),
        SERVICE_RUNNING => Some("running"),
        SERVICE_CONTINUE_PENDING => Some("continuePending"),
        SERVICE_PAUSE_PENDING => Some("pausePending"),
        SERVICE_PAUSED => Some("paused"),
        _ => None,
    }
}

fn service_start_type(start: u32, delayed: bool) -> Option<&'static str> {
    match start {
        SERVICE_AUTO_START if delayed => Some("autoDelayed"),
        SERVICE_AUTO_START => Some("auto"),
        SERVICE_BOOT_START => Some("boot"),
        SERVICE_SYSTEM_START => Some("system"),
        SERVICE_DEMAND_START => Some("demand"),
        SERVICE_DISABLED => Some("disabled"),
        _ => None,
    }
}

fn service_description(query: impl FnOnce(*mut u8, u32) -> bool) -> Option<String> {
    let mut buffer = ServiceBuffer::new(SERVICE_CONFIG_SIZE);
    let (pointer, size) = buffer.bytes();
    if !query(pointer, size) {
        return None;
    }
    let description = unsafe { (*pointer.cast::<SERVICE_DESCRIPTIONW>()).lpDescription };
    buffer.text(description).and_then(localized_text)
}

fn service_config(manager: SC_HANDLE, name: &str) -> (Option<&'static str>, Option<String>) {
    let name = wide(name);
    let handle = unsafe { OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_CONFIG) };
    let Some(handle) = ServiceHandle::from_raw(handle) else {
        // 受保护的服务仍会显示由 SCM 枚举到的项目和状态。
        return (None, None);
    };
    let mut config = ServiceBuffer::new(SERVICE_CONFIG_SIZE);
    let (pointer, size) = config.bytes();
    let config_ptr = pointer.cast::<QUERY_SERVICE_CONFIGW>();
    let mut required = 0;
    let start_type =
        if unsafe { QueryServiceConfigW(handle.0, config_ptr, size, &mut required) } != 0 {
            let start = unsafe { (*config_ptr).dwStartType };
            let mut delayed = SERVICE_DELAYED_AUTO_START_INFO::default();
            let delayed_start = start == SERVICE_AUTO_START
                && unsafe {
                    QueryServiceConfig2W(
                        handle.0,
                        SERVICE_CONFIG_DELAYED_AUTO_START_INFO,
                        (&mut delayed as *mut SERVICE_DELAYED_AUTO_START_INFO).cast(),
                        size_of::<SERVICE_DELAYED_AUTO_START_INFO>() as u32,
                        &mut required,
                    )
                } != 0
                && delayed.fDelayedAutostart != 0;
            service_start_type(start, delayed_start)
        } else {
            None
        };
    let description = service_description(|pointer, size| unsafe {
        QueryServiceConfig2W(
            handle.0,
            SERVICE_CONFIG_DESCRIPTION,
            pointer,
            size,
            &mut required,
        ) != 0
    });
    (start_type, description)
}

pub(super) fn services() -> Result<Vec<Value>, Failure> {
    let handle = unsafe {
        OpenSCManagerW(
            null(),
            null(),
            SC_MANAGER_CONNECT | SC_MANAGER_ENUMERATE_SERVICE,
        )
    };
    let manager = ServiceHandle::from_raw(handle).ok_or(Failure::WindowsUnavailable)?;
    let deadline = Instant::now() + READ_BUDGET;
    let mut rows = Vec::new();
    let mut buffer = ServiceBuffer::new(ENUM_BUFFER_SIZE);
    let mut resume = 0;
    loop {
        ensure_time_remaining(deadline)?;
        let previous_resume = resume;
        let mut returned = 0;
        let mut remaining = 0;
        let (pointer, size) = buffer.bytes();
        let finished = unsafe {
            EnumServicesStatusExW(
                manager.0,
                SC_ENUM_PROCESS_INFO,
                SERVICE_WIN32 | SERVICE_DRIVER,
                SERVICE_STATE_ALL,
                pointer,
                size,
                &mut remaining,
                &mut returned,
                &mut resume,
                null(),
            )
        } != 0;
        if !finished && (unsafe { GetLastError() } != ERROR_MORE_DATA || resume == previous_resume)
        {
            return Err(Failure::WindowsUnavailable);
        }
        if returned as usize > buffer.byte_len() / size_of::<ENUM_SERVICE_STATUS_PROCESSW>() {
            return Err(Failure::WindowsUnavailable);
        }
        let entries = unsafe {
            slice::from_raw_parts(
                pointer.cast::<ENUM_SERVICE_STATUS_PROCESSW>(),
                returned as usize,
            )
        };
        for entry in entries {
            ensure_time_remaining(deadline)?;
            let Some(name) = buffer.text(entry.lpServiceName) else {
                continue;
            };
            let display = buffer.text(entry.lpDisplayName).and_then(localized_text);
            let (start_type, description) = service_config(manager.0, &name);
            let status = entry.ServiceStatusProcess;
            rows.push(json!({
                "name": name,
                "displayName": display,
                "pid": (status.dwProcessId != 0).then_some(status.dwProcessId),
                "state": service_state(status.dwCurrentState),
                "startType": start_type,
                "description": description,
            }));
        }
        if finished {
            return Ok(rows);
        }
    }
}

struct RegistryKey(HKEY);

impl RegistryKey {
    fn open(hive: HKEY, path: &str, view: u32) -> Result<Option<Self>, WIN32_ERROR> {
        let path = wide(path);
        let mut handle = null_mut();
        match unsafe { RegOpenKeyExW(hive, path.as_ptr(), 0, KEY_QUERY_VALUE | view, &mut handle) }
        {
            ERROR_SUCCESS => Ok(Some(Self(handle))),
            ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Ok(None),
            error => Err(error),
        }
    }

    fn run_names(&self, deadline: Instant) -> Result<Vec<String>, Failure> {
        let mut output = Vec::new();
        let mut name = vec![0_u16; REGISTRY_NAME_SIZE];
        for index in 0_u32.. {
            ensure_time_remaining(deadline)?;
            let mut length = name.len() as u32;
            let mut kind = 0;
            let result = unsafe {
                RegEnumValueW(
                    self.0,
                    index,
                    name.as_mut_ptr(),
                    &mut length,
                    null(),
                    &mut kind,
                    null_mut(),
                    null_mut(),
                )
            };
            match result {
                ERROR_NO_MORE_ITEMS => return Ok(output),
                ERROR_SUCCESS if length > 0 && matches!(kind, REG_SZ | REG_EXPAND_SZ) => {
                    output.push(String::from_utf16_lossy(&name[..length as usize]));
                }
                ERROR_SUCCESS => {}
                _ => return Err(Failure::WindowsUnavailable),
            }
        }
        unreachable!("注册表值索引已耗尽")
    }

    fn command(&self, name: &[u16]) -> Option<String> {
        let mut size = 0;
        let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
        let query = |data: *mut c_void, size: &mut u32| unsafe {
            RegGetValueW(self.0, null(), name.as_ptr(), flags, null_mut(), data, size)
        };
        if query(null_mut(), &mut size) != ERROR_SUCCESS || !(2..=65_536).contains(&size) {
            return None;
        }
        let mut buffer = vec![0_u16; (size as usize).div_ceil(2)];
        if query(buffer.as_mut_ptr().cast(), &mut size) != ERROR_SUCCESS {
            return None;
        }
        let end = buffer
            .iter()
            .position(|&value| value == 0)
            .unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    }
}

impl Drop for RegistryKey {
    fn drop(&mut self) {
        unsafe { RegCloseKey(self.0) };
    }
}

fn decode_approval(bytes: &[u8]) -> Option<bool> {
    let [state, rest @ ..] = bytes else {
        return None;
    };
    // Explorer 的批准记录通常是 12 字节。只识别已知状态，其他格式保留未知。
    if rest.len() != 11 || rest[..3] != [0; 3] {
        return None;
    }
    match state {
        2 | 6 => Some(true),
        3 | 7 => Some(false),
        _ => None,
    }
}

fn approved(key: &Result<Option<RegistryKey>, WIN32_ERROR>, name: &[u16]) -> Option<bool> {
    let Some(key) = key.as_ref().ok()? else {
        return Some(true);
    };
    let mut bytes = [0_u8; 12];
    let mut size = bytes.len() as u32;
    match unsafe {
        RegGetValueW(
            key.0,
            null(),
            name.as_ptr(),
            RRF_RT_REG_BINARY,
            null_mut(),
            bytes.as_mut_ptr().cast(),
            &mut size,
        )
    } {
        ERROR_FILE_NOT_FOUND => Some(true),
        ERROR_SUCCESS if size as usize <= bytes.len() => decode_approval(&bytes[..size as usize]),
        _ => None,
    }
}

fn approval_key(hive: HKEY, area: &str, view: u32) -> Result<Option<RegistryKey>, WIN32_ERROR> {
    RegistryKey::open(hive, &format!(r"{APPROVALS}\{area}"), view)
}

fn startup_entry(
    name: &str,
    location: &str,
    identity: &str,
    enabled: Option<bool>,
    command: Option<String>,
) -> Value {
    let id = programs::stable_key("startup", (location, identity.to_lowercase()));
    let command = command
        .map(|command| command.trim().chars().take(4096).collect::<String>())
        .filter(|command| !command.is_empty());
    let program = command
        .as_deref()
        .and_then(programs::command_program_path)
        .and_then(|path| programs::program_key(&path));
    let name = name.chars().take(512).collect::<String>();
    let mut row = json!({
        "id": id, "name": name, "publisher": null, "enabled": enabled,
        "location": location, "command": command,
    });
    if let Some(key) = program {
        row["programKey"] = json!(key);
    }
    row
}

fn registry_startup(
    hive: HKEY,
    view: u32,
    approved_view: u32,
    area: &str,
    location: &str,
    deadline: Instant,
) -> Result<Vec<Value>, Failure> {
    let Some(run) = RegistryKey::open(hive, RUN, view).map_err(|_| Failure::WindowsUnavailable)?
    else {
        return Ok(Vec::new());
    };
    let key = approval_key(hive, area, approved_view);
    let mut rows = Vec::new();
    for name in run.run_names(deadline)? {
        ensure_time_remaining(deadline)?;
        let lookup = wide(&name);
        rows.push(startup_entry(
            &name,
            location,
            &name,
            approved(&key, &lookup),
            run.command(&lookup),
        ));
    }
    Ok(rows)
}

struct ComApartment;

impl ComApartment {
    fn initialize() -> Result<Self, Failure> {
        if unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) } < 0 {
            Err(Failure::WindowsUnavailable)
        } else {
            Ok(Self)
        }
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct ShellString(*mut u16);

impl Drop for ShellString {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(self.0.cast::<c_void>()) };
    }
}

fn startup_folder(id: &GUID) -> Result<PathBuf, Failure> {
    let mut raw = ShellString(null_mut());
    // 只定位已知文件夹，无创建标志。先拒绝 UNC 路径，再扫描目录。
    let result =
        unsafe { SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY as u32, null_mut(), &mut raw.0) };
    if result < 0 || raw.0.is_null() {
        return Err(Failure::WindowsUnavailable);
    }
    let mut len = 0;
    while len < 32_768 && unsafe { *raw.0.add(len) } != 0 {
        len += 1;
    }
    if len == 32_768 {
        return Err(Failure::WindowsUnavailable);
    }
    let path = PathBuf::from(OsString::from_wide(unsafe {
        slice::from_raw_parts(raw.0, len)
    }));
    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    {
        return Err(Failure::WindowsUnavailable);
    }
    Ok(path)
}

fn folder_startup(
    id: &GUID,
    hive: HKEY,
    view: u32,
    location: &str,
    deadline: Instant,
) -> Result<Vec<Value>, Failure> {
    let folder = startup_folder(id)?;
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(Failure::WindowsUnavailable),
    };
    let key = approval_key(hive, "StartupFolder", view);
    let mut rows = Vec::new();
    for entry in entries {
        ensure_time_remaining(deadline)?;
        let Ok(entry) = entry else { continue };
        let filename = entry.file_name();
        if filename.eq_ignore_ascii_case("desktop.ini")
            || !entry
                .file_type()
                .is_ok_and(|kind| kind.is_file() || kind.is_symlink())
        {
            continue;
        }
        let name = Path::new(&filename)
            .file_stem()
            .unwrap_or(&filename)
            .to_string_lossy();
        let lookup = filename.encode_wide().chain([0]).collect::<Vec<_>>();
        let path = entry.path();
        let command = if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("lnk"))
        {
            programs::link_command(&path)
        } else {
            Some(format!("\"{}\"", path.to_string_lossy()))
        };
        rows.push(startup_entry(
            &name,
            location,
            &filename.to_string_lossy(),
            approved(&key, &lookup),
            command,
        ));
    }
    Ok(rows)
}

fn has_registry_views() -> bool {
    if cfg!(target_pointer_width = "64") {
        return true;
    }
    let mut wow64 = 0;
    (unsafe { IsWow64Process(GetCurrentProcess(), &mut wow64) }) != 0 && wow64 != 0
}

pub(super) fn startup() -> Result<Vec<Value>, Failure> {
    let deadline = Instant::now() + READ_BUDGET;
    let mut rows = Vec::new();
    let mut accessible_sources = 0;
    let mut append = |source: Result<Vec<Value>, Failure>| match source {
        Ok(values) => {
            accessible_sources += 1;
            rows.extend(values);
            Ok(())
        }
        Err(Failure::WindowsUnavailable) => Ok(()),
        Err(error) => Err(error),
    };
    let machine_view = if has_registry_views() {
        KEY_WOW64_64KEY
    } else {
        0
    };
    append(registry_startup(
        HKEY_CURRENT_USER,
        0,
        0,
        "Run",
        "hkcuRun",
        deadline,
    ))?;
    append(registry_startup(
        HKEY_LOCAL_MACHINE,
        machine_view,
        machine_view,
        "Run",
        "hklmRun",
        deadline,
    ))?;
    if machine_view != 0 {
        append(registry_startup(
            HKEY_LOCAL_MACHINE,
            KEY_WOW64_32KEY,
            machine_view,
            "Run32",
            "hklmRun32",
            deadline,
        ))?;
    }
    if let Ok(_com) = ComApartment::initialize() {
        append(folder_startup(
            &FOLDERID_Startup,
            HKEY_CURRENT_USER,
            0,
            "userFolder",
            deadline,
        ))?;
        append(folder_startup(
            &FOLDERID_CommonStartup,
            HKEY_LOCAL_MACHINE,
            machine_view,
            "commonFolder",
            deadline,
        ))?;
    }
    if accessible_sources == 0 {
        return Err(Failure::WindowsUnavailable);
    }
    rows.sort_by_cached_key(|row| {
        (
            row["location"].as_str().unwrap_or_default().to_owned(),
            row["name"].as_str().unwrap_or_default().to_lowercase(),
        )
    });
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_utf16_service_description_from_the_scm_response_buffer() {
        let expected = "测试服务的说明";
        let observed = service_description(|buffer, size| {
            let text = wide(expected);
            let offset = size_of::<SERVICE_DESCRIPTIONW>();
            assert!(offset + text.len() * size_of::<u16>() <= size as usize);
            let pointer = unsafe { buffer.add(offset).cast::<u16>() };
            unsafe {
                pointer.copy_from_nonoverlapping(text.as_ptr(), text.len());
                buffer
                    .cast::<SERVICE_DESCRIPTIONW>()
                    .write(SERVICE_DESCRIPTIONW {
                        lpDescription: pointer,
                    });
            }
            true
        });
        assert_eq!(observed.as_deref(), Some(expected));
        assert_eq!(service_description(|_, _| false), None);
        assert_eq!(service_description(|_, _| true), None);
    }

    #[test]
    fn maps_documented_service_state_and_automatic_delay() {
        assert_eq!(service_state(SERVICE_PAUSE_PENDING), Some("pausePending"));
        assert_eq!(service_state(0), None);
        assert_eq!(
            service_start_type(SERVICE_AUTO_START, true),
            Some("autoDelayed")
        );
        assert_eq!(
            service_start_type(SERVICE_DEMAND_START, false),
            Some("demand")
        );
    }

    #[test]
    fn startup_identity_survives_label_and_command_changes_but_distinguishes_sources() {
        let command = r#""X:\Synthetic Folder\app.exe" --sample"#;
        let current = startup_entry(
            "示例",
            "hkcuRun",
            "SyntheticItem",
            Some(true),
            Some(command.into()),
        );
        let updated = startup_entry("新名称", "hkcuRun", "syntheticitem", Some(false), None);
        let another_source = startup_entry(
            "示例",
            "hklmRun",
            "SyntheticItem",
            Some(true),
            Some(command.into()),
        );
        assert_eq!(current["id"], updated["id"]);
        assert_ne!(current["id"], another_source["id"]);
        assert_eq!(current["command"], command);
        assert!(
            current["programKey"]
                .as_str()
                .is_some_and(|value| value.starts_with("exe-"))
        );
        assert!(updated["command"].is_null());
    }

    #[test]
    fn explorer_approval_accepts_known_records_and_preserves_unknown_values() {
        for (state, expected) in [
            (2, Some(true)),
            (6, Some(true)),
            (3, Some(false)),
            (7, Some(false)),
            (42, None),
        ] {
            let mut bytes = [0; 12];
            bytes[0] = state;
            assert_eq!(decode_approval(&bytes), expected);
        }
        assert_eq!(decode_approval(&[2]), None);
        assert_eq!(decode_approval(&[2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), None);
        assert_eq!(approved(&Ok(None), &wide("合成启动项")), Some(true));
    }
}
