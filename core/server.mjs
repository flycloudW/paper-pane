import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActiveContextStore } from './lib/active-context.mjs';
import {
  discoverAgentModels, discoverCodexWorkspaceRoots, loadAgentModelConfig,
  mutateCustomAgentModel, selectAgentModel,
} from './lib/agent-models.mjs';
import { handleSidecarAgentApi, isAgyAgentReady as isAgyAgentHostReady } from './lib/agy-agent-api.mjs';
import { UI_STATIC_FILES, listEnginePyFiles, listPublicWatchFiles } from './lib/asset-manifest.mjs';
import { computeBlockAnchor, listBlockTags, normalizeBlockRaw, upsertBlockTag } from './lib/block-tags.mjs';
import { clearBookmark, getBookmark, setBookmark } from './lib/bookmarks.mjs';
import { createBridge, extractMarkdownImageRefs, resolveResourceCandidate } from './lib/bridge.mjs';
import { CORE_DIR, ENGINE_DIR, PUBLIC_DIR, atomicWriteFileSync, isEntrypoint, normalizeConnectHost } from './lib/env.mjs';
import { assertDocPath, assertTextPath, cleanAssetRelPath, isDocxPath, listFigureTags, resolveFigureAbs, upsertFigureTag } from './lib/figure-tags.mjs';
import { createHistoryStore, saveHistorySettingsToState } from './lib/history.mjs';
import { HOT_RELOAD_EXIT_CODE, listBackendWatchFiles, startBackendWatcher } from './lib/hot-reload.mjs';
import {
  isAllowedHost, isAllowedOrigin, isLoopbackHostName,
  loadPreloadJs, readJson, sendJson, verifyToken,
} from './lib/http-helpers.mjs';
import { createIntegrityManager } from './lib/integrity-manager.mjs';
import { assertNoUnsafePath, assertOutsideDataDir as assertOutsideDataDirBase, resolveRealWithParent } from './lib/path-guard.mjs';
import {
  appendProposalFeedback, cleanupStaleTagsForDocument, cleanupSupersededTags,
  cleanupTagAfterProposalRemoved, clearStaleProposals, collectLiveDocxSignatures,
  collectLiveTextBlockSignatures, getProposalById, listProposals, locateAndSpliceTextBlock,
  markProposalStatus, readStagedImage, rejectProposal, stripDisplayMathDelimiters, submitProposal,
} from './lib/proposals.mjs';
import { clearRuntimeInfo, writeRuntimeInfo } from './lib/runtime-registry.mjs';

const ASSET_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml; charset=utf-8',
  '.bmp': 'image/bmp', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
};
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp']);
const WATCHED_UI_FILES = listPublicWatchFiles(PUBLIC_DIR);

function sha1Hex(data) {
  return createHash('sha1').update(data).digest('hex');
}

function getWatchedAssetFiles() {
  return [...WATCHED_UI_FILES, ...listEnginePyFiles(ENGINE_DIR)];
}

function computeUiAssetVersion() {
  const s = getWatchedAssetFiles().map((p) => {
    try { const st = statSync(p); return `${Math.round(st.mtimeMs)}:${st.size}`; } catch { return '0:0'; }
  }).join('|');
  return sha1Hex(s).slice(0, 12);
}

function computeTagsStamp(figFile, blkFile, propFile = '', bmkFile = '') {
  const one = (f) => {
    if (!f) return '0:0';
    try { const st = statSync(f); return `${Math.round(st.mtimeMs)}:${st.size}`; } catch { return '0:0'; }
  };
  return `${one(figFile)}|${one(blkFile)}|${one(propFile)}|${one(bmkFile)}`;
}

function computeAssetsStamp(mdPath, mdText) {
  const baseDir = dirname(resolve(String(mdPath)));
  const parts = [];
  for (const rel of extractMarkdownImageRefs(mdText)) {
    const abs = resolveResourceCandidate(baseDir, rel);
    try { const st = statSync(abs); parts.push(`${rel}:${Math.round(st.mtimeMs)}:${st.size}`); }
    catch { parts.push(`${rel}:0:0`); }
  }
  return parts.length ? sha1Hex(parts.join('\n')).slice(0, 12) : 'none';
}

const FORBIDDEN_FALLBACK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeMathmlFallbacks(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return out;
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 64) break;
    if (typeof k !== 'string' || !k || FORBIDDEN_FALLBACK_KEYS.has(k) || k.length > 4096 || k.includes('\0')) continue;
    if (typeof v !== 'string' || !v.trim() || v.length > 65536 || Buffer.byteLength(v, 'utf8') > 65536 || v.includes('\0')) continue;
    out[k] = v;
    count += 1;
  }
  return out;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (a === '--port' || a === '-p') opts.port = Number.parseInt(next(), 10);
    else if (a === '--host') opts.host = next();
    else if (a === '--file' || a === '-f') opts.file = next();
    else if (a === '--data-dir') opts.dataDir = next();
    else if (a === '--token') opts.token = next();
    else if (a === '--mode') opts.mode = next();
    else if (a === '--python') opts.python = next();
    else if (a === '--backend') opts.renderBackend = next();
    else if (a === '--no-registry') opts.registerRuntime = false;
    else if (a === '--retry-bind') opts.retryBind = true;
    else if (!a.startsWith('-') && !opts.file && /\.(md|markdown|tex|txt|docx)$/i.test(a)) opts.file = a;
  }
  return opts;
}

export async function startServer(options = {}) {
  const isAgyEnv = Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  const mode = options.mode || (isAgyEnv ? 'agy' : 'standalone');
  const host = options.host || process.env.MD_WORD_PREVIEW_HOST || '127.0.0.1';
  const rawPort = options.port !== undefined
    ? options.port
    : (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || '3789');
  const requestedPort = Number.parseInt(String(rawPort), 10);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`非法端口参数: ${rawPort}`);
  }
  const uiToken = options.token !== undefined
    ? String(options.token || '')
    : String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.MD_WORD_PREVIEW_TOKEN || '');
  if (!isLoopbackHostName(host) && !uiToken) {
    throw new Error(`禁止在非回环地址 (${host}) 无 --token 监听，请传入 --token`);
  }
  const initialFile = options.file ? resolve(String(options.file)) : '';
  const registerRuntime = options.registerRuntime !== false;
  const bootId = sha1Hex(`${process.pid}:${Date.now()}:${Math.random()}`).slice(0, 12);
  const inFlightMap = new Map();
  const docMutexMap = new Map();
  const latexOmmlCache = new Map();
  const LATEX_OMML_CACHE_MAX = 128;
  const fileLockKey = (p) => (process.platform === 'linux' ? resolve(String(p)) : resolve(String(p)).toLowerCase());
  const getInFlightFor = (p) => inFlightMap.get(fileLockKey(p)) || 0;
  const getTotalInFlight = () => { let s = 0; for (const v of inFlightMap.values()) s += v; return s; };
  async function withDocMutex(absPath, fn) {
    const k = fileLockKey(absPath);
    const prev = docMutexMap.get(k) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const next = prev.then(() => gate);
    docMutexMap.set(k, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (docMutexMap.get(k) === next) docMutexMap.delete(k);
    }
  }
  async function withInFlight(absPath, fn) {
    const k = fileLockKey(absPath);
    inFlightMap.set(k, (inFlightMap.get(k) || 0) + 1);
    try {
      return await fn();
    } finally {
      const n = (inFlightMap.get(k) || 1) - 1;
      if (n <= 0) inFlightMap.delete(k);
      else inFlightMap.set(k, n);
    }
  }

  const bridge = createBridge({
    dataDir: options.dataDir,
    pythonOverride: options.python,
    renderBackend: options.renderBackend,
  });
  await bridge.ensureInit();
  const history = createHistoryStore(bridge.paths.historyDir, {
    getSettings: () => bridge.loadState().historySettings,
  });
  const dataDirReal = resolveRealWithParent(bridge.paths.dataDir);
  const isAgyAgentReady = () => isAgyAgentHostReady({ mode, uiToken });
  function assertOutsideDataDir(absPath) {
    return assertOutsideDataDirBase(absPath, {
      dataDir: bridge.paths.dataDir,
      dataDirReal,
      errorMessage: '禁止通过文档接口访问插件内部数据目录',
    });
  }
  function assertUserTextPath(p) {
    return assertOutsideDataDir(assertTextPath(assertNoUnsafePath(p)));
  }
  function assertUserDocPath(p) {
    return assertOutsideDataDir(assertDocPath(assertNoUnsafePath(p)));
  }
  const activeContextStore = createActiveContextStore({
    dataDir: bridge.paths.dataDir,
    dataDirReal,
    mode,
  });
  if (initialFile && existsSync(initialFile)) {
    bridge.saveState({ lastFile: initialFile });
  }

  const preloadJs = loadPreloadJs(mode === 'agy' || isAgyEnv);
  const sseClients = new Set();
  function broadcast(eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(msg); } catch { sseClients.delete(res); }
    }
  }
  const keepalive = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
    }
  }, 25000);
  keepalive.unref();
  const integrityManager = createIntegrityManager({ bridge, dataDirReal, broadcast });

  function notifyRestarting(reason = 'hot-reload') {
    broadcast('server-restarting', { bootId, reason });
  }
  let assetWatcher = null;
  if (options.watchAssets !== false) {
    const requiredAssetFiles = getWatchedAssetFiles().filter((p) => existsSync(p));
    const areWatchedAssetsNonEmpty = () => {
      for (const p of requiredAssetFiles) {
        try {
          if (statSync(p).size <= 0) return false;
        } catch {
          return false;
        }
      }
      return true;
    };
    let lastAssetVer = computeUiAssetVersion();
    let pendingAssetVer = '';
    let assetStable = 0;
    const watchMs = Math.max(100, Number.parseInt(String(options.assetWatchIntervalMs || 1200), 10) || 1200);
    assetWatcher = setInterval(() => {
      const cur = computeUiAssetVersion();
      if (cur === lastAssetVer) {
        pendingAssetVer = '';
        assetStable = 0;
        return;
      }
      if (!areWatchedAssetsNonEmpty()) {
        pendingAssetVer = cur;
        assetStable = 0;
        return;
      }
      if (cur !== pendingAssetVer) {
        pendingAssetVer = cur;
        assetStable = 1;
        return;
      }
      if (++assetStable >= 2) {
        lastAssetVer = cur;
        pendingAssetVer = '';
        assetStable = 0;
        broadcast('asset-update', { bootId, assetVersion: cur });
      }
    }, watchMs);
    assetWatcher.unref();
  }

  const currentTagsStamp = () => computeTagsStamp(
    bridge.paths.figureTagsPath,
    bridge.paths.blockTagsPath,
    bridge.paths.proposalsPath,
    bridge.paths.bookmarksPath,
  );

  async function applySingleProposal(proposalId, { overrideText, mathmlFallbacks = {} } = {}) {
    const cleanFallbacks = sanitizeMathmlFallbacks(mathmlFallbacks);
    const initialProp = getProposalById(bridge.paths.proposalsPath, proposalId);
    if (initialProp.status !== 'pending_review') {
      throw Object.assign(new Error(`该提案状态为 ${initialProp.status}，不可重复采纳`), { statusCode: 400 });
    }
    const hasOverride = overrideText !== undefined;
    let effectiveOverride = '';
    if (hasOverride) {
      if (typeof overrideText !== 'string') {
        throw Object.assign(new Error('overrideText 必须为字符串'), { statusCode: 400 });
      }
      if (initialProp.targetKind === 'figure') {
        throw Object.assign(new Error('图片提案不支持文本微调覆写'), { statusCode: 400 });
      }
      if (overrideText.includes('\0')) {
        throw Object.assign(new Error('微调文本不可包含空字节'), { statusCode: 400 });
      }
      if (!overrideText.trim()) {
        throw Object.assign(new Error('微调文本不能为空'), { statusCode: 400 });
      }
      if (Buffer.byteLength(overrideText, 'utf8') > 200 * 1024) {
        throw Object.assign(new Error('微调文本长度超出 200KB 上限'), { statusCode: 413 });
      }
      effectiveOverride = overrideText.replace(/\r\n?/g, '\n');
    }
    const abs = assertUserDocPath(initialProp.mdPath);
    if (!existsSync(abs)) throw Object.assign(new Error(`目标文档不存在: ${abs}`), { statusCode: 404 });

    return withDocMutex(abs, () => withInFlight(abs, async () => {
      const prop = getProposalById(bridge.paths.proposalsPath, proposalId);
      if (prop.status !== 'pending_review') {
        throw Object.assign(new Error(`该提案状态已变更为 ${prop.status}，不可重复采纳`), { statusCode: 409, conflict: true });
      }
      const nextBodyText = hasOverride ? effectiveOverride : prop.proposedText;
      const acceptExtra = hasOverride
        ? { acceptedAt: new Date().toISOString(), acceptedText: nextBodyText, tweaked: true }
        : { acceptedAt: new Date().toISOString() };
      if (prop.targetKind === 'figure') {
        if (isDocxPath(abs)) {
          throw Object.assign(new Error('Word 内嵌图暂不支持直接二进制替换，请先保存候选图并在 Word 中替换'), { statusCode: 400 });
        }
        const targetImg = assertOutsideDataDir(prop.targetAbsPath);
        const targetExt = extname(targetImg).toLowerCase();
        if (!IMAGE_EXTS.has(targetExt)) {
          throw Object.assign(new Error(`拒绝覆盖非图片目标: ${targetExt || '(无扩展名)'}`), { statusCode: 403 });
        }
        const staged = readStagedImage(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, prop.id);
        if (staged.ext !== targetExt) {
          throw Object.assign(new Error(`候选新图格式 (${staged.ext}) 与目标图片 (${targetExt}) 不一致`), { statusCode: 400 });
        }
        if (existsSync(targetImg)) {
          const lst = lstatSync(targetImg);
          if (lst.isSymbolicLink() || !lst.isFile()) {
            throw Object.assign(new Error('禁止通过图片提案覆盖符号链接或非普通文件目标'), { statusCode: 403 });
          }
          const realImg = realpathSync(targetImg);
          assertOutsideDataDir(realImg);
          if (!IMAGE_EXTS.has(extname(realImg).toLowerCase())) {
            throw Object.assign(new Error('目标图片真实路径非合法图片类型'), { statusCode: 403 });
          }
          const bakDir = join(bridge.paths.stagedAssetsDir, 'backups');
          mkdirSync(bakDir, { recursive: true });
          try { copyFileSync(realImg, join(bakDir, `${Date.now()}_${basename(realImg)}`)); } catch {}
        }
        atomicWriteFileSync(targetImg, staged.buffer, null);
        try {
          upsertFigureTag(bridge.paths.figureTagsPath, { mdPath: abs, relSrc: prop.relSrc, status: 'none', note: '' });
        } catch {}
        const updated = markProposalStatus(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, prop.id, 'accepted', { acceptedAt: new Date().toISOString() });
        const ts = currentTagsStamp();
        broadcast('figure-tags-updated', { mdPath: abs, tagsStamp: ts, ts: Date.now() });
        broadcast('proposals-updated', { mdPath: abs, id: prop.id, status: 'accepted', tagsStamp: ts, ts: Date.now() });
        return { ok: true, proposal: updated.proposal, docKind: extname(abs).toLowerCase() === '.tex' ? 'tex' : 'md', refreshedImage: true, tagsStamp: ts };
      }

      if (isDocxPath(abs)) {
        const parsed = await bridge.runPython('docx_bridge.py', ['parse', abs]);
        const blks = parsed.blocks || [];
        const occCounts = new Map();
        const blkAnchors = blks.map((b) => {
          const base = computeBlockAnchor(b.raw || '', 0);
          const occ = occCounts.get(base) || 0;
          occCounts.set(base, occ + 1);
          return occ > 0 ? `${base}#${occ}` : base;
        });
        const isEditableTarget = (b) => Boolean(b && (b.editable !== false || (b.type === 'math' && b.mathEditable)));
        const matchesDocxBase = (b, baseText) => {
          if (!baseText) return true;
          const baseNorm = normalizeBlockRaw(baseText);
          if (!baseNorm) return true;
          if (normalizeBlockRaw(b.raw || '') === baseNorm) return true;
          if (b.type === 'math' && b.latex) {
            const baseMathNorm = normalizeBlockRaw(stripDisplayMathDelimiters(baseText));
            const blkMathNorm = normalizeBlockRaw(stripDisplayMathDelimiters(b.latex));
            if (baseMathNorm && blkMathNorm && baseMathNorm === blkMathNorm) return true;
          }
          return false;
        };
        let targetBlk = prop.bodyIndex >= 0 ? blks.find((b) => b.bodyIndex === prop.bodyIndex) : null;
        if (targetBlk && prop.baseText && !matchesDocxBase(targetBlk, prop.baseText)) {
          targetBlk = null;
        }
        if (!targetBlk && prop.anchor) {
          const ai = blkAnchors.indexOf(prop.anchor);
          if (ai >= 0) targetBlk = blks[ai];
          if (!targetBlk) {
            const mathAnchorHits = blks.filter((b) => {
              if (b.type !== 'math' || !b.mathEditable || !b.latex) return false;
              const ml = stripDisplayMathDelimiters(b.latex);
              if (!ml) return false;
              return (
                prop.anchor === computeBlockAnchor(ml, 0)
                || prop.anchor === computeBlockAnchor(`$$${ml}$$`, 0)
                || prop.anchor === computeBlockAnchor(`$$\n${ml}\n$$`, 0)
                || prop.anchor === computeBlockAnchor(`\\[${ml}\\]`, 0)
              );
            });
            if (mathAnchorHits.length === 1) targetBlk = mathAnchorHits[0];
          }
          if (targetBlk && prop.baseText && !matchesDocxBase(targetBlk, prop.baseText)) {
            targetBlk = null;
          }
        }
        if (!targetBlk && prop.baseText) {
          const hits = blks.filter((b) => isEditableTarget(b) && matchesDocxBase(b, prop.baseText));
          if (hits.length === 1) targetBlk = hits[0];
        }
        if (!targetBlk || !isEditableTarget(targetBlk)) {
          throw Object.assign(new Error('Word 原段落已被手动修改、受保护只读或无法唯一定位，已中止采纳以防误覆盖'), { statusCode: 409, conflict: true });
        }
        const prevBuf = readFileSync(abs);
        const prevHash = sha1Hex(prevBuf);
        history.createSnapshot(abs, {
          source: 'pre_ai', note: `采纳提案 ${prop.id}${hasOverride ? '（微调版）' : ''} 前自动备份`, rawBuffer: prevBuf, textMirror: parsed.plainText || '',
        });
        let patched;
        if (targetBlk.type === 'math' && targetBlk.mathEditable) {
          const nextLatex = stripDisplayMathDelimiters(nextBodyText);
          const trimmedNextBody = String(nextBodyText || '').trim();
          const mathmlFallback = (
            (Object.prototype.hasOwnProperty.call(cleanFallbacks, nextLatex) ? cleanFallbacks[nextLatex] : '')
            || (Object.prototype.hasOwnProperty.call(cleanFallbacks, trimmedNextBody) ? cleanFallbacks[trimmedNextBody] : '')
          );
          patched = await bridge.runPython('docx_bridge.py', ['patch', abs], JSON.stringify({
            expectedHash: prevHash,
            op: 'update_math',
            bodyIndex: targetBlk.bodyIndex,
            latex: nextLatex,
            ...(mathmlFallback ? { mathmlFallback } : {}),
          }));
        } else {
          const presets = bridge.listPresets();
          const preset = presets.find((x) => x.id === bridge.loadState().lastPresetId) || presets[0];
          patched = await bridge.runPython('docx_bridge.py', ['patch', abs], JSON.stringify({
            expectedHash: prevHash,
            op: 'update',
            bodyIndex: targetBlk.bodyIndex,
            text: nextBodyText,
            role: prop.role || '',
            spec: prop.role ? preset : null,
            enforceSpec: Boolean(prop.role),
            compileLatexMath: true,
            ...(Object.keys(cleanFallbacks).length ? { mathmlFallbacks: cleanFallbacks } : {}),
          }));
        }
        if (patched && patched.conflict) throw Object.assign(new Error(patched.error || '并发冲突'), { statusCode: 409, conflict: true });
        const nextBuf = readFileSync(abs);
        const nextHash = sha1Hex(nextBuf);
        history.onUserSave(abs, parsed.plainText || '', patched.plainText || '', nextHash, { prevBuffer: prevBuf, nextBuffer: nextBuf, source: 'ai_edit' });
        const targetIdx = blks.indexOf(targetBlk);
        const anchorsToClear = [];
        if (prop.anchor) anchorsToClear.push(prop.anchor);
        if (targetIdx >= 0 && blkAnchors[targetIdx] && blkAnchors[targetIdx] !== prop.anchor) {
          anchorsToClear.push(blkAnchors[targetIdx]);
        }
        for (const anc of anchorsToClear) {
          try {
            upsertBlockTag(bridge.paths.blockTagsPath, {
              mdPath: abs, anchor: anc, status: 'none', note: '',
            });
          } catch {}
        }
        const updated = markProposalStatus(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, prop.id, 'accepted', acceptExtra);
        const hc = history.getHistoryCount(abs);
        const hs = history.getHistoryStamp(abs);
        const ts = currentTagsStamp();
        broadcast('docx-updated', { path: abs, contentHash: nextHash, historyCount: hc, ts: Date.now() });
        broadcast('history-updated', { path: abs, count: hc, historyStamp: hs, source: 'ai_edit', ts: Date.now() });
        broadcast('block-tags-updated', { mdPath: abs, tagsStamp: ts, ts: Date.now() });
        broadcast('proposals-updated', { mdPath: abs, id: prop.id, status: 'accepted', tagsStamp: ts, ts: Date.now() });
        return {
          ok: true, proposal: updated.proposal, docKind: 'docx', path: abs, content: patched.plainText || '',
          docx: patched, contentHash: nextHash, mtimeMs: patched.mtimeMs, size: patched.size,
          historyCount: hc, historyStamp: hs, assetsStamp: `docx:${nextHash.slice(0, 12)}`, tagsStamp: ts,
        };
      }

      const prevText = readFileSync(abs, 'utf8');
      const spliced = locateAndSpliceTextBlock(prevText, { anchor: prop.anchor, baseText: prop.baseText, proposedText: nextBodyText });
      if (!spliced.ok) throw Object.assign(new Error(spliced.error), { statusCode: 409, conflict: true });
      history.createSnapshot(abs, { source: 'pre_ai', note: `采纳提案 ${prop.id}${hasOverride ? '（微调版）' : ''} 前自动备份` });
      atomicWriteFileSync(abs, spliced.nextText, 'utf8');
      const nextHash = sha1Hex(spliced.nextText);
      history.onUserSave(abs, prevText, spliced.nextText, nextHash, { source: 'ai_edit' });
      const st = statSync(abs);
      if (prop.anchor) {
        try {
          upsertBlockTag(bridge.paths.blockTagsPath, {
            mdPath: abs, anchor: prop.anchor, status: 'none', note: '',
          });
        } catch {}
      }
      const updated = markProposalStatus(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, prop.id, 'accepted', acceptExtra);
      const hc = history.getHistoryCount(abs);
      const hs = history.getHistoryStamp(abs);
      const ts = currentTagsStamp();
      broadcast('history-updated', { path: abs, count: hc, historyStamp: hs, source: 'ai_edit', ts: Date.now() });
      broadcast('block-tags-updated', { mdPath: abs, tagsStamp: ts, ts: Date.now() });
      broadcast('proposals-updated', { mdPath: abs, id: prop.id, status: 'accepted', tagsStamp: ts, ts: Date.now() });
      return {
        ok: true, proposal: updated.proposal, docKind: extname(abs).toLowerCase() === '.tex' ? 'tex' : 'md',
        path: abs, content: spliced.nextText, contentHash: nextHash, mtimeMs: st.mtimeMs, size: st.size,
        historyCount: hc, historyStamp: hs, assetsStamp: computeAssetsStamp(abs, spliced.nextText), tagsStamp: ts,
      };
    }));
  }

  async function revertDocxHunk(abs, id, hunkIndex, { baseHash = '', forceUnlock = false } = {}) {
    const prevBuf = readFileSync(abs);
    const prevHash = sha1Hex(prevBuf);
    if (baseHash && prevHash !== baseHash) {
      let prevTxt = '';
      try { prevTxt = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || ''; } catch {}
      history.onFileObserved(abs, prevTxt, prevHash, { inFlightSaves: 0, rawBuffer: prevBuf });
      return {
        status: 409,
        payload: {
          ok: false, conflict: true, error: '磁盘 .docx 已被外部或 AI 更新，请刷新后重试局部还原',
          path: abs, diskHash: prevHash, historyCount: history.getHistoryCount(abs),
        },
      };
    }
    const snapBlobPath = history.getSnapshotBlobPath(abs, id);
    if (!snapBlobPath) {
      return { status: 400, payload: { ok: false, error: '该历史快照缺少 Word 二进制副本，无法局部还原' } };
    }
    const docxDiff = await bridge.runPython('docx_bridge.py', ['diff-docx', snapBlobPath, abs]);
    const hunks = (docxDiff && Array.isArray(docxDiff.hunks)) ? docxDiff.hunks : [];
    if (hunkIndex < 0 || hunkIndex >= hunks.length) {
      return { status: 400, payload: { ok: false, error: `无效的差异块索引: ${hunkIndex}（共 ${hunks.length} 处差异）` } };
    }
    const hunk = hunks[hunkIndex];
    if (hunk.hardLocked) {
      return { status: 400, payload: { ok: false, hardLocked: true, error: hunk.lockReason || '该块为 Word 原生受保护对象，需使用整篇恢复' } };
    }
    if (!hunk.revertible) {
      return { status: 400, payload: { ok: false, error: hunk.lockReason || '该段落当前不支持局部还原，请使用整篇恢复' } };
    }
    if (hunk.softLocked && !forceUnlock) {
      return {
        status: 400,
        payload: { ok: false, softLocked: true, requiresForceUnlock: true, error: hunk.lockReason || '该段落包含超链接或特殊内联元素，请确认强制解锁后再局部还原' },
      };
    }
    let patchPayload = null;
    if (hunk.action === 'replace') {
      patchPayload = {
        expectedHash: prevHash, op: 'update', bodyIndex: hunk.curBodyIndex,
        text: hunk.snapText, ...(Array.isArray(hunk.snapRows) ? { rows: hunk.snapRows } : {}), forceUnlock,
      };
    } else if (hunk.action === 'delete_current') {
      patchPayload = { expectedHash: prevHash, op: 'delete', bodyIndex: hunk.curBodyIndex, forceUnlock };
    } else if (hunk.action === 'insert_from_snap') {
      patchPayload = { expectedHash: prevHash, op: 'insert_after', bodyIndex: hunk.insertAfterBodyIndex, text: hunk.snapText, role: hunk.snapRole || 'paragraph' };
    } else {
      return { status: 400, payload: { ok: false, error: `未知局部还原动作: ${hunk.action}` } };
    }
    let prevText = '';
    try { prevText = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || ''; } catch {}
    history.createSnapshot(abs, {
      source: 'restore_backup', note: '局部还原历史改动前自动备份', rawBuffer: prevBuf, textMirror: prevText,
    });
    const patched = await bridge.runPython('docx_bridge.py', ['patch', abs], JSON.stringify(patchPayload));
    if (patched && patched.conflict) return { status: 409, payload: { ok: false, ...patched } };
    const nextBuf = readFileSync(abs);
    const nextHash = sha1Hex(nextBuf);
    const snapEntry = history.listHistory(abs).entries.find((e) => e.id === id);
    const snapLabel = snapEntry ? snapEntry.label : id;
    history.createSnapshot(abs, {
      source: 'restore', label: `局部还原：${snapLabel}`,
      note: `仅还原第 ${hunkIndex + 1} 处段落差异（来自 ${id}）`,
      rawBuffer: nextBuf, textMirror: patched.plainText || '',
    });
    const hc = history.getHistoryCount(abs);
    const hs = history.getHistoryStamp(abs);
    broadcast('docx-updated', { path: abs, contentHash: nextHash, historyCount: hc, ts: Date.now() });
    broadcast('history-updated', { path: abs, count: hc, historyStamp: hs, source: 'restore', ts: Date.now() });
    return {
      status: 200,
      payload: {
        ok: true, docKind: 'docx', path: abs, docx: patched, content: patched.plainText || '',
        contentHash: nextHash, mtimeMs: patched.mtimeMs, size: patched.size,
        historyCount: hc, historyStamp: hs, assetsStamp: `docx:${nextHash.slice(0, 12)}`, revertedHunk: hunk,
      },
    };
  }

  async function handleApi(req, res, url, method) {
    const p = url.pathname;

    if (method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ bootId, mode, assetVersion: computeUiAssetVersion() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (method === 'GET' && p === '/api/bootstrap') {
      const state = bridge.loadState();
      const presets = bridge.listPresets();
      const agyAgentReady = isAgyAgentReady();
      const clientHost = String(url.searchParams.get('host') || '').trim();
      const modelCfg = loadAgentModelConfig(bridge.paths.statePath, () => state);
      return sendJson(res, 200, {
        ok: true, state, presets,
        capabilities: bridge.getCapabilities(),
        agentDispatch: {
          agyAgentApi: agyAgentReady,
          proposalCliPath: join(CORE_DIR, 'lib', 'proposal-cli.mjs'),
          selectedModel: modelCfg.selectedModel,
        },
        ...(clientHost === 'codex-app' ? { workspaceRoots: discoverCodexWorkspaceRoots() } : {}),
        initialFile, mode, bootId,
        assetVersion: computeUiAssetVersion(),
        dataDir: bridge.paths.dataDir,
      });
    }

    if (method === 'GET' && p === '/api/agent/models') {
      const refreshRaw = String(url.searchParams.get('refresh') || '').trim().toLowerCase();
      const forceRefresh = refreshRaw === '1' || refreshRaw === 'true';
      const clientHost = String(url.searchParams.get('host') || '').trim();
      const out = await discoverAgentModels({
        mode,
        clientHost,
        agyAgentReady: isAgyAgentReady(),
        statePath: bridge.paths.statePath,
        forceRefresh,
        loadCurrentState: () => bridge.loadState(),
      });
      return sendJson(res, 200, out);
    }

    if (method === 'POST' && p === '/api/agent/models/select') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
      }
      const clientHost = String(body.host || url.searchParams.get('host') || '').trim();
      const out = await selectAgentModel(bridge.paths.statePath, body.modelId, {
        mode,
        clientHost,
        agyAgentReady: isAgyAgentReady(),
        hostProvided: Boolean(body.hostProvided),
        loadCurrentState: () => bridge.loadState(),
      });
      return sendJson(res, 200, out);
    }

    if (method === 'POST' && p === '/api/agent/models/custom') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
      }
      const clientHost = String(body.host || url.searchParams.get('host') || '').trim();
      const out = await mutateCustomAgentModel(bridge.paths.statePath, body, {
        mode,
        clientHost,
        agyAgentReady: isAgyAgentReady(),
        loadCurrentState: () => bridge.loadState(),
      });
      return sendJson(res, 200, out);
    }

    if (method === 'GET' && p === '/api/capabilities') {
      return sendJson(res, 200, { ok: true, capabilities: bridge.getCapabilities(true) });
    }

    if (method === 'POST' && p === '/api/python/configure') {
      const body = await readJson(req);
      if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
        return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
      }
      const out = bridge.configurePythonPath(body || {});
      if (out.capabilities && out.capabilities.python && out.capabilities.pandoc && out.capabilities.lxml) {
        bridge.ensureInit({ caps: out.capabilities }).catch(() => {});
      }
      broadcast('capabilities-updated', {
        capabilities: out.capabilities,
        pythonPath: (out.state && out.state.pythonPath) || '',
        ts: Date.now(),
      });
      return sendJson(res, 200, out);
    }

    if (method === 'GET' && p === '/api/context') {
      const live = activeContextStore.get();
      if (live) {
        return sendJson(res, 200, { ok: true, context: live, hasLiveContext: true });
      }
      const state = bridge.loadState();
      const lastFile = typeof state.lastFile === 'string' ? state.lastFile : '';
      return sendJson(res, 200, {
        ok: true,
        context: activeContextStore.buildFallback(lastFile),
        hasLiveContext: false,
      });
    }

    if (method === 'POST' && p === '/api/context') {
      const body = await readJson(req, 512 * 1024);
      const context = activeContextStore.update(body);
      return sendJson(res, 200, { ok: true, context });
    }

    if (method === 'POST' && p === '/api/open-file') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      if (!existsSync(abs)) return sendJson(res, 404, { ok: false, error: `文件不存在: ${abs}` });
      bridge.saveState({ lastFile: abs });
      activeContextStore.resetForFile(abs);
      broadcast('open-file', { path: abs, source: body.source || 'api', ts: Date.now() });
      return sendJson(res, 200, { ok: true, path: abs, listeners: sseClients.size });
    }

    if (method === 'GET' && p === '/api/files') {
      const state = bridge.loadState();
      const rootParam = (url.searchParams.get('root') || '').trim();
      const clientHost = String(url.searchParams.get('host') || '').trim();
      const q = url.searchParams.get('q') || '';
      const codexRoots = clientHost === 'codex-app' ? discoverCodexWorkspaceRoots() : [];
      const hasValidRoot = Boolean(rootParam && existsSync(rootParam));
      const nextScanRoots = hasValidRoot
        ? [...new Set([rootParam, ...(state.scanRoots || [])])].slice(0, 8)
        : (state.scanRoots || []);
      if (hasValidRoot) {
        bridge.saveState({ scanRoots: nextScanRoots });
      }
      const availableRoots = [...new Set([state.lastFile ? dirname(state.lastFile) : '', ...nextScanRoots, ...codexRoots].filter(Boolean))];
      const roots = rootParam ? [rootParam] : availableRoots;
      return sendJson(res, 200, { ok: true, roots, availableRoots, files: bridge.scanMarkdownFiles(roots, q) });
    }

    if (method === 'GET' && p === '/api/file') {
      const abs = assertUserDocPath(url.searchParams.get('path'));
      if (!existsSync(abs)) return sendJson(res, 404, { ok: false, error: `文件不存在: ${abs}` });
      if (isDocxPath(abs)) {
        return await withDocMutex(abs, async () => {
          const parsed = await bridge.runPython('docx_bridge.py', ['parse', abs]);
          const rawBuf = readFileSync(abs);
          const bufHash = sha1Hex(rawBuf);
          const safeBuf = bufHash === parsed.fileHash ? rawBuf : null;
          if (safeBuf) history.onFileObserved(abs, parsed.plainText || '', bufHash, { inFlightSaves: getInFlightFor(abs), rawBuffer: safeBuf });
          bridge.saveState({ lastFile: abs });
          return sendJson(res, 200, {
            ok: true, docKind: 'docx', path: abs, content: parsed.plainText || '', docx: parsed,
            mtimeMs: parsed.mtimeMs, size: parsed.size, contentHash: parsed.fileHash,
            historyCount: history.getHistoryCount(abs),
            historyStamp: history.getHistoryStamp(abs),
            assetsStamp: `docx:${parsed.fileHash.slice(0, 12)}`,
            tagsStamp: currentTagsStamp(),
            assetVersion: computeUiAssetVersion(), bootId,
          });
        });
      }
      const content = readFileSync(abs, 'utf8');
      const st = statSync(abs);
      const contentHash = sha1Hex(content);
      history.onFileObserved(abs, content, contentHash, { inFlightSaves: getInFlightFor(abs) });
      bridge.saveState({ lastFile: abs });
      return sendJson(res, 200, {
        ok: true, docKind: extname(abs).toLowerCase() === '.tex' ? 'tex' : 'md',
        path: abs, content, mtimeMs: st.mtimeMs, size: st.size,
        contentHash,
        historyCount: history.getHistoryCount(abs),
        historyStamp: history.getHistoryStamp(abs),
        assetsStamp: computeAssetsStamp(abs, content),
        tagsStamp: currentTagsStamp(),
        assetVersion: computeUiAssetVersion(),
        bootId,
      });
    }

    if (method === 'GET' && p === '/api/file/stat') {
      const abs = assertUserDocPath(url.searchParams.get('path'));
      if (!existsSync(abs)) {
        return sendJson(res, 404, { ok: false, exists: false, bootId, assetVersion: computeUiAssetVersion() });
      }
      if (isDocxPath(abs)) {
        return await withDocMutex(abs, async () => {
          const rawBuf = readFileSync(abs);
          const st = statSync(abs);
          const contentHash = sha1Hex(rawBuf);
          if (contentHash !== history.getLastObservedHash(abs) && getInFlightFor(abs) === 0) {
            try {
              const ex = await bridge.runPython('docx_bridge.py', ['extract-text', abs]);
              if (ex.fileHash === contentHash) {
                history.onFileObserved(abs, ex.plainText || '', contentHash, { inFlightSaves: 0, rawBuffer: rawBuf });
              }
            } catch {}
          }
          return sendJson(res, 200, {
            ok: true, exists: true, docKind: 'docx', mtimeMs: st.mtimeMs, size: st.size,
            contentHash,
            historyCount: history.getHistoryCount(abs),
            historyStamp: history.getHistoryStamp(abs),
            assetsStamp: `docx:${contentHash.slice(0, 12)}`,
            tagsStamp: currentTagsStamp(),
            assetVersion: computeUiAssetVersion(), bootId,
          });
        });
      }
      const content = readFileSync(abs, 'utf8');
      const st = statSync(abs);
      const contentHash = sha1Hex(content);
      history.onFileObserved(abs, content, contentHash, { inFlightSaves: getInFlightFor(abs) });
      return sendJson(res, 200, {
        ok: true, exists: true, mtimeMs: st.mtimeMs, size: st.size,
        contentHash,
        historyCount: history.getHistoryCount(abs),
        historyStamp: history.getHistoryStamp(abs),
        assetsStamp: computeAssetsStamp(abs, content),
        tagsStamp: currentTagsStamp(),
        assetVersion: computeUiAssetVersion(),
        bootId,
      });
    }

    if (method === 'POST' && p === '/api/file/resolve') {
      const out = bridge.resolveDroppedTarget((await readJson(req)) || {});
      if (out && out.ok && out.path) assertOutsideDataDir(out.path);
      return sendJson(res, out.ok ? 200 : 404, out);
    }

    if (method === 'POST' && p === '/api/file/save') {
      const body = await readJson(req, 10 * 1024 * 1024);
      const abs = assertUserTextPath(body.path);
      if (typeof body.content !== 'string') {
        return sendJson(res, 400, { ok: false, error: '缺少字符串类型的 content 字段' });
      }
      const nextContent = body.content;
      return await withDocMutex(abs, () => withInFlight(abs, async () => {
        const prevDiskContent = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
        if (body.baseHash && !body.force) {
          if (prevDiskContent === null) {
            return sendJson(res, 409, { ok: false, conflict: true, error: '目标文件已在磁盘上被删除', path: abs, diskContent: '', diskHash: '' });
          }
          const diskHash = sha1Hex(prevDiskContent);
          if (diskHash !== body.baseHash && prevDiskContent !== nextContent) {
            history.onFileObserved(abs, prevDiskContent, diskHash, { inFlightSaves: 0 });
            const dst = statSync(abs);
            return sendJson(res, 409, {
              ok: false, conflict: true, error: '磁盘文件已被外部或 AI 更新',
              path: abs, diskContent: prevDiskContent, diskHash, mtimeMs: dst.mtimeMs, size: dst.size,
              historyCount: history.getHistoryCount(abs),
            });
          }
        }
        atomicWriteFileSync(abs, nextContent, 'utf8');
        const nextHash = sha1Hex(nextContent);
        history.onUserSave(abs, prevDiskContent, nextContent, nextHash);
        const st = statSync(abs);
        bridge.saveState({ lastFile: abs });
        return sendJson(res, 200, {
          ok: true, path: abs, mtimeMs: st.mtimeMs, size: st.size,
          contentHash: nextHash,
          historyCount: history.getHistoryCount(abs),
          historyStamp: history.getHistoryStamp(abs),
          assetsStamp: computeAssetsStamp(abs, nextContent),
        });
      }));
    }

    if (method === 'POST' && p === '/api/docx/patch') {
      const body = await readJson(req, 10 * 1024 * 1024);
      const abs = assertUserDocPath(body.path);
      if (!isDocxPath(abs)) return sendJson(res, 400, { ok: false, error: '该接口仅用于 .docx 文档' });
      if (!existsSync(abs)) return sendJson(res, 404, { ok: false, error: `Word 文档不存在: ${abs}` });
      let cleanRows;
      if (body.rows !== undefined && body.rows !== null) {
        if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > 500) {
          return sendJson(res, 400, { ok: false, error: 'rows 必须为 1~500 行的非空二维数组' });
        }
        cleanRows = [];
        for (const r of body.rows) {
          if (!Array.isArray(r) || r.length === 0 || r.length > 64) {
            return sendJson(res, 400, { ok: false, error: 'rows 每行必须为 1~64 列的非空数组' });
          }
          const cleanRow = [];
          for (const cell of r) {
            if (cell === null || cell === undefined) {
              cleanRow.push('');
            } else if (typeof cell === 'string' || typeof cell === 'number' || typeof cell === 'boolean') {
              const s = String(cell);
              if (s.includes('\0') || s.length > 32768) {
                return sendJson(res, 400, { ok: false, error: '表格单元格内容非法或超出长度上限' });
              }
              cleanRow.push(s);
            } else {
              return sendJson(res, 400, { ok: false, error: '表格单元格值必须为字符串或基本类型' });
            }
          }
          cleanRows.push(cleanRow);
        }
      }
      let cleanExtraOmmls;
      if (body.extraOmmls !== undefined && body.extraOmmls !== null) {
        const isPlainObj = typeof body.extraOmmls === 'object'
          && !Array.isArray(body.extraOmmls)
          && (Object.getPrototypeOf(body.extraOmmls) === Object.prototype || Object.getPrototypeOf(body.extraOmmls) === null);
        if (!isPlainObj) {
          return sendJson(res, 400, { ok: false, error: 'extraOmmls 必须为普通对象' });
        }
        const entries = Object.entries(body.extraOmmls);
        if (entries.length > 32) {
          return sendJson(res, 400, { ok: false, error: 'extraOmmls 条目数超过上限（最多 32 项）' });
        }
        const extraKeyRe = /^⟦(?:粘贴)?公式([1-9]\d?)⟧$/;
        cleanExtraOmmls = {};
        for (const [k, v] of entries) {
          if (!extraKeyRe.test(k) || typeof v !== 'string') {
            return sendJson(res, 400, { ok: false, error: `非法的 extraOmmls 键名或值类型: ${k}` });
          }
          if (Buffer.byteLength(v, 'utf8') > 65536) {
            return sendJson(res, 400, { ok: false, error: `extraOmmls 条目 ${k} 超过 64KB 安全上限` });
          }
          cleanExtraOmmls[k] = v;
        }
      }
      let cleanOmmlXml = '';
      let cleanMathLatex = '';
      let cleanMathmlFallback = '';
      const cleanMathmlFallbacks = sanitizeMathmlFallbacks(body.mathmlFallbacks);
      if (body.op === 'update_math') {
        if (typeof body.ommlXml === 'string' && body.ommlXml.trim()) {
          if (Buffer.byteLength(body.ommlXml, 'utf8') > 65536) {
            return sendJson(res, 400, { ok: false, error: 'ommlXml 超过 64KB 安全上限' });
          }
          cleanOmmlXml = body.ommlXml;
        } else if (typeof body.latex === 'string' && body.latex.trim()) {
          if (body.latex.includes('\0') || body.latex.length > 4096) {
            return sendJson(res, 400, { ok: false, error: 'latex 长度必须在 1~4096 字符之间且不含空字节' });
          }
          cleanMathLatex = body.latex;
          if (typeof body.mathmlFallback === 'string' && body.mathmlFallback.trim()) {
            if (body.mathmlFallback.includes('\0') || Buffer.byteLength(body.mathmlFallback, 'utf8') > 65536) {
              return sendJson(res, 400, { ok: false, error: 'mathmlFallback 超过 64KB 安全上限或含非法空字节' });
            }
            cleanMathmlFallback = body.mathmlFallback;
          }
        } else {
          return sendJson(res, 400, { ok: false, error: 'update_math 缺少有效的 ommlXml 或 latex 字符串' });
        }
      }
      let mergePayload = null;
      if (body.op === 'merge_paragraphs') {
        const dragMerge = Boolean(body.dragMerge);
        const placement = body.placement ? String(body.placement) : 'append';
        if (placement !== 'append' && placement !== 'prepend') {
          return sendJson(res, 400, { ok: false, error: 'merge_paragraphs 的 placement 必须为 "append" 或 "prepend"' });
        }
        const idxValid = Number.isInteger(body.bodyIndex)
          && Number.isInteger(body.mergeBodyIndex)
          && body.bodyIndex >= 0
          && body.mergeBodyIndex >= 0
          && (dragMerge ? (body.mergeBodyIndex !== body.bodyIndex) : (body.mergeBodyIndex > body.bodyIndex));
        if (!idxValid) {
          return sendJson(res, 400, { ok: false, error: 'merge_paragraphs 需要有效的段落索引 (bodyIndex, mergeBodyIndex)' });
        }
        const rawSide = body.editedSide === undefined || body.editedSide === null ? '' : body.editedSide;
        if (typeof rawSide !== 'string' || !['', 'first', 'second'].includes(rawSide)) {
          return sendJson(res, 400, { ok: false, error: 'editedSide 必须为空字符串、"first" 或 "second"' });
        }
        mergePayload = {
          mergeBodyIndex: body.mergeBodyIndex,
          editedSide: rawSide,
          ...(dragMerge ? { dragMerge: true, placement } : {}),
        };
      }
      let movePayload = null;
      if (body.op === 'move_block') {
        if (
          !Number.isInteger(body.bodyIndex)
          || !Number.isInteger(body.targetBodyIndex)
          || body.bodyIndex < 0
          || body.targetBodyIndex < 0
        ) {
          return sendJson(res, 400, { ok: false, error: 'move_block 需要有效的非负整数索引 (bodyIndex, targetBodyIndex)' });
        }
        if (body.position !== 'before' && body.position !== 'after') {
          return sendJson(res, 400, { ok: false, error: 'move_block 的 position 必须为 "before" 或 "after"' });
        }
        movePayload = { targetBodyIndex: body.targetBodyIndex, position: body.position };
      }
      return await withDocMutex(abs, () => withInFlight(abs, async () => {
        const prevBuf = readFileSync(abs);
        const prevHash = sha1Hex(prevBuf);
        const prevText = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || '';
        if (body.baseHash && !body.force && prevHash !== body.baseHash) {
          history.onFileObserved(abs, prevText, prevHash, { inFlightSaves: 0, rawBuffer: prevBuf });
          return sendJson(res, 409, {
            ok: false, conflict: true, error: '磁盘 .docx 已被外部或 AI 更新',
            path: abs, diskHash: prevHash, historyCount: history.getHistoryCount(abs),
          });
        }
        const presets = bridge.listPresets();
        const preset = body.presetId ? presets.find((x) => x.id === body.presetId) : null;
        const patched = await bridge.runPython('docx_bridge.py', ['patch', abs], JSON.stringify({
          expectedHash: body.force ? '' : (body.baseHash || prevHash),
          op: body.op || 'update',
          bodyIndex: body.bodyIndex,
          text: body.text,
          ...(cleanRows ? { rows: cleanRows } : {}),
          role: body.role || '',
          spec: preset || body.spec || null,
          enforceSpec: Boolean(body.enforceSpec),
          forceUnlock: Boolean(body.forceUnlock),
          ...(cleanExtraOmmls && Object.keys(cleanExtraOmmls).length ? { extraOmmls: cleanExtraOmmls } : {}),
          ...(body.compileLatexMath ? { compileLatexMath: true } : {}),
          ...(Object.keys(cleanMathmlFallbacks).length ? { mathmlFallbacks: cleanMathmlFallbacks } : {}),
          ...(cleanOmmlXml ? { ommlXml: cleanOmmlXml } : {}),
          ...(cleanMathLatex ? { latex: cleanMathLatex } : {}),
          ...(cleanMathmlFallback ? { mathmlFallback: cleanMathmlFallback } : {}),
          ...(mergePayload || {}),
          ...(movePayload || {}),
        }));
        if (patched && patched.conflict) {
          return sendJson(res, 409, { ok: false, ...patched });
        }
        const nextBuf = readFileSync(abs);
        const nextHash = sha1Hex(nextBuf);
        const isNoop = Boolean(patched && patched.noop);
        if (!isNoop) {
          const saveSrc = body.source === 'ai_edit' ? 'ai_edit' : 'user_save';
          history.onUserSave(abs, prevText, patched.plainText || '', nextHash, { prevBuffer: prevBuf, nextBuffer: nextBuf, source: saveSrc });
        }
        bridge.saveState({ lastFile: abs });
        const hc = history.getHistoryCount(abs);
        if (!isNoop) {
          broadcast('docx-updated', { path: abs, contentHash: nextHash, historyCount: hc, ts: Date.now() });
        }
        return sendJson(res, 200, {
          ok: true, ...(isNoop ? { noop: true } : {}), docKind: 'docx', path: abs, content: patched.plainText || '', docx: patched,
          contentHash: nextHash, mtimeMs: patched.mtimeMs, size: patched.size,
          historyCount: hc, historyStamp: history.getHistoryStamp(abs), assetsStamp: `docx:${nextHash.slice(0, 12)}`,
        });
      }));
    }

    if (method === 'POST' && p === '/api/docx/latex-to-omml') {
      const body = await readJson(req, 256 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
      }
      if (typeof body.latex !== 'string') {
        return sendJson(res, 400, { ok: false, error: '缺少字符串类型的 latex 参数' });
      }
      if (body.latex.includes('\0')) {
        return sendJson(res, 400, { ok: false, error: 'latex 参数包含非法空字节' });
      }
      const latex = body.latex.trim();
      if (!latex || latex.length > 4096) {
        return sendJson(res, 400, { ok: false, error: 'latex 长度必须在 1~4096 字符之间' });
      }
      const display = Boolean(body.display);
      const mathml = typeof body.mathml === 'string' ? body.mathml : '';
      if (mathml && Buffer.byteLength(mathml, 'utf8') > 65536) {
        return sendJson(res, 400, { ok: false, error: 'mathml 超过 64KB 安全上限' });
      }
      const cacheKey = `${display ? 'D' : 'I'}:${latex}:${mathml ? sha1Hex(mathml).slice(0, 12) : ''}`;
      const cached = latexOmmlCache.get(cacheKey);
      if (cached) {
        latexOmmlCache.delete(cacheKey);
        latexOmmlCache.set(cacheKey, cached);
        return sendJson(res, 200, cached);
      }
      try {
        const result = await bridge.runPython('docx_bridge.py', ['latex-to-omml'], JSON.stringify({ latex, display, mathml }), 30000);
        if (!result || result.ok !== true || typeof result.ommlXml !== 'string' || !result.ommlXml) {
          return sendJson(res, 400, { ok: false, error: (result && result.error) || 'LaTeX 转 Word 公式失败' });
        }
        const payload = { ok: true, ...result };
        if (latexOmmlCache.has(cacheKey)) latexOmmlCache.delete(cacheKey);
        latexOmmlCache.set(cacheKey, payload);
        while (latexOmmlCache.size > LATEX_OMML_CACHE_MAX) {
          const oldestKey = latexOmmlCache.keys().next().value;
          latexOmmlCache.delete(oldestKey);
        }
        return sendJson(res, 200, payload);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, {
          ok: false,
          error: err.message || String(err),
          ...(err && err.code ? { code: err.code } : {}),
        });
      }
    }

    if (method === 'POST' && p === '/api/docx/apply-spec') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      if (!isDocxPath(abs) || !existsSync(abs)) return sendJson(res, 404, { ok: false, error: `Word 文档不存在: ${abs}` });
      const presets = bridge.listPresets();
      const preset = body.spec || presets.find((x) => x.id === (body.presetId || bridge.loadState().lastPresetId)) || presets[0];
      if (!preset) return sendJson(res, 400, { ok: false, error: '未找到可用的学校/论文格式规范' });
      return await withDocMutex(abs, () => withInFlight(abs, async () => {
        const prevBuf = readFileSync(abs);
        const prevHash = sha1Hex(prevBuf);
        const prevText = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || '';
        if (body.baseHash && prevHash !== body.baseHash) {
          history.onFileObserved(abs, prevText, prevHash, { inFlightSaves: 0, rawBuffer: prevBuf });
          return sendJson(res, 409, {
            ok: false, conflict: true, error: '磁盘 .docx 已被外部或 AI 更新，请刷新后重试套用格式',
            path: abs, diskHash: prevHash, historyCount: history.getHistoryCount(abs),
          });
        }
        history.createSnapshot(abs, {
          source: 'format_backup',
          note: `套用规范「${preset.name || preset.id}」前自动备份`,
          rawBuffer: prevBuf,
          textMirror: prevText,
        });
        const applied = await bridge.runPython('docx_bridge.py', ['apply-spec', abs], JSON.stringify({ spec: preset, expectedHash: prevHash }));
        if (applied && applied.conflict) return sendJson(res, 409, { ok: false, ...applied });
        const nextBuf = readFileSync(abs);
        const nextHash = sha1Hex(nextBuf);
        history.onUserSave(abs, prevText, applied.plainText || '', nextHash, { prevBuffer: prevBuf, nextBuffer: nextBuf, source: body.source === 'ai_edit' ? 'ai_edit' : 'user_save' });
        const hc = history.getHistoryCount(abs);
        broadcast('docx-updated', { path: abs, contentHash: nextHash, historyCount: hc, ts: Date.now() });
        return sendJson(res, 200, {
          ok: true, docKind: 'docx', path: abs, content: applied.plainText || '', docx: applied,
          contentHash: nextHash, mtimeMs: applied.mtimeMs, size: applied.size,
          historyCount: hc, historyStamp: history.getHistoryStamp(abs), presetName: preset.name || preset.id,
          assetsStamp: `docx:${nextHash.slice(0, 12)}`,
          formattedParagraphs: applied.formattedParagraphs || 0,
          formattedTables: applied.formattedTables || 0,
        });
      }));
    }

    if (method === 'POST' && p === '/api/docx/extract-spec') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      if (!isDocxPath(abs) || !existsSync(abs)) return sendJson(res, 404, { ok: false, error: `Word 文档不存在: ${abs}` });
      const extracted = await bridge.runPython('docx_bridge.py', ['extract-spec', abs]);
      if (body.saveAsPreset && extracted && extracted.spec) {
        const specToSave = { ...extracted.spec, name: body.name || extracted.spec.name };
        const saved = await bridge.saveSpecPreset(specToSave);
        bridge.saveState({ lastPresetId: saved.id });
        return sendJson(res, 200, { ok: true, ...extracted, preset: saved, presets: bridge.listPresets() });
      }
      return sendJson(res, 200, { ok: true, ...extracted });
    }

    if (method === 'GET' && p === '/api/docx/asset') {
      const baseAbs = assertUserDocPath(url.searchParams.get('base'));
      if (!isDocxPath(baseAbs) || !existsSync(baseAbs)) return sendJson(res, 404, { ok: false, error: 'Word 文档不存在' });
      const rel = String(url.searchParams.get('rel') || '').trim();
      const media = await bridge.runPython('docx_bridge.py', ['read-media', baseAbs, rel]);
      const headers = {
        'Content-Type': media.mime || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      };
      if (media.ext === '.svg') headers['Content-Security-Policy'] = 'sandbox';
      res.writeHead(200, headers);
      return res.end(Buffer.from(media.base64, 'base64'));
    }

    if (method === 'POST' && p === '/api/render') {
      const body = await readJson(req, 10 * 1024 * 1024);
      const abs = assertUserDocPath(body.path);
      if (!isDocxPath(abs) && typeof body.content === 'string' && body.saveBeforeRender) {
        const conflictResp = await withDocMutex(abs, () => withInFlight(abs, async () => {
          const prevDisk = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
          if (body.baseHash && prevDisk !== null) {
            const diskHash = sha1Hex(prevDisk);
            if (diskHash !== body.baseHash && prevDisk !== body.content) {
              history.onFileObserved(abs, prevDisk, diskHash, { inFlightSaves: 0 });
              const dst = statSync(abs);
              return {
                ok: false, conflict: true, error: '渲染前检测到磁盘文件已被外部更新',
                path: abs, diskContent: prevDisk, diskHash, mtimeMs: dst.mtimeMs, size: dst.size,
              };
            }
          }
          atomicWriteFileSync(abs, body.content, 'utf8');
          history.onUserSave(abs, prevDisk, body.content, sha1Hex(body.content));
          return null;
        }));
        if (conflictResp) return sendJson(res, 409, conflictResp);
      }
      const presetId = body.presetId || bridge.loadState().lastPresetId || 'cn-thesis';
      const dpi = Math.max(72, Math.min(600, Math.round(Number(body.dpi) || 150)));
      bridge.saveState({ lastFile: abs, lastPresetId: presetId, dpi });
      const result = await bridge.renderWithCache({ mdPath: abs, presetId, dpi, force: Boolean(body.force), backend: body.backend || '' });
      return sendJson(res, 200, result);
    }

    if (method === 'GET' && p === '/api/asset') {
      const baseAbs = assertUserTextPath(url.searchParams.get('base'));
      if (!existsSync(baseAbs)) return sendJson(res, 404, { ok: false, error: '基准文档不存在' });
      const rel = cleanAssetRelPath(url.searchParams.get('rel'), { alreadyDecoded: true });
      if (!rel || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return sendJson(res, 400, { ok: false, error: '非法图片路径' });
      const imgAbs = resolveResourceCandidate(dirname(baseAbs), rel);
      if (!existsSync(imgAbs) || !statSync(imgAbs).isFile()) return sendJson(res, 404, { ok: false, error: `图片不存在: ${imgAbs}` });
      const imgReal = realpathSync(imgAbs);
      const ext = extname(imgReal).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) return sendJson(res, 403, { ok: false, error: `禁止读取非图片目标: ${ext || '(无扩展名)'}` });
      const headers = {
        'Content-Type': ASSET_MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      };
      if (ext === '.svg') headers['Content-Security-Policy'] = 'sandbox';
      res.writeHead(200, headers);
      return res.end(readFileSync(imgReal));
    }

    if (method === 'GET' && p === '/api/page') {
      const cacheKey = url.searchParams.get('cacheKey') || '';
      const file = url.searchParams.get('file') || '';
      if (!/^[a-f0-9]{8,32}$/.test(cacheKey) || !/^page_\d{3}\.png$/.test(file)) {
        return sendJson(res, 400, { ok: false, error: '非法分页参数' });
      }
      const imgPath = join(bridge.paths.cacheDir, cacheKey, file);
      if (!existsSync(imgPath)) return sendJson(res, 404, { ok: false, error: '页面图片不存在' });
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(readFileSync(imgPath));
    }

    if (method === 'POST' && p === '/api/export') {
      const body = await readJson(req, 10 * 1024 * 1024);
      const abs = assertUserDocPath(body.path);
      if (!isDocxPath(abs) && typeof body.content === 'string' && body.saveBeforeExport) {
        const conflictResp = await withDocMutex(abs, () => withInFlight(abs, async () => {
          const prevDisk = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
          if (body.baseHash && prevDisk !== null) {
            const diskHash = sha1Hex(prevDisk);
            if (diskHash !== body.baseHash && prevDisk !== body.content) {
              history.onFileObserved(abs, prevDisk, diskHash, { inFlightSaves: 0 });
              const dst = statSync(abs);
              return {
                ok: false, conflict: true, error: '导出前检测到磁盘文件已被外部更新',
                path: abs, diskContent: prevDisk, diskHash, mtimeMs: dst.mtimeMs, size: dst.size,
              };
            }
          }
          atomicWriteFileSync(abs, body.content, 'utf8');
          history.onUserSave(abs, prevDisk, body.content, sha1Hex(body.content));
          return null;
        }));
        if (conflictResp) return sendJson(res, 409, conflictResp);
      }
      const safeExportPath = body.exportPath ? assertUserDocPath(body.exportPath) : '';
      const result = await bridge.exportDocxFile({
        mdPath: abs,
        presetId: body.presetId || bridge.loadState().lastPresetId,
        exportPath: safeExportPath,
        openInWord: Boolean(body.openInWord),
      });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && p === '/api/export-tex') {
      const body = await readJson(req, 10 * 1024 * 1024);
      const abs = assertUserTextPath(body.path);
      const safeExportPath = body.exportPath ? assertUserTextPath(body.exportPath) : '';
      const result = await bridge.exportTexFile({
        mdPath: abs,
        presetId: body.presetId || bridge.loadState().lastPresetId,
        exportPath: safeExportPath,
      });
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && p === '/api/presets/parse') {
      const body = await readJson(req, 2 * 1024 * 1024);
      const parsed = await bridge.runPython('format_builder.py', ['parse-text'], String(body.text || ''));
      return sendJson(res, 200, { ok: true, ...parsed });
    }

    if (method === 'POST' && p === '/api/presets/save-spec') {
      const body = await readJson(req);
      const saved = await bridge.saveSpecPreset(body.spec || body);
      bridge.saveState({ lastPresetId: saved.id });
      return sendJson(res, 200, { ok: true, preset: saved, presets: bridge.listPresets() });
    }

    if (method === 'POST' && p === '/api/presets/import-docx') {
      const body = await readJson(req, 25 * 1024 * 1024);
      let saved = bridge.importDocxPreset(body);
      try {
        const tplDocx = join(bridge.paths.presetsDir, `${saved.id}.docx`);
        const extracted = await bridge.runPython('docx_bridge.py', ['extract-spec', tplDocx]);
        if (extracted && extracted.spec) {
          const merged = { ...extracted.spec, ...saved, id: saved.id, kind: 'docx', matched_notes: extracted.matched_notes || [] };
          atomicWriteFileSync(join(bridge.paths.presetsDir, `${saved.id}.json`), JSON.stringify(merged, null, 2), 'utf8');
          saved = { ...merged, builtin: false, hasDocx: true };
        }
      } catch {}
      bridge.saveState({ lastPresetId: saved.id });
      return sendJson(res, 200, { ok: true, preset: saved, presets: bridge.listPresets() });
    }

    if (method === 'POST' && p === '/api/presets/import-latex') {
      const body = await readJson(req, 30 * 1024 * 1024);
      const saved = await bridge.importLatexPreset(body || {});
      bridge.saveState({ lastPresetId: saved.id });
      return sendJson(res, 200, { ok: true, preset: saved, presets: bridge.listPresets() });
    }

    if (method === 'POST' && p === '/api/presets/delete') {
      const body = await readJson(req);
      const out = bridge.deletePreset(body.id);
      return sendJson(res, 200, { ...out, presets: bridge.listPresets() });
    }

    if (method === 'GET' && p === '/api/figure-tags') {
      const fileParam = (url.searchParams.get('file') || '').trim();
      const statusParam = (url.searchParams.get('status') || '').trim();
      const out = listFigureTags(bridge.paths.figureTagsPath, { filePath: fileParam, status: statusParam });
      return sendJson(res, 200, { ok: true, ...out });
    }

    if (method === 'POST' && p === '/api/figure-tags') {
      const body = await readJson(req);
      const out = upsertFigureTag(bridge.paths.figureTagsPath, body || {});
      const tagsStamp = currentTagsStamp();
      broadcast('figure-tags-updated', { mdPath: body.mdPath || '', key: out.key, tag: out.tag, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ok: true, tagsStamp, ...out });
    }

    if (method === 'GET' && p === '/api/block-tags') {
      const fileParam = (url.searchParams.get('file') || '').trim();
      const statusParam = (url.searchParams.get('status') || '').trim();
      const out = listBlockTags(bridge.paths.blockTagsPath, { filePath: fileParam, status: statusParam });
      return sendJson(res, 200, { ok: true, ...out });
    }

    if (method === 'POST' && p === '/api/block-tags') {
      const body = await readJson(req);
      const out = upsertBlockTag(bridge.paths.blockTagsPath, body || {});
      const tagsStamp = currentTagsStamp();
      broadcast('block-tags-updated', { mdPath: body.mdPath || '', key: out.key, anchor: out.tag ? out.tag.anchor : (body.anchor || ''), tag: out.tag, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ok: true, tagsStamp, ...out });
    }

    if (method === 'GET' && p === '/api/bookmark') {
      const rawFile = String(url.searchParams.get('file') || '').trim();
      if (!rawFile) return sendJson(res, 400, { ok: false, error: '缺少 file 参数' });
      const abs = assertUserDocPath(rawFile);
      return sendJson(res, 200, { ok: true, tagsStamp: currentTagsStamp(), ...getBookmark(bridge.paths.bookmarksPath, abs) });
    }

    if (method === 'POST' && p === '/api/bookmark') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
      }
      const rawPath = String(body.mdPath || body.path || '').trim();
      if (!rawPath) return sendJson(res, 400, { ok: false, error: '缺少 mdPath 参数' });
      const abs = assertUserDocPath(rawPath);
      const out = body.clear === true
        ? clearBookmark(bridge.paths.bookmarksPath, abs)
        : setBookmark(bridge.paths.bookmarksPath, { ...body, mdPath: abs });
      const tagsStamp = currentTagsStamp();
      broadcast('bookmark-updated', { mdPath: abs, bookmark: out.bookmark, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ...out, tagsStamp });
    }

    if (method === 'GET' && p === '/api/proposals') {
      const fileParam = (url.searchParams.get('file') || '').trim();
      const statusParam = (url.searchParams.get('status') || '').trim();
      const out = listProposals(bridge.paths.proposalsPath, { filePath: fileParam, status: statusParam });
      return sendJson(res, 200, { ok: true, ...out });
    }

    if (method === 'POST' && p === '/api/proposals/submit') {
      const body = await readJson(req, 10 * 1024 * 1024);
      const abs = assertUserDocPath(body.mdPath);
      if (body.proposedImagePath) assertOutsideDataDir(body.proposedImagePath);
      if (String(body.targetKind || '').toLowerCase() === 'figure' && body.relSrc) {
        assertOutsideDataDir(resolveFigureAbs(abs, body.relSrc).absPath);
      }
      const out = submitProposal(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, { ...body, mdPath: abs });
      const prop = out.proposal;
      let figTagsChanged = false;
      let blkTagsChanged = false;
      if (prop.targetKind === 'figure' && prop.relSrc) {
        try { upsertFigureTag(bridge.paths.figureTagsPath, { mdPath: abs, relSrc: prop.relSrc, status: 'review' }); figTagsChanged = true; } catch {}
      } else if (prop.anchor) {
        try { upsertBlockTag(bridge.paths.blockTagsPath, { mdPath: abs, anchor: prop.anchor, rawText: prop.baseText || '', status: 'review' }); blkTagsChanged = true; } catch {}
      }
      const supClean = cleanupSupersededTags(bridge.paths, abs, prop, out.superseded);
      if (supClean.figureChanged) figTagsChanged = true;
      if (supClean.blockChanged) blkTagsChanged = true;
      const tagsStamp = currentTagsStamp();
      if (figTagsChanged) broadcast('figure-tags-updated', { mdPath: abs, tagsStamp, ts: Date.now() });
      if (blkTagsChanged) broadcast('block-tags-updated', { mdPath: abs, anchor: prop.anchor, tagsStamp, ts: Date.now() });
      broadcast('proposals-updated', { mdPath: abs, id: prop.id, status: prop.status, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ok: true, tagsStamp, ...out });
    }

    if (method === 'POST' && p === '/api/proposals/accept') {
      const body = await readJson(req, 4 * 1024 * 1024);
      const mathmlFallbacks = sanitizeMathmlFallbacks(body && body.mathmlFallbacks);
      const out = await applySingleProposal(body && body.id, {
        overrideText: body && Object.prototype.hasOwnProperty.call(body, 'overrideText') ? body.overrideText : undefined,
        mathmlFallbacks,
      });
      return sendJson(res, 200, out);
    }

    if (method === 'POST' && p === '/api/proposals/accept-all') {
      const body = await readJson(req, 6 * 1024 * 1024);
      const abs = assertUserDocPath(body && body.path);
      const pending = listProposals(bridge.paths.proposalsPath, { filePath: abs, status: 'pending_review' }).items;
      const sharedFallbacks = sanitizeMathmlFallbacks(body && body.mathmlFallbacks);
      const rawById = body && body.mathmlFallbacksById;
      const byIdMap = rawById && typeof rawById === 'object' && !Array.isArray(rawById)
        && (Object.getPrototypeOf(rawById) === Object.prototype || Object.getPrototypeOf(rawById) === null)
        ? rawById
        : null;
      const applied = [];
      const conflicts = [];
      let latestDoc = null;
      let refreshedImage = false;
      for (const item of pending) {
        try {
          const perIdFallbacks = byIdMap && Object.prototype.hasOwnProperty.call(byIdMap, item.id)
            ? sanitizeMathmlFallbacks(byIdMap[item.id])
            : null;
          const itemFallbacks = perIdFallbacks
            ? Object.assign(Object.create(null), sharedFallbacks, perIdFallbacks)
            : sharedFallbacks;
          const r = await applySingleProposal(item.id, { mathmlFallbacks: itemFallbacks });
          if (r && r.refreshedImage) refreshedImage = true;
          if (r && r.content !== undefined) latestDoc = r;
          applied.push(item.id);
        } catch (err) {
          conflicts.push({ id: item.id, anchor: item.anchor || item.relSrc || '', error: err.message || String(err) });
        }
      }
      return sendJson(res, 200, { ok: true, applied, conflicts, latest: latestDoc, latestDoc, refreshedImage, tagsStamp: currentTagsStamp() });
    }

    if (method === 'POST' && p === '/api/proposals/reject') {
      const body = await readJson(req);
      const out = rejectProposal(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, body && body.id, body && body.feedback);
      const prop = out.proposal;
      if (prop.targetKind === 'figure' && prop.relSrc) {
        try { upsertFigureTag(bridge.paths.figureTagsPath, { mdPath: prop.mdPath, relSrc: prop.relSrc, status: 'todo' }); } catch {}
        broadcast('figure-tags-updated', { mdPath: prop.mdPath, tagsStamp: currentTagsStamp(), ts: Date.now() });
      } else if (prop.anchor) {
        try { upsertBlockTag(bridge.paths.blockTagsPath, { mdPath: prop.mdPath, anchor: prop.anchor, status: 'todo' }); } catch {}
        broadcast('block-tags-updated', { mdPath: prop.mdPath, anchor: prop.anchor, tagsStamp: currentTagsStamp(), ts: Date.now() });
      }
      const tagsStamp = currentTagsStamp();
      broadcast('proposals-updated', { mdPath: prop.mdPath, id: prop.id, status: prop.status, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ok: true, tagsStamp, ...out });
    }

    if (method === 'POST' && p === '/api/proposals/dismiss') {
      const body = await readJson(req);
      const out = markProposalStatus(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, body && body.id, 'dismissed');
      const prop = out.proposal;
      const tagCleanup = cleanupTagAfterProposalRemoved(bridge.paths, prop);
      const tagsStamp = currentTagsStamp();
      if (tagCleanup.changed && tagCleanup.kind === 'figure') {
        broadcast('figure-tags-updated', { mdPath: prop.mdPath, tagsStamp, ts: Date.now() });
      } else if (tagCleanup.changed && tagCleanup.kind === 'block') {
        broadcast('block-tags-updated', { mdPath: prop.mdPath, anchor: prop.anchor, tagsStamp, ts: Date.now() });
      }
      broadcast('proposals-updated', { mdPath: prop.mdPath, id: prop.id, status: prop.status, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ok: true, tagsStamp, tagCleanup, ...out });
    }

    if (method === 'POST' && p === '/api/proposals/clear-stale') {
      const body = await readJson(req);
      const rawPath = String((body && (body.path || body.mdPath || body.filePath || body.file_path)) || '').trim();
      if (!rawPath) return sendJson(res, 400, { ok: false, error: '缺少目标文档路径 path / mdPath' });
      const abs = assertUserDocPath(rawPath);
      if (!existsSync(abs) || !statSync(abs).isFile()) return sendJson(res, 404, { ok: false, error: `文档不存在或不是文件: ${abs}` });
      const clearAllPending = Boolean(body && (body.clearAllPending || body.clear_all_pending));
      const clearOrphanTags = Boolean(body && (body.clearOrphanTags || body.clear_orphan_tags));
      return await withDocMutex(abs, async () => {
        let liveAnchors = null;
        let liveBaseNorms = null;
        let liveBodyIndices = null;
        let liveFigRels = null;
        if (isDocxPath(abs)) {
          const parsed = await bridge.runPython('docx_bridge.py', ['parse', abs]);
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
        const propOut = clearStaleProposals(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, {
          filePath: abs, clearAllPending, liveAnchors, liveBaseNorms, liveBodyIndices, liveFigRels,
        });
        const tagOut = cleanupStaleTagsForDocument(bridge.paths, {
          filePath: abs, liveAnchors, liveFigRels, clearOrphanTags,
        });
        const tagsStamp = currentTagsStamp();
        broadcast('proposals-updated', { mdPath: abs, action: 'clear-stale', clearedCount: propOut.clearedCount, tagsStamp, ts: Date.now() });
        broadcast('block-tags-updated', { mdPath: abs, tagsStamp, ts: Date.now() });
        broadcast('figure-tags-updated', { mdPath: abs, tagsStamp, ts: Date.now() });
        return sendJson(res, 200, {
          ok: true,
          path: abs,
          clearAllPending,
          clearOrphanTags,
          ...propOut,
          clearedBlockTags: tagOut.clearedBlockTags,
          clearedFigureTags: tagOut.clearedFigureTags,
          revertedBlockTags: tagOut.revertedBlockTags,
          revertedFigureTags: tagOut.revertedFigureTags,
          clearedTagsCount: tagOut.clearedBlockTags.length + tagOut.clearedFigureTags.length,
          tagsStamp,
        });
      });
    }

    if (method === 'POST' && p === '/api/proposals/feedback') {
      const body = await readJson(req);
      const out = appendProposalFeedback(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, body && body.id, body && body.role, body && body.text);
      const tagsStamp = currentTagsStamp();
      broadcast('proposals-updated', { mdPath: out.proposal.mdPath, id: out.proposal.id, status: out.proposal.status, tagsStamp, ts: Date.now() });
      return sendJson(res, 200, { ok: true, tagsStamp, ...out });
    }

    if (method === 'GET' && p === '/api/proposals/asset') {
      const id = String(url.searchParams.get('id') || '').trim();
      const staged = readStagedImage(bridge.paths.proposalsPath, bridge.paths.stagedAssetsDir, id);
      const headers = {
        'Content-Type': ASSET_MIME[staged.ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      };
      if (staged.ext === '.svg') headers['Content-Security-Policy'] = 'sandbox';
      res.writeHead(200, headers);
      return res.end(staged.buffer);
    }

    if (method === 'GET' && p === '/api/history') {
      const abs = assertUserDocPath(url.searchParams.get('path'));
      return sendJson(res, 200, { ok: true, ...history.listHistory(abs) });
    }

    if (method === 'GET' && p === '/api/history/diff') {
      const abs = assertUserDocPath(url.searchParams.get('path'));
      const id = String(url.searchParams.get('id') || '').trim();
      const compare = String(url.searchParams.get('compare') || 'prev').trim();
      if (!isDocxPath(abs)) {
        return await withDocMutex(abs, async () => {
          const curDisk = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
          const currentHash = curDisk !== null ? sha1Hex(curDisk) : '';
          const diff = history.getSnapshotDiff(abs, id, compare, { currentText: compare === 'current' ? curDisk : null });
          return sendJson(res, 200, { ok: true, docKind: 'text', currentHash, ...diff });
        });
      }
      return await withDocMutex(abs, async () => {
        const diskExists = existsSync(abs);
        const currentHash = diskExists ? sha1Hex(readFileSync(abs)) : '';
        let currentText = null;
        if (compare === 'current' && diskExists) {
          try { currentText = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || ''; } catch {}
        }
        const baseDiff = history.getSnapshotDiff(abs, id, compare, { currentText });
        if (compare === 'current' && diskExists) {
          const snapBlobPath = history.getSnapshotBlobPath(abs, id);
          if (snapBlobPath) {
            try {
              const docxDiff = await bridge.runPython('docx_bridge.py', ['diff-docx', snapBlobPath, abs]);
              if (docxDiff && docxDiff.ok && Array.isArray(docxDiff.hunks)) {
                const decorated = docxDiff.hunks.map((dh) => {
                  const sLines = dh.snapText ? String(dh.snapText).replace(/\r\n/g, '\n').split('\n') : [];
                  const cLines = dh.curText ? String(dh.curText).replace(/\r\n/g, '\n').split('\n') : [];
                  const idxNum = dh.curBodyIndex >= 0 ? dh.curBodyIndex + 1 : (dh.insertAfterBodyIndex >= 0 ? dh.insertAfterBodyIndex + 1 : dh.hunkIndex + 1);
                  const lines = [
                    ...sLines.map((t, k) => ({ type: 'del', oldLine: idxNum + k, newLine: null, text: t })),
                    ...cLines.map((t, k) => ({ type: 'add', oldLine: null, newLine: idxNum + k, text: t })),
                  ];
                  return { ...dh, oldStart: idxNum, newStart: idxNum, lines };
                });
                return sendJson(res, 200, {
                  ok: true, ...baseDiff, docKind: 'docx', currentHash,
                  hunks: decorated, docxHunks: decorated,
                  added: Number(docxDiff.added) || 0, removed: Number(docxDiff.removed) || 0,
                  totalHunks: decorated.length,
                });
              }
            } catch {}
          }
        }
        const fallbackHunks = (baseDiff.hunks || []).map((h) => ({ ...h, revertible: false }));
        return sendJson(res, 200, {
          ok: true, ...baseDiff, docKind: 'docx', currentHash,
          hunks: fallbackHunks, docxHunks: [], totalHunks: fallbackHunks.length,
        });
      });
    }

    if (method === 'POST' && p === '/api/history/snapshot') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      let rawBuffer = null;
      let textMirror = null;
      if (isDocxPath(abs) && existsSync(abs)) {
        rawBuffer = readFileSync(abs);
        try { textMirror = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || ''; } catch {}
      }
      const out = history.createSnapshot(abs, {
        source: String(body.source || 'manual'),
        label: String(body.label || ''),
        note: String(body.note || ''),
        rawBuffer,
        textMirror,
      });
      const hist = history.listHistory(abs);
      broadcast('history-updated', { path: abs, count: hist.count, historyStamp: history.getHistoryStamp(abs), source: out.entry?.source || 'manual', ts: Date.now() });
      return sendJson(res, 200, { ok: true, ...out, history: hist });
    }

    if (method === 'POST' && p === '/api/history/restore') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      const id = String(body.id || '').trim();
      return await withDocMutex(abs, () => withInFlight(abs, async () => {
        let currentText = null;
        if (isDocxPath(abs) && existsSync(abs)) {
          try { currentText = (await bridge.runPython('docx_bridge.py', ['extract-text', abs])).plainText || ''; } catch {}
        }
        const out = history.restoreSnapshot(abs, id, { currentText });
        const st = statSync(abs);
        const docxParsed = isDocxPath(abs) ? await bridge.runPython('docx_bridge.py', ['parse', abs]) : null;
        const hs = history.getHistoryStamp(abs);
        broadcast('history-updated', { path: abs, count: out.count, historyStamp: hs, source: 'restore', ts: Date.now() });
        return sendJson(res, 200, {
          ok: true, docKind: docxParsed ? 'docx' : undefined, path: abs,
          content: docxParsed ? (docxParsed.plainText || '') : out.content,
          docx: docxParsed || undefined,
          contentHash: out.contentHash, mtimeMs: st.mtimeMs, size: st.size, historyCount: out.count,
          historyStamp: hs,
          assetsStamp: docxParsed ? `docx:${out.contentHash.slice(0, 12)}` : computeAssetsStamp(abs, out.content),
        });
      }));
    }

    if (method === 'POST' && p === '/api/history/revert-hunk') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      if (!existsSync(abs)) return sendJson(res, 404, { ok: false, error: `文件不存在: ${abs}` });
      const id = String(body.id || '').trim();
      if (!id) return sendJson(res, 400, { ok: false, error: '缺少历史快照 id' });
      const rawIdx = body.hunkIndex;
      const isBadIdx = rawIdx === undefined || rawIdx === null || rawIdx === ''
        || typeof rawIdx === 'boolean' || Array.isArray(rawIdx) || typeof rawIdx === 'object';
      const hunkIndex = isBadIdx ? NaN : Number(rawIdx);
      if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
        return sendJson(res, 400, { ok: false, error: '缺少有效的差异块索引 hunkIndex' });
      }
      const baseHash = String(body.baseHash || '').trim();
      const forceUnlock = Boolean(body.forceUnlock);

      return await withDocMutex(abs, () => withInFlight(abs, async () => {
        if (isDocxPath(abs)) {
          const r = await revertDocxHunk(abs, id, hunkIndex, { baseHash, forceUnlock });
          return sendJson(res, r.status, r.payload);
        }
        const prevDisk = readFileSync(abs, 'utf8');
        const diskHash = sha1Hex(prevDisk);
        if (baseHash && diskHash !== baseHash) {
          history.onFileObserved(abs, prevDisk, diskHash, { inFlightSaves: 0 });
          const dst = statSync(abs);
          return sendJson(res, 409, {
            ok: false, conflict: true, error: '磁盘文件已被外部或 AI 更新，请刷新后重试局部还原',
            path: abs, diskContent: prevDisk, diskHash, mtimeMs: dst.mtimeMs, size: dst.size,
            historyCount: history.getHistoryCount(abs),
          });
        }
        let out;
        try {
          out = history.revertTextHunk(abs, id, hunkIndex, { expectedHash: diskHash, backupNote: '局部还原历史改动前自动备份' });
        } catch (err) {
          if (err && err.statusCode === 409) {
            return sendJson(res, 409, {
              ok: false, conflict: true, error: err.message, path: abs,
              diskHash: err.diskHash || diskHash, diskContent: err.diskContent ?? prevDisk,
            });
          }
          throw err;
        }
        const st = statSync(abs);
        const hs = history.getHistoryStamp(abs);
        broadcast('history-updated', { path: abs, count: out.count, historyStamp: hs, source: 'restore', ts: Date.now() });
        return sendJson(res, 200, {
          ok: true,
          docKind: extname(abs).toLowerCase() === '.tex' ? 'tex' : 'md',
          path: abs,
          content: out.content,
          contentHash: out.contentHash,
          mtimeMs: st.mtimeMs,
          size: st.size,
          historyCount: out.count,
          historyStamp: hs,
          assetsStamp: computeAssetsStamp(abs, out.content),
          revertedHunk: out.hunk,
        });
      }));
    }

    if (method === 'POST' && p === '/api/history/delete') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      const rawIds = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
      const ids = rawIds.map((x) => String(x || '').trim()).filter(Boolean);
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '缺少要删除的历史快照 id / ids' });
      return await withDocMutex(abs, async () => {
        const out = history.deleteSnapshots(abs, ids);
        if (!out.deletedIds.length) {
          return sendJson(res, 404, { ok: false, error: '未找到要删除的历史快照' });
        }
        broadcast('history-updated', { path: abs, count: out.count, historyStamp: history.getHistoryStamp(abs), source: 'delete', ts: Date.now() });
        return sendJson(res, 200, { ok: true, ...out });
      });
    }

    if (method === 'POST' && p === '/api/history/prune') {
      const body = await readJson(req);
      const abs = assertUserDocPath(body.path);
      return await withDocMutex(abs, async () => {
        const out = history.pruneHistory(abs, { keepLatest: body.keepLatest, keepPinned: Boolean(body.keepPinned) });
        if (out.removedCount > 0) {
          broadcast('history-updated', { path: abs, count: out.count, historyStamp: history.getHistoryStamp(abs), source: 'prune', ts: Date.now() });
        }
        return sendJson(res, 200, { ok: true, ...out });
      });
    }

    if (method === 'POST' && p === '/api/history/settings') {
      const body = await readJson(req);
      const rawPath = String(body.path || '').trim();
      const abs = rawPath ? assertUserDocPath(rawPath) : '';
      const settings = saveHistorySettingsToState(bridge.paths.statePath, body, () => bridge.loadState());
      if (abs && body.applyNow !== false) {
        return await withDocMutex(abs, async () => {
          const applied = history.applyRetentionLimits(abs);
          if (applied.removedCount > 0) {
            broadcast('history-updated', { path: abs, count: applied.count, historyStamp: history.getHistoryStamp(abs), source: 'settings_prune', ts: Date.now() });
          }
          return sendJson(res, 200, { ok: true, ...applied, settings });
        });
      }
      return sendJson(res, 200, { ok: true, settings });
    }

    if (p.startsWith('/api/integrity/')) {
      return await integrityManager.handleRoute(req, res, url, method);
    }

    if (method === 'POST' && p === '/api/state') {
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
      }
      if (Object.prototype.hasOwnProperty.call(body, 'pythonPath')) {
        const rawPy = body.pythonPath;
        if (typeof rawPy !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'pythonPath 必须为字符串' });
        }
        const trimmedPy = rawPy.trim();
        const cfg = bridge.configurePythonPath(
          trimmedPy === '' ? { action: 'clear', pythonPath: '' } : { pythonPath: rawPy },
        );
        if (cfg.capabilities && cfg.capabilities.python && cfg.capabilities.pandoc && cfg.capabilities.lxml) {
          bridge.ensureInit({ caps: cfg.capabilities }).catch(() => {});
        }
        broadcast('capabilities-updated', {
          capabilities: cfg.capabilities,
          pythonPath: (cfg.state && cfg.state.pythonPath) || '',
          ts: Date.now(),
        });
        const rest = { ...body };
        delete rest.pythonPath;
        const state = Object.keys(rest).length ? bridge.saveState(rest) : cfg.state;
        return sendJson(res, 200, { ok: true, state });
      }
      return sendJson(res, 200, { ok: true, state: bridge.saveState(body) });
    }

    return sendJson(res, 404, { ok: false, error: `Unknown API: ${p}` });
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = (req.method || 'GET').toUpperCase();
      if (!isAllowedHost(req, Boolean(uiToken))) return sendJson(res, 403, { ok: false, error: 'Forbidden Host' });

      if (method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
        return sendJson(res, 200, { ok: true, bootId, mode, assetVersion: computeUiAssetVersion() });
      }
      if (method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      if (method === 'GET' && url.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(preloadJs);
      }
      if (method === 'GET' && Object.prototype.hasOwnProperty.call(UI_STATIC_FILES, url.pathname)) {
        const entry = UI_STATIC_FILES[url.pathname];
        const hdrs = { 'Content-Type': entry.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
        if (entry.file === 'index.html') {
          let csp = "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'";
          const isAuthedCodexApp = url.searchParams.get('host') === 'codex-app' && Boolean(uiToken) && verifyToken(req, url, uiToken);
          if ((mode === 'standalone' || mode === 'cli-app') && !isAuthedCodexApp) {
            csp += "; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*";
          } else if (mode === 'vscode' && !isAuthedCodexApp) {
            csp += "; frame-ancestors 'self' vscode-webview: http://127.0.0.1:* http://localhost:*";
          }
          hdrs['Content-Security-Policy'] = csp;
          hdrs['Referrer-Policy'] = 'no-referrer';
        }
        res.writeHead(200, hdrs);
        return res.end(readFileSync(join(PUBLIC_DIR, entry.file), 'utf8'));
      }
      if (method === 'GET' && url.pathname.startsWith('/vendor/')) {
        const vendorRoot = realpathSync(resolve(PUBLIC_DIR, 'vendor'));
        let rel = url.pathname.slice('/vendor/'.length);
        try { rel = decodeURIComponent(rel); } catch { return sendJson(res, 400, { ok: false, error: 'Invalid vendor path' }); }
        if (isAbsolute(rel)) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
        const target = resolve(vendorRoot, rel);
        const lexRel = relative(vendorRoot, target);
        if (lexRel.startsWith('..') || isAbsolute(lexRel)) {
          return sendJson(res, 403, { ok: false, error: 'Forbidden' });
        }
        if (!existsSync(target) || statSync(target).isDirectory()) {
          return sendJson(res, 404, { ok: false, error: 'Vendor asset not found' });
        }
        const targetReal = realpathSync(target);
        const relCheck = relative(vendorRoot, targetReal);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
          return sendJson(res, 403, { ok: false, error: 'Forbidden' });
        }
        const ext = extname(targetReal).toLowerCase();
        res.writeHead(200, {
          'Content-Type': ASSET_MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(readFileSync(targetReal));
      }
      if (url.pathname.startsWith('/_sidecar/')) {
        if (!isAllowedOrigin(req, Boolean(uiToken))) return sendJson(res, 403, { ok: false, error: 'Forbidden Origin' });
        if (!verifyToken(req, url, uiToken)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return await handleSidecarAgentApi(req, res, url, method, { mode, uiToken });
      }
      if (url.pathname.startsWith('/api/')) {
        if (!isAllowedOrigin(req, Boolean(uiToken))) return sendJson(res, 403, { ok: false, error: 'Forbidden Origin' });
        if (!verifyToken(req, url, uiToken)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return await handleApi(req, res, url, method);
      }
      return sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, {
        ok: false,
        error: err.message || String(err),
        ...(err && err.code ? { code: err.code } : {}),
      });
    }
  });

  const bindDelays = options.retryBind && requestedPort > 0 ? [150, 300, 500, 700] : [];
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise((resolveP, rejectP) => {
        const onErr = (err) => { server.off('listening', onListen); rejectP(err); };
        const onListen = () => { server.off('error', onErr); resolveP(); };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(requestedPort, host);
      });
      break;
    } catch (err) {
      if (err && err.code === 'EADDRINUSE' && attempt < bindDelays.length) {
        await new Promise((r) => setTimeout(r, bindDelays[attempt]));
        continue;
      }
      throw err;
    }
  }
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const connectHost = normalizeConnectHost(host);
  const baseUrl = `http://${connectHost}:${actualPort}`;

  if (registerRuntime) {
    writeRuntimeInfo(bridge.paths.runtimePath, {
      pid: process.pid, host: connectHost, port: actualPort, token: uiToken,
      mode, url: baseUrl, dataDir: bridge.paths.dataDir,
      bootId, startedAt: new Date().toISOString(),
    });
  }

  let closed = false;
  async function close({ forceAllConnections = false } = {}) {
    if (closed) return;
    closed = true;
    integrityManager.shutdown();
    clearInterval(keepalive);
    if (assetWatcher) {
      clearInterval(assetWatcher);
      assetWatcher = null;
    }
    for (const r of sseClients) { try { r.end(); } catch {} }
    sseClients.clear();
    if (registerRuntime) clearRuntimeInfo(bridge.paths.runtimePath, process.pid, bootId);
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    if (forceAllConnections && typeof server.closeAllConnections === 'function') {
      try { server.closeAllConnections(); } catch {}
    }
    await new Promise((r) => server.close(r));
  }

  return {
    server, host: connectHost, listenHost: host, port: actualPort, url: baseUrl,
    token: uiToken, bootId, mode, bridge, broadcast, notifyRestarting, integrityManager,
    getInFlightSaves: getTotalInFlight, close,
  };
}

if (isEntrypoint(import.meta.url)) {
  const cli = parseCliArgs();
  const selfScript = fileURLToPath(import.meta.url);
  startServer(cli)
    .then((inst) => {
      console.log(`[md-word-preview] listening on ${inst.url} (mode=${inst.mode}, dataDir=${inst.bridge.paths.dataDir})`);
      let shuttingDown = false;
      const watcher = startBackendWatcher({
        files: listBackendWatchFiles(CORE_DIR),
        getInFlight: inst.getInFlightSaves,
        enabled: inst.mode !== 'test',
        onRestart: async () => {
          if (shuttingDown) return;
          shuttingDown = true;
          watcher.stop();
          const exitCode = inst.mode === 'vscode' ? HOT_RELOAD_EXIT_CODE : 0;
          const force = setTimeout(() => process.exit(exitCode), 3500);
          force.unref();
          inst.notifyRestarting('hot-reload');
          await new Promise((r) => setTimeout(r, 120));
          await Promise.race([
            inst.close({ forceAllConnections: true }).catch(() => {}),
            new Promise((r) => setTimeout(r, 2000)),
          ]);
          if (inst.mode === 'vscode') {
            process.exit(HOT_RELOAD_EXIT_CODE);
          }
          if (inst.mode === 'agy') {
            process.exit(0);
          }
          const respawnArgs = [
            selfScript,
            '--host', cli.host || inst.listenHost || inst.host,
            '--port', String(inst.port),
            '--mode', inst.mode,
            '--data-dir', inst.bridge.paths.dataDir,
            '--token', inst.token,
            '--retry-bind',
          ];
          if (cli.python) respawnArgs.push('--python', cli.python);
          if (cli.renderBackend) respawnArgs.push('--backend', cli.renderBackend);
          if (cli.registerRuntime === false) respawnArgs.push('--no-registry');
          const child = spawn(process.execPath, respawnArgs, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: process.env,
          });
          child.unref();
          process.exit(0);
        },
      });
      const onSignal = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        watcher.stop();
        inst.close().finally(() => process.exit(0));
      };
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, onSignal);
      }
    })
    .catch((err) => {
      console.error('[md-word-preview] start failed:', err);
      process.exit(1);
    });
}
