#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

#[cfg(windows)]
mod etw;
#[cfg(windows)]
mod installer;
#[cfg(windows)]
mod security;

#[cfg(windows)]
use std::{
    ffi::c_void,
    ptr::null_mut,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

#[cfg(windows)]
use windows_sys::{
    Win32::{
        Foundation::{ERROR_GEN_FAILURE, ERROR_INVALID_PARAMETER, ERROR_SUCCESS},
        System::Services::{
            RegisterServiceCtrlHandlerExW, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP,
            SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_START_PENDING,
            SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STOP_PENDING, SERVICE_STOPPED,
            SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS, SetServiceStatus,
            StartServiceCtrlDispatcherW,
        },
    },
    core::PWSTR,
};

#[cfg(windows)]
struct Identity {
    instance: String,
    owner: String,
    name: String,
}

#[cfg(windows)]
impl Identity {
    fn new(instance: &str, owner: &str) -> Option<Self> {
        if !argus_engine::disk_ipc::valid_owner_sid(owner) {
            return None;
        }
        Some(Self {
            instance: instance.to_owned(),
            owner: owner.to_owned(),
            name: argus_engine::disk_ipc::service_name(instance)?,
        })
    }
}

#[cfg(windows)]
enum Action<'a> {
    Install(Identity, &'a str),
    Uninstall(Identity),
    UninstallPackage,
    Serve(Identity),
}

#[cfg(windows)]
fn parse(args: &[String]) -> Option<Action<'_>> {
    match args {
        [action, instance, owner, digest]
            if action == "install" && argus_engine::disk_ipc::valid_sha256(digest) =>
        {
            Some(Action::Install(Identity::new(instance, owner)?, digest))
        }
        [action, instance, owner] if action == "uninstall" => {
            Some(Action::Uninstall(Identity::new(instance, owner)?))
        }
        [action] if action == "uninstall-package" => Some(Action::UninstallPackage),
        [action, instance, owner] if action == "serve" => {
            Some(Action::Serve(Identity::new(instance, owner)?))
        }
        _ => None,
    }
}

#[cfg(windows)]
static SERVICE: OnceLock<Identity> = OnceLock::new();
#[cfg(windows)]
static STOPPING: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
unsafe extern "system" fn control(code: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
    if matches!(code, SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN) {
        STOPPING.store(true, Ordering::Release);
    }
    ERROR_SUCCESS
}

#[cfg(windows)]
fn report(handle: SERVICE_STATUS_HANDLE, state: u32, wait: u32, error: u32) -> bool {
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
        } else {
            0
        },
        dwWin32ExitCode: error,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: u32::from(wait != 0),
        dwWaitHint: wait,
    };
    unsafe { SetServiceStatus(handle, &status) != 0 }
}

#[cfg(windows)]
unsafe extern "system" fn service_main(argc: u32, _: *mut PWSTR) {
    let Some(identity) = SERVICE.get() else {
        return;
    };
    let name = security::wide(&identity.name);
    let handle = unsafe { RegisterServiceCtrlHandlerExW(name.as_ptr(), Some(control), null_mut()) };
    if handle.is_null() {
        return;
    }
    report(handle, SERVICE_START_PENDING, 6_000, ERROR_SUCCESS);
    // SCM 只应传递服务名。调用者附加的服务参数不进入任何逻辑。
    if argc != 1 {
        report(handle, SERVICE_STOPPED, 0, ERROR_INVALID_PARAMETER);
        return;
    }
    if let Err(error) = installer::verify_running_image(identity) {
        report(handle, SERVICE_STOPPED, 0, error.status());
        return;
    }
    let collector = match etw::Collector::start(&identity.instance) {
        Ok(collector) => collector,
        Err(_) => {
            report(handle, SERVICE_STOPPED, 0, ERROR_GEN_FAILURE);
            return;
        }
    };
    if !report(handle, SERVICE_RUNNING, 0, ERROR_SUCCESS) {
        return;
    }
    let result =
        argus_engine::disk_ipc::serve(&identity.instance, &identity.owner, &STOPPING, || {
            collector.snapshot()
        });
    report(handle, SERVICE_STOP_PENDING, 4_000, ERROR_SUCCESS);
    drop(collector);
    report(
        handle,
        SERVICE_STOPPED,
        0,
        if result.is_ok() {
            ERROR_SUCCESS
        } else {
            ERROR_GEN_FAILURE
        },
    );
}

#[cfg(windows)]
fn dispatch(identity: Identity) -> Result<(), installer::Failure> {
    let mut name = security::wide(&identity.name);
    if SERVICE.set(identity).is_err() {
        return Err(installer::Failure::Conflict);
    }
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: name.as_mut_ptr(),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    // 非 SCM 进程（含手动执行 serve）不能启动服务逻辑。
    if unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    let args: Option<Vec<_>> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string().ok())
        .collect();
    let action = args.as_deref().and_then(parse);
    let result = match action {
        Some(Action::Install(identity, digest)) => installer::install(&identity, digest),
        Some(Action::Uninstall(identity)) => installer::uninstall(&identity),
        Some(Action::UninstallPackage) => installer::uninstall_package(),
        Some(Action::Serve(identity)) => dispatch(identity),
        None => return 2.into(),
    };
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(installer::Failure::Conflict) => 4.into(),
        Err(installer::Failure::System(_)) => 3.into(),
    }
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    2.into()
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_fixed_actions_and_identifiers() {
        let instance = "com.royce.workbench.cs2-check-disk01";
        let sid = "S-1-5-21-1000-1001-1002-1003";
        let hash = "a".repeat(64);
        let owned = |args: &[&str]| {
            args.iter()
                .map(|value| (*value).to_owned())
                .collect::<Vec<_>>()
        };
        assert!(matches!(
            parse(&owned(&["install", instance, sid, &hash])),
            Some(Action::Install(_, _))
        ));
        assert!(matches!(
            parse(&owned(&["uninstall", instance, sid])),
            Some(Action::Uninstall(_))
        ));
        assert!(matches!(
            parse(&owned(&["uninstall-package"])),
            Some(Action::UninstallPackage)
        ));
        assert!(parse(&owned(&["uninstall-package", instance])).is_none());
        assert!(parse(&owned(&["serve", instance, sid, "extra"])).is_none());
        assert!(parse(&owned(&["uninstall", "../workbench", sid])).is_none());
        assert!(parse(&owned(&["install", instance, sid, "not-a-hash"])).is_none());
        assert!(parse(&owned(&["install", instance, "S-1-1-0", &hash])).is_none());
    }
}
