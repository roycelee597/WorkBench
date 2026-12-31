//! Windows 服务程序和 MSI 卸载动作共用的安装维护逻辑。

#[path = "bin/disk-service/installer.rs"]
mod installer;
#[path = "bin/disk-service/security.rs"]
mod security;

use crate::disk_ipc::{service_name, valid_owner_sid};
use windows_sys::Win32::{
    Foundation::ERROR_SUCCESS,
    System::ApplicationInstallationAndServicing::{
        INSTALLMESSAGE_WARNING, MSIHANDLE, MsiCloseHandle, MsiCreateRecord, MsiProcessMessage,
        MsiRecordSetStringW,
    },
    UI::WindowsAndMessaging::{MB_ICONWARNING, MB_OK},
};

pub use installer::{Failure, install, uninstall, uninstall_package, verify_running_image};
pub use security::{authorize_image_query, wide};

pub struct Identity {
    instance: String,
    owner: String,
    name: String,
}

impl Identity {
    pub fn new(instance: &str, owner: &str) -> Option<Self> {
        if !valid_owner_sid(owner) {
            return None;
        }
        Some(Self {
            instance: instance.to_owned(),
            owner: owner.to_owned(),
            name: service_name(instance)?,
        })
    }

    pub fn instance(&self) -> &str {
        &self.instance
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub fn name(&self) -> &str {
        &self.name
    }
}

const RECOVERY: &str = "WorkBench 增强磁盘服务未完全删除，应用卸载将继续。请在管理员终端确认正式服务的程序位于 Program Files 的 WorkBenchDisk/com.royce.workbench 目录，然后停止并删除 WorkBenchDisk.com.royce.workbench 服务，最后删除该实例的服务程序、install.txt 和空目录。详见 WorkBench 系统监控规格的手动清理步骤。";

#[unsafe(no_mangle)]
pub extern "system" fn WorkBenchDiskCleanup(installation: MSIHANDLE) -> u32 {
    if !matches!(std::panic::catch_unwind(uninstall_package), Ok(Ok(()))) {
        // Windows Installer 负责在交互卸载时显示消息，并写入启用的安装日志。
        let warning = wide(RECOVERY);
        unsafe {
            let record = MsiCreateRecord(0);
            if record != 0 {
                if MsiRecordSetStringW(record, 0, warning.as_ptr()) == ERROR_SUCCESS {
                    MsiProcessMessage(
                        installation,
                        INSTALLMESSAGE_WARNING | (MB_OK | MB_ICONWARNING) as i32,
                        record,
                    );
                }
                MsiCloseHandle(record);
            }
        }
    }
    ERROR_SUCCESS
}
