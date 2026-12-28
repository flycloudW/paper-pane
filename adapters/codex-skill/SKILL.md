---
name: md-word-preview
description: Open Markdown (.md), LaTeX (.tex), and Word (.docx) papers inside Codex Desktop App's built-in In-App Browser side pane with PaperPane (md-word-preview), edit paragraphs/tables/formulas losslessly, run 100% offline local plagiarism & bilingual AIGC checks, stage non-destructive in-place revision proposals from both the main agent and 1-to-1 parallel subagents via MCP, and read out-of-band figure & paragraph revision notes.
---

# PaperPane 论文侧栏与主对话 / 子代理段内提案审阅 (`md-word-preview`)

通过 `md-word-preview` MCP 服务，将本地 PaperPane 论文侧栏编辑器（支持 `.md` / `.tex` / `.docx`）直接嵌入 Codex 内置浏览器侧栏，并与 VS Code / Cursor / Antigravity 共享 `~/.md-word-preview` 数据目录（绝不污染原文档）。

## 在 Codex 侧栏中打开预览
1. 调用 `open_in_preview(file_path)`，获取带鉴权的本地 `url` 与已连接客户端数 `listeners`。
2. 若 `action == "server_ready_for_in_app_browser"` 或 `listeners == 0`：优先使用 Codex 内置浏览器（`@browser` / in-app browser）打开返回的 `url`，直接显示在侧栏中。
3. 若侧栏已连接（`listeners >= 1`），前端已通过 SSE 自动切换，无需重开新标签页。

## 主对话与子代理统一段内提案审阅（严禁局部改字直接覆写）
当用户在 PaperPane 侧栏查看或编辑 `.md` / `.tex` / `.docx` 并说出「改一下」「修改一下」「优化这句」「先这样改一下，我看看要不要录用」等局部段落/插图修改指令时：
1. **统一默认段内提案（严禁直写覆写）**：**主对话与子代理一律默认调用 MCP `submit_revision_proposal`**（主对话传 `worker_label="主对话"`，子代理传 `worker_label="子代理"`，并填写清晰 `rationale` 修改说明；无 MCP 时调用 `proposal-cli.mjs submit --worker "主对话" ...`），**严禁直接覆写原文件或直接调用 `patch_docx_block`**。
2. **无预先标签也可直接挂接**：修改 `.md` / `.tex` 段落时原样传入 `base_text` 与 `proposed_text` 即可自动计算 `anchor`；修改 `.docx` 段落时配合 `read_docx_blocks` 传入 `body_index`、`base_text` 与 `proposed_text`；修改插图时传入 `rel_src` 与临时路径 `proposed_image_path`（勿覆盖原图）。
3. **`.docx` 公式审阅提案与 `⟦公式k⟧` 编号严格保护**：提交 `.docx` 含行内公式段落提案（或获直写授权改写）时，**未改动的原公式必须严格沿用原段 `base_text` 中每个 `⟦公式k⟧` 的原始编号**（删减或调换语序时也绝不从 1 重新顺排）；**改动或新增的行内公式直接写为 `$...$`**；独立公式块（`type="math"`）直接提交修订后的 LaTeX / `$$...$$`，侧栏展示可视化公式 Diff，采纳后自动原地编译为 Word 原生 `<m:oMath>`，无需重编 `.docx`。
4. **原地审阅不打断阅读**：侧栏立即在目标段落下方挂出「修改说明 + 词级红绿 Diff」（或新旧图对比）待审阅卡片，由用户点击 `✓ 采纳修改` / `✕ 不修改` / `↩ 打回重改` 原子落盘，避免直接覆写原文件引发整篇刷新。
5. **外部重编/整段替换的例外与失效锚点清理**：仅当用户明确要求「直接写文件 / 整节起草 / 全篇重编」或涉及增删独立公式表/大幅结构重构时，才允许直接编辑或重编原文件；大幅改动前必须先调用 `create_snapshot(file_path, source="pre_ai", note="...")` 拍历史快照。**重编或整段替换后必须立即调用 MCP `clear_stale_proposals(file_path)`（或单条 `dismiss_proposal(proposal_id)`）**，通知运行中的侧栏同步清理失效的 `pending_review` 提案及孤儿 `review` 标签（也支持用户在侧栏审阅浮层点击 `🧹 清理失效锚点` 一键清理），根治「未找到锚点，原文可能已被编辑」与磁盘/内存不同步问题。

## 1-to-1 子代理并发修改、Word 无损编辑与 17 个 MCP 工具
- **1-to-1 子代理并发修改与暂存提案（适用于多处标注）**：
  1. 调用 `list_revision_queue(file_path?)` 获取所有待改段落（`B1...`）、待改插图（`F1...`）及其上一轮打回意见；
  2. 为每项待改工单开启一个独立子代理并发执行，**严禁子代理直接覆盖原文件/原图或直接调用 `patch_docx_block`**；
  3. 每个子代理通过 `submit_revision_proposal(...)` 暂存提案（传 `worker_label="子代理"`；段落交 `base_text` + `proposed_text`，插图交 `proposed_image_path`），侧栏立即弹出原地红绿 Diff / 新旧图并排对比卡片，由用户在侧栏点「✓ 采纳修改」原子落盘（采纳前自动拍历史快照），或打回后通过 `list_proposals` 读取反馈进入下一轮；如需就某条提案向用户提问可用 `reply_proposal_feedback(proposal_id, message)`。
- **改写前主动备份与失效提案清理（直接修改时必做）**：大幅直接修改 `.md` / `.tex` / `.docx` 前先调用 `create_snapshot(file_path, source="pre_ai", note="...")` 留档（即使侧栏未打开也可防误覆盖），随时可通过 `list_history(file_path)` 查看版本时间线；整段替换或重编后立即调用 `clear_stale_proposals(file_path)` 或 `dismiss_proposal(proposal_id)` 清理失效提案与孤儿锚点。
- **安全直改 Word（`.docx`）**：仅获明确直写授权时直接修改 `.docx`，先调用 `read_docx_blocks(file_path)` 读取结构化段落/标题/表格/公式（含紧凑 `inlineMaths` 与独立公式 `latex`），再调用 `patch_docx_block(file_path, body_index, op="update"|"update_math"|"insert_after"|"delete", text?, rows?, latex?, compile_latex_math?, role?, preset_id?, enforce_spec?)` 手术刀级写入（自动先拍二进制 `pre_ai` 快照，零破坏模板/页眉/目录/公式，支持普通段落及规则表格单元格原地改写，保持未改动 `⟦公式k⟧` 原编号且支持自动编译 `$...$` / `$$...$$` 为原生 `<m:oMath>`）；必要时可用 `apply_format_spec_to_docx(file_path, preset_id?)` 一键全篇套用格式规范。
- **插图标签（`figure-tags.json`）**：读取 `list_figure_tags(file_path?, status?)`；推进状态 `update_figure_tag(md_path, rel_src, status="doing"|"review"|"done"|"none", note?)`（省略 `note` 自动保留原备注）。
- **段落/块级标签（`block-tags.json`）**：读取 `list_block_tags(file_path?, status?)`（含 `anchor`、起止行号与原文摘录）；推进状态 `update_block_tag(md_path, anchor, status="doing"|"review"|"done"|"none", note?)`（也支持传入 `raw_text` 自动计算锚点）。
- **完整 17 个 MCP 工具**：`open_in_preview`、`list_figure_tags`、`update_figure_tag`、`list_block_tags`、`update_block_tag`、`create_snapshot`、`list_history`、`read_docx_blocks`、`patch_docx_block`、`apply_format_spec_to_docx`、`list_revision_queue`、`submit_revision_proposal`、`list_proposals`、`reply_proposal_feedback`、`dismiss_proposal`、`clear_stale_proposals`、`get_active_context`（直接读取用户当前打开论文、划选段落原文及 `bodyIndex`/`anchor`）。
- 直接编辑 `.md` / `.tex` / `.docx` 或原位更新图片文件，侧栏 1.2s 内自动备份原版本并热同步刷新。

## Word (`.docx`) 表格无损编辑与结构守卫
- **单元格原地改写（`rows` / 管道文本）**：对规则 `.docx` 表格支持传入 `rows` 二维数组或 Markdown 管道表格文本（`text`）保持原行列数、边框与单元格样式原地更新内容；局部改表默认走 `submit_revision_proposal` 提交审批卡片，仅获明确直写授权时调用 `patch_docx_block`。
- **单元格级 `⟦公式k⟧` 保护与 `$...$` 编译**：每个单元格独立执行公式保护——未改动的原公式严格保留该格原有 `⟦公式k⟧` 编号（绝不重排），改动或新增的行内公式写为 `$...$`，落盘时自动编译为 Word 原生 `<m:oMath>`（单元格内独立公式无损保留）。
- **合并/嵌套/域代码只读守卫**：含合并单元格（`gridSpan` / `vMerge` / `hMerge`）、嵌套表格、非规则行列、多段落单元格，或含目录/域代码/脚注/内嵌图形的表格及单元格自动保护只读以防错位；含原生公式的表格禁止直接整表删除。

## 100% 离线本地查重与中英双语 AIGC 体检闭环
- **零上传与手动按需下载模型**：本地语料查重、官方查重报告导入映射与中英双语 AIGC 体检全部在本地离线子进程执行（`HF_HUB_OFFLINE=1`、禁用代理与遥测），零文档上传；语义/AIGC 模型默认不自动联网，需用户在面板内手动确认后按需下载至自定义本地缓存目录。
- **右边缘导览筛选、分轨忽略与编辑区底部参考条**：查重与 AIGC 命中自动接入右侧审阅导览轨，支持按「改稿 / 查重 / AIGC / 仅高风险」分类筛选；查重区分「忽略本处（仅当前句，可撤销）」与「全篇忽略术语（全局白名单）」两条独立通道；编辑命中段落时，编辑框下方附带只读「体检改写参考」参考条（展示相似来源原句与 AI 特征提示，不写入原文）。
- **`⚡ 降重` / `⚡ 降AI` → `submit_revision_proposal` 闭环**：用户点击 `⚡ 降重` / `⚡ 发给主对话降重` 或 `⚡ 降AI` / `⚡ 发给主对话降AI` 派发改写请求时，主对话必须调用 `submit_revision_proposal(worker_label="主对话")` 提交词级 Diff 审批卡片（`.docx` 严格保护未改动 `⟦公式k⟧` 原编号），由用户在纸面原地验收落盘，严禁直接覆写原文件或直调 `patch_docx_block`。
