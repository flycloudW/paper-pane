---
name: md-word-preview
description: Turn Alma's built-in Browser side pane into PaperPane — a format-locked live editor and inline-diff review workbench for Markdown (.md), LaTeX (.tex), and native Word (.docx) papers via standard stdio MCP.
---

# PaperPane for Alma（内置浏览器侧栏 + MCP 论文工作台）

通过标准 `stdio MCP` 与 Alma 右侧内置 **Browser 侧栏**，把 PaperPane 论文编辑器直接嵌入 Alma：弥补通用文件预览对 `.docx` 只读、丢失原生 OMML 公式、缺少学校格式锁定与段内红绿 Diff 审阅的短板，并与 VS Code / Cursor / Codex / Antigravity 共享 `~/.md-word-preview` 数据目录。

## 1. 在 Alma 右侧内置浏览器侧栏直接打开论文
1. 优先调用插件工具 `paperpane_open(file_path)`（或 MCP `open_in_preview(file_path)`），获取带鉴权的回环 `url` 与精确命令 `open_command`。
2. 若返回了非空 `open_command`（首次打开侧栏，或 `listeners == 0` / `open_new_tab: true`）：**立即通过 Bash 执行 `alma iab goto "<url>"`**，直接把 PaperPane 显示在 Alma 右侧内置浏览器侧栏（`Artifacts → Browser` / PiP 浮窗）。
   - **切勿**使用 `alma browser`（那个会打开用户的外部 Chrome 而不是 Alma 右侧栏），也不要只把 URL 贴给用户让用户手动打开；
   - 若同一 Alma 会话内侧栏已打开且 `listeners >= 1`，前端已通过 SSE 自动切换文件，无需重开；如果用户关掉了侧栏标签，传 `open_new_tab: true` 再执行 `alma iab goto "<url>"`。

## 2. 主对话与子代理统一段内红绿 Diff 提案（严禁局部改字直接覆写）
当用户在 PaperPane 侧栏查看或修改 `.md` / `.tex` / `.docx` 并说出「改一下」「修改一下」「优化这句」「先这样改一下，我看看要不要录用」等局部段落/插图修改指令时：
1. **统一默认段内提案（严禁直写覆写）**：**主对话与子代理一律默认调用 `submit_revision_proposal`**（主对话传 `worker_label="主对话"`，子代理传 `worker_label="子代理"`，并填写清晰 `rationale`；**无需段落提前打标签**），**严禁直接覆写原文件或直接调用 `patch_docx_block`**：
   - `.md` / `.tex` 段落：原样传入 `base_text` 与 `proposed_text`（自动计算 `anchor`）；
   - `.docx` 段落：先调 `read_docx_blocks(file_path)` 取得 `body_index` 与 `base_text`，再提交 `proposed_text`；
   - 插图：传入 `rel_src` 与新图临时路径 `proposed_image_path`（绝不直接覆写原图）。
2. **`.docx` 公式审阅提案与 `⟦公式k⟧` 编号严格保护**：提交 `.docx` 含行内公式段落提案（或获直写授权改写）时，**未改动的原公式必须严格沿用原段 `base_text` 中每个 `⟦公式k⟧` 的原始编号**（删减或调换语序时也绝不从 1 重新顺排）；**改动或新增的行内公式直接写为 `$...$`**；独立公式块（`type="math"`）直接提交修订后的 LaTeX / `$$...$$`，侧栏渲染可视化公式 Diff，采纳后自动原地编译为 Word 原生 `<m:oMath>`，无需重编 `.docx`。
3. **原地审批落盘**：侧栏在目标段落下方直接浮出合并单卡红绿 Diff（或新旧图并排对比），由用户点击 `✓ 采纳修改` / `✕ 不修改` / `↩ 打回重改` 原子落盘并自动拍改前历史快照。
4. **外部重编/整段替换的例外与失效锚点清理**：仅当用户明确要求「直接写文件 / 整节起草 / 全篇重编」或涉及增删独立公式表/大幅结构重构时，才允许直接编辑或重编原文件；大幅改动前必须先调用 `create_snapshot(file_path, source="pre_ai", note="...")` 留档。**重编或整段替换后必须立即调用 MCP `clear_stale_proposals(file_path)`（或单条 `dismiss_proposal(proposal_id)`）**，通知运行中的侧栏同步清理失效的 `pending_review` 提案及孤儿 `review` 标签（也支持用户在侧栏审阅浮层点击 `🧹 清理失效锚点` 一键清理），根治「未找到锚点，原文可能已被编辑」与磁盘/内存不同步问题。

## 3. 多处标注并发改稿、原生 `.docx` 操作与 17 个 MCP 工具
- **批量读取待改队列**：调用 `list_revision_queue(file_path?)` 读取全部待改段落（`B1...`）、待改插图（`F1...`）及上一轮退回意见，按条提交 `submit_revision_proposal`（`list_proposals` 查反馈、`reply_proposal_feedback(proposal_id, message)` 补充澄清），供用户在右侧极简审阅刻度条逐条验收；失效提案调用 `dismiss_proposal(proposal_id)` 或 `clear_stale_proposals(file_path)` 清理。
- **原生 Word（`.docx`）无损改写**：仅获明确直写授权时使用 `read_docx_blocks`（返回紧凑 `inlineMaths` 与独立公式 `latex`）→ `patch_docx_block`（支持 `op="update"|"update_math"|"insert_after"|"delete"`，自动保留页眉页脚、自动目录、书签与原生 OMML 公式，未改动 `⟦公式k⟧` 严禁重排，`$...$` / `$$...$$` 自动编译为原生 `<m:oMath>`；支持按模板 `enforce_spec` 与 `apply_format_spec_to_docx`）。
- **版本时光机与标注管理（共 17 个 MCP 工具）**：覆盖 `open_in_preview`、`list_figure_tags`、`update_figure_tag`、`list_block_tags`、`update_block_tag`、`create_snapshot`、`list_history`、`read_docx_blocks`、`patch_docx_block`、`apply_format_spec_to_docx`、`list_revision_queue`、`submit_revision_proposal`、`list_proposals`、`reply_proposal_feedback`、`dismiss_proposal`、`clear_stale_proposals`、`get_active_context`（实时读取用户当前打开论文、划选正文及精确块定位）。
