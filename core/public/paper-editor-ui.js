(function () {
  'use strict';

  const {
    TYPE_LABELS, DOCX_RICH_HINT_RE,
    sanitizeDocxMathHtml, renderDocBlockHtml, escHtml, renderKatex,
    parsePipeTableModel, serializePipeTableModel, applyInlineWrap,
  } = window.PaperBlocks || {};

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

  function buildEditorBox(block, callbacks, { isTex = false, isDocx = false, autoEqNum = 0, forceUnlock = false, extraOmmls = null, extraMathmls = null, extraLatexs = null, docPath = '', clickPoint = null, onCopyFormula = null, onConvertDocxLatex = null, onTrackCommit = null } = {}) {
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
    const initialTableModel = (block.type === 'table' && !isTex)
      ? parsePipeTableModel(block.raw, { allowEmptyBody: isDocx, isDocx })
      : null;
    const canWysiwyg = Boolean(
      !initialTableModel
      && window.PaperPaneWysiwyg
      && typeof window.PaperPaneWysiwyg.analyzeBlockForWysiwyg === 'function'
      && window.PaperPaneWysiwyg.analyzeBlockForWysiwyg(block, { isDocx, isTex }),
    );
    const docxMathBtnHtml = canWysiwyg
      ? '<button type="button" class="be-fmt-btn" data-fmt="math" title="插入 Word 原生行内公式">∑</button>'
      : '';
    const fmtGroupHtml = isRichTextBlock
      ? (isDocx
        ? `<span class="be-fmt-group" role="group" aria-label="段落快捷格式">
            <button type="button" class="be-fmt-btn" data-fmt="bold" title="加粗 (Ctrl+B)"><b>B</b></button>
            <button type="button" class="be-fmt-btn" data-fmt="italic" title="斜体 (Ctrl+I)"><i>I</i></button>
            <button type="button" class="be-fmt-btn" data-fmt="sup" title="上标 (&lt;sup&gt;)">x<sup>2</sup></button>
            <button type="button" class="be-fmt-btn" data-fmt="sub" title="下标 (&lt;sub&gt;)">x<sub>2</sub></button>
            ${docxMathBtnHtml}
          </span>`
        : `<span class="be-fmt-group" role="group" aria-label="段落快捷格式">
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
      if (wysiwygActive) { livePreview.classList.add('hidden'); return; }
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
        ? { ...block, raw: val, htmlPreview: '', hasRich: Boolean(block.hasRich || DOCX_RICH_HINT_RE.test(val)) }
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
      if (!isRichTextBlock) return;
      if (wysiwygActive && wysCtrl) {
        wysCtrl.applyFormat(kind);
        return;
      }
      const wrapOpts = { isDocx, isTex, blockType: block.type };
      if (isDocx) {
        if (kind === 'math') {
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
      ta.value = serializePipeTableModel(tableModel, { isDocx });
      triggerInputRefresh();
    };

    const focusTableCell = (r, c) => {
      if (!tableVisualWrap) return;
      const target = tableVisualWrap.querySelector(`.be-tbl-cell[data-row="${r}"][data-col="${c}"]`)
        || tableVisualWrap.querySelector('.be-tbl-cell');
      if (target) target.focus();
    };

    const renderTableVisualGrid = () => {
      if (!tableVisualWrap || !tableModel) return;
      tableVisualWrap.textContent = '';
      const ctlBar = document.createElement('div');
      ctlBar.className = 'be-tbl-bar';
      const hint = document.createElement('span');
      hint.className = 'be-tbl-hint';
      hint.textContent = isDocx
        ? `${tableModel.rows.length + 1} 行 × ${tableModel.headers.length} 列 · Word 表格原地编辑单元格，Tab 切换下一格`
        : `${tableModel.rows.length} 数据行 × ${tableModel.headers.length} 列 · 点击单元格直接编辑，Tab 切换下一格`;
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
          b.onclick = (ev) => { ev.stopPropagation(); fn(); };
          return b;
        };
        btns.appendChild(mkBtn('+ 加行', tableModel.rows.length >= 80, () => {
          tableModel.rows.push(tableModel.headers.map(() => ''));
          syncTableToTextarea();
          renderTableVisualGrid();
          focusTableCell(tableModel.rows.length, 0);
        }));
        btns.appendChild(mkBtn('删末行', tableModel.rows.length <= 1, () => {
          if (tableModel.rows.length <= 1) return;
          tableModel.rows.pop();
          syncTableToTextarea();
          renderTableVisualGrid();
          focusTableCell(tableModel.rows.length, 0);
        }));
        btns.appendChild(mkBtn('+ 加列', tableModel.headers.length >= 24, () => {
          tableModel.headers.push(`列${tableModel.headers.length + 1}`);
          tableModel.aligns.push('---');
          tableModel.rows.forEach((r) => r.push(''));
          syncTableToTextarea();
          renderTableVisualGrid();
          focusTableCell(0, tableModel.headers.length - 1);
        }));
        btns.appendChild(mkBtn('删末列', tableModel.headers.length <= 2, () => {
          if (tableModel.headers.length <= 2) return;
          tableModel.headers.pop();
          tableModel.aligns.pop();
          tableModel.rows.forEach((r) => r.pop());
          syncTableToTextarea();
          renderTableVisualGrid();
          focusTableCell(0, tableModel.headers.length - 1);
        }));
        ctlBar.appendChild(btns);
      }
      tableVisualWrap.appendChild(ctlBar);

      const scrollWrap = document.createElement('div');
      scrollWrap.className = 'be-tbl-scroll';
      const tbl = document.createElement('table');
      tbl.className = 'be-tbl-grid';
      const bindCellKeys = (inp) => {
        inp.addEventListener('keydown', (ev) => {
          if (ev.isComposing || ev.keyCode === 229) return;
          if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key === 'Enter') {
            ev.preventDefault(); ev.stopPropagation(); callbacks.onCommit(ta.value, false, getRole());
          } else if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === 's') {
            ev.preventDefault(); ev.stopPropagation(); callbacks.onCommit(ta.value, true, getRole());
          } else if (ev.key === 'Escape') {
            ev.preventDefault(); ev.stopPropagation(); callbacks.onCancel();
          }
        });
      };

      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      tableModel.headers.forEach((hv, cIdx) => {
        const th = document.createElement('th');
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'be-tbl-cell be-tbl-head-cell';
        inp.value = hv;
        inp.dataset.row = '0';
        inp.dataset.col = String(cIdx);
        inp.setAttribute('aria-label', `表头第 ${cIdx + 1} 列`);
        inp.addEventListener('input', () => { tableModel.headers[cIdx] = inp.value; syncTableToTextarea(); });
        bindCellKeys(inp);
        th.appendChild(inp);
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      tbl.appendChild(thead);

      const tbody = document.createElement('tbody');
      tableModel.rows.forEach((rowArr, rIdx) => {
        const tr = document.createElement('tr');
        tableModel.headers.forEach((_, cIdx) => {
          const td = document.createElement('td');
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'be-tbl-cell';
          inp.value = rowArr[cIdx] ?? '';
          inp.dataset.row = String(rIdx + 1);
          inp.dataset.col = String(cIdx);
          inp.setAttribute('aria-label', `第 ${rIdx + 1} 行第 ${cIdx + 1} 列`);
          inp.addEventListener('input', () => { rowArr[cIdx] = inp.value; syncTableToTextarea(); });
          bindCellKeys(inp);
          td.appendChild(inp);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      tbl.appendChild(tbody);
      scrollWrap.appendChild(tbl);
      tableVisualWrap.appendChild(scrollWrap);
    };

    if (initialTableModel) {
      tableVisualWrap = document.createElement('div');
      tableVisualWrap.className = 'be-table-visual';
      tableErrEl = document.createElement('div');
      tableErrEl.className = 'be-tbl-err hidden';
      tableErrEl.setAttribute('role', 'alert');
      ta.classList.add('hidden');
      renderTableVisualGrid();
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
        e.preventDefault(); e.stopPropagation(); callbacks.onCommit(ta.value, false, getRole());
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault(); e.stopPropagation(); callbacks.onCommit(ta.value, true, getRole());
      } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); callbacks.onCancel();
      }
    });

    let committingBar = false;
    const runBarCommit = (actionFn) => {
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
      if (act === 'toggle-tbl-mode' && tableVisualWrap) {
        if (tableVisualActive) {
          clearTableErr();
          tableVisualActive = false;
          tableVisualWrap.classList.add('hidden');
          ta.classList.remove('hidden');
          btn.textContent = '可视表格';
          autoResize(ta);
          ta.focus();
        } else {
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
          renderTableVisualGrid();
          ta.classList.add('hidden');
          tableVisualWrap.classList.remove('hidden');
          btn.textContent = '管道源码';
          focusTableCell(0, 0);
        }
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
      } else if (act === 'done') runBarCommit(() => callbacks.onCommit(ta.value, false, getRole()));
      else if (act === 'save') runBarCommit(() => callbacks.onCommit(ta.value, true, getRole()));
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
      if (!tableVisualWrap) return;
      const reparsed = parsePipeTableModel(ta.value, { allowEmptyBody: isDocx, isDocx });
      if (reparsed) {
        clearTableErr();
        tableModel = reparsed;
        if (tableVisualActive) renderTableVisualGrid();
      } else if (tableVisualActive) {
        tableVisualActive = false;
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
      if (tableVisualActive && tableVisualWrap) {
        focusTableCell(0, 0);
      } else if (wysiwygActive && wysCtrl) {
        wysCtrl.focus(clickPoint);
      } else {
        ta.focus();
      }
    });
    return { wrap, ta, getRole, roleSel, updateLivePreview, syncFromExternalDraft, wysCtrl };
  }

  function buildFigureTagEditor(curTag, { onSave, onClose, kind = 'figure', autoFocus = true }) {
    let chosen = (curTag && curTag.status) || 'todo';
    const isBlock = kind === 'block';
    const box = document.createElement('div');
    box.className = 'fig-tag-editor';
    box.setAttribute(isBlock ? 'data-blk-ui' : 'data-fig-ui', '1');
    const titleText = isBlock ? '段落/块修改标注（不写入 .md 源码）' : '图片修改标注（不写入 .md 源码）';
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
        <span class="fig-te-hint">Ctrl+Enter 保存 · Esc 关闭</span>
        <div class="fig-te-acts">
          <button type="button" class="be-btn" data-act="cancel">取消</button>
          <button type="button" class="be-btn be-primary" data-act="save">仅保存标签</button>
          <button type="button" class="be-btn be-dispatch" data-act="save-dispatch" title="保存标签并直接自动发给 AI 开启子代理修改，改完后原地弹 Diff 供采纳或拒绝">⚡ 保存并派子代理改</button>
        </div>
      </div>`;

    const ta = box.querySelector('.fig-te-ta');
    ta.value = (curTag && curTag.note) || '';
    const syncPills = () => {
      box.querySelectorAll('.fig-pill-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.st === chosen);
      });
    };
    syncPills();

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
    if (autoFocus) requestAnimationFrame(() => ta.focus());
    return box;
  }

  window.PaperEditorUI = {
    autoResize, allocPastedMathToken, stripUnallocatedPastedMathTokens,
    resolveDocxPastePayload, handleDocxTextareaPaste,
    buildDocxDisplayMathEditor, buildEditorBox, buildFigureTagEditor,
    getLastCopiedDocxMath, setLastCopiedDocxMath,
  };
})();
