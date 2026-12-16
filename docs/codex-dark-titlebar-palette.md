# 深色中性色板

## 深色令牌对照

| 令牌                   | 用途                 | 修改前              | 修改后             |
| ---------------------- | -------------------- | ------------------- | ------------------ |
| `--background`         | 主背景               | `#121722`           | `#181818`          |
| `--sidebar`            | 侧栏                 | `#151b27`           | `#141414`          |
| `--card`               | 卡片、浮层和输入表面 | `#191f2c`           | `#212121`          |
| `--muted`              | 常规悬停             | `#232c3d`           | `#262626`          |
| `--primary-subtle`     | 选中底               | `#203357`           | `#2a2a2a`          |
| `--border`             | 边框                 | `#344052`           | `#2a2a2a`          |
| `--divider`            | 弱分隔线             | `#2e3849`           | `#232323`          |
| `--input`              | 输入边框             | `#7787a1`           | `#747474`          |
| `--selected-border`    | 选中边框             | `#4268a7`           | `#737373`          |
| `--foreground`         | 正文和选中文字       | `#ecf1fa`           | `#ececec`          |
| `--muted-foreground`   | 次要文字             | `#bac6da`           | `#a3a3a3`          |
| `--subtle-foreground`  | 弱文字和占位         | `#9eacc1`           | `#929292`          |
| `--primary-foreground` | 主按钮文字           | `#101827`           | `#141414`          |
| `--overlay`            | 全屏遮罩             | `rgb(5 9 17 / 65%)` | `rgb(0 0 0 / 65%)` |

蓝色主按钮、链接和焦点框沿用 `--primary`、`--ring` 等强调色。模块图标及金融绿、CS2 橙、AI 紫均沿用原配色，状态色沿用原值。侧栏、主页面分段和日历视图以中性底和正文色表示选中。

`#929292` 用于弱文字。参考的 `#737373` 在选中底色上只有 3.03:1，无法用于正文。输入框用较亮的灰色边框保持控件边界可见。

## 主要对比度

下表使用 WCAG 2.2 相对亮度公式，判定时使用未四舍五入的比值。[文本对比度](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) · [非文本对比度](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html)

| 使用场景                   | 前景                              | 背景                       |    实测 | AA 阈值 |
| -------------------------- | --------------------------------- | -------------------------- | ------: | ------: |
| 正文／主背景               | `--foreground`                    | `--background`             | 15.03:1 |   4.5:1 |
| 侧栏文字／侧栏             | `--foreground`                    | `--sidebar`                | 15.59:1 |   4.5:1 |
| 正文／卡片和输入框         | `--foreground`                    | `--card`                   | 13.63:1 |   4.5:1 |
| 侧栏与分段选中文字／选中底 | `--foreground`                    | `--primary-subtle`         | 12.15:1 |   4.5:1 |
| 次要文字／主背景           | `--muted-foreground`              | `--background`             |  7.04:1 |   4.5:1 |
| 次要文字／悬停底           | `--muted-foreground`              | `--muted`                  |  6.00:1 |   4.5:1 |
| 弱文字／卡片               | `--subtle-foreground`             | `--card`                   |  5.17:1 |   4.5:1 |
| 弱文字／选中底             | `--subtle-foreground`             | `--primary-subtle`         |  4.61:1 |   4.5:1 |
| 按钮文字／蓝色主按钮       | `--primary-foreground`            | `--primary`                |  8.76:1 |   4.5:1 |
| 按钮文字／蓝色主按钮悬停   | `--primary-foreground`            | `--primary-hover`          | 10.75:1 |   4.5:1 |
| 按钮文字／蓝色主按钮按下   | `--primary-foreground`            | `--primary-active`         |  6.77:1 |   4.5:1 |
| 输入边框／输入表面         | `--input`                         | `--card`                   |  3.45:1 |   3.0:1 |
| 输入边框／悬停底           | `--input`                         | `--muted`                  |  3.24:1 |   3.0:1 |
| 选中边框／选中底           | `--selected-border`               | `--primary-subtle`         |  3.03:1 |   3.0:1 |
| 聚焦框／主背景             | `--ring`                          | `--background`             |  8.45:1 |   3.0:1 |
| 成功文字／成功底           | `--success`                       | `--success-subtle`         |  8.40:1 |   4.5:1 |
| 警告文字／警告底           | `--warning`                       | `--warning-subtle`         |  8.67:1 |   4.5:1 |
| 错误文字／错误底           | `--destructive`                   | `--destructive-subtle`     |  7.56:1 |   4.5:1 |
| 醒目错误文字／醒目错误底   | `--destructive-strong-foreground` | `--destructive-strong`     |  9.42:1 |   4.5:1 |
| CS2 橙色图标／模块图标底   | `--app-icon-orange-foreground`    | `--app-icon-orange-subtle` |  7.37:1 |   3.0:1 |
| 金融绿色图标／模块图标底   | `--app-icon-green-foreground`     | `--app-icon-green-subtle`  |  7.96:1 |   3.0:1 |
| AI 紫色图标／模块图标底    | `--app-icon-violet-foreground`    | `--app-icon-violet-subtle` |  6.39:1 |   3.0:1 |

关闭窗口按钮悬停时使用白图标和 `#c42b1c`，对比度为 5.66:1。

## 官方模块

金融和 CS2 的模块样式在构建时提取宿主令牌。两份 `.wbpkg` 中的 CSS 都包含新的主背景值，重新打包后，金融模块为 0.1.4，CS2 模块为 0.1.12。随附引擎分别为金融 0.1.2 和 CS2 0.1.10。
