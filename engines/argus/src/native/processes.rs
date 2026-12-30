use super::{
    disk_client::{DiskFeed, DiskRates},
    performance::Counters,
    process_windows::{self, TaskbarWindow, TaskbarWindows, WindowSampler},
    programs,
};
use crate::{history::SampleProcess, protocol::Failure};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    mem::size_of,
    ptr::{null, null_mut},
    sync::OnceLock,
    thread,
    time::{Duration, Instant, SystemTime},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_NO_MORE_FILES, FILETIME, GetLastError, HANDLE, INVALID_HANDLE_VALUE,
    },
    Security::{GetTokenInformation, LookupAccountSidW, TOKEN_QUERY, TOKEN_USER, TokenUser},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        ProcessStatus::{
            K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX, PROCESS_MEMORY_COUNTERS_EX2,
        },
        SystemInformation::GetSystemWindowsDirectoryW,
        Threading::{
            ALL_PROCESSOR_GROUPS, GetActiveProcessorCount, GetProcessHandleCount,
            GetProcessIoCounters, GetProcessTimes, IO_COUNTERS, OpenProcess, OpenProcessToken,
            PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
        },
    },
};

const INTERVAL: Duration = Duration::from_millis(180);
const BYTES_PER_MIB: f64 = 1_048_576.0;
const FILETIME_UNIX_OFFSET: i64 = 11_644_473_600_000;

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

struct Entry {
    pid: u32,
    parent_pid: u32,
    name: String,
    threads: u32,
    base_priority: i32,
}

fn wide_text(text: &[u16]) -> String {
    let end = text
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(text.len());
    String::from_utf16_lossy(&text[..end])
}

fn process_entries() -> Result<Vec<Entry>, Failure> {
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(Failure::WindowsUnavailable);
    }
    let snapshot = Handle(raw);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if unsafe { Process32FirstW(snapshot.0, &mut entry) } == 0 {
        return Err(Failure::WindowsUnavailable);
    }
    let mut result = Vec::new();
    loop {
        result.push(Entry {
            pid: entry.th32ProcessID,
            parent_pid: entry.th32ParentProcessID,
            name: wide_text(&entry.szExeFile),
            threads: entry.cntThreads,
            base_priority: entry.pcPriClassBase,
        });
        if unsafe { Process32NextW(snapshot.0, &mut entry) } == 0 {
            return if unsafe { GetLastError() } == ERROR_NO_MORE_FILES {
                Ok(result)
            } else {
                Err(Failure::WindowsUnavailable)
            };
        }
    }
}

fn open_process(pid: u32) -> Option<Handle> {
    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    (!raw.is_null()).then(|| Handle(raw))
}

fn filetime(value: FILETIME) -> u64 {
    (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
}

fn timestamp(creation: u64) -> Option<String> {
    let millis = i64::try_from(creation / 10_000).ok()? - FILETIME_UNIX_OFFSET;
    (millis >= 0)
        .then(|| DateTime::from_timestamp_millis(millis))
        .flatten()
        .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn exact_start(creation: u64) -> Option<DateTime<Utc>> {
    let seconds = i64::try_from(creation / 10_000_000).ok()? - FILETIME_UNIX_OFFSET / 1_000;
    let nanos = (creation % 10_000_000) as u32 * 100;
    DateTime::from_timestamp(seconds, nanos).filter(|_| seconds >= 0)
}

fn identity_text(creation: u64) -> Option<String> {
    exact_start(creation).map(|time| time.to_rfc3339_opts(SecondsFormat::Nanos, true))
}

fn same_identity(creation: u64, started_at: &str) -> bool {
    exact_start(creation)
        .zip(DateTime::parse_from_rfc3339(started_at).ok())
        .is_some_and(|(expected, received)| expected == received)
}

#[derive(Clone, Copy)]
struct TimedSample {
    creation: u64,
    cpu: u64,
    at: Instant,
}

fn process_times(process: &Handle) -> Option<TimedSample> {
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok =
        unsafe { GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user) };
    let creation = filetime(creation);
    (ok != 0 && creation != 0).then(|| TimedSample {
        creation,
        cpu: filetime(kernel).saturating_add(filetime(user)),
        at: Instant::now(),
    })
}

pub(super) fn process_creation(pid: u32) -> Option<u64> {
    process_times(&open_process(pid)?).map(|sample| sample.creation)
}

fn comparable_seconds(first: TimedSample, latest: TimedSample) -> Option<f64> {
    if first.creation != latest.creation {
        return None;
    }
    let elapsed = latest.at.checked_duration_since(first.at)?.as_secs_f64();
    (elapsed > 0.).then_some(elapsed)
}

fn cpu_usage(first: Option<TimedSample>, latest: Option<TimedSample>, logical: u32) -> Option<f64> {
    let first = first?;
    let latest = latest?;
    let elapsed = comparable_seconds(first, latest)?;
    let used_ticks = latest.cpu.checked_sub(first.cpu)?;
    (logical > 0).then(|| (used_ticks as f64 / (elapsed * f64::from(logical) * 100_000.)).min(100.))
}

#[derive(Default)]
struct Memory {
    private_working_set: Option<f64>,
    working_set: Option<f64>,
    private_commit: Option<f64>,
}

fn memory(process: &Handle) -> Memory {
    let size = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
    let mut latest = PROCESS_MEMORY_COUNTERS_EX2 {
        cb: size,
        ..Default::default()
    };
    if unsafe {
        K32GetProcessMemoryInfo(
            process.0,
            (&mut latest as *mut PROCESS_MEMORY_COUNTERS_EX2).cast(),
            size,
        )
    } != 0
    {
        return Memory {
            private_working_set: Some(latest.PrivateWorkingSetSize as f64 / BYTES_PER_MIB),
            working_set: Some(latest.WorkingSetSize as f64 / BYTES_PER_MIB),
            private_commit: Some(latest.PrivateUsage as f64 / BYTES_PER_MIB),
        };
    }
    // 较早版本的 Windows 只能读取整个工作集和私有提交量。
    let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    let mut legacy = PROCESS_MEMORY_COUNTERS_EX {
        cb: size,
        ..Default::default()
    };
    if unsafe {
        K32GetProcessMemoryInfo(
            process.0,
            (&mut legacy as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
            size,
        )
    } != 0
    {
        return Memory {
            private_working_set: None,
            working_set: Some(legacy.WorkingSetSize as f64 / BYTES_PER_MIB),
            private_commit: Some(legacy.PrivateUsage as f64 / BYTES_PER_MIB),
        };
    }
    Memory::default()
}

#[derive(Clone, Copy)]
struct IoBytes {
    read: u64,
    write: u64,
    other: u64,
}

fn all_io(process: &Handle) -> Option<IoBytes> {
    let mut data = IO_COUNTERS::default();
    (unsafe { GetProcessIoCounters(process.0, &mut data) } != 0).then_some(IoBytes {
        read: data.ReadTransferCount,
        write: data.WriteTransferCount,
        other: data.OtherTransferCount,
    })
}

fn handle_count(process: &Handle) -> Option<u32> {
    let mut handles = 0;
    (unsafe { GetProcessHandleCount(process.0, &mut handles) } != 0).then_some(handles)
}

#[derive(Clone, Copy)]
struct ProcessSample {
    times: TimedSample,
    io: Option<IoBytes>,
}

struct IoRates {
    read: Option<f64>,
    write: Option<f64>,
    total: Option<f64>,
}

fn io_rates(first: Option<ProcessSample>, latest: Option<ProcessSample>) -> Option<IoRates> {
    let (first, latest) = first.zip(latest)?;
    let seconds = comparable_seconds(first.times, latest.times)?;
    let (first, latest) = first.io.zip(latest.io)?;
    let rate = |before: u64, after: u64| {
        after
            .checked_sub(before)
            .map(|bytes| bytes as f64 / seconds)
    };
    let read = rate(first.read, latest.read);
    let write = rate(first.write, latest.write);
    let total = read
        .zip(write)
        .zip(rate(first.other, latest.other))
        .map(|((read, write), other)| read + write + other);
    Some(IoRates { read, write, total })
}

fn image_path(process: &Handle) -> Option<String> {
    let mut ordinary = [0; 1_024];
    let query = |text: &mut [u16]| {
        let mut size = text.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(process.0, 0, text.as_mut_ptr(), &mut size) };
        if ok == 0 {
            return None;
        }
        let name = wide_text(text.get(..size as usize)?);
        // 超长路径可能单独占满一条协议消息，无法完整交付时保留为空。
        (!name.is_empty() && name.len() <= 8 * 1024).then_some(name)
    };
    if let Some(path) = query(&mut ordinary) {
        return Some(path);
    }
    if unsafe { GetLastError() } == windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER {
        query(&mut vec![0; 32_768])
    } else {
        None
    }
}

pub(super) fn verified_program_path(pid: u32, started_at: &str) -> Option<String> {
    let process = open_process(pid)?;
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok =
        unsafe { GetProcessTimes(process.0, &mut creation, &mut exit, &mut kernel, &mut user) };
    // 使用同一进程句柄核对完整 FILETIME 并查询路径，避免 PID 复用读取到另一个程序。
    if ok == 0 || filetime(exit) != 0 || !same_identity(filetime(creation), started_at) {
        return None;
    }
    image_path(&process)
}

#[derive(Clone, Default)]
struct Executable {
    key: Option<String>,
    path_known: bool,
    system_image: bool,
}

fn canonical_windows_path(path: &str) -> String {
    path.strip_prefix(r"\\?\")
        .unwrap_or(path)
        .replace('/', "\\")
        .to_lowercase()
}

fn system_image(path: &str, system_root: &str) -> bool {
    let path = canonical_windows_path(path);
    let Some(relative) = path
        .strip_prefix(system_root)
        .and_then(|tail| tail.strip_prefix('\\'))
    else {
        return false;
    };
    let Some((directory, _)) = relative.split_once('\\') else {
        // Explorer 等系统组件也可能直接位于 Windows 目录。
        return relative.ends_with(".exe");
    };
    matches!(
        directory,
        "system32" | "syswow64" | "sysarm32" | "systemapps" | "winsxs" | "servicing"
    )
}

fn system_root() -> Option<&'static str> {
    static ROOT: OnceLock<Option<String>> = OnceLock::new();
    ROOT.get_or_init(|| {
        let mut path = [0_u16; 512];
        let size = unsafe { GetSystemWindowsDirectoryW(path.as_mut_ptr(), path.len() as u32) };
        (size > 0 && (size as usize) < path.len()).then(|| {
            canonical_windows_path(&wide_text(&path[..size as usize]))
                .trim_end_matches('\\')
                .to_owned()
        })
    })
    .as_deref()
}

#[derive(Default)]
pub(super) struct ExecutableKeys(HashMap<u32, (u64, Executable)>);

impl ExecutableKeys {
    fn get(&mut self, pid: u32, handle: &Handle, creation: u64) -> Executable {
        // 图标及文件信息按需异步读取。采样只缓存映像标识和目录分类。
        const LIMIT: usize = 4_096;
        if let Some((cached, key)) = self.0.get(&pid)
            && *cached == creation
        {
            return key.clone();
        }
        if self.0.len() >= LIMIT
            && let Some(old) = self.0.keys().next().copied()
        {
            self.0.remove(&old);
        }
        let path = image_path(handle);
        let executable = Executable {
            key: path.as_deref().and_then(programs::program_key),
            path_known: path.is_some(),
            system_image: path
                .as_deref()
                .zip(system_root())
                .is_some_and(|(path, root)| system_image(path, root)),
        };
        self.0.insert(pid, (creation, executable.clone()));
        executable
    }
}

pub(super) struct ConnectionOwner {
    pub name: String,
    pub started_at: Option<String>,
    pub program_key: Option<String>,
}

pub(super) fn connection_owners(
    pids: &HashSet<u32>,
    keys: &mut ExecutableKeys,
) -> HashMap<u32, ConnectionOwner> {
    if pids.is_empty() {
        return HashMap::new();
    }
    // Toolhelp 快照失败或进程已退出时，保留连接，不补造可用于文件查询的身份。
    process_entries()
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| pids.contains(&entry.pid))
        .map(|entry| {
            let handle = open_process(entry.pid);
            let identity = handle
                .as_ref()
                .and_then(|handle| Some((process_times(handle)?.creation, handle)));
            let started_at = identity.and_then(|(time, _)| identity_text(time));
            let program_key =
                identity.and_then(|(time, handle)| keys.get(entry.pid, handle, time).key);
            (
                entry.pid,
                ConnectionOwner {
                    name: entry.name,
                    started_at,
                    program_key,
                },
            )
        })
        .collect()
}

fn account(process: &Handle) -> Option<String> {
    let mut raw_token = null_mut();
    if unsafe { OpenProcessToken(process.0, TOKEN_QUERY, &mut raw_token) } == 0 {
        return None;
    }
    let token = Handle(raw_token);
    let mut size = 0;
    unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut size) };
    if (size as usize) < size_of::<TOKEN_USER>() || size > 16 * 1024 {
        return None;
    }
    // 令牌结构及 SID 由 Windows 写进对齐的缓冲区，SID 只在缓冲区存在时传给查询函数。
    let mut token_buffer = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            token_buffer.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    } == 0
    {
        return None;
    }
    let user = unsafe { &*token_buffer.as_ptr().cast::<TOKEN_USER>() };
    let mut name = [0; 512];
    let mut domain = [0; 512];
    let mut name_size = name.len() as u32;
    let mut domain_size = domain.len() as u32;
    let mut kind = 0;
    if unsafe {
        LookupAccountSidW(
            null(),
            user.User.Sid,
            name.as_mut_ptr(),
            &mut name_size,
            domain.as_mut_ptr(),
            &mut domain_size,
            &mut kind,
        )
    } == 0
    {
        return None;
    }
    let name = wide_text(&name);
    let domain = wide_text(&domain);
    if name.is_empty() {
        return None;
    }
    Some(if domain.is_empty() {
        name
    } else {
        format!(r"{domain}\{name}")
    })
}

#[derive(Default)]
struct Extra {
    path: Option<String>,
    user: Option<String>,
}

fn extra(process: &Handle) -> Extra {
    Extra {
        path: image_path(process),
        user: account(process),
    }
}

#[derive(Default)]
struct Gpu {
    busiest: Option<(f64, Option<String>)>,
    dedicated: Option<f64>,
    shared: Option<f64>,
}

fn instance_pid(name: &str) -> Option<u32> {
    name.strip_prefix("pid_")?.split('_').next()?.parse().ok()
}

struct GpuQuery {
    counters: Counters,
    busy: Option<usize>,
    dedicated: Option<usize>,
    shared: Option<usize>,
    shared_requested: bool,
}

impl GpuQuery {
    fn start_with_shared_memory(include_shared: bool) -> Option<Self> {
        let mut query = Self::new()?;
        query.select_shared(include_shared);
        query.collect().then_some(query)
    }

    fn new() -> Option<Self> {
        let mut counters = Counters::new()?;
        let busy = counters.add(r"\GPU Engine(*)\Utilization Percentage");
        let dedicated = counters.add(r"\GPU Process Memory(*)\Dedicated Usage");
        Some(Self {
            counters,
            busy,
            dedicated,
            shared: None,
            shared_requested: false,
        })
    }

    fn select_shared(&mut self, enabled: bool) {
        if enabled == self.shared_requested {
            return;
        }
        self.shared_requested = enabled;
        // 共享显存只出现在进程详情。只看列表时不采集或格式化整组共享显存计数。
        if enabled {
            self.shared = self.counters.add(r"\GPU Process Memory(*)\Shared Usage");
        } else if let Some(index) = self.shared.take() {
            self.counters.remove_last(index);
        }
    }

    fn collect(&self) -> bool {
        (self.busy.is_some() || self.dedicated.is_some() || self.shared.is_some())
            && self.counters.collect()
    }

    fn sample(&self, selected: Option<u32>) -> HashMap<u32, Gpu> {
        self.read(true, selected).unwrap_or_default()
    }

    fn read(&self, include_busy: bool, selected: Option<u32>) -> Option<HashMap<u32, Gpu>> {
        let mut result = HashMap::<u32, Gpu>::new();
        if !self.collect() {
            return None;
        }
        let busy = self.busy.filter(|_| include_busy);
        for (name, value) in self.counters.get(busy) {
            if let Some(pid) = instance_pid(&name) {
                let gpu = result.entry(pid).or_default();
                if value.is_finite()
                    && value >= 0.
                    && gpu.busiest.as_ref().is_none_or(|old| value > old.0)
                {
                    let engine = name
                        .split_once("_engtype_")
                        .map(|(_, tail)| tail.to_owned());
                    gpu.busiest = Some((value, engine));
                }
            }
        }
        for (counter, dedicated) in [(self.dedicated, true), (self.shared, false)] {
            for (name, value) in self.counters.get(counter) {
                if let Some(pid) = instance_pid(&name)
                    && (dedicated || selected == Some(pid))
                    && value.is_finite()
                    && value >= 0.
                {
                    let gpu = result.entry(pid).or_default();
                    let memory = if dedicated {
                        &mut gpu.dedicated
                    } else {
                        &mut gpu.shared
                    };
                    *memory.get_or_insert(0.) += value / BYTES_PER_MIB;
                }
            }
        }
        Some(result)
    }
}

pub(super) fn history_top_processes() -> Result<Vec<SampleProcess>, Failure> {
    let this_process = std::process::id();
    let entries = process_entries()?;
    let gpu = GpuQuery::start_with_shared_memory(false);
    let before: HashMap<_, _> = entries
        .into_iter()
        .filter(|entry| entry.pid != 0 && entry.pid != this_process)
        .filter_map(|entry| Some((entry.pid, process_times(&open_process(entry.pid)?)?)))
        .collect();
    thread::sleep(INTERVAL);
    let logical = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
    let gpu = gpu.map(|query| query.sample(None)).unwrap_or_default();
    let mut candidates = Vec::new();
    for entry in process_entries()? {
        let Some(first) = before.get(&entry.pid) else {
            continue;
        };
        let Some(handle) = open_process(entry.pid) else {
            continue;
        };
        let Some(latest) =
            process_times(&handle).filter(|latest| latest.creation == first.creation)
        else {
            continue;
        };
        let cpu = cpu_usage(Some(*first), Some(latest), logical);
        let gpu = gpu.get(&entry.pid);
        let gpu_percent = gpu
            .and_then(|reading| reading.busiest.as_ref())
            .map(|reading| reading.0.min(100.0));
        let load = cpu.into_iter().chain(gpu_percent).reduce(f64::max);
        if let Some(load) = load {
            candidates.push((
                load,
                handle,
                SampleProcess {
                    pid: entry.pid,
                    name: entry.name,
                    started_at: timestamp(latest.creation),
                    cpu_percent: cpu,
                    memory_mib: None,
                    gpu_percent,
                    gpu_memory_mib: gpu.and_then(|reading| reading.dedicated),
                },
            ));
        }
    }
    candidates.sort_unstable_by(|left, right| {
        right
            .0
            .total_cmp(&left.0)
            .then(left.2.pid.cmp(&right.2.pid))
    });
    Ok(candidates
        .into_iter()
        .take(crate::history::TOP_PROCESSES)
        .map(|(_, handle, mut process)| {
            let memory = memory(&handle);
            process.memory_mib = memory.private_working_set.or(memory.working_set);
            process
        })
        .collect())
}

fn parents(entries: &[(u32, u32, Option<u64>)]) -> HashMap<u32, u32> {
    let creation: HashMap<_, _> = entries
        .iter()
        .map(|&(pid, _, started)| (pid, started))
        .collect();
    let mut parents = HashMap::new();
    for &(pid, parent, start) in entries {
        if parent == 0 || parent == pid {
            continue;
        }
        if let Some(parent_start) = creation.get(&parent) {
            // Windows 可在父进程退出后复用 PID。后启动的进程无法是原来的父进程。
            if !parent_start.zip(start).is_some_and(|(p, c)| p > c) {
                parents.insert(pid, parent);
            }
        }
    }
    let mut visited = HashSet::new();
    for &(pid, _, _) in entries {
        let mut positions = HashMap::<u32, usize>::new();
        let mut chain = Vec::new();
        let mut current = pid;
        while !visited.contains(&current) {
            if let Some(&cycle_start) = positions.get(&current) {
                for item in &chain[cycle_start..] {
                    parents.remove(item);
                }
                break;
            }
            positions.insert(current, chain.len());
            chain.push(current);
            let Some(&next) = parents.get(&current) else {
                break;
            };
            current = next;
        }
        visited.extend(chain);
    }
    parents
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum ProcessType {
    Application,
    Background,
    Windows,
}

fn system_process(entry: &Entry, executable: &Executable) -> bool {
    executable.system_image
        || matches!(entry.pid, 0 | 4)
        || [
            "System",
            "Idle",
            "System Idle Process",
            "Registry",
            "Memory Compression",
            "Secure System",
        ]
        .iter()
        .any(|name| entry.name.eq_ignore_ascii_case(name))
        || (!executable.path_known
            && [
                "svchost.exe",
                "smss.exe",
                "csrss.exe",
                "wininit.exe",
                "winlogon.exe",
                "services.exe",
                "lsass.exe",
                "dwm.exe",
                "fontdrvhost.exe",
            ]
            .iter()
            .any(|name| entry.name.eq_ignore_ascii_case(name)))
}

struct ApplicationEntry<'a> {
    pid: u32,
    parent: Option<u32>,
    creation: Option<u64>,
    name: &'a str,
    taskbar: bool,
    system: bool,
}

impl ApplicationEntry<'_> {
    fn webview(&self) -> bool {
        self.name.eq_ignore_ascii_case("msedgewebview2.exe")
    }

    fn system_launcher(&self) -> bool {
        // Windows 外壳、服务及代理会代用户启动相互独立的程序。
        self.system
            && [
                "explorer.exe",
                "services.exe",
                "svchost.exe",
                "runtimebroker.exe",
                "taskhostw.exe",
            ]
            .iter()
            .any(|name| self.name.eq_ignore_ascii_case(name))
    }
}

#[derive(Debug, Eq, PartialEq)]
struct ProcessApplication {
    kind: ProcessType,
    application: Option<u32>,
    webview_owner: Option<u32>,
}

fn process_application(
    entry: &ApplicationEntry<'_>,
    all: &[ApplicationEntry<'_>],
) -> ProcessApplication {
    let ancestors = || {
        std::iter::successors(Some(entry), |child| {
            let parent_pid = child.parent?;
            let parent = &all[all
                .binary_search_by_key(&parent_pid, |entry| entry.pid)
                .ok()?];
            // 无法校验身份时保留独立分组，避免 PID 复用时把进程关联到其他应用。
            (parent.creation? <= child.creation?).then_some(parent)
        })
        .skip(1)
        .take(64)
    };
    let webview_owner = entry
        .webview()
        .then(|| ancestors().find(|parent| !parent.webview()))
        .flatten();
    let taskbar_owner = if entry.taskbar && webview_owner.is_none() {
        Some(entry.pid)
    } else if entry.system && !entry.taskbar {
        None
    } else {
        ancestors()
            .take_while(|parent| !parent.system_launcher())
            .find(|parent| parent.taskbar)
            .map(|parent| parent.pid)
            .or(entry.taskbar.then_some(entry.pid))
    };
    let kind = if taskbar_owner.is_some() {
        ProcessType::Application
    } else if entry.system || webview_owner.is_some_and(|parent| parent.system) {
        ProcessType::Windows
    } else {
        ProcessType::Background
    };
    ProcessApplication {
        kind,
        application: taskbar_owner.or_else(|| webview_owner.map(|parent| parent.pid)),
        webview_owner: webview_owner.map(|parent| parent.pid),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProcessRow {
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_pid: Option<u32>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    program_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_percent: Option<f64>,
    #[serde(rename = "memoryMiB", skip_serializing_if = "Option::is_none")]
    memory_mib: Option<f64>,
    #[serde(rename = "diskReadKiBps", skip_serializing_if = "Option::is_none")]
    disk_read_kibps: Option<f64>,
    #[serde(rename = "diskWriteKiBps", skip_serializing_if = "Option::is_none")]
    disk_write_kibps: Option<f64>,
    #[serde(rename = "networkKiBps", skip_serializing_if = "Option::is_none")]
    network_kibps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu_percent: Option<f64>,
    #[serde(rename = "gpuMemoryMiB", skip_serializing_if = "Option::is_none")]
    gpu_memory_mib: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    handle_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    io_bytes_per_second: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    process_type: Option<ProcessType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    application_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    webview_owner_pid: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    windows: Vec<TaskbarWindow>,
}

struct Reading {
    entry: Entry,
    sample: Option<ProcessSample>,
    memory: Memory,
    gpu: Gpu,
    extra: Extra,
    handles: Option<u32>,
    executable: Executable,
}

impl Reading {
    fn metadata(entry: Entry, related: bool) -> Self {
        let sample = related
            .then(|| open_process(entry.pid))
            .flatten()
            .as_ref()
            .and_then(|handle| {
                Some(ProcessSample {
                    times: process_times(handle)?,
                    io: None,
                })
            });
        Self {
            entry,
            sample,
            memory: Memory::default(),
            gpu: Gpu::default(),
            extra: Extra::default(),
            handles: None,
            executable: Executable::default(),
        }
    }

    fn measure(
        entry: Entry,
        detail: bool,
        first: Option<ProcessSample>,
        gpu: Gpu,
        keys: &mut ExecutableKeys,
    ) -> Self {
        let handle = open_process(entry.pid);
        let times = handle.as_ref().and_then(process_times);
        let executable = handle
            .as_ref()
            .zip(times)
            .map(|(handle, sample)| keys.get(entry.pid, handle, sample.creation))
            .unwrap_or_default();
        let gpu = if first
            .zip(times)
            .is_some_and(|(first, second)| first.times.creation != second.creation)
        {
            // GPU 性能计数器只给 PID。采样过程中确认 PID 已复用时，丢弃该次 GPU 读数。
            Gpu::default()
        } else {
            gpu
        };
        let memory = handle.as_ref().map_or_else(Memory::default, memory);
        let extra = handle
            .as_ref()
            .filter(|_| detail)
            .map_or_else(Extra::default, extra);
        let sample = times.map(|times| ProcessSample {
            times,
            io: handle.as_ref().and_then(all_io),
        });
        let handles = handle.as_ref().and_then(handle_count);
        Self {
            entry,
            sample,
            memory,
            gpu,
            extra,
            handles,
            executable,
        }
    }

    fn row(
        &self,
        first: Option<ProcessSample>,
        parent_pid: Option<u32>,
        logical: u32,
        include_processes: bool,
    ) -> ProcessRow {
        ProcessRow {
            pid: self.entry.pid,
            parent_pid,
            name: self.entry.name.clone(),
            started_at: self
                .sample
                .and_then(|sample| identity_text(sample.times.creation)),
            program_key: self.executable.key.clone(),
            cpu_percent: cpu_usage(
                first.map(|sample| sample.times),
                self.sample.map(|sample| sample.times),
                logical,
            ),
            memory_mib: self.memory.private_working_set.or(self.memory.working_set),
            // Windows 的进程 I/O 计数混合磁盘、网络和其他设备，不能拆成磁盘及网络列。
            disk_read_kibps: None,
            disk_write_kibps: None,
            network_kibps: None,
            gpu_percent: self.gpu.busiest.as_ref().map(|sample| sample.0.min(100.)),
            gpu_memory_mib: self.gpu.dedicated,
            thread_count: include_processes.then_some(self.entry.threads),
            handle_count: self.handles.filter(|_| include_processes),
            io_bytes_per_second: include_processes
                .then(|| io_rates(first, self.sample).and_then(|rates| rates.total))
                .flatten(),
            process_type: None,
            application_pid: None,
            webview_owner_pid: None,
            windows: Vec::new(),
        }
    }

    fn details(
        &self,
        row: &ProcessRow,
        rows: &[ProcessRow],
        previous: Option<ProcessSample>,
    ) -> Value {
        let mut detail = json!(row);
        let parent = row
            .parent_pid
            .and_then(|pid| rows.iter().find(|item| item.pid == pid))
            .map(|item| json!({ "pid": item.pid, "name": item.name }));
        let children = rows.iter().filter(|item| item.parent_pid == Some(row.pid));
        let count = children.clone().count();
        let names: Vec<_> = children.take(12).map(|item| &item.name).collect();
        let rates = io_rates(previous, self.sample);
        detail["sampledAt"] = json!(
            DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true)
        );
        detail["parent"] = json!(parent);
        detail["children"] = json!({ "count": count, "names": names });
        detail["path"] = json!(self.extra.path);
        detail["user"] = json!(self.extra.user);
        detail["basePriority"] = json!(self.entry.base_priority);
        detail["threads"] = json!(self.entry.threads);
        detail["handles"] = json!(self.handles);
        detail["privateMemoryMiB"] = json!(self.memory.private_working_set);
        detail["workingSetMiB"] = json!(self.memory.working_set);
        detail["commitMiB"] = json!(self.memory.private_commit);
        detail["gpuEngine"] = json!(
            self.gpu
                .busiest
                .as_ref()
                .and_then(|sample| sample.1.as_ref())
        );
        detail["gpuDedicatedMiB"] = json!(self.gpu.dedicated);
        detail["gpuSharedMiB"] = json!(self.gpu.shared);
        detail["ioReadKiBps"] = json!(
            rates
                .as_ref()
                .and_then(|rates| rates.read)
                .map(|value| value / 1024.)
        );
        detail["ioWriteKiBps"] = json!(
            rates
                .as_ref()
                .and_then(|rates| rates.write)
                .map(|value| value / 1024.)
        );
        detail
    }
}

pub(super) struct ProcessSnapshot {
    pub rows: Vec<ProcessRow>,
    pub detail: Option<Value>,
}

pub(super) struct ProcessSampler {
    previous: HashMap<u32, ProcessSample>,
    windows: Option<WindowSampler>,
    gpu: Option<GpuQuery>,
    gpu_has_previous: bool,
    disk: Option<DiskFeed>,
}

impl ProcessSampler {
    pub(super) fn new() -> Self {
        Self {
            previous: HashMap::new(),
            windows: None,
            gpu: GpuQuery::new(),
            gpu_has_previous: false,
            disk: DiskFeed::from_environment(),
        }
    }

    pub(super) fn pause(&mut self) {
        // 切到不需要进程读数的页面后不跨停采区间计算差值。
        self.previous.clear();
        self.gpu_has_previous = false;
        if let Some(disk) = &mut self.disk {
            disk.pause();
        }
        if let Some(query) = self.gpu.as_mut() {
            query.select_shared(false);
        }
    }

    pub(super) fn sample(
        &mut self,
        include_processes: bool,
        selected: Option<u32>,
        keys: &mut ExecutableKeys,
    ) -> Result<ProcessSnapshot, Failure> {
        if include_processes {
            if self.windows.is_none() {
                self.windows = WindowSampler::new();
            }
            if let Some(window) = &mut self.windows {
                window.sample();
            }
        }
        let entries = process_entries()?;
        let graphics = self.gpu.as_mut().and_then(|query| {
            query.select_shared(selected.is_some());
            query.read(self.gpu_has_previous, selected)
        });
        self.gpu_has_previous = graphics.is_some();
        let mut graphics = graphics.unwrap_or_default();
        let selected_parent = selected.and_then(|pid| {
            entries
                .iter()
                .find(|entry| entry.pid == pid)
                .map(|entry| entry.parent_pid)
        });
        let mut all = entries
            .into_iter()
            .map(|entry| {
                let pid = entry.pid;
                let detail = selected == Some(pid);
                if include_processes || detail {
                    Reading::measure(
                        entry,
                        detail,
                        self.previous.get(&pid).copied(),
                        graphics.remove(&pid).unwrap_or_default(),
                        keys,
                    )
                } else {
                    // 仅查看某个 PID 时，保留关联名称及身份校验，跳过其他进程的内存和详细读数。
                    let related =
                        selected_parent == Some(pid) || selected == Some(entry.parent_pid);
                    Reading::metadata(entry, related)
                }
            })
            .collect::<Vec<_>>();
        let windows = self
            .windows
            .as_mut()
            .filter(|_| include_processes)
            .and_then(WindowSampler::sample);
        let disk = self.disk.as_mut().and_then(|disk| {
            if include_processes {
                disk.sample()
            } else {
                disk.pause();
                None
            }
        });
        let mut snapshot = process_snapshot(
            &mut all,
            &self.previous,
            selected,
            include_processes,
            windows,
            disk,
        );
        self.previous.clear();
        self.previous.extend(
            all.iter()
                .filter_map(|entry| Some((entry.entry.pid, entry.sample?))),
        );
        if !include_processes {
            snapshot.rows.clear();
        }
        Ok(snapshot)
    }
}

pub(super) fn capture(
    selected: Option<u32>,
    include_processes: bool,
) -> Result<ProcessSnapshot, Failure> {
    let gpu_query = GpuQuery::start_with_shared_memory(selected.is_some());
    let mut before = HashMap::new();
    for entry in process_entries()? {
        if let Some(handle) = open_process(entry.pid)
            && let Some(times) = process_times(&handle)
        {
            before.insert(
                entry.pid,
                ProcessSample {
                    times,
                    io: (include_processes || selected == Some(entry.pid))
                        .then(|| all_io(&handle))
                        .flatten(),
                },
            );
        }
    }

    thread::sleep(INTERVAL);
    let mut gpu = gpu_query.map_or_else(HashMap::new, |query| query.sample(selected));
    let mut keys = ExecutableKeys::default();
    let entries = process_entries()?;
    let selected_parent = selected.and_then(|pid| {
        entries
            .iter()
            .find(|entry| entry.pid == pid)
            .map(|entry| entry.parent_pid)
    });
    let mut all = entries
        .into_iter()
        .map(|entry| {
            let detail = selected == Some(entry.pid);
            let first = before.get(&entry.pid).copied();
            let graphics = gpu.remove(&entry.pid).unwrap_or_default();
            if include_processes || detail {
                Reading::measure(entry, detail, first, graphics, &mut keys)
            } else {
                // 详情单次查询仍保留父子关系及已有 PID 防复用校验。
                let related =
                    selected_parent == Some(entry.pid) || selected == Some(entry.parent_pid);
                Reading::metadata(entry, related)
            }
        })
        .collect::<Vec<_>>();
    let windows = include_processes.then(process_windows::capture);
    Ok(process_snapshot(
        &mut all,
        &before,
        selected,
        include_processes,
        windows.as_ref(),
        None,
    ))
}

fn process_snapshot(
    all: &mut [Reading],
    before: &HashMap<u32, ProcessSample>,
    selected: Option<u32>,
    include_processes: bool,
    windows: Option<&TaskbarWindows>,
    disk: Option<&DiskRates>,
) -> ProcessSnapshot {
    let logical = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
    all.sort_unstable_by_key(|item| item.entry.pid);
    let links = all
        .iter()
        .map(|item| {
            (
                item.entry.pid,
                item.entry.parent_pid,
                item.sample.map(|sample| sample.times.creation),
            )
        })
        .collect::<Vec<_>>();
    let parents = parents(&links);
    let mut rows = all
        .iter()
        .map(|item| {
            let pid = item.entry.pid;
            let mut row = item.row(
                before.get(&pid).copied(),
                parents.get(&pid).copied(),
                logical,
                include_processes,
            );
            if let Some(creation) = item.sample.map(|sample| sample.times.creation)
                && let Some(rates) = disk
                && let Some(rate) = rates.for_process(
                    pid,
                    creation,
                    before.get(&pid).map(|sample| sample.times.creation),
                )
            {
                row.disk_read_kibps = rate.read;
                row.disk_write_kibps = rate.written;
            }
            row
        })
        .collect::<Vec<_>>();
    let detail = selected.and_then(|pid| {
        let selected = rows.binary_search_by_key(&pid, |row| row.pid).ok()?;
        Some(all[selected].details(&rows[selected], &rows, before.get(&pid).copied()))
    });
    if include_processes {
        let window_rows = |item: &Reading| {
            windows.map_or(&[][..], |windows| {
                windows.for_process(
                    item.entry.pid,
                    item.sample.map(|sample| sample.times.creation),
                )
            })
        };
        let applications = all
            .iter()
            .map(|item| ApplicationEntry {
                pid: item.entry.pid,
                parent: parents.get(&item.entry.pid).copied(),
                creation: item.sample.map(|sample| sample.times.creation),
                name: &item.entry.name,
                taskbar: !window_rows(item).is_empty(),
                system: system_process(&item.entry, &item.executable),
            })
            .collect::<Vec<_>>();
        for ((row, item), app) in rows.iter_mut().zip(all.iter()).zip(&applications) {
            let result = process_application(app, &applications);
            row.process_type = Some(result.kind);
            row.application_pid = result.application;
            row.webview_owner_pid = result.webview_owner;
            row.windows = window_rows(item).to_vec();
        }
    }
    ProcessSnapshot { rows, detail }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_compares_with_same_process_instance_and_all_logical_cpus() {
        let first = TimedSample {
            creation: 7,
            cpu: 100,
            at: Instant::now(),
        };
        let mut latest = TimedSample {
            creation: 7,
            cpu: 2_500_100,
            at: first.at + Duration::from_secs(1),
        };
        assert_eq!(cpu_usage(None, Some(latest), 2), None);
        assert_eq!(cpu_usage(Some(first), Some(latest), 2), Some(12.5));
        assert_eq!(cpu_usage(Some(first), Some(latest), 0), None);
        latest.cpu = first.cpu;
        assert_eq!(cpu_usage(Some(first), Some(latest), 2), Some(0.));
        latest.creation = 8;
        assert_eq!(cpu_usage(Some(first), Some(latest), 2), None);
        latest.creation = 7;
        latest.cpu = first.cpu - 1;
        assert_eq!(cpu_usage(Some(first), Some(latest), 2), None);
    }

    #[test]
    fn orphan_self_parent_and_cycle_members_become_roots() {
        let links = parents(&[
            (1, 90, None),
            (2, 2, None),
            (3, 4, None),
            (4, 3, None),
            (5, 3, None),
            (6, 1, None),
        ]);
        assert_eq!(links, HashMap::from([(5, 3), (6, 1)]));
    }

    #[test]
    fn a_reused_parent_pid_does_not_adopt_an_older_child() {
        let links = parents(&[(7, 0, Some(200)), (6, 7, Some(100)), (8, 7, Some(300))]);
        assert_eq!(links, HashMap::from([(8, 7)]));
    }

    #[test]
    fn permission_limited_row_still_contains_toolhelp_identity() {
        let unavailable = Reading {
            entry: Entry {
                pid: 9,
                parent_pid: 8,
                name: "fixture.exe".into(),
                threads: 3,
                base_priority: 8,
            },
            sample: None,
            memory: Memory::default(),
            gpu: Gpu::default(),
            extra: Extra::default(),
            handles: None,
            executable: Executable::default(),
        };
        let row = unavailable.row(None, Some(8), 8, true);
        let detail = unavailable.details(&row, &[], None);
        assert_eq!(detail["pid"], 9);
        assert_eq!(detail["parentPid"], 8);
        assert_eq!(detail["threads"], 3);
        assert_eq!(detail["threadCount"], 3);
        for field in [
            "path",
            "user",
            "handles",
            "cpuPercent",
            "memoryMiB",
            "diskReadKiBps",
            "networkKiBps",
            "gpuPercent",
            "startedAt",
            "handleCount",
            "ioBytesPerSecond",
        ] {
            assert!(detail[field].is_null(), "{field}");
        }
    }

    #[test]
    fn process_counters_include_toolhelp_threads_kernel_handles_and_all_io() {
        let pid = std::process::id();
        let current = process_entries()
            .unwrap()
            .into_iter()
            .find(|entry| entry.pid == pid)
            .unwrap();
        let mut keys = ExecutableKeys::default();
        let measured = Reading::measure(current, false, None, Gpu::default(), &mut keys);
        let row = measured.row(None, None, 1, true);
        assert!(row.thread_count.is_some_and(|count| count > 0));
        assert!(row.handle_count.is_some_and(|count| count > 0));
        assert!(measured.sample.and_then(|sample| sample.io).is_some());
        assert!(row.io_bytes_per_second.is_none());
    }

    #[test]
    fn io_counts_read_write_and_other_bytes_only_for_a_valid_interval() {
        let at = Instant::now();
        let first = ProcessSample {
            times: TimedSample {
                creation: 14,
                cpu: 0,
                at,
            },
            io: Some(IoBytes {
                read: 10,
                write: 20,
                other: 30,
            }),
        };
        let mut latest = ProcessSample {
            times: TimedSample {
                at: at + Duration::from_secs(2),
                ..first.times
            },
            io: Some(IoBytes {
                read: 60,
                write: 30,
                other: 70,
            }),
        };
        let rates = io_rates(Some(first), Some(latest)).unwrap();
        assert_eq!(rates.read, Some(25.));
        assert_eq!(rates.write, Some(5.));
        assert_eq!(rates.total, Some(50.));
        latest.io.as_mut().unwrap().other = 29;
        assert!(io_rates(Some(first), Some(latest)).unwrap().total.is_none());
        latest.times.creation += 1;
        assert!(io_rates(Some(first), Some(latest)).is_none());
        assert!(io_rates(None, Some(latest)).is_none());
    }

    #[test]
    fn windows_processes_use_the_actual_system_directory_and_kernel_identities() {
        let system_root = r"x:\windows";
        assert!(system_image(
            r"X:\Windows\SYSTEM32\Component.exe",
            system_root
        ));
        assert!(system_image(r"X:\Windows\shell.exe", system_root));
        assert!(system_image(
            r"\\?\X:\Windows\SystemApps\Component.exe",
            system_root
        ));
        assert!(!system_image(
            r"X:\Windows-Sample\System32\Component.exe",
            system_root
        ));
        assert!(!system_image(
            r"X:\Windows\UserFixture\Component.exe",
            system_root
        ));
        for (pid, name) in [
            (0, "Idle"),
            (4, "System"),
            (5, "Registry"),
            (6, "Memory Compression"),
            (7, "svchost.exe"),
        ] {
            let entry = Entry {
                pid,
                name: name.into(),
                parent_pid: 0,
                threads: 1,
                base_priority: 0,
            };
            assert!(system_process(&entry, &Executable::default()));
        }
    }

    #[test]
    fn application_groups_keep_taskbar_apps_helpers_and_windows_distinct() {
        let fixture = |pid, parent, name, taskbar, system| ApplicationEntry {
            pid,
            parent,
            creation: Some(u64::from(pid)),
            name,
            taskbar,
            system,
        };
        let all = [
            fixture(10, None, "explorer.exe", true, true),
            fixture(11, Some(10), "fixture-background.exe", false, false),
            fixture(12, Some(10), "fixture-app.exe", true, false),
            fixture(13, Some(12), "fixture-helper.exe", false, false),
            fixture(14, Some(12), "fixture-system.exe", false, true),
            fixture(15, Some(12), "fixture-independent.exe", true, false),
        ];
        let classify = |index| process_application(&all[index], &all);
        assert_eq!(classify(0).kind, ProcessType::Application);
        assert_eq!(classify(1).kind, ProcessType::Background);
        assert_eq!(classify(1).application, None);
        assert_eq!(classify(2).application, Some(12));
        assert_eq!(classify(3).application, Some(12));
        assert_eq!(classify(4).kind, ProcessType::Windows);
        assert_eq!(classify(5).application, Some(15));
    }

    #[test]
    fn webview_owner_is_the_nearest_verified_non_webview_ancestor() {
        let fixture = |pid, parent, creation, name, taskbar| ApplicationEntry {
            pid,
            parent,
            creation,
            name,
            taskbar,
            system: false,
        };
        let all = [
            fixture(20, None, Some(100), "fixture-app.exe", true),
            fixture(21, Some(20), Some(110), "fixture-helper.exe", false),
            fixture(22, Some(21), Some(120), "msedgewebview2.exe", false),
            fixture(23, Some(22), Some(130), "MSEDGEWEBVIEW2.EXE", false),
            fixture(24, Some(20), Some(70), "msedgewebview2.exe", false),
            fixture(25, Some(20), None, "msedgewebview2.exe", false),
        ];
        for entry in [&all[2], &all[3]] {
            let result = process_application(entry, &all);
            assert_eq!(result.webview_owner, Some(21));
            assert_eq!(result.application, Some(20));
            assert_eq!(result.kind, ProcessType::Application);
        }
        for entry in [&all[4], &all[5]] {
            let result = process_application(entry, &all);
            assert_eq!(result.webview_owner, None);
            assert_eq!(result.application, None);
        }
    }

    #[test]
    fn program_identity_preserves_filetime_ticks_across_pid_reuse() {
        let epoch = FILETIME_UNIX_OFFSET as u64 * 10_000;
        let creation = epoch + 12_345_677;
        let encoded = identity_text(creation).unwrap();
        assert_eq!(encoded, "1970-01-01T00:00:01.234567700Z");
        assert!(same_identity(creation, &encoded));
        assert!(!same_identity(creation + 1, &encoded));
        assert!(!same_identity(creation, "1970-01-01T00:00:01.234Z"));
    }

    #[test]
    fn gpu_instance_parser_does_not_guess_untagged_processes() {
        assert_eq!(
            instance_pid("pid_27_luid_0x00000000_0x00000012_phys_0_eng_3_engtype_Copy"),
            Some(27)
        );
        assert_eq!(instance_pid("GPU 0"), None);
        assert_eq!(instance_pid("pid_3x_phys_0"), None);
    }
}
