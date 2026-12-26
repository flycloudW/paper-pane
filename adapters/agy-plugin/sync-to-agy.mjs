#!/usr/bin/env node
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir, resolveDataPaths } from '../../core/lib/env.mjs';
import { findActiveInstance } from '../../core/lib/runtime-registry.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');
const CORE_SRC = join(REPO_ROOT, 'core');
const MCP_SRC = join(REPO_ROOT, 'mcp');
const TARGET_PLUGIN = join(homedir(), '.gemini', 'config', 'plugins', 'md-word-preview');
const DATA_DIR = resolveDataDir();
const APPLY = process.argv.includes('--apply');
const NO_WAIT = process.argv.includes('--no-wait');
const SKIP = new Set(['__pycache__', 'cache', 'history', 'staged_assets', 'node_modules', '.git', 'state.json', 'figure-tags.json', 'block-tags.json', 'bookmarks.json', 'proposals.json', 'runtime.json']);

function makeFilter(baseDir) {
  return (src) => {
    const rel = relative(baseDir, src);
    if (!rel) return true;
    const parts = rel.split(/[\\/]/);
    return !parts.some((p) => SKIP.has(p)) && !src.endsWith('.pyc') && !src.endsWith('.lock') && !src.endsWith('.tmp');
  };
}

function copyFileIfChanged(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  if (existsSync(dst)) {
    try {
      const a = statSync(src);
      const b = statSync(dst);
      if (a.size === b.size && Buffer.compare(readFileSync(src), readFileSync(dst)) === 0) {
        return false;
      }
    } catch {}
  }
  copyFileSync(src, dst);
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
        rmSync(join(backupsDir, oldName), { recursive: true, force: true });
        removed++;
      } catch {}
    }
  } catch {}
  return removed;
}

function copyTreeIfChanged(src, dst, filter, changedOut = []) {
  if (!existsSync(src)) return changedOut;
  if (filter && !filter(src)) return changedOut;
  const st = statSync(src);
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const ent of sortDirEntries(readdirSync(src, { withFileTypes: true }))) {
      copyTreeIfChanged(join(src, ent.name), join(dst, ent.name), filter, changedOut);
    }
  } else if (st.isFile()) {
    if (copyFileIfChanged(src, dst)) changedOut.push(resolve(dst));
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

function mergeTagJsonFiles(src, dst) {
  if (!existsSync(dst)) { copyFileSync(src, dst); return true; }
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
    if (changed) writeFileSync(dst, JSON.stringify(merged, null, 2), 'utf8');
    return changed;
  } catch {
    return false;
  }
}

function migrateLegacyData() {
  const oldSidecar = join(TARGET_PLUGIN, 'sidecars', 'word-preview');
  if (!existsSync(oldSidecar)) return;
  mkdirSync(join(DATA_DIR, 'presets'), { recursive: true });
  const stateSrc = join(oldSidecar, 'state.json');
  const stateDst = join(DATA_DIR, 'state.json');
  if (existsSync(stateSrc) && !existsSync(stateDst)) {
    copyFileSync(stateSrc, stateDst);
    console.log(`[sync-to-agy] migrated state.json -> ${stateDst}`);
  }
  for (const fname of ['figure-tags.json', 'block-tags.json']) {
    const src = join(oldSidecar, fname);
    const dst = join(DATA_DIR, fname);
    if (existsSync(src) && mergeTagJsonFiles(src, dst)) {
      console.log(`[sync-to-agy] migrated/merged ${fname} -> ${dst}`);
    }
  }
  const oldHistory = join(oldSidecar, 'history');
  if (existsSync(oldHistory)) {
    const dstHistory = join(DATA_DIR, 'history');
    cpSync(oldHistory, dstHistory, { recursive: true, force: false, errorOnExist: false });
    console.log(`[sync-to-agy] migrated history vault -> ${dstHistory}`);
  }
  const oldPresets = join(oldSidecar, 'presets');
  if (existsSync(oldPresets)) {
    for (const ent of readdirSync(oldPresets, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const dst = join(DATA_DIR, 'presets', ent.name);
      if (!existsSync(dst)) copyFileSync(join(oldPresets, ent.name), dst);
    }
  }
}

if (!APPLY) {
  console.log('[sync-to-agy] DRY RUN (pass --apply to actually switch live Antigravity plugin):');
  console.log(`  source adapter : ${__dirname}`);
  console.log(`  source core    : ${CORE_SRC}`);
  console.log(`  source mcp     : ${MCP_SRC}`);
  console.log(`  target plugin  : ${TARGET_PLUGIN}`);
  console.log(`  shared dataDir : ${DATA_DIR}`);
  process.exit(0);
}

const { runtimePath } = resolveDataPaths(DATA_DIR);
const prevInst = await findActiveInstance(runtimePath, 1500, (i) => i && i.mode === 'agy').catch(() => null);
const prevBootId = prevInst ? String(prevInst.health?.bootId || prevInst.bootId || '') : '';
const prevAssetVersion = prevInst ? String(prevInst.health?.assetVersion || '') : '';
const prevUrl = prevInst ? String(prevInst.baseUrl || '') : '';

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
if (existsSync(TARGET_PLUGIN)) {
  const backupsDir = join(DATA_DIR, 'backups');
  const backupDir = join(backupsDir, `agy-plugin-${stamp}`);
  mkdirSync(backupsDir, { recursive: true });
  cpSync(TARGET_PLUGIN, backupDir, {
    recursive: true,
    filter: (p) => {
      const rel = relative(TARGET_PLUGIN, p);
      if (!rel) return true;
      const parts = rel.split(/[\\/]/);
      return !parts.some((seg) => seg === '__pycache__' || seg === 'cache') && !p.toLowerCase().endsWith('.pyc');
    },
  });
  console.log(`[sync-to-agy] backup created outside plugins dir: ${backupDir}`);
  const pruned = pruneOldBackups(backupsDir, 'agy-plugin-', 3);
  if (pruned > 0) console.log(`[sync-to-agy] pruned ${pruned} old agy-plugin backup(s) (keeping latest 3).`);
  migrateLegacyData();
}

mkdirSync(TARGET_PLUGIN, { recursive: true });
const targetSidecar = join(TARGET_PLUGIN, 'sidecars', 'word-preview');
mkdirSync(targetSidecar, { recursive: true });
const changedFiles = [];
copyTreeIfChanged(CORE_SRC, join(targetSidecar, 'core'), makeFilter(CORE_SRC), changedFiles);
copyTreeIfChanged(MCP_SRC, join(targetSidecar, 'mcp'), makeFilter(MCP_SRC), changedFiles);
for (const rel of ['plugin.json', 'assets', 'skills', 'sidecars']) {
  copyTreeIfChanged(join(__dirname, rel), join(TARGET_PLUGIN, rel), makeFilter(__dirname), changedFiles);
}
for (const rel of ['mcp_config.json', 'rules']) {
  if (existsSync(join(__dirname, rel))) {
    copyTreeIfChanged(join(__dirname, rel), join(TARGET_PLUGIN, rel), makeFilter(__dirname), changedFiles);
  }
}
for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  const src = join(REPO_ROOT, doc);
  if (existsSync(src) && copyFileIfChanged(src, join(TARGET_PLUGIN, doc))) {
    changedFiles.push(resolve(join(TARGET_PLUGIN, doc)));
  }
}
for (const legacy of ['engine', 'lib', 'public', 'presets']) {
  const p = join(targetSidecar, legacy);
  if (existsSync(p)) { try { rmSync(p, { recursive: true, force: true }); } catch {} }
}
console.log('[sync-to-agy] Synced thin AGY adapter + shared core + MCP server successfully.');

if (prevInst && prevUrl && !NO_WAIT) {
  const normCmp = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();
  const sidecarNorm = normCmp(targetSidecar);
  const backendChanged = changedFiles.some((p) => {
    const n = normCmp(p);
    return n === `${sidecarNorm}/main.mjs`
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
      process.exit(0);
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
