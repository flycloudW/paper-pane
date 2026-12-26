---
name: paper-pane
description: Open Word (.docx), Markdown (.md), and LaTeX (.tex) papers natively inside Codex Desktop using the PaperPane MCP App plugin, edit with format locking, dispatch 1-to-1 subagents, and stage non-destructive in-place Diff proposals via MCP.
---

# PaperPane 原生 Codex 工作台与段内提案审阅 (`paper-pane`)

PaperPane 已通过 Codex MCP Extensions（`io.modelcontextprotocol/ui` + `openai/mcp-extensions`）原生接入 Codex Desktop，可直接作为 `.docx` / `.md` / `.tex` 的原生文件视图、线程侧栏工作台与全局论文工作台运行，无需手动打开 `@browser` 浏览器链接。

## 原生入口（优先使用）
1. **文件入口（File Entrypoint）**：用户在 Codex 对话/文件树点击任意 `.docx` / `.md` / `.tex` 时，可直接选择用 **PaperPane** 打开（工具 `paperpane_open_file`，Codex 自动通过 `_meta["openai/resource"]["path"]` 透传本地绝对路径）。
2. **线程侧栏 / 全局工作台**：可通过 `paperpane_thread_editor(file_path?)` 在当前线程唤起 PaperPane 侧栏，或通过左侧边栏 **PaperPane** 图标（`paperpane_workspace`）打开全局论文工作台。
3. **无 UI 宿主回退**：仅在纯 CLI 或未启用 MCP Apps UI 时，再使用 `open_in_preview(file_path)`。

## 主对话与子代理统一段内提案（严禁局部改字直接覆写）
当用户在 PaperPane 中查看或编辑 `.md` / `.tex` / `.docx` 并提出「改一下」「优化这句」「先这样改一下看看」等局部修改请求（或通过 PaperPane 一键派单按钮经 `ui/message` 发送指令）时：
1. **一律默认走段内提案**：主对话与子代理统一调用 `submit_revision_proposal`（主对话传 `worker_label="主对话"`，子代理传 `worker_label="子代理"`，并填写清晰的 `rationale` 修改说明），**严禁直接覆写原文件或直接调用 `patch_docx_block`**。若用户仅提及“我刚选的这段 / 侧栏正在看的段落”而未粘贴原文，先调用 `get_active_context` 读取当前打开路径、划选文本及精确块元数据（`bodyIndex`/`anchor`/`raw` 及 `.docx` 公式 `latex`/`inlineMaths`）。
2. **无需预先打标签**：`.md` / `.tex` 原样传入 `base_text` + `proposed_text` 自动计算 `anchor`；`.docx` 配合 `read_docx_blocks` 传入 `body_index` + `base_text` + `proposed_text`；插图传入 `rel_src` + 临时候选路径 `proposed_image_path`（勿覆盖原图）。
3. **`.docx` 公式审阅提案与 `⟦公式k⟧` 编号严格保护**：修改含行内公式的 Word 段落时，**未改动的原公式必须严格保留 `base_text` 中每个 `⟦公式k⟧` 的原始编号**（删减或调换语序时也绝不从 1 重新顺排）；**改动或新增的行内公式直接写为 `$...$`**；独立公式块（`type="math"`）直接提交修订后的 LaTeX / `$$...$$`，采纳后自动原地编译为 Word 原生 `<m:oMath>`，无需重编 `.docx`。
4. **1-to-1 并行子代理审阅**：遇到多处标注或批量派单时，调用 `list_revision_queue(file_path?)` 获取全部工单（`B1...` / `F1...`）与上一轮打回意见，为每张工单并发派发独立子代理，全部通过 `submit_revision_proposal` 暂存提案，由用户在 PaperPane 内原地点击「✓ 采纳修改 / ✕ 不修改 / ↩ 打回重改」原子落盘。
5. **外部重编/直写后的快照与锚点清理**：仅当用户明确要求「直接写文件 / 整节起草 / 全篇重编」时才允许直接写盘；写盘前必须调用 `create_snapshot(file_path, source="pre_ai")`，完成后立即调用 `clear_stale_proposals(file_path)`（或 `dismiss_proposal(proposal_id)`）同步清理运行中侧栏的失效提案与孤儿锚点。
