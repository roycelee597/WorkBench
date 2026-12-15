# 金融指标布局验收

以下 36 张 JPG 使用合成数据，尺寸为金融模块内容区的视口大小。截图用于核对布局、图表和交互状态。桌面宿主沿用共用模块标题栏。

| 场景                       | 1280×800 浅色                                   | 1280×800 深色                                  | 900×600 浅色                                   | 900×600 深色                                  |
| -------------------------- | ----------------------------------------------- | ---------------------------------------------- | ---------------------------------------------- | --------------------------------------------- |
| 前 5% 成交额占比越线       | [查看](1280x800-light-top5-breach.jpg)          | [查看](1280x800-dark-top5-breach.jpg)          | [查看](900x600-light-top5-breach.jpg)          | [查看](900x600-dark-top5-breach.jpg)          |
| 沪深300 PE 10 年分位       | [查看](1280x800-light-valuation.jpg)            | [查看](1280x800-dark-valuation.jpg)            | [查看](900x600-light-valuation.jpg)            | [查看](900x600-dark-valuation.jpg)            |
| 科创50 PE 10 年分位        | [查看](1280x800-light-valuation-short.jpg)      | [查看](1280x800-dark-valuation-short.jpg)      | [查看](900x600-light-valuation-short.jpg)      | [查看](900x600-dark-valuation-short.jpg)      |
| ⓘ 指标说明浮层             | [查看](1280x800-light-indicator-info.jpg)       | [查看](1280x800-dark-indicator-info.jpg)       | [查看](900x600-light-indicator-info.jpg)       | [查看](900x600-dark-indicator-info.jpg)       |
| 阈值抽屉列表               | [查看](1280x800-light-threshold-drawer.jpg)     | [查看](1280x800-dark-threshold-drawer.jpg)     | [查看](900x600-light-threshold-drawer.jpg)     | [查看](900x600-dark-threshold-drawer.jpg)     |
| 新增阈值表单和数值校验错误 | [查看](1280x800-light-threshold-form-error.jpg) | [查看](1280x800-dark-threshold-form-error.jpg) | [查看](900x600-light-threshold-form-error.jpg) | [查看](900x600-dark-threshold-form-error.jpg) |
| 阈值抽屉空状态             | [查看](1280x800-light-threshold-empty.jpg)      | [查看](1280x800-dark-threshold-empty.jpg)      | [查看](900x600-light-threshold-empty.jpg)      | [查看](900x600-dark-threshold-empty.jpg)      |
| 更新中                     | [查看](1280x800-light-updating.jpg)             | [查看](1280x800-dark-updating.jpg)             | [查看](900x600-light-updating.jpg)             | [查看](900x600-dark-updating.jpg)             |
| 更新失败                   | [查看](1280x800-light-failed.jpg)               | [查看](1280x800-dark-failed.jpg)               | [查看](900x600-light-failed.jpg)               | [查看](900x600-dark-failed.jpg)               |

## 手动复现

1. 在仓库根目录启动合成数据页面。这个页面不需要配置凭据，也不会写入本机数据库。

   ```powershell
   pnpm --filter @workbench/finance exec vite --host 127.0.0.1 --port 14873
   ```

2. 打开 `http://127.0.0.1:14873/tests/preview.html?case=top5-breach&theme=light`。将 `theme` 换成 `dark` 试深色，在浏览器设备工具中将视口设为 `1280×800` 或 `900×600`。确认页顶只有日期和设置入口，数值旁是「↑ 高于 45%」，目录和阈值入口都显示越线标记。
3. 将 `case` 换成 `valuation`，确认沪深300 PE 10 年分位和右侧的四个控件都可见。再换成 `valuation-short`，确认科创50 的数据起始时间留在数值卡。悬停或点击 ⓘ，确认能看到口径和解读。也可按 Tab 聚焦按钮，按 Enter 或空格打开，再按 Esc 或点击外部关闭。
4. 切到 `case=valuation-drawer`，打开「阈值 3 条」。查看同一指数 PE 的 5 年和 10 年阈值，按 Tab 检查焦点留在抽屉内，按 Esc 检查焦点回到按钮。重新打开后点「新增阈值」，留空数值并保存，错误应出现在数值输入框下方。填入数值后保存，再编辑和删除，核对删除有确认步骤。回到 `valuation-short` 可查看空状态。
5. 将 `case` 分别换成 `updating`、`failed`、`partial` 和 `no-token`，查看更新进度和诊断提示。刷新页面会恢复合成数据的初始状态。

## 实测范围

- 两种主题和两种尺寸下检查了顶部控件换行、越线徽标的间隔、说明浮层和抽屉的视口边界。使用真实键鼠事件检查了说明浮层、抽屉的焦点圈定和回归、字段错误位置。
- Windows 桌面开发实例使用独立标识 `com.royce.workbench.finance-layout-check`，数据存入仓库内的临时目录 `dist/finance-layout-native/app`。启动时自动安装金融模块 `0.1.3`，官方打包过程核验金融引擎 `0.1.2`。功能截图和交互都使用上面的合成数据页面。
