#!/usr/bin/env node
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteFileSync,
  isEntrypoint,
  isValidPythonBasename,
  isWindowsStorePythonStub,
  resolveDataDir,
  resolveDataPaths,
} from '../../core/lib/env.mjs';
import { findActiveInstance } from '../../core/lib/runtime-registry.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const CORE_SRC = join(REPO_ROOT, 'core');
const MCP_SRC = join(REPO_ROOT, 'mcp');
const DEFAULT_TARGET_PLUGIN = join(homedir(), '.gemini', 'config', 'plugins', 'md-word-preview');
const SKIP = new Set(['__pycache__', 'cache', 'history', 'staged_assets', 'node_modules', '.git', 'state.json', 'figure-tags.json', 'block-tags.json', 'bookmarks.json', 'proposals.json', 'runtime.json']);
const ADAPTER_CONFIG_EXCLUDES = new Set(['sidecars/word-preview/sidecar.json', 'mcp_config.json']);

function lstatSafe(p) {
  if (!p) return null;
  try {
    return lstatSync(p);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function safeUnlinkOrRemove(target) {
  const lst = lstatSafe(target);
  if (!lst) return;
  if (lst.isSymbolicLink()) {
    try {
      unlinkSync(target);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      rmSync(target, { force: true });
    }
    return;
  }
  rmSync(target, { recursive: true, force: true });
}

function normalizePathForCompare(p) {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSubpath(candidatePath, rootPath) {
  const normRoot = normalizePathForCompare(rootPath);
  const normCandidate = normalizePathForCompare(candidatePath);
  const rel = relative(normRoot, normCandidate);
  if (!rel) return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\');
}

function assertPathInsideRoot(targetPath, rootDir) {
  if (!rootDir) return resolve(targetPath);
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  if (!isSubpath(absTarget, absRoot)) {
    throw new Error(`拒绝写入目标根目录之外的路径: ${absTarget}`);
  }
  const rootReal = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  if (normalizePathForCompare(absTarget) === normalizePathForCompare(absRoot)) {
    return rootReal;
  }
  let cur = dirname(absTarget);
  while (true) {
    const curLst = lstatSafe(cur);
    if (curLst) {
      let curReal;
      try {
        curReal = realpathSync(cur);
      } catch {
        throw new Error(`拒绝通过失效符号链接父目录写入: ${cur}`);
      }
      if (!isSubpath(curReal, rootReal)) {
        throw new Error(`拒绝通过符号链接逃逸目标根目录: ${absTarget} -> ${curReal}`);
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const targetLst = lstatSafe(absTarget);
  if (targetLst) {
    if (targetLst.isSymbolicLink()) {
      safeUnlinkOrRemove(absTarget);
    } else {
      let targetReal;
      try {
        targetReal = realpathSync(absTarget);
      } catch {
        throw new Error(`无法解析目标路径真实位置: ${absTarget}`);
      }
      if (!isSubpath(targetReal, rootReal)) {
        throw new Error(`拒绝写入目标根目录之外的路径: ${absTarget} -> ${targetReal}`);
      }
    }
  }
  return absTarget;
}

function ensureRealDirInsideRoot(dirPath, rootDir) {
  assertPathInsideRoot(dirPath, rootDir);
  const lst = lstatSafe(dirPath);
  if (lst && (lst.isSymbolicLink() || !lst.isDirectory())) {
    safeUnlinkOrRemove(dirPath);
  }
  mkdirSync(dirPath, { recursive: true });
}

function cleanPythonValue(raw) {
  let s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    apply: false,
    noWait: false,
    pythonPath: '',
    clearPython: false,
    targetDir: '',
    dataDir: '',
  };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] ?? '');
    const next = () => (i + 1 < list.length ? String(list[++i] ?? '') : '');
    if (a === '--apply') opts.apply = true;
    else if (a === '--no-wait') opts.noWait = true;
    else if (a === '--clear-python') opts.clearPython = true;
    else if (a === '--python') opts.pythonPath = next();
    else if (a.startsWith('--python=')) opts.pythonPath = a.slice('--python='.length);
    else if (a === '--target-dir') opts.targetDir = next();
    else if (a.startsWith('--target-dir=')) opts.targetDir = a.slice('--target-dir='.length);
    else if (a === '--data-dir') opts.dataDir = next();
    else if (a.startsWith('--data-dir=')) opts.dataDir = a.slice('--data-dir='.length);
  }
  return opts;
}

function readJsonSafe(filePath, rootDir = '') {
  if (!filePath) return null;
  const lst = lstatSafe(filePath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
  if (rootDir) {
    try {
      const rootReal = realpathSync(resolve(rootDir));
      const fileReal = realpathSync(resolve(filePath));
      if (!isSubpath(fileReal, rootReal)) return null;
    } catch {
      return null;
    }
  }
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readPythonFromSidecarJson(filePath, rootDir = '') {
  const parsed = readJsonSafe(filePath, rootDir);
  const raw = parsed?.env?.MD_WORD_PREVIEW_PYTHON;
  return typeof raw === 'string' ? cleanPythonValue(raw) : '';
}

export function readPythonFromMcpJson(filePath, rootDir = '') {
  const parsed = readJsonSafe(filePath, rootDir);
  const primary = parsed?.mcpServers?.['paper-pane']?.env?.MD_WORD_PREVIEW_PYTHON;
  const fallback = parsed?.mcpServers?.['md-word-preview']?.env?.MD_WORD_PREVIEW_PYTHON;
  const p1 = typeof primary === 'string' ? cleanPythonValue(primary) : '';
  if (p1) return p1;
  return typeof fallback === 'string' ? cleanPythonValue(fallback) : '';
}

function validateAgyPythonPath(rawPath, { checkExists = existsSync, platform = process.platform } = {}) {
  const rawStr = String(rawPath ?? '');
  if (/[\0\r\n]/.test(rawStr)) {
    return { ok: false, cleaned: '', message: '指定的 Python 路径包含非法控制字符' };
  }
  const cleaned = cleanPythonValue(rawStr);
  if (!cleaned) {
    return { ok: false, cleaned: '', message: '指定的 Python 路径为空' };
  }
  if (platform === 'win32' && /^[\\/]{2}/.test(cleaned)) {
    return { ok: false, cleaned, message: `拒绝使用 Windows UNC 或设备路径作为 Python 解释器: ${cleaned}` };
  }
  if (isWindowsStorePythonStub(cleaned, platform)) {
    return { ok: false, cleaned, message: `拒绝使用 Microsoft Store WindowsApps 占位符作为 Python 解释器: ${cleaned}` };
  }
  if (!isValidPythonBasename(cleaned)) {
    return { ok: false, cleaned, message: `指定的路径不是有效的 Python 可执行文件: ${cleaned}` };
  }
  let exists = false;
  try {
    exists = Boolean(checkExists(cleaned));
  } catch {
    exists = false;
  }
  if (!exists) {
    return { ok: false, cleaned, message: `指定的 Python 路径不存在: ${cleaned}` };
  }
  if (checkExists === existsSync) {
    let st;
    try {
      st = statSync(cleaned);
    } catch {
      return { ok: false, cleaned, message: `指定的 Python 路径不存在: ${cleaned}` };
    }
    if (!st.isFile()) {
      return { ok: false, cleaned, message: `指定的 Python 路径不是可执行文件（可能是目录）: ${cleaned}` };
    }
    let real;
    try {
      real = realpathSync(cleaned);
    } catch {
      return { ok: false, cleaned, message: `无法解析 Python 可执行文件真实路径: ${cleaned}` };
    }
    if (platform === 'win32' && /^[\\/]{2}/.test(real)) {
      return { ok: false, cleaned, message: `拒绝使用解析到 Windows UNC 或设备路径的 Python 解释器: ${real}` };
    }
    if (isWindowsStorePythonStub(real, platform)) {
      return { ok: false, cleaned, message: `拒绝使用解析到 Microsoft Store WindowsApps 占位符的 Python 解释器: ${real}` };
    }
    if (!isValidPythonBasename(real)) {
      return { ok: false, cleaned, message: `Python 真实目标不是有效的 Python 可执行文件: ${real}` };
    }
  }
  return { ok: true, cleaned, message: '' };
}

export function isUsableAgyPythonPath(rawPath, { checkExists = existsSync, platform = process.platform } = {}) {
  return validateAgyPythonPath(rawPath, { checkExists, platform }).ok;
}

export function resolveAgyPythonPath({
  explicitPython = '',
  clearPython = false,
  envPython = process.env.MD_WORD_PREVIEW_PYTHON,
  targetPluginDir = '',
  checkExists = existsSync,
  platform = process.platform,
} = {}) {
  if (clearPython) {
    return { pythonPath: '', source: 'cleared' };
  }
  const rawCli = String(explicitPython ?? '');
  const cliPath = cleanPythonValue(rawCli);
  if (cliPath || /[\0\r\n]/.test(rawCli)) {
    const check = validateAgyPythonPath(rawCli, { checkExists, platform });
    if (!check.ok) {
      throw new Error(check.message);
    }
    return { pythonPath: resolve(check.cleaned), source: 'cli' };
  }
  if (isUsableAgyPythonPath(envPython, { checkExists, platform })) {
    return { pythonPath: resolve(cleanPythonValue(envPython)), source: 'env' };
  }
  if (targetPluginDir) {
    const existingSidecarPy = readPythonFromSidecarJson(join(targetPluginDir, 'sidecars', 'word-preview', 'sidecar.json'), targetPluginDir);
    if (isUsableAgyPythonPath(existingSidecarPy, { checkExists, platform })) {
      return { pythonPath: resolve(existingSidecarPy), source: 'existing-sidecar' };
    }
    const existingMcpPy = readPythonFromMcpJson(join(targetPluginDir, 'mcp_config.json'), targetPluginDir);
    if (isUsableAgyPythonPath(existingMcpPy, { checkExists, platform })) {
      return { pythonPath: resolve(existingMcpPy), source: 'existing-mcp' };
    }
  }
  return { pythonPath: '', source: 'auto' };
}

export function mergeSidecarConfig(templateObj, pythonPath = '') {
  const next = JSON.parse(JSON.stringify(templateObj && typeof templateObj === 'object' && !Array.isArray(templateObj) ? templateObj : {}));
  if (!next.env || typeof next.env !== 'object' || Array.isArray(next.env)) {
    next.env = {};
  }
  const py = cleanPythonValue(pythonPath);
  if (py) next.env.MD_WORD_PREVIEW_PYTHON = py;
  else delete next.env.MD_WORD_PREVIEW_PYTHON;
  return next;
}

export function mergeMcpConfig(templateObj, pythonPath = '') {
  const next = JSON.parse(JSON.stringify(templateObj && typeof templateObj === 'object' && !Array.isArray(templateObj) ? templateObj : {}));
  if (!next.mcpServers || typeof next.mcpServers !== 'object' || Array.isArray(next.mcpServers)) {
    next.mcpServers = {};
  }
  const serverKey = Object.prototype.hasOwnProperty.call(next.mcpServers, 'paper-pane')
    && next.mcpServers['paper-pane']
    && typeof next.mcpServers['paper-pane'] === 'object'
    && !Array.isArray(next.mcpServers['paper-pane'])
    ? 'paper-pane'
    : Object.keys(next.mcpServers).find((k) => next.mcpServers[k] && typeof next.mcpServers[k] === 'object' && !Array.isArray(next.mcpServers[k]));
  if (serverKey) {
    const srv = next.mcpServers[serverKey];
    if (!srv.env || typeof srv.env !== 'object' || Array.isArray(srv.env)) {
      srv.env = {};
    }
    const py = cleanPythonValue(pythonPath);
    if (py) srv.env.MD_WORD_PREVIEW_PYTHON = py;
    else delete srv.env.MD_WORD_PREVIEW_PYTHON;
  }
  return next;
}

function makeFilter(baseDir, excludeRelPaths = null) {
  return (src) => {
    const rel = relative(baseDir, src);
    if (!rel) return true;
    const normRel = rel.replace(/\\/g, '/');
    if (excludeRelPaths && excludeRelPaths.has(normRel)) return false;
    const parts = normRel.split('/');
    return !parts.some((p) => SKIP.has(p)) && !src.endsWith('.pyc') && !src.endsWith('.lock') && !src.endsWith('.tmp');
  };
}

function copyFileIfChanged(src, dst, rootDir = '') {
  const srcLst = lstatSafe(src);
  if (!srcLst || srcLst.isSymbolicLink() || !srcLst.isFile()) return false;
  if (rootDir) assertPathInsideRoot(dst, rootDir);
  const srcBuf = readFileSync(src);
  const dstLst = lstatSafe(dst);
  if (dstLst) {
    if (dstLst.isSymbolicLink() || !dstLst.isFile()) {
      safeUnlinkOrRemove(dst);
    } else if (dstLst.size === srcBuf.length) {
      try {
        if (Buffer.compare(srcBuf, readFileSync(dst)) === 0) return false;
      } catch {}
    }
  }
  atomicWriteFileSync(dst, srcBuf);
  return true;
}

function writeTextIfChanged(dst, text, rootDir = '') {
  if (rootDir) assertPathInsideRoot(dst, rootDir);
  const nextText = String(text);
  const nextBuf = Buffer.from(nextText, 'utf8');
  const dstLst = lstatSafe(dst);
  if (dstLst) {
    if (dstLst.isSymbolicLink() || !dstLst.isFile()) {
      safeUnlinkOrRemove(dst);
    } else if (dstLst.size === nextBuf.length) {
      try {
        if (Buffer.compare(readFileSync(dst), nextBuf) === 0) return false;
      } catch {}
    }
  }
  atomicWriteFileSync(dst, nextText, 'utf8');
  return true;
}

const ENTRYPOINT_FILES = new Set(['main.mjs', 'server.mjs', 'index.mjs']);

function sortDirEntries(entries) {
  return [...entries].sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    const aEntry = ENTRYPOINT_FILES.has(a.name) ? 1 : 0;
    const bEntry = ENTRYPOINT_FILES.has(b.name) ? 1 : 0;
    if (aEntry !== bEntry) return aEntry - bEntry;
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
  });
}

function pruneOldBackups(backupsDir, prefix, keepCount = 3) {
  if (!existsSync(backupsDir)) return 0;
  const keep = Math.max(0, Number.isFinite(keepCount) ? Math.floor(keepCount) : 3);
  let removed = 0;
  try {
    const entries = readdirSync(backupsDir)
      .filter((name) => name.startsWith(prefix))
      .sort((a, b) => (a < b ? 1 : (a > b ? -1 : 0)));
    for (const oldName of entries.slice(keep)) {
      try {
        safeUnlinkOrRemove(join(backupsDir, oldName));
        removed++;
      } catch {}
    }
  } catch {}
  return removed;
}

function copyTreeIfChanged(src, dst, filter, changedOut = [], rootDir = '') {
  const srcLst = lstatSafe(src);
  if (!srcLst || srcLst.isSymbolicLink()) return changedOut;
  if (filter && !filter(src)) return changedOut;
  const effectiveRoot = rootDir ? resolve(rootDir) : (srcLst.isDirectory() ? resolve(dst) : dirname(resolve(dst)));
  if (srcLst.isDirectory()) {
    assertPathInsideRoot(dst, effectiveRoot);
    const dstLst = lstatSafe(dst);
    if (dstLst && (dstLst.isSymbolicLink() || !dstLst.isDirectory())) {
      safeUnlinkOrRemove(dst);
    }
    mkdirSync(dst, { recursive: true });
    for (const ent of sortDirEntries(readdirSync(src, { withFileTypes: true }))) {
      if (ent.isSymbolicLink()) continue;
      copyTreeIfChanged(join(src, ent.name), join(dst, ent.name), filter, changedOut, effectiveRoot);
    }
  } else if (srcLst.isFile()) {
    if (copyFileIfChanged(src, dst, effectiveRoot)) changedOut.push(resolve(dst));
  }
  return changedOut;
}

async function probeHealthOnce(baseUrl, timeoutMs = 1000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}/health`, { signal: ctrl.signal });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    return data && data.ok === true ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function mergeTagJsonFiles(src, dst, rootDir = '') {
  const srcLst = lstatSafe(src);
  if (!srcLst || srcLst.isSymbolicLink() || !srcLst.isFile()) return false;
  if (rootDir) assertPathInsideRoot(dst, rootDir);
  const dstLst = lstatSafe(dst);
  if (!dstLst) {
    atomicWriteFileSync(dst, readFileSync(src));
    return true;
  }
  if (!dstLst.isFile()) return false;
  try {
    const a = JSON.parse(readFileSync(src, 'utf8'));
    const b = JSON.parse(readFileSync(dst, 'utf8'));
    if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
    const merged = { ...(b && typeof b === 'object' && !Array.isArray(b) ? b : {}) };
    let changed = false;
    for (const [k, v] of Object.entries(a)) {
      const prev = merged[k];
      if (!prev || String(v && v.updatedAt || '') > String(prev && prev.updatedAt || '')) {
        merged[k] = v;
        changed = true;
      }
    }
    if (changed) atomicWriteFileSync(dst, JSON.stringify(merged, null, 2), 'utf8');
    return changed;
  } catch {
    return false;
  }
}

function copyMissingTreeSafe(srcDir, dstDir, rootDir) {
  const srcLst = lstatSafe(srcDir);
  if (!srcLst || srcLst.isSymbolicLink() || !srcLst.isDirectory()) return;
  assertPathInsideRoot(dstDir, rootDir);
  const dstLst = lstatSafe(dstDir);
  if (dstLst && !dstLst.isDirectory()) return;
  mkdirSync(dstDir, { recursive: true });
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const childSrc = join(srcDir, ent.name);
    const childDst = join(dstDir, ent.name);
    const childLst = lstatSafe(childSrc);
    if (!childLst || childLst.isSymbolicLink()) continue;
    if (childLst.isDirectory()) {
      copyMissingTreeSafe(childSrc, childDst, rootDir);
    } else if (childLst.isFile()) {
      assertPathInsideRoot(childDst, rootDir);
      if (!lstatSafe(childDst)) {
        atomicWriteFileSync(childDst, readFileSync(childSrc));
      }
    }
  }
}

function migrateLegacyData(targetPlugin, dataDir) {
  const sidecarsDir = join(targetPlugin, 'sidecars');
  const sidecarsLst = lstatSafe(sidecarsDir);
  if (!sidecarsLst || sidecarsLst.isSymbolicLink() || !sidecarsLst.isDirectory()) return;
  const oldSidecar = join(sidecarsDir, 'word-preview');
  const oldSidecarLst = lstatSafe(oldSidecar);
  if (!oldSidecarLst || oldSidecarLst.isSymbolicLink() || !oldSidecarLst.isDirectory()) return;
  mkdirSync(dataDir, { recursive: true });
  ensureRealDirInsideRoot(join(dataDir, 'presets'), dataDir);
  const stateSrc = join(oldSidecar, 'state.json');
  const stateDst = join(dataDir, 'state.json');
  const stateSrcLst = lstatSafe(stateSrc);
  if (stateSrcLst && !stateSrcLst.isSymbolicLink() && stateSrcLst.isFile()) {
    assertPathInsideRoot(stateDst, dataDir);
    if (!lstatSafe(stateDst)) {
      atomicWriteFileSync(stateDst, readFileSync(stateSrc));
      console.log(`[sync-to-agy] migrated state.json -> ${stateDst}`);
    }
  }
  for (const fname of ['figure-tags.json', 'block-tags.json']) {
    const src = join(oldSidecar, fname);
    const dst = join(dataDir, fname);
    const srcLst = lstatSafe(src);
    if (srcLst && !srcLst.isSymbolicLink() && srcLst.isFile() && mergeTagJsonFiles(src, dst, dataDir)) {
      console.log(`[sync-to-agy] migrated/merged ${fname} -> ${dst}`);
    }
  }
  const oldHistory = join(oldSidecar, 'history');
  const oldHistoryLst = lstatSafe(oldHistory);
  if (oldHistoryLst && !oldHistoryLst.isSymbolicLink() && oldHistoryLst.isDirectory()) {
    const dstHistory = join(dataDir, 'history');
    copyMissingTreeSafe(oldHistory, dstHistory, dataDir);
    console.log(`[sync-to-agy] migrated history vault -> ${dstHistory}`);
  }
  const oldPresets = join(oldSidecar, 'presets');
  const oldPresetsLst = lstatSafe(oldPresets);
  if (oldPresetsLst && !oldPresetsLst.isSymbolicLink() && oldPresetsLst.isDirectory()) {
    for (const ent of readdirSync(oldPresets, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const srcFile = join(oldPresets, ent.name);
      const srcFileLst = lstatSafe(srcFile);
      if (!srcFileLst || srcFileLst.isSymbolicLink() || !srcFileLst.isFile()) continue;
      const dst = join(dataDir, 'presets', ent.name);
      assertPathInsideRoot(dst, dataDir);
      if (!lstatSafe(dst)) atomicWriteFileSync(dst, readFileSync(srcFile));
    }
  }
}

async function waitForLiveSidecarUpdate({ runtimePath, targetSidecar, changedFiles, prevBootId, prevAssetVersion, prevUrl }) {
  const normCmp = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();
  const sidecarNorm = normCmp(targetSidecar);
  const backendChanged = changedFiles.some((p) => {
    const n = normCmp(p);
    return n === `${sidecarNorm}/main.mjs`
      || n === `${sidecarNorm}/sidecar.json`
      || n === `${sidecarNorm}/core/server.mjs`
      || (n.startsWith(`${sidecarNorm}/core/lib/`) && n.endsWith('.mjs'));
  });
  const assetsChanged = changedFiles.some((p) => {
    const n = normCmp(p);
    return n.startsWith(`${sidecarNorm}/core/public/`)
      || (n.startsWith(`${sidecarNorm}/core/engine/`) && n.endsWith('.py'));
  });

  if (!backendChanged && !assetsChanged) {
    const cur = await probeHealthOnce(prevUrl);
    const curBootId = String(cur?.bootId || prevBootId);
    const curAssetVersion = String(cur?.assetVersion || '');
    if (cur && curBootId === prevBootId && (!prevAssetVersion || curAssetVersion === prevAssetVersion)) {
      console.log(`[sync-to-agy] Live sidecar already up-to-date (bootId ${prevBootId}).`);
      return;
    }
  }

  const deadline = Date.now() + 8000;
  let lastHealth = null;
  let lastUrl = prevUrl;
  let resolved = false;
  while (Date.now() < deadline) {
    const live = await findActiveInstance(runtimePath, 1000, (i) => i && i.mode === 'agy').catch(() => null);
    const h = (live && live.health) || await probeHealthOnce(prevUrl);
    if (live && live.baseUrl) lastUrl = live.baseUrl;
    if (h) {
      lastHealth = h;
      const curBootId = String(h.bootId || '');
      const curAssetVersion = String(h.assetVersion || '');
      if (curBootId && prevBootId && curBootId !== prevBootId) {
        console.log(`[sync-to-agy] Live sidecar hot-restarted automatically (bootId ${prevBootId} -> ${curBootId}, ${lastUrl}) — ready immediately, no plugin toggle needed!`);
        resolved = true;
        break;
      }
      if (!backendChanged && curAssetVersion && prevAssetVersion && curAssetVersion !== prevAssetVersion) {
        console.log(`[sync-to-agy] Live UI/engine assets updated (assetVersion ${prevAssetVersion} -> ${curAssetVersion}) — open sidecar auto-refreshing immediately!`);
        resolved = true;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!resolved) {
    const curAssetVersion = String(lastHealth?.assetVersion || '');
    if (!backendChanged && lastHealth && String(lastHealth.bootId || '') === prevBootId && (!prevAssetVersion || curAssetVersion === prevAssetVersion)) {
      console.log(`[sync-to-agy] Live sidecar already up-to-date (bootId ${prevBootId}).`);
    } else if (curAssetVersion && prevAssetVersion && curAssetVersion !== prevAssetVersion) {
      console.log(`[sync-to-agy] Live UI/engine assets updated (assetVersion ${prevAssetVersion} -> ${curAssetVersion}) — open sidecar auto-refreshing immediately! (Note: backend bootId stayed ${prevBootId} after 8s; toggle plugin once if backend changes are not yet active.)`);
    } else {
      console.log(`[sync-to-agy] Live sidecar at ${lastUrl} did not report a new bootId/assetVersion within 8s (bootId=${prevBootId || 'unknown'}). It may still be restarting, have self-restart disabled, or need a manual plugin reload.`);
    }
  }
}

export async function syncToAgy(opts = {}) {
  const apply = Boolean(opts.apply);
  const noWait = Boolean(opts.noWait);
  const targetPlugin = resolve(opts.targetDir || DEFAULT_TARGET_PLUGIN);
  const dataDir = resolve(opts.dataDir || resolveDataDir());
  const explicitPython = opts.pythonPath !== undefined ? opts.pythonPath : (opts.python ?? '');
  const clearPython = Boolean(opts.clearPython);
  const envPython = opts.envPython !== undefined ? opts.envPython : process.env.MD_WORD_PREVIEW_PYTHON;
  const checkExists = typeof opts.checkExists === 'function' ? opts.checkExists : existsSync;
  const platform = opts.platform || process.platform;

  const pythonInfo = resolveAgyPythonPath({
    explicitPython,
    clearPython,
    envPython,
    targetPluginDir: targetPlugin,
    checkExists,
    platform,
  });

  if (!apply) {
    console.log('[sync-to-agy] DRY RUN (pass --apply to actually switch live Antigravity plugin):');
    console.log(`  source adapter : ${__dirname}`);
    console.log(`  source core    : ${CORE_SRC}`);
    console.log(`  source mcp     : ${MCP_SRC}`);
    console.log(`  target plugin  : ${targetPlugin}`);
    console.log(`  shared dataDir : ${dataDir}`);
    console.log(`  python override: ${pythonInfo.pythonPath ? `${pythonInfo.pythonPath} (${pythonInfo.source})` : '(auto / smart-probe)'}`);
    return {
      applied: false,
      dryRun: true,
      targetDir: targetPlugin,
      dataDir,
      pythonPath: pythonInfo.pythonPath,
      pythonSource: pythonInfo.source,
      changedFiles: [],
      backupDir: '',
    };
  }

  const { runtimePath } = resolveDataPaths(dataDir);
  const prevInst = await findActiveInstance(runtimePath, 1500, (i) => i && i.mode === 'agy').catch(() => null);
  const prevBootId = prevInst ? String(prevInst.health?.bootId || prevInst.bootId || '') : '';
  const prevAssetVersion = prevInst ? String(prevInst.health?.assetVersion || '') : '';
  const prevUrl = prevInst ? String(prevInst.baseUrl || '') : '';

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let backupDir = '';
  if (existsSync(targetPlugin)) {
    const backupsDir = join(dataDir, 'backups');
    backupDir = join(backupsDir, `agy-plugin-${stamp}`);
    mkdirSync(backupsDir, { recursive: true });
    cpSync(targetPlugin, backupDir, {
      recursive: true,
      filter: (p) => {
        const rel = relative(targetPlugin, p);
        if (!rel) return true;
        const lst = lstatSafe(p);
        if (!lst || lst.isSymbolicLink()) return false;
        const parts = rel.split(/[\\/]/);
        return !parts.some((seg) => seg === '__pycache__' || seg === 'cache') && !p.toLowerCase().endsWith('.pyc');
      },
    });
    console.log(`[sync-to-agy] backup created outside plugins dir: ${backupDir}`);
    const pruned = pruneOldBackups(backupsDir, 'agy-plugin-', 3);
    if (pruned > 0) console.log(`[sync-to-agy] pruned ${pruned} old agy-plugin backup(s) (keeping latest 3).`);
    migrateLegacyData(targetPlugin, dataDir);
  }

  mkdirSync(targetPlugin, { recursive: true });
  const targetSidecarsDir = join(targetPlugin, 'sidecars');
  ensureRealDirInsideRoot(targetSidecarsDir, targetPlugin);
  const targetSidecar = join(targetSidecarsDir, 'word-preview');
  ensureRealDirInsideRoot(targetSidecar, targetPlugin);
  const changedFiles = [];

  copyTreeIfChanged(CORE_SRC, join(targetSidecar, 'core'), makeFilter(CORE_SRC), changedFiles, targetPlugin);
  copyTreeIfChanged(MCP_SRC, join(targetSidecar, 'mcp'), makeFilter(MCP_SRC), changedFiles, targetPlugin);

  const sidecarTpl = readJsonSafe(join(__dirname, 'sidecars', 'word-preview', 'sidecar.json'));
  if (sidecarTpl) {
    const mergedSidecar = mergeSidecarConfig(sidecarTpl, pythonInfo.pythonPath);
    const dstSidecarJson = join(targetSidecar, 'sidecar.json');
    if (writeTextIfChanged(dstSidecarJson, `${JSON.stringify(mergedSidecar, null, 2)}\n`, targetPlugin)) {
      changedFiles.push(resolve(dstSidecarJson));
    }
  }
  const mcpTpl = readJsonSafe(join(__dirname, 'mcp_config.json'));
  if (mcpTpl) {
    const mergedMcp = mergeMcpConfig(mcpTpl, pythonInfo.pythonPath);
    const dstMcpJson = join(targetPlugin, 'mcp_config.json');
    if (writeTextIfChanged(dstMcpJson, `${JSON.stringify(mergedMcp, null, 2)}\n`, targetPlugin)) {
      changedFiles.push(resolve(dstMcpJson));
    }
  }

  const adapterFilter = makeFilter(__dirname, ADAPTER_CONFIG_EXCLUDES);
  for (const rel of ['plugin.json', 'assets', 'skills', 'sidecars']) {
    copyTreeIfChanged(join(__dirname, rel), join(targetPlugin, rel), adapterFilter, changedFiles, targetPlugin);
  }
  for (const rel of ['rules']) {
    if (existsSync(join(__dirname, rel))) {
      copyTreeIfChanged(join(__dirname, rel), join(targetPlugin, rel), adapterFilter, changedFiles, targetPlugin);
    }
  }
  for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const src = join(REPO_ROOT, doc);
    if (existsSync(src) && copyFileIfChanged(src, join(targetPlugin, doc), targetPlugin)) {
      changedFiles.push(resolve(join(targetPlugin, doc)));
    }
  }
  for (const legacy of ['engine', 'lib', 'public', 'presets']) {
    const p = join(targetSidecar, legacy);
    if (lstatSafe(p)) {
      try {
        assertPathInsideRoot(p, targetPlugin);
        safeUnlinkOrRemove(p);
      } catch {}
    }
  }
  console.log('[sync-to-agy] Synced thin AGY adapter + shared core + MCP server successfully.');
  console.log(`[sync-to-agy] python override: ${pythonInfo.pythonPath ? `${pythonInfo.pythonPath} (${pythonInfo.source})` : '(auto / smart-probe)'}`);

  if (prevInst && prevUrl && !noWait) {
    await waitForLiveSidecarUpdate({
      runtimePath,
      targetSidecar,
      changedFiles,
      prevBootId,
      prevAssetVersion,
      prevUrl,
    });
  }

  return {
    applied: true,
    dryRun: false,
    targetDir: targetPlugin,
    dataDir,
    pythonPath: pythonInfo.pythonPath,
    pythonSource: pythonInfo.source,
    changedFiles,
    backupDir,
  };
}

if (isEntrypoint(import.meta.url)) {
  try {
    await syncToAgy(parseArgs());
  } catch (err) {
    console.error(`[sync-to-agy] ${err?.message || err}`);
    process.exit(1);
  }
}
