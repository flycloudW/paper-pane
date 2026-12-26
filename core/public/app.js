(function () {
  const $ = (id) => document.getElementById(id);

  const urlQuery = new URLSearchParams(window.location.search || '');
  const codexSurface = urlQuery.get('surface') || window.__WORD_PREVIEW_CODEX_SURFACE__ || '';
  const noRestoreLastFile = urlQuery.get('noRestoreLast') === '1';
  let codexShellNonce = '';
  let codexParentOrigin = '';
  try {
    const hm = String(window.location.hash || '').match(/(?:^|[#&])codexNonce=([^&]+)/);
    if (hm && hm[1]) {
      codexShellNonce = decodeURIComponent(hm[1]);
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }
  } catch {}

  const state = {
    filePath: '',
    docKind: 'md',
    docxLockSpec: true,
    eol: '\n',
    mtimeMs: 0,
    contentHash: '',
    assetsStamp: '',
    tagsStamp: '',
    historyStamp: '',
    assetVersion: '',
    bootId: '',
    dirty: false,
    mode: 'welcome',
    presets: [],
    presetId: 'cn-thesis',
    capabilities: null,
    hostMode: urlQuery.get('host') || window.__WORD_PREVIEW_HOST__ || 'standalone',
    agentDispatch: { agyAgentApi: false, proposalCliPath: '' },
    agentModelId: 'inherit',
    agentModels: [],
    hostAgentModels: [],
    hostModelsMeta: null,
    agentModelsMeta: '',
    agentModelsLive: false,
    agentModelsLoading: false,
    figureTags: {},
    figureTagItems: [],
    blockTags: {},
    proposals: [],
    bookmark: null,
    dispatchBusy: false,
    autoRefresh: true,
    rendering: false,
    zoomMode: 'fit',
    zoomPct: 100,
    blobUrls: [],
    toastTimer: null,
  };

  function getFetcher() {
    return window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch.bind(window.sidecar)
      : window.fetch.bind(window);
  }

  async function api(url, opts = {}) {
    const reqOpts = { ...opts };
    if (reqOpts.body !== undefined) {
      if (typeof reqOpts.body !== 'string') reqOpts.body = JSON.stringify(reqOpts.body);
      reqOpts.headers = { 'Content-Type': 'application/json', ...(reqOpts.headers || {}) };
    }
    const resp = await getFetcher()(url, reqOpts);
    const parsed = await resp.json().catch(() => null);
    const data = (parsed && typeof parsed === 'object')
      ? parsed
      : { ok: false, error: `HTTP ${resp.status}` };
    if (!resp.ok || data.ok === false) {
      const err = new Error(data.error || `请求失败 (${resp.status})`);
      err.status = !resp.ok ? (Number(resp.status) || 0) : (Number(data.status) || Number(resp.status) || 0);
      err.data = data;
      throw err;
    }
    return data;
  }

  function isSameFilePath(a, b) {
    const sa = String(a || '').trim();
    const sb = String(b || '').trim();
    if (!sa || !sb) return false;
    const isCaseSensitive = state.capabilities && state.capabilities.platform === 'linux';
    return isCaseSensitive ? sa === sb : sa.toLowerCase() === sb.toLowerCase();
  }

  function normRelKey(src) {
    let s = String(src || '').trim();
    const m = s.match(/^(.*?\.(?:png|jpe?g|gif|webp|svg|bmp))(?:[?#].*)?$/i);
    s = m ? m[1] : s.split(/[?#]/)[0];
    try { s = decodeURIComponent(s); } catch {}
    return s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  }

  function getCodexBridge() {
    return (window.__WORD_PREVIEW_CODEX_BRIDGE__ && typeof window.__WORD_PREVIEW_CODEX_BRIDGE__ === 'object')
      ? window.__WORD_PREVIEW_CODEX_BRIDGE__
      : null;
  }

  function isCodexNativeRpc() {
    const b = getCodexBridge();
    return Boolean(b && b.isNativeRpc);
  }

  function isCodexAppHost() {
    const mode = state.hostMode || window.__WORD_PREVIEW_HOST__ || '';
    return mode === 'codex-app' && (Boolean(getCodexBridge()) || Boolean(window.parent && window.parent !== window));
  }

  function postToHostParent(payload) {
    if (isCodexNativeRpc()) return;
    const mode = state.hostMode || window.__WORD_PREVIEW_HOST__ || '';
    if (window.parent && window.parent !== window && (mode === 'vscode' || mode === 'codex-app' || Boolean(window.sidecar))) {
      const msg = (mode === 'codex-app' && codexShellNonce && payload && typeof payload === 'object')
        ? { ...payload, nonce: codexShellNonce }
        : payload;
      const targetOrigin = (mode === 'codex-app' && codexParentOrigin) ? codexParentOrigin : '*';
      try { window.parent.postMessage(msg, targetOrigin); } catch {}
    }
  }

  let codexDispatchSeq = 1;
  const pendingCodexDispatches = new Map();

  function dispatchViaCodexApp(payload) {
    const bridge = getCodexBridge();
    if (bridge && typeof bridge.dispatchAgent === 'function') {
      return Promise.resolve(bridge.dispatchAgent(payload));
    }
    const requestId = `cdx_${Date.now().toString(36)}_${codexDispatchSeq++}`;
    return new Promise((resolveP) => {
      const timer = setTimeout(() => {
        if (pendingCodexDispatches.delete(requestId)) {
          resolveP({ ok: false, error: '等待 Codex 宿主响应超时' });
        }
      }, 12000);
      pendingCodexDispatches.set(requestId, (res) => {
        clearTimeout(timer);
        resolveP(res || { ok: false, error: '空响应' });
      });
      postToHostParent({ type: 'mdwp:dispatch-agent', requestId, ...payload });
    });
  }

  let activePaperSelection = '';
  let activeSelectionBlock = null;
  let lastPostedContextSig = '';
  let contextSyncInFlight = false;
  let contextSyncPending = false;
  let contextSyncGen = 0;
  let contextSyncTimer = null;
  let lastViewportBlockIdx = -1;
  let lastEditingBlockIdx = -1;

  function invalidateContextSyncCache() {
    lastPostedContextSig = '';
    contextSyncGen += 1;
  }

  function resolveContextHost() {
    if (isCodexAppHost()) return 'codex-app';
    const raw = String(state.hostMode || window.__WORD_PREVIEW_HOST__ || '').trim();
    if (raw && raw !== 'standalone') return raw;
    if (window.__ANTIGRAVITY_SIDECAR_CONFIG__) return 'agy';
    return raw || 'standalone';
  }

  function isSameBlockContext(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.idx === b.idx
      && a.bodyIndex === b.bodyIndex
      && a.anchor === b.anchor
      && a.blockType === b.blockType
      && a.startLine === b.startLine
      && a.endLine === b.endLine
      && a.raw === b.raw;
  }

  function buildContextCounts() {
    const openBlockCount = Object.values(state.blockTags || {}).filter((t) => t && t.status && t.status !== 'done').length;
    const openFigureCount = (state.figureTagItems || []).filter((t) => t && t.status && t.status !== 'done').length;
    const pendingProposalCount = (state.proposals || []).filter((p) => p && p.status === 'pending_review').length;
    return { openBlockCount, openFigureCount, pendingProposalCount };
  }

  function buildFullContextPayload() {
    const { openBlockCount, openFigureCount, pendingProposalCount } = buildContextCounts();
    const inPaper = Boolean(state.filePath && state.mode === 'paper');
    const editingBlock = (inPaper && paperEditor && typeof paperEditor.getEditingBlockContext === 'function')
      ? paperEditor.getEditingBlockContext()
      : null;
    const viewportBlock = (inPaper && paperEditor && typeof paperEditor.getViewportBlockContext === 'function')
      ? paperEditor.getViewportBlockContext()
      : null;
    lastEditingBlockIdx = editingBlock ? editingBlock.idx : -1;
    lastViewportBlockIdx = viewportBlock ? viewportBlock.idx : -1;
    const selection = inPaper ? activePaperSelection : '';
    const selectionBlock = (inPaper && selection) ? (activeSelectionBlock || null) : null;
    return {
      filePath: state.filePath || '',
      fileName: state.filePath ? baseName(state.filePath) : '',
      docKind: state.filePath ? (state.docKind || 'md') : '',
      mode: state.mode || 'welcome',
      selection,
      selectionBlock,
      editingBlock,
      viewportBlock,
      openBlockCount,
      openFigureCount,
      pendingProposalCount,
      host: resolveContextHost(),
    };
  }

  function postLiveContextNow() {
    if (contextSyncInFlight) {
      contextSyncPending = true;
      return;
    }
    const payload = buildFullContextPayload();
    const sig = JSON.stringify(payload);
    if (sig === lastPostedContextSig) return;
    const myGen = contextSyncGen;
    contextSyncInFlight = true;
    contextSyncPending = false;
    const headers = { 'Content-Type': 'application/json' };
    if (!(window.sidecar && typeof window.sidecar.fetch === 'function')) {
      const tok = resolveClientToken();
      if (tok) headers['X-Sidecar-Token'] = tok;
    }
    Promise.resolve(getFetcher()('/api/context', {
      method: 'POST',
      headers,
      body: sig,
    })).then((resp) => {
      if (resp && resp.ok && myGen === contextSyncGen) {
        lastPostedContextSig = sig;
      }
    }).catch(() => {}).finally(() => {
      contextSyncInFlight = false;
      if (contextSyncPending) {
        contextSyncPending = false;
        postLiveContextNow();
      }
    });
  }

  function scheduleContextSync(delayMs = 180) {
    const effDelay = isCodexNativeRpc() ? Math.max(delayMs, 300) : delayMs;
    clearTimeout(contextSyncTimer);
    contextSyncTimer = setTimeout(() => {
      contextSyncTimer = null;
      postLiveContextNow();
    }, effDelay);
  }

  function emitCodexContextUpdate(selection = undefined, selectionBlock = undefined) {
    if (selection !== undefined) {
      activePaperSelection = String(selection || '').trim().slice(0, 2400);
      if (selectionBlock !== undefined) {
        activeSelectionBlock = activePaperSelection ? (selectionBlock || null) : null;
      } else if (!activePaperSelection) {
        activeSelectionBlock = null;
      }
    }
    if (!state.filePath || state.mode !== 'paper') {
      activePaperSelection = '';
      activeSelectionBlock = null;
    }
    if (isCodexAppHost()) {
      const { openBlockCount, openFigureCount, pendingProposalCount } = buildContextCounts();
      const ctxPayload = {
        filePath: state.filePath || '',
        fileName: state.filePath ? baseName(state.filePath) : '',
        openBlockCount,
        openFigureCount,
        pendingProposalCount,
        selection: activePaperSelection.slice(0, 1200),
      };
      const bridge = getCodexBridge();
      if (bridge && typeof bridge.updateModelContext === 'function') {
        bridge.updateModelContext(ctxPayload);
      } else {
        postToHostParent({ type: 'mdwp:context-update', ...ctxPayload });
      }
    }
    scheduleContextSync(180);
  }

  function bindCodexSelectionSync() {
    let selTimer = null;
    const excludeSel = 'button, input, textarea, select, [contenteditable="true"], .be-wysiwyg-wrap, .wys-math-pop, .paper-page-break, .paper-page-badge, .prop-review-card, .blk-tag-banner, .fig-tag-banner, .block-editor-box';

    const syncSelectionNow = () => {
      if (!state.filePath || state.mode !== 'paper') {
        if (activePaperSelection || activeSelectionBlock) emitCodexContextUpdate('', null);
        return;
      }
      const sheet = $('paperSheet');
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sheet || !sel || sel.isCollapsed || !sel.rangeCount) {
        if (!document.hasFocus()) return;
        if (activePaperSelection || activeSelectionBlock) emitCodexContextUpdate('', null);
        return;
      }
      const anchorNode = sel.anchorNode;
      const focusNode = sel.focusNode;
      const inSheet = anchorNode && focusNode && sheet.contains(anchorNode) && sheet.contains(focusNode);
      if (!inSheet) {
        if (!document.hasFocus()) return;
        if (activePaperSelection || activeSelectionBlock) emitCodexContextUpdate('', null);
        return;
      }
      const anchorEl = anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement;
      const focusEl = focusNode.nodeType === 1 ? focusNode : focusNode.parentElement;
      if (
        (anchorEl && (anchorEl.isContentEditable || (anchorEl.closest && anchorEl.closest(excludeSel))))
        || (focusEl && (focusEl.isContentEditable || (focusEl.closest && focusEl.closest(excludeSel))))
      ) {
        if (!document.hasFocus()) return;
        if (activePaperSelection || activeSelectionBlock) emitCodexContextUpdate('', null);
        return;
      }
      const txt = String(sel.toString() || '').replace(/\s+/g, ' ').trim().slice(0, 2400);
      if (!txt) {
        if (!document.hasFocus()) return;
        if (activePaperSelection || activeSelectionBlock) emitCodexContextUpdate('', null);
        return;
      }
      const selBlock = (paperEditor && typeof paperEditor.getBlockContextAt === 'function')
        ? (paperEditor.getBlockContextAt(anchorEl) || paperEditor.getBlockContextAt(focusEl) || null)
        : null;
      if (txt !== activePaperSelection || !isSameBlockContext(selBlock, activeSelectionBlock)) {
        emitCodexContextUpdate(txt, selBlock);
      }
    };

    const scheduleSelectionSync = (delayMs = 200) => {
      clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        selTimer = null;
        syncSelectionNow();
      }, delayMs);
    };

    document.addEventListener('selectionchange', () => {
      scheduleSelectionSync(200);
    });

    const sheetEl = $('paperSheet');
    if (sheetEl) {
      sheetEl.addEventListener('mouseup', () => {
        scheduleSelectionSync(30);
      });
      sheetEl.addEventListener('dblclick', () => {
        if (state.filePath && state.mode === 'paper') {
          setTimeout(() => {
            if (paperEditor && paperEditor.isEditing && paperEditor.isEditing()) {
              scheduleContextSync(180);
            }
          }, 30);
        }
      });
      sheetEl.addEventListener('focusin', () => {
        if (state.filePath && state.mode === 'paper') scheduleContextSync(180);
      });
      sheetEl.addEventListener('focusout', () => {
        if (state.filePath && state.mode === 'paper') scheduleContextSync(220);
      });
      sheetEl.addEventListener('input', () => {
        if (state.filePath && state.mode === 'paper' && paperEditor && paperEditor.isEditing && paperEditor.isEditing()) {
          scheduleContextSync(450);
        }
      });
    }

    const syncIfEditingChanged = () => {
      if (!state.filePath || state.mode !== 'paper') return;
      const nowEditing = Boolean(paperEditor && paperEditor.isEditing && paperEditor.isEditing());
      if (nowEditing || lastEditingBlockIdx >= 0) {
        scheduleContextSync(180);
      }
    };
    document.addEventListener('mouseup', () => {
      if (lastEditingBlockIdx >= 0) setTimeout(syncIfEditingChanged, 30);
    });
    document.addEventListener('keyup', (e) => {
      if (lastEditingBlockIdx >= 0 && (e.key === 'Escape' || e.key === 'Enter')) {
        setTimeout(syncIfEditingChanged, 30);
      }
    });
  }

  function formatDispatchError(err) {
    const raw = (err && typeof err === 'object' && typeof err.message === 'string')
      ? err.message
      : String(err || '未知错误');
    const trimmed = raw.trim();
    const tryParse = (str) => {
      try {
        const obj = JSON.parse(str);
        if (obj && typeof obj.error === 'string' && obj.error.trim()) return obj.error.trim();
      } catch {}
      return '';
    };
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const parsed = tryParse(trimmed);
      if (parsed) return parsed;
    }
    const idx = trimmed.indexOf('{');
    if (idx > 0 && trimmed.endsWith('}')) {
      const parsed = tryParse(trimmed.slice(idx));
      if (parsed) return parsed;
    }
    return trimmed || '未知错误';
  }

  function findUniqueLineSlice(haystack, needle) {
    if (!needle.length) return -1;
    let found = -1;
    for (let i = 0; i <= haystack.length - needle.length; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) {
        if (found >= 0) return -1;
        found = i;
      }
    }
    return found;
  }

  function tryThreeWayMerge(baseText, localText, diskText) {
    const base = String(baseText ?? '');
    const local = String(localText ?? '');
    const disk = String(diskText ?? '');
    const bNorm = base.replace(/\r\n/g, '\n');
    const lNorm = local.replace(/\r\n/g, '\n');
    const dNorm = disk.replace(/\r\n/g, '\n');
    if (lNorm === bNorm || lNorm === dNorm) return { ok: true, merged: disk, hadLocalChanges: false };

    const eol = disk.includes('\r\n') ? '\r\n' : '\n';
    const bLines = bNorm.split('\n');
    const lLines = lNorm.split('\n');
    const dLines = dNorm.split('\n');

    let p = 0;
    while (p < bLines.length && p < lLines.length && bLines[p] === lLines[p]) p++;
    let s = 0;
    while (s < bLines.length - p && s < lLines.length - p && bLines[bLines.length - 1 - s] === lLines[lLines.length - 1 - s]) s++;

    const oldSlice = bLines.slice(p, bLines.length - s);
    const newSlice = lLines.slice(p, lLines.length - s);

    if (oldSlice.length > 0 && oldSlice.some((ln) => ln.trim().length > 0)) {
      if (findUniqueLineSlice(bLines, oldSlice) >= 0) {
        const idx = findUniqueLineSlice(dLines, oldSlice);
        if (idx >= 0) {
          const merged = [...dLines.slice(0, idx), ...newSlice, ...dLines.slice(idx + oldSlice.length)].join(eol);
          return { ok: true, merged, hadLocalChanges: true };
        }
      }
      // Fallback with ±1 line context when oldSlice itself wasn't unique in base
      const ctxStart = Math.max(0, p - 1);
      const ctxEnd = Math.min(bLines.length, bLines.length - s + 1);
      const ctxOld = bLines.slice(ctxStart, ctxEnd);
      const ctxNew = [...bLines.slice(ctxStart, p), ...newSlice, ...bLines.slice(bLines.length - s, ctxEnd)];
      if (findUniqueLineSlice(bLines, ctxOld) >= 0) {
        const idx = findUniqueLineSlice(dLines, ctxOld);
        if (idx >= 0) {
          const merged = [...dLines.slice(0, idx), ...ctxNew, ...dLines.slice(idx + ctxOld.length)].join(eol);
          return { ok: true, merged, hadLocalChanges: true };
        }
      }
    } else if (oldSlice.length === 0 && newSlice.length > 0) {
      const ctxBefore = [];
      for (let k = p - 1; k >= 0 && ctxBefore.length < 4; k--) {
        ctxBefore.unshift(bLines[k]);
        if (bLines[k].trim()) break;
      }
      const ctxAfter = [];
      for (let k = bLines.length - s; k < bLines.length && ctxAfter.length < 4; k++) {
        ctxAfter.push(bLines[k]);
        if (bLines[k].trim()) break;
      }
      const anchor = [...ctxBefore, ...ctxAfter];
      if (anchor.length > 0 && anchor.some((ln) => ln.trim().length > 0) && findUniqueLineSlice(bLines, anchor) >= 0) {
        const idx = findUniqueLineSlice(dLines, anchor);
        if (idx >= 0) {
          const insAt = idx + ctxBefore.length;
          const merged = [...dLines.slice(0, insAt), ...newSlice, ...dLines.slice(insAt)].join(eol);
          return { ok: true, merged, hadLocalChanges: true };
        }
      }
    }
    return { ok: false };
  }

  async function fetchBlobUrl(url) {
    const resp = await getFetcher()(url, { method: 'GET' });
    if (!resp.ok) throw new Error(`图片加载失败 (${resp.status})`);
    const objUrl = URL.createObjectURL(await resp.blob());
    state.blobUrls.push(objUrl);
    return objUrl;
  }

  function clearBlobUrls() {
    for (const u of state.blobUrls) URL.revokeObjectURL(u);
    state.blobUrls = [];
  }

  function toast(msg, isError = false, { bypassRestartMask = false } = {}) {
    let displayMsg = msg;
    let displayError = Boolean(isError);
    if (!bypassRestartMask && displayError && isInRestartWindow() && /Failed to fetch|NetworkError|Load failed|fetch failed|HTTP 50[234]|ECONN|PaperPane MCP API 代理请求失败|本地 PaperPane API 请求超时|Codex Host RPC timeout|socket|abort/i.test(String(msg || ''))) {
      displayMsg = '插件后台正在热更新，稍候自动恢复…';
      displayError = false;
    }
    const el = $('toast');
    el.textContent = displayMsg;
    el.classList.toggle('error', displayError);
    el.title = displayError ? '点击关闭提示' : '';
    el.onclick = () => el.classList.add('hidden');
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    if (!displayError) {
      state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
    }
  }

  function baseName(p) {
    return String(p || '').split(/[\\/]/).pop() || '选择 .md / .tex / .docx 文件…';
  }

  function getDocExtTag(name) {
    const low = String(name || '').toLowerCase();
    if (low.endsWith('.docx')) return { key: 'docx', label: 'DOCX', cls: 'ext-badge-docx' };
    if (low.endsWith('.tex')) return { key: 'tex', label: 'TEX', cls: 'ext-badge-tex' };
    return { key: 'md', label: 'MD', cls: 'ext-badge-md' };
  }

  function parseCssColorLuminance(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    let r = 0, g = 0, b = 0;
    const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
    if (rgb) return (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) / 255;
    return null;
  }

  function syncHostTheme(cssVars = null) {
    if (document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast')) {
      document.documentElement.dataset.theme = 'dark';
      return;
    }
    if (document.body.classList.contains('vscode-light')) {
      document.documentElement.dataset.theme = 'light';
      return;
    }
    const bgCandidate = (cssVars && (cssVars['--background'] || cssVars['--vscode-editor-background']))
      || getComputedStyle(document.documentElement).getPropertyValue('--background')
      || '';
    const lum = parseCssColorLuminance(bgCandidate);
    if (lum !== null) {
      document.documentElement.dataset.theme = lum < 0.45 ? 'dark' : 'light';
    }
  }

  let paperEditor = null;
  let historyPanel = null;
  let formatChecker = null;
  let reviewQueue = null;
  let outlineRail = null;
  let hostWorkspaceRoots = [];
  let knownScanRoots = [];
  let fileFilterExt = 'all';
  let cachedFileList = [];

  async function fetchPaperAssetUrl(url) {
    const resp = await getFetcher()(url, { method: 'GET' });
    if (!resp.ok) throw new Error(`资源加载失败 (${resp.status})`);
    return URL.createObjectURL(await resp.blob());
  }

  function getActivePreset() {
    return state.presets.find((p) => p.id === state.presetId) || state.presets[0] || null;
  }

  function updateMeta() {
    const txt = $('mdEditor').value;
    const lines = txt ? txt.split(/\r?\n/).length : 0;
    const blocks = paperEditor ? paperEditor.getBlockCount() : 0;
    $('dirtyDot').classList.toggle('hidden', !state.dirty);
    $('editorPathFoot').textContent = state.filePath || '';
    const status = state.dirty ? ' · 未保存' : ' · 已保存';
    $('metaText').textContent = state.filePath ? `${txt.length} 字 · ${lines} 行${status}` : '';
    if ($('paperMetaText')) {
      $('paperMetaText').textContent = state.filePath ? `${txt.length} 字 · ${blocks} 块${status}` : '';
    }
  }

  function syncWordToggleStates() {
    for (const id of ['chkDocxLockSpec', 'chkAutoRefresh']) {
      const inp = $(id);
      const lbl = inp && inp.closest ? inp.closest('.wp-toggle-btn') : null;
      if (lbl) lbl.classList.toggle('is-checked', Boolean(inp.checked));
    }
  }

  function closeMoreMenu(restoreFocus = false) {
    const pop = $('moreMenuPopover');
    const btn = $('btnMoreMenu');
    const wasOpen = Boolean(pop && !pop.classList.contains('hidden'));
    const hadFocus = Boolean(pop && document.activeElement && pop.contains(document.activeElement));
    if (pop) pop.classList.add('hidden');
    if (btn) {
      btn.classList.remove('is-checked');
      btn.setAttribute('aria-expanded', 'false');
      if (restoreFocus && wasOpen && hadFocus) btn.focus();
    }
  }

  let agentModelSelectSeq = 0;

  function isVscodeHost() {
    return (state.hostMode === 'vscode' || window.__WORD_PREVIEW_HOST__ === 'vscode')
      && Boolean(window.parent && window.parent !== window);
  }

  function getSavedAgentModelId() {
    try {
      const v = String(localStorage.getItem('wp_agent_model') || '').trim();
      return v || '';
    } catch { return ''; }
  }

  function saveAgentModelIdLocal(modelId) {
    try { localStorage.setItem('wp_agent_model', String(modelId || 'inherit').trim() || 'inherit'); } catch {}
  }

  function shortenModelLabel(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'inherit') return '模型';
    return s.length > 16 ? `${s.slice(0, 15)}…` : s;
  }

  function getMergedAgentModels() {
    const fallbackInherit = {
      id: 'inherit', label: '跟随主对话', shortLabel: '模型',
      group: 'default', desc: '不强制覆盖，沿用当前对话模型', removable: false,
    };
    const backend = Array.isArray(state.agentModels) ? state.agentModels : [];
    const seen = new Set();
    let inheritItem = null;
    const hostItems = [];
    const restItems = [];

    for (const raw of backend) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '').trim();
      if (!id) continue;
      if (id === 'inherit') {
        if (!inheritItem) inheritItem = { ...fallbackInherit, ...raw, id: 'inherit', removable: false };
      } else if (String(raw.group || '').toLowerCase() === 'host') {
        if (!seen.has(id)) { seen.add(id); hostItems.push({ ...raw, id }); }
      }
    }
    for (const hm of (Array.isArray(state.hostAgentModels) ? state.hostAgentModels : [])) {
      if (!hm || typeof hm !== 'object') continue;
      const id = String(hm.id || '').trim();
      if (!id || id === 'inherit' || seen.has(id)) continue;
      seen.add(id);
      const label = String(hm.name || id).trim();
      const descParts = [hm.vendor, hm.family, hm.maxInputTokens ? `${Math.round(Number(hm.maxInputTokens) / 1000)}k` : ''].filter(Boolean);
      hostItems.push({
        id,
        label,
        shortLabel: shortenModelLabel(label),
        group: 'host',
        desc: descParts.join(' · ') || 'VS Code 宿主实时模型',
        removable: false,
      });
    }
    for (const raw of backend) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id || '').trim();
      if (!id || id === 'inherit' || seen.has(id)) continue;
      seen.add(id);
      restItems.push({ ...raw, id });
    }
    return [inheritItem || fallbackInherit, ...hostItems, ...restItems];
  }

  function getSelectedModelInfo() {
    const id = String(state.agentModelId || 'inherit').trim() || 'inherit';
    const merged = getMergedAgentModels();
    const hit = merged.find((m) => m.id === id);
    if (hit) {
      return {
        id: hit.id,
        label: hit.label || hit.id,
        shortLabel: hit.id === 'inherit' ? '模型' : (hit.shortLabel || shortenModelLabel(hit.label || hit.id)),
      };
    }
    return { id, label: id, shortLabel: shortenModelLabel(id) };
  }

  function getAgentModelsMetaText() {
    const hm = state.hostModelsMeta;
    const hostCount = Array.isArray(state.hostAgentModels) ? state.hostAgentModels.length : 0;
    if (hm && hm.available && hostCount > 0) {
      const src = hm.source || 'vscode.lm';
      return `${src} · ${hostCount} 个实时`;
    }
    if (state.agentModelsMeta) return state.agentModelsMeta;
    return state.agentModelsLive ? '已实时刷新' : '内置档位';
  }

  function positionAgentModelPopover() {
    const pop = $('agentModelPopover');
    const btn = $('btnAgentModel');
    if (!pop || !btn || pop.classList.contains('hidden')) return;
    const rect = btn.getBoundingClientRect();
    const popW = Math.min(268, Math.max(220, window.innerWidth - 16));
    let left = rect.right - popW;
    if (left < 8) left = 8;
    if (left + popW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - popW - 8);
    const top = Math.min(Math.max(8, rect.bottom + 6), Math.max(8, window.innerHeight - 180));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.right = 'auto';
    pop.style.top = `${Math.round(top)}px`;
    pop.style.maxHeight = `${Math.max(180, Math.min(410, window.innerHeight - top - 12))}px`;
  }

  function scrollSelectedAgentModelIntoView() {
    const listEl = $('agentModelList');
    if (!listEl) return;
    const sel = listEl.querySelector('.am-item.is-selected');
    if (sel && typeof sel.scrollIntoView === 'function') {
      sel.scrollIntoView({ block: 'nearest' });
    }
  }

  function closeAgentModelPopover(restoreFocus = false) {
    const pop = $('agentModelPopover');
    const btn = $('btnAgentModel');
    const wasOpen = Boolean(pop && !pop.classList.contains('hidden'));
    const hadFocus = Boolean(
      (pop && document.activeElement && pop.contains(document.activeElement))
      || (btn && document.activeElement === btn)
    );
    if (pop) pop.classList.add('hidden');
    if (btn) {
      btn.classList.remove('is-open');
      btn.setAttribute('aria-expanded', 'false');
      if (restoreFocus && wasOpen && hadFocus) btn.focus();
    }
  }

  const AGENT_MODEL_GROUPS = {
    host: { order: 1, title: '宿主实时模型' },
    tier: { order: 2, title: '标准档位' },
    standard: { order: 2, title: '标准档位' },
    builtin: { order: 2, title: '标准档位' },
    preset: { order: 2, title: '标准档位' },
    default: { order: 2, title: '标准档位' },
    detected: { order: 3, title: '本机检测' },
    local: { order: 3, title: '本机检测' },
    cli: { order: 3, title: '本机检测' },
    codex: { order: 1, title: 'Codex 可用模型' },
    custom: { order: 4, title: '自定义模型' },
  };

  function renderAgentModelUi() {
    const merged = getMergedAgentModels();
    const cur = getSelectedModelInfo();
    const metaText = state.agentModelsLoading ? '正在实时拉取…' : getAgentModelsMetaText();
    const lbl = $('agentModelLabel');
    const btn = $('btnAgentModel');
    const metaEl = $('agentModelMeta');
    const refreshBtn = $('btnRefreshAgentModels');
    const listEl = $('agentModelList');

    if (lbl) lbl.textContent = cur.id === 'inherit' ? '模型' : (cur.shortLabel || '模型');
    if (btn) {
      btn.classList.toggle('is-custom', cur.id !== 'inherit');
      btn.title = `子代理模型：${cur.label}（${cur.id}）· 点击切换或实时拉取`;
    }
    if (metaEl) metaEl.textContent = metaText;
    if (refreshBtn) refreshBtn.classList.toggle('is-spinning', Boolean(state.agentModelsLoading));

    if (listEl) {
      while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
      const buckets = new Map();
      const topItems = [];
      for (const item of merged) {
        if (item.id === 'inherit') { topItems.push(item); continue; }
        const gKey = String(item.group || 'tier').trim().toLowerCase();
        const gMeta = AGENT_MODEL_GROUPS[gKey] || { order: 5, title: item.group || '其他模型' };
        const bKey = `${gMeta.order}:${gMeta.title}`;
        if (!buckets.has(bKey)) buckets.set(bKey, { order: gMeta.order, title: gMeta.title, items: [] });
        buckets.get(bKey).items.push(item);
      }
      const appendItemRow = (item) => {
        const isSel = item.id === cur.id;
        const row = document.createElement('div');
        row.className = 'am-item-row';
        const optBtn = document.createElement('button');
        optBtn.type = 'button';
        optBtn.className = `am-item${isSel ? ' is-selected' : ''}`;
        optBtn.setAttribute('role', 'radio');
        optBtn.setAttribute('aria-checked', isSel ? 'true' : 'false');
        optBtn.title = `${item.label || item.id} (${item.id})`;
        const main = document.createElement('span');
        main.className = 'am-item-main';
        const nameEl = document.createElement('span');
        nameEl.className = 'am-item-name';
        nameEl.textContent = item.label || item.id;
        main.appendChild(nameEl);
        const subText = item.desc || (item.label && item.label !== item.id ? item.id : '');
        if (subText) {
          const descEl = document.createElement('span');
          descEl.className = 'am-item-desc';
          descEl.textContent = subText;
          main.appendChild(descEl);
        }
        const chk = document.createElement('span');
        chk.className = 'am-item-check';
        chk.setAttribute('aria-hidden', 'true');
        chk.textContent = isSel ? '✓' : '';
        optBtn.appendChild(main);
        optBtn.appendChild(chk);
        optBtn.onclick = () => selectAgentModel(item.id, { closeAfter: true });
        row.appendChild(optBtn);
        if (item.id !== 'inherit' && (item.removable || String(item.group || '').toLowerCase() === 'custom')) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'am-del-btn';
          delBtn.title = `移除自定义模型 ${item.id}`;
          delBtn.setAttribute('aria-label', `移除自定义模型 ${item.id}`);
          delBtn.textContent = '×';
          delBtn.onclick = (ev) => { ev.stopPropagation(); removeCustomAgentModel(item.id); };
          row.appendChild(delBtn);
        }
        listEl.appendChild(row);
      };
      for (const item of topItems) appendItemRow(item);
      for (const b of Array.from(buckets.values()).sort((a, b) => a.order - b.order)) {
        const hdr = document.createElement('div');
        hdr.className = 'am-group-label';
        hdr.textContent = b.title;
        listEl.appendChild(hdr);
        for (const item of b.items) appendItemRow(item);
      }
    }
    if (reviewQueue && typeof reviewQueue.setAgentModels === 'function') {
      reviewQueue.setAgentModels(merged, cur.id, metaText);
    }
    if (reviewQueue && typeof reviewQueue.setModelsRefreshing === 'function') {
      reviewQueue.setModelsRefreshing(state.agentModelsLoading);
    }
  }

  function isHostOnlyModel(modelId) {
    const id = String(modelId || '').trim();
    if (!id || id === 'inherit') return false;
    const inBackend = Array.isArray(state.agentModels) && state.agentModels.some((m) => m && m.id === id);
    if (inBackend) return false;
    return Array.isArray(state.hostAgentModels) && state.hostAgentModels.some((m) => m && String(m.id || '').trim() === id);
  }

  async function loadAgentModels({ refresh = false, silent = true } = {}) {
    const seqAtStart = agentModelSelectSeq;
    state.agentModelsLoading = true;
    renderAgentModelUi();
    if (isVscodeHost()) {
      postToHostParent({ type: 'mdwp:request-models', refresh: Boolean(refresh) });
    }
    try {
      const qs = new URLSearchParams();
      if (refresh) qs.set('refresh', '1');
      if (isCodexAppHost()) qs.set('host', 'codex-app');
      const url = qs.toString() ? `/api/agent/models?${qs.toString()}` : '/api/agent/models';
      const res = await api(url);
      if (Array.isArray(res.models)) state.agentModels = res.models;
      state.agentModelsLive = Boolean(res.live);
      state.agentModelsMeta = String(res.sourceLabel || '').trim();
      if (seqAtStart === agentModelSelectSeq && typeof res.selectedModel === 'string' && res.selectedModel.trim()) {
        state.agentModelId = res.selectedModel.trim();
        saveAgentModelIdLocal(state.agentModelId);
      }
      if (!silent) toast(`已刷新可用模型列表（${getMergedAgentModels().length} 项）`);
    } catch (err) {
      if (!silent) toast(`拉取模型列表失败: ${err.message}`, true);
    } finally {
      state.agentModelsLoading = false;
      renderAgentModelUi();
    }
  }

  async function selectAgentModel(modelId, { closeAfter = false } = {}) {
    const id = String(modelId || 'inherit').trim() || 'inherit';
    const mySeq = ++agentModelSelectSeq;
    const hostProvided = isHostOnlyModel(id);
    state.agentModelId = id;
    saveAgentModelIdLocal(id);
    renderAgentModelUi();
    if (closeAfter) closeAgentModelPopover(false);
    try {
      const body = { modelId: id, hostProvided };
      if (isCodexAppHost()) body.host = 'codex-app';
      const res = await api('/api/agent/models/select', { method: 'POST', body });
      if (mySeq !== agentModelSelectSeq) return;
      if (Array.isArray(res.models)) state.agentModels = res.models;
      if (typeof res.selectedModel === 'string' && res.selectedModel.trim()) {
        state.agentModelId = res.selectedModel.trim();
        saveAgentModelIdLocal(state.agentModelId);
      }
      renderAgentModelUi();
    } catch (err) {
      toast(`保存模型偏好失败（已本地暂存）: ${err.message}`, true);
    }
  }

  async function addCustomAgentModel(rawId) {
    const id = String(rawId || '').trim();
    if (!id) { toast('请输入自定义模型 ID', true); return; }
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._()/:+-]{0,119}$/.test(id)) {
      toast('非法模型 ID（须以字母或数字开头，长度 ≤ 120，禁止引号与控制字符）', true);
      return;
    }
    const mySeq = ++agentModelSelectSeq;
    try {
      const body = { action: 'add', modelId: id, select: true };
      if (isCodexAppHost()) body.host = 'codex-app';
      const res = await api('/api/agent/models/custom', {
        method: 'POST',
        body,
      });
      if (mySeq !== agentModelSelectSeq) return;
      if (Array.isArray(res.models)) state.agentModels = res.models;
      state.agentModelId = String(res.selectedModel || id).trim() || id;
      saveAgentModelIdLocal(state.agentModelId);
      const inp = $('customModelInput');
      if (inp) inp.value = '';
      renderAgentModelUi();
      scrollSelectedAgentModelIntoView();
      toast(`已添加并选中自定义模型：${state.agentModelId}`);
    } catch (err) {
      toast(`添加自定义模型失败: ${err.message}`, true);
    }
  }

  async function removeCustomAgentModel(modelId) {
    const id = String(modelId || '').trim();
    if (!id) return;
    const mySeq = ++agentModelSelectSeq;
    try {
      const body = { action: 'remove', modelId: id };
      if (isCodexAppHost()) body.host = 'codex-app';
      const res = await api('/api/agent/models/custom', {
        method: 'POST',
        body,
      });
      if (mySeq !== agentModelSelectSeq) return;
      if (Array.isArray(res.models)) state.agentModels = res.models;
      state.agentModelId = String(res.selectedModel || (state.agentModelId === id ? 'inherit' : state.agentModelId)).trim() || 'inherit';
      saveAgentModelIdLocal(state.agentModelId);
      renderAgentModelUi();
      toast(`已移除自定义模型：${id}`);
    } catch (err) {
      toast(`移除自定义模型失败: ${err.message}`, true);
    }
  }

  function syncDocxUiBar() {
    const isDocx = state.docKind === 'docx';
    if ($('docxFormatBar')) $('docxFormatBar').classList.toggle('hidden', !isDocx || !state.filePath);
    if ($('btnFormatCheck')) $('btnFormatCheck').classList.toggle('hidden', !state.filePath);
    if ($('btnDocxExtractSpec')) $('btnDocxExtractSpec').classList.toggle('hidden', !isDocx || !state.filePath);
    if ($('btnCloseFile')) $('btnCloseFile').classList.toggle('hidden', !state.filePath);
    if ($('btnExportTex')) $('btnExportTex').classList.toggle('hidden', !state.filePath || state.docKind !== 'md');
    if ($('btnExportDocx')) $('btnExportDocx').classList.toggle('hidden', !state.filePath);
    if ($('btnOpenWord')) $('btnOpenWord').classList.toggle('hidden', !state.filePath);
    if ($('moreMenuEmpty')) $('moreMenuEmpty').classList.toggle('hidden', Boolean(state.filePath));
    syncWordToggleStates();
    if ($('mdEditor')) $('mdEditor').readOnly = isDocx;
    if ($('paperHintFoot')) {
      $('paperHintFoot').textContent = isDocx
        ? '双击任意段落/标题/表格原地改写，单击可选中复制 · 公式可框内直改 · 目录/域代码自动保护 · 软保护段双击可解锁 · 改前自动进历史'
        : '双击任意段落/公式/表格原地编辑，单击可选中复制 · Ctrl+S 保存 · 改完实时同步原文件';
    }
  }

  let readingScrollState = { filePath: '', ratio: 0, paperTop: 0, editTop: 0, previewTop: 0, lastSource: 'paper' };
  let previewRenderSeq = 0;
  let activePreviewScrollCleanup = null;
  const SCROLL_PERSIST_MAX_AGE_MS = 6 * 60 * 60 * 1000;
  let scrollPersistTimer = null;

  function scrollPersistKey(p) { return `wp_scroll_v1::${String(p || '').toLowerCase()}`; }

  function savePersistedScroll(path = state.filePath) {
    const target = String(path || state.filePath || '').trim();
    if (!state.filePath || !target) return;
    if (state.mode !== 'paper' && state.mode !== 'edit') return;
    clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
    const sc = $('paperCanvas');
    let anchorSnap = null;
    if (state.mode === 'paper' && paperEditor && typeof paperEditor.getViewportAnchor === 'function') {
      try { anchorSnap = paperEditor.getViewportAnchor() || null; } catch {}
    }
    const rawPaperTop = sc && Number.isFinite(sc.scrollTop) ? Math.max(0, sc.scrollTop) : 0;
    const scrollTop = state.mode === 'paper'
      ? rawPaperTop
      : (rawPaperTop || (isSameFilePath(readingScrollState.filePath, target) && Number.isFinite(readingScrollState.paperTop) ? Math.max(0, readingScrollState.paperTop) : 0));
    const ed = $('mdEditor');
    const editTop = ed && Number.isFinite(ed.scrollTop) ? Math.max(0, ed.scrollTop) : 0;
    const payload = JSON.stringify({
      filePath: target,
      mode: state.mode,
      anchorSnap,
      scrollTop,
      editTop,
      savedAt: Date.now(),
    });
    try { sessionStorage.setItem(scrollPersistKey(target), payload); } catch {}
    try { localStorage.setItem(scrollPersistKey(target), payload); } catch {}
  }

  function loadPersistedScroll(path) {
    const target = String(path || '').trim();
    if (!target) return null;
    try {
      const key = scrollPersistKey(target);
      let raw = '';
      try { raw = sessionStorage.getItem(key) || ''; } catch {}
      if (!raw) { try { raw = localStorage.getItem(key) || ''; } catch {} }
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      if (parsed.filePath && !isSameFilePath(parsed.filePath, target)) return null;
      if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null;
      if (Date.now() - parsed.savedAt > SCROLL_PERSIST_MAX_AGE_MS) {
        try { sessionStorage.removeItem(key); } catch {}
        try { localStorage.removeItem(key); } catch {}
        return null;
      }
      const scrollTop = (typeof parsed.scrollTop === 'number' && Number.isFinite(parsed.scrollTop) && parsed.scrollTop >= 0)
        ? parsed.scrollTop
        : 0;
      const editTop = (typeof parsed.editTop === 'number' && Number.isFinite(parsed.editTop) && parsed.editTop >= 0)
        ? parsed.editTop
        : 0;
      const mode = parsed.mode === 'edit' || parsed.mode === 'paper' ? parsed.mode : '';
      let anchorSnap = null;
      if (parsed.anchorSnap && typeof parsed.anchorSnap === 'object' && !Array.isArray(parsed.anchorSnap)) {
        if (!parsed.anchorSnap.filePath || isSameFilePath(parsed.anchorSnap.filePath, target)) {
          anchorSnap = parsed.anchorSnap;
        }
      }
      return { filePath: parsed.filePath || target, mode, anchorSnap, scrollTop, editTop, savedAt: parsed.savedAt };
    } catch {
      return null;
    }
  }

  function clearPersistedScroll(path = state.filePath) {
    clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
    const target = String(path || '').trim();
    if (!target) return;
    try { sessionStorage.removeItem(scrollPersistKey(target)); } catch {}
    try { localStorage.removeItem(scrollPersistKey(target)); } catch {}
  }

  function schedulePersistedScrollSave(delay = 250) {
    if (!state.filePath || state.mode !== 'paper') return;
    const scheduledPath = state.filePath;
    clearTimeout(scrollPersistTimer);
    scrollPersistTimer = setTimeout(() => {
      scrollPersistTimer = null;
      if (!state.filePath || state.mode !== 'paper' || !isSameFilePath(scheduledPath, state.filePath)) return;
      savePersistedScroll(scheduledPath);
    }, delay);
  }

  function restorePersistedScrollForFile(filePath) {
    if (!filePath) return false;
    const saved = loadPersistedScroll(filePath);
    if (!saved) return false;
    if (saved.mode === 'edit' && state.docKind !== 'docx') {
      if (state.mode !== 'edit') setMode('edit');
      const ed = $('mdEditor');
      if (ed && Number.isFinite(saved.editTop) && saved.editTop > 0) ed.scrollTop = saved.editTop;
      readingScrollState.filePath = filePath;
      readingScrollState.editTop = saved.editTop || 0;
      readingScrollState.paperTop = saved.scrollTop || 0;
      readingScrollState.lastSource = 'edit';
      return true;
    }
    if (state.mode !== 'paper') return false;
    let restored = false;
    const snap = saved.anchorSnap && (!saved.anchorSnap.filePath || isSameFilePath(saved.anchorSnap.filePath, filePath))
      ? (saved.anchorSnap.filePath === filePath ? saved.anchorSnap : { ...saved.anchorSnap, filePath })
      : null;
    if (snap && paperEditor && typeof paperEditor.restoreViewportAnchor === 'function') {
      try {
        restored = Boolean(paperEditor.restoreViewportAnchor(snap, { keepLockMs: 4000 }));
      } catch {}
    }
    const sc = $('paperCanvas');
    if (!restored && sc && Number.isFinite(saved.scrollTop) && saved.scrollTop > 0) {
      sc.scrollTop = saved.scrollTop;
      restored = true;
    }
    if (sc) {
      const curTop = Math.max(0, Number(sc.scrollTop) || 0);
      const maxSc = Math.max(0, sc.scrollHeight - sc.clientHeight);
      readingScrollState.filePath = filePath;
      readingScrollState.paperTop = curTop;
      readingScrollState.ratio = maxSc > 0 ? Math.max(0, Math.min(1, curTop / maxSc)) : 0;
      readingScrollState.lastSource = 'paper';
    }
    return restored;
  }

  function resetReadingScrollState(nextPath = '', resetDom = false) {
    ++previewRenderSeq;
    clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
    if (activePreviewScrollCleanup) { activePreviewScrollCleanup(); activePreviewScrollCleanup = null; }
    readingScrollState = { filePath: nextPath || '', ratio: 0, paperTop: 0, editTop: 0, previewTop: 0, lastSource: 'paper' };
    if (resetDom) {
      if ($('paperCanvas')) $('paperCanvas').scrollTop = 0;
      if ($('mdEditor')) $('mdEditor').scrollTop = 0;
      if ($('pagesContainer')) $('pagesContainer').scrollTop = 0;
    }
  }

  function captureContainerScroll(modeKey) {
    if (!state.filePath) return;
    if (modeKey === 'paper') {
      const sc = $('paperCanvas');
      if (!sc) return;
      const maxSc = sc.scrollHeight - sc.clientHeight;
      const sameFile = isSameFilePath(readingScrollState.filePath, state.filePath);
      readingScrollState.filePath = state.filePath;
      if (maxSc > 0 && (!sameFile || readingScrollState.lastSource === 'paper' || Math.abs(sc.scrollTop - readingScrollState.paperTop) > 24)) {
        readingScrollState.ratio = Math.max(0, Math.min(1, sc.scrollTop / maxSc));
        readingScrollState.lastSource = 'paper';
      }
      readingScrollState.paperTop = sc.scrollTop;
    } else if (modeKey === 'edit') {
      const ed = $('mdEditor');
      if (!ed || !isSameFilePath(readingScrollState.filePath, state.filePath)) return;
      const maxEd = ed.scrollHeight - ed.clientHeight;
      if (Math.abs(ed.scrollTop - readingScrollState.editTop) > 24 && maxEd > 0) {
        readingScrollState.ratio = Math.max(0, Math.min(1, ed.scrollTop / maxEd));
        readingScrollState.lastSource = 'edit';
      }
      readingScrollState.editTop = ed.scrollTop;
    } else if (modeKey === 'preview') {
      const pv = $('pagesContainer');
      if (!pv || state.rendering || !pv.querySelector('.page-card') || !isSameFilePath(readingScrollState.filePath, state.filePath)) return;
      const maxPv = pv.scrollHeight - pv.clientHeight;
      if (Math.abs(pv.scrollTop - readingScrollState.previewTop) > 24 && maxPv > 0) {
        readingScrollState.ratio = Math.max(0, Math.min(1, pv.scrollTop / maxPv));
        readingScrollState.lastSource = 'preview';
      }
      readingScrollState.previewTop = pv.scrollTop;
    }
  }

  function setMode(mode) {
    const prevMode = state.mode;
    if (prevMode !== mode) {
      captureContainerScroll(prevMode);
      if (prevMode === 'paper') {
        if (paperEditor) {
          if (typeof paperEditor.flushActiveCommit === 'function') {
            paperEditor.flushActiveCommit().catch(() => {});
          } else {
            paperEditor.commitActive(false);
          }
        }
        if (outlineRail) outlineRail.closeAll();
      } else if (prevMode === 'preview') {
        ++previewRenderSeq;
        if (activePreviewScrollCleanup) {
          activePreviewScrollCleanup();
          activePreviewScrollCleanup = null;
        }
      }
    }
    state.mode = mode;
    $('welcomeView').classList.toggle('active', mode === 'welcome');
    $('paperView').classList.toggle('active', mode === 'paper');
    $('editorView').classList.toggle('active', mode === 'edit');
    $('previewView').classList.toggle('active', mode === 'preview');
    $('btnModePaper').classList.toggle('active', mode === 'paper');
    $('btnModeEdit').classList.toggle('active', mode === 'edit');
    $('btnModePreview').classList.toggle('active', mode === 'preview');
    if (mode === 'paper' && paperEditor && state.filePath && state.docKind !== 'docx') {
      paperEditor.syncFromSource(restoreEol($('mdEditor').value), { nextPath: state.filePath, preset: getActivePreset() });
      updateMeta();
    }
    if (prevMode !== mode && state.filePath && isSameFilePath(readingScrollState.filePath, state.filePath)) {
      const snap = { ...readingScrollState };
      const restoreScroll = () => {
        if (state.mode !== mode || !isSameFilePath(snap.filePath, state.filePath)) return true;
        if (mode === 'paper') {
          const sc = $('paperCanvas');
          if (!sc) return true;
          const maxSc = Math.max(0, sc.scrollHeight - sc.clientHeight);
          if (maxSc <= 0 && (snap.paperTop > 0 || snap.ratio > 0)) return false;
          if (paperEditor && typeof paperEditor.clearPendingAnchorLock === 'function') {
            paperEditor.clearPendingAnchorLock();
          }
          sc.scrollTop = snap.lastSource === 'paper'
            ? Math.min(snap.paperTop, maxSc)
            : Math.round(snap.ratio * maxSc);
          readingScrollState.paperTop = sc.scrollTop;
          return true;
        } else if (mode === 'edit') {
          const ed = $('mdEditor');
          if (!ed) return true;
          const maxEd = Math.max(0, ed.scrollHeight - ed.clientHeight);
          if (maxEd <= 0 && (snap.editTop > 0 || snap.ratio > 0)) return false;
          ed.scrollTop = snap.lastSource === 'edit'
            ? Math.min(snap.editTop, maxEd)
            : Math.round(snap.ratio * maxEd);
          readingScrollState.editTop = ed.scrollTop;
          return true;
        }
        return true;
      };
      if (!restoreScroll() && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(restoreScroll);
      }
    }
    if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
    if (mode === 'paper' && outlineRail) {
      if (state.filePath) outlineRail.refresh();
      else outlineRail.clear();
    }
    if (mode !== 'paper') {
      activePaperSelection = '';
      activeSelectionBlock = null;
      lastViewportBlockIdx = -1;
    }
    if (prevMode !== mode) emitCodexContextUpdate();
    else scheduleContextSync(180);
    if (pendingPluginReload) scheduleFlushPendingPluginReload(0);
  }

  function renderPresetOptions() {
    const sel = $('presetSelect');
    sel.innerHTML = '';
    for (const p of state.presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.kind === 'docx' ? `[Word模板] ${p.name}` : (p.kind === 'latex' ? `[LaTeX模板] ${p.name}` : p.name);
      opt.title = p.description || p.name;
      sel.appendChild(opt);
    }
    if (state.presets.some((p) => p.id === state.presetId)) sel.value = state.presetId;
    else if (state.presets[0]) { state.presetId = state.presets[0].id; sel.value = state.presetId; }
    const cur = state.presets.find((p) => p.id === state.presetId);
    $('btnDeletePreset').classList.toggle('hidden', !cur || cur.builtin);
  }

  let autoSaveTimer = null;
  let activeSavePromise = null;
  let queuedSavePromise = null;
  let saveQueued = false;
  let saveQueuedSilent = true;
  let saveQueuedKeepEditing = true;
  let saveRunSeq = 0;
  let transientAutoSaveRetries = 0;
  const MAX_TRANSIENT_AUTOSAVE_RETRIES = 3;
  let lastSavedContent = '';
  let fileSessionSeq = 0;
  let localOpenSeq = 0;

  function draftKey(p) { return `wp_draft_v1::${String(p || '').toLowerCase()}`; }

  function saveShadowDraft(content) {
    if (!state.filePath) return;
    try {
      localStorage.setItem(draftKey(state.filePath), JSON.stringify({
        content, baseHash: state.contentHash || '', savedAt: Date.now(),
      }));
    } catch {}
  }

  function clearShadowDraft(p = state.filePath) {
    if (!p) return;
    try { localStorage.removeItem(draftKey(p)); } catch {}
  }

  function restoreEol(text) {
    const norm = String(text ?? '').replace(/\r\n/g, '\n');
    return state.eol === '\r\n' ? norm.replace(/\n/g, '\r\n') : norm;
  }

  function getLiveFullText() {
    if (state.mode === 'paper' && paperEditor) {
      return paperEditor.getLiveContent();
    }
    return restoreEol($('mdEditor').value);
  }

  function scheduleAutoSave(delay = 1000) {
    if (!state.filePath) return;
    saveShadowDraft(getLiveFullText());
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      saveFile({ silent: true, keepEditing: true }).catch(() => {});
    }, delay);
  }

  function emergencyFlush() {
    if (!state.filePath || !state.dirty || activeSavePromise) return;
    const live = getLiveFullText();
    if (live === lastSavedContent) return;
    saveShadowDraft(live);
    const body = JSON.stringify({
      path: state.filePath,
      content: live,
      baseHash: state.contentHash || undefined,
    });
    if (body.length > 58000) return;
    try {
      getFetcher()('/api/file/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  let openingFileTarget = '';

  function syncHostTitle(title) {
    const label = String(title || '').trim();
    const codexBridge = getCodexBridge();
    if (codexBridge && typeof codexBridge.setTitle === 'function') {
      try { codexBridge.setTitle(label || 'PaperPane'); } catch {}
    }
    if (window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.setTabTitle === 'function') {
      try { window.sidecar.ui.setTabTitle(label ? `${label} · PaperPane` : 'PaperPane 论文侧栏'); } catch {}
    }
  }

  let unboundDiscardArmedUntil = 0;

  function confirmUnboundDiscard() {
    if (state.filePath || !state.dirty) return true;
    if (Date.now() > unboundDiscardArmedUntil) {
      unboundDiscardArmedUntil = Date.now() + 8000;
      toast('当前临时文档尚未绑定原路径且有修改，8 秒内再次操作将丢弃改动并切换', true);
      return false;
    }
    unboundDiscardArmedUntil = 0;
    return true;
  }

  async function openFile(filePath, autoPreview = false, { restoreSavedScroll = false, skipUnboundConfirm = false } = {}) {
    const p = String(filePath || '').trim();
    if (!p) return;
    if (!skipUnboundConfirm && !confirmUnboundDiscard()) return;
    ++localOpenSeq;
    if (openingFileTarget && isSameFilePath(openingFileTarget, p)) return;
    openingFileTarget = p;
    const mySeq = ++fileSessionSeq;
    conflictForceArmedUntil = 0;
    unboundDiscardArmedUntil = 0;
    transientAutoSaveRetries = 0;
    try {
      if (state.filePath && !isSameFilePath(state.filePath, p)) {
        if (state.docKind === 'docx' && paperEditor) {
          if (typeof paperEditor.flushActiveCommit === 'function') {
            await paperEditor.flushActiveCommit();
          } else if (paperEditor.isEditing()) {
            paperEditor.commitActive(false);
          }
          await docxPatchChain.catch(() => {});
        } else if (state.dirty) {
          const savedOk = await saveFile({ silent: true, keepEditing: false }).catch(() => false);
          if (!savedOk) return;
        }
      }
      const data = await api(`/api/file?path=${encodeURIComponent(p)}`);
      if (mySeq !== fileSessionSeq) return;
    const isDocx = data.docKind === 'docx' || /\.docx$/i.test(data.path);
    let content = data.content || '';
    let recovered = false;
    let recoveredNeedsManualSave = false;
    if (!isDocx) {
      try {
        const rawDraft = localStorage.getItem(draftKey(data.path));
        if (rawDraft) {
          const d = JSON.parse(rawDraft);
          if (d && typeof d.content === 'string' && d.savedAt > data.mtimeMs + 100 && d.content !== data.content) {
            if (!d.baseHash || d.baseHash === data.contentHash) {
              content = d.content;
              recovered = true;
            } else {
              recoveredNeedsManualSave = true;
            }
          } else {
            clearShadowDraft(data.path);
          }
        }
      } catch {}
    }

    const switchingFile = !state.filePath || !isSameFilePath(state.filePath, data.path);
    transientAutoSaveRetries = 0;
    state.filePath = data.path;
    state.docKind = isDocx ? 'docx' : (data.docKind || (/\.tex$/i.test(data.path) ? 'tex' : 'md'));
    state.figureTags = {};
    state.figureTagItems = [];
    state.blockTags = {};
    state.proposals = [];
    activePaperSelection = '';
    activeSelectionBlock = null;
    lastViewportBlockIdx = -1;
    lastEditingBlockIdx = -1;
    applyBookmarkState(null);
    state.eol = content.includes('\r\n') ? '\r\n' : '\n';
    state.mtimeMs = data.mtimeMs;
    state.contentHash = data.contentHash || '';
    state.assetsStamp = data.assetsStamp || '';
    state.tagsStamp = data.tagsStamp || '';
    state.historyStamp = data.historyStamp || '';
    if (historyPanel && data.historyCount !== undefined) historyPanel.updateBadge(data.historyCount);
    if (!state.bootId && data.bootId) state.bootId = data.bootId;
    if (!state.assetVersion && data.assetVersion) state.assetVersion = data.assetVersion;
    handleRemoteVersionStamp(data);
    state.dirty = recovered;
    lastSavedContent = data.content || '';
    $('filePathInput').value = data.path;
    $('fileNameLabel').textContent = baseName(data.path);
    $('fileNameLabel').title = data.path;
    $('mdEditor').value = content;
    $('pathInputBar').classList.add('hidden');
    if (switchingFile) {
      resetReadingScrollState(data.path, true);
      if (!restoreSavedScroll) clearPersistedScroll(data.path);
    } else if (!readingScrollState.filePath) {
      readingScrollState.filePath = data.path;
    }
    if (formatChecker) formatChecker.close();
    closeMoreMenu();
    closeAgentModelPopover();
    syncDocxUiBar();
    if (paperEditor) {
      if (isDocx && data.docx) {
        paperEditor.syncFromDocx(data.docx, { nextPath: data.path, preset: getActivePreset() });
      } else {
        paperEditor.syncFromSource(content, { nextPath: data.path, preset: getActivePreset() });
      }
      loadFigureTagsForFile(data.path, mySeq).catch(() => {});
      loadBlockTagsForFile(data.path, mySeq).catch(() => {});
      loadProposalsForFile(data.path, mySeq).catch(() => {});
      loadBookmarkForFile(data.path, mySeq).catch(() => {});
    }
    updateMeta();
    if (recovered) {
      await saveFile({ silent: true, keepEditing: true }).catch(() => {});
      toast('已自动恢复上次未落盘改动并保存');
    } else if (recoveredNeedsManualSave) {
      clearShadowDraft(data.path);
      toast('磁盘文件已被外部更新，已加载最新磁盘版本以防覆盖');
    }
    postToHostParent({ type: 'mdwp:file-opened', path: data.path });
    const codexBridge = getCodexBridge();
    if (codexBridge) {
      if (typeof codexBridge.setTitle === 'function') codexBridge.setTitle(baseName(data.path));
      emitCodexContextUpdate('');
    } else {
      scheduleContextSync(180);
    }
    if (window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.setTabTitle === 'function') {
      try { window.sidecar.ui.setTabTitle(`${baseName(data.path)} · PaperPane`); } catch {}
    }
    if (autoPreview || state.mode === 'preview') {
      await renderPreview(false);
    } else if (state.mode === 'edit') {
      setMode('edit');
      if (!recovered) toast(`已打开 ${baseName(data.path)}`);
    } else {
      setMode('paper');
      if (restoreSavedScroll) {
        restorePersistedScrollForFile(data.path);
        requestAnimationFrame(() => {
          if (mySeq === fileSessionSeq && isSameFilePath(data.path, state.filePath) && state.mode === 'paper') {
            const sc = $('paperCanvas');
            if (sc && sc.scrollTop <= 8) restorePersistedScrollForFile(data.path);
            scheduleContextSync(180);
          }
        });
      }
      if (!recovered) toast(`已打开 ${baseName(data.path)}（已开启自动保存，双击段落原地编辑，单击可选中文字）`);
    }
    } finally {
      if (isSameFilePath(openingFileTarget, p)) openingFileTarget = '';
      if (pendingPluginReload) scheduleFlushPendingPluginReload(0);
    }
  }

  async function closeCurrentFile() {
    ++localOpenSeq;
    if (!state.filePath) { setMode('welcome'); loadRecentFiles(); return; }
    const prevPath = state.filePath;
    clearTimeout(autoSaveTimer);
    if (paperEditor) {
      if (typeof paperEditor.flushActiveCommit === 'function') {
        await paperEditor.flushActiveCommit();
      } else if (paperEditor.isEditing()) {
        paperEditor.commitActive(false);
      }
    }
    if (state.docKind === 'docx') {
      await docxPatchChain.catch(() => {});
    } else if (state.dirty) {
      await saveFile({ silent: true, keepEditing: false }).catch(() => {});
    }
    ++fileSessionSeq;
    openingFileTarget = '';
    conflictForceArmedUntil = 0;
    transientAutoSaveRetries = 0;
    lastConflictDiskHash = '';
    state.filePath = '';
    clearPersistedScroll(prevPath);
    state.docKind = 'md';
    state.figureTags = {};
    state.figureTagItems = [];
    state.blockTags = {};
    state.proposals = [];
    activePaperSelection = '';
    activeSelectionBlock = null;
    lastViewportBlockIdx = -1;
    lastEditingBlockIdx = -1;
    state.bookmark = null;
    state.mtimeMs = 0;
    state.contentHash = '';
    state.assetsStamp = '';
    state.tagsStamp = '';
    state.historyStamp = '';
    state.dirty = false;
    lastSavedContent = '';
    clearBlobUrls();
    $('filePathInput').value = '';
    $('fileNameLabel').textContent = '选择 Markdown / LaTeX / Word 文件…';
    $('fileNameLabel').title = '';
    $('mdEditor').value = '';
    $('pagesContainer').innerHTML = '';
    $('floatingBar').classList.add('hidden');
    $('pathInputBar').classList.add('hidden');
    resetReadingScrollState('', true);
    if (paperEditor && paperEditor.clear) paperEditor.clear();
    if (paperEditor && paperEditor.setBookmark) paperEditor.setBookmark(null);
    if (historyPanel) { historyPanel.close(); historyPanel.updateBadge(0); }
    if (formatChecker) formatChecker.close();
    if (reviewQueue) reviewQueue.clear();
    if (outlineRail) {
      outlineRail.clear();
      if (outlineRail.setBookmark) outlineRail.setBookmark(null, null);
    }
    closeMoreMenu();
    closeAgentModelPopover();
    syncDocxUiBar();
    updateMeta();
    await api('/api/state', { method: 'POST', body: { lastFile: '' } }).catch(() => {});
    emitCodexContextUpdate('');
    if (window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.setTabTitle === 'function') {
      try { window.sidecar.ui.setTabTitle('PaperPane 论文侧栏'); } catch {}
    }
    setMode('welcome');
    loadRecentFiles();
    toast('已关闭当前文档，返回首页');
  }

  let conflictForceArmedUntil = 0;

  async function saveFile({ silent = false, keepEditing = false, force = false } = {}) {
    if (!state.filePath) { if (!silent) toast('请先打开一个文档文件', true); return false; }
    if (state.docKind === 'docx') {
      if (paperEditor && paperEditor.isEditing()) {
        if (typeof paperEditor.flushActiveCommit === 'function') {
          await paperEditor.flushActiveCommit();
        } else {
          paperEditor.commitActive(false);
        }
        await docxPatchChain.catch(() => {});
      } else if (!silent) toast('Word 改动已实时原子写入原 .docx');
      if (pendingPluginReload) scheduleFlushPendingPluginReload(0);
      return true;
    }
    clearTimeout(autoSaveTimer);
    if (!keepEditing && paperEditor && paperEditor.isEditing()) {
      paperEditor.commitActive(false, { skipAutoSave: true });
    }
    if (activeSavePromise) {
      saveQueued = true;
      if (!silent) saveQueuedSilent = false;
      if (!keepEditing) saveQueuedKeepEditing = false;
      if (!queuedSavePromise) {
        queuedSavePromise = activeSavePromise.catch(() => false).then(() => {
          const nextSilent = saveQueuedSilent;
          const nextKeep = saveQueuedKeepEditing;
          saveQueued = false;
          saveQueuedSilent = true;
          saveQueuedKeepEditing = true;
          queuedSavePromise = null;
          return saveFile({ silent: nextSilent, keepEditing: nextKeep }).catch(() => false);
        });
      }
      return queuedSavePromise;
    }
    const targetPath = state.filePath;
    const mySeq = fileSessionSeq;
    const mySaveSeq = ++saveRunSeq;
    const editSnap = (paperEditor && paperEditor.getActiveEditSnapshot) ? paperEditor.getActiveEditSnapshot() : null;
    const contentToSave = getLiveFullText();
    if (state.mode !== 'edit') $('mdEditor').value = contentToSave;
    const allowForce = force || (!silent && Date.now() < conflictForceArmedUntil);
    const SAVE_RETRY_DELAYS = [450, 900];
    const isSaveSuperseded = () => (
      mySeq !== fileSessionSeq
      || !isSameFilePath(targetPath, state.filePath)
      || mySaveSeq !== saveRunSeq
      || saveQueued
    );
    const postFileSave = async (body) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await api('/api/file/save', { method: 'POST', body });
        } catch (err) {
          const transient = isTransientRestartError(err);
          if (transient && isCodexNativeRpc() && silent && transientAutoSaveRetries === 0 && attempt === 0) {
            serverRestartingUntil = Math.max(serverRestartingUntil, Date.now() + 8000);
          }
          if (!transient || attempt >= SAVE_RETRY_DELAYS.length) throw err;
          if (isSaveSuperseded()) {
            const abortErr = new Error('Save superseded');
            abortErr._superseded = true;
            throw abortErr;
          }
          await new Promise((r) => setTimeout(r, SAVE_RETRY_DELAYS[attempt]));
          if (isSaveSuperseded()) {
            const abortErr = new Error('Save superseded');
            abortErr._superseded = true;
            throw abortErr;
          }
        }
      }
    };
    const runSave = async () => {
      let savedOk = false;
      try {
        let data;
        let finalContent = contentToSave;
        let mergedExternal = false;
        try {
          data = await postFileSave({
            path: targetPath,
            content: contentToSave,
            baseHash: (!allowForce && state.contentHash) ? state.contentHash : undefined,
            force: allowForce,
          });
        } catch (err) {
          if (err.status === 409 && err.data && err.data.conflict && typeof err.data.diskContent === 'string') {
            if (historyPanel && err.data.historyCount !== undefined) historyPanel.updateBadge(err.data.historyCount);
            const m = tryThreeWayMerge(lastSavedContent, contentToSave, err.data.diskContent);
            if (m.ok) {
              finalContent = m.merged;
              data = await postFileSave({ path: targetPath, content: finalContent, baseHash: err.data.diskHash });
              mergedExternal = true;
            } else {
              saveShadowDraft(contentToSave);
              conflictForceArmedUntil = Date.now() + 6000;
              toast('检测到 AI 同时改了当前段落：草稿已保底保存，6 秒内再按 Ctrl+S 可保留您的版本', true);
              return false;
            }
          } else {
            throw err;
          }
        }
        if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return true;
        conflictForceArmedUntil = 0;
        transientAutoSaveRetries = 0;
        state.mtimeMs = data.mtimeMs;
        state.contentHash = data.contentHash || state.contentHash;
        if (data.historyStamp) state.historyStamp = data.historyStamp;
        if (historyPanel && data.historyCount !== undefined) historyPanel.updateBadge(data.historyCount);
        if (data.assetsStamp) {
          const imgChanged = Boolean(state.assetsStamp && data.assetsStamp !== state.assetsStamp);
          state.assetsStamp = data.assetsStamp;
          if (imgChanged && paperEditor) paperEditor.refreshImages();
        }
        lastSavedContent = finalContent;
        const afterEditSnap = (paperEditor && paperEditor.getActiveEditSnapshot) ? paperEditor.getActiveEditSnapshot() : null;
        const nowLive = getLiveFullText();
        const typedDuringSave = Boolean(afterEditSnap && editSnap && afterEditSnap.draftText !== editSnap.draftText) || nowLive !== contentToSave;
        let inFlightFallbackWarn = false;
        if (mergedExternal) {
          state.eol = finalContent.includes('\r\n') ? '\r\n' : '\n';
          let displayText = finalContent;
          let secondMergeFailed = false;
          if (typedDuringSave) {
            const re = tryThreeWayMerge(contentToSave, nowLive, finalContent);
            if (re.ok) {
              displayText = re.merged;
              state.dirty = true;
              scheduleAutoSave(400);
            } else {
              secondMergeFailed = true;
              saveShadowDraft(nowLive);
              state.dirty = true;
              if (state.mode === 'edit') {
                displayText = nowLive;
                conflictForceArmedUntil = Date.now() + 8000;
                inFlightFallbackWarn = true;
              }
            }
          }
          $('mdEditor').value = displayText;
          let reopenedInSave = false;
          if (paperEditor) {
            paperEditor.syncFromSource(displayText, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
            const restoreSnap = afterEditSnap || editSnap;
            if (restoreSnap && paperEditor.reopenBlockWithDraft) {
              const matchRaws = [];
              if (editSnap && typeof editSnap.draftText === 'string') matchRaws.push(editSnap.draftText);
              if (editSnap && editSnap.draftText === editSnap.origRaw && typeof editSnap.origRaw === 'string') matchRaws.push(editSnap.origRaw);
              reopenedInSave = Boolean(paperEditor.reopenBlockWithDraft({
                idx: restoreSnap.idx,
                origRaw: restoreSnap.draftText === restoreSnap.origRaw ? restoreSnap.origRaw : undefined,
                matchRaws,
                draftText: restoreSnap.draftText,
                selStart: restoreSnap.selStart,
                selEnd: restoreSnap.selEnd,
              }));
              if (!reopenedInSave && (secondMergeFailed || restoreSnap.draftText !== restoreSnap.origRaw)) {
                copyTextSafe(restoreSnap.draftText);
                inFlightFallbackWarn = true;
              }
            }
            if (outlineRail) outlineRail.refresh();
          }
          if (secondMergeFailed && state.mode !== 'edit') {
            if (reopenedInSave) scheduleAutoSave(600);
            else clearTimeout(autoSaveTimer);
          }
        }
        if (!typedDuringSave && !inFlightFallbackWarn && getLiveFullText() === finalContent) {
          state.dirty = false;
          clearShadowDraft();
        } else {
          state.dirty = true;
        }
        updateMeta();
        scheduleContextSync(180);
        if (inFlightFallbackWarn) toast('AI 调整了文档结构：您的最新输入已保底保存/复制到剪贴板', true);
        else if (mergedExternal) toast('已自动合并 AI 最新更新并保存您的修改');
        else if (!silent) toast('已保存到原文件');
        savedOk = true;
        return true;
      } catch (err) {
        if (err && err._superseded) {
          if (mySeq === fileSessionSeq && isSameFilePath(targetPath, state.filePath)) state.dirty = true;
          return false;
        }
        if (isTransientRestartError(err)) {
          if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return false;
          if (saveQueued || mySaveSeq !== saveRunSeq) {
            state.dirty = true;
            return false;
          }
          saveShadowDraft(contentToSave);
          state.dirty = true;
          updateMeta();
          if (silent && transientAutoSaveRetries < MAX_TRANSIENT_AUTOSAVE_RETRIES) {
            transientAutoSaveRetries += 1;
            if (transientAutoSaveRetries === 1) {
              serverRestartingUntil = Math.max(serverRestartingUntil, Date.now() + 8000);
            }
            scheduleAutoSave(900 * transientAutoSaveRetries);
            toast('插件后台正在热更新，已暂存本地草稿并将自动保存…');
            return false;
          }
          transientAutoSaveRetries = 0;
          if (isCodexNativeRpc() || Date.now() >= serverRestartingUntil) {
            serverRestartingUntil = 0;
          }
          toast(`保存失败: ${err && err.message ? err.message : err}`, true, { bypassRestartMask: true });
          return false;
        }
        const hadTransientRetries = transientAutoSaveRetries > 0;
        transientAutoSaveRetries = 0;
        if (hadTransientRetries && silent && mySeq === fileSessionSeq && isSameFilePath(targetPath, state.filePath)) {
          saveShadowDraft(contentToSave);
          state.dirty = true;
          updateMeta();
          toast(`保存失败: ${err && err.message ? err.message : err}`, true, { bypassRestartMask: true });
          return false;
        }
        throw err;
      } finally {
        activeSavePromise = null;
        if (savedOk && pendingPluginReload) scheduleFlushPendingPluginReload(0);
      }
    };
    activeSavePromise = runSave();
    return activeSavePromise;
  }

  let docxPatchChain = Promise.resolve();
  let docxPatchBusy = 0;
  let docxPatchFailSeq = 0;

  function handleDocxPatch(req) {
    const job = docxPatchChain.then(() => runDocxPatchNow(req));
    docxPatchChain = job.catch(() => {});
    return job;
  }

  function bigramSimilarity(a, b) {
    const s1 = String(a || '').replace(/\s+/g, '');
    const s2 = String(b || '').replace(/\s+/g, '');
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;
    if (s1.length < 2 || s2.length < 2) return s1[0] === s2[0] ? 0.5 : 0;
    const m = new Map();
    for (let i = 0; i < s1.length - 1; i++) { const bg = s1.slice(i, i + 2); m.set(bg, (m.get(bg) || 0) + 1); }
    let hit = 0;
    for (let i = 0; i < s2.length - 1; i++) { const bg = s2.slice(i, i + 2); const c = m.get(bg) || 0; if (c > 0) { hit++; m.set(bg, c - 1); } }
    return (2 * hit) / ((s1.length - 1) + (s2.length - 1));
  }

  function isSafeDocxSameTarget(blks, bodyIndex, req) {
    const ci = blks.findIndex((b) => b && b.bodyIndex === bodyIndex);
    if (ci < 0) return false;
    const cand = blks[ci];
    if (req.origType && cand.type && cand.type !== req.origType) return false;
    if (typeof req.nextRaw === 'string' && cand.raw === req.nextRaw && cand.raw !== req.origRaw) return false;
    if (typeof req.prevRaw === 'string' && cand.raw === req.prevRaw && cand.raw !== req.origRaw) return false;
    if (req.prevRaw === null && req.nextRaw === null && blks.length === 1) return true;
    const prevOk = typeof req.prevRaw === 'string' && ci > 0 && blks[ci - 1] && blks[ci - 1].raw === req.prevRaw;
    const nextOk = typeof req.nextRaw === 'string' && ci + 1 < blks.length && blks[ci + 1] && blks[ci + 1].raw === req.nextRaw;
    if (prevOk || nextOk) return true;
    return bigramSimilarity(req.origRaw, cand.raw) >= 0.35;
  }

  async function runDocxPatchNow(req) {
    if (!state.filePath || state.docKind !== 'docx') return;
    const targetPath = state.filePath;
    const mySeq = fileSessionSeq;
    docxPatchBusy++;
    let releasedBusy = false;
    let updatedCurrent = false;
    let preRes = null;
    let deferReloadAfterError = false;
    const postDocxPatch = async (body) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          return await api('/api/docx/patch', { method: 'POST', body });
        } catch (err) {
          const transient = isTransientRestartError(err);
          if (transient && isCodexNativeRpc()) {
            serverRestartingUntil = Math.max(serverRestartingUntil, Date.now() + 8000);
          }
          const st = Number(err && (err.status || err.statusCode)) || 0;
          const canRetry = (!err || st === 0 || st >= 502) && transient;
          if (!canRetry || attempt >= 3) throw err;
          if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) throw err;
          await new Promise((r) => setTimeout(r, 750));
          if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) throw err;
        }
      }
    };
    try {
      let curHash = state.contentHash;
      if (req.op === 'insert_after' && req.updateCurrent) {
        preRes = await postDocxPatch({
          path: targetPath, baseHash: curHash, op: 'update', bodyIndex: req.bodyIndex,
          text: req.updateCurrent.text, role: req.updateCurrent.role,
          presetId: state.presetId, enforceSpec: state.docxLockSpec,
          forceUnlock: Boolean(req.updateCurrent.force || req.force),
          ...(req.updateCurrent.extraOmmls ? { extraOmmls: req.updateCurrent.extraOmmls } : {}),
        });
        curHash = preRes.contentHash || curHash;
        updatedCurrent = true;
      }
      const res = await postDocxPatch({
        path: targetPath, baseHash: curHash, op: req.op || 'update', bodyIndex: req.bodyIndex,
        text: req.text, rows: req.rows, role: req.role || '',
        presetId: state.presetId, enforceSpec: state.docxLockSpec,
        forceUnlock: Boolean(req.force),
        ...(req.op === 'merge_paragraphs' ? { mergeBodyIndex: req.mergeBodyIndex, editedSide: req.editedSide || '', ...(req.dragMerge ? { dragMerge: true, placement: req.placement || 'append' } : {}) } : {}),
        ...(req.op === 'move_block' ? { targetBodyIndex: req.targetBodyIndex, position: req.position } : {}),
        ...(req.extraOmmls ? { extraOmmls: req.extraOmmls } : {}),
        ...(req.ommlXml ? { ommlXml: req.ommlXml } : {}),
      });
      if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
      state.mtimeMs = res.mtimeMs;
      state.contentHash = res.contentHash || '';
      state.assetsStamp = res.assetsStamp || state.assetsStamp;
      if (res.historyStamp) state.historyStamp = res.historyStamp;
      lastSavedContent = res.content || '';
      $('mdEditor').value = res.content || '';
      if (historyPanel && res.historyCount !== undefined) historyPanel.updateBadge(res.historyCount);
      if (paperEditor && res.docx) {
        paperEditor.syncFromDocx(res.docx, {
          nextPath: targetPath, preset: getActivePreset(),
          reopenBodyIndex: req.reopenNext ? (req.bodyIndex + 1) : -1,
        });
        if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
        loadFigureTagsForFile(targetPath, mySeq).catch(() => {});
        loadBlockTagsForFile(targetPath, mySeq).catch(() => {});
        if (outlineRail) outlineRail.refresh();
      }
      updateMeta();
      scheduleContextSync(180);
      const opLabel = req.op === 'delete'
        ? '已删除该块'
        : (req.op === 'insert_after'
          ? '已按当前格式插入新段'
          : (req.op === 'update_math'
            ? '已更新 Word 原生公式'
            : (req.op === 'merge_paragraphs'
              ? '已合并为同一段落（原版本已存入历史记录）'
              : (req.op === 'move_block'
                ? '已调整段落顺序（原版本已存入历史记录）'
                : '已无损写回原 .docx'))));
      toast(req._rebased ? '已自动同步 AI 最新修改并无损保存您的本段编辑' : opLabel);
    } catch (err) {
      if (err.status === 409 && mySeq === fileSessionSeq && isSameFilePath(targetPath, state.filePath)) {
        try {
          const fresh = await api(`/api/file?path=${encodeURIComponent(targetPath)}`);
          if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
          state.mtimeMs = fresh.mtimeMs;
          state.contentHash = fresh.contentHash || '';
          state.assetsStamp = fresh.assetsStamp || state.assetsStamp;
          if (fresh.historyStamp) state.historyStamp = fresh.historyStamp;
          lastSavedContent = fresh.content || '';
          $('mdEditor').value = fresh.content || '';
          if (historyPanel && fresh.historyCount !== undefined) historyPanel.updateBadge(fresh.historyCount);
          const blks = (fresh.docx && fresh.docx.blocks) || [];
          const matchRaw = updatedCurrent && req.updateCurrent
            ? (typeof req.updateCurrent.text === 'string' ? req.updateCurrent.text : null)
            : (typeof req.origRaw === 'string' ? req.origRaw : null);
          let matchedBlk = null;
          if (matchRaw !== null && !req._rebased) {
            const sameIdx = blks.find((b) => b.bodyIndex === req.bodyIndex && b.raw === matchRaw);
            if (sameIdx) matchedBlk = sameIdx;
            else {
              const rawHits = blks.filter((b) => b.raw === matchRaw);
              if (rawHits.length === 1) matchedBlk = rawHits[0];
            }
          }
          if (matchedBlk) {
            let rebaseSafe = true;
            if (req.op === 'merge_paragraphs' || req.op === 'move_block') {
              rebaseSafe = false;
            } else if (req.op === 'update_math') {
              rebaseSafe = typeof req.origOmmlXml === 'string'
                && req.origOmmlXml.length > 0
                && matchedBlk.ommlXml === req.origOmmlXml;
            } else {
              const hasExtraOmmls = Boolean(
                (req.extraOmmls && Object.keys(req.extraOmmls).length > 0)
                || (!updatedCurrent && req.updateCurrent && req.updateCurrent.extraOmmls
                  && Object.keys(req.updateCurrent.extraOmmls).length > 0),
              );
              if (hasExtraOmmls) {
                const origSeq = (!updatedCurrent && req.updateCurrent && Array.isArray(req.updateCurrent.origInlineOmmls))
                  ? req.updateCurrent.origInlineOmmls
                  : req.origInlineOmmls;
                const freshSeq = (matchedBlk.inlineMaths || []).map((im) => String((im && im.ommlXml) || ''));
                rebaseSafe = Array.isArray(origSeq)
                  && origSeq.length === freshSeq.length
                  && JSON.stringify(origSeq) === JSON.stringify(freshSeq);
              }
            }
            if (!rebaseSafe) matchedBlk = null;
          }
          if (matchedBlk) {
            releasedBusy = true;
            docxPatchBusy = Math.max(0, docxPatchBusy - 1);
            const nextReq = updatedCurrent
              ? { ...req, updateCurrent: null, bodyIndex: matchedBlk.bodyIndex, _rebased: true }
              : { ...req, bodyIndex: matchedBlk.bodyIndex, _rebased: true };
            return await runDocxPatchNow(nextReq);
          }
          const isPreInsertConflict = req.op === 'insert_after' && req.updateCurrent && !updatedCurrent;
          const conflictSource = isPreInsertConflict ? req.updateCurrent : req;
          const draftToRestore = isPreInsertConflict
            ? (typeof req.updateCurrent.text === 'string' ? req.updateCurrent.text : null)
            : (req.op === 'update' && typeof req.text === 'string'
              ? req.text
              : (req.op === 'update_math' && typeof req.latex === 'string' ? req.latex : null));
          const roleToRestore = isPreInsertConflict ? (req.updateCurrent.role || '') : (req.role || '');
          const forceToRestore = isPreInsertConflict ? Boolean(req.updateCurrent.force || req.force) : Boolean(req.force);
          const extraOmmlsToRestore = conflictSource && conflictSource.extraOmmls ? conflictSource.extraOmmls : null;
          const extraMathmlsToRestore = conflictSource && conflictSource.extraMathmls ? conflictSource.extraMathmls : null;
          const extraLatexsToRestore = conflictSource && conflictSource.extraLatexs ? conflictSource.extraLatexs : null;
          let reopened = false;
          if (paperEditor && fresh.docx) {
            paperEditor.syncFromDocx(fresh.docx, { nextPath: targetPath, preset: getActivePreset(), highlightChanges: true });
            loadFigureTagsForFile(targetPath, mySeq).catch(() => {});
            loadBlockTagsForFile(targetPath, mySeq).catch(() => {});
            if (outlineRail) outlineRail.refresh();
            if (typeof draftToRestore === 'string' && paperEditor.reopenBlockWithDraft) {
              const targetIdx = isSafeDocxSameTarget(blks, req.bodyIndex, req) ? req.bodyIndex : -1;
              if (targetIdx >= 0) {
                reopened = Boolean(paperEditor.reopenBlockWithDraft({
                  bodyIndex: targetIdx,
                  draftText: draftToRestore,
                  role: roleToRestore,
                  forceUnlock: forceToRestore,
                  ...(extraOmmlsToRestore ? { extraOmmls: extraOmmlsToRestore } : {}),
                  ...(extraMathmlsToRestore ? { extraMathmls: extraMathmlsToRestore } : {}),
                  ...(extraLatexsToRestore ? { extraLatexs: extraLatexsToRestore } : {}),
                  conflictBanner: 'AI 刚也修改了当前段落，你刚才编辑的内容已完整保留：再次点「完成」将保留你的版本（AI 版已进历史），或点「取消」改用 AI 版本。',
                }));
              }
            }
          }
          updateMeta();
          if (reopened) {
            toast('AI 刚修改了同一段落：您的编辑已保留在输入框中（原版均已自动备份）', true);
          } else if (typeof draftToRestore === 'string' && draftToRestore.trim()) {
            copyTextSafe(draftToRestore);
            toast('原段落已被 AI 删除或锁定，无法原位重开：您的编辑内容已自动复制到剪贴板', true);
          } else if (updatedCurrent) {
            toast('本段修改已保存，但 AI 同期更新了文档导致插入新段中断，请重新插入', true);
          } else if (req.op === 'merge_paragraphs') {
            toast('磁盘 .docx 已被外部更新，已刷新最新内容，请确认后重新合并', true);
          } else if (req.op === 'move_block') {
            toast('磁盘 .docx 已被外部更新，已刷新最新内容，请确认后重新拖动调整', true);
          } else {
            toast('检测到 AI 刚更新了同一段落，已刷新为最新文档（原版已自动备份至历史）', true);
          }
          docxPatchFailSeq += 1;
          return;
        } catch {}
        docxPatchFailSeq += 1;
        toast('检测到外部或 AI 刚更新了 .docx，请刷新后重试（原版已在历史时光机备份）', true);
      } else {
        docxPatchFailSeq += 1;
        if (updatedCurrent && preRes && mySeq === fileSessionSeq && isSameFilePath(targetPath, state.filePath)) {
          state.mtimeMs = preRes.mtimeMs;
          state.contentHash = preRes.contentHash || state.contentHash;
          state.assetsStamp = preRes.assetsStamp || state.assetsStamp;
          if (preRes.historyStamp) state.historyStamp = preRes.historyStamp;
          lastSavedContent = preRes.content || lastSavedContent;
          $('mdEditor').value = preRes.content || '';
          if (paperEditor && preRes.docx) paperEditor.syncFromDocx(preRes.docx, { nextPath: targetPath, preset: getActivePreset() });
          updateMeta();
        }
        if (isTransientRestartError(err)) {
          if (isCodexNativeRpc()) {
            serverRestartingUntil = Math.max(serverRestartingUntil, Date.now() + 8000);
          }
          deferReloadAfterError = true;
          if (mySeq === fileSessionSeq && isSameFilePath(targetPath, state.filePath)) {
            toast('插件后台正在热更新，稍候自动恢复后请重试本次修改…');
          }
        } else {
          toast(`保存 Word 失败: ${err.message}`, true);
        }
      }
    } finally {
      if (!releasedBusy) {
        docxPatchBusy = Math.max(0, docxPatchBusy - 1);
        if (docxPatchBusy === 0 && pendingPluginReload && !deferReloadAfterError) scheduleFlushPendingPluginReload(0);
      }
    }
  }

  async function applyCurrentSpecToDocx() {
    if (!state.filePath || state.docKind !== 'docx') return;
    if (paperEditor) {
      if (typeof paperEditor.flushActiveCommit === 'function') {
        await paperEditor.flushActiveCommit();
      } else if (paperEditor.isEditing()) {
        paperEditor.commitActive(false);
      }
    }
    await docxPatchChain.catch(() => {});
    const preset = getActivePreset();
    toast(`正在按「${(preset && preset.name) || '当前规范'}」无损排版全篇 Word…`);
    docxPatchBusy++;
    try {
      const res = await api('/api/docx/apply-spec', {
        method: 'POST',
        body: { path: state.filePath, baseHash: state.contentHash || undefined, presetId: state.presetId },
      });
      state.mtimeMs = res.mtimeMs;
      state.contentHash = res.contentHash || '';
      state.assetsStamp = res.assetsStamp || state.assetsStamp;
      if (res.historyStamp) state.historyStamp = res.historyStamp;
      lastSavedContent = res.content || '';
      $('mdEditor').value = res.content || '';
      if (historyPanel && res.historyCount !== undefined) historyPanel.updateBadge(res.historyCount);
      if (paperEditor && res.docx) {
        paperEditor.syncFromDocx(res.docx, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
        if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
        if (outlineRail) outlineRail.refresh();
      }
      updateMeta();
      toast(`已按「${res.presetName}」排版 ${res.formattedParagraphs || 0} 段 / ${res.formattedTables || 0} 表（原版已自动备份至历史）`);
    } catch (err) {
      toast(`套用格式失败: ${err.message}`, true);
    } finally {
      docxPatchBusy = Math.max(0, docxPatchBusy - 1);
      if (docxPatchBusy === 0 && pendingPluginReload) scheduleFlushPendingPluginReload(0);
    }
  }

  async function extractCurrentDocxSpec() {
    if (!state.filePath || state.docKind !== 'docx') return;
    toast('正在从当前 Word 提取页边距、字体与标题规范…');
    try {
      const res = await api('/api/docx/extract-spec', {
        method: 'POST',
        body: { path: state.filePath, saveAsPreset: true },
      });
      if (res.presets) state.presets = res.presets;
      if (res.preset) state.presetId = res.preset.id;
      renderPresetOptions();
      if (paperEditor) paperEditor.applyPreset(getActivePreset());
      toast(`已提取并切换为规范「${res.preset ? res.preset.name : ''}」`);
    } catch (err) {
      toast(`提取规范失败: ${err.message}`, true);
    }
  }

  function applyZoom(fromUserZoom = false) {
    if (fromUserZoom && activePreviewScrollCleanup) {
      activePreviewScrollCleanup();
      activePreviewScrollCleanup = null;
    }
    $('zoomLabel').textContent = state.zoomMode === 'fit' ? '适宽' : `${state.zoomPct}%`;
    document.querySelectorAll('.page-img').forEach((img) => {
      img.style.width = state.zoomMode === 'fit'
        ? 'min(100%, 760px)'
        : `${Math.round(760 * (state.zoomPct / 100))}px`;
    });
    if (fromUserZoom && state.mode === 'preview' && $('pagesContainer')) {
      readingScrollState.previewTop = $('pagesContainer').scrollTop;
    }
  }

  function getBackendLabel() {
    const b = state.capabilities && state.capabilities.preferredRenderBackend;
    if (b === 'libreoffice') return 'LibreOffice';
    if (b === 'word') return 'Microsoft Word';
    return 'Word / LibreOffice';
  }

  function showSkeleton() {
    $('floatingBar').classList.add('hidden');
    $('pagesContainer').innerHTML = `
      <div class="skeleton-page">
        <div class="sk-line sk-title"></div>
        <div class="sk-line sk-sub"></div>
        <div class="sk-line"></div>
        <div class="sk-line"></div>
        <div class="sk-line sk-short"></div>
        <div class="sk-line sk-sub"></div>
        <div class="sk-line"></div>
        <div class="sk-line"></div>
        <div class="sk-hint">正在调用本机 ${getBackendLabel()} 渲染论文排版…</div>
      </div>`;
  }

  async function renderPreview(force = false) {
    if (!state.filePath) { toast('请先选择一个 .md / .tex / .docx 文件', true); return; }
    if (state.rendering) return;
    const mySeq = fileSessionSeq;
    const myRenderSeq = ++previewRenderSeq;
    const targetPath = state.filePath;
    if (state.mode === 'preview') captureContainerScroll('preview');
    state.rendering = true;
    $('btnModePreview').disabled = true;

    try {
      if (paperEditor) {
        if (typeof paperEditor.flushActiveCommit === 'function') {
          await paperEditor.flushActiveCommit();
        } else if (paperEditor.isEditing()) {
          paperEditor.commitActive(false);
        }
        if (mySeq !== fileSessionSeq || myRenderSeq !== previewRenderSeq || !isSameFilePath(targetPath, state.filePath)) return;
        if (state.docKind === 'docx' && paperEditor.isEditing()) return;
      }
      setMode('preview');
      showSkeleton();
      if (state.docKind === 'docx') {
        await docxPatchChain.catch(() => {});
        if (mySeq !== fileSessionSeq || myRenderSeq !== previewRenderSeq || state.mode !== 'preview' || !isSameFilePath(targetPath, state.filePath)) return;
      } else if (state.dirty) {
        const savedOk = await saveFile({ silent: true, keepEditing: false });
        if (!savedOk || mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) {
          return;
        }
      }
      const res = await api('/api/render', {
        method: 'POST',
        body: {
          path: targetPath,
          presetId: state.presetId,
          dpi: 150,
          force,
        },
      });
      if (mySeq !== fileSessionSeq || myRenderSeq !== previewRenderSeq || state.mode !== 'preview' || !isSameFilePath(targetPath, state.filePath)) return;
      clearBlobUrls();
      const box = $('pagesContainer');
      box.innerHTML = '';

      const cards = [];
      for (const pg of res.pages) {
        const card = document.createElement('div');
        card.className = 'page-card';
        const img = document.createElement('img');
        img.className = 'page-img';
        img.alt = `第 ${pg.page} 页`;
        const badge = document.createElement('div');
        badge.className = 'page-badge';
        badge.textContent = `${pg.page} / ${res.page_count}`;
        card.appendChild(img);
        card.appendChild(badge);
        box.appendChild(card);
        cards.push({ card, img });

        const imgUrl = `/api/page?cacheKey=${encodeURIComponent(res.cacheKey)}&file=${encodeURIComponent(pg.file)}`;
        fetchBlobUrl(imgUrl).then((u) => {
          if (mySeq !== fileSessionSeq || myRenderSeq !== previewRenderSeq) { URL.revokeObjectURL(u); return; }
          img.src = u;
        }).catch(() => { img.alt = '图片加载失败'; });
      }
      applyZoom(false);
      if (activePreviewScrollCleanup) { activePreviewScrollCleanup(); activePreviewScrollCleanup = null; }
      let jumpPageHint = '';
      const targetIdx = (res.page_count >= 2 && isSameFilePath(readingScrollState.filePath, targetPath) && readingScrollState.ratio > 0.02)
        ? Math.max(0, Math.min(cards.length - 1, Math.round(readingScrollState.ratio * (cards.length - 1))))
        : 0;
      if (targetIdx > 0 && state.mode === 'preview') {
        jumpPageHint = `，已定位至第 ${targetIdx + 1} 页`;
        let userInteracted = false;
        const evOpts = { passive: true };
        const syncPvScroll = () => {
          if (userInteracted || myRenderSeq !== previewRenderSeq || mySeq !== fileSessionSeq || state.mode !== 'preview') return;
          const targetCard = cards[targetIdx] && cards[targetIdx].card;
          if (targetCard) {
            const delta = targetCard.getBoundingClientRect().top - box.getBoundingClientRect().top;
            box.scrollTop = Math.max(0, Math.round(box.scrollTop + delta - 16));
            readingScrollState.previewTop = box.scrollTop;
          }
        };
        const cleanupPvListeners = () => {
          box.removeEventListener('wheel', cancelAutoJump, evOpts);
          box.removeEventListener('pointerdown', cancelAutoJump, evOpts);
          box.removeEventListener('touchstart', cancelAutoJump, evOpts);
          for (let i = 0; i < cards.length; i++) {
            if (cards[i] && cards[i].img) cards[i].img.removeEventListener('load', syncPvScroll);
          }
        };
        function cancelAutoJump() {
          userInteracted = true;
          if (activePreviewScrollCleanup === cleanupPvListeners) activePreviewScrollCleanup = null;
          cleanupPvListeners();
        }
        box.addEventListener('wheel', cancelAutoJump, evOpts);
        box.addEventListener('pointerdown', cancelAutoJump, evOpts);
        box.addEventListener('touchstart', cancelAutoJump, evOpts);
        activePreviewScrollCleanup = cleanupPvListeners;
        syncPvScroll();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncPvScroll);
        for (let i = 0; i < cards.length; i++) {
          if (cards[i] && cards[i].img) cards[i].img.addEventListener('load', syncPvScroll, { once: true });
        }
      } else {
        box.scrollTop = 0;
        readingScrollState.previewTop = 0;
      }
      const tag = res.cached ? '缓存' : `${(res.timings_ms.total / 1000).toFixed(1)}s`;
      $('pageSummary').textContent = `共 ${res.page_count} 页 · ${tag}`;
      $('floatingBar').classList.remove('hidden');
      toast(`Word 渲染完成（共 ${res.page_count} 页，${tag}${jumpPageHint}）`);
    } catch (err) {
      if (mySeq !== fileSessionSeq || myRenderSeq !== previewRenderSeq) return;
      const box = $('pagesContainer');
      box.innerHTML = '';
      const card = document.createElement('div');
      card.className = 'welcome-card';
      const h3 = document.createElement('h3');
      h3.textContent = '渲染未成功';
      const p = document.createElement('p');
      p.textContent = String(err && err.message ? err.message : err);
      card.appendChild(h3);
      card.appendChild(p);
      box.appendChild(card);
      toast(`渲染失败: ${err.message}`, true);
    } finally {
      state.rendering = false;
      $('btnModePreview').disabled = false;
    }
  }

  async function doExportTex() {
    if (!state.filePath || state.docKind !== 'md') return toast('仅 Markdown 文件支持一键导出为 .tex', true);
    if (state.dirty) {
      const savedOk = await saveFile({ silent: true, keepEditing: false });
      if (!savedOk) return;
    }
    toast('正在按当前期刊模板（或默认规范）导出 .tex…');
    try {
      const res = await api('/api/export-tex', {
        method: 'POST',
        body: { path: state.filePath, presetId: state.presetId },
      });
      toast(`已导出 ${baseName(res.tex_path)}（模板：${res.used_template}）`);
    } catch (err) {
      toast(`导出 .tex 失败: ${err.message}`, true);
    }
  }

  async function doExport(openInWord) {
    if (!state.filePath) return toast('请先打开一个 .md 文件', true);
    if (state.docKind === 'docx') {
      if (paperEditor && typeof paperEditor.flushActiveCommit === 'function') {
        await paperEditor.flushActiveCommit();
      }
      await docxPatchChain.catch(() => {});
    } else if (state.dirty) {
      const savedOk = await saveFile({ silent: true, keepEditing: false });
      if (!savedOk) return;
    }
    toast(openInWord ? '正在生成并在 Word 中打开…' : '正在导出 .docx…');
    try {
      const res = await api('/api/export', {
        method: 'POST',
        body: {
          path: state.filePath,
          presetId: state.presetId,
          openInWord,
        },
      });
      updateMeta();
      toast(openInWord ? `已在 Word 打开 ${baseName(res.docx_path)}` : `已导出 ${res.docx_path}`);
    } catch (err) {
      toast(`导出失败: ${err.message}`, true);
    }
  }

  let syncingExternal = false;
  let reloadScheduled = false;
  let lastConflictDiskHash = '';
  let pendingPluginReload = false;
  let pendingPluginReloadNotified = false;
  let serverRestartingUntil = 0;
  let restartProbeTimer = null;
  let restartProbeInFlight = false;
  let pluginReloadInFlight = false;
  let pendingReloadFlushTimer = null;
  let activeEventSource = null;

  function isInRestartWindow() {
    return Date.now() < serverRestartingUntil;
  }

  function isTransientRestartError(err) {
    const st = Number(err && (err.status || err.statusCode)) || 0;
    if (st > 0 && st < 502) return false;
    const msg = String((err && err.message) || err || '');
    if (isCodexNativeRpc()) {
      if (!err) return isInRestartWindow();
      if (st === 502 || st === 503 || st === 504) return true;
      if (st === 0 || st >= 502) {
        return /ECONNREFUSED|ECONNRESET|Failed to fetch|NetworkError|fetch failed|PaperPane MCP API 代理请求失败|本地 PaperPane API 请求超时|Codex Host RPC timeout|socket|abort/i.test(msg);
      }
      return false;
    }
    if (!isInRestartWindow()) return false;
    if (!err) return true;
    if (st === 0 || st === 502 || st === 503 || st === 504) return true;
    return /Failed to fetch|NetworkError|Load failed|ERR_CONNECTION|ECONNREFUSED|ECONNRESET|fetch/i.test(msg);
  }

  function stopRestartProbe() {
    if (restartProbeTimer) {
      clearInterval(restartProbeTimer);
      restartProbeTimer = null;
    }
    restartProbeInFlight = false;
  }

  function startRestartProbe() {
    stopRestartProbe();
    const deadline = serverRestartingUntil || (Date.now() + 15000);
    restartProbeTimer = setInterval(async () => {
      if (reloadScheduled || Date.now() >= deadline) {
        stopRestartProbe();
        return;
      }
      if (restartProbeInFlight) return;
      restartProbeInFlight = true;
      try {
        const res = await api('/health');
        if (res && handleRemoteVersionStamp(res)) stopRestartProbe();
      } catch {} finally {
        restartProbeInFlight = false;
      }
    }, 600);
  }

  function isUserActivelyEditing() {
    const ae = typeof document !== 'undefined' ? document.activeElement : null;
    const focusedEditable = Boolean(
      ae && (
        ae.isContentEditable
        || ae.tagName === 'TEXTAREA'
        || (ae.tagName === 'INPUT' && !/^(?:button|checkbox|radio|submit|reset|file)$/i.test(String(ae.type || '')))
      )
    );
    return Boolean(
      (paperEditor && typeof paperEditor.isEditing === 'function' && paperEditor.isEditing())
      || (state.mode === 'edit' && state.dirty)
      || (!state.filePath && state.dirty)
      || focusedEditable
      || activeSavePromise
      || docxPatchBusy > 0
      || proposalBusy > 0
      || openingFileTarget
    );
  }

  async function triggerSeamlessPluginReload(reasonMsg = '') {
    if (reloadScheduled || pluginReloadInFlight || isCodexNativeRpc()) return;
    if (isUserActivelyEditing()) {
      pendingPluginReload = true;
      if (!pendingPluginReloadNotified) {
        pendingPluginReloadNotified = true;
        toast('检测到插件已热更新：完成当前段编辑后将自动无感刷新');
      }
      return;
    }
    if (state.filePath && state.dirty && state.docKind !== 'docx') {
      pluginReloadInFlight = true;
      let ok = false;
      try {
        ok = await saveFile({ silent: true, keepEditing: false }).catch(() => false);
      } finally {
        pluginReloadInFlight = false;
      }
      if (!ok || reloadScheduled || isUserActivelyEditing()) {
        pendingPluginReload = true;
        return;
      }
    }
    stopRestartProbe();
    clearTimeout(pendingReloadFlushTimer);
    pendingReloadFlushTimer = null;
    serverRestartingUntil = 0;
    savePersistedScroll();
    reloadScheduled = true;
    pendingPluginReload = false;
    pendingPluginReloadNotified = false;
    toast(reasonMsg || '检测到插件已更新，正在无感刷新…');
    setTimeout(() => {
      savePersistedScroll();
      location.reload();
    }, 220);
  }

  function flushPendingPluginReload() {
    if (!pendingPluginReload || reloadScheduled || isUserActivelyEditing()) return;
    triggerSeamlessPluginReload('当前编辑已保存，正在无感应用插件更新…');
  }

  function scheduleFlushPendingPluginReload(delayMs = 0) {
    if (!pendingPluginReload || reloadScheduled) return;
    clearTimeout(pendingReloadFlushTimer);
    pendingReloadFlushTimer = setTimeout(() => {
      pendingReloadFlushTimer = null;
      flushPendingPluginReload();
    }, delayMs);
  }

  function handleRemoteVersionStamp(st) {
    if (!st || typeof st !== 'object') return false;
    const bootChanged = Boolean(state.bootId && st.bootId && st.bootId !== state.bootId);
    const assetChanged = Boolean(state.assetVersion && st.assetVersion && st.assetVersion !== state.assetVersion);
    if (!bootChanged && !assetChanged) {
      if (!state.bootId && st.bootId) state.bootId = st.bootId;
      if (!state.assetVersion && st.assetVersion) state.assetVersion = st.assetVersion;
      return false;
    }
    if (isCodexNativeRpc()) {
      if (st.bootId) state.bootId = st.bootId;
      if (st.assetVersion) state.assetVersion = st.assetVersion;
      if (bootChanged) {
        invalidateContextSyncCache();
        scheduleContextSync(200);
      }
      return false;
    }
    serverRestartingUntil = 0;
    stopRestartProbe();
    triggerSeamlessPluginReload();
    return true;
  }

  window.__paperPaneHotReload = Object.freeze({
    isPending: () => pendingPluginReload,
    isReloadScheduled: () => reloadScheduled,
    isEditing: () => isUserActivelyEditing(),
    isServerRestarting: () => isInRestartWindow(),
    getVersion: () => ({ bootId: state.bootId, assetVersion: state.assetVersion }),
    notifyVersionChange: (st) => handleRemoteVersionStamp(st),
    flush: () => flushPendingPluginReload(),
  });

  async function syncExternalChanges() {
    if (syncingExternal || reloadScheduled || state.rendering) return;
    if (pendingPluginReload && !isUserActivelyEditing()) {
      flushPendingPluginReload();
      return;
    }
    if (activeSavePromise || openingFileTarget || docxPatchBusy > 0 || proposalBusy > 0) return;
    syncingExternal = true;
    const mySeq = fileSessionSeq;
    const targetPath = state.filePath;
    try {
      const st = targetPath
        ? await api(`/api/file/stat?path=${encodeURIComponent(targetPath)}`)
        : await api('/health');
      if (mySeq !== fileSessionSeq || (targetPath ? !isSameFilePath(targetPath, state.filePath) : Boolean(state.filePath))) return;

      if (handleRemoteVersionStamp(st)) return;

      if (!state.filePath || !st.exists) return;

      let historyReloadedInTick = false;
      if (historyPanel && st.historyCount !== undefined) historyPanel.updateBadge(st.historyCount);
      if (st.historyStamp !== undefined) {
        if (state.historyStamp && st.historyStamp !== state.historyStamp) {
          state.historyStamp = st.historyStamp;
          if (historyPanel && historyPanel.isOpen && historyPanel.isOpen()) {
            historyReloadedInTick = true;
            historyPanel.reload().catch(() => {});
          }
        } else if (!state.historyStamp) {
          state.historyStamp = st.historyStamp;
        }
      }

      if (!state.autoRefresh) return;

      if (st.tagsStamp !== undefined && st.tagsStamp !== state.tagsStamp) {
        state.tagsStamp = st.tagsStamp;
        loadFigureTagsForFile(state.filePath, mySeq).catch(() => {});
        loadBlockTagsForFile(state.filePath, mySeq).catch(() => {});
        loadProposalsForFile(state.filePath, mySeq).catch(() => {});
        loadBookmarkForFile(state.filePath, mySeq).catch(() => {});
      }

      const mdChanged = Boolean(
        (st.contentHash && state.contentHash && st.contentHash !== state.contentHash) ||
        (!state.contentHash && st.mtimeMs && Math.abs(st.mtimeMs - state.mtimeMs) > 50)
      );
      if (mdChanged) {
        clearTimeout(autoSaveTimer);
        const f = await api(`/api/file?path=${encodeURIComponent(targetPath)}`);
        if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
        if (state.docKind === 'docx' || f.docKind === 'docx') {
          if (paperEditor && paperEditor.isEditing()) {
            if (lastConflictDiskHash !== f.contentHash) {
              lastConflictDiskHash = f.contentHash || '';
              toast('检测到外部或 AI 更新了 .docx：当前编辑不会被强行覆盖（历史版本已自动备份）', true);
            }
            return;
          }
          state.mtimeMs = f.mtimeMs;
          state.contentHash = f.contentHash || '';
          state.assetsStamp = f.assetsStamp || state.assetsStamp;
          state.tagsStamp = f.tagsStamp || state.tagsStamp;
          const fileStampChanged = Boolean(f.historyStamp && f.historyStamp !== state.historyStamp);
          if (f.historyStamp) state.historyStamp = f.historyStamp;
          if (historyPanel && f.historyCount !== undefined) {
            historyPanel.updateBadge(f.historyCount);
            if (historyPanel.isOpen && historyPanel.isOpen() && (fileStampChanged || !historyReloadedInTick)) {
              historyPanel.reload().catch(() => {});
            }
          }
          lastSavedContent = f.content || '';
          lastConflictDiskHash = '';
          $('mdEditor').value = f.content || '';
          if (paperEditor && f.docx) {
            paperEditor.syncFromDocx(f.docx, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
            if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
          }
          loadFigureTagsForFile(state.filePath, mySeq).catch(() => {});
          loadBlockTagsForFile(state.filePath, mySeq).catch(() => {});
          updateMeta();
          if (state.mode === 'preview') await renderPreview(false);
          else toast('已自动同步 AI / 外部最新 Word 修改');
          return;
        }
        const editSnap = (paperEditor && paperEditor.getActiveEditSnapshot) ? paperEditor.getActiveEditSnapshot() : null;
        const hasLocal = state.dirty || Boolean(editSnap && editSnap.draftText !== editSnap.origRaw);
        if (!hasLocal) {
          state.mtimeMs = f.mtimeMs;
          state.eol = f.content.includes('\r\n') ? '\r\n' : '\n';
          state.contentHash = f.contentHash || '';
          state.assetsStamp = f.assetsStamp || state.assetsStamp;
          state.tagsStamp = f.tagsStamp || state.tagsStamp;
          const fileStampChanged = Boolean(f.historyStamp && f.historyStamp !== state.historyStamp);
          if (f.historyStamp) state.historyStamp = f.historyStamp;
          if (historyPanel && f.historyCount !== undefined) {
            historyPanel.updateBadge(f.historyCount);
            if (historyPanel.isOpen && historyPanel.isOpen() && (fileStampChanged || !historyReloadedInTick)) {
              historyPanel.reload().catch(() => {});
            }
          }
          lastSavedContent = f.content;
          lastConflictDiskHash = '';
          clearShadowDraft();
          $('mdEditor').value = f.content;
          if (paperEditor) {
            if (f.docKind === 'docx' && f.docx) {
              paperEditor.syncFromDocx(f.docx, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
              if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
            } else {
              paperEditor.syncFromSource(f.content, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
              paperEditor.refreshImages();
              if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
              if (editSnap && paperEditor.reopenBlockWithDraft) {
                paperEditor.reopenBlockWithDraft({
                  idx: editSnap.idx,
                  origRaw: editSnap.origRaw,
                  draftText: editSnap.draftText,
                  selStart: editSnap.selStart,
                  selEnd: editSnap.selEnd,
                });
              }
            }
          }
          loadFigureTagsForFile(state.filePath, mySeq).catch(() => {});
          loadBlockTagsForFile(state.filePath, mySeq).catch(() => {});
          if (outlineRail) outlineRail.refresh();
          updateMeta();
          if (state.mode === 'preview') await renderPreview(false);
          else toast('已自动同步 AI / 外部最新修改');
        } else {
          const live = getLiveFullText();
          const m = tryThreeWayMerge(lastSavedContent, live, f.content);
          if (m.ok) {
            state.contentHash = f.contentHash || '';
            state.eol = m.merged.includes('\r\n') ? '\r\n' : '\n';
            let saved = null;
            if (m.hadLocalChanges) {
              saved = await api('/api/file/save', {
                method: 'POST',
                body: { path: targetPath, content: m.merged, baseHash: f.contentHash },
              });
              if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
              state.mtimeMs = saved.mtimeMs;
              state.contentHash = saved.contentHash || '';
              state.assetsStamp = saved.assetsStamp || state.assetsStamp;
            } else {
              state.mtimeMs = f.mtimeMs;
              state.assetsStamp = f.assetsStamp || state.assetsStamp;
            }
            state.tagsStamp = f.tagsStamp || state.tagsStamp;
            const nextHistoryStamp = (saved && saved.historyStamp) || f.historyStamp || '';
            const stampChangedAfterStat = Boolean(nextHistoryStamp && nextHistoryStamp !== state.historyStamp);
            if (nextHistoryStamp) state.historyStamp = nextHistoryStamp;
            const nextHistoryCount = (saved && saved.historyCount !== undefined) ? saved.historyCount : f.historyCount;
            if (historyPanel && nextHistoryCount !== undefined) {
              historyPanel.updateBadge(nextHistoryCount);
              if (historyPanel.isOpen && historyPanel.isOpen() && (m.hadLocalChanges || stampChangedAfterStat || !historyReloadedInTick)) {
                historyPanel.reload().catch(() => {});
              }
            }
            lastSavedContent = m.merged;
            lastConflictDiskHash = '';
            const afterEditSnap = (paperEditor && paperEditor.getActiveEditSnapshot) ? paperEditor.getActiveEditSnapshot() : null;
            const nowLive = getLiveFullText();
            const typedDuringSave = Boolean(afterEditSnap && editSnap && afterEditSnap.draftText !== editSnap.draftText) || nowLive !== live;
            let nextDisplay = m.merged;
            let secondMergeFailed = false;
            let inFlightFallbackWarn = false;
            if (typedDuringSave) {
              const re = tryThreeWayMerge(live, nowLive, m.merged);
              if (re.ok) {
                nextDisplay = re.merged;
                state.dirty = true;
                scheduleAutoSave(500);
              } else {
                secondMergeFailed = true;
                saveShadowDraft(nowLive);
                state.dirty = true;
                if (state.mode === 'edit') {
                  nextDisplay = nowLive;
                  conflictForceArmedUntil = Date.now() + 8000;
                  inFlightFallbackWarn = true;
                }
              }
            } else {
              state.dirty = false;
              clearShadowDraft();
            }
            $('mdEditor').value = nextDisplay;
            let reopenedInSync = false;
            if (paperEditor) {
              paperEditor.syncFromSource(nextDisplay, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
              const restoreSnap = afterEditSnap || editSnap;
              if (restoreSnap && paperEditor.reopenBlockWithDraft) {
                const matchRaws = [];
                if (editSnap && typeof editSnap.draftText === 'string') matchRaws.push(editSnap.draftText);
                if (editSnap && editSnap.draftText === editSnap.origRaw && typeof editSnap.origRaw === 'string') matchRaws.push(editSnap.origRaw);
                reopenedInSync = Boolean(paperEditor.reopenBlockWithDraft({
                  idx: restoreSnap.idx,
                  origRaw: restoreSnap.draftText === restoreSnap.origRaw ? restoreSnap.origRaw : undefined,
                  matchRaws,
                  draftText: restoreSnap.draftText,
                  selStart: restoreSnap.selStart,
                  selEnd: restoreSnap.selEnd,
                }));
                if (!reopenedInSync && (secondMergeFailed || restoreSnap.draftText !== restoreSnap.origRaw)) {
                  copyTextSafe(restoreSnap.draftText);
                  inFlightFallbackWarn = true;
                }
              }
            }
            if (secondMergeFailed && state.mode !== 'edit') {
              if (reopenedInSync) scheduleAutoSave(500);
              else clearTimeout(autoSaveTimer);
            }
            if (outlineRail) outlineRail.refresh();
            if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
            updateMeta();
            if (inFlightFallbackWarn) toast('AI 调整了文档结构：您的最新输入已保底保存/复制到剪贴板', true);
            else toast(m.hadLocalChanges ? '已同步 AI 更新并自动保留您正在编辑的内容' : '已自动同步 AI / 外部最新修改');
          } else if (lastConflictDiskHash !== f.contentHash) {
            lastConflictDiskHash = f.contentHash || '';
            conflictForceArmedUntil = Date.now() + 12000;
            saveShadowDraft(live);
            toast('AI 刚修改了您正在编辑的段落：当前输入完整保留（未覆盖），12 秒内按 Ctrl+S 可保留您的版本', true);
          }
        }
        return;
      }

      if (st.assetsStamp !== undefined && st.assetsStamp !== state.assetsStamp) {
        state.assetsStamp = st.assetsStamp;
        if (paperEditor) paperEditor.refreshImages();
        if (state.mode === 'preview') await renderPreview(false);
        else toast('已自动刷新更新后的插图');
      }
    } catch {} finally {
      syncingExternal = false;
    }
  }

  setInterval(syncExternalChanges, 1200);
  window.addEventListener('focus', () => { syncExternalChanges(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncExternalChanges(); });

  function setSelectVal(id, val) {
    const sel = $(id);
    const s = String(val);
    if (!Array.from(sel.options).some((o) => o.value === s)) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = `${s}pt`;
      sel.appendChild(opt);
    }
    sel.value = s;
  }

  function appendExtName(parent, name) {
    const tag = getDocExtTag(name);
    const badge = document.createElement('span');
    badge.className = `ext-badge ${tag.cls}`;
    badge.textContent = tag.label;
    parent.appendChild(badge);
    const txt = document.createElement('span');
    txt.textContent = String(name || '');
    parent.appendChild(txt);
  }

  async function loadRecentFiles() {
    try {
      const res = await api(isCodexAppHost() ? '/api/files?host=codex-app' : '/api/files');
      const top = (res.files || []).slice(0, 6);
      if (!top.length) return;
      $('recentSection').classList.remove('hidden');
      const box = $('recentList');
      box.innerHTML = '';
      for (const f of top) {
        const el = document.createElement('div');
        el.className = 'recent-item';
        const rn = document.createElement('div');
        rn.className = 'rname';
        appendExtName(rn, f.name);
        const rp = document.createElement('div');
        rp.className = 'rpath';
        rp.textContent = String(f.path || '');
        el.appendChild(rn);
        el.appendChild(rp);
        el.onclick = () => openFile(f.path, false).catch((e) => toast(e.message, true));
        box.appendChild(el);
      }
    } catch {}
  }

  function renderFileListItems() {
    const list = $('fileList');
    if (!list) return;
    list.innerHTML = '';
    const filtered = fileFilterExt === 'all'
      ? cachedFileList
      : cachedFileList.filter((f) => getDocExtTag(f.name).key === fileFilterExt);
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'file-item';
      const fp = document.createElement('div');
      fp.className = 'fpath';
      fp.textContent = cachedFileList.length
        ? `当前扫描结果中没有 .${fileFilterExt} 文件，可切换筛选或更换扫描目录`
        : '未找到 .md / .tex / .docx 文件，请尝试更换扫描目录';
      empty.appendChild(fp);
      list.appendChild(empty);
      return;
    }
    for (const f of filtered) {
      const div = document.createElement('div');
      div.className = 'file-item';
      const d = new Date(f.mtimeMs).toLocaleString('zh-CN', { hour12: false });
      const fn = document.createElement('div');
      fn.className = 'fname';
      appendExtName(fn, f.name);
      const fp = document.createElement('div');
      fp.className = 'fpath';
      fp.textContent = `${f.path} · ${d}`;
      div.appendChild(fn);
      div.appendChild(fp);
      div.onclick = async () => {
        $('fileModal').classList.add('hidden');
        await openFile(f.path, false);
      };
      list.appendChild(div);
    }
  }

  function normRootKey(p) {
    let s = String(p || '').trim();
    if (!s) return '';
    const isWinPlatform = Boolean(state.capabilities && state.capabilities.platform === 'win32');
    const isWinPath = /^[A-Za-z]:(?:[\\/]|$)/.test(s) || /^\\\\/.test(s) || (isWinPlatform && s.includes('\\'));
    if (isWinPath) {
      s = s.replace(/\//g, '\\').replace(/\\+$/, '');
      if (/^[A-Za-z]:$/.test(s)) s += '\\';
      return s.toLowerCase();
    }
    s = s.replace(/\/+$/, '') || '/';
    const isCaseSensitive = state.capabilities && state.capabilities.platform === 'linux';
    return isCaseSensitive ? s : s.toLowerCase();
  }

  function buildUniqueRootLabels(roots) {
    const segs = roots.map((p) => {
      const raw = String(p || '').trim();
      const trimmed = raw.replace(/[\\/]+$/, '');
      if (!trimmed) return [raw || '/'];
      const parts = trimmed.split(/[\\/]/).filter(Boolean);
      return parts.length ? parts : [raw || '/'];
    });
    const depths = roots.map(() => 1);
    const isCaseSensitive = Boolean(state.capabilities && state.capabilities.platform === 'linux');
    const labelFor = (i) => {
      const parts = segs[i];
      if (depths[i] > parts.length) return String(roots[i] || '').trim() || '/';
      return parts.slice(-depths[i]).join('/');
    };
    const maxSteps = Math.max(1, ...segs.map((s) => s.length)) + 1;
    for (let step = 0; step < maxSteps; step++) {
      const groups = new Map();
      for (let i = 0; i < roots.length; i++) {
        const lbl = labelFor(i);
        const key = isCaseSensitive ? lbl : lbl.toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(i);
      }
      let expanded = false;
      for (const idxs of groups.values()) {
        if (idxs.length <= 1) continue;
        for (const idx of idxs) {
          if (depths[idx] <= segs[idx].length) {
            depths[idx] += 1;
            expanded = true;
          }
        }
      }
      if (!expanded) break;
    }
    return roots.map((_, i) => labelFor(i));
  }

  function renderFileQuickRoots() {
    const box = $('fileQuickRoots');
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!knownScanRoots.length) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    const activeKey = normRootKey($('scanRootInput') ? $('scanRootInput').value : '');
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `quick-root-chip${!activeKey ? ' is-active' : ''}`;
    allBtn.setAttribute('aria-pressed', !activeKey ? 'true' : 'false');
    allBtn.textContent = '全部目录';
    allBtn.title = '扫描全部工作区目录';
    allBtn.onclick = () => {
      if ($('scanRootInput')) $('scanRootInput').value = '';
      loadFileList();
    };
    box.appendChild(allBtn);
    const visibleRoots = knownScanRoots.slice(0, 8);
    const uniqueLabels = buildUniqueRootLabels(visibleRoots);
    for (let i = 0; i < visibleRoots.length; i++) {
      const dirPath = visibleRoots[i];
      const isAct = Boolean(activeKey && normRootKey(dirPath) === activeKey);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `quick-root-chip${isAct ? ' is-active' : ''}`;
      chip.setAttribute('aria-pressed', isAct ? 'true' : 'false');
      chip.textContent = uniqueLabels[i];
      chip.title = dirPath;
      chip.onclick = () => {
        if ($('scanRootInput')) $('scanRootInput').value = dirPath;
        loadFileList();
      };
      box.appendChild(chip);
    }
  }

  let fileListLoadSeq = 0;

  async function loadFileList() {
    const myLoadSeq = ++fileListLoadSeq;
    const root = $('scanRootInput').value.trim();
    const q = $('fileSearchInput').value.trim();
    const list = $('fileList');
    list.innerHTML = '<div class="file-item"><div class="fpath">正在扫描…</div></div>';
    renderFileQuickRoots();
    try {
      const qs = new URLSearchParams();
      if (root) qs.set('root', root);
      if (q) qs.set('q', q);
      if (isCodexAppHost()) qs.set('host', 'codex-app');
      const res = await api(`/api/files?${qs.toString()}`);
      if (myLoadSeq !== fileListLoadSeq) return;
      const nextRoots = Array.isArray(res.availableRoots)
        ? res.availableRoots
        : (!root && Array.isArray(res.roots) ? res.roots : null);
      if (nextRoots) {
        const seen = new Set();
        const deduped = [];
        for (const r of nextRoots) {
          const s = typeof r === 'string' ? r.trim() : '';
          if (!s) continue;
          const k = normRootKey(s);
          if (!k || seen.has(k)) continue;
          seen.add(k);
          deduped.push(s);
        }
        knownScanRoots = deduped;
      }
      renderFileQuickRoots();
      cachedFileList = res.files || [];
      renderFileListItems();
    } catch (err) {
      if (myLoadSeq !== fileListLoadSeq) return;
      list.innerHTML = '';
      const item = document.createElement('div');
      item.className = 'file-item';
      const fp = document.createElement('div');
      fp.className = 'fpath';
      fp.textContent = `扫描失败: ${err && err.message ? err.message : err}`;
      item.appendChild(fp);
      list.appendChild(item);
    }
  }

  function fillSpecForm(spec) {
    if (!spec) return;
    setSelectVal('pBodyCn', spec.body_font_cn || 'SimSun');
    setSelectVal('pBodyEn', spec.body_font_en || 'Times New Roman');
    setSelectVal('pBodySz', spec.body_size_pt ?? 12);
    $('pIndent').value = spec.first_line_indent_chars ?? 2;
    $('pLineType').value = spec.line_spacing_type || 'multiple';
    $('pLineVal').value = spec.line_spacing_val ?? 1.5;
    $('pMarT').value = spec.margin_top_cm ?? 2.54;
    $('pMarB').value = spec.margin_bottom_cm ?? 2.54;
    $('pMarL').value = spec.margin_left_cm ?? 3.17;
    $('pMarR').value = spec.margin_right_cm ?? 3.17;
    if (spec.h1) { setSelectVal('pH1Fn', spec.h1.font_cn || 'SimHei'); setSelectVal('pH1Sz', spec.h1.size_pt ?? 16); $('pH1Al').value = spec.h1.align || 'center'; }
    if (spec.h2) { setSelectVal('pH2Fn', spec.h2.font_cn || 'SimHei'); setSelectVal('pH2Sz', spec.h2.size_pt ?? 14); $('pH2Al').value = spec.h2.align || 'left'; }
    if (spec.h3) { setSelectVal('pH3Fn', spec.h3.font_cn || 'SimHei'); setSelectVal('pH3Sz', spec.h3.size_pt ?? 12); $('pH3Al').value = spec.h3.align || 'left'; }
    $('pHeader').value = spec.header_text || '';
    $('pThreeLine').checked = spec.three_line_table !== false;
    $('pPageNum').checked = spec.page_number !== false;
  }

  function readSpecForm() {
    const bodyEn = $('pBodyEn').value;
    const name = $('specName').value.trim() || `自定义格式_${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}`;
    return {
      name,
      description: $('specRawText').value.trim().slice(0, 80) || '自定义文字格式要求预设',
      margin_top_cm: Number($('pMarT').value) || 2.54,
      margin_bottom_cm: Number($('pMarB').value) || 2.54,
      margin_left_cm: Number($('pMarL').value) || 3.17,
      margin_right_cm: Number($('pMarR').value) || 3.17,
      body_font_cn: $('pBodyCn').value,
      body_font_en: bodyEn,
      body_size_pt: Number($('pBodySz').value) || 12,
      line_spacing_type: $('pLineType').value,
      line_spacing_val: Number($('pLineVal').value) || 1.5,
      first_line_indent_chars: Number($('pIndent').value) || 0,
      space_before_pt: 0, space_after_pt: 0,
      h1: { font_cn: $('pH1Fn').value, font_en: bodyEn, size_pt: Number($('pH1Sz').value) || 16, bold: true, align: $('pH1Al').value, space_before_pt: 18, space_after_pt: 12 },
      h2: { font_cn: $('pH2Fn').value, font_en: bodyEn, size_pt: Number($('pH2Sz').value) || 14, bold: true, align: $('pH2Al').value, space_before_pt: 12, space_after_pt: 6 },
      h3: { font_cn: $('pH3Fn').value, font_en: bodyEn, size_pt: Number($('pH3Sz').value) || 12, bold: true, align: $('pH3Al').value, space_before_pt: 6, space_after_pt: 4 },
      three_line_table: $('pThreeLine').checked,
      table_size_pt: 10.5,
      page_number: $('pPageNum').checked,
      header_text: $('pHeader').value.trim(),
    };
  }

  function fileToBase64(file) {
    return new Promise((resolveP, rejectP) => {
      const r = new FileReader();
      r.onload = () => resolveP(String(r.result || '').split(',')[1] || '');
      r.onerror = rejectP;
      r.readAsDataURL(file);
    });
  }

  function openFormatModal() {
    closeAgentModelPopover(false);
    closeMoreMenu(false);
    const cur = state.presets.find((p) => p.id === state.presetId);
    if (cur && cur.kind === 'spec') fillSpecForm(cur);
    $('parseNotes').classList.add('hidden');
    $('formatModal').classList.remove('hidden');
  }

  function bindEvents() {
    $('btnModePaper').onclick = () => { if (state.filePath) setMode('paper'); else toast('请先选择一个 .md / .tex / .docx 文件'); };
    $('btnModeEdit').onclick = () => { if (state.filePath) setMode('edit'); else toast('请先选择一个 .md / .tex / .docx 文件'); };
    $('btnModePreview').onclick = async () => {
      if (paperEditor) {
        if (typeof paperEditor.flushActiveCommit === 'function') await paperEditor.flushActiveCommit();
        else if (paperEditor.isEditing()) paperEditor.commitActive(false);
      }
      if (state.docKind === 'docx' && paperEditor && paperEditor.isEditing()) return;
      renderPreview(false);
    };
    $('btnForceRender').onclick = () => renderPreview(true);
    $('btnSave').onclick = () => saveFile().catch((e) => toast(e.message, true));
    if ($('btnReviewQueue')) $('btnReviewQueue').onclick = () => {
      closeAgentModelPopover();
      if (!state.filePath) return toast('请先打开一个论文文档后再使用子代理审阅');
      if (!reviewQueue) return;
      if (state.mode !== 'paper') setMode('paper');
      reviewQueue.jumpToFirstPending();
    };
    if ($('btnTutorial')) $('btnTutorial').onclick = () => { closeAgentModelPopover(false); if (window.PaperPaneOnboarding) window.PaperPaneOnboarding.open(0); };
    if ($('btnPasteOpen')) $('btnPasteOpen').onclick = () => openFromClipboardText();
    if ($('btnHistory')) $('btnHistory').onclick = () => { closeAgentModelPopover(false); if (historyPanel) historyPanel.open(); };
    if ($('fileFilterBar')) {
      $('fileFilterBar').addEventListener('click', (e) => {
        const chip = e.target.closest('.filter-chip');
        if (!chip) return;
        fileFilterExt = chip.dataset.ext || 'all';
        $('fileFilterBar').querySelectorAll('.filter-chip').forEach((c) => c.classList.toggle('active', c === chip));
        renderFileListItems();
      });
    }
    if ($('chkDocxLockSpec')) $('chkDocxLockSpec').onchange = () => {
      state.docxLockSpec = Boolean($('chkDocxLockSpec').checked);
      syncWordToggleStates();
    };
    if ($('btnDocxApplySpec')) $('btnDocxApplySpec').onclick = () => applyCurrentSpecToDocx();
    if ($('btnFormatCheck')) $('btnFormatCheck').onclick = () => {
      closeMoreMenu();
      if (!state.filePath) return toast('请先打开论文文档后再体检');
      if (formatChecker) formatChecker.open();
    };
    if ($('btnDocxExtractSpec')) $('btnDocxExtractSpec').onclick = () => { closeMoreMenu(); extractCurrentDocxSpec(); };
    $('btnExportDocx').onclick = () => { closeMoreMenu(); doExport(false); };
    if ($('btnExportTex')) $('btnExportTex').onclick = () => { closeMoreMenu(); doExportTex(); };
    $('btnOpenWord').onclick = () => { closeMoreMenu(); doExport(true); };
    if ($('btnMoreMenu')) {
      $('btnMoreMenu').onclick = (e) => {
        e.stopPropagation();
        const pop = $('moreMenuPopover');
        if (!pop) return;
        const willOpen = pop.classList.contains('hidden');
        if (willOpen) {
          closeAgentModelPopover();
          if (outlineRail) outlineRail.closeAll();
          if (reviewQueue) reviewQueue.close();
        }
        pop.classList.toggle('hidden', !willOpen);
        $('btnMoreMenu').classList.toggle('is-checked', willOpen);
        $('btnMoreMenu').setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      };
      document.addEventListener('pointerdown', (e) => {
        const pop = $('moreMenuPopover');
        const btn = $('btnMoreMenu');
        if (!pop || pop.classList.contains('hidden')) return;
        if (pop.contains(e.target) || (btn && btn.contains(e.target))) return;
        closeMoreMenu();
      }, true);
    }

    if ($('btnAgentModel')) {
      $('btnAgentModel').onclick = (e) => {
        e.stopPropagation();
        const pop = $('agentModelPopover');
        if (!pop) return;
        const willOpen = pop.classList.contains('hidden');
        if (willOpen) {
          closeMoreMenu();
          if (outlineRail) outlineRail.closeAll();
          if (reviewQueue) reviewQueue.close();
          pop.classList.remove('hidden');
          $('btnAgentModel').classList.add('is-open');
          $('btnAgentModel').setAttribute('aria-expanded', 'true');
          positionAgentModelPopover();
          scrollSelectedAgentModelIntoView();
          loadAgentModels({ refresh: true, silent: true }).then(() => {
            if (!pop.classList.contains('hidden')) scrollSelectedAgentModelIntoView();
          }).catch(() => {});
        } else {
          closeAgentModelPopover();
        }
      };
      document.addEventListener('pointerdown', (e) => {
        const pop = $('agentModelPopover');
        const btn = $('btnAgentModel');
        if (!pop || pop.classList.contains('hidden')) return;
        if (pop.contains(e.target) || (btn && btn.contains(e.target))) return;
        closeAgentModelPopover();
      }, true);
      window.addEventListener('resize', () => positionAgentModelPopover());
    }
    if ($('btnRefreshAgentModels')) {
      $('btnRefreshAgentModels').onclick = (e) => {
        e.stopPropagation();
        loadAgentModels({ refresh: true, silent: false }).catch(() => {});
      };
    }
    if ($('btnAddCustomModel')) {
      $('btnAddCustomModel').onclick = () => {
        const inp = $('customModelInput');
        addCustomAgentModel(inp ? inp.value : '');
      };
    }
    if ($('customModelInput')) {
      $('customModelInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addCustomAgentModel(e.target.value);
        }
      });
    }

    const openPathInputValue = async (rawVal) => {
      const cleaned = String(rawVal ?? $('filePathInput').value ?? '')
        .trim()
        .replace(/^["'`]+|["'`]+$/g, '')
        .trim();
      if (!cleaned) return;
      $('filePathInput').value = cleaned;
      const needsResolve = /^file:\/\//i.test(cleaned)
        || !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(cleaned)
        || /(?::\d+(?::\d+)?|#L\d+.*)$/i.test(cleaned);
      if (needsResolve) {
        const handled = await tryOpenPastedCandidates(cleaned, null);
        if (handled) return;
      }
      await openFile(cleaned, false);
    };

    $('btnTogglePathEdit').onclick = () => {
      $('pathInputBar').classList.toggle('hidden');
      if (!$('pathInputBar').classList.contains('hidden')) $('filePathInput').focus();
    };
    if ($('btnCloseFile')) $('btnCloseFile').onclick = () => closeCurrentFile().catch((e) => toast(e.message, true));
    $('btnClosePathBar').onclick = () => $('pathInputBar').classList.add('hidden');
    $('btnOpenPath').onclick = () => openPathInputValue($('filePathInput').value).catch((e) => toast(e.message, true));
    $('filePathInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') openPathInputValue($('filePathInput').value).catch((err) => toast(err.message, true));
    });
    $('filePathInput').addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const inp = $('filePathInput');
      const file = cd.files && cd.files[0] ? cd.files[0] : null;
      const rawTxt = cd.getData('text/uri-list') || cd.getData('text/plain') || '';
      const cleanedTxt = String(rawTxt || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
      const isSupportedFile = Boolean(file && /\.(?:md|markdown|tex|docx)$/i.test(file.name || ''));
      const curVal = inp ? inp.value : '';
      const isAbsOrUri = /^(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/|~\/)/i.test(cleanedTxt);
      const isFullReplace = !curVal || (inp.selectionStart === 0 && inp.selectionEnd === curVal.length);
      if (!isSupportedFile && !(looksLikeDocPathClipboard(rawTxt) && (isAbsOrUri || isFullReplace))) return;
      e.preventDefault();
      if (cleanedTxt && inp) inp.value = cleanedTxt;
      tryOpenPastedCandidates(cleanedTxt, file);
    });

    $('btnPickFile').onclick = () => { closeAgentModelPopover(false); $('fileModal').classList.remove('hidden'); loadFileList(); };
    $('btnWelcomePick').onclick = () => { closeAgentModelPopover(false); $('fileModal').classList.remove('hidden'); loadFileList(); };
    if ($('btnWelcomePaste')) $('btnWelcomePaste').onclick = () => openFromClipboardText();
    $('btnWelcomeImport').onclick = openFormatModal;
    $('btnImportFormat').onclick = openFormatModal;
    $('btnScanFiles').onclick = () => loadFileList();
    if ($('scanRootInput')) $('scanRootInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadFileList(); });
    $('fileSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadFileList(); });
    if ($('btnNativeFilePick')) {
      $('btnNativeFilePick').onclick = () => {
        const inp = $('nativeFilePickerInput');
        if (inp) inp.click();
      };
    }
    if ($('nativeFilePickerInput')) {
      $('nativeFilePickerInput').addEventListener('change', async (e) => {
        const inp = e.target;
        const file = inp && inp.files && inp.files[0] ? inp.files[0] : null;
        if (!file) return;
        try {
          await openLocalFileObject(file, file.path ? [file.path] : []);
        } catch (err) {
          toast(`无法打开所选文件: ${err.message}`, true);
        } finally {
          inp.value = '';
        }
      });
    }

    $('mdEditor').addEventListener('input', () => { transientAutoSaveRetries = 0; state.dirty = true; updateMeta(); scheduleAutoSave(1000); });
    $('mdEditor').addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const el = e.target;
        const s = el.selectionStart;
        el.value = el.value.slice(0, s) + '  ' + el.value.slice(el.selectionEnd);
        el.selectionStart = el.selectionEnd = s + 2;
        transientAutoSaveRetries = 0;
        state.dirty = true;
        updateMeta();
        scheduleAutoSave(1000);
      }
    });

    if ($('paperCanvas')) {
      let scrollContextTimer = null;
      let lastScrollContextCheckAt = 0;
      const checkViewportContextOnScroll = () => {
        scrollContextTimer = null;
        lastScrollContextCheckAt = Date.now();
        if (!state.filePath || state.mode !== 'paper') return;
        if (!paperEditor || typeof paperEditor.getViewportBlockContext !== 'function') return;
        const vb = paperEditor.getViewportBlockContext();
        const nextIdx = vb ? vb.idx : -1;
        if (nextIdx !== lastViewportBlockIdx) {
          lastViewportBlockIdx = nextIdx;
          scheduleContextSync(180);
        }
      };
      $('paperCanvas').addEventListener('scroll', () => {
        if (state.filePath && state.mode === 'paper') {
          schedulePersistedScrollSave(250);
          if (!scrollContextTimer) {
            const elapsed = Date.now() - lastScrollContextCheckAt;
            const wait = elapsed >= 800 ? 800 : Math.max(80, 800 - elapsed);
            scrollContextTimer = setTimeout(checkViewportContextOnScroll, wait);
          }
        }
      }, { passive: true });
    }

    window.addEventListener('blur', () => {
      if (state.dirty && !activeSavePromise) saveFile({ silent: true, keepEditing: true }).catch(() => emergencyFlush());
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.dirty && !activeSavePromise) {
        saveFile({ silent: true, keepEditing: true }).catch(() => emergencyFlush());
      }
    });
    window.addEventListener('pagehide', () => {
      stopRestartProbe();
      clearTimeout(pendingReloadFlushTimer);
      pendingReloadFlushTimer = null;
      if (!reloadScheduled) savePersistedScroll();
      emergencyFlush();
    });
    window.addEventListener('beforeunload', () => {
      stopRestartProbe();
      clearTimeout(pendingReloadFlushTimer);
      pendingReloadFlushTimer = null;
      if (activeEventSource) {
        try { activeEventSource.close(); } catch {}
        activeEventSource = null;
      }
      if (!reloadScheduled) savePersistedScroll();
      emergencyFlush();
    });

    const scheduleFlushOnEditExit = () => {
      if (pendingPluginReload && !reloadScheduled) {
        scheduleFlushPendingPluginReload(80);
      }
    };
    document.addEventListener('focusout', scheduleFlushOnEditExit, true);
    document.addEventListener('click', scheduleFlushOnEditExit, true);
    document.addEventListener('keydown', (e) => {
      if (pendingPluginReload && !reloadScheduled && (e.key === 'Escape' || e.key === 'Enter')) {
        scheduleFlushPendingPluginReload(80);
      }
    }, true);

    document.addEventListener('keydown', (e) => {
      const inEditable = Boolean(e.target && e.target.closest && e.target.closest('input, textarea, [contenteditable="true"]'));
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveFile().then((ok) => { if (ok && state.autoRefresh && state.mode === 'preview') renderPreview(false); });
      } else if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') || e.key === 'F5') {
        savePersistedScroll();
        if (isCodexNativeRpc()) {
          e.preventDefault();
          if (e.repeat) return;
          (async () => {
            try {
              const startPath = state.filePath;
              const startSeq = fileSessionSeq;
              if (!startPath) {
                if (state.dirty) {
                  toast('当前临时文档未绑定磁盘路径，无法从磁盘重新加载');
                } else {
                  await loadRecentFiles().catch(() => {});
                  toast('已刷新最近文件列表');
                }
                return;
              }
              if (state.docKind === 'docx') {
                const startDocxFailSeq = docxPatchFailSeq;
                let docxSaveFailed = false;
                if (paperEditor && paperEditor.isEditing()) {
                  if (typeof paperEditor.flushActiveCommit === 'function') await paperEditor.flushActiveCommit();
                  else paperEditor.commitActive(false);
                }
                await docxPatchChain.catch(() => { docxSaveFailed = true; });
                if ((paperEditor && paperEditor.isEditing()) || docxSaveFailed || docxPatchFailSeq !== startDocxFailSeq) return;
              } else if (state.dirty || activeSavePromise || (paperEditor && paperEditor.isEditing())) {
                const savedOk = await saveFile({ silent: true, keepEditing: false }).catch((err) => {
                  toast(`保存失败，已取消刷新: ${err && err.message ? err.message : err}`, true, { bypassRestartMask: true });
                  return false;
                });
                if (!savedOk) return;
              }
              if (fileSessionSeq !== startSeq || !isSameFilePath(state.filePath, startPath)) return;
              savePersistedScroll();
              await openFile(startPath, false, { restoreSavedScroll: true });
              if (isSameFilePath(startPath, state.filePath)) toast('已刷新当前文档');
            } catch (err) {
              toast(`刷新失败: ${err && err.message ? err.message : String(err)}`, true);
            }
          })();
          return;
        }
        if ((state.dirty || activeSavePromise) && state.filePath) {
          e.preventDefault();
          saveFile({ silent: true, keepEditing: true }).finally(() => {
            savePersistedScroll();
            location.reload();
          });
        }
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        const goPreview = async () => {
          if (paperEditor) {
            if (typeof paperEditor.flushActiveCommit === 'function') await paperEditor.flushActiveCommit();
            else if (paperEditor.isEditing()) paperEditor.commitActive(false);
          }
          if (state.docKind === 'docx' && paperEditor && paperEditor.isEditing()) return;
          renderPreview(false);
        };
        goPreview();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && state.mode !== 'paper') {
        e.preventDefault();
        renderPreview(false);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !inEditable && state.mode === 'paper' && paperEditor && !paperEditor.isEditing()) {
        if (paperEditor.undo()) { e.preventDefault(); toast('已撤销上一次段落修改'); }
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o') {
        closeAgentModelPopover(false);
        closeMoreMenu(false);
      } else if (e.key === 'Escape') {
        $('fileModal').classList.add('hidden');
        $('formatModal').classList.add('hidden');
        if (historyPanel) historyPanel.close();
        if (formatChecker) formatChecker.close();
        if (reviewQueue) reviewQueue.close();
        if (outlineRail) outlineRail.closeAll();
        closeMoreMenu(true);
        closeAgentModelPopover(true);
        if (paperEditor && paperEditor.closeTagEditors) paperEditor.closeTagEditors();
      }
    });

    $('presetSelect').onchange = async () => {
      state.presetId = $('presetSelect').value;
      renderPresetOptions();
      if (paperEditor) paperEditor.applyPreset(getActivePreset());
      await api('/api/state', { method: 'POST', body: { lastPresetId: state.presetId } }).catch(() => {});
      if (state.mode === 'preview' && state.filePath) renderPreview(false);
    };

    $('chkAutoRefresh').onchange = () => {
      state.autoRefresh = $('chkAutoRefresh').checked;
      syncWordToggleStates();
      api('/api/state', { method: 'POST', body: { autoRefresh: state.autoRefresh } }).catch(() => {});
    };

    $('btnZoomFit').onclick = () => { state.zoomMode = 'fit'; applyZoom(true); };
    $('btnZoomOut').onclick = () => { state.zoomMode = 'pct'; state.zoomPct = Math.max(50, state.zoomPct - 15); applyZoom(true); };
    $('btnZoomIn').onclick = () => { state.zoomMode = 'pct'; state.zoomPct = Math.min(200, state.zoomPct + 15); applyZoom(true); };

    document.querySelectorAll('[data-close]').forEach((b) => {
      b.onclick = () => $(b.dataset.close).classList.add('hidden');
    });
    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); });
    });

    const switchFormatTab = (mode) => {
      $('tabSpecMode').classList.toggle('active', mode === 'spec');
      $('tabDocxMode').classList.toggle('active', mode === 'docx');
      if ($('tabLatexMode')) $('tabLatexMode').classList.toggle('active', mode === 'latex');
      $('panelSpecMode').classList.toggle('hidden', mode !== 'spec');
      $('panelDocxMode').classList.toggle('hidden', mode !== 'docx');
      if ($('panelLatexMode')) $('panelLatexMode').classList.toggle('hidden', mode !== 'latex');
    };
    $('tabSpecMode').onclick = () => switchFormatTab('spec');
    $('tabDocxMode').onclick = () => switchFormatTab('docx');
    if ($('tabLatexMode')) $('tabLatexMode').onclick = () => switchFormatTab('latex');

    $('btnFillSample').onclick = () => {
      $('specName').value = '工科硕士论文规范（示例）';
      $('specRawText').value = '页边距：上下2.54cm，左右3.17cm\n正文：小四宋体，英文Times New Roman，固定值20磅，首行缩进2字符\n一级标题：三号黑体加粗居中，段前18磅段后12磅\n二级标题：四号黑体加粗左对齐；三级标题：小四黑体加粗\n表格采用三线表，五号宋体，显示页码';
      $('btnParseSpec').click();
    };

    $('specTextFile').onchange = async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      $('specRawText').value = await f.text();
      if (!$('specName').value.trim()) $('specName').value = f.name.replace(/\.[^.]+$/, '');
      $('btnParseSpec').click();
    };

    $('btnParseSpec').onclick = async () => {
      try {
        const res = await api('/api/presets/parse', { method: 'POST', body: { text: $('specRawText').value } });
        fillSpecForm(res.spec);
        $('parseNotes').textContent = '已识别：' + (res.matched_notes || []).join(' ｜ ');
        $('parseNotes').classList.remove('hidden');
      } catch (err) { toast(`识别失败: ${err.message}`, true); }
    };

    $('btnSaveSpecPreset').onclick = async () => {
      try {
        toast('正在生成 Word 格式模板…');
        const res = await api('/api/presets/save-spec', { method: 'POST', body: { spec: readSpecForm() } });
        state.presets = res.presets;
        state.presetId = res.preset.id;
        renderPresetOptions();
        $('formatModal').classList.add('hidden');
        toast(`已保存格式预设「${res.preset.name}」`);
        if (state.filePath && state.mode === 'preview') renderPreview(false);
      } catch (err) { toast(`保存失败: ${err.message}`, true); }
    };

    $('btnSaveDocxPreset').onclick = async () => {
      try {
        const file = $('docxFileUpload').files && $('docxFileUpload').files[0];
        const sourcePath = $('docxPathInput').value.trim();
        const name = $('docxPresetName').value.trim() || (file ? file.name.replace(/\.docx$/i, '') : '');
        const base64Data = file ? await fileToBase64(file) : '';
        const res = await api('/api/presets/import-docx', {
          method: 'POST',
          body: { name, description: $('docxPresetDesc').value.trim(), sourcePath, base64Data },
        });
        state.presets = res.presets;
        state.presetId = res.preset.id;
        renderPresetOptions();
        if (paperEditor) paperEditor.applyPreset(getActivePreset());
        $('formatModal').classList.add('hidden');
        const notes = res.preset && Array.isArray(res.preset.matched_notes) && res.preset.matched_notes.length
          ? `（已提取：${res.preset.matched_notes.slice(0, 2).join(' · ')}）` : '';
        toast(`已导入 Word 模板「${res.preset.name}」${notes}`);
        if (state.filePath && state.mode === 'preview') renderPreview(false);
      } catch (err) { toast(`导入失败: ${err.message}`, true); }
    };

    if ($('btnSaveLatexPreset')) {
      $('btnSaveLatexPreset').onclick = async () => {
        try {
          const file = $('latexFileUpload').files && $('latexFileUpload').files[0];
          const sourcePath = $('latexPathInput').value.trim();
          const name = $('latexPresetName').value.trim() || (file ? file.name.replace(/\.[^.]+$/, '') : '');
          const base64Data = file ? await fileToBase64(file) : '';
          const res = await api('/api/presets/import-latex', {
            method: 'POST',
            body: {
              name,
              description: $('latexPresetDesc').value.trim(),
              sourcePath,
              fileName: file ? file.name : '',
              base64Data,
            },
          });
          state.presets = res.presets;
          state.presetId = res.preset.id;
          renderPresetOptions();
          if (paperEditor) paperEditor.applyPreset(getActivePreset());
          $('formatModal').classList.add('hidden');
          const notes = res.preset && Array.isArray(res.preset.matched_notes) && res.preset.matched_notes.length
            ? `（${res.preset.matched_notes.slice(0, 2).join(' · ')}）` : '';
          toast(`已导入 LaTeX 期刊模板「${res.preset.name}」${notes}`);
        } catch (err) { toast(`导入 LaTeX 模板失败: ${err.message}`, true); }
      };
    }

    let presetDelArmed = false;
    let presetDelTimer = null;
    $('btnDeletePreset').onclick = async () => {
      const cur = state.presets.find((p) => p.id === state.presetId);
      if (!cur || cur.builtin) return;
      if (!presetDelArmed) {
        presetDelArmed = true;
        toast(`再次点击删除按钮以确认删除预设「${cur.name}」`);
        clearTimeout(presetDelTimer);
        presetDelTimer = setTimeout(() => { presetDelArmed = false; }, 3200);
        return;
      }
      presetDelArmed = false;
      clearTimeout(presetDelTimer);
      const res = await api('/api/presets/delete', { method: 'POST', body: { id: cur.id } });
      state.presets = res.presets;
      state.presetId = state.presets[0] ? state.presets[0].id : 'cn-thesis';
      renderPresetOptions();
      toast(`已删除预设「${cur.name}」`);
    };
  }

  function extractDropCandidates(dt) {
    const candidates = [];
    const types = Array.from((dt && dt.types) || []);
    for (const t of types) {
      if (t === 'Files') continue;
      try {
        const val = dt.getData(t);
        if (!val) continue;
        if (t === 'text/html') {
          const attrs = val.match(/(?:href|data-uri|data-path|data-href|title)=["']([^"']+)["']/gi) || [];
          for (const a of attrs) {
            const m = a.match(/=["']([^"']+)["']/);
            if (m && m[1]) candidates.push(m[1]);
          }
          const plain = val.replace(/<[^>]+>/g, ' ').trim();
          if (plain) candidates.push(plain);
        } else if (t === 'resourceurls' || t === 'codeeditors' || val.trim().startsWith('[') || val.trim().startsWith('{')) {
          candidates.push(val.trim());
        } else {
          for (const ln of val.split(/\r?\n/)) {
            if (ln.trim()) candidates.push(ln.trim());
          }
        }
      } catch {}
    }
    let file = dt && dt.files && dt.files[0] ? dt.files[0] : null;
    if (!file && dt && dt.items) {
      for (const it of Array.from(dt.items)) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) { file = f; break; }
        }
      }
    }
    if (file && file.path) candidates.unshift(file.path);
    return { candidates, file };
  }

  async function handleFormatZoneDrop(file, candidates) {
    let resolvedPath = '';
    if (!file || file.path) {
      try {
        const res = await api('/api/file/resolve', {
          method: 'POST',
          body: { candidates, workspaceRoots: hostWorkspaceRoots, fileName: file ? file.name : '', fileSize: file ? file.size : 0, lastModified: file ? file.lastModified : 0 },
        });
        resolvedPath = res.path || '';
      } catch {}
    }
    const nameRaw = (file && file.name) || (resolvedPath ? baseName(resolvedPath) : '') || (candidates[0] || '');
    const low = String(nameRaw).toLowerCase();
    const baseLabel = baseName(nameRaw).replace(/\.[^.]+$/, '') || '自定义格式';

    if (low.endsWith('.docx')) {
      toast(`正在导入 Word 格式模板「${baseLabel}」并自动提取样式…`);
      const body = file && !file.path
        ? { name: baseLabel, description: '拖入导入的 Word 格式模板', base64Data: await fileToBase64(file) }
        : { name: baseLabel, description: '拖入导入的 Word 格式模板', sourcePath: resolvedPath || (file && file.path) || '' };
      const res = await api('/api/presets/import-docx', { method: 'POST', body });
      state.presets = res.presets;
      state.presetId = res.preset.id;
      renderPresetOptions();
      if (paperEditor) paperEditor.applyPreset(getActivePreset());
      $('formatModal').classList.add('hidden');
      return toast(`已导入 Word 格式模板「${res.preset.name}」`);
    }
    if (/\.(tex|cls|sty|zip)$/i.test(low)) {
      toast(`正在导入 LaTeX 期刊模板「${baseLabel}」…`);
      const body = file && !file.path
        ? { name: baseLabel, description: '拖入导入的 LaTeX 期刊模板', fileName: file.name, base64Data: await fileToBase64(file) }
        : { name: baseLabel, description: '拖入导入的 LaTeX 期刊模板', sourcePath: resolvedPath || (file && file.path) || '' };
      const res = await api('/api/presets/import-latex', { method: 'POST', body });
      state.presets = res.presets;
      state.presetId = res.preset.id;
      renderPresetOptions();
      if (paperEditor) paperEditor.applyPreset(getActivePreset());
      $('formatModal').classList.add('hidden');
      return toast(`已导入 LaTeX 期刊模板「${res.preset.name}」`);
    }
    let specText = '';
    if (file && /\.(txt|md|markdown|json)$/i.test(file.name)) specText = await file.text();
    else if (resolvedPath && /\.(txt|md|markdown|json)$/i.test(resolvedPath)) {
      const fdata = await api(`/api/file?path=${encodeURIComponent(resolvedPath)}`);
      specText = fdata.content || '';
    }
    if (specText) {
      openFormatModal();
      $('tabSpecMode').click();
      $('specName').value = baseLabel;
      $('specRawText').value = specText;
      $('btnParseSpec').click();
      return toast(`已读取「${baseLabel}」格式要求并自动解析，核对后点保存即可`);
    }
    toast('格式区支持 .txt/.md 格式要求、.docx Word 模板或 .tex/.cls/.zip 期刊模板', true);
  }

  async function openLocalFileObject(file, candidates = []) {
    const myLocalSeq = ++localOpenSeq;
    const startFileSeq = fileSessionSeq;
    const isStale = () => myLocalSeq !== localOpenSeq || startFileSeq !== fileSessionSeq;
    const candList = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
    if (file && file.path && !candList.includes(file.path)) candList.unshift(file.path);

    const guardSwitchAway = async (nextResolvedPath = '') => {
      if (nextResolvedPath && state.filePath && isSameFilePath(state.filePath, nextResolvedPath)) return true;
      if (state.docKind === 'docx' && paperEditor && paperEditor.isEditing()) {
        if (typeof paperEditor.flushActiveCommit === 'function') await paperEditor.flushActiveCommit();
        else paperEditor.commitActive(false);
        await docxPatchChain.catch(() => {});
        if (isStale()) return false;
        if (paperEditor.isEditing()) {
          toast('当前 Word 段落仍有未落盘改动，已取消切换', true);
          return false;
        }
      } else if (state.filePath && state.docKind === 'docx') {
        await docxPatchChain.catch(() => {});
        if (isStale()) return false;
      } else if (state.filePath && state.dirty) {
        const savedOk = await saveFile({ silent: true, keepEditing: false }).catch((err) => {
          toast(`保存当前文档失败，已取消切换: ${err && err.message ? err.message : err}`, true);
          return false;
        });
        if (isStale() || !savedOk) return false;
      } else if (!state.filePath && state.dirty) {
        if (!confirmUnboundDiscard()) return false;
      }
      return true;
    };

    let resolvedPath = '';
    try {
      const res = await api('/api/file/resolve', {
        method: 'POST',
        body: {
          candidates: candList,
          workspaceRoots: hostWorkspaceRoots,
          fileName: file ? file.name : '',
          fileSize: file ? file.size : 0,
          lastModified: file ? file.lastModified : 0,
          requireExactStat: Boolean(file && !file.path),
        },
      });
      if (isStale()) return false;
      resolvedPath = (res && res.path) || '';
      if (!resolvedPath) throw new Error('未能匹配到本地磁盘路径');
    } catch (resolveErr) {
      if (isStale()) return false;
      if (file && /\.(md|markdown|tex|txt)$/i.test(file.name)) {
        if ($('fileModal')) $('fileModal').classList.add('hidden');
        if (!(await guardSwitchAway(''))) return false;
        const txt = await file.text();
        if (isStale()) return false;
        clearTimeout(autoSaveTimer);
        ++fileSessionSeq;
        openingFileTarget = '';
        conflictForceArmedUntil = 0;
        unboundDiscardArmedUntil = 0;
        transientAutoSaveRetries = 0;
        lastConflictDiskHash = '';
        state.filePath = '';
        resetReadingScrollState('', true);
        state.docKind = /\.tex$/i.test(file.name) ? 'tex' : 'md';
        state.figureTags = {};
        state.figureTagItems = [];
        state.blockTags = {};
        state.proposals = [];
        activePaperSelection = '';
        activeSelectionBlock = null;
        lastViewportBlockIdx = -1;
        lastEditingBlockIdx = -1;
        applyBookmarkState(null);
        state.contentHash = '';
        state.assetsStamp = '';
        state.tagsStamp = '';
        state.historyStamp = '';
        state.mtimeMs = 0;
        state.eol = txt.includes('\r\n') ? '\r\n' : '\n';
        state.dirty = true;
        lastSavedContent = '';
        clearBlobUrls();
        $('filePathInput').value = '';
        $('pagesContainer').innerHTML = '';
        $('floatingBar').classList.add('hidden');
        $('pathInputBar').classList.add('hidden');
        if (historyPanel) { historyPanel.close(); historyPanel.updateBadge(0); }
        if (formatChecker) formatChecker.close();
        if (reviewQueue) reviewQueue.clear();
        if (outlineRail) outlineRail.clear();
        closeMoreMenu();
        closeAgentModelPopover();
        syncDocxUiBar();
        $('fileNameLabel').textContent = `${file.name} (未绑定路径)`;
        $('fileNameLabel').title = '';
        $('mdEditor').value = txt;
        if (paperEditor) paperEditor.syncFromSource(txt, { nextPath: `__unbound__:${fileSessionSeq}:${file.name}`, preset: getActivePreset() });
        setMode('paper');
        updateMeta();
        syncHostTitle(file.name);
        emitCodexContextUpdate('');
        toast(`已以临时模式打开「${file.name}」（未匹配到磁盘原路径；如需原位保存，请先通过「选择文件」或粘贴绝对路径打开原文件）`);
        return true;
      }
      if (file && /\.docx$/i.test(file.name)) {
        if ($('fileModal')) $('fileModal').classList.add('hidden');
        $('pathInputBar').classList.remove('hidden');
        $('filePathInput').focus();
        const detail = resolveErr && typeof resolveErr.message === 'string' ? resolveErr.message.trim() : '';
        const msg = detail && !/^请求失败 \(\d+\)$/.test(detail) && !/^HTTP \d+$/.test(detail)
          ? detail
          : `未在已扫描目录找到「${file.name}」：请点「选择文件」扫描该目录一次，或在此粘贴其绝对路径打开`;
        toast(msg, true);
        return false;
      }
      throw resolveErr;
    }

    if ($('fileModal')) $('fileModal').classList.add('hidden');
    if (!(await guardSwitchAway(resolvedPath))) return false;
    await openFile(resolvedPath, false, { skipUnboundConfirm: true });
    if (isSameFilePath(state.filePath, resolvedPath) && state.mode === 'edit' && $('mdEditor')) $('mdEditor').focus();
    return true;
  }

  function bindDragAndDrop() {
    let draggingInsideEditor = false;
    let lastHoverZone = 'edit';
    let hideTimer = null;
    const overlay = $('dropOverlay');
    const zoneEdit = $('dropZoneEdit');
    const zoneFormat = $('dropZoneFormat');

    function setZoneHighlight(zone) {
      if (zone) lastHoverZone = zone;
      if (zoneEdit) zoneEdit.classList.toggle('is-over', zone === 'edit');
      if (zoneFormat) zoneFormat.classList.toggle('is-over', zone === 'format');
    }
    function showOverlayFor(clientX, clientY) {
      clearTimeout(hideTimer);
      if (overlay && overlay.classList.contains('hidden')) overlay.classList.remove('hidden');
      const formatOpen = Boolean($('formatModal') && !$('formatModal').classList.contains('hidden'));
      const z = (clientX || clientY) ? zoneAtPoint(clientX, clientY) : (formatOpen ? 'format' : 'edit');
      setZoneHighlight(z);
    }
    function hideOverlay() {
      clearTimeout(hideTimer);
      lastHoverZone = 'edit';
      setZoneHighlight('');
      if (overlay) overlay.classList.add('hidden');
    }
    function scheduleHideOverlay(ms = 180) {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hideOverlay, ms);
    }
    function zoneAtPoint(clientX, clientY) {
      if (!clientX && !clientY) return lastHoverZone || 'edit';
      if (zoneFormat && overlay && !overlay.classList.contains('hidden')) {
        const r = zoneFormat.getBoundingClientRect();
        if (r.height > 0 && clientY >= r.top && clientY <= r.bottom && clientX >= r.left && clientX <= r.right) return 'format';
        if (r.height > 0) return 'edit';
      }
      return lastHoverZone || 'edit';
    }

    document.addEventListener('dragstart', () => {
      draggingInsideEditor = true;
      hideOverlay();
    }, true);
    document.addEventListener('dragend', () => { draggingInsideEditor = false; hideOverlay(); }, true);
    document.addEventListener('pointerdown', () => { draggingInsideEditor = false; }, true);
    window.addEventListener('blur', hideOverlay);

    window.addEventListener('dragenter', (e) => {
      if (draggingInsideEditor) return;
      e.preventDefault();
      showOverlayFor(e.clientX, e.clientY);
    }, true);

    window.addEventListener('dragover', (e) => {
      if (draggingInsideEditor) return;
      e.preventDefault();
      if (e.dataTransfer) {
        const ea = String(e.dataTransfer.effectAllowed || '').toLowerCase();
        e.dataTransfer.dropEffect = ea === 'link' ? 'link' : (ea === 'move' ? 'move' : 'copy');
      }
      showOverlayFor(e.clientX, e.clientY);
    }, true);

    window.addEventListener('dragleave', (e) => {
      if (draggingInsideEditor) return;
      if (e.relatedTarget && overlay && overlay.contains(e.relatedTarget)) return;
      if (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
        scheduleHideOverlay(80);
      } else {
        scheduleHideOverlay(220);
      }
    }, true);

    let dropBusy = false;
    window.addEventListener('drop', async (e) => {
      if (draggingInsideEditor) return;
      e.preventDefault();
      e.stopPropagation();
      const targetZone = zoneAtPoint(e.clientX, e.clientY);
      hideOverlay();

      const dt = e.dataTransfer;
      if (!dt) return;
      const { candidates, file } = extractDropCandidates(dt);
      if (!file && !candidates.length) {
        toast('未在拖入内容中检测到文件或路径链接（若是外部窗口拖入被系统拦截，可点左上角「选择文件」或粘贴路径打开）', true);
        return;
      }

      if (targetZone === 'format') {
        if (dropBusy) return;
        dropBusy = true;
        try {
          await handleFormatZoneDrop(file, candidates);
        } catch (err) {
          toast(`无法打开拖入内容: ${err.message}`, true);
        } finally {
          dropBusy = false;
        }
        return;
      }

      try {
        await openLocalFileObject(file, candidates);
      } catch (err) {
        toast(`无法打开拖入内容: ${err.message}`, true);
      }
    }, true);
  }

  async function loadFigureTagsForFile(mdPath, expectedSeq = fileSessionSeq) {
    if (!mdPath || !paperEditor) return;
    const res = await api(`/api/figure-tags?file=${encodeURIComponent(mdPath)}`);
    if (expectedSeq !== fileSessionSeq || !isSameFilePath(mdPath, state.filePath)) return;
    state.figureTags = res.byRel || {};
    state.figureTagItems = Array.isArray(res.items) ? res.items : [];
    paperEditor.setFigureTags(state.figureTags);
    if (reviewQueue && reviewQueue.setTags) reviewQueue.setTags(state.figureTagItems, state.blockTags);
    emitCodexContextUpdate();
  }

  async function saveFigureTagItem(payload) {
    const seq = fileSessionSeq;
    try {
      const res = await api('/api/figure-tags', { method: 'POST', body: payload });
      if (seq === fileSessionSeq && isSameFilePath(payload && payload.mdPath, state.filePath)) {
        if (res && res.tagsStamp) state.tagsStamp = res.tagsStamp;
        state.figureTags = res.byRel || {};
        state.figureTagItems = Object.entries(res.allTags || {})
          .map(([key, item]) => ({ key, ...item }))
          .filter((t) => t && isSameFilePath(t.mdPath, state.filePath));
        if (reviewQueue && reviewQueue.setTags) reviewQueue.setTags(state.figureTagItems, state.blockTags);
        emitCodexContextUpdate();
      }
      toast(payload.status === 'none' ? '已清除图片标签' : '已保存图片修改标签（不改 .md）');
      return res.byRel || {};
    } catch (err) {
      toast(`保存标签失败: ${err.message}`, true);
      return null;
    }
  }

  async function loadBlockTagsForFile(mdPath, expectedSeq = fileSessionSeq) {
    if (!mdPath || !paperEditor) return;
    const res = await api(`/api/block-tags?file=${encodeURIComponent(mdPath)}`);
    if (expectedSeq !== fileSessionSeq || !isSameFilePath(mdPath, state.filePath)) return;
    state.blockTags = res.byAnchor || {};
    paperEditor.setBlockTags(state.blockTags);
    if (reviewQueue && reviewQueue.setTags) reviewQueue.setTags(state.figureTagItems, state.blockTags);
    emitCodexContextUpdate();
  }

  async function saveBlockTagItem(payload) {
    const seq = fileSessionSeq;
    try {
      const res = await api('/api/block-tags', { method: 'POST', body: payload });
      if (seq === fileSessionSeq && isSameFilePath(payload && payload.mdPath, state.filePath)) {
        if (res && res.tagsStamp) state.tagsStamp = res.tagsStamp;
        state.blockTags = res.byAnchor || {};
        if (reviewQueue && reviewQueue.setTags) reviewQueue.setTags(state.figureTagItems, state.blockTags);
        emitCodexContextUpdate();
      }
      toast(payload.status === 'none' ? '已清除段落标签' : '已保存段落修改标签（不改 .md）');
      return res.byAnchor || {};
    } catch (err) {
      toast(`保存段落标签失败: ${err.message}`, true);
      return null;
    }
  }

  async function loadProposalsForFile(mdPath, expectedSeq = fileSessionSeq) {
    if (!mdPath) return;
    const res = await api(`/api/proposals?file=${encodeURIComponent(mdPath)}`);
    if (expectedSeq !== fileSessionSeq || !isSameFilePath(mdPath, state.filePath)) return;
    const items = res.items || [];
    state.proposals = items;
    if (paperEditor && paperEditor.setProposals) paperEditor.setProposals(items);
    if (reviewQueue) reviewQueue.setProposals(items);
    emitCodexContextUpdate();
  }

  function jumpToBookmarkInPaper() {
    if (!state.filePath || !state.bookmark) return;
    const switched = state.mode !== 'paper';
    if (switched) setMode('paper');
    const doScroll = () => {
      if (!state.filePath || !state.bookmark || !paperEditor || !paperEditor.scrollToBookmark) return;
      if (!paperEditor.scrollToBookmark()) {
        toast('未在当前视图找到上次书签位置，可能该段已被删除或改写', true);
      }
    };
    if (switched && typeof requestAnimationFrame === 'function') requestAnimationFrame(doScroll);
    else doScroll();
  }

  function applyBookmarkState(bm) {
    state.bookmark = (bm && typeof bm === 'object') ? bm : null;
    if (paperEditor && paperEditor.setBookmark) paperEditor.setBookmark(state.bookmark);
    if (outlineRail && outlineRail.setBookmark) outlineRail.setBookmark(state.bookmark, jumpToBookmarkInPaper);
  }

  async function loadBookmarkForFile(mdPath, expectedSeq = fileSessionSeq) {
    if (!mdPath) return;
    const res = await api(`/api/bookmark?file=${encodeURIComponent(mdPath)}`);
    if (expectedSeq !== fileSessionSeq || !isSameFilePath(mdPath, state.filePath)) return;
    if (res && res.tagsStamp) state.tagsStamp = res.tagsStamp;
    applyBookmarkState(res && res.bookmark ? res.bookmark : null);
  }

  async function saveBookmarkForFile(payload) {
    if (!payload || !payload.mdPath) return null;
    const seq = fileSessionSeq;
    try {
      const res = await api('/api/bookmark', { method: 'POST', body: payload });
      const bm = (res && res.bookmark && typeof res.bookmark === 'object') ? res.bookmark : null;
      if (seq === fileSessionSeq && isSameFilePath(payload.mdPath, state.filePath)) {
        if (res && res.tagsStamp) state.tagsStamp = res.tagsStamp;
        applyBookmarkState(bm);
      }
      toast(payload.note ? '已保存写作进度书签与备忘' : '已标记写作进度书签（下次打开可一键跳回）');
      return bm;
    } catch (err) {
      toast(`保存进度书签失败: ${err.message}`, true);
      return null;
    }
  }

  async function clearBookmarkForFile(mdPath) {
    const target = String(mdPath || state.filePath || '').trim();
    if (!target) return false;
    const seq = fileSessionSeq;
    try {
      const res = await api('/api/bookmark', { method: 'POST', body: { mdPath: target, clear: true } });
      if (seq === fileSessionSeq && isSameFilePath(target, state.filePath)) {
        if (res && res.tagsStamp) state.tagsStamp = res.tagsStamp;
        applyBookmarkState(null);
      }
      toast('已取消写作进度书签');
      return true;
    } catch (err) {
      toast(`取消进度书签失败: ${err.message}`, true);
      return false;
    }
  }

  let proposalBusy = 0;
  let proposalChain = Promise.resolve();

  function applyAcceptedDocumentResult(docRes, refreshedImage = false) {
    if (docRes && docRes.tagsStamp) state.tagsStamp = docRes.tagsStamp;
    if (docRes && docRes.content !== undefined) {
      state.mtimeMs = docRes.mtimeMs || state.mtimeMs;
      state.contentHash = docRes.contentHash || state.contentHash;
      state.assetsStamp = docRes.assetsStamp || state.assetsStamp;
      if (docRes.historyStamp) state.historyStamp = docRes.historyStamp;
      state.eol = String(docRes.content || '').includes('\r\n') ? '\r\n' : '\n';
      lastSavedContent = docRes.content || '';
      state.dirty = false;
      clearShadowDraft();
      $('mdEditor').value = docRes.content || '';
      if (historyPanel && docRes.historyCount !== undefined) historyPanel.updateBadge(docRes.historyCount);
      if (paperEditor) {
        if (docRes.docx) paperEditor.syncFromDocx(docRes.docx, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
        else paperEditor.syncFromSource(docRes.content, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
      }
      if (outlineRail) outlineRail.refresh();
      updateMeta();
    }
    if ((refreshedImage || (docRes && docRes.refreshedImage)) && paperEditor) {
      paperEditor.refreshImages();
    }
  }

  function runSerializedProposalOp(fn) {
    const job = proposalChain.then(async () => {
      proposalBusy++;
      try { return await fn(); } finally {
        proposalBusy = Math.max(0, proposalBusy - 1);
        if (proposalBusy === 0 && pendingPluginReload) scheduleFlushPendingPluginReload(0);
      }
    });
    proposalChain = job.catch(() => {});
    return job;
  }

  async function acceptProposal(prop, overrideText) {
    if (!prop || !prop.id) return;
    const hasOverride = typeof overrideText === 'string';
    return runSerializedProposalOp(async () => {
      const targetPath = state.filePath;
      const mySeq = fileSessionSeq;
      if (!targetPath) return;
      try {
        if (state.dirty && state.docKind !== 'docx') {
          const savedOk = await saveFile({ silent: true, keepEditing: false });
          if (!savedOk) {
            toast('当前文档存在未解决的保存冲突，请先处理冲突后再采纳提案', true);
            return;
          }
        }
        if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
        const payload = hasOverride ? { id: prop.id, overrideText } : { id: prop.id };
        const res = await api('/api/proposals/accept', { method: 'POST', body: payload });
        if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
        applyAcceptedDocumentResult(res, Boolean(res && res.refreshedImage));
        await Promise.all([
          loadFigureTagsForFile(targetPath, mySeq).catch(() => {}),
          loadBlockTagsForFile(targetPath, mySeq).catch(() => {}),
          loadProposalsForFile(targetPath, mySeq).catch(() => {}),
        ]);
        toast(`已采纳${hasOverride ? '微调版' : ''}提案 ${prop.ticketId || prop.id}（原版已自动备份至历史）`);
      } catch (err) {
        toast(`采纳失败: ${err.message}`, true);
      }
    });
  }

  async function acceptAllProposals() {
    if (!state.filePath) return;
    return runSerializedProposalOp(async () => {
      const targetPath = state.filePath;
      const mySeq = fileSessionSeq;
      try {
        if (state.dirty && state.docKind !== 'docx') {
          const savedOk = await saveFile({ silent: true, keepEditing: false });
          if (!savedOk) {
            toast('当前文档存在未解决的保存冲突，请先处理冲突后再批量采纳', true);
            return;
          }
        }
        if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
        const res = await api('/api/proposals/accept-all', { method: 'POST', body: { path: targetPath } });
        if (mySeq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
        if (res.tagsStamp) state.tagsStamp = res.tagsStamp;
        applyAcceptedDocumentResult(res.latestDoc || res.latest, Boolean(res.refreshedImage));
        await Promise.all([
          loadFigureTagsForFile(targetPath, mySeq).catch(() => {}),
          loadBlockTagsForFile(targetPath, mySeq).catch(() => {}),
          loadProposalsForFile(targetPath, mySeq).catch(() => {}),
        ]);
        const okN = (res.applied || []).length;
        const errN = (res.conflicts || []).length;
        toast(errN ? `已采纳 ${okN} 条，${errN} 条因原文已改跳过（请通过右侧刻度条或上下箭头逐条确认）` : `已全部原子采纳 ${okN} 条提案（原版已自动备份至历史）`, errN > 0);
      } catch (err) {
        toast(`批量采纳失败: ${err.message}`, true);
      }
    });
  }

  function getDispatchMode() {
    try {
      const saved = localStorage.getItem('wp_dispatch_mode');
      if (saved && ['main', 'new_conv', 'comment', 'copy'].includes(saved)) return saved;
    } catch {}
    return 'main';
  }

  function setDispatchMode(m) {
    const valid = ['main', 'new_conv', 'comment', 'copy'].includes(m) ? m : 'main';
    try { localStorage.setItem('wp_dispatch_mode', valid); } catch {}
  }

  let cachedAgyProjectId = '';

  async function resolveAgyProjectId(sc) {
    if (cachedAgyProjectId) return cachedAgyProjectId;
    if (!sc || !sc.agent || typeof sc.agent.getConversationMetadata !== 'function' || !sc.conversationId) {
      return '';
    }
    let timer = null;
    try {
      const meta = await Promise.race([
        Promise.resolve().then(() => sc.agent.getConversationMetadata(sc.conversationId)),
        new Promise((resolveP) => {
          timer = setTimeout(() => resolveP(null), 3000);
        }),
      ]);
      if (meta && typeof meta === 'object') {
        const ev = meta.response && (meta.response.conversationMetadata || meta.response.conversation_metadata);
        const inner = (ev && ev.metadata) || meta.metadata || meta || {};
        const pid = String(inner.projectId || inner.project_id || (meta.project && meta.project.id) || '').trim();
        if (pid) {
          cachedAgyProjectId = pid;
          return pid;
        }
      }
    } catch {} finally {
      if (timer !== null) clearTimeout(timer);
    }
    return '';
  }

  async function dispatchPromptToAgent(prompt, { title = 'PaperPane 论文修改', selection = '', mode = getDispatchMode(), modelId = state.agentModelId } = {}) {
    const sc = window.sidecar || null;
    const isCodex = isCodexAppHost();
    const canAgyAgent = !isCodex && Boolean(state.agentDispatch && state.agentDispatch.agyAgentApi && sc && sc.agent);
    const canComment = !isCodex && Boolean(sc && sc.ui && typeof sc.ui.addArtifactComment === 'function');
    const isVscode = !isCodex && isVscodeHost();
    const selectedModelId = String(modelId || 'inherit').trim() || 'inherit';
    let fallbackReason = '';

    if (mode !== 'copy' && isCodexAppHost()) {
      const hostModelId = selectedModelId === 'inherit' ? '' : selectedModelId;
      const res = await dispatchViaCodexApp({
        prompt, mode, modelId: hostModelId, title, selection, filePath: state.filePath || '',
      });
      if (res && res.ok) {
        const msgMap = {
          new_conv: '已通知 Codex 开启独立新对话处理修改，完成后将原地弹 Diff 供采纳或打回',
          comment: '已将修改指令填回 Codex 输入框，确认后发送即可触发子代理审阅',
          main: '已直接发给当前 Codex 对话启动子代理修改，完成后将原地弹 Diff 供采纳或打回',
        };
        toast(msgMap[mode] || msgMap.main);
        return { ok: true, channel: 'codex_ui_message', mode, target: res.target, send: res.send };
      }
      fallbackReason = `Codex 直发通道暂不可用: ${formatDispatchError((res && res.error) || '宿主未响应')}`;
    }
    if (mode === 'comment' && canComment) {
      sc.ui.addArtifactComment({
        id: `pp_${Date.now().toString(36)}`,
        uri: state.filePath ? `file:///${state.filePath.replace(/\\/g, '/')}` : 'paperpane://current',
        comment: prompt,
        selection: String(selection || '').slice(0, 240),
        pageTitle: baseName(state.filePath),
      });
      toast('已挂入主对话输入框，点发送即可让主对话派发子代理修改');
      return { ok: true, channel: 'comment' };
    }
    if (mode === 'new_conv' && canAgyAgent && typeof sc.fetch === 'function') {
      try {
        const effectiveModel = (!selectedModelId || selectedModelId === 'inherit' || /^codex:/i.test(selectedModelId))
          ? 'flash'
          : selectedModelId;
        const projectId = await resolveAgyProjectId(sc);
        const reqBody = { message: prompt, title, model: effectiveModel };
        if (projectId) reqBody.projectId = projectId;
        const resp = await sc.fetch('/_sidecar/new-conversation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || `HTTP ${resp.status}`);
        }
        toast(`已自动开启独立子对话修改（模型：${effectiveModel}，不占主对话），完成后将原地弹 Diff 供采纳或拒绝`);
        return { ok: true, channel: 'agy_new_conv', model: effectiveModel };
      } catch (err) {
        fallbackReason = `新开子对话失败: ${formatDispatchError(err)}`;
      }
    }
    if (mode === 'main' && canAgyAgent && typeof sc.agent.sendMessage === 'function') {
      try {
        await sc.agent.sendMessage(prompt);
        toast('已自动发给主对话开启独立子代理修改，完成后将原地弹 Diff 供你选择采纳或拒绝');
        return { ok: true, channel: 'agy_main' };
      } catch (err) {
        if (canComment) {
          sc.ui.addArtifactComment({
            id: `pp_${Date.now().toString(36)}`,
            uri: state.filePath ? `file:///${state.filePath.replace(/\\/g, '/')}` : 'paperpane://current',
            comment: prompt,
            selection: String(selection || '').slice(0, 240),
            pageTitle: baseName(state.filePath),
          });
          toast('主对话直发受限，已自动挂入主对话输入框（点发送即可触发子代理）');
          return { ok: true, channel: 'comment_fallback' };
        }
        fallbackReason = `直发主对话失败: ${formatDispatchError(err)}`;
      }
    }
    if (mode !== 'copy' && isVscode) {
      const hostModelId = selectedModelId === 'inherit' ? '' : selectedModelId;
      postToHostParent({ type: 'mdwp:dispatch-agent', prompt, modelId: hostModelId });
      await copyTextSafe(prompt);
      toast('已向 IDE 对话区转发派单并同步复制剪贴板，改完后原地弹 Diff 供采纳或拒绝');
      return { ok: true, channel: 'vscode', modelId: hostModelId };
    }
    const ok = await copyTextSafe(prompt);
    if (fallbackReason) {
      toast(ok ? `${fallbackReason}（已自动复制指令到剪贴板）` : `${fallbackReason}，且剪贴板复制失败`, true);
    } else {
      toast(ok ? '已复制子代理派单指令，粘贴给主对话即可并发修改并原地弹 Diff' : '复制失败，请检查剪贴板权限', !ok);
    }
    return { ok, channel: 'clipboard' };
  }

  async function dispatchSingleTag(item, extraFeedback = '') {
    if (!item || !state.filePath) return;
    if (!window.ReviewQueue || typeof window.ReviewQueue.buildSingleTicketPrompt !== 'function') {
      toast('审阅模块尚未就绪，请稍后重试', true);
      return;
    }
    if (state.dispatchBusy) {
      toast('正在派发中，请稍候…');
      return;
    }
    const seq = fileSessionSeq;
    const targetPath = item.mdPath || state.filePath;
    state.dispatchBusy = true;
    try {
      const selModel = getSelectedModelInfo();
      const prompt = window.ReviewQueue.buildSingleTicketPrompt(item, {
        proposalCliPath: state.agentDispatch.proposalCliPath || '',
        extraFeedback,
        modelId: selModel.id,
        modelLabel: selModel.label,
        hostKind: isCodexAppHost() ? 'codex-app' : state.hostMode,
      });
      const label = item.targetKind === 'figure' ? `改图: ${item.alt || item.relSrc}` : `改段: ${(item.snippet || '').slice(0, 24)}`;
      const res = await dispatchPromptToAgent(prompt, {
        title: `PaperPane ${label}`,
        selection: item.snippet || item.alt || '',
        modelId: selModel.id,
      });
      if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
      if (!res || !res.ok) return;

      const skipStatuses = new Set(['doing', 'review', 'done']);
      if (item.targetKind === 'figure' && item.relSrc) {
        const curTag = (state.figureTags && state.figureTags[normRelKey(item.relSrc)]) || null;
        const curSt = String((curTag && curTag.status) || item.status || '').toLowerCase();
        if (!skipStatuses.has(curSt)) {
          await api('/api/figure-tags', { method: 'POST', body: { mdPath: targetPath, relSrc: item.relSrc, status: 'doing' } }).catch(() => {});
          if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
          await loadFigureTagsForFile(targetPath, seq).catch(() => {});
        }
      } else if (item.anchor) {
        const curTag = (state.blockTags && state.blockTags[item.anchor]) || null;
        const curSt = String((curTag && curTag.status) || item.status || '').toLowerCase();
        if (!skipStatuses.has(curSt)) {
          await api('/api/block-tags', { method: 'POST', body: { mdPath: targetPath, anchor: item.anchor, status: 'doing' } }).catch(() => {});
          if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
          await loadBlockTagsForFile(targetPath, seq).catch(() => {});
        }
      }
    } finally {
      state.dispatchBusy = false;
    }
  }

  async function dispatchAllPendingTags(allProposals = [], forceCopy = false) {
    if (!state.filePath) return toast('请先打开一个论文文档', true);
    if (!window.ReviewQueue || typeof window.ReviewQueue.buildDispatchPromptText !== 'function') {
      return toast('审阅模块尚未就绪，请稍后重试', true);
    }
    if (state.dispatchBusy) {
      return toast('正在派发中，请稍候…');
    }
    const seq = fileSessionSeq;
    const targetPath = state.filePath;
    state.dispatchBusy = true;
    try {
      const [figs, blks] = await Promise.all([
        api(`/api/figure-tags?file=${encodeURIComponent(targetPath)}`).catch(() => ({ items: [] })),
        api(`/api/block-tags?file=${encodeURIComponent(targetPath)}`).catch(() => ({ items: [] })),
      ]);
      if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
      const isDispatchable = (x) => x && x.status !== 'done' && (x.status === 'todo' || Boolean(String(x.note || '').trim()));
      const openFigs = (figs.items || []).filter(isDispatchable);
      const openBlks = (blks.items || []).filter(isDispatchable);
      const propsSource = (Array.isArray(allProposals) && allProposals.length) ? allProposals : (state.proposals || []);
      const rej = propsSource.filter((x) => x && x.status === 'rejected');
      if (!forceCopy && !openFigs.length && !openBlks.length && !rej.length) {
        return toast('当前文档还没有待改标注，请先点击段落或插图上的「标记待改」');
      }
      const selModel = getSelectedModelInfo();
      const txt = window.ReviewQueue.buildDispatchPromptText(targetPath, openBlks, openFigs, rej, {
        proposalCliPath: state.agentDispatch.proposalCliPath || '',
        modelId: selModel.id,
        modelLabel: selModel.label,
        hostKind: isCodexAppHost() ? 'codex-app' : state.hostMode,
      });
      const res = await dispatchPromptToAgent(txt, {
        title: `PaperPane 批量修改 · ${baseName(targetPath)}`,
        mode: forceCopy ? 'copy' : getDispatchMode(),
        modelId: selModel.id,
      });
      if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
      if (!forceCopy && res && res.ok) {
        const skipStatuses = new Set(['doing', 'review', 'done']);
        const figUpdates = openFigs.filter((f) => !skipStatuses.has(String(f.status || '').toLowerCase()));
        const blkUpdates = openBlks.filter((b) => !skipStatuses.has(String(b.status || '').toLowerCase()));
        if (figUpdates.length || blkUpdates.length) {
          await Promise.all([
            ...figUpdates.map((f) => api('/api/figure-tags', { method: 'POST', body: { mdPath: targetPath, relSrc: f.relSrc, status: 'doing' } }).catch(() => {})),
            ...blkUpdates.map((b) => api('/api/block-tags', { method: 'POST', body: { mdPath: targetPath, anchor: b.anchor, status: 'doing' } }).catch(() => {})),
          ]);
          if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return;
          await Promise.all([
            loadFigureTagsForFile(targetPath, seq).catch(() => {}),
            loadBlockTagsForFile(targetPath, seq).catch(() => {}),
          ]);
        }
      }
    } catch (err) {
      toast(`派发失败: ${err.message}`, true);
    } finally {
      state.dispatchBusy = false;
    }
  }

  async function rejectProposal(prop, feedback, autoRedispatch = false) {
    if (!prop || !prop.id) return;
    const seq = fileSessionSeq;
    const targetPath = state.filePath;
    let redispatchItem = null;
    await runSerializedProposalOp(async () => {
      if (seq !== fileSessionSeq) return;
      try {
        await api('/api/proposals/reject', { method: 'POST', body: { id: prop.id, feedback: feedback || '' } });
        if (seq !== fileSessionSeq || (targetPath && !isSameFilePath(targetPath, state.filePath))) return;
        if (targetPath) {
          await Promise.all([
            loadFigureTagsForFile(targetPath, seq).catch(() => {}),
            loadBlockTagsForFile(targetPath, seq).catch(() => {}),
            loadProposalsForFile(targetPath, seq).catch(() => {}),
          ]);
        }
        if (seq !== fileSessionSeq || (targetPath && !isSameFilePath(targetPath, state.filePath))) return;
        if (autoRedispatch) {
          let origTag = null;
          if (prop.targetKind === 'figure') {
            const relKey = normRelKey(prop.relSrc);
            origTag = (relKey && state.figureTags && state.figureTags[relKey])
              || Object.values(state.figureTags || {}).find((t) => t && (
                (relKey && normRelKey(t.relSrc) === relKey)
                || (prop.targetAbsPath && isSameFilePath(t.absPath, prop.targetAbsPath))
              ))
              || null;
          } else {
            origTag = (prop.anchor && state.blockTags && state.blockTags[prop.anchor])
              || Object.values(state.blockTags || {}).find((t) => t && (
                (prop.anchor && t.anchor === prop.anchor)
                || (prop.key && t.key === prop.key)
              ))
              || null;
          }
          redispatchItem = {
            targetKind: prop.targetKind,
            mdPath: prop.mdPath || targetPath,
            anchor: prop.anchor,
            bodyIndex: prop.bodyIndex,
            relSrc: prop.relSrc,
            absPath: (origTag && origTag.absPath) || prop.targetAbsPath || prop.relSrc,
            alt: (origTag && origTag.alt) || prop.alt || '',
            startLine: (origTag && origTag.startLine) || prop.startLine || 0,
            endLine: (origTag && origTag.endLine) || prop.endLine || 0,
            rawText: prop.baseText || '',
            snippet: (origTag && origTag.snippet) || (prop.baseText || '').slice(0, 80),
            note: (origTag && origTag.note) ? origTag.note : '',
            prevRationale: prop.rationale || '',
            status: (origTag && origTag.status) || '',
          };
        } else {
          toast('已打回提案并记录退回意见，主对话/子代理可直接读取二改');
        }
      } catch (err) {
        toast(`打回失败: ${err.message}`, true);
      }
    });
    if (redispatchItem && seq === fileSessionSeq && (!targetPath || isSameFilePath(targetPath, state.filePath))) {
      await dispatchSingleTag(redispatchItem, feedback || '请按上一版问题重新优化');
    }
  }

  async function dismissProposal(prop) {
    if (!prop || !prop.id) return;
    const seq = fileSessionSeq;
    const targetPath = state.filePath;
    return runSerializedProposalOp(async () => {
      if (seq !== fileSessionSeq) return;
      try {
        await api('/api/proposals/dismiss', { method: 'POST', body: { id: prop.id } });
        if (seq !== fileSessionSeq || (targetPath && !isSameFilePath(targetPath, state.filePath))) return;
        if (targetPath) {
          await Promise.all([
            loadFigureTagsForFile(targetPath, seq).catch(() => {}),
            loadBlockTagsForFile(targetPath, seq).catch(() => {}),
            loadProposalsForFile(targetPath, seq).catch(() => {}),
          ]);
        }
        if (seq !== fileSessionSeq || (targetPath && !isSameFilePath(targetPath, state.filePath))) return;
        toast('已选择不修改，原文档保持不变');
      } catch (err) {
        toast(`操作失败: ${err.message}`, true);
      }
    });
  }

  async function clearStaleProposalsForCurrentFile({ clearAllPending = false, clearOrphanTags = true } = {}) {
    if (!state.filePath) return null;
    const seq = fileSessionSeq;
    const targetPath = state.filePath;
    return runSerializedProposalOp(async () => {
      if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return null;
      try {
        const res = await api('/api/proposals/clear-stale', {
          method: 'POST',
          body: {
            path: targetPath,
            clearAllPending: Boolean(clearAllPending),
            clearOrphanTags: Boolean(clearOrphanTags),
          },
        });
        if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return res;
        if (res && res.tagsStamp) state.tagsStamp = res.tagsStamp;
        await Promise.all([
          loadProposalsForFile(targetPath, seq).catch(() => {}),
          loadBlockTagsForFile(targetPath, seq).catch(() => {}),
          loadFigureTagsForFile(targetPath, seq).catch(() => {}),
        ]);
        if (seq !== fileSessionSeq || !isSameFilePath(targetPath, state.filePath)) return res;
        if (reviewQueue && typeof reviewQueue.refreshStaleState === 'function') {
          reviewQueue.refreshStaleState();
        }
        const countVal = (v) => (Array.isArray(v) ? v.length : (typeof v === 'number' && Number.isFinite(v) ? v : null));
        const clearedCount = countVal(res && res.clearedCount)
          ?? countVal(res && res.clearedProposals)
          ?? countVal(res && res.clearedIds)
          ?? 0;
        let tagCount = countVal(res && res.clearedTagCount)
          ?? countVal(res && res.clearedOrphanTagCount)
          ?? countVal(res && res.clearedTagsCount)
          ?? countVal(res && res.orphanTagCount)
          ?? countVal(res && res.clearedOrphanTags)
          ?? countVal(res && res.clearedTags);
        if (tagCount === null && res && res.clearedOrphanTags && typeof res.clearedOrphanTags === 'object' && !Array.isArray(res.clearedOrphanTags)) {
          const o = res.clearedOrphanTags;
          tagCount = countVal(o.total)
            ?? ((countVal(o.blocks) ?? countVal(o.blockTags) ?? 0) + (countVal(o.figures) ?? countVal(o.figureTags) ?? 0));
        }
        if (tagCount === null) {
          const blkN = countVal(res && res.clearedBlockTagCount) ?? countVal(res && res.clearedBlockTags) ?? 0;
          const figN = countVal(res && res.clearedFigureTagCount) ?? countVal(res && res.clearedFigureTags) ?? 0;
          tagCount = blkN + figN;
        }
        if (clearedCount === 0 && tagCount === 0) {
          toast('当前文档没有失效锚点');
        } else {
          toast(`已清理 ${clearedCount} 条失效提案与 ${tagCount} 个孤儿标签`);
        }
        return res;
      } catch (err) {
        toast(`清理失效锚点失败: ${err.message}`, true);
        return null;
      }
    });
  }

  async function copySingleToMainChat(prop) {
    if (!prop) return;
    const lines = [
      `我想针对提案 \`${prop.id}\`${prop.ticketId ? ` (${prop.ticketId})` : ''} 在主对话里细聊对齐一下：`,
      `- 所属文档：\`${prop.mdPath || state.filePath}\``,
      prop.targetKind === 'figure' ? `- 目标插图：\`${prop.relSrc}\`` : `- 目标段落锚点：\`${prop.anchor}\``,
      prop.rationale ? `- 子代理说明：${prop.rationale}` : '',
      prop.proposedText ? `- 候选新稿：\n\`\`\`\n${prop.proposedText}\n\`\`\`` : '',
      '请先不要直接覆写原文件，帮我结合上述方案讨论并给出下一版 `submit_revision_proposal`。',
    ].filter(Boolean).join('\n');
    if (isCodexAppHost()) {
      await dispatchPromptToAgent(lines, { title: `PaperPane 讨论提案 ${prop.ticketId || prop.id}`, mode: 'comment' });
      return;
    }
    const ok = await copyTextSafe(lines);
    toast(ok ? '已复制该条提案上下文，可直接粘贴到主对话细聊' : '复制失败', !ok);
  }

  async function copyDispatchPrompt(allProposals = []) {
    return dispatchAllPendingTags(allProposals, true);
  }

  async function copyTextSafe(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function resolveClientToken() {
    if (window.__WORD_PREVIEW_TOKEN__) return String(window.__WORD_PREVIEW_TOKEN__);
    const inj = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (inj && typeof inj.token === 'string' && inj.token) return inj.token;
    try {
      const q = new URLSearchParams(window.__ANTIGRAVITY_SIDECAR_SEARCH__ || window.location.search || '');
      return q.get('token') || '';
    } catch { return ''; }
  }

  function connectEventStream() {
    if (isCodexNativeRpc()) return;
    if (typeof EventSource === 'undefined') return;
    const tok = resolveClientToken();
    const qs = tok ? `?token=${encodeURIComponent(tok)}` : '';
    let es = null;
    try {
      if (activeEventSource) {
        try { activeEventSource.close(); } catch {}
        activeEventSource = null;
      }
      es = new EventSource(`/api/events${qs}`);
      activeEventSource = es;
      es.addEventListener('hello', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (!state.bootId && payload.bootId) state.bootId = payload.bootId;
          if (!state.assetVersion && payload.assetVersion) state.assetVersion = payload.assetVersion;
          handleRemoteVersionStamp(payload);
          invalidateContextSyncCache();
          if (state.filePath) scheduleContextSync(200);
        } catch {}
      });
      es.addEventListener('asset-update', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          handleRemoteVersionStamp(payload);
        } catch {}
      });
      es.addEventListener('server-restarting', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (!state.bootId && payload.bootId) state.bootId = payload.bootId;
        } catch {}
        serverRestartingUntil = Date.now() + 15000;
        if (!pendingPluginReload && !reloadScheduled) {
          toast('插件后台正在热更新，稍候自动恢复…');
        }
        startRestartProbe();
      });
      es.addEventListener('open-file', (ev) => {
        if (isCodexAppHost() && codexSurface === 'file') return;
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (payload.path && !isSameFilePath(payload.path, state.filePath)) {
            openFile(payload.path, false).catch((e) => toast(`切换文件失败: ${e.message}`, true));
          }
        } catch {}
      });
      es.addEventListener('figure-tags-updated', (ev) => {
        try {
          const pl = JSON.parse(ev.data || '{}');
          if (pl.tagsStamp) state.tagsStamp = pl.tagsStamp;
          if (!state.filePath || (pl.mdPath && !isSameFilePath(pl.mdPath, state.filePath))) return;
        } catch {}
        if (state.filePath) loadFigureTagsForFile(state.filePath).catch(() => {});
      });
      es.addEventListener('block-tags-updated', (ev) => {
        try {
          const pl = JSON.parse(ev.data || '{}');
          if (pl.tagsStamp) state.tagsStamp = pl.tagsStamp;
          if (!state.filePath || (pl.mdPath && !isSameFilePath(pl.mdPath, state.filePath))) return;
        } catch {}
        if (state.filePath) loadBlockTagsForFile(state.filePath).catch(() => {});
      });
      es.addEventListener('proposals-updated', (ev) => {
        try {
          const pl = JSON.parse(ev.data || '{}');
          if (pl.tagsStamp) state.tagsStamp = pl.tagsStamp;
          if (!state.filePath || (pl.mdPath && !isSameFilePath(pl.mdPath, state.filePath))) return;
        } catch {}
        if (state.filePath) loadProposalsForFile(state.filePath).catch(() => {});
      });
      es.addEventListener('bookmark-updated', (ev) => {
        try {
          const pl = JSON.parse(ev.data || '{}');
          if (pl.tagsStamp) state.tagsStamp = pl.tagsStamp;
          const target = pl.mdPath || pl.path || '';
          if (!state.filePath || (target && !isSameFilePath(target, state.filePath))) return;
        } catch {}
        if (state.filePath) loadBookmarkForFile(state.filePath).catch(() => {});
      });
      es.addEventListener('history-updated', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (!state.filePath || !payload.path || !isSameFilePath(payload.path, state.filePath)) return;
          if (payload.historyStamp) state.historyStamp = payload.historyStamp;
          if (historyPanel && payload.count !== undefined) historyPanel.updateBadge(payload.count);
          if (historyPanel && historyPanel.isOpen && historyPanel.isOpen()) historyPanel.reload().catch(() => {});
        } catch {}
      });
      es.addEventListener('docx-updated', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (!state.filePath || !payload.path || !isSameFilePath(payload.path, state.filePath)) return;
          if (payload.contentHash && payload.contentHash === state.contentHash) return;
          syncExternalChanges();
        } catch {}
      });
    } catch {}
  }

  function looksLikeDocPathClipboard(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed || trimmed.length > 512) return false;
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^["'`]+|["'`]+$/g, '').trim())
      .filter(Boolean);
    if (!lines.length || lines.length > 5) return false;
    const remoteSchemeRe = /^(?:https?|ftp|mailto|data|javascript):/i;
    const fileUriDocRe = /^file:\/\/\/?.+\.(?:md|markdown|tex|docx)(?:[#?].*)?$/i;
    const hasPathIndicatorRe = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~\/|\.\.?[\\/])|[\\/]/;
    const docSuffixRe = /\.(?:md|markdown|tex|docx)(?::\d+(?::\d+)?|[#?].*)?$/i;
    return lines.every((ln) => {
      if (remoteSchemeRe.test(ln)) return false;
      if (/^file:\/\//i.test(ln)) return fileUriDocRe.test(ln);
      if (!hasPathIndicatorRe.test(ln) || !docSuffixRe.test(ln)) return false;
      const pathPart = ln.replace(/(?::\d+(?::\d+)?|[#?].*)$/, '');
      return !/[<>|*?]/.test(pathPart);
    });
  }

  async function tryOpenPastedCandidates(rawText, file = null) {
    const text = String(rawText || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    const looksLikeDoc = Boolean(
      (file && /\.(?:md|markdown|tex|docx)$/i.test(file.name || '')) ||
      looksLikeDocPathClipboard(text)
    );
    if (!looksLikeDoc) return false;
    if (file && !file.path && !text) {
      try {
        await openLocalFileObject(file, []);
      } catch (err) {
        toast(`无法打开粘贴的文件: ${err && err.message ? err.message : err}`, true);
      }
      return true;
    }
    const candidates = [];
    if (file && file.path) candidates.push(file.path);
    if (text) {
      for (const ln of text.split(/\r?\n/)) {
        const clean = ln.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
        if (clean) candidates.push(clean);
      }
    }
    const myLocalSeq = ++localOpenSeq;
    const startFileSeq = fileSessionSeq;
    const isStale = () => myLocalSeq !== localOpenSeq || startFileSeq !== fileSessionSeq;
    try {
      const res = await api('/api/file/resolve', {
        method: 'POST',
        body: {
          candidates,
          workspaceRoots: hostWorkspaceRoots,
          fileName: file ? file.name : '',
          fileSize: file ? file.size : 0,
          lastModified: file ? file.lastModified : 0,
          requireExactStat: Boolean(file && !file.path),
        },
      });
      if (isStale()) return true;
      if (res && res.path) {
        await openFile(res.path, false);
        return true;
      }
    } catch (err) {
      if (isStale()) return true;
      toast(`未找到粘贴的路径对应的文档: ${err.message}`, true);
      return true;
    }
    return false;
  }

  async function openFromClipboardText() {
    let warned = false;
    let clipDenied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const txt = (await navigator.clipboard.readText()) || '';
        if (txt.trim()) {
          const handled = await tryOpenPastedCandidates(txt);
          if (handled) return;
          toast('剪贴板里不是 .md / .tex / .docx 文件路径，已为你展开路径输入框', true);
          warned = true;
        }
      }
    } catch {
      clipDenied = true;
    }
    $('pathInputBar').classList.remove('hidden');
    $('filePathInput').focus();
    if (!warned) {
      toast(
        isCodexAppHost() && clipDenied
          ? 'Codex 沙箱限制了按钮读取剪贴板，请直接在此粘贴路径回车，或在空白处按 Ctrl+V'
          : '请在此粘贴绝对路径后按回车，或在空白处直接按 Ctrl+V'
      );
    }
  }

  function bindGlobalPasteOpen() {
    window.addEventListener('paste', (e) => {
      if (document.querySelector('.modal:not(.hidden), .onb-modal:not(.hidden)')) return;
      const t = e.target;
      const el = t instanceof Element ? t : (t && t.parentElement);
      if (el && (el.isContentEditable || (typeof el.closest === 'function' && el.closest('input, textarea, select, [contenteditable]')))) return;
      const cd = e.clipboardData;
      if (!cd) return;
      const file = cd.files && cd.files[0] ? cd.files[0] : null;
      const txt = cd.getData('text/uri-list') || cd.getData('text/plain') || '';
      if (!file && !txt.trim()) return;
      const looksLikeDoc = Boolean(
        (file && /\.(?:md|markdown|tex|docx)$/i.test(file.name || '')) ||
        looksLikeDocPathClipboard(txt)
      );
      if (!looksLikeDoc) return;
      e.preventDefault();
      tryOpenPastedCandidates(txt, file);
    });
  }

  function bindHostMessages() {
    window.addEventListener('message', (e) => {
      if (e.source !== window && e.source !== window.parent) return;
      const msg = e && e.data;
      if (!msg || typeof msg !== 'object') return;
      if (isCodexAppHost() && codexShellNonce && e.source === window.parent && String(msg.type || '').startsWith('mdwp:')) {
        if (msg.nonce !== codexShellNonce) return;
        if (!codexParentOrigin && e.origin && e.origin !== 'null') codexParentOrigin = e.origin;
      }
      if (msg.type === 'theme-change' && msg.payload && msg.payload.cssVariables) {
        syncHostTheme(msg.payload.cssVariables);
      } else if (msg.type === 'workspace-change' && msg.payload && Array.isArray(msg.payload.workspaceUris)) {
        hostWorkspaceRoots = msg.payload.workspaceUris.filter((u) => typeof u === 'string' && u.trim());
      } else if (msg.type === 'mdwp:workspace-roots' && Array.isArray(msg.roots)) {
        hostWorkspaceRoots = msg.roots.filter((u) => typeof u === 'string' && u.trim());
      } else if (msg.type === 'mdwp:open-file' && msg.path) {
        if (!isSameFilePath(msg.path, state.filePath)) {
          openFile(msg.path, false).catch((err) => toast(`打开文件失败: ${err.message}`, true));
        }
      } else if (msg.type === 'mdwp:refresh-tags' && state.filePath) {
        loadFigureTagsForFile(state.filePath).catch(() => {});
        loadBlockTagsForFile(state.filePath).catch(() => {});
        loadProposalsForFile(state.filePath).catch(() => {});
        loadBookmarkForFile(state.filePath).catch(() => {});
      } else if (msg.type === 'mdwp:dispatch-result' && msg.requestId) {
        const done = pendingCodexDispatches.get(msg.requestId);
        if (done) {
          pendingCodexDispatches.delete(msg.requestId);
          done(msg);
        }
      } else if (msg.type === 'mdwp:codex-host-context') {
        if (msg.theme === 'dark' || msg.theme === 'light') {
          document.documentElement.dataset.theme = msg.theme;
          document.documentElement.style.colorScheme = msg.theme;
        }
        if (typeof msg.occludingBottom === 'number' && Number.isFinite(msg.occludingBottom)) {
          document.documentElement.style.setProperty('--codex-occ-bottom', `${Math.max(0, Math.round(msg.occludingBottom))}px`);
        }
        if (reviewQueue && typeof reviewQueue.setHostMode === 'function') {
          reviewQueue.setHostMode('codex-app', msg.capabilities || null);
        }
      } else if (msg.type === 'mdwp:host-models') {
        state.hostModelsMeta = {
          source: String(msg.source || 'vscode.lm').trim() || 'vscode.lm',
          available: Boolean(msg.available),
          fetchedAt: msg.fetchedAt || Date.now(),
        };
        state.hostAgentModels = Array.isArray(msg.models)
          ? msg.models.filter((m) => m && typeof m === 'object' && String(m.id || '').trim())
          : [];
        renderAgentModelUi();
      }
    });
    syncHostTheme();
    const codexBridge = getCodexBridge();
    if (codexBridge) {
      if (typeof codexBridge.onHostContext === 'function') {
        codexBridge.onHostContext((ctx) => {
          if (ctx && (ctx.theme === 'dark' || ctx.theme === 'light')) {
            document.documentElement.dataset.theme = ctx.theme;
            document.documentElement.style.colorScheme = ctx.theme;
          }
          if (ctx && typeof ctx.occludingBottom === 'number' && Number.isFinite(ctx.occludingBottom)) {
            document.documentElement.style.setProperty('--codex-occ-bottom', `${Math.max(0, Math.round(ctx.occludingBottom))}px`);
          }
          if (reviewQueue && typeof reviewQueue.setHostMode === 'function') {
            reviewQueue.setHostMode('codex-app', (ctx && ctx.capabilities) || null);
          }
        });
      }
      if (typeof codexBridge.onOpenFile === 'function') {
        codexBridge.onOpenFile((nextPath) => {
          if (nextPath && !isSameFilePath(nextPath, state.filePath)) {
            openFile(nextPath, false).catch((err) => toast(`打开文件失败: ${err.message}`, true));
          }
        });
      }
    } else if (isCodexAppHost()) {
      postToHostParent({ type: 'mdwp:codex-app-ready' });
    }
    if (window.sidecar && typeof window.sidecar.getWorkspaceUris === 'function') {
      Promise.resolve(window.sidecar.getWorkspaceUris()).then((uris) => {
        if (Array.isArray(uris) && uris.length) hostWorkspaceRoots = uris;
      }).catch(() => {});
    }
  }

  async function init() {
    if (window.PaperEditor) {
      paperEditor = window.PaperEditor.createPaperEditor({
        container: $('paperCanvas'),
        sheetEl: $('paperSheet'),
        headerEl: $('paperHeader'),
        pageBadgeEl: $('paperPageBadge'),
        fetchBlobUrl: fetchPaperAssetUrl,
        onTextChange: (nextText, meta) => {
          $('mdEditor').value = nextText;
          transientAutoSaveRetries = 0;
          state.dirty = true;
          updateMeta();
          scheduleContextSync(180);
          if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
          if (meta && meta.immediateSave) {
            saveShadowDraft(nextText);
            saveFile({ silent: true, keepEditing: false }).catch(() => {});
          } else {
            scheduleAutoSave(800);
          }
        },
        onLiveInput: () => {
          transientAutoSaveRetries = 0;
          state.dirty = true;
          updateMeta();
          scheduleAutoSave(1000);
          scheduleContextSync(450);
        },
        onEditStateChange: () => {
          scheduleContextSync(180);
        },
        onSaveRequest: () => saveFile().catch((e) => toast(e.message, true)),
        onSaveFigureTag: (payload) => saveFigureTagItem(payload),
        onSaveBlockTag: (payload) => saveBlockTagItem(payload),
        onSaveBookmark: (payload) => saveBookmarkForFile(payload),
        onClearBookmark: (payload) => clearBookmarkForFile(payload && payload.mdPath ? payload.mdPath : state.filePath),
        onDocxPatch: (req) => handleDocxPatch(req),
        onConvertDocxLatex: ({ latex, display, mathml }) => api('/api/docx/latex-to-omml', {
          method: 'POST',
          body: { latex, display: Boolean(display), ...(mathml ? { mathml } : {}) },
        }),
        onReadOnlyNotice: (msg) => toast(msg || '该 Word 原生对象受保护（只读）'),
        onAcceptProposal: (p, overrideText) => acceptProposal(p, overrideText),
        onRejectProposal: (p, fb, auto) => rejectProposal(p, fb, auto),
        onDismissProposal: (p) => dismissProposal(p),
        onDiscussProposal: (p) => copySingleToMainChat(p),
        onStepProposal: (delta, _p, curPos) => { if (reviewQueue && reviewQueue.jumpRelative) reviewQueue.jumpRelative(delta, curPos); },
        onOpenReviewDrawer: () => { if (reviewQueue && reviewQueue.jumpToFirstPending) reviewQueue.jumpToFirstPending(); },
        onDispatchItem: (item) => dispatchSingleTag(item),
        onDispatchAll: () => dispatchAllPendingTags(state.proposals || [], false),
        onCopyPrompt: async (promptTxt, count) => {
          const ok = await copyTextSafe(promptTxt);
          toast(ok ? `已复制 ${count} 处待改标注清单，可直接粘贴到 AI 对话` : '复制失败，请检查剪贴板权限', !ok);
        },
        onCopyFormula: async (src) => {
          const ok = await copyTextSafe(src);
          toast(ok ? '已复制原公式源码，可直接粘贴到编辑区' : '复制失败', !ok);
        },
      });
    }
    if (window.ReviewQueue) {
      reviewQueue = window.ReviewQueue.createReviewQueue({
        paperWrapEl: $('paperWrap'),
        stepperEl: $('reviewStepper'),
        sheetEl: $('paperSheet'),
        isPaperMode: () => state.mode === 'paper',
        fetchBlobUrl: fetchPaperAssetUrl,
        getDispatchMode,
        setDispatchMode,
        getSelectedModel: () => state.agentModelId,
        onSelectModel: (modelId) => selectAgentModel(modelId, { closeAfter: false }),
        onRefreshModels: () => loadAgentModels({ refresh: true, silent: false }).catch(() => {}),
        onBeforeJump: () => { if (paperEditor && paperEditor.clearPendingAnchorLock) paperEditor.clearPendingAnchorLock(); },
        onJump: (p) => {
          if (state.mode !== 'paper') setMode('paper');
          if (paperEditor && paperEditor.scrollToProposal) {
            if (!paperEditor.scrollToProposal(p)) {
              if (reviewQueue && typeof reviewQueue.refreshStaleState === 'function') {
                reviewQueue.refreshStaleState();
              }
              if (reviewQueue && typeof reviewQueue.togglePopover === 'function') {
                reviewQueue.togglePopover(true);
              }
              toast('未在当前视图找到该锚点（原文可能已重编），可点右侧审阅栏「🧹 清理失效锚点」一键清理', true);
            }
          }
        },
        onClearStale: () => clearStaleProposalsForCurrentFile(),
        onJumpTag: (tag) => {
          if (state.mode !== 'paper') setMode('paper');
          if (paperEditor && paperEditor.scrollToTag) paperEditor.scrollToTag(tag);
        },
        onAccept: (p, overrideText) => acceptProposal(p, overrideText),
        onAcceptAll: () => acceptAllProposals(),
        onReject: (p, fb, auto) => rejectProposal(p, fb, auto),
        onDismiss: (p) => dismissProposal(p),
        onDiscuss: (p) => copySingleToMainChat(p),
        onDispatchAll: (items) => dispatchAllPendingTags(items, false),
        onCopyDispatch: (items) => copyDispatchPrompt(items),
      });
    }
    if (window.PaperPaneOutline && typeof window.PaperPaneOutline.create === 'function') {
      outlineRail = window.PaperPaneOutline.create({
        paperWrapEl: $('paperWrap'),
        canvasEl: $('paperCanvas'),
        sheetEl: $('paperSheet'),
        onBeforeJump: () => { if (paperEditor && paperEditor.clearPendingAnchorLock) paperEditor.clearPendingAnchorLock(); },
      });
    }
    for (const railNode of [reviewQueue && reviewQueue.railEl, $('outlineRail'), $('outlineCrumbBar')]) {
      if (railNode && typeof railNode.addEventListener === 'function') {
        railNode.addEventListener('mouseenter', () => closeAgentModelPopover(false));
        railNode.addEventListener('focusin', () => closeAgentModelPopover(false));
      }
    }
    if (window.HistoryPanel) {
      historyPanel = window.HistoryPanel.createHistoryPanel({
        api,
        toast,
        copyText: copyTextSafe,
        getFilePath: () => state.filePath,
        getContentHash: () => state.contentHash,
        getDocKind: () => state.docKind,
        ensureSaved: () => (state.dirty ? saveFile({ silent: true, keepEditing: false }) : Promise.resolve(true)),
        onRestored: (res) => {
          state.mtimeMs = res.mtimeMs;
          state.eol = String(res.content || '').includes('\r\n') ? '\r\n' : '\n';
          state.contentHash = res.contentHash || '';
          state.assetsStamp = res.assetsStamp || state.assetsStamp;
          if (res.historyStamp) state.historyStamp = res.historyStamp;
          if (res.historyCount !== undefined) historyPanel.updateBadge(res.historyCount);
          lastSavedContent = res.content || '';
          lastConflictDiskHash = '';
          state.dirty = false;
          clearShadowDraft();
          $('mdEditor').value = res.content || '';
          if (paperEditor) {
            if (res.docx) {
              paperEditor.syncFromDocx(res.docx, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
            } else {
              paperEditor.syncFromSource(res.content, { nextPath: state.filePath, preset: getActivePreset(), highlightChanges: true });
            }
          }
          if (outlineRail) outlineRail.refresh();
          if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
          updateMeta();
          emitCodexContextUpdate('', null);
          if (state.mode === 'preview') renderPreview(false);
        },
      });
    }
    if (window.PaperPaneChecker && $('formatCheckModal')) {
      formatChecker = window.PaperPaneChecker.createModal($('formatCheckModal'), {
        getContext: () => {
          if (paperEditor && paperEditor.isEditing && paperEditor.isEditing()) {
            paperEditor.commitActive(false);
          }
          if (state.mode === 'edit' && state.docKind !== 'docx' && paperEditor && state.filePath) {
            paperEditor.syncFromSource(restoreEol($('mdEditor').value), { nextPath: state.filePath, preset: getActivePreset() });
            if (reviewQueue && reviewQueue.refreshStaleState) reviewQueue.refreshStaleState();
          }
          return {
            blocks: (paperEditor && typeof paperEditor.getBlocksSnapshot === 'function') ? paperEditor.getBlocksSnapshot() : [],
            docKind: state.docKind || 'md',
            staleCount: (reviewQueue && typeof reviewQueue.getStaleCount === 'function') ? reviewQueue.getStaleCount() : 0,
          };
        },
        onJumpBlock: (idx) => {
          const needSwitch = state.mode !== 'paper';
          if (needSwitch) setMode('paper');
          const doJump = () => {
            if (paperEditor && typeof paperEditor.scrollToBlockIndex === 'function') {
              paperEditor.scrollToBlockIndex(idx);
            }
          };
          if (needSwitch && typeof requestAnimationFrame === 'function') requestAnimationFrame(doJump);
          else doJump();
        },
        onTagBlock: async (finding) => {
          if (!state.filePath || !paperEditor || typeof paperEditor.getBlocksSnapshot !== 'function') return false;
          const blks = paperEditor.getBlocksSnapshot();
          let blk = finding.anchor ? blks.find((b) => b.anchor === finding.anchor) : null;
          if (!blk && Number.isInteger(finding.blockIdx)) {
            const byIdx = blks.find((b) => b.idx === finding.blockIdx);
            if (byIdx && (!finding.anchor || byIdx.anchor === finding.anchor)) blk = byIdx;
          }
          if (!blk || !blk.anchor || blk.type === 'image') return false;
          const prev = (state.blockTags && state.blockTags[blk.anchor]) || null;
          const prevStatus = String((prev && prev.status) || '').toLowerCase();
          const nextStatus = (prevStatus === 'doing' || prevStatus === 'review') ? prevStatus : 'todo';
          const addNote = String(finding.tagNote || finding.title || '').trim();
          const prevNote = String((prev && prev.note) || '').trim();
          const mergedNote = prevNote
            ? (prevNote.includes(addNote) ? prevNote : `${prevNote}；${addNote}`)
            : addNote;
          const updated = await saveBlockTagItem({
            mdPath: state.filePath,
            anchor: blk.anchor,
            rawText: blk.raw,
            status: nextStatus,
            note: mergedNote,
            blockType: blk.type,
            startLine: blk.startLine,
            endLine: blk.endLine,
            snippet: finding.snippet || '',
          });
          if (!updated) return false;
          if (paperEditor && paperEditor.setBlockTags) paperEditor.setBlockTags(updated);
          return true;
        },
        onClearStale: () => clearStaleProposalsForCurrentFile(),
      });
    }
    bindEvents();
    bindDragAndDrop();
    bindGlobalPasteOpen();
    bindHostMessages();
    bindCodexSelectionSync();
    if (isCodexAppHost()) {
      const customInp = $('customModelInput');
      if (customInp) customInp.placeholder = '输入自定义模型 ID（如 gpt-6.2-sol）';
      const welcomeLead = $('welcomeLead');
      if (welcomeLead) {
        while (welcomeLead.firstChild) welcomeLead.removeChild(welcomeLead.firstChild);
        const mk = (tag, text) => {
          const node = document.createElement(tag);
          if (text !== undefined) node.textContent = text;
          return node;
        };
        const bCtrlV = mk('b');
        bCtrlV.append(mk('code', 'Ctrl+V'), document.createTextNode(' 粘贴路径'));
        welcomeLead.append(
          document.createTextNode('支持点击'),
          mk('b', '「选择文件」'),
          document.createTextNode('（已同步 Codex 工作区）、'),
          mk('b', '「浏览电脑…」'),
          document.createTextNode('或按 '),
          bCtrlV,
          document.createTextNode('打开 '),
          mk('code', '.md'),
          document.createTextNode(' / '),
          mk('code', '.tex'),
          document.createTextNode(' / '),
          mk('code', '.docx'),
          document.createTextNode('，也可在 Codex 对话与文件栏直接点击文档唤起；'),
          mk('b', '双击'),
          document.createTextNode('段落原地改字、单击自由划词复制，支持离线 Cambria Math 公式、子代理一键改稿验收与改前历史备份。'),
        );
      }
    }
    if (isCodexAppHost() && reviewQueue && typeof reviewQueue.setHostMode === 'function') {
      reviewQueue.setHostMode('codex-app', null);
    }
    if (window.PaperPaneOnboarding && typeof window.PaperPaneOnboarding.init === 'function') {
      const codexHost = isCodexAppHost();
      window.PaperPaneOnboarding.init({
        autoShow: !codexHost,
        isCodexHost: codexHost,
        hostMode: codexHost ? 'codex-app' : (state.hostMode || ''),
        onOpenPicker: () => { $('fileModal').classList.remove('hidden'); loadFileList(); },
        onJumpReview: () => {
          if (!state.filePath) return toast('请先打开一个论文文档后再使用子代理审阅');
          if (state.mode !== 'paper') setMode('paper');
          if (reviewQueue && reviewQueue.jumpToFirstPending) reviewQueue.jumpToFirstPending();
        },
      });
    }
    connectEventStream();
    try {
      const bootUrl = isCodexAppHost() ? '/api/bootstrap?host=codex-app' : '/api/bootstrap';
      const boot = await api(bootUrl);
      if (Array.isArray(boot.workspaceRoots) && boot.workspaceRoots.length && !hostWorkspaceRoots.length) {
        hostWorkspaceRoots = boot.workspaceRoots.filter((u) => typeof u === 'string' && u.trim());
      }
      state.presets = boot.presets || [];
      state.capabilities = boot.capabilities || null;
      state.agentDispatch = boot.agentDispatch || { agyAgentApi: false, proposalCliPath: '' };
      const savedLocalModel = getSavedAgentModelId();
      const bootSelectedModel = String((state.agentDispatch && state.agentDispatch.selectedModel) || '').trim();
      state.agentModelId = bootSelectedModel || savedLocalModel || 'inherit';
      saveAgentModelIdLocal(state.agentModelId);
      renderAgentModelUi();
      loadAgentModels({ refresh: false, silent: true }).catch(() => {});
      state.presetId = (boot.state && boot.state.lastPresetId) || (state.presets[0] && state.presets[0].id) || 'cn-thesis';
      state.autoRefresh = boot.state && typeof boot.state.autoRefresh === 'boolean' ? boot.state.autoRefresh : true;
      if (!state.bootId && boot.bootId) state.bootId = boot.bootId;
      if (!state.assetVersion && boot.assetVersion) state.assetVersion = boot.assetVersion;
      handleRemoteVersionStamp(boot);
      $('chkAutoRefresh').checked = state.autoRefresh;
      syncWordToggleStates();
      renderPresetOptions();
      const codexBridge = getCodexBridge();
      const codexInit = (codexBridge && typeof codexBridge.waitInitialFile === 'function')
        ? await codexBridge.waitInitialFile().catch(() => ({ filePath: '', noRestoreLast: false }))
        : { filePath: '', noRestoreLast: false };
      const queryFile = urlQuery.get('file') || codexInit.filePath || '';
      const skipRestoreLast = noRestoreLastFile || Boolean(codexInit.noRestoreLast);
      const targetFile = queryFile || (skipRestoreLast ? '' : ((boot.state && boot.state.lastFile) || boot.initialFile || ''));
      if (targetFile) {
        await openFile(targetFile, false, { restoreSavedScroll: true }).catch(() => { syncDocxUiBar(); setMode('welcome'); loadRecentFiles(); });
      } else {
        syncDocxUiBar();
        setMode('welcome');
        loadRecentFiles();
      }
    } catch (err) {
      $('chkAutoRefresh').checked = state.autoRefresh;
      syncDocxUiBar();
      toast(`初始化失败: ${err.message}`, true);
    }
  }

  init();
})();
