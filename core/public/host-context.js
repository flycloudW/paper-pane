(function () {
  'use strict';

  function defaultBaseName(p) {
    return String(p || '').split(/[\\/]/).pop() || '';
  }

  function defaultResolveClientToken() {
    if (window.__WORD_PREVIEW_TOKEN__) return String(window.__WORD_PREVIEW_TOKEN__);
    const inj = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (inj && typeof inj.token === 'string' && inj.token) return inj.token;
    try {
      const q = new URLSearchParams(window.__ANTIGRAVITY_SIDECAR_SEARCH__ || window.location.search || '');
      return q.get('token') || '';
    } catch { return ''; }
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

  function createHostContextBridge(opts = {}) {
    const {
      state = {},
      baseName = defaultBaseName,
      getPaperEditor = () => null,
      getFetcher = null,
      resolveClientToken = defaultResolveClientToken,
      getEl = null,
      el = null,
      getCodexShellNonce = () => '',
      getCodexParentOrigin = () => '',
    } = opts;

    function resolveEl(id) {
      if (typeof getEl === 'function') return getEl(id);
      if (typeof el === 'function') return el(id);
      if (el && typeof el === 'object' && id in el) {
        const v = el[id];
        return typeof v === 'function' ? v() : v;
      }
      return (typeof document !== 'undefined' && document.getElementById) ? document.getElementById(id) : null;
    }

    function fetchImpl() {
      if (typeof getFetcher === 'function') return getFetcher();
      return window.sidecar && typeof window.sidecar.fetch === 'function'
        ? window.sidecar.fetch.bind(window.sidecar)
        : window.fetch.bind(window);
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
        const nonce = String(getCodexShellNonce() || '');
        const parentOrigin = String(getCodexParentOrigin() || '');
        const msg = (mode === 'codex-app' && nonce && payload && typeof payload === 'object')
          ? { ...payload, nonce }
          : payload;
        const targetOrigin = (mode === 'codex-app' && parentOrigin) ? parentOrigin : '*';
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

    function resolveCodexDispatchResult(msg) {
      if (!msg || !msg.requestId) return false;
      const done = pendingCodexDispatches.get(msg.requestId);
      if (!done) return false;
      pendingCodexDispatches.delete(msg.requestId);
      done(msg);
      return true;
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

    function resetContextSelection({ keepEditingBlock = false } = {}) {
      activePaperSelection = '';
      activeSelectionBlock = null;
      lastViewportBlockIdx = -1;
      if (!keepEditingBlock) lastEditingBlockIdx = -1;
    }

    function resolveContextHost() {
      if (isCodexAppHost()) return 'codex-app';
      const raw = String(state.hostMode || window.__WORD_PREVIEW_HOST__ || '').trim();
      if (raw && raw !== 'standalone') return raw;
      if (window.__ANTIGRAVITY_SIDECAR_CONFIG__) return 'agy';
      return raw || 'standalone';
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
      const paperEditor = getPaperEditor();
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
      Promise.resolve(fetchImpl()('/api/context', {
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

    function cleanHeadingText(raw) {
      let s = String(raw || '').replace(/\r?\n/g, ' ').trim();
      s = s.replace(/^#{1,6}\s+/, '');
      const texM = s.match(/^\\(?:chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}(?:\s*\\label\{[^}]*\})?\s*$/);
      if (texM) s = texM[1];
      s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/\s+/g, ' ').trim();
      return s.length > 60 ? `${s.slice(0, 59)}…` : s;
    }

    function buildCompactSelectionBlock(blk) {
      if (!blk || typeof blk !== 'object') return null;
      const out = {};
      if (Number.isInteger(blk.bodyIndex) && blk.bodyIndex >= 0) out.bodyIndex = blk.bodyIndex;
      const anchor = typeof blk.anchor === 'string' ? blk.anchor.trim() : '';
      if (anchor) out.anchor = anchor;
      const blockType = typeof blk.blockType === 'string'
        ? blk.blockType.trim()
        : (typeof blk.type === 'string' ? blk.type.trim() : '');
      if (blockType) out.blockType = blockType;
      let heading = typeof blk.heading === 'string' ? blk.heading.trim() : '';
      if (!heading) {
        const paperEditor = getPaperEditor();
        if (paperEditor && typeof paperEditor.getBlocksSnapshot === 'function') {
          const snap = paperEditor.getBlocksSnapshot();
          if (Array.isArray(snap) && snap.length > 0) {
            let idx = Number.isInteger(blk.idx) ? blk.idx : -1;
            if (idx < 0 || idx >= snap.length) {
              if (anchor) idx = snap.findIndex((b) => b && b.anchor === anchor);
              if (idx < 0 && Number.isInteger(blk.bodyIndex) && blk.bodyIndex >= 0) {
                idx = snap.findIndex((b) => b && b.bodyIndex === blk.bodyIndex);
              }
            }
            for (let k = Math.min(idx, snap.length - 1); k >= 0; k--) {
              const b = snap[k];
              if (b && b.type === 'heading') {
                const txt = cleanHeadingText(b.raw);
                if (txt) { heading = txt; break; }
              }
            }
          }
        }
      }
      if (!heading && blockType === 'heading' && typeof blk.raw === 'string') {
        heading = cleanHeadingText(blk.raw);
      }
      if (heading) out.heading = heading.slice(0, 80);
      return Object.keys(out).length > 0 ? out : null;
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
        const compactSelectionBlock = activePaperSelection ? buildCompactSelectionBlock(activeSelectionBlock) : null;
        const ctxPayload = {
          filePath: state.filePath || '',
          fileName: state.filePath ? baseName(state.filePath) : '',
          docKind: state.filePath ? (state.docKind || '') : '',
          openBlockCount,
          openFigureCount,
          pendingProposalCount,
          selection: activePaperSelection.slice(0, 1200),
          selectionBlock: compactSelectionBlock,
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

    function syncViewportBlockOnScroll() {
      if (!state.filePath || state.mode !== 'paper') return;
      const paperEditor = getPaperEditor();
      if (!paperEditor || typeof paperEditor.getViewportBlockContext !== 'function') return;
      const vb = paperEditor.getViewportBlockContext();
      const nextIdx = vb ? vb.idx : -1;
      if (nextIdx !== lastViewportBlockIdx) {
        lastViewportBlockIdx = nextIdx;
        scheduleContextSync(180);
      }
    }

    function bindCodexSelectionSync() {
      let selTimer = null;
      const excludeSel = 'button, input, textarea, select, [contenteditable="true"], .be-wysiwyg-wrap, .wys-math-pop, .paper-page-break, .paper-page-badge, .prop-review-card, .blk-tag-banner, .fig-tag-banner, .block-editor-box';

      const syncSelectionNow = () => {
        if (!state.filePath || state.mode !== 'paper') {
          if (activePaperSelection || activeSelectionBlock) emitCodexContextUpdate('', null);
          return;
        }
        const sheet = resolveEl('paperSheet');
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
        const paperEditor = getPaperEditor();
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

      const sheetEl = resolveEl('paperSheet');
      if (sheetEl) {
        sheetEl.addEventListener('mouseup', () => {
          scheduleSelectionSync(30);
        });
        sheetEl.addEventListener('dblclick', () => {
          if (state.filePath && state.mode === 'paper') {
            setTimeout(() => {
              const paperEditor = getPaperEditor();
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
          const paperEditor = getPaperEditor();
          if (state.filePath && state.mode === 'paper' && paperEditor && paperEditor.isEditing && paperEditor.isEditing()) {
            scheduleContextSync(450);
          }
        });
      }

      const syncIfEditingChanged = () => {
        if (!state.filePath || state.mode !== 'paper') return;
        const paperEditor = getPaperEditor();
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

    return {
      getCodexBridge,
      isCodexNativeRpc,
      isCodexAppHost,
      postToHostParent,
      dispatchViaCodexApp,
      resolveCodexDispatchResult,
      invalidateContextSyncCache,
      resetContextSelection,
      resolveContextHost,
      isSameBlockContext,
      buildContextCounts,
      buildFullContextPayload,
      postLiveContextNow,
      scheduleContextSync,
      emitCodexContextUpdate,
      syncViewportBlockOnScroll,
      bindCodexSelectionSync,
    };
  }

  window.PaperPaneHostContext = {
    isSameBlockContext,
    createHostContextBridge,
  };
})();
