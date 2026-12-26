# 系统监控

系统监控是 WorkBench 随附的可卸载模块。版本 0.1.1 的进程、性能、服务和启动页直接读取 Windows。历史页继续通过单独安装的 Argus 的公开 `argus.exe --mcp` 接口查询。WorkBench 模块与引擎采用 MIT 许可证，Argus 采用 AGPL-3.0。[Argus 官方发布页](https://github.com/Ray-lea/Argus/releases)

模块和引擎均从 0.1.0 提升到 0.1.1，让官方模块按现有版本比较规则原位升级。模块 ID、图标和权限保持原样。引擎直接新增 `windows` 0.62.2，用于 DXGI，其许可证为 MIT 或 Apache-2.0。它带入的 `windows-collections`、`windows-core`、`windows-future`、`windows-implement`、`windows-interface`、`windows-numerics`、`windows-result`、`windows-strings`、`windows-threading`，以及单独锁定的 `syn` 2.0，均为同样的双许可证。`windows-sys` 沿用已有依赖，增加 Windows API 功能项。

## 数据来源

| 数据             | Windows 接口                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 进程列表和关系   | Toolhelp 的 `CreateToolhelp32Snapshot`、`Process32FirstW`、`Process32NextW`。PID 和创建时间参与比较，避免 PID 重用时计算错误的占用或父子关系。                                                                                                                            |
| 单进程读数       | `OpenProcess` 使用当前用户可用的查询权限。CPU 按两次 `GetProcessTimes` 的差值计算，内存由 `K32GetProcessMemoryInfo` 读取。选中行的路径和用户通过 `QueryFullProcessImageNameW`、进程令牌和 `LookupAccountSidW` 获取。WDDM 的 PDH 性能计数器提供可用的 GPU 利用率和显存值。 |
| CPU、内存和电池  | PDH Processor Information、`GetSystemTimes`、`GetLogicalProcessorInformationEx`、`GetActiveProcessorCount`、`GlobalMemoryStatusEx`、`GetPerformanceInfo`、`GetSystemPowerStatus`。                                                                                        |
| 磁盘、网络和 GPU | PDH PhysicalDisk、GPU Engine 和 GPU Adapter Memory，`DeviceIoControl` 读取磁盘的设备型号和容量，`GetIfTable2` 的两次字节计数计算网卡收发速率，DXGI 枚举 GPU 适配器和可用专用显存。                                                                                        |
| 服务             | SCM 的 `EnumServicesStatusExW`、`QueryServiceConfigW`、`QueryServiceConfig2W`。包含 SCM 注册的服务和驱动项，能读取时显示描述和延迟自动启动。                                                                                                                              |
| 启动项           | 当前用户和本机的 `Run` 注册表、Explorer 的 `StartupApproved` 记录、当前用户和公共启动文件夹。位置显示来源，发布者留空。计划任务和打包应用的启动任务暂未纳入。                                                                                                             |

权限不足或系统没有提供读数时，列表保留对应条目并用「—」显示缺失值。进程级网络和严格的磁盘吞吐不从总 I/O 推算。进程详情可显示 Windows 提供的总 I/O 速率，其中包含非磁盘活动。此阶段不采集 CPU 温度、功耗或磁盘 SMART，也不进行后台历史记录。[Windows PDH](https://learn.microsoft.com/windows/win32/perfctrs/collecting-performance-data)

## 引擎命令

| 命令                        | 数据来源和返回内容                                        |
| --------------------------- | --------------------------------------------------------- |
| `native_status`             | 当前平台的原生数据源，Windows 返回 `source: "windows"`。  |
| `overview`                  | Windows 设备摘要、实时读数和各逻辑核心利用率。            |
| `processes`                 | Windows 进程分页，首批包含设备概况及所选 PID 的可用详情。 |
| `process`                   | Windows 指定 PID 的进程详情。                             |
| `services`、`startup`       | Windows 服务和启动项分页。                                |
| `status`                    | 历史页的 Argus 安装、运行和 AI 访问检查，保留原状态。     |
| `history`、`history_moment` | 保留 Argus MCP 的区间、缺口和某一时刻的数据读取。         |

每个任务保持原有 JSON Lines 协议及 Windows Job 取消行为。原生批次最多 256 条，按实际 UTF-8 输出字节数进一步限制，单行连换行小于 64 KiB。进程与服务分别使用 PID 和服务名作为继续位置，启动项使用排序后的序号。前端顺序读取 `nextCursor` 直至返回 `null`，收齐后再显示、过滤和排序。各页是短任务读取的实时快照，短命进程可在分页期间消失或出现，下一次刷新会重新枚举。Windows 读取失败或超时时显示可重试提示。历史仍一次读取一个指标，最多请求 160 个点。

## 手动验收

1. 在仓库根目录执行 `uv run --no-project --python 3.12 python engines/cs2/scripts/prepare_module_check.py monitorcheck01`。后缀已用过时选一个新的。
2. 用生成配置的绝对路径执行 `pnpm --filter desktop tauri dev --config <配置路径>`。确认标题带有验收标识，再从侧栏打开「系统监控」。
3. 查看四个实时页面，并分别在 Argus 正常可用和正常退出时复查。历史页切换范围并点击有数据的曲线。Argus 不可用时检查原有引导。
4. 在任务管理器「性能 → CPU」对照进程数量。测试进程树展开、PID 和名称搜索、排序和程序分组。进程页保持选中行和展开，观察刷新及悬停行为。
5. 在 1280×800 和 900×600 下切换深浅主题，检查进程列及性能图时间标签。手动验收只用隔离实例，截图保存在本地 `dist/`。

使用 Argus 0.9.1 的真机验收中，四个 Windows 页面在 Argus 可用或停止时均能读取数据。历史页在 Argus 可用时显示原有图表与进程记录，在 Argus 停止时显示原有引导。900×600 下网络和 GPU 两列进入初始可视区域，最近采样图的两端标签支持区分到秒。
