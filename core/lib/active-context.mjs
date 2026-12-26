import { basename, extname, resolve } from 'node:path';
import { assertNoUnsafePath, assertOutsideDataDir } from './path-guard.mjs';

const ALLOWED_CONTEXT_DOC_KINDS = new Set(['md', 'tex', 'docx']);
const ALLOWED_CONTEXT_MODES = new Set(['welcome', 'paper', 'edit', 'preview']);

function isPlainObj(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function capContextStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  return v.replace(/\0/g, '').slice(0, maxLen);
}

function toContextInt(v, fallback, min = Number.MIN_SAFE_INTEGER) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const n = Math.trunc(v);
    return n < min ? fallback : n;
  }
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) {
      const t = Math.trunc(n);
      return t < min ? fallback : t;
    }
  }
  return fallback;
}

export function inferContextDocKind(fp) {
  if (!fp) return '';
  const ext = extname(String(fp)).toLowerCase();
  if (ext === '.docx') return 'docx';
  if (ext === '.tex') return 'tex';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'md';
  return '';
}

function sanitizeInlineMaths(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  for (const item of rawList) {
    if (out.length >= 32) break;
    if (!isPlainObj(item)) continue;
    const idx = toContextInt(item.idx, 0, 1);
    if (idx < 1) continue;
    out.push({
      idx,
      latex: capContextStr(item.latex, 1024),
    });
  }
  return out;
}

export function sanitizeContextBlock(rawBlock, { allowDraft = false } = {}) {
  if (!isPlainObj(rawBlock)) return null;
  const out = {
    idx: toContextInt(rawBlock.idx, -1, -1),
    bodyIndex: toContextInt(rawBlock.bodyIndex, -1, -1),
    anchor: capContextStr(rawBlock.anchor, 128),
    blockType: capContextStr(rawBlock.blockType, 64),
    startLine: toContextInt(rawBlock.startLine, 0, 0),
    endLine: toContextInt(rawBlock.endLine, 0, 0),
    raw: capContextStr(rawBlock.raw, 8000),
  };
  const latex = capContextStr(rawBlock.latex, 4096);
  if (latex) out.latex = latex;
  const inlineMaths = sanitizeInlineMaths(rawBlock.inlineMaths);
  if (inlineMaths.length > 0) out.inlineMaths = inlineMaths;
  if (allowDraft) out.draftText = capContextStr(rawBlock.draftText, 8000);
  return out;
}

export function sanitizeActiveContext(body, { dataDir = '', dataDirReal = '', mode = '', defaultHost = '' } = {}) {
  if (!isPlainObj(body)) {
    throw Object.assign(new Error('请求体必须为 JSON 对象'), { statusCode: 400 });
  }
  const guardOpts = { dataDir, dataDirReal };
  let filePath = '';
  if (body.filePath !== undefined && body.filePath !== null) {
    if (typeof body.filePath !== 'string') {
      throw Object.assign(new Error('filePath 必须为字符串'), { statusCode: 400 });
    }
    const trimmedPath = assertNoUnsafePath(body.filePath);
    if (trimmedPath) {
      const checkedFull = assertOutsideDataDir(trimmedPath, guardOpts);
      const capped = checkedFull.length > 2048 ? checkedFull.slice(0, 2048) : checkedFull;
      if (capped !== checkedFull) assertOutsideDataDir(capped, guardOpts);
      filePath = capped;
    }
  }
  const fileName = capContextStr(body.fileName, 256) || (filePath ? capContextStr(basename(filePath), 256) : '');
  const hasRawDocKind = body.docKind !== undefined && body.docKind !== null && body.docKind !== '';
  const rawDocKind = typeof body.docKind === 'string' ? body.docKind.trim().toLowerCase() : '';
  const docKind = ALLOWED_CONTEXT_DOC_KINDS.has(rawDocKind)
    ? rawDocKind
    : (hasRawDocKind ? '' : inferContextDocKind(filePath));
  const rawViewMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : '';
  const viewMode = ALLOWED_CONTEXT_MODES.has(rawViewMode) ? rawViewMode : '';
  const rawHost = typeof body.host === 'string' ? body.host.trim() : '';
  const fallbackHost = String(defaultHost || mode || '');
  return {
    filePath,
    fileName,
    docKind,
    mode: viewMode,
    selection: capContextStr(body.selection, 2400),
    selectionBlock: sanitizeContextBlock(body.selectionBlock, { allowDraft: false }),
    editingBlock: sanitizeContextBlock(body.editingBlock, { allowDraft: true }),
    viewportBlock: sanitizeContextBlock(body.viewportBlock, { allowDraft: false }),
    openBlockCount: toContextInt(body.openBlockCount, 0, 0),
    openFigureCount: toContextInt(body.openFigureCount, 0, 0),
    pendingProposalCount: toContextInt(body.pendingProposalCount, 0, 0),
    host: capContextStr(rawHost, 32) || capContextStr(fallbackHost, 32),
    updatedAt: new Date().toISOString(),
  };
}

function fileKey(p) {
  return process.platform === 'linux' ? resolve(String(p)) : resolve(String(p)).toLowerCase();
}

export function createActiveContextStore({ dataDir = '', dataDirReal = '', mode = '', defaultHost = '' } = {}) {
  let activeContext = null;
  const fallbackHost = String(defaultHost || mode || '');
  const sanitize = (body) => sanitizeActiveContext(body, { dataDir, dataDirReal, mode, defaultHost: fallbackHost });

  return {
    inferContextDocKind,
    sanitizeContextBlock,
    sanitizeActiveContext: sanitize,
    get() {
      return activeContext;
    },
    buildFallback(lastFile = '') {
      const fp = typeof lastFile === 'string' ? lastFile : '';
      return {
        filePath: fp,
        fileName: fp ? capContextStr(basename(fp), 256) : '',
        docKind: inferContextDocKind(fp),
        mode: '',
        selection: '',
        selectionBlock: null,
        editingBlock: null,
        viewportBlock: null,
        openBlockCount: 0,
        openFigureCount: 0,
        pendingProposalCount: 0,
        host: capContextStr(fallbackHost, 32),
        updatedAt: '',
      };
    },
    update(body) {
      activeContext = sanitize(body);
      return activeContext;
    },
    resetForFile(filePath) {
      if (!activeContext) return null;
      const abs = resolve(String(filePath));
      if (!activeContext.filePath || fileKey(activeContext.filePath) !== fileKey(abs)) {
        activeContext = {
          ...activeContext,
          filePath: abs,
          fileName: capContextStr(basename(abs), 256),
          docKind: inferContextDocKind(abs),
          selection: '',
          selectionBlock: null,
          editingBlock: null,
          viewportBlock: null,
          openBlockCount: 0,
          openFigureCount: 0,
          pendingProposalCount: 0,
          updatedAt: new Date().toISOString(),
        };
      }
      return activeContext;
    },
  };
}
