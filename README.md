# PaperPane

> 原名 `md-word-preview` · 底层包名、插件 ID、MCP 配置与 `~/.md-word-preview` 共享目录 100% 向后兼容  
> *Formerly `md-word-preview` — 100% backward-compatible package IDs, MCP setup, and `~/.md-word-preview` data dir*

**语言 / Language**: [简体中文](#简体中文) · [English](#english) · **最新版本 / Latest**: `v2.4.0`

[![Release](https://img.shields.io/github/v/release/flycloudW/paper-pane?color=2563eb)](https://github.com/flycloudW/paper-pane/releases)
[![CI](https://github.com/flycloudW/paper-pane/actions/workflows/ci.yml/badge.svg)](https://github.com/flycloudW/paper-pane/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node.js >= 18.17](https://img.shields.io/badge/Node.js-%3E%3D18.17-339933.svg)](https://nodejs.org/)
[![Cross-Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue.svg)](#跨平台依赖说明)

> **跨平台、多 ADE 通用的本地 Markdown / LaTeX（`.tex`）/ Word（`.docx`）论文实时编辑与 AI 审阅侧栏**（`v2.4.0` · 1 个共享核心 + 3 个薄壳 + 17 项零依赖标准 MCP）
>
> **Cross-platform, multi-ADE live paper editor & AI review sidebar for Markdown, LaTeX (`.tex`), and Word (`.docx`)** (`v2.4.0` · 1 shared core + 3 thin adapters + 17-tool zero-dep stdio MCP)

### 效果预览 / Preview

<p align="center">
  <img src="./docs/screenshots/01-antigravity-ai-review-sidebar.png" alt="Antigravity AI chat alongside PaperPane Modern Studio dark sidebar with inline diff proposal and progress bookmark" width="100%" />
  <br />
  <sub><b>Antigravity AI 对话 + PaperPane Modern Studio 深色侧栏</b>：主对话与子代理统一在原文下方浮出合并单卡红绿 Diff 提案，配合 <code>📍 改到这里</code> 进度书签与顶部书签跳转胶囊<br /><b>Antigravity AI + PaperPane Modern Studio Dark Sidebar</b>: Unified single-card inline red-green diff proposals from main chat or subagents, paired with <code>📍 改到这里</code> progress bookmarks and top jump pill</sub>
</p>

<p align="center">
  <img src="./docs/screenshots/02-vscode-sidebar-docx-format-lock.png" alt="VS Code sidebar editing native Word docx with format lock, semantic roles, and offline Cambria Math OMML preview" width="100%" />
  <br />
  <sub><b>VS Code 侧栏 + 原生 Word（<code>.docx</code>）OOXML 手术刀直改</b>：一键 <code>锁定规范</code> 与语义角色选择，原生 OMML 离线 Cambria Math 实时预览并支持跨段无损复制粘贴公式<br /><b>VS Code Sidebar + Surgical OOXML Word (<code>.docx</code>) Editing</b>: One-click format lock, semantic role picker, live offline Cambria Math OMML preview, and lossless cross-paragraph equation copy/paste</sub>
</p>

<p align="center">
  <img src="./docs/screenshots/03-vscode-sidebar-md-math-tags.png" alt="VS Code split view editing clean Markdown alongside A4 paper preview with Cambria Math equations, three-line tables, and out-of-band tags" width="100%" />
  <br />
  <sub><b>VS Code 左右分屏写 Markdown</b>：左侧源码零污染，右侧仿 Word A4 纸面、Cambria Math 多行公式、三线表与外挂插图/段落待改标签<br /><b>VS Code Side-by-Side Markdown Writing</b>: Clean untouched source on the left; Word-style A4 paper, Cambria Math multi-line equations, three-line tables, and out-of-band figure/paragraph revision tags on the right</sub>
</p>

<p align="center">
  <img src="./docs/screenshots/04-history-partial-revert-and-models.png" alt="Scrollable history time machine with per-block partial revert, manual cleanup, and dynamic subagent model picker" width="100%" />
  <br />
  <sub><b>纯滚动历史时光机 + 动态子代理模型选择器</b>：支持单块点击 <code>↩ 仅还原这一处</code>、手动删除与保留上限管理，实时拉取宿主可用模型并支持自定义模型 ID<br /><b>Scrollable History Time Machine + Dynamic Subagent Model Picker</b>: Per-hunk <code>↩ 仅还原这一处</code> partial revert, manual deletion, retention caps, live host model discovery, and custom model IDs</sub>
</p>

<p align="center">
  <img src="./docs/screenshots/05-vscode-sidebar-latex.png" alt="Native LaTeX tex lossless sidebar editing and zero-compile-wait Cambria Math equation preview" width="100%" />
  <br />
  <sub><b>原生 LaTeX（<code>.tex</code>）无损编辑与秒级预览</b>：零编译等待直出 <code>equation / align / cases</code> 自动编号公式、摘要、三线表与无扩展名 <code>\includegraphics</code>，支持 XeLaTeX/pdfLaTeX 真 PDF 或 Pandoc 一键导出 <code>.docx</code><br /><b>Native LaTeX (<code>.tex</code>) Lossless Sidebar Editing</b>: Zero-compile-wait Cambria Math preview for <code>equation/align/cases</code>, abstract, booktabs tables &amp; extensionless figures, with XeLaTeX/pdfLaTeX PDF or Pandoc <code>.docx</code> export</sub>
</p>

---

## 简体中文

支持 **VS Code、Cursor、Windsurf、Trae、OpenAI Codex、Antigravity、Alma 与独立伴侣窗**，一套本地服务 + 同一份共享数据，在所有 IDE / Agent 中无缝并行编辑论文。

### 核心特性（`v2.4.0`）
- **全新 Modern Studio 极简双主题 UI & 交互式引导**：采用清冷瓷白 / 深空黑曜中性基调配单主色靛蓝，两层顶栏无缝收口、带框即开启的 Word 风格开关、去重合并的单卡段内审阅提案，彻底隔离宿主深色模式 CSS 变量冲突；首次启动自带交互式新手引导，点击顶栏 `?` 可随时重开。
- **所见即所得纸面直改 + 行内公式芯片**：双击正文或标题直接在排版字面上插光标编辑（`wysiwyg-block.js`），点击行内公式弹出迷你 LaTeX 编辑浮层，`.docx` 原生 `⟦公式k⟧` 以受保护芯片呈现并支持无损跨段粘贴，同时支持随时一键切「源码」兜底。
- **多页 A4 视觉分页纸面 + 视口块锚点防偏移**：按预设页边距将论文切分为独立 A4 纸张卡片，自动带页眉、`- k -` 页脚页码与图表/表题防拆页，右下角支持一键切换 `A4分页 / 连续`；AI 推提案、自己改完提交及刷新页面均基于视口块锚点像素级锁定原阅读位置。
- **预览区无损复制原公式 & Word 跨段原生公式粘贴**：在 `.md` / `.tex` / `.docx` 纸面预览中划选公式（或文字与公式混合选区）按 `Ctrl+C`，或点击独立公式右上角 `📋 复制公式`，即可直接复制原始 LaTeX 源码（`$...$` / `\(...\)` / `$$...$$` / `\begin{equation}`），粘贴回编辑区不丢格式；`.docx` 进一步支持将任意段落的原生 `<m:oMath>` 跨段无损粘贴到其他段落并实时预览。
- **单文档「📍 改到这里」进度书签 & 双边缘极简导航**：摒弃冗余定稿标签（采纳 AI 提案后自动清理原待改标签，始终保持纸面干净）；支持给任意段落一键标记 `📍 改到这里` 并写一句下次继续的备忘，下次打开在底部状态胶囊（紧邻待改汇总）一键 `📍 上次改到...` 跳回；左侧提供极简目录刻度条 + 面包屑搜索，右侧提供极简审阅刻度条 + `1/N ↑↓` 步进跳转，不额外弹出占屏侧栏面板。
- **主对话 & 1-to-1 子代理统一渲染态段内提案 + 原地微调 + 键盘巡检**：无论是主对话改稿还是 1-to-1 并发子代理改稿，均通过 `submit_revision_proposal` 在原文下方浮出**渲染态红绿 Diff**（带公式与格式实时排版，支持 `渲染对比 | 改后预览 | 源码` 三态切换），标注条同样支持公式渲染；除 `✓ 采纳修改 / 不修改 / 打回重改 / 主对话细聊` 外，支持点击 **`微调`** 原地改几个字并看实时渲染预览后直接采纳，配合 **`Alt+J/K`**（或刻度条展开时 `J/K`）高效键盘批量审阅；顶栏与右边缘支持实时拉取宿主可用模型或自定义模型 ID。
- **一键「论文格式体检」& 可视三线表编辑 + 快捷格式栏 + 三视图滚动同步**：顶栏 `···` 菜单内置纯前端零延迟**「论文格式体检」**，一键排查图表/公式编号跳号重复倒序、正文未引用孤立图表、中英文标点混用与括号不配对、标题跳级、超长段落及失效审阅锚点，支持一键跳转定位与非破坏性打待改标签；双击 `.md`/`.docx` 表格进入**可视三线表格子编辑**（支持 `Tab` 切格、Markdown 表格增删行列、源码切换与实时预览），块编辑自带按格式自适应的快捷工具栏（`Ctrl+B/I`、行内代码/公式/上下标，自动保护标题前缀与 `.docx` `⟦公式k⟧` 占位符）；在「纸面 / 源码 / 真分页」间切换自动保持并按比例同步当前阅读位置。
- **原生 Word（`.docx`）手术刀直改 + 期刊 LaTeX / Word 模板导入**：直接原地改写 `.docx` 标题/正文/列表/三线表（`docx_bridge.py`），100% 保留页眉页脚、自动目录（`<w:sdt>`）、分节符、书签与原生 OMML 公式；提供 `锁定规范` + `全篇排版` + 语义角色选择器 + 软保护段双击确认解锁；支持导入官方 `.docx` 模板或期刊 LaTeX 模板（`.tex/.cls/.zip`），并配有双虚线拖放分区（编辑区 vs 格式模板区）、文件夹拖入与空白处 `Ctrl+V` 粘贴路径打开。
- **原生 Markdown（`.md`）与 LaTeX（`.tex`）双格式 + 离线高精度公式**：`.tex` 走独立无损行级解析器（`tex-parser.js`），零编译等待直出 `equation/align/gather` 自动编号公式、`booktabs` 三线表、摘要与无扩展名 `\includegraphics`，内置离线 `Temml 0.14.1`（`Cambria Math`）+ `KaTeX 0.16.22` 自动兜底；支持 `XeLaTeX/pdfLaTeX`（强制 `-no-shell-escape`）真 PDF 预览、Microsoft Word / LibreOffice 真分页渲染与 `Pandoc` 一键导出 `.docx`。
- **纯滚动历史时光机 + 按块局部回退 + 空间配额管理**：AI 或外部修改前自动拍快照备份至 `~/.md-word-preview/history/`，并发编辑自动触发 `baseHash` 409 校验与整行锚定三方合并，主对话与外部更新实时同步历史徽章；在「与当前文件对比」中支持对任意差异块点击 `↩ 仅还原这一处`（不波及同文档其他手改段落），并支持单条手动删除、一键清理旧版及自定义保留条数与空间上限。
- **原生打包开箱即用**：Antigravity 插件已原生内置 `mcp_config.json`（自动配置 `NODE_USE_ENV_PROXY=0`）、`sidecars/word-preview/mcp` 与 `rules/AGENTS.md`（段内提案优先协作规范），一行同步或解压 Release zip 即可同时拥有侧栏 UI + 17 项 MCP 工具（含 `get_active_context` 实时划选上下文同步与 `dismiss_proposal` / `clear_stale_proposals` 失效锚点联动清理）+ 协作规则；外挂插图/段落标签独立存储于 `~/.md-word-preview/`（跨进程文件锁），绝不污染论文源码。

### 架构总览
```text
paper-pane/ (package: md-word-preview)
├── core/                      # 唯一共享本地服务与前端（零外部 npm 依赖）
│   ├── server.mjs             # --port 0/3789 · --file · --data-dir · SSE /api/events
│   ├── lib/                   # bridge · env · figure-tags · block-tags · bookmarks · proposals · history · agent-models · runtime-registry
│   ├── engine/                # docx_bridge.py (OOXML 手术刀) · latex_template.py · render_word.py · format_builder.py
│   └── public/                # 所见即所得块编辑 (wysiwyg-block.js) · 多页 A4 视觉分页与可视表格编辑 · 双边缘极简刻度条 · 渲染态段内审阅与微调 · 论文格式体检 · 按块回退时光机 · 交互式引导 · 离线 Temml/KaTeX
├── mcp/
│   ├── server.mjs             # 零依赖标准 stdio MCP（17 项核心工具 + 不断线热重载 + Codex MCP Apps UI 资源与原生入口）
│   └── codex-app-shell.mjs    # OpenAI MCP Extensions / MCP Apps 宿主壳（.docx/.md/.tex 文件接管、ui/message 派发与选区上下文桥接）
├── adapters/
│   ├── vscode-ext/            # 1 个 .vsix 通吃 VS Code / Cursor / Windsurf / Trae
│   ├── cli-app/               # 零 Electron 系统 Edge/Chrome --app 无边框伴侣窗
│   ├── codex-plugin/          # OpenAI Codex Desktop 原生 MCP App 插件包 + 本地市场一键安装脚本（sync-to-codex.mjs）
│   ├── codex-skill/           # Codex 内置浏览器侧栏兼容技能（旧版/CLI 回退）
│   ├── alma-skill/            # Alma 原生 Skill-first + 内置 Browser 侧栏联动技能
│   ├── alma-plugin/           # Alma 官方插件市场包（零依赖纯 ESM、10 项工具、MIT）
│   └── agy-plugin/            # Antigravity 原生右侧栏插件（内置 mcp_config.json + rules/AGENTS.md + 同步脚本）
└── tests/                     # 跨三平台复合测试套件 + 无头浏览器 CDP 端到端回归
```

### 跨平台依赖说明
- **纸面编辑模式（公式、分页、自动保存、进度书签、插图/段落标签、MCP 联动）**：仅需 **Node.js ≥ 18.17**（零 Python / Office 依赖，三平台开箱即用；从源码打包 `.vsix` 需 Python `zipfile`）。
- **真文档分页预览 / `.docx` 导出（可选）**：Python 3.10+（`lxml`、`pymupdf`）+ `Pandoc`，以及 Windows 本机 Microsoft Word 或 macOS / Linux `LibreOffice`。

### 快速上手（按软件选对应薄壳）

0. **最省事：复制下面这段话，让你的 AI 一键自动配置（推荐）**
   直接发给您正在用的 AI Agent（Codex / Antigravity / Alma / Cursor / Windsurf / Trae），它会自动克隆、自检并按您当前的软件装好侧栏与 MCP：
   ```text
   请帮我把 https://github.com/flycloudW/paper-pane 克隆到本地合适目录，并根据我当前使用的 IDE / Agent 自动完成一站式配置：
   1. 检查 Node.js (>=18.17) 并运行 `npm run test:composite` 验证环境正常；
   2. 若我用 VS Code / Cursor / Windsurf / Trae：运行 `npm run build:vsix` 并安装生成的 `dist/md-word-preview-2.4.0.vsix`；
   3. 若我用 OpenAI Codex：优先运行 `node adapters/codex-plugin/sync-to-codex.mjs --apply` 一行安装原生 Codex Desktop MCP App 插件（原生接管 `.docx/.md/.tex` 文件打开、直发对话/新开对话派单、划词选区上下文同步与本机模型目录）；若仅用旧版内置浏览器侧栏，再回退注册 `mcp/server.mjs`（`MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW=1`）+ `adapters/codex-skill/SKILL.md`；
   4. 若我用 Antigravity：运行 `node adapters/agy-plugin/sync-to-agy.mjs --apply` 一行安装原生右侧栏插件（已自动打包内置 MCP 服务、mcp_config.json 与 rules/AGENTS.md，无需手动额外配 MCP）；
   5. 若我用 Alma：在 Alma Settings → MCP 注册 `mcp/server.mjs`（命令 `node`，环境变量 `MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW=1`），并将 `adapters/alma-skill/SKILL.md` 复制到项目的 `.alma/skills/md-word-preview/SKILL.md`，用右侧内置 Browser 侧栏打开预览；
   6. 全部配好后给我验证结果，并告诉我怎么打开第一个 `.md` / `.tex` / `.docx` 文件。
   ```

1. **VS Code / Cursor / Windsurf / Trae（单文件 `.vsix`）**：
   直接从 [GitHub Releases](https://github.com/flycloudW/paper-pane/releases) 下载 `md-word-preview-2.4.0.vsix` 安装，或本地一行构建：
   ```bash
   npm run build:vsix
   code --install-extension dist/md-word-preview-2.4.0.vsix
   # 或在 Cursor / Windsurf / Trae 扩展面板选择 "Install from VSIX..."
   ```
   安装后在活动栏打开 **PaperPane 论文侧栏** 并拖入右侧 **Secondary Side Bar（辅助侧栏）** 常驻，支持自动跟随当前 `.md` / `.tex` 文件，也支持右键 `.docx`、拖入文件夹或空白处 `Ctrl+V` 粘贴路径打开。

2. **OpenAI Codex（原生 MCP App 插件 · 推荐，也兼容内置浏览器回退）**：
   - **方式 A（原生 Codex Desktop 插件，支持直接点击 `.docx/.md/.tex` 接管打开 + `ui/message` 一键派单 + 划词选区同步 + Codex 本机模型目录）**：
   ```bash
   node adapters/codex-plugin/sync-to-codex.mjs --apply
   ```
   运行后重启 Codex Desktop，点击任意 `.docx` / `.md` / `.tex` 文件（或左侧边栏 **PaperPane** 图标）即可直接原生打开，首次权限提示选 **Always allow**。
   - **方式 B（内置 `@browser` 侧栏手动配置回退）**：在 `~/.codex/config.toml` 注册 MCP（`MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW = "1"`）：
   ```toml
   [mcp_servers.md-word-preview]
   type = "stdio"
   command = "node"
   args = ["<path-to-repo>/mcp/server.mjs"]
   cwd = "<path-to-repo>"

   [mcp_servers.md-word-preview.env]
   MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW = "1"
   ```
   - 可选：将 `adapters/codex-skill/SKILL.md` 复制到 `~/.codex/skills/md-word-preview/SKILL.md`。
   - 或在 Codex 内置终端跑 `node core/server.mjs --port 3789`，再于 Codex 右侧内置浏览器打开 `http://127.0.0.1:3789`。

3. **Antigravity（原生右侧栏插件，内置 MCP + 协作规则开箱即用）**：
   - 解压 Release 中的 `md-word-preview-agy-plugin.zip` 到 `~/.gemini/config/plugins/`，或在仓库中运行：
   ```bash
   node adapters/agy-plugin/sync-to-agy.mjs --apply
   ```
   - 插件包已原生内置 `sidecars/word-preview/mcp`、`mcp_config.json`（自动配置 `NODE_USE_ENV_PROXY=0`）与 `rules/AGENTS.md`（段内提案优先协作规范），同步或解压后即可直接拥有侧栏 UI + 17 项 MCP 工具 + 协作规则。

4. **Alma（官方工具插件 / Skill-first + 右侧内置 Browser 侧栏）**：
   - **方式 A（Alma 插件包）**：将 `adapters/alma-plugin/`（除 `registry-entry.json` 外）复制到 Alma 全局插件目录 `~/.config/alma/plugins/paper-pane`（Windows/macOS/Linux 统一为该路径），在插件设置里填好 `paperPane.repoPath`（或保持本地 PaperPane 服务运行），重启或刷新插件后即获 10 项原生工具；
   - **方式 B（MCP + Skill）**：在 Alma **Settings → MCP** 添加 stdio 服务（`node` + `mcp/server.mjs`，`MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW=1`），并将 `adapters/alma-skill/SKILL.md` 复制到 `.alma/skills/md-word-preview/SKILL.md`；
   - 对话中调用 `paperpane_open` / `open_in_preview` 后在 Alma 右侧 `Artifacts → Browser` 侧栏打开本地地址，即可原生无损直改 `.docx` / `.tex` / `.md` 与段内红绿 Diff 审阅。

5. **独立无边框伴侣窗（任意终端）**：
   ```bash
   node adapters/cli-app/index.mjs path/to/chapter.md
   ```

### 常用环境变量与本地测试
- `MD_WORD_PREVIEW_DATA_DIR`：共享数据目录（默认 `~/.md-word-preview`）
- `MD_WORD_PREVIEW_PYTHON` / `MD_WORD_PREVIEW_RENDER_BACKEND`（`auto`/`word`/`libreoffice`） / `MD_WORD_PREVIEW_SOFFICE` / `MD_WORD_PREVIEW_TEX_ENGINE`（`auto`/`xelatex`/`pdflatex`/`pandoc`）
- 测试命令：`npm run test:check` · `npm run build:vsix` · `npm run test:composite` · `python tests/e2e_cdp.py`

### 开源许可
采用 **[MIT License](./LICENSE)** 开源，欢迎自由使用、修改、二次分发与商用。第三方离线公式库声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## English

A local-first **Markdown (`.md`), LaTeX (`.tex`), and Word (`.docx`)** live paper editor & AI review sidebar for **VS Code, Cursor, Windsurf, Trae, OpenAI Codex, Antigravity, Alma, and standalone terminals** — powered by one shared local server and one shared data directory (`~/.md-word-preview`).

### Key Features (`v2.4.0`)
- **Modern Studio Dual-Theme UI & Interactive Onboarding**: Crisp porcelain-light and deep-obsidian-dark neutral palettes anchored by a single indigo accent, seamless two-tier header, Word-style bordered active toggles, deduplicated single-card inline review proposals, full isolation from host IDE dark-mode CSS variable conflicts, and an interactive first-run onboarding tour (re-openable anytime via `?` in the header).
- **WYSIWYG Direct Paper Editing & Inline Formula Chips**: Double-click any paragraph or heading to edit directly on the rendered typography (`wysiwyg-block.js`); click inline equations to open a live mini LaTeX editor popover; `.docx` native `⟦公式k⟧` equations stay protected as chips with lossless cross-paragraph paste, plus one-click fallback to `源码` (Source) mode anytime.
- **Multi-Page Visual A4 Pagination & Viewport Block Anchor Lock**: Paginates papers by preset margins into standalone A4 sheet cards with headers, `- k -` page-number footers, and figure/table-caption keep-together rules, with a bottom-right `A4分页 / 连续` one-click toggle; locks your reading position to the pixel across AI proposal pushes, local edits, and reloads via viewport block anchoring.
- **Lossless Preview Formula Copy & Cross-Paragraph `.docx` OMML Paste**: Select any equation (or mixed text + equation range) in `.md` / `.tex` / `.docx` paper preview and press `Ctrl+C`, or click `📋 复制公式` on display equations, to copy the exact raw LaTeX source (`$...$` / `\(...\)` / `$$...$$` / `\begin{equation}`). In `.docx`, copy native `<m:oMath>` equations from any paragraph and paste them losslessly across paragraphs with live Cambria Math preview.
- **Single-Doc `📍 改到这里` Progress Bookmark & Dual Minimalist Edge Rails**: Retires redundant finalized tags (accepting an AI proposal automatically clears its pending tag to keep the paper uncluttered). Pin a single `📍 改到这里` progress bookmark with a note for next time on any paragraph, then jump straight back via the bottom status pill (`📍 上次改到...`, alongside pending tags) next session. Minimalist left outline rail (with breadcrumb search) and right review rail (with `1/N ↑↓` stepping) keep navigation effortless without popping out space-hogging drawers.
- **Unified Rendered Inline Proposals + Tweak-Before-Accept + Keyboard Review**: Whether edits come from main chat or parallel 1-to-1 subagents, `submit_revision_proposal` stages a **rendered red-green diff** directly under the target block with live Cambria Math & `.docx` native MathML (`渲染对比 | 改后预览 | 源码` modes; tag banners render math too). Click **`微调`** to fine-tune an AI proposal inline with live rendered preview before accepting, and step rapidly across proposals with **`Alt+J/K`** (or `J/K` when the review rail is open); live-fetch available host models (`agentapi`, `vscode.lm`, Codex config) or add a custom model ID right from the header.
- **One-Click Paper Format Checker, Visual Table Editor, Format Toolbar & Scroll Sync**: Open **论文格式体检** (`format-checker.js`) from the `···` menu for instant, zero-latency academic linting (caption/equation numbering gaps/duplicates/reversals, uncited figures/tables, CJK/English punctuation & unmatched brackets, heading jumps, overly long paragraphs, and stale review anchors) with one-click jump and non-destructive tagging. Double-click `.md` or `.docx` tables for an interactive three-line grid editor (`Tab` navigation, live preview, pipe-source toggle), format paragraphs with an adaptive inline toolbar (`Ctrl+B/I`, code/math/sup/sub with `.docx` `⟦公式k⟧` protection), and switch between Paper, Source, and Real Preview while preserving reading scroll position.
- **Surgical OOXML Word (`.docx`) Editing & Template Import**: Edit `.docx` headings, paragraphs, lists, and tables in-place (`core/engine/docx_bridge.py`) while 100% preserving headers, footers, TOC (`<w:sdt>`), section breaks, bookmarks, and native OMML equations. Includes format lock, one-click full-document formatting, semantic role picker, double-click unlock for soft-protected blocks, dual-zone dashed drag-and-drop (Edit vs. Format Template), folder drag-in, blank-area `Ctrl+V` path open, and direct `.docx` / journal LaTeX (`.tex`/`.cls`/`.zip`) template import.
- **Scrollable History Time Machine with Per-Hunk Partial Revert & Retention Quota**: Auto-snapshots before external/AI edits, performs 409 conflict-safe line-anchored three-way merges, and live-syncs the history badge on external updates. Revert any individual diff hunk with one click (`↩ 仅还原这一处`) without touching other manual edits, delete single entries, prune old snapshots, and configure count/size retention caps.
- **Out-of-the-Box Bundled Packaging & 17-Tool MCP**: The Antigravity plugin ships with embedded `sidecars/word-preview/mcp`, `mcp_config.json` (preconfigured with `NODE_USE_ENV_PROXY=0`), and `rules/AGENTS.md` (inline-proposal-first workflow) — one sync or zip extract gives you the sidebar UI, all 17 stdio MCP tools (including `get_active_context` live selection/block sync plus `dismiss_proposal` and `clear_stale_proposals` for stale-anchor & orphan-tag sync), and collaboration rules immediately.

### Requirements
- **Paper Edit Mode (offline Temml `Cambria Math` + KaTeX fallback, visual A4 pagination, auto-save, bookmarks, figure & paragraph tags, MCP)**: **Node.js ≥ 18.17** only (zero npm runtime deps, zero Python/Office needed; building `.vsix` from source uses Python `zipfile`).
- **Real Document Preview / `.docx` Export (optional)**: Python 3.10+ (`lxml`, `pymupdf`) + `Pandoc`, plus Microsoft Word (Windows) or `LibreOffice` (macOS / Linux); `XeLaTeX`/`pdfLaTeX` for native `.tex` PDF rendering.

### Quick Start

0. **Easiest Way: One-Prompt Setup by Your AI Agent (Recommended)**
   Paste this prompt into your AI Agent (Codex / Antigravity / Alma / Cursor / Windsurf / Trae) to clone, verify, and install the right adapter + MCP automatically:
   ```text
   Clone https://github.com/flycloudW/paper-pane to a clean local folder and configure it automatically for my current IDE / Agent:
   1. Verify Node.js (>=18.17) and run `npm run test:composite` to confirm the environment works;
   2. If I'm using VS Code / Cursor / Windsurf / Trae: run `npm run build:vsix` and install the generated `dist/md-word-preview-2.4.0.vsix`;
   3. If I'm using OpenAI Codex: prefer running `node adapters/codex-plugin/sync-to-codex.mjs --apply` to install the native Codex Desktop MCP App plugin (native `.docx/.md/.tex` file viewer, `ui/message` dispatch, live selection context sync, and local Codex model catalog); or fall back to registering `mcp/server.mjs` (`MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW=1`) + `adapters/codex-skill/SKILL.md` for the built-in browser sidebar;
   4. If I'm using Antigravity: run `node adapters/agy-plugin/sync-to-agy.mjs --apply` to install the native side-pane plugin (includes bundled MCP server, mcp_config.json, and rules/AGENTS.md out of the box);
   5. If I'm using Alma: register `mcp/server.mjs` in Alma Settings → MCP (`node`, with `MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW=1`), copy `adapters/alma-skill/SKILL.md` to `.alma/skills/md-word-preview/SKILL.md`, and open the preview URL inside Alma's built-in Browser side pane;
   6. Verify the setup and tell me how to open my first `.md` / `.tex` / `.docx` file.
   ```

1. **VS Code / Cursor / Windsurf / Trae (`.vsix`)**:
   Download prebuilt `md-word-preview-2.4.0.vsix` from [GitHub Releases](https://github.com/flycloudW/paper-pane/releases), or build locally:
   ```bash
   npm run build:vsix
   code --install-extension dist/md-word-preview-2.4.0.vsix
   ```
   Open **PaperPane 论文侧栏** in the Activity Bar and drag it into the **Secondary Side Bar** (auto-follows active `.md` / `.tex` files; right-click `.docx`, drag folders in, or paste a file path with `Ctrl+V` on blank areas).
2. **OpenAI Codex (Native MCP App Plugin — Recommended, plus In-App Browser Fallback)**:
   Run `node adapters/codex-plugin/sync-to-codex.mjs --apply` and restart Codex Desktop to natively open `.docx` / `.md` / `.tex` files with PaperPane, dispatch revisions directly via `ui/message` (active thread / new thread / composer draft), sync live paper selections via `ui/update-model-context`, and use your local Codex model catalog + trusted project roots. (Legacy In-App Browser fallback: register `mcp/server.mjs` with `MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW = "1"` + `adapters/codex-skill/SKILL.md`.)
3. **Antigravity (Native Side-Pane Plugin with Bundled MCP & Rules)**:
   Unzip `md-word-preview-agy-plugin.zip` into `~/.gemini/config/plugins/` or run `node adapters/agy-plugin/sync-to-agy.mjs --apply`. The bundle natively ships `sidecars/word-preview/mcp`, `mcp_config.json` (`NODE_USE_ENV_PROXY=0`), and `rules/AGENTS.md`, enabling the sidebar UI, 17 MCP tools, and inline-proposal workflow out of the box.
4. **Alma (Marketplace Tool Plugin or MCP + Skill + Built-in Browser Side Pane)**: Copy `adapters/alma-plugin/` into Alma's global plugins folder (`~/.config/alma/plugins/paper-pane` across Windows, macOS, and Linux) for 10 zero-dep native tools (with auto-discovery via `runtime.json` and on-demand local server start), or register `mcp/server.mjs` (`MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW = "1"`) + `adapters/alma-skill/SKILL.md` and open PaperPane inside Alma's `Artifacts → Browser` side pane.
5. **Standalone Frameless Companion**: `node adapters/cli-app/index.mjs path/to/chapter.md`

### Testing & Environment
- Env vars: `MD_WORD_PREVIEW_DATA_DIR`, `MD_WORD_PREVIEW_PYTHON`, `MD_WORD_PREVIEW_RENDER_BACKEND` (`auto`/`word`/`libreoffice`), `MD_WORD_PREVIEW_SOFFICE`, `MD_WORD_PREVIEW_TEX_ENGINE` (`auto`/`xelatex`/`pdflatex`/`pandoc`).
- Tests: `npm run test:check` · `npm run build:vsix` · `npm run test:composite` · `python tests/e2e_cdp.py`.

### License
Licensed under the **[MIT License](./LICENSE)**. Free for personal, academic, and commercial use. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for bundled offline Temml & KaTeX notices.
