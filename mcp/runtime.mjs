import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBlockTags, upsertBlockTag } from '../core/lib/block-tags.mjs';
import { createBridge, extractMarkdownImageRefs } from '../core/lib/bridge.mjs';
import { resolveDataDir, resolveDataPaths } from '../core/lib/env.mjs';
import { assertDocPath, isDocxPath, listFigureTags, normPathKey, resolveFigureAbs, upsertFigureTag } from '../core/lib/figure-tags.mjs';
import { createSnapshotAt, listHistoryAt } from '../core/lib/history.mjs';
import { assertNoUnsafePath, assertOutsideDataDir as assertOutsideDataDirBase } from '../core/lib/path-guard.mjs';
import {
  appendProposalFeedback, cleanupStaleTagsForDocument, cleanupSupersededTags,
  cleanupTagAfterProposalRemoved, clearStaleProposals, collectLiveDocxSignatures,
  collectLiveTextBlockSignatures, listProposals, markProposalStatus, submitProposal,
} from '../core/lib/proposals.mjs';
import { callInstanceApi, findActiveInstance } from '../core/lib/runtime-registry.mjs';
import {
  buildCodexAppTools, buildCodexAppShellHtml, buildUiResourceMeta,
  getCodexPreferredPorts, isCodexLoopbackUrl, listUiResources,
  MCP_APP_MIME, MCP_UI_EXTENSION_ID, resolveSurfaceByUri,
} from './codex-app-shell.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_APP_ENTRY = resolve(__dirname, '..', 'adapters', 'cli-app', 'index.mjs');
const CORE_SERVER_ENTRY = resolve(__dirname, '..', 'core', 'server.mjs');
let mcpAppsEnabled = process.env.MD_WORD_PREVIEW_MCP_APPS === '1';

export { MCP_APP_MIME, MCP_UI_EXTENSION_ID };

export function setMcpAppsEnabled(enabled) {
  mcpAppsEnabled = Boolean(enabled);
}

export function isMcpAppsEnabled() {
  return mcpAppsEnabled;
}

export function getActiveTools(appsEnabled = mcpAppsEnabled) {
  return appsEnabled ? [...TOOLS, ...buildCodexAppTools()] : TOOLS;
}

function getDataPaths() {
  return resolveDataPaths(resolveDataDir(process.env.MD_WORD_PREVIEW_DATA_DIR || ''));
}

const MCP_DATA_DIR_ERROR = '禁止通过 MCP 文档接口访问插件内部数据目录';

function assertOutsideDataDir(rawPath, dataDir) {
  return assertOutsideDataDirBase(rawPath, { dataDir, errorMessage: MCP_DATA_DIR_ERROR });
}

function assertSafeDocPath(rawPath, dataDir) {
  return assertOutsideDataDir(assertDocPath(assertNoUnsafePath(rawPath)), dataDir);
}

export const TOOLS = [
  {
    name: 'open_in_preview',
    description: 'Open a local Markdown (.md) file in the running md-word-preview sidebar or companion window (VS Code / Cursor / Antigravity / CLI app). Auto-launches the frameless companion window if no preview instance is open.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or relative path to the Markdown (.md) file to open.' },
        launch_if_closed: { type: 'boolean', description: 'Launch the standalone frameless companion window if no sidebar instance is running (default: true).' },
        no_external_window: { type: 'boolean', description: 'Start/reuse the local server without popping up an external browser window (ideal for Codex in-app browser sidebar).' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'list_figure_tags',
    description: 'Read out-of-band figure modification tags (todo / doing / done) and revision notes created in the paper preview sidebar, without mutating Markdown files.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional Markdown (.md) chapter path to filter tags to a single file.' },
        status: { type: 'string', enum: ['todo', 'doing', 'review', 'done'], description: 'Optional status filter.' },
      },
    },
  },
  {
    name: 'update_figure_tag',
    description: 'Create, update, or clear a figure modification tag in shared figure-tags.json and immediately refresh any open preview sidebar.',
    inputSchema: {
      type: 'object',
      properties: {
        md_path: { type: 'string', description: 'Path to the Markdown (.md) file referencing the figure.' },
        rel_src: { type: 'string', description: 'Image path referenced in Markdown (relative to md_path or absolute path).' },
        status: { type: 'string', enum: ['todo', 'doing', 'review', 'done', 'none'], description: 'New tag status ("none" clears the tag).' },
        note: { type: 'string', description: 'Revision request or completion note.' },
        alt: { type: 'string', description: 'Optional figure caption/alt text.' },
      },
      required: ['md_path', 'rel_src', 'status'],
    },
  },
  {
    name: 'list_block_tags',
    description: 'Read out-of-band paragraph/block modification tags (todo / doing / done), line ranges, text snippets, and revision notes created in the paper preview sidebar, without mutating Markdown files.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional Markdown (.md) chapter path to filter tags to a single file.' },
        status: { type: 'string', enum: ['todo', 'doing', 'review', 'done'], description: 'Optional status filter.' },
      },
    },
  },
  {
    name: 'update_block_tag',
    description: 'Create, update, or clear a paragraph/block modification tag in shared block-tags.json and immediately refresh any open preview sidebar.',
    inputSchema: {
      type: 'object',
      properties: {
        md_path: { type: 'string', description: 'Path to the Markdown (.md) file containing the block.' },
        anchor: { type: 'string', description: 'Stable block anchor ID (from list_block_tags). Optional if raw_text is provided.' },
        raw_text: { type: 'string', description: 'Optional raw Markdown block text used to compute anchor when anchor is omitted.' },
        occurrence: { type: 'integer', description: 'Optional 0-based occurrence index when multiple identical blocks exist and raw_text is used.' },
        status: { type: 'string', enum: ['todo', 'doing', 'review', 'done', 'none'], description: 'New tag status ("none" clears the tag).' },
        note: { type: 'string', description: 'Revision request or completion note.' },
        block_type: { type: 'string', description: 'Optional block type (paragraph, math, table, heading, list, etc.).' },
        start_line: { type: 'integer', description: 'Optional 1-based start line number.' },
        end_line: { type: 'integer', description: 'Optional 1-based end line number.' },
        snippet: { type: 'string', description: 'Optional short excerpt of the block.' },
      },
      required: ['md_path', 'status'],
    },
  },
  {
    name: 'create_snapshot',
    description: 'Create a version snapshot of a local Markdown (.md) or LaTeX (.tex) file in the shared history vault BEFORE AI edits, guaranteeing human edits can never be lost on overwrite.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .md or .tex file to snapshot.' },
        source: { type: 'string', enum: ['pre_ai', 'manual', 'user_before_ai'], description: 'Snapshot tag (default: "pre_ai").' },
        note: { type: 'string', description: 'Optional short note describing the upcoming edit.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'list_history',
    description: 'List saved version history snapshots for a local Markdown (.md), LaTeX (.tex), or Word (.docx) file (newest first).',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .md, .tex, or .docx file.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'read_docx_blocks',
    description: 'Read structured XML blocks (headings, paragraphs, tables, embedded images, protected OMML equations/TOC/fields) from a local Word (.docx) file without altering it.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .docx file.' },
        start_index: { type: 'integer', description: 'Optional 0-based start offset in blocks array (default: 0).' },
        limit: { type: 'integer', description: 'Optional max blocks to return (default: 60).' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'patch_docx_block',
    description: 'Surgically edit, update a standalone equation, insert after, or delete a single block (including lossless cell-by-cell .docx table updates via rows) in a local Word (.docx) file without breaking styles, headers, footers, TOC, bookmarks, or equations. Always saves a pre_ai binary snapshot first. CRITICAL: For user-requested local paragraph/table/formula edits ("改一下 / 修改一下 / 优化这句") or Integrity "⚡ 降重"/"⚡ 降AI" rewrites, NEVER call patch_docx_block directly — use submit_revision_proposal (with body_index + base_text + proposed_text + worker_label="主对话") instead; call patch_docx_block ONLY when the user explicitly authorizes a direct overwrite.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .docx file.' },
        body_index: { type: 'integer', description: 'Exact bodyIndex from read_docx_blocks.' },
        op: { type: 'string', enum: ['update', 'update_math', 'insert_after', 'delete'], description: 'Operation (default: "update", or "update_math" when latex is provided without text/rows).' },
        text: { type: 'string', description: 'New paragraph text or Markdown pipe-table text. For .docx paragraphs or table cells with inline equations: keep unchanged original formulas as ⟦公式k⟧ with their exact original index k (cell-local starting at 1 in tables; NEVER renumber), and write edited or newly added inline formulas directly as $...$ (auto-compiled to native Word <m:oMath> when compile_latex_math is true).' },
        rows: {
          type: 'array',
          description: 'Optional 2D array of cell strings (matching existing table rows x cols) for lossless .docx table updates when op="update". Untouched cells remain byte-identical; inside edited cells keep unchanged cell-local formulas as ⟦公式k⟧ and write edited/new formulas as $...$.',
          items: { type: 'array', items: { type: 'string' } },
        },
        latex: { type: 'string', description: 'Revised LaTeX (plain or wrapped in $$...$$ / \\[...\\]) when op="update_math" on a standalone .docx math block.' },
        compile_latex_math: { type: 'boolean', description: 'Compile inline $...$ LaTeX spans into native Word <m:oMath> during op="update" while keeping untouched ⟦公式k⟧ lossless (default: true).' },
        role: { type: 'string', enum: ['paragraph', 'h1', 'h2', 'h3', 'caption', 'list'], description: 'Optional semantic role to enforce via the selected format spec.' },
        preset_id: { type: 'string', description: 'Optional format preset ID (defaults to active preset when enforce_spec or role is set).' },
        enforce_spec: { type: 'boolean', description: 'Apply the format preset strictly to the edited/inserted block.' },
        expected_hash: { type: 'string', description: 'Optional fileHash from read_docx_blocks for optimistic concurrency (409 conflict guard).' },
        note: { type: 'string', description: 'Optional note recorded on the automatic pre_ai binary backup.' },
      },
      required: ['file_path', 'body_index'],
    },
  },
  {
    name: 'apply_format_spec_to_docx',
    description: 'Apply a saved university/journal format preset (margins, Chinese/English fonts, font sizes, line spacing, indents, H1-H3 headings, three-line tables) losslessly across a .docx file, saving a binary backup snapshot first.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .docx file.' },
        preset_id: { type: 'string', description: 'Optional format preset ID (defaults to last active preset or built-in default).' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'list_revision_queue',
    description: 'Return a unified 1-to-1 revision dispatch queue combining open block-tags and figure-tags (todo/doing/review) with any previous proposal rejection feedback and round numbers, ready for spawning parallel subagents without file conflicts. (Untagged ad-hoc paragraph edits from the main agent can also call submit_revision_proposal directly using base_text or .docx body_index.)',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional .md / .tex / .docx chapter path to filter tickets to a single document.' },
        include_done: { type: 'boolean', description: 'Include already completed tags (default: false).' },
      },
    },
  },
  {
    name: 'submit_revision_proposal',
    description: 'MANDATORY non-destructive revision workflow for BOTH the Main Agent (主对话) and parallel subagents whenever the user asks for local edits ("改一下/优化这句/先改一下看看"), polishing, or adjusting specific paragraphs, formulas, or figures while PaperPane is open — even when the user has NOT pre-tagged the paragraph. Main Agent MUST call submit_revision_proposal(worker_label="主对话") instead of overwriting the file or calling patch_docx_block directly. Stages a proposal into proposals.json WITHOUT overwriting the file (avoiding full-document refreshes that interrupt reading or editing) and immediately displays an in-place word-level red/green Diff + rationale card directly beneath the target paragraph for 1-click Accept / Dismiss / Reject. CRITICAL FOR .docx EQUATIONS: for .docx paragraphs with inline equations, keep unchanged original formulas as ⟦公式k⟧ (preserving each exact original index k from base_text — NEVER renumber from 1), and write edited or newly added inline formulas directly as $...$; for standalone .docx math blocks (type="math", mathEditable=true), submit revised LaTeX or $$...$$ — PaperPane renders visual formula Diff cards in the sidebar and converts accepted $...$ / $$...$$ into native Word <m:oMath> in-place without recompiling .docx. Only overwrite the source file directly when the user explicitly requests direct disk writes or full-document rewriting, and ALWAYS call clear_stale_proposals(file_path) after external recompilation/rewriting.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the target .md, .tex, or .docx document.' },
        target_kind: { type: 'string', enum: ['block', 'figure'], description: 'Whether this proposal modifies a text/math/table block or a figure image.' },
        anchor: { type: 'string', description: 'Optional stable block anchor ID (from list_revision_queue or list_block_tags). Omit for untagged .md/.tex paragraphs when base_text is provided (auto-computed), or for .docx when body_index is provided.' },
        body_index: { type: 'integer', description: 'Optional .docx bodyIndex from read_docx_blocks (required for untagged .docx blocks or exact .docx paragraph/math targeting).' },
        occurrence: { type: 'integer', description: 'Optional 0-based occurrence index when multiple identical blocks exist and anchor is omitted (used with base_text to compute anchor).' },
        rel_src: { type: 'string', description: 'Image relative path in document (for target_kind="figure").' },
        base_text: { type: 'string', description: 'Verbatim original block text before editing (for standalone .docx math blocks, pass the original latex, $$...$$, or raw; used to auto-compute anchor when untagged, detect conflicts safely, and render the inline visual Diff).' },
        proposed_text: { type: 'string', description: 'Revised block text (for target_kind="block"). For .docx paragraphs with inline equations: keep unchanged original formulas as ⟦公式k⟧ with their exact original index k (never renumber from 1), and write edited or newly added inline formulas directly as $...$. For standalone .docx math blocks, submit revised LaTeX or $$...$$ — PaperPane renders visual formula Diff cards and compiles accepted $...$ / $$...$$ into native Word <m:oMath> in-place.' },
        proposed_image_path: { type: 'string', description: 'Path to newly generated candidate figure image on disk (for target_kind="figure", staged safely outside the original path until accepted).' },
        role: { type: 'string', enum: ['paragraph', 'h1', 'h2', 'h3', 'caption', 'list'], description: 'Optional .docx semantic role.' },
        rationale: { type: 'string', description: 'Clear, concise explanation of what changed and why; rendered directly above the Diff on the in-place review card.' },
        worker_label: { type: 'string', description: 'Author/source label displayed on the review card. Pass "主对话" when submitted by the Main Agent, or a worker tag like "Subagent-B1" / "Figure-Worker-F2" when submitted by a subagent.' },
        ticket_id: { type: 'string', description: 'Optional ticket ID from list_revision_queue (e.g. "B1", "F1").' },
      },
      required: ['file_path', 'target_kind'],
    },
  },
  {
    name: 'list_proposals',
    description: 'List staged revision proposals from both the Main Agent (主对话) and subagents (pending_review / accepted / rejected / dismissed) along with their inline human rejection feedback threads.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional document path filter.' },
        status: { type: 'string', enum: ['pending_review', 'accepted', 'rejected', 'dismissed', 'superseded'], description: 'Optional proposal status filter.' },
      },
    },
  },
  {
    name: 'reply_proposal_feedback',
    description: 'Append an agent clarifying question or reply onto a specific proposal card in the sidebar review drawer without cluttering the main chat.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'string', description: 'Proposal ID (e.g. p_...).' },
        message: { type: 'string', description: 'Concise reply or question shown directly on that proposal card.' },
      },
      required: ['proposal_id', 'message'],
    },
  },
  {
    name: 'dismiss_proposal',
    description: 'Dismiss a single pending_review proposal (removing any staged candidate image and automatically clearing its orphan review tag to none if empty-note, or restoring it to todo if a user note is present). Syncs live to the running PaperPane sidebar via SSE when active, with safe offline fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal_id: { type: 'string', description: 'Proposal ID (e.g. p_...) to dismiss.' },
      },
      required: ['proposal_id'],
    },
  },
  {
    name: 'clear_stale_proposals',
    description: 'Clean up stale pending_review proposals and orphan review tags (or all orphan tags when clear_orphan_tags=true) for a .md, .tex, or .docx document. ALWAYS call this after externally rewriting, re-exporting, or recompiling a document so the running PaperPane sidebar refreshes its memory/UI cleanly without stale anchors.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .md, .tex, or .docx document to clean up.' },
        clear_all_pending: { type: 'boolean', description: 'When true, dismiss ALL pending_review proposals for this document unconditionally (default: false, only dismisses proposals whose anchor/text/figure no longer matches the current document).' },
        clear_orphan_tags: { type: 'boolean', description: 'When true, also clear any orphan block/figure tags (todo/doing/review) whose anchor or figure no longer exists in the document (default: false; orphan review tags without remaining pending proposals are always cleared).' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'get_active_context',
    description: 'Read the user\'s live PaperPane sidebar context: currently open paper file_path, any highlighted/selected text (selection) along with its exact paragraph/math block metadata (bodyIndex, anchor, blockType, startLine, endLine, raw source, plus optional latex and inlineMaths [{ idx, latex }] for .docx equations), any currently open editingBlock, current viewportBlock, and pending tag/proposal counts. Call this whenever the user refers to "this paragraph / what I just selected / the section open in the sidebar" without repeating the file path or pasting the text.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function formatBlockTagsMarkdown(items) {
  if (!items.length) return '当前没有符合条件的段落/块级修改标签。';
  const labels = { todo: '待修改', doing: '修改中', review: '待验收', done: '已定稿' };
  return items.map((it, i) => {
    const loc = it.startLine ? `第 ${it.startLine}${it.endLine && it.endLine !== it.startLine ? `-${it.endLine}` : ''} 行` : '位置未知';
    return [
      `${i + 1}. [${labels[it.status] || it.status}] (${it.blockType || 'paragraph'} · ${loc}) anchor=${it.anchor}`,
      `   - 所属章节: ${it.mdPath || '(未知)'}`,
      `   - 原文摘录: ${it.snippet || '(无摘录)'}`,
      `   - 修改说明: ${it.note || '(无备注)'}`,
    ].join('\n');
  }).join('\n');
}

function formatTagsMarkdown(items) {
  if (!items.length) return '当前没有符合条件的插图修改标签。';
  const labels = { todo: '待修改', doing: '修改中', review: '待验收', done: '已定稿' };
  return items.map((it, i) => [
    `${i + 1}. [${labels[it.status] || it.status}] ${it.alt || it.relSrc}`,
    `   - 图片路径: ${it.absPath}`,
    `   - 所属章节: ${it.mdPath || '(未知)'}`,
    `   - 修改说明: ${it.note || '(无备注)'}`,
  ].join('\n')).join('\n');
}

async function handleOpenInPreview(args) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args && args.file_path, paths.dataDir);
  if (!existsSync(abs)) {
    throw new Error(`找不到目标文档文件: ${abs}`);
  }
  const active = await findActiveInstance(paths.runtimePath);
  const noExternalWin = process.env.MD_WORD_PREVIEW_NO_EXTERNAL_WINDOW === '1' || Boolean(args && args.no_external_window);
  if (active) {
    const res = await callInstanceApi(active, '/api/open-file', {
      method: 'POST',
      body: { path: abs, source: 'mcp' },
    });
    const openUrl = new URL('/', active.baseUrl);
    if (active.token) openUrl.searchParams.set('token', active.token);
    openUrl.searchParams.set('file', abs);
    const listeners = res.listeners ?? 0;
    if (listeners === 0 && !(args && args.launch_if_closed === false) && !noExternalWin) {
      const cliChild = spawn(process.execPath, [CLI_APP_ENTRY, '--file', abs, '--data-dir', paths.dataDir], {
        detached: true, stdio: 'ignore', windowsHide: true,
      });
      cliChild.unref();
    }
    return {
      ok: true,
      action: 'switched_live',
      file_path: abs,
      url: openUrl.toString(),
      base_url: active.baseUrl,
      mode: active.mode,
      listeners,
    };
  }
  if (args && args.launch_if_closed === false) {
    return {
      ok: false,
      action: 'not_running',
      file_path: abs,
      hint: '当前未检测到运行中的 md-word-preview 侧栏或伴侣窗，可设 launch_if_closed=true 自动拉起。',
    };
  }
  const useCli = existsSync(CLI_APP_ENTRY);
  const cliArgs = useCli
    ? [CLI_APP_ENTRY, '--file', abs, '--data-dir', paths.dataDir, ...(noExternalWin ? ['--no-browser'] : [])]
    : [CORE_SERVER_ENTRY, '--host', '127.0.0.1', '--port', '0', '--mode', 'standalone', '--token', randomBytes(12).toString('hex'), '--data-dir', paths.dataDir, '--file', abs];
  const child = spawn(process.execPath, cliArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  let launched = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    launched = await findActiveInstance(paths.runtimePath, 600);
    if (launched) break;
  }
  if (!launched) {
    return {
      ok: false,
      action: 'launch_timeout',
      file_path: abs,
      pid: child.pid,
      error: '已触发启动本地预览服务，但在 12 秒内未检测到服务就绪',
    };
  }
  const openUrl = new URL('/', launched.baseUrl);
  if (launched.token) openUrl.searchParams.set('token', launched.token);
  openUrl.searchParams.set('file', abs);
  return {
    ok: true,
    action: noExternalWin ? 'server_ready_for_in_app_browser' : 'launched_companion',
    file_path: abs,
    url: openUrl.toString(),
    base_url: launched.baseUrl,
    pid: child.pid,
    ...(noExternalWin ? { next_step: '请使用 Codex 内置浏览器 (@browser / in-app browser) 打开 url，直接在 Codex 侧栏中显示。' } : {}),
  };
}

async function handleListFigureTags(args = {}) {
  const paths = getDataPaths();
  const out = listFigureTags(paths.figureTagsPath, {
    filePath: args.file_path || '',
    status: args.status || '',
  });
  return {
    ok: true,
    count: out.items.length,
    store_path: out.storePath,
    items: out.items,
    summary: formatTagsMarkdown(out.items),
  };
}

async function handleUpdateFigureTag(args = {}) {
  const paths = getDataPaths();
  const mdAbs = assertDocPath(args.md_path);
  let relSrc = String(args.rel_src || '').trim();
  if (relSrc && (relSrc.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relSrc))) {
    relSrc = relative(dirname(mdAbs), resolve(relSrc)).replace(/\\/g, '/');
  }
  const payload = {
    mdPath: mdAbs,
    relSrc,
    status: args.status,
  };
  if (args.note !== undefined) payload.note = args.note;
  if (args.alt !== undefined) payload.alt = args.alt;
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/figure-tags', { method: 'POST', body: payload });
      return { ok: true, syncedLive: true, key: res.key, tag: res.tag, store_path: res.storePath };
    } catch {}
  }
  const res = upsertFigureTag(paths.figureTagsPath, payload);
  return { ok: true, syncedLive: false, key: res.key, tag: res.tag, store_path: res.storePath };
}

async function handleListBlockTags(args = {}) {
  const paths = getDataPaths();
  const out = listBlockTags(paths.blockTagsPath, {
    filePath: args.file_path || '',
    status: args.status || '',
  });
  return {
    ok: true,
    count: out.items.length,
    store_path: out.storePath,
    items: out.items,
    summary: formatBlockTagsMarkdown(out.items),
  };
}

async function handleUpdateBlockTag(args = {}) {
  const paths = getDataPaths();
  const mdAbs = assertDocPath(args.md_path);
  const payload = {
    mdPath: mdAbs,
    anchor: args.anchor || '',
    rawText: args.raw_text || '',
    status: args.status,
  };
  if (Number.isInteger(args.occurrence)) payload.occurrence = args.occurrence;
  if (args.note !== undefined) payload.note = args.note;
  if (args.block_type !== undefined) payload.blockType = args.block_type;
  if (Number.isInteger(args.start_line)) payload.startLine = args.start_line;
  if (Number.isInteger(args.end_line)) payload.endLine = args.end_line;
  if (args.snippet !== undefined) payload.snippet = args.snippet;
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/block-tags', { method: 'POST', body: payload });
      return { ok: true, syncedLive: true, key: res.key, tag: res.tag, store_path: res.storePath };
    } catch {}
  }
  const res = upsertBlockTag(paths.blockTagsPath, payload);
  return { ok: true, syncedLive: false, key: res.key, tag: res.tag, store_path: res.storePath };
}

function readOfflineHistorySettings(statePath) {
  try {
    if (!existsSync(statePath)) return null;
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed.historySettings || null : null;
  } catch {
    return null;
  }
}

async function handleCreateSnapshot(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  if (!existsSync(abs)) throw new Error(`找不到目标文件: ${abs}`);
  const payload = {
    path: abs,
    source: args.source || 'pre_ai',
    note: args.note !== undefined ? String(args.note) : '',
  };
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/history/snapshot', { method: 'POST', body: payload });
      return { ok: true, syncedLive: true, entry: res.entry, count: res.history ? res.history.count : res.count };
    } catch (err) {
      if (err && err.isHttpError) throw err;
    }
  }
  let rawBuffer = null;
  let textMirror = null;
  if (isDocxPath(abs)) {
    rawBuffer = readFileSync(abs);
    try {
      const br = createBridge({ dataDir: paths.dataDir });
      textMirror = (await br.runPython('docx_bridge.py', ['extract-text', abs])).plainText || '';
    } catch {}
  }
  const getSettings = () => readOfflineHistorySettings(paths.statePath);
  const res = createSnapshotAt(paths.historyDir, abs, { source: payload.source, note: payload.note, rawBuffer, textMirror, getSettings });
  return { ok: true, syncedLive: false, entry: res.entry, count: res.count };
}

async function handleListHistory(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  const out = listHistoryAt(paths.historyDir, abs, { getSettings: () => readOfflineHistorySettings(paths.statePath) });
  return { ok: true, ...out };
}

async function handleReadDocxBlocks(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  if (!isDocxPath(abs) || !existsSync(abs)) throw new Error(`找不到目标 .docx 文件: ${abs}`);
  const br = createBridge({ dataDir: paths.dataDir });
  const parsed = await br.runPython('docx_bridge.py', ['parse', abs]);
  const start = Math.max(0, Number.isInteger(args.start_index) ? args.start_index : 0);
  const limit = Math.max(1, Math.min(200, Number.isInteger(args.limit) ? args.limit : 60));
  const figTags = listFigureTags(paths.figureTagsPath, { filePath: abs }).items;
  const blkTags = listBlockTags(paths.blockTagsPath, { filePath: abs }).items;
  const blocks = (parsed.blocks || []).slice(start, start + limit).map((blk) => {
    if (!blk || typeof blk !== 'object') return blk;
    const next = { ...blk };
    delete next.mathml;
    delete next.ommlXml;
    delete next.htmlPreview;
    delete next.cellHtmlRows;
    if (Array.isArray(blk.inlineMaths) && blk.inlineMaths.length > 0) {
      next.inlineMaths = blk.inlineMaths.map((m) => ({
        idx: m && m.idx,
        latex: (m && m.latex) || '',
      }));
    }
    if (Array.isArray(blk.cellInlineMaths) && blk.cellInlineMaths.length > 0) {
      next.cellInlineMaths = blk.cellInlineMaths.map((row) => (
        Array.isArray(row)
          ? row.map((cellIms) => (
            Array.isArray(cellIms)
              ? cellIms.map((m) => ({
                idx: m && m.idx,
                token: (m && m.token) || (m && m.idx ? `⟦公式${m.idx}⟧` : ''),
                latex: (m && m.latex) || '',
              }))
              : []
          ))
          : []
      ));
    }
    if (blk.type === 'math') {
      next.latex = blk.latex || '';
      next.mathEditable = Boolean(blk.mathEditable);
    }
    return next;
  });
  return {
    ok: true,
    path: abs,
    fileHash: parsed.fileHash,
    headerText: parsed.headerText || '',
    plainText: parsed.plainText || '',
    totalBlocks: (parsed.blocks || []).length,
    start,
    blocks,
    figureTags: figTags,
    blockTags: blkTags,
  };
}

function sanitizePatchRows(rawRows) {
  if (rawRows === undefined || rawRows === null) return undefined;
  if (!Array.isArray(rawRows) || rawRows.length === 0 || rawRows.length > 500) {
    throw new Error('rows 必须为 1~500 行的非空二维数组');
  }
  const cleanRows = [];
  for (const r of rawRows) {
    if (!Array.isArray(r) || r.length === 0 || r.length > 64) {
      throw new Error('rows 每行必须为 1~64 列的非空数组');
    }
    const cleanRow = [];
    for (const cell of r) {
      if (cell === null || cell === undefined) {
        cleanRow.push('');
      } else if (typeof cell === 'string' || typeof cell === 'number' || typeof cell === 'boolean') {
        const s = String(cell);
        if (s.includes('\0') || s.length > 32768) {
          throw new Error('表格单元格内容非法或超出长度上限');
        }
        cleanRow.push(s);
      } else {
        throw new Error('表格单元格值必须为字符串或基本类型');
      }
    }
    cleanRows.push(cleanRow);
  }
  return cleanRows;
}

async function handlePatchDocxBlock(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  if (!isDocxPath(abs) || !existsSync(abs)) throw new Error(`找不到目标 .docx 文件: ${abs}`);
  const cleanRows = sanitizePatchRows(args.rows);
  const rawOp = typeof args.op === 'string' && args.op.trim() ? args.op.trim() : '';
  const hasLatexArg = typeof args.latex === 'string' && args.latex.trim().length > 0;
  const op = rawOp || (hasLatexArg && args.text === undefined && !cleanRows ? 'update_math' : 'update');
  const compileLatexMath = op === 'update' ? args.compile_latex_math !== false : Boolean(args.compile_latex_math);
  const mathLatex = op === 'update_math' ? String(args.latex ?? args.text ?? '') : '';
  const snap = await handleCreateSnapshot({ file_path: abs, source: 'pre_ai', note: args.note || `MCP ${op} block#${args.body_index}` });
  const br = createBridge({ dataDir: paths.dataDir });
  const presetId = args.preset_id || br.loadState().lastPresetId || 'cn-thesis';
  const active = await findActiveInstance(paths.runtimePath);
  const contentFields = op === 'update_math'
    ? { latex: mathLatex }
    : { ...(args.text !== undefined ? { text: args.text } : {}), ...(cleanRows ? { rows: cleanRows } : {}) };
  const payload = {
    path: abs,
    baseHash: args.expected_hash ? String(args.expected_hash).trim() : '',
    op,
    bodyIndex: Number(args.body_index),
    ...contentFields,
    ...(compileLatexMath ? { compileLatexMath: true } : {}),
    role: args.role || '',
    presetId,
    enforceSpec: Boolean(args.enforce_spec || args.role),
    source: 'ai_edit',
  };
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/docx/patch', { method: 'POST', body: payload });
      return { ok: true, syncedLive: true, fileHash: res.contentHash, backupSnapshotId: snap.entry?.id || '', blockCount: res.docx?.blocks?.length || 0 };
    } catch (err) {
      if (err && err.isHttpError) throw err;
    }
  }
  const presets = br.listPresets();
  const preset = presets.find((x) => x.id === presetId) || null;
  const patched = await br.runPython('docx_bridge.py', ['patch', abs], JSON.stringify({
    expectedHash: payload.baseHash,
    op: payload.op,
    bodyIndex: payload.bodyIndex,
    ...contentFields,
    ...(compileLatexMath ? { compileLatexMath: true } : {}),
    role: payload.role,
    spec: preset,
    enforceSpec: payload.enforceSpec,
  }));
  if (patched && patched.conflict) throw new Error(patched.error || '磁盘 .docx 已被更新（409 冲突）');
  return { ok: true, syncedLive: false, fileHash: patched.fileHash, backupSnapshotId: snap.entry?.id || '', blockCount: (patched.blocks || []).length };
}

async function handleApplyFormatSpecToDocx(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  if (!isDocxPath(abs) || !existsSync(abs)) throw new Error(`找不到目标 .docx 文件: ${abs}`);
  const br = createBridge({ dataDir: paths.dataDir });
  const presetId = args.preset_id || br.loadState().lastPresetId || 'cn-thesis';
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/docx/apply-spec', { method: 'POST', body: { path: abs, presetId, source: 'ai_edit' } });
      return { ok: true, syncedLive: true, fileHash: res.contentHash, presetName: res.presetName, formattedParagraphs: res.formattedParagraphs, formattedTables: res.formattedTables };
    } catch (err) {
      if (err && err.isHttpError) throw err;
    }
  }
  const presets = br.listPresets();
  const preset = presets.find((x) => x.id === presetId) || presets[0];
  await handleCreateSnapshot({ file_path: abs, source: 'format_backup', note: `MCP 套用规范「${preset.name || preset.id}」前自动备份` });
  const res = await br.runPython('docx_bridge.py', ['apply-spec', abs], JSON.stringify({ spec: preset }));
  return { ok: true, syncedLive: false, fileHash: res.fileHash, presetName: preset.name || preset.id, formattedParagraphs: res.formattedParagraphs, formattedTables: res.formattedTables };
}

async function handleListRevisionQueue(args = {}) {
  const paths = getDataPaths();
  const fp = args.file_path ? assertSafeDocPath(args.file_path, paths.dataDir) : '';
  const includeDone = Boolean(args.include_done);
  const blkItems = listBlockTags(paths.blockTagsPath, { filePath: fp }).items;
  const figItems = listFigureTags(paths.figureTagsPath, { filePath: fp }).items;
  const props = listProposals(paths.proposalsPath, { filePath: fp }).items;
  const latestPropByKey = new Map();
  for (const pr of props) {
    if (!pr || !pr.mdPath) continue;
    const mk = normPathKey(pr.mdPath);
    const k = pr.targetKind === 'figure'
      ? `fig::${mk}::${normPathKey(pr.targetAbsPath || pr.relSrc || '')}`
      : `blk::${mk}::${pr.anchor}`;
    if (!latestPropByKey.has(k)) latestPropByKey.set(k, pr);
  }
  const tickets = [];
  let bi = 0;
  for (const b of blkItems) {
    if (!includeDone && b.status === 'done') continue;
    const pr = latestPropByKey.get(`blk::${normPathKey(b.mdPath || '')}::${b.anchor}`) || null;
    tickets.push({
      ticketId: `B${++bi}`, targetKind: 'block', mdPath: b.mdPath, anchor: b.anchor,
      blockType: b.blockType || 'paragraph', startLine: b.startLine || 0, endLine: b.endLine || 0,
      snippet: b.snippet || '', status: b.status, note: b.note || '',
      latestProposalId: pr ? pr.id : '', proposalStatus: pr ? pr.status : '',
      round: pr ? pr.round : 0, feedbackHistory: pr ? (pr.feedbackHistory || []) : [],
    });
  }
  let fi = 0;
  for (const f of figItems) {
    if (!includeDone && f.status === 'done') continue;
    const pr = latestPropByKey.get(`fig::${normPathKey(f.mdPath || '')}::${normPathKey(f.absPath || f.relSrc || '')}`) || null;
    tickets.push({
      ticketId: `F${++fi}`, targetKind: 'figure', mdPath: f.mdPath, relSrc: f.relSrc,
      absPath: f.absPath, alt: f.alt || '', status: f.status, note: f.note || '',
      latestProposalId: pr ? pr.id : '', proposalStatus: pr ? pr.status : '',
      round: pr ? pr.round : 0, feedbackHistory: pr ? (pr.feedbackHistory || []) : [],
    });
  }
  const summary = tickets.length
    ? tickets.map((t) => {
      const loc = t.targetKind === 'figure' ? `图 ${t.alt || t.relSrc}` : `${t.blockType} L${t.startLine || '?'}-${t.endLine || '?'} anchor=${t.anchor}`;
      const userFbs = (t.feedbackHistory || []).filter((x) => x && x.role === 'user');
      const fb = userFbs.length ? ` | 最近打回意见: ${userFbs[userFbs.length - 1].text}` : '';
      return `[${t.ticketId}] (${t.status}${t.round ? ` · R${t.round}` : ''}) ${loc} -> ${t.note || '(无备注)'}${fb}`;
    }).join('\n')
    : '当前没有待处理的修改标注队列。';
  return { ok: true, count: tickets.length, tickets, summary };
}

async function handleSubmitRevisionProposal(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  if (!existsSync(abs)) throw new Error(`找不到目标文档: ${abs}`);
  const kind = String(args.target_kind || '').trim().toLowerCase();
  if (kind !== 'block' && kind !== 'figure') throw new Error('target_kind 必须为 "block" 或 "figure"');
  let imgPath = '';
  if (args.proposed_image_path) {
    imgPath = assertOutsideDataDir(args.proposed_image_path, paths.dataDir);
  }
  if (kind === 'figure' && args.rel_src) {
    assertNoUnsafePath(args.rel_src);
    assertOutsideDataDir(resolveFigureAbs(abs, args.rel_src).absPath, paths.dataDir);
  }
  const payload = {
    mdPath: abs,
    targetKind: kind,
    anchor: args.anchor || '',
    bodyIndex: Number.isInteger(args.body_index) ? args.body_index : -1,
    ...(Number.isInteger(args.occurrence) ? { occurrence: args.occurrence } : {}),
    relSrc: args.rel_src || '',
    baseText: args.base_text || '',
    proposedText: args.proposed_text || '',
    proposedImagePath: imgPath,
    role: args.role || '',
    rationale: args.rationale || '',
    workerLabel: String(args.worker_label || '').trim() || 'AI',
    ticketId: args.ticket_id || '',
  };
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/proposals/submit', { method: 'POST', body: payload, timeoutMs: 15000 });
      return { ok: true, syncedLive: true, proposal: res.proposal, pendingCount: res.pendingCount, superseded: res.superseded || [] };
    } catch (err) {
      if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
    }
  }
  const out = submitProposal(paths.proposalsPath, paths.stagedAssetsDir, payload);
  const prop = out.proposal;
  if (prop.targetKind === 'figure' && prop.relSrc) {
    try { upsertFigureTag(paths.figureTagsPath, { mdPath: abs, relSrc: prop.relSrc, status: 'review' }); } catch {}
  } else if (prop.anchor) {
    try { upsertBlockTag(paths.blockTagsPath, { mdPath: abs, anchor: prop.anchor, rawText: prop.baseText || '', status: 'review' }); } catch {}
  }
  cleanupSupersededTags(paths, abs, prop, out.superseded);
  return { ok: true, syncedLive: false, proposal: prop, pendingCount: out.pendingCount, superseded: out.superseded || [] };
}

async function handleListProposals(args = {}) {
  const paths = getDataPaths();
  const fp = args.file_path ? assertSafeDocPath(args.file_path, paths.dataDir) : '';
  const out = listProposals(paths.proposalsPath, { filePath: fp, status: args.status || '' });
  return { ok: true, count: out.items.length, ...out };
}

async function handleReplyProposalFeedback(args = {}) {
  const paths = getDataPaths();
  const id = String(args.proposal_id || '').trim();
  const text = String(args.message || '').trim();
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/proposals/feedback', { method: 'POST', body: { id, role: 'agent', text }, timeoutMs: 15000 });
      return { ok: true, syncedLive: true, proposal: res.proposal };
    } catch (err) {
      if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
    }
  }
  const out = appendProposalFeedback(paths.proposalsPath, paths.stagedAssetsDir, id, 'agent', text);
  return { ok: true, syncedLive: false, proposal: out.proposal };
}

async function handleDismissProposal(args = {}) {
  const paths = getDataPaths();
  const id = String(args.proposal_id || '').trim();
  if (!id) throw new Error('缺少 proposal_id 参数');
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/proposals/dismiss', { method: 'POST', body: { id }, timeoutMs: 15000 });
      return { ok: true, syncedLive: true, proposal: res.proposal, tagCleanup: res.tagCleanup || null };
    } catch (err) {
      if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
    }
  }
  const out = markProposalStatus(paths.proposalsPath, paths.stagedAssetsDir, id, 'dismissed');
  const tagCleanup = cleanupTagAfterProposalRemoved(paths, out.proposal);
  return { ok: true, syncedLive: false, proposal: out.proposal, tagCleanup };
}

async function handleClearStaleProposals(args = {}) {
  const paths = getDataPaths();
  const abs = assertSafeDocPath(args.file_path, paths.dataDir);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`找不到目标文档或不是文件: ${abs}`);
  const clearAllPending = Boolean(args.clear_all_pending);
  const clearOrphanTags = Boolean(args.clear_orphan_tags);
  const active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/proposals/clear-stale', {
        method: 'POST',
        body: { path: abs, clearAllPending, clearOrphanTags },
        timeoutMs: 30000,
      });
      return { ...res, ok: true, syncedLive: true };
    } catch (err) {
      if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
    }
  }
  let liveAnchors = null;
  let liveBaseNorms = null;
  let liveBodyIndices = null;
  let liveFigRels = null;
  if (isDocxPath(abs)) {
    const br = createBridge({ dataDir: paths.dataDir });
    const parsed = await br.runPython('docx_bridge.py', ['parse', abs]);
    const sig = collectLiveDocxSignatures(parsed);
    liveAnchors = sig.anchors;
    liveBaseNorms = sig.baseNorms;
    liveBodyIndices = sig.bodyIndices;
    liveFigRels = sig.figRels;
  } else {
    const fullText = readFileSync(abs, 'utf8');
    const sig = collectLiveTextBlockSignatures(fullText, { isTex: extname(abs).toLowerCase() === '.tex' });
    liveAnchors = sig.anchors;
    liveBaseNorms = sig.baseNorms;
    liveFigRels = new Set(extractMarkdownImageRefs(fullText));
  }
  const propOut = clearStaleProposals(paths.proposalsPath, paths.stagedAssetsDir, {
    filePath: abs, clearAllPending, liveAnchors, liveBaseNorms, liveBodyIndices, liveFigRels,
  });
  const tagOut = cleanupStaleTagsForDocument(paths, {
    filePath: abs, liveAnchors, liveFigRels, clearOrphanTags,
  });
  return {
    ok: true,
    syncedLive: false,
    path: abs,
    clearAllPending,
    clearOrphanTags,
    ...propOut,
    clearedBlockTags: tagOut.clearedBlockTags,
    clearedFigureTags: tagOut.clearedFigureTags,
    revertedBlockTags: tagOut.revertedBlockTags,
    revertedFigureTags: tagOut.revertedFigureTags,
    clearedTagsCount: tagOut.clearedBlockTags.length + tagOut.clearedFigureTags.length,
  };
}

function inferDocKindFromPath(fp) {
  if (!fp) return '';
  const ext = extname(String(fp)).toLowerCase();
  if (ext === '.docx') return 'docx';
  if (ext === '.tex') return 'tex';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'md';
  return '';
}

const isCodexRuntimeInfo = (info) => isCodexLoopbackUrl(info && (info.url || `http://${info.host || '127.0.0.1'}:${info.port}`));

async function handleGetActiveContext(_args = {}, { mcpAppsEnabled: appsOn = false } = {}) {
  const paths = getDataPaths();
  const preferCodex = Boolean(appsOn) || process.env.MD_WORD_PREVIEW_MCP_APPS === '1';
  let active = preferCodex ? await findActiveInstance(paths.runtimePath, 2500, isCodexRuntimeInfo) : null;
  if (!active) active = await findActiveInstance(paths.runtimePath);
  if (active) {
    try {
      const res = await callInstanceApi(active, '/api/context', { method: 'GET', timeoutMs: 5000 });
      return {
        ok: true,
        syncedLive: true,
        hasLiveContext: Boolean(res.hasLiveContext),
        mode: active.mode,
        context: res.context,
      };
    } catch {}
  }
  const st = createBridge({ dataDir: paths.dataDir }).loadState();
  const lastFile = typeof st.lastFile === 'string' ? st.lastFile : '';
  return {
    ok: true,
    syncedLive: false,
    hasLiveContext: false,
    context: {
      filePath: lastFile,
      fileName: lastFile ? basename(lastFile) : '',
      docKind: inferDocKindFromPath(lastFile),
      mode: '',
      selection: '',
      selectionBlock: null,
      editingBlock: null,
      viewportBlock: null,
      openBlockCount: 0,
      openFigureCount: 0,
      pendingProposalCount: 0,
      host: '',
      updatedAt: '',
    },
    hint: '当前未检测到运行中的 PaperPane 侧栏实例，仅返回上次打开记录。',
  };
}

function tryListenPort(port) {
  return new Promise((resolveP) => {
    const s = createNetServer();
    s.unref();
    s.once('error', () => resolveP(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolveP(true)));
  });
}

async function findFreePreferredPort() {
  for (const p of getCodexPreferredPorts()) {
    if (await tryListenPort(p)) return p;
  }
  return 0;
}

let ensuringPreviewPromise = null;

async function ensureLocalPreviewInstance(filePath = '', { waitForRestartMs = 0 } = {}) {
  const paths = getDataPaths();
  let abs = '';
  if (filePath) {
    abs = assertSafeDocPath(filePath, paths.dataDir);
    if (!existsSync(abs) || !statSync(abs).isFile()) abs = '';
  }
  let inst = await findActiveInstance(paths.runtimePath, 2500, isCodexRuntimeInfo);
  if (!inst && waitForRestartMs > 0 && !ensuringPreviewPromise) {
    const deadline = Date.now() + waitForRestartMs;
    while (!inst && !ensuringPreviewPromise && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      inst = await findActiveInstance(paths.runtimePath, 500, isCodexRuntimeInfo);
    }
  }
  if (!inst) {
    if (!ensuringPreviewPromise) {
      ensuringPreviewPromise = (async () => {
        const existing = await findActiveInstance(paths.runtimePath, 600, isCodexRuntimeInfo);
        if (existing) return existing;
        const port = await findFreePreferredPort();
        const tok = randomBytes(12).toString('hex');
        const childArgs = [
          CORE_SERVER_ENTRY, '--host', '127.0.0.1', '--port', String(port),
          '--mode', 'standalone', '--token', tok, '--data-dir', paths.dataDir,
        ];
        const child = spawn(process.execPath, childArgs, { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const cand = await findActiveInstance(paths.runtimePath, 600, port === 0 ? null : isCodexRuntimeInfo);
          if (cand) return cand;
        }
        return null;
      })().finally(() => {
        ensuringPreviewPromise = null;
      });
    }
    inst = await ensuringPreviewPromise;
  }
  if (!inst) {
    throw Object.assign(
      new Error('本地 PaperPane 服务启动超时（请检查 Node.js 与端口权限）'),
      { isStartupTimeout: true },
    );
  }
  const openUrl = new URL('/', inst.baseUrl);
  if (inst.token) openUrl.searchParams.set('token', inst.token);
  openUrl.searchParams.set('host', 'codex-app');
  if (abs) openUrl.searchParams.set('file', abs);
  return {
    ok: true,
    baseUrl: inst.baseUrl,
    token: inst.token || '',
    url: openUrl.toString(),
    filePath: abs,
    mode: inst.mode || 'standalone',
  };
}

function extractHostResourcePath(rpcMeta) {
  const res = rpcMeta && typeof rpcMeta === 'object' ? rpcMeta['openai/resource'] : null;
  return res && typeof res === 'object' && typeof res.path === 'string' ? res.path.trim() : '';
}

async function handleCodexAppEntrypoint(surface, args = {}, rpcMeta = null, includeSession = false) {
  const hostPath = extractHostResourcePath(rpcMeta);
  const rawPath = hostPath || (args && typeof args.file_path === 'string' ? args.file_path.trim() : '');
  const sess = await ensureLocalPreviewInstance(rawPath);
  const hostPathResolved = Boolean(hostPath && sess.filePath);
  const fileName = (args && args.file && args.file.name) || (args && args.file_name) || '';
  if (!includeSession) {
    return {
      ok: true,
      surface,
      opened: true,
      filePath: sess.filePath,
      fileName,
      hostPathResolved,
    };
  }
  return {
    ok: true,
    surface,
    baseUrl: sess.baseUrl,
    filePath: sess.filePath,
    hostPathResolved,
    file: args && args.file ? args.file : null,
    fileName,
    transport: 'mcp-rpc',
  };
}

function validateCodexRpcPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s || s.length > 4096 || /[\0\r\n]/.test(s) || !s.startsWith('/') || s.startsWith('//')) {
    throw new Error('非法的 PaperPane API 路径');
  }
  const u = new URL(s, 'http://127.0.0.1');
  if (u.origin !== 'http://127.0.0.1') throw new Error('禁止跨源代理请求');
  const okPath = u.pathname === '/health' || u.pathname === '/healthz' || u.pathname.startsWith('/api/');
  if (!okPath) throw new Error(`禁止访问非 API 路径: ${u.pathname}`);
  return u.pathname + u.search;
}

async function handleCodexRpcFetch(args = {}) {
  const method = String(args.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new Error(`不支持的 HTTP 方法: ${method}`);
  }
  const safePath = validateCodexRpcPath(args.path);
  const body = method === 'POST' && typeof args.body === 'string' ? args.body : undefined;
  const contentType = typeof args.contentType === 'string' && args.contentType.trim()
    ? args.contentType.trim()
    : (body !== undefined ? 'application/json' : '');

  const doOnce = async () => {
    const sess = await ensureLocalPreviewInstance('', { waitForRestartMs: 1200 });
    const headers = {};
    if (sess.token) headers['X-Sidecar-Token'] = sess.token;
    if (contentType && body !== undefined) headers['Content-Type'] = contentType;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 85000);
    try {
      const resp = await fetch(new URL(safePath, sess.baseUrl), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal: ctrl.signal,
      });
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 12 * 1024 * 1024) {
        return { ok: false, status: 413, error: '响应体超过 12MB 限制' };
      }
      const ct = resp.headers.get('content-type') || 'application/octet-stream';
      const isText = /^(?:application\/json|text\/|image\/svg\+xml)/i.test(ct);
      return {
        ok: true,
        status: resp.status,
        contentType: ct,
        ...(isText ? { bodyText: buf.toString('utf8') } : { bodyBase64: buf.toString('base64') }),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const isSafePost = method === 'GET' || /^\/api\/(?:context|file\/save|file\/resolve|docx\/patch|docx\/latex-to-omml|integrity\/config|integrity\/cancel)(?:$|\?)/.test(safePath);
  const isConnRefused = (err) => {
    if (!err) return false;
    if (err.code === 'ECONNREFUSED') return true;
    if (err.cause && err.cause.code === 'ECONNREFUSED') return true;
    if (err.cause && Array.isArray(err.cause.errors) && err.cause.errors.length > 0
      && err.cause.errors.every((e) => e && e.code === 'ECONNREFUSED')) return true;
    return /ECONNREFUSED/i.test(String(err.message || ''))
      || /ECONNREFUSED/i.test(String((err.cause && err.cause.message) || ''));
  };

  const retryDelays = [350, 650];
  let retriedAuth = false;
  for (let attempt = 0; ; ) {
    try {
      const out = await doOnce();
      if (out && out.status === 401 && !retriedAuth) {
        retriedAuth = true;
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      return out;
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('本地 PaperPane API 请求超时');
      if (err && err.isStartupTimeout) throw err;
      if (!isSafePost && !isConnRefused(err)) throw err;
      if (attempt >= retryDelays.length) throw err;
      await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      attempt += 1;
    }
  }
}

export async function executeTool(name, args = {}, rpcMeta = null, opts = {}) {
  const appsOn = typeof opts?.mcpAppsEnabled === 'boolean' ? opts.mcpAppsEnabled : mcpAppsEnabled;
  if (name === 'open_in_preview') return handleOpenInPreview(args);
  if (name === 'paperpane_open_file') return handleCodexAppEntrypoint('file', args, rpcMeta, false);
  if (name === 'paperpane_thread_editor') return handleCodexAppEntrypoint('thread', args, rpcMeta, false);
  if (name === 'paperpane_workspace') return handleCodexAppEntrypoint('global', args, rpcMeta, false);
  if (name === 'paperpane_bootstrap_session') return handleCodexAppEntrypoint(String(args.surface || 'file'), args, rpcMeta, true);
  if (name === 'paperpane_rpc_fetch') return handleCodexRpcFetch(args);
  if (name === 'list_figure_tags') return handleListFigureTags(args);
  if (name === 'update_figure_tag') return handleUpdateFigureTag(args);
  if (name === 'list_block_tags') return handleListBlockTags(args);
  if (name === 'update_block_tag') return handleUpdateBlockTag(args);
  if (name === 'create_snapshot') return handleCreateSnapshot(args);
  if (name === 'list_history') return handleListHistory(args);
  if (name === 'read_docx_blocks') return handleReadDocxBlocks(args);
  if (name === 'patch_docx_block') return handlePatchDocxBlock(args);
  if (name === 'apply_format_spec_to_docx') return handleApplyFormatSpecToDocx(args);
  if (name === 'list_revision_queue') return handleListRevisionQueue(args);
  if (name === 'submit_revision_proposal') return handleSubmitRevisionProposal(args);
  if (name === 'list_proposals') return handleListProposals(args);
  if (name === 'reply_proposal_feedback') return handleReplyProposalFeedback(args);
  if (name === 'dismiss_proposal') return handleDismissProposal(args);
  if (name === 'clear_stale_proposals') return handleClearStaleProposals(args);
  if (name === 'get_active_context') return handleGetActiveContext(args, { mcpAppsEnabled: appsOn });
  throw new Error(`Unknown tool: ${name}`);
}

export const SERVER_INSTRUCTIONS = [
  'PaperPane (md-word-preview) provides live side-pane preview and non-destructive in-place proposal review for .md, .tex, and .docx papers.',
  'Whenever the user refers to their currently open paper, highlighted/selected text, or currently viewed/edited paragraph in PaperPane without pasting it, call get_active_context first and use the returned filePath and selectionBlock.raw / bodyIndex / anchor (or editingBlock / viewportBlock) directly when calling submit_revision_proposal.',
  'MANDATORY rule for BOTH the Main Agent (主对话) and subagents: whenever the user requests local paragraph/table/figure edits ("改一下/优化这句/先改一下看看") or dispatches an Integrity "⚡ 降重"/"⚡ 降AI" rewrite while PaperPane is open, ALWAYS use submit_revision_proposal(worker_label="主对话" from the main chat, with clear rationale and base_text + proposed_text) — NEVER directly overwrite the source file or call patch_docx_block directly.',
  'Pre-existing tags are NOT required: anchor is auto-computed from base_text for .md/.tex blocks, and body_index targets .docx blocks directly.',
  'CRITICAL FOR .docx EQUATIONS & TABLES: for .docx paragraphs and table cells with inline equations, keep unchanged original formulas as ⟦公式k⟧ (preserving each exact original index k — cell-local starting at 1 inside tables — never renumber from 1), and write edited or newly added inline formulas directly as $...$; for standalone .docx math blocks (type="math", mathEditable=true), submit revised LaTeX or $$...$$ — PaperPane renders visual formula Diff cards in the sidebar and converts accepted $...$ / $$...$$ into native Word <m:oMath> in-place without recompiling .docx. When explicitly authorized to patch a .docx table directly via patch_docx_block, pass the 2D rows string array so untouched cells stay byte-identical.',
  'Only overwrite the source file directly when the user explicitly requests direct writes, large new drafts, or full-document rewrites — call create_snapshot(file_path, source="pre_ai") beforehand, and ALWAYS call clear_stale_proposals(file_path) afterwards to clear outdated pending proposals and orphan tags from the running sidebar.',
].join(' ');

export async function handleRuntimeRpc(msg, opts = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;
  const appsOn = typeof opts?.mcpAppsEnabled === 'boolean' ? opts.mcpAppsEnabled : mcpAppsEnabled;
  if (typeof opts?.mcpAppsEnabled === 'boolean') mcpAppsEnabled = appsOn;

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: getActiveTools(appsOn) } };
  }
  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: appsOn ? listUiResources() : [] } };
  }
  if (method === 'resources/read') {
    const uri = String((params && params.uri) || '').trim();
    const surface = resolveSurfaceByUri(uri);
    if (!surface) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown UI resource: ${uri}` } };
    }
    try {
      const html = buildCodexAppShellHtml({ surface });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{
            uri,
            mimeType: MCP_APP_MIME,
            text: html,
            _meta: buildUiResourceMeta('', surface),
          }],
        },
      };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: (err && err.message) || String(err) } };
    }
  }
  if (method === 'tools/call') {
    const toolName = params && params.name;
    const toolArgs = (params && params.arguments) || {};
    const rpcMeta = (params && params._meta) || null;
    try {
      const out = await executeTool(toolName, toolArgs, rpcMeta, { mcpAppsEnabled: appsOn });
      const isAppTool = typeof toolName === 'string' && toolName.startsWith('paperpane_');
      let textPayload = out;
      if (toolName === 'paperpane_bootstrap_session' && out && typeof out === 'object') {
        textPayload = { ok: out.ok, surface: out.surface, baseUrl: out.baseUrl, filePath: out.filePath, hostPathResolved: out.hostPathResolved };
      } else if (toolName === 'paperpane_rpc_fetch' && out && typeof out === 'object') {
        textPayload = { ok: out.ok, status: out.status, contentType: out.contentType || '' };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(textPayload, null, 2) }],
          ...(isAppTool && out && typeof out === 'object' ? { structuredContent: out } : {}),
          isError: Boolean(out && out.ok === false),
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: (err && err.message) || String(err) }) }],
          isError: true,
        },
      };
    }
  }
  if (hasId) {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  return null;
}
