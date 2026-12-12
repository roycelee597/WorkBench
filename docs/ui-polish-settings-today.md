# 界面打磨 · 设置、今天与核心工作台

## 设置导航

设置页在 React 组件内维护当前页面。首页显示外观、日程与提醒、启动与快捷键及更多设置。主题、日程默认提前提醒和开机自启可在首页直接修改。全局快捷键、AI 助手和模块管理进入各自的子页。模块列表中的已安装模块可进入第三级详情。模块管理入口只在支持模块运行时的桌面环境显示。

子页在标题处显示当前路径。返回按钮和 Esc 都可回到上一级。打开对话框或下拉框时，Esc 先交给当前控件。快捷键输入有未保存的改动，或密钥输入框有内容且获得焦点时，Esc 不离开表单。返回首页时恢复打开子页前的滚动位置和触发控件焦点，返回模块列表时恢复列表滚动位置。AI 工作台标题栏的「设置」可直接进入 AI 助手设置子页。

已安装模块的列表行展示图标、版本和安装状态。详情页列出权限及其状态，并提供撤销权限和卸载两项操作，两项操作都需要确认。模块管理可选择本地包或安装内置的官方包。

模块详情页暂不提供启用或停用。宿主缺少单个模块的启停接口，需要先在 Rust 模块运行时增加对应命令及状态处理，留待后续实现。

## 工作台界面

- 综合工作台的今天、备忘录、日程、提醒事项共用标题栏中的分段页签。方向键可切换页签，Tab 键可进入内容和当前页的操作区。
- 今天页在标题区显示日期、星期、日程和提醒数量。日程列表展示时间、时长和颜色，提醒用文字标明逾期或今日到期，置顶备忘录保留标题、摘要和最近更新时间。点击对应条目可打开业务页面，勾选完成会刷新提醒列表和摘要。
- 备忘录的搜索、筛选和新建操作，日程的日期导航、视图和新建操作，以及提醒事项的分组和新建操作与各页标题对齐。
- AI 助手无密钥时展示设置入口，已配置但没有对话时展示开始对话的空状态。回收站及其分类为空时继续展示对应操作和状态。

## 调整后的设计变量

以下为本轮变动的 CSS 变量，全部色值和尺寸见[主界面设计规范](ui-foundation.md)。

| 变量                | 浅色改动                                                        | 深色改动                                                    |
| ------------------- | --------------------------------------------------------------- | ----------------------------------------------------------- |
| `background`        | `#f6f8fc` → `#f5f6f8`                                           | `#101827` → `#121722`                                       |
| `card`              | `#ffffff`                                                       | `#182234` → `#191f2c`                                       |
| `muted`             | `#edf1f7` → `#eceff3`                                           | `#263249` → `#232c3d`                                       |
| `sidebar`           | `#f0f3f8` → `#eef1f5`                                           | `#131d2d` → `#151b27`                                       |
| `border`            | `#d3dbe7` → `#dfe4eb`                                           | `#3a485f` → `#344052`                                       |
| `divider`           | `#e1e7f0` → `#e2e6ec`                                           | `#303e54` → `#2e3849`                                       |
| `input`             | `#7b899d` → `#78869a`                                           | `#7687a1` → `#7787a1`                                       |
| `foreground`        | `#172033` → `#161d2b`                                           | `#e7eef9` → `#ecf1fa`                                       |
| `muted-foreground`  | `#46546b` → `#49576d`                                           | `#b8c5d9` → `#bac6da`                                       |
| `subtle-foreground` | `#58677d` → `#5b687a`                                           | `#9aaac1` → `#9eacc1`                                       |
| `elevation-sm`      | `0 1px 3px rgb(23 32 51 / 9%)` → `0 1px 3px rgb(23 32 51 / 6%)` | `0 1px 3px rgb(0 0 0 / 16%)` → `0 1px 3px rgb(0 0 0 / 12%)` |

对比度的最小值按[设计变量测试](../apps/desktop/tests/design-tokens.test.ts)所测组合计算。表面包括 `background`、`card`、`muted`、`sidebar`、`primary-subtle`，对比度四舍五入至两位小数。

| 用途                   | AA 要求 | 浅色最低                                     | 深色最低                                        |
| ---------------------- | ------- | -------------------------------------------- | ----------------------------------------------- |
| 表面上的正文和状态文字 | 4.5:1   | 4.91:1，`subtle-foreground` / `muted`        | 5.46:1，`subtle-foreground` / `primary-subtle`  |
| 主要按钮文字           | 4.5:1   | 6.06:1，`primary-foreground` / `primary`     | 6.53:1，`primary-foreground` / `primary-active` |
| 语义色对相应提示背景   | 4.5:1   | 5.98:1，`destructive` / `destructive-subtle` | 7.56:1，`destructive` / `destructive-subtle`    |
| 输入框边界             | 3:1     | 3.21:1，`input` / `muted`                    | 3.45:1，`input` / `primary-subtle`              |
| 键盘焦点轮廓           | 3:1     | 5.24:1，`ring` / `muted`                     | 5.97:1，`ring` / `primary-subtle`               |

## 手动验证

按照[隔离实例的启动步骤](ui-foundation.md#手动验证)运行开发版，使用演示日程、提醒和备忘录，AI 验证使用无凭据界面。窗口宽高指内容尺寸。启用测试的全局快捷键时，选择与日常使用不同的组合。页面变化见[改造前后截图](screenshots/ui-polish-settings-today/README.md)。

1. 打开设置首页，切换浅色、深色和跟随系统，修改默认提前提醒。用 Tab、方向键和空格操作主题、下拉框及开关。检查操作后立即反馈，返回首页时当前值可见。
2. 进入全局快捷键和 AI 助手子页，核对路径和返回按钮。测试 Esc 返回、快捷键草稿保护，以及返回首页的焦点和滚动恢复。再从 AI 工作台进入 AI 设置，检查直接导航。
3. 进入模块管理，打开一个已安装的测试模块。核对图标、版本、安装状态、权限及返回列表。验证撤销或卸载对话框能取消。只有要验收实际操作时，才在隔离实例里对测试包确认。
4. 在空的今天页检查三个区块和可执行的引导入口。用当天的合成日程、普通提醒、逾期提醒及置顶备忘录检查有数据状态，勾选提醒并核对标题摘要的数量变化。点击日程、提醒、备忘录条目，确认能打开相应内容。
5. 用键盘方向键切换综合工作台页签。验证备忘录搜索及新建、日程切换视图及新建、提醒分组及新建仍能从各页操作。检查回收站标题和空状态，以及 AI 无凭据时的「去设置」入口。
6. 通过托盘退出隔离实例，把配置中的 `width` 和 `height` 改为 900 和 600，再运行。用展开和收起侧栏分别浏览设置首页、子页和工作台。确认设置首页的 AI 摘要保持单行，标题操作能换行，内容无横向溢出，各列表仍可纵向滚动。

## 改动文件

| 范围                 | 文件                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tokens 与公共样式    | `apps/desktop/src/styles.css`                                                                                                                                                                                                                                            |
| 公共组件             | `packages/ui/src/EmptyState.tsx`、`ListRow.tsx`（含 `SettingsRow`）、`SegmentedControl.tsx`、`PageHeader.tsx`、`index.ts`                                                                                                                                                |
| 设置及宿主入口       | `apps/desktop/src/shell/AppShell.tsx`、`apps/desktop/src/runtime/ModuleManager.tsx`；`workbenches/general/src/components/SettingsPage.tsx`、`workbenches/general/src/settings.css`、`workbenches/general/src/index.ts`                                                   |
| 综合工作台及标题操作 | `workbenches/general/src/GeneralWorkbench.tsx`；`workbenches/general/src/components/` 下的 `WorkspacePageActions.tsx`、`TodayPage.tsx`、`MemosPage.tsx`、`MemoEditor.tsx`、`CalendarPage.tsx`、`RemindersPage.tsx`、`TrashPage.tsx`；`workbenches/general/src/today.css` |
| AI 助手及设置        | `workbenches/ai/src/` 下的 `AiWorkbench.tsx`、`AiSettings.tsx`、`AiLimitsSettings.tsx`、`AiShortcutSettings.tsx`                                                                                                                                                         |
| 测试                 | `apps/desktop/tests/` 下的 `ai-create-preview.test.tsx`、`ai-settings.test.tsx`、`app-shell.test.tsx`、`module-manager.test.tsx`、`settings-page.test.tsx`；`packages/ui/tests/workspace-components.test.tsx`、`workbenches/general/tests/today-page.test.tsx`           |
| 文档与截图           | `docs/ui-foundation.md`、`docs/ui-polish-settings-today.md`、`packages/ui/README.md`、`docs/screenshots/ui-polish-settings-today/`                                                                                                                                       |
