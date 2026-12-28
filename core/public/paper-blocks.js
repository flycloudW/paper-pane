(function () {
  'use strict';

  const TYPE_LABELS = {
    heading: '标题',
    math: '公式',
    image: '插图',
    table: '三线表',
    caption: '图题/表题',
    list: '列表',
    blockquote: '引用',
    code: '代码块',
    hr: '分隔线',
    texmeta: 'TeX 指令',
    protected: 'Word 保护对象',
    paragraph: '正文',
  };

  function isTexPath(p) {
    return Boolean(window.TexParser && window.TexParser.isTexFile(p));
  }

  function isDocxPath(p) {
    return /\.docx$/i.test(String(p || '').trim());
  }

  function parseDocBlocks(text, isTex) {
    return isTex && window.TexParser ? window.TexParser.parseTexBlocks(text) : parseBlocks(text);
  }

  function parseDocImageMeta(raw, isTex, blk = null) {
    if (blk && blk.imageRel) return { alt: blk.imageAlt || '', src: blk.imageRel };
    return isTex && window.TexParser ? window.TexParser.parseTexImageMeta(raw) : parseImageMeta(raw);
  }

  const DOCX_SAFE_TAGS = new Set([
    'math', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mfrac', 'msup', 'msub', 'msubsup',
    'msqrt', 'mroot', 'mover', 'munder', 'munderover', 'mtable', 'mtr', 'mtd',
    'mspace', 'mstyle', 'semantics', 'annotation', 'span', 'br',
    'sup', 'sub', 'strong', 'em', 'b', 'i',
  ]);
  const DOCX_SAFE_ATTRS = new Set(['xmlns', 'display', 'class', 'encoding', 'data-latex', 'data-math-src', 'mathvariant']);
  const DOCX_TAG_OPEN = { b: '<strong>', i: '<em>', sup: '<sup class="paper-cite">', sub: '<sub>' };
  const DOCX_TAG_CLOSE = { b: '</strong>', i: '</em>', sup: '</sup>', sub: '</sub>' };
  const DOCX_RICH_HINT_RE = /⟦(?:公式|粘贴公式)\d+⟧|<(?:b|i|sup|sub)>/i;
  const DOCX_ANY_FORMULA_STICKY_RE = /⟦(?:粘贴)?公式\d+⟧/y;

  function extractLatexFromMathNode(el) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    const direct = (el.getAttribute('data-latex') || '').trim();
    if (direct) return direct;
    if (typeof el.querySelector === 'function') {
      const sub = el.querySelector('[data-latex]');
      if (sub) {
        const v = (sub.getAttribute('data-latex') || '').trim();
        if (v) return v;
      }
      const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation[encoding="text/x-latex"], annotation');
      if (ann && ann.textContent && ann.textContent.trim()) return ann.textContent.trim();
    }
    return '';
  }

  function sanitizeDocxMathHtml(rawHtml, inlineMaths = null, bodyIndex = null) {
    const s = String(rawHtml || '');
    if (!s || typeof DOMParser === 'undefined') return escHtml(s);
    try {
      const doc = new DOMParser().parseFromString(`<div>${s}</div>`, 'text/html');
      const root = doc.body.firstElementChild;
      if (!root) return '';
      const hasIm = Array.isArray(inlineMaths) && inlineMaths.length > 0;
      let mathCursor = 0;
      const walk = (node) => {
        for (const ch of Array.from(node.childNodes)) {
          if (ch.nodeType === 3) continue;
          if (ch.nodeType !== 1) { ch.remove(); continue; }
          const tag = ch.tagName.toLowerCase();
          if (!DOCX_SAFE_TAGS.has(tag)) { ch.remove(); continue; }
          if (tag === 'annotation') {
            const enc = (ch.getAttribute('encoding') || '').trim().toLowerCase();
            if (enc && enc !== 'application/x-tex' && enc !== 'text/x-latex') { ch.remove(); continue; }
          }
          for (const attr of Array.from(ch.attributes)) {
            if (!DOCX_SAFE_ATTRS.has(attr.name.toLowerCase())) ch.removeAttribute(attr.name);
          }
          if (tag === 'annotation') {
            const txt = ch.textContent || '';
            ch.textContent = txt;
            continue;
          }
          const isInlineMathSpan = tag === 'span' && /\bpaper-math-inline\b/.test(ch.getAttribute('class') || '');
          if (hasIm && isInlineMathSpan) {
            const arrIdx = mathCursor++;
            const im = inlineMaths[arrIdx];
            if (im) {
              const ph = im.placeholder || im.token || `⟦公式${im.idx || (arrIdx + 1)}⟧`;
              const src = im.latex ? `$${im.latex}$` : ph;
              ch.setAttribute('data-math-src', src);
              ch.setAttribute('data-docx-omml-idx', String(Number.isInteger(im.idx) ? (im.idx - 1) : arrIdx));
              if (Number.isInteger(bodyIndex)) ch.setAttribute('data-docx-body-idx', String(bodyIndex));
              ch.setAttribute('title', '选中 Ctrl+C 可无损复制原公式源码');
            }
          }
          walk(ch);
          if (!hasIm) {
            const parentIsMathSpan = node.nodeType === 1 && node.tagName.toLowerCase() === 'span'
              && /\bpaper-math-inline\b/.test(node.getAttribute('class') || '');
            if (isInlineMathSpan || (tag === 'math' && !parentIsMathSpan)) {
              if (!ch.getAttribute('data-math-src')) {
                const tex = extractLatexFromMathNode(ch);
                if (tex) ch.setAttribute('data-math-src', `$${tex}$`);
              }
              if (ch.getAttribute('data-math-src') && !ch.getAttribute('title')) {
                ch.setAttribute('title', '选中 Ctrl+C 可无损复制原公式源码');
              }
              if (Number.isInteger(bodyIndex) && !ch.getAttribute('data-docx-body-idx')) {
                ch.setAttribute('data-docx-body-idx', String(bodyIndex));
              }
            }
          }
        }
      };
      walk(root);
      return root.innerHTML;
    } catch {
      return escHtml(s);
    }
  }

  function renderDocxTextSegment(rawSeg, allowInlineLatex = false) {
    const s = String(rawSeg || '');
    if (!allowInlineLatex || (!s.includes('$') && !s.includes('\\(') && !s.includes('\\['))) {
      return escHtml(s).replace(/\n/g, '<br/>');
    }
    let out = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '⟦') {
        DOCX_ANY_FORMULA_STICKY_RE.lastIndex = i;
        const dm = DOCX_ANY_FORMULA_STICKY_RE.exec(s);
        if (dm) { out += escHtml(dm[0]); i += dm[0].length - 1; continue; }
      }
      if (s[i] === '\\' && s[i + 1] === '$' && !hasOddPrecedingBackslashes(s, i)) {
        out += '\\$';
        i++;
        continue;
      }
      if (s[i] === '$' && s[i + 1] === '$' && !hasOddPrecedingBackslashes(s, i)) {
        const end = findClosingSingleLineDelim(s, i + 2, '$$');
        if (end > i + 2) {
          const tex = s.slice(i + 2, end).trim();
          out += `<span class="paper-math-inline" data-math-src="${escHtml(s.slice(i, end + 2))}">${renderKatex(tex, false)}</span>`;
          i = end + 1;
          continue;
        }
        let j = i + 2;
        while (j < s.length && s[j] === '$') j++;
        out += escHtml(s.slice(i, j));
        i = j - 1;
        continue;
      }
      if (s[i] === '\\' && s[i + 1] === '[' && !hasOddPrecedingBackslashes(s, i)) {
        const end = findClosingSingleLineDelim(s, i + 2, '\\]');
        if (end > i + 2) {
          const tex = s.slice(i + 2, end).trim();
          out += `<span class="paper-math-inline" data-math-src="${escHtml(s.slice(i, end + 2))}">${renderKatex(tex, false)}</span>`;
          i = end + 1;
          continue;
        }
      }
      if (s[i] === '\\' && s[i + 1] === '(' && !hasOddPrecedingBackslashes(s, i)) {
        const end = findClosingSingleLineDelim(s, i + 2, '\\)');
        if (end > i + 2) {
          const tex = s.slice(i + 2, end).trim();
          out += `<span class="paper-math-inline" data-math-src="${escHtml(s.slice(i, end + 2))}">${renderKatex(tex, false)}</span>`;
          i = end + 1;
          continue;
        }
      }
      if (s[i] === '$' && s[i + 1] !== '$') {
        const end = findClosingInlineDollar(s, i);
        if (end > i + 1) {
          const tex = s.slice(i + 1, end);
          out += `<span class="paper-math-inline" data-math-src="${escHtml(s.slice(i, end + 1))}">${renderKatex(tex, false)}</span>`;
          i = end;
          continue;
        }
      }
      out += s[i] === '\n' ? '<br/>' : escHtml(s[i]);
    }
    return out;
  }

  function renderDocxRichInline(raw, inlineMaths = null, bodyIndex = null, extraMathmls = null, extraLatexs = null, opts = null) {
    const allowInlineLatex = Boolean(opts && opts.allowInlineLatex);
    const mathMap = new Map();
    if (Array.isArray(inlineMaths)) {
      inlineMaths.forEach((im, arrIdx) => {
        if (!im) return;
        const idxKey = String(im.idx || (arrIdx + 1));
        const ommlIdx = Number.isInteger(im.idx) ? (im.idx - 1) : arrIdx;
        const ph = im.placeholder || im.token || `⟦公式${idxKey}⟧`;
        const mathSrc = im.latex ? `$${im.latex}$` : ph;
        const mml = im.mathml ? sanitizeDocxMathHtml(im.mathml) : (im.latex ? renderKatex(im.latex, false) : '');
        mathMap.set(idxKey, { mml, mathSrc, ommlIdx });
      });
    }
    const pastedMap = new Map();
    if (extraMathmls && typeof extraMathmls === 'object') {
      for (const [tok, mml] of Object.entries(extraMathmls)) {
        if (tok && mml) pastedMap.set(tok, sanitizeDocxMathHtml(mml));
      }
    }
    const pastedLatexMap = new Map();
    if (extraLatexs && typeof extraLatexs === 'object') {
      for (const [tok, tex] of Object.entries(extraLatexs)) {
        if (tok && typeof tex === 'string' && tex.trim()) pastedLatexMap.set(tok, tex.trim());
      }
    }
    const s = String(raw || '');
    const tokRe = /(⟦公式(\d+)⟧|⟦粘贴公式(\d+)⟧|<(\/)?(b|i|sup|sub)>)/gi;
    const tokens = [];
    let last = 0;
    let m;
    while ((m = tokRe.exec(s)) !== null) {
      if (m.index > last) tokens.push({ kind: 'text', raw: s.slice(last, m.index) });
      if (m[2] !== undefined) {
        tokens.push({ kind: 'math', raw: m[0], idx: m[2] });
      } else if (m[3] !== undefined) {
        tokens.push({ kind: 'pasted_math', raw: m[0], idx: m[3] });
      } else {
        tokens.push({ kind: m[4] ? 'close' : 'open', raw: m[0], tag: m[5].toLowerCase() });
      }
      last = m.index + m[0].length;
    }
    if (last < s.length) tokens.push({ kind: 'text', raw: s.slice(last) });

    const stack = [];
    const matchedOpen = new Set();
    const matchedClose = new Set();
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.kind === 'open') {
        stack.push({ i, tag: tok.tag });
      } else if (tok.kind === 'close') {
        let hit = -1;
        for (let k = stack.length - 1; k >= 0; k--) {
          if (stack[k].tag === tok.tag) { hit = k; break; }
        }
        if (hit >= 0) {
          matchedOpen.add(stack[hit].i);
          matchedClose.add(i);
          stack.length = hit;
        }
      }
    }

    const bodyAttr = Number.isInteger(bodyIndex) ? ` data-docx-body-idx="${bodyIndex}"` : '';
    let out = '';
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.kind === 'text') {
        out += renderDocxTextSegment(tok.raw, allowInlineLatex);
      } else if (tok.kind === 'math') {
        const entry = mathMap.get(tok.idx);
        if (pastedMap.has(tok.raw)) {
          const editedTex = pastedLatexMap.get(tok.raw);
          const src = editedTex ? `$${editedTex}$` : (entry ? entry.mathSrc : tok.raw);
          const idxAttr = entry ? ` data-docx-omml-idx="${entry.ommlIdx}"` : '';
          out += `<span class="paper-math-inline" data-math-src="${escHtml(src)}"${idxAttr}${bodyAttr} title="已编辑的 Word 原生公式">${pastedMap.get(tok.raw)}</span>`;
        } else {
          out += (entry && entry.mml)
            ? `<span class="paper-math-inline" data-math-src="${escHtml(entry.mathSrc)}" data-docx-omml-idx="${entry.ommlIdx}"${bodyAttr} title="选中 Ctrl+C 可无损复制原公式源码">${entry.mml}</span>`
            : escHtml(tok.raw);
        }
      } else if (tok.kind === 'pasted_math') {
        const editedTex = pastedLatexMap.get(tok.raw);
        const src = editedTex ? `$${editedTex}$` : tok.raw;
        out += pastedMap.has(tok.raw)
          ? `<span class="paper-math-inline" data-math-src="${escHtml(src)}" title="已粘贴的 Word 原生公式">${pastedMap.get(tok.raw)}</span>`
          : escHtml(tok.raw);
      } else if (tok.kind === 'open' && matchedOpen.has(i)) {
        out += DOCX_TAG_OPEN[tok.tag];
      } else if (tok.kind === 'close' && matchedClose.has(i)) {
        out += DOCX_TAG_CLOSE[tok.tag];
      } else {
        out += escHtml(tok.raw);
      }
    }
    return out;
  }

  function snapDocxCaretPos(s, caretPos) {
    const tokenRe = /⟦(?:公式|粘贴公式)\d+⟧|<\/?(?:b|i|sup|sub)>/gi;
    let m;
    while ((m = tokenRe.exec(s)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (start < caretPos && caretPos < end) return end;
      if (start >= caretPos) break;
    }
    return caretPos;
  }

  function renderDocxPlain(text, caretPos = -1, inlineMaths = null, bodyIndex = null, extraMathmls = null, extraLatexs = null) {
    const s = String(text || '');
    if (Number.isInteger(caretPos) && caretPos >= 0 && caretPos <= s.length) {
      const safePos = snapDocxCaretPos(s, caretPos);
      let sentinel = '\u0000DOCX_CARET\u0000';
      while (s.includes(sentinel)) sentinel = `\u0000${sentinel.slice(1, -1)}_\u0000`;
      const rendered = renderDocxRichInline(`${s.slice(0, safePos)}${sentinel}${s.slice(safePos)}`, inlineMaths, bodyIndex, extraMathmls, extraLatexs);
      return rendered.replace(sentinel, () => CARET_HTML);
    }
    return renderDocxRichInline(s, inlineMaths, bodyIndex, extraMathmls, extraLatexs);
  }

  function renderDocxEscaped(text, caretPos = -1) {
    const s = String(text || '');
    if (Number.isInteger(caretPos) && caretPos >= 0 && caretPos <= s.length) {
      return `${escHtml(s.slice(0, caretPos)).replace(/\n/g, '<br/>')}${CARET_HTML}${escHtml(s.slice(caretPos)).replace(/\n/g, '<br/>')}`;
    }
    return escHtml(s).replace(/\n/g, '<br/>');
  }

  function renderDocxBlockHtml(blk, caretPos = -1, extraMathmls = null, extraLatexs = null) {
    if (blk.type === 'math' && blk.mathml) {
      const mml = sanitizeDocxMathHtml(blk.mathml);
      const mathSrc = blk.latex ? `$$\n${blk.latex}\n$$` : '';
      const srcAttr = mathSrc ? ` data-math-src="${escHtml(mathSrc)}"` : '';
      const bodyAttr = Number.isInteger(blk.bodyIndex) ? ` data-docx-display-body-idx="${blk.bodyIndex}"` : '';
      const titleAttr = mathSrc ? ' title="选中 Ctrl+C 或点右上角复制原公式源码"' : '';
      const coreAttrs = `${srcAttr}${bodyAttr}${titleAttr}`;
      if (blk.tag) {
        return `<div class="paper-math-block"><div class="paper-math-row"><span class="paper-math-spacer" aria-hidden="true"></span><div class="paper-math-core"${coreAttrs}>${mml}</div><span class="paper-math-tag">${escHtml(blk.tag)}</span></div></div>`;
      }
      return `<div class="paper-math-block"><div class="paper-math-core"${coreAttrs}>${mml}</div></div>`;
    }
    if (blk.type === 'image' && blk.imageRel) {
      return `<figure class="paper-figure"><img class="paper-img" data-docx-rel="${escHtml(blk.imageRel)}" alt="${escHtml(blk.imageAlt || '')}" /><figcaption class="paper-img-alt">${escHtml(blk.imageAlt || blk.imageRel)}</figcaption></figure>`;
    }
    if (blk.type === 'protected') {
      return `<div class="docx-protected-chip"><span class="docx-lock-badge">🔒 Word 原生保护</span><span>${escHtml(blk.raw || '')}</span></div>`;
    }
    if (blk.type === 'table') {
      return renderTableHtml(blk.raw || '', caretPos, {
        isDocx: true,
        cellHtmlRows: Array.isArray(blk.cellHtmlRows) ? blk.cellHtmlRows : null,
        cellInlineMaths: Array.isArray(blk.cellInlineMaths) ? blk.cellInlineMaths : null,
        extraMathmls,
        extraLatexs,
        bodyIndex: Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : null,
        tableFontSizePt: blk.tableFontSizePt,
      });
    }
    const im = blk.inlineMaths || null;
    const hasInlineMaths = Array.isArray(im) && im.length > 0;
    const hasExtraMaths = Boolean(extraMathmls && Object.keys(extraMathmls).length > 0);
    const bodyIdx = Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : null;
    const renderInner = (rawText) => {
      if (caretPos < 0 && !hasExtraMaths && blk.htmlPreview) return sanitizeDocxMathHtml(blk.htmlPreview, im, bodyIdx);
      if (!blk.htmlPreview && !blk.hasRich && !hasInlineMaths && !hasExtraMaths && (caretPos < 0 || !DOCX_RICH_HINT_RE.test(String(rawText || '')))) {
        return renderDocxEscaped(rawText, caretPos);
      }
      return renderDocxPlain(rawText, caretPos, im, bodyIdx, extraMathmls, extraLatexs);
    };
    if (blk.type === 'heading') {
      const lvl = Math.max(1, Math.min(4, Number(blk.level) || 2));
      return `<h${lvl} class="paper-h paper-h${lvl}">${renderInner(blk.raw || '')}</h${lvl}>`;
    }
    if (blk.type === 'caption') {
      return `<div class="paper-caption">${renderInner(blk.raw || '')}</div>`;
    }
    if (blk.type === 'list') {
      return `<ul class="paper-list"><li>${renderInner(blk.raw || '')}</li></ul>`;
    }
    const raw = String(blk.raw || '');
    const noIndent = /^(?:式中|其中|注[:：]|注意[:：])/.test(raw.trim());
    return `<p class="paper-p${noIndent ? ' no-indent' : ''}">${renderInner(raw)}</p>`;
  }

  function stripTexCommentLocal(line) {
    let out = '';
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\' && i + 1 < line.length) {
        out += line[i] + line[i + 1];
        i++;
        continue;
      }
      if (line[i] === '%') break;
      out += line[i];
    }
    return out;
  }

  function extractTexInlineMathTokens(raw) {
    const src = String(raw || '').split(/\r?\n/).map(stripTexCommentLocal).join('\n');
    const list = [];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '\\' && src[i + 1] === '$') { i++; continue; }
      if (src[i] === '\\' && src[i + 1] === '(') {
        const end = src.indexOf('\\)', i + 2);
        if (end > i + 2) {
          list.push({ raw: src.slice(i, end + 2), inner: src.slice(i + 2, end) });
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '$' && src[i + 1] !== '$') {
        let j = i + 1;
        let found = -1;
        while (j < src.length) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '$') { found = j; break; }
          j++;
        }
        if (found > i + 1) {
          list.push({ raw: src.slice(i, found + 1), inner: src.slice(i + 1, found) });
          i = found;
          continue;
        }
      }
    }
    return list;
  }

  function annotateTexInlineMathHtml(html, blkRaw, capturedTexList) {
    if (!capturedTexList || !capturedTexList.length) return html;
    const pool = extractTexInlineMathTokens(blkRaw);
    const used = new Array(pool.length).fill(false);
    let idx = 0;
    return String(html || '').replace(/<span class="paper-math-inline([^"]*)">/g, (full, extraCls) => {
      const tex = capturedTexList[idx++];
      if (tex === undefined) return full;
      let hit = -1;
      for (let k = 0; k < pool.length; k++) {
        if (!used[k] && pool[k].inner === tex) { hit = k; break; }
      }
      if (hit < 0) {
        for (let k = 0; k < pool.length; k++) {
          if (!used[k] && pool[k].inner.replace(/\r?\n/g, ' ') === tex) { hit = k; break; }
        }
      }
      let rawWithDelims = `$${tex}$`;
      if (hit >= 0) {
        used[hit] = true;
        rawWithDelims = pool[hit].raw;
      }
      return `<span class="paper-math-inline${extraCls}" data-math-src="${escHtml(rawWithDelims)}" title="选中 Ctrl+C 可无损复制原公式源码">`;
    });
  }

  function renderDocBlockHtml(blk, isTex, caretPos = -1, autoEqNum = 0, isDocx = false, extraMathmls = null, extraLatexs = null) {
    if (isDocx) return renderDocxBlockHtml(blk, caretPos, extraMathmls, extraLatexs);
    if (isTex && window.TexParser) {
      const inlineCaptured = [];
      const wrappedRenderKatex = (tex, displayMode) => {
        if (!displayMode) inlineCaptured.push(String(tex || ''));
        return renderKatex(tex, displayMode, displayMode ? (blk.raw || '') : '');
      };
      let html = window.TexParser.renderTexBlockHtml(
        blk,
        { escHtml, renderKatex: wrappedRenderKatex, caretHtml: CARET_HTML },
        caretPos,
        autoEqNum,
      );
      if (inlineCaptured.length) {
        html = annotateTexInlineMathHtml(html, blk.raw || '', inlineCaptured);
      }
      return html;
    }
    return renderBlockHtml(blk, caretPos);
  }

  function detectEol(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
  }

  function isTableSep(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line || '');
  }

  function isListLine(line) {
    return /^\s*(?:[-*+]\s+|\d+\.\s+)/.test(line || '');
  }

  const IMAGE_LINE_RE = /^!\[([^\]]*)\]\((<[^>]+>|(?:[^()]|\([^)]*\))+?)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\s*$/;

  function cleanImgSrcAttr(rawSrc) {
    let s = String(rawSrc || '').trim();
    if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
    return s;
  }

  function isBlockBoundary(lines, i) {
    const t = (lines[i] || '').trim();
    if (!t) return true;
    if (/^#{1,6}\s+/.test(t)) return true;
    if (/^```/.test(t) || t.startsWith('$$')) return true;
    if (IMAGE_LINE_RE.test(t)) return true;
    if (/^(?:---|\*\*\*|___)\s*$/.test(t)) return true;
    if (t.startsWith('>') || isListLine(lines[i])) return true;
    if (t.includes('|') && isTableSep(lines[i + 1])) return true;
    return false;
  }

  function parseBlocks(text) {
    const rawLines = String(text || '').split(/\r?\n/);
    const blocks = [];
    let i = 0;
    while (i < rawLines.length) {
      const line = rawLines[i];
      const t = line.trim();
      if (!t) { i++; continue; }

      const start = i;
      if (/^```/.test(t)) {
        if (t.length >= 6 && t.slice(3).includes('```')) {
          i++;
        } else {
          i++;
          while (i < rawLines.length && !/^```/.test(rawLines[i].trim())) i++;
          if (i < rawLines.length) i++;
        }
        blocks.push({ startLine: start, endLine: i - 1, type: 'code', raw: rawLines.slice(start, i).join('\n') });
        continue;
      }
      if (t.startsWith('$$')) {
        if (t.length >= 4 && t.endsWith('$$')) {
          i++;
        } else {
          i++;
          while (i < rawLines.length && !rawLines[i].trim().endsWith('$$')) i++;
          if (i < rawLines.length) i++;
        }
        blocks.push({ startLine: start, endLine: i - 1, type: 'math', raw: rawLines.slice(start, i).join('\n') });
        continue;
      }
      if (/^#{1,6}\s+/.test(t)) {
        i++;
        blocks.push({ startLine: start, endLine: start, type: 'heading', raw: line });
        continue;
      }
      if (/^(?:---|\*\*\*|___)\s*$/.test(t)) {
        i++;
        blocks.push({ startLine: start, endLine: start, type: 'hr', raw: line });
        continue;
      }
      if (IMAGE_LINE_RE.test(t)) {
        i++;
        blocks.push({ startLine: start, endLine: start, type: 'image', raw: line });
        continue;
      }
      if (t.includes('|') && isTableSep(rawLines[i + 1])) {
        i += 2;
        while (i < rawLines.length && rawLines[i].trim() && rawLines[i].includes('|')) i++;
        blocks.push({ startLine: start, endLine: i - 1, type: 'table', raw: rawLines.slice(start, i).join('\n') });
        continue;
      }
      if (t.startsWith('>')) {
        i++;
        while (i < rawLines.length && rawLines[i].trim().startsWith('>')) i++;
        blocks.push({ startLine: start, endLine: i - 1, type: 'blockquote', raw: rawLines.slice(start, i).join('\n') });
        continue;
      }
      if (isListLine(line)) {
        i++;
        while (i < rawLines.length && rawLines[i].trim() && (isListLine(rawLines[i]) || /^\s{2,}\S/.test(rawLines[i]))) i++;
        blocks.push({ startLine: start, endLine: i - 1, type: 'list', raw: rawLines.slice(start, i).join('\n') });
        continue;
      }
      i++;
      while (i < rawLines.length && !isBlockBoundary(rawLines, i)) i++;
      const raw = rawLines.slice(start, i).join('\n');
      const isCaption = (i - start === 1)
        && t.length <= 80
        && /^(?:图|表)\s*[0-9A-Za-z]+[-—.][0-9A-Za-z]+(?:\s|[:：]|$)/.test(t)
        && !/[。；！？]/.test(t)
        && !/^(?:图|表)\s*[0-9A-Za-z]+[-—.][0-9A-Za-z]+(?:\s*\([A-Za-z0-9]+\))?\s*(?:(?:展示|给出|列出|表明|描绘|反映|呈现|刻画|归纳|揭示|体现)了?|(?:对比|说明|统计|显示|总结|比较|验证|绘制|分析|汇总|记录)了|所示|可见|可以看出|中(?:展示|给出|列出|表明|可见|所示|可以看出|包含|，|的)|为(?:了|此|如下|本文)|是|与|和|分别)/.test(t);
      blocks.push({ startLine: start, endLine: i - 1, type: isCaption ? 'caption' : 'paragraph', raw });
    }
    return { blocks, lines: rawLines, eol: detectEol(String(text || '')) };
  }

  function spliceBlockText(fullText, block, newRaw) {
    const eol = detectEol(fullText);
    const lines = String(fullText || '').split(/\r?\n/);
    const replacement = String(newRaw || '').replace(/\r\n/g, '\n').split('\n');
    lines.splice(block.startLine, block.endLine - block.startLine + 1, ...replacement);
    return lines.join(eol);
  }

  function insertAfterBlockText(fullText, block, newRaw) {
    const eol = detectEol(fullText);
    const lines = String(fullText || '').split(/\r?\n/);
    const insertLines = ['', ...String(newRaw || '').replace(/\r\n/g, '\n').split('\n')];
    lines.splice(block.endLine + 1, 0, ...insertLines);
    return lines.join(eol);
  }

  function deleteBlockText(fullText, block) {
    const eol = detectEol(fullText);
    const lines = String(fullText || '').split(/\r?\n/);
    let delStart = block.startLine;
    let delCount = block.endLine - block.startLine + 1;
    if (delStart + delCount < lines.length && !lines[delStart + delCount].trim()) delCount++;
    else if (delStart > 0 && !lines[delStart - 1].trim()) { delStart--; delCount++; }
    lines.splice(delStart, delCount);
    return lines.join(eol);
  }

  function smartJoinParagraphs(firstRaw, secondRaw, { isTex = false } = {}) {
    const left = String(firstRaw || '').replace(/[ \t\r\n]+$/, '');
    const right = String(secondRaw || '').replace(/^[ \t\r\n]+/, '');
    if (!left) return right;
    if (!right) return left;
    const needSpace = (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right))
      || (isTex && /\\[A-Za-z]+$/.test(left) && /^[A-Za-z]/.test(right));
    return needSpace ? `${left} ${right}` : `${left}${right}`;
  }

  function mergeBlocksText(fullText, firstBlk, secondBlk, mergedRaw) {
    const eol = detectEol(fullText);
    const lines = String(fullText || '').split(/\r?\n/);
    const replacement = String(mergedRaw || '').replace(/\r\n/g, '\n').split('\n');
    lines.splice(firstBlk.startLine, secondBlk.endLine - firstBlk.startLine + 1, ...replacement);
    return lines.join(eol);
  }

  function mergeArbitraryParagraphsText(fullText, blocks, keepIdx, absorbIdx, placement, { isTex = false } = {}) {
    if (!Array.isArray(blocks) || !Number.isInteger(keepIdx) || !Number.isInteger(absorbIdx)) return fullText;
    if (keepIdx === absorbIdx || keepIdx < 0 || keepIdx >= blocks.length || absorbIdx < 0 || absorbIdx >= blocks.length) {
      return fullText;
    }
    const keepBlk = blocks[keepIdx];
    const absorbBlk = blocks[absorbIdx];
    if (!keepBlk || !absorbBlk) return fullText;
    const mergedRaw = placement === 'prepend'
      ? smartJoinParagraphs(absorbBlk.raw, keepBlk.raw, { isTex })
      : smartJoinParagraphs(keepBlk.raw, absorbBlk.raw, { isTex });
    if (Math.abs(keepIdx - absorbIdx) === 1) {
      const firstBlk = keepIdx < absorbIdx ? keepBlk : absorbBlk;
      const secondBlk = keepIdx < absorbIdx ? absorbBlk : keepBlk;
      return mergeBlocksText(fullText, firstBlk, secondBlk, mergedRaw);
    }
    if (absorbIdx > keepIdx) {
      const removed = deleteBlockText(fullText, absorbBlk);
      return spliceBlockText(removed, keepBlk, mergedRaw);
    }
    const replaced = spliceBlockText(fullText, keepBlk, mergedRaw);
    return deleteBlockText(replaced, absorbBlk);
  }

  function moveBlockText(fullText, blocks, fromIdx, targetIdx, position) {
    if (!Array.isArray(blocks) || !Number.isInteger(fromIdx) || !Number.isInteger(targetIdx)) return fullText;
    if (fromIdx < 0 || fromIdx >= blocks.length || targetIdx < 0 || targetIdx >= blocks.length) return fullText;
    if (position !== 'before' && position !== 'after') return fullText;
    if (
      fromIdx === targetIdx
      || (position === 'before' && fromIdx === targetIdx - 1)
      || (position === 'after' && fromIdx === targetIdx + 1)
    ) {
      return fullText;
    }
    const eol = detectEol(fullText);
    const lines = String(fullText || '').split(/\r?\n/);
    const src = blocks[fromIdx];
    const tgt = blocks[targetIdx];
    if (!src || !tgt) return fullText;
    const movedLines = lines.slice(src.startLine, src.endLine + 1);
    let delStart = src.startLine;
    let delEnd = src.endLine;
    const prevIsBlank = delStart > 0 && !lines[delStart - 1].trim();
    const nextIsBlank = delEnd + 1 < lines.length && !lines[delEnd + 1].trim();
    if (prevIsBlank && nextIsBlank) {
      delEnd++;
    } else if (delStart === 0 && nextIsBlank) {
      delEnd++;
    } else if (delEnd === lines.length - 1 && prevIsBlank) {
      delStart--;
    }
    let insAt = position === 'before' ? tgt.startLine : (tgt.endLine + 1);
    const delCount = delEnd - delStart + 1;
    lines.splice(delStart, delCount);
    if (insAt > delEnd) insAt -= delCount;
    else if (insAt > delStart) insAt = delStart;
    if (
      delStart > 0 && delStart < lines.length
      && lines[delStart - 1].trim() !== '' && lines[delStart].trim() !== ''
    ) {
      lines.splice(delStart, 0, '');
      if (insAt >= delStart) insAt += 1;
    }
    insAt = Math.max(0, Math.min(lines.length, insAt));
    const toInsert = [...movedLines];
    if (insAt > 0 && lines[insAt - 1].trim() !== '') toInsert.unshift('');
    if (insAt < lines.length && lines[insAt].trim() !== '') toInsert.push('');
    lines.splice(insAt, 0, ...toInsert);
    return lines.join(eol);
  }

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderKatex(tex, displayMode, rawSource = '') {
    const clean = String(tex || '').trim();
    if (!clean) return '';
    const coreAttrs = (displayMode && rawSource)
      ? ` data-math-src="${escHtml(rawSource)}" title="选中 Ctrl+C 或点右上角复制原公式源码"`
      : '';
    if (window.temml && typeof window.temml.renderToString === 'function') {
      try {
        let tagText = '';
        let bodyTex = clean;
        if (displayMode) {
          const tm = bodyTex.match(/\\tag(\*)?\{([^{}]+)\}\s*$/);
          if (tm) {
            tagText = tm[1] ? tm[2].trim() : `(${tm[2].trim()})`;
            bodyTex = bodyTex.slice(0, tm.index).trim();
          }
        }
        const mml = window.temml.renderToString(bodyTex, {
          displayMode: Boolean(displayMode),
          xml: false,
          annotate: false,
          throwOnError: true,
          strict: false,
          trust: false,
          colorIsTextColor: true,
        });
        if (!displayMode) return mml;
        if (tagText) {
          return `<div class="paper-math-row"><span class="paper-math-spacer" aria-hidden="true"></span><div class="paper-math-core"${coreAttrs}>${mml}</div><span class="paper-math-tag">${escHtml(tagText)}</span></div>`;
        }
        return `<div class="paper-math-core"${coreAttrs}>${mml}</div>`;
      } catch {}
    }
    if (window.katex && typeof window.katex.renderToString === 'function') {
      try {
        const html = window.katex.renderToString(clean, {
          displayMode: Boolean(displayMode),
          throwOnError: false,
          strict: false,
          trust: false,
        });
        return displayMode ? `<div class="paper-math-core"${coreAttrs}>${html}</div>` : html;
      } catch {}
    }
    const fb = `<code class="math-fallback">${escHtml(clean)}</code>`;
    return displayMode ? `<div class="paper-math-core"${coreAttrs}>${fb}</div>` : fb;
  }

  const CARET_HTML = '<span class="preview-caret" aria-hidden="true"></span>';

  function renderInline(text, caretPos = -1) {
    const src = String(text || '');
    const hasCaret = Number.isInteger(caretPos) && caretPos >= 0 && caretPos <= src.length;
    let sentPrefix = '\u0000TI';
    while (src.includes(sentPrefix)) sentPrefix += '_';
    const tokens = [];
    const stash = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `${sentPrefix}${idx}\u0000`;
    };
    let caretEmitted = false;
    let out = '';

    for (let i = 0; i < src.length; i++) {
      if (hasCaret && !caretEmitted && i === caretPos) {
        out += stash(CARET_HTML);
        caretEmitted = true;
      }
      if (src[i] === '`') {
        const end = src.indexOf('`', i + 1);
        if (end > i + 1) {
          const active = hasCaret && caretPos > i && caretPos <= end + 1;
          if (active) caretEmitted = true;
          out += stash(`<code class="paper-code-inline${active ? ' caret-active' : ''}">${escHtml(src.slice(i + 1, end))}</code>`);
          i = end;
          continue;
        }
      }
      if (src[i] === '\\' && src[i + 1] === '$') {
        out += stash('$');
        if (hasCaret && caretPos === i + 1) { out += stash(CARET_HTML); caretEmitted = true; }
        i++;
        continue;
      }
      if (src[i] === '\\' && src[i + 1] === '(') {
        const end = src.indexOf('\\)', i + 2);
        if (end > i + 2) {
          const active = hasCaret && caretPos > i && caretPos <= end + 2;
          if (active) caretEmitted = true;
          const tex = src.slice(i + 2, end);
          const rawWithDelims = src.slice(i, end + 2);
          out += stash(`<span class="paper-math-inline${active ? ' caret-active' : ''}" data-math-src="${escHtml(rawWithDelims)}" title="选中 Ctrl+C 可无损复制原公式源码">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '$' && src[i + 1] !== '$') {
        let j = i + 1;
        let found = -1;
        while (j < src.length) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '$') { found = j; break; }
          j++;
        }
        if (found > i + 1) {
          const active = hasCaret && caretPos > i && caretPos <= found + 1;
          if (active) caretEmitted = true;
          const tex = src.slice(i + 1, found);
          const rawWithDelims = src.slice(i, found + 1);
          out += stash(`<span class="paper-math-inline${active ? ' caret-active' : ''}" data-math-src="${escHtml(rawWithDelims)}" title="选中 Ctrl+C 可无损复制原公式源码">${renderKatex(tex, false)}</span>`);
          i = found;
          continue;
        }
      }
      out += src[i];
    }
    if (hasCaret && !caretEmitted) out += stash(CARET_HTML);

    let html = escHtml(out);
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (full, label, rawHref) => {
      if (rawHref.includes('\u0000')) return full;
      const href = rawHref.trim();
      const probe = href.replace(/[\u0000-\u0020]+/g, '');
      const hasCtrlInScheme = /^[^:/?#]*[\u0000-\u001f]/.test(href);
      const safe = !hasCtrlInScheme && (/^[^/?#]*:/.test(probe)
        ? /^(?:https?:|mailto:)/i.test(probe)
        : (/^(?:https?:|mailto:|#|\/|\.\.?\/)/i.test(probe) || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(probe)));
      if (!safe) return label;
      return `${stash(`<a class="paper-link" href="${href}" target="_blank" rel="noopener noreferrer">`)}${label}${stash('</a>')}`;
    });
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
    html = html.replace(/\[(\d+(?:\s*[-–,，]\s*\d+)*)\]/g, '<sup class="paper-cite">[$1]</sup>');
    const restoreInlineRe = new RegExp(`${sentPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)\u0000`, 'g');
    return html.replace(restoreInlineRe, (_, k) => tokens[Number(k)]);
  }

  const DOCX_FORMULA_STICKY_RE = /⟦公式(\d+)⟧/y;

  function renderRichSnippetHtml(text, {
    isDocx = false,
    inlineMaths = null,
    bodyIndex = null,
    allowDisplayMath = true,
    allowMarkdown = !isDocx,
    allowInlineLatex = true,
  } = {}) {
    const src = String(text ?? '').replace(/\r\n/g, '\n');
    if (!src) return '';
    let sentPrefix = '\u0000RS';
    while (src.includes(sentPrefix)) sentPrefix += '_';
    const tokens = [];
    const stash = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `${sentPrefix}${idx}\u0000`;
    };
    const mathMap = new Map();
    if (Array.isArray(inlineMaths)) {
      inlineMaths.forEach((im, arrIdx) => {
        if (!im) return;
        const idxKey = String(im.idx || (arrIdx + 1));
        const ommlIdx = Number.isInteger(im.idx) ? (im.idx - 1) : arrIdx;
        const ph = im.placeholder || im.token || `⟦公式${idxKey}⟧`;
        const mathSrc = im.latex ? `$${im.latex}$` : ph;
        const mml = im.mathml ? sanitizeDocxMathHtml(im.mathml) : (im.latex ? renderKatex(im.latex, false) : '');
        mathMap.set(idxKey, { mml, mathSrc, ommlIdx });
      });
    }
    const bodyAttr = Number.isInteger(bodyIndex) ? ` data-docx-body-idx="${bodyIndex}"` : '';
    let out = '';
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '⟦') {
        if (mathMap.size > 0) {
          DOCX_FORMULA_STICKY_RE.lastIndex = i;
          const dm = DOCX_FORMULA_STICKY_RE.exec(src);
          if (dm) {
            const entry = mathMap.get(dm[1]);
            out += (entry && entry.mml)
              ? stash(`<span class="paper-math-inline" data-math-src="${escHtml(entry.mathSrc)}" data-docx-omml-idx="${entry.ommlIdx}"${bodyAttr}>${entry.mml}</span>`)
              : dm[0];
            i += dm[0].length - 1;
            continue;
          }
        }
        DOCX_ANY_FORMULA_STICKY_RE.lastIndex = i;
        const anyDm = DOCX_ANY_FORMULA_STICKY_RE.exec(src);
        if (anyDm) { out += anyDm[0]; i += anyDm[0].length - 1; continue; }
      }
      if ((!isDocx || allowMarkdown) && src[i] === '`') {
        const end = src.indexOf('`', i + 1);
        if (end > i + 1 && !src.slice(i + 1, end).includes('\n')) {
          out += stash(`<code class="paper-code-inline">${escHtml(src.slice(i + 1, end))}</code>`);
          i = end;
          continue;
        }
      }
      if ((allowInlineLatex || allowDisplayMath) && src[i] === '\\' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) {
        out += stash(isDocx ? '\\$' : '$');
        i++;
        continue;
      }
      if ((allowDisplayMath || allowInlineLatex) && src[i] === '$' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) {
        let end = -1;
        if (isDocx) {
          end = findClosingSingleLineDelim(src, i + 2, '$$');
        } else {
          let k = i + 2;
          while (k < src.length - 1) {
            const pos = src.indexOf('$$', k);
            if (pos < 0) break;
            if (!hasOddPrecedingBackslashes(src, pos)) { end = pos; break; }
            k = pos + 2;
          }
        }
        if (end > i + 2 && src.slice(i + 2, end).trim()) {
          const tex = src.slice(i + 2, end).trim();
          const rawWithDelims = src.slice(i, end + 2);
          out += allowDisplayMath
            ? stash(`<span class="prop-math-display">${renderKatex(tex, true, rawWithDelims)}</span>`)
            : stash(`<span class="paper-math-inline" data-math-src="${escHtml(rawWithDelims)}">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
        if (isDocx) {
          let j = i + 2;
          while (j < src.length && src[j] === '$') j++;
          out += src.slice(i, j);
          i = j - 1;
          continue;
        }
      }
      if ((allowDisplayMath || allowInlineLatex) && src[i] === '\\' && src[i + 1] === '[' && !hasOddPrecedingBackslashes(src, i)) {
        const end = isDocx ? findClosingSingleLineDelim(src, i + 2, '\\]') : src.indexOf('\\]', i + 2);
        if (end > i + 2 && src.slice(i + 2, end).trim()) {
          const tex = src.slice(i + 2, end).trim();
          const rawWithDelims = src.slice(i, end + 2);
          out += allowDisplayMath
            ? stash(`<span class="prop-math-display">${renderKatex(tex, true, rawWithDelims)}</span>`)
            : stash(`<span class="paper-math-inline" data-math-src="${escHtml(rawWithDelims)}">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
      }
      if (allowInlineLatex && src[i] === '\\' && src[i + 1] === '(' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '\\)');
        if (end > i + 2) {
          const tex = src.slice(i + 2, end).trim();
          out += stash(`<span class="paper-math-inline" data-math-src="${escHtml(src.slice(i, end + 2))}">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
      }
      if (allowInlineLatex && src[i] === '$' && src[i + 1] !== '$') {
        const found = findClosingInlineDollar(src, i);
        if (found > i + 1) {
          const tex = src.slice(i + 1, found);
          out += stash(`<span class="paper-math-inline" data-math-src="${escHtml(src.slice(i, found + 1))}">${renderKatex(tex, false)}</span>`);
          i = found;
          continue;
        }
      }
      out += src[i];
    }

    let html = isDocx ? renderDocxRichInline(out, null, null, null) : escHtml(out).replace(/\n/g, '<br/>');
    if (allowMarkdown) {
      html = html.replace(/\*\*([^*<>\n]+)\*\*/g, '<strong>$1</strong>');
      html = html.replace(/(?<!\*)\*([^*<>\n]+)\*(?!\*)/g, '<em>$1</em>');
      if (!isDocx) {
        html = html.replace(/\[(\d+(?:\s*[-–,，]\s*\d+)*)\]/g, '<sup class="paper-cite">[$1]</sup>');
      }
    }
    const restoreRe = new RegExp(`${sentPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)\u0000`, 'g');
    return html.replace(restoreRe, (_, k) => tokens[Number(k)]);
  }

  function hasOddPrecedingBackslashes(s, idx) {
    let bs = 0;
    for (let k = idx - 1; k >= 0 && s[k] === '\\'; k--) bs++;
    return (bs % 2) === 1;
  }

  function hasUnescapedSeq(s, seq) {
    let pos = 0;
    while (pos <= s.length - seq.length) {
      const hit = s.indexOf(seq, pos);
      if (hit < 0) return false;
      if (!hasOddPrecedingBackslashes(s, hit)) return true;
      pos = hit + 1;
    }
    return false;
  }

  function stripDisplayMathDelimiters(text) {
    const s = String(text ?? '').trim();
    if (s.length >= 4) {
      if (s.startsWith('$$') && s.endsWith('$$') && !hasOddPrecedingBackslashes(s, s.length - 2)) {
        const inner = s.slice(2, -2);
        if (!hasUnescapedSeq(inner, '$$')) return inner.trim();
      }
      if (s.startsWith('\\[') && s.endsWith('\\]') && !hasOddPrecedingBackslashes(s, s.length - 2)) {
        const inner = s.slice(2, -2);
        if (!hasUnescapedSeq(inner, '\\]')) return inner.trim();
      }
    }
    return s;
  }

  function findClosingSingleLineDelim(s, contentStart, closeDelim) {
    const len = closeDelim.length;
    let j = contentStart;
    while (j <= s.length - len && s[j] !== '\n' && s[j] !== '\r') {
      if (s[j] === '⟦') {
        DOCX_ANY_FORMULA_STICKY_RE.lastIndex = j;
        if (DOCX_ANY_FORMULA_STICKY_RE.test(s)) return -1;
      }
      if (s.startsWith(closeDelim, j) && !hasOddPrecedingBackslashes(s, j)) {
        return s.slice(contentStart, j).trim() ? j : -1;
      }
      j++;
    }
    return -1;
  }

  function findClosingInlineDollar(s, openIdx) {
    if (openIdx < 0 || openIdx + 1 >= s.length) return -1;
    if (s[openIdx] !== '$' || hasOddPrecedingBackslashes(s, openIdx)) return -1;
    const next = s[openIdx + 1];
    if (!next || next === '$' || /\s/.test(next)) return -1;
    let j = openIdx + 1;
    while (j < s.length && s[j] !== '\n' && s[j] !== '\r') {
      if (s[j] === '⟦') {
        DOCX_ANY_FORMULA_STICKY_RE.lastIndex = j;
        if (DOCX_ANY_FORMULA_STICKY_RE.test(s)) return -1;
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

  function expandDocxFormulaTokensToLatex(text, inlineMaths) {
    const src = String(text ?? '');
    if (!src || !Array.isArray(inlineMaths) || !inlineMaths.length) return src;
    const latexMap = new Map();
    inlineMaths.forEach((im, arrIdx) => {
      if (!im) return;
      const idxKey = String(im.idx || (arrIdx + 1));
      const tex = typeof im.latex === 'string' ? im.latex.trim() : '';
      if (tex) latexMap.set(idxKey, tex);
    });
    if (!latexMap.size) return src;
    return src.replace(/⟦公式(\d+)⟧/g, (full, k) => {
      const tex = latexMap.get(String(k));
      return tex ? `$${tex}$` : full;
    });
  }

  function extractInlineLatexExpressions(text, { isDisplayMathBlock = false } = {}) {
    const src = String(text ?? '').replace(/\r\n/g, '\n');
    if (!src.trim()) return [];
    if (isDisplayMathBlock) {
      const cleaned = stripDisplayMathDelimiters(src);
      return cleaned ? [cleaned] : [];
    }
    const out = [];
    const seen = new Set();
    const pushExpr = (expr) => {
      const t = String(expr || '').trim();
      if (t && !seen.has(t)) { seen.add(t); out.push(t); }
    };
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '⟦') {
        DOCX_ANY_FORMULA_STICKY_RE.lastIndex = i;
        const dm = DOCX_ANY_FORMULA_STICKY_RE.exec(src);
        if (dm) { i += dm[0].length - 1; continue; }
      }
      if (src[i] === '\\' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) { i++; continue; }
      if (src[i] === '$' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '$$');
        if (end > i + 2) { pushExpr(src.slice(i + 2, end)); i = end + 1; continue; }
        while (i + 1 < src.length && src[i + 1] === '$') i++;
        continue;
      }
      if (src[i] === '\\' && src[i + 1] === '[' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '\\]');
        if (end > i + 2) { pushExpr(src.slice(i + 2, end)); i = end + 1; continue; }
      }
      if (src[i] === '\\' && src[i + 1] === '(' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '\\)');
        if (end > i + 2) { pushExpr(src.slice(i + 2, end)); i = end + 1; continue; }
      }
      if (src[i] === '$' && src[i + 1] !== '$') {
        const end = findClosingInlineDollar(src, i);
        if (end > i + 1) { pushExpr(src.slice(i + 1, end)); i = end; continue; }
      }
    }
    return out;
  }

  function unescapeCellPipesOutsideMath(cell, { isDocx = false } = {}) {
    const s = String(cell || '');
    let out = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) {
        if (s[i + 1] === '|') { out += '|'; i++; continue; }
        out += s[i] + s[i + 1];
        i++;
        continue;
      }
      if (!isDocx && s[i] === '$' && s[i + 1] !== '$') {
        const end = findClosingInlineDollar(s, i);
        if (end > i + 1) { out += s.slice(i, end + 1); i = end; continue; }
      }
      out += s[i];
    }
    return out;
  }

  function splitTableRow(line, { unescapePipes = false, isDocx = false } = {}) {
    let s = String(line || '').trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) {
      let bs = 0;
      for (let k = s.length - 2; k >= 0 && s[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) s = s.slice(0, -1);
    }
    const cells = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < s.length) { cur += ch + s[i + 1]; i++; continue; }
      if (!isDocx && ch === '$' && s[i + 1] !== '$') {
        const end = findClosingInlineDollar(s, i);
        if (end > i + 1) { cur += s.slice(i, end + 1); i = end; continue; }
      }
      if (ch === '|') {
        const t = cur.trim();
        cells.push(unescapePipes ? unescapeCellPipesOutsideMath(t, { isDocx }) : t);
        cur = '';
        continue;
      }
      cur += ch;
    }
    const last = cur.trim();
    cells.push(unescapePipes ? unescapeCellPipesOutsideMath(last, { isDocx }) : last);
    return cells;
  }

  const PIPE_SEP_ROW_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;

  function parsePipeTableModel(raw, { allowEmptyBody = false, isDocx = false } = {}) {
    const lines = String(raw || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2 || !PIPE_SEP_ROW_RE.test(lines[1])) return null;
    const headers = splitTableRow(lines[0], { unescapePipes: true, isDocx });
    if (headers.length < 2 || headers.length > 24) return null;
    const rawAligns = splitTableRow(lines[1], { isDocx });
    const aligns = headers.map((_, i) => {
      const tok = (rawAligns[i] || '---').trim();
      if (/^:-{2,}:$/.test(tok)) return ':---:';
      if (/^-{2,}:$/.test(tok)) return '---:';
      if (/^:-{2,}$/.test(tok)) return ':---';
      return '---';
    });
    const rows = lines.slice(2).map((ln) => {
      const cols = splitTableRow(ln, { unescapePipes: true, isDocx });
      return headers.map((_, i) => cols[i] ?? '');
    });
    if (rows.length > 80) return null;
    if (!rows.length && !allowEmptyBody) rows.push(headers.map(() => ''));
    return { headers, aligns, rows };
  }

  function escapePipeCell(val, { isDocx = false } = {}) {
    const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < s.length) { out += ch + s[i + 1]; i++; continue; }
      if (!isDocx && ch === '$' && s[i + 1] !== '$') {
        const end = findClosingInlineDollar(s, i);
        if (end > i + 1) { out += s.slice(i, end + 1); i = end; continue; }
      }
      if (ch === '|') { out += '\\|'; continue; }
      out += ch;
    }
    return out;
  }

  function serializePipeTableModel(model, { isDocx = false } = {}) {
    if (!model || !Array.isArray(model.headers) || model.headers.length < 2) return '';
    const colN = model.headers.length;
    const fmtRow = (arr) => `| ${Array.from({ length: colN }, (_, i) => escapePipeCell(arr[i] ?? '', { isDocx })).join(' | ')} |`;
    const sepRow = `| ${Array.from({ length: colN }, (_, i) => model.aligns[i] || '---').join(' | ')} |`;
    return [fmtRow(model.headers), sepRow, ...model.rows.map((r) => fmtRow(r))].join('\n');
  }

  function clampWrapBounds(val, start, end, { isDocx = false, isTex = false, blockType = '' } = {}) {
    let s = start;
    let e = end;
    let minPos = 0;
    let maxPos = val.length;
    if (!isDocx) {
      if (isTex && blockType === 'heading') {
        const tm = val.match(/^\\(?:chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{/);
        if (tm && val.trimEnd().endsWith('}')) {
          minPos = tm[0].length;
          maxPos = val.lastIndexOf('}');
        }
      } else if (!isTex) {
        if (blockType === 'heading') {
          const hm = val.match(/^#{1,6}\s+/);
          if (hm) minPos = hm[0].length;
        } else if (blockType === 'list') {
          const lm = val.match(/^\s*(?:[-*+]|\d+\.)\s+/);
          if (lm) minPos = lm[0].length;
        } else if (blockType === 'blockquote') {
          const bm = val.match(/^>\s*/);
          if (bm) minPos = bm[0].length;
        }
      }
      if (s < minPos) s = minPos;
      if (e < s) e = s;
      if (e > maxPos) e = maxPos;
      if (s > maxPos) s = maxPos;
    } else {
      const tokRe = /⟦(?:公式|粘贴公式)\d+⟧|<\/?(?:b|i|sup|sub)>/gi;
      let m;
      while ((m = tokRe.exec(val)) !== null) {
        const ts = m.index;
        const te = ts + m[0].length;
        if (s === e) {
          if (ts < s && s < te) { s = te; e = te; break; }
        } else {
          if (ts < s && s < te) s = ts;
          if (ts < e && e < te) e = te;
        }
      }
    }
    return { s, e };
  }

  function applyInlineWrap(ta, openTok, closeTok, placeholder = '文本', opts = {}) {
    if (!ta) return;
    const val = ta.value;
    const rawStart = typeof ta.selectionStart === 'number' ? ta.selectionStart : val.length;
    const rawEnd = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : rawStart;
    const { s: start, e: end } = clampWrapBounds(val, rawStart, rawEnd, opts);
    const sel = val.slice(start, end);
    const before = val.slice(Math.max(0, start - openTok.length), start);
    const after = val.slice(end, end + closeTok.length);
    let starsBefore = 0;
    for (let k = start - 1; k >= 0 && val[k] === '*'; k--) starsBefore++;
    let starsAfter = 0;
    for (let k = end; k < val.length && val[k] === '*'; k++) starsAfter++;
    const singleStarIntoBold = openTok === '*' && closeTok === '*'
      && !(starsBefore % 2 === 1 && starsAfter % 2 === 1);
    const canUnwrapAround = Boolean(sel && before === openTok && after === closeTok && !singleStarIntoBold);
    const innerSel = sel.length >= openTok.length + closeTok.length
      ? sel.slice(openTok.length, sel.length - closeTok.length)
      : '';
    const canUnwrapInside = Boolean(
      sel && sel.startsWith(openTok) && sel.endsWith(closeTok)
      && sel.length > openTok.length + closeTok.length
      && !innerSel.includes(closeTok)
      && !(openTok === '*' && closeTok === '*' && innerSel.startsWith('*') && innerSel.endsWith('*')),
    );
    if (canUnwrapAround) {
      ta.value = val.slice(0, start - openTok.length) + sel + val.slice(end + closeTok.length);
      ta.setSelectionRange(start - openTok.length, end - openTok.length);
    } else if (canUnwrapInside) {
      ta.value = val.slice(0, start) + innerSel + val.slice(end);
      ta.setSelectionRange(start, start + innerSel.length);
    } else {
      const body = sel || placeholder;
      ta.value = val.slice(0, start) + openTok + body + closeTok + val.slice(end);
      ta.setSelectionRange(start + openTok.length, start + openTok.length + body.length);
    }
    ta.focus();
  }

  function findDocxInlineLatexSpans(text) {
    const src = String(text ?? '').replace(/\r\n/g, '\n');
    const spans = [];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '⟦') {
        DOCX_ANY_FORMULA_STICKY_RE.lastIndex = i;
        const dm = DOCX_ANY_FORMULA_STICKY_RE.exec(src);
        if (dm) { i += dm[0].length - 1; continue; }
      }
      if (src[i] === '\\' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) { i++; continue; }
      if (src[i] === '$' && src[i + 1] === '$' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '$$');
        if (end > i + 2) {
          const tex = src.slice(i + 2, end).trim();
          if (tex) spans.push({ start: i, end: end + 2, tex });
          i = end + 1;
          continue;
        }
        while (i + 1 < src.length && src[i + 1] === '$') i++;
        continue;
      }
      if (src[i] === '\\' && src[i + 1] === '[' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '\\]');
        if (end > i + 2) {
          const tex = src.slice(i + 2, end).trim();
          if (tex) spans.push({ start: i, end: end + 2, tex });
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '\\' && src[i + 1] === '(' && !hasOddPrecedingBackslashes(src, i)) {
        const end = findClosingSingleLineDelim(src, i + 2, '\\)');
        if (end > i + 2) {
          const tex = src.slice(i + 2, end).trim();
          if (tex) spans.push({ start: i, end: end + 2, tex });
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '$' && src[i + 1] !== '$') {
        const end = findClosingInlineDollar(src, i);
        if (end > i + 1) {
          const tex = src.slice(i + 1, end).trim();
          if (tex) spans.push({ start: i, end: end + 1, tex });
          i = end;
          continue;
        }
      }
    }
    return spans;
  }

  function renderTableHtml(raw, caretPos = -1, {
    isDocx = false, cellHtmlRows = null, cellInlineMaths = null,
    extraMathmls = null, extraLatexs = null, bodyIndex = null, tableFontSizePt = null,
  } = {}) {
    const pt = Number(tableFontSizePt);
    const tblStyleAttr = (Number.isFinite(pt) && pt >= 6 && pt <= 36)
      ? ` style="--paper-table-size:${((pt * 96) / 72).toFixed(2)}px"`
      : '';
    if (isDocx && caretPos < 0 && Array.isArray(cellHtmlRows) && cellHtmlRows.length > 0) {
      const lines = String(raw || '').split(/\r?\n/).filter((l) => l.trim());
      const rawHasPipe = lines.length >= 2 && isTableSep(lines[1]);
      const fbHeader = rawHasPipe ? splitTableRow(lines[0], { unescapePipes: true, isDocx: true }) : [];
      const aligns = rawHasPipe
        ? splitTableRow(lines[1], { isDocx: true }).map((c) => {
            if (c.startsWith(':') && c.endsWith(':')) return 'center';
            if (c.endsWith(':')) return 'right';
            return 'left';
          })
        : [];
      const fbBodyRows = rawHasPipe
        ? lines.slice(2).map((ln) => splitTableRow(ln, { unescapePipes: true, isDocx: true }))
        : [];
      const headCells = Array.isArray(cellHtmlRows[0]) ? cellHtmlRows[0] : [];
      const colCount = Math.max(
        headCells.length,
        fbHeader.length,
        ...cellHtmlRows.map((r) => (Array.isArray(r) ? r.length : 0)),
      );
      if (colCount > 0) {
        const renderDocxCell = (cellHtml, fallbackPlain) => {
          if (typeof cellHtml === 'string' && (cellHtml !== '' || !fallbackPlain)) {
            return sanitizeDocxMathHtml(cellHtml, null, bodyIndex);
          }
          return renderDocxPlain(fallbackPlain || '', -1, null, bodyIndex);
        };
        const ths = Array.from({ length: colCount }, (_, i) => (
          `<th data-tbl-row="0" data-tbl-col="${i}" style="text-align:${aligns[i] || 'center'}">${renderDocxCell(headCells[i], fbHeader[i] || '')}</th>`
        )).join('');
        const bodyRows = cellHtmlRows.slice(1).map((rowCells, rIdx) => {
          const rowArr = Array.isArray(rowCells) ? rowCells : [];
          const fbRow = fbBodyRows[rIdx] || [];
          const tds = Array.from({ length: colCount }, (_, i) => (
            `<td data-tbl-row="${rIdx + 1}" data-tbl-col="${i}" style="text-align:${aligns[i] || 'left'}">${renderDocxCell(rowArr[i], fbRow[i] || '')}</td>`
          )).join('');
          return `<tr>${tds}</tr>`;
        }).join('');
        return `<div class="paper-table-wrap"><table class="paper-table"${tblStyleAttr}><thead><tr>${ths}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
      }
    }
    const rawLines = raw.split(/\r?\n/);
    let caretRow = -1;
    let caretCol = -1;
    if (caretPos >= 0) {
      let acc = 0;
      for (let r = 0; r < rawLines.length; r++) {
        const len = rawLines[r].length;
        if (caretPos >= acc && caretPos <= acc + len) {
          caretRow = r;
          const prefix = rawLines[r].slice(0, caretPos - acc).replace(/^\s*\|/, '');
          caretCol = splitTableRow(prefix, { isDocx }).length - 1;
          break;
        }
        acc += len + 1;
      }
    }
    const lines = rawLines.filter((l) => l.trim());
    if (lines.length < 2) return `<p class="paper-p">${renderInline(raw, caretPos)}</p>`;
    const headers = splitTableRow(lines[0], { unescapePipes: true, isDocx });
    const aligns = splitTableRow(lines[1], { isDocx }).map((c) => {
      if (c.startsWith(':') && c.endsWith(':')) return 'center';
      if (c.endsWith(':')) return 'right';
      return 'left';
    });
    const renderCellInner = (txt, rIdx, cIdx) => {
      if (!isDocx) return renderInline(txt);
      const cellIms = (Array.isArray(cellInlineMaths) && Array.isArray(cellInlineMaths[rIdx]))
        ? cellInlineMaths[rIdx][cIdx]
        : null;
      return renderDocxRichInline(txt, cellIms, bodyIndex, extraMathmls, extraLatexs, { allowInlineLatex: true });
    };
    const ths = headers.map((h, i) => {
      const act = caretRow === 0 && caretCol === i ? ' class="caret-cell"' : '';
      return `<th${act} data-tbl-row="0" data-tbl-col="${i}" style="text-align:${aligns[i] || 'center'}">${renderCellInner(h, 0, i)}</th>`;
    }).join('');
    const rows = lines.slice(2).map((ln, rIdx) => {
      const cols = splitTableRow(ln, { unescapePipes: true, isDocx });
      const tds = headers.map((_, i) => {
        const act = caretRow === rIdx + 2 && caretCol === i ? ' class="caret-cell"' : '';
        return `<td${act} data-tbl-row="${rIdx + 1}" data-tbl-col="${i}" style="text-align:${aligns[i] || 'left'}">${renderCellInner(cols[i] || '', rIdx + 1, i)}</td>`;
      }).join('');
      return `<tr>${tds}</tr>`;
    }).join('');
    return `<div class="paper-table-wrap"><table class="paper-table"${tblStyleAttr}><thead><tr>${ths}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function renderBlockHtml(block, caretPos = -1) {
    const raw = block.raw;
    if (block.type === 'heading') {
      const m = raw.match(/^(#{1,6}\s+)(.*)$/);
      const lvl = m ? Math.min(4, m[1].trim().length) : 2;
      const body = m ? m[2] : raw;
      const adj = caretPos >= 0 && m ? Math.max(0, caretPos - m[1].length) : caretPos;
      return `<h${lvl} class="paper-h paper-h${lvl}">${renderInline(body, adj)}</h${lvl}>`;
    }
    if (block.type === 'math') {
      let inner = raw.trim().replace(/^\$\$/, '').replace(/\$\$$/, '').trim();
      return `<div class="paper-math-block">${renderKatex(inner, true, raw)}</div>`;
    }
    if (block.type === 'image') {
      const m = raw.trim().match(IMAGE_LINE_RE);
      const alt = m ? m[1] : '';
      const src = m ? cleanImgSrcAttr(m[2]) : '';
      return `<figure class="paper-figure"><img class="paper-img" data-rel-src="${escHtml(src)}" alt="${escHtml(alt)}" /><figcaption class="paper-img-alt">${escHtml(alt || src)}</figcaption></figure>`;
    }
    if (block.type === 'table') return renderTableHtml(raw, caretPos);
    if (block.type === 'caption') {
      const lead = raw.length - raw.trimStart().length;
      const adj = caretPos >= 0 ? Math.max(0, caretPos - lead) : -1;
      return `<div class="paper-caption">${renderInline(raw.trim(), adj)}</div>`;
    }
    if (block.type === 'hr') return '<hr class="paper-hr" />';
    if (block.type === 'code') {
      const code = raw.replace(/^```[^\n]*\n?/, '').replace(/\n?```\s*$/, '');
      return `<pre class="paper-pre"><code>${escHtml(code)}</code></pre>`;
    }
    if (block.type === 'blockquote') {
      const lines = raw.split(/\r?\n/).map((l) => renderInline(l.replace(/^\s*>\s?/, ''))).join('<br/>');
      return `<blockquote class="paper-quote">${lines}</blockquote>`;
    }
    if (block.type === 'list') {
      const lines = raw.split(/\r?\n/);
      const ordered = /^\s*\d+\.\s+/.test(lines[0] || '');
      const items = lines.map((l) => `<li>${renderInline(l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''))}</li>`).join('');
      return ordered ? `<ol class="paper-list">${items}</ol>` : `<ul class="paper-list">${items}</ul>`;
    }
    const noIndent = /^(?:式中|其中|注[:：]|注意[:：])/.test(raw.trim());
    return `<p class="paper-p${noIndent ? ' no-indent' : ''}">${renderInline(raw.replace(/\n/g, ' '), caretPos)}</p>`;
  }

  function mapFontFamily(cn, en) {
    const enPart = en ? `"${en}"` : '"Times New Roman"';
    const cnName = cn || 'SimSun';
    const isSans = /Hei|YaHei|DengXian|PingFang/i.test(cnName);
    const fallback = isSans
      ? '"SimHei", "Heiti SC", "PingFang SC", "Noto Sans CJK SC", sans-serif'
      : '"SimSun", "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", serif';
    return `${enPart}, "${cnName}", ${fallback}`;
  }

  function applyPresetStyle(sheetEl, preset) {
    if (!sheetEl) return;
    const p = preset || {};
    const bodySz = Number(p.body_size_pt) || 12;
    const bodyPx = (bodySz * 96) / 72;
    const rawTblSz = Number(p.table_size_pt);
    const tableSz = (Number.isFinite(rawTblSz) && rawTblSz >= 6 && rawTblSz <= 36) ? rawTblSz : 10.5;
    const tablePx = (tableSz * 96) / 72;
    const lh = p.line_spacing_type === 'exact'
      ? `${((Number(p.line_spacing_val) || 20) * 96) / 72}px`
      : String(Number(p.line_spacing_val) || 1.5);
    const indent = `${p.first_line_indent_chars ?? 2}em`;

    sheetEl.style.setProperty('--paper-font-body', mapFontFamily(p.body_font_cn || 'SimSun', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-font-h1', mapFontFamily((p.h1 && p.h1.font_cn) || 'SimHei', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-font-h2', mapFontFamily((p.h2 && p.h2.font_cn) || 'SimHei', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-font-h3', mapFontFamily((p.h3 && p.h3.font_cn) || 'SimHei', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-body-size', `${bodyPx.toFixed(2)}px`);
    sheetEl.style.setProperty('--paper-table-size', `${tablePx.toFixed(2)}px`);
    sheetEl.style.setProperty('--paper-line-height', lh);
    sheetEl.style.setProperty('--paper-indent', indent);
    sheetEl.style.setProperty('--paper-h1-size', `${(((p.h1 && p.h1.size_pt) || 16) * 96 / 72).toFixed(2)}px`);
    sheetEl.style.setProperty('--paper-h2-size', `${(((p.h2 && p.h2.size_pt) || 14) * 96 / 72).toFixed(2)}px`);
    sheetEl.style.setProperty('--paper-h3-size', `${(((p.h3 && p.h3.size_pt) || 12) * 96 / 72).toFixed(2)}px`);
    sheetEl.style.setProperty('--paper-h1-align', (p.h1 && p.h1.align) || 'center');
    sheetEl.style.setProperty('--paper-h2-align', (p.h2 && p.h2.align) || 'left');
    sheetEl.style.setProperty('--paper-h3-align', (p.h3 && p.h3.align) || 'left');

    const PX_PER_CM = 794 / 21.0;
    const ml = Math.max(0.8, Math.min(5.0, Number(p.margin_left_cm) || 3.17));
    const mr = Math.max(0.8, Math.min(5.0, Number(p.margin_right_cm) || 3.17));
    const mt = Math.max(0.5, Math.min(6.0, Number(p.margin_top_cm) || 2.54));
    const mb = Math.max(0.5, Math.min(6.0, Number(p.margin_bottom_cm) || 2.54));
    const avgXCm = (ml + mr) / 2;
    const padXMaxPx = Math.round(Math.max(28, Math.min(132, avgXCm * PX_PER_CM)));
    const padTopPx = Math.round(Math.max(18, Math.min(48, mt * PX_PER_CM * 0.35)));
    const padBotPx = Math.round(Math.max(16, Math.min(44, mb * PX_PER_CM * 0.32)));
    const pageTarget = (sheetEl.closest && sheetEl.closest('.paper-page')) || sheetEl;
    pageTarget.style.setProperty('--page-pad-x', `${padXMaxPx}px`);
    pageTarget.style.setProperty('--page-pad-top', `${padTopPx}px`);
    pageTarget.style.setProperty('--page-pad-bottom', `${padBotPx}px`);
    pageTarget.style.setProperty('--page-pad-x-px', `${padXMaxPx}px`);
    if (typeof getComputedStyle === 'function') {
      const padL = parseFloat(getComputedStyle(pageTarget).paddingLeft);
      if (Number.isFinite(padL) && padL > 0) {
        pageTarget.style.setProperty('--page-pad-x-px', `${padL.toFixed(2)}px`);
      }
    }
  }

  const FIG_STATUS_META = {
    todo:   { label: '待修改', cls: 'st-todo',   icon: '●' },
    doing:  { label: '修改中', cls: 'st-doing',  icon: '◐' },
    review: { label: '待验收', cls: 'st-review', icon: '✦' },
    done:   { label: '已定稿', cls: 'st-done',   icon: '✓' },
  };

  function parseImageMeta(raw) {
    const m = String(raw || '').trim().match(IMAGE_LINE_RE);
    return { alt: m ? m[1].trim() : '', src: m ? cleanImgSrcAttr(m[2]) : '' };
  }

  function normRelKey(src) {
    let s = String(src || '').trim();
    const m = s.match(/^(.*?\.(?:png|jpe?g|gif|webp|svg|bmp))(?:[?#].*)?$/i);
    s = m ? m[1] : s.split(/[?#]/)[0];
    try { s = decodeURIComponent(s); } catch {}
    return s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  }

  function normalizeBlockRaw(raw) {
    return String(raw || '').replace(/\r\n/g, '\n').trim().replace(/[ \t]+/g, ' ');
  }

  function computeBlockAnchor(raw, occurrence = 0) {
    const norm = normalizeBlockRaw(raw);
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < norm.length; i++) {
      const c = norm.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 0x85ebca6b) >>> 0;
    }
    const hex = h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
    return occurrence > 0 ? `${hex}#${occurrence}` : hex;
  }

  function makeBlockSnippet(raw, maxLen = 96) {
    const oneLine = normalizeBlockRaw(raw).replace(/\n+/g, ' ');
    return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
  }

  function computeFileBlockAnchors(blks) {
    const counts = new Map();
    return blks.map((b) => {
      const base = computeBlockAnchor(b.raw, 0);
      const occ = counts.get(base) || 0;
      counts.set(base, occ + 1);
      return occ > 0 ? `${base}#${occ}` : base;
    });
  }

  function formatRevisionPrompt(figItems, blkItems, mdPath) {
    const figs = figItems || [];
    const blks = blkItems || [];
    const title = figs.length && blks.length
      ? '# 待修改论文清单（插图 + 段落，来自侧栏标注）'
      : (blks.length ? '# 待修改段落清单（来自侧栏论文标注）' : '# 待修改插图清单（来自侧栏论文标注）');
    const lines = [title, mdPath ? `- 对应章节：\`${mdPath}\`` : '', ''];
    let idx = 1;
    figs.forEach((it) => {
      const meta = FIG_STATUS_META[it.status] || FIG_STATUS_META.todo;
      lines.push(`## ${idx++}. [插图] ${it.alt || it.relSrc} [${meta.label}]`);
      lines.push(`- 图片路径：\`${it.absPath || it.relSrc}\``);
      lines.push(`- 修改要求：${it.note || '（未填写具体修改说明）'}`);
      lines.push('');
    });
    blks.forEach((it) => {
      const meta = FIG_STATUS_META[it.status] || FIG_STATUS_META.todo;
      const tName = TYPE_LABELS[it.blockType] || '段落';
      const loc = it.startLine ? `第 ${it.startLine}${it.endLine && it.endLine !== it.startLine ? `-${it.endLine}` : ''} 行` : '';
      lines.push(`## ${idx++}. [${tName}${loc ? ` · ${loc}` : ''}] [${meta.label}]`);
      if (it.snippet) lines.push(`- 原文摘录：${it.snippet}`);
      lines.push(`- 修改要求：${it.note || '（未填写具体修改说明）'}`);
      lines.push('');
    });
    return lines.filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n').trim();
  }

  window.PaperBlocks = {
    TYPE_LABELS, FIG_STATUS_META, DOCX_RICH_HINT_RE, CARET_HTML, IMAGE_LINE_RE, PIPE_SEP_ROW_RE,
    isTexPath, isDocxPath, parseDocBlocks, parseDocImageMeta,
    sanitizeDocxMathHtml, renderDocxRichInline, snapDocxCaretPos, renderDocxPlain, renderDocxEscaped, renderDocxBlockHtml,
    stripTexCommentLocal, extractTexInlineMathTokens, annotateTexInlineMathHtml, renderDocBlockHtml,
    detectEol, isTableSep, isListLine, cleanImgSrcAttr, isBlockBoundary, parseBlocks,
    spliceBlockText, insertAfterBlockText, deleteBlockText, smartJoinParagraphs, mergeBlocksText, mergeArbitraryParagraphsText, moveBlockText,
    escHtml, renderKatex, renderInline, renderRichSnippetHtml,
    hasOddPrecedingBackslashes, stripDisplayMathDelimiters,
    expandDocxFormulaTokensToLatex, extractInlineLatexExpressions, findDocxInlineLatexSpans,
    findClosingInlineDollar, unescapeCellPipesOutsideMath, splitTableRow, parsePipeTableModel, escapePipeCell, serializePipeTableModel,
    clampWrapBounds, applyInlineWrap, renderTableHtml, renderBlockHtml, mapFontFamily, applyPresetStyle,
    parseImageMeta, normRelKey, normalizeBlockRaw, computeBlockAnchor, makeBlockSnippet, computeFileBlockAnchors, formatRevisionPrompt,
  };
})();
