# PaperPane — 论文排版侧栏 (Markdown / LaTeX / Word)

> 原名 `md-word-preview`（内部扩展 ID 与 `~/.md-word-preview` 数据目录全量兼容，无缝升级）

面向 **VS Code / Cursor / Windsurf / Trae** 的跨平台 **Markdown（`.md`）/ LaTeX（`.tex`）/ Word（`.docx`）** 实时论文纸面编辑、按学校规范锁定格式与 AI 子代理审阅侧栏扩展。

## 核心特性
- **原生 Word（`.docx`）OOXML 手术刀直改 + 按学校规范锁定写作**：原地编辑正文/标题/列表/三线表，100% 保留页眉页脚、目录、书签与原生 OMML 公式，支持一键套用学校格式与逐字节二进制历史回退。
- **原生 LaTeX（`.tex`）与期刊模板导入**：零编译等待直出编号公式与三线表，支持导入 `.tex/.cls/.zip` 期刊模板。
- **离线 Temml + Cambria Math**：毫秒级渲染大括号方程组与积分（macOS/Linux 自动回退 STIX Two Math / KaTeX）。
- **1-to-1 子代理并发审阅工作台 + 图段外挂标签**：独立存 `~/.md-word-preview/`，绝不污染原稿，与 17 项标准 MCP 工具互通（含 `get_active_context` 划选上下文同步）；纸面原地 Diff / 新旧图对比，点「采纳」前自动拍历史快照。
- **跨平台真文档渲染**：Windows 优先 Microsoft Word COM，macOS/Linux 自动回退 LibreOffice + PyMuPDF / XeLaTeX。

## 推荐布局（挂入右侧辅助侧栏）
安装后在左侧活动栏打开 **PaperPane 论文侧栏** 视图，右键视图标题或直接拖入右侧 **Secondary Side Bar（辅助侧栏）** 即可常驻；或点击 `.md` / `.tex` 编辑器右上角图标及资源管理器 `.docx` 右键菜单一键打开。
