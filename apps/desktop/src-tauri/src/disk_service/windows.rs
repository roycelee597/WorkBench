use super::DiskStatus;
use sha2::{Digest, Sha256};
use std::{
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_CANCELLED, ERROR_SERVICE_DOES_NOT_EXIST, GetLastError, WAIT_OBJECT_0,
    },
    Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    },
    System::{
        Com::{COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize},
        Services::{
            CloseServiceHandle, OpenSCManagerW, OpenServiceW, SC_MANAGER_CONNECT,
            SERVICE_QUERY_STATUS,
        },
        SystemInformation::GetSystemDirectoryW,
        Threading::{GetExitCodeProcess, WaitForSingleObject},
    },
    UI::{
        Shell::{SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW},
        WindowsAndMessaging::SW_HIDE,
    },
};

#[path = "../../../../../engines/argus/src/disk_ipc/identity.rs"]
#[allow(dead_code, unused_imports)]
mod identity;
pub(super) use identity::valid_instance;

const MAX_HELPER: u64 = 8 * 1024 * 1024;
const SERVICE_ENTRY: &str = "service/workbench-disk-service.exe";

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn has_service(instance: &str) -> Result<bool, ()> {
    let name = wide(identity::service_name(instance).ok_or(())?);
    let manager = unsafe { OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT) };
    if manager.is_null() {
        return Err(());
    }
    let service = unsafe { OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_STATUS) };
    let missing = service.is_null() && unsafe { GetLastError() } == ERROR_SERVICE_DOES_NOT_EXIST;
    unsafe { CloseServiceHandle(manager) };
    if service.is_null() {
        return if missing { Ok(false) } else { Err(()) };
    }
    unsafe { CloseServiceHandle(service) };
    Ok(true)
}

pub(super) fn status(instance: &str, expected: Option<&str>) -> DiskStatus {
    let result = (|| {
        let present = has_service(instance).ok()?;
        let marker = identity::read_install_marker(instance).ok()?;
        let Some(marker) = marker else {
            return Some(if present {
                DiskStatus::Unavailable
            } else {
                DiskStatus::NotInstalled
            });
        };
        if identity::current_owner_sid().ok()? != marker.owner {
            return Some(DiskStatus::Unavailable);
        }
        Some(if present && expected == Some(marker.sha256.as_str()) {
            DiskStatus::Ready
        } else {
            DiskStatus::Reauthorize
        })
    })();
    result.unwrap_or(DiskStatus::Unavailable)
}

fn matches_digest(bytes: &[u8], expected: &str) -> bool {
    identity::valid_sha256(expected) && format!("{:x}", Sha256::digest(bytes)) == expected
}

fn trusted_payload(app: &AppHandle, expected: &str) -> Result<Vec<u8>, String> {
    let path = crate::module_runtime::bundled_monitor_package(app)?;
    let mut package = zip::ZipArchive::new(File::open(path).map_err(|_| "无法读取官方系统监控包")?)
        .map_err(|_| "官方系统监控包损坏")?;
    let mut digest = String::new();
    package
        .by_name("service/sha256.txt")
        .map_err(|_| "官方包缺少增强数据校验信息")?
        .take(65)
        .read_to_string(&mut digest)
        .map_err(|_| "增强数据校验信息无效")?;
    let mut payload = Vec::new();
    package
        .by_name(SERVICE_ENTRY)
        .map_err(|_| "官方包缺少增强数据服务")?
        .take(MAX_HELPER + 1)
        .read_to_end(&mut payload)
        .map_err(|_| "无法读取增强数据服务")?;
    if digest != expected
        || payload.len() as u64 > MAX_HELPER
        || !matches_digest(&payload, expected)
    {
        return Err("增强数据服务与宿主登记的 SHA-256 不一致".into());
    }
    Ok(payload)
}

fn system_directory() -> Result<PathBuf, String> {
    let mut directory = [0; 1024];
    let len =
        unsafe { GetSystemDirectoryW(directory.as_mut_ptr(), directory.len() as u32) } as usize;
    if len == 0 || len >= directory.len() {
        return Err("无法定位 Windows 系统目录".into());
    }
    Ok(PathBuf::from(OsString::from_wide(&directory[..len])))
}

fn lock_directories(path: &Path) -> Result<Vec<File>, String> {
    if !crate::module_runtime::local_path(path) {
        return Err("增强数据临时目录不是本机普通目录".into());
    }
    let mut dirs = path
        .ancestors()
        .filter(|dir| dir.parent().is_some())
        .collect::<Vec<_>>();
    dirs.reverse();
    dirs.into_iter()
        .map(|directory| {
            let lock = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(directory)
                .map_err(|_| "无法锁定增强数据临时目录")?;
            let metadata = lock.metadata().map_err(|_| "无法确认增强数据临时目录")?;
            if !metadata.is_dir() || crate::module_runtime::linked(&metadata) {
                return Err("增强数据临时目录遇到重解析点".into());
            }
            Ok(lock)
        })
        .collect()
}

fn utf16le(value: &str) -> Vec<u8> {
    value.encode_utf16().flat_map(u16::to_le_bytes).collect()
}

fn bootstrap(path: &str, instance: &str, owner: &str, digest: &str, install: bool) -> String {
    let operation = if install { "install" } else { "uninstall" };
    format!(
        "$source=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('{}'))\n$instance='{}'\n$owner='{}'\n$digest='{}'\n$operation='{}'\n{}",
        base64(&utf16le(path)),
        instance,
        owner,
        digest,
        operation,
        include_str!("install.ps1")
    )
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        output.push(ALPHABET[(a >> 2) as usize] as char);
        output.push(ALPHABET[((a & 3) << 4 | b >> 4) as usize] as char);
        output.push(if chunk.len() > 1 {
            ALPHABET[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn elevate(script: &str) -> Result<(), String> {
    let bytes = utf16le(script);
    let arguments = wide(format!(
        "-NoProfile -NonInteractive -EncodedCommand {}",
        base64(&bytes)
    ));
    let directory = system_directory()?;
    let executable = wide(directory.join("WindowsPowerShell/v1.0/powershell.exe"));
    let directory = wide(&directory);
    let verb = wide("runas");
    let mut launch: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    launch.cbSize = std::mem::size_of_val(&launch) as u32;
    launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
    launch.lpVerb = verb.as_ptr();
    launch.lpFile = executable.as_ptr();
    launch.lpParameters = arguments.as_ptr();
    launch.lpDirectory = directory.as_ptr();
    launch.nShow = SW_HIDE;
    let initialized = unsafe {
        CoInitializeEx(
            null_mut(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    } >= 0;
    let accepted = unsafe { ShellExecuteExW(&mut launch) } != 0;
    let last_error = unsafe { GetLastError() };
    if initialized {
        unsafe { CoUninitialize() };
    }
    if !accepted || launch.hProcess.is_null() {
        return Err(if last_error == ERROR_CANCELLED {
            "已取消 Windows 管理员授权，可稍后重试"
        } else {
            "未能启动增强数据授权程序"
        }
        .into());
    }
    let mut code = 3;
    let completed = unsafe {
        WaitForSingleObject(launch.hProcess, 120_000) == WAIT_OBJECT_0
            && GetExitCodeProcess(launch.hProcess, &mut code) != 0
    };
    unsafe { CloseHandle(launch.hProcess) };
    if completed && code == 0 {
        Ok(())
    } else if completed && code == 4 {
        Err("无法确认该服务属于当前实例和 Windows 用户".into())
    } else {
        Err("增强数据授权或清理失败，请重试".into())
    }
}

pub(super) fn run_helper(app: &AppHandle, install: bool, digest: &str) -> Result<(), String> {
    let instance = &app.config().identifier;
    if !valid_instance(instance) {
        return Err("当前 WorkBench 实例标识不支持增强数据".into());
    }
    let owner = identity::current_owner_sid().map_err(|_| "无法识别当前 Windows 用户")?;
    if !identity::valid_owner_sid(&owner) || !identity::valid_sha256(digest) {
        return Err("增强数据授权信息无效".into());
    }
    let payload = trusted_payload(app, digest)?;
    let local = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "无法定位当前实例数据目录")?;
    let staging = tempfile::Builder::new()
        .prefix("disk-authorization-")
        .tempdir_in(local)
        .map_err(|_| "无法创建增强数据授权临时目录")?;
    let _directories = lock_directories(staging.path())?;
    let helper = staging.path().join("payload.bin");
    File::create_new(&helper)
        .and_then(|mut file| file.write_all(&payload))
        .map_err(|_| "无法暂存增强数据服务")?;
    let locked = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&helper)
        .map_err(|_| "无法锁定增强数据服务")?;
    let metadata = locked.metadata().map_err(|_| "无法校验待授权文件")?;
    let mut current = Vec::new();
    (&locked)
        .take(MAX_HELPER + 1)
        .read_to_end(&mut current)
        .map_err(|_| "无法校验待授权文件")?;
    if !metadata.is_file()
        || crate::module_runtime::linked(&metadata)
        || !matches_digest(&current, digest)
    {
        return Err("待授权的增强数据服务已变化".into());
    }
    let helper = helper
        .to_str()
        .ok_or("增强数据授权路径不是有效的 Unicode")?;
    elevate(&bootstrap(helper, instance, &owner, digest, install))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verified_payload_must_match_the_pinned_sha256() {
        let expected = format!("{:x}", Sha256::digest(b"test binary"));
        assert!(matches_digest(b"test binary", &expected));
        assert!(!matches_digest(b"changed", &expected));
        assert!(!matches_digest(b"test binary", &expected.to_uppercase()));
    }

    #[test]
    fn bootstrap_keeps_paths_as_data_and_the_install_action_fixed() {
        let path = "C:\\example’s\\payload.bin";
        let script = bootstrap(
            path,
            "com.royce.workbench.cs2-check-disk",
            "S-1-5-21-1-2-3-1001",
            &"1".repeat(64),
            true,
        );
        assert!(!script.contains(path));
        assert!(script.contains(&format!("FromBase64String('{}')", base64(&utf16le(path)))));
        assert!(script.contains("$operation='install'\n"));
        assert_eq!(base64(b"a"), "YQ==");
        assert_eq!(base64(b"ab"), "YWI=");
        assert_eq!(base64(b"abc"), "YWJj");
    }
}
