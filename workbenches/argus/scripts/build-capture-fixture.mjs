import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 仅为隔离 Tauri 验收生成独立引擎。正式官方打包入口不调用此脚本。
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(root, process.argv[2] ?? "dist/argus-capture");
const minute = 60_000;
const base = Math.floor(Date.now() / minute) * minute - 60 * minute;
const stamp = (minutes) => new Date(base + minutes * minute).toISOString();
const processNames = [
  "WorkbenchDemo.exe",
  "dwm.exe",
  "explorer.exe",
  "System",
  "Memory Compression",
  "svchost.exe",
  "SearchHost.exe",
  "TextInputHost.exe",
  "RuntimeBroker.exe",
  "SecurityHealthService.exe",
  "DemoRenderer.exe",
  "DemoWorker.exe",
  "spoolsv.exe",
  "taskhostw.exe",
  "wininit.exe",
  "winlogon.exe",
  "services.exe",
  "lsass.exe",
];

const services = [
  ["工作台示例采样器", "WorkbenchDemo", "running", "auto", 7624],
  ["远程过程调用 (RPC)", "RpcSs", "running", "auto", 984],
  ["任务计划程序", "Schedule", "running", "auto", 1468],
  ["Windows 音频", "Audiosrv", "running", "auto", 3216],
  ["Windows 更新", "wuauserv", "stopped", "manual", null],
  ["Windows 事件日志", "EventLog", "running", "auto", 1620],
  ["Windows 搜索", "WSearch", "running", "autoDelayed", 2652],
  ["打印后台处理程序", "Spooler", "stopped", "disabled", null],
  ["网络连接", "Netman", "stopped", "manual", null],
  ["设备安装服务", "DeviceInstall", "stopped", "manual", null],
  ["用户配置文件服务", "ProfSvc", "running", "auto", 2200],
  ["蓝牙支持服务", "bthserv", "running", "manual", 3136],
  ["服务器", "LanmanServer", "running", "auto", 1596],
  ["DHCP 客户端", "Dhcp", "running", "auto", 1580],
].map(([displayName, name, state, startType, pid]) => ({
  displayName,
  name,
  state,
  startType,
  pid,
}));

const startup = [
  ["Windows 安全通知", "Microsoft Corporation", true, "hklmRun"],
  ["工作台示例启动器", "Workbench Demo", true, "userFolder"],
  ["示例音频控制台", "Workbench Demo", false, "userTask"],
  ["示例图形工具", "Workbench Demo", true, "hkcuRun"],
  ["辅助功能快捷入口", "Microsoft Corporation", false, "commonFolder"],
  ["示例网络助手", "Workbench Demo", false, "hkcuRun"],
].map(([name, publisher, enabled, location]) => ({ name, publisher, enabled, location }));

function sample(step) {
  const cpu = Math.round((23 + Math.sin(step * 0.9) * 10 + (step % 4) * 4) * 10) / 10;
  const variation = step % 6;
  const processes = processNames.map((name, index) => ({
    name,
    pid: index === 0 ? 7624 : 220 + index * 152,
    startedAt: stamp(-47 - index),
    cpuPercent: index === 0 ? cpu / 2 : Math.max(0, 8 - index * 0.7),
    memoryMiB: index === 0 ? 896 + variation * 14 : 312 / (index / 2 + 1),
    diskReadKiBps: index < 3 ? 56 / (index + 1) : 0,
    diskWriteKiBps: index < 5 ? 109 / (index + 1) : 0,
    networkKiBps: null,
    gpuPercent: index === 0 ? 19 + variation : index === 1 ? 7.8 : 0,
  }));
  const overview = {
    sampledAt: new Date(base + 60 * minute + step * 3000).toISOString(),
    cpu: {
      name: "AMD Ryzen 7 7840U",
      cores: 8,
      logicalProcessors: 16,
      usagePercent: cpu,
      kernelPercent: 6 + variation / 2,
      busiestLogicalProcessorPercent: 71 + variation,
      clockMHz: 3890 + variation * 28,
      packageCelsius: 57 + variation / 2,
      packageWatts: 26 + variation / 2,
      thermalThrottling: false,
    },
    memory: {
      totalMiB: 32104,
      usedMiB: 14540 + variation * 48,
      availableMiB: 17564 - variation * 48,
      usedPercent: 45.3 + variation / 3,
      committedMiB: 17676,
      commitLimitMiB: 41520,
      cachedMiB: 4240,
    },
    disks: [
      {
        index: 0,
        model: "NVMe SSD",
        volumes: ["C:"],
        ssd: true,
        sizeGiB: 953.9,
        activePercent: 7 + variation * 4,
        readKiBps: 1248 + variation * 160,
        writeKiBps: 520 + variation * 48,
        responseMs: 1.7,
        celsius: 44,
      },
      { index: 1, model: "SATA SSD", volumes: ["D:"], ssd: true, activePercent: variation / 3 },
    ],
    networkAdapters: [
      {
        name: "Wi-Fi",
        description: "无线网络适配器",
        linkMbps: 1200,
        receiveKiBps: 396 + variation * 90,
        sendKiBps: 74,
      },
      {
        name: "以太网",
        description: "千兆网络适配器",
        linkMbps: 1000,
        receiveKiBps: 0,
        sendKiBps: 0,
      },
    ],
    gpus: [
      {
        name: "AMD Radeon 780M",
        usagePercent: 21 + variation * 3,
        dedicatedUsedMiB: 732,
        dedicatedTotalMiB: 2048,
        sharedUsedMiB: 1540,
        celsius: 52,
        watts: 8.4,
      },
    ],
    batteries: [{ percent: 82, state: "charging", pluggedIn: true }],
    perProcessNetwork: false,
  };
  const process = {
    ...processes[0],
    sampledAt: overview.sampledAt,
    description: "演示进程",
    parent: { pid: 524, name: "explorer.exe" },
    children: { count: 2, names: ["DemoRenderer.exe", "DemoWorker.exe"] },
    basePriority: 8,
    threads: 32,
    handles: 617,
    privateMemoryMiB: 916 + variation * 12,
    workingSetMiB: processes[0].memoryMiB,
    commitMiB: 1032,
    gpuEngine: "GPU 0 - 3D",
    gpuDedicatedMiB: 224,
    gpuSharedMiB: 153,
  };
  return {
    overview,
    processes: { matched: processes.length, listed: processes.length, processes },
    process,
  };
}

const metric = "cpu";
const recordedMinutes = Array.from({ length: 61 }, (_, index) => index).filter(
  (index) => index < 26 || index > 33,
);
const at = recordedMinutes.map(stamp);
const mean = recordedMinutes.map((index) =>
  Math.round(
    24 +
      Math.sin(index * 0.8) * 7 +
      Math.sin(index * 2.8) * 6 +
      Math.exp(-Math.pow((index - 19) / 2.7, 2)) * 60 +
      Math.exp(-Math.pow((index - 48) / 3.3, 2)) * 44,
  ),
);
const recent = sample(5);
const history = {
  metric,
  from: stamp(0),
  to: stamp(60),
  metrics: {
    metrics: [{ key: metric, unit: "percent", first: at[0], last: at.at(-1) }],
  },
  series: {
    bucketSeconds: 60,
    at,
    series: { [metric]: { mean, max: mean } },
    gaps: [{ from: stamp(26), to: stamp(34) }],
  },
  events: {
    events: [
      {
        kind: "highUsage",
        resource: "cpu",
        from: stamp(17),
        to: stamp(22),
        peak: 87.2,
        unit: "percent",
        peakAt: stamp(19),
        topProgram: { name: processNames[0], sharePercent: 62.4 },
      },
      {
        kind: "highUsage",
        resource: "cpu",
        from: stamp(46),
        to: stamp(52),
        peak: 73.6,
        unit: "percent",
        peakAt: stamp(48),
        topProgram: { name: "DemoRenderer.exe", sharePercent: 43 },
      },
    ],
  },
  processes: {
    listed: recent.processes.listed,
    processes: recent.processes.processes.map((row) => ({
      name: row.name,
      pid: row.pid,
      startedAt: row.startedAt,
      cpuAveragePercent: row.cpuPercent * 0.7,
      cpuPeakPercent: row.cpuPercent * 2.8,
      memoryPeakMiB: row.memoryMiB * 1.12,
      gpuAveragePercent: row.gpuPercent / 2,
    })),
  },
};

const result = (payload) =>
  JSON.stringify({ type: "result", status: "ready", source: "windows", ...payload });
const literal = (text) => `r###"${text}"###`;
const responses = Array.from({ length: 16 }, (_, index) => sample(index));
const source = `
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};
fn main() {
    let request = io::stdin().lines().next().unwrap().unwrap();
    let step = (SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() / 3 % 16) as usize;
    let overview = [${responses.map(({ overview }) => literal(result({ overview }))).join(",")}];
    let processes = [${responses.map(({ overview, processes, process }) => literal(result({ overview, processes, process }))).join(",")}];
    let response = if request.contains(r#""command":"processes""#) { processes[step] }
      else if request.contains(r#""command":"overview""#) { overview[step] }
      else if request.contains(r#""command":"history""#) { ${literal(result(history))} }
      else if request.contains(r#""command":"history_moment""#) { ${literal(result({ moment: { at: stamp(19), system: { [metric]: 84.1 }, processes: recent.processes.processes.slice(0, 8) } }))} }
      else if request.contains(r#""command":"services""#) { ${literal(result({ services: { total: services.length, matched: services.length, running: 9, services } }))} }
      else if request.contains(r#""command":"startup""#) { ${literal(result({ startup: { items: startup } }))} }
      else { ${literal(result({}))} };
    println!("{}", response);
}
`;

mkdirSync(output, { recursive: true });
const input = join(output, "synthetic-monitor.rs");
const binary = join(output, "synthetic-monitor.exe");
writeFileSync(input, source);
execFileSync("rustc", ["--edition", "2024", "-O", input, "-o", binary], { stdio: "inherit" });
console.log("已生成验收专用合成引擎");
