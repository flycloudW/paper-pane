import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function findCoreServer() {
  const envDir = String(process.env.MD_WORD_PREVIEW_CORE_DIR || '').trim();
  const candidates = [
    envDir ? join(resolve(envDir), 'server.mjs') : '',
    join(__dirname, 'core', 'server.mjs'),
    resolve(__dirname, '..', '..', '..', '..', 'core', 'server.mjs'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error('找不到 md-word-preview core/server.mjs，请设置 MD_WORD_PREVIEW_CORE_DIR 或重新同步插件');
}

const serverPath = findCoreServer();
const coreDir = dirname(serverPath);
const { startServer } = await import(pathToFileURL(serverPath).href);
const { listBackendWatchFiles, startBackendWatcher } = await import(
  pathToFileURL(join(coreDir, 'lib', 'hot-reload.mjs')).href,
);

const port = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || '0', 10);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('[md-word-preview-agy] Missing or invalid ANTIGRAVITY_SIDECAR_WEB_PORT');
  process.exit(1);
}

const uiToken = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
const mode = uiToken ? 'agy' : 'standalone';

const inst = await startServer({
  port,
  mode,
  token: uiToken,
});
console.log(`[md-word-preview-agy] listening on ${inst.url} (mode=${inst.mode}, dataDir=${inst.bridge.paths.dataDir})`);

let exiting = false;
function gracefulExit({ notifyReason = '' } = {}) {
  if (exiting) return;
  exiting = true;
  watcher.stop();
  const force = setTimeout(() => process.exit(0), 2500);
  force.unref();
  const closeNow = () => inst.close().finally(() => process.exit(0));
  if (notifyReason && typeof inst.notifyRestarting === 'function') {
    inst.notifyRestarting(notifyReason);
    setTimeout(closeNow, 120);
    return;
  }
  closeNow();
}

const watcher = startBackendWatcher({
  files: listBackendWatchFiles(coreDir, [__filename]),
  getInFlight: inst.getInFlightSaves,
  onRestart: () => gracefulExit({ notifyReason: 'hot-reload' }),
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => gracefulExit());
}
