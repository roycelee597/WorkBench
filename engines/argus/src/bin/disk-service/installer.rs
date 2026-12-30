use argus_engine::disk_ipc::{
    INSTALL_MARKER, SERVICE_BINARY,
    identity::{format_install_marker, parse_install_marker},
    installed_directory,
};
use std::{
    env, fs, io,
    mem::size_of,
    os::windows::io::{FromRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_GEN_FAILURE, ERROR_INSUFFICIENT_BUFFER, ERROR_SERVICE_DOES_NOT_EXIST,
        ERROR_SERVICE_NOT_ACTIVE, ERROR_SHARING_VIOLATION, WAIT_ABANDONED, WAIT_OBJECT_0,
    },
    Security::{DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION},
    System::{
        Services::{
            ChangeServiceConfig2W, ChangeServiceConfigW, CloseServiceHandle, ControlService,
            CreateServiceW, DeleteService, OpenSCManagerW, OpenServiceW, QUERY_SERVICE_CONFIGW,
            QueryServiceConfigW, QueryServiceStatusEx, SC_HANDLE, SC_MANAGER_CONNECT,
            SC_MANAGER_CREATE_SERVICE, SC_STATUS_PROCESS_INFO, SERVICE_ALL_ACCESS,
            SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO, SERVICE_CONTROL_STOP, SERVICE_DEMAND_START,
            SERVICE_DISABLED, SERVICE_ERROR_NORMAL, SERVICE_NO_CHANGE,
            SERVICE_REQUIRED_PRIVILEGES_INFOW, SERVICE_STATUS, SERVICE_STATUS_PROCESS,
            SERVICE_STOP_PENDING, SERVICE_STOPPED, SERVICE_WIN32_OWN_PROCESS,
            SetServiceObjectSecurity,
        },
        Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject},
    },
};

use crate::{
    Identity,
    security::{self, Descriptor, MAX_IMAGE, MAX_MARKER, wide},
};

const BUILTIN_USERS: &str = "S-1-5-32-545";

pub(super) enum Failure {
    System(io::Error),
    Conflict,
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::System(error)
    }
}

impl Failure {
    pub(super) fn status(&self) -> u32 {
        match self {
            Self::System(error) => error
                .raw_os_error()
                .and_then(|status| status.try_into().ok())
                .unwrap_or(ERROR_GEN_FAILURE),
            Self::Conflict => ERROR_GEN_FAILURE,
        }
    }
}

type Result<T> = std::result::Result<T, Failure>;

fn checked(success: i32) -> io::Result<()> {
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct Service(SC_HANDLE);

impl Service {
    fn new(handle: SC_HANDLE) -> io::Result<Self> {
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        unsafe { CloseServiceHandle(self.0) };
    }
}

struct Maintenance(OwnedHandle);

impl Maintenance {
    fn lock(service_name: &str) -> io::Result<Self> {
        let descriptor = Descriptor::parse("O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)")?;
        let name = wide(format!(r"Global\{service_name}.Maintenance"));
        let handle = unsafe { CreateMutexW(&descriptor.attributes(), 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(handle) };
        match unsafe { WaitForSingleObject(handle, 3_000) } {
            WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self(owned)),
            _ => Err(io::Error::from(io::ErrorKind::WouldBlock)),
        }
    }
}

impl Drop for Maintenance {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        unsafe { ReleaseMutex(self.0.as_raw_handle()) };
    }
}

struct Location {
    program_files: PathBuf,
    root: PathBuf,
    leaf: PathBuf,
}

impl Location {
    fn get(instance: &str) -> io::Result<Self> {
        let leaf = installed_directory(instance)?;
        let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
        let root = leaf.parent().ok_or_else(invalid)?.to_path_buf();
        let program_files = root.parent().ok_or_else(invalid)?.to_path_buf();
        Ok(Self {
            program_files,
            root,
            leaf,
        })
    }

    fn binary(&self) -> PathBuf {
        self.leaf.join(SERVICE_BINARY)
    }

    fn marker(&self) -> PathBuf {
        self.leaf.join(INSTALL_MARKER)
    }
}

fn verify_owner(
    location: &Location,
    identity: &Identity,
    must_exist: bool,
) -> Result<Option<String>> {
    match security::read_file(&location.marker(), Some(&identity.owner), MAX_MARKER) {
        Ok(bytes) => {
            let marker = parse_install_marker(&bytes).map_err(|_| Failure::Conflict)?;
            if marker.owner != identity.owner {
                return Err(Failure::Conflict);
            }
            Ok(Some(marker.sha256))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound && !must_exist => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn service_image(path: &Path, identity: &Identity) -> io::Result<String> {
    let path = path
        .to_str()
        .filter(|path| !path.contains(['"', '%']))
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    Ok(format!(
        "\"{path}\" serve {} {}",
        identity.instance, identity.owner
    ))
}

fn service_acl(owner: &str) -> String {
    // 0x14 只允许查询状态与启动，不授予更改配置、停止或删除。
    format!("O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x00000014;;;{owner})")
}

fn open_manager() -> io::Result<Service> {
    // 普通权限无法取得 CREATE_SERVICE。先检查此权限再接触任何安装目录。
    Service::new(unsafe {
        OpenSCManagerW(
            null(),
            null(),
            SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE,
        )
    })
}

fn open_service(manager: &Service, service_name: &str) -> io::Result<Option<Service>> {
    match Service::new(unsafe {
        OpenServiceW(manager.0, wide(service_name).as_ptr(), SERVICE_ALL_ACCESS)
    }) {
        Ok(service) => Ok(Some(service)),
        Err(error) if error.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST as i32) => Ok(None),
        Err(error) => Err(error),
    }
}

fn validate_registration(service: &Service, image: &str) -> Result<()> {
    let mut needed = 0;
    if unsafe { QueryServiceConfigW(service.0, null_mut(), 0, &mut needed) } != 0
        || io::Error::last_os_error().raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32)
        || !(size_of::<QUERY_SERVICE_CONFIGW>() as u32..=8192).contains(&needed)
    {
        return Err(Failure::Conflict);
    }
    let mut storage = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
    let config = storage.as_mut_ptr().cast::<QUERY_SERVICE_CONFIGW>();
    checked(unsafe { QueryServiceConfigW(service.0, config, needed, &mut needed) })?;
    // 字符串由 SCM 写入同一查询缓冲区。
    let matches = |value: *const u16, expected: &str| {
        if value.is_null() || !value.is_aligned() {
            return false;
        }
        let expected = wide(expected);
        let offset = (value as usize).checked_sub(storage.as_ptr() as usize);
        offset.is_some_and(|offset| {
            offset
                .checked_add(expected.len() * size_of::<u16>())
                .is_some_and(|end| {
                    end <= storage.len() * size_of::<usize>()
                        && unsafe { std::slice::from_raw_parts(value, expected.len()) } == expected
                })
        })
    };
    let config = unsafe { &*config };
    if config.dwServiceType != SERVICE_WIN32_OWN_PROCESS
        || !matches!(config.dwStartType, SERVICE_DEMAND_START | SERVICE_DISABLED)
        || !matches(config.lpBinaryPathName, image)
        || !matches(config.lpServiceStartName, "LocalSystem")
    {
        return Err(Failure::Conflict);
    }
    Ok(())
}

fn prepare_service(service: &Service, identity: &Identity) -> io::Result<()> {
    let descriptor = Descriptor::parse(&service_acl(&identity.owner))?;
    checked(unsafe {
        SetServiceObjectSecurity(
            service.0,
            DACL_SECURITY_INFORMATION | OWNER_SECURITY_INFORMATION,
            descriptor.ptr(),
        )
    })?;
    // SCM 保留的 SeChangeNotifyPrivilege 是系统兼容性行为，不另外授予。
    let mut privileges = wide("SeSystemProfilePrivilege\0");
    let options = SERVICE_REQUIRED_PRIVILEGES_INFOW {
        pmszRequiredPrivileges: privileges.as_mut_ptr(),
    };
    checked(unsafe {
        ChangeServiceConfig2W(
            service.0,
            SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO,
            (&options as *const SERVICE_REQUIRED_PRIVILEGES_INFOW).cast(),
        )
    })
}

fn set_start_type(service: &Service, start: u32) -> io::Result<()> {
    checked(unsafe {
        ChangeServiceConfigW(
            service.0,
            SERVICE_NO_CHANGE,
            start,
            SERVICE_NO_CHANGE,
            null(),
            null(),
            null_mut(),
            null(),
            null(),
            null(),
            null(),
        )
    })
}

fn state(service: &Service) -> io::Result<u32> {
    let mut status = SERVICE_STATUS_PROCESS::default();
    let mut needed = 0;
    checked(unsafe {
        QueryServiceStatusEx(
            service.0,
            SC_STATUS_PROCESS_INFO,
            (&mut status as *mut SERVICE_STATUS_PROCESS).cast(),
            size_of::<SERVICE_STATUS_PROCESS>() as u32,
            &mut needed,
        )
    })?;
    Ok(status.dwCurrentState)
}

fn stop_for_maintenance(service: &Service) -> io::Result<()> {
    // 维护期间先禁止重启，防止已授权的普通权限客户端在替换或删除时重新启动服务。
    set_start_type(service, SERVICE_DISABLED)?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match state(service)? {
            SERVICE_STOPPED => return Ok(()),
            SERVICE_STOP_PENDING => {}
            _ => {
                let mut status = SERVICE_STATUS::default();
                if unsafe { ControlService(service.0, SERVICE_CONTROL_STOP, &mut status) } == 0 {
                    let error = io::Error::last_os_error();
                    if !matches!(
                        error.raw_os_error().map(|value| value as u32),
                        Some(
                            ERROR_SERVICE_NOT_ACTIVE
                                | windows_sys::Win32::Foundation::ERROR_SERVICE_CANNOT_ACCEPT_CTRL
                        )
                    ) {
                        return Err(error);
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(io::Error::from(io::ErrorKind::TimedOut));
        }
        thread::sleep(Duration::from_millis(60));
    }
}

fn create_service(manager: &Service, identity: &Identity, image: &str) -> io::Result<Service> {
    let name = wide(&identity.name);
    let display = wide(format!("WorkBench 增强磁盘数据 ({})", identity.instance));
    let service = unsafe {
        CreateServiceW(
            manager.0,
            name.as_ptr(),
            display.as_ptr(),
            SERVICE_ALL_ACCESS,
            SERVICE_WIN32_OWN_PROCESS,
            SERVICE_DISABLED,
            SERVICE_ERROR_NORMAL,
            wide(image).as_ptr(),
            null(),
            null_mut(),
            null(),
            null(),
            null(),
        )
    };
    Service::new(service)
}

pub(super) fn install(identity: &Identity, expected: &str) -> Result<()> {
    // 主程序在 UAC 前固定来源句柄。本进程重新读取自身并校验官方包登记的摘要。
    let source = security::read_file(&env::current_exe()?, None, MAX_IMAGE)?;
    if !source.starts_with(b"MZ") || security::sha256(&source)? != expected {
        return Err(io::Error::from(io::ErrorKind::InvalidData).into());
    }
    let manager = open_manager()?;
    let _guard = Maintenance::lock(&identity.name)?;
    let location = Location::get(&identity.instance)?;
    let _program = security::pin_program_files(&location.program_files)?;
    let _root = security::open_dir(&location.root, Some(BUILTIN_USERS), true)?;
    let registration = open_service(&manager, &identity.name)?;
    let image = service_image(&location.binary(), identity)?;
    if let Some(service) = &registration {
        validate_registration(service, &image)?;
    }
    let _leaf = security::open_dir(
        &location.leaf,
        Some(&identity.owner),
        registration.is_none(),
    )?;
    let previous = verify_owner(&location, identity, registration.is_some())?;
    if let Some(service) = &registration {
        stop_for_maintenance(service)?;
    }
    // 失败时服务保持停用。新建时先保留所有者记录，便于清理中断的首次安装。
    let marker = format_install_marker(&identity.owner, expected)?;
    if previous.is_none() {
        security::write_file(&location.marker(), &identity.owner, marker.as_bytes())?;
    }
    security::write_file(&location.binary(), &identity.owner, &source)?;
    let staged = security::read_file(&location.binary(), Some(&identity.owner), MAX_IMAGE)?;
    if security::sha256(&staged)? != expected {
        return Err(io::Error::from(io::ErrorKind::InvalidData).into());
    }
    if previous.is_some() {
        security::write_file(&location.marker(), &identity.owner, marker.as_bytes())?;
    }
    let service = match registration {
        Some(service) => service,
        None => create_service(&manager, identity, &image)?,
    };
    prepare_service(&service, identity)?;
    set_start_type(&service, SERVICE_DEMAND_START)?;
    Ok(())
}

fn remove_file(path: &Path, identity: &Identity, limit: u64) -> io::Result<()> {
    match security::read_file(path, Some(&identity.owner), limit) {
        Ok(_) => fs::remove_file(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn uninstall_owner(instance: &str, service_name: &str, owner: Option<&str>) -> Result<()> {
    let manager = open_manager()?;
    let _guard = Maintenance::lock(service_name)?;
    let registration = open_service(&manager, service_name)?;
    let location = Location::get(instance)?;
    if registration.is_none() && !location.leaf.try_exists()? {
        return Ok(());
    }
    let _program = security::pin_program_files(&location.program_files)?;
    let _root = match security::open_dir(&location.root, Some(BUILTIN_USERS), false) {
        Ok(handle) => handle,
        Err(error) if error.kind() == io::ErrorKind::NotFound && registration.is_none() => {
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    let leaf = match security::open_dir(&location.leaf, owner, false) {
        Ok(handle) => handle,
        Err(error) if error.kind() == io::ErrorKind::NotFound && registration.is_none() => {
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    // MSI 是计算机级卸载，由可信安装标记恢复原用户。常规操作仍按输入的当前用户校验。
    let stored_owner;
    let owner = match owner {
        Some(owner) => owner,
        None => {
            let raw = match security::read_file(&location.marker(), None, MAX_MARKER) {
                Ok(raw) => raw,
                Err(error) if error.kind() == io::ErrorKind::NotFound && registration.is_none() => {
                    drop(leaf);
                    fs::remove_dir(&location.leaf)?;
                    return Ok(());
                }
                Err(error) => return Err(error.into()),
            };
            stored_owner = parse_install_marker(&raw)
                .map_err(|_| Failure::Conflict)?
                .owner;
            &stored_owner
        }
    };
    let identity = Identity::new(instance, owner).ok_or(Failure::Conflict)?;
    let verified_leaf = security::open_dir(&location.leaf, Some(owner), false)?;
    verify_owner(&location, &identity, registration.is_some())?;
    if let Some(service) = registration {
        validate_registration(&service, &service_image(&location.binary(), &identity)?)?;
        stop_for_maintenance(&service)?;
        checked(unsafe { DeleteService(service.0) })?;
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match remove_file(&location.binary(), &identity, MAX_IMAGE) {
            Ok(()) => break,
            Err(error)
                if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32)
                    && Instant::now() < deadline =>
            {
                // STOPPED 已报告后，进程映像仍可能有极短的卸载窗口。
                thread::sleep(Duration::from_millis(60));
            }
            Err(error) => return Err(error.into()),
        }
    }
    remove_file(&location.marker(), &identity, MAX_MARKER)?;
    drop(verified_leaf);
    drop(leaf);
    // 仅删除本实例自己的已知文件，不递归、不碰其它实例。
    fs::remove_dir(&location.leaf)?;
    Ok(())
}

pub(super) fn uninstall(identity: &Identity) -> Result<()> {
    uninstall_owner(&identity.instance, &identity.name, Some(&identity.owner))
}

pub(super) fn uninstall_package() -> Result<()> {
    const INSTANCE: &str = "com.royce.workbench";
    const SERVICE: &str = "WorkBenchDisk.com.royce.workbench";
    uninstall_owner(INSTANCE, SERVICE, None)
}

pub(super) fn verify_running_image(identity: &Identity) -> Result<()> {
    let location = Location::get(&identity.instance)?;
    let _program = security::pin_program_files(&location.program_files)?;
    let _root = security::open_dir(&location.root, Some(BUILTIN_USERS), false)?;
    let _leaf = security::open_dir(&location.leaf, Some(&identity.owner), false)?;
    let expected = verify_owner(&location, identity, true)?.ok_or(Failure::Conflict)?;
    let current = env::current_exe()?;
    if !current
        .as_os_str()
        .eq_ignore_ascii_case(location.binary().as_os_str())
    {
        return Err(Failure::Conflict);
    }
    let binary = security::read_file(&location.binary(), Some(&identity.owner), MAX_IMAGE)?;
    if security::sha256(&binary)? != expected {
        return Err(Failure::Conflict);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: &str = "S-1-5-21-1000-1001-1002-1003";

    #[test]
    fn service_registration_is_fully_quoted_and_client_can_only_start_or_query() {
        let identity = Identity::new("com.royce.workbench", SID).unwrap();
        let path = Path::new(
            r"C:\Program Files\WorkBenchDisk\com.royce.workbench\workbench-disk-service.exe",
        );
        assert_eq!(
            service_image(path, &identity).unwrap(),
            format!(
                r#""C:\Program Files\WorkBenchDisk\com.royce.workbench\workbench-disk-service.exe" serve com.royce.workbench {SID}"#
            ),
        );
        assert_eq!(
            service_acl(SID),
            format!("O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x00000014;;;{SID})")
        );
        assert!(Descriptor::parse(&service_acl(SID)).is_ok());
        assert!(
            service_image(
                Path::new(r"C:\%ProgramFiles%\workbench-disk-service.exe"),
                &identity
            )
            .is_err()
        );
    }
}
