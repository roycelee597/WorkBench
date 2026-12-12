# 模块图标和主题色

宿主用同一个 `AppIcon` 渲染侧栏、模块页头和设置列表中的装饰性图标。方块尺寸为 28×28px，圆角 8px。导航的选中标记沿用主框架的蓝色，工具项「设置」和「回收站」使用灰蓝色。图标对读屏隐藏，工作台的文字和收起时的按钮标签提供名称。

图形使用项目已有的 `lucide-react`，宿主直接引用白名单里的组件。名称和格式规则见[插件指南](plugin-guide.md#图标和主题色)。主题色来自 [宿主 CSS](../apps/desktop/src/styles.css) 的 `--app-icon-<accent>-foreground` 和 `--app-icon-<accent>-subtle`。综合工作台使用 `layout-dashboard` 和 `blue`，AI 助手使用 `sparkles` 和 `violet`。

`icon` 用于指定白名单图标名。旧包中合法的相对路径（如 `icon.png` 或 `images/x.svg`）会在安装预检时被忽略，宿主仍安装模块并显示默认图标。旧路径只触发一条开发日志，无需附带相应文件。

## 配色与对比度

每组两项比例依次为图标前景相对图标底色、图标前景相对侧栏底色，按 WCAG 相对亮度公式计算。浅色侧栏是 `#f0f3f8`，深色侧栏是 `#131d2d`。两种组合都达到 3:1 的图形对比度，以下组合也均超过 4.5:1。导航文字仍使用主框架的文字色。

| 名称     | 浅色前景 / 底色       | 浅色对比度  | 深色前景 / 底色       | 深色对比度   |
| -------- | --------------------- | ----------- | --------------------- | ------------ |
| `blue`   | `#214ec3` / `#e4edff` | 6.07 / 6.42 | `#93b8ff` / `#23385c` | 5.88 / 8.49  |
| `violet` | `#6d36bb` / `#f0e9fb` | 6.13 / 6.52 | `#c7a3ff` / `#372850` | 6.39 / 8.15  |
| `green`  | `#186843` / `#e2f5ea` | 5.96 / 6.09 | `#90dfa9` / `#1c392d` | 7.96 / 10.73 |
| `orange` | `#9a4018` / `#faeadd` | 5.73 / 6.05 | `#ffb286` / `#452b24` | 7.37 / 9.64  |
| `red`    | `#af2a3e` / `#fbe8ec` | 5.54 / 5.86 | `#ff9da9` / `#492932` | 6.47 / 8.58  |
| `teal`   | `#17645f` / `#def2ed` | 5.96 / 6.24 | `#7fdbcf` / `#1a373b` | 7.82 / 10.42 |
| `amber`  | `#795000` / `#faefd1` | 6.19 / 6.38 | `#f9ce75` / `#443522` | 7.94 / 11.37 |
| `pink`   | `#a12a67` / `#f9e8f3` | 5.87 / 6.21 | `#f4a7d1` / `#42293c` | 7.00 / 9.10  |
| `slate`  | `#4b5b71` / `#e8edf4` | 5.88 / 6.22 | `#b7c7de` / `#2a374a` | 7.02 / 9.86  |

## 本地验收

1. 用 `pnpm official:package` 构建随附的模块包。检查两份 `.wbpkg` 内的 `manifest.json`，CS2 为 `0.1.10`、`crosshair`、`orange`，金融为 `0.1.1`、`line-chart`、`green`。
2. 按 [主界面设计规范的手动验证步骤](ui-foundation.md#手动验证)配置独立标识和数据目录，使用新建的测试目录运行 `tauri dev`。
3. 在侧栏检查综合、AI、金融、CS2 的方块，收起后悬停或用 Tab 聚焦，确认提示名称和选中标记。依次切换浅色、深色，检查文字和图标。
4. 打开金融或 CS2，核对宿主页头和侧栏的图标一致。在「设置 → 模块管理」检查模块名旁的图标和版本。
5. 要复测旧模块数据保留，在另一个隔离目录先运行上一版开发实例并安装官方旧版模块，再在同一隔离目录启动新版。确认新版保留旧授权以及合成的模块存储。对此另有 Rust 生命周期测试覆盖。
6. 要复测旧图标路径，在合成模块的清单中填 `"icon": "images/x.svg"`，无需附带该文件。在隔离实例安装后，确认侧栏显示默认图标，界面没有图标错误提示。

## 改动文件

| 范围      | 文件                                                                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 清单      | `packages/manifest/src/index.ts`                                                                                                                                                                                                                                                       |
| Rust 校验 | `apps/desktop/src-tauri/src/module_runtime/` 的 `manifest.rs`、`archive.rs`、`state.rs`                                                                                                                                                                                                |
| 图标组件  | `packages/ui/src/` 的 `AppIcon.tsx`、`app-icon-options.ts`、`index.ts`，以及 `packages/ui/package.json`、`pnpm-lock.yaml`                                                                                                                                                              |
| Token     | `apps/desktop/src/styles.css`                                                                                                                                                                                                                                                          |
| 侧栏      | `apps/desktop/src/shell/AppShell.tsx`、`apps/desktop/src/shell/Sidebar.tsx`                                                                                                                                                                                                            |
| 页头      | `apps/desktop/src/runtime/ModuleLoader.tsx`、`packages/ui/src/PageHeader.tsx`                                                                                                                                                                                                          |
| 模块管理  | `apps/desktop/src/runtime/ModuleManager.tsx`                                                                                                                                                                                                                                           |
| 官方模块  | `workbenches/cs2/` 和 `workbenches/finance/` 的 `manifest.json` 和 `package.json`，以及宿主的 `module_runtime/official.rs`                                                                                                                                                             |
| 测试      | `packages/manifest/tests/manifest.test.ts`、`packages/ui/tests/` 下的 `app-icon.test.tsx`、`components.test.tsx`、`apps/desktop/tests/` 下的 `app-shell.test.tsx`、`module-loader.test.tsx`、`module-manager.test.tsx`、`module-accent-contrast.test.ts`，以及与实现同文件的 Rust 测试 |
| 文档      | `docs/plugin-guide.md`、`docs/specs/module-runtime.md`、`docs/module-icon-accent.md`、`packages/manifest/README.md`、`packages/ui/README.md`、`docs/screenshots/module-icon-accent/`                                                                                                   |
