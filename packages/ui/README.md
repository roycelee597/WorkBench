# @workbench/ui

桌面 Shell 和核心工作台的公共 React 组件。导入入口为 `@workbench/ui`。主题由宿主的 `styles.css` 提供，`@theme` 将同一组 CSS 变量映射给 Tailwind CSS。

## Tokens

- 颜色使用 `background`、`card`、`muted`、`border`、`input`、`foreground` 和 `muted-foreground` 等语义名称。主要操作使用 `primary` 及其 hover、active、foreground、subtle 变体。状态使用 `success`、`warning`、`destructive` 和对应的 `*-subtle` 背景。
- 间距基于 4px。HTML 根字号为 16px、正文为 14px。字号 `text-xs`、`text-compact`、`text-sm`、`text-base`、`text-lg`、`text-xl` 对应 12、13、14、16、20、24px。使用 400、500、600 三种字重。
- 圆角 `rounded-sm`、`rounded-md`、`rounded-lg` 分别为 6、10、14px。胶囊和头像用 `rounded-full`。阴影使用 `shadow-sm`、`shadow-md`、`shadow-lg`。
- 组件使用统一的 `ring` 与外侧间距显示键盘焦点，禁用控件保持可辨认，交互目标至少 32px。浮层沿用宿主的 dropdown、overlay、modal、toast 分层。

## 组件

| 用途       | 组件                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 操作       | `Button` 支持 `sm`（32px）、默认（36px）和 `icon`（36px），设置 `loading` 时显示转圈并禁用。`IconButton` 要求提供 `label`。                                        |
| 表单       | `Input`、`Textarea` 支持原生表单属性。`Select` 接受 `options` 和 `value/onValueChange`，`Switch` 接受 `checked/onCheckedChange`。给控件配关联标签或 `aria-label`。 |
| 结构       | `PageHeader` 支持 `title`、`breadcrumb`、`subtitle` 和 `actions`。`Card` 是通用容器，`Section` 带标题、说明和可选操作。                                            |
| 页签与提示 | `Tabs`、`TabsList`、`TabsTrigger`、`TabsContent` 支持键盘导航。`Tooltip` 将提示关联到可聚焦的子控件，`Badge` 显示有文字标签的状态。                                |
| 加载       | `Spinner` 可加 `label` 对读屏提示。`Skeleton` 为装饰占位，由外层状态或 `aria-busy` 描述加载。                                                                      |
| 对话框     | `Dialog` 接受 `size`（sm、md、lg），保留焦点圈定、Esc 关闭和焦点还原。标题关闭按钮始终可见，过高内容在对话框内滚动。                                               |

```tsx
import { Button, Input, PageHeader, Section, Switch } from "@workbench/ui";

<PageHeader title="设置" actions={<Button loading={saving}>保存</Button>} />;
<Section id="startup" title="启动与快捷键">
  <label htmlFor="startup-toggle">开机自启</label>
  <Switch id="startup-toggle" checked={enabled} onCheckedChange={setEnabled} />
  <label htmlFor="shortcut">全局快捷键</label>
  <Input id="shortcut" value={shortcut} onChange={handleShortcutChange} />
</Section>;
```

## 工作台图标

`AppIcon` 使用宿主的 Lucide 图标与 `--app-icon-*` 主题变量。给模块名称旁的图标传入清单中的 `icon` 和 `accent`。缺省值为 `layout-grid` 与 `blue`。图标为装饰元素，按钮或标题仍应提供文本名称。

```tsx
import { AppIcon, PageHeader } from "@workbench/ui";

<PageHeader title="金融指标" titleIcon={<AppIcon icon="line-chart" accent="green" />} />;
```

组件源码参考 [shadcn/ui](https://github.com/shadcn-ui/ui)，交互使用 Radix UI。来源许可证见 [LICENSE.shadcn](LICENSE.shadcn)。在仓库根目录用 `pnpm --filter @workbench/ui typecheck` 检查类型，用 `pnpm exec vitest run packages/ui/tests` 运行组件测试。
