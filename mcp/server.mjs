#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isEntrypoint } from '../core/lib/env.mjs';
import { MCP_APP_MIME, MCP_UI_EXTENSION_ID } from './codex-app-shell.mjs';
import { SERVER_INSTRUCTIONS as FALLBACK_SERVER_INSTRUCTIONS } from './runtime.mjs';

export { TOOLS, executeTool, SERVER_INSTRUCTIONS } from './runtime.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_ENTRY = resolve(__dirname, 'worker.mjs');
const CORE_LIB_DIR = resolve(__dirname, '..', 'core', 'lib');
const MAX_STDIO_FRAME_BYTES = 16 * 1024 * 1024;
const WORKER_READY_TIMEOUT_MS = 5000;
const FAILED_RETRY_TICKS = 6;

const WATCHED_MCP_FILES = ['runtime.mjs', 'worker.mjs', 'codex-app-shell.mjs'];
const WATCHED_CORE_LIB_FILES = [
  'env.mjs', 'bridge.mjs', 'figure-tags.mjs', 'block-tags.mjs', 'bookmarks.mjs',
  'proposals.mjs', 'proposal-cli.mjs', 'history.mjs', 'runtime-registry.mjs', 'agent-models.mjs',
  'asset-manifest.mjs', 'path-guard.mjs', 'active-context.mjs', 'http-helpers.mjs',
  'hot-reload.mjs', 'agy-agent-api.mjs', 'integrity-manager.mjs',
];

const hotReloadEnabled = process.env.MD_WORD_PREVIEW_NO_MCP_HOT_RELOAD !== '1';
const parsedWatchMs = Number.parseInt(String(process.env.MD_WORD_PREVIEW_MCP_WATCH_MS || '1500'), 10);
const watchIntervalMs = Math.max(100, Number.isFinite(parsedWatchMs) ? parsedWatchMs : 1500);

function getWatchedFiles() {
  const files = new Set();
  for (const name of WATCHED_MCP_FILES) files.add(resolve(__dirname, name));
  for (const name of WATCHED_CORE_LIB_FILES) files.add(resolve(CORE_LIB_DIR, name));
  try {
    for (const name of readdirSync(__dirname)) {
      if (name.endsWith('.mjs') && name !== 'server.mjs') files.add(resolve(__dirname, name));
    }
  } catch {}
  try {
    for (const name of readdirSync(CORE_LIB_DIR)) {
      if (name.endsWith('.mjs')) files.add(resolve(CORE_LIB_DIR, name));
    }
  } catch {}
  return [...files].sort();
}

function computeWatchedStamp() {
  const hash = createHash('sha1');
  for (const file of getWatchedFiles()) {
    try {
      const st = statSync(file);
      hash.update(`${file}:${st.mtimeMs}:${st.size}\n`);
    } catch {
      hash.update(`${file}:missing\n`);
    }
  }
  return hash.digest('hex');
}

function checkWatchedFilesSyntax() {
  for (const file of getWatchedFiles()) {
    if (!existsSync(file)) {
      const error = `missing watched file: ${basename(file)}`;
      return { ok: false, file, detail: error, error };
    }
    try {
      if (statSync(file).size === 0) {
        const error = `empty watched file (0 bytes): ${basename(file)}`;
        return { ok: false, file, detail: error, error };
      }
    } catch (err) {
      const error = (err && err.message) || `stat failed: ${basename(file)}`;
      return { ok: false, file, detail: error, error };
    }
    const res = spawnSync(process.execPath, ['--check', file], {
      windowsHide: true,
      timeout: 4000,
      stdio: 'pipe',
    });
    if (res.error || res.status !== 0) {
      const detail = (res.stderr && res.stderr.toString('utf8').trim())
        || (res.error && res.error.message)
        || `exit ${res.status}`;
      return { ok: false, file, detail, error: detail };
    }
  }
  return { ok: true };
}

let useContentLength = false;
let mcpAppsEnabled = process.env.MD_WORD_PREVIEW_MCP_APPS === '1';
let initialized = false;
let shuttingDown = false;
let activeWorker = null;
let loadedStamp = '';
let failedStamp = '';
let failedTickCount = 0;
let pendingStamp = '';
let pendingStableTicks = 0;
let prewarmState = null;
let queuedSwap = null;
let watchTimer = null;
let nextReqId = 1;
let rpcQueue = Promise.resolve();

function writeMessage(obj) {
  const json = JSON.stringify(obj);
  if (useContentLength) {
    const len = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function rejectPendingCalls(workerRec, err) {
  for (const [, waiter] of workerRec.pending) {
    waiter.reject(err);
  }
  workerRec.pending.clear();
}

function spawnWorkerAndWaitReady() {
  return new Promise((resolveReady, rejectReady) => {
    const worker = new Worker(WORKER_ENTRY, {
      workerData: { mcpAppsEnabled },
    });
    const rec = {
      worker,
      instructions: FALLBACK_SERVER_INSTRUCTIONS,
      pending: new Map(),
      closed: false,
    };
    let readySettled = false;

    const readyTimer = setTimeout(() => {
      if (readySettled) return;
      readySettled = true;
      rec.closed = true;
      worker.terminate().catch(() => {});
      rejectReady(new Error(`MCP runtime worker ready timeout (${WORKER_READY_TIMEOUT_MS}ms)`));
    }, WORKER_READY_TIMEOUT_MS);
    readyTimer.unref();

    worker.on('message', (packet) => {
      if (!packet || typeof packet !== 'object') return;
      if (packet.type === 'ready') {
        if (typeof packet.instructions === 'string' && packet.instructions) {
          rec.instructions = packet.instructions;
        }
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          resolveReady(rec);
        }
        return;
      }
      if (packet.type === 'rpc_result') {
        const waiter = rec.pending.get(packet.reqId);
        if (waiter) {
          rec.pending.delete(packet.reqId);
          waiter.resolve(packet.response);
        }
      }
    });

    worker.on('error', (err) => {
      rec.closed = true;
      if (!readySettled) {
        readySettled = true;
        clearTimeout(readyTimer);
        worker.terminate().catch(() => {});
        rejectReady(err);
        return;
      }
      rejectPendingCalls(rec, err);
      if (activeWorker === rec) activeWorker = null;
      process.stderr.write(`[md-word-preview-mcp] worker error: ${(err && err.message) || err}\n`);
    });

    worker.on('exit', (code) => {
      rec.closed = true;
      if (!readySettled) {
        readySettled = true;
        clearTimeout(readyTimer);
        rejectReady(new Error(`MCP runtime worker exited before ready (code ${code})`));
        return;
      }
      if (rec.pending.size > 0) {
        rejectPendingCalls(rec, new Error(`MCP runtime worker exited unexpectedly (code ${code})`));
      }
      if (activeWorker === rec) activeWorker = null;
    });
  });
}

function callWorkerRpc(workerRec, msg) {
  return new Promise((resolveP, rejectP) => {
    if (!workerRec || workerRec.closed) {
      rejectP(new Error('MCP runtime worker is not running'));
      return;
    }
    const reqId = nextReqId++;
    workerRec.pending.set(reqId, { resolve: resolveP, reject: rejectP });
    try {
      workerRec.worker.postMessage({ type: 'rpc', reqId, msg, mcpAppsEnabled });
    } catch (err) {
      workerRec.pending.delete(reqId);
      rejectP(err);
    }
  });
}

function commitWorkerSwap(candidate, stamp, emitChanged) {
  const old = activeWorker;
  activeWorker = candidate;
  loadedStamp = stamp;
  failedStamp = '';
  failedTickCount = 0;
  pendingStamp = '';
  pendingStableTicks = 0;
  if (queuedSwap && queuedSwap.stamp === stamp) queuedSwap = null;
  if (old && old !== candidate) {
    old.closed = true;
    old.worker.terminate().catch(() => {});
  }
  if (emitChanged && initialized && !shuttingDown) {
    writeMessage({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    if (mcpAppsEnabled) {
      writeMessage({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
    }
  }
}

function runPrewarm(targetStamp) {
  if (prewarmState && prewarmState.stamp === targetStamp) {
    return prewarmState.promise;
  }
  const prev = prewarmState;
  const promise = (async () => {
    if (prev) {
      const oldPrepared = await prev.promise.catch(() => null);
      if (oldPrepared && !oldPrepared.consumed && oldPrepared.candidate) {
        oldPrepared.consumed = true;
        oldPrepared.candidate.worker.terminate().catch(() => {});
      }
    }
    if (shuttingDown) return null;
    const stampBeforeSpawn = computeWatchedStamp();
    if (stampBeforeSpawn === loadedStamp) return null;
    const syn = checkWatchedFilesSyntax();
    if (!syn.ok) {
      failedStamp = stampBeforeSpawn;
      failedTickCount = 0;
      process.stderr.write(`[md-word-preview-mcp] hot-reload skipped (syntax error in ${basename(syn.file)}): ${syn.detail || syn.error}\n`);
      return null;
    }
    try {
      const candidate = await spawnWorkerAndWaitReady();
      if (shuttingDown) {
        candidate.worker.terminate().catch(() => {});
        return null;
      }
      return { candidate, stamp: stampBeforeSpawn, consumed: false };
    } catch (err) {
      failedStamp = stampBeforeSpawn;
      failedTickCount = 0;
      process.stderr.write(`[md-word-preview-mcp] hot-reload aborted (worker boot failed): ${(err && err.message) || err}\n`);
      return null;
    }
  })().finally(() => {
    if (prewarmState && prewarmState.promise === promise) prewarmState = null;
  });
  prewarmState = { stamp: targetStamp, promise };
  return promise;
}

async function ensureFreshWorker({ emitChanged = true } = {}) {
  if (shuttingDown) throw new Error('MCP server is shutting down');
  if (!activeWorker || activeWorker.closed) {
    const stamp = computeWatchedStamp();
    const candidate = await spawnWorkerAndWaitReady();
    if (shuttingDown) {
      candidate.worker.terminate().catch(() => {});
      throw new Error('MCP server is shutting down');
    }
    activeWorker = candidate;
    loadedStamp = stamp;
    failedStamp = '';
    failedTickCount = 0;
    pendingStamp = '';
    pendingStableTicks = 0;
    return activeWorker;
  }
  if (hotReloadEnabled) {
    const currentStamp = computeWatchedStamp();
    if (currentStamp !== loadedStamp && currentStamp !== failedStamp) {
      const prepared = await runPrewarm(currentStamp);
      if (prepared && !prepared.consumed) {
        prepared.consumed = true;
        if (shuttingDown || loadedStamp === prepared.stamp) {
          prepared.candidate.worker.terminate().catch(() => {});
        } else {
          commitWorkerSwap(prepared.candidate, prepared.stamp, emitChanged);
        }
      }
    }
  }
  return activeWorker;
}

function triggerBackgroundReload(targetStamp) {
  if (shuttingDown || !activeWorker || activeWorker.closed || prewarmState) return;
  if (queuedSwap && queuedSwap.stamp === targetStamp) return;
  runPrewarm(targetStamp).then((prepared) => {
    if (!prepared || prepared.consumed) return;
    if (shuttingDown || loadedStamp === prepared.stamp) {
      prepared.consumed = true;
      prepared.candidate.worker.terminate().catch(() => {});
      return;
    }
    if (queuedSwap && queuedSwap.prepared && !queuedSwap.prepared.consumed) {
      queuedSwap.prepared.consumed = true;
      queuedSwap.prepared.candidate.worker.terminate().catch(() => {});
    }
    queuedSwap = { stamp: prepared.stamp, prepared };
    rpcQueue = rpcQueue.then(() => {
      try {
        if (prepared.consumed) return;
        prepared.consumed = true;
        if (shuttingDown || loadedStamp === prepared.stamp) {
          prepared.candidate.worker.terminate().catch(() => {});
          return;
        }
        commitWorkerSwap(prepared.candidate, prepared.stamp, true);
      } finally {
        if (queuedSwap && queuedSwap.prepared === prepared) queuedSwap = null;
      }
    }).catch((err) => {
      process.stderr.write(`[md-word-preview-mcp] reload swap error: ${(err && err.message) || err}\n`);
    });
  }).catch(() => {});
}

function startWatcher() {
  if (!hotReloadEnabled || watchTimer) return;
  watchTimer = setInterval(() => {
    if (shuttingDown || !activeWorker || activeWorker.closed || prewarmState) return;
    const stamp = computeWatchedStamp();
    if (stamp === loadedStamp) {
      pendingStamp = '';
      pendingStableTicks = 0;
      failedStamp = '';
      failedTickCount = 0;
      return;
    }
    if (queuedSwap && queuedSwap.stamp === stamp) return;
    if (stamp !== pendingStamp) {
      pendingStamp = stamp;
      pendingStableTicks = 1;
      return;
    }
    pendingStableTicks += 1;
    if (pendingStableTicks < 2) return;
    if (stamp === failedStamp) {
      failedTickCount += 1;
      if (failedTickCount < FAILED_RETRY_TICKS) return;
      failedTickCount = 0;
    }
    triggerBackgroundReload(stamp);
  }, watchIntervalMs);
  watchTimer.unref();
}

function stopWatcher() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
}

async function shutdownWorkers() {
  const jobs = [];
  if (queuedSwap && queuedSwap.prepared && !queuedSwap.prepared.consumed) {
    const qs = queuedSwap.prepared;
    queuedSwap = null;
    qs.consumed = true;
    if (qs.candidate) jobs.push(qs.candidate.worker.terminate().catch(() => {}));
  }
  if (prewarmState) {
    const ps = prewarmState;
    jobs.push(ps.promise.then((prepared) => {
      if (prepared && !prepared.consumed && prepared.candidate) {
        prepared.consumed = true;
        return prepared.candidate.worker.terminate().catch(() => {});
      }
    }).catch(() => {}));
  }
  if (activeWorker) {
    const w = activeWorker;
    activeWorker = null;
    w.closed = true;
    jobs.push(w.worker.terminate().catch(() => {}));
  }
  await Promise.all(jobs);
}

const WORKER_RPC_METHODS = new Set(['tools/list', 'resources/list', 'resources/read', 'tools/call']);

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  if (method === 'initialize') {
    const proto = (params && params.protocolVersion) || '2024-11-05';
    const clientExt = (params && params.capabilities && (params.capabilities.extensions || params.capabilities.experimental)) || {};
    if (clientExt[MCP_UI_EXTENSION_ID]) mcpAppsEnabled = true;
    let instructions = FALLBACK_SERVER_INSTRUCTIONS;
    try {
      const w = await ensureFreshWorker({ emitChanged: false });
      if (w && typeof w.instructions === 'string' && w.instructions) {
        instructions = w.instructions;
      }
    } catch (err) {
      process.stderr.write(`[md-word-preview-mcp] worker init fallback: ${(err && err.message) || err}\n`);
    }
    initialized = true;
    const capabilities = mcpAppsEnabled
      ? {
          tools: { listChanged: true },
          resources: { listChanged: true },
          extensions: { [MCP_UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME] } },
        }
      : { tools: { listChanged: true } };
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: proto,
        capabilities,
        serverInfo: { name: 'md-word-preview-mcp', version: '2.4.4' },
        instructions,
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') {
    if (hasId) writeMessage({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (WORKER_RPC_METHODS.has(method)) {
    try {
      const w = await ensureFreshWorker({ emitChanged: true });
      const resp = await callWorkerRpc(w, msg);
      if (resp) writeMessage(resp);
    } catch (err) {
      const message = (err && err.message) || String(err);
      if (method === 'tools/call') {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
        });
      } else if (hasId) {
        writeMessage({ jsonrpc: '2.0', id, error: { code: -32603, message } });
      }
    }
    return;
  }
  if (hasId) {
    writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

function dispatchJson(rawText) {
  let msg;
  try { msg = JSON.parse(rawText); } catch {
    rpcQueue = rpcQueue.then(() => {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    });
    return;
  }
  rpcQueue = rpcQueue.then(() => handleRpcMessage(msg)).catch((err) => {
    process.stderr.write(`[md-word-preview-mcp] rpc error: ${err && err.message ? err.message : err}\n`);
  });
}

function isHeaderPrefix(text, hasNewline) {
  if (/^content-(?:length|type)\s*:/i.test(text)) return true;
  if (hasNewline) return false;
  const low = text.toLowerCase();
  return 'content-length:'.startsWith(low) || 'content-type:'.startsWith(low);
}

function startStdioServer() {
  let buf = Buffer.alloc(0);
  const drain = (isEof = false) => {
    while (buf.length > 0) {
      const head = buf.slice(0, Math.min(buf.length, 64)).toString('utf8');
      const ws = head.match(/^\s+/);
      if (ws) {
        buf = buf.slice(Buffer.byteLength(ws[0], 'utf8'));
        continue;
      }
      const nl = buf.indexOf('\n');
      const lead = buf.slice(0, Math.min(buf.length, 64)).toString('utf8');
      if (isHeaderPrefix(lead, nl >= 0)) {
        let sep = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        const lfSep = buf.indexOf('\n\n');
        if (lfSep >= 0 && (sep < 0 || lfSep < sep)) { sep = lfSep; sepLen = 2; }
        if (sep < 0) {
          if (isEof || buf.length > 65536) buf = Buffer.alloc(0);
          return;
        }
        const hdr = buf.slice(0, sep).toString('utf8');
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        if (m) {
          useContentLength = true;
          const len = Number.parseInt(m[1], 10);
          if (!Number.isFinite(len) || len < 0 || len > MAX_STDIO_FRAME_BYTES) {
            buf = Buffer.alloc(0);
            writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Frame exceeds limit' } });
            return;
          }
          const total = sep + sepLen + len;
          if (buf.length < total) return;
          const body = buf.slice(sep + sepLen, total).toString('utf8');
          buf = buf.slice(total);
          dispatchJson(body);
          continue;
        }
        buf = buf.slice(sep + sepLen);
        continue;
      }
      if (nl < 0) {
        if (buf.length > MAX_STDIO_FRAME_BYTES) { buf = Buffer.alloc(0); return; }
        if (isEof) {
          const tail = buf.toString('utf8').trim();
          buf = Buffer.alloc(0);
          if (tail) dispatchJson(tail);
        }
        return;
      }
      const line = buf.slice(0, nl).toString('utf8').trim();
      buf = buf.slice(nl + 1);
      if (line) dispatchJson(line);
    }
  };

  let signalHandled = false;
  const onSignal = () => {
    if (signalHandled) return;
    signalHandled = true;
    shuttingDown = true;
    stopWatcher();
    shutdownWorkers().finally(() => process.exit(0));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') onSignal();
  });

  startWatcher();
  process.stdin.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); drain(false); });
  process.stdin.on('end', () => {
    drain(true);
    stopWatcher();
    rpcQueue = rpcQueue.finally(async () => {
      shuttingDown = true;
      await shutdownWorkers();
    });
  });
}

if (isEntrypoint(import.meta.url)) startStdioServer();
