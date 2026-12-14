# 金融指标界面验收截图

截图来自金融模块的合成数据预览。趋势、日期、阈值和更新状态都由 mock 提供。

## 1280 × 800

| 场景                                 | 浅色                                             | 深色                                            |
| ------------------------------------ | ------------------------------------------------ | ----------------------------------------------- |
| 前5%成交额占比（正常）               | [截图](1280x800-light-top5.jpg)                  | [截图](1280x800-dark-top5.jpg)                  |
| 前5%成交额占比（近1年越线）          | [截图](1280x800-light-top5-breach.jpg)           | [截图](1280x800-dark-top5-breach.jpg)           |
| 创60日新高占比                       | [截图](1280x800-light-new-high.jpg)              | [截图](1280x800-dark-new-high.jpg)              |
| 沪深300估值                          | [截图](1280x800-light-valuation.jpg)             | [截图](1280x800-dark-valuation.jpg)             |
| 沪深300选中时，中证500和创业板指越线 | [截图](1280x800-light-valuation-other-index.jpg) | [截图](1280x800-dark-valuation-other-index.jpg) |
| 科创50估值（历史不足）               | [截图](1280x800-light-valuation-short.jpg)       | [截图](1280x800-dark-valuation-short.jpg)       |
| 科创50全部历史（从首个有效分位起）   | [截图](1280x800-light-valuation-star-all.jpg)    | [截图](1280x800-dark-valuation-star-all.jpg)    |
| 估值「更多」展开                     | [截图](1280x800-light-valuation-more.jpg)        | [截图](1280x800-dark-valuation-more.jpg)        |
| 回填估值进度                         | [截图](1280x800-light-updating.jpg)              | [截图](1280x800-dark-updating.jpg)              |
| 部分完成及详情                       | [截图](1280x800-light-partial.jpg)               | [截图](1280x800-dark-partial.jpg)               |
| 更新失败                             | [截图](1280x800-light-failed.jpg)                | [截图](1280x800-dark-failed.jpg)                |
| 无 Tushare token                     | [截图](1280x800-light-no-token.jpg)              | [截图](1280x800-dark-no-token.jpg)              |
| 阈值展开                             | [截图](1280x800-light-thresholds.jpg)            | [截图](1280x800-dark-thresholds.jpg)            |
| 设置子页                             | [截图](1280x800-light-settings.jpg)              | [截图](1280x800-dark-settings.jpg)              |
| 科创50估值说明展开                   | [截图](1280x800-light-description.jpg)           | [截图](1280x800-dark-description.jpg)           |

## 1280 × 1000

| 场景                                        | 浅色                                                | 深色                                               |
| ------------------------------------------- | --------------------------------------------------- | -------------------------------------------------- |
| 切到5年分位后，仍显示10年分位阈值及越线徽章 | [截图](1280x1000-light-valuation-5y-thresholds.jpg) | [截图](1280x1000-dark-valuation-5y-thresholds.jpg) |

## 900 × 600

| 场景           | 浅色                                | 深色                               |
| -------------- | ----------------------------------- | ---------------------------------- |
| 前5%成交额占比 | [截图](900x600-light-top5.jpg)      | [截图](900x600-dark-top5.jpg)      |
| 指数估值       | [截图](900x600-light-valuation.jpg) | [截图](900x600-dark-valuation.jpg) |
| 更新失败       | [截图](900x600-light-failed.jpg)    | [截图](900x600-dark-failed.jpg)    |
| 设置子页       | [截图](900x600-light-settings.jpg)  | [截图](900x600-dark-settings.jpg)  |

## 复审步骤

在仓库根目录运行 `pnpm --filter @workbench/finance exec vite --host 127.0.0.1 --port 14868`。该预览使用合成序列、阈值和更新状态。

1. 打开 `http://127.0.0.1:14868/tests/preview.html?case=valuation-other-index`。保持沪深300选中，展开指数下拉框，确认「中证500」和「创业板指」都有越线文字。目录越线图标的可访问名称为「指数估值：中证500、创业板指 越线」。
2. 将 `case` 改为 `valuation-5y-thresholds`。先展开阈值，再用「更多」切换到 5 年分位或原始值。核对 10 年分位的阈值和徽章仍在，图表只画当前序列的阈值线。
3. 将 `case` 改为 `valuation-star-all`。核对首条有效分位在 2023 年 7 月，折线从横轴左侧起画。加上 `&theme=dark` 可重复核对深色显示。
4. 将 `case` 改为 `top5-breach`，核对仅越线的时间段着色、阈值标签在右侧。将 `case` 改为 `no-token`，核对提示条只提供「去设置」。
5. 将 `case` 改为 `valuation-description`，展开科创50的指标说明，核对历史不足时的计算方式和起始时间提示。将 `case` 改为 `updating`，核对「回填估值 2/3」。

本轮重拍前5%越线、其他指数越线、切换窗口后保留阈值、科创50估值说明和回填估值进度。每个场景各有浅色和深色 JPG。
