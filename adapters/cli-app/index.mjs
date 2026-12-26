#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_DIR, isEntrypoint, openTargetWithSystem, resolveDataDir, resolveDataPaths } from '../../core/lib/env.mjs';
import { listBackendWatchFiles, startBackendWatcher } from '../../core/lib/hot-reload.mjs';
import { callInstanceApi, findActiveInstance } from '../../core/lib/runtime-registry.mjs';
import { startServer } from '../../core/server.mjs';

export function parseAppArgs(argv = process.argv.slice(2)) {
  const opts = { port: 0, width: 880, height: 980, openBrowser: true, forceNew: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (a === '--port' || a === '-p') opts.port = Number.parseInt(next(), 10);
    else if (a === '--file' || a === '-f') opts.file = next();
    else if (a === '--data-dir') opts.dataDir = next();
    else if (a === '--token') opts.token = next();
    else if (a === '--width') opts.width = Number.parseInt(next(), 10) || 880;
    else if (a === '--height') opts.height = Number.parseInt(next(), 10) || 980;
    else if (a === '--no-browser') opts.openBrowser = false;
    else if (a === '--new') opts.forceNew = true;
    else if (a === '--retry-bind') opts.retryBind = true;
    else if (!a.startsWith('-') && !opts.file) opts.file = a;
  }
  return opts;
}

function findInPath(bins) {
  const dirs = String(process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const bin of bins) {
    for (const d of dirs) {
      const cand = join(d, bin);
      try {
        accessSync(cand, fsConstants.X_OK);
        return cand;
      } catch {}
    }
  }
  return '';
}

export function findChromiumBrowser() {
  const envBrowser = String(process.env.MD_WORD_PREVIEW_BROWSER || '').trim();
  if (envBrowser && existsSync(envBrowser)) return envBrowser;

  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const local = process.env.LOCALAPPDATA || '';
    const candidates = [
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      local ? join(local, 'Chromium', 'Application', 'chrome.exe') : '',
    ].filter(Boolean);
    for (const c of candidates) if (existsSync(c)) return c;
    return '';
  }

  if (process.platform === 'darwin') {
    const homeApps = join(homedir(), 'Applications');
    const candidates = [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      join(homeApps, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
      join(homeApps, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
    ];
    for (const c of candidates) if (existsSync(c)) return c;
    return '';
  }

  return findInPath([
    'microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable',
    'chromium', 'chromium-browser', 'brave-browser',
  ]);
}

export function launchFramelessWindow(url, { dataDir, width = 880, height = 980 } = {}) {
  const browser = findChromiumBrowser();
  if (browser) {
    const profileDir = join(resolveDataDir(dataDir), 'app-browser-profile');
    mkdirSync(profileDir, { recursive: true });
    const args = [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      `--window-size=${width},${height}`,
      '--no-first-run',
      '--no-default-browser-check',
    ];
    const child = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => openTargetWithSystem(url));
    child.unref();
    return { launched: true, mode: 'app-window', browser, pid: child.pid };
  }
  openTargetWithSystem(url);
  return { launched: true, mode: 'default-browser', browser: '' };
}

export function buildAppUrl(baseUrl, { token = '', file = '', hostTag = 'cli-app' } = {}) {
  const u = new URL('/', baseUrl);
  if (token) u.searchParams.set('token', token);
  if (file) u.searchParams.set('file', resolve(file));
  if (hostTag) u.searchParams.set('host', hostTag);
  return u.toString();
}

export async function runCliApp(opts = {}) {
  const dataDir = resolveDataDir(opts.dataDir);
  const paths = resolveDataPaths(dataDir);
  const absFile = opts.file ? resolve(String(opts.file)) : '';

  if (!opts.forceNew) {
    const existing = await findActiveInstance(paths.runtimePath);
    if (existing) {
      let openRes = null;
      if (absFile && existsSync(absFile)) {
        openRes = await callInstanceApi(existing, '/api/open-file', {
          method: 'POST',
          body: { path: absFile, source: 'cli-app' },
        }).catch(() => null);
      }
      const targetUrl = buildAppUrl(existing.baseUrl, { token: existing.token, file: absFile });
      const alreadyConnected = Boolean(openRes && openRes.listeners > 0);
      const win = (opts.openBrowser !== false && !alreadyConnected)
        ? launchFramelessWindow(targetUrl, { dataDir, width: opts.width, height: opts.height })
        : { launched: false, mode: alreadyConnected ? 'reused-live-tab' : 'none' };
      console.log(`[md-word-preview] attached to running server: ${targetUrl}`);
      return { reused: true, url: targetUrl, instance: existing, window: win };
    }
  }

  const inst = await startServer({
    port: Number.isInteger(opts.port) ? opts.port : 0,
    file: absFile,
    dataDir,
    token: opts.token !== undefined ? opts.token : randomBytes(12).toString('hex'),
    mode: 'cli-app',
    retryBind: Boolean(opts.retryBind),
  });
  const targetUrl = buildAppUrl(inst.url, { token: inst.token, file: absFile });
  const win = opts.openBrowser !== false
    ? launchFramelessWindow(targetUrl, { dataDir, width: opts.width, height: opts.height })
    : { launched: false };
  console.log(`[md-word-preview] companion ready: ${targetUrl} (window=${win.mode || 'none'})`);
  return { reused: false, url: targetUrl, server: inst, window: win };
}

if (isEntrypoint(import.meta.url)) {
  const opts = parseAppArgs();
  const cliScript = fileURLToPath(import.meta.url);
  runCliApp(opts)
    .then((res) => {
      if (res.reused) return;
      let shuttingDown = false;
      const watcher = startBackendWatcher({
        files: listBackendWatchFiles(CORE_DIR, [cliScript]),
        getInFlight: res.server.getInFlightSaves,
        enabled: res.server.mode !== 'test',
        onRestart: async () => {
          if (shuttingDown) return;
          shuttingDown = true;
          watcher.stop();
          const force = setTimeout(() => process.exit(0), 3500);
          force.unref();
          if (typeof res.server.notifyRestarting === 'function') {
            res.server.notifyRestarting('hot-reload');
          }
          await new Promise((r) => setTimeout(r, 120));
          await Promise.race([
            res.server.close({ forceAllConnections: true }).catch(() => {}),
            new Promise((r) => setTimeout(r, 2000)),
          ]);
          const respawnArgs = [
            cliScript,
            '--no-browser',
            '--new',
            '--port', String(res.server.port),
            '--data-dir', res.server.bridge.paths.dataDir,
            '--token', res.server.token,
            '--retry-bind',
          ];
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
        res.server.close().finally(() => process.exit(0));
      };
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, onSignal);
      }
    })
    .catch((err) => {
      console.error('[md-word-preview] CLI launch failed:', err.message || err);
      process.exit(1);
    });
}
