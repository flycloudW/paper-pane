import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const UNIVERSAL_PRELOAD = `(function(){
  var q = new URLSearchParams(window.location.search || '');
  var inj = window.__ANTIGRAVITY_SIDECAR_CONFIG__ || null;
  var storedTok = '';
  try { storedTok = sessionStorage.getItem('__mdwp_tok__') || ''; } catch (_) {}
  var tok = (inj && typeof inj.token === 'string' ? inj.token : null) || q.get('token') || storedTok || '';
  if (tok) { try { sessionStorage.setItem('__mdwp_tok__', tok); } catch (_) {} }
  window.__WORD_PREVIEW_TOKEN__ = tok;
  window.__WORD_PREVIEW_HOST__ = q.get('host') || (inj ? 'agy' : 'standalone');
  if (q.has('token') && window.history && typeof window.history.replaceState === 'function') {
    try {
      q.delete('token');
      var qs = q.toString();
      window.history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '') + (window.location.hash || ''));
    } catch (_) {}
  }
  window.sidecar = {
    fetch: function(url, opts) {
      var o = Object.assign({}, opts || {});
      var h = new Headers(o.headers || {});
      if (!h.has('Content-Type') && o.body) h.set('Content-Type', 'application/json');
      if (tok) h.set('X-Sidecar-Token', tok);
      o.headers = h;
      return fetch(url, o);
    },
    ui: { setTabTitle: function(t){ if (t) document.title = String(t); } }
  };
})();\n`;

export const AGY_PRELOAD_BOOTSTRAP = `(function(){
  try {
    var inj = (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__) || null;
    var rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) || window.location.search || '';
    var q = new URLSearchParams(rawSearch);
    var tok = (inj && typeof inj.token === 'string' && inj.token) || q.get('token') || '';
    var cid = (inj && typeof inj.conversationId === 'string' && inj.conversationId) || q.get('conversationId') || '';
    if (tok) {
      sessionStorage.setItem('__mdwp_agy_cfg__', JSON.stringify({
        token: tok,
        conversationId: cid,
        remoteHost: Boolean(inj && inj.remoteHost === true),
        search: rawSearch,
      }));
      sessionStorage.setItem('__mdwp_tok__', tok);
    } else {
      var saved = sessionStorage.getItem('__mdwp_agy_cfg__');
      var cfg = null;
      if (saved) { try { cfg = JSON.parse(saved); } catch (_) {} }
      var fallbackTok = (cfg && typeof cfg.token === 'string' && cfg.token) || sessionStorage.getItem('__mdwp_tok__') || '';
      if (fallbackTok) {
        if (!window.__ANTIGRAVITY_SIDECAR_CONFIG__ || !window.__ANTIGRAVITY_SIDECAR_CONFIG__.token) {
          window.__ANTIGRAVITY_SIDECAR_CONFIG__ = Object.assign(
            {},
            (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__) || {},
            {
              token: fallbackTok,
              conversationId: (cfg && typeof cfg.conversationId === 'string') ? cfg.conversationId : '',
              remoteHost: Boolean(cfg && cfg.remoteHost === true),
            },
          );
        }
        if (!window.__ANTIGRAVITY_SIDECAR_SEARCH__ && cfg && typeof cfg.search === 'string' && cfg.search) {
          window.__ANTIGRAVITY_SIDECAR_SEARCH__ = cfg.search;
        }
      }
    }
  } catch (_) {}
})();\n`;

export const AGY_TOKEN_SHIM = `\n;(function(){
  var q = new URLSearchParams(window.__ANTIGRAVITY_SIDECAR_SEARCH__ || window.location.search || '');
  var hostParam = q.get('host');
  if (hostParam) window.__WORD_PREVIEW_HOST__ = hostParam;
  if (!window.__WORD_PREVIEW_TOKEN__) {
    var inj = window.__ANTIGRAVITY_SIDECAR_CONFIG__ || null;
    var stored = '';
    try { stored = sessionStorage.getItem('__mdwp_tok__') || ''; } catch (_) {}
    window.__WORD_PREVIEW_TOKEN__ = (inj && typeof inj.token === 'string' ? inj.token : '') || q.get('token') || stored || '';
  }
})();\n`;

export function loadPreloadJs(useAgySdk) {
  if (!useAgySdk) return UNIVERSAL_PRELOAD;
  const candidates = [join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')];
  if (process.env.NODE_PATH) {
    for (const d of process.env.NODE_PATH.split(delimiter)) {
      if (d.trim()) candidates.push(join(d.trim(), 'sidecar_sdk', 'preload.js'));
    }
  }
  for (const c of candidates) {
    try { if (existsSync(c)) return AGY_PRELOAD_BOOTSTRAP + readFileSync(c, 'utf8') + AGY_TOKEN_SHIM; } catch {}
  }
  return UNIVERSAL_PRELOAD;
}

export function isLoopbackHostName(h) {
  const s = String(h || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s === '[::1]';
}

export function isAllowedHost(req, hasToken) {
  const rawHost = String(req.headers.host || '').trim();
  if (!rawHost) return false;
  try {
    const parsed = new URL(`http://${rawHost}`);
    if (isLoopbackHostName(parsed.hostname)) return true;
    return Boolean(hasToken);
  } catch {
    return false;
  }
}

export function isAllowedOrigin(req, hasToken) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  if (origin === 'null') return false;
  if (/^vscode-webview:\/\//i.test(origin) || /^sidecar:\/\//i.test(origin) || (hasToken && /^plugin:\/\//i.test(origin))) return true;
  try {
    const u = new URL(origin);
    if (isLoopbackHostName(u.hostname)) return true;
    if (hasToken) {
      const fwd = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
      if (fwd && u.host.toLowerCase() === fwd) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

export function readJson(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolveP, rejectP) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooLarge) return;
      total += c.length;
      if (total > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return rejectP(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
      const s = Buffer.concat(chunks).toString('utf8').trim();
      if (!s) return resolveP({});
      if (ct && !ct.includes('application/json') && !ct.includes('+json')) {
        return rejectP(Object.assign(new Error('POST JSON 接口要求 Content-Type: application/json'), { statusCode: 415 }));
      }
      if (!ct && req.headers.origin) {
        return rejectP(Object.assign(new Error('缺少 Content-Type: application/json'), { statusCode: 415 }));
      }
      try { resolveP(JSON.parse(s)); } catch { rejectP(Object.assign(new Error('JSON 格式错误'), { statusCode: 400 })); }
    });
    req.on('error', rejectP);
  });
}

export function verifyToken(req, url, expectedToken) {
  if (!expectedToken) return true;
  const h = req.headers['x-sidecar-token'];
  const provided = typeof h === 'string' && h ? h : (url.searchParams.get('token') || '');
  if (!provided) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expectedToken).digest();
  return timingSafeEqual(a, b) && provided.length === expectedToken.length;
}
