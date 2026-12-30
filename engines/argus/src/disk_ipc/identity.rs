use std::io;

pub const INSTALL_FOLDER: &str = "WorkBenchDisk";
pub const SERVICE_BINARY: &str = "workbench-disk-service.exe";
pub const INSTALL_MARKER: &str = "install.txt";

pub fn valid_instance(instance: &str) -> bool {
    instance == "com.royce.workbench"
        || instance
            .strip_prefix("com.royce.workbench.cs2-check-")
            .is_some_and(|suffix| {
                (3..=16).contains(&suffix.len())
                    && suffix
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            })
}

pub fn valid_owner_sid(sid: &str) -> bool {
    // Windows 本地、域和 Entra 用户的规范化数字 SID。
    let Some(subauthorities) = sid
        .strip_prefix("S-1-5-21-")
        .or_else(|| sid.strip_prefix("S-1-12-1-"))
    else {
        return false;
    };
    let mut parts = subauthorities.split('-');
    (0..4).all(|_| {
        parts.next().is_some_and(|part| {
            !part.is_empty()
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && part.parse::<u32>().is_ok()
        })
    }) && parts.next().is_none()
}

pub fn service_name(instance: &str) -> Option<String> {
    valid_instance(instance).then(|| format!("WorkBenchDisk.{instance}"))
}

pub fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Debug, Eq, PartialEq)]
pub struct InstallMarker {
    pub owner: String,
    pub sha256: String,
}

pub fn parse_install_marker(contents: &[u8]) -> io::Result<InstallMarker> {
    std::str::from_utf8(contents)
        .ok()
        .and_then(|text| text.strip_prefix("owner="))
        .and_then(|text| text.split_once("\nsha256="))
        .and_then(|(owner, hash)| Some((owner, hash.strip_suffix('\n')?)))
        .filter(|(owner, hash)| valid_owner_sid(owner) && valid_sha256(hash))
        .map(|(owner, sha256)| InstallMarker {
            owner: owner.to_owned(),
            sha256: sha256.to_owned(),
        })
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "增强磁盘安装标记无效"))
}

pub fn format_install_marker(owner: &str, sha256: &str) -> io::Result<String> {
    if !valid_owner_sid(owner) || !valid_sha256(sha256) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "增强磁盘安装标记无效",
        ));
    }
    Ok(format!("owner={owner}\nsha256={sha256}\n"))
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use std::ffi::OsString;
    use std::fs::{self, OpenOptions};
    use std::io::Read;
    use std::os::windows::{
        ffi::OsStringExt,
        fs::{MetadataExt, OpenOptionsExt},
    };
    use std::path::{Path, PathBuf};
    use std::ptr::null_mut;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree},
        Security::{
            Authorization::ConvertSidToStringSidW, GetTokenInformation, TOKEN_QUERY, TOKEN_USER,
            TokenUser,
        },
        Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        },
        System::{
            Com::CoTaskMemFree,
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
        UI::Shell::{FOLDERID_ProgramFiles, KF_FLAG_DEFAULT_PATH, SHGetKnownFolderPath},
    };

    fn wide_string(value: *const u16) -> OsString {
        // 调用方持有由 Windows 分配且以 NUL 结尾的 UTF-16 字符串。
        let len = unsafe { (0..).take_while(|index| *value.add(*index) != 0).count() };
        OsString::from_wide(unsafe { std::slice::from_raw_parts(value, len) })
    }

    pub fn installed_directory(instance: &str) -> io::Result<PathBuf> {
        if !valid_instance(instance) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "增强磁盘实例无效",
            ));
        }
        let mut folder = null_mut();
        let status = unsafe {
            SHGetKnownFolderPath(
                &FOLDERID_ProgramFiles,
                KF_FLAG_DEFAULT_PATH as u32,
                null_mut(),
                &mut folder,
            )
        };
        if status < 0 || folder.is_null() {
            unsafe { CoTaskMemFree(folder.cast()) };
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "无法读取 Program Files",
            ));
        }
        let path = PathBuf::from(wide_string(folder));
        unsafe { CoTaskMemFree(folder.cast()) };
        Ok(path.join(INSTALL_FOLDER).join(instance))
    }

    pub fn current_owner_sid() -> io::Result<String> {
        let mut token = null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut size = 0;
        unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut size) };
        if !(std::mem::size_of::<TOKEN_USER>() as u32..=4096).contains(&size) {
            unsafe { CloseHandle(token) };
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "无法读取用户 SID",
            ));
        }
        let mut user = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
        let status = unsafe {
            GetTokenInformation(token, TokenUser, user.as_mut_ptr().cast(), size, &mut size)
        };
        let error = io::Error::last_os_error();
        unsafe { CloseHandle(token) };
        if status == 0 {
            return Err(error);
        }
        let sid = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let mut text = null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let value = wide_string(text).into_string().unwrap_or_default();
        unsafe { LocalFree(text.cast()) };
        if !valid_owner_sid(&value) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "增强磁盘用户 SID 无效",
            ));
        }
        Ok(value)
    }

    pub fn read_install_marker(instance: &str) -> io::Result<Option<InstallMarker>> {
        read_marker_at(&installed_directory(instance)?)
    }

    pub(crate) fn read_marker_at(directory: &Path) -> io::Result<Option<InstallMarker>> {
        let invalid = || io::Error::new(io::ErrorKind::PermissionDenied, "增强磁盘安装目录无效");
        let root = directory.parent().ok_or_else(invalid)?;
        for path in [root, directory] {
            match fs::symlink_metadata(path) {
                Ok(metadata)
                    if metadata.is_dir()
                        && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 => {}
                Ok(_) => return Err(invalid()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            }
        }
        let file = match OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(directory.join(INSTALL_MARKER))
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid());
        }
        let mut contents = Vec::new();
        file.take(256).read_to_end(&mut contents)?;
        parse_install_marker(&contents).map(Some)
    }
}

#[cfg(windows)]
pub(crate) use win32::read_marker_at;
#[cfg(windows)]
pub use win32::{current_owner_sid, installed_directory, read_install_marker};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_must_be_exact_owner_and_lowercase_sha256() {
        let owner = "S-1-5-21-1000-1001-1002-1003";
        let hash = "42abcdef".repeat(8);
        let marker = format!("owner={owner}\nsha256={hash}\n");
        assert_eq!(
            parse_install_marker(marker.as_bytes()).unwrap(),
            InstallMarker {
                owner: owner.to_owned(),
                sha256: hash,
            }
        );
        for malformed in [
            marker.to_uppercase(),
            format!("{marker}unexpected=true\n"),
            marker.replace('\n', "\r\n"),
            marker.replace(owner, "S-1-1-0"),
        ] {
            assert!(parse_install_marker(malformed.as_bytes()).is_err());
        }
    }
}
