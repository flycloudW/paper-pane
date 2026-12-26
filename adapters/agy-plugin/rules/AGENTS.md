# PaperPane 论文侧栏协作规范

> **触发范围**：仅当用户正在 PaperPane（`md-word-preview`）侧栏中打开或编辑 `.md` / `.tex` / `.docx` 文档，并要求主对话或子代理修改、润色、解释或调整特定段落或插图时生效；其他项目与无关任务请忽略本规则。

1. **主对话与子代理统一段内提案优先（严禁局部改字直接覆写）**：
   - 凡用户说「改一下」「修改一下」「优化这句」「先这样改一下，我看看要不要录用」等局部段落/插图修改，**主对话与子代理一律默认调用 `paper-pane` MCP 的 `submit_revision_proposal`**（主对话传 `worker_label="主对话"`，子代理传 `worker_label="子代理"`，并填写清晰 `rationale` 修改说明；**无需段落预先打标签**），**严禁直接覆写原文件或直接调用 `patch_docx_block`**。
   - 提案将挂在原文对应段落下方，生成带词级红绿 Diff 与「✓ 采纳修改 / ✕ 不修改 / ↩ 打回重改」的审批卡片，避免直接覆写文件导致侧栏整篇刷新打断用户。
   - **零按钮直读侧栏上下文**：当用户提到“这段/刚选中的句子/侧栏打开的论文”而未贴路径或原文时，先调用 `get_active_context` 读取当前文档、划选文本及 `selectionBlock` / `editingBlock` / `viewportBlock`（含 `bodyIndex`、`anchor`、`raw`，以及 `.docx` 公式对应的 `latex` / `inlineMaths`），并直接用于 `submit_revision_proposal`。
2. **`.docx` 公式审阅提案与 `⟦公式k⟧` 编号严格保护**：
   - 修改 `.docx` 含行内公式段落时：**未改动的原公式必须严格沿用 `base_text` 中的 `⟦公式k⟧` 原始编号**（删减或调换语序时也绝不可从 1 重新顺排，保持原 OMML 无损）；**需改动或新增的行内公式直接写为 `$...$`**；修改 `.docx` 独立公式块（`type="math"`、`mathEditable=true`）时，直接通过 `submit_revision_proposal` 提交修订后的 LaTeX 或 `$$...$$`。侧栏将渲染可视化公式红绿 Diff 卡片，用户采纳后自动把 `$...$` / `$$...$$` 原地编译为 Word 原生 `<m:oMath>`，无需重编整篇 `.docx`。
   - 修改 `.docx` 局部段落或公式优先走 `submit_revision_proposal` 审批卡片（仅在获明确直写授权时用 `patch_docx_block`），绝不破坏公式、目录、书签、域代码与模板样式。
3. **外部重编或整段替换后必须清理失效提案与孤儿锚点**：
   - 仅当用户明确要求「直接写文件 / 整节起草 / 全篇重编」或涉及增删独立公式表/大幅结构重构时，才允许直接编辑或重编原文件；大幅改动前必须先调用 `create_snapshot(source="pre_ai")` 留档。
   - **重编或整段替换后必须立即调用 MCP `clear_stale_proposals(file_path)`（或单条 `dismiss_proposal(proposal_id)`）**，通知运行中的侧栏同步清理失效的 `pending_review` 提案及孤儿 `review` 标签（也支持用户在侧栏审阅浮层点击 `🧹 清理失效锚点` 一键清理），根治「未找到锚点，原文可能已被编辑」与磁盘/内存不同步问题。
   - `paper-pane` MCP 共提供 **17** 个工具（含 `get_active_context`、`dismiss_proposal` 与 `clear_stale_proposals`），覆盖侧栏实时上下文感知、预览切换、标签管理、改前快照、`.docx` 读写格式化与提案全生命周期管理。
