import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const HOT_RELOAD_EXIT_CODE = 75;

const CORE_LIB_WATCH_FILES = [
  'env.mjs',
  'bridge.mjs',
  'figure-tags.mjs',
  'block-tags.mjs',
  'bookmarks.mjs',
  'proposals.mjs',
  'proposal-cli.mjs',
  'history.mjs',
  'runtime-registry.mjs',
  'agent-models.mjs',
  'hot-reload.mjs',
];

export function listBackendWatchFiles(coreDir, extraFiles = []) {
  const base = resolve(String(coreDir || ''));
  const seen = new Set();
  const out = [];
  const add = (p) => {
    const raw = String(p || '').trim();
    if (!raw) return;
    const abs = resolve(raw);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };
  add(join(base, 'server.mjs'));
  for (const name of CORE_LIB_WATCH_FILES) {
    add(join(base, 'lib', name));
  }
  if (Array.isArray(extraFiles)) {
    for (const extra of extraFiles) add(extra);
  }
  return out;
}

export function computeFilesStamp(files = []) {
  const list = Array.isArray(files) ? files : [];
  const parts = list.map((f) => {
    try {
      const st = statSync(f);
      return `${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return '0:0';
    }
  });
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

export function checkJsSyntax(files = [], requiredFiles = null) {
  const list = Array.isArray(files) ? files : [];
  const required = requiredFiles instanceof Set ? requiredFiles : null;
  for (const f of list) {
    if (!/\.(?:m?js)$/i.test(String(f || ''))) continue;
    if (!existsSync(f)) {
      if (required && required.has(f)) return false;
      continue;
    }
    try {
      if (statSync(f).size <= 0) return false;
    } catch {
      return false;
    }
    const res = spawnSync(process.execPath, ['--check', f], {
      windowsHide: true,
      timeout: 4000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    if (res.error || res.status !== 0) return false;
  }
  return true;
}

export function startBackendWatcher({
  files = [],
  getInFlight,
  onRestart,
  intervalMs = 1500,
  stableTicks = 2,
  enabled = true,
} = {}) {
  const disabledByEnv = process.env.WORD_PREVIEW_NO_SELF_RESTART === '1'
    || process.env.MD_WORD_PREVIEW_NO_SELF_RESTART === '1';
  const watchFiles = Array.isArray(files) ? files.filter(Boolean) : [];
  if (!enabled || disabledByEnv || typeof onRestart !== 'function' || watchFiles.length === 0) {
    return { stop() {} };
  }

  const reqTicks = Math.max(1, Number.parseInt(String(stableTicks), 10) || 2);
  const pollMs = Math.max(100, Number.parseInt(String(intervalMs), 10) || 1500);
  const requiredFiles = new Set(watchFiles.filter((f) => existsSync(f)));
  const bootStamp = computeFilesStamp(watchFiles);
  let pending = '';
  let stable = 0;
  let rejectedStamp = '';
  let stopped = false;
  let restarting = false;

  const timer = setInterval(() => {
    if (stopped || restarting) return;
    const cur = computeFilesStamp(watchFiles);
    if (cur === bootStamp) {
      pending = '';
      stable = 0;
      rejectedStamp = '';
      return;
    }
    if (cur === rejectedStamp) return;
    if (cur !== pending) {
      rejectedStamp = '';
      pending = cur;
      stable = 1;
      if (stable < reqTicks) return;
    } else {
      stable += 1;
      if (stable < reqTicks) return;
    }
    if (typeof getInFlight === 'function' && Number(getInFlight()) > 0) return;
    if (!checkJsSyntax(watchFiles, requiredFiles)) {
      rejectedStamp = cur;
      pending = '';
      stable = 0;
      return;
    }
    restarting = true;
    stopped = true;
    clearInterval(timer);
    Promise.resolve().then(() => onRestart()).catch(() => {});
  }, pollMs);
  timer.unref();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
