use argus_engine::disk_ipc::{Counter, MAX_ROWS, Snapshot, valid_instance};
use std::{
    collections::HashMap,
    io, mem,
    ptr::{null, null_mut},
    slice,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::Instant,
};
use windows_sys::{
    Win32::{
        Foundation::{
            CloseHandle, ERROR_MORE_DATA, ERROR_SUCCESS, FILETIME, GetLastError, HANDLE,
            INVALID_HANDLE_VALUE, LUID, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        Security::{
            AdjustTokenPrivileges, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW,
            SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
        },
        Storage::FileSystem::SYNCHRONIZE,
        System::{
            Com::CoCreateGuid,
            Diagnostics::Etw::{
                CONTROLTRACE_HANDLE, CloseTrace, ControlTraceW, EVENT_HEADER_FLAG_32_BIT_HEADER,
                EVENT_HEADER_FLAG_64_BIT_HEADER, EVENT_RECORD, EVENT_TRACE_CONTROL_QUERY,
                EVENT_TRACE_CONTROL_STOP, EVENT_TRACE_FLAG_DISK_IO, EVENT_TRACE_FLAG_NO_SYSCONFIG,
                EVENT_TRACE_LOGFILEW, EVENT_TRACE_PROPERTIES, EVENT_TRACE_REAL_TIME_MODE,
                EVENT_TRACE_SYSTEM_LOGGER_MODE, EVENT_TRACE_TYPE_IO_READ,
                EVENT_TRACE_TYPE_IO_WRITE, OpenTraceW, PROCESS_TRACE_MODE_EVENT_RECORD,
                PROCESS_TRACE_MODE_REAL_TIME, PROCESSTRACE_HANDLE, ProcessTrace, QueryAllTracesW,
                StartTraceW, WNODE_FLAG_TRACED_GUID,
            },
            Performance::QueryPerformanceFrequency,
            SystemInformation::GetSystemTimePreciseAsFileTime,
            Threading::{
                GetCurrentProcess, GetProcessIdOfThread, GetProcessTimes, GetThreadTimes,
                OpenProcess, OpenProcessToken, OpenThread, PROCESS_QUERY_LIMITED_INFORMATION,
                THREAD_QUERY_LIMITED_INFORMATION, WaitForSingleObject,
            },
        },
    },
    core::{GUID, w},
};

const DISK_IO: GUID = GUID::from_u128(0x3d6fa8d4_fe05_11d0_9dda_00c04fd7ba7c);
const TRACE_MODE: u32 = EVENT_TRACE_SYSTEM_LOGGER_MODE | EVENT_TRACE_REAL_TIME_MODE;
const TRACE_FLAGS: u32 = EVENT_TRACE_FLAG_DISK_IO | EVENT_TRACE_FLAG_NO_SYSCONFIG;
const TRACE_TEXT_CAPACITY: usize = 1025;
const DEFAULT_TRACE_LIMIT: u32 = 64;
const MAX_TRACE_LIMIT: u32 = 256;
const HUNDRED_NS_PER_SECOND: u128 = 10_000_000;
const MAX_THREAD_WINDOWS: usize = 8192;

struct OwnedHandle(HANDLE);

impl OwnedHandle {
    fn new(handle: HANDLE) -> Option<Self> {
        (!handle.is_null() && handle != INVALID_HANDLE_VALUE).then(|| Self(handle))
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // 只持有当前进程成功打开的对象句柄。
        unsafe { CloseHandle(self.0) };
    }
}

fn enable_profile_privilege() -> io::Result<()> {
    let mut raw = null_mut();
    if unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
            &mut raw,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let token = OwnedHandle::new(raw).ok_or_else(io::Error::last_os_error)?;
    let mut luid = LUID::default();
    if unsafe { LookupPrivilegeValueW(null(), w!("SeSystemProfilePrivilege"), &mut luid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let privileges = TOKEN_PRIVILEGES {
        PrivilegeCount: 1,
        Privileges: [LUID_AND_ATTRIBUTES {
            Luid: luid,
            Attributes: SE_PRIVILEGE_ENABLED,
        }],
    };
    if unsafe { AdjustTokenPrivileges(token.0, 0, &privileges, 0, null_mut(), null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // 调用成功也可能表示令牌没有该特权。
    win32_result(unsafe { GetLastError() })
}

fn win32_result(code: u32) -> io::Result<()> {
    if code == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code as i32))
    }
}

#[repr(C)]
struct TraceProperties {
    value: EVENT_TRACE_PROPERTIES,
    logger_name: [u16; TRACE_TEXT_CAPACITY],
    logfile_name: [u16; TRACE_TEXT_CAPACITY],
}

impl TraceProperties {
    fn blank() -> Self {
        let mut properties = Self {
            value: EVENT_TRACE_PROPERTIES::default(),
            logger_name: [0; TRACE_TEXT_CAPACITY],
            logfile_name: [0; TRACE_TEXT_CAPACITY],
        };
        properties.value.Wnode.BufferSize = mem::size_of::<Self>() as u32;
        properties.value.LoggerNameOffset = mem::offset_of!(Self, logger_name) as u32;
        properties
    }

    fn new(guid: GUID) -> Self {
        let mut properties = Self::blank();
        properties.value.Wnode.Flags = WNODE_FLAG_TRACED_GUID;
        properties.value.Wnode.Guid = guid;
        properties
    }

    fn query() -> Self {
        let mut properties = Self::blank();
        properties.value.LogFileNameOffset = mem::offset_of!(Self, logfile_name) as u32;
        properties
    }

    fn name(&self) -> &[u16] {
        self.logger_name
            .split(|unit| *unit == 0)
            .next()
            .unwrap_or_default()
    }

    fn recovery_handle(&self, instance: &str) -> Option<CONTROLTRACE_HANDLE> {
        if self.value.LogFileMode & TRACE_MODE != TRACE_MODE
            || self.value.EnableFlags & !EVENT_TRACE_FLAG_NO_SYSCONFIG != EVENT_TRACE_FLAG_DISK_IO
            || self.logfile_name[0] != 0
            || !self
                .name()
                .iter()
                .copied()
                .eq(trace_name(instance, self.value.Wnode.Guid).encode_utf16())
        {
            return None;
        }
        // QueryAllTracesW 返回的 HistoricalContext 是当前会话的句柄。
        let value = unsafe { self.value.Wnode.Anonymous1.HistoricalContext };
        (!matches!(value, 0 | u64::MAX)).then_some(CONTROLTRACE_HANDLE { Value: value })
    }
}

fn trace_name(instance: &str, guid: GUID) -> String {
    format!(
        "WorkBench.DiskIO.{instance}.{:08x}{:04x}{:04x}{:016x}",
        guid.data1,
        guid.data2,
        guid.data3,
        u64::from_be_bytes(guid.data4)
    )
}

fn query_trace_sessions(limit: u32) -> (u32, u32, Vec<TraceProperties>) {
    let mut sessions = (0..limit)
        .map(|_| TraceProperties::query())
        .collect::<Vec<_>>();
    let mut pointers = sessions
        .iter_mut()
        .map(|entry| &mut entry.value as *mut _)
        .collect::<Vec<_>>();
    let mut count = 0;
    let status = unsafe { QueryAllTracesW(pointers.as_mut_ptr(), limit, &mut count) };
    sessions.truncate(count.min(limit) as usize);
    (status, count, sessions)
}

fn stop_orphaned_sessions(instance: &str) {
    // SCM 保证本实例只有一个服务进程。只处理本实例上次意外退出遗留的会话。
    let (mut status, count, mut sessions) = query_trace_sessions(DEFAULT_TRACE_LIMIT);
    if status == ERROR_MORE_DATA && count > DEFAULT_TRACE_LIMIT {
        (status, _, sessions) = query_trace_sessions(count.min(MAX_TRACE_LIMIT));
    }
    if !matches!(status, ERROR_SUCCESS | ERROR_MORE_DATA) {
        return;
    }
    for previous in sessions {
        let Some(handle) = previous.recovery_handle(instance) else {
            continue;
        };
        // 枚举到执行之间会话可能已结束或句柄已复用，停止前再次核对同一条会话。
        let mut current = TraceProperties::query();
        let queried = unsafe {
            ControlTraceW(
                handle,
                null(),
                &mut current.value,
                EVENT_TRACE_CONTROL_QUERY,
            )
        };
        if queried == ERROR_SUCCESS
            && current
                .recovery_handle(instance)
                .is_some_and(|current| current.Value == handle.Value)
            && current.name() == previous.name()
        {
            let mut properties = TraceProperties::new(current.value.Wnode.Guid);
            unsafe {
                ControlTraceW(
                    handle,
                    current.logger_name.as_ptr(),
                    &mut properties.value,
                    EVENT_TRACE_CONTROL_STOP,
                );
            }
        }
    }
}

struct TraceSession {
    handle: Option<CONTROLTRACE_HANDLE>,
    name: Vec<u16>,
    guid: GUID,
}

impl TraceSession {
    fn start(instance: &str) -> io::Result<Self> {
        if !valid_instance(instance) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "追踪实例标识无效",
            ));
        }
        stop_orphaned_sessions(instance);
        let mut guid = GUID::default();
        if unsafe { CoCreateGuid(&mut guid) } < 0 {
            return Err(io::Error::other("无法生成磁盘追踪标识"));
        }
        // 每次启动有独立名称和 GUID，不使用全局 NT Kernel Logger。
        let label = trace_name(instance, guid);
        let name = label.encode_utf16().chain([0]).collect::<Vec<_>>();
        let mut properties = TraceProperties::new(guid);
        properties.value.Wnode.ClientContext = 1;
        properties.value.BufferSize = 32;
        properties.value.MinimumBuffers = 4;
        properties.value.MaximumBuffers = 64;
        properties.value.FlushTimer = 1;
        properties.value.LogFileMode = TRACE_MODE;
        properties.value.EnableFlags = TRACE_FLAGS;
        let mut handle = CONTROLTRACE_HANDLE::default();
        win32_result(unsafe { StartTraceW(&mut handle, name.as_ptr(), &mut properties.value) })?;
        Ok(Self {
            handle: Some(handle),
            name,
            guid,
        })
    }

    fn lost(&self) -> io::Result<u64> {
        let handle = self
            .handle
            .ok_or_else(|| io::Error::other("磁盘追踪已结束"))?;
        let mut properties = TraceProperties::new(self.guid);
        win32_result(unsafe {
            ControlTraceW(
                handle,
                null(),
                &mut properties.value,
                EVENT_TRACE_CONTROL_QUERY,
            )
        })?;
        Ok(u64::from(properties.value.EventsLost)
            + u64::from(properties.value.LogBuffersLost)
            + u64::from(properties.value.RealTimeBuffersLost))
    }

    fn stop(&mut self) {
        let Some(handle) = self.handle.take() else {
            return;
        };
        let mut properties = TraceProperties::new(self.guid);
        unsafe {
            ControlTraceW(
                handle,
                null(),
                &mut properties.value,
                EVENT_TRACE_CONTROL_STOP,
            )
        };
    }
}

impl Drop for TraceSession {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Copy, Clone, Debug, PartialEq)]
enum Direction {
    Read,
    Write,
}

#[derive(Debug, PartialEq)]
struct DiskEvent {
    direction: Direction,
    bytes: u32,
    thread: u32,
    issued_at: u64,
}

fn parse_disk_event(
    version: u8,
    opcode: u8,
    flags: u32,
    completed_at: u64,
    qpc_frequency: u64,
    payload: &[u8],
) -> Option<DiskEvent> {
    if version != 3 || qpc_frequency == 0 {
        return None;
    }
    let direction = match u32::from(opcode) {
        EVENT_TRACE_TYPE_IO_READ => Direction::Read,
        EVENT_TRACE_TYPE_IO_WRITE => Direction::Write,
        _ => return None,
    };
    let size_flags = flags & (EVENT_HEADER_FLAG_32_BIT_HEADER | EVENT_HEADER_FLAG_64_BIT_HEADER);
    let pointer_width = match size_flags {
        EVENT_HEADER_FLAG_32_BIT_HEADER => 4,
        EVENT_HEADER_FLAG_64_BIT_HEADER => 8,
        _ => return None,
    };
    // DiskIo v3 在 ByteOffset 后包含两个可变宽度指针，随后是响应时间和发起线程。
    let duration_offset = 24 + pointer_width * 2;
    let bytes = u32::from_le_bytes(payload.get(8..12)?.try_into().ok()?);
    let latency = u64::from_le_bytes(
        payload
            .get(duration_offset..duration_offset + 8)?
            .try_into()
            .ok()?,
    );
    let thread = u32::from_le_bytes(
        payload
            .get(duration_offset + 8..duration_offset + 12)?
            .try_into()
            .ok()?,
    );
    if bytes == 0 || latency == 0 || matches!(thread, 0 | u32::MAX) {
        return None;
    }
    // 回调使用 ETW 转换后的 FILETIME；根据分区管理器记录的 QPC 时长还原发起时刻。
    // 即使磁盘完成时线程 ID 已被复用，也只认可发起时存在的线程。
    let duration =
        (u128::from(latency) * HUNDRED_NS_PER_SECOND).div_ceil(u128::from(qpc_frequency));
    let issued_at = completed_at.checked_sub(u64::try_from(duration).ok()?)?;
    Some(DiskEvent {
        direction,
        bytes,
        thread,
        issued_at,
    })
}

fn file_time(value: FILETIME) -> u64 {
    (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
}

fn current_file_time() -> u64 {
    let mut value = FILETIME::default();
    unsafe { GetSystemTimePreciseAsFileTime(&mut value) };
    file_time(value)
}

#[derive(Copy, Clone, Debug, PartialEq)]
struct Identity {
    pid: u32,
    creation: u64,
}

#[derive(Copy, Clone)]
struct ThreadLifetime {
    identity: Identity,
    created: u64,
    last_verified: u64,
}

impl ThreadLifetime {
    fn at(self, issued_at: u64) -> Option<Identity> {
        (self.identity.creation <= self.created
            && self.created <= issued_at
            && issued_at <= self.last_verified)
            .then_some(self.identity)
    }
}

#[derive(Copy, Clone)]
struct ThreadObservation {
    checked_through: u64,
    lifetime: Option<ThreadLifetime>,
}

fn observe_thread(thread: u32) -> ThreadObservation {
    // 在查询之前取时间。仍存活的句柄只能为这次观察之前的事件证明身份。
    let checked_through = current_file_time();
    ThreadObservation {
        checked_through,
        lifetime: read_thread_lifetime(thread, checked_through),
    }
}

fn read_thread_lifetime(thread: u32, checked_through: u64) -> Option<ThreadLifetime> {
    let handle = OwnedHandle::new(unsafe {
        OpenThread(THREAD_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, thread)
    })?;
    let wait = unsafe { WaitForSingleObject(handle.0, 0) };
    if !matches!(wait, WAIT_OBJECT_0 | WAIT_TIMEOUT) {
        return None;
    }
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    if unsafe { GetThreadTimes(handle.0, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let last_verified = if wait == WAIT_OBJECT_0 {
        file_time(exited).min(checked_through)
    } else {
        checked_through
    };
    let pid = unsafe { GetProcessIdOfThread(handle.0) };
    let process =
        OwnedHandle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })?;
    let mut process_start = FILETIME::default();
    if unsafe {
        GetProcessTimes(
            process.0,
            &mut process_start,
            &mut exited,
            &mut kernel,
            &mut user,
        )
    } == 0
    {
        return None;
    }
    Some(ThreadLifetime {
        identity: Identity {
            pid,
            creation: file_time(process_start),
        },
        created: file_time(created),
        last_verified,
    })
}

struct Accumulator {
    epoch: u64,
    lost: u64,
    counters: HashMap<u32, Counter>,
}

impl Accumulator {
    fn new(epoch: u64) -> Self {
        Self {
            epoch: epoch.max(1),
            lost: 0,
            counters: HashMap::new(),
        }
    }

    fn reset(&mut self) {
        self.epoch = self.epoch.wrapping_add(1).max(1);
        self.counters.clear();
    }

    fn observe(&mut self, identity: Identity, direction: Direction, bytes: u32) {
        let existing = self.counters.get(&identity.pid);
        if existing.is_some_and(|row| row.creation > identity.creation) {
            // 延迟事件不能覆盖复用 PID 的新进程。
            return;
        }
        let (read, written) = existing
            .filter(|row| row.creation == identity.creation)
            .map(|row| (row.read, row.written))
            .unwrap_or_default();
        let overflow = match direction {
            Direction::Read => read.checked_add(u64::from(bytes)).is_none(),
            Direction::Write => written.checked_add(u64::from(bytes)).is_none(),
        };
        let (mut read, mut written) =
            if overflow || (existing.is_none() && self.counters.len() >= MAX_ROWS) {
                // 同一代不驱逐条目；轮换使客户端知道不能跨这一轮求差值。
                self.reset();
                (0, 0)
            } else {
                (read, written)
            };
        match direction {
            Direction::Read => read += u64::from(bytes),
            Direction::Write => written += u64::from(bytes),
        }
        self.counters.insert(
            identity.pid,
            Counter {
                pid: identity.pid,
                creation: identity.creation,
                read,
                written,
            },
        );
    }

    fn snapshot(&mut self, lost: u64, sampled_ms: u64) -> Option<Snapshot> {
        if lost != self.lost {
            self.lost = lost;
            self.reset();
            return None;
        }
        let mut rows = self.counters.values().copied().collect::<Vec<_>>();
        rows.sort_unstable_by_key(|row| row.pid);
        Some(Snapshot {
            epoch: self.epoch,
            sampled_ms,
            rows,
        })
    }
}

struct Shared {
    active: AtomicBool,
    counters: Mutex<Accumulator>,
}

struct Consumer {
    shared: Arc<Shared>,
    threads: HashMap<u32, ThreadObservation>,
    qpc_frequency: u64,
}

impl Consumer {
    fn record(&mut self, event: DiskEvent) {
        let observed = match self.threads.get(&event.thread) {
            Some(existing) if existing.checked_through >= event.issued_at => *existing,
            _ => {
                let fresh = observe_thread(event.thread);
                if self.threads.len() >= MAX_THREAD_WINDOWS {
                    self.threads.clear();
                }
                self.threads.insert(event.thread, fresh);
                fresh
            }
        };
        if let Some(identity) = observed
            .lifetime
            .and_then(|entry| entry.at(event.issued_at))
            && let Ok(mut counts) = self.shared.counters.lock()
        {
            counts.observe(identity, event.direction, event.bytes);
        }
    }
}

unsafe extern "system" fn receive(record: *mut EVENT_RECORD) {
    // ProcessTrace 在其消费线程调用；记录及其载荷只在当前回调有效。
    let Some(record) = (unsafe { record.as_ref() }) else {
        return;
    };
    let provider = record.EventHeader.ProviderId;
    if provider.data1 != DISK_IO.data1
        || provider.data2 != DISK_IO.data2
        || provider.data3 != DISK_IO.data3
        || provider.data4 != DISK_IO.data4
        || record.UserData.is_null()
        || !(44..=64).contains(&record.UserDataLength)
    {
        return;
    }
    let Some(consumer) = (unsafe { record.UserContext.cast::<Consumer>().as_mut() }) else {
        return;
    };
    let data = unsafe {
        slice::from_raw_parts(
            record.UserData.cast::<u8>(),
            usize::from(record.UserDataLength),
        )
    };
    let header = &record.EventHeader;
    if let Ok(completed_at) = u64::try_from(header.TimeStamp)
        && let Some(event) = parse_disk_event(
            header.EventDescriptor.Version,
            header.EventDescriptor.Opcode,
            u32::from(header.Flags),
            completed_at,
            consumer.qpc_frequency,
            data,
        )
    {
        consumer.record(event);
    }
}

pub(crate) struct Collector {
    session: TraceSession,
    trace: PROCESSTRACE_HANDLE,
    worker: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
    start: Instant,
}

impl Collector {
    pub(crate) fn start(instance: &str) -> io::Result<Self> {
        let mut frequency = 0;
        if unsafe { QueryPerformanceFrequency(&mut frequency) } == 0 || frequency <= 0 {
            return Err(io::Error::other("性能计时器不可用"));
        }
        enable_profile_privilege()?;
        let mut session = TraceSession::start(instance)?;
        let shared = Arc::new(Shared {
            active: AtomicBool::new(true),
            counters: Mutex::new(Accumulator::new(u64::from_be_bytes(session.guid.data4))),
        });
        let mut consumer = Box::new(Consumer {
            shared: Arc::clone(&shared),
            threads: HashMap::new(),
            qpc_frequency: frequency as u64,
        });
        let mut logfile = EVENT_TRACE_LOGFILEW {
            LoggerName: session.name.as_mut_ptr(),
            Context: (&mut *consumer as *mut Consumer).cast(),
            ..EVENT_TRACE_LOGFILEW::default()
        };
        logfile.Anonymous1.ProcessTraceMode =
            PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD;
        logfile.Anonymous2.EventRecordCallback = Some(receive);
        let trace = unsafe { OpenTraceW(&mut logfile) };
        if trace.Value == u64::MAX {
            return Err(io::Error::last_os_error());
        }
        let worker = thread::Builder::new()
            .name("workbench-disk-etw".into())
            .spawn(move || {
                unsafe { ProcessTrace(&trace, 1, null(), null()) };
                consumer.shared.active.store(false, Ordering::Release);
                // 整个 Box 在回调彻底结束后释放，避免闭包只捕获其中的字段。
                drop(consumer);
            });
        let worker = match worker {
            Ok(worker) => worker,
            Err(error) => {
                unsafe { CloseTrace(trace) };
                return Err(error);
            }
        };
        Ok(Self {
            session,
            trace,
            worker: Some(worker),
            shared,
            start: Instant::now(),
        })
    }

    pub(crate) fn snapshot(&self) -> Option<Snapshot> {
        if !self.shared.active.load(Ordering::Acquire) {
            return None;
        }
        let lost = self.session.lost().ok()?;
        let mut accumulator = self.shared.counters.lock().ok()?;
        let sampled_ms = u64::try_from(self.start.elapsed().as_millis()).ok()?;
        accumulator.snapshot(lost, sampled_ms)
    }
}

impl Drop for Collector {
    fn drop(&mut self) {
        self.session.stop();
        // CloseTrace 可以结束实时 ProcessTrace；消费对象留在该线程直至函数返回。
        unsafe { CloseTrace(self.trace) };
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXAMPLE_GUID: GUID = GUID::from_u128(0x11223344_5566_4788_99aa_bbccddeeff00);

    fn trace_fixture(instance: &str) -> TraceProperties {
        let mut entry = TraceProperties::query();
        entry.value.Wnode.Guid = EXAMPLE_GUID;
        entry.value.Wnode.Anonymous1.HistoricalContext = 17;
        entry.value.LogFileMode = TRACE_MODE;
        entry.value.EnableFlags = TRACE_FLAGS;
        for (unit, expected) in entry
            .logger_name
            .iter_mut()
            .zip(trace_name(instance, EXAMPLE_GUID).encode_utf16())
        {
            *unit = expected;
        }
        entry
    }

    #[test]
    fn recovers_only_traces_named_for_the_same_complete_instance_and_guid() {
        let formal = "com.royce.workbench";
        let isolated = "com.royce.workbench.cs2-check-disk01";
        let neighboring = "com.royce.workbench.cs2-check-disk010";
        let mut entry = trace_fixture(isolated);
        assert_eq!(
            trace_name(formal, EXAMPLE_GUID),
            "WorkBench.DiskIO.com.royce.workbench.112233445566478899aabbccddeeff00"
        );
        assert_eq!(
            entry.recovery_handle(isolated).map(|handle| handle.Value),
            Some(17)
        );
        assert!(trace_fixture(formal).recovery_handle(formal).is_some());
        assert!(trace_fixture(formal).recovery_handle(isolated).is_none());
        assert!(entry.recovery_handle(formal).is_none());
        assert!(entry.recovery_handle(neighboring).is_none());
        entry.value.Wnode.Guid = GUID::from_u128(1);
        assert!(entry.recovery_handle(isolated).is_none());
    }

    #[test]
    fn skips_unknown_trace_modes_flags_destinations_and_invalid_handles() {
        let instance = "com.royce.workbench";
        let mut entry = trace_fixture(instance);
        entry.value.LogFileMode = EVENT_TRACE_REAL_TIME_MODE;
        assert!(entry.recovery_handle(instance).is_none());
        entry.value.LogFileMode = TRACE_MODE;
        entry.value.EnableFlags = 0;
        assert!(entry.recovery_handle(instance).is_none());
        entry.value.EnableFlags = TRACE_FLAGS | 1;
        assert!(entry.recovery_handle(instance).is_none());
        entry.value.EnableFlags = EVENT_TRACE_FLAG_DISK_IO;
        entry.logfile_name[0] = u16::from(b'x');
        assert!(entry.recovery_handle(instance).is_none());
        entry.logfile_name[0] = 0;
        assert!(entry.recovery_handle(instance).is_some());
        entry.value.Wnode.Anonymous1.HistoricalContext = 0;
        assert!(entry.recovery_handle(instance).is_none());
    }

    fn fixture(pointer_width: usize, bytes: u32, ticks: u64, tid: u32) -> Vec<u8> {
        let offset = 24 + pointer_width * 2;
        let mut bytes_out = vec![0; offset + 12];
        bytes_out[8..12].copy_from_slice(&bytes.to_le_bytes());
        bytes_out[offset..offset + 8].copy_from_slice(&ticks.to_le_bytes());
        bytes_out[offset + 8..offset + 12].copy_from_slice(&tid.to_le_bytes());
        bytes_out
    }

    #[test]
    fn reads_both_pointer_widths_and_only_known_disk_completions() {
        for (width, flag, opcode, direction) in [
            (4, EVENT_HEADER_FLAG_32_BIT_HEADER, 10, Direction::Read),
            (8, EVENT_HEADER_FLAG_64_BIT_HEADER, 11, Direction::Write),
        ] {
            let payload = fixture(width, 8192, 300, 81);
            assert_eq!(
                parse_disk_event(3, opcode, flag, 100_000, 10_000_000, &payload),
                Some(DiskEvent {
                    bytes: 8192,
                    direction,
                    thread: 81,
                    issued_at: 99_700,
                })
            );
            for shortened in 0..payload.len() {
                assert!(
                    parse_disk_event(3, opcode, flag, 100_000, 10_000_000, &payload[..shortened])
                        .is_none()
                );
            }
            assert!(parse_disk_event(3, 14, flag, 100_000, 10_000_000, &payload).is_none());
            assert!(parse_disk_event(5, opcode, flag, 100_000, 10_000_000, &payload).is_none());
            assert!(parse_disk_event(3, opcode, 0, 100_000, 10_000_000, &payload).is_none());
            assert!(parse_disk_event(3, opcode, flag, 50, 10_000_000, &payload).is_none());
        }
    }

    #[test]
    fn validates_the_issuer_at_the_issued_time_not_completion_time() {
        let newer = ThreadLifetime {
            identity: Identity {
                pid: 32,
                creation: 700,
            },
            created: 800,
            last_verified: 2000,
        };
        let earlier = ThreadLifetime {
            identity: Identity {
                pid: 14,
                creation: 200,
            },
            created: 250,
            last_verified: 750,
        };
        let data = fixture(8, 4096, 300, 75);
        let event = parse_disk_event(
            3,
            11,
            EVENT_HEADER_FLAG_64_BIT_HEADER,
            1000,
            10_000_000,
            &data,
        )
        .unwrap();
        assert_eq!(event.issued_at, 700);
        assert_eq!(earlier.at(event.issued_at), Some(earlier.identity));
        assert_eq!(newer.at(event.issued_at), None);
        assert_eq!(earlier.at(1000), None);
        assert_eq!(
            ThreadLifetime {
                identity: Identity {
                    pid: 32,
                    creation: 850
                },
                ..newer
            }
            .at(1000),
            None
        );
    }

    #[test]
    fn keeps_direction_totals_and_rejects_old_identity_after_pid_reuse() {
        let mut state = Accumulator::new(17);
        let mut identity = Identity {
            pid: 9,
            creation: 100,
        };
        state.observe(identity, Direction::Write, 700);
        state.observe(identity, Direction::Read, 400);
        state.observe(
            Identity {
                pid: 3,
                creation: 100,
            },
            Direction::Read,
            100,
        );
        let first = state.snapshot(0, 1000).unwrap();
        assert_eq!(
            first.rows.iter().map(|row| row.pid).collect::<Vec<_>>(),
            [3, 9]
        );
        assert_eq!((first.rows[1].read, first.rows[1].written), (400, 700));

        let old_identity = identity;
        identity.creation = 150;
        state.observe(identity, Direction::Write, 91);
        state.observe(old_identity, Direction::Read, 12);
        let second = state.snapshot(0, 2000).unwrap();
        assert_eq!(second.epoch, first.epoch);
        assert_eq!(second.sampled_ms, 2000);
        assert_eq!(second.rows[1].creation, identity.creation);
        assert_eq!((second.rows[1].read, second.rows[1].written), (0, 91));
    }

    #[test]
    fn reports_event_loss_and_rotates_on_capacity_without_cross_epoch_deltas() {
        let mut state = Accumulator::new(17);
        for pid in 1..=MAX_ROWS as u32 {
            state.observe(Identity { pid, creation: 50 }, Direction::Write, 1);
        }
        let saturated = state.snapshot(0, 1000).unwrap();
        assert_eq!(saturated.rows.len(), MAX_ROWS);
        state.observe(
            Identity {
                pid: MAX_ROWS as u32 + 1,
                creation: 60,
            },
            Direction::Read,
            1,
        );
        let restarted = state.snapshot(0, 2000).unwrap();
        assert_ne!(restarted.epoch, saturated.epoch);
        assert_eq!(restarted.rows.len(), 1);
        assert!(state.snapshot(1, 3000).is_none());
        let after_loss = state.snapshot(1, 4000).unwrap();
        assert_ne!(after_loss.epoch, restarted.epoch);
        assert!(after_loss.rows.is_empty());
    }
}
