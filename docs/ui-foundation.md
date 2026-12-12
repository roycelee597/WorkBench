# WorkBench 主界面设计规范

桌面主框架、综合工作台和 AI 工作台共用 [`styles.css`](../apps/desktop/src/styles.css) 的 CSS 变量。Tailwind v4 的 `@theme inline` 把颜色、字号、圆角和阴影映射为工具类。手写 CSS 可以直接引用相同变量，例如 `var(--card)`。浮层使用 `--z-*` 对应的层级。共享 React 组件从 `@workbench/ui` 导入，见[组件用法](../packages/ui/README.md)。

主题支持跟随系统、浅色和深色三种选项。设置首页通过带图标的选项切换主题，窗口实时应用对应的色板。模块页面的标题和加载反馈由宿主渲染，模块 iframe 使用自己的样式。

## 颜色

表内名称是 CSS 变量名去掉前缀 `--` 后的名称。正文和说明文字在所使用的表面上需要达到 WCAG AA 的 4.5:1。主要按钮使用 `primary-foreground` 配合三种交互背景，选中导航使用 `primary` 配合 `primary-subtle`。状态文字和图标使用对应的语义色。

| 变量                 | 用途               | 浅色                    | 深色                    |
| -------------------- | ------------------ | ----------------------- | ----------------------- |
| `background`         | 页面背景           | `#f5f6f8`               | `#121722`               |
| `card`               | 卡片及弹窗表面     | `#ffffff`               | `#191f2c`               |
| `muted`              | 次级表面           | `#eceff3`               | `#232c3d`               |
| `sidebar`            | 侧栏表面           | `#eef1f5`               | `#151b27`               |
| `border`             | 容器边框           | `#dfe4eb`               | `#344052`               |
| `divider`            | 分隔线             | `#e2e6ec`               | `#2e3849`               |
| `input`              | 输入控件边框       | `#78869a`               | `#7787a1`               |
| `foreground`         | 主文字             | `#161d2b`               | `#ecf1fa`               |
| `muted-foreground`   | 次文字             | `#49576d`               | `#bac6da`               |
| `subtle-foreground`  | 弱文字和占位       | `#5b687a`               | `#9eacc1`               |
| `primary`            | 主要操作和选中文字 | `#2159d6`               | `#8bb3ff`               |
| `primary-hover`      | 主要操作悬停       | `#1d4ec4`               | `#a7c7ff`               |
| `primary-active`     | 主要操作按下       | `#193fa5`               | `#729cef`               |
| `primary-foreground` | 主要按钮文字       | `#ffffff`               | `#101827`               |
| `primary-subtle`     | 选中背景           | `#e8efff`               | `#203357`               |
| `accent`             | 强调背景别名       | `var(--primary-subtle)` | `var(--primary-subtle)` |
| `selected-border`    | 选中项边框         | `#9db7f1`               | `#4268a7`               |
| `ring`               | 键盘焦点轮廓       | `#2459d6`               | `#8bb3ff`               |
| `success`            | 成功前景           | `#176240`               | `#91e1af`               |
| `success-subtle`     | 成功背景           | `#e7f6ed`               | `#18372a`               |
| `warning`            | 警告前景           | `#854900`               | `#ffd085`               |
| `warning-subtle`     | 警告背景           | `#fff3d9`               | `#423119`               |
| `destructive`        | 错误和危险操作前景 | `#ad2436`               | `#ffacb6`               |
| `destructive-subtle` | 错误和危险操作背景 | `#fdecef`               | `#452532`               |
| `overlay`            | 遮罩               | `rgb(11 20 37 / 45%)`   | `rgb(5 9 17 / 65%)`     |

## 尺寸与分层

| 规则          | 取值                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| 根字号 / 正文 | 16px / 14px                                                                                                           |
| 间距          | `--space-1` / `-2` / `-3` / `-4` / `-5` / `-6` / `-8` / `-10` / `-12` 对应 4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48px |
| 字号          | `--type-12` / `-13` / `-14` / `-16` / `-20` / `-24` 对应 12 / 13 / 14 / 16 / 20 / 24px                                |
| 字重          | `--weight-normal` 400、`--weight-medium` 500、`--weight-semibold` 600                                                 |
| 圆角          | `--corner-sm` 6px、`--corner-md` 10px、`--corner-lg` 14px、`--corner-full` 9999px                                     |
| 层级          | `--z-base` 0、`--z-sticky` 10、`--z-dropdown` 20、`--z-overlay` 30、`--z-modal` 40、`--z-toast` 50                    |
| 公共交互目标  | 至少 32×32px。按钮 `sm` 高 32px，默认高 36px，`icon` 为 36×36px                                                       |
| 侧栏          | 展开 224px，收起 64px，导航项至少 36px 高                                                                             |
| 页面标题      | 基础高度 56px，标题字号 24px，副标题、面包屑或换行操作项可撑高                                                        |
| 键盘焦点      | 2px 焦点轮廓，外移 2px                                                                                                |
| 设置分组      | 内容间距 20px，同组设置行以细分隔线区分                                                                               |

| 阴影             | 浅色                              | 深色                          |
| ---------------- | --------------------------------- | ----------------------------- |
| `--elevation-sm` | `0 1px 3px rgb(23 32 51 / 6%)`    | `0 1px 3px rgb(0 0 0 / 12%)`  |
| `--elevation-md` | `0 4px 16px rgb(23 32 51 / 13%)`  | `0 4px 12px rgb(0 0 0 / 20%)` |
| `--elevation-lg` | `0 12px 32px rgb(23 32 51 / 18%)` | `0 8px 24px rgb(0 0 0 / 25%)` |

## 手动验证

在仓库根目录用 PowerShell 创建一次性配置。配置指定独立的应用标识和数据目录。界面只录入示例数据，例如备忘录「界面验收清单」和不带提前提醒的日程「设计评审」。AI 页用无凭据状态即可。复测可复用该隔离目录来验证持久化。

```powershell
$uiReview = Join-Path (Get-Location) 'dist/ui-foundation-review'
$uiReviewData = (New-Item -ItemType Directory -Path (Join-Path $uiReview 'app') -Force).FullName
@{
  identifier = 'com.royce.workbench.ui-foundation-review'
  app = @{
    appDirectoriesOverride = $uiReviewData
    windows = @(@{
      label = 'main'
      title = 'WorkBench 界面验收'
      width = 1200
      height = 800
      minWidth = 900
      minHeight = 600
    })
  }
} | ConvertTo-Json -Depth 8 |
  Set-Content -LiteralPath (Join-Path $uiReview 'tauri.json') -Encoding utf8
pnpm --filter desktop tauri dev --config ../../dist/ui-foundation-review/tauri.json
```

1. 展开侧栏，从上方切换综合工作台、AI 和已安装模块。确认设置和回收站在底部。收起后依次用鼠标悬停和 Tab 聚焦导航，确认图标提示和选中样式。通过托盘退出后用相同命令重启，检查收起状态是否恢复。
2. 打开设置，在首页验证主题、日程默认提前提醒和开机自启控件。依次进入全局快捷键、AI 助手及模块管理，确认返回按钮和 Esc 能返回上一级。模块管理中点开模块行，核对名称、版本、状态和权限操作。详见[本轮界面验收](ui-polish-settings-today.md)。
3. 切换浅色、深色、跟随系统。分别打开今天、备忘录、日程、提醒事项、回收站和 AI。检查标题和操作区的位置，以及输入框、表单控件、空状态和键盘焦点的可读性。
4. 从托盘退出，将隔离配置中的 `width` 和 `height` 改为 900 和 600，再启动。检查展开与收起侧栏时内容区都能使用，设置页可纵向滚动，弹窗内部滚动时关闭按钮仍可操作。
5. 打开示例模块，观察加载占位是否退出。失败和超时可用 `pnpm exec vitest run apps/desktop/tests/module-loader.test.tsx` 复现，核对错误提示、重试重新挂载和沙盒属性。

## 初次引入设计规范时的改动位置

| 范围         | 文件                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tokens       | `apps/desktop/src/styles.css`；综合工作台的 `TodayPage.tsx`、`CalendarPage.tsx` 引用主题配色                                                                                                                                                                                                                                                             |
| UI 组件      | `packages/ui/src/` 的 `Badge`、`Button`、`Card`（含 `Section`）、`Dialog`、`IconButton`、`Input`、`PageHeader`、`Select`、`Skeleton`、`Spinner`、`Switch`、`Tabs`、`Textarea`、`Tooltip`，以及 `control-styles.ts`、`popup-layer.ts`、`index.ts`、`utils.ts`。依赖和类型配置在 `packages/ui/package.json`、`packages/ui/tsconfig.json`、`pnpm-lock.yaml` |
| 侧栏         | `apps/desktop/src/shell/` 下的 `AppShell.tsx`、`Sidebar.tsx`、`sidebar-preference.ts`                                                                                                                                                                                                                                                                    |
| 页面标题     | `workbenches/general/src/GeneralWorkbench.tsx`、`workbenches/general/src/components/TrashPage.tsx`、`workbenches/ai/src/AiWorkbench.tsx`，以及模块加载器和主框架                                                                                                                                                                                         |
| 设置页       | `workbenches/general/src/components/SettingsPage.tsx`、`workbenches/general/src/settings.css`、`apps/desktop/src/runtime/ModuleManager.tsx`，以及 `workbenches/ai/src/` 下的 `AiSettings.tsx`、`AiHistorySettings.tsx`、`AiLimitsSettings.tsx`、`AiShortcutSettings.tsx`                                                                                 |
| ModuleLoader | `apps/desktop/src/runtime/ModuleLoader.tsx`、`apps/desktop/src-tauri/src/module_runtime/mod.rs`                                                                                                                                                                                                                                                          |
| 测试         | `packages/ui/tests/components.test.tsx`；`apps/desktop/tests/` 下的 `ai-history-store.test.tsx`、`ai-settings.test.tsx`、`app-shell.test.tsx`、`design-tokens.test.ts`、`module-loader.test.tsx`、`module-manager.test.tsx`、`settings-page.test.tsx`；入口加载事件的 Rust 测试与实现同文件                                                              |
| 文档         | `docs/ui-foundation.md`、`packages/ui/README.md`、`docs/screenshots/ui-foundation/`                                                                                                                                                                                                                                                                      |
