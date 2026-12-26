---
name: md-word-preview
description: Open or work with the local PaperPane side-pane plugin (md-word-preview) for editing Markdown (.md), LaTeX (.tex), and Word (.docx) papers, managing figure/paragraph revision tags, staging non-destructive in-place revision proposals from both the main agent and 1-to-1 subagents, and rendering authentic Word/LibreOffice/XeLaTeX pagination previews.
---

# PaperPane 论文侧栏 (`md-word-preview`)

This plugin provides the Antigravity side-pane UI (`sidecar://md-word-preview/word-preview/`) for **PaperPane**, backed by the shared cross-platform core.

## Opening the side pane
Emit the one-click pill to open or toggle the side pane:

`[PaperPane 论文侧栏](sidecar://md-word-preview/word-preview/)`

## 主对话与子代理统一段内提案审阅（严禁局部改字直接覆写）
当用户在 PaperPane 侧栏查看或编辑 `.md` / `.tex` / `.docx` 文档，并说出「改一下」「修改一下」「优化这句」「先这样改一下，我看看要不要录用」等局部段落/插图修改指令时：
1. **统一默认段内提案（严禁直写覆写）**：**主对话与子代理一律默认调用 MCP `submit_revision_proposal`**（主对话传 `worker_label="主对话"`，子代理传 `worker_label="子代理"`，并填写清晰 `rationale` 修改说明；无 MCP 时调用 `proposal-cli.mjs submit --worker "主对话" ...`），**严禁直接覆写原文件或直接调用 `patch_docx_block`**。
2. **无需预先打标签即可挂接**：修改 `.md` / `.tex` 段落时原样传入 `base_text` 与 `proposed_text` 即可自动计算 `anchor`；修改 `.docx` 段落时配合 `read_docx_blocks` 传入 `body_index`、`base_text` 与 `proposed_text`；修改插图时传入 `rel_src` 与临时路径 `proposed_image_path`（勿覆盖原图）。
3. **`.docx` 公式审阅提案与 `⟦公式k⟧` 编号严格保护**：提交 `.docx` 含行内公式段落提案（或获直写授权改写）时，**未改动的原公式必须严格沿用原段 `base_text` 中每个 `⟦公式k⟧` 的原始编号**（删减或调换语序时也绝不从 1 重新顺排）；**改动或新增的行内公式直接写为 `$...$`**；独立公式块（`type="math"`）直接提交修订后的 LaTeX / `$$...$$`。侧栏渲染可视化公式 Diff 卡片，采纳后自动将 `$...$` / `$$...$$` 原地编译为 Word 原生 `<m:oMath>`，无需重编 `.docx`。
4. **原地审阅零打断**：提交后 PaperPane 直接在目标段落下方挂出「修改说明 + 词级红绿 Diff」（或新旧图对比）卡片，不会触发整篇刷新打断阅读或编辑，由用户点击 `✓ 采纳修改` / `✕ 不修改` / `↩ 打回重改` 决定是否原子落盘。
5. **外部重编/整段替换的例外与失效锚点清理**：仅当用户明确要求「直接写文件 / 整节起草 / 全篇重编」或涉及增删独立公式表/大幅结构重构时，才允许直接编辑或重编原文件；大幅改动前必须先调用 `create_snapshot(file_path, source="pre_ai", note="...")` 留档（`.docx` 优先使用 `patch_docx_block`）。**重编或整段替换后必须立即调用 MCP `clear_stale_proposals(file_path)`（或单条 `dismiss_proposal(proposal_id)`）**，通知运行中的侧栏同步清理失效的 `pending_review` 提案及孤儿 `review` 标签（也支持用户在侧栏审阅浮层点击 `🧹 清理失效锚点` 一键清理），根治「未找到锚点，原文可能已被编辑」与磁盘/内存不同步问题。

## Shared cross-ADE state & MCP
- **Live sidebar context (`get_active_context`)**: Zero-button live context pickup — whenever the user refers to "this paragraph / what I just selected / the paper open in the sidebar" without repeating the file path or pasting text, call `get_active_context` to read the active `filePath`, highlighted `selection`, and exact block metadata (`selectionBlock` / `editingBlock` / `viewportBlock`, including `bodyIndex`, `anchor`, `raw` source, plus `.docx` equation `latex` / `inlineMaths`), then pass them straight to `submit_revision_proposal`.
- State, custom presets (Word/LaTeX/text specs), `figure-tags.json`, `block-tags.json`, `proposals.json` (staged main-agent & 1-to-1 subagent proposals), and the `history/` pre-AI snapshot vault (text + binary `.docx`) are shared under `~/.md-word-preview` (configurable via `MD_WORD_PREVIEW_DATA_DIR`), so Antigravity, OpenAI Codex, VS Code, and Cursor stay automatically in sync without mutating `.md`, `.tex`, or `.docx` files.
- Agents can call all 17 MCP tools (`open_in_preview`, `list_figure_tags`, `update_figure_tag`, `list_block_tags`, `update_block_tag`, `create_snapshot`, `list_history`, `read_docx_blocks`, `patch_docx_block`, `apply_format_spec_to_docx`, `list_revision_queue`, `submit_revision_proposal`, `list_proposals`, `reply_proposal_feedback`, `dismiss_proposal`, `clear_stale_proposals`, `get_active_context`) to read live sidebar selection/reading context, switch chapters, back up files before AI edits (`source="pre_ai"`), stage in-place main-agent or parallel 1-to-1 subagent proposals, clean up stale proposals/orphan anchors, or surgically edit/format `.docx` paragraphs.
