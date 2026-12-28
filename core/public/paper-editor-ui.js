(function () {
  'use strict';

  const {
    TYPE_LABELS, DOCX_RICH_HINT_RE,
    sanitizeDocxMathHtml, renderDocBlockHtml, escHtml, renderKatex,
    renderInline, renderDocxRichInline,
    parsePipeTableModel, serializePipeTableModel, applyInlineWrap,
    findDocxInlineLatexSpans,
  } = window.PaperBlocks || {};

  function formatTableRowsAsPipe(rows2d, aligns, isDocx) {
    if (!Array.isArray(rows2d) || !rows2d.length || !Array.isArray(rows2d[0])) return '';
    if (rows2d[0].length >= 2) {
      return serializePipeTableModel({
        headers: rows2d[0],
        aligns: (Array.isArray(aligns) && aligns.length === rows2d[0].length)
          ? aligns
          : rows2d[0].map(() => '---'),
        rows: rows2d.slice(1),
      }, { isDocx });
    }
    const esc1 = (v) => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
    return [`| ${esc1(rows2d[0][0])} |`, '| --- |', ...rows2d.slice(1).map((r) => `| ${esc1(r ? r[0] : '')} |`)].join('\n');
  }

  let lastCopiedDocxMath = null;
  const getLastCopiedDocxMath = () => lastCopiedDocxMath;
  const setLastCopiedDocxMath = (val) => { lastCopiedDocxMath = val || null; };

  function autoResize(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(44, ta.scrollHeight + 4)}px`;
  }

  function allocPastedMathToken(extraOmmls, pendingOmmls, existingText) {
    let n = 1;
    const text = String(existingText || '');
    while (true) {
      const tok = `⟦粘贴公式${n}⟧`;
      if (
        !Object.prototype.hasOwnProperty.call(extraOmmls, tok)
        && !Object.prototype.hasOwnProperty.call(pendingOmmls, tok)
        && !text.includes(tok)
      ) {
        return tok;
      }
      n++;
    }
  }

  const MAX_EXTRA_OMMLS_PER_BLOCK = 32;

  function stripUnallocatedPastedMathTokens(text, extraOmmls) {
    const s = String(text ?? '');
    if (!s.includes('⟦粘贴公式')) return s;
    const valid = extraOmmls && typeof extraOmmls === 'object' ? extraOmmls : null;
    return s.replace(/⟦粘贴公式([1-9]\d*)⟧/g, (tok) => (
      valid && Object.prototype.hasOwnProperty.call(valid, tok) && typeof valid[tok] === 'string' && valid[tok].trim()
        ? tok
        : ''
    ));
  }

  function resolveDocxPastePayload(e, existingText, block, extraOmmls, extraMathmls, docPath) {
    const cd = e && e.clipboardData;
    if (!cd) return null;
    const normEol = (s) => String(s ?? '').replace(/\r\n/g, '\n');
    const plainNorm = normEol(cd.getData('text/plain') || '');
    let payload = null;
    try {
      const rawMeta = cd.getData('application/x-paperpane-docx-math');
      if (rawMeta) payload = JSON.parse(rawMeta);
    } catch {}
    if (
      !payload
      && plainNorm !== ''
      && lastCopiedDocxMath
      && plainNorm === normEol(lastCopiedDocxMath.plainText ?? '')
    ) {
      payload = lastCopiedDocxMath;
    }
    const items = Array.isArray(payload && payload.items) ? payload.items : [];
    if (!items.length) return null;
    const isSameDoc = !payload.docPath || !docPath || payload.docPath === docPath;
    const blockPlaceholders = new Set(
      Array.isArray(block.inlineMaths)
        ? block.inlineMaths.map((im, i) => (im && (im.placeholder || im.token || `⟦公式${im.idx || (i + 1)}⟧`))).filter(Boolean)
        : [],
    );

    let insertText = plainNorm;
    let cursor = 0;
    let replacedCount = 0;
    const allocatedOmmls = {};
    const allocatedMathmls = {};
    const countAllocated = () => Object.keys(extraOmmls).length + Object.keys(allocatedOmmls).length;

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const itemPh = String(item.placeholder || item.token || '');
      const sameBlockPh = (
        isSameDoc
        && Number.isInteger(item.bodyIndex)
        && item.bodyIndex === block.bodyIndex
        && itemPh
        && blockPlaceholders.has(itemPh)
      ) ? itemPh : '';
      let replacement = '';
      let pendingTok = '';
      if (sameBlockPh) {
        replacement = sameBlockPh;
      } else if (typeof item.ommlXml === 'string' && item.ommlXml.trim()) {
        if (countAllocated() >= MAX_EXTRA_OMMLS_PER_BLOCK) continue;
        pendingTok = allocPastedMathToken(extraOmmls, allocatedOmmls, `${existingText}\n${insertText}`);
        replacement = pendingTok;
      } else {
        continue;
      }

      const candidates = [];
      if (typeof item.latexToken === 'string' && item.latexToken) candidates.push(normEol(item.latexToken));
      if (typeof item.latex === 'string' && item.latex) {
        candidates.push(`$$\n${normEol(item.latex)}\n$$`);
        candidates.push(`$${normEol(item.latex)}$`);
      }
      if (itemPh) candidates.push(itemPh);

      let pos = -1;
      let hitLen = 0;
      for (const cand of candidates) {
        if (!cand) continue;
        const p = insertText.indexOf(cand, cursor);
        if (p >= 0) { pos = p; hitLen = cand.length; break; }
      }
      if (pos >= 0) {
        insertText = insertText.slice(0, pos) + replacement + insertText.slice(pos + hitLen);
        cursor = pos + replacement.length;
        replacedCount++;
      } else {
        continue;
      }
      if (pendingTok) {
        allocatedOmmls[pendingTok] = item.ommlXml;
        if (typeof item.mathml === 'string' && item.mathml) allocatedMathmls[pendingTok] = item.mathml;
      }
    }

    if (replacedCount === 0) return null;
    Object.assign(extraOmmls, allocatedOmmls);
    Object.assign(extraMathmls, allocatedMathmls);
    return insertText;
  }

  function handleDocxTextareaPaste(e, ta, block, extraOmmls, extraMathmls, docPath, onFallbackInput) {
    const insertText = resolveDocxPastePayload(e, ta.value, block, extraOmmls, extraMathmls, docPath);
    if (insertText === null) return;
    e.preventDefault();
    const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
    const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : start;
    ta.value = ta.value.slice(0, start) + insertText + ta.value.slice(end);
    const nextPos = start + insertText.length;
    if (typeof ta.setSelectionRange === 'function') {
      try { ta.setSelectionRange(nextPos, nextPos); } catch {}
    } else {
      ta.selectionStart = nextPos;
      ta.selectionEnd = nextPos;
    }
    if (typeof Event === 'function' && typeof ta.dispatchEvent === 'function') {
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (onFallbackInput) {
      onFallbackInput();
    }
  }

  function buildDocxDisplayMathEditor(block, callbacks, { onConvertDocxLatex = null, onTrackCommit = null } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'block-editor-box is-docx-math-mode be-docx-math-editor';
    const locLabel = `Word 块 #${(block.bodyIndex ?? block.startLine) + 1}`;
    const tagPillHtml = block.tag
      ? `<span class="be-math-tag-pill">编号 ${escHtml(block.tag)}（自动保留）</span>`
      : '';

    const bar = document.createElement('div');
    bar.className = 'block-editor-bar';
    bar.innerHTML = `
      <span class="block-editor-tag">Word 原生公式 · ${locLabel}</span>
      ${tagPillHtml}
      <div class="block-editor-actions">
        <button type="button" class="be-btn be-primary" data-act="done" title="应用并写回 Word (Ctrl+Enter)">完成</button>
        <button type="button" class="be-btn be-save" data-act="save" title="应用并保存到原 Word 文件 (Ctrl+S)">保存</button>
        <button type="button" class="be-btn" data-act="cancel" title="放弃本次修改 (Esc)">取消</button>
      </div>`;
    bar.addEventListener('mousedown', (e) => e.preventDefault());

    const origTex = String(block.latex || '').trim();
    const stage = document.createElement('div');
    stage.className = 'wys-mp-stage is-display';
    stage.title = '点击聚焦公式输入框';

    const ta = document.createElement('textarea');
    ta.className = 'block-editor-ta mono be-math-ta';
    ta.spellcheck = false;
    ta.placeholder = '输入独立公式 LaTeX 表达式，例如 \\nabla \\cdot (\\varepsilon \\nabla \\varphi) = 0';
    ta.value = String(block.latex || '');

    const errEl = document.createElement('div');
    errEl.className = 'wys-mp-err hidden';
    errEl.setAttribute('role', 'alert');

    const clearErr = () => { errEl.textContent = ''; errEl.classList.add('hidden'); };
    const showErr = (msg) => { errEl.textContent = msg; errEl.classList.remove('hidden'); };

    const updateDisplayPreview = () => {
      const curTex = ta.value.trim();
      if (!curTex) {
        stage.innerHTML = '<span class="wys-mp-empty">（请输入独立公式 LaTeX 内容）</span>';
        return;
      }
      if (curTex === origTex && block.mathml) {
        const mml = sanitizeDocxMathHtml(block.mathml);
        stage.innerHTML = block.tag
          ? `<div class="paper-math-row"><span class="paper-math-spacer" aria-hidden="true"></span><div class="paper-math-core">${mml}</div><span class="paper-math-tag">${escHtml(block.tag)}</span></div>`
          : `<div class="paper-math-core">${mml}</div>`;
        return;
      }
      const rendered = renderKatex(curTex, true);
      if (block.tag && !rendered.includes('paper-math-row')) {
        stage.innerHTML = `<div class="paper-math-row"><span class="paper-math-spacer" aria-hidden="true"></span>${rendered}<span class="paper-math-tag">${escHtml(block.tag)}</span></div>`;
      } else {
        stage.innerHTML = rendered;
      }
    };

    const onInputChanged = () => {
      clearErr();
      autoResize(ta);
      updateDisplayPreview();
    };
    stage.addEventListener('mousedown', (e) => e.preventDefault());
    stage.addEventListener('click', () => { if (!ta.disabled) ta.focus(); });
    ta.addEventListener('input', onInputChanged);

    const ribbon = (window.PaperPaneWysiwyg && typeof window.PaperPaneWysiwyg.buildMathSymbolRibbon === 'function')
      ? window.PaperPaneWysiwyg.buildMathSymbolRibbon(ta, onInputChanged, { showMatrix: true })
      : null;

    const doneBtn = bar.querySelector('[data-act="done"]');
    const saveBtn = bar.querySelector('[data-act="save"]');
    let busy = false;
    let activeSubmitPromise = null;
    const submitMath = (saveNow = false, forceOverride = false) => {
      if (busy && activeSubmitPromise) return activeSubmitPromise;
      if (busy) return Promise.resolve(true);
      const p = (async () => {
        const nextTex = ta.value.trim();
        if (!nextTex) {
          showErr('独立公式内容不能为空');
          ta.focus();
          return false;
        }
        const override = Boolean(forceOverride || (callbacks.isConflictOverride && callbacks.isConflictOverride()));
        if (nextTex === origTex && !override) {
          callbacks.onCancel();
          return false;
        }
        if (typeof onConvertDocxLatex !== 'function') {
          showErr('当前环境未连接公式转换服务');
          ta.focus();
          return false;
        }
        busy = true;
        if (doneBtn) { doneBtn.disabled = true; doneBtn.textContent = '转换中…'; }
        if (saveBtn) saveBtn.disabled = true;
        ta.disabled = true;
        clearErr();
        let mmlFallback = '';
        if (window.temml && typeof window.temml.renderToString === 'function') {
          try { mmlFallback = window.temml.renderToString(nextTex, { displayMode: true, xml: true, throwOnError: true }); } catch {}
        }
        try {
          const res = await onConvertDocxLatex({ latex: nextTex, display: true, mathml: mmlFallback });
          if (!wrap.isConnected) return false;
          if (!res || res.ok === false || !res.ommlXml) {
            throw new Error((res && res.error) || '公式转换失败');
          }
          callbacks.onCommitMath(res.ommlXml, nextTex, saveNow);
          return true;
        } catch (err) {
          if (!wrap.isConnected) return false;
          busy = false;
          if (doneBtn) { doneBtn.disabled = false; doneBtn.textContent = '完成'; }
          if (saveBtn) saveBtn.disabled = false;
          ta.disabled = false;
          showErr(`转换失败：${(err && err.message) ? err.message : String(err || '未知错误')}`);
          ta.focus();
          return false;
        } finally {
          if (activeSubmitPromise === p) activeSubmitPromise = null;
        }
      })();
      if (busy) activeSubmitPromise = p;
      if (typeof onTrackCommit === 'function') onTrackCommit(p);
      return p;
    };

    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'done') submitMath(false);
      else if (btn.dataset.act === 'save') submitMath(true);
      else if (btn.dataset.act === 'cancel') callbacks.onCancel();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation(); submitMath(false);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault(); e.stopPropagation(); submitMath(true);
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); callbacks.onCancel();
      }
    });

    wrap.append(bar, stage);
    if (ribbon) wrap.appendChild(ribbon);
    wrap.append(ta, errEl);
    updateDisplayPreview();
    requestAnimationFrame(() => {
      if (!wrap.isConnected) return;
      autoResize(ta);
      if (document.activeElement !== ta && !ta.disabled) ta.focus();
    });
    return {
      wrap, ta, getRole: () => '', roleSel: null,
      updateLivePreview: updateDisplayPreview,
      syncFromExternalDraft: onInputChanged,
      customCommit: submitMath,
      autoFocusSync: true,
    };
  }

  function createWysiwygTableController(opts) {
    const {
      block, initialModel, isDocx = false, docPath = '',
      docxOrigRows = null, docxCellLocks = null, docxCellInlineMaths = null,
      liveExtraOmmls, liveExtraMathmls, liveExtraLatexs,
      getTaValue, onSyncModel, onCommit, onCancel, onCopyFormula,
      onConvertDocxLatex, onTrackCommit, onError,
    } = opts;

    let model = initialModel;
    let activeCell = null; // { r, c, tdEl, ctrl, fallbackTa }
    let switchSeq = 0;

    const visualWrap = document.createElement('div');
    visualWrap.className = 'be-table-visual';
    const popHost = document.createElement('div');
    popHost.className = 'be-tbl-math-pop-host is-empty';

    const getRowCount = () => (model ? 1 + model.rows.length : 0);
    const getColCount = () => (model && Array.isArray(model.headers) ? model.headers.length : 0);
    const getCellRaw = (r, c) => (!model ? '' : (r === 0 ? (model.headers[c] ?? '') : ((model.rows[r - 1] && model.rows[r - 1][c]) ?? '')));
    const setCellRaw = (r, c, val) => {
      if (!model) return;
      const clean = String(val ?? '').replace(/\r?\n+/g, ' ');
      if (r === 0) model.headers[c] = clean;
      else if (model.rows[r - 1]) model.rows[r - 1][c] = clean;
    };
    const getCellLock = (r, c) => (
      (isDocx && docxCellLocks && Array.isArray(docxCellLocks[r]) && docxCellLocks[r][c])
        ? String(docxCellLocks[r][c])
        : ''
    );
    const getCellMaths = (r, c) => (
      (isDocx && docxCellInlineMaths && Array.isArray(docxCellInlineMaths[r]) && Array.isArray(docxCellInlineMaths[r][c]))
        ? docxCellInlineMaths[r][c]
        : []
    );
    const isCellDirty = (r, c) => Boolean(
      isDocx && docxOrigRows && Array.isArray(docxOrigRows[r])
      && String(getCellRaw(r, c)) !== String(docxOrigRows[r][c] ?? ''),
    );
    const getAllTableText = () => {
      const parts = model ? [model.headers.join('\n'), ...model.rows.map((row) => row.join('\n'))] : [];
      if (typeof getTaValue === 'function') parts.push(String(getTaValue() || ''));
      return parts.join('\n');
    };
    const isTokenUsedInTable = (tok) => {
      if (!tok || !model) return false;
      if (model.headers.some((h) => String(h || '').includes(tok))) return true;
      return model.rows.some((row) => row.some((v) => String(v || '').includes(tok)));
    };
    const allocTableMathToken = () => {
      if (Object.keys(liveExtraOmmls).length >= MAX_EXTRA_OMMLS_PER_BLOCK) {
        if (onError) onError(`单次表格编辑最多同时修改/插入 ${MAX_EXTRA_OMMLS_PER_BLOCK} 个公式，请先点击「完成」保存后再继续`);
        return '';
      }
      return allocPastedMathToken(liveExtraOmmls, {}, getAllTableText());
    };
    const alignCssOf = (tok, isHead) => {
      const t = String(tok || '').trim();
      if (t.startsWith(':') && t.endsWith(':')) return 'center';
      if (t.endsWith(':')) return 'right';
      if (t.startsWith(':')) return 'left';
      return isHead ? 'center' : 'left';
    };

    const renderInactiveCell = (cellEl, r, c) => {
      if (!cellEl) return;
      cellEl.classList.remove('is-cell-active');
      const lockReason = getCellLock(r, c);
      const rawVal = getCellRaw(r, c);
      cellEl.classList.toggle('is-cell-locked', Boolean(lockReason));
      cellEl.classList.toggle('is-cell-dirty', !lockReason && isCellDirty(r, c));
      let innerHtml = '';
      if (lockReason) {
        const htmlRow = Array.isArray(block.cellHtmlRows) && Array.isArray(block.cellHtmlRows[r]) ? block.cellHtmlRows[r][c] : '';
        innerHtml = (typeof htmlRow === 'string' && htmlRow !== '')
          ? sanitizeDocxMathHtml(htmlRow, null, block.bodyIndex ?? null)
          : renderDocxRichInline(rawVal, getCellMaths(r, c), block.bodyIndex ?? null, liveExtraMathmls, liveExtraLatexs, { allowInlineLatex: true });
        cellEl.innerHTML = `${innerHtml || '<span class="be-tbl-empty-ph">&nbsp;</span>'}<span class="be-tbl-lock-ico" aria-hidden="true">🔒</span>`;
        cellEl.title = `🔒 ${lockReason}`;
        return;
      }
      if (isDocx) {
        innerHtml = renderDocxRichInline(rawVal, getCellMaths(r, c), block.bodyIndex ?? null, liveExtraMathmls, liveExtraLatexs, { allowInlineLatex: true });
      } else {
        innerHtml = renderInline(rawVal);
      }
      cellEl.innerHTML = innerHtml || '<span class="be-tbl-empty-ph">&nbsp;</span>';
      cellEl.removeAttribute('title');
    };
    const syncPopPosition = (isOpen, cellEl) => {
      popHost.classList.toggle('is-empty', !isOpen);
      const tblWrap = visualWrap.querySelector('.be-tbl-scroll');
      if (!isOpen || !cellEl || !tblWrap || !visualWrap.isConnected) {
        popHost.classList.remove('is-floating');
        popHost.style.top = '';
        return;
      }
      const vRect = visualWrap.getBoundingClientRect();
      const tRect = tblWrap.getBoundingClientRect();
      const cRect = cellEl.getBoundingClientRect();
      const effScale = (visualWrap.offsetWidth > 0 && vRect.width > 0) ? (vRect.width / visualWrap.offsetWidth) : 1;
      const spaceBelowInTbl = (tRect.bottom - cRect.bottom) / (effScale || 1);
      if (tblWrap.offsetHeight > 460 && spaceBelowInTbl > 280) {
        popHost.classList.add('is-floating');
        const relTop = Math.max(0, Math.round((cRect.bottom - vRect.top) / (effScale || 1) + 4));
        popHost.style.top = `${relTop}px`;
      } else {
        popHost.classList.remove('is-floating');
        popHost.style.top = '';
      }
    };

    const hasPendingPop = () => Boolean(
      activeCell && activeCell.ctrl
      && ((typeof activeCell.ctrl.isPopOpen === 'function' && activeCell.ctrl.isPopOpen())
        || (typeof activeCell.ctrl.isPopCommitting === 'function' && activeCell.ctrl.isPopCommitting())),
    );

    const finishDeactivate = (keepActive) => {
      if (!activeCell) return true;
      const cur = activeCell;
      if (cur.ctrl && typeof cur.ctrl.getSerialized === 'function') {
        setCellRaw(cur.r, cur.c, cur.ctrl.getSerialized());
      } else if (cur.fallbackTa) {
        setCellRaw(cur.r, cur.c, cur.fallbackTa.value);
      }
      if (onSyncModel) onSyncModel(model);
      if (keepActive) return true;
      activeCell = null;
      if (cur.ctrl && typeof cur.ctrl.destroy === 'function') cur.ctrl.destroy();
      syncPopPosition(false, null);
      if (cur.tdEl && cur.tdEl.isConnected) renderInactiveCell(cur.tdEl, cur.r, cur.c);
      return true;
    };

    const flushActiveCell = ({ keepActive = false } = {}) => {
      if (!activeCell) return true;
      if (hasPendingPop() && activeCell.ctrl && typeof activeCell.ctrl.flushPopBeforeCommit === 'function') {
        const curRef = activeCell;
        const p = Promise.resolve(curRef.ctrl.flushPopBeforeCommit()).then((ok) => {
          if (!ok) return false;
          if (activeCell !== curRef) return true;
          return finishDeactivate(keepActive);
        });
        if (typeof onTrackCommit === 'function') onTrackCommit(p);
        return p;
      }
      return finishDeactivate(keepActive);
    };

    const findCellEl = (r, c) => visualWrap.querySelector(`.be-tbl-wys-cell[data-row="${r}"][data-col="${c}"]`);
    const findFirstUnlocked = () => {
      const rn = getRowCount();
      const cn = getColCount();
      for (let r = 0; r < rn; r++) {
        for (let c = 0; c < cn; c++) {
          if (!getCellLock(r, c)) return [r, c];
        }
      }
      return null;
    };
    const findAdjacentUnlocked = (r, c, step) => {
      const rn = getRowCount();
      const cn = getColCount();
      const total = rn * cn;
      if (total <= 0) return null;
      const start = r * cn + c;
      for (let k = 1; k <= total; k++) {
        const idx = ((start + step * k) % total + total) % total;
        const nr = Math.floor(idx / cn);
        const nc = idx % cn;
        if (!getCellLock(nr, nc)) return [nr, nc];
      }
      return null;
    };
    const findVerticalUnlocked = (r, c, rowStep) => {
      const rn = getRowCount();
      for (let nr = r + rowStep; nr >= 0 && nr < rn; nr += rowStep) {
        if (!getCellLock(nr, c)) return [nr, c];
      }
      return null;
    };
    const handleCellKeyDown = (r, c, ev, isPopOpenFn) => {
      if (ev.isComposing || ev.keyCode === 229) return false;
      if (ev.key === 'Tab') {
        ev.preventDefault(); ev.stopPropagation();
        const nxt = findAdjacentUnlocked(r, c, ev.shiftKey ? -1 : 1);
        if (nxt) activateCell(nxt[0], nxt[1]);
        return true;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key === 'Enter') {
        ev.preventDefault(); ev.stopPropagation();
        if (onCommit) onCommit(false);
        return true;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === 's') {
        ev.preventDefault(); ev.stopPropagation();
        if (onCommit) onCommit(true);
        return true;
      }
      if (ev.key === 'Escape') {
        if (typeof isPopOpenFn === 'function' && isPopOpenFn()) return false;
        ev.preventDefault(); ev.stopPropagation();
        if (onCancel) onCancel();
        return true;
      }
      if (ev.key === 'Enter' && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault(); ev.stopPropagation();
        const below = findVerticalUnlocked(r, c, 1);
        if (below) activateCell(below[0], below[1]);
        return true;
      }
      return false;
    };

    const mountActiveCell = (r, c, { clickPoint = null, openMathIdx = -1 } = {}) => {
      const tdEl = findCellEl(r, c);
      if (!tdEl || getCellLock(r, c)) return false;
      const cellRaw = getCellRaw(r, c);
      const cellMaths = isDocx ? getCellMaths(r, c) : null;
      const cellBlock = { type: 'paragraph', raw: cellRaw, role: 'paragraph', inlineMaths: cellMaths };
      tdEl.textContent = '';
      tdEl.classList.add('is-cell-active');
      tdEl.removeAttribute('title');

      let ctrl = null;
      if (window.PaperPaneWysiwyg && typeof window.PaperPaneWysiwyg.createWysiwygController === 'function') {
        ctrl = window.PaperPaneWysiwyg.createWysiwygController({
          block: cellBlock,
          isDocx,
          isTex: false,
          docPath,
          initialRole: 'paragraph',
          allowInlineLatexInDocx: isDocx,
          allowEnterNewline: false,
          commitOnSave: false,
          allocNewTokenOnDocxEdit: isDocx,
          popoverHost: popHost,
          onPopoverToggle: (isOpen) => syncPopPosition(isOpen, tdEl),
          isDocxTokenInUse: isDocx ? isTokenUsedInTable : null,
          renderInlineMathHtml: (tex) => renderKatex(tex, false),
          sanitizeDocxMathHtml,
          inlineMaths: cellMaths,
          extraOmmls: liveExtraOmmls,
          extraMathmls: liveExtraMathmls,
          extraLatexs: liveExtraLatexs,
          bodyIndex: block.bodyIndex ?? -1,
          onConvertDocxLatex,
          onAllocDocxMathToken: isDocx ? allocTableMathToken : null,
          onError,
          onTrackCommit,
          onKeyDown: (ev) => handleCellKeyDown(r, c, ev, () => Boolean(ctrl && ctrl.isPopOpen())),
          onSyncToTextarea: (nextRaw) => {
            setCellRaw(r, c, nextRaw);
            tdEl.classList.toggle('is-cell-dirty', isCellDirty(r, c));
            if (onSyncModel) onSyncModel(model);
          },
          onCommit: (saveNow) => { if (onCommit) onCommit(saveNow); },
          onCancel: () => { if (onCancel) onCancel(); },
          onCopyDocxChip: (info) => {
            const plain = info.latex ? `$${info.latex}$` : (info.placeholder || '');
            if (!plain) return;
            lastCopiedDocxMath = {
              plainText: plain, docPath,
              items: [{ bodyIndex: info.bodyIndex, placeholder: info.placeholder || '', latex: info.latex || '', latexToken: plain, mathml: info.mathml || '', ommlXml: info.ommlXml || '' }],
            };
            if (onCopyFormula) onCopyFormula(plain);
          },
          onCopyDocxSelection: ({ plainText, items } = {}) => {
            lastCopiedDocxMath = (items && items.length) ? { plainText, docPath, items } : null;
          },
          onDocxPaste: (ev, insertTokensFn) => {
            const insertText = resolveDocxPastePayload(ev, getAllTableText(), { ...cellBlock, bodyIndex: -1 }, liveExtraOmmls, liveExtraMathmls, docPath);
            if (insertText === null) return false;
            ev.preventDefault();
            insertTokensFn(insertText);
            return true;
          },
        });
      }
      if (ctrl) {
        tdEl.appendChild(ctrl.el);
        activeCell = { r, c, tdEl, ctrl, fallbackTa: null };
        if (openMathIdx >= 0 && typeof ctrl.openMathChipAt === 'function' && ctrl.openMathChipAt(openMathIdx)) {
          return true;
        }
        ctrl.focus(clickPoint);
        return true;
      }
      const fbTa = document.createElement('textarea');
      fbTa.className = 'be-tbl-cell-fallback';
      fbTa.rows = 1;
      fbTa.spellcheck = false;
      fbTa.value = cellRaw;
      const fitFb = () => { fbTa.style.height = 'auto'; fbTa.style.height = `${Math.max(22, fbTa.scrollHeight)}px`; };
      fbTa.addEventListener('input', () => {
        fitFb();
        setCellRaw(r, c, fbTa.value);
        tdEl.classList.toggle('is-cell-dirty', isCellDirty(r, c));
        if (onSyncModel) onSyncModel(model);
      });
      fbTa.addEventListener('keydown', (ev) => handleCellKeyDown(r, c, ev, null));
      tdEl.appendChild(fbTa);
      activeCell = { r, c, tdEl, ctrl: null, fallbackTa: fbTa };
      fitFb();
      fbTa.focus();
      return true;
    };
    function activateCell(r, c, optsArg = {}) {
      if (!model) return false;
      let tr = Number.isInteger(r) ? r : 0;
      let tc = Number.isInteger(c) ? c : 0;
      if (tr < 0 || tr >= getRowCount() || tc < 0 || tc >= getColCount() || getCellLock(tr, tc)) {
        if (optsArg && optsArg.fromUserClick) return false;
        const first = findFirstUnlocked();
        if (!first) return false;
        [tr, tc] = first;
      }
      if (activeCell && activeCell.r === tr && activeCell.c === tc) {
        if (optsArg.openMathIdx >= 0 && activeCell.ctrl && typeof activeCell.ctrl.openMathChipAt === 'function') {
          activeCell.ctrl.openMathChipAt(optsArg.openMathIdx);
        } else if (activeCell.ctrl) {
          activeCell.ctrl.focus(optsArg.clickPoint || null);
        } else if (activeCell.fallbackTa) {
          activeCell.fallbackTa.focus();
        }
        return true;
      }
      const mySeq = ++switchSeq;
      const res = flushActiveCell({ keepActive: false });
      if (res && typeof res.then === 'function') {
        return res.then((ok) => {
          if (!ok || mySeq !== switchSeq || !visualWrap.isConnected) return false;
          return mountActiveCell(tr, tc, optsArg);
        });
      }
      if (!res) return false;
      return mountActiveCell(tr, tc, optsArg);
    }

    const detectClickedMathIdx = (cellEl, target) => {
      const el = (target && target.nodeType === 1) ? target : (target && target.parentElement);
      if (!el || !el.closest) return -1;
      const mSpan = el.closest('.paper-math-inline');
      if (mSpan && cellEl.contains(mSpan)) {
        return Array.from(cellEl.querySelectorAll('.paper-math-inline')).indexOf(mSpan);
      }
      const rawMath = el.closest('math');
      if (rawMath && cellEl.contains(rawMath)) {
        return Array.from(cellEl.querySelectorAll('math')).indexOf(rawMath);
      }
      return -1;
    };

    const bindCellInteraction = (cellEl, r, c) => {
      cellEl.addEventListener('mousedown', (ev) => {
        if (activeCell && activeCell.r === r && activeCell.c === c) return;
        if (getCellLock(r, c)) return;
        if (detectClickedMathIdx(cellEl, ev.target) >= 0) ev.preventDefault();
      });
      cellEl.addEventListener('click', (ev) => {
        if (activeCell && activeCell.r === r && activeCell.c === c) return;
        if (getCellLock(r, c)) return;
        ev.stopPropagation();
        const openMathIdx = detectClickedMathIdx(cellEl, ev.target);
        activateCell(r, c, {
          fromUserClick: true,
          clickPoint: openMathIdx >= 0 ? null : { x: ev.clientX, y: ev.clientY },
          openMathIdx,
        });
      });
    };

    const render = () => {
      if (!model) return;
      if (activeCell && activeCell.ctrl && typeof activeCell.ctrl.destroy === 'function') activeCell.ctrl.destroy();
      activeCell = null;
      syncPopPosition(false, null);
      visualWrap.textContent = '';

      const ctlBar = document.createElement('div');
      ctlBar.className = 'be-tbl-bar';
      const hint = document.createElement('span');
      hint.className = 'be-tbl-hint';
      hint.textContent = isDocx
        ? `${model.rows.length + 1} 行 × ${model.headers.length} 列 · 原格式直改（单击单元格改字，单击公式弹出公式框，Tab 切换）`
        : `${model.rows.length} 数据行 × ${model.headers.length} 列 · 原格式直改（单击单元格或公式直接编辑，Tab 切换）`;
      ctlBar.appendChild(hint);

      if (!isDocx) {
        const btns = document.createElement('div');
        btns.className = 'be-tbl-btns';
        const mkBtn = (label, disabled, fn) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'be-btn';
          b.textContent = label;
          b.disabled = Boolean(disabled);
          b.addEventListener('mousedown', (ev) => ev.preventDefault());
          b.onclick = (ev) => {
            ev.stopPropagation();
            const fl = flushActiveCell({ keepActive: false });
            const run = (ok) => { if (ok && visualWrap.isConnected) fn(); };
            if (fl && typeof fl.then === 'function') fl.then(run);
            else run(fl);
          };
          return b;
        };
        btns.appendChild(mkBtn('+ 加行', model.rows.length >= 80, () => {
          model.rows.push(model.headers.map(() => ''));
          if (onSyncModel) onSyncModel(model);
          render();
          activateCell(model.rows.length, 0);
        }));
        btns.appendChild(mkBtn('删末行', model.rows.length <= 1, () => {
          if (model.rows.length <= 1) return;
          model.rows.pop();
          if (onSyncModel) onSyncModel(model);
          render();
          activateCell(model.rows.length, 0);
        }));
        btns.appendChild(mkBtn('+ 加列', model.headers.length >= 24, () => {
          model.headers.push(`列${model.headers.length + 1}`);
          model.aligns.push('---');
          model.rows.forEach((r) => r.push(''));
          if (onSyncModel) onSyncModel(model);
          render();
          activateCell(0, model.headers.length - 1);
        }));
        btns.appendChild(mkBtn('删末列', model.headers.length <= 2, () => {
          if (model.headers.length <= 2) return;
          model.headers.pop();
          model.aligns.pop();
          model.rows.forEach((r) => r.pop());
          if (onSyncModel) onSyncModel(model);
          render();
          activateCell(0, model.headers.length - 1);
        }));
        ctlBar.appendChild(btns);
      }
      visualWrap.appendChild(ctlBar);

      const scrollWrap = document.createElement('div');
      scrollWrap.className = 'be-tbl-scroll';
      const tbl = document.createElement('table');
      tbl.className = 'paper-table be-tbl-wys-table';
      const pt = Number(block.tableFontSizePt);
      if (Number.isFinite(pt) && pt >= 6 && pt <= 36) {
        tbl.style.setProperty('--paper-table-size', `${((pt * 96) / 72).toFixed(2)}px`);
      }

      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      model.headers.forEach((_, cIdx) => {
        const th = document.createElement('th');
        th.className = 'be-tbl-wys-cell';
        th.dataset.row = '0';
        th.dataset.col = String(cIdx);
        th.style.textAlign = alignCssOf(model.aligns[cIdx], true);
        renderInactiveCell(th, 0, cIdx);
        bindCellInteraction(th, 0, cIdx);
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      tbl.appendChild(thead);

      const tbody = document.createElement('tbody');
      model.rows.forEach((_, rIdx) => {
        const tr = document.createElement('tr');
        model.headers.forEach((__, cIdx) => {
          const td = document.createElement('td');
          td.className = 'be-tbl-wys-cell';
          td.dataset.row = String(rIdx + 1);
          td.dataset.col = String(cIdx);
          td.style.textAlign = alignCssOf(model.aligns[cIdx], false);
          renderInactiveCell(td, rIdx + 1, cIdx);
          bindCellInteraction(td, rIdx + 1, cIdx);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      tbl.appendChild(tbody);
      scrollWrap.appendChild(tbl);
      visualWrap.appendChild(scrollWrap);
      visualWrap.appendChild(popHost);
    };

    const applyFormat = (kind) => {
      if (!activeCell) {
        const first = findFirstUnlocked();
        if (!first) return;
        const activated = activateCell(first[0], first[1]);
        if (activated && typeof activated.then === 'function') {
          activated.then((ok) => { if (ok) applyFormat(kind); });
          return;
        }
      }
      if (!activeCell) return;
      if (activeCell.ctrl) {
        activeCell.ctrl.applyFormat(kind);
      } else if (activeCell.fallbackTa) {
        const fbTa = activeCell.fallbackTa;
        const wrapOpts = { isDocx, isTex: false, blockType: 'paragraph' };
        if (isDocx) {
          if (kind === 'bold') applyInlineWrap(fbTa, '<b>', '</b>', '加粗文字', wrapOpts);
          else if (kind === 'italic') applyInlineWrap(fbTa, '<i>', '</i>', '斜体文字', wrapOpts);
          else if (kind === 'sup') applyInlineWrap(fbTa, '<sup>', '</sup>', '2', wrapOpts);
          else if (kind === 'sub') applyInlineWrap(fbTa, '<sub>', '</sub>', '1', wrapOpts);
          else if (kind === 'math') applyInlineWrap(fbTa, '$', '$', 'x', wrapOpts);
        } else {
          if (kind === 'bold') applyInlineWrap(fbTa, '**', '**', '加粗文字', wrapOpts);
          else if (kind === 'italic') applyInlineWrap(fbTa, '*', '*', '斜体文字', wrapOpts);
          else if (kind === 'code') applyInlineWrap(fbTa, '`', '`', 'code', wrapOpts);
          else if (kind === 'math') applyInlineWrap(fbTa, '$', '$', 'x', wrapOpts);
        }
        setCellRaw(activeCell.r, activeCell.c, fbTa.value);
        if (onSyncModel) onSyncModel(model);
      }
    };

    render();

    return {
      el: visualWrap,
      render,
      activateCell,
      flushActiveCell,
      applyFormat,
      hasPendingPop,
      getModel: () => model,
      setModel: (nextModel) => { model = nextModel; render(); },
      getRows2D: () => (model ? [[...model.headers], ...model.rows.map((r) => [...r])] : null),
      destroy: () => {
        if (activeCell && activeCell.ctrl && typeof activeCell.ctrl.destroy === 'function') activeCell.ctrl.destroy();
        activeCell = null;
        syncPopPosition(false, null);
      },
    };
  }

  function buildEditorBox(block, callbacks, { isTex = false, isDocx = false, autoEqNum = 0, forceUnlock = false, extraOmmls = null, extraMathmls = null, extraLatexs = null, docPath = '', clickPoint = null, clickCell = null, onCopyFormula = null, onConvertDocxLatex = null, onTrackCommit = null } = {}) {
    if (isDocx && block.type === 'math' && block.mathEditable === true) {
      return buildDocxDisplayMathEditor(block, callbacks, { onConvertDocxLatex, onTrackCommit });
    }
    const wrap = document.createElement('div');
    wrap.className = 'block-editor-box';

    const curRole = block.role || (block.type === 'heading' ? `h${Math.min(3, block.level || 1)}` : block.type);
    const roleSelectHtml = (isDocx && block.type !== 'table')
      ? `<select class="be-role-select" title="选择该段落的语义角色（保存时按所选规范自动排版）">
          <option value="paragraph"${curRole === 'paragraph' ? ' selected' : ''}>正文</option>
          <option value="h1"${curRole === 'h1' ? ' selected' : ''}>一级标题</option>
          <option value="h2"${curRole === 'h2' ? ' selected' : ''}>二级标题</option>
          <option value="h3"${curRole === 'h3' ? ' selected' : ''}>三级标题</option>
          <option value="caption"${curRole === 'caption' ? ' selected' : ''}>图题/表题</option>
          <option value="list"${curRole === 'list' ? ' selected' : ''}>列表项</option>
        </select>`
      : '';
    const locLabel = isDocx ? `Word 块 #${(block.bodyIndex ?? block.startLine) + 1}` : `第 ${block.startLine + 1} 行`;
    const unlockBadge = forceUnlock ? '<span class="be-unlock-badge">🔓 已解锁</span>' : '';
    const isRichTextBlock = ['paragraph', 'heading', 'caption', 'list', 'blockquote'].includes(block.type);
    const docxOrigRows = (
      isDocx && block.type === 'table'
      && Array.isArray(block.rows) && block.rows.length >= 1
      && Array.isArray(block.rows[0]) && block.rows[0].length >= 1
    ) ? block.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [])) : null;
    const docxCellLocks = (isDocx && Array.isArray(block.cellLocks)) ? block.cellLocks : null;
    const docxCellInlineMaths = (isDocx && Array.isArray(block.cellInlineMaths)) ? block.cellInlineMaths : null;
    const initialTableModel = (block.type === 'table' && !isTex)
      ? (docxOrigRows
        ? {
            headers: [...docxOrigRows[0]],
            aligns: docxOrigRows[0].map(() => '---'),
            rows: docxOrigRows.slice(1).map((r) => [...r]),
          }
        : parsePipeTableModel(block.raw, { allowEmptyBody: isDocx, isDocx }))
      : null;
    const canWysiwyg = Boolean(
      !initialTableModel
      && window.PaperPaneWysiwyg
      && typeof window.PaperPaneWysiwyg.analyzeBlockForWysiwyg === 'function'
      && window.PaperPaneWysiwyg.analyzeBlockForWysiwyg(block, { isDocx, isTex }),
    );
    const showFmtGroup = isRichTextBlock || Boolean(initialTableModel);
    const docxMathBtnHtml = (canWysiwyg || Boolean(initialTableModel))
      ? '<button type="button" class="be-fmt-btn" data-fmt="math" title="插入 Word 原生行内公式">∑</button>'
      : '';
    const fmtGroupHtml = showFmtGroup
      ? (isDocx
        ? `<span class="be-fmt-group" role="group" aria-label="快捷格式">
            <button type="button" class="be-fmt-btn" data-fmt="bold" title="加粗 (Ctrl+B)"><b>B</b></button>
            <button type="button" class="be-fmt-btn" data-fmt="italic" title="斜体 (Ctrl+I)"><i>I</i></button>
            <button type="button" class="be-fmt-btn" data-fmt="sup" title="上标 (&lt;sup&gt;)">x<sup>2</sup></button>
            <button type="button" class="be-fmt-btn" data-fmt="sub" title="下标 (&lt;sub&gt;)">x<sub>2</sub></button>
            ${docxMathBtnHtml}
          </span>`
        : `<span class="be-fmt-group" role="group" aria-label="快捷格式">
            <button type="button" class="be-fmt-btn" data-fmt="bold" title="加粗 (Ctrl+B)"><b>B</b></button>
            <button type="button" class="be-fmt-btn" data-fmt="italic" title="斜体 (Ctrl+I)"><i>I</i></button>
            <button type="button" class="be-fmt-btn" data-fmt="code" title="行内代码">&lt;/&gt;</button>
            <button type="button" class="be-fmt-btn" data-fmt="math" title="插入行内公式 ($...$)">∑</button>
          </span>`)
      : '';
    const tblModeBtnHtml = initialTableModel
      ? '<button type="button" class="be-btn be-tbl-mode-btn" data-act="toggle-tbl-mode" title="在可视化单元格与 Markdown 管道源码间切换">管道源码</button>'
      : '';
    const wysModeBtnHtml = canWysiwyg
      ? '<button type="button" class="be-btn be-tbl-mode-btn be-wys-mode-btn" data-act="toggle-wysiwyg-mode" title="在所见即所得排版直改与源码视图间切换">源码</button>'
      : '';

    const bar = document.createElement('div');
    bar.className = 'block-editor-bar';
    bar.innerHTML = `
      <span class="block-editor-tag">${TYPE_LABELS[block.type] || '段落'} · ${locLabel}${unlockBadge}</span>
      ${roleSelectHtml}
      ${fmtGroupHtml}
      <div class="block-editor-actions">
        ${tblModeBtnHtml}${wysModeBtnHtml}
        <button type="button" class="be-btn be-primary" data-act="done" title="应用修改 (Ctrl+Enter)">完成</button>
        <button type="button" class="be-btn be-save" data-act="save" title="应用并保存到原文件 (Ctrl+S)">保存</button>
        <button type="button" class="be-btn" data-act="insert" title="在此块下方新增一个段落">+ 下方插段</button>
        <button type="button" class="be-btn be-danger" data-act="delete" title="删除当前块">删除</button>
        <button type="button" class="be-btn" data-act="cancel" title="放弃本次修改 (Esc)">取消</button>
      </div>`;

    const roleSel = bar.querySelector('.be-role-select');
    const getRole = () => (roleSel ? roleSel.value : (block.role || ''));

    const ta = document.createElement('textarea');
    const useMono = block.type === 'math' || block.type === 'table' || block.type === 'code' || block.type === 'texmeta' || (isTex && block.type === 'image');
    ta.className = `block-editor-ta${useMono ? ' mono' : ''}`;
    ta.spellcheck = false;
    ta.value = block.raw;

    const livePreview = document.createElement('div');
    livePreview.className = 'block-live-preview hidden';

    const liveExtraOmmls = extraOmmls || {};
    const liveExtraMathmls = extraMathmls || {};
    const liveExtraLatexs = extraLatexs || {};

    let tblCtrl = null;
    let tableVisualWrap = null;
    let tableErrEl = null;
    let tableVisualActive = Boolean(initialTableModel);
    let tableModel = initialTableModel;
    let wysCtrl = null;
    let wysErrEl = null;
    let wysiwygActive = false;

    function clearTableErr() {
      if (tableErrEl) { tableErrEl.textContent = ''; tableErrEl.classList.add('hidden'); }
      if (wysErrEl) { wysErrEl.textContent = ''; wysErrEl.classList.add('hidden'); }
    }

    function updateLivePreview() {
      if (wysiwygActive || tableVisualActive) { livePreview.classList.add('hidden'); return; }
      const val = ta.value;
      const hasExtra = Object.keys(liveExtraMathmls).length > 0;
      const shouldShow = block.type === 'math' || block.type === 'table' || block.type === 'caption'
        || (isDocx
          ? (Boolean(block.inlineMaths && block.inlineMaths.length) || hasExtra || DOCX_RICH_HINT_RE.test(val))
          : ((isTex && block.type !== 'texmeta' && block.type !== 'code')
            || /\$[^$\n]+\$|\\\([^\n]+?\\\)|\*\*[^*\n]+\*\*|(?<!\*)\*[^*\n]+\*(?!\*)|`[^`\n]+`|\[\d+(?:\s*[-–,，]\s*\d+)*\]/.test(val)));
      if (!shouldShow) { livePreview.classList.add('hidden'); return; }
      livePreview.classList.remove('hidden');
      const pos = (!tableVisualActive && typeof ta.selectionStart === 'number') ? ta.selectionStart : -1;
      const fake = isDocx
        ? {
            ...block,
            raw: val,
            htmlPreview: '',
            ...(block.type === 'table' ? { cellHtmlRows: null } : {}),
            hasRich: Boolean(block.hasRich || DOCX_RICH_HINT_RE.test(val)),
          }
        : { ...block, raw: val };
      const lineNo = pos >= 0 ? val.slice(0, pos).split('\n').length : 1;
      const posHint = pos >= 0
        ? (block.type === 'math' ? ` · 光标在第 ${lineNo} 行` : ` · 光标位置已蓝线标出`)
        : '';
      livePreview.innerHTML = `<div class="live-preview-label">实时排版预览${posHint}</div>${renderDocBlockHtml(fake, isTex, pos, autoEqNum, isDocx, liveExtraMathmls, liveExtraLatexs)}`;
    }

    const triggerInputRefresh = () => {
      clearTableErr();
      autoResize(ta);
      if (wysiwygActive && wysCtrl) {
        if (!wysCtrl.syncFromRaw(ta.value, getRole())) {
          wysiwygActive = false;
          wrap.classList.remove('is-wysiwyg-mode');
          wysCtrl.el.classList.add('hidden');
          ta.classList.remove('hidden');
          const modeBtn = bar.querySelector('[data-act="toggle-wysiwyg-mode"]');
          if (modeBtn) modeBtn.textContent = '所见即所得';
        }
      }
      updateLivePreview();
      if (callbacks.onLiveInput) callbacks.onLiveInput(ta.value);
    };

    const applyFmtKind = (kind) => {
      if (!showFmtGroup) return;
      if (tableVisualActive && tblCtrl) {
        tblCtrl.applyFormat(kind);
        return;
      }
      if (wysiwygActive && wysCtrl) {
        wysCtrl.applyFormat(kind);
        return;
      }
      const wrapOpts = { isDocx, isTex, blockType: block.type };
      if (isDocx) {
        if (kind === 'math') {
          if (initialTableModel) {
            applyInlineWrap(ta, '$', '$', 'x', wrapOpts);
            triggerInputRefresh();
            return;
          }
          if (wysCtrl && wysCtrl.syncFromRaw(ta.value, getRole())) {
            clearTableErr();
            wysiwygActive = true;
            wrap.classList.add('is-wysiwyg-mode');
            ta.classList.add('hidden');
            livePreview.classList.add('hidden');
            wysCtrl.el.classList.remove('hidden');
            const modeBtn = bar.querySelector('[data-act="toggle-wysiwyg-mode"]');
            if (modeBtn) modeBtn.textContent = '源码';
            wysCtrl.focus();
            wysCtrl.applyFormat('math');
          } else if (wysErrEl) {
            wysErrEl.textContent = '当前源码含未闭合标签或不受支持的 HTML，请先修正后再插入 Word 原生公式。';
            wysErrEl.classList.remove('hidden');
            ta.focus();
          }
          return;
        }
        if (kind === 'bold') applyInlineWrap(ta, '<b>', '</b>', '加粗文字', wrapOpts);
        else if (kind === 'italic') applyInlineWrap(ta, '<i>', '</i>', '斜体文字', wrapOpts);
        else if (kind === 'sup') applyInlineWrap(ta, '<sup>', '</sup>', '2', wrapOpts);
        else if (kind === 'sub') applyInlineWrap(ta, '<sub>', '</sub>', '1', wrapOpts);
      } else if (isTex) {
        if (kind === 'bold') applyInlineWrap(ta, '\\textbf{', '}', '加粗文字', wrapOpts);
        else if (kind === 'italic') applyInlineWrap(ta, '\\textit{', '}', '斜体文字', wrapOpts);
        else if (kind === 'code') applyInlineWrap(ta, '\\texttt{', '}', 'code', wrapOpts);
        else if (kind === 'math') applyInlineWrap(ta, '$', '$', 'x', wrapOpts);
      } else {
        if (kind === 'bold') applyInlineWrap(ta, '**', '**', '加粗文字', wrapOpts);
        else if (kind === 'italic') applyInlineWrap(ta, '*', '*', '斜体文字', wrapOpts);
        else if (kind === 'code') applyInlineWrap(ta, '`', '`', 'code', wrapOpts);
        else if (kind === 'math') applyInlineWrap(ta, '$', '$', 'x', wrapOpts);
      }
      triggerInputRefresh();
    };

    const syncTableToTextarea = () => {
      if (!tableModel) return;
      const rows2d = [[...tableModel.headers], ...tableModel.rows];
      ta.value = formatTableRowsAsPipe(rows2d, tableModel.aligns, isDocx);
      triggerInputRefresh();
    };

    const getDocxCellLock = (r, c) => (
      (docxCellLocks && Array.isArray(docxCellLocks[r]) && docxCellLocks[r][c]) ? String(docxCellLocks[r][c]) : ''
    );

    const showTblErr = (msg) => {
      if (!tableErrEl || !msg) return;
      tableErrEl.textContent = msg;
      tableErrEl.classList.remove('hidden');
    };

    let commitDocxTable = null;
    let commitTable = null;

    if (initialTableModel) {
      tableErrEl = document.createElement('div');
      tableErrEl.className = 'be-tbl-err hidden';
      tableErrEl.setAttribute('role', 'alert');
      ta.classList.add('hidden');
      wrap.classList.add('is-table-wysiwyg-mode');
      tblCtrl = createWysiwygTableController({
        block,
        initialModel: tableModel,
        isDocx,
        docPath,
        docxOrigRows,
        docxCellLocks,
        docxCellInlineMaths,
        liveExtraOmmls,
        liveExtraMathmls,
        liveExtraLatexs,
        getTaValue: () => ta.value,
        onSyncModel: (nextModel) => {
          tableModel = nextModel;
          syncTableToTextarea();
        },
        onCommit: (saveNow) => (commitTable ? commitTable(saveNow) : callbacks.onCommit(ta.value, saveNow, getRole())),
        onCancel: () => callbacks.onCancel(),
        onCopyFormula,
        onConvertDocxLatex,
        onTrackCommit,
        onError: showTblErr,
      });
      tableVisualWrap = tblCtrl.el;
      if (isDocx && docxOrigRows) {
        let tblBusy = false;
        let tblPromise = null;
        const formatRowsAsPipe = (rows2d) => formatTableRowsAsPipe(rows2d, tableModel && tableModel.aligns, true);
        commitDocxTable = (saveNow = false, forceOverride = false) => {
          if (tblBusy && tblPromise) return tblPromise;
          clearTableErr();
          let curRows = null;
          if (tableVisualActive && tableModel) {
            curRows = [[...tableModel.headers], ...tableModel.rows.map((r) => [...r])];
          } else {
            if (!ta.value.trim()) {
              callbacks.onCommit('', saveNow, getRole(), { forceOverwrite: forceOverride });
              return true;
            }
            const reparsed = parsePipeTableModel(ta.value, { allowEmptyBody: true, isDocx: true });
            if (!reparsed) {
              showTblErr('管道源码不符合表格规范，无法保存，请修正后重试。');
              ta.focus();
              return false;
            }
            curRows = [[...reparsed.headers], ...reparsed.rows.map((r) => [...r])];
          }
          if (curRows.length !== docxOrigRows.length || curRows.some((r, i) => r.length !== docxOrigRows[i].length)) {
            showTblErr(`Word 表格原地编辑不支持增删行列（原表 ${docxOrigRows.length}×${docxOrigRows[0].length}）。`);
            return false;
          }
          const changedCoords = [];
          for (let r = 0; r < curRows.length; r++) {
            for (let c = 0; c < curRows[r].length; c++) {
              const nv = String(curRows[r][c] ?? '');
              const ov = String(docxOrigRows[r][c] ?? '');
              if (nv !== ov) {
                const lk = getDocxCellLock(r, c);
                if (lk) {
                  showTblErr(`第 ${r + 1} 行第 ${c + 1} 列受保护只读，不可修改：${lk}`);
                  return false;
                }
                changedCoords.push([r, c]);
              }
            }
          }
          const override = Boolean(forceOverride || (callbacks.isConflictOverride && callbacks.isConflictOverride()));
          if (!changedCoords.length && !override && !Object.keys(liveExtraOmmls).length) {
            callbacks.onCancel();
            return false;
          }
          const submitRows = curRows.map((r) => [...r]);
          const spanJobs = [];
          const findSpans = typeof findDocxInlineLatexSpans === 'function' ? findDocxInlineLatexSpans : () => [];
          for (const [r, c] of changedCoords) {
            const spans = findSpans(submitRows[r][c]);
            if (spans.length) spanJobs.push({ r, c, spans });
          }
          if (!spanJobs.length || typeof onConvertDocxLatex !== 'function') {
            const submitPipe = formatRowsAsPipe(submitRows);
            ta.value = submitPipe;
            callbacks.onCommit(submitPipe, saveNow, getRole(), { rows: submitRows, forceOverwrite: override });
            return true;
          }
          const p = (async () => {
            if (spanJobs.length && typeof onConvertDocxLatex === 'function') {
              const doneBtn = bar.querySelector('[data-act="done"]');
              const saveBtn = bar.querySelector('[data-act="save"]');
              tblBusy = true;
              if (doneBtn) { doneBtn.disabled = true; doneBtn.textContent = '转换公式…'; }
              if (saveBtn) saveBtn.disabled = true;
              try {
                const texToTok = new Map();
                const allScan = submitRows.map((r) => r.join('\n')).join('\n');
                for (const job of spanJobs) {
                  for (const sp of job.spans) {
                    if (texToTok.has(sp.tex)) continue;
                    if (Object.keys(liveExtraOmmls).length >= MAX_EXTRA_OMMLS_PER_BLOCK) {
                      throw new Error(`单次表格编辑最多同时转换 ${MAX_EXTRA_OMMLS_PER_BLOCK} 个新增公式，请分批保存`);
                    }
                    let mmlFallback = '';
                    if (window.temml && typeof window.temml.renderToString === 'function') {
                      try { mmlFallback = window.temml.renderToString(sp.tex, { displayMode: false, xml: true, throwOnError: true }); } catch {}
                    }
                    const res = await onConvertDocxLatex({ latex: sp.tex, display: false, mathml: mmlFallback });
                    if (!wrap.isConnected) return false;
                    if (!res || res.ok === false || !res.ommlXml) {
                      throw new Error((res && res.error) || `公式 $${sp.tex}$ 转换失败`);
                    }
                    const tok = allocPastedMathToken(liveExtraOmmls, {}, `${allScan}\n${ta.value}`);
                    liveExtraOmmls[tok] = res.ommlXml;
                    liveExtraMathmls[tok] = res.mathml || mmlFallback || '';
                    liveExtraLatexs[tok] = sp.tex;
                    texToTok.set(sp.tex, tok);
                  }
                }
                for (const job of spanJobs) {
                  let cellStr = submitRows[job.r][job.c];
                  for (let k = job.spans.length - 1; k >= 0; k--) {
                    const sp = job.spans[k];
                    const tok = texToTok.get(sp.tex);
                    if (tok) cellStr = `${cellStr.slice(0, sp.start)}${tok}${cellStr.slice(sp.end)}`;
                  }
                  submitRows[job.r][job.c] = cellStr;
                }
              } catch (err) {
                if (!wrap.isConnected) return false;
                tblBusy = false;
                if (doneBtn) { doneBtn.disabled = false; doneBtn.textContent = '完成'; }
                if (saveBtn) saveBtn.disabled = false;
                showTblErr(`公式转换失败：${(err && err.message) ? err.message : String(err || '未知错误')}`);
                return false;
              }
            }
            const submitPipe = formatRowsAsPipe(submitRows);
            ta.value = submitPipe;
            callbacks.onCommit(submitPipe, saveNow, getRole(), { rows: submitRows, forceOverwrite: override });
            return true;
          })().finally(() => {
            tblBusy = false;
            if (tblPromise === p) tblPromise = null;
          });
          tblPromise = p;
          if (typeof onTrackCommit === 'function') onTrackCommit(p);
          return p;
        };
      }
      commitTable = (saveNow = false, forceOverride = false) => {
        const runFinish = () => {
          if (commitDocxTable) return commitDocxTable(saveNow, forceOverride);
          callbacks.onCommit(ta.value, saveNow, getRole());
          return true;
        };
        if (tableVisualActive && tblCtrl) {
          const fl = tblCtrl.flushActiveCell({ keepActive: false });
          if (fl && typeof fl.then === 'function') {
            const p = fl.then((ok) => ((!ok || !wrap.isConnected) ? false : runFinish()));
            if (typeof onTrackCommit === 'function') onTrackCommit(p);
            return p;
          }
          if (!fl) return false;
        }
        return runFinish();
      };
    } else if (canWysiwyg) {
      wysCtrl = window.PaperPaneWysiwyg.createWysiwygController({
        block,
        isDocx,
        isTex,
        docPath,
        initialRole: curRole,
        renderInlineMathHtml: (tex) => renderKatex(tex, false),
        sanitizeDocxMathHtml,
        inlineMaths: block.inlineMaths || null,
        extraOmmls: liveExtraOmmls,
        extraMathmls: liveExtraMathmls,
        extraLatexs: liveExtraLatexs,
        bodyIndex: block.bodyIndex ?? -1,
        onConvertDocxLatex,
        onAllocDocxMathToken: isDocx ? () => {
          if (Object.keys(liveExtraOmmls).length >= MAX_EXTRA_OMMLS_PER_BLOCK) {
            if (wysErrEl) {
              wysErrEl.textContent = '单段最多支持同时修改/插入 32 个公式，请先点击「完成」保存后再继续';
              wysErrEl.classList.remove('hidden');
            }
            return '';
          }
          return allocPastedMathToken(liveExtraOmmls, {}, ta.value);
        } : null,
        onError: (msg) => {
          if (wysErrEl && msg) {
            wysErrEl.textContent = msg;
            wysErrEl.classList.remove('hidden');
          }
        },
        onTrackCommit,
        onSyncToTextarea: (nextRaw) => {
          ta.value = nextRaw;
          if (callbacks.onLiveInput) callbacks.onLiveInput(ta.value);
        },
        onCommit: (saveNow) => callbacks.onCommit(ta.value, saveNow, getRole()),
        onCancel: () => callbacks.onCancel(),
        onCopyDocxChip: (info) => {
          const plain = info.latex ? `$${info.latex}$` : (info.placeholder || '');
          if (!plain) return;
          lastCopiedDocxMath = {
            plainText: plain,
            docPath,
            items: [{
              bodyIndex: info.bodyIndex,
              placeholder: info.placeholder || '',
              latex: info.latex || '',
              latexToken: plain,
              mathml: info.mathml || '',
              ommlXml: info.ommlXml || '',
            }],
          };
          if (onCopyFormula) onCopyFormula(plain);
        },
        onCopyDocxSelection: ({ plainText, items } = {}) => {
          lastCopiedDocxMath = (items && items.length) ? { plainText, docPath, items } : null;
        },
        onDocxPaste: (ev, insertTokensFn) => {
          const insertText = resolveDocxPastePayload(ev, ta.value, block, liveExtraOmmls, liveExtraMathmls, docPath);
          if (insertText === null) return false;
          ev.preventDefault();
          insertTokensFn(insertText);
          return true;
        },
      });
      if (wysCtrl) {
        wysErrEl = document.createElement('div');
        wysErrEl.className = 'be-tbl-err hidden';
        wysErrEl.setAttribute('role', 'alert');
        wysiwygActive = true;
        wrap.classList.add('is-wysiwyg-mode');
        ta.classList.add('hidden');
        if (roleSel) roleSel.addEventListener('change', () => { if (wysCtrl) wysCtrl.updateRoleClass(getRole()); });
      }
    }

    ta.addEventListener('input', triggerInputRefresh);
    if (isDocx && block.type !== 'table') {
      ta.addEventListener('paste', (e) => {
        handleDocxTextareaPaste(e, ta, block, liveExtraOmmls, liveExtraMathmls, docPath, triggerInputRefresh);
      });
    }
    ['click', 'keyup', 'mouseup', 'select', 'focus'].forEach((ev) => {
      ta.addEventListener(ev, () => requestAnimationFrame(updateLivePreview));
    });
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && isRichTextBlock) {
        const k = e.key.toLowerCase();
        if (k === 'b') { e.preventDefault(); e.stopPropagation(); applyFmtKind('bold'); return; }
        if (k === 'i') { e.preventDefault(); e.stopPropagation(); applyFmtKind('italic'); return; }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        if (commitTable) commitTable(false);
        else callbacks.onCommit(ta.value, false, getRole());
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault(); e.stopPropagation();
        if (commitTable) commitTable(true);
        else callbacks.onCommit(ta.value, true, getRole());
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); callbacks.onCancel();
      }
    });

    let committingBar = false;
    const runBarCommit = (actionFn) => {
      if (tableVisualActive && tblCtrl && tblCtrl.hasPendingPop()) {
        if (committingBar) return;
        committingBar = true;
        const p = Promise.resolve(tblCtrl.flushActiveCell({ keepActive: false })).then((ok) => {
          if (!ok || !wrap.isConnected) return;
          actionFn();
        }).finally(() => { committingBar = false; });
        if (typeof onTrackCommit === 'function') onTrackCommit(p);
        return;
      }
      if (wysiwygActive && wysCtrl && typeof wysCtrl.flushPopBeforeCommit === 'function'
          && ((typeof wysCtrl.isPopOpen === 'function' && wysCtrl.isPopOpen())
            || (typeof wysCtrl.isPopCommitting === 'function' && wysCtrl.isPopCommitting()))) {
        if (committingBar) return;
        committingBar = true;
        const p = Promise.resolve(wysCtrl.flushPopBeforeCommit()).then((ok) => {
          if (!ok || !wrap.isConnected) return;
          actionFn();
        }).finally(() => {
          committingBar = false;
        });
        if (typeof onTrackCommit === 'function') onTrackCommit(p);
        return;
      }
      actionFn();
    };

    let deleteArmed = false;
    let deleteArmTimer = null;
    const delBtn = bar.querySelector('[data-act="delete"]');
    function disarmDelete() {
      deleteArmed = false;
      clearTimeout(deleteArmTimer);
      if (delBtn) { delBtn.textContent = '删除'; delBtn.classList.remove('arming'); }
    }

    bar.addEventListener('mousedown', (e) => { if (!e.target.closest('select')) e.preventDefault(); });
    bar.addEventListener('click', (e) => {
      const fmtBtn = e.target.closest('[data-fmt]');
      if (fmtBtn) {
        applyFmtKind(fmtBtn.dataset.fmt);
        return;
      }
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act !== 'delete') disarmDelete();
      if (act === 'toggle-tbl-mode' && tableVisualWrap && tblCtrl) {
        if (tableVisualActive) {
          const fl = tblCtrl.flushActiveCell({ keepActive: false });
          const toSource = (ok) => {
            if (!ok || !wrap.isConnected) return;
            clearTableErr();
            tableVisualActive = false;
            wrap.classList.remove('is-table-wysiwyg-mode');
            tableVisualWrap.classList.add('hidden');
            ta.classList.remove('hidden');
            btn.textContent = '可视表格';
            autoResize(ta);
            ta.focus();
            updateLivePreview();
          };
          if (fl && typeof fl.then === 'function') fl.then(toSource);
          else toSource(fl);
          return;
        }
        const reparsed = parsePipeTableModel(ta.value, { allowEmptyBody: isDocx, isDocx });
        if (!reparsed) {
          if (tableErrEl) {
            tableErrEl.textContent = '当前管道源码不符合表格规范（需至少 2 列及合法分隔行 | --- | --- |，且不超过 24 列 / 80 行），请修正后再切回可视表格。';
            tableErrEl.classList.remove('hidden');
          }
          ta.focus();
          return;
        }
        clearTableErr();
        tableModel = reparsed;
        tableVisualActive = true;
        wrap.classList.add('is-table-wysiwyg-mode');
        tblCtrl.setModel(reparsed);
        ta.classList.add('hidden');
        tableVisualWrap.classList.remove('hidden');
        btn.textContent = '管道源码';
        tblCtrl.activateCell(0, 0);
        updateLivePreview();
      } else if (act === 'toggle-wysiwyg-mode' && wysCtrl) {
        if (wysiwygActive) {
          clearTableErr();
          wysCtrl.closePop();
          if (!ta.value && typeof wysCtrl.getSourceText === 'function') {
            const src = wysCtrl.getSourceText();
            if (typeof src === 'string') ta.value = src;
          }
          wysiwygActive = false;
          wrap.classList.remove('is-wysiwyg-mode');
          wysCtrl.el.classList.add('hidden');
          ta.classList.remove('hidden');
          btn.textContent = '所见即所得';
          autoResize(ta);
          updateLivePreview();
          ta.focus();
        } else {
          if (!wysCtrl.syncFromRaw(ta.value, getRole())) {
            if (wysErrEl) {
              wysErrEl.textContent = isDocx
                ? '当前源码含未闭合标签或不受支持的 HTML，请修正后再切回所见即所得。'
                : '当前源码含原生 HTML 或未配对花括号，暂保持源码视图以防丢内容。';
              wysErrEl.classList.remove('hidden');
            }
            ta.focus();
            return;
          }
          clearTableErr();
          wysiwygActive = true;
          wrap.classList.add('is-wysiwyg-mode');
          ta.classList.add('hidden');
          livePreview.classList.add('hidden');
          wysCtrl.el.classList.remove('hidden');
          btn.textContent = '源码';
          wysCtrl.focus();
        }
      } else if (act === 'done') runBarCommit(() => (commitTable ? commitTable(false) : callbacks.onCommit(ta.value, false, getRole())));
      else if (act === 'save') runBarCommit(() => (commitTable ? commitTable(true) : callbacks.onCommit(ta.value, true, getRole())));
      else if (act === 'cancel') callbacks.onCancel();
      else if (act === 'insert') runBarCommit(() => callbacks.onInsertAfter(ta.value, getRole()));
      else if (act === 'delete') {
        if (!deleteArmed) {
          deleteArmed = true;
          btn.textContent = '确认删除？';
          btn.classList.add('arming');
          clearTimeout(deleteArmTimer);
          deleteArmTimer = setTimeout(disarmDelete, 3200);
        } else {
          disarmDelete();
          callbacks.onDelete();
        }
      }
    });

    const syncFromExternalDraft = () => {
      if (wysCtrl) {
        const ok = wysCtrl.syncFromRaw(ta.value, getRole());
        if (ok) {
          clearTableErr();
        } else if (wysiwygActive) {
          wysiwygActive = false;
          wrap.classList.remove('is-wysiwyg-mode');
          wysCtrl.el.classList.add('hidden');
          ta.classList.remove('hidden');
          const modeBtn = bar.querySelector('[data-act="toggle-wysiwyg-mode"]');
          if (modeBtn) modeBtn.textContent = '所见即所得';
        }
        updateLivePreview();
        return;
      }
      if (!tableVisualWrap || !tblCtrl) return;
      const reparsed = parsePipeTableModel(ta.value, { allowEmptyBody: isDocx, isDocx });
      if (reparsed) {
        clearTableErr();
        tableModel = reparsed;
        if (tableVisualActive) {
          tblCtrl.setModel(reparsed);
          tblCtrl.activateCell(0, 0);
        }
      } else if (tableVisualActive) {
        tblCtrl.destroy();
        tableVisualActive = false;
        wrap.classList.remove('is-table-wysiwyg-mode');
        tableVisualWrap.classList.add('hidden');
        ta.classList.remove('hidden');
        const modeBtn = bar.querySelector('[data-act="toggle-tbl-mode"]');
        if (modeBtn) modeBtn.textContent = '可视表格';
      }
      updateLivePreview();
    };

    const mathRibbonEl = (!isDocx && block.type === 'math' && window.PaperPaneWysiwyg && typeof window.PaperPaneWysiwyg.buildMathSymbolRibbon === 'function')
      ? window.PaperPaneWysiwyg.buildMathSymbolRibbon(ta, triggerInputRefresh, { showMatrix: true })
      : null;

    wrap.appendChild(bar);
    if (tableErrEl) wrap.appendChild(tableErrEl);
    if (wysErrEl) wrap.appendChild(wysErrEl);
    if (tableVisualWrap) wrap.appendChild(tableVisualWrap);
    if (wysCtrl) wrap.appendChild(wysCtrl.el);
    if (mathRibbonEl) wrap.appendChild(mathRibbonEl);
    wrap.appendChild(ta);
    wrap.appendChild(livePreview);
    requestAnimationFrame(() => {
      autoResize(ta);
      updateLivePreview();
      if (tableVisualActive && tblCtrl) {
        if (clickCell && Number.isInteger(clickCell.row) && Number.isInteger(clickCell.col)) {
          const mIdx = Number.isInteger(clickCell.mathIndex) ? clickCell.mathIndex : -1;
          tblCtrl.activateCell(clickCell.row, clickCell.col, {
            clickPoint: mIdx >= 0 ? null : clickPoint,
            openMathIdx: mIdx,
          });
        } else {
          tblCtrl.activateCell(0, 0);
        }
      } else if (wysiwygActive && wysCtrl) {
        wysCtrl.focus(clickPoint);
      } else {
        ta.focus();
      }
    });
    return { wrap, ta, getRole, roleSel, updateLivePreview, syncFromExternalDraft, customCommit: commitTable, wysCtrl };
  }

  function buildFigureTagEditor(curTag, { onSave, onClose, kind = 'figure', autoFocus = true }) {
    let chosen = (curTag && curTag.status) || 'todo';
    const isBlock = kind === 'block';
    const box = document.createElement('div');
    box.className = 'fig-tag-editor is-inplace';
    box.setAttribute(isBlock ? 'data-blk-ui' : 'data-fig-ui', '1');
    const titleText = isBlock ? '段落修改标注（不写入原文件）' : '图片修改标注（不写入原文件）';
    const phText = isBlock
      ? '记下这段哪里需要修改（例如：补充对比实验数据、精简表述去 AI 味、补齐文献引用…）'
      : '记下哪里需要修改（例如：放大坐标轴字号至 10pt、换蓝灰学术配色、对齐图例基线…）';
    box.innerHTML = `
      <div class="fig-te-row">
        <span class="fig-te-title">${titleText}</span>
        <div class="fig-te-pills">
          <button type="button" class="fig-pill-btn st-todo" data-st="todo">● 待修改</button>
          <button type="button" class="fig-pill-btn st-doing" data-st="doing">◐ 修改中</button>
          <button type="button" class="fig-pill-btn st-none" data-st="none">清除标签</button>
        </div>
      </div>
      <textarea class="fig-te-ta" rows="2" placeholder="${phText}"></textarea>
      <div class="fig-te-foot">
        <span class="fig-te-hint">Ctrl+Enter 保存 · Esc 退出</span>
        <div class="fig-te-acts">
          <button type="button" class="be-btn" data-act="cancel">取消</button>
          <button type="button" class="be-btn be-primary" data-act="save">仅保存标签</button>
          <button type="button" class="be-btn be-dispatch" data-act="save-dispatch" title="保存标签并直接自动发给 AI 开启子代理修改，改完后原地弹 Diff 供采纳或拒绝">⚡ 保存并派子代理改</button>
        </div>
      </div>`;

    const ta = box.querySelector('.fig-te-ta');
    ta.value = (curTag && curTag.note) || '';
    const resizeTa = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(280, Math.max(54, ta.scrollHeight + 2))}px`;
    };
    const syncPills = () => {
      box.classList.remove('st-todo', 'st-doing', 'st-done');
      if (chosen === 'todo' || chosen === 'doing' || chosen === 'done') box.classList.add(`st-${chosen}`);
      box.querySelectorAll('.fig-pill-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.st === chosen);
      });
    };
    syncPills();
    ta.addEventListener('input', resizeTa);

    ['mousedown', 'click', 'dblclick'].forEach((ev) => box.addEventListener(ev, (e) => e.stopPropagation()));
    box.addEventListener('click', (e) => {
      const pBtn = e.target.closest('.fig-pill-btn');
      if (pBtn) {
        chosen = pBtn.dataset.st;
        syncPills();
        if (chosen === 'none') { onSave('none', ''); return; }
        ta.focus();
        return;
      }
      const aBtn = e.target.closest('[data-act]');
      if (!aBtn) return;
      if (aBtn.dataset.act === 'cancel') onClose();
      else if (aBtn.dataset.act === 'save') onSave(chosen, ta.value.trim(), false);
      else if (aBtn.dataset.act === 'save-dispatch') onSave(chosen === 'none' || chosen === 'done' ? 'todo' : chosen, ta.value.trim(), true);
    });
    box.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'Enter' || e.key.toLowerCase() === 's')) {
        e.preventDefault(); e.stopPropagation(); onSave(chosen, ta.value.trim());
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); onClose();
      }
    });
    requestAnimationFrame(() => {
      if (!box.isConnected) return;
      resizeTa();
      if (autoFocus) {
        ta.focus();
        try {
          const end = ta.value.length;
          ta.setSelectionRange(end, end);
        } catch {}
      }
    });
    return box;
  }

  window.PaperEditorUI = {
    autoResize, allocPastedMathToken, stripUnallocatedPastedMathTokens,
    resolveDocxPastePayload, handleDocxTextareaPaste,
    buildDocxDisplayMathEditor, buildEditorBox, buildFigureTagEditor,
    getLastCopiedDocxMath, setLastCopiedDocxMath,
  };
})();
