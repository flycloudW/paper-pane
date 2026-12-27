// Zero-dependency OpenAI MCP Extensions / MCP Apps single-file runtime & entrypoint metadata for PaperPane.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UI_WATCH_FILES } from '../core/lib/asset-manifest.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, '..', 'core', 'public');

export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const MCP_UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

export const UI_SURFACES = Object.freeze({
  file: 'ui://paper-pane/file-v5',
  thread: 'ui://paper-pane/thread-v5',
  global: 'ui://paper-pane/global-v5',
});

export const PAPER_FILE_EXTENSIONS = Object.freeze(['.docx', '.md', '.tex']);
export const CODEX_LOOPBACK_PORTS = Object.freeze([3789, 3790, 3791, 3792, 3793]);

function makePaperIconUri(strokeColor) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="${strokeColor}" stroke-width="1.33" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 2.75h6.25L15.5 6.5v10.75a.75.75 0 0 1-.75.75h-9.25a.75.75 0 0 1-.75-.75V3.5a.75.75 0 0 1 .75-.75Z"/><path d="M11.5 2.75v4h4"/><path d="M7.25 10h5.5M7.25 13h5.5M7.25 15.75h3.5"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

export const PAPER_ICONS = Object.freeze([
  { src: makePaperIconUri('#18181B'), mimeType: 'image/svg+xml', theme: 'light' },
  { src: makePaperIconUri('#F4F4F5'), mimeType: 'image/svg+xml', theme: 'dark' },
]);

export function getCodexPreferredPorts() {
  const envPort = Number.parseInt(String(process.env.MD_WORD_PREVIEW_PORT || ''), 10);
  if (Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535 && !CODEX_LOOPBACK_PORTS.includes(envPort)) {
    return [envPort, ...CODEX_LOOPBACK_PORTS];
  }
  return [...CODEX_LOOPBACK_PORTS];
}

export function isCodexLoopbackUrl(baseUrl) {
  try {
    const u = new URL(String(baseUrl || '').trim());
    const port = Number.parseInt(u.port || '0', 10);
    const host = u.hostname.toLowerCase();
    const isLoop = host === '127.0.0.1' || host === 'localhost';
    return u.protocol === 'http:' && isLoop && getCodexPreferredPorts().includes(port);
  } catch {
    return false;
  }
}

export function buildUiResourceMeta() {
  const availableDisplayModes = ['fullscreen', 'inline'];
  const preferredDisplayMode = 'fullscreen';
  return {
    ui: {
      prefersBorder: false,
      availableDisplayModes,
      preferredDisplayMode,
      permissions: { clipboardWrite: {} },
      csp: { connectDomains: [], frameDomains: [], resourceDomains: [] },
    },
    'openai/ui': {
      availableDisplayModes,
      preferredDisplayMode,
    },
  };
}

export function listUiResources() {
  const meta = buildUiResourceMeta();
  return [
    { uri: UI_SURFACES.file, name: 'paperpane-file-viewer', title: 'PaperPane 论文编辑器', mimeType: MCP_APP_MIME, _meta: meta },
    { uri: UI_SURFACES.thread, name: 'paperpane-thread-pane', title: 'PaperPane 论文侧栏', mimeType: MCP_APP_MIME, _meta: meta },
    { uri: UI_SURFACES.global, name: 'paperpane-workspace', title: 'PaperPane 论文工作台', mimeType: MCP_APP_MIME, _meta: meta },
  ];
}

export function resolveSurfaceByUri(uri) {
  const s = String(uri || '').trim();
  for (const [surface, target] of Object.entries(UI_SURFACES)) {
    if (s === target) return surface;
    for (const v of ['v5', 'v4', 'v3', 'v2', 'v1']) {
      if (s === `ui://paper-pane/${surface}-${v}`) return surface;
    }
  }
  return '';
}

export function buildCodexAppTools() {
  const icons = [...PAPER_ICONS];
  const readonlyAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  return [
    {
      name: 'paperpane_open_file',
      title: 'PaperPane 论文编辑器',
      description: 'Open and edit a local Word (.docx), Markdown (.md), or LaTeX (.tex) paper inside Codex Desktop with format-locking, inline-diff proposals, and 1-to-1 subagent dispatch.',
      icons,
      annotations: readonlyAnn,
      inputSchema: {
        type: 'object',
        properties: {
          file: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              resourceUri: { type: 'string' },
            },
            required: ['name', 'resourceUri'],
          },
        },
        required: ['file'],
      },
      _meta: {
        ui: {
          resourceUri: UI_SURFACES.file,
          visibility: ['app'],
          entrypoints: [{ type: 'file', extensions: [...PAPER_FILE_EXTENSIONS] }],
        },
        'openai/ui': {
          entrypoints: [{ type: 'file', extensions: [...PAPER_FILE_EXTENSIONS] }],
        },
        'openai/iconStyle': 'monochrome',
      },
    },
    {
      name: 'paperpane_thread_editor',
      title: 'PaperPane 论文侧栏',
      description: 'Open the PaperPane live paper editor and AI proposal review workbench beside this Codex thread.',
      icons,
      annotations: readonlyAnn,
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Optional absolute path to a local .docx, .md, or .tex file to open immediately.' },
        },
      },
      _meta: {
        ui: { resourceUri: UI_SURFACES.thread, entrypoints: [{ type: 'thread' }] },
        'openai/ui': { entrypoints: [{ type: 'thread' }] },
        'openai/iconStyle': 'monochrome',
      },
    },
    {
      name: 'paperpane_workspace',
      title: 'PaperPane 论文工作台',
      description: 'Open the full PaperPane paper editing workspace from Codex primary navigation.',
      icons,
      annotations: readonlyAnn,
      inputSchema: { type: 'object', properties: {} },
      _meta: {
        ui: { resourceUri: UI_SURFACES.global, visibility: ['app'], entrypoints: [{ type: 'global' }] },
        'openai/ui': { entrypoints: [{ type: 'global' }] },
        'openai/iconStyle': 'monochrome',
      },
    },
    {
      name: 'paperpane_bootstrap_session',
      title: 'Bootstrap PaperPane local session',
      description: 'App-only helper called by the PaperPane Codex MCP App to start/reuse the local PaperPane service and resolve the active file path.',
      annotations: readonlyAnn,
      inputSchema: {
        type: 'object',
        properties: {
          file_name: { type: 'string' },
          file_path: { type: 'string' },
          surface: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'paperpane_rpc_fetch',
      title: 'PaperPane internal API bridge',
      description: 'App-only internal RPC tunnel allowing the sandboxed PaperPane MCP App UI to access local PaperPane APIs without browser loopback network access.',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST'] },
          path: { type: 'string' },
          body: { type: 'string' },
          contentType: { type: 'string' },
        },
        required: ['path'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ];
}

function safeInlineStyle(css) {
  return String(css || '').replace(/<\/style/gi, '<\\/style');
}

function safeInlineScript(js) {
  return String(js || '').replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function inlineCssWithFonts(relHref) {
  const cleanRel = String(relHref || '').replace(/^\/+/, '');
  const absPath = resolve(PUBLIC_DIR, cleanRel);
  if (!existsSync(absPath)) return '';
  const cssDir = dirname(absPath);
  let css = readFileSync(absPath, 'utf8');
  // Collapse KaTeX multi-format font src lists to inlined woff2 only (avoids missing .woff/.ttf 404s)
  css = css.replace(
    /src:url\(([^)]+\.woff2)\)\s*format\(["']woff2["']\)(?:\s*,\s*url\([^)]+\)\s*format\(["'][^"']+["']\))*/g,
    (full, relFont) => {
      const fPath = resolve(cssDir, relFont.replace(/^['"]|['"]$/g, ''));
      if (!existsSync(fPath)) return full;
      const b64 = readFileSync(fPath).toString('base64');
      return `src:url("data:font/woff2;base64,${b64}") format("woff2")`;
    }
  );
  // Inline Temml.woff2 or any standalone woff2 url(...)
  css = css.replace(/url\((['"]?)([^)'"]+\.woff2)\1\)/g, (full, _q, relFont) => {
    const fPath = resolve(cssDir, relFont);
    if (!existsSync(fPath)) return full;
    const b64 = readFileSync(fPath).toString('base64');
    return `url("data:font/woff2;base64,${b64}")`;
  });
  return safeInlineStyle(css);
}

const bundleCache = new Map();

function computePublicStamp() {
  return UI_WATCH_FILES.map((f) => {
    try { const st = statSync(join(PUBLIC_DIR, f)); return `${f}:${Math.round(st.mtimeMs)}:${st.size}`; } catch { return `${f}:0`; }
  }).join('|');
}

export function buildCodexAppShellHtml({ surface = 'file', title = '' } = {}) {
  const cleanSurface = String(surface || 'file').trim() || 'file';
  const stamp = `${cleanSurface}|${title || ''}|${computePublicStamp()}`;
  const cached = bundleCache.get(cleanSurface);
  if (cached && cached.stamp === stamp) return cached.html;

  const indexPath = join(PUBLIC_DIR, 'index.html');
  let html = readFileSync(indexPath, 'utf8');
  const preloadCode = safeInlineScript(`(${codexAppNativePreloadMain.toString()})(${JSON.stringify(cleanSurface)});`);
  const hostLayoutCss = ':root{--sa-top:0px;--sa-right:0px;--sa-bottom:0px;--sa-left:0px;--occ-bottom:0px;}'
    + 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}'
    + '.app{position:fixed!important;inset:var(--sa-top) var(--sa-right) calc(var(--sa-bottom) + var(--occ-bottom)) var(--sa-left)!important;width:auto!important;height:auto!important;}';

  if (title) {
    const safeT = String(title).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${safeT}</title>`);
  }
  html = html.replace(
    /<script\s+src=["']\/preload\.js["']\s*><\/script>/i,
    () => `<script>${preloadCode}</script>`
  );
  html = html.replace(
    /<link\s+rel=["']stylesheet["']\s+href=["'](\/[^"']+\.css)["']\s*\/?>/gi,
    (_m, href) => `<style data-inlined="${href}">${inlineCssWithFonts(href)}</style>`
  );
  html = html.replace(
    /<\/head>/i,
    () => `<style id="codexHostLayout">${hostLayoutCss}</style>\n</head>`
  );
  html = html.replace(
    /<script\s+src=["'](\/[^"']+\.js)["']\s*><\/script>/gi,
    (_m, src) => {
      const absJs = resolve(PUBLIC_DIR, src.replace(/^\/+/, ''));
      if (!existsSync(absJs)) return '';
      return `<script data-inlined="${src}">${safeInlineScript(readFileSync(absJs, 'utf8'))}</script>`;
    }
  );
  bundleCache.set(cleanSurface, { stamp, html });
  return html;
}

function codexAppNativePreloadMain(SURFACE) {
  window.__WORD_PREVIEW_HOST__ = 'codex-app';
  window.__WORD_PREVIEW_CODEX_SURFACE__ = SURFACE;
  window.__WORD_PREVIEW_CODEX_RPC__ = true;
  window.__WORD_PREVIEW_TOKEN__ = '';

  let rpcId = 1;
  const pending = new Map();
  let hostCaps = {};
  const hostCtx = {};
  let activeFilePath = '';
  let activeFileInput = null;
  let initializedDone = false;
  let bootStarted = false;
  let bootSeq = 0;
  const queuedNotifications = [];
  const openFileListeners = [];
  const hostCtxListeners = [];

  let resolveInit;
  const initPromise = new Promise((r) => { resolveInit = r; });
  let initialFileSettled = false;
  let resolveInitialFile;
  const initialFilePromise = new Promise((r) => { resolveInitialFile = r; });

  function settleInitialFile(payload) {
    if (initialFileSettled) return;
    initialFileSettled = true;
    resolveInitialFile(payload);
  }
  function fileBaseName(p) {
    const s = String(p || '').trim();
    return s ? (s.split(/[\\/]/).pop() || '') : '';
  }
  function postToHost(msg) {
    if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*');
  }
  function requestHost(method, params, timeoutMs = 25000) {
    const id = rpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error('Codex Host RPC timeout: ' + method));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      postToHost({ jsonrpc: '2.0', id, method, params });
    });
  }
  function notifyHost(method, params) {
    postToHost({ jsonrpc: '2.0', method, params });
  }
  function parseToolPayload(res) {
    if (!res || typeof res !== 'object') return null;
    if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
    const text = Array.isArray(res.content)
      ? res.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n')
      : '';
    try { return JSON.parse(text); } catch { return { ok: false, error: text || 'Empty tool response' }; }
  }
  function computeOccludingBottom() {
    const rects = Array.isArray(hostCtx['openai/occludingRects']) ? hostCtx['openai/occludingRects'] : [];
    let occBottom = 0;
    const vh = window.innerHeight || 0;
    for (const r of rects) {
      if (r && typeof r.y === 'number' && typeof r.width === 'number' && typeof r.height === 'number' && r.width > 0 && r.height > 0 && vh > 0 && r.y > vh * 0.55) {
        occBottom = Math.max(occBottom, Math.max(0, vh - r.y) + 8);
      }
    }
    return occBottom;
  }
  function applyHostContext(ctx) {
    if (ctx && typeof ctx === 'object') Object.assign(hostCtx, ctx);
    if (hostCtx.theme === 'dark' || hostCtx.theme === 'light') {
      document.documentElement.dataset.theme = hostCtx.theme;
      document.documentElement.style.colorScheme = hostCtx.theme;
    }
    if (hostCtx.safeAreaInsets) {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const px = Math.max(0, Number(hostCtx.safeAreaInsets[side]) || 0);
        document.documentElement.style.setProperty('--sa-' + side, px + 'px');
      }
    }
    const occBottom = computeOccludingBottom();
    document.documentElement.style.setProperty('--occ-bottom', occBottom + 'px');
    document.documentElement.style.setProperty('--codex-occ-bottom', occBottom + 'px');
    const snap = { theme: hostCtx.theme || '', capabilities: hostCaps, occludingBottom: occBottom };
    for (const fn of hostCtxListeners) { try { fn(snap); } catch {} }
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function rpcFetch(url, opts = {}) {
    await initPromise;
    const method = String((opts && opts.method) || 'GET').toUpperCase();
    let contentType = '';
    if (opts && opts.headers) {
      if (typeof Headers !== 'undefined' && opts.headers instanceof Headers) {
        contentType = opts.headers.get('Content-Type') || '';
      } else if (typeof opts.headers === 'object') {
        for (const [k, v] of Object.entries(opts.headers)) {
          if (k.toLowerCase() === 'content-type') contentType = String(v || '');
        }
      }
    }
    const body = opts && opts.body !== undefined && opts.body !== null
      ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
      : undefined;
    if (body !== undefined && !contentType) contentType = 'application/json';
    const raw = await requestHost('tools/call', {
      name: 'paperpane_rpc_fetch',
      arguments: {
        method: method === 'POST' ? 'POST' : 'GET',
        path: String(url || ''),
        ...(body !== undefined ? { body } : {}),
        ...(contentType ? { contentType } : {}),
      },
    }, 90000);
    const data = parseToolPayload(raw);
    if (!data || data.ok === false) {
      const errMsg = (data && data.error) || 'PaperPane MCP API 代理请求失败';
      return new Response(JSON.stringify({ ok: false, error: errMsg }), {
        status: Number(data && data.status) || 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    const status = Number(data.status) || 200;
    const ct = String(data.contentType || 'application/json; charset=utf-8');
    const payload = typeof data.bodyBase64 === 'string'
      ? base64ToBytes(data.bodyBase64)
      : String(data.bodyText !== undefined ? data.bodyText : '');
    return new Response(payload, { status, headers: { 'Content-Type': ct } });
  }

  async function bootstrapFromHost(explicitPath) {
    bootStarted = true;
    const mySeq = ++bootSeq;
    const args = { surface: SURFACE };
    if (explicitPath) args.file_path = explicitPath;
    if (activeFileInput && activeFileInput.name) args.file_name = activeFileInput.name;
    try {
      const raw = await requestHost('tools/call', { name: 'paperpane_bootstrap_session', arguments: args });
      if (mySeq !== bootSeq) return;
      const data = parseToolPayload(raw);
      const resolvedPath = String((data && data.filePath) || '').trim();
      if (resolvedPath) {
        activeFilePath = resolvedPath;
        const bn = fileBaseName(resolvedPath);
        if (bn) document.title = bn;
      }
      settleInitialFile({ filePath: resolvedPath, noRestoreLast: SURFACE === 'file' && !resolvedPath });
      if (resolvedPath) {
        for (const fn of openFileListeners) { try { fn(resolvedPath); } catch {} }
      }
    } catch {
      if (mySeq !== bootSeq) return;
      settleInitialFile({ filePath: '', noRestoreLast: SURFACE === 'file' });
    }
  }

  async function dispatchAgent({ prompt = '', mode = 'main' } = {}) {
    await initPromise;
    const text = String(prompt || '').trim();
    if (!text) return { ok: false, error: '派发内容为空' };
    const target = mode === 'new_conv' ? 'new' : 'active';
    const send = mode !== 'comment';
    const supportsOaiMsg = Boolean(hostCaps && hostCaps.experimental && hostCaps.experimental['openai/message']);
    if (hostCaps && Object.keys(hostCaps).length > 0 && !hostCaps.message && !supportsOaiMsg) {
      return { ok: false, error: '当前宿主未启用 ui/message 能力' };
    }
    if (!supportsOaiMsg && (target !== 'active' || !send)) {
      return { ok: false, error: '当前宿主不支持草稿填入或新开对话（openai/message）' };
    }
    try {
      const params = { role: 'user', content: [{ type: 'text', text }] };
      if (supportsOaiMsg) params._meta = { 'openai/message': { target, send } };
      await requestHost('ui/message', params);
      return { ok: true, channel: 'codex_ui_message', target, send };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  let lastCtxTimer = null;
  function updateModelContext(info = {}) {
    clearTimeout(lastCtxTimer);
    lastCtxTimer = setTimeout(() => {
      const hasCtxCap = Boolean(hostCaps && (hostCaps.updateModelContext || (hostCaps.experimental && hostCaps.experimental['openai/modelContext'])));
      if (!hasCtxCap) return;
      const src = (info && typeof info === 'object' && !Array.isArray(info)) ? info : {};
      const hasExplicitPath = Object.prototype.hasOwnProperty.call(src, 'filePath');
      if (hasExplicitPath) activeFilePath = typeof src.filePath === 'string' ? src.filePath.trim() : '';
      const filePath = (hasExplicitPath ? (typeof src.filePath === 'string' ? src.filePath : '') : activeFilePath).trim();
      const fileName = ((typeof src.fileName === 'string' && src.fileName.trim()) || fileBaseName(filePath)).trim();
      const structured = {
        app: 'paper-pane',
        surface: SURFACE,
        filePath: filePath || null,
        fileName: fileName || null,
        openBlocks: Number(src.openBlockCount) || 0,
        openFigures: Number(src.openFigureCount) || 0,
        pendingProposals: Number(src.pendingProposalCount) || 0,
      };
      const cleanDocKind = typeof src.docKind === 'string' ? src.docKind.trim() : '';
      if (cleanDocKind) structured.docKind = cleanDocKind.slice(0, 32);
      const rawSb = src.selectionBlock;
      if (rawSb && typeof rawSb === 'object' && !Array.isArray(rawSb)) {
        const sb = {};
        if (typeof rawSb.bodyIndex === 'number' && Number.isInteger(rawSb.bodyIndex) && rawSb.bodyIndex >= 0) {
          sb.bodyIndex = rawSb.bodyIndex;
        } else if (typeof rawSb.bodyIndex === 'string' && /^\d+$/.test(rawSb.bodyIndex.trim())) {
          const parsedIdx = Number.parseInt(rawSb.bodyIndex.trim(), 10);
          if (Number.isSafeInteger(parsedIdx) && parsedIdx >= 0) sb.bodyIndex = parsedIdx;
        }
        const anchor = typeof rawSb.anchor === 'string' ? rawSb.anchor.trim() : '';
        if (anchor) sb.anchor = anchor.slice(0, 128);
        const blockType = typeof rawSb.blockType === 'string' ? rawSb.blockType.trim() : '';
        if (blockType) sb.blockType = blockType.slice(0, 48);
        const heading = typeof rawSb.heading === 'string' ? rawSb.heading.trim() : '';
        if (heading) sb.heading = heading.slice(0, 120);
        if (Object.keys(sb).length > 0) structured.selectionBlock = sb;
      }
      const payload = { structuredContent: structured };
      const sel = typeof src.selection === 'string' ? src.selection.trim() : '';
      if (sel) {
        payload.content = [{ type: 'text', text: '当前 PaperPane 选区（' + (fileName || '当前文档') + '）：\n' + sel.slice(0, 1200), _meta: { 'openai/group': { title: 'PaperPane 论文上下文' } } }];
      } else if (hostCaps.updateModelContext && !hostCaps.updateModelContext.structuredContent && filePath) {
        payload.content = [{ type: 'text', text: 'PaperPane 当前文档：' + filePath + '（待改段落 ' + structured.openBlocks + '，待改插图 ' + structured.openFigures + '，待验收提案 ' + structured.pendingProposals + '）', annotations: { audience: ['assistant'] } }];
      }
      requestHost('ui/update-model-context', payload).catch(() => {});
    }, 220);
  }

  function handleHostNotification(msg) {
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-input') {
      const args = (msg.params && msg.params.arguments) || {};
      if (args.file && typeof args.file === 'object') {
        activeFileInput = args.file;
        if (args.file.name) document.title = String(args.file.name);
      }
      bootstrapFromHost(typeof args.file_path === 'string' ? args.file_path : '');
    } else if (msg.method === 'ui/notifications/tool-result') {
      if (!bootStarted) {
        const data = parseToolPayload(msg.params);
        bootstrapFromHost(SURFACE === 'file' ? '' : ((data && data.filePath) || ''));
      }
    }
  }

  window.addEventListener('resize', () => applyHostContext(null));
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const msg = e.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && msg.method === undefined) {
      const slot = pending.get(msg.id);
      if (!slot) return;
      pending.delete(msg.id);
      if (msg.error) slot.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else slot.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'ping' || msg.method === 'ui/resource-teardown') {
        postToHost({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        postToHost({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } });
      }
      return;
    }
    if (!initializedDone) { queuedNotifications.push(msg); return; }
    handleHostNotification(msg);
  });

  window.sidecar = {
    fetch: rpcFetch,
    ui: { setTabTitle: (t) => { if (t) document.title = String(t); } },
  };
  window.__WORD_PREVIEW_CODEX_BRIDGE__ = {
    surface: SURFACE,
    isNativeRpc: true,
    ready: () => initPromise,
    waitInitialFile: async () => {
      await initPromise;
      const waitMs = SURFACE === 'file' ? 3500 : 220;
      return Promise.race([
        initialFilePromise,
        new Promise((r) => setTimeout(() => r({ filePath: activeFilePath, noRestoreLast: SURFACE === 'file' && !activeFilePath }), waitMs)),
      ]);
    },
    onOpenFile: (fn) => { if (typeof fn === 'function') openFileListeners.push(fn); },
    onHostContext: (fn) => {
      if (typeof fn !== 'function') return;
      hostCtxListeners.push(fn);
      fn({ theme: hostCtx.theme || '', capabilities: hostCaps, occludingBottom: computeOccludingBottom() });
    },
    getHostContext: () => ({ theme: hostCtx.theme || '', capabilities: hostCaps, occludingBottom: computeOccludingBottom() }),
    dispatchAgent,
    updateModelContext,
    setTitle: (t) => { if (t) document.title = String(t); },
  };

  (async () => {
    try {
      const initRes = await requestHost('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'paper-pane', version: '2.4.4' },
        appCapabilities: { availableDisplayModes: ['fullscreen', 'inline'] },
      });
      hostCaps = (initRes && initRes.hostCapabilities) || {};
      applyHostContext((initRes && initRes.hostContext) || {});
      notifyHost('ui/notifications/initialized', {});
      initializedDone = true;
      resolveInit(true);
      while (queuedNotifications.length) handleHostNotification(queuedNotifications.shift());
    } catch {
      initializedDone = true;
      resolveInit(false);
      settleInitialFile({ filePath: '', noRestoreLast: SURFACE === 'file' });
    }
  })();
}
