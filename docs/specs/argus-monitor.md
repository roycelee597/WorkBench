# 系统监控

系统监控是 WorkBench 随附的可卸载模块。模块和引擎版本均为 0.2.0。安装标识 `com.royce.workbench.argus` 和 `storage`、`engine` 权限沿用原值，宿主按版本原位更新。五个页面均使用 WorkBench 的本机数据采集，模块和界面采用 MIT 许可证。

## 实时数据来源

| 数据             | Windows 接口                                                                                                                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 进程列表和关系   | Toolhelp 的 `CreateToolhelp32Snapshot`、`Process32FirstW`、`Process32NextW`。比较 PID 和创建时间，避免 PID 重用时计算错误的占用或父子关系。                                                                                                                          |
| 单进程读数       | `OpenProcess` 使用当前用户可用的查询权限。CPU 按两次 `GetProcessTimes` 的差值计算，内存由 `K32GetProcessMemoryInfo` 读取。所选进程的路径和用户使用 `QueryFullProcessImageNameW`、进程令牌和 `LookupAccountSidW`。WDDM 的 PDH 性能计数器提供可用的 GPU 利用率和显存。 |
| CPU、内存和电池  | PDH Processor Information、`GetSystemTimes`、`GetLogicalProcessorInformationEx`、`GetActiveProcessorCount`、`GlobalMemoryStatusEx`、`GetPerformanceInfo`、`GetSystemPowerStatus`。                                                                                   |
| 磁盘、网络和 GPU | PDH PhysicalDisk、GPU Engine 和 GPU Adapter Memory，`DeviceIoControl` 读取磁盘设备和容量，`GetIfTable2` 两次字节计数计算网卡收发速率，DXGI 枚举 GPU 适配器及可用专用显存。                                                                                           |
| 服务             | SCM 的 `EnumServicesStatusExW`、`QueryServiceConfigW`、`QueryServiceConfig2W`。                                                                                                                                                                                      |
| 启动项           | 当前用户和本机的 Run 注册表、Explorer 的 StartupApproved 记录、当前用户和公共启动文件夹。                                                                                                                                                                            |

权限不足、设备或系统未提供读数时，列表保留对应条目并显示「—」。进程详情可显示 Windows 提供的总 I/O 速率，其中含非磁盘活动。启动项位置显示来源，发布者留空。计划任务、打包应用的启动任务、连接与端口及硬件传感器未纳入此阶段。[Windows PDH](https://learn.microsoft.com/windows/win32/perfctrs/collecting-performance-data)

## 后台历史

模块已安装且引擎权限有效时，WorkBench 宿主约每 10 秒启动一次轻量采样。宿主沿用引擎摘要校验和 Windows Job，给采样单独分配一个槽位，避免重叠。整机和进程两组读数并行采集，计数器的观察窗口分别为 350 毫秒和 180 毫秒。采样和界面查询可并行。关窗缩到托盘后继续记录，退出 WorkBench 时停止调度，并等待正在运行的采样结束（单次最长约 9 秒）。下次启动接着记录，程序停止和系统睡眠的时段没有样本。

历史库位于当前实例的 `<应用本地数据目录>/modules/com.royce.workbench.argus/data/history.sqlite`。宿主从已验证的模块私有目录生成路径并注入引擎环境。隔离实例使用自己配置的应用数据目录。历史库独立于提醒和金融数据库，启用 SQLite WAL。

- `samples` 以时间戳记录整机 CPU、内存、两类磁盘 I/O、网络收发、GPU 等可用读数。
- `processes` 保存去重的进程身份，包含 PID、名称和已知创建时间。`sample_processes` 关联每次最忙的至多 10 个进程及读数。
- `maintenance` 保存清理进度。通常每小时按索引清除早于 30 天的样本，级联删除关联并清除无引用进程。使用增量回收空闲页和 WAL 自动检查点。
- 卸载会先停止该模块的任务，再清理私有目录中的历史库与 WAL、SHM。重装后从空库开始。

历史曲线支持 1 小时、6 小时、24 小时、7 天和 30 天。查询按时间桶返回均值与峰值，最多 160 个点。相邻样本超过 15 秒时保留未记录区间，曲线在该处留白。同一窗口若有超过 400 段断档，每两个绘制点之间保留最长的实际缺口，让响应维持在单行预算内。点击实测点可查看整机读数和当时的进程，最近点只在 7.5 秒内使用。CPU 达 85% 或内存达 90% 且连续至少 30 秒时记录为一个高占用区间，断档会分割区间。新库显示「正在积累历史记录，每 10 秒采样一次」，可通过历史页的刷新按钮读取最新记录。

系统监控页头会在 WorkBench 的开机自启关闭时显示可关闭提示。可通过此处一键开启现有的 WorkBench 开机自启，以便重新登录后从后台继续记录。按钮由宿主处理，模块 iframe 的权限保持原样。[SQLite WAL](https://www.sqlite.org/wal.html)

## 引擎命令

| 命令                   | 返回内容                                           |
| ---------------------- | -------------------------------------------------- |
| `native_status`        | 当前原生数据源，Windows 返回 `source: "windows"`。 |
| `overview`             | Windows 设备摘要、实时读数和逻辑核心利用率。       |
| `processes`、`process` | Windows 进程分页或指定 PID 详情。                  |
| `services`、`startup`  | Windows 服务和启动项分页。                         |
| `history`              | 本机历史指标、图表、断档、事件和进程汇总。         |
| `history_moment`       | 指定时刻附近整机和前十进程快照。                   |
| `history_sample`       | 由可信宿主触发一次采样并写入历史。                 |

每个任务保持原有 JSON Lines 协议及 Windows Job 取消行为。实时列表每批最多 256 条，按实际 UTF-8 字节数限制。前端顺序读取 `nextCursor` 直到返回 `null`，收齐后再显示和排序。实时分页之间出现的短命进程由下一轮刷新重新枚举。历史结果也保持在 64 KiB 的单行预算内。系统读取失败时显示可重试提示。

## 依赖许可

引擎新增直接依赖 `sqlx` 0.8.6（MIT 或 Apache-2.0）及 `tokio` 1.54.1（MIT），沿用宿主已使用的 SQLite 技术栈。SQLite 核心处于公有领域。实时 DXGI 绑定沿用 `windows` 0.62.2 以及 `windows-sys`，均为 MIT 或 Apache-2.0。

## 手动验收

1. 在仓库根目录执行 `uv run --no-project --python 3.12 python engines/cs2/scripts/prepare_module_check.py historycheck01`。如果后缀已用过，换一个新的。
2. 用生成的隔离配置执行 `pnpm --filter desktop tauri dev --config <配置路径>`，确认窗口标题带有验收标识。
3. 进入系统监控的历史页，观察数据出现。关窗缩到托盘，等待约 30 秒再打开，确认该时段有记录。
4. 从验收 WorkBench 的托盘菜单退出，等待几十秒后用同一隔离配置重启。查看间隔留白，并点击曲线上有数据的点确认整机和进程详情。
5. 在 1280×800 和 900×600 下分别查看深浅主题。使用开机自启的测试替身或独立验收标识验证提示及按钮。
6. 从验收实例的模块管理卸载系统监控，确认隔离模块目录中的数据库和附属文件已清除。重新安装官方系统监控模块，确认重新开始记录。

若截图包含真实进程名，仅保存在本机仓库的 `dist/`。
