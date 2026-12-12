# @workbench/manifest

用 zod 校验本地模块的 `manifest.json`。从 JSON 解析出未知值后，
调用 `validateManifest(value)` 获取经过校验的 `ModuleManifest`，或使用
`manifestSchema.safeParse(value)` 读取结构化校验结果。

`icon` 和 `accent` 可省略。填写时使用符合 `^[a-z0-9-]{1,32}$` 的名称。旧包符合包内相对路径规则的 `icon` 会被忽略，模块继续安装并显示默认图标。
合法但未知的名称通过清单校验，宿主显示默认值并在开发模式下提示。
可用名称详见[图标和主题色](../../docs/plugin-guide.md#图标和主题色)。

在仓库根目录运行 `pnpm --filter @workbench/manifest typecheck` 可检查本包类型。
