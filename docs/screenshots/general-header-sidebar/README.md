# 综合工作台页头和侧栏验收

24 张页面截图覆盖展开侧栏的四个页面，以及收起侧栏的今天和备忘录。另有浅色、深色两张 0／100／200 ms 拼图。日期、日程、提醒、备忘录和模块入口均使用合成数据。

| 页面               | 1280×800 浅色                              | 1280×800 深色                             | 900×600 浅色                              | 900×600 深色                             |
| ------------------ | ------------------------------------------ | ----------------------------------------- | ----------------------------------------- | ---------------------------------------- |
| 今天               | [查看](1280x800-light-today.jpg)           | [查看](1280x800-dark-today.jpg)           | [查看](900x600-light-today.jpg)           | [查看](900x600-dark-today.jpg)           |
| 备忘录             | [查看](1280x800-light-memos.jpg)           | [查看](1280x800-dark-memos.jpg)           | [查看](900x600-light-memos.jpg)           | [查看](900x600-dark-memos.jpg)           |
| 日程               | [查看](1280x800-light-calendar.jpg)        | [查看](1280x800-dark-calendar.jpg)        | [查看](900x600-light-calendar.jpg)        | [查看](900x600-dark-calendar.jpg)        |
| 提醒事项           | [查看](1280x800-light-reminders.jpg)       | [查看](1280x800-dark-reminders.jpg)       | [查看](900x600-light-reminders.jpg)       | [查看](900x600-dark-reminders.jpg)       |
| 今天（侧栏收起）   | [查看](1280x800-light-today-collapsed.jpg) | [查看](1280x800-dark-today-collapsed.jpg) | [查看](900x600-light-today-collapsed.jpg) | [查看](900x600-dark-today-collapsed.jpg) |
| 备忘录（侧栏收起） | [查看](1280x800-light-memos-collapsed.jpg) | [查看](1280x800-dark-memos-collapsed.jpg) | [查看](900x600-light-memos-collapsed.jpg) | [查看](900x600-dark-memos-collapsed.jpg) |

- [浅色侧栏三帧](900x600-light-sidebar-motion.jpg)
- [深色侧栏三帧](900x600-dark-sidebar-motion.jpg)

## 浏览器位置实测

侧栏展开时，通过键盘依次激活今天、备忘录、日程和提醒事项。以下是工作台视口内 `getBoundingClientRect()` 的 CSS 像素读数，浅色和深色相同。

| 视口     | 今天 x / y / 宽 / 高  | 备忘录 x / y / 宽 / 高 | 日程 x / y / 宽 / 高  | 提醒事项 x / y / 宽 / 高 |
| -------- | --------------------- | ---------------------- | --------------------- | ------------------------ |
| 1280×800 | 939 / 17.5 / 317 / 36 | 939 / 17.5 / 317 / 36  | 939 / 17.5 / 317 / 36 | 939 / 17.5 / 317 / 36    |
| 900×600  | 559 / 17.5 / 317 / 36 | 559 / 17.5 / 317 / 36  | 559 / 17.5 / 317 / 36 | 559 / 17.5 / 317 / 36    |

四页标题栏均为 72 px。备忘录、日程和提醒的工具栏均为 57 px。长标题出现省略号时，页签位置不变。

收起时，0／100／200 ms 的侧栏宽度为 224／114.453125／64 px，主区左边缘始终与侧栏右边缘重合。品牌、导航图标和底部按钮在三个采样点的 x 坐标一致。展开方向也检查了宽度、图标和文字淡变。刷新页面直接恢复已保存的收起宽度，开启减少动态效果后两方向即时切换。

另在 Windows 启动独立标识 `com.royce.workbench.general-layout-check` 的 Tauri 开发实例，使用仓库内临时数据目录 `dist/general-header-sidebar-native/app`。实际 AI 助手、CS2 高光和金融指标各做一次收起、展开，期间保留同一界面节点。两个官方模块的 iframe 地址保持一致，且没有触发新的 `load` 事件。

## 复现

1. 在仓库根目录打开 PowerShell，启动合成数据预览。浏览器使用内存夹具应答 IPC。

   ```powershell
   pnpm --filter desktop exec vite --config tests/general-layout/vite.config.ts --host 127.0.0.1 --port 14874
   ```

2. 在另一个 PowerShell 中运行浏览器检查。脚本使用独立 Chrome 配置，输出截图和 `measurement.json` 到 `dist/general-header-sidebar/browser/`。Chrome 安装在其它位置时，可在当前会话用 `WORKBENCH_CHROME` 指向其可执行文件。

   ```powershell
   node apps/desktop/tests/general-layout/check.mjs
   ```

3. 手动复核时，打开 `http://127.0.0.1:14874/?theme=light`。把 `light` 换成 `dark` 可看深色。在浏览器设备工具中分别设为 1280×800 和 900×600。依次切到四页，检查右上角页签、工具栏顺序和搜索框。在有工具栏的页面，从页签按 Tab，应先进入工具栏，再进入内容区。
4. 点侧栏底部的按钮收起、展开，再收起并刷新。观察图标、底部文字和主区边缘。浏览器开发者工具可模拟 `prefers-reduced-motion: reduce`。脚本还会验证内置 AI 助手保留草稿，两个合成模块的 iframe 在过渡中保留同一个节点和文档。
