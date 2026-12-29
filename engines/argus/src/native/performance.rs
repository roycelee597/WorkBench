use crate::{
    history::{SystemReadings, iso_time, now_millis},
    protocol::Failure,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    mem::size_of,
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE},
    NetworkManagement::{
        IpHelper::{
            FreeMibTable, GetIfTable2, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL, MIB_IF_ROW2,
        },
        Ndis::IfOperStatusUp,
    },
    Storage::FileSystem::{CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING},
    System::{
        IO::DeviceIoControl,
        Ioctl::{
            DISK_GEOMETRY_EX, IOCTL_DISK_GET_DRIVE_GEOMETRY_EX, IOCTL_STORAGE_QUERY_PROPERTY,
            STORAGE_DEVICE_DESCRIPTOR, STORAGE_PROPERTY_QUERY,
        },
        Performance::{
            PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE,
            PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
            PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData,
            PdhGetFormattedCounterArrayW, PdhGetFormattedCounterValue, PdhOpenQueryW,
            PdhRemoveCounter,
        },
        Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
        ProcessStatus::{GetPerformanceInfo, PERFORMANCE_INFORMATION},
        Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW},
        SystemInformation::{
            GetLogicalProcessorInformationEx, GlobalMemoryStatusEx, MEMORYSTATUSEX,
            RelationProcessorCore,
        },
        Threading::{
            ALL_PROCESSOR_GROUPS, GetActiveProcessorCount, GetActiveProcessorGroupCount,
            GetSystemTimes,
        },
    },
};

const MIB: f64 = 1024.0 * 1024.0;
const SAMPLE_INTERVAL: Duration = Duration::from_millis(350);

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn text(wide: &[u16]) -> String {
    String::from_utf16_lossy(wide.split(|unit| *unit == 0).next().unwrap_or_default())
        .trim()
        .to_owned()
}

pub(super) struct Counters {
    query: PDH_HQUERY,
    handles: Vec<(PDH_HCOUNTER, bool)>,
}

impl Counters {
    pub(super) fn new() -> Option<Self> {
        let mut query = null_mut();
        (unsafe { PdhOpenQueryW(null(), 0, &mut query) } == 0).then_some(Self {
            query,
            handles: vec![],
        })
    }

    pub(super) fn add(&mut self, path: &str) -> Option<usize> {
        let mut counter = null_mut();
        if unsafe { PdhAddEnglishCounterW(self.query, wide(path).as_ptr(), 0, &mut counter) } != 0 {
            return None;
        }
        let index = self.handles.len();
        self.handles.push((counter, path.contains('*')));
        Some(index)
    }

    pub(super) fn remove_last(&mut self, index: usize) {
        // 只移除临时追加的计数器，保留同一查询中其他计数器的索引和历史值。
        if index + 1 == self.handles.len()
            && let Some((handle, _)) = self.handles.pop()
        {
            unsafe { PdhRemoveCounter(handle) };
        }
    }

    pub(super) fn collect(&self) -> bool {
        unsafe { PdhCollectQueryData(self.query) == 0 }
    }

    pub(super) fn get(&self, counter: Option<usize>) -> Vec<(String, f64)> {
        let Some(&(handle, wildcard)) = counter.and_then(|index| self.handles.get(index)) else {
            return vec![];
        };
        fn value(raw: PDH_FMT_COUNTERVALUE) -> Option<f64> {
            if !matches!(raw.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA) {
                return None;
            }
            let measured = unsafe { raw.Anonymous.doubleValue };
            (measured.is_finite() && measured >= 0.0).then_some(measured)
        }
        if !wildcard {
            let mut reading = PDH_FMT_COUNTERVALUE::default();
            if unsafe {
                PdhGetFormattedCounterValue(handle, PDH_FMT_DOUBLE, null_mut(), &mut reading)
            } == 0
            {
                return value(reading)
                    .map(|reading| vec![("_Total".to_owned(), reading)])
                    .unwrap_or_default();
            }
            return vec![];
        }
        let (mut bytes, mut count) = (0u32, 0u32);
        if unsafe {
            PdhGetFormattedCounterArrayW(handle, PDH_FMT_DOUBLE, &mut bytes, &mut count, null_mut())
        } != PDH_MORE_DATA
        {
            return vec![];
        }
        for _ in 0..3 {
            if bytes == 0 || bytes > 8 * 1024 * 1024 {
                break;
            }
            // PDH 返回变长项及其 UTF-16 名称。为结构体和名称同时提供对齐的缓冲区。
            let mut buffer = vec![0u64; (bytes as usize).div_ceil(size_of::<u64>())];
            let pointer = buffer.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            match unsafe {
                PdhGetFormattedCounterArrayW(
                    handle,
                    PDH_FMT_DOUBLE,
                    &mut bytes,
                    &mut count,
                    pointer,
                )
            } {
                PDH_MORE_DATA => continue,
                0 if count as usize
                    <= buffer.len() * size_of::<u64>()
                        / size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>() =>
                {
                    let items = unsafe { std::slice::from_raw_parts(pointer, count as usize) };
                    let start = buffer.as_ptr() as usize;
                    let end = start + buffer.len() * size_of::<u64>();
                    return items
                        .iter()
                        .filter_map(|item| {
                            let ptr = item.szName as usize;
                            if ptr < start || ptr >= end || ptr % size_of::<u16>() != 0 {
                                return None;
                            }
                            let label =
                                unsafe { std::slice::from_raw_parts(item.szName, (end - ptr) / 2) };
                            label.iter().position(|unit| *unit == 0)?;
                            Some((text(label), value(item.FmtValue)?))
                        })
                        .collect();
                }
                _ => break,
            }
        }
        vec![]
    }
}

impl Drop for Counters {
    fn drop(&mut self) {
        if !self.query.is_null() {
            unsafe { PdhCloseQuery(self.query) };
        }
    }
}

#[derive(Clone, Copy)]
struct CpuTimes {
    idle: u64,
    kernel: u64,
    user: u64,
}

fn system_times() -> Option<CpuTimes> {
    let (mut idle, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    let ticks =
        |value: FILETIME| (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime);
    Some(CpuTimes {
        idle: ticks(idle),
        kernel: ticks(kernel),
        user: ticks(user),
    })
}

fn cpu_delta(before: CpuTimes, after: CpuTimes) -> Option<(f64, f64)> {
    let idle = after.idle.checked_sub(before.idle)?;
    let kernel = after.kernel.checked_sub(before.kernel)?;
    let kernel_busy = kernel.checked_sub(idle)?;
    let user = after.user.checked_sub(before.user)?;
    let total = kernel.checked_add(user)?;
    (total > 0).then(|| {
        (
            (kernel_busy + user) as f64 * 100.0 / total as f64,
            kernel_busy as f64 * 100.0 / total as f64,
        )
    })
}

fn cpu_name() -> Option<String> {
    let mut name = [0u16; 256];
    let mut size = size_of::<[u16; 256]>() as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            wide(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0").as_ptr(),
            wide("ProcessorNameString").as_ptr(),
            RRF_RT_REG_SZ,
            null_mut(),
            name.as_mut_ptr().cast(),
            &mut size,
        )
    };
    let name = text(&name);
    (result == 0 && !name.is_empty()).then_some(name)
}

fn physical_cores() -> Option<usize> {
    let mut bytes = 0u32;
    unsafe { GetLogicalProcessorInformationEx(RelationProcessorCore, null_mut(), &mut bytes) };
    if bytes == 0 || bytes > 1024 * 1024 {
        return None;
    }
    let mut buffer = vec![0u64; (bytes as usize).div_ceil(size_of::<u64>())];
    if unsafe {
        GetLogicalProcessorInformationEx(
            RelationProcessorCore,
            buffer.as_mut_ptr().cast(),
            &mut bytes,
        )
    } == 0
        || bytes as usize > buffer.len() * 8
    {
        return None;
    }
    let records =
        unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), bytes as usize) };
    let (mut offset, mut count) = (0, 0);
    while offset < records.len() {
        let end = offset.checked_add(8usize)?;
        let record = records.get(offset..end)?;
        let record_size = u32::from_ne_bytes(record[4..8].try_into().ok()?) as usize;
        offset = offset.checked_add(record_size)?;
        if record_size < 8 || offset > records.len() {
            return None;
        }
        count += 1;
    }
    (count > 0).then_some(count)
}

fn physical_memory() -> Option<(u64, u64)> {
    let mut memory = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 {
        return None;
    }
    Some((memory.ullTotalPhys, memory.ullAvailPhys))
}

fn memory() -> Option<Value> {
    let (total, available) = physical_memory()?;
    let used = total.saturating_sub(available);
    let mut perf = PERFORMANCE_INFORMATION {
        cb: size_of::<PERFORMANCE_INFORMATION>() as u32,
        ..Default::default()
    };
    let read_perf = unsafe { GetPerformanceInfo(&mut perf, perf.cb) } != 0;
    let mib = |pages: usize| read_perf.then(|| pages as f64 * perf.PageSize as f64 / MIB);
    Some(
        json!({"totalMiB":total as f64 / MIB,"availableMiB":available as f64 / MIB,
        "usedMiB":used as f64 / MIB,"usedPercent": (total > 0).then(|| used as f64 * 100.0 / total as f64),
        "committedMiB":mib(perf.CommitTotal), "commitLimitMiB":mib(perf.CommitLimit), "cachedMiB":mib(perf.SystemCache)}),
    )
}

fn network_interfaces() -> Option<Vec<MIB_IF_ROW2>> {
    let mut table = null_mut();
    if unsafe { GetIfTable2(&mut table) } != 0 || table.is_null() {
        return None;
    }
    let count = unsafe { (*table).NumEntries as usize };
    let rows = unsafe {
        std::slice::from_raw_parts(
            std::ptr::addr_of!((*table).Table).cast::<MIB_IF_ROW2>(),
            count,
        )
    };
    let adapters = rows
        .iter()
        .filter(|row| {
            // 跳过回环、过渡隧道、筛选层与端点，保留物理网卡和可用的虚拟网卡。
            const HARDWARE_OR_CONNECTOR: u8 = 0b0000_0101;
            const FILTER_OR_ENDPOINT: u8 = 0b1000_0010;
            let flags = row.InterfaceAndOperStatusFlags._bitfield;
            row.Type != IF_TYPE_SOFTWARE_LOOPBACK
                && row.Type != IF_TYPE_TUNNEL
                && flags & FILTER_OR_ENDPOINT == 0
                && (flags & HARDWARE_OR_CONNECTOR != 0 || row.OperStatus == IfOperStatusUp)
        })
        .copied()
        .collect();
    unsafe { FreeMibTable(table.cast()) };
    Some(adapters)
}

fn network(
    before: Option<&[MIB_IF_ROW2]>,
    after: Option<&[MIB_IF_ROW2]>,
    elapsed: Option<Duration>,
) -> Option<Vec<Value>> {
    let before: HashMap<_, _> = before
        .unwrap_or_default()
        .iter()
        .map(|row| (unsafe { row.InterfaceLuid.Value }, row))
        .collect();
    Some(after?.iter().map(|row| {
        let id = unsafe { row.InterfaceLuid.Value };
        let previous = before.get(&id);
        let rate = |counter: u64, previous: Option<u64>| kib_rate(previous?, counter, elapsed?);
        let speed = [row.ReceiveLinkSpeed, row.TransmitLinkSpeed].into_iter().filter(|&value| value > 0 && value != u64::MAX).max();
        json!({"id":format!("net-{id:016x}"), "name":text(&row.Alias),"description":text(&row.Description),
            "linkMbps":speed.map(|bps| bps as f64 / 1_000_000.0),
            "receiveKiBps":rate(row.InOctets, previous.map(|row| row.InOctets)),"sendKiBps":rate(row.OutOctets, previous.map(|row| row.OutOctets))})
    }).collect())
}

fn kib_rate(before: u64, after: u64, elapsed: Duration) -> Option<f64> {
    let delta = after.checked_sub(before)?;
    (!elapsed.is_zero()).then(|| delta as f64 / elapsed.as_secs_f64() / 1024.0)
}

fn battery() -> Vec<Value> {
    let mut status = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut status) } == 0 || status.BatteryFlag & 0x80 != 0 {
        return vec![];
    }
    let plugged = match status.ACLineStatus {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    };
    let charging = (status.BatteryFlag != 255 && status.BatteryFlag & 8 != 0).then_some("正在充电");
    vec![
        json!({"pluggedIn":plugged,"percent":(status.BatteryLifePercent <= 100).then_some(status.BatteryLifePercent),"state":charging}),
    ]
}

type DiskMetadata = (Option<String>, Option<f64>);

fn disk_metadata(index: u32) -> DiskMetadata {
    let name = wide(&format!(r"\\.\PhysicalDrive{index}"));
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            0,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return (None, None);
    }
    let mut geometry = vec![0u64; 512];
    let mut returned = 0;
    let status = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_DISK_GET_DRIVE_GEOMETRY_EX,
            null(),
            0,
            geometry.as_mut_ptr().cast(),
            4096,
            &mut returned,
            null_mut(),
        )
    };
    let disk_size = if status != 0 && returned as usize >= size_of::<DISK_GEOMETRY_EX>() {
        let size = unsafe { (*geometry.as_ptr().cast::<DISK_GEOMETRY_EX>()).DiskSize };
        (size >= 0).then_some(size as f64 / (1024.0 * MIB))
    } else {
        None
    };
    // 零值对应 StorageDeviceProperty 和 PropertyStandardQuery。
    let query = STORAGE_PROPERTY_QUERY::default();
    let mut storage = vec![0u64; 512];
    let status = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_QUERY_PROPERTY,
            (&query as *const STORAGE_PROPERTY_QUERY).cast(),
            size_of::<STORAGE_PROPERTY_QUERY>() as u32,
            storage.as_mut_ptr().cast(),
            4096,
            &mut returned,
            null_mut(),
        )
    };
    unsafe { CloseHandle(handle) };
    let model = if status != 0
        && (size_of::<STORAGE_DEVICE_DESCRIPTOR>()..=4096).contains(&(returned as usize))
    {
        let descriptor = unsafe { &*storage.as_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>() };
        let data =
            unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), returned as usize) };
        data.get(descriptor.ProductIdOffset as usize..)
            .filter(|_| descriptor.ProductIdOffset != 0)
            .and_then(|bytes| {
                let len = bytes.iter().position(|&unit| unit == 0)?;
                let model = String::from_utf8_lossy(&bytes[..len]).trim().to_owned();
                (!model.is_empty()).then_some(model)
            })
    } else {
        None
    };
    (model, disk_size)
}

fn disks(
    active: Vec<(String, f64)>,
    read: Vec<(String, f64)>,
    write: Vec<(String, f64)>,
    response: Vec<(String, f64)>,
    metadata: &mut HashMap<u32, DiskMetadata>,
) -> Vec<Value> {
    let names: BTreeMap<_, _> = [&active, &read, &write, &response]
        .into_iter()
        .flat_map(|rows| rows.iter())
        .filter_map(|(name, _)| {
            let index = name.split_whitespace().next()?.parse::<u32>().ok()?;
            Some((index, name))
        })
        .collect();
    metadata.retain(|index, _| names.contains_key(index));
    names.into_iter().map(|(index,name)| {
        let find = |readings: &[(String,f64)]| readings.iter().find(|(item,_)| item == name).map(|(_,value)| *value);
        let (model,size) = metadata.entry(index).or_insert_with(|| disk_metadata(index));
        let volumes: Vec<_> = name.split_whitespace().skip(1).filter(|volume| volume.len() == 2 && volume.as_bytes()[0].is_ascii_alphabetic() && volume.ends_with(':')).collect();
        json!({"id":format!("disk-{index}"),"index":index,"model":model,"sizeGiB":size,"volumes":volumes,
            "activePercent":find(&active).map(|v| v.min(100.0)),"readKiBps":find(&read).map(|v| v/1024.0),"writeKiBps":find(&write).map(|v| v/1024.0),"responseMs":find(&response).map(|v| v*1000.0)})
    }).collect()
}

fn adapter_key(text: &str) -> Option<(u32, u32)> {
    let mut fields = text.split_once("luid_")?.1.split('_');
    let mut hex = || u32::from_str_radix(fields.next()?.strip_prefix("0x")?, 16).ok();
    Some((hex()?, hex()?))
}

type AdapterEngine = ((u32, u32), String);

fn gpu_engine_load(engines: Vec<(String, f64)>) -> HashMap<AdapterEngine, f64> {
    let mut by_engine = HashMap::new();
    for (name, reading) in engines {
        if let Some((key, engine)) = adapter_key(&name).zip(
            name.split_once("_phys_")
                .map(|(_, suffix)| suffix.to_owned()),
        ) {
            *by_engine.entry((key, engine)).or_insert(0.0) += reading;
        }
    }
    by_engine
}

fn gpus(
    factory: Option<&IDXGIFactory1>,
    engines: Vec<(String, f64)>,
    dedicated: Vec<(String, f64)>,
    shared: Vec<(String, f64)>,
) -> Vec<Value> {
    let Some(factory) = factory else {
        return vec![];
    };
    let by_engine = gpu_engine_load(engines);
    let mut gpus = vec![];
    for index in 0..64 {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else {
            break;
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        if desc.Flags & 2 != 0 {
            continue;
        } // DXGI_ADAPTER_FLAG_SOFTWARE
        let key = (desc.AdapterLuid.HighPart as u32, desc.AdapterLuid.LowPart);
        let usage = by_engine
            .iter()
            .filter(|((id, _), _)| *id == key)
            .map(|(_, value)| *value)
            .reduce(f64::max);
        let memory = |rows: &[(String, f64)]| {
            rows.iter()
                .filter(|(name, _)| adapter_key(name) == Some(key))
                .map(|(_, value)| *value / MIB)
                .reduce(|a, b| a + b)
        };
        gpus.push(json!({"id":format!("gpu-{:08x}-{:08x}",key.0,key.1),"name":text(&desc.Description),"usagePercent":usage.map(|v| v.min(100.0)),
            "dedicatedUsedMiB":memory(&dedicated),"dedicatedTotalMiB":desc.DedicatedVideoMemory as f64/MIB,"sharedUsedMiB":memory(&shared)}));
    }
    gpus
}

pub(super) fn history_metrics() -> Result<SystemReadings, Failure> {
    const PATHS: [&str; 4] = [
        r"\Processor Information(_Total)\% Processor Time",
        r"\PhysicalDisk(_Total)\Disk Read Bytes/sec",
        r"\PhysicalDisk(_Total)\Disk Write Bytes/sec",
        r"\GPU Engine(*)\Utilization Percentage",
    ];
    let mut counters = Counters::new();
    let keys = PATHS.map(|path| counters.as_mut().and_then(|query| query.add(path)));
    if let Some(query) = &counters {
        query.collect();
    }
    let network_at = Instant::now();
    let before_network = network_interfaces();
    let before_cpu = system_times();
    thread::sleep(SAMPLE_INTERVAL);
    let after_cpu = system_times();
    let after_network = network_interfaces();
    let elapsed = network_at.elapsed().as_secs_f64();
    if let Some(query) = &counters {
        query.collect();
    }
    let [cpu, disk_read, disk_write, gpu] = keys.map(|key| {
        counters
            .as_ref()
            .map(|query| query.get(key))
            .unwrap_or_default()
    });
    let scalar = |rows: &[(String, f64)]| rows.first().map(|(_, value)| *value);
    let fallback = (unsafe { GetActiveProcessorGroupCount() } == 1)
        .then_some(before_cpu)
        .flatten()
        .zip(after_cpu)
        .and_then(|(before, after)| cpu_delta(before, after).map(|delta| delta.0));
    let cpu = scalar(&cpu).or(fallback).map(|value| value.min(100.0));
    let memory = physical_memory();
    if cpu.is_none() && memory.is_none() {
        return Err(Failure::WindowsUnavailable);
    }
    let mut network_totals = [None; 2];
    if let Some((before, after)) = before_network.zip(after_network) {
        let before: HashMap<_, _> = before
            .into_iter()
            .map(|row| {
                (
                    unsafe { row.InterfaceLuid.Value },
                    (row.InOctets, row.OutOctets),
                )
            })
            .collect();
        for row in after {
            if let Some(&(received, sent)) = before.get(&unsafe { row.InterfaceLuid.Value }) {
                let deltas = [
                    row.InOctets.checked_sub(received),
                    row.OutOctets.checked_sub(sent),
                ];
                for (total, delta) in network_totals.iter_mut().zip(deltas) {
                    if let Some(delta) = delta {
                        *total.get_or_insert(0.0) += delta as f64 / elapsed;
                    }
                }
            }
        }
    }
    let rounded = |value: f64| value.round() as i64;
    let [net_receive, net_send] = network_totals.map(|value| value.map(rounded));
    Ok(SystemReadings {
        cpu,
        memory: memory
            .filter(|(total, _)| *total > 0)
            .map(|(total, available)| {
                total.saturating_sub(available) as f64 * 100.0 / total as f64
            }),
        mem_used: memory
            .and_then(|(total, available)| i64::try_from(total.saturating_sub(available)).ok()),
        disk_read: scalar(&disk_read).map(rounded),
        disk_write: scalar(&disk_write).map(rounded),
        net_receive,
        net_send,
        gpu: gpu_engine_load(gpu)
            .into_values()
            .reduce(f64::max)
            .map(|value| value.min(100.0)),
    })
}

const OVERVIEW_COUNTERS: [&str; 10] = [
    r"\Processor Information(*)\% Processor Time",
    r"\Processor Information(_Total)\% Privileged Time",
    r"\Processor Information(_Total)\Processor Frequency",
    r"\PhysicalDisk(*)\% Disk Time",
    r"\PhysicalDisk(*)\Disk Read Bytes/sec",
    r"\PhysicalDisk(*)\Disk Write Bytes/sec",
    r"\PhysicalDisk(*)\Avg. Disk sec/Transfer",
    r"\GPU Engine(*)\Utilization Percentage",
    r"\GPU Adapter Memory(*)\Dedicated Usage",
    r"\GPU Adapter Memory(*)\Shared Usage",
];

struct OverviewReading {
    at: Instant,
    cpu: Option<CpuTimes>,
    network: Option<Vec<MIB_IF_ROW2>>,
    pdh_collected: bool,
}

pub(super) struct OverviewSampler {
    counters: Option<Counters>,
    keys: [Option<usize>; OVERVIEW_COUNTERS.len()],
    previous: Option<OverviewReading>,
    name: Option<String>,
    physical_cores: Option<usize>,
    group_loads: Vec<(u32, u32)>,
    disk_metadata: HashMap<u32, DiskMetadata>,
    graphics: Option<IDXGIFactory1>,
}

impl OverviewSampler {
    pub(super) fn new() -> Self {
        let mut counters = Counters::new();
        let keys =
            OVERVIEW_COUNTERS.map(|path| counters.as_mut().and_then(|query| query.add(path)));
        let groups = unsafe { GetActiveProcessorGroupCount() };
        let group_loads = (0..groups)
            .flat_map(|group| {
                let count = unsafe { GetActiveProcessorCount(group) };
                (0..count).map(move |index| (u32::from(group), index))
            })
            .collect();
        Self {
            counters,
            keys,
            previous: None,
            name: cpu_name(),
            physical_cores: physical_cores(),
            group_loads,
            disk_metadata: HashMap::new(),
            graphics: unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }.ok(),
        }
    }

    fn read(&self) -> OverviewReading {
        OverviewReading {
            at: Instant::now(),
            cpu: system_times(),
            network: network_interfaces(),
            pdh_collected: self.counters.as_ref().is_some_and(Counters::collect),
        }
    }

    pub(super) fn sample(&mut self, sampled_at: i64) -> Result<Value, Failure> {
        let reading = self.read();
        let previous = self.previous.replace(reading);
        let reading = self.previous.as_ref().expect("已记录本轮采样");
        let has_rates = previous.as_ref().is_some_and(|sample| sample.pdh_collected);
        let counters = self.counters.as_ref().filter(|_| reading.pdh_collected);
        let mut values = self
            .keys
            .map(|key| counters.map(|query| query.get(key)).unwrap_or_default());
        if !has_rates {
            // 需要上一轮数据的计数器不得将首读或采样失败误报为 0。
            for index in [0, 1, 3, 4, 5, 6, 7] {
                values[index].clear();
            }
        }
        let [
            processors,
            kernel,
            frequency,
            disk_active,
            disk_read,
            disk_write,
            disk_response,
            gpu_engines,
            gpu_dedicated,
            gpu_shared,
        ] = values;
        let groups = unsafe { GetActiveProcessorGroupCount() };
        // GetSystemTimes 在多处理器组系统上只覆盖调用线程所在的组。
        let fallback = (groups == 1)
            .then(|| previous.as_ref().and_then(|sample| sample.cpu))
            .flatten()
            .zip(reading.cpu)
            .and_then(|(before, after)| cpu_delta(before, after));
        let total = processors
            .iter()
            .find(|(name, _)| name == "_Total")
            .map(|(_, reading)| *reading)
            .or(fallback.map(|delta| delta.0));
        let mut core_loads: BTreeMap<(u32, u32), f64> = BTreeMap::new();
        for (name, value) in processors {
            if let Some((group, index)) = name
                .split_once(',')
                .and_then(|(group, index)| Some((group.parse().ok()?, index.parse().ok()?)))
            {
                core_loads.insert((group, index), value);
            }
        }
        // 对照系统的组和逻辑核心编号，避免一个缺失核心令随后的读数错位。
        let per_core: Vec<_> = self
            .group_loads
            .iter()
            .map(|core| core_loads.get(core).copied())
            .collect();
        let logical = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
        let memory = memory();
        if total.is_none() && memory.is_none() {
            return Err(Failure::WindowsUnavailable);
        }
        Ok(
            json!({"sampledAt":iso_time(sampled_at), "cpu":{"name":self.name,"cores":self.physical_cores, "logicalProcessors":logical,
        "usagePercent":total,"kernelPercent":kernel.first().map(|(_,v)|*v).or(fallback.map(|delta| delta.1)),
        "clockMHz":frequency.first().map(|(_,v)|*v).filter(|v|*v>0.0), "logicalProcessorPercents":per_core,
        "busiestLogicalProcessorPercent":core_loads.values().copied().reduce(f64::max)}, "memory":memory,
        "disks":disks(disk_active,disk_read,disk_write,disk_response,&mut self.disk_metadata),
        "networkAdapters":network(previous.as_ref().and_then(|sample| sample.network.as_deref()),reading.network.as_deref(),previous.as_ref().and_then(|sample| reading.at.checked_duration_since(sample.at))),
        "gpus":gpus(self.graphics.as_ref(),gpu_engines,gpu_dedicated,gpu_shared),"batteries":battery(),"perProcessNetwork":false}),
        )
    }
}

pub(super) fn overview() -> Result<Value, Failure> {
    let mut sampler = OverviewSampler::new();
    sampler.previous = Some(sampler.read());
    thread::sleep(SAMPLE_INTERVAL);
    sampler.sample(now_millis()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_deltas_exclude_idle_kernel_ticks_and_reject_missing_elapsed_time() {
        let before = CpuTimes {
            idle: 20,
            kernel: 30,
            user: 10,
        };
        assert_eq!(
            cpu_delta(
                before,
                CpuTimes {
                    idle: 70,
                    kernel: 100,
                    user: 40
                }
            ),
            Some((50.0, 20.0))
        );
        assert_eq!(cpu_delta(before, before), None);
        assert_eq!(
            cpu_delta(
                before,
                CpuTimes {
                    idle: 7,
                    kernel: 100,
                    user: 40
                }
            ),
            None
        );
    }

    #[test]
    fn wddm_instances_match_dxgi_adapter_luid_even_with_process_prefix() {
        assert_eq!(
            adapter_key("pid_12_luid_0x00000002_0x003cc216_phys_0_eng_1"),
            Some((2, 0x003cc216))
        );
        assert_eq!(adapter_key("_Total"), None);
    }

    #[test]
    fn counter_rate_uses_elapsed_time_and_rejects_resets() {
        assert_eq!(kib_rate(2048, 5120, Duration::from_millis(1500)), Some(2.));
        assert_eq!(kib_rate(10, 1, Duration::from_secs(1)), None);
        assert_eq!(kib_rate(10, 30, Duration::ZERO), None);
    }
}
