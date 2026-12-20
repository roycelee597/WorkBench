# 系统监控

系统监控是 WorkBench 0.1.0 随附的可卸载模块。模块和界面采用 MIT 许可证。系统数据来自单独安装的 Argus。Argus 采用 AGPL-3.0 许可证，WorkBench 通过其公开的 `argus.exe --mcp` 接口读取数据。 [Argus 官方发布页](https://github.com/Ray-lea/Argus/releases)

## 手动验收

1. 在仓库根目录执行 `uv run --no-project --python 3.12 python engines/cs2/scripts/prepare_module_check.py arguscheck01`。如果后缀已用过，换一个新后缀，并在下一步使用命令输出中的配置路径。
2. 执行 `pnpm --filter desktop tauri dev --config ../../dist/cs2-module-check-arguscheck01/tauri.json`。确认窗口标题包含「验收」和本次后缀，再从侧栏打开「系统监控」。首次进入会检测本机 Argus。
3. 如果机器已安装 Argus，请打开 Argus，在「设置 → AI 访问」中开启「允许 AI 客户端访问」，回到验收窗口点「重新检测」。切换五个页面检查数据。进程页可以按名称或 PID 搜索、排序和按程序分组。性能页可以逐个查看设备。历史页可以换时间范围，点击曲线或事件查看当时的进程。服务页和启动页各有搜索框。
4. 停留在进程页或性能页观察数值和曲线，每三秒可刷新一次。切到其他窗口或最小化 WorkBench，再回来时应立即更新。历史、服务、启动页通过页面顶部的「刷新」更新。
5. 在验收窗口的「设置 → 模块管理」卸载「系统监控」，确认侧栏入口消失，金融和 CS2 仍在。随后从模块管理重新安装随附的系统监控模块。

进程网络统计取决于 Argus 的采集状态。未采集时，网络列显示 `—`。Argus 当前的 MCP 服务数据未提供描述，描述列显示 `—`。设备参数只显示 Argus 实际返回的值。历史曲线保留未记录的区间。

## 引擎命令

| 命令             | 读取的数据                             |
| ---------------- | -------------------------------------- |
| `status`         | 检查本机安装、运行和 AI 访问状态       |
| `overview`       | CPU、内存、磁盘、网卡、GPU 和电池      |
| `processes`      | 设备摘要、当前进程和选中进程的详情     |
| `process`        | 指定 PID 的进程详情                    |
| `history`        | 时间范围内的指标、曲线、事件和进程统计 |
| `history_moment` | 指定时刻的系统和进程记录               |
| `services`       | 服务列表                               |
| `startup`        | 启动项列表                             |

| 状态               | 界面提示                             |
| ------------------ | ------------------------------------ |
| `not_installed`    | 尚未安装 Argus，打开页头的官方发布页 |
| `not_running`      | 启动 Argus 后重新检测                |
| `ai_access_off`    | 在 Argus 中允许 AI 客户端访问        |
| `busy`             | Argus 正忙，稍后自动重新检测         |
| `version_mismatch` | 重启 Argus 后重新检测                |
| `ready`            | 显示系统监控页面                     |

每项任务使用一个独立的 MCP 子进程。引擎只接受固定的读取命令，单项结果按 JSON Lines 协议限制在 64 KiB 内。Argus v0.9.1 的接口单次最多返回 100 个进程和 300 个服务，没有分页。可以按名称搜索进程或服务，也可以直接搜索进程 PID。历史一次读取一个指标，最多请求 160 个点。
