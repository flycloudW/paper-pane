(function () {
  'use strict';

  const SCROLL_PERSIST_MAX_AGE_MS = 6 * 60 * 60 * 1000;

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

  function scrollPersistKey(p) {
    return `wp_scroll_v1::${String(p || '').toLowerCase()}`;
  }

  function draftKey(p) {
    return `wp_draft_v1::${String(p || '').toLowerCase()}`;
  }

  function createSessionState(opts = {}) {
    const {
      state = {},
      el = null,
      getEl = null,
      getPaperEditor = () => null,
      isSameFilePath = null,
      setMode = null,
      onResetPreview = null,
    } = opts;

    const readingScrollState = {
      filePath: '',
      ratio: 0,
      paperTop: 0,
      editTop: 0,
      previewTop: 0,
      lastSource: 'paper',
    };
    let scrollPersistTimer = null;

    function resolveEl(id) {
      if (typeof getEl === 'function') return getEl(id);
      if (typeof el === 'function') return el(id);
      if (el && typeof el === 'object' && id in el) {
        const v = el[id];
        return typeof v === 'function' ? v() : v;
      }
      return (typeof document !== 'undefined' && document.getElementById) ? document.getElementById(id) : null;
    }

    function samePath(a, b) {
      if (typeof isSameFilePath === 'function') return isSameFilePath(a, b);
      const sa = String(a || '').trim();
      const sb = String(b || '').trim();
      if (!sa || !sb) return false;
      const isCaseSensitive = state.capabilities && state.capabilities.platform === 'linux';
      return isCaseSensitive ? sa === sb : sa.toLowerCase() === sb.toLowerCase();
    }

    function savePersistedScroll(path = state.filePath) {
      const target = String(path || state.filePath || '').trim();
      if (!state.filePath || !target) return;
      if (state.mode !== 'paper' && state.mode !== 'edit') return;
      clearTimeout(scrollPersistTimer);
      scrollPersistTimer = null;
      const sc = resolveEl('paperCanvas');
      const paperEditor = getPaperEditor();
      let anchorSnap = null;
      if (state.mode === 'paper' && paperEditor && typeof paperEditor.getViewportAnchor === 'function') {
        try { anchorSnap = paperEditor.getViewportAnchor() || null; } catch {}
      }
      const rawPaperTop = sc && Number.isFinite(sc.scrollTop) ? Math.max(0, sc.scrollTop) : 0;
      const scrollTop = state.mode === 'paper'
        ? rawPaperTop
        : (rawPaperTop || (samePath(readingScrollState.filePath, target) && Number.isFinite(readingScrollState.paperTop) ? Math.max(0, readingScrollState.paperTop) : 0));
      const ed = resolveEl('mdEditor');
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
        if (parsed.filePath && !samePath(parsed.filePath, target)) return null;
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
          if (!parsed.anchorSnap.filePath || samePath(parsed.anchorSnap.filePath, target)) {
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
        if (!state.filePath || state.mode !== 'paper' || !samePath(scheduledPath, state.filePath)) return;
        savePersistedScroll(scheduledPath);
      }, delay);
    }

    function restorePersistedScrollForFile(filePath) {
      if (!filePath) return false;
      const saved = loadPersistedScroll(filePath);
      if (!saved) return false;
      if (saved.mode === 'edit' && state.docKind !== 'docx') {
        if (state.mode !== 'edit' && typeof setMode === 'function') setMode('edit');
        const ed = resolveEl('mdEditor');
        if (ed && Number.isFinite(saved.editTop) && saved.editTop > 0) ed.scrollTop = saved.editTop;
        readingScrollState.filePath = filePath;
        readingScrollState.editTop = saved.editTop || 0;
        readingScrollState.paperTop = saved.scrollTop || 0;
        readingScrollState.lastSource = 'edit';
        return true;
      }
      if (state.mode !== 'paper') return false;
      let restored = false;
      const snap = saved.anchorSnap && (!saved.anchorSnap.filePath || samePath(saved.anchorSnap.filePath, filePath))
        ? (saved.anchorSnap.filePath === filePath ? saved.anchorSnap : { ...saved.anchorSnap, filePath })
        : null;
      const paperEditor = getPaperEditor();
      if (snap && paperEditor && typeof paperEditor.restoreViewportAnchor === 'function') {
        try {
          restored = Boolean(paperEditor.restoreViewportAnchor(snap, { keepLockMs: 4000 }));
        } catch {}
      }
      const sc = resolveEl('paperCanvas');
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
      if (typeof onResetPreview === 'function') onResetPreview();
      clearTimeout(scrollPersistTimer);
      scrollPersistTimer = null;
      readingScrollState.filePath = nextPath || '';
      readingScrollState.ratio = 0;
      readingScrollState.paperTop = 0;
      readingScrollState.editTop = 0;
      readingScrollState.previewTop = 0;
      readingScrollState.lastSource = 'paper';
      if (resetDom) {
        const sc = resolveEl('paperCanvas');
        const ed = resolveEl('mdEditor');
        const pv = resolveEl('pagesContainer');
        if (sc) sc.scrollTop = 0;
        if (ed) ed.scrollTop = 0;
        if (pv) pv.scrollTop = 0;
      }
    }

    function captureContainerScroll(modeKey) {
      if (!state.filePath) return;
      if (modeKey === 'paper') {
        const sc = resolveEl('paperCanvas');
        if (!sc) return;
        const maxSc = sc.scrollHeight - sc.clientHeight;
        const sameFile = samePath(readingScrollState.filePath, state.filePath);
        readingScrollState.filePath = state.filePath;
        if (maxSc > 0 && (!sameFile || readingScrollState.lastSource === 'paper' || Math.abs(sc.scrollTop - readingScrollState.paperTop) > 24)) {
          readingScrollState.ratio = Math.max(0, Math.min(1, sc.scrollTop / maxSc));
          readingScrollState.lastSource = 'paper';
        }
        readingScrollState.paperTop = sc.scrollTop;
      } else if (modeKey === 'edit') {
        const ed = resolveEl('mdEditor');
        if (!ed || !samePath(readingScrollState.filePath, state.filePath)) return;
        const maxEd = ed.scrollHeight - ed.clientHeight;
        if (Math.abs(ed.scrollTop - readingScrollState.editTop) > 24 && maxEd > 0) {
          readingScrollState.ratio = Math.max(0, Math.min(1, ed.scrollTop / maxEd));
          readingScrollState.lastSource = 'edit';
        }
        readingScrollState.editTop = ed.scrollTop;
      } else if (modeKey === 'preview') {
        const pv = resolveEl('pagesContainer');
        if (!pv || state.rendering || !pv.querySelector('.page-card') || !samePath(readingScrollState.filePath, state.filePath)) return;
        const maxPv = pv.scrollHeight - pv.clientHeight;
        if (Math.abs(pv.scrollTop - readingScrollState.previewTop) > 24 && maxPv > 0) {
          readingScrollState.ratio = Math.max(0, Math.min(1, pv.scrollTop / maxPv));
          readingScrollState.lastSource = 'preview';
        }
        readingScrollState.previewTop = pv.scrollTop;
      }
    }

    function saveShadowDraft(content) {
      if (!state.filePath) return;
      try {
        localStorage.setItem(draftKey(state.filePath), JSON.stringify({
          content,
          baseHash: state.contentHash || '',
          savedAt: Date.now(),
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

    return {
      readingScrollState,
      getReadingScrollState: () => readingScrollState,
      scrollPersistKey,
      savePersistedScroll,
      loadPersistedScroll,
      clearPersistedScroll,
      schedulePersistedScrollSave,
      restorePersistedScrollForFile,
      resetReadingScrollState,
      captureContainerScroll,
      draftKey,
      saveShadowDraft,
      clearShadowDraft,
      restoreEol,
    };
  }

  window.PaperPaneSessionState = {
    findUniqueLineSlice,
    tryThreeWayMerge,
    scrollPersistKey,
    draftKey,
    createSessionState,
  };
})();
