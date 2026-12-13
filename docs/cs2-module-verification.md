# CS2 模块开发验收

官方包位于安装包资源的 `official/cs2.wbpkg`。应用升级时自动安装官方模块，并在更新已安装模块时保留路径、选项及现有权限状态。引擎以当前用户身份运行，模块管理标明「完全信任」。在设置中重装会先显示包权限及引擎 SHA-256，等待确认后安装。

## 在隔离实例中安装

在 Windows 仓库根目录执行以下命令。换一个没用过的后缀即可创建新的空白隔离实例。

```powershell
pnpm install --frozen-lockfile
uv run --project engines/cs2 --locked python engines/cs2/scripts/prepare_module_check.py local01
$cs2CheckConfig = (Resolve-Path 'dist/cs2-module-check-local01/tauri.json').Path
pnpm --filter desktop tauri dev --config $cs2CheckConfig
```

开发命令构建官方 `.wbpkg` 并启动桌面版。窗口标题应包含「CS2 验收」和后缀，应用标识为 `com.royce.workbench.cs2-check-local01`，测试数据在 `dist/cs2-module-check-local01/app/`。侧栏会出现「CS2 高光」。可以单独用 `pnpm cs2:package` 生成 `apps/desktop/src-tauri/bundled/cs2.wbpkg`。CS2 界面包 `0.1.11` 的版本由 `workbenches/cs2/manifest.json` 指定，随包的录制引擎继续使用 `0.1.10`。

## 向导界面

使用新的隔离后缀，以合成文件测试导入和压缩包选择。录制、空间不足和结果页面使用模拟引擎响应验收。

1. 从「选择文件」导入合成占位文件，核对文件名和解析状态。导入含多份占位 Demo 的 ZIP 时，检查条目选择和文件大小。现有接口未提供单独 `.dem` 的大小，页面会标为「大小未提供」。
2. 确认初始只有「导入」可用，解析成功后进入「选择」。切换玩家、内容类型和筛选，检查勾选及逐段 X 光标记，随后来回切换步骤，确认当前 Demo 的选择和录制选项保留。清空选择时，「下一步」应禁用。
3. 在「录制」点击「开始录制」。空间不足时应看到所需和可用空间，可直接跳到设置的「输出」分组。空间充足时继续录制，步骤和设置入口在录制中锁定。取消后检查已发布成品和未完成原因仍可查看。
4. 在「结果」检查单段与失败分组。「再录一次」返回选择并保留选项，「换个 Demo」清空本次 Demo。
5. 录制环境未就绪时，点击顶部提示进入设置中的「录制环境」。检查返回按钮和 Esc，确认在准星输入中有未保存内容时 Esc 留在设置，保存后页面只显示「已设置」。
6. 分别切换浅色和深色，在 900×600 的视口确认各步底部操作栏可见、页面没有横向滚动。选择页通过片段列表自身滚动查看更多片段。

## 手工核对

1. 打开 CS2 工作台的「设置 → 录制环境」，核对工具探测及路径确认提示。取消确认后，候选路径不能用于录制，可通过系统对话框重新选择。返回导入步骤，选择用作夹具的无效 `.dem`，核对解析失败提示。
2. 在隔离数据目录外分别创建合成 `.dem`、成品目录和工作目录，在三个位置放置可辨识的合成文件。记录已选的路径和选项后，从托盘退出并重新启动同一隔离实例，检查设置仍在。
3. 在「设置 → 模块管理」卸载 CS2，核对确认框列出将删除的引擎、缓存、日志与设置，以及会保留的 `.dem` 和用户目录。确认后检查应用私有模块目录 `app/modules/com.royce.workbench.cs2/` 已删除，步骤 2 的合成文件仍在。再次启动时仍保持卸载。
4. 点击「安装官方 CS2 模块」，核对确认框的「完全信任」提示和引擎摘要。确认后，CS2 入口恢复，并显示初始设置。撤销「启动和管理本地引擎」或「通过文件选择框取得路径授权」后，相关调用应得到 `PERMISSION_DENIED` 提示。
5. 合成测试已覆盖编号选择、空间不足、录制互斥、取消和保留已发布成品。工作目录沿用录制引擎的 ASCII 路径要求。如果成品目录带中文，仍可保存视频，请另选一个英文工作目录。

主程序强制退出时，Windows Job 负责结束录制和编码。独立的配置恢复看护进程通过管道检测引擎退出，继续处理相应的 `gameinfo.gi` 恢复记录。

## Demo 拖放与输出命名

在隔离目录中创建占位文件。以下命令对应上面的 `local01` 配置。

```powershell
$fixtures = 'dist/cs2-module-check-local01/fixtures'
New-Item -ItemType Directory -Force -Path $fixtures | Out-Null
Set-Content -LiteralPath "$fixtures/g123-synthetic.dem" -Value 'synthetic fixture'
Set-Content -LiteralPath "$fixtures/synthetic.dem.zst" -Value 'synthetic fixture'
```

1. 在「CS2 高光」页面从文件资源管理器拖入 `g123-synthetic.dem`。导入页应显示文件名。「设置 → 输出」应显示自动识别的 `5E` 和来自修改时间的「文件时间」。修改平台和时间，界面应显示所填的值。占位文件不含录像内容，点「解析 Demo」应提示解析失败。
2. 在「检查录制环境」或「解析 Demo」仍在进行时拖入占位 `.dem`。Demo 行应立即显示新文件名和「等待当前步骤完成后读取」。当前步骤结束后会自动读取新文件的信息。录制进行中的拖入应返回 `ENGINE_BUSY`，此项可用合成测试验证。
3. 单独拖入 `.dem.zst` 应提示先解压。两份文件一起拖入应提示一次只能拖入一个 Demo。切到其他工作台再拖入一份占位 `.dem`，回到 CS2 时原选择应保持。也可用导入页的「选择文件」走同一条路径验证流程。
4. 批量录制目录的格式为 `平台_YYYY-MM-DD_HHMM`。同名目录会依次追加 `_2`、`_3`。使用合成测试核对目录冲突、取消后的 `batch-results.json`，以及目录内的 `高光合集.mp4`、`受害者合集.mp4` 和两类单段。

## 第一人称与 4:3 拉伸

在隔离实例选一份包含明显转身和击杀的 Demo，再选一位玩家和一个高光。选择仓库外的成品目录以及 ASCII 工作目录。启用「录制受害者视角与合集」，关闭 X 光。先用 `4:3 拉伸` 并在高级选项中启用「保留原始文件」，再用 `16:9` 录制同一高光。

1. 将原 Demo 回放跳到击杀附近，对照 `player-clips/` 中的高光，检查选中玩家的视角连续转动，开枪方向和击杀目标与原回放一致。对照 `victim-clips/` 中的片段，确认它从对应受害者的视角开始，死亡后没有接上另一位玩家的画面。
2. 在两类单段中各选一帧还活着且未开镜的画面，核对准星和左上角小地图。目标准星数据存在时，对照 CS2 中同一玩家的观战准星。关闭 X 光时，墙后没有透视轮廓。
3. 用 `ffprobe` 检查 4:3 录制保留的原始 TGA 为 `1440×1080`，16:9 原始 TGA 为 `1920×1080`。两份 MP4 都应为 `1920×1080`、`60 fps`、`SAR 1:1`。比较同一时刻的圆形 HUD 元素，4:3 MP4 中应横向拉宽。可用 `ffprobe -v error -select_streams v:0 -show_entries stream=width,height,sample_aspect_ratio,r_frame_rate <文件>` 查看参数。
4. 复核播放器里的两个合集与相应单段一致。保留的原始帧和成品可在复核后从所选测试目录删除。PR 里只记录验证结论，不附 Demo、玩家标识或成品。

## iframe 安全边界

在上述隔离开发窗口打开 CS2 模块。在 WebView2 开发者工具的 **Console** 中，从执行上下文下拉列表选择 `wbpkg.localhost` 的 CS2 iframe。检查 `window.top !== window` 为 `true`、`window.origin` 为 `"null"`，并检查读取 `parent.document` 抛出 `SecurityError`。当前 Windows WebView2 可能会注入 `window.__TAURI_INTERNALS__` 和 `window.ipc`，所以应当验证只读调用能否到达宿主。

```javascript
await Promise.race([
  Promise.resolve()
    .then(() => window.__TAURI_INTERNALS__?.invoke("plugin:app|version"))
    .then(
      (version) => (version ? "收到宿主版本" : "无 IPC 接口"),
      () => "宿主拒绝",
    ),
  new Promise((resolve) => setTimeout(() => resolve("未收到 IPC 回应"), 2_000)),
]);
```

iframe 中的检查应返回「未收到 IPC 回应」「宿主拒绝」或「无 IPC 接口」。切换回顶层主窗口，运行 `await window.__TAURI_INTERNALS__.invoke("plugin:app|version")`，应返回实际应用版本。切换回 CS2 iframe，执行 `await fetch("http://ipc.localhost/")`，请求应被 CSP 拦截。最后通过 CS2 界面的按钮触发系统文件选择框，核对 SDK 消息桥和宿主授权可正常工作。自动化用例覆盖模块入口的 CSP、iframe 的沙盒标记、消息来源和实时权限验证。
