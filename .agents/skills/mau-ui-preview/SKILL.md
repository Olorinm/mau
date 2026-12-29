---
name: mau-ui-preview
description: >-
  Use for visual and interaction changes in Mau, real before-and-after acceptance checks, and previews for the owner.
  Renders the real Mau web console (`web/src`) side-by-side against isolated
  mock API fixture JSON (offline HTML or local server), without touching real data.
---

# Mau UI Preview

用 Mau 完整真实前端（`web/src`）+ 本地 Mock API 假数据，默认产出**一份合并双视图的离线 HTML 交付页**（`mau-preview.html`，顶部一键在「组件总览」与「真实交互」之间切换，深浅色同步），不碰 `~/.config/mau` 真实数据：

1. **视图 1 · 组件总览（默认打开）**：由 `scripts/gallery.mjs` 基于真实对比页用 Playwright 2x Retina 按 DOM 精准裁切每个改动组件（深色 + 浅色两套），带左侧目录、左右并排对照与点图放大。
2. **视图 2 · 真实交互（顶部一键切入，按需懒加载）**：完整真实 Mau 前端「改前 vs 改后」，支持左右并排 / 仅改前 / 仅改后、深浅色同步、改动标注（快捷键 `A`）与完整点击操作。

## 规则

- **每次交付默认给出一份合二为一的双视图 HTML**：先用 `scripts/preview.mjs export` 生成中间真实对比页（可放 `/tmp/`），再运行 `scripts/gallery.mjs`（默认开启合并嵌入，无需 `--separate`）导出最终单文件双视图 HTML 交给用户。
- **组件总览必须 100% 覆盖本次全部 UI 改动（严禁挑着截）**：写 `shots.json` 前必须先核对 `git diff` 涉及的所有前端文件与交互面，把改动到的**每一个组件、弹窗、下拉菜单、设置页、资料页和状态变体**逐一列进 `shots.json`（不能只截主聊天界面而漏掉二级弹窗/设置/资料页/徽章配色）。交付回复中顺带核对并确认改动清单与总览条目一一对应。
- **纯样式/排版对比** → 用 `--variants` 传 CSS。
- **新交互（拖拽/收起/弹窗/状态流转）** → **直接改 `web/src`（不想脏主工作区就开临时 git worktree 传给 `--after`）再导出**；极轻量临时试玩可用 `--after-script <file.js>` 注入 `after` 窗格。**禁止改本 skill 模板或隔着 iframe 贴假控件**。
- **严禁用假聊天壳子或错误底色做孤立验收**：
  - 凡涉及 Mau 聊天区组件（交互卡片、提问卡、按钮、输入框、消息气泡、运行态状态行、底部 Dock 等），**必须放进真实 Mau 前端（`web/src` 的 `.room-workspace` / `.room-message-stream` 完整容器与真实路由）里验收**，直接走本 skill 的 `scripts/preview.mjs` + `scripts/gallery.mjs`。
  - **禁止**自建最小 HTML 或孤立 fixture 页面并把 `body` 设为 `var(--c-bg)` 来截图交差——Mau 真实聊天流背景是 `var(--c-surface)`（暗色比 `--c-bg` 亮一档），用 `--c-bg` 当假底色会凭空造出“假卡片边界”，掩盖卡片底色与聊天背景同色隐身、未挂进底部 `.mau-question-dock`、与消息流内其他元素冲突等真实问题。
  - 涉及卡片/浮层/边框/输入框配色改动时，必须在真实聊天容器（同时覆盖 `.mau-question-dock` 停靠态与 `.room-message-stream` 内联兜底态）下核验**暗色 + 浅色**两套渲染，确认肉眼和像素层面边界均清晰可辨。
- 禁止手画仿制界面，禁止只交静态截图（除非用户明确要求）。
- 全新 UI 元素先看成熟产品（飞书/Slack/Notion/Codex/Gemini）真实截图，再出 2–3 个候选。
- 交付前用 `--shot` 核查截图，确认无 `pageerror` / 控制台报错。

## 本机适配

通用截图、对比页面和断网重放依赖 `~/.agents/skills/ui-diff-preview`。首次运行可用 `node scripts/preview.mjs setup` 准备缓存，再用 `node scripts/preview.mjs doctor` 检查。私有构建逻辑和会话列表在 `adapter.mjs`，Mock、录制器与数据只留在本机。录制结果即使使用 `--anonymize` 仍可能包含身份标识和环境信息，禁止放入公开仓库或对外分享。

保留下面的两步命令。也可以在第一步直接传 `--spec /tmp/shots.json`，一次导出合并文件。若需从旧版中间文件继续采集，先用当前脚本重导出对比页。每次导出都会写入 `<输出路径>.coverage.json`，出现失败时需修复并重新验证。

## 用法（脚本位于本 skill 目录）

```bash
# 1. 先导出真实页面交互对比页（中间产物，可放 /tmp）
node scripts/preview.mjs export \
  --repo . \
  --before HEAD --after /tmp/mau-wt --mode split --theme dark --chat agy \
  --annotate /tmp/annotate.json \
  --out /tmp/mau-compare.html --shot /tmp/mau-preview-check.png

# 2. 自动裁切真实组件并合并「组件总览 + 真实交互」为一份可切换的单文件 HTML（默认交付物）
node scripts/gallery.mjs \
  --repo . \
  --compare /tmp/mau-compare.html \
  --spec /tmp/shots.json \
  --out ./mau-preview.html --shot /tmp/mau-gallery-check.png
# （如明确需要拆成两份独立文件，追加 --separate）

# 3. 启动本地对比服务（改假数据刷新生效；--before 可传旧 web/dist）
node scripts/preview.mjs serve \
  --repo . \
  --before HEAD --after worktree --port 8910

# 4. 只读脱敏录制最新接口 JSON（防协议漂移，token 不落盘）
node scripts/record.mjs --url http://127.0.0.1:8790 --out ./recorded.json --anonymize
```

### `shots.json` 规范（供 `gallery.mjs` 使用）

```json
{
  "title": "Mau · 组件改动总览",
  "beforeLabel": "改前 · HEAD",
  "afterLabel": "改后 · 新方案",
  "sections": [
    {
      "title": "模块名（如：按钮与弹窗）",
      "items": [
        {
          "id": "unique-id",
          "title": "具体组件或局部标题",
          "detail": "一句写清改了什么",
          "actions": [{ "click": ".some-trigger" }],
          "beforeSelector": ".old-el",
          "afterSelector": ".new-el",
          "cleanup": [{ "press": "Escape" }],
          "pad": 12
        }
      ]
    }
  ]
}
```

- `selector`（或分别配 `beforeSelector` / `afterSelector`）：支持单个 CSS 选择器或选择器数组（自动取并集区域）；若某侧无此元素可设为 `null` 并配 `beforeNote` / `afterNote`。
- `actions` / `beforeActions` / `afterActions` / `cleanup`：支持 `click`、`clickOptional`、`clickRoleButton`、`clickText`、`hover`、`openHash`（如 `#/settings/general`）、`scrollSelector`、`press`、`wait`。
- `pad` / `width` / `height`：控制局部裁切留白与尺寸上限；自动对每个条目分别采集 `dark` 和 `light` 两套 2x PNG。

### `preview.mjs` 常用可选参数

- **自定义场景**：复制 [fixtures/showcase.json](./fixtures/showcase.json) 后用 `--fixture` 传入。
- `--mode <after|split|before>`：初始视图模式，默认 `after`；双页对比建议用 `split`。
- `--annotate`（驱动「改动清单」按钮与快捷键 `A`）：JSON 数组 `[{"label":"短标题","detail":"一句写清改了啥","selector":".css-selector","text":"可选文案过滤","color":"#60a5fa","side":"auto","chat":"可选所属会话"}]`。
- `--annotate-open`：打开页面时默认展开「改动清单」虚线框标注。
- `--notes`：兜底纯文本或文件路径。
- `--variants`：JSON `{"label":"方案","options":[{"label":"默认","css":""},...]}`，仅注入「改后」CSS。
- `--after-script`：临时 JS 文件路径，仅注入「改后」窗格。

## 局限

- **协议可能漂移**：仅拦截常用读写路由与 WebSocket；后端改字段时查 `window.__MAU_PREVIEW__.unhandled` 并用 `record.mjs` 重录。
- **写操作仅内存模拟**：发消息、`/new`、建群、点卡片、改记忆刷新即还原，不触发真实模型回复。
- **离线文件较大**：合并双视图单文件约 15–38 MB（交互视图按需懒加载，首屏秒开），勿提交进 Git。
- **窄屏并排会收起侧栏**：组件总览页采集时会自动切到单栏 1440px 保证完整三栏；交互页也可用顶部 `1280` 按钮看完整三栏。
- **不含真实后端外设**：不模拟附件下载、live view、OAuth 跳转。
- **运行环境** 需要 Node 22+、npm 和 Git。构建在临时副本中进行，复用仓库中已安装的前端依赖。跨依赖大版本的 ref 可能需要单独准备构建产物。
