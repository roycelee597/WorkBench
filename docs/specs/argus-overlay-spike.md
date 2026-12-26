# Argus 顶层窗口覆盖试验

这个试验从 `main` 的 `a3f99d4` 开始，使用本机独立安装的 Argus。Argus 按 AGPL-3.0 分发，WorkBench 按 MIT 分发。现有「系统监控」模块仍通过本机 Argus 的只读 MCP 接口获取数据。

## 实现

- Windows 调试构建才注册 Tauri 命令。开发前端也要得到宿主确认，才显示「Argus 覆盖试验」入口。宿主只对脚本生成的隔离实例和它的主窗口授予试验权限。
- 宿主从注册表读取安装位置和主程序名，核对进程映像、创建时间和窗口线程。找到唯一的主窗口后，先写入隔离恢复记录，再更改窗口。
- `SetWindowLongPtrW(GWLP_HWNDPARENT)` 设置跨进程的顶层窗口所有者。`GWL_STYLE` 去掉系统边框，`GWL_EXSTYLE` 设置 `WS_EX_TOOLWINDOW` 并清除 `WS_EX_APPWINDOW`，避免覆盖窗口单独出现在任务栏和 Alt+Tab。覆盖期间使用普通窗口层级。
- 前端以 CSS 像素提供内容区的位置和大小，宿主用 `GetDpiForWindow` 和 `ClientToScreen` 换算到屏幕设备像素，再用 `SetWindowPos` 同步。跨屏时只对同一次会话仍可见的窗口做两次延后校正，因为 Argus 也会响应 DPI 变化并重新设置自身尺寸。侧栏切换时暂时隐藏窗口并保留本次会话，切回时继续覆盖。点击「退出覆盖」、销毁试验页面或关闭 WorkBench 会还原窗口。
- 「裁剪标题栏」会把 Argus 向上移动 38 CSS 像素，用 `SetWindowRgn` 裁掉露出内容区的部分。已有自定义窗口区域时保留原区域。默认保留 Argus 自绘标题栏。
- 恢复记录位于隔离应用数据目录。还原时核对同一进程、窗口线程和窗口标记，通过 `SetWindowPlacement`、`SetWindowPos` 和可见性操作恢复原状。没有正常退出时，同一隔离实例下次启动会重试。Argus 由试验启动时，退出覆盖后仍继续运行。

## 真机验收

使用 Windows 上独立安装的 Argus 0.9.1，WorkBench 使用 `prepare_module_check` 生成的新配置。

| 项目               | 结果                                                                                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 覆盖显示           | 覆盖窗口保持顶层，前台时内容区 3 个采样点均命中 Argus。窗口边界与内容区对齐。几何采样无法确认短帧闪烁或文字清晰度。                                                                                                                                  |
| 键盘焦点           | 点击搜索框后，Windows 焦点和可访问性焦点均进入 Argus。可输入并清空无意义字符，Esc 可关闭右键菜单。                                                                                                                                                   |
| Argus 内部操作     | 原生鼠标输入可在进程和性能页之间切换，可滚动列表并打开右键菜单。                                                                                                                                                                                     |
| 原生拖动           | 在 125% 显示器上连续拖动宿主 240 × 130 像素，24 次采样的最大相对位置偏差为 0 像素。                                                                                                                                                                  |
| 缩放、最大化和还原 | 调整普通窗口尺寸、最大化及恢复普通状态后，内容区边界误差均为 0 像素。                                                                                                                                                                                |
| 侧栏及最小化       | 折叠和展开后几何对齐。切走及最小化时隐藏 Argus，返回后恢复覆盖，保留原覆盖会话。                                                                                                                                                                     |
| 切换其他程序       | 用 Alt+Tab 切到合成窗口，再点击 WorkBench 标题栏返回，内容区重新命中 Argus。任务栏发现一个 WorkBench 按钮，无额外的 Argus 按钮。未稳定复现双向 Alt+Tab，切换器中的全部项目也未逐一读取。                                                             |
| 自绘标题栏         | 默认保留。启用裁剪后，125% 下裁掉顶部 48 个设备像素，标题栏和其按钮会一起被裁去。可在 WorkBench 标题栏恢复。                                                                                                                                         |
| 强制结束及补还原   | 通过 Windows 进程终止接口强制结束指定的隔离宿主，Argus 的原进程、原窗口句柄和窗口线程继续存在。所有者被 Windows 清空，窗口当时仍可见、保留裁剪和工具窗样式。以同一隔离配置启动后，恢复原所有者、两类样式、位置、大小、可见性和窗口区域，并清除记录。 |
| 显示缩放           | 125% 和 200% 双向跨屏实测，校正后两方向边界误差均为 0 像素。100% 和 150% 由坐标单元测试覆盖，本机显示设置保持原状。                                                                                                                                  |

- 实测「关闭窗口时保留在托盘」已开启。点击 Argus 自己的关闭按钮后，同一个原生窗口变为隐藏，进程继续运行。「显示 Argus」恢复覆盖。
- 点击「退出覆盖」后，原来位于托盘的 Argus 恢复为独立隐藏窗口，位置、大小、样式和窗口区域与覆盖前一致。
- 通过 Argus「关于 → 退出」正常退出后，从 WorkBench 的试验入口启动了一个新的 Argus 实例。退出覆盖后仍独立可见。让已可见的 Argus 再次覆盖，再关闭 WorkBench 窗口或正常退出宿主进程，均复核到 Argus 保持原样继续运行。
- Argus 获得焦点后，真实点击 WorkBench 标题栏能把焦点交回。浏览器调试接口触发的侧栏和窗口按钮操作已验证。向不同按钮注入真实鼠标点击时，WebView 探针报告了同一个落点，未能核实这两类控件是否通过实际点击触发。

[PR #75](https://github.com/roycelee597/WorkBench/pull/75) 的子窗口试验中，Argus 的搜索框收不到键盘输入，宿主被强制结束时原窗口也被销毁。本次顶层覆盖保留了原 HWND，能够恢复，搜索框和 Esc 也通过了实测。

结论为可行但有缺陷。主要交互和强退补还原已验证。跨屏存在短暂的窗口大小校准过程，标题栏裁剪会同时移除 Argus 的原生按钮。当前验收覆盖了稳定后的几何位置，短帧闪烁、文字锐度以及真实点击两个宿主控件仍需进一步观察。

## 自动检查

| 套件                | 本机结果                    |
| ------------------- | --------------------------- |
| Vitest              | 840 项通过，含 8 项覆盖试验 |
| WorkBench 宿主 Rust | 90 项通过，含 7 项覆盖试验  |
| Argus MCP 引擎 Rust | 15 项通过                   |
| 金融引擎 Python     | 129 项通过，1 项未选中      |
| CS2 引擎 Python     | 491 项通过，2 项跳过        |

`pnpm lint`、`pnpm typecheck` 和 CS2 打包引擎协议检查均通过。正式 Windows 无安装包构建通过，检查可执行文件和 Vite 产物均未发现覆盖入口或对应命令。运行本地 Vitest 时排除了 `dist/` 的旧验收副本。

## 手动复现

1. 在仓库根目录运行 `uv run --no-project --python 3.12 python engines/cs2/scripts/prepare_module_check.py argusovlcheck01`。如果后缀已用过，换一个新的。
2. 在生成的配置里将主窗口 `title` 改为「WorkBench Argus 覆盖验收」，保留隔离标识和应用数据路径。运行 `pnpm --filter desktop tauri dev --config <生成配置的绝对路径>`，确认标题和侧栏入口。
3. 打开覆盖试验，点击「开始覆盖」。在 Argus 搜索框输入 `qzx`，清空后打开一项右键菜单并按 Esc。检查 WorkBench 的窗口按钮和侧栏仍可点击。
4. 拖动、缩放、最大化、还原、折叠侧栏、切换页面和最小化。用 Alt+Tab 切换到另一个窗口再返回。观察是否有遮挡、错位或单独出现的 Argus 项。
5. 点击「退出覆盖」，比较 Argus 恢复后的可见性和位置。再次覆盖，只强制结束窗口标题带验收标识的 WorkBench，用同一条 `tauri dev` 命令重启，确认补还原。

Windows 接口参考 [SetWindowLongPtrW](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowlongptrw)、[扩展窗口样式](https://learn.microsoft.com/windows/win32/winmsg/extended-window-styles)、[ClientToScreen](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-clienttoscreen)、[SetWindowPos](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowpos)、[SetWindowPlacement](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowplacement) 和 [SetWindowRgn](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowrgn)。
