use super::{performance::Counters, programs};
use crate::{history::SampleProcess, protocol::Failure};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    mem::size_of,
    ptr::{null, null_mut},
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

fn all_io(process: &Handle) -> Option<(u64, u64)> {
    let mut data = IO_COUNTERS::default();
    (unsafe { GetProcessIoCounters(process.0, &mut data) } != 0)
        .then_some((data.ReadTransferCount, data.WriteTransferCount))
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

#[derive(Default)]
pub(super) struct ExecutableKeys(HashMap<u32, (u64, Option<String>)>);

impl ExecutableKeys {
    fn get(&mut self, pid: u32, handle: &Handle, creation: u64) -> Option<String> {
        // 图标和文件描述按需在另一个线程读取。这里仅缓存内核返回的程序名称标识。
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
        let key = image_path(handle)
            .as_deref()
            .and_then(programs::program_key);
        self.0.insert(pid, (creation, key.clone()));
        key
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
            let program_key = identity.and_then(|(time, handle)| keys.get(entry.pid, handle, time));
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
    handles: Option<u32>,
    io: Option<(u64, u64)>,
}

fn extra(process: &Handle) -> Extra {
    let mut handles = 0;
    let io = all_io(process);
    Extra {
        path: image_path(process),
        user: account(process),
        handles: (unsafe { GetProcessHandleCount(process.0, &mut handles) } != 0)
            .then_some(handles),
        io,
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
}

impl GpuQuery {
    fn start() -> Option<Self> {
        Self::start_with_shared_memory(true)
    }

    fn start_with_shared_memory(include_shared: bool) -> Option<Self> {
        let query = Self::new(include_shared)?;
        query.counters.collect().then_some(query)
    }

    fn new(include_shared: bool) -> Option<Self> {
        let mut counters = Counters::new()?;
        let busy = counters.add(r"\GPU Engine(*)\Utilization Percentage");
        let dedicated = counters.add(r"\GPU Process Memory(*)\Dedicated Usage");
        let shared = include_shared
            .then(|| counters.add(r"\GPU Process Memory(*)\Shared Usage"))
            .flatten();
        if busy.is_none() && dedicated.is_none() && shared.is_none() {
            return None;
        }
        Some(Self {
            counters,
            busy,
            dedicated,
            shared,
        })
    }

    fn sample(&self) -> HashMap<u32, Gpu> {
        self.read(true).unwrap_or_default()
    }

    fn read(&self, include_busy: bool) -> Option<HashMap<u32, Gpu>> {
        let mut result = HashMap::<u32, Gpu>::new();
        if !self.counters.collect() {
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
    let gpu = gpu.map(|query| query.sample()).unwrap_or_default();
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
}

struct Reading {
    entry: Entry,
    times: Option<TimedSample>,
    memory: Memory,
    gpu: Gpu,
    extra: Extra,
    program_key: Option<String>,
}

impl Reading {
    fn metadata(entry: Entry, related: bool) -> Self {
        let times = related
            .then(|| open_process(entry.pid))
            .flatten()
            .as_ref()
            .and_then(process_times);
        Self {
            entry,
            times,
            memory: Memory::default(),
            gpu: Gpu::default(),
            extra: Extra::default(),
            program_key: None,
        }
    }

    fn measure(
        entry: Entry,
        detail: bool,
        first: Option<TimedSample>,
        gpu: Gpu,
        keys: &mut ExecutableKeys,
    ) -> Self {
        let handle = open_process(entry.pid);
        let times = handle.as_ref().and_then(process_times);
        let program_key = handle
            .as_ref()
            .zip(times)
            .and_then(|(handle, sample)| keys.get(entry.pid, handle, sample.creation));
        let gpu = if first
            .zip(times)
            .is_some_and(|(first, second)| first.creation != second.creation)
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
        Self {
            entry,
            times,
            memory,
            gpu,
            extra,
            program_key,
        }
    }

    fn row(&self, first: Option<TimedSample>, parent_pid: Option<u32>, logical: u32) -> ProcessRow {
        ProcessRow {
            pid: self.entry.pid,
            parent_pid,
            name: self.entry.name.clone(),
            started_at: self.times.and_then(|sample| identity_text(sample.creation)),
            program_key: self.program_key.clone(),
            cpu_percent: cpu_usage(first, self.times, logical),
            memory_mib: self.memory.private_working_set.or(self.memory.working_set),
            // Windows 的进程 I/O 计数混合磁盘、网络和其他设备，不能拆成磁盘及网络列。
            disk_read_kibps: None,
            disk_write_kibps: None,
            network_kibps: None,
            gpu_percent: self.gpu.busiest.as_ref().map(|sample| sample.0.min(100.)),
            gpu_memory_mib: self.gpu.dedicated,
        }
    }

    fn details(
        &self,
        row: &ProcessRow,
        rows: &[ProcessRow],
        previous: Option<(TimedSample, (u64, u64))>,
    ) -> Value {
        let mut detail = json!(row);
        let parent = row
            .parent_pid
            .and_then(|pid| rows.iter().find(|item| item.pid == pid))
            .map(|item| json!({ "pid": item.pid, "name": item.name }));
        let children = rows.iter().filter(|item| item.parent_pid == Some(row.pid));
        let count = children.clone().count();
        let names: Vec<_> = children.take(12).map(|item| &item.name).collect();
        let io_rates = previous
            .zip(self.times)
            .zip(self.extra.io)
            .and_then(|(((first, io_first), latest), io_latest)| {
                let seconds = comparable_seconds(first, latest)?;
                let rate = |from: u64, to: u64| {
                    to.checked_sub(from)
                        .map(|bytes| bytes as f64 / (seconds * 1024.))
                };
                Some((rate(io_first.0, io_latest.0), rate(io_first.1, io_latest.1)))
            })
            .unwrap_or_default();
        detail["sampledAt"] = json!(
            DateTime::<Utc>::from(SystemTime::now()).to_rfc3339_opts(SecondsFormat::Millis, true)
        );
        detail["parent"] = json!(parent);
        detail["children"] = json!({ "count": count, "names": names });
        detail["path"] = json!(self.extra.path);
        detail["user"] = json!(self.extra.user);
        detail["basePriority"] = json!(self.entry.base_priority);
        detail["threads"] = json!(self.entry.threads);
        detail["handles"] = json!(self.extra.handles);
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
        detail["ioReadKiBps"] = json!(io_rates.0);
        detail["ioWriteKiBps"] = json!(io_rates.1);
        detail
    }
}

pub(super) struct ProcessSnapshot {
    pub rows: Vec<ProcessRow>,
    pub detail: Option<Value>,
}

pub(super) struct ProcessSampler {
    previous: HashMap<u32, TimedSample>,
    previous_io: Option<(u32, TimedSample, (u64, u64))>,
    gpu: Option<GpuQuery>,
    gpu_has_previous: bool,
}

impl ProcessSampler {
    pub(super) fn new() -> Self {
        Self {
            previous: HashMap::new(),
            previous_io: None,
            gpu: GpuQuery::new(true),
            gpu_has_previous: false,
        }
    }

    pub(super) fn pause(&mut self) {
        // 切到不需要进程读数的页面后不跨停采区间计算差值。
        self.previous.clear();
        self.previous_io = None;
        self.gpu_has_previous = false;
    }

    pub(super) fn sample(
        &mut self,
        include_processes: bool,
        selected: Option<u32>,
        keys: &mut ExecutableKeys,
    ) -> Result<ProcessSnapshot, Failure> {
        let entries = process_entries()?;
        let graphics = self
            .gpu
            .as_ref()
            .and_then(|query| query.read(self.gpu_has_previous));
        self.gpu_has_previous = graphics.is_some();
        let mut graphics = graphics.unwrap_or_default();
        let selected_parent = selected.and_then(|pid| {
            entries
                .iter()
                .find(|entry| entry.pid == pid)
                .map(|entry| entry.parent_pid)
        });
        let all = entries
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
        let previous_io = self
            .previous_io
            .filter(|(pid, _, _)| selected == Some(*pid))
            .map(|(_, times, io)| (times, io));
        self.previous_io = all
            .iter()
            .find(|entry| selected == Some(entry.entry.pid))
            .and_then(|entry| Some((entry.entry.pid, entry.times?, entry.extra.io?)));
        let latest = all
            .iter()
            .filter_map(|entry| Some((entry.entry.pid, entry.times?)))
            .collect();
        let previous = std::mem::replace(&mut self.previous, latest);
        let mut snapshot = process_snapshot(all, &previous, selected, previous_io);
        if !include_processes {
            snapshot.rows.clear();
        }
        Ok(snapshot)
    }
}

pub(super) fn capture(selected: Option<u32>) -> Result<ProcessSnapshot, Failure> {
    let gpu_query = GpuQuery::start();
    let mut before = HashMap::new();
    let mut selected_io = None;
    for entry in process_entries()? {
        if let Some(handle) = open_process(entry.pid)
            && let Some(sample) = process_times(&handle)
        {
            before.insert(entry.pid, sample);
            if selected == Some(entry.pid) {
                selected_io = all_io(&handle).map(|io| (sample, io));
            }
        }
    }

    thread::sleep(INTERVAL);
    let mut gpu = gpu_query.map_or_else(HashMap::new, |query| query.sample());
    let mut keys = ExecutableKeys::default();
    let all = process_entries()?
        .into_iter()
        .map(|entry| {
            let detail = selected == Some(entry.pid);
            let first = before.get(&entry.pid).copied();
            let graphics = gpu.remove(&entry.pid).unwrap_or_default();
            Reading::measure(entry, detail, first, graphics, &mut keys)
        })
        .collect();
    Ok(process_snapshot(all, &before, selected, selected_io))
}

fn process_snapshot(
    mut all: Vec<Reading>,
    before: &HashMap<u32, TimedSample>,
    selected: Option<u32>,
    selected_io: Option<(TimedSample, (u64, u64))>,
) -> ProcessSnapshot {
    let logical = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
    all.sort_unstable_by_key(|item| item.entry.pid);
    let links = all
        .iter()
        .map(|item| {
            (
                item.entry.pid,
                item.entry.parent_pid,
                item.times.map(|sample| sample.creation),
            )
        })
        .collect::<Vec<_>>();
    let parents = parents(&links);
    let rows = all
        .iter()
        .map(|item| {
            let pid = item.entry.pid;
            item.row(
                before.get(&pid).copied(),
                parents.get(&pid).copied(),
                logical,
            )
        })
        .collect::<Vec<_>>();
    let detail = selected.and_then(|pid| {
        let selected = rows.binary_search_by_key(&pid, |row| row.pid).ok()?;
        Some(all[selected].details(&rows[selected], &rows, selected_io))
    });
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
            times: None,
            memory: Memory::default(),
            gpu: Gpu::default(),
            extra: Extra::default(),
            program_key: None,
        };
        let row = unavailable.row(None, Some(8), 8);
        let detail = unavailable.details(&row, &[], None);
        assert_eq!(detail["pid"], 9);
        assert_eq!(detail["parentPid"], 8);
        assert_eq!(detail["threads"], 3);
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
        ] {
            assert!(detail[field].is_null(), "{field}");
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
