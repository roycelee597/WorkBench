use std::{
    ffi::{OsStr, c_void},
    fs::File,
    io::{self, Read, Write},
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_ALREADY_EXISTS, ERROR_SUCCESS, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
        LocalFree,
    },
    Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
        Authorization::{
            ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW,
            EXPLICIT_ACCESS_W, GRANT_ACCESS, GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
            SE_KERNEL_OBJECT, SetEntriesInAclW, SetSecurityInfo, TRUSTEE_IS_SID, TRUSTEE_IS_USER,
            TRUSTEE_W,
        },
        CONTAINER_INHERIT_ACE,
        Cryptography::{
            BCRYPT_SHA256_ALG_HANDLE, BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom, BCryptHash,
        },
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetSecurityDescriptorControl,
        INHERIT_ONLY_ACE, IsWellKnownSid, OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, WinBuiltinAdministratorsSid,
        WinLocalSystemSid,
    },
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateDirectoryW, CreateFileW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, GetFileInformationByHandle, GetFileType,
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW, OPEN_EXISTING,
        READ_CONTROL,
    },
    System::Threading::{GetCurrentProcess, PROCESS_QUERY_LIMITED_INFORMATION},
};

const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;
const FULL: u32 = 0x001f_01ff;
const READ_EXECUTE: u32 = 0x0012_00a9;
const TRUSTED_INSTALLER: &str = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
// DELETE_CHILD, WRITE_EA, WRITE_ATTRIBUTES, DELETE, WRITE_DAC, WRITE_OWNER、GENERIC_ALL、GENERIC_WRITE。
const CHANGE_ANCESTOR: u32 = 0x500d_0150;
const CREATE_ENTRY: u32 = 0x0000_0006;
pub(super) const MAX_IMAGE: u64 = 16 * 1024 * 1024;
pub(super) const MAX_MARKER: u64 = 256;

pub fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

fn denied() -> io::Error {
    io::Error::from(io::ErrorKind::PermissionDenied)
}

fn checked(success: i32) -> io::Result<()> {
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

pub(super) struct Descriptor(LocalAllocation);

impl Descriptor {
    pub(super) fn parse(text: &str) -> io::Result<Self> {
        let mut raw = null_mut();
        checked(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide(text).as_ptr(),
                SDDL_REVISION_1,
                &mut raw,
                null_mut(),
            )
        })?;
        Ok(Self(LocalAllocation(raw)))
    }

    pub(super) fn ptr(&self) -> PSECURITY_DESCRIPTOR {
        self.0.0
    }

    pub(super) fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.ptr(),
            bInheritHandle: 0,
        }
    }
}

fn local_sid(text: &str) -> io::Result<LocalAllocation> {
    let mut raw = null_mut();
    checked(unsafe { ConvertStringSidToSidW(wide(text).as_ptr(), &mut raw) })?;
    Ok(LocalAllocation(raw))
}

fn process_query_acl(owner: &str, original: *const ACL) -> io::Result<LocalAllocation> {
    if !crate::disk_ipc::valid_owner_sid(owner) || original.is_null() {
        return Err(denied());
    }
    let sid = local_sid(owner)?;
    let access = EXPLICIT_ACCESS_W {
        grfAccessPermissions: PROCESS_QUERY_LIMITED_INFORMATION,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W {
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: sid.0.cast(),
            ..Default::default()
        },
    };
    let mut acl = null_mut();
    let code = unsafe { SetEntriesInAclW(1, &access, original, &mut acl) };
    if code != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    Ok(LocalAllocation(acl.cast()))
}

pub fn authorize_image_query(owner: &str) -> io::Result<()> {
    // 保留进程原有 DACL，只授予安装用户核对可执行文件路径所需的查询权限。
    let process = unsafe { GetCurrentProcess() };
    let mut original = null_mut();
    let mut descriptor = null_mut();
    let code = unsafe {
        GetSecurityInfo(
            process,
            SE_KERNEL_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut original,
            null_mut(),
            &mut descriptor,
        )
    };
    if code != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    let _original_descriptor = LocalAllocation(descriptor);
    let acl = process_query_acl(owner, original)?;
    let code = unsafe {
        SetSecurityInfo(
            process,
            SE_KERNEL_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            acl.0.cast(),
            null(),
        )
    };
    if code != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    Ok(())
}

fn inspect(file: &File, directory: bool) -> io::Result<()> {
    let handle = file.as_raw_handle();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    checked(unsafe { GetFileInformationByHandle(handle, &mut info) })?;
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK
        || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || (!directory && info.nNumberOfLinks != 1)
    {
        return Err(denied());
    }
    Ok(())
}

fn filesystem_descriptor(reader: &str, directory: bool) -> String {
    let flags = if directory { "OICI" } else { "" };
    // 管理员组持有对象，避免普通用户通过所有者权限重新授予自己写入。
    format!("O:BAG:BAD:P(A;{flags};FA;;;SY)(A;{flags};FA;;;BA)(A;{flags};0x001200a9;;;{reader})")
}

use windows_sys::Win32::Security::PSID;

fn read_acl(file: &File) -> io::Result<(Descriptor, PSID, *mut ACL)> {
    let mut owner = null_mut();
    let mut dacl = null_mut();
    let mut raw = null_mut();
    let result = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut raw,
        )
    };
    if result != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(result as i32));
    }
    let security = Descriptor(LocalAllocation(raw));
    if owner.is_null() || dacl.is_null() {
        return Err(denied());
    }
    Ok((security, owner, dacl))
}

fn trusted_sid(sid: PSID, trusted_installer: PSID) -> bool {
    unsafe {
        IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0
            || IsWellKnownSid(sid, WinLocalSystemSid) != 0
            || EqualSid(sid, trusted_installer) != 0
    }
}

fn check_ancestor_acl(file: &File, program_files: bool) -> io::Result<()> {
    let (_security, owner, dacl) = read_acl(file)?;
    let trusted_installer = local_sid(TRUSTED_INSTALLER)?;
    if !trusted_sid(owner, trusted_installer.0) {
        return Err(denied());
    }
    let change = CHANGE_ANCESTOR | if program_files { CREATE_ENTRY } else { 0 };
    for index in 0..u32::from(unsafe { (*dacl).AceCount }) {
        let mut ace = null_mut();
        checked(unsafe { GetAce(dacl, index, &mut ace) })?;
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        if u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0
            || header.AceType == ACCESS_DENIED_ACE_TYPE
        {
            continue;
        }
        if header.AceType != ACCESS_ALLOWED_ACE_TYPE
            || usize::from(header.AceSize) < size_of::<ACCESS_ALLOWED_ACE>()
        {
            return Err(denied());
        }
        let ace = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
        let sid = std::ptr::addr_of!(ace.SidStart).cast_mut().cast();
        if ace.Mask & change != 0 && !trusted_sid(sid, trusted_installer.0) {
            return Err(denied());
        }
    }
    Ok(())
}

pub(super) fn pin_program_files(path: &Path) -> io::Result<Vec<File>> {
    let mut components = path.components().peekable();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(denied());
    };
    if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        || components.next() != Some(Component::RootDir)
    {
        return Err(denied());
    }
    let mut ancestor = PathBuf::from(prefix.as_os_str());
    ancestor.push(r"\");
    let root = open_dir(&ancestor, None, false)?;
    check_ancestor_acl(&root, components.peek().is_none())?;
    let mut directories = vec![root];
    while let Some(Component::Normal(name)) = components.next() {
        ancestor.push(name);
        let file = open_dir(&ancestor, None, false)?;
        check_ancestor_acl(&file, components.peek().is_none())?;
        directories.push(file);
    }
    if ancestor != path {
        return Err(denied());
    }
    Ok(directories)
}

fn check_acl(file: &File, reader: &str, directory: bool) -> io::Result<()> {
    let reader = local_sid(reader)?;
    let (security, owner, dacl) = read_acl(file)?;
    let mut control = 0;
    let mut revision = 0;
    checked(unsafe { GetSecurityDescriptorControl(security.ptr(), &mut control, &mut revision) })?;
    if unsafe { IsWellKnownSid(owner, WinBuiltinAdministratorsSid) } == 0
        || control & SE_DACL_PROTECTED == 0
        || unsafe { (*dacl).AceCount } != 3
    {
        return Err(denied());
    }
    let mut seen = [false; 3];
    let flags = if directory {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    for index in 0..3 {
        let mut ace = null_mut();
        checked(unsafe { GetAce(dacl as *const ACL, index, &mut ace) })?;
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        if header.AceType != ACCESS_ALLOWED_ACE_TYPE
            || u32::from(header.AceFlags) != flags
            || usize::from(header.AceSize) < size_of::<ACCESS_ALLOWED_ACE>()
        {
            return Err(denied());
        }
        let ace = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
        let sid = std::ptr::addr_of!(ace.SidStart).cast_mut().cast();
        let (principal, mask) = if unsafe { IsWellKnownSid(sid, WinLocalSystemSid) } != 0 {
            (0, FULL)
        } else if unsafe { IsWellKnownSid(sid, WinBuiltinAdministratorsSid) } != 0 {
            (1, FULL)
        } else if unsafe { EqualSid(sid, reader.0) } != 0 {
            (2, READ_EXECUTE)
        } else {
            return Err(denied());
        };
        if seen[principal] || ace.Mask != mask {
            return Err(denied());
        }
        seen[principal] = true;
    }
    Ok(())
}

pub(super) fn open_dir(path: &Path, reader: Option<&str>, create: bool) -> io::Result<File> {
    let native = wide(path);
    if create {
        let descriptor =
            Descriptor::parse(&filesystem_descriptor(reader.ok_or_else(denied)?, true))?;
        if unsafe { CreateDirectoryW(native.as_ptr(), &descriptor.attributes()) } == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_ALREADY_EXISTS as i32) {
                return Err(error);
            }
        }
    }
    let raw = unsafe {
        CreateFileW(
            native.as_ptr(),
            FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // 目录句柄不共享 DELETE，防止验证后替换路径。
    let file = unsafe { File::from_raw_handle(raw) };
    inspect(&file, true)?;
    if let Some(reader) = reader {
        check_acl(&file, reader, true)?;
    }
    Ok(file)
}

pub(super) fn read_file(path: &Path, reader: Option<&str>, limit: u64) -> io::Result<Vec<u8>> {
    let raw = unsafe {
        CreateFileW(
            wide(path).as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(raw) };
    inspect(&file, false)?;
    if let Some(reader) = reader {
        check_acl(&file, reader, false)?;
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(denied());
    }
    Ok(bytes)
}

// 仅对受保护目录下的固定名字使用，源数据已从原始 EXE 的只读句柄取出并校验。
pub(super) fn write_file(path: &Path, reader: &str, bytes: &[u8]) -> io::Result<()> {
    let mut suffix = [0; 16];
    if unsafe {
        BCryptGenRandom(
            null_mut(),
            suffix.as_mut_ptr(),
            suffix.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    } < 0
    {
        return Err(io::Error::other("无法创建安装暂存文件"));
    }
    let mut name = "-install-".to_owned();
    for byte in suffix {
        use std::fmt::Write as _;
        let _ = write!(name, "{byte:02x}");
    }
    let scratch = path.with_file_name(name);
    let descriptor = Descriptor::parse(&filesystem_descriptor(reader, false))?;
    let raw = unsafe {
        CreateFileW(
            wide(&scratch).as_ptr(),
            GENERIC_WRITE | GENERIC_READ,
            FILE_SHARE_READ,
            &descriptor.attributes(),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let mut file = unsafe { File::from_raw_handle(raw) };
    let result = (|| {
        inspect(&file, false)?;
        check_acl(&file, reader, false)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        checked(unsafe {
            MoveFileExW(
                wide(&scratch).as_ptr(),
                wide(path).as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        })
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&scratch);
    }
    result
}

pub(super) fn sha256(bytes: &[u8]) -> io::Result<String> {
    let length = u32::try_from(bytes.len()).map_err(|_| denied())?;
    let mut digest = [0u8; 32];
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            null(),
            0,
            bytes.as_ptr(),
            length,
            digest.as_mut_ptr(),
            digest.len() as u32,
        )
    };
    if status < 0 {
        return Err(io::Error::other("SHA-256 不可用"));
    }
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::disk_ipc::valid_sha256;

    #[test]
    fn rejects_nonmatching_or_malformed_hashes() {
        let hash = sha256(b"abc").unwrap();
        assert_eq!(
            hash,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(valid_sha256(&hash));
        assert!(!valid_sha256(&hash.to_uppercase()));
        assert!(!valid_sha256("00"));
        assert_ne!(sha256(b"abc!").unwrap(), hash);
    }

    #[test]
    fn directory_and_file_acls_are_protected_and_have_three_principals() {
        let owner = "S-1-5-21-1000-1001-1002-1003";
        assert_eq!(
            filesystem_descriptor(owner, true),
            "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001200a9;;;S-1-5-21-1000-1001-1002-1003)",
        );
        assert!(Descriptor::parse(&filesystem_descriptor(owner, false)).is_ok());
        assert!(Descriptor::parse(&filesystem_descriptor("BU", true)).is_ok());
    }

    #[test]
    fn process_acl_adds_only_image_query_for_the_installing_user() {
        use windows_sys::Win32::Security::GetSecurityDescriptorDacl;

        let owner = "S-1-5-21-1000-1001-1002-1003";
        let descriptor = Descriptor::parse("D:P(A;;GA;;;SY)").unwrap();
        let mut present = 0;
        let mut defaulted = 0;
        let mut initial = null_mut();
        assert_ne!(
            unsafe {
                GetSecurityDescriptorDacl(
                    descriptor.ptr(),
                    &mut present,
                    &mut initial,
                    &mut defaulted,
                )
            },
            0
        );
        assert_ne!(present, 0);
        let merged = process_query_acl(owner, initial).unwrap();
        assert!(process_query_acl("S-1-1-0", initial).is_err());
        let dacl = merged.0.cast::<ACL>();
        assert_eq!(unsafe { (*dacl).AceCount }, 2);
        let owner = local_sid(owner).unwrap();
        let mut granted = [false; 2];
        for index in 0..2 {
            let mut entry = null_mut();
            assert_ne!(unsafe { GetAce(dacl, index, &mut entry) }, 0);
            let ace = unsafe { &*entry.cast::<ACCESS_ALLOWED_ACE>() };
            let sid = std::ptr::addr_of!(ace.SidStart).cast_mut().cast();
            if unsafe { EqualSid(sid, owner.0) } != 0 {
                assert_eq!(ace.Mask, PROCESS_QUERY_LIMITED_INFORMATION);
                granted[0] = true;
            } else {
                assert_ne!(unsafe { IsWellKnownSid(sid, WinLocalSystemSid) }, 0);
                assert_eq!(ace.Mask, windows_sys::Win32::Foundation::GENERIC_ALL);
                granted[1] = true;
            }
        }
        assert_eq!(granted, [true, true]);
    }
}
