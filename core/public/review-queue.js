(function () {
  const ATOMIC_DOCX_FORMULA_RE = /⟦(?:粘贴)?公式\d+⟧/y;
  const ATOMIC_DOCX_PAIR_RE = /<(b|i|sup|sub)>([^<>\n]{1,32})<\/\1>/iy;
  const ATOMIC_DOCX_TAG_RE = /<\/?(?:b|i|sup|sub)>/iy;

  function hasOddPrecedingBackslashes(s, idx) {
    let bs = 0;
    for (let k = idx - 1; k >= 0 && s[k] === '\\'; k--) bs++;
    return (bs % 2) === 1;
  }

  function hasUnescapedSeqLocal(s, seq) {
    let pos = 0;
    while (pos <= s.length - seq.length) {
      const hit = s.indexOf(seq, pos);
      if (hit < 0) return false;
      if (!hasOddPrecedingBackslashes(s, hit)) return true;
      pos = hit + 1;
    }
    return false;
  }

  function findClosingSingleLineDelimLocal(s, contentStart, closeDelim) {
    const len = closeDelim.length;
    let j = contentStart;
    while (j <= s.length - len && s[j] !== '\n' && s[j] !== '\r') {
      if (s[j] === '⟦') {
        ATOMIC_DOCX_FORMULA_RE.lastIndex = j;
        if (ATOMIC_DOCX_FORMULA_RE.test(s)) return -1;
      }
      if (s.startsWith(closeDelim, j) && !hasOddPrecedingBackslashes(s, j)) {
        return s.slice(contentStart, j).trim() ? j : -1;
      }
      j++;
    }
    return -1;
  }

  function findClosingInlineDollarLocal(s, openIdx) {
    if (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.findClosingInlineDollar === 'function') {
      return window.PaperBlocks.findClosingInlineDollar(s, openIdx);
    }
    if (openIdx < 0 || openIdx + 1 >= s.length) return -1;
    if (s[openIdx] !== '$' || hasOddPrecedingBackslashes(s, openIdx)) return -1;
    const next = s[openIdx + 1];
    if (!next || next === '$' || /\s/.test(next)) return -1;
    let j = openIdx + 1;
    while (j < s.length && s[j] !== '\n' && s[j] !== '\r') {
      if (s[j] === '⟦') {
        ATOMIC_DOCX_FORMULA_RE.lastIndex = j;
        if (ATOMIC_DOCX_FORMULA_RE.test(s)) return -1;
      }
      if (s[j] === '\\' && j + 1 < s.length && s[j + 1] !== '\n' && s[j + 1] !== '\r') { j += 2; continue; }
      if (s[j] === '$') {
        if (j > openIdx + 1 && !/\s/.test(s[j - 1]) && !/[0-9]/.test(s[j + 1] || '')) return j;
        return -1;
      }
      j++;
    }
    return -1;
  }

  function scanAtomicChunks(s) {
    const chunks = [];
    let buf = '';
    const flushBuf = () => { if (buf) { chunks.push({ atomic: false, text: buf }); buf = ''; } };
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '⟦') {
        ATOMIC_DOCX_FORMULA_RE.lastIndex = i;
        const dm = ATOMIC_DOCX_FORMULA_RE.exec(s);
        if (dm) { flushBuf(); chunks.push({ atomic: true, text: dm[0] }); i += dm[0].length - 1; continue; }
      }
      if (s[i] === '`') {
        const end = s.indexOf('`', i + 1);
        if (end > i + 1 && !s.slice(i + 1, end).includes('\n')) {
          flushBuf(); chunks.push({ atomic: true, text: s.slice(i, end + 1) }); i = end; continue;
        }
      }
      if (s[i] === '<') {
        ATOMIC_DOCX_PAIR_RE.lastIndex = i;
        const pairM = ATOMIC_DOCX_PAIR_RE.exec(s);
        if (pairM && !pairM[2].includes('$') && !pairM[2].includes('\\') && !pairM[2].includes('`')) {
          flushBuf(); chunks.push({ atomic: true, text: pairM[0] }); i += pairM[0].length - 1; continue;
        }
        ATOMIC_DOCX_TAG_RE.lastIndex = i;
        const tm = ATOMIC_DOCX_TAG_RE.exec(s);
        if (tm) { flushBuf(); chunks.push({ atomic: true, text: tm[0] }); i += tm[0].length - 1; continue; }
      }
      if (s[i] === '*' && s[i + 1] === '*') {
        const end = s.indexOf('**', i + 2);
        const inner = end > i + 2 ? s.slice(i + 2, end) : '';
        if (inner && inner.length <= 32 && !inner.includes('\n') && !inner.includes('$') && !inner.includes('\\') && !inner.includes('`')) {
          flushBuf(); chunks.push({ atomic: true, text: s.slice(i, end + 2) }); i = end + 1; continue;
        }
        flushBuf(); chunks.push({ atomic: true, text: '**' }); i++; continue;
      }
      if (s[i] === '\\' && s[i + 1] === '$' && !hasOddPrecedingBackslashes(s, i)) {
        buf += s.slice(i, i + 2);
        i++;
        continue;
      }
      if (s[i] === '$' && s[i + 1] === '$' && !hasOddPrecedingBackslashes(s, i)) {
        const end = findClosingSingleLineDelimLocal(s, i + 2, '$$');
        if (end > i + 2) { flushBuf(); chunks.push({ atomic: true, text: s.slice(i, end + 2) }); i = end + 1; continue; }
        let j = i + 2;
        while (j < s.length && s[j] === '$') j++;
        buf += s.slice(i, j);
        i = j - 1;
        continue;
      }
      if (s[i] === '\\' && s[i + 1] === '[' && !hasOddPrecedingBackslashes(s, i)) {
        const end = findClosingSingleLineDelimLocal(s, i + 2, '\\]');
        if (end > i + 2) { flushBuf(); chunks.push({ atomic: true, text: s.slice(i, end + 2) }); i = end + 1; continue; }
      }
      if (s[i] === '\\' && s[i + 1] === '(' && !hasOddPrecedingBackslashes(s, i)) {
        const end = findClosingSingleLineDelimLocal(s, i + 2, '\\)');
        if (end > i + 2) { flushBuf(); chunks.push({ atomic: true, text: s.slice(i, end + 2) }); i = end + 1; continue; }
      }
      if (s[i] === '$' && s[i + 1] !== '$') {
        const found = findClosingInlineDollarLocal(s, i);
        if (found > i + 1) { flushBuf(); chunks.push({ atomic: true, text: s.slice(i, found + 1) }); i = found; continue; }
      }
      buf += s[i];
    }
    flushBuf();
    return chunks;
  }

  function tokenizeForDiff(text, { atomicMath = false } = {}) {
    const s = String(text ?? '').replace(/\r\n/g, '\n');
    if (!atomicMath) {
      const fine = s.match(/⟦(?:公式|粘贴公式)\d+⟧|[\u4e00-\u9fff]|\\[A-Za-z]+|[A-Za-z0-9]+|\s+|[^\s]/g) || [];
      if (fine.length <= 450) return fine;
      return s.split(/(\n)/).filter(Boolean);
    }
    const chunks = scanAtomicChunks(s);
    const tokens = [];
    for (const ch of chunks) {
      if (ch.atomic) {
        tokens.push(ch.text);
      } else {
        const parts = ch.text.match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+|\s+|[^\s]/g) || [];
        for (const p of parts) tokens.push(p);
      }
    }
    if (tokens.length <= 400) return tokens;
    const coarse = [];
    for (const ch of chunks) {
      if (ch.atomic) coarse.push(ch.text);
      else for (const seg of ch.text.split(/(\n)/)) { if (seg) coarse.push(seg); }
    }
    return coarse;
  }

  function computeDiffOps(oldText, newText, { atomicMath = false } = {}) {
    const a = tokenizeForDiff(oldText, { atomicMath });
    const b = tokenizeForDiff(newText, { atomicMath });
    const n = a.length;
    const m = b.length;
    if (n * m > 160000) {
      return [
        ...(oldText ? [{ kind: 'del', text: String(oldText) }] : []),
        ...(newText ? [{ kind: 'add', text: String(newText) }] : []),
      ];
    }
    const dp = new Uint16Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        else dp[i * stride + j] = Math.max(dp[(i + 1) * stride + j], dp[i * stride + (j + 1)]);
      }
    }
    const raw = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { raw.push({ kind: 'eq', text: a[i++] }); j++; }
      else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) raw.push({ kind: 'del', text: a[i++] });
      else raw.push({ kind: 'add', text: b[j++] });
    }
    while (i < n) raw.push({ kind: 'del', text: a[i++] });
    while (j < m) raw.push({ kind: 'add', text: b[j++] });
    const merged = [];
    for (const op of raw) {
      const prev = merged[merged.length - 1];
      if (prev && prev.kind === op.kind) prev.text += op.text;
      else merged.push({ kind: op.kind, text: op.text });
    }
    return merged;
  }

  function buildInlineDiffEl(oldText, newText, opts = {}) {
    const renderSeg = (!opts || !opts.rawMode) && opts && typeof opts.renderDiffSegment === 'function'
      ? opts.renderDiffSegment
      : null;
    const atomicMath = (opts && typeof opts.atomicMath === 'boolean')
      ? opts.atomicMath
      : Boolean(renderSeg);
    const box = document.createElement('div');
    box.className = renderSeg ? 'prop-diff-box prop-diff-rendered' : 'prop-diff-box';
    const ops = computeDiffOps(oldText, newText, { atomicMath });
    if (!ops.length) {
      box.textContent = '(无文本变更)';
      return box;
    }
    for (const op of ops) {
      const sp = document.createElement('span');
      sp.className = op.kind === 'del' ? 'prop-diff-del' : (op.kind === 'add' ? 'prop-diff-add' : 'prop-diff-eq');
      if (renderSeg) sp.innerHTML = renderSeg(op.text);
      else sp.textContent = op.text;
      box.appendChild(sp);
    }
    return box;
  }

  const STATUS_LABEL = {
    pending_review: '✦ 待验收',
    accepted: '✓ 已采纳',
    rejected: '↩ 已打回',
    dismissed: '✕ 已忽略',
  };

  function isMainChatWorker(rawWorker) {
    const w = String(rawWorker || '').trim();
    return w === '主对话' || /^main[\s_-]?(?:agent|chat)$/i.test(w);
  }

  function formatWorkerSourceLabel(rawWorker) {
    const w = String(rawWorker || '').trim();
    if (!w || /^subagent$/i.test(w)) return '子代理';
    if (isMainChatWorker(w)) return '主对话提案';
    return w;
  }

  function setLabeledRichContent(el, prefixText, bodyText, renderFn) {
    el.textContent = '';
    const lbl = document.createElement('span');
    lbl.className = 'prop-note-label';
    lbl.textContent = prefixText;
    el.appendChild(lbl);
    const body = document.createElement('span');
    body.className = 'prop-note-body';
    if (typeof renderFn === 'function') body.innerHTML = renderFn(bodyText);
    else body.textContent = String(bodyText ?? '');
    el.appendChild(body);
  }

  function stripDisplayMathDelimitersLocal(text) {
    if (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.stripDisplayMathDelimiters === 'function') {
      return window.PaperBlocks.stripDisplayMathDelimiters(text);
    }
    const s = String(text ?? '').trim();
    if (s.length >= 4) {
      if (s.startsWith('$$') && s.endsWith('$$') && !hasOddPrecedingBackslashes(s, s.length - 2)) {
        const inner = s.slice(2, -2);
        if (!hasUnescapedSeqLocal(inner, '$$')) return inner.trim();
      }
      if (s.startsWith('\\[') && s.endsWith('\\]') && !hasOddPrecedingBackslashes(s, s.length - 2)) {
        const inner = s.slice(2, -2);
        if (!hasUnescapedSeqLocal(inner, '\\]')) return inner.trim();
      }
    }
    return s;
  }

  function hasInlineLatexDollar(text) {
    const src = String(text ?? '');
    if (!src.includes('$') && !src.includes('\\(') && !src.includes('\\[')) return false;
    if (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.extractInlineLatexExpressions === 'function') {
      return window.PaperBlocks.extractInlineLatexExpressions(src, { isDisplayMathBlock: false }).length > 0;
    }
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '⟦') {
        ATOMIC_DOCX_FORMULA_RE.lastIndex = i;
        const dm = ATOMIC_DOCX_FORMULA_RE.exec(src);
        if (dm) { i += dm[0].length - 1; continue; }
      }
      if (src[i] === '\\' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) { i++; continue; }
      if (src[i] === '$' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) {
        if (findClosingSingleLineDelimLocal(src, i + 2, '$$') > i + 2) return true;
        while (i + 1 < src.length && src[i + 1] === '$') i++;
        continue;
      }
      if (src[i] === '\\' && src[i + 1] === '[' && !hasOddPrecedingBackslashes(src, i)) {
        if (findClosingSingleLineDelimLocal(src, i + 2, '\\]') > i + 2) return true;
      }
      if (src[i] === '\\' && src[i + 1] === '(' && !hasOddPrecedingBackslashes(src, i)) {
        if (findClosingSingleLineDelimLocal(src, i + 2, '\\)') > i + 2) return true;
      }
      if (src[i] === '$' && src[i + 1] !== '$') {
        if (findClosingInlineDollarLocal(src, i) > i + 1) return true;
      }
    }
    return false;
  }

  function expandDocxTokensToLatexLocal(text, inlineMaths) {
    if (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.expandDocxFormulaTokensToLatex === 'function') {
      return window.PaperBlocks.expandDocxFormulaTokensToLatex(text, inlineMaths);
    }
    const src = String(text ?? '');
    if (!src || !Array.isArray(inlineMaths) || !inlineMaths.length) return src;
    const map = new Map();
    inlineMaths.forEach((im, arrIdx) => {
      if (!im) return;
      const key = String(im.idx || (arrIdx + 1));
      const tex = typeof im.latex === 'string' ? im.latex.trim() : '';
      if (tex) map.set(key, tex);
    });
    return map.size ? src.replace(/⟦公式(\d+)⟧/g, (m, k) => (map.has(k) ? `$${map.get(k)}$` : m)) : src;
  }

  function escHtmlLocal(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderDisplayMathLocal(latex, rawSource = '') {
    const clean = String(latex || '').trim();
    if (!clean) return '';
    if (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.renderKatex === 'function') {
      return window.PaperBlocks.renderKatex(clean, true, rawSource);
    }
    if (typeof window !== 'undefined' && window.temml && typeof window.temml.renderToString === 'function') {
      try {
        return `<div class="paper-math-core">${window.temml.renderToString(clean, { displayMode: true, xml: false, throwOnError: false })}</div>`;
      } catch {}
    }
    if (typeof window !== 'undefined' && window.katex && typeof window.katex.renderToString === 'function') {
      try {
        return `<div class="paper-math-core">${window.katex.renderToString(clean, { displayMode: true, throwOnError: false })}</div>`;
      } catch {}
    }
    return `<div class="paper-math-core"><code class="math-fallback">${escHtmlLocal(clean)}</code></div>`;
  }

  function sanitizeDocxMathLocal(mml) {
    if (!mml) return '';
    if (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.sanitizeDocxMathHtml === 'function') {
      return window.PaperBlocks.sanitizeDocxMathHtml(mml);
    }
    return escHtmlLocal(mml);
  }

  function canUseProposalWysiwyg(rawText, { isDocx = false, isDocxMathBlock = false, isDrawer = false, targetBlock = null } = {}) {
    if (isDrawer || isDocxMathBlock) return false;
    if (typeof window === 'undefined' || !window.PaperPaneWysiwyg || typeof window.PaperPaneWysiwyg.createWysiwygController !== 'function') {
      return false;
    }
    const blkType = (targetBlock && targetBlock.type) || 'paragraph';
    if (!['paragraph', 'heading', 'caption'].includes(blkType)) return false;
    const raw = String(rawText || '').replace(/\r\n/g, '\n');
    if (!isDocx) {
      if (/^\s*(?:```|~~~|\|.*\|.*$|\$\$|\\\[|\\begin\{)/m.test(raw)) return false;
      if (blkType === 'paragraph' && /^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s)/m.test(raw)) return false;
    }
    return true;
  }

  function createProposalTweakPanel({ prop, opts, isDocx, isDocxMathBlock, docxInlineMaths, renderPreviewFn, renderDiffSeg, getBusy, setBusy, onClose, onDraftChange }) {
    const tweakBox = document.createElement('div');
    tweakBox.className = 'prop-tweak-box';
    const ta = document.createElement('textarea');
    ta.className = 'prop-tweak-ta';
    ta.spellcheck = false;
    ta.value = prop.proposedText || '';
    ta.placeholder = '在此直接微调拟落盘文本（Ctrl+Enter 采纳，Esc 取消）…';

    const pvWrap = document.createElement('div');
    pvWrap.className = 'prop-tweak-preview hidden';
    const pvLbl = document.createElement('div');
    pvLbl.className = 'prop-tweak-preview-label';
    pvLbl.textContent = '微调实时预览 · Ctrl+Enter 直接采纳';
    const pvBody = document.createElement('div');
    pvBody.className = 'prop-tweak-preview-body';
    pvWrap.append(pvLbl, pvBody);

    const warnEl = document.createElement('div');
    warnEl.className = 'prop-tweak-warn hidden';
    warnEl.setAttribute('role', 'alert');

    const head = document.createElement('div');
    head.className = 'prop-tweak-head';
    const headLeft = document.createElement('div');
    headLeft.className = 'prop-tweak-head-left';
    const lbl = document.createElement('span');
    lbl.className = 'prop-tweak-label';
    lbl.textContent = '✎ 原地修订';
    const hint = document.createElement('span');
    hint.className = 'prop-tweak-hint';
    headLeft.append(lbl, hint);
    const tools = document.createElement('div');
    tools.className = 'prop-tweak-tools';
    head.append(headLeft, tools);

    const tcBar = document.createElement('div');
    tcBar.className = 'prop-tc-bar hidden';
    tcBar.setAttribute('role', 'toolbar');
    tcBar.setAttribute('aria-label', '单处改动快速取舍');

    const row = document.createElement('div');
    row.className = 'prop-acts';
    const btnSaveTweak = document.createElement('button');
    btnSaveTweak.type = 'button';
    btnSaveTweak.className = 'prop-btn prop-btn-accept';
    btnSaveTweak.textContent = '✓ 采纳微调版';
    const btnCancelTweak = document.createElement('button');
    btnCancelTweak.type = 'button';
    btnCancelTweak.className = 'prop-btn';
    btnCancelTweak.textContent = '取消';
    btnCancelTweak.onclick = () => { if (!getBusy()) onClose(); };
    row.append(btnSaveTweak, btnCancelTweak);

    let wysCtrl = null;
    let wysModeActive = false;
    let syncingFromWys = false;
    let fmtGroup = null;
    let modeBtn = null;
    let refreshDiffBtn = null;
    let activeTcDel = null;
    let activeTcAdd = null;

    const snipText = (s, n = 12) => {
      const t = String(s || '').replace(/\s+/g, ' ').trim();
      return t.length > n ? `${t.slice(0, n)}…` : t;
    };

    const findPairedHunk = (el) => {
      if (!el || !wysCtrl || !wysCtrl.surfaceEl.contains(el)) return { delEl: null, addEl: null };
      if (el.classList.contains('wys-tc-del')) {
        const pid = el.dataset.tcPair;
        const nxt = el.nextSibling;
        const paired = Boolean(pid && nxt && nxt.nodeType === 1 && nxt.classList.contains('wys-tc-add') && nxt.dataset.tcPair === pid);
        return { delEl: el, addEl: paired ? nxt : null };
      }
      if (el.classList.contains('wys-tc-add')) {
        const pid = el.dataset.tcPair;
        const prev = el.previousSibling;
        const paired = Boolean(pid && prev && prev.nodeType === 1 && prev.classList.contains('wys-tc-del') && prev.dataset.tcPair === pid);
        return { delEl: paired ? prev : null, addEl: el };
      }
      return { delEl: null, addEl: null };
    };

    const setActiveHunk = (delEl, addEl) => {
      if (activeTcDel) activeTcDel.classList.remove('is-tc-active');
      if (activeTcAdd) activeTcAdd.classList.remove('is-tc-active');
      activeTcDel = (delEl && delEl.isConnected) ? delEl : null;
      activeTcAdd = (addEl && addEl.isConnected) ? addEl : null;
      tcBar.textContent = '';
      if (!activeTcDel && !activeTcAdd) {
        tcBar.classList.add('hidden');
        return;
      }
      if (activeTcDel) activeTcDel.classList.add('is-tc-active');
      if (activeTcAdd) activeTcAdd.classList.add('is-tc-active');

      const info = document.createElement('span');
      info.className = 'prop-tc-info';
      const actsWrap = document.createElement('span');
      actsWrap.className = 'prop-tc-acts';
      const mkBtn = (text, cls, action) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `prop-tc-btn ${cls}`;
        b.textContent = text;
        b.dataset.tcAct = action;
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.onclick = (e) => {
          e.stopPropagation();
          if (getBusy() || !wysCtrl) return;
          const d = activeTcDel;
          const a = activeTcAdd;
          setActiveHunk(null, null);
          wysCtrl.resolveTcHunk(action, d, a);
        };
        return b;
      };
      if (activeTcDel && activeTcAdd) {
        info.textContent = `改处「${snipText(activeTcDel.textContent, 10)} → ${snipText(activeTcAdd.textContent, 10)}」`;
        actsWrap.append(
          mkBtn('↩ 用回原文', 'is-restore', 'restore'),
          mkBtn('✓ 采纳此改', 'is-keep', 'accept-add'),
          mkBtn('✕ 全删', 'is-drop', 'drop'),
        );
      } else if (activeTcDel) {
        info.textContent = `已删原文「${snipText(activeTcDel.textContent, 16)}」`;
        actsWrap.append(
          mkBtn('↩ 恢复原文', 'is-restore', 'restore'),
          mkBtn('× 确认删去', 'is-drop', 'drop'),
        );
      } else {
        info.textContent = `AI 新增「${snipText(activeTcAdd.textContent, 16)}」`;
        actsWrap.append(
          mkBtn('✕ 去掉新增', 'is-drop', 'drop'),
          mkBtn('✓ 保留为正文', 'is-keep', 'accept-add'),
        );
      }
      tcBar.append(info, actsWrap);
      tcBar.classList.remove('hidden');
    };

    const syncTweakUi = ({ skipWysSync = false } = {}) => {
      if (!ta.classList.contains('hidden')) {
        ta.style.height = 'auto';
        ta.style.height = `${Math.max(54, Math.min(240, ta.scrollHeight + 4))}px`;
      }
      const val = ta.value;
      btnSaveTweak.disabled = getBusy() || !val.trim();
      if (renderPreviewFn || renderDiffSeg) {
        pvBody.innerHTML = renderPreviewFn ? renderPreviewFn(val) : renderDiffSeg(val);
        pvWrap.classList.toggle('hidden', wysModeActive);
      } else {
        pvWrap.classList.add('hidden');
      }
      if (!skipWysSync && wysCtrl && wysModeActive) {
        if (!wysCtrl.syncFromRaw(val)) setWysMode(false, { keepFocus: false });
      }
      if (typeof onDraftChange === 'function') onDraftChange(val);
    };

    const setWysMode = (on, { clickPoint = null, keepFocus = true } = {}) => {
      warnEl.classList.add('hidden');
      warnEl.textContent = '';
      if (on && wysCtrl) {
        if (!wysCtrl.syncFromRaw(ta.value)) {
          warnEl.textContent = '当前内容含块级公式或特殊语法，已保留源码模式编辑';
          warnEl.classList.remove('hidden');
          on = false;
        }
      }
      wysModeActive = Boolean(on && wysCtrl);
      tweakBox.classList.toggle('is-wysiwyg-tweak', wysModeActive);
      if (wysCtrl) {
        if (!wysModeActive) { wysCtrl.closePop({ revert: true }); setActiveHunk(null, null); }
        wysCtrl.el.classList.toggle('hidden', !wysModeActive);
      }
      if (fmtGroup) fmtGroup.classList.toggle('hidden', !wysModeActive);
      if (refreshDiffBtn) refreshDiffBtn.classList.toggle('hidden', !wysModeActive);
      if (modeBtn) {
        modeBtn.textContent = wysModeActive ? '源码' : '可视化';
        modeBtn.title = wysModeActive ? '切换到纯文本源码编辑' : '切换回单框原地修订';
      }
      hint.textContent = wysModeActive ? '直接改字 · 点红/绿处取舍' : 'Ctrl+Enter 采纳 · Esc 取消';
      ta.classList.toggle('hidden', wysModeActive);
      syncTweakUi({ skipWysSync: true });
      if (keepFocus) {
        if (wysModeActive && wysCtrl) wysCtrl.focus(clickPoint);
        else ta.focus();
      }
    };

    if (canUseProposalWysiwyg(prop.proposedText || '', { isDocx, isDocxMathBlock, isDrawer: opts.isDrawer, targetBlock: opts.targetBlock })) {
      const tb = opts.targetBlock || {};
      const tweakBlock = {
        type: tb.type || 'paragraph',
        level: tb.level || 0,
        role: tb.role || '',
        bodyIndex: tb.bodyIndex ?? -1,
        inlineMaths: docxInlineMaths || null,
        raw: prop.proposedText || '',
      };
      wysCtrl = window.PaperPaneWysiwyg.createWysiwygController({
        block: tweakBlock,
        isDocx,
        isTex: Boolean(opts.isTex),
        allowInlineLatexInDocx: isDocx,
        commitOnSave: false,
        trackChanges: {
          baseRaw: prop.baseText || '',
          computeOps: (oldBody, newBody) => computeDiffOps(oldBody, newBody, { atomicMath: true }),
          renderDeletedHtml: renderDiffSeg ? (seg) => renderDiffSeg(seg) : null,
        },
        docPath: opts.docPath || '',
        initialRole: tweakBlock.role,
        renderInlineMathHtml: typeof opts.renderInlineMathHtml === 'function'
          ? opts.renderInlineMathHtml
          : (tex) => (renderDiffSeg ? renderDiffSeg(`$${tex}$`) : escHtmlLocal(tex)),
        sanitizeDocxMathHtml: typeof opts.sanitizeDocxMathHtml === 'function' ? opts.sanitizeDocxMathHtml : sanitizeDocxMathLocal,
        inlineMaths: docxInlineMaths || null,
        bodyIndex: tweakBlock.bodyIndex,
        onSyncToTextarea: (nextRaw) => {
          syncingFromWys = true;
          try { ta.value = nextRaw; syncTweakUi({ skipWysSync: true }); }
          finally { syncingFromWys = false; }
        },
        onCommit: () => { if (!getBusy() && !btnSaveTweak.disabled) btnSaveTweak.click(); },
        onCancel: () => { if (!getBusy()) onClose(); },
      });
    }

    if (wysCtrl) {
      wysCtrl.surfaceEl.addEventListener('click', (e) => {
        if (e.target && e.target.closest && e.target.closest('.wys-math-chip, .wys-docx-math-chip')) {
          setActiveHunk(null, null);
          return;
        }
        const delChip = e.target && e.target.closest ? e.target.closest('.wys-tc-del') : null;
        if (delChip && wysCtrl.surfaceEl.contains(delChip)) {
          e.preventDefault(); e.stopPropagation();
          const h = findPairedHunk(delChip);
          setActiveHunk(h.delEl, h.addEl);
          return;
        }
        const addSp = e.target && e.target.closest ? e.target.closest('.wys-tc-add') : null;
        if (addSp && wysCtrl.surfaceEl.contains(addSp)) {
          const h = findPairedHunk(addSp);
          setActiveHunk(h.delEl, h.addEl);
          return;
        }
        setActiveHunk(null, null);
      });
      wysCtrl.surfaceEl.addEventListener('dblclick', (e) => {
        const delChip = e.target && e.target.closest ? e.target.closest('.wys-tc-del') : null;
        if (delChip && wysCtrl.surfaceEl.contains(delChip)) {
          e.preventDefault(); e.stopPropagation();
          if (getBusy()) return;
          const h = findPairedHunk(delChip);
          setActiveHunk(null, null);
          wysCtrl.resolveTcHunk('restore', h.delEl, h.addEl);
        }
      });
      wysCtrl.surfaceEl.addEventListener('keyup', () => {
        if (!wysModeActive || wysCtrl.isPopOpen()) return;
        const sel = window.getSelection ? window.getSelection() : null;
        const anc = (sel && sel.rangeCount > 0) ? sel.anchorNode : null;
        const el = anc && (anc.nodeType === 1 ? anc : anc.parentElement);
        const addSp = el && el.closest ? el.closest('.wys-tc-add') : null;
        if (addSp && wysCtrl.surfaceEl.contains(addSp)) {
          const h = findPairedHunk(addSp);
          setActiveHunk(h.delEl, h.addEl);
        } else if (!activeTcDel || !activeTcDel.isConnected) {
          setActiveHunk(null, null);
        }
      });

      refreshDiffBtn = document.createElement('button');
      refreshDiffBtn.type = 'button';
      refreshDiffBtn.className = 'prop-tweak-mode-btn prop-tc-refresh-btn';
      refreshDiffBtn.textContent = '↺ 刷新对比';
      refreshDiffBtn.title = '按当前编辑后的正文，与原文重新标出红删/绿增';
      refreshDiffBtn.addEventListener('mousedown', (e) => e.preventDefault());
      refreshDiffBtn.onclick = () => {
        if (getBusy() || !wysModeActive) return;
        setActiveHunk(null, null);
        wysCtrl.refreshTrackChanges();
        wysCtrl.focus();
      };
      fmtGroup = document.createElement('div');
      fmtGroup.className = 'be-fmt-group';
      const fmtDefs = [
        { k: 'bold', html: '<b>B</b>', title: '加粗 (Ctrl+B)' },
        { k: 'italic', html: '<i>I</i>', title: '斜体 (Ctrl+I)' },
        { k: 'math', html: '∑', title: '插入行内公式' },
      ];
      for (const fd of fmtDefs) {
        const fb = document.createElement('button');
        fb.type = 'button';
        fb.className = 'be-fmt-btn';
        fb.innerHTML = fd.html;
        fb.title = fd.title;
        fb.addEventListener('mousedown', (e) => e.preventDefault());
        fb.onclick = () => { if (!getBusy() && wysModeActive) wysCtrl.applyFormat(fd.k); };
        fmtGroup.appendChild(fb);
      }
      modeBtn = document.createElement('button');
      modeBtn.type = 'button';
      modeBtn.className = 'prop-tweak-mode-btn';
      modeBtn.onclick = () => { if (!getBusy()) setWysMode(!wysModeActive); };
      tools.append(refreshDiffBtn, fmtGroup, modeBtn);
    }

    ta.addEventListener('input', () => { if (!syncingFromWys) syncTweakUi(); });
    ta.addEventListener('keydown', (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key === 'Enter') {
        ev.preventDefault(); ev.stopPropagation();
        if (!getBusy() && !btnSaveTweak.disabled) btnSaveTweak.click();
      } else if (ev.key === 'Escape') {
        ev.preventDefault(); ev.stopPropagation();
        if (!getBusy()) onClose();
      }
    });

    btnSaveTweak.onclick = async () => {
      if (getBusy()) return;
      setBusy(true);
      btnSaveTweak.textContent = '采纳中…';
      try {
        if (wysCtrl && wysModeActive && (wysCtrl.isPopOpen() || wysCtrl.isPopCommitting())) {
          const ok = await wysCtrl.flushPopBeforeCommit();
          if (!ok) return;
        }
        const val = ta.value;
        if (!val.trim()) return;
        const normVal = val.replace(/\r\n?/g, '\n');
        const normProp = String(prop.proposedText || '').replace(/\r\n?/g, '\n');
        const overrideVal = normVal === normProp ? undefined : val;
        if (opts.onAccept) await opts.onAccept(prop, overrideVal);
      } finally {
        btnSaveTweak.textContent = '✓ 采纳微调版';
        setBusy(false);
      }
    };

    tweakBox.appendChild(head);
    if (wysCtrl) tweakBox.appendChild(wysCtrl.el);
    tweakBox.append(tcBar, warnEl, ta, pvWrap, row);
    setWysMode(Boolean(wysCtrl), { keepFocus: false });

    return {
      el: tweakBox,
      ta,
      setBusyState: (busy) => {
        const b = Boolean(busy);
        ta.readOnly = b;
        btnSaveTweak.disabled = b || !ta.value.trim();
        btnCancelTweak.disabled = b;
        if (modeBtn) modeBtn.disabled = b;
        if (refreshDiffBtn) refreshDiffBtn.disabled = b;
        if (fmtGroup) fmtGroup.querySelectorAll('button').forEach((btn) => { btn.disabled = b; });
        tcBar.querySelectorAll('button').forEach((btn) => { btn.disabled = b; });
        if (wysCtrl && wysCtrl.surfaceEl) wysCtrl.surfaceEl.contentEditable = b ? 'false' : 'true';
      },
      focus: (clickPoint) => {
        setActiveHunk(null, null);
        if (wysCtrl && wysModeActive) {
          if (!wysCtrl.syncFromRaw(ta.value)) setWysMode(false, { keepFocus: true });
          else wysCtrl.focus(clickPoint);
        } else {
          syncTweakUi({ skipWysSync: true });
          ta.focus();
        }
      },
      getValue: () => ta.value,
      closePop: () => { setActiveHunk(null, null); if (wysCtrl) wysCtrl.closePop({ revert: true }); },
    };
  }

  function buildProposalCardEl(prop, opts = {}) {
    const isDocx = Boolean(opts.isDocx);
    const isDocxMathBlock = Boolean(isDocx && opts.isDocxMathBlock);
    const docxInlineMaths = Array.isArray(opts.docxInlineMaths) ? opts.docxInlineMaths : null;
    const isFormulaAudit = Boolean(
      prop.targetKind !== 'figure'
      && isDocx
      && (isDocxMathBlock || hasInlineLatexDollar(prop.proposedText || '')),
    );
    const fallbackRich = (typeof window !== 'undefined' && window.PaperBlocks && typeof window.PaperBlocks.renderRichSnippetHtml === 'function')
      ? window.PaperBlocks.renderRichSnippetHtml
      : ((typeof window !== 'undefined' && window.PaperEditor && typeof window.PaperEditor.renderRichSnippetHtml === 'function')
        ? window.PaperEditor.renderRichSnippetHtml
        : null);
    const renderDiffSeg = typeof opts.renderDiffSegment === 'function'
      ? opts.renderDiffSegment
      : (fallbackRich ? (t) => fallbackRich(t, { isDocx, inlineMaths: docxInlineMaths, allowDisplayMath: true, allowInlineLatex: true, allowMarkdown: !isDocx }) : null);
    const renderNoteFn = typeof opts.renderNoteHtml === 'function'
      ? opts.renderNoteHtml
      : (fallbackRich ? (t) => fallbackRich(t, { isDocx, inlineMaths: docxInlineMaths, allowDisplayMath: false, allowInlineLatex: true, allowMarkdown: true }) : null);
    const renderPreviewFn = typeof opts.renderRenderedPreview === 'function'
      ? opts.renderRenderedPreview
      : (fallbackRich && isDocx && !isDocxMathBlock
        ? (t) => fallbackRich(t, { isDocx: true, inlineMaths: docxInlineMaths, allowDisplayMath: true, allowInlineLatex: true, allowMarkdown: false })
        : null);

    const card = document.createElement('div');
    card.className = 'prop-review-card';
    card.dataset.proposalId = prop.id;
    card.addEventListener('click', (e) => e.stopPropagation());
    card.addEventListener('dblclick', (e) => e.stopPropagation());

    const head = document.createElement('div');
    head.className = 'prop-head';
    const title = document.createElement('div');
    title.className = 'prop-title';
    const badge = document.createElement('span');
    badge.className = 'prop-chip';
    badge.textContent = STATUS_LABEL[prop.status] || prop.status;
    title.appendChild(badge);
    if (isFormulaAudit) {
      const fBadge = document.createElement('span');
      fBadge.className = 'prop-chip prop-chip-formula';
      fBadge.textContent = 'ƒ 公式审计';
      fBadge.title = 'Word 公式审阅提案（采纳后自动回写为原生 Word 公式）';
      title.appendChild(fBadge);
    }
    const who = document.createElement('span');
    const tagPrefix = prop.ticketId ? `${prop.ticketId} · ` : '';
    const worker = formatWorkerSourceLabel(prop.workerLabel);
    const roundTxt = prop.round > 1 ? ` · 第 ${prop.round} 轮` : '';
    who.textContent = `${tagPrefix}${worker}${roundTxt}`;
    title.appendChild(who);
    head.appendChild(title);

    const headRight = document.createElement('div');
    headRight.className = 'prop-head-right';
    let diffSlot = null;
    let tweakPanel = null;
    let openTweakEditor = null;
    let closeTweakEditor = null;
    let cardBusy = false;
    let liveDiffTimer = null;
    let activeViewMode = (renderDiffSeg || isDocxMathBlock) ? 'rendered_diff' : 'raw_diff';
    const viewBtns = [];
    const isTweaking = () => Boolean(tweakPanel && !tweakPanel.el.classList.contains('hidden'));
    const scheduleLiveMathSync = () => {
      if (!isDocxMathBlock) return;
      clearTimeout(liveDiffTimer);
      liveDiffTimer = setTimeout(() => {
        liveDiffTimer = null;
        if (card.isConnected && isTweaking()) syncDiffSlot();
      }, 60);
    };

    const syncDiffSlot = () => {
      if (!diffSlot) return;
      const tweaking = isTweaking();
      const targetText = (tweaking && isDocxMathBlock) ? tweakPanel.getValue() : (prop.proposedText || '');
      diffSlot.classList.toggle('is-tweakable', prop.status === 'pending_review' && !tweaking);
      diffSlot.title = (prop.status === 'pending_review' && !tweaking)
        ? '双击即可原地修订（红删/绿增直接改字或取舍，Ctrl+Enter 采纳）'
        : '';
      diffSlot.textContent = '';

      if (activeViewMode === 'preview' && (renderPreviewFn || isDocxMathBlock)) {
        const pv = document.createElement('div');
        pv.className = 'prop-preview-box';
        if (renderPreviewFn) {
          pv.innerHTML = renderPreviewFn(targetText);
        } else {
          const nextTex = stripDisplayMathDelimitersLocal(targetText);
          pv.innerHTML = `<div class="paper-math-block">${renderDisplayMathLocal(nextTex, nextTex ? `$$\n${nextTex}\n$$` : '')}</div>`;
        }
        diffSlot.appendChild(pv);
      } else if (activeViewMode === 'rendered_diff' && isDocxMathBlock) {
        const stack = document.createElement('div');
        stack.className = 'prop-math-diff-stack';
        const oldBox = document.createElement('div');
        oldBox.className = 'prop-math-diff-old';
        const oldLbl = document.createElement('span');
        oldLbl.className = 'prop-math-diff-label';
        oldLbl.textContent = '原公式';
        const oldBody = document.createElement('div');
        oldBody.className = 'prop-math-diff-body';
        const origTex = stripDisplayMathDelimitersLocal(opts.docxBlockLatex || prop.baseText || '');
        oldBody.innerHTML = opts.docxBlockMathml
          ? sanitizeDocxMathLocal(opts.docxBlockMathml)
          : renderDisplayMathLocal(origTex, origTex ? `$$\n${origTex}\n$$` : '');
        oldBox.appendChild(oldLbl);
        oldBox.appendChild(oldBody);

        const newBox = document.createElement('div');
        newBox.className = 'prop-math-diff-new';
        const newLbl = document.createElement('span');
        newLbl.className = 'prop-math-diff-label';
        newLbl.textContent = tweaking ? '当前微调公式' : '改后公式';
        const newBody = document.createElement('div');
        newBody.className = 'prop-math-diff-body';
        const nextTex = stripDisplayMathDelimitersLocal(targetText);
        newBody.innerHTML = renderDisplayMathLocal(nextTex, nextTex ? `$$\n${nextTex}\n$$` : '');
        newBox.appendChild(newLbl);
        newBox.appendChild(newBody);

        stack.appendChild(oldBox);
        stack.appendChild(newBox);
        diffSlot.appendChild(stack);
      } else if (activeViewMode === 'raw_diff') {
        let oldRaw = prop.baseText || '';
        let newRaw = targetText;
        if (isDocxMathBlock) {
          oldRaw = stripDisplayMathDelimitersLocal(opts.docxBlockLatex || oldRaw);
          newRaw = stripDisplayMathDelimitersLocal(newRaw);
        } else if (isDocx && docxInlineMaths && docxInlineMaths.length) {
          oldRaw = expandDocxTokensToLatexLocal(oldRaw, docxInlineMaths);
          newRaw = expandDocxTokensToLatexLocal(newRaw, docxInlineMaths);
        }
        diffSlot.appendChild(buildInlineDiffEl(oldRaw, newRaw, {
          renderDiffSegment: null,
          atomicMath: false,
          rawMode: true,
        }));
      } else {
        diffSlot.appendChild(buildInlineDiffEl(prop.baseText || '', targetText, {
          renderDiffSegment: renderDiffSeg,
          atomicMath: true,
          rawMode: false,
        }));
      }
      for (const b of viewBtns) {
        const on = b.dataset.viewMode === activeViewMode;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    };

    if (prop.targetKind !== 'figure' && (renderDiffSeg || renderPreviewFn || isDocxMathBlock)) {
      const tabs = document.createElement('div');
      tabs.className = 'prop-view-tabs';
      tabs.setAttribute('role', 'group');
      tabs.setAttribute('aria-label', '切换提案显示模式');
      const defs = [];
      if (renderDiffSeg || isDocxMathBlock) defs.push({ id: 'rendered_diff', label: '渲染对比', title: '在红绿差异中直接渲染公式与格式' });
      if (renderPreviewFn || isDocxMathBlock) defs.push({ id: 'preview', label: '改后预览', title: '按正文排版预览修改后的完整效果' });
      defs.push({ id: 'raw_diff', label: '源码', title: '查看原始纯文本与公式源码差异' });
      for (const d of defs) {
        const tb = document.createElement('button');
        tb.type = 'button';
        tb.className = `prop-view-tab${d.id === activeViewMode ? ' is-active' : ''}`;
        tb.dataset.viewMode = d.id;
        tb.title = d.title;
        tb.textContent = d.label;
        tb.setAttribute('aria-pressed', d.id === activeViewMode ? 'true' : 'false');
        tb.onclick = (e) => {
          e.stopPropagation();
          if (cardBusy) return;
          const wasTweaking = isTweaking();
          if (wasTweaking && !isDocxMathBlock && typeof closeTweakEditor === 'function') closeTweakEditor({ notify: false });
          if (!wasTweaking && activeViewMode === d.id) return;
          activeViewMode = d.id;
          syncDiffSlot();
          if (typeof opts.onViewChange === 'function') opts.onViewChange((wasTweaking && isDocxMathBlock) ? 'tweak' : activeViewMode);
        };
        viewBtns.push(tb);
        tabs.appendChild(tb);
      }
      headRight.appendChild(tabs);
    }

    if (prop.status === 'pending_review' && Number(opts.pendingTotal) >= 2 && Number.isInteger(opts.pendingIndex)) {
      const stepWrap = document.createElement('div');
      stepWrap.className = 'prop-card-stepper';
      stepWrap.setAttribute('aria-label', '切换待验收提案');
      const cnt = document.createElement('span');
      cnt.className = 'prop-step-count';
      cnt.textContent = `${opts.pendingIndex + 1}/${opts.pendingTotal}`;
      const btnPrev = document.createElement('button');
      btnPrev.type = 'button';
      btnPrev.className = 'prop-step-btn';
      btnPrev.dataset.step = '-1';
      btnPrev.title = '上一条待验收提案 (Alt+K)';
      btnPrev.textContent = '↑';
      btnPrev.onclick = (e) => {
        e.stopPropagation();
        if (typeof opts.onStep === 'function') opts.onStep(-1, prop, opts.pendingIndex);
      };
      const btnNext = document.createElement('button');
      btnNext.type = 'button';
      btnNext.className = 'prop-step-btn';
      btnNext.dataset.step = '1';
      btnNext.title = '下一条待验收提案 (Alt+J)';
      btnNext.textContent = '↓';
      btnNext.onclick = (e) => {
        e.stopPropagation();
        if (typeof opts.onStep === 'function') opts.onStep(1, prop, opts.pendingIndex);
      };
      stepWrap.appendChild(cnt);
      stepWrap.appendChild(btnPrev);
      stepWrap.appendChild(btnNext);
      headRight.appendChild(stepWrap);
    }
    if (headRight.childNodes.length) head.appendChild(headRight);
    card.appendChild(head);

    const origTagNote = String(opts.origTagNote || '').trim();
    const normNote = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    if (origTagNote && normNote(origTagNote) !== normNote(prop.rationale)) {
      const origEl = document.createElement('div');
      origEl.className = 'prop-orig-note';
      setLabeledRichContent(origEl, '原标注：', origTagNote, renderNoteFn);
      card.appendChild(origEl);
    }

    if (prop.rationale) {
      const rat = document.createElement('div');
      rat.className = 'prop-rationale';
      setLabeledRichContent(rat, '修改说明：', prop.rationale, renderNoteFn);
      card.appendChild(rat);
    }

    if (prop.targetKind === 'figure') {
      const cmp = document.createElement('div');
      cmp.className = 'prop-fig-compare';
      const oldPane = document.createElement('div');
      oldPane.className = 'prop-fig-pane';
      const oldLbl = document.createElement('span');
      oldLbl.textContent = '原图';
      const oldImg = document.createElement('img');
      oldImg.alt = prop.relSrc || '原图';
      oldPane.appendChild(oldLbl);
      oldPane.appendChild(oldImg);
      const newPane = document.createElement('div');
      newPane.className = 'prop-fig-pane';
      const newLbl = document.createElement('span');
      newLbl.textContent = isMainChatWorker(prop.workerLabel) ? '主对话候选新图' : 'AI 候选新图';
      const newImg = document.createElement('img');
      newImg.alt = '候选新图';
      newPane.appendChild(newLbl);
      newPane.appendChild(newImg);
      cmp.appendChild(oldPane);
      cmp.appendChild(newPane);
      card.appendChild(cmp);
      if (typeof opts.loadImage === 'function') {
        if (prop.mdPath && prop.relSrc) {
          opts.loadImage(`/api/asset?base=${encodeURIComponent(prop.mdPath)}&rel=${encodeURIComponent(prop.relSrc)}&t=${Date.now()}`, oldImg);
        }
        if (prop.stagedImageName) {
          opts.loadImage(`/api/proposals/asset?id=${encodeURIComponent(prop.id)}&t=${Date.now()}`, newImg);
        }
      }
    } else {
      diffSlot = document.createElement('div');
      diffSlot.className = 'prop-diff-slot';
      if (prop.status === 'pending_review') {
        diffSlot.addEventListener('dblclick', (e) => {
          if (isTweaking() || typeof openTweakEditor !== 'function') return;
          if (e.target && e.target.closest && e.target.closest('.prop-live-diff-bar, .prop-diff-del-restorable')) return;
          e.preventDefault();
          e.stopPropagation();
          openTweakEditor({ clickPoint: { x: e.clientX, y: e.clientY } });
        });
      }
      syncDiffSlot();
      card.appendChild(diffSlot);
    }

    if (Array.isArray(prop.feedbackHistory) && prop.feedbackHistory.length) {
      const fbWrap = document.createElement('div');
      fbWrap.className = 'prop-feedback-list';
      for (const fb of prop.feedbackHistory.slice(-4)) {
        const line = document.createElement('div');
        line.className = `prop-fb-item${fb.role === 'user' ? ' from-user' : ''}`;
        setLabeledRichContent(line, `${fb.role === 'user' ? '你' : 'AI'}：`, fb.text, renderNoteFn);
        fbWrap.appendChild(line);
      }
      card.appendChild(fbWrap);
    }

    const acts = document.createElement('div');
    acts.className = 'prop-acts';
    let rejectBox = null;
    let btnTweakEl = null;
    let rejectSendAutoEl = null;
    let rejectSendOnlyEl = null;
    let rejectTaEl = null;
    let btnAccEl = null;
    let btnDisEl = null;
    let btnRejEl = null;

    const setCardBusy = (busy) => {
      cardBusy = Boolean(busy);
      if (btnAccEl) btnAccEl.disabled = cardBusy;
      if (btnTweakEl) btnTweakEl.disabled = cardBusy;
      if (btnDisEl) btnDisEl.disabled = cardBusy;
      if (btnRejEl) btnRejEl.disabled = cardBusy;
      if (tweakPanel) tweakPanel.setBusyState(cardBusy);
      if (rejectSendAutoEl) rejectSendAutoEl.disabled = cardBusy;
      if (rejectSendOnlyEl) rejectSendOnlyEl.disabled = cardBusy;
      if (rejectTaEl) rejectTaEl.readOnly = cardBusy;
    };

    if (prop.status === 'pending_review') {
      const btnAcc = document.createElement('button');
      btnAccEl = btnAcc;
      btnAcc.type = 'button';
      btnAcc.className = 'prop-btn prop-btn-accept';
      btnAcc.textContent = '✓ 采纳修改';
      btnAcc.onclick = async () => {
        if (cardBusy) return;
        setCardBusy(true);
        btnAcc.textContent = '采纳中…';
        try { if (opts.onAccept) await opts.onAccept(prop); }
        finally { btnAcc.textContent = '✓ 采纳修改'; setCardBusy(false); }
      };
      acts.appendChild(btnAcc);

      if (prop.targetKind !== 'figure') {
        closeTweakEditor = ({ notify = true } = {}) => {
          clearTimeout(liveDiffTimer);
          liveDiffTimer = null;
          if (!tweakPanel) return;
          tweakPanel.closePop();
          tweakPanel.el.classList.add('hidden');
          if (diffSlot) diffSlot.classList.remove('hidden');
          acts.classList.remove('hidden');
          syncDiffSlot();
          if (notify && typeof opts.onViewChange === 'function') opts.onViewChange(activeViewMode);
        };
        openTweakEditor = ({ clickPoint = null, toggle = false } = {}) => {
          if (cardBusy) return;
          if (rejectBox) rejectBox.classList.add('hidden');
          if (isTweaking()) {
            if (toggle) closeTweakEditor({ notify: true });
            return;
          }
          if (!tweakPanel) {
            tweakPanel = createProposalTweakPanel({
              prop, opts, isDocx, isDocxMathBlock, docxInlineMaths, renderPreviewFn, renderDiffSeg,
              getBusy: () => cardBusy,
              setBusy: setCardBusy,
              onClose: () => closeTweakEditor({ notify: true }),
              onDraftChange: () => { if (isTweaking()) scheduleLiveMathSync(); },
            });
            if (diffSlot && diffSlot.parentNode) diffSlot.parentNode.insertBefore(tweakPanel.el, diffSlot.nextSibling);
            else card.appendChild(tweakPanel.el);
          }
          if (diffSlot && !isDocxMathBlock) diffSlot.classList.add('hidden');
          acts.classList.add('hidden');
          tweakPanel.el.classList.remove('hidden');
          if (isDocxMathBlock) syncDiffSlot();
          tweakPanel.focus(clickPoint);
          if (typeof opts.onViewChange === 'function') opts.onViewChange('tweak');
        };
        const btnTweak = document.createElement('button');
        btnTweakEl = btnTweak;
        btnTweak.type = 'button';
        btnTweak.className = 'prop-btn prop-btn-tweak';
        btnTweak.textContent = '微调';
        btnTweak.title = '直接微调后再采纳落盘（也可直接双击上方提案正文进入修改）';
        btnTweak.onclick = () => openTweakEditor({ toggle: true });
        acts.appendChild(btnTweak);
      }

      const btnDis = document.createElement('button');
      btnDisEl = btnDis;
      btnDis.type = 'button';
      btnDis.className = 'prop-btn prop-btn-dismiss';
      btnDis.textContent = '不修改';
      btnDis.title = '放弃这条提案，保持原文不变';
      btnDis.onclick = async () => {
        if (cardBusy) return;
        setCardBusy(true);
        btnDis.textContent = '处理中…';
        try { if (opts.onDismiss) await opts.onDismiss(prop); }
        finally { btnDis.textContent = '不修改'; setCardBusy(false); }
      };
      acts.appendChild(btnDis);

      const btnRej = document.createElement('button');
      btnRejEl = btnRej;
      btnRej.type = 'button';
      btnRej.className = 'prop-btn prop-btn-reject';
      btnRej.textContent = '打回重改';
      btnRej.onclick = () => {
        if (cardBusy) return;
        if (tweakPanel && !tweakPanel.el.classList.contains('hidden')) {
          closeTweakEditor({ notify: true });
        }
        if (rejectBox) { rejectBox.classList.toggle('hidden'); return; }
        rejectBox = document.createElement('div');
        rejectBox.className = 'prop-reject-box';
        const ta = document.createElement('textarea');
        rejectTaEl = ta;
        ta.placeholder = '写下具体退回意见（如：保留原公式符号，只精简后半句表达）…';
        const row = document.createElement('div');
        row.className = 'prop-acts';
        const sendAuto = document.createElement('button');
        rejectSendAutoEl = sendAuto;
        sendAuto.type = 'button';
        sendAuto.className = 'prop-btn prop-btn-accept';
        sendAuto.textContent = '⚡ 打回并自动重派';
        sendAuto.onclick = async () => {
          if (cardBusy) return;
          setCardBusy(true);
          try { if (opts.onReject) await opts.onReject(prop, ta.value.trim(), true); }
          finally { setCardBusy(false); }
        };
        const sendOnly = document.createElement('button');
        rejectSendOnlyEl = sendOnly;
        sendOnly.type = 'button';
        sendOnly.className = 'prop-btn prop-btn-reject';
        sendOnly.textContent = '仅记录打回';
        sendOnly.onclick = async () => {
          if (cardBusy) return;
          setCardBusy(true);
          try { if (opts.onReject) await opts.onReject(prop, ta.value.trim(), false); }
          finally { setCardBusy(false); }
        };
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'prop-btn';
        cancel.textContent = '取消';
        cancel.onclick = () => { if (!cardBusy) rejectBox.classList.add('hidden'); };
        row.appendChild(sendAuto);
        row.appendChild(sendOnly);
        row.appendChild(cancel);
        rejectBox.appendChild(ta);
        rejectBox.appendChild(row);
        card.appendChild(rejectBox);
        ta.focus();
      };
      acts.appendChild(btnRej);
    }

    const btnDiscuss = document.createElement('button');
    btnDiscuss.type = 'button';
    btnDiscuss.className = 'prop-btn';
    btnDiscuss.textContent = '主对话细聊';
    btnDiscuss.onclick = () => { if (opts.onDiscuss) opts.onDiscuss(prop); };
    acts.appendChild(btnDiscuss);

    card.appendChild(acts);
    return card;
  }

  function computeBacktickFence(text) {
    const runs = String(text || '').match(/`+/g) || [];
    let maxLen = 2;
    for (const r of runs) {
      if (r.length > maxLen) maxLen = r.length;
    }
    return '`'.repeat(maxLen + 1);
  }

  function buildSubmitInstruction(proposalCliPath, { isDocxBlock = false } = {}) {
    const fields = isDocxBlock
      ? '`mdPath`, `targetKind`, `anchor`, `bodyIndex`, `baseText`, `proposedText`, `rationale`, `workerLabel`, `ticketId`'
      : '`mdPath`, `targetKind`, `anchor`/`relSrc`, `baseText`, `proposedText`/`proposedImagePath`, `rationale`, `workerLabel`, `ticketId`';
    const cli = proposalCliPath
      ? `；若当前环境未挂载 PaperPane MCP，请将 JSON 写入临时文件后直接运行：\`node "${proposalCliPath}" submit --json-file <tmp.json>\`（字段：${fields}）`
      : '';
    return `**严禁直接修改或覆盖原文档/原图！** 改完后统一调用 MCP \`submit_revision_proposal(...)\` 暂存提案${cli}。提交后侧栏将自动弹出原地红绿 Diff / 新旧图对比卡片，由我点击「✓ 采纳修改」或「✕ 不修改」决定是否落盘。`;
  }

  function buildModelDirectiveLine(modelId, modelLabel, { hostKind = '' } = {}) {
    const id = String(modelId || '').trim();
    if (!id || id === 'inherit') return '';
    if (/^codex:/i.test(id)) {
      if (hostKind === 'codex-app') {
        const bare = id.replace(/^codex:/i, '');
        return `> 指定执行模型：\`${bare}\`（请优先使用该模型执行本工单并提交暂存提案）`;
      }
      return `> 指定子代理执行模型：\`${id}\`（请委派给对应本机 Codex 模型执行，完成后提交暂存提案）`;
    }
    if (hostKind === 'codex-app' && /^(?:flash|flash_lite|pro)$/i.test(id)) return '';
    const cleanLabel = String(modelLabel || '').trim();
    const labelSuffix = cleanLabel && cleanLabel !== id ? `（${cleanLabel}）` : '';
    return `> 指定子代理模型：\`${id}\`${labelSuffix}（请优先使用该模型/档位开启子代理执行本工单）`;
  }

  function buildSingleTicketPrompt(item, { proposalCliPath = '', extraFeedback = '', modelId = '', modelLabel = '', hostKind = '' } = {}) {
    const isFig = item.targetKind === 'figure';
    const isDocxBlock = !isFig && (/\.docx$/i.test(String(item.mdPath || '')) || (Number.isInteger(item.bodyIndex) && item.bodyIndex >= 0));
    const lines = [
      `请开启一个**独立子代理**针对以下 1 处 PaperPane 论文标注进行修改（1-to-1 暂存提案模式）：`,
      `- 目标文档：\`${item.mdPath || ''}\``,
    ];
    const modelLine = buildModelDirectiveLine(modelId, modelLabel, { hostKind });
    if (modelLine) lines.unshift(modelLine);
    if (isFig) {
      lines.push(`- 目标插图：\`${item.relSrc || ''}\`（本机路径：\`${item.absPath || ''}\`）`);
      if (item.alt) lines.push(`- 图题说明：${item.alt}`);
      lines.push(`- 修改要求：${item.note || '（请结合图题优化版式与清晰度）'}`);
      if (item.prevRationale) lines.push(`- 上一轮修改说明（仅供参考）：${item.prevRationale}`);
      if (extraFeedback) lines.push(`- 本轮打回补充意见：${extraFeedback}`);
      lines.push('- 生成新图时请输出到临时路径（如原目录旁 `*_cand.png`），并通过 `proposedImagePath` 提交暂存提案，**不要覆盖原图**。');
    } else {
      const loc = item.startLine ? `第 ${item.startLine}${item.endLine && item.endLine !== item.startLine ? `-${item.endLine}` : ''} 行` : '';
      lines.push(`- 目标段落：anchor=\`${item.anchor || ''}\`${Number.isInteger(item.bodyIndex) && item.bodyIndex >= 0 ? ` · bodyIndex=${item.bodyIndex}` : ''}${loc ? ` · ${loc}` : ''}`);
      lines.push(`- 修改要求：${item.note || '（请优化学术表达并保持原意准确）'}`);
      if (item.prevRationale) lines.push(`- 上一轮修改说明（仅供参考）：${item.prevRationale}`);
      if (extraFeedback) lines.push(`- 本轮打回补充意见：${extraFeedback}`);
      const rawBody = item.rawText || item.baseText || '';
      if (rawBody) {
        const fence = computeBacktickFence(rawBody);
        lines.push(`- 当前原文（\`baseText\` 请原样回传以便精准 Diff 与防冲突）：\n${fence}\n${rawBody}\n${fence}`);
      }
      if (isDocxBlock) {
        const tmpl = {
          mdPath: item.mdPath || '',
          targetKind: 'block',
          anchor: item.anchor || '',
          bodyIndex: Number.isInteger(item.bodyIndex) && item.bodyIndex >= 0 ? item.bodyIndex : 0,
          baseText: '<原样原文>',
          proposedText: '<修改后文本>',
          rationale: '<修改说明>',
          workerLabel: 'subagent',
        };
        lines.push(`- Word 提交 JSON 模板（请保留 \`bodyIndex\` 以精确回写原段落）：\`${JSON.stringify(tmpl)}\``);
      }
    }
    lines.push('', buildSubmitInstruction(proposalCliPath, { isDocxBlock }));
    return lines.join('\n');
  }

  function buildDispatchPromptText(filePath, openBlocks = [], openFigs = [], rejectedProps = [], { proposalCliPath = '', modelId = '', modelLabel = '', hostKind = '' } = {}) {
    const cliQueue = proposalCliPath ? `（若无 MCP 可运行 \`node "${proposalCliPath}" queue "${filePath || ''}"\` 获取）` : '';
    const lines = [
      `请针对文档 \`${filePath || '(当前文档)'}\` 启动 **1-to-1 子代理并发修改（暂存提案模式）**：`,
      `1. 读取全部待修改工单与打回意见：优先调用 MCP \`list_revision_queue(file_path=...)\`${cliQueue}；`,
      '2. 为每一项待修改工单（段落 B* 或插图 F*）各派一个独立子代理并发处理；',
      `3. ${buildSubmitInstruction(proposalCliPath)}`,
    ];
    const modelLine = buildModelDirectiveLine(modelId, modelLabel, { hostKind });
    if (modelLine) lines.unshift(modelLine);
    if (openBlocks.length || openFigs.length || rejectedProps.length) {
      lines.push('', `当前队列：待改段落 ${openBlocks.length} 处、待改插图 ${openFigs.length} 幅、已打回待重改 ${rejectedProps.length} 条。`);
    }
    return lines.join('\n');
  }

  function normRelKey(src) {
    let s = String(src || '').trim();
    const m = s.match(/^(.*?\.(?:png|jpe?g|gif|webp|svg|bmp))(?:[?#].*)?$/i);
    s = m ? m[1] : s.split(/[?#]/)[0];
    try { s = decodeURIComponent(s); } catch {}
    return s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  }

  function normalizeTagEntries(raw, kind) {
    const out = [];
    if (!raw) return out;
    const list = Array.isArray(raw)
      ? raw.map((v, i) => [String(i), v])
      : (typeof raw === 'object' ? Object.entries(raw) : []);
    for (const [k, tag] of list) {
      if (!tag || typeof tag !== 'object') continue;
      const st = String(tag.status || '').toLowerCase();
      if (st !== 'todo' && st !== 'doing') continue;
      out.push({
        targetKind: kind,
        status: st,
        key: kind === 'figure' ? normRelKey(tag.relSrc || k) : String(tag.anchor || k),
        relSrc: kind === 'figure' ? (tag.relSrc || k) : '',
        anchor: kind === 'block' ? (tag.anchor || k) : '',
        startLine: Number(tag.startLine) || 0,
        ticketId: tag.ticketId || '',
        label: String(tag.note || tag.snippet || tag.alt || tag.relSrc || (kind === 'figure' ? '待改插图' : '待改段落')).replace(/\s+/g, ' ').trim(),
        raw: tag,
      });
    }
    return out;
  }

  function buildRailDom(mountHost, isFixed) {
    let railEl = document.getElementById('reviewRail');
    if (!railEl) {
      railEl = document.createElement('aside');
      railEl.id = 'reviewRail';
      railEl.setAttribute('aria-label', 'AI 改稿审阅与标注导览轨');
      mountHost.appendChild(railEl);
    } else if (railEl.parentElement !== mountHost) {
      mountHost.appendChild(railEl);
    }
    railEl.className = `review-rail hidden${isFixed ? ' is-fixed' : ''}`;
    railEl.innerHTML = `
      <div class="rr-popover" role="dialog" aria-label="AI 改稿审阅列表">
        <div class="rr-pop-head">
          <div class="rr-pop-title-row">
            <span id="railSummary" class="rr-summary">待验收 0 · 待改 0</span>
            <button type="button" class="rr-close-btn" title="收起浮层 (Esc)" aria-label="收起">✕</button>
          </div>
          <div class="rr-pop-controls">
            <select id="railDispatchMode" class="rr-mode-select" title="选择派发给 AI / 子代理的方式">
              <option value="main">⚡ 发给主对话</option>
              <option value="new_conv">🧵 新开子代理</option>
              <option value="comment">📎 填入输入框</option>
              <option value="copy">📋 仅复制指令</option>
            </select>
            <button type="button" id="btnRailDispatch" class="rr-act-btn rr-act-dispatch" title="派发待改标注给 AI / 子代理并发修改">⚡ 派发</button>
            <button type="button" id="btnRailAcceptAll" class="rr-act-btn rr-act-accept hidden" title="两步确认后全部原子采纳">✓ 全部采纳</button>
          </div>
        </div>
        <div class="rr-pop-list"></div>
      </div>
      <div class="rr-ticks" role="list" aria-label="快速刻度导览" title="点击固定或收起 AI 改稿审阅浮层"></div>`;
    const popHead = railEl.querySelector('.rr-pop-head');
    const modelRow = document.createElement('div');
    modelRow.className = 'rr-model-row';
    const modelSel = document.createElement('select');
    modelSel.id = 'railAgentModel';
    modelSel.className = 'rr-model-select';
    modelSel.title = '选择派发给子代理的模型/档位';
    modelSel.setAttribute('aria-label', '选择派发给子代理的模型/档位');
    const defaultOpt = document.createElement('option');
    defaultOpt.value = 'inherit';
    defaultOpt.textContent = '默认（跟随当前）';
    modelSel.appendChild(defaultOpt);
    const btnRefreshModels = document.createElement('button');
    btnRefreshModels.type = 'button';
    btnRefreshModels.id = 'btnRailRefreshModels';
    btnRefreshModels.className = 'rr-refresh-btn';
    btnRefreshModels.title = '刷新可用模型列表';
    btnRefreshModels.setAttribute('aria-label', '刷新可用模型列表');
    const refreshGlyph = document.createElement('span');
    refreshGlyph.className = 'rr-refresh-glyph';
    refreshGlyph.setAttribute('aria-hidden', 'true');
    refreshGlyph.textContent = '↻';
    btnRefreshModels.appendChild(refreshGlyph);
    modelRow.appendChild(modelSel);
    modelRow.appendChild(btnRefreshModels);
    if (popHead) popHead.appendChild(modelRow);

    const popoverEl = railEl.querySelector('.rr-popover');
    const popControlsEl = railEl.querySelector('.rr-pop-controls');
    const listEl = railEl.querySelector('.rr-pop-list');
    const filterBarEl = document.createElement('div');
    filterBarEl.className = 'rr-filter-bar hidden';
    filterBarEl.setAttribute('role', 'tablist');
    filterBarEl.setAttribute('aria-label', '右侧导览分类筛选');
    const staleBarEl = document.createElement('div');
    staleBarEl.className = 'rr-stale-bar hidden';
    staleBarEl.setAttribute('role', 'status');
    const staleTextEl = document.createElement('span');
    staleTextEl.className = 'rr-stale-text';
    staleTextEl.textContent = '发现 0 处失效锚点';
    const btnClearStale = document.createElement('button');
    btnClearStale.type = 'button';
    btnClearStale.id = 'btnRailClearStale';
    btnClearStale.className = 'rr-stale-btn hidden';
    btnClearStale.title = '一键清理当前文档所有失效提案与孤儿标签';
    btnClearStale.textContent = '🧹 清理失效锚点';
    staleBarEl.appendChild(staleTextEl);
    staleBarEl.appendChild(btnClearStale);
    if (popoverEl && listEl) {
      popoverEl.insertBefore(filterBarEl, listEl);
      popoverEl.insertBefore(staleBarEl, listEl);
    }

    return {
      railEl,
      popoverEl,
      summaryEl: railEl.querySelector('#railSummary'),
      closeBtn: railEl.querySelector('.rr-close-btn'),
      popControlsEl,
      modelRowEl: modelRow,
      modeSel: railEl.querySelector('#railDispatchMode'),
      modelSel,
      btnRefreshModels,
      btnDispatch: railEl.querySelector('#btnRailDispatch'),
      btnAcceptAll: railEl.querySelector('#btnRailAcceptAll'),
      filterBarEl,
      staleBarEl,
      staleTextEl,
      btnClearStale,
      listEl,
      ticksEl: railEl.querySelector('.rr-ticks'),
    };
  }

  function createReviewQueue(rawOpts = {}) {
    const opts = rawOpts || {};
    const badgeEl = document.getElementById('reviewBadge');
    const mountHost = opts.paperWrapEl || document.getElementById('paperWrap') || document.getElementById('paperView') || document.body;
    const prevRail = document.getElementById('reviewRail');
    if (prevRail && typeof prevRail.__rqDestroy === 'function') prevRail.__rqDestroy();
    if (mountHost && typeof mountHost.__rqDestroy === 'function') mountHost.__rqDestroy();
    let isFixed = mountHost === document.body || mountHost === document.documentElement;
    if (!isFixed && typeof window.getComputedStyle === 'function') {
      try { isFixed = /^(auto|scroll)$/i.test(window.getComputedStyle(mountHost).overflowY || ''); } catch {}
    }

    const dom = buildRailDom(mountHost, isFixed);
    const usesExternalStepper = Boolean(opts.stepperEl);
    let stepperEl = opts.stepperEl || document.getElementById('reviewMiniStepper');
    if (!stepperEl) {
      stepperEl = document.createElement('div');
      stepperEl.id = 'reviewMiniStepper';
      stepperEl.className = `review-mini-stepper hidden${isFixed ? ' is-fixed' : ''}`;
      stepperEl.setAttribute('aria-label', '待验收提案切换');
      mountHost.appendChild(stepperEl);
    } else if (!usesExternalStepper && stepperEl.parentElement !== mountHost) {
      mountHost.appendChild(stepperEl);
    }

    let items = Array.isArray(opts.items) ? opts.items : [];
    let figureTags = opts.figureTags || {};
    let blockTags = opts.blockTags || {};
    let integrityPlag = [];
    let integrityAigc = [];
    const loadSavedRailFilters = () => {
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('pp_rail_filter_v1') : '';
        if (raw) {
          const p = JSON.parse(raw);
          if (p && typeof p === 'object') {
            return {
              review: p.review !== false,
              plag: p.plag !== false,
              aigc: p.aigc !== false,
              highOnly: Boolean(p.highOnly),
            };
          }
        }
      } catch {}
      return { review: true, plag: true, aigc: true, highOnly: false };
    };
    const saveRailFilters = () => {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem('pp_rail_filter_v1', JSON.stringify(railFilters));
      } catch {}
    };
    let railFilters = loadSavedRailFilters();
    let activePendingIdx = 0;
    let activeProposalId = '';
    let activeEntryKey = '';
    let hoverOpen = false;
    let popoverPinned = false;
    let destroyed = false;
    let leaveTimer = null;
    let flashTimer = null;
    let acceptAllArmedUntil = 0;
    let acceptAllTimer = null;
    let scrollRaf = 0;
    let jumpLockUntil = 0;
    let scrollBoundEl = null;
    let cachedEntries = [];
    let cachedPending = [];
    let cachedStaleCount = 0;
    let clearStaleBusy = false;
    let agentModels = [];
    let selectedModelId = (typeof opts.getSelectedModel === 'function' && String(opts.getSelectedModel() || '').trim()) || 'inherit';
    let agentModelMeta = '';

    const MODEL_GROUP_META = {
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

    function renderModelSelect() {
      const sel = dom.modelSel;
      if (!sel) return;
      while (sel.firstChild) sel.removeChild(sel.firstChild);
      const list = Array.isArray(agentModels) && agentModels.length
        ? agentModels
        : [{ id: 'inherit', label: '默认（跟随当前）', group: 'default' }];
      const seen = new Set();
      const buckets = new Map();
      const appendOpt = (parent, item) => {
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = item.label || item.shortLabel || item.id;
        if (item.desc) opt.title = item.desc;
        parent.appendChild(opt);
      };
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const id = String(raw.id || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (id === 'inherit') {
          appendOpt(sel, { ...raw, id, label: raw.label || '默认（跟随当前）' });
          continue;
        }
        const gKey = String(raw.group || 'tier').trim().toLowerCase();
        const meta = MODEL_GROUP_META[gKey] || { order: 5, title: raw.group || '其他模型' };
        const bucketKey = `${meta.order}:${meta.title}`;
        if (!buckets.has(bucketKey)) buckets.set(bucketKey, { order: meta.order, title: meta.title, items: [] });
        buckets.get(bucketKey).items.push({ ...raw, id });
      }
      const orderedBuckets = Array.from(buckets.values()).sort((a, b) => a.order - b.order);
      for (const b of orderedBuckets) {
        const grp = document.createElement('optgroup');
        grp.label = b.title;
        for (const item of b.items) appendOpt(grp, item);
        sel.appendChild(grp);
      }
      if (selectedModelId && !seen.has(selectedModelId)) {
        appendOpt(sel, { id: selectedModelId, label: selectedModelId });
      }
      sel.value = selectedModelId || 'inherit';
      sel.title = agentModelMeta ? `选择派发给子代理的模型/档位 · ${agentModelMeta}` : '选择派发给子代理的模型/档位';
    }

    function getSheetEl() {
      return opts.sheetEl || document.getElementById('paperSheet');
    }

    function findCardElById(id) {
      const sheet = getSheetEl();
      if (!sheet || !id) return null;
      const cards = sheet.querySelectorAll('.prop-review-card');
      for (const c of cards) {
        if (c.dataset.proposalId === id) return c;
      }
      return null;
    }

    function isPaperSheetActiveAndMounted() {
      const sheet = getSheetEl();
      if (!sheet) return false;
      if (typeof opts.isPaperMode === 'function' && !opts.isPaperMode()) return false;
      if (typeof sheet.closest === 'function') {
        const pane = sheet.closest('#paperView, .pane-view');
        if (pane && pane.classList && !pane.classList.contains('active')) return false;
      }
      if (typeof sheet.querySelector === 'function' && !sheet.querySelector('.paper-block, .paper-empty')) {
        return false;
      }
      return true;
    }

    function isPendingPropStale(prop) {
      if (!prop || prop.status !== 'pending_review') return false;
      if (!isPaperSheetActiveAndMounted()) return false;
      if (findCardElById(prop.id)) return false;
      const sheet = getSheetEl();
      if (sheet && typeof sheet.querySelectorAll === 'function') {
        const editingBlocks = sheet.querySelectorAll('.paper-block.editing');
        for (const el of editingBlocks) {
          if (prop.targetKind === 'figure') {
            const pRel = normRelKey(prop.relSrc || '');
            const eRel = normRelKey((el.dataset && el.dataset.figRel) || '');
            if (pRel && eRel && pRel === eRel) return false;
          } else {
            const eAnchor = (el.dataset && el.dataset.anchor) || '';
            if (prop.anchor && eAnchor && eAnchor === prop.anchor) return false;
            const eBodyIdx = Number(el.dataset && el.dataset.bodyIndex);
            if (Number.isInteger(prop.bodyIndex) && prop.bodyIndex >= 0 && Number.isInteger(eBodyIdx) && eBodyIdx === prop.bodyIndex) {
              return false;
            }
          }
        }
      }
      return true;
    }

    function getOrderedPending() {
      const pending = items.filter((x) => x && x.status === 'pending_review');
      if (!pending.length) return [];
      const sheet = getSheetEl();
      const cardOrder = new Map();
      if (sheet) {
        Array.from(sheet.querySelectorAll('.prop-review-card')).forEach((el, idx) => {
          if (el.dataset.proposalId) cardOrder.set(el.dataset.proposalId, { idx, el });
        });
      }
      return pending
        .map((prop, origIdx) => {
          const hit = cardOrder.get(prop.id);
          return { prop, origIdx, domIdx: hit ? hit.idx : 1e9 + origIdx, cardEl: hit ? hit.el : null };
        })
        .sort((a, b) => a.domIdx - b.domIdx);
    }

    function buildRailEntries() {
      const ordered = getOrderedPending();
      const rejected = items.filter((x) => x && x.status === 'rejected');
      const coveredFigs = new Set();
      const coveredBlocks = new Set();
      for (const p of [...ordered.map((x) => x.prop), ...rejected]) {
        if (p.targetKind === 'figure' && p.relSrc) coveredFigs.add(normRelKey(p.relSrc));
        else if (p.anchor) coveredBlocks.add(p.anchor);
      }

      const sheet = getSheetEl();
      const blockOrder = new Map();
      const bodyIdxOrder = new Map();
      const figOrder = new Map();
      const blockElOrder = new Map();
      if (sheet) {
        Array.from(sheet.querySelectorAll('.paper-block')).forEach((el, idx) => {
          blockElOrder.set(el, idx);
          if (el.dataset.anchor) blockOrder.set(el.dataset.anchor, idx);
          if (el.dataset.figRel) figOrder.set(el.dataset.figRel, idx);
          if (el.dataset.bodyIndex !== undefined && el.dataset.bodyIndex !== '') {
            const bi = Number(el.dataset.bodyIndex);
            if (Number.isInteger(bi) && bi >= 0 && !bodyIdxOrder.has(bi)) bodyIdxOrder.set(bi, idx);
          }
        });
      }
      const resolvePropDocOrd = (prop, cardEl, fallbackOrd) => {
        if (cardEl && typeof cardEl.closest === 'function') {
          const host = cardEl.closest('.paper-block');
          if (host && blockElOrder.has(host)) return blockElOrder.get(host);
        }
        if (prop) {
          if (prop.targetKind === 'figure' && prop.relSrc) {
            const rk = normRelKey(prop.relSrc);
            if (rk && figOrder.has(rk)) return figOrder.get(rk);
          }
          if (prop.anchor && blockOrder.has(prop.anchor)) return blockOrder.get(prop.anchor);
          if (Number.isInteger(prop.bodyIndex) && bodyIdxOrder.has(prop.bodyIndex)) return bodyIdxOrder.get(prop.bodyIndex);
        }
        return fallbackOrd;
      };

      const entries = [];
      let staleCount = 0;
      ordered.forEach(({ prop, cardEl }, i) => {
        const isStale = isPendingPropStale(prop);
        if (isStale) staleCount++;
        const fallbackTicket = isMainChatWorker(prop.workerLabel)
          ? '主对话'
          : `${prop.targetKind === 'figure' ? 'F' : 'B'}${i + 1}`;
        const snippet = prop.rationale || prop.proposedText || prop.baseText || prop.relSrc || '待审阅提案';
        entries.push({
          key: `prop:${prop.id}`,
          kind: 'proposal',
          tickKind: 'pending',
          isStale,
          pendingIdx: i,
          docOrd: isStale ? (1e9 + i) : resolvePropDocOrd(prop, cardEl, 1e9 + i),
          kindOrd: 0,
          ticketId: prop.ticketId || fallbackTicket,
          label: String(snippet).replace(/\s+/g, ' ').trim(),
          prop,
        });
      });

      rejected.forEach((prop, i) => {
        const fbs = Array.isArray(prop.feedbackHistory) ? prop.feedbackHistory : [];
        const lastFb = fbs.length ? fbs[fbs.length - 1].text : '';
        entries.push({
          key: `prop:${prop.id}`,
          kind: 'proposal',
          tickKind: 'rejected',
          pendingIdx: -1,
          docOrd: resolvePropDocOrd(prop, null, 1e8 + i),
          kindOrd: 1,
          ticketId: prop.ticketId || `R${i + 1}`,
          label: String(lastFb || prop.rationale || prop.relSrc || '已打回待重改').replace(/\s+/g, ' ').trim(),
          prop,
        });
      });

      const pendingBlks = normalizeTagEntries(blockTags, 'block').filter((t) => !coveredBlocks.has(t.anchor));
      const pendingFigs = normalizeTagEntries(figureTags, 'figure').filter((t) => !coveredFigs.has(t.key));
      const mergedTags = [
        ...pendingBlks.map((t, i) => ({ ...t, ord: blockOrder.has(t.anchor) ? blockOrder.get(t.anchor) : (1e6 + (t.startLine || i)) })),
        ...pendingFigs.map((t, i) => ({ ...t, ord: figOrder.has(t.key) ? figOrder.get(t.key) : (1e6 + 5e4 + i) })),
      ].sort((a, b) => a.ord - b.ord);

      let bSeq = 0;
      let fSeq = 0;
      for (const t of mergedTags) {
        const badge = t.ticketId || (t.targetKind === 'figure' ? `F${++fSeq}` : `B${++bSeq}`);
        entries.push({
          key: `tag:${t.targetKind}:${t.key}`,
          kind: 'tag',
          tickKind: t.status === 'doing' ? 'doing' : 'todo',
          pendingIdx: -1,
          docOrd: t.ord,
          kindOrd: 2,
          ticketId: badge,
          label: t.label,
          targetKind: t.targetKind,
          anchor: t.anchor,
          relSrc: t.relSrc,
          relKey: t.key,
          tagPayload: t,
        });
      }

      const resolveIntegrityOrd = (item, fallbackOrd) => {
        if (item && item.anchor && blockOrder.has(item.anchor)) return blockOrder.get(item.anchor);
        if (item && Number.isInteger(item.bodyIndex) && item.bodyIndex >= 0 && bodyIdxOrder.has(item.bodyIndex)) {
          return bodyIdxOrder.get(item.bodyIndex);
        }
        if (item && Number.isInteger(item.blockIdx) && item.blockIdx >= 0) return item.blockIdx;
        return fallbackOrd;
      };

      const cleanCardSnippet = (s) => String(s || '').replace(/⟦(?:粘贴)?公式\d+⟧/g, '[公式]').replace(/\s+/g, ' ').trim();

      integrityPlag.forEach((p, i) => {
        if (!p || typeof p !== 'object') return;
        const ratioNum = Number(p.ratio) || 0;
        const pct = Math.round(ratioNum * 100);
        const badge = p.hasOfficialReport ? '报告标红' : (pct > 0 ? `查重 ${pct}%` : '查重命中');
        const snippet = cleanCardSnippet(p.snippet || (p.topHit && p.topHit.matchedText) || '相似段落');
        entries.push({
          key: `plag:${p.key || p.anchor || p.blockIdx || i}`,
          kind: 'integrity_plag',
          tickKind: 'plag',
          isHigh: Boolean(p.hasOfficialReport || ratioNum >= 0.30),
          pendingIdx: -1,
          docOrd: resolveIntegrityOrd(p, 2e6 + i),
          kindOrd: 3,
          ticketId: badge,
          subMeta: String(p.topSource || '').trim(),
          label: snippet,
          anchor: String(p.anchor || ''),
          blockIdx: Number.isInteger(p.blockIdx) ? p.blockIdx : -1,
          bodyIndex: Number.isInteger(p.bodyIndex) && p.bodyIndex >= 0 ? p.bodyIndex : null,
          integrityPayload: p,
        });
      });

      integrityAigc.forEach((a, i) => {
        if (!a || typeof a !== 'object') return;
        const pct = Math.round((Number(a.score) || 0) * 100);
        const isHigh = String(a.level || '').toLowerCase() === 'high';
        const badge = isHigh ? (pct > 0 ? `AI高危 ${pct}%` : 'AI高危') : (pct > 0 ? `AI中危 ${pct}%` : 'AI中危');
        const clicheHint = Array.isArray(a.cliches) && a.cliches.length
          ? `套话：${a.cliches.slice(0, 2).join('、')}`
          : '';
        const snippet = cleanCardSnippet(a.snippet || 'AI 风险段落');
        entries.push({
          key: `aigc:${a.key || a.anchor || a.blockIdx || i}`,
          kind: 'integrity_aigc',
          tickKind: 'aigc',
          isHigh,
          pendingIdx: -1,
          docOrd: resolveIntegrityOrd(a, 2e6 + 5e4 + i),
          kindOrd: 4,
          ticketId: badge,
          subMeta: clicheHint,
          label: snippet,
          anchor: String(a.anchor || ''),
          blockIdx: Number.isInteger(a.blockIdx) ? a.blockIdx : -1,
          bodyIndex: Number.isInteger(a.bodyIndex) && a.bodyIndex >= 0 ? a.bodyIndex : null,
          integrityPayload: a,
        });
      });

      entries.sort((a, b) => (a.docOrd - b.docOrd) || (a.kindOrd - b.kindOrd));
      return {
        ordered,
        rejectedCount: rejected.length,
        pendingTagCount: mergedTags.length,
        plagCount: integrityPlag.length,
        aigcCount: integrityAigc.length,
        staleCount,
        entries,
      };
    }

    function resetAcceptAllBtn(pendingCount) {
      acceptAllArmedUntil = 0;
      clearTimeout(acceptAllTimer);
      if (!dom.btnAcceptAll) return;
      dom.btnAcceptAll.classList.toggle('hidden', pendingCount === 0);
      dom.btnAcceptAll.classList.remove('btn-danger-armed');
      dom.btnAcceptAll.textContent = pendingCount > 1 ? `✓ 全部采纳 (${pendingCount})` : '✓ 全部采纳';
    }

    function syncPopoverOpenClass() {
      const openNow = hoverOpen || popoverPinned;
      dom.railEl.classList.toggle('is-open', openNow);
      dom.railEl.classList.toggle('is-pinned', popoverPinned);
      const hasAny = cachedEntries.length > 0;
      dom.railEl.classList.toggle('hidden', !hasAny && !popoverPinned);
    }

    function updateStepperUi() {
      const n = cachedPending.length;
      if (!stepperEl) return;
      if (n === 0) {
        stepperEl.classList.add('hidden');
        stepperEl.innerHTML = '';
        return;
      }
      const cur = Math.max(0, Math.min(activePendingIdx, n - 1));
      stepperEl.classList.remove('hidden');
      if (!stepperEl.querySelector('.rr-step-label')) {
        stepperEl.innerHTML = `
          <button type="button" class="rr-step-label" title="定位当前待验收提案">${cur + 1}/${n}</button>
          <button type="button" class="rr-step-btn" data-step="-1" title="上一条待验收提案 (Alt+K)">↑</button>
          <button type="button" class="rr-step-btn" data-step="1" title="下一条待验收提案 (Alt+J)">↓</button>`;
        stepperEl.onclick = (e) => {
          e.stopPropagation();
          const btn = e.target.closest('.rr-step-btn');
          if (btn) { jumpRelative(Number(btn.dataset.step) || 1); return; }
          if (e.target.closest('.rr-step-label')) jumpToIndex(activePendingIdx);
        };
      } else {
        const lbl = stepperEl.querySelector('.rr-step-label');
        if (lbl) lbl.textContent = `${cur + 1}/${n}`;
      }
    }

    function updateActiveVisuals() {
      let activeTick = null;
      dom.ticksEl.querySelectorAll('.rr-tick').forEach((el) => {
        const isAct = Boolean(activeEntryKey && el.dataset.entryKey === activeEntryKey);
        el.classList.toggle('is-active', isAct);
        if (isAct) activeTick = el;
      });
      dom.listEl.querySelectorAll('.rr-row').forEach((el) => {
        el.classList.toggle('is-active', Boolean(activeEntryKey && el.dataset.entryKey === activeEntryKey));
      });
      if (activeTick && typeof activeTick.scrollIntoView === 'function' && dom.ticksEl.scrollHeight > dom.ticksEl.clientHeight) {
        activeTick.scrollIntoView({ block: 'nearest' });
      }
      updateStepperUi();
    }

    function getScrollContainer() {
      const sheet = getSheetEl();
      if (sheet && typeof sheet.closest === 'function') {
        const sc = sheet.closest('.paper-canvas');
        if (sc) return sc;
      }
      return typeof document !== 'undefined' ? document.getElementById('paperCanvas') : null;
    }

    function resolveEntryTargetEl(entry, sheet) {
      if (!entry || !sheet) return null;
      if (entry.kind === 'proposal' && entry.prop) {
        const card = findCardElById(entry.prop.id);
        if (card) return card;
        const blocks = Array.from(sheet.querySelectorAll('.paper-block'));
        if (entry.prop.targetKind === 'figure' && entry.prop.relSrc) {
          const rk = normRelKey(entry.prop.relSrc);
          const hit = blocks.find((n) => n.dataset.figRel === rk);
          if (hit) return hit;
        }
        if (entry.prop.anchor) {
          const hit = blocks.find((n) => n.dataset.anchor === entry.prop.anchor);
          if (hit) return hit;
        }
        if (Number.isInteger(entry.prop.bodyIndex) && entry.prop.bodyIndex >= 0) {
          const hit = blocks.find((n) => Number(n.dataset.bodyIndex) === entry.prop.bodyIndex);
          if (hit) return hit;
        }
        return null;
      }
      if (entry.kind === 'integrity_plag' || entry.kind === 'integrity_aigc') {
        const blocks = Array.from(sheet.querySelectorAll('.paper-block'));
        if (entry.anchor) {
          const hit = blocks.find((n) => n.dataset.anchor === entry.anchor);
          if (hit) return hit;
        }
        if (Number.isInteger(entry.bodyIndex) && entry.bodyIndex >= 0) {
          const hit = blocks.find((n) => Number(n.dataset.bodyIndex) === entry.bodyIndex);
          if (hit) return hit;
        }
        if (Number.isInteger(entry.blockIdx) && entry.blockIdx >= 0) {
          const hit = blocks.find((n) => Number(n.dataset.idx) === entry.blockIdx);
          if (hit) return hit;
        }
        return null;
      }
      const blocks = Array.from(sheet.querySelectorAll('.paper-block'));
      let hit = null;
      if (entry.targetKind === 'figure' && entry.relKey) {
        hit = blocks.find((n) => n.dataset.figRel === entry.relKey) || null;
      } else if (entry.anchor) {
        hit = blocks.find((n) => n.dataset.anchor === entry.anchor) || null;
      }
      return hit;
    }

    function syncActiveFromScroll({ force = false } = {}) {
      if (destroyed || !cachedEntries.length || !isPaperSheetActiveAndMounted()) return;
      if (!force && Date.now() < jumpLockUntil) return;
      const sheet = getSheetEl();
      const sc = getScrollContainer();
      if (!sheet || !sc || typeof sc.getBoundingClientRect !== 'function') return;
      const sr = sc.getBoundingClientRect();
      if (!sr || sr.height <= 0) return;
      const atTop = sc.scrollTop <= 8;
      const atBottom = sc.scrollHeight > sc.clientHeight + 8 && (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 8);
      const focusY = sr.top + sr.height * (atTop ? 0.22 : (atBottom ? 0.72 : 0.38));

      let bestEntry = null;
      let bestEdgeDist = Infinity;
      let bestCenterDist = Infinity;
      for (const entry of cachedEntries) {
        if (!matchesRailFilter(entry)) continue;
        const el = resolveEntryTargetEl(entry, sheet);
        if (!el || typeof el.getBoundingClientRect !== 'function') continue;
        const r = el.getBoundingClientRect();
        if (!r || r.height <= 0) continue;
        const edgeDist = (focusY >= r.top && focusY <= r.bottom)
          ? 0
          : Math.min(Math.abs(focusY - r.top), Math.abs(focusY - r.bottom));
        const centerDist = Math.abs(focusY - (r.top + r.height / 2));
        if (edgeDist < bestEdgeDist - 0.5 || (Math.abs(edgeDist - bestEdgeDist) <= 0.5 && centerDist < bestCenterDist)) {
          bestEdgeDist = edgeDist;
          bestCenterDist = centerDist;
          bestEntry = entry;
        }
      }
      if (!bestEntry) return;
      const changed = bestEntry.key !== activeEntryKey;
      if (changed) {
        activeEntryKey = bestEntry.key;
        if (bestEntry.kind === 'proposal' && bestEntry.tickKind === 'pending' && bestEntry.pendingIdx >= 0) {
          activePendingIdx = bestEntry.pendingIdx;
          activeProposalId = bestEntry.prop.id;
        }
        updateActiveVisuals();
      }
    }

    function scheduleScrollSync() {
      if (destroyed || scrollRaf) return;
      const run = () => {
        scrollRaf = 0;
        syncActiveFromScroll({ force: false });
      };
      scrollRaf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
    }

    function ensureScrollListener() {
      const sc = getScrollContainer();
      if (sc === scrollBoundEl) return;
      if (scrollBoundEl) scrollBoundEl.removeEventListener('scroll', scheduleScrollSync);
      scrollBoundEl = sc;
      if (scrollBoundEl) scrollBoundEl.addEventListener('scroll', scheduleScrollSync, { passive: true });
    }

    function matchesRailFilter(entry) {
      if (entry.kind === 'integrity_plag') {
        if (!railFilters.plag) return false;
        if (railFilters.highOnly && !entry.isHigh) return false;
        return true;
      }
      if (entry.kind === 'integrity_aigc') {
        if (!railFilters.aigc) return false;
        if (railFilters.highOnly && !entry.isHigh) return false;
        return true;
      }
      return Boolean(railFilters.review);
    }

    function notifyVisibilityFilters(hasIntegrity) {
      if (typeof opts.onVisibilityFilterChange === 'function') {
        try {
          opts.onVisibilityFilterChange({
            review: Boolean(railFilters.review),
            plag: Boolean(railFilters.plag),
            aigc: Boolean(railFilters.aigc),
            highOnly: Boolean(railFilters.highOnly),
            hasIntegrity: Boolean(hasIntegrity),
          });
        } catch {}
      }
    }

    function renderFilterBar(reviewCount, plagCount, aigcCount) {
      const bar = dom.filterBarEl;
      if (!bar) return;
      const hasIntegrity = plagCount > 0 || aigcCount > 0;
      bar.classList.toggle('hidden', !hasIntegrity);
      while (bar.firstChild) bar.removeChild(bar.firstChild);
      if (!hasIntegrity) {
        notifyVisibilityFilters(false);
        return;
      }
      const toggles = [];
      if (reviewCount > 0) toggles.push({ key: 'review', label: `审阅 ${reviewCount}`, cls: 'is-review', tip: '显示/隐藏审阅提案与待改标注' });
      if (plagCount > 0) toggles.push({ key: 'plag', label: `查重 ${plagCount}`, cls: 'is-plag', tip: '显示/隐藏查重框卡与纸面查重下划线' });
      if (aigcCount > 0) toggles.push({ key: 'aigc', label: `AI率 ${aigcCount}`, cls: 'is-aigc', tip: '显示/隐藏 AI 风险框卡与纸面左侧色条' });
      for (const t of toggles) {
        const on = Boolean(railFilters[t.key]);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `rr-filter-chip ${t.cls}${on ? ' is-active' : ' is-off'}`.trim();
        btn.setAttribute('role', 'switch');
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
        btn.dataset.filter = t.key;
        btn.title = t.tip;
        btn.textContent = `${on ? '✓ ' : ''}${t.label}`;
        btn.onclick = (e) => {
          e.stopPropagation();
          railFilters[t.key] = !railFilters[t.key];
          saveRailFilters();
          render();
        };
        bar.appendChild(btn);
      }
      const highBtn = document.createElement('button');
      highBtn.type = 'button';
      highBtn.className = `rr-filter-chip is-high${railFilters.highOnly ? ' is-active' : ' is-off'}`;
      highBtn.setAttribute('role', 'switch');
      highBtn.setAttribute('aria-checked', railFilters.highOnly ? 'true' : 'false');
      highBtn.dataset.filter = 'highOnly';
      highBtn.title = '仅展示 AI 高危与高占比查重（≥30% / 官方标红）';
      highBtn.textContent = railFilters.highOnly ? '✓ 仅高危' : '仅高危';
      highBtn.onclick = (e) => {
        e.stopPropagation();
        railFilters.highOnly = !railFilters.highOnly;
        saveRailFilters();
        render();
      };
      bar.appendChild(highBtn);

      const isNarrowed = toggles.some((t) => !railFilters[t.key]) || railFilters.highOnly;
      if (isNarrowed) {
        const rst = document.createElement('button');
        rst.type = 'button';
        rst.className = 'rr-filter-reset';
        rst.dataset.filter = 'reset';
        rst.textContent = '全显';
        rst.title = '恢复显示全部类别';
        rst.onclick = (e) => {
          e.stopPropagation();
          railFilters = { review: true, plag: true, aigc: true, highOnly: false };
          saveRailFilters();
          render();
        };
        bar.appendChild(rst);
      }
      notifyVisibilityFilters(true);
    }

    function buildIntegrityCardRow(entry, isAct) {
      const isPlag = entry.kind === 'integrity_plag';
      const card = document.createElement('div');
      card.className = `rr-row rr-row-box rr-row-${entry.tickKind}${entry.isHigh ? ' is-high' : ''}${isAct ? ' is-active' : ''}`;
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.dataset.entryKey = entry.key;
      card.title = entry.subMeta ? `${entry.ticketId} · ${entry.subMeta}\n${entry.label}` : `${entry.ticketId} · ${entry.label}`;

      const top = document.createElement('div');
      top.className = 'rr-box-top';
      const left = document.createElement('span');
      left.className = 'rr-box-badges';
      const dot = document.createElement('span');
      dot.className = `rr-dot rr-dot-${entry.tickKind}`;
      const bdg = document.createElement('span');
      bdg.className = `rr-badge rr-badge-${entry.tickKind}`;
      bdg.textContent = entry.ticketId;
      left.appendChild(dot);
      left.appendChild(bdg);
      top.appendChild(left);

      if (typeof opts.onDispatchIntegrity === 'function') {
        const qBtn = document.createElement('button');
        qBtn.type = 'button';
        qBtn.className = `rr-quick-btn rr-quick-${entry.tickKind}`;
        qBtn.textContent = isPlag ? '⚡ 降重' : '⚡ 降AI';
        qBtn.title = isPlag ? '发给主对话降重改写' : '发给主对话降AI润色';
        qBtn.onclick = (e) => {
          e.stopPropagation();
          opts.onDispatchIntegrity(entry);
        };
        top.appendChild(qBtn);
      }
      card.appendChild(top);

      if (entry.subMeta) {
        const meta = document.createElement('div');
        meta.className = 'rr-box-meta';
        meta.textContent = isPlag ? `来源：${entry.subMeta}` : entry.subMeta;
        card.appendChild(meta);
      }

      const txt = document.createElement('div');
      txt.className = 'rr-box-snippet';
      txt.textContent = entry.label;
      card.appendChild(txt);

      card.onclick = (e) => { e.stopPropagation(); activateEntry(entry, true); };
      card.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          activateEntry(entry, true);
        }
      };
      return card;
    }

    function render() {
      const built = buildRailEntries();
      cachedPending = built.ordered;
      cachedEntries = built.entries;
      const pendingN = cachedPending.length;
      if (pendingN === 0) {
        activePendingIdx = 0;
        activeProposalId = '';
      } else {
        const foundIdx = activeProposalId ? cachedPending.findIndex((x) => x.prop.id === activeProposalId) : -1;
        activePendingIdx = foundIdx >= 0 ? foundIdx : Math.max(0, Math.min(activePendingIdx, pendingN - 1));
        activeProposalId = cachedPending[activePendingIdx].prop.id;
        if (!activeEntryKey || !cachedEntries.some((e) => e.key === activeEntryKey)) {
          activeEntryKey = `prop:${activeProposalId}`;
        }
      }
      if (badgeEl) {
        badgeEl.textContent = String(pendingN);
        badgeEl.classList.toggle('hidden', pendingN === 0);
      }
      resetAcceptAllBtn(pendingN);
      if (dom.modeSel && typeof opts.getDispatchMode === 'function') {
        dom.modeSel.value = opts.getDispatchMode();
      }
      const reviewCount = pendingN + built.pendingTagCount + built.rejectedCount;
      const plagCount = built.plagCount || 0;
      const aigcCount = built.aigcCount || 0;
      const hasIntegrity = plagCount > 0 || aigcCount > 0;
      renderFilterBar(reviewCount, plagCount, aigcCount);
      if (dom.popoverEl) dom.popoverEl.classList.toggle('has-integrity', hasIntegrity);
      const hideReviewDispatch = hasIntegrity && (reviewCount === 0 || !railFilters.review);
      if (dom.popControlsEl) dom.popControlsEl.classList.toggle('hidden', hideReviewDispatch);
      if (dom.modelRowEl) dom.modelRowEl.classList.toggle('hidden', hideReviewDispatch);
      if (dom.summaryEl) {
        const parts = [];
        if (reviewCount > 0 || !hasIntegrity) {
          parts.push(`待验收 ${pendingN}`, `待改 ${built.pendingTagCount}`);
          if (built.rejectedCount) parts.push(`打回 ${built.rejectedCount}`);
        }
        if (plagCount > 0) parts.push(`查重 ${plagCount}`);
        if (aigcCount > 0) parts.push(`AI风险 ${aigcCount}`);
        dom.summaryEl.textContent = parts.join(' · ');
      }
      const staleCount = built.staleCount || 0;
      cachedStaleCount = staleCount;
      if (dom.staleBarEl && dom.staleTextEl && dom.btnClearStale) {
        const hasStale = staleCount > 0;
        dom.staleBarEl.classList.toggle('hidden', !hasStale);
        dom.btnClearStale.classList.toggle('hidden', !hasStale);
        if (hasStale) dom.staleTextEl.textContent = `发现 ${staleCount} 处失效锚点`;
      }
      const visibleEntries = cachedEntries.filter(matchesRailFilter);
      dom.ticksEl.innerHTML = '';
      dom.listEl.innerHTML = '';
      if (!visibleEntries.length) {
        if (cachedEntries.length > 0) {
          const ph = document.createElement('button');
          ph.type = 'button';
          ph.className = 'rr-tick rr-tick-muted';
          ph.title = '当前已按筛选隐藏全部条目，点击展开筛选栏';
          ph.setAttribute('aria-label', ph.title);
          ph.onclick = (e) => { e.stopPropagation(); togglePopover(true); };
          dom.ticksEl.appendChild(ph);
        }
        const empty = document.createElement('div');
        empty.className = 'rr-empty';
        empty.textContent = cachedEntries.length > 0
          ? '当前筛选条件下暂无展示项，可勾选上方类别或点击全显。'
          : '暂无待审阅提案或待改标注。\n主对话/子代理提交改稿提案后，或悬停段落/插图点「标记待改」即可在此定位。';
        dom.listEl.appendChild(empty);
      } else {
        for (const entry of visibleEntries) {
          const isAct = Boolean(activeEntryKey && entry.key === activeEntryKey);
          const isStale = Boolean(entry.isStale);
          const tick = document.createElement('button');
          tick.type = 'button';
          tick.className = `rr-tick rr-tick-${entry.tickKind}${isStale ? ' rr-tick-stale' : ''}${isAct ? ' is-active' : ''}`;
          tick.dataset.entryKey = entry.key;
          tick.title = `${isStale ? '失效' : entry.ticketId} · ${entry.label.slice(0, 48)}`;
          tick.setAttribute('aria-label', tick.title);
          tick.onclick = (e) => { e.stopPropagation(); activateEntry(entry, false); };
          dom.ticksEl.appendChild(tick);

          if (entry.kind === 'integrity_plag' || entry.kind === 'integrity_aigc') {
            dom.listEl.appendChild(buildIntegrityCardRow(entry, isAct));
            continue;
          }

          const row = document.createElement('button');
          row.type = 'button';
          row.className = `rr-row rr-row-${entry.tickKind}${isStale ? ' rr-row-stale' : ''}${isAct ? ' is-active' : ''}`;
          row.dataset.entryKey = entry.key;
          row.title = isStale ? `[失效锚点] ${entry.label}` : entry.label;
          const dot = document.createElement('span');
          dot.className = `rr-dot rr-dot-${isStale ? 'stale' : entry.tickKind}`;
          const bdg = document.createElement('span');
          bdg.className = `rr-badge ${isStale ? 'rr-badge-stale' : `rr-badge-${entry.tickKind}`}`;
          bdg.textContent = isStale ? '失效' : entry.ticketId;
          const txt = document.createElement('span');
          txt.className = 'rr-row-text';
          txt.textContent = entry.label;
          row.appendChild(dot);
          row.appendChild(bdg);
          row.appendChild(txt);
          row.onclick = (e) => { e.stopPropagation(); activateEntry(entry, true); };
          dom.listEl.appendChild(row);
        }
      }
      syncPopoverOpenClass();
      updateStepperUi();
      ensureScrollListener();
      scheduleScrollSync();
    }

    function pulseTargetEl(el) {
      if (!el) return;
      if (typeof opts.onBeforeJump === 'function') opts.onBeforeJump();
      const sc = el.closest ? el.closest('.paper-canvas') : null;
      if (sc && sc.clientHeight > 0) {
        const er = el.getBoundingClientRect();
        const sr = sc.getBoundingClientRect();
        const targetTop = sc.scrollTop + (er.top - sr.top) - Math.max(24, Math.round((sc.clientHeight - er.height) / 2));
        sc.scrollTop = Math.max(0, Math.round(targetTop));
      } else {
        el.scrollIntoView({ behavior: 'auto', block: 'center' });
      }
      el.classList.remove('prop-jump-highlight', 'sync-flash');
      void el.offsetWidth;
      el.classList.add('prop-jump-highlight');
    }

    function jumpToProposalTarget(prop) {
      if (!prop) return false;
      const card = findCardElById(prop.id);
      if (card && card.offsetParent !== null) {
        pulseTargetEl(card);
        return true;
      }
      if (typeof opts.onJump === 'function') {
        opts.onJump(prop);
        requestAnimationFrame(() => {
          const el = findCardElById(prop.id);
          if (el) pulseTargetEl(el);
        });
        return true;
      }
      if (card) { pulseTargetEl(card); return true; }
      return false;
    }

    function jumpToTagEntry(entry) {
      if (!entry) return false;
      if (typeof opts.onJumpTag === 'function') {
        const ok = opts.onJumpTag(entry.tagPayload || entry);
        if (ok !== false) return true;
      }
      const sheet = getSheetEl();
      if (!sheet) return false;
      let target = null;
      const blocks = Array.from(sheet.querySelectorAll('.paper-block'));
      if (entry.targetKind === 'figure' && entry.relKey) {
        target = blocks.find((n) => n.dataset.figRel === entry.relKey) || null;
      } else if (entry.anchor) {
        target = blocks.find((n) => n.dataset.anchor === entry.anchor) || null;
      }
      if (!target) {
        target = sheet.querySelector('.paper-block.blk-has-todo, .paper-block.blk-has-doing, .paper-block.fig-has-todo');
      }
      if (!target) return false;
      pulseTargetEl(target);
      return true;
    }

    function jumpToIndex(idx) {
      const ordered = getOrderedPending();
      cachedPending = ordered;
      if (!ordered.length) return false;
      const n = ordered.length;
      activePendingIdx = ((idx % n) + n) % n;
      const item = ordered[activePendingIdx];
      activeProposalId = item.prop.id;
      activeEntryKey = `prop:${item.prop.id}`;
      jumpLockUntil = Date.now() + 450;
      jumpToProposalTarget(item.prop);
      updateActiveVisuals();
      return true;
    }

    function jumpRelative(delta, fromIndex) {
      const ordered = getOrderedPending();
      cachedPending = ordered;
      if (!ordered.length) return false;
      const base = Number.isInteger(fromIndex) ? fromIndex : activePendingIdx;
      return jumpToIndex(base + (Number(delta) || 0));
    }

    function jumpToProposalId(id) {
      const ordered = getOrderedPending();
      const idx = ordered.findIndex((x) => x.prop.id === id);
      if (idx >= 0) return jumpToIndex(idx);
      const prop = items.find((x) => x && x.id === id);
      if (!prop) return false;
      activeEntryKey = `prop:${prop.id}`;
      jumpToProposalTarget(prop);
      updateActiveVisuals();
      return true;
    }

    function flashPopover(ms = 3600) {
      clearTimeout(flashTimer);
      popoverPinned = true;
      syncPopoverOpenClass();
      if (ms > 0) {
        flashTimer = setTimeout(() => {
          if (!hoverOpen && popoverPinned) { popoverPinned = false; syncPopoverOpenClass(); }
        }, ms);
      }
    }

    function jumpToFirstPending() {
      const ordered = getOrderedPending();
      cachedPending = ordered;
      if (ordered.length > 0) {
        return jumpToIndex(0);
      }
      const firstTag = cachedEntries.find((e) => e.kind === 'tag');
      if (firstTag) {
        activeEntryKey = firstTag.key;
        jumpToTagEntry(firstTag);
        updateActiveVisuals();
        flashPopover(3600);
        return false;
      }
      const firstRej = cachedEntries.find((e) => e.tickKind === 'rejected');
      if (firstRej) {
        activeEntryKey = firstRej.key;
        jumpToProposalTarget(firstRej.prop);
        updateActiveVisuals();
        flashPopover(3600);
        return false;
      }
      togglePopover(true);
      return false;
    }

    function jumpToIntegrityEntry(entry) {
      if (!entry) return false;
      if (typeof opts.onJumpIntegrity === 'function') {
        const ok = opts.onJumpIntegrity(entry);
        if (ok !== false) return true;
      }
      const target = resolveEntryTargetEl(entry, getSheetEl());
      if (!target) return false;
      pulseTargetEl(target);
      return true;
    }

    function activateEntry(entry, fromPopoverRow) {
      if (!entry) return;
      jumpLockUntil = Date.now() + 450;
      if (entry.kind === 'proposal' && entry.tickKind === 'pending') {
        jumpToIndex(entry.pendingIdx >= 0 ? entry.pendingIdx : 0);
      } else if (entry.kind === 'proposal') {
        activeEntryKey = entry.key;
        jumpToProposalTarget(entry.prop);
        updateActiveVisuals();
      } else if (entry.kind === 'integrity_plag' || entry.kind === 'integrity_aigc') {
        activeEntryKey = entry.key;
        jumpToIntegrityEntry(entry);
        updateActiveVisuals();
      } else {
        activeEntryKey = entry.key;
        jumpToTagEntry(entry);
        updateActiveVisuals();
      }
      const keepOpenForStale = Boolean(entry.kind === 'proposal' && entry.prop && isPendingPropStale(entry.prop));
      if (fromPopoverRow && popoverPinned && !keepOpenForStale) {
        popoverPinned = false;
        syncPopoverOpenClass();
      }
    }

    function togglePopover(force) {
      clearTimeout(flashTimer);
      clearTimeout(leaveTimer);
      const next = typeof force === 'boolean' ? force : !popoverPinned;
      popoverPinned = next;
      if (!next) hoverOpen = false;
      syncPopoverOpenClass();
      return popoverPinned;
    }

    function closePopover() {
      return togglePopover(false);
    }

    function isPopoverOpen() {
      return Boolean(hoverOpen || popoverPinned);
    }

    const toTargetEl = (t) => {
      if (!t) return null;
      if (typeof Element !== 'undefined' ? t instanceof Element : t.nodeType === 1) return t;
      return t.parentElement || null;
    };

    const onRailEnter = () => {
      clearTimeout(leaveTimer);
      clearTimeout(flashTimer);
      hoverOpen = true;
      syncPopoverOpenClass();
    };
    const onRailLeave = () => {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => { hoverOpen = false; syncPopoverOpenClass(); }, 180);
    };
    const onRailFocusIn = () => {
      clearTimeout(leaveTimer);
      hoverOpen = true;
      syncPopoverOpenClass();
    };
    const onRailFocusOut = (e) => {
      if (e.relatedTarget && dom.railEl.contains(e.relatedTarget)) return;
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => { hoverOpen = false; syncPopoverOpenClass(); }, 120);
    };
    const onRailClick = (e) => e.stopPropagation();
    const onTicksClick = (e) => {
      e.stopPropagation();
      const tEl = toTargetEl(e.target);
      if (tEl && tEl.closest && tEl.closest('.rr-tick')) return;
      togglePopover();
    };

    dom.railEl.addEventListener('mouseenter', onRailEnter);
    dom.railEl.addEventListener('mouseleave', onRailLeave);
    dom.railEl.addEventListener('focusin', onRailFocusIn);
    dom.railEl.addEventListener('focusout', onRailFocusOut);
    dom.railEl.addEventListener('click', onRailClick);
    if (dom.ticksEl) dom.ticksEl.addEventListener('click', onTicksClick);
    if (dom.closeBtn) dom.closeBtn.onclick = (e) => { e.stopPropagation(); closePopover(); };

    if (dom.modeSel && opts.getDispatchMode && opts.setDispatchMode) {
      dom.modeSel.value = opts.getDispatchMode();
      dom.modeSel.onchange = () => opts.setDispatchMode(dom.modeSel.value);
    }
    if (dom.modelSel) {
      dom.modelSel.onchange = () => {
        selectedModelId = String(dom.modelSel.value || 'inherit').trim() || 'inherit';
        if (typeof opts.onSelectModel === 'function') opts.onSelectModel(selectedModelId);
      };
    }
    if (dom.btnRefreshModels) {
      dom.btnRefreshModels.onclick = (e) => {
        e.stopPropagation();
        if (typeof opts.onRefreshModels === 'function') opts.onRefreshModels();
      };
    }
    if (dom.btnDispatch) {
      dom.btnDispatch.onclick = () => { if (opts.onDispatchAll) opts.onDispatchAll(items); };
    }
    if (dom.btnClearStale) {
      dom.btnClearStale.onclick = async (e) => {
        e.stopPropagation();
        if (clearStaleBusy || typeof opts.onClearStale !== 'function') return;
        clearStaleBusy = true;
        dom.btnClearStale.disabled = true;
        const prevText = dom.btnClearStale.textContent;
        dom.btnClearStale.textContent = '清理中…';
        try {
          await opts.onClearStale();
        } finally {
          clearStaleBusy = false;
          dom.btnClearStale.disabled = false;
          dom.btnClearStale.textContent = prevText;
        }
      };
    }
    if (dom.btnAcceptAll) {
      dom.btnAcceptAll.onclick = async () => {
        const pending = items.filter((x) => x && x.status === 'pending_review');
        if (!pending.length) return;
        if (Date.now() > acceptAllArmedUntil) {
          acceptAllArmedUntil = Date.now() + 5000;
          dom.btnAcceptAll.classList.add('btn-danger-armed');
          dom.btnAcceptAll.textContent = `确认采纳 ${pending.length} 条`;
          clearTimeout(acceptAllTimer);
          acceptAllTimer = setTimeout(() => resetAcceptAllBtn(pending.length), 5000);
          return;
        }
        resetAcceptAllBtn(pending.length);
        dom.btnAcceptAll.disabled = true;
        try { if (opts.onAcceptAll) await opts.onAcceptAll(); } finally { dom.btnAcceptAll.disabled = false; }
      };
    }

    const onDocClick = (e) => {
      if (!popoverPinned) return;
      if (e.target && dom.railEl.contains(e.target)) return;
      const tEl = toTargetEl(e.target);
      if (tEl && tEl.closest && tEl.closest('#btnReviewQueue, .pb-review-pill')) return;
      closePopover();
    };
    const isEditableTarget = (el) => {
      const t = toTargetEl(el);
      if (!t) return false;
      const tag = String(t.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (t.isContentEditable) return true;
      return Boolean(t.closest && t.closest('.block-editor-box, .prop-tweak-box, .prop-reject-box, .fig-tag-editor, .bm-note-editor'));
    };
    const hasOpenModalOverlay = () => Boolean(
      document.querySelector && document.querySelector(
        '.modal:not(.hidden), .onb-modal:not(.hidden), #outlineCrumbMenu:not(.hidden), #agentModelPopover:not(.hidden), #moreMenuPopover:not(.hidden), #dropOverlay:not(.hidden)',
      ),
    );
    const onDocKeydown = (e) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && (popoverPinned || hoverOpen)) {
        closePopover();
        return;
      }
      if (!cachedPending.length || isEditableTarget(e.target) || hasOpenModalOverlay() || !isPaperSheetActiveAndMounted()) return;
      const k = String(e.key || '');
      const kLow = k.toLowerCase();
      const code = String(e.code || '');
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (kLow === 'j' || code === 'KeyJ') {
          if (jumpRelative(1)) e.preventDefault();
          return;
        }
        if (kLow === 'k' || code === 'KeyK') {
          if (jumpRelative(-1)) e.preventDefault();
          return;
        }
      }
      if ((popoverPinned || hoverOpen) && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (kLow === 'j') {
          if (jumpRelative(1)) e.preventDefault();
        } else if (kLow === 'k') {
          if (jumpRelative(-1)) e.preventDefault();
        }
      }
    };
    const onProposalStep = (e) => {
      const det = (e && e.detail) || {};
      if (jumpRelative(det.delta, det.curPos)) e.preventDefault();
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onDocKeydown);
    document.addEventListener('paperpane:proposal-step', onProposalStep);
    window.addEventListener('resize', scheduleScrollSync, { passive: true });
    ensureScrollListener();

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(leaveTimer);
      clearTimeout(flashTimer);
      clearTimeout(acceptAllTimer);
      if (scrollRaf) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
        else clearTimeout(scrollRaf);
        scrollRaf = 0;
      }
      if (scrollBoundEl) {
        scrollBoundEl.removeEventListener('scroll', scheduleScrollSync);
        scrollBoundEl = null;
      }
      leaveTimer = null;
      flashTimer = null;
      acceptAllTimer = null;
      hoverOpen = false;
      popoverPinned = false;
      dom.railEl.removeEventListener('mouseenter', onRailEnter);
      dom.railEl.removeEventListener('mouseleave', onRailLeave);
      dom.railEl.removeEventListener('focusin', onRailFocusIn);
      dom.railEl.removeEventListener('focusout', onRailFocusOut);
      dom.railEl.removeEventListener('click', onRailClick);
      if (dom.ticksEl) dom.ticksEl.removeEventListener('click', onTicksClick);
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKeydown);
      document.removeEventListener('paperpane:proposal-step', onProposalStep);
      window.removeEventListener('resize', scheduleScrollSync);
      if (dom.railEl.__rqDestroy === destroy) delete dom.railEl.__rqDestroy;
      if (mountHost && mountHost.__rqDestroy === destroy) delete mountHost.__rqDestroy;
      if (stepperEl) stepperEl.onclick = null;
      dom.railEl.classList.remove('is-open', 'is-pinned');
      dom.railEl.classList.add('hidden');
    }
    dom.railEl.__rqDestroy = destroy;
    if (mountHost) mountHost.__rqDestroy = destroy;

    function refreshStaleState() {
      render();
      return cachedStaleCount;
    }

    function setProposals(nextItems) {
      items = Array.isArray(nextItems) ? nextItems : [];
      render();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (destroyed) return;
          const fresh = getOrderedPending();
          const freshStaleCount = fresh.reduce((acc, x) => acc + (isPendingPropStale(x.prop) ? 1 : 0), 0);
          const orderChanged = fresh.length !== cachedPending.length
            || fresh.some((x, i) => !cachedPending[i] || x.prop.id !== cachedPending[i].prop.id);
          if (orderChanged || freshStaleCount !== cachedStaleCount) {
            render();
          }
        });
      }
    }

    function setTags(nextFigTags, nextBlkTags) {
      figureTags = nextFigTags || {};
      blockTags = nextBlkTags || {};
      render();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (destroyed) return;
          const built = buildRailEntries();
          const orderChanged = built.entries.length !== cachedEntries.length
            || built.entries.some((e, i) => !cachedEntries[i] || e.key !== cachedEntries[i].key);
          if (orderChanged) render();
          else syncActiveFromScroll({ force: false });
        });
      }
    }

    function setIntegrityFindings(payload) {
      const src = payload && typeof payload === 'object' ? payload : {};
      const visible = src.visible !== false;
      integrityPlag = visible && Array.isArray(src.plagItems) ? src.plagItems.slice() : [];
      integrityAigc = visible && Array.isArray(src.aigcItems) ? src.aigcItems.slice() : [];
      render();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (destroyed) return;
          const built = buildRailEntries();
          const orderChanged = built.entries.length !== cachedEntries.length
            || built.entries.some((e, i) => !cachedEntries[i] || e.key !== cachedEntries[i].key);
          if (orderChanged) render();
          else syncActiveFromScroll({ force: false });
        });
      }
    }

    function clear() {
      items = [];
      figureTags = {};
      blockTags = {};
      integrityPlag = [];
      integrityAigc = [];
      activePendingIdx = 0;
      activeProposalId = '';
      activeEntryKey = '';
      cachedStaleCount = 0;
      closePopover();
      render();
    }

    function setAgentModels(list, nextSelectedId, metaText) {
      if (Array.isArray(list)) agentModels = list.slice();
      if (nextSelectedId !== undefined && nextSelectedId !== null) {
        selectedModelId = String(nextSelectedId || 'inherit').trim() || 'inherit';
      } else if (typeof opts.getSelectedModel === 'function') {
        selectedModelId = String(opts.getSelectedModel() || 'inherit').trim() || 'inherit';
      }
      if (typeof metaText === 'string') agentModelMeta = metaText;
      renderModelSelect();
    }

    function setModelsRefreshing(flag) {
      if (dom.btnRefreshModels) dom.btnRefreshModels.classList.toggle('is-spinning', Boolean(flag));
    }

    function getSelectedModel() {
      return selectedModelId || 'inherit';
    }

    function setHostMode(hostKind, hostCaps = null) {
      if (!dom.modeSel) return;
      const isCodex = hostKind === 'codex-app';
      const labels = isCodex
        ? { main: '⚡ 发给当前对话', new_conv: '🧵 新开独立对话', comment: '📎 填入输入框', copy: '📋 仅复制指令' }
        : { main: '⚡ 发给主对话', new_conv: '🧵 新开子代理', comment: '📎 填入输入框', copy: '📋 仅复制指令' };
      const hasCaps = Boolean(hostCaps && typeof hostCaps === 'object' && Object.keys(hostCaps).length > 0);
      const supportsOaiMsg = Boolean(hostCaps && hostCaps.experimental && hostCaps.experimental['openai/message']);
      for (const opt of Array.from(dom.modeSel.options)) {
        if (labels[opt.value]) opt.textContent = labels[opt.value];
        if (isCodex && hasCaps && (opt.value === 'new_conv' || opt.value === 'comment')) {
          opt.disabled = !supportsOaiMsg;
        } else {
          opt.disabled = false;
        }
      }
      if (dom.modeSel.selectedOptions && dom.modeSel.selectedOptions[0] && dom.modeSel.selectedOptions[0].disabled) {
        dom.modeSel.value = 'main';
        if (opts.setDispatchMode) opts.setDispatchMode('main');
      }
    }

    renderModelSelect();
    render();

    return {
      jumpToFirstPending,
      jumpRelative,
      jumpToIndex,
      jumpToProposalId,
      togglePopover,
      closePopover,
      isPopoverOpen,
      setProposals,
      setTags,
      setIntegrityFindings,
      refreshStaleState,
      setAgentModels,
      setModelsRefreshing,
      setHostMode,
      getSelectedModel,
      clear,
      destroy,
      getPendingCount: () => cachedPending.length,
      getStaleCount: () => cachedStaleCount,
      getActiveIndex: () => activePendingIdx,
      railEl: dom.railEl,
      stepperEl,
      openDrawer: () => togglePopover(true),
      closeDrawer: () => closePopover(),
      isDrawerOpen: () => isPopoverOpen(),
      open: () => togglePopover(true),
      close: () => closePopover(),
      toggle: () => togglePopover(),
      isOpen: () => isPopoverOpen(),
    };
  }

  window.ReviewQueue = {
    computeDiffOps,
    buildInlineDiffEl,
    buildProposalCardEl,
    buildSingleTicketPrompt,
    buildDispatchPromptText,
    create: createReviewQueue,
    createReviewQueue,
  };
})();
