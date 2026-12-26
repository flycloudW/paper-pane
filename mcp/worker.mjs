import { parentPort, workerData } from 'node:worker_threads';
import { handleRuntimeRpc, SERVER_INSTRUCTIONS, setMcpAppsEnabled } from './runtime.mjs';

let mcpAppsEnabled = Boolean(
  (workerData && workerData.mcpAppsEnabled) || process.env.MD_WORD_PREVIEW_MCP_APPS === '1'
);
setMcpAppsEnabled(mcpAppsEnabled);

if (parentPort) {
  parentPort.on('message', async (packet) => {
    if (!packet || typeof packet !== 'object') return;
    if (packet.type === 'shutdown') {
      try { parentPort.close(); } catch {}
      return;
    }
    if (packet.type !== 'rpc') return;
    const { reqId, msg } = packet;
    if (typeof packet.mcpAppsEnabled === 'boolean') {
      mcpAppsEnabled = packet.mcpAppsEnabled;
    }
    try {
      const response = await handleRuntimeRpc(msg, { mcpAppsEnabled });
      parentPort.postMessage({ type: 'rpc_result', reqId, response });
    } catch (err) {
      const message = (err && err.message) || String(err);
      const hasId = msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null;
      const isToolCall = msg && typeof msg === 'object' && msg.method === 'tools/call';
      const response = hasId
        ? (isToolCall
            ? {
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true },
              }
            : { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } })
        : null;
      parentPort.postMessage({ type: 'rpc_result', reqId, response });
    }
  });

  parentPort.postMessage({
    type: 'ready',
    instructions: SERVER_INSTRUCTIONS,
  });
}
