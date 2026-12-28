---
name: paper-pane
description: Open Word (.docx), Markdown (.md), and LaTeX (.tex) papers natively inside Codex Desktop using the PaperPane MCP App plugin, edit paragraphs/tables/formulas losslessly with format locking, run 100% offline local plagiarism & bilingual AIGC checks, dispatch 1-to-1 subagents, and stage non-destructive in-place Diff proposals via MCP.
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

## Word (`.docx`) 表格无损编辑与结构守卫
1. **单元格原地改写（`rows` / 管道文本）**：对规则 `.docx` 表格可通过 `rows` 二维数组或 Markdown 管道表格文本（`text`）保持原行列数、边框与单元格样式原地更新已有单元格内容；局部改表优先走 `submit_revision_proposal` 提交表格提案，仅获明确直写授权时调用 `patch_docx_block`。
2. **单元格级 `⟦公式k⟧` 保护与 `$...$` 编译**：每个单元格内独立遵循公式编号保护——未改动的原公式必须严格沿用该格的 `⟦公式k⟧` 原始编号（绝不重新顺排），改动或新增的行内公式直接写为 `$...$`，落盘时自动编译为 Word 原生 `<m:oMath>`（单元格内独立公式自动无损保留）。
3. **合并/嵌套/域代码只读守卫**：含合并单元格（`gridSpan` / `vMerge` / `hMerge`）、嵌套表格、非规则行列、多段落单元格，或含目录/域代码/脚注/内嵌图形的表格及单元格均自动保护只读以防错位；含原生公式的表格同时禁止直接整表删除。

## 100% 离线本地查重与中英双语 AIGC 体检闭环
1. **零上传与手动按需拉取模型**：本地文献语料查重、官方查重报告导入映射与中英双语 AIGC 检测全部在本地离线子进程执行（强制 `HF_HUB_OFFLINE=1`、禁用代理与遥测），零文档上传；语义查重与 AIGC 分类模型默认不自动联网，需用户在面板内手动确认后按需下载至自定义本地缓存目录。
2. **右边缘导览筛选、分轨忽略与编辑区底部参考条**：查重/AIGC 命中自动接入右侧审阅导览轨，支持按「改稿 / 查重 / AIGC / 仅高风险」分类筛选；查重区分「忽略本处（仅当前句，可随时撤销）」与「全篇忽略术语（全局白名单）」两条独立忽略通道；双击编辑命中段落时，编辑框下方自动附带只读「体检改写参考」参考条（呈现相似来源原句与 AI 特征提示，不写入原文）。
3. **`⚡ 降重` / `⚡ 降AI` → 段内提案闭环**：当用户通过面板卡片或底部参考条点击 `⚡ 降重` / `⚡ 发给主对话降重` 或 `⚡ 降AI` / `⚡ 发给主对话降AI` 派发改写请求时，主对话必须调用 `submit_revision_proposal(worker_label="主对话")` 提交词级 Diff 审批卡片（`.docx` 严格保持未改动 `⟦公式k⟧` 原编号），由用户在纸面原地验收落盘，严禁直接覆写原文件或直调 `patch_docx_block`。
