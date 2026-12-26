import { execFile } from 'node:child_process';
import { AGENT_MODEL_ID_RE } from './agent-models.mjs';
import { readJson, sendJson } from './http-helpers.mjs';

const CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_AGENT_MESSAGE_CHARS = 24000;

export function isAgyAgentReady({ mode = '', uiToken = '' } = {}) {
  return mode === 'agy'
    && Boolean(uiToken)
    && Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN);
}

export function sanitizeAgentApiStderr(stderr) {
  const raw = String(stderr || '').replace(/\r/g, '').trim();
  if (!raw) return 'agentapi 调用失败';
  const cleaned = raw
    .split('\n')
    .map((ln) => ln.trim())
    .filter((ln) => ln && !/^command failed:/i.test(ln))
    .join(' | ')
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '<path>')
    .replace(/\/(?:Users|home|tmp|var|opt|etc)\/[^\s"'`]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'agentapi 调用失败').slice(0, 240);
}

export function checkAgyAgentHost({ mode = '', uiToken = '' } = {}) {
  if (mode === 'agy' && !uiToken) {
    return { statusCode: 403, error: 'Antigravity sidecar 缺少有效 UI Token，拒绝调用宿主 Agent API' };
  }
  if (!isAgyAgentReady({ mode, uiToken })) {
    return { statusCode: 501, error: '当前非 Antigravity 宿主环境，无法直接调用 agentapi' };
  }
  return null;
}

export function runAgyAgentApi(args, { projectId = '', mode = '', uiToken = '' } = {}) {
  const gateErr = checkAgyAgentHost({ mode, uiToken });
  if (gateErr) {
    return Promise.reject(Object.assign(new Error(gateErr.error), { statusCode: gateErr.statusCode }));
  }
  const exe = String(process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  if (exe && (exe.includes('\0') || /\.(?:cmd|bat)$/i.test(exe))) {
    return Promise.reject(Object.assign(new Error('拒绝通过 .cmd / .bat 批处理脚本执行 agentapi'), { statusCode: 502 }));
  }
  const env = { ...process.env };
  if (projectId && typeof projectId === 'string') env.ANTIGRAVITY_PROJECT_ID = projectId.slice(0, 200);
  const file = exe || 'agentapi';
  const execArgs = exe ? ['agentapi', ...args] : args;
  return new Promise((resolveP, rejectP) => {
    execFile(file, execArgs, { encoding: 'utf8', env, timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if (err.killed || err.signal === 'SIGTERM') {
          return rejectP(Object.assign(new Error('调用宿主 Agent 超时（30 秒）'), { statusCode: 504 }));
        }
        if (!String(stderr || '').trim() && err.code === 'ENOENT') {
          return rejectP(Object.assign(new Error('找不到宿主 agentapi 可执行文件'), { statusCode: 502 }));
        }
        return rejectP(Object.assign(new Error(sanitizeAgentApiStderr(stderr)), { statusCode: 502 }));
      }
      const txt = String(stdout || '').trim();
      if (!txt) return resolveP({ ok: true });
      try { resolveP(JSON.parse(txt)); } catch { resolveP({ ok: true, raw: txt }); }
    });
  });
}

export async function handleSidecarAgentApi(req, res, url, method, { mode = '', uiToken = '' } = {}) {
  if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  const body = await readJson(req, 512 * 1024);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
  }
  const rawProjectId = body.projectId === undefined || body.projectId === null ? '' : String(body.projectId);
  if (rawProjectId.includes('\0')) return sendJson(res, 400, { ok: false, error: '非法 projectId 参数' });
  const projectId = rawProjectId.trim().slice(0, 200);
  const rawModel = body.model === undefined || body.model === null ? '' : String(body.model);
  if (/[\x00-\x1f\x7f]/.test(rawModel)) return sendJson(res, 400, { ok: false, error: '非法 model 参数' });
  const trimmedModel = rawModel.trim();
  if (trimmedModel && !AGENT_MODEL_ID_RE.test(trimmedModel)) {
    return sendJson(res, 400, { ok: false, error: '非法 model 参数' });
  }
  const resolvedModel = (!trimmedModel || trimmedModel.toLowerCase() === 'inherit' || /^codex:/i.test(trimmedModel))
    ? 'flash'
    : trimmedModel;
  const hostCtx = { mode, uiToken };

  if (url.pathname === '/_sidecar/get-conversation-metadata') {
    const rawConvId = String(body.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '');
    const convId = rawConvId.trim();
    if (rawConvId.includes('\0') || !CONV_ID_RE.test(convId)) return sendJson(res, 400, { ok: false, error: '缺少有效 conversationId' });
    const gateErr = checkAgyAgentHost(hostCtx);
    if (gateErr) return sendJson(res, gateErr.statusCode, { ok: false, error: gateErr.error });
    return sendJson(res, 200, await runAgyAgentApi(['get-conversation-metadata', convId], { projectId, ...hostCtx }));
  }
  if (url.pathname === '/_sidecar/send-message') {
    const rawConvId = String(body.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '');
    const convId = rawConvId.trim();
    const rawMessage = body.message === undefined || body.message === null ? '' : String(body.message);
    const message = rawMessage.trim();
    const rawTitle = body.title === undefined || body.title === null ? '' : String(body.title);
    if (rawTitle.includes('\0')) return sendJson(res, 400, { ok: false, error: '非法 title 参数' });
    const title = rawTitle.trim().slice(0, 120);
    if (rawConvId.includes('\0') || !CONV_ID_RE.test(convId)) return sendJson(res, 400, { ok: false, error: '缺少当前会话 ID，请先在主对话发一条消息后再直发' });
    if (rawMessage.includes('\0') || !message || message.length > MAX_AGENT_MESSAGE_CHARS) {
      return sendJson(res, 400, { ok: false, error: `消息内容为空、含非法字符或超出 ${MAX_AGENT_MESSAGE_CHARS} 字符限制` });
    }
    const gateErr = checkAgyAgentHost(hostCtx);
    if (gateErr) return sendJson(res, gateErr.statusCode, { ok: false, error: gateErr.error });
    const safeMessage = message.startsWith('-') ? ` ${message}` : message;
    const args = ['send-message'];
    if (title && !title.startsWith('-')) args.push('--title', title);
    args.push(convId, safeMessage);
    return sendJson(res, 200, await runAgyAgentApi(args, { projectId, ...hostCtx }));
  }
  if (url.pathname === '/_sidecar/new-conversation') {
    const rawMessage = body.message === undefined || body.message === null ? '' : String(body.message);
    const message = rawMessage.trim();
    const rawTitle = body.title === undefined || body.title === null ? '' : String(body.title);
    if (rawTitle.includes('\0')) return sendJson(res, 400, { ok: false, error: '非法 title 参数' });
    const title = rawTitle.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120);
    if (rawMessage.includes('\0') || !message || message.length > MAX_AGENT_MESSAGE_CHARS) {
      return sendJson(res, 400, { ok: false, error: `消息内容为空、含非法字符或超出 ${MAX_AGENT_MESSAGE_CHARS} 字符限制` });
    }
    const gateErr = checkAgyAgentHost(hostCtx);
    if (gateErr) return sendJson(res, gateErr.statusCode, { ok: false, error: gateErr.error });
    const safeMessage = message.startsWith('-') ? ` ${message}` : message;
    const args = ['new-conversation', `--model=${resolvedModel}`];
    if (title && !title.startsWith('-')) args.push(`--title=${title}`);
    args.push(safeMessage);
    return sendJson(res, 200, await runAgyAgentApi(args, { projectId, ...hostCtx }));
  }
  return sendJson(res, 404, { ok: false, error: 'Not Found' });
}
