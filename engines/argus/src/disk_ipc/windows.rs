use super::{
    Snapshot,
    identity::{
        SERVICE_BINARY, current_owner_sid, installed_directory, read_marker_at, service_name,
        valid_owner_sid, valid_sha256,
    },
    wire,
};
use std::{
    io,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_NO_DATA,
        ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE, LocalFree,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Globalization::{CSTR_EQUAL, CompareStringOrdinal},
    Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::{
        CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES,
        FILE_READ_DATA, FILE_WRITE_DATA, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, ReadFile,
        SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT, SYNCHRONIZE, WriteFile,
    },
    System::{
        IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED},
        Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeServerProcessId,
            PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE, PIPE_WAIT,
        },
        Services::{
            CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_HANDLE,
            SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_RUNNING,
            SERVICE_START, SERVICE_START_PENDING, SERVICE_STATUS_PROCESS, SERVICE_STOPPED,
            StartServiceW,
        },
        Threading::{
            CreateEventW, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW, WaitForSingleObject,
        },
    },
};

const CLIENT_DEADLINE: Duration = Duration::from_secs(2);
const CLIENT_ACCESS: u32 = FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
const IDLE: Duration = Duration::from_secs(15);
const REQUEST_GAP: Duration = Duration::from_millis(200);
const STOP_POLL: Duration = Duration::from_millis(50);

fn denied() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "增强磁盘服务身份无效")
}

fn timeout() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "增强磁盘服务请求超时")
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn pipe_name(service: &str) -> Vec<u16> {
    wide(&format!(r"\\.\pipe\{service}"))
}

struct Handle(HANDLE);

impl Handle {
    fn from_raw(handle: HANDLE) -> io::Result<Self> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn pipe_sddl(sid: &str) -> io::Result<String> {
    if !valid_owner_sid(sid) {
        return Err(denied());
    }
    // 仅授予具体读写数据位，不授予与 FILE_APPEND_DATA 重叠的创建管道实例权限。
    Ok(format!(
        "O:SYG:SYD:P(A;;GA;;;SY)(A;;0x{CLIENT_ACCESS:08x};;;{sid})"
    ))
}

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Descriptor {
    fn new(sid: &str) -> io::Result<Self> {
        let mut descriptor = null_mut();
        let sddl = wide(&pipe_sddl(sid)?);
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(descriptor))
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

struct Pipe(Handle);

impl Pipe {
    fn operation(
        &self,
        deadline: Instant,
        stopping: Option<&AtomicBool>,
        connecting: bool,
        call: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32,
    ) -> io::Result<usize> {
        if Instant::now() >= deadline || stopping.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err(timeout());
        }
        let event = Handle::from_raw(unsafe { CreateEventW(null(), 1, 0, null()) })?;
        let mut operation = OVERLAPPED {
            hEvent: event.0,
            ..Default::default()
        };
        let mut bytes = 0;
        if call(self.0.0, &mut operation) == 0 {
            let error = io::Error::last_os_error();
            if connecting && error.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32) {
                return Ok(0);
            }
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() || stopping.is_some_and(|flag| flag.load(Ordering::Acquire))
                {
                    self.cancel(&mut operation);
                    return Err(timeout());
                }
                let interval = remaining.min(STOP_POLL);
                match unsafe { WaitForSingleObject(event.0, interval.as_millis().max(1) as u32) } {
                    WAIT_OBJECT_0 => break,
                    WAIT_TIMEOUT => {}
                    _ => {
                        let error = io::Error::last_os_error();
                        self.cancel(&mut operation);
                        return Err(error);
                    }
                }
            }
        }
        if unsafe { GetOverlappedResult(self.0.0, &operation, &mut bytes, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(bytes as usize)
    }

    fn cancel(&self, operation: &mut OVERLAPPED) {
        // Windows 完成取消前仍持有原始缓冲区和 OVERLAPPED，必须先等取消完成。
        let mut bytes = 0;
        unsafe {
            CancelIoEx(self.0.0, operation);
            GetOverlappedResult(self.0.0, operation, &mut bytes, 1);
        }
    }

    fn read(
        &self,
        buf: &mut [u8],
        deadline: Instant,
        stopping: Option<&AtomicBool>,
    ) -> io::Result<usize> {
        self.operation(deadline, stopping, false, |handle, operation| unsafe {
            ReadFile(
                handle,
                buf.as_mut_ptr(),
                buf.len() as u32,
                null_mut(),
                operation,
            )
        })
    }

    fn read_exact(&self, mut buf: &mut [u8], deadline: Instant) -> io::Result<()> {
        while !buf.is_empty() {
            let count = self.read(buf, deadline, None)?;
            if count == 0 {
                return Err(wire::invalid());
            }
            buf = &mut buf[count..];
        }
        Ok(())
    }

    fn write(
        &self,
        buf: &[u8],
        deadline: Instant,
        stopping: Option<&AtomicBool>,
    ) -> io::Result<()> {
        let count = self.operation(deadline, stopping, false, |handle, operation| unsafe {
            WriteFile(
                handle,
                buf.as_ptr(),
                buf.len() as u32,
                null_mut(),
                operation,
            )
        })?;
        if count != buf.len() {
            return Err(wire::invalid());
        }
        Ok(())
    }
}

pub fn serve(
    instance: &str,
    sid: &str,
    stopping: &AtomicBool,
    snapshot: impl Fn() -> Option<Snapshot>,
) -> io::Result<()> {
    let name = pipe_name(&service_name(instance).ok_or_else(denied)?);
    let descriptor = Descriptor::new(sid)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    let pipe = Pipe(Handle::from_raw(unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            (wire::HEADER_SIZE + super::MAX_ROWS * wire::ROW_SIZE) as u32,
            wire::REQUEST.len() as u32,
            100,
            &attributes,
        )
    })?);
    let mut last_request = None;
    let mut idle_deadline = Instant::now() + IDLE;
    while !stopping.load(Ordering::Acquire) && Instant::now() < idle_deadline {
        let connected = pipe.operation(
            idle_deadline,
            Some(stopping),
            true,
            |handle, operation| unsafe { ConnectNamedPipe(handle, operation) },
        );
        if let Err(error) = connected {
            if [ERROR_NO_DATA, ERROR_BROKEN_PIPE]
                .contains(&(error.raw_os_error().unwrap_or_default() as u32))
            {
                unsafe { DisconnectNamedPipe(pipe.0.0) };
                continue;
            }
            return if error.kind() == io::ErrorKind::TimedOut {
                Ok(())
            } else {
                Err(error)
            };
        }
        let now = Instant::now();
        let deadline = (now + Duration::from_millis(700)).min(idle_deadline);
        let mut request = [0; wire::REQUEST.len()];
        if let Ok(count) = pipe.read(&mut request, deadline, Some(stopping))
            && wire::request(&request[..count]).is_ok()
            && last_request.is_none_or(|last| now - last >= REQUEST_GAP)
        {
            last_request = Some(now);
            idle_deadline = now + IDLE;
            let reply = wire::response(snapshot());
            if pipe.write(&reply, deadline, Some(stopping)).is_ok() {
                // 客户端读取完即关闭连接。等它关闭，避免 DisconnectNamedPipe 丢掉未读回复。
                let _ = pipe.read(&mut [0], deadline, Some(stopping));
            }
        }
        unsafe { DisconnectNamedPipe(pipe.0.0) };
    }
    Ok(())
}

struct Service(SC_HANDLE);

impl Service {
    fn open(name: &[u16], access: u32) -> io::Result<Self> {
        let manager = unsafe { OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT) };
        if manager.is_null() {
            return Err(io::Error::last_os_error());
        }
        let manager = Self(manager);
        let service = unsafe { OpenServiceW(manager.0, name.as_ptr(), access) };
        if service.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(service))
    }

    fn status(&self) -> io::Result<SERVICE_STATUS_PROCESS> {
        let mut status = SERVICE_STATUS_PROCESS::default();
        let mut needed = 0;
        if unsafe {
            QueryServiceStatusEx(
                self.0,
                SC_STATUS_PROCESS_INFO,
                (&mut status as *mut SERVICE_STATUS_PROCESS).cast(),
                size_of::<SERVICE_STATUS_PROCESS>() as u32,
                &mut needed,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(status)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        unsafe { CloseServiceHandle(self.0) };
    }
}

#[derive(Clone)]
pub struct Client {
    directory: PathBuf,
    expected_owner: String,
    expected_sha256: String,
    service: Vec<u16>,
    pipe: Vec<u16>,
    starting: Arc<AtomicBool>,
}

impl Client {
    pub fn new(instance: &str, expected_sha256: &str) -> io::Result<Self> {
        if !valid_sha256(expected_sha256) {
            return Err(denied());
        }
        let service = service_name(instance).ok_or_else(denied)?;
        Ok(Self {
            directory: installed_directory(instance)?,
            expected_owner: current_owner_sid()?,
            expected_sha256: expected_sha256.to_owned(),
            service: wide(&service),
            pipe: pipe_name(&service),
            starting: Arc::new(AtomicBool::new(false)),
        })
    }

    fn authorized(&self) -> io::Result<bool> {
        Ok(read_marker_at(&self.directory)?.is_some_and(|marker| {
            marker.owner == self.expected_owner && marker.sha256 == self.expected_sha256
        }))
    }

    fn request_start(&self) {
        if self.starting.swap(true, Ordering::AcqRel) {
            return;
        }
        // SCM 可能正在处理其他服务。启动线程独立于管道超时和进程采样。
        let client = self.clone();
        if thread::Builder::new()
            .name("disk-service-start".into())
            .spawn(move || {
                if client.authorized().unwrap_or(false)
                    && let Ok(service) = Service::open(&client.service, SERVICE_START)
                {
                    unsafe { StartServiceW(service.0, 0, null()) };
                }
                client.starting.store(false, Ordering::Release);
            })
            .is_err()
        {
            self.starting.store(false, Ordering::Release);
        }
    }

    pub fn snapshot(&self) -> io::Result<Option<Snapshot>> {
        let deadline = Instant::now() + CLIENT_DEADLINE;
        if !self.authorized()? {
            return Ok(None);
        }
        let service = Service::open(&self.service, SERVICE_QUERY_STATUS)?;
        let mut start_requested = false;
        let pipe = loop {
            let status = service.status()?;
            match status.dwCurrentState {
                SERVICE_STOPPED if !start_requested => {
                    self.request_start();
                    start_requested = true;
                }
                SERVICE_RUNNING => {
                    match Handle::from_raw(unsafe {
                        CreateFileW(
                            self.pipe.as_ptr(),
                            CLIENT_ACCESS,
                            0,
                            null(),
                            OPEN_EXISTING,
                            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                            null_mut(),
                        )
                    }) {
                        Ok(pipe) => break pipe,
                        Err(error)
                            if [ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY]
                                .contains(&(error.raw_os_error().unwrap_or_default() as u32)) => {}
                        Err(error) => return Err(error),
                    }
                }
                SERVICE_STOPPED | SERVICE_START_PENDING => {}
                _ => return Ok(None),
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(timeout());
            }
            thread::sleep(remaining.min(STOP_POLL));
        };
        let mut pid = 0;
        let status = service.status()?;
        if unsafe { GetNamedPipeServerProcessId(pipe.0, &mut pid) } == 0
            || pid == 0
            || status.dwCurrentState != SERVICE_RUNNING
            || status.dwProcessId != pid
        {
            return Err(denied());
        }
        verify_image(pid, &self.directory.join(SERVICE_BINARY))?;
        let pipe = Pipe(pipe);
        pipe.write(wire::REQUEST, deadline, None)?;
        let mut bytes = [0; wire::HEADER_SIZE];
        pipe.read_exact(&mut bytes, deadline)?;
        let Some(header) = wire::parse_header(&bytes)? else {
            return Ok(None);
        };
        let mut payload = vec![0; header.payload_size()];
        pipe.read_exact(&mut payload, deadline)?;
        if !self.authorized()? || Instant::now() >= deadline {
            return Ok(None);
        }
        header.parse_payload(&payload).map(Some)
    }
}

fn verify_image(pid: u32, expected: &Path) -> io::Result<()> {
    let process =
        Handle::from_raw(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })?;
    let mut path = vec![0; 32_768];
    let mut count = path.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process.0, 0, path.as_mut_ptr(), &mut count) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let expected: Vec<_> = expected.as_os_str().encode_wide().collect();
    if unsafe {
        CompareStringOrdinal(
            path.as_ptr(),
            count as i32,
            expected.as_ptr(),
            expected.len() as i32,
            1,
        )
    } != CSTR_EQUAL
    {
        return Err(denied());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acl_grants_only_system_and_the_installing_user_without_pipe_creation_access() {
        assert_eq!(
            pipe_sddl("S-1-5-21-1-2-3-4").unwrap(),
            "O:SYG:SYD:P(A;;GA;;;SY)(A;;0x00100083;;;S-1-5-21-1-2-3-4)"
        );
        assert_eq!(
            CLIENT_ACCESS & windows_sys::Win32::Storage::FileSystem::FILE_CREATE_PIPE_INSTANCE,
            0
        );
        assert!(pipe_sddl("S-1-5-21-1-2-3-4)(A;;GA;;;WD)").is_err());
    }

    #[test]
    fn process_image_validation_requires_an_open_process_and_an_exact_path() {
        let image = std::env::current_exe().unwrap();
        let id = std::process::id();
        assert!(verify_image(id, &image).is_ok());
        assert!(verify_image(id, &image.with_file_name("not-the-test-image.exe")).is_err());
        assert!(verify_image(0, &image).is_err());
    }

    #[test]
    fn local_pipe_preserves_exact_message_boundaries_and_cancels_an_idle_read() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = pipe_name(&format!(
            "WorkBenchDisk.unit-test.{}.{nonce}",
            std::process::id()
        ));
        thread::scope(|scope| {
            let (ready, listening) = std::sync::mpsc::sync_channel(1);
            let listener_name = &name;
            let server = scope.spawn(move || {
                let pipe = Pipe(
                    Handle::from_raw(unsafe {
                        CreateNamedPipeW(
                            listener_name.as_ptr(),
                            PIPE_ACCESS_DUPLEX
                                | FILE_FLAG_FIRST_PIPE_INSTANCE
                                | FILE_FLAG_OVERLAPPED,
                            PIPE_TYPE_MESSAGE
                                | PIPE_READMODE_MESSAGE
                                | PIPE_WAIT
                                | PIPE_REJECT_REMOTE_CLIENTS,
                            1,
                            1024,
                            1024,
                            100,
                            null(),
                        )
                    })
                    .unwrap(),
                );
                ready.send(()).unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                pipe.operation(deadline, None, true, |handle, operation| unsafe {
                    ConnectNamedPipe(handle, operation)
                })
                .unwrap();
                let mut request = [0; wire::REQUEST.len()];
                assert_eq!(
                    pipe.read(&mut request, deadline, None).unwrap(),
                    request.len()
                );
                wire::request(&request).unwrap();
                let error = pipe
                    .read(
                        &mut request,
                        Instant::now() + Duration::from_millis(30),
                        None,
                    )
                    .unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::TimedOut);
                pipe.write(&wire::response(None), deadline, None).unwrap();
                let _ = pipe.read(&mut [0], deadline, None);
            });
            listening.recv_timeout(Duration::from_secs(5)).unwrap();
            {
                let pipe = Pipe(
                    Handle::from_raw(unsafe {
                        CreateFileW(
                            name.as_ptr(),
                            CLIENT_ACCESS,
                            0,
                            null(),
                            OPEN_EXISTING,
                            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                            null_mut(),
                        )
                    })
                    .unwrap(),
                );
                let deadline = Instant::now() + Duration::from_secs(5);
                let mut pid = 0;
                assert_ne!(
                    unsafe { GetNamedPipeServerProcessId(pipe.0.0, &mut pid) },
                    0
                );
                assert_eq!(pid, std::process::id());
                pipe.write(wire::REQUEST, deadline, None).unwrap();
                let mut reply = [0; wire::HEADER_SIZE];
                pipe.read_exact(&mut reply, deadline).unwrap();
                assert!(wire::parse_header(&reply).unwrap().is_none());
            }
            server.join().unwrap();
        });
    }
}
