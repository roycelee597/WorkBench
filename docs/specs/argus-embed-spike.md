# Argus 原生窗口嵌入试验

此试验使用 Windows 原生窗口接口，把独立安装的 Argus 窗口放到 WorkBench 主窗口内。WorkBench 保持 MIT，Argus 采用 AGPL-3.0 并作为独立应用运行。 [Argus 项目](https://github.com/Ray-lea/Argus)

## 启动验收

1. 在仓库根目录运行 `uv run --no-project --python 3.12 python engines/cs2/scripts/prepare_module_check.py argusspk01`。如果后缀已经使用，请改用一个新的后缀。
2. 用脚本输出的配置运行 `pnpm --filter desktop tauri dev --config ../../dist/cs2-module-check-argusspk01/tauri.json`。从窗口标题核对「验收」和本次后缀。
3. 打开侧栏的「Argus 嵌入试验」，点击嵌入。移动和调整 WorkBench 窗口，最大化后还原，再收起并展开侧栏。
4. 切换到另一项再切回来，随后最小化并还原 WorkBench。试用 Argus 内的点击、输入、滚动和右键菜单。
5. 确认 Argus 的「关闭到托盘」开启后，可以试用它自己的关闭按钮，再从试验页恢复显示。无法确认时跳过这个动作，以保留现有进程。点击「退出嵌入」，对照 Argus 原先的位置、大小和可见状态。
6. 再嵌入一次，关闭 WorkBench 窗口，确认 Argus 还原。可在不同 Windows 缩放下使用新的隔离实例重复验收。

切换侧栏会暂时隐藏嵌入窗口，切回可继续。结束试验、关闭窗口或退出应用会恢复独立窗口。WorkBench 启动的 Argus 在退出嵌入后仍可使用。普通开发配置和发布构建里没有试验入口。

## Windows 接口

- 通过 `RegGetValueW` 读取 HKLM 的 Argus 卸载登记，使用 `CreateToolhelp32Snapshot`、`QueryFullProcessImageNameW` 和 `EnumWindows` 定位已登记程序的主窗口，包含托盘隐藏的窗体。
- 使用 `SetParent` 和 `SetWindowLongPtrW` 改变父窗口和边框，使用 `SetWindowPos` 同步区域和 Z 顺序。浏览器上报内容区边界，宿主通过 `GetClientRect`、`GetDpiForWindow` 校验坐标及缩放。当 `GetWindowDpiAwarenessContext` 得到的感知模式不一致时，试验停止，避免 Windows 重置子窗口进程的 DPI 状态。 [SetParent](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent) · [SetWindowPos](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowpos)
- 修改前保存 `GetWindowRect`、`GetWindowPlacement` 和 `GetWindowLongPtrW` 的值，以窗口属性、进程启动时间和窗口线程核对原窗。还原先解除父子关系，再用 `SetWindowPlacement`、窗口样式和位置 API 恢复。重新启动同一验收实例时可补做还原，前提是原窗口仍有效。Windows 销毁父窗口时可能同时销毁子窗口。强制终止进程也没有可依赖的退出回调。 [DestroyWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-destroywindow)

## 验收结果

真实验收使用本机 Argus 0.9.1 的既有托盘实例。WorkBench 使用单独的验收标识和数据目录。下表的尺寸均为物理像素。

| 项目                               | 结果           | 实测与限制                                                                                                                                                                              |
| ---------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 嵌入和 WebView 遮挡                | 正常           | 125% 下确认 Argus 是 WorkBench 的原生子窗口，客户区为 1220 × 917。页面前台时，三个屏幕采样点均命中 Argus，可操作页签和列表。画面清晰度未单独评估。                                      |
| 移动、缩放、最大化、还原           | 正常           | 移动保持相对偏移。缩小时内容区从 1220 × 917 变为 1022 × 740，最大化时为 2280 × 1260。动作完成后的采样未发现持续错位或遮挡。未测试连续鼠标拖动时的瞬时闪烁和延迟。                       |
| 收起和展开侧栏                     | 正常           | 收起后相对左边界左移 200 像素，宽度增至 1420。展开后恢复到 1220。                                                                                                                       |
| 切换侧栏项与最小化                 | 正常           | 切走与最小化均隐藏子窗口，切回和还原均重新显示。还原到后台时，前台窗口仍可正常遮挡 WorkBench。                                                                                          |
| 点击、滚动、切页、右键、键盘       | 有问题         | 点击和进程、性能页切换成功。滚轮让可见表行发生变化，右击可以打开菜单。点击搜索框后子窗口未获得键盘焦点，右键菜单也未被 Escape 关闭。为避免输入进入宿主，未发送测试文本。                |
| Argus 自绘标题栏                   | 仍保留         | 移除 Win32 标题栏和边框样式后，Argus 自绘顶部导航仍可见且可点。未使用裁剪，保留顶部控件。                                                                                               |
| Argus 自己的关闭按钮               | 真实窗口未验证 | 通过界面无法确认该实例的「关闭到托盘」开关。为避免退出真实 Argus，实际只用合成子窗口验证了关闭隐藏和重显。                                                                              |
| 显式退出嵌入、关闭与退出 WorkBench | 正常           | 显式退出把原先隐藏的真实窗口还原成独立隐藏窗，矩形与两类样式一致。以临时可见的独立窗再测，关闭和退出隔离 WorkBench 后仍可见，位置和大小均回到初始值。验收结束后恢复了试验前的隐藏状态。 |
| 同一隔离实例重启补恢复             | 部分完成       | 初版关闭时过早核验了窗口状态，窗口已脱离但还原记录仍在。更新后重启同一实例时确认状态一致并清除了记录。原窗口已销毁的情形仍无法补救。                                                    |
| 由 WorkBench 启动 Argus            | 未实测         | 真实本机已有 Argus 进程在托盘运行。为保留该进程，未构造未运行的条件。                                                                                                                   |
| 100%、125%、150%                   | 部分完成       | 本机验收时只有 125% 的显示设备。三种比例均有 Rust 换算测试，100% 和 150% 未做真机验收。                                                                                                 |
| 宿主强制退出                       | 有严重缺陷     | 合成双进程试验中，强制退出宿主使子窗口句柄消失，即使子进程仍存活。日志无法重建该窗口。真实 Argus 无强制退出测试。                                                                       |

结论为可行但有严重缺陷。真实窗口可嵌入并跟随布局，键盘焦点和强制退出后的恢复达不到稳定集成的要求。跨线程设置父窗口还会关联两个窗口的输入队列。修改源码、让 Tauri 热重启或停止开发进程之前，先点击「退出嵌入」。 [跨线程窗口的输入队列行为](https://devblogs.microsoft.com/oldnewthing/20130412-00/?p=4683)
