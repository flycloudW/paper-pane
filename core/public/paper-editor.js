(function () {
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
    'msqrt', 'mroot', 'mover', 'munder', 'mtable', 'mtr', 'mtd', 'span', 'br',
    'sup', 'sub', 'strong', 'em', 'b', 'i',
  ]);
  const DOCX_SAFE_ATTRS = new Set(['xmlns', 'display', 'class']);
  const DOCX_TAG_OPEN = { b: '<strong>', i: '<em>', sup: '<sup class="paper-cite">', sub: '<sub>' };
  const DOCX_TAG_CLOSE = { b: '</strong>', i: '</em>', sup: '</sup>', sub: '</sub>' };
  const DOCX_RICH_HINT_RE = /⟦(?:公式|粘贴公式)\d+⟧|<(?:b|i|sup|sub)>/i;
  let lastCopiedDocxMath = null;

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
          for (const attr of Array.from(ch.attributes)) {
            if (!DOCX_SAFE_ATTRS.has(attr.name.toLowerCase())) ch.removeAttribute(attr.name);
          }
          if (hasIm && tag === 'span' && /\bpaper-math-inline\b/.test(ch.getAttribute('class') || '')) {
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
        }
      };
      walk(root);
      return root.innerHTML;
    } catch {
      return escHtml(s);
    }
  }

  function renderDocxRichInline(raw, inlineMaths = null, bodyIndex = null, extraMathmls = null, extraLatexs = null) {
    const mathMap = new Map();
    if (Array.isArray(inlineMaths)) {
      inlineMaths.forEach((im, arrIdx) => {
        if (!im) return;
        const idxKey = String(im.idx || (arrIdx + 1));
        const ommlIdx = Number.isInteger(im.idx) ? (im.idx - 1) : arrIdx;
        const ph = im.placeholder || im.token || `⟦公式${idxKey}⟧`;
        const mathSrc = im.latex ? `$${im.latex}$` : ph;
        mathMap.set(idxKey, { mml: sanitizeDocxMathHtml(im.mathml || ''), mathSrc, ommlIdx });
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
        out += escHtml(tok.raw).replace(/\n/g, '<br/>');
      } else if (tok.kind === 'math') {
        const entry = mathMap.get(tok.idx);
        if (pastedMap.has(tok.raw)) {
          const editedTex = pastedLatexMap.get(tok.raw);
          const src = editedTex ? `$${editedTex}$` : (entry ? entry.mathSrc : tok.raw);
          const idxAttr = entry ? ` data-docx-omml-idx="${entry.ommlIdx}"` : '';
          out += `<span class="paper-math-inline" data-math-src="${escHtml(src)}"${idxAttr}${bodyAttr} title="已编辑的 Word 原生公式">${pastedMap.get(tok.raw)}</span>`;
        } else {
          out += entry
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
    if (blk.type === 'table') return renderTableHtml(blk.raw || '', caretPos, { isDocx: true });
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

  function renderRichSnippetHtml(text, { isDocx = false, inlineMaths = null, bodyIndex = null, allowDisplayMath = true, allowMarkdown = !isDocx } = {}) {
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
        mathMap.set(idxKey, { mml: sanitizeDocxMathHtml(im.mathml || ''), mathSrc, ommlIdx });
      });
    }
    const bodyAttr = Number.isInteger(bodyIndex) ? ` data-docx-body-idx="${bodyIndex}"` : '';
    let out = '';
    for (let i = 0; i < src.length; i++) {
      if (src[i] === '⟦' && mathMap.size > 0) {
        DOCX_FORMULA_STICKY_RE.lastIndex = i;
        const dm = DOCX_FORMULA_STICKY_RE.exec(src);
        if (dm) {
          const entry = mathMap.get(dm[1]);
          out += entry
            ? stash(`<span class="paper-math-inline" data-math-src="${escHtml(entry.mathSrc)}" data-docx-omml-idx="${entry.ommlIdx}"${bodyAttr}>${entry.mml}</span>`)
            : dm[0];
          i += dm[0].length - 1;
          continue;
        }
      }
      if (src[i] === '`') {
        const end = src.indexOf('`', i + 1);
        if (end > i + 1 && !src.slice(i + 1, end).includes('\n')) {
          out += stash(`<code class="paper-code-inline">${escHtml(src.slice(i + 1, end))}</code>`);
          i = end;
          continue;
        }
      }
      if (src[i] === '\\' && src[i + 1] === '$') {
        let bs = 0;
        for (let k = i; k >= 0 && src[k] === '\\'; k--) bs++;
        if (bs % 2 === 1) { out += stash('$'); i++; continue; }
      }
      if (src[i] === '$' && src[i + 1] === '$') {
        const end = src.indexOf('$$', i + 2);
        if (end > i + 2) {
          const tex = src.slice(i + 2, end).trim();
          const rawWithDelims = src.slice(i, end + 2);
          out += allowDisplayMath
            ? stash(`<span class="prop-math-display">${renderKatex(tex, true, rawWithDelims)}</span>`)
            : stash(`<span class="paper-math-inline" data-math-src="${escHtml(rawWithDelims)}">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '\\' && src[i + 1] === '[') {
        const end = src.indexOf('\\]', i + 2);
        if (end > i + 2) {
          const tex = src.slice(i + 2, end).trim();
          const rawWithDelims = src.slice(i, end + 2);
          out += allowDisplayMath
            ? stash(`<span class="prop-math-display">${renderKatex(tex, true, rawWithDelims)}</span>`)
            : stash(`<span class="paper-math-inline" data-math-src="${escHtml(rawWithDelims)}">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '\\' && src[i + 1] === '(') {
        const end = src.indexOf('\\)', i + 2);
        if (end > i + 2 && !src.slice(i + 2, end).includes('\n')) {
          const tex = src.slice(i + 2, end);
          out += stash(`<span class="paper-math-inline" data-math-src="${escHtml(src.slice(i, end + 2))}">${renderKatex(tex, false)}</span>`);
          i = end + 1;
          continue;
        }
      }
      if (src[i] === '$' && src[i + 1] !== '$') {
        let j = i + 1;
        let found = -1;
        while (j < src.length && src[j] !== '\n') {
          if (src[j] === '\\' && j + 1 < src.length && src[j + 1] !== '\n') { j += 2; continue; }
          if (src[j] === '$') { found = j; break; }
          j++;
        }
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

  function findClosingInlineDollar(s, openIdx) {
    if (openIdx + 1 >= s.length || /\s/.test(s[openIdx + 1])) return -1;
    let j = openIdx + 1;
    while (j < s.length && s[j] !== '\n') {
      if (s[j] === '\\' && j + 1 < s.length && s[j + 1] !== '\n') { j += 2; continue; }
      if (s[j] === '$') {
        if (j > openIdx + 1 && !/\s/.test(s[j - 1]) && !/\d/.test(s[j + 1] || '')) return j;
        return -1;
      }
      j++;
    }
    return -1;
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

  function renderTableHtml(raw, caretPos = -1, { isDocx = false } = {}) {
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
    const ths = headers.map((h, i) => {
      const act = caretRow === 0 && caretCol === i ? ' class="caret-cell"' : '';
      return `<th${act} style="text-align:${aligns[i] || 'center'}">${renderInline(h)}</th>`;
    }).join('');
    const rows = lines.slice(2).map((ln, rIdx) => {
      const cols = splitTableRow(ln, { unescapePipes: true, isDocx });
      const tds = headers.map((_, i) => {
        const act = caretRow === rIdx + 2 && caretCol === i ? ' class="caret-cell"' : '';
        return `<td${act} style="text-align:${aligns[i] || 'left'}">${renderInline(cols[i] || '')}</td>`;
      }).join('');
      return `<tr>${tds}</tr>`;
    }).join('');
    return `<div class="paper-table-wrap"><table class="paper-table"><thead><tr>${ths}</tr></thead><tbody>${rows}</tbody></table></div>`;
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
    const lh = p.line_spacing_type === 'exact'
      ? `${((Number(p.line_spacing_val) || 20) * 96) / 72}px`
      : String(Number(p.line_spacing_val) || 1.5);
    const indent = `${p.first_line_indent_chars ?? 2}em`;

    sheetEl.style.setProperty('--paper-font-body', mapFontFamily(p.body_font_cn || 'SimSun', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-font-h1', mapFontFamily((p.h1 && p.h1.font_cn) || 'SimHei', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-font-h2', mapFontFamily((p.h2 && p.h2.font_cn) || 'SimHei', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-font-h3', mapFontFamily((p.h3 && p.h3.font_cn) || 'SimHei', p.body_font_en || 'Times New Roman'));
    sheetEl.style.setProperty('--paper-body-size', `${bodyPx.toFixed(2)}px`);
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
    const padXMaxPx = Math.round(Math.max(24, Math.min(126, avgXCm * PX_PER_CM)));
    const padXPct = Math.max(4.5, Math.min(11.5, (avgXCm / 21.0) * 65)).toFixed(2);
    const padTopPx = Math.round(Math.max(18, Math.min(48, mt * PX_PER_CM * 0.35)));
    const padBotPx = Math.round(Math.max(16, Math.min(44, mb * PX_PER_CM * 0.32)));
    const pageTarget = (sheetEl.closest && sheetEl.closest('.paper-page')) || sheetEl;
    pageTarget.style.setProperty('--page-pad-x', `clamp(20px, ${padXPct}%, ${padXMaxPx}px)`);
    pageTarget.style.setProperty('--page-pad-top', `${padTopPx}px`);
    pageTarget.style.setProperty('--page-pad-bottom', `${padBotPx}px`);
    if (typeof getComputedStyle === 'function') {
      const padL = parseFloat(getComputedStyle(pageTarget).paddingLeft);
      if (Number.isFinite(padL) && padL > 0) {
        pageTarget.style.setProperty('--page-pad-x-px', `${padL.toFixed(2)}px`);
      }
    }
  }

  function autoResize(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(44, ta.scrollHeight + 4)}px`;
  }

  const INTERACTIVE_BLOCK_UI_SEL = [
    'button', 'a', 'input', 'select', 'textarea',
    '.fig-tag-bar', '.blk-tag-bar', '.fig-tag-banner', '.blk-tag-banner',
    '.fig-tag-ghost', '.fig-tag-editor', '.prop-review-card',
    '.blk-bm-btn', '.bm-ribbon', '.bm-note-editor',
    '.blk-drag-handle',
    '.block-editor', '.block-editor-box', '.wys-math-pop', '.soft-unlock-bar',
    '[data-fig-ui="1"]', '[data-blk-ui="1"]', '[data-prop-ui="1"]', '[data-bm-ui="1"]', '[data-drag-ui="1"]',
  ].join(', ');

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

  function createPaperEditor(opts) {
    const {
      container, sheetEl, headerEl, pageBadgeEl, fetchBlobUrl,
      onTextChange, onLiveInput, onEditStateChange, onSaveRequest, onSaveFigureTag, onSaveBlockTag, onCopyPrompt,
      onCopyFormula,
      onSaveBookmark, onClearBookmark,
      onDocxPatch, onConvertDocxLatex, onReadOnlyNotice,
      onAcceptProposal, onRejectProposal, onDismissProposal, onDiscussProposal, onOpenReviewDrawer,
      onStepProposal, onDispatchItem, onDispatchAll,
    } = opts;
    let fullText = '';
    let filePath = '';
    let docKind = 'md';
    let docxModel = null;
    let currentPreset = null;
    let chapterHeaderText = '';
    let blocks = [];
    let blockAnchors = [];
    let eqNums = [];
    let activeIdx = -1;
    let activeTa = null;
    let activeWrap = null;
    let activeRoleSel = null;
    let activeGetRole = null;
    let activeUpdateLivePreview = null;
    let activeSyncFromDraft = null;
    let activeCustomCommit = null;
    let activeWysCtrl = null;
    let pendingCommitPromise = null;
    let activeForceUnlock = false;
    let activeConflictOverride = false;
    let activeConflictBanner = '';
    let activeExtraOmmls = {};
    let activeExtraMathmls = {};
    let activeExtraLatexs = {};
    let softUnlockIdx = -1;
    let dragState = null;
    let pageTops = [0];
    let totalPages = 1;
    let wideMathBlocks = [];
    let wideJumpCursor = 0;
    let pendingAnchorLock = null;
    let pendingAnchorTimer = null;
    let inBatchRender = false;
    let figureTagsByRel = {};
    let pendingFigItems = [];
    let blockTagsByAnchor = {};
    let pendingBlockItems = [];
    let proposals = [];
    let currentBookmark = null;
    let bookmarkNoteOpen = false;
    const propBlobUrls = [];
    let propBlobGen = 0;
    let figJumpCursor = 0;
    let openTagIdx = -1;
    let openBlockTagIdx = -1;
    let paginateTimer = null;
    let scrollRaf = 0;
    const A4_PAGED_STORAGE_KEY = 'pp_a4_paged_v1';
    const readSavedA4PagedMode = () => {
      try { return localStorage.getItem(A4_PAGED_STORAGE_KEY) !== '0'; } catch { return true; }
    };
    const writeSavedA4PagedMode = (val) => {
      try { localStorage.setItem(A4_PAGED_STORAGE_KEY, val ? '1' : '0'); } catch {}
    };
    let a4PagedMode = readSavedA4PagedMode();
    const undoStack = [];
    const imgCache = new Map();

    function syncPagedModeClass() {
      const pageEl = sheetEl && sheetEl.closest ? sheetEl.closest('.paper-page') : null;
      if (pageEl) pageEl.classList.toggle('is-continuous-mode', !a4PagedMode);
    }

    function syncResolvedPagePadX() {
      const pageEl = sheetEl && sheetEl.closest ? sheetEl.closest('.paper-page') : null;
      if (!pageEl || typeof getComputedStyle !== 'function') return;
      const padL = parseFloat(getComputedStyle(pageEl).paddingLeft);
      if (Number.isFinite(padL) && padL > 0) {
        pageEl.style.setProperty('--page-pad-x-px', `${padL.toFixed(2)}px`);
      }
    }

    syncPagedModeClass();

    function clearImgCache() {
      for (const u of imgCache.values()) URL.revokeObjectURL(u);
      imgCache.clear();
    }

    function getPageBodyHeightPx() {
      const mt = Number(currentPreset && currentPreset.margin_top_cm) || 2.54;
      const mb = Number(currentPreset && currentPreset.margin_bottom_cm) || 2.54;
      const usableMm = Math.max(150, 297 - (mt + mb) * 10);
      const baseH = (usableMm / 25.4) * 96 - 12;
      const sheetW = sheetEl.clientWidth || 567;
      const narrowScale = sheetW < 567 ? Math.min(1.42, 567 / Math.max(360, sheetW)) : 1.0;
      return Math.round(baseH * narrowScale);
    }

    let lastPageBadgeHtml = '';

    function updatePageBadge() {
      if (!pageBadgeEl) return;
      if (!blocks.length) { lastPageBadgeHtml = ''; pageBadgeEl.classList.add('hidden'); return; }
      const probeY = container.scrollTop + Math.min(220, container.clientHeight * 0.32);
      let cur = 1;
      for (let i = 0; i < pageTops.length; i++) {
        if (probeY >= pageTops[i]) cur = i + 1;
        else break;
      }
      const warnTxt = wideMathBlocks.length
        ? ` <span class="pb-warn-pill" title="点击定位下一条可能跨行的过宽公式">· ⚠ ${wideMathBlocks.length} 处偏宽</span>`
        : '';
      const figN = pendingFigItems.length;
      const blkN = pendingBlockItems.length;
      const tagLabel = (figN && blkN)
        ? `${figN} 图 / ${blkN} 段待改`
        : (figN ? `${figN} 图待改` : (blkN ? `${blkN} 段待改` : ''));
      const figTxt = tagLabel
        ? ` <span class="pb-fig-pill" title="点击定位下一处待修改/修改中的插图或段落">· 🏷 ${tagLabel}</span><button type="button" class="pb-dispatch-btn" title="自动将本章所有待改插图与段落派发给子代理并发修改，改完原地弹 Diff 等你决定是否采纳">⚡ 派子代理改</button><button type="button" class="pb-copy-btn" title="复制本章所有待改插图与段落修改清单">复制</button>`
        : '';
      const revN = proposals.filter((x) => x.status === 'pending_review').length;
      const revTxt = revN
        ? ` <span class="pb-review-pill" title="点击跳转到待验收提案">· ✦ ${revN} 待验收</span>`
        : '';
      let bmTxt = '';
      if (currentBookmark && typeof currentBookmark === 'object') {
        const headingTxt = String(currentBookmark.heading || '').trim();
        const shortHeading = headingTxt
          ? (headingTxt.length > 14 ? `${headingTxt.slice(0, 13).trimEnd()}…` : headingTxt)
          : '此处';
        const timeStr = formatBookmarkTime(currentBookmark.updatedAt || currentBookmark.savedAt || currentBookmark.createdAt);
        const bmTitle = [
          timeStr ? `上次改到这里（${timeStr}）` : '上次改到这里',
          headingTxt ? `章节：${headingTxt}` : '',
          currentBookmark.note ? `备忘：${String(currentBookmark.note).trim()}` : '',
          currentBookmark.snippet ? `摘录：${String(currentBookmark.snippet).trim()}` : '',
        ].filter(Boolean).join('\n');
        bmTxt = ` <button type="button" class="pb-bm-pill" title="${escHtml(bmTitle)}" aria-label="跳转到上次修改位置">📍 上次改到 ${escHtml(shortHeading)}</button>`;
      }
      const modeBtnHtml = `<button type="button" class="pb-mode-toggle${a4PagedMode ? ' is-paged' : ''}" title="切换视觉 A4 分页纸面或连续纸面">${a4PagedMode ? '📄 A4分页' : '📜 连续'}</button>`;
      const nextHtml = `<span class="pb-num">第 ${cur} / ${totalPages} 页</span>${modeBtnHtml}${revTxt}${figTxt}${bmTxt}${warnTxt}`;
      if (nextHtml !== lastPageBadgeHtml) {
        pageBadgeEl.innerHTML = nextHtml;
        lastPageBadgeHtml = nextHtml;
      }
      pageBadgeEl.classList.remove('hidden');
    }

    function checkMathOverflow() {
      wideMathBlocks = [];
      const maxFormulaPx = Math.min(sheetEl.clientWidth || 567, 567) - 62;
      const mathNodes = sheetEl.querySelectorAll('.paper-block.paper-type-math');
      mathNodes.forEach((node) => {
        let formulaW = 0;
        const mml = node.querySelector('.paper-math-core math, math.tml-display');
        if (mml) {
          const kids = Array.from(mml.children);
          if (kids.length) {
            let minL = Infinity;
            let maxR = -Infinity;
            kids.forEach((ch) => {
              const r = ch.getBoundingClientRect();
              if (r.width > 0) {
                minL = Math.min(minL, r.left);
                maxR = Math.max(maxR, r.right);
              }
            });
            if (maxR > minL) formulaW = maxR - minL;
          }
          if (!formulaW) formulaW = mml.getBoundingClientRect().width;
        } else {
          const khtml = node.querySelector('.katex-html');
          if (khtml) {
            Array.from(khtml.children).forEach((ch) => {
              if (!ch.classList.contains('tag')) formulaW += ch.getBoundingClientRect().width;
            });
          }
        }
        const isWide = formulaW > maxFormulaPx;
        node.classList.toggle('math-wide-warn', isWide);
        if (isWide) wideMathBlocks.push(node);
      });
    }

    function isHardLockedDocxBlock(blk) {
      if (docKind !== 'docx' || !blk) return false;
      if (blk.type === 'math' && blk.mathEditable === true) return false;
      if (blk.hardLocked === true) return true;
      if (blk.type === 'math' || blk.type === 'image' || blk.type === 'protected') return true;
      if (blk.softLocked === true && !blk.editable) return false;
      return blk.editable === false;
    }

    function isSoftLockedDocxBlock(blk) {
      if (docKind !== 'docx' || !blk) return false;
      if (blk.type === 'math' && blk.mathEditable === true) return false;
      if (isHardLockedDocxBlock(blk)) return false;
      return blk.softLocked === true && !blk.editable;
    }

    function clearSoftUnlockBar() {
      softUnlockIdx = -1;
      sheetEl.querySelectorAll('.soft-unlock-bar').forEach((n) => n.remove());
    }

    function showSoftUnlockBar(idx) {
      const blk = blocks[idx];
      if (!blk || !isSoftLockedDocxBlock(blk)) return;
      if (activeIdx >= 0) commitActive(false);
      const wasSame = softUnlockIdx === idx;
      clearSoftUnlockBar();
      if (wasSame) { schedulePaginate(40); return; }
      const node = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
      if (!node || node.classList.contains('editing')) return;
      softUnlockIdx = idx;
      const bar = document.createElement('div');
      bar.className = 'soft-unlock-bar';
      bar.setAttribute('data-blk-ui', '1');
      const reason = blk.lockReason || blk.protectedReason || '此段含超链接/特殊内联，强制解锁改写将保留段落格式但展平链接';
      bar.innerHTML = `
        <span class="su-text">🔓 ${escHtml(reason)}</span>
        <div class="su-acts">
          <button type="button" class="be-btn su-confirm">确认解锁编辑</button>
          <button type="button" class="be-btn su-cancel">取消</button>
        </div>`;
      ['mousedown', 'click', 'dblclick'].forEach((ev) => bar.addEventListener(ev, (e) => e.stopPropagation()));
      bar.querySelector('.su-confirm').onclick = () => {
        clearSoftUnlockBar();
        openBlockEditor(idx, { forceUnlock: true });
      };
      bar.querySelector('.su-cancel').onclick = () => {
        clearSoftUnlockBar();
        schedulePaginate(40);
      };
      node.appendChild(bar);
    }

    function clearPendingAnchorLock() {
      pendingAnchorLock = null;
      clearTimeout(pendingAnchorTimer);
      pendingAnchorTimer = null;
    }

    function captureViewportAnchor() {
      if (!filePath || !container || container.clientHeight <= 0 || container.scrollTop <= 8) return null;
      const cRect = container.getBoundingClientRect();
      const blks = sheetEl.querySelectorAll('.paper-block');
      for (let i = 0; i < blks.length; i++) {
        const el = blks[i];
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.bottom > cRect.top + 8) {
          const idx = Number(el.dataset.idx);
          const blk = blocks[idx];
          return {
            filePath,
            anchor: el.dataset.anchor || '',
            bodyIndex: blk && Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : -1,
            idx,
            offsetY: Math.round(r.top - cRect.top),
            scrollTop: container.scrollTop,
          };
        }
      }
      return null;
    }

    function buildBlockContextMeta(idx) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length || !blocks[idx]) return null;
      const blk = blocks[idx];
      return {
        idx,
        bodyIndex: Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : -1,
        anchor: blockAnchors[idx] || '',
        blockType: blk.type || 'paragraph',
        startLine: Number.isInteger(blk.startLine) ? blk.startLine + 1 : 0,
        endLine: Number.isInteger(blk.endLine) ? blk.endLine + 1 : 0,
        raw: String(blk.raw || '').slice(0, 8000),
      };
    }

    function getViewportBlockContext() {
      if (!filePath || !blocks.length) return null;
      const anchor = captureViewportAnchor();
      if (anchor && Number.isInteger(anchor.idx)) {
        return buildBlockContextMeta(anchor.idx);
      }
      if (container && container.clientHeight > 0 && container.scrollTop > 8) {
        const cRect = container.getBoundingClientRect();
        const blks = sheetEl.querySelectorAll('.paper-block');
        let lastIdx = -1;
        for (let i = 0; i < blks.length; i++) {
          const el = blks[i];
          const r = el.getBoundingClientRect();
          const idx = Number(el.dataset.idx);
          if (r.height > 0 && Number.isInteger(idx)) {
            lastIdx = idx;
            if (r.bottom > cRect.top + 8) return buildBlockContextMeta(idx);
          }
        }
        if (lastIdx >= 0) return buildBlockContextMeta(lastIdx);
      }
      return buildBlockContextMeta(0);
    }

    function findBlockElForViewportAnchor(snap) {
      if (!snap || snap.filePath !== filePath) return null;
      const bi = (docKind === 'docx' && Number.isInteger(snap.bodyIndex) && snap.bodyIndex >= 0)
        ? blocks.findIndex((b) => b && b.bodyIndex === snap.bodyIndex)
        : -1;
      if (bi >= 0 && snap.anchor && blockAnchors[bi] === snap.anchor) {
        const el = sheetEl.querySelector(`.paper-block[data-idx="${bi}"]`);
        if (el) return el;
      }
      if (snap.anchor) {
        const ai = blockAnchors.indexOf(snap.anchor);
        if (ai >= 0) {
          const el = sheetEl.querySelector(`.paper-block[data-idx="${ai}"]`);
          if (el) return el;
        }
      }
      if (bi >= 0) {
        const el = sheetEl.querySelector(`.paper-block[data-idx="${bi}"]`);
        if (el) return el;
      }
      if (Number.isInteger(snap.idx) && snap.idx >= 0 && snap.idx < blocks.length) {
        return sheetEl.querySelector(`.paper-block[data-idx="${snap.idx}"]`);
      }
      return null;
    }

    function restoreViewportAnchor(snap, { keepLockMs = 0 } = {}) {
      if (!snap || snap.filePath !== filePath || !container || container.clientHeight <= 0) return false;
      const el = findBlockElForViewportAnchor(snap);
      if (el) {
        const cRect = container.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const delta = Math.round((r.top - cRect.top) - (Number(snap.offsetY) || 0));
        if (Math.abs(delta) > 1) {
          container.scrollTop = Math.max(0, container.scrollTop + delta);
        }
      } else if (Number.isFinite(snap.scrollTop)) {
        container.scrollTop = Math.max(0, snap.scrollTop);
      }
      if (keepLockMs > 0) {
        pendingAnchorLock = { ...snap };
        clearTimeout(pendingAnchorTimer);
        pendingAnchorTimer = setTimeout(() => { pendingAnchorLock = null; }, keepLockMs);
      }
      return Boolean(el);
    }

    function paginatePaper(opts = {}) {
      clearTimeout(paginateTimer);
      if (!container || container.clientHeight <= 0 || !sheetEl || sheetEl.clientWidth <= 0) return;
      syncResolvedPagePadX();
      if (activeIdx >= 0 || openTagIdx >= 0 || openBlockTagIdx >= 0 || softUnlockIdx >= 0 || bookmarkNoteOpen) return;
      const vpAnchor = (opts && opts.vpAnchor) || pendingAnchorLock || captureViewportAnchor();
      syncPagedModeClass();
      sheetEl.querySelectorAll('[data-visual-only="1"]').forEach((n) => n.remove());
      const nodes = Array.from(sheetEl.querySelectorAll('.paper-block'));
      if (!nodes.length) { totalPages = 1; pageTops = [0]; updatePageBadge(); return; }

      const limitH = getPageBodyHeightPx();
      const contentHeightOf = (node) => {
        let h = node.getBoundingClientRect().height;
        node.querySelectorAll('[data-fig-ui="1"], [data-blk-ui="1"]:not(.blk-tag-btn), [data-prop-ui="1"], [data-bm-ui="1"]:not(.blk-bm-btn), .soft-unlock-bar').forEach((ui) => {
          h -= ui.getBoundingClientRect().height + 6;
        });
        return Math.max(16, h);
      };
      const computeGroupH = (i, h) => {
        const blk = blocks[i];
        const nextEl = nodes[i + 1];
        const nextBlk = blocks[i + 1];
        if (blk && blk.type === 'heading' && nextEl) return h + Math.min(contentHeightOf(nextEl), 84);
        if (blk && blk.type === 'image' && nextBlk && nextBlk.type === 'caption' && nextEl) return h + contentHeightOf(nextEl);
        if (blk && blk.type === 'caption' && nextBlk && nextBlk.type === 'table' && nextEl) return h + contentHeightOf(nextEl);
        return h;
      };
      const shouldKeepAttached = (i, pageBlockCount) => (
        pageBlockCount === 1
        && i > 0
        && blocks[i - 1]
        && blocks[i - 1].type === 'caption'
        && blocks[i]
        && blocks[i].type === 'table'
      );

      if (!a4PagedMode) {
        let curPage = 1;
        let accH = 0;
        let pageBlockCount = 0;
        const pageStartNodes = [];
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const h = contentHeightOf(el);
          const groupH = computeGroupH(i, h);
          if (accH > 0 && accH + groupH > limitH && !shouldKeepAttached(i, pageBlockCount)) {
            curPage++;
            accH = 0;
            pageBlockCount = 0;
            pageStartNodes.push(el);
          }
          el.dataset.page = String(curPage);
          accH += h;
          pageBlockCount++;
        }
        if (vpAnchor) restoreViewportAnchor(vpAnchor);
        totalPages = curPage;
        const baseTop = container.getBoundingClientRect().top;
        pageTops = [0];
        pageStartNodes.forEach((el) => {
          pageTops.push(Math.max(0, Math.round(el.getBoundingClientRect().top - baseTop + container.scrollTop - 10)));
        });
        checkMathOverflow();
        updatePageBadge();
        return;
      }

      const evenHeader = (currentPreset && currentPreset.header_text) || chapterHeaderText || '学位论文';
      const oddHeader = chapterHeaderText || evenHeader;
      const showPageNum = !(currentPreset && (currentPreset.show_page_number === false || currentPreset.page_number === false));
      let curPage = 1;
      let accH = 0;
      let pageBlockCount = 0;

      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const h = contentHeightOf(el);
        const groupH = computeGroupH(i, h);

        if (accH > 0 && accH + groupH > limitH && !shouldKeepAttached(i, pageBlockCount)) {
          const nextPage = curPage + 1;
          const remH = Math.max(0, Math.min(Math.round(limitH * 0.55), Math.round(limitH - accH)));
          const spacerHtml = remH > 4 ? `<div class="pb-spacer" style="height:${remH}px"></div>` : '';
          const footTxt = showPageNum ? `- ${curPage} -` : '';
          const hdrTxt = nextPage % 2 === 0 ? evenHeader : oddHeader;
          const brk = document.createElement('div');
          brk.className = 'paper-page-break';
          brk.setAttribute('data-visual-only', '1');
          brk.dataset.nextPage = String(nextPage);
          brk.innerHTML = `${spacerHtml}<div class="pb-footer">${footTxt}</div><div class="pb-gap"><span class="pb-gap-label">第 ${curPage} 页 · 第 ${nextPage} 页</span></div><div class="pb-header">${escHtml(hdrTxt)}</div>`;
          sheetEl.insertBefore(brk, el);
          curPage = nextPage;
          accH = 0;
          pageBlockCount = 0;
        }
        el.dataset.page = String(curPage);
        accH += h;
        pageBlockCount++;
      }

      const endFoot = document.createElement('div');
      endFoot.className = 'paper-final-footer';
      endFoot.setAttribute('data-visual-only', '1');
      if (curPage === 1 && accH < limitH) {
        const shortGap = Math.max(8, Math.min(Math.round(limitH * 0.72), Math.round(limitH - accH)));
        endFoot.style.marginTop = `${shortGap}px`;
      }
      endFoot.textContent = showPageNum ? `- ${curPage} -` : '';
      sheetEl.appendChild(endFoot);
      if (vpAnchor) restoreViewportAnchor(vpAnchor);

      totalPages = curPage;
      const baseTop = container.getBoundingClientRect().top;
      pageTops = [0];
      sheetEl.querySelectorAll('.paper-page-break').forEach((brk) => {
        const hdr = brk.querySelector('.pb-header') || brk;
        pageTops.push(Math.max(0, Math.round(hdr.getBoundingClientRect().top - baseTop + container.scrollTop - 10)));
      });
      checkMathOverflow();
      updatePageBadge();
    }

    function setA4PagedMode(next) {
      const vpAnchor = pendingAnchorLock || captureViewportAnchor();
      a4PagedMode = Boolean(next);
      writeSavedA4PagedMode(a4PagedMode);
      syncPagedModeClass();
      if (activeIdx >= 0 || openTagIdx >= 0 || openBlockTagIdx >= 0 || softUnlockIdx >= 0 || bookmarkNoteOpen) {
        if (!a4PagedMode) {
          sheetEl.querySelectorAll('[data-visual-only="1"]').forEach((n) => n.remove());
        }
        if (vpAnchor) restoreViewportAnchor(vpAnchor);
        updatePageBadge();
        return a4PagedMode;
      }
      paginatePaper({ vpAnchor });
      return a4PagedMode;
    }

    function schedulePaginate(delay = 40) {
      clearTimeout(paginateTimer);
      paginateTimer = setTimeout(paginatePaper, delay);
    }

    async function hydrateImages(rootEl, forceBust = false) {
      const targetFile = filePath;
      if (!targetFile) return;
      const imgs = rootEl.querySelectorAll('img[data-rel-src], img[data-docx-rel]');
      if (forceBust && imgs.length) {
        const vpAnchor = inBatchRender ? null : (pendingAnchorLock || captureViewportAnchor());
        if (vpAnchor) restoreViewportAnchor(vpAnchor, { keepLockMs: 1200 });
      }
      for (const img of imgs) {
        img.addEventListener('load', () => schedulePaginate(60), { once: true });
        const docxRel = img.getAttribute('data-docx-rel') || '';
        const rel = docxRel || img.getAttribute('data-rel-src') || '';
        if (!rel) continue;
        if (!docxRel && /^https?:|^data:/i.test(rel)) { img.src = rel; continue; }
        if (docxRel && !/^media\//i.test(docxRel)) continue;
        const key = `${targetFile}::${docxRel ? 'docx:' : ''}${rel}`;
        if (!forceBust && imgCache.has(key)) { img.src = imgCache.get(key); continue; }
        try {
          const bust = forceBust ? `&_t=${Date.now()}` : '';
          const endpoint = docxRel ? '/api/docx/asset' : '/api/asset';
          const url = `${endpoint}?base=${encodeURIComponent(targetFile)}&rel=${encodeURIComponent(rel)}${bust}`;
          const blobUrl = await fetchBlobUrl(url);
          if (filePath !== targetFile) { URL.revokeObjectURL(blobUrl); return; }
          if (imgCache.has(key)) URL.revokeObjectURL(imgCache.get(key));
          imgCache.set(key, blobUrl);
          img.src = blobUrl;
        } catch {
          img.alt = `[图片加载失败: ${rel}]`;
        }
      }
    }

    function pushUndo(prevText) {
      if (!prevText || undoStack[undoStack.length - 1] === prevText) return;
      undoStack.push(prevText);
      if (undoStack.length > 40) undoStack.shift();
    }

    function getLiveContent() {
      if (docKind === 'docx') return fullText;
      if (activeIdx >= 0 && activeTa && blocks[activeIdx]) {
        return spliceBlockText(fullText, blocks[activeIdx], activeTa.value);
      }
      return fullText;
    }

    let lastMatchedBlockMap = new Map();

    function syncMigratedBlockTag(prevIdx, nextText, isDelete) {
      const entry = lastMatchedBlockMap.get(prevIdx);
      const targetFile = filePath;
      if (!entry || !onSaveBlockTag || !targetFile) return;
      if (isDelete) {
        delete blockTagsByAnchor[entry.anc];
        onSaveBlockTag({ mdPath: targetFile, anchor: entry.anc, status: 'none', note: '' })
          .then((u) => { if (filePath === targetFile && u && typeof u === 'object') { blockTagsByAnchor = u; refreshAllBlockTags(); } })
          .catch(() => {});
        return;
      }
      const nextBlks = parseDocBlocks(nextText, isTexPath(filePath)).blocks;
      const nextAncs = computeFileBlockAnchors(nextBlks);
      const nb = nextBlks[prevIdx];
      const nextAnc = nextAncs[prevIdx];
      if (!nb || !nextAnc || nb.type === 'image') return;
      if (nextAnc === entry.anc && (nb.startLine + 1) === entry.tag.startLine) return;
      const migrated = {
        ...entry.tag,
        anchor: nextAnc,
        blockType: nb.type,
        startLine: nb.startLine + 1,
        endLine: nb.endLine + 1,
        snippet: makeBlockSnippet(nb.raw),
      };
      delete blockTagsByAnchor[entry.anc];
      blockTagsByAnchor[nextAnc] = migrated;
      onSaveBlockTag({
        mdPath: targetFile, prevAnchor: entry.anc, anchor: nextAnc,
        status: migrated.status, note: migrated.note,
        blockType: migrated.blockType, startLine: migrated.startLine,
        endLine: migrated.endLine, snippet: migrated.snippet,
      }).then((u) => { if (filePath === targetFile && u && typeof u === 'object') { blockTagsByAnchor = u; refreshAllBlockTags(); } }).catch(() => {});
    }

    function syncMergedBlockTags(firstIdx, secondIdx, nextText) {
      const firstEntry = lastMatchedBlockMap.get(firstIdx);
      const secondEntry = lastMatchedBlockMap.get(secondIdx);
      const targetFile = filePath;
      if ((!firstEntry && !secondEntry) || !onSaveBlockTag || !targetFile) return;
      const keepEntry = firstEntry || secondEntry;
      const dropEntry = (firstEntry && secondEntry && secondEntry.anc !== firstEntry.anc) ? secondEntry : null;
      const applyResult = (u) => {
        if (filePath === targetFile && u && typeof u === 'object') {
          blockTagsByAnchor = u;
          refreshAllBlockTags();
        }
      };
      let chain = Promise.resolve();
      if (dropEntry) {
        delete blockTagsByAnchor[dropEntry.anc];
        chain = chain
          .then(() => onSaveBlockTag({ mdPath: targetFile, anchor: dropEntry.anc, status: 'none', note: '' }))
          .then(applyResult)
          .catch(() => {});
      }
      const nextBlks = parseDocBlocks(nextText, isTexPath(targetFile)).blocks;
      const nextAncs = computeFileBlockAnchors(nextBlks);
      const resultIdx = secondIdx < firstIdx ? (firstIdx - 1) : firstIdx;
      const nb = nextBlks[resultIdx];
      const nextAnc = nextAncs[resultIdx];
      if (!nb || !nextAnc || nb.type === 'image') return;
      if (nextAnc === keepEntry.anc && (nb.startLine + 1) === keepEntry.tag.startLine) return;
      const migrated = {
        ...keepEntry.tag,
        anchor: nextAnc,
        blockType: nb.type,
        startLine: nb.startLine + 1,
        endLine: nb.endLine + 1,
        snippet: makeBlockSnippet(nb.raw),
      };
      delete blockTagsByAnchor[keepEntry.anc];
      blockTagsByAnchor[nextAnc] = migrated;
      chain
        .then(() => onSaveBlockTag({
          mdPath: targetFile, prevAnchor: keepEntry.anc, anchor: nextAnc,
          status: migrated.status, note: migrated.note,
          blockType: migrated.blockType, startLine: migrated.startLine,
          endLine: migrated.endLine, snippet: migrated.snippet,
        }))
        .then(applyResult)
        .catch(() => {});
    }

    function collectUsedExtraAssets(text) {
      const extraOmmls = {};
      const extraMathmls = {};
      const extraLatexs = {};
      const s = String(text || '');
      for (const [tok, xml] of Object.entries(activeExtraOmmls)) {
        if (tok && typeof xml === 'string' && xml.trim() && s.includes(tok)) {
          extraOmmls[tok] = xml;
          if (typeof activeExtraMathmls[tok] === 'string' && activeExtraMathmls[tok]) {
            extraMathmls[tok] = activeExtraMathmls[tok];
          }
          if (typeof activeExtraLatexs[tok] === 'string' && activeExtraLatexs[tok]) {
            extraLatexs[tok] = activeExtraLatexs[tok];
          }
        }
      }
      return {
        extraOmmls: Object.keys(extraOmmls).length ? extraOmmls : null,
        extraMathmls: Object.keys(extraMathmls).length ? extraMathmls : null,
        extraLatexs: Object.keys(extraLatexs).length ? extraLatexs : null,
      };
    }

    function trackPendingCommit(promise) {
      if (!promise || typeof promise.then !== 'function') return null;
      const prev = pendingCommitPromise;
      const wrapped = Promise.resolve(prev).catch(() => {}).then(() => promise);
      const tracked = wrapped.finally(() => {
        if (pendingCommitPromise === tracked) pendingCommitPromise = null;
      });
      pendingCommitPromise = tracked;
      return tracked;
    }

    function clearActiveEditorState() {
      const wasEditing = activeIdx >= 0;
      activeIdx = -1;
      activeTa = null;
      activeWrap = null;
      activeRoleSel = null;
      activeGetRole = null;
      activeUpdateLivePreview = null;
      activeSyncFromDraft = null;
      activeCustomCommit = null;
      activeWysCtrl = null;
      activeForceUnlock = false;
      activeConflictOverride = false;
      activeConflictBanner = '';
      activeExtraOmmls = {};
      activeExtraMathmls = {};
      activeExtraLatexs = {};
      if (wasEditing && typeof onEditStateChange === 'function') {
        try { onEditStateChange(false); } catch {}
      }
    }

    function applyNewText(nextText, { saveNow = false, reopenIdx = -1, skipAutoSave = false } = {}) {
      const changed = nextText !== fullText;
      if (changed) {
        pushUndo(fullText);
        fullText = nextText;
      }
      clearActiveEditorState();
      openTagIdx = -1;
      openBlockTagIdx = -1;
      softUnlockIdx = -1;
      bookmarkNoteOpen = false;
      renderAll();
      if (changed && onTextChange && !skipAutoSave) onTextChange(fullText, { immediateSave: !saveNow });
      if (reopenIdx >= 0 && reopenIdx < blocks.length) openBlockEditor(reopenIdx);
      if (saveNow && onSaveRequest) onSaveRequest();
    }

    function buildDocxAnchorMeta(idx, blk) {
      return {
        origRaw: blk.raw ?? '',
        origRole: blk.role || '',
        origType: blk.type || '',
        origOmmlXml: typeof blk.ommlXml === 'string' ? blk.ommlXml : '',
        origInlineOmmls: Array.isArray(blk.inlineMaths)
          ? blk.inlineMaths.map((im) => String((im && im.ommlXml) || ''))
          : null,
        prevRaw: (idx > 0 && blocks[idx - 1] && typeof blocks[idx - 1].raw === 'string') ? blocks[idx - 1].raw : null,
        nextRaw: (idx + 1 < blocks.length && blocks[idx + 1] && typeof blocks[idx + 1].raw === 'string') ? blocks[idx + 1].raw : null,
      };
    }

    function commitActive(saveNow = false, { skipAutoSave = false, forceOverwrite = false, reopenOverride = false } = {}) {
      if (activeIdx < 0 || !activeTa || !blocks[activeIdx]) return false;
      if (typeof activeCustomCommit === 'function') {
        const forceOverride = Boolean(activeConflictOverride || forceOverwrite || reopenOverride);
        const p = Promise.resolve(activeCustomCommit(saveNow, forceOverride));
        trackPendingCommit(p);
        return true;
      }
      if (activeWysCtrl && typeof activeWysCtrl.flushPopBeforeCommit === 'function') {
        const popOpen = Boolean(
          (typeof activeWysCtrl.isPopOpen === 'function' && activeWysCtrl.isPopOpen())
          || (typeof activeWysCtrl.isPopCommitting === 'function' && activeWysCtrl.isPopCommitting()),
        );
        if (popOpen) {
          if (docKind === 'docx') {
            const idxRef = activeIdx;
            const wrapRef = activeWrap;
            const ctrlRef = activeWysCtrl;
            const p = Promise.resolve(ctrlRef.flushPopBeforeCommit()).then((ok) => {
              if (!ok || activeIdx !== idxRef || activeWrap !== wrapRef) return false;
              return commitActive(saveNow, { skipAutoSave, forceOverwrite, reopenOverride });
            });
            trackPendingCommit(p);
            return true;
          }
          activeWysCtrl.flushPopBeforeCommit();
        }
      }
      const idx = activeIdx;
      const blk = blocks[idx];
      const val = activeTa.value;
      const role = activeGetRole ? activeGetRole() : (blk.role || '');
      const force = activeForceUnlock;
      const conflictOverride = Boolean(activeConflictOverride || forceOverwrite || reopenOverride);
      if (docKind === 'docx') {
        const usedExtra = collectUsedExtraAssets(val);
        const safeVal = stripUnallocatedPastedMathTokens(val, usedExtra.extraOmmls);
        const anchorMeta = buildDocxAnchorMeta(idx, blk);
        clearActiveEditorState();
        const changed = safeVal !== blk.raw || (role && role !== blk.role) || Boolean(usedExtra.extraOmmls) || conflictOverride;
        renderAll();
        if (changed && onDocxPatch) {
          const op = !safeVal.trim() ? 'delete' : 'update';
          onDocxPatch({
            op,
            bodyIndex: blk.bodyIndex,
            text: safeVal,
            role,
            ...anchorMeta,
            ...(usedExtra.extraOmmls ? { extraOmmls: usedExtra.extraOmmls } : {}),
            ...(usedExtra.extraMathmls ? { extraMathmls: usedExtra.extraMathmls } : {}),
            ...(usedExtra.extraLatexs ? { extraLatexs: usedExtra.extraLatexs } : {}),
            ...(force ? { force: true } : {}),
          });
        }
        return changed;
      }
      const isDel = !val.trim();
      const changed = val !== blk.raw;
      const next = isDel
        ? deleteBlockText(fullText, blk)
        : (changed ? spliceBlockText(fullText, blk, val) : fullText);
      if (isDel || changed) syncMigratedBlockTag(idx, next, isDel);
      applyNewText(next, { saveNow, skipAutoSave });
      return changed || isDel;
    }

    function openBlockEditor(idx, { forceUnlock = false, clickPoint = null } = {}) {
      if (activeIdx === idx) return;
      if (activeIdx >= 0) {
        commitActive(false);
        if (activeIdx >= 0) return;
      }
      const blk = blocks[idx];
      if (!blk) return;
      if (docKind === 'docx') {
        if (isHardLockedDocxBlock(blk)) {
          if (onReadOnlyNotice) onReadOnlyNotice(blk.lockReason || blk.protectedReason || '该 Word 原生对象受保护（只读）');
          return;
        }
        if (isSoftLockedDocxBlock(blk) && !forceUnlock) {
          showSoftUnlockBar(idx);
          return;
        }
      }
      clearSoftUnlockBar();
      const node = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
      if (!node) return;
      if (openTagIdx === idx) openTagIdx = -1;
      if (openBlockTagIdx === idx) openBlockTagIdx = -1;
      activeIdx = idx;
      activeForceUnlock = Boolean(forceUnlock);
      activeConflictOverride = false;
      activeConflictBanner = '';
      activeExtraOmmls = {};
      activeExtraMathmls = {};
      activeExtraLatexs = {};
      node.classList.add('editing');
      node.removeAttribute('title');
      node.innerHTML = '';
      const isTex = isTexPath(filePath);
      const isDocx = docKind === 'docx';
      const {
        wrap, ta, getRole, roleSel, updateLivePreview, syncFromExternalDraft, customCommit, autoFocusSync, wysCtrl,
      } = buildEditorBox(blk, {
        isConflictOverride: () => activeConflictOverride,
        onCommitMath: (ommlXml, latex) => {
          const anchorMeta = buildDocxAnchorMeta(idx, blk);
          clearActiveEditorState();
          renderAll();
          if (onDocxPatch) {
            onDocxPatch({
              op: 'update_math',
              bodyIndex: blk.bodyIndex,
              ommlXml,
              latex,
              ...anchorMeta,
            });
          }
        },
        onLiveInput: () => {
          if (!isDocx && onLiveInput) onLiveInput(getLiveContent());
        },
        onCommit: (val, saveNow, role, commitOpts = {}) => {
          const force = activeForceUnlock;
          const conflictOverride = Boolean(
            activeConflictOverride || (commitOpts && (commitOpts.forceOverwrite || commitOpts.reopenOverride)),
          );
          if (isDocx) {
            const usedExtra = collectUsedExtraAssets(val);
            const safeVal = stripUnallocatedPastedMathTokens(val, usedExtra.extraOmmls);
            const anchorMeta = buildDocxAnchorMeta(idx, blk);
            clearActiveEditorState();
            const changed = safeVal !== blk.raw || (role && role !== blk.role) || Boolean(usedExtra.extraOmmls) || conflictOverride;
            renderAll();
            if (changed && onDocxPatch) {
              const op = !safeVal.trim() ? 'delete' : 'update';
              onDocxPatch({
                op,
                bodyIndex: blk.bodyIndex,
                text: safeVal,
                role,
                ...anchorMeta,
                ...(usedExtra.extraOmmls ? { extraOmmls: usedExtra.extraOmmls } : {}),
                ...(usedExtra.extraMathmls ? { extraMathmls: usedExtra.extraMathmls } : {}),
                ...(usedExtra.extraLatexs ? { extraLatexs: usedExtra.extraLatexs } : {}),
                ...(force ? { force: true } : {}),
              });
            }
            return;
          }
          const isDel = !val.trim();
          const changed = val !== blk.raw;
          const next = isDel
            ? deleteBlockText(fullText, blk)
            : (changed ? spliceBlockText(fullText, blk, val) : fullText);
          if (isDel || changed) syncMigratedBlockTag(idx, next, isDel);
          applyNewText(next, { saveNow });
        },
        onCancel: () => {
          const hadLiveEdit = !isDocx && activeTa && activeTa.value !== blk.raw;
          clearActiveEditorState();
          renderAll();
          if (hadLiveEdit && onTextChange) onTextChange(fullText, { immediateSave: true });
        },
        onInsertAfter: (val, role) => {
          const force = activeForceUnlock;
          const conflictOverride = activeConflictOverride;
          if (isDocx) {
            const usedExtra = collectUsedExtraAssets(val);
            const safeVal = stripUnallocatedPastedMathTokens(val, usedExtra.extraOmmls);
            const anchorMeta = buildDocxAnchorMeta(idx, blk);
            clearActiveEditorState();
            renderAll();
            if (onDocxPatch) {
              const changed = safeVal !== blk.raw || (role && role !== blk.role) || Boolean(usedExtra.extraOmmls) || conflictOverride;
              onDocxPatch({
                op: 'insert_after',
                bodyIndex: blk.bodyIndex,
                text: '在此输入新段落…',
                ...anchorMeta,
                updateCurrent: changed ? {
                  text: safeVal,
                  role,
                  ...anchorMeta,
                  ...(usedExtra.extraOmmls ? { extraOmmls: usedExtra.extraOmmls } : {}),
                  ...(usedExtra.extraMathmls ? { extraMathmls: usedExtra.extraMathmls } : {}),
                  ...(usedExtra.extraLatexs ? { extraLatexs: usedExtra.extraLatexs } : {}),
                  ...(force ? { force: true } : {}),
                } : null,
                reopenNext: true,
                ...(force ? { force: true } : {}),
              });
            }
            return;
          }
          const base = val !== blk.raw ? spliceBlockText(fullText, blk, val) : fullText;
          if (val !== blk.raw) syncMigratedBlockTag(idx, base, false);
          const reparsed = parseDocBlocks(base, isTex).blocks;
          const anchor = reparsed[idx] || blk;
          const inserted = insertAfterBlockText(base, anchor, '在此输入新段落…');
          applyNewText(inserted, { reopenIdx: idx + 1 });
        },
        onDelete: () => {
          const force = activeForceUnlock;
          if (isDocx) {
            const anchorMeta = buildDocxAnchorMeta(idx, blk);
            clearActiveEditorState();
            renderAll();
            if (onDocxPatch) {
              onDocxPatch({
                op: 'delete',
                bodyIndex: blk.bodyIndex,
                ...anchorMeta,
                ...(force ? { force: true } : {}),
              });
            }
            return;
          }
          const next = deleteBlockText(fullText, blk);
          syncMigratedBlockTag(idx, next, true);
          applyNewText(next, { saveNow: false });
        },
      }, {
        isTex,
        isDocx,
        autoEqNum: eqNums[idx] || 0,
        forceUnlock: activeForceUnlock,
        extraOmmls: activeExtraOmmls,
        extraMathmls: activeExtraMathmls,
        extraLatexs: activeExtraLatexs,
        docPath: filePath,
        clickPoint,
        onCopyFormula,
        onConvertDocxLatex,
        onTrackCommit: trackPendingCommit,
      });
      activeTa = ta;
      activeWrap = wrap;
      activeRoleSel = roleSel;
      activeGetRole = getRole;
      activeUpdateLivePreview = updateLivePreview;
      activeSyncFromDraft = syncFromExternalDraft;
      activeCustomCommit = customCommit || null;
      activeWysCtrl = wysCtrl || null;
      node.appendChild(wrap);
      if (autoFocusSync && ta) {
        autoResize(ta);
        ta.focus();
      }
      if (typeof onEditStateChange === 'function') {
        try { onEditStateChange(true); } catch {}
      }
    }

    function getActiveEditSnapshot() {
      if (activeIdx < 0 || !activeTa || !blocks[activeIdx]) return null;
      const blk = blocks[activeIdx];
      return {
        idx: activeIdx,
        bodyIndex: blk.bodyIndex ?? -1,
        origRaw: blk.raw || '',
        draftText: activeTa.value,
        role: activeGetRole ? activeGetRole() : (blk.role || ''),
        forceUnlock: activeForceUnlock,
        conflictOverride: activeConflictOverride,
        conflictBanner: activeConflictBanner,
        selStart: activeTa.selectionStart,
        selEnd: activeTa.selectionEnd,
      };
    }

    function pickClosestIdx(matches, refIdx) {
      if (!matches.length) return -1;
      if (!Number.isInteger(refIdx) || refIdx < 0) return matches[0];
      if (matches.includes(refIdx)) return refIdx;
      let best = matches[0];
      let bestDist = Math.abs(best - refIdx);
      for (let k = 1; k < matches.length; k++) {
        const d = Math.abs(matches[k] - refIdx);
        if (d < bestDist) {
          best = matches[k];
          bestDist = d;
        }
      }
      return best;
    }

    function reopenBlockWithDraft(arg0 = {}, draftTextArg, optsArg) {
      if (!blocks.length) return false;
      const obj = (arg0 && typeof arg0 === 'object') ? arg0 : {};
      const extra = (optsArg && typeof optsArg === 'object') ? optsArg : {};
      let bodyIndex = typeof arg0 === 'number' && docKind === 'docx' ? arg0 : (obj.bodyIndex ?? -1);
      let idx = typeof arg0 === 'number' && docKind !== 'docx' ? arg0 : (obj.idx ?? -1);
      if (extra.bodyIndex !== undefined) bodyIndex = extra.bodyIndex;
      if (extra.idx !== undefined) idx = extra.idx;
      const hasDraft = typeof draftTextArg === 'string'
        || (Object.prototype.hasOwnProperty.call(obj, 'draftText') && obj.draftText !== undefined);
      const draftText = typeof draftTextArg === 'string' ? draftTextArg : (obj.draftText ?? '');
      const origRaw = extra.origRaw !== undefined ? extra.origRaw : (obj.origRaw ?? '');
      const rawMatchList = extra.matchRaws !== undefined ? extra.matchRaws : obj.matchRaws;
      const hasMatchRawsParam = Array.isArray(rawMatchList);
      const matchRaws = hasMatchRawsParam ? rawMatchList.filter((s) => typeof s === 'string' && s.length > 0) : [];
      const useContentMatch = (typeof origRaw === 'string' && origRaw.length > 0) || hasMatchRawsParam;
      const role = extra.role !== undefined ? extra.role : (obj.role || '');
      const forceUnlock = extra.forceUnlock !== undefined ? extra.forceUnlock : Boolean(obj.forceUnlock);
      const conflictBanner = extra.conflictBanner !== undefined ? extra.conflictBanner : (obj.conflictBanner || '');
      const explicitOverride = extra.conflictOverride !== undefined
        ? extra.conflictOverride
        : (extra.forceOverwrite !== undefined
          ? extra.forceOverwrite
          : (obj.conflictOverride !== undefined ? obj.conflictOverride : obj.forceOverwrite));
      const selStart = extra.selStart !== undefined ? extra.selStart : (obj.selStart ?? null);
      const selEnd = extra.selEnd !== undefined ? extra.selEnd : (obj.selEnd ?? null);
      const restoreExtraOmmls = extra.extraOmmls !== undefined ? extra.extraOmmls : obj.extraOmmls;
      const restoreExtraMathmls = extra.extraMathmls !== undefined ? extra.extraMathmls : obj.extraMathmls;
      const restoreExtraLatexs = extra.extraLatexs !== undefined ? extra.extraLatexs : obj.extraLatexs;

      let targetIdx = -1;
      if (docKind === 'docx') {
        if (Number.isInteger(bodyIndex) && bodyIndex >= 0) {
          targetIdx = blocks.findIndex((b) => b && b.bodyIndex === bodyIndex);
          if (targetIdx < 0) return false;
        } else if (Number.isInteger(idx) && idx >= 0) {
          targetIdx = Math.max(0, Math.min(blocks.length - 1, idx));
        }
      } else if (useContentMatch) {
        const candidates = [];
        if (hasDraft && typeof draftText === 'string' && draftText.length > 0) candidates.push(draftText);
        for (const raw of matchRaws) {
          if (!candidates.includes(raw)) candidates.push(raw);
        }
        if (typeof origRaw === 'string' && origRaw.length > 0 && !candidates.includes(origRaw)) candidates.push(origRaw);
        for (const needle of candidates) {
          const hits = [];
          for (let i = 0; i < blocks.length; i++) {
            if (blocks[i] && blocks[i].raw === needle) hits.push(i);
          }
          if (hits.length) {
            targetIdx = pickClosestIdx(hits, idx);
            break;
          }
        }
        if (targetIdx < 0) return false;
      } else if (Number.isInteger(idx) && idx >= 0) {
        targetIdx = Math.max(0, Math.min(blocks.length - 1, idx));
      }
      if (targetIdx < 0) return false;

      openBlockEditor(targetIdx, { forceUnlock: Boolean(forceUnlock) });
      if (activeIdx !== targetIdx || !activeTa) return false;
      if (restoreExtraOmmls && typeof restoreExtraOmmls === 'object') {
        for (const [k, v] of Object.entries(restoreExtraOmmls)) {
          if (k && typeof v === 'string' && v.trim()) activeExtraOmmls[k] = v;
        }
      }
      if (restoreExtraMathmls && typeof restoreExtraMathmls === 'object') {
        for (const [k, v] of Object.entries(restoreExtraMathmls)) {
          if (k && typeof v === 'string' && v) activeExtraMathmls[k] = v;
        }
      }
      if (restoreExtraLatexs && typeof restoreExtraLatexs === 'object') {
        for (const [k, v] of Object.entries(restoreExtraLatexs)) {
          if (k && typeof v === 'string' && v) activeExtraLatexs[k] = v;
        }
      }
      const ta = activeTa;
      if (role && activeRoleSel && Array.from(activeRoleSel.options || []).some((o) => o.value === role)) {
        activeRoleSel.value = role;
      }
      if (hasDraft) {
        ta.value = String(draftText);
        if (activeSyncFromDraft) activeSyncFromDraft();
      } else if (role && activeSyncFromDraft) {
        activeSyncFromDraft();
      }
      const bannerText = String(conflictBanner || '').trim();
      activeConflictBanner = bannerText;
      activeConflictOverride = explicitOverride !== undefined ? Boolean(explicitOverride) : Boolean(bannerText);
      if (activeWrap) {
        activeWrap.querySelectorAll('.be-conflict-notice').forEach((n) => n.remove());
        if (bannerText) {
          const notice = document.createElement('div');
          notice.className = 'be-conflict-notice';
          notice.setAttribute('role', 'status');
          notice.textContent = bannerText;
          activeWrap.insertBefore(notice, activeWrap.firstChild);
        }
      }
      const applyUi = () => {
        if (activeTa !== ta) return;
        autoResize(ta);
        if (activeUpdateLivePreview) activeUpdateLivePreview();
        if (Number.isInteger(selStart) && selStart >= 0) {
          const len = ta.value.length;
          const s0 = Math.min(selStart, len);
          const s1 = Number.isInteger(selEnd) && selEnd >= s0 ? Math.min(selEnd, len) : s0;
          try { if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(s0, s1); } catch {}
        }
      };
      applyUi();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyUi);
      return true;
    }

    function getTagForImageBlock(blk) {
      const { src } = parseDocImageMeta(blk.raw, isTexPath(filePath), blk);
      return src ? (figureTagsByRel[normRelKey(src)] || null) : null;
    }

    function captureOpenTagDraft(attr) {
      const ed = sheetEl.querySelector(`[${attr}="1"].fig-tag-editor`);
      if (!ed) return null;
      const ta = ed.querySelector('.fig-te-ta');
      const act = ed.querySelector('.fig-pill-btn.active');
      const blkEl = ed.closest('.paper-block');
      return {
        idx: blkEl ? Number(blkEl.dataset.idx) : -1,
        note: ta ? ta.value : '',
        status: act ? act.dataset.st : '',
      };
    }

    function isBlockActivelyEditing(el, idx) {
      if (idx === activeIdx) return true;
      if (!el) return false;
      return el.classList.contains('editing') || Boolean(el.querySelector('.block-editor-box, .block-editor-ta'));
    }

    function refreshAllFigureTags() {
      const vpAnchor = inBatchRender ? null : (pendingAnchorLock || captureViewportAnchor());
      const openDraft = captureOpenTagDraft('data-fig-ui');
      pendingFigItems = [];
      sheetEl.querySelectorAll('.paper-block.paper-type-image').forEach((el) => {
        const idx = Number(el.dataset.idx);
        const blk = blocks[idx];
        if (!blk) return;
        const { alt, src } = parseDocImageMeta(blk.raw, isTexPath(filePath), blk);
        if (!src) return;
        const tag = figureTagsByRel[normRelKey(src)] || null;
        if (tag && (tag.status === 'todo' || tag.status === 'doing')) {
          pendingFigItems.push({ el, idx, alt: tag.alt || alt, relSrc: src, absPath: tag.absPath || src, status: tag.status, note: tag.note || '' });
        }
        if (isBlockActivelyEditing(el, idx)) return;
        el.querySelectorAll('[data-fig-ui="1"]').forEach((n) => {
          if (!n.closest('.block-editor-box')) n.remove();
        });
        const meta = tag && FIG_STATUS_META[tag.status];
        el.classList.toggle('fig-has-todo', Boolean(tag && (tag.status === 'todo' || tag.status === 'doing')));

        const bar = document.createElement('div');
        bar.setAttribute('data-fig-ui', '1');
        if (meta) {
          const hasNote = Boolean(String(tag.note || '').trim());
          const canDispatch = hasNote && tag.status !== 'done';
          bar.className = `fig-tag-banner ${meta.cls}`;
          bar.innerHTML = `
            <span class="fig-badge ${meta.cls}">${meta.icon} ${meta.label}</span>
            <span class="fig-note-text">${tag.note ? renderRichSnippetHtml(tag.note, { isDocx: false, allowDisplayMath: false }) : escHtml(tag.status === 'doing' ? '修改中，可双击或继续调整；完成后点「删除」清除标签' : '未填写具体修改说明，点右侧编辑补充')}</span>
            <div class="fig-banner-acts">
              ${canDispatch ? '<button type="button" class="fig-mini-btn fig-mini-dispatch" data-fact="dispatch" title="直接自动派发给子代理重绘/修改此图，完成后原地并排对比供你选择采纳或拒绝">⚡ 派子代理改</button>' : ''}
              <button type="button" class="fig-mini-btn" data-fact="edit">编辑</button>
              ${hasNote ? '<button type="button" class="fig-mini-btn" data-fact="copy" title="复制此图路径与修改说明">复制</button>' : ''}
              <button type="button" class="fig-mini-btn fig-mini-danger" data-fact="clear" title="直接删除此图片标签（不改 .md）">删除</button>
            </div>`;
        } else {
          bar.className = 'fig-tag-ghost';
          bar.innerHTML = `<button type="button" class="fig-add-btn" data-fact="edit" title="给此图添加待修改标签与修改备注（不写入 .md）">+ 标记待改</button>`;
        }
        ['mousedown', 'click', 'dblclick'].forEach((ev) => bar.addEventListener(ev, (e) => e.stopPropagation()));
        bar.addEventListener('click', async (e) => {
          const btn = e.target.closest('[data-fact]');
          if (!btn) return;
          const targetFile = filePath;
          let effIdx = idx;
          if (activeIdx >= 0) {
            const prevActive = activeIdx;
            const prevCount = blocks.length;
            commitActive(false);
            if (effIdx > prevActive) effIdx += (blocks.length - prevCount);
          }
          if (btn.dataset.fact === 'edit') {
            openTagIdx = openTagIdx === effIdx ? -1 : effIdx;
            refreshAllFigureTags();
            schedulePaginate(40);
          } else if (btn.dataset.fact === 'dispatch' && onDispatchItem) {
            onDispatchItem({
              targetKind: 'figure', mdPath: targetFile, relSrc: src,
              absPath: (tag && tag.absPath) || src, alt: (tag && tag.alt) || alt,
              note: (tag && tag.note) || '', status: (tag && tag.status) || '',
            });
          } else if (btn.dataset.fact === 'copy' && onCopyPrompt) {
            const promptTxt = formatRevisionPrompt([{ alt: (tag && tag.alt) || alt, relSrc: src, absPath: (tag && tag.absPath) || src, status: (tag && tag.status) || 'todo', note: (tag && tag.note) || '' }], [], targetFile);
            onCopyPrompt(promptTxt, 1);
          } else if (btn.dataset.fact === 'clear') {
            openTagIdx = -1;
            if (onSaveFigureTag) {
              const updated = await onSaveFigureTag({ mdPath: targetFile, relSrc: src, alt, status: 'none', note: '' });
              if (filePath !== targetFile) return;
              if (updated && typeof updated === 'object') figureTagsByRel = updated;
            }
            refreshAllFigureTags();
            schedulePaginate(40);
          }
        });
        el.appendChild(bar);

        if (openTagIdx === idx) {
          const seedTag = (openDraft && openDraft.idx === idx)
            ? { ...(tag || {}), status: openDraft.status || (tag && tag.status) || 'todo', note: openDraft.note }
            : tag;
          const editorEl = buildFigureTagEditor(seedTag, {
            autoFocus: activeIdx < 0,
            onClose: () => { openTagIdx = -1; refreshAllFigureTags(); schedulePaginate(40); },
            onSave: async (status, note, shouldDispatch = false) => {
              const targetFile = filePath;
              if (onSaveFigureTag) {
                const updated = await onSaveFigureTag({ mdPath: targetFile, relSrc: src, alt, status, note });
                if (filePath !== targetFile) return;
                if (!updated || typeof updated !== 'object') return;
                figureTagsByRel = updated;
              }
              openTagIdx = -1;
              refreshAllFigureTags();
              schedulePaginate(40);
              if (shouldDispatch && onDispatchItem) {
                const saved = figureTagsByRel[normRelKey(src)] || {};
                onDispatchItem({
                  targetKind: 'figure', mdPath: targetFile, relSrc: src,
                  absPath: saved.absPath || src, alt: saved.alt || alt, note,
                  status: saved.status || status,
                });
              }
            },
          });
          el.appendChild(editorEl);
        }
      });
      syncMountedProposalOrigNotes();
      if (vpAnchor) restoreViewportAnchor(vpAnchor);
      updatePageBadge();
    }

    function refreshAllBlockTags() {
      const vpAnchor = inBatchRender ? null : (pendingAnchorLock || captureViewportAnchor());
      const openDraft = captureOpenTagDraft('data-blk-ui');
      pendingBlockItems = [];
      const allByAnchor = blockTagsByAnchor || {};
      const matched = new Map();
      const usedAnchors = new Set();
      blocks.forEach((blk, idx) => {
        if (!blk || blk.type === 'image') return;
        const anc = blockAnchors[idx];
        if (anc && allByAnchor[anc]) {
          matched.set(idx, { anc, tag: allByAnchor[anc] });
          usedAnchors.add(anc);
        }
      });
      // Pass 2 fallback: match slightly edited blocks by prefix + closest line (never hijacking earlier untouched duplicates)
      for (const [anc, tag] of Object.entries(allByAnchor)) {
        if (usedAnchors.has(anc) || !tag || !tag.snippet) continue;
        const sig = String(tag.snippet).replace(/\s+/g, '').slice(0, 16);
        if (sig.length < 10) continue;
        const cands = [];
        blocks.forEach((blk, i) => {
          if (!blk || blk.type === 'image' || matched.has(i)) return;
          if (tag.blockType && blk.type !== tag.blockType) return;
          const candNorm = makeBlockSnippet(blk.raw).replace(/\s+/g, '');
          if (!candNorm.startsWith(sig)) return;
          // If this anchor had #occ suffix and cand still equals the untagged base hash, don't hijack an untouched duplicate
          const baseHex = anc.split('#')[0];
          const candBase = (blockAnchors[i] || '').split('#')[0];
          if (anc.includes('#') && candBase === baseHex) return;
          const dist = tag.startLine ? Math.abs((blk.startLine + 1) - tag.startLine) : i;
          cands.push({ i, dist });
        });
        cands.sort((a, b) => a.dist - b.dist);
        if (cands.length) {
          matched.set(cands[0].i, { anc, tag });
          usedAnchors.add(anc);
        }
      }
      lastMatchedBlockMap = matched;

      sheetEl.querySelectorAll('.paper-block').forEach((el) => {
        const idx = Number(el.dataset.idx);
        const blk = blocks[idx];
        if (!blk || blk.type === 'image') return;
        const anchor = blockAnchors[idx] || computeBlockAnchor(blk.raw, 0);
        const entry = matched.get(idx) || null;
        const tag = entry ? entry.tag : null;
        const storedAnchor = entry ? entry.anc : anchor;
        const snippet = makeBlockSnippet(blk.raw);
        const startLine = blk.startLine + 1;
        const endLine = blk.endLine + 1;

        if (tag && (tag.status === 'todo' || tag.status === 'doing')) {
          pendingBlockItems.push({
            el, idx, anchor: storedAnchor, blockType: blk.type,
            startLine, endLine, snippet: tag.snippet || snippet,
            status: tag.status, note: tag.note || '',
          });
        }
        if (isBlockActivelyEditing(el, idx)) return;
        el.querySelectorAll('[data-blk-ui="1"]:not(.blk-tag-btn)').forEach((n) => {
          if (!n.closest('.block-editor-box')) n.remove();
        });
        const meta = tag && FIG_STATUS_META[tag.status];
        el.classList.toggle('blk-has-todo', Boolean(tag && tag.status === 'todo'));
        el.classList.toggle('blk-has-doing', Boolean(tag && tag.status === 'doing'));
        el.classList.toggle('blk-has-done', Boolean(tag && tag.status === 'done'));
        const hoverBtn = el.querySelector('.blk-tag-btn');
        if (hoverBtn) hoverBtn.textContent = meta ? '🏷 编辑标签' : '🏷 标记待改';

        if (meta) {
          const hasNote = Boolean(String(tag.note || '').trim());
          const canDispatch = hasNote && tag.status !== 'done';
          const bar = document.createElement('div');
          bar.setAttribute('data-blk-ui', '1');
          bar.className = `fig-tag-banner blk-tag-banner ${meta.cls}`;
          bar.innerHTML = `
            <span class="fig-badge ${meta.cls}">${meta.icon} ${meta.label}</span>
            <span class="fig-note-text">${tag.note ? renderRichSnippetHtml(tag.note, { isDocx: docKind === 'docx', inlineMaths: blk.inlineMaths, bodyIndex: blk.bodyIndex, allowDisplayMath: false, allowMarkdown: true }) : escHtml(tag.status === 'doing' ? '修改中，可双击段落继续微调；完成后点「删除」清除标签' : '未填写具体修改说明，点右侧编辑补充')}</span>
            <div class="fig-banner-acts">
              ${canDispatch ? '<button type="button" class="fig-mini-btn fig-mini-dispatch" data-bact="dispatch" title="直接自动派发给子代理修改此段，完成后原地弹 Diff 供你选择采纳或拒绝">⚡ 派子代理改</button>' : ''}
              <button type="button" class="fig-mini-btn" data-bact="edit">编辑</button>
              ${hasNote ? '<button type="button" class="fig-mini-btn" data-bact="copy" title="复制此段原文与修改要求">复制</button>' : ''}
              <button type="button" class="fig-mini-btn fig-mini-danger" data-bact="clear" title="直接删除此段落标签（不改 .md）">删除</button>
            </div>`;
          ['mousedown', 'click', 'dblclick'].forEach((ev) => bar.addEventListener(ev, (e) => e.stopPropagation()));
          bar.addEventListener('click', async (e) => {
            const btn = e.target.closest('[data-bact]');
            if (!btn) return;
            const targetFile = filePath;
            let effIdx = idx;
            if (activeIdx >= 0) {
              const prevActive = activeIdx;
              const prevCount = blocks.length;
              commitActive(false);
              if (effIdx > prevActive) effIdx += (blocks.length - prevCount);
            }
            if (btn.dataset.bact === 'edit') {
              openBlockTagIdx = openBlockTagIdx === effIdx ? -1 : effIdx;
              refreshAllBlockTags();
              schedulePaginate(40);
            } else if (btn.dataset.bact === 'dispatch' && onDispatchItem) {
              onDispatchItem({
                targetKind: 'block', mdPath: targetFile, anchor: storedAnchor,
                bodyIndex: Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : -1,
                blockType: blk.type, startLine, endLine, rawText: blk.raw || '', snippet,
                note: (tag && tag.note) || '', status: (tag && tag.status) || '',
              });
            } else if (btn.dataset.bact === 'copy' && onCopyPrompt) {
              const promptTxt = formatRevisionPrompt([], [{
                blockType: blk.type, startLine, endLine, snippet,
                status: tag.status || 'todo', note: tag.note || '',
              }], targetFile);
              onCopyPrompt(promptTxt, 1);
            } else if (btn.dataset.bact === 'clear') {
              openBlockTagIdx = -1;
              if (onSaveBlockTag) {
                const updated = await onSaveBlockTag({
                  mdPath: targetFile, anchor: storedAnchor, status: 'none', note: '',
                });
                if (filePath !== targetFile) return;
                if (updated && typeof updated === 'object') blockTagsByAnchor = updated;
              }
              refreshAllBlockTags();
              schedulePaginate(40);
            }
          });
          el.appendChild(bar);
        }

        if (openBlockTagIdx === idx) {
          const seedTag = (openDraft && openDraft.idx === idx)
            ? { ...(tag || {}), status: openDraft.status || (tag && tag.status) || 'todo', note: openDraft.note }
            : tag;
          const editorEl = buildFigureTagEditor(seedTag, {
            kind: 'block',
            autoFocus: activeIdx < 0,
            onClose: () => { openBlockTagIdx = -1; refreshAllBlockTags(); schedulePaginate(40); },
            onSave: async (status, note, shouldDispatch = false) => {
              const targetFile = filePath;
              if (onSaveBlockTag) {
                const updated = await onSaveBlockTag({
                  mdPath: targetFile, prevAnchor: storedAnchor, anchor,
                  status, note, blockType: blk.type, startLine, endLine, snippet,
                });
                if (filePath !== targetFile) return;
                if (!updated || typeof updated !== 'object') return;
                blockTagsByAnchor = updated;
              }
              openBlockTagIdx = -1;
              refreshAllBlockTags();
              schedulePaginate(40);
              if (shouldDispatch && onDispatchItem) {
                const saved = blockTagsByAnchor[anchor] || {};
                onDispatchItem({
                  targetKind: 'block', mdPath: targetFile, anchor,
                  bodyIndex: Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : -1,
                  blockType: blk.type, startLine, endLine, rawText: blk.raw || '', snippet, note,
                  status: saved.status || status,
                });
              }
            },
          });
          el.appendChild(editorEl);
        }
      });
      syncMountedProposalOrigNotes();
      if (vpAnchor) restoreViewportAnchor(vpAnchor);
      updatePageBadge();
    }

    function clearPropBlobs() {
      propBlobGen++;
      while (propBlobUrls.length) URL.revokeObjectURL(propBlobUrls.pop());
    }

    function findBlockIdxForProposal(prop) {
      if (!prop) return -1;
      if (prop.targetKind === 'figure' && prop.relSrc) {
        const want = normRelKey(prop.relSrc);
        return blocks.findIndex((b) => {
          if (!b || b.type !== 'image') return false;
          const { src } = parseDocImageMeta(b.raw, isTexPath(filePath), b);
          return src && normRelKey(src) === want;
        });
      }
      if (docKind === 'docx' && Number.isInteger(prop.bodyIndex) && prop.bodyIndex >= 0) {
        const bi = blocks.findIndex((b) => b && b.bodyIndex === prop.bodyIndex);
        if (bi >= 0 && (!prop.baseText || normalizeBlockRaw(blocks[bi].raw) === normalizeBlockRaw(prop.baseText))) {
          return bi;
        }
      }
      if (prop.anchor) {
        const ai = blockAnchors.indexOf(prop.anchor);
        if (ai >= 0) return ai;
      }
      if (prop.baseText) {
        const needle = normalizeBlockRaw(prop.baseText);
        const hits = blocks.map((b, i) => (b && normalizeBlockRaw(b.raw) === needle ? i : -1)).filter((i) => i >= 0);
        if (hits.length === 1) return hits[0];
      }
      return -1;
    }

    function pulseJumpHighlight(targetEl) {
      if (!targetEl) return;
      clearPendingAnchorLock();
      if (container && container.clientHeight > 0 && container.contains(targetEl)) {
        const er = targetEl.getBoundingClientRect();
        const sr = container.getBoundingClientRect();
        const targetTop = container.scrollTop + (er.top - sr.top) - Math.max(24, Math.round((container.clientHeight - er.height) / 2));
        container.scrollTop = Math.max(0, Math.round(targetTop));
      } else {
        targetEl.scrollIntoView({ behavior: 'auto', block: 'center' });
      }
      targetEl.classList.remove('prop-jump-highlight', 'sync-flash');
      void targetEl.offsetWidth;
      targetEl.classList.add('prop-jump-highlight');
    }

    function getOrigTagNoteForBlock(idx, prop) {
      const blk = blocks[idx];
      if (!blk) return '';
      if ((prop && prop.targetKind === 'figure') || blk.type === 'image') {
        const ft = getTagForImageBlock(blk);
        return String((ft && ft.note) || '').trim();
      }
      const entry = lastMatchedBlockMap.get(idx);
      return String((entry && entry.tag && entry.tag.note) || '').trim();
    }

    function syncMountedProposalOrigNotes() {
      const cards = sheetEl.querySelectorAll('.paper-block.blk-has-review > [data-prop-ui="1"].prop-review-card');
      if (!cards.length) return;
      const byId = new Map();
      for (const p of proposals) {
        if (p && p.id) byId.set(p.id, p);
      }
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      cards.forEach((card) => {
        const host = card.closest('.paper-block');
        if (!host) return;
        const idx = Number(host.dataset.idx);
        const prop = byId.get(card.dataset.proposalId);
        if (!prop) return;
        const origNote = getOrigTagNoteForBlock(idx, prop);
        const shouldShow = Boolean(origNote && norm(origNote) !== norm(prop.rationale));
        let noteEl = card.querySelector('.prop-orig-note');
        if (!shouldShow) {
          if (noteEl) noteEl.remove();
          return;
        }
        if (!noteEl) {
          noteEl = document.createElement('div');
          noteEl.className = 'prop-orig-note';
          const head = card.querySelector('.prop-head');
          if (head && head.nextSibling) card.insertBefore(noteEl, head.nextSibling);
          else if (head) card.appendChild(noteEl);
          else card.insertBefore(noteEl, card.firstChild);
        }
        const blk = blocks[idx];
        noteEl.innerHTML = `<span class="prop-note-label">原标注：</span><span class="prop-note-body">${renderRichSnippetHtml(origNote, {
          isDocx: docKind === 'docx',
          inlineMaths: blk && blk.inlineMaths,
          bodyIndex: blk && blk.bodyIndex,
          allowDisplayMath: false,
          allowMarkdown: true,
        })}</span>`;
      });
    }

    function refreshAllProposals() {
      const vpAnchor = inBatchRender ? null : (pendingAnchorLock || captureViewportAnchor());
      clearPropBlobs();
      const myGen = propBlobGen;
      sheetEl.querySelectorAll('[data-prop-ui="1"]').forEach((n) => {
        const host = n.closest('.paper-block');
        if (n.closest('.block-editor-box') || (host && isBlockActivelyEditing(host, Number(host.dataset.idx)))) return;
        n.remove();
      });
      sheetEl.querySelectorAll('.paper-block.blk-has-review').forEach((n) => {
        if (!isBlockActivelyEditing(n, Number(n.dataset.idx))) n.classList.remove('blk-has-review');
      });
      if (!window.ReviewQueue || !window.ReviewQueue.buildProposalCardEl) { updatePageBadge(); return; }
      const pending = proposals.filter((x) => x && x.status === 'pending_review');
      const loadImage = (url, imgEl) => {
        if (!fetchBlobUrl) return;
        fetchBlobUrl(url).then((u) => {
          if (myGen !== propBlobGen) { URL.revokeObjectURL(u); return; }
          propBlobUrls.push(u);
          imgEl.addEventListener('load', () => schedulePaginate(60), { once: true });
          imgEl.src = u;
        }).catch(() => { imgEl.alt = '图片加载失败'; });
      };
      const mounted = [];
      for (const prop of pending) {
        const idx = findBlockIdxForProposal(prop);
        if (idx < 0) continue;
        const el = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
        if (!el || isBlockActivelyEditing(el, idx)) continue;
        mounted.push({ prop, idx, el });
      }
      mounted.sort((a, b) => a.idx - b.idx);
      const pendingTotal = mounted.length;
      mounted.forEach(({ prop, idx, el }, pos) => {
        el.classList.add('blk-has-review');
        const origTagNote = getOrigTagNoteForBlock(idx, prop);
        const blk = blocks[idx];
        const isDocxCur = docKind === 'docx';
        const isTexCur = !isDocxCur && isTexPath(filePath);
        const renderRichOpts = {
          isDocx: isDocxCur,
          inlineMaths: blk && blk.inlineMaths,
          bodyIndex: blk && blk.bodyIndex,
        };
        const renderRenderedPreview = (proposedText) => {
          const text = String(proposedText ?? '');
          if (isDocxCur) {
            if (blk && blk.type === 'math' && text !== String(blk.raw || '')) {
              return `<div class="paper-p no-indent">${renderRichSnippetHtml(text, { ...renderRichOpts, allowDisplayMath: true, allowMarkdown: false })}</div>`;
            }
            const fakeBlk = blk
              ? { ...blk, raw: text, htmlPreview: '', mathml: blk.type === 'math' ? blk.mathml : '', hasRich: Boolean(blk.hasRich || DOCX_RICH_HINT_RE.test(text)) }
              : { type: 'paragraph', raw: text, hasRich: DOCX_RICH_HINT_RE.test(text) };
            return renderDocBlockHtml(fakeBlk, false, -1, 0, true);
          }
          const parsed = isTexCur && window.TexParser && typeof window.TexParser.parseTexBlocks === 'function'
            ? window.TexParser.parseTexBlocks(text)
            : parseBlocks(text);
          const parsedBlocks = Array.isArray(parsed)
            ? parsed
            : (parsed && Array.isArray(parsed.blocks) ? parsed.blocks : []);
          if (parsedBlocks.length) {
            let eqNo = 0;
            return parsedBlocks.map((b) => {
              const autoNum = (isTexCur && b && b.type === 'math' && b.texEnv && !String(b.texEnv).endsWith('*')) ? (++eqNo) : 0;
              return renderDocBlockHtml(b, isTexCur, -1, autoNum, false);
            }).join('');
          }
          const fakeBlk = blk ? { ...blk, raw: text } : { type: 'paragraph', raw: text };
          return renderDocBlockHtml(fakeBlk, isTexCur, -1, 0, false);
        };
        const card = window.ReviewQueue.buildProposalCardEl(prop, {
          isDrawer: false,
          origTagNote,
          loadImage,
          pendingIndex: pos,
          pendingTotal,
          renderDiffSegment: (seg) => renderRichSnippetHtml(seg, { ...renderRichOpts, allowDisplayMath: true, allowMarkdown: !isDocxCur }),
          renderNoteHtml: (txt) => renderRichSnippetHtml(txt, { ...renderRichOpts, allowDisplayMath: false, allowMarkdown: true }),
          renderRenderedPreview,
          onViewChange: (mode) => {
            if (mode === 'preview' && card) hydrateImages(card, false);
            schedulePaginate(40);
          },
          onStep: (delta, p, curPos) => {
            if (typeof onStepProposal === 'function') {
              onStepProposal(delta, p, curPos);
              return;
            }
            if (typeof CustomEvent === 'function') {
              const ev = new CustomEvent('paperpane:proposal-step', {
                bubbles: true, cancelable: true,
                detail: { delta, prop: p, curPos },
              });
              if (!sheetEl.dispatchEvent(ev)) return;
            }
            const cards = Array.from(sheetEl.querySelectorAll('.prop-review-card'));
            if (!cards.length) return;
            const nextPos = ((curPos + delta) % cards.length + cards.length) % cards.length;
            pulseJumpHighlight(cards[nextPos]);
          },
          onAccept: onAcceptProposal,
          onReject: onRejectProposal,
          onDiscuss: onDiscussProposal,
          onDismiss: onDismissProposal,
        });
        card.setAttribute('data-prop-ui', '1');
        ['mousedown', 'click', 'dblclick'].forEach((ev) => card.addEventListener(ev, (e) => e.stopPropagation()));
        el.appendChild(card);
      });
      if (vpAnchor) {
        const hasFigProp = mounted.some((m) => m.prop && m.prop.targetKind === 'figure');
        restoreViewportAnchor(vpAnchor, hasFigProp ? { keepLockMs: 900 } : undefined);
      }
      updatePageBadge();
    }

    function scrollToProposal(prop) {
      if (prop && prop.id) {
        const card = Array.from(sheetEl.querySelectorAll('.prop-review-card')).find((c) => c.dataset.proposalId === prop.id);
        if (card) { pulseJumpHighlight(card); return true; }
      }
      const idx = findBlockIdxForProposal(prop);
      if (idx < 0) return false;
      const el = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
      if (!el) return false;
      pulseJumpHighlight(el.querySelector('.prop-review-card') || el);
      return true;
    }

    function cleanHeadingText(raw) {
      let s = String(raw || '').replace(/\r?\n/g, ' ').trim();
      s = s.replace(/^#{1,6}\s+/, '');
      const texM = s.match(/^\\(?:chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{([\s\S]*)\}\s*$/);
      if (texM) s = texM[1];
      s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/\s+/g, ' ').trim();
      return s.length > 40 ? `${s.slice(0, 39)}…` : s;
    }

    function findNearestHeadingText(idx) {
      for (let k = Math.min(idx, blocks.length - 1); k >= 0; k--) {
        const b = blocks[k];
        if (b && b.type === 'heading') {
          const txt = cleanHeadingText(b.raw);
          if (txt) return txt;
        }
      }
      return '';
    }

    function formatBookmarkTime(raw) {
      if (!raw) return '';
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return '';
      const p2 = (n) => String(n).padStart(2, '0');
      return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    }

    function findBlockIdxForBookmark(bm) {
      if (!bm || typeof bm !== 'object' || !blocks.length) return -1;
      if (docKind === 'docx' && Number.isInteger(bm.bodyIndex) && bm.bodyIndex >= 0) {
        const bi = blocks.findIndex((b) => b && b.bodyIndex === bm.bodyIndex);
        if (bi >= 0) return bi;
      }
      if (bm.anchor) {
        const ai = blockAnchors.indexOf(bm.anchor);
        if (ai >= 0) return ai;
      }
      if (bm.snippet) {
        const sig = String(bm.snippet).replace(/\s+/g, '').slice(0, 16);
        if (sig.length >= 4) {
          const cands = [];
          blocks.forEach((blk, i) => {
            if (!blk) return;
            const candNorm = makeBlockSnippet(blk.raw).replace(/\s+/g, '');
            if (candNorm.startsWith(sig) || (sig.length >= 8 && candNorm.includes(sig))) {
              const dist = bm.startLine ? Math.abs((blk.startLine + 1) - bm.startLine) : i;
              cands.push({ i, dist });
            }
          });
          cands.sort((a, b) => a.dist - b.dist);
          if (cands.length) return cands[0].i;
        }
      }
      return -1;
    }

    function ensureFormulaCopyStyles() {
      if (typeof document === 'undefined' || !document.head || document.getElementById('paperpaneFormulaCopyStyle')) return;
      const st = document.createElement('style');
      st.id = 'paperpaneFormulaCopyStyle';
      st.textContent = '.blk-copy-math-btn{border:none;border-radius:99px;padding:0 6px;height:16px;line-height:16px;font-size:10px;font-weight:600;background:rgba(0,0,0,0.22);color:#fff;cursor:pointer;transition:background .12s;}.blk-copy-math-btn:hover{background:rgba(0,0,0,0.34);}';
      document.head.insertBefore(st, document.head.firstChild);
    }

    function ensureBookmarkFallbackStyles() {
      if (typeof document === 'undefined' || !document.head || document.getElementById('paperpaneBmFallbackStyle')) return;
      const st = document.createElement('style');
      st.id = 'paperpaneBmFallbackStyle';
      st.textContent = [
        '.bm-ribbon{margin:6px 0 4px;padding:5px 9px;border-radius:7px;border:1px solid var(--wp-accent-border,rgba(79,70,229,.28));background:var(--wp-accent-soft,rgba(79,70,229,.08));font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:12px;line-height:1.45;color:var(--wp-text,#18181b);}',
        '.bm-ribbon-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
        '.bm-badge{font-weight:600;color:var(--wp-accent,#4f46e5);white-space:nowrap;}',
        '.bm-note{flex:1 1 140px;min-width:0;color:var(--wp-text-secondary,#52525b);word-break:break-word;}',
        '.bm-note.is-placeholder{color:var(--wp-muted,#686b73);}',
        '.bm-acts{display:inline-flex;align-items:center;gap:4px;margin-left:auto;}',
        '.bm-btn{padding:2px 8px;border-radius:5px;border:1px solid var(--wp-border,#e4e7ec);background:var(--wp-surface,#fff);color:var(--wp-text-secondary,#52525b);font-size:11.5px;cursor:pointer;}',
        '.bm-btn:hover{background:var(--wp-surface-hover,#e4e8f0);color:var(--wp-text,#18181b);}',
        '.bm-btn-save{border-color:var(--wp-accent,#4f46e5);background:var(--wp-accent,#4f46e5);color:#fff;}',
        '.bm-note-editor{display:flex;align-items:center;gap:6px;margin-top:6px;padding-top:6px;border-top:1px dashed var(--wp-accent-border,rgba(79,70,229,.25));}',
        '.bm-note-input{flex:1 1 auto;min-width:120px;padding:4px 8px;border-radius:5px;border:1px solid var(--wp-border-strong,#d0d5dd);background:var(--wp-surface,#fff);color:var(--wp-text,#18181b);font-size:12px;}',
        '.blk-bm-btn{margin-left:4px;padding:1px 6px;border-radius:4px;border:1px solid var(--wp-border,#e4e7ec);background:var(--wp-surface,#fff);color:var(--wp-text-secondary,#52525b);font-size:11px;cursor:pointer;}',
        '.blk-bm-btn.is-active{border-color:var(--wp-accent-border,rgba(79,70,229,.35));color:var(--wp-accent,#4f46e5);font-weight:600;}',
      ].join('');
      document.head.insertBefore(st, document.head.firstChild);
    }

    function buildBookmarkRibbonEl(bm) {
      const ribbon = document.createElement('div');
      ribbon.className = 'bm-ribbon';
      ribbon.setAttribute('data-bm-ui', '1');
      ['mousedown', 'click', 'dblclick'].forEach((ev) => ribbon.addEventListener(ev, (e) => e.stopPropagation()));

      const mainRow = document.createElement('div');
      mainRow.className = 'bm-ribbon-main';
      const badge = document.createElement('span');
      badge.className = 'bm-badge';
      const timeStr = formatBookmarkTime(bm.updatedAt || bm.savedAt || bm.createdAt);
      badge.textContent = timeStr ? `📍 上次改到这里 · ${timeStr}` : '📍 上次改到这里';
      mainRow.appendChild(badge);

      const noteText = String(bm.note || '').trim();
      const noteEl = document.createElement('span');
      noteEl.className = `bm-note${noteText ? '' : ' is-placeholder'}`;
      noteEl.textContent = noteText || '可写句备忘，方便下次继续';
      mainRow.appendChild(noteEl);

      const acts = document.createElement('div');
      acts.className = 'bm-acts';
      const btnNote = document.createElement('button');
      btnNote.type = 'button';
      btnNote.className = 'bm-btn bm-btn-note';
      btnNote.textContent = '写备忘';
      btnNote.onclick = () => {
        bookmarkNoteOpen = !bookmarkNoteOpen;
        refreshBookmarkUi();
        if (!bookmarkNoteOpen && activeIdx < 0) schedulePaginate(40);
      };
      const btnClear = document.createElement('button');
      btnClear.type = 'button';
      btnClear.className = 'bm-btn bm-btn-clear';
      btnClear.textContent = '取消';
      btnClear.onclick = async () => {
        const targetFile = filePath;
        bookmarkNoteOpen = false;
        if (onClearBookmark) {
          const ok = await onClearBookmark({ mdPath: targetFile });
          if (filePath !== targetFile) return;
          if (ok !== false) currentBookmark = null;
        } else {
          currentBookmark = null;
        }
        refreshBookmarkUi();
        if (activeIdx < 0) schedulePaginate(40);
      };
      acts.appendChild(btnNote);
      acts.appendChild(btnClear);
      mainRow.appendChild(acts);
      ribbon.appendChild(mainRow);

      if (bookmarkNoteOpen) {
        const ed = document.createElement('div');
        ed.className = 'bm-note-editor';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'bm-note-input';
        inp.placeholder = '写句备忘，方便下次继续…';
        inp.value = noteText;
        const doSave = async () => {
          const targetFile = filePath;
          const nextNote = inp.value.trim();
          const payload = { ...bm, mdPath: targetFile, note: nextNote };
          bookmarkNoteOpen = false;
          if (onSaveBookmark) {
            const saved = await onSaveBookmark(payload);
            if (filePath !== targetFile) return;
            if (saved && typeof saved === 'object') currentBookmark = saved;
            else if (saved !== null) currentBookmark = { ...payload, updatedAt: Date.now() };
          } else {
            currentBookmark = { ...payload, updatedAt: Date.now() };
          }
          refreshBookmarkUi();
          if (activeIdx < 0) schedulePaginate(40);
        };
        const btnSave = document.createElement('button');
        btnSave.type = 'button';
        btnSave.className = 'bm-btn bm-btn-save';
        btnSave.textContent = '保存';
        btnSave.onclick = doSave;
        const btnCancel = document.createElement('button');
        btnCancel.type = 'button';
        btnCancel.className = 'bm-btn bm-btn-cancel';
        btnCancel.textContent = '取消';
        btnCancel.onclick = () => {
          bookmarkNoteOpen = false;
          refreshBookmarkUi();
          if (activeIdx < 0) schedulePaginate(40);
        };
        inp.addEventListener('keydown', (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); doSave(); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); bookmarkNoteOpen = false; refreshBookmarkUi(); if (activeIdx < 0) schedulePaginate(40); }
        });
        ed.appendChild(inp);
        ed.appendChild(btnSave);
        ed.appendChild(btnCancel);
        ribbon.appendChild(ed);
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => inp.focus());
      }
      return ribbon;
    }

    function refreshBookmarkUi() {
      const vpAnchor = inBatchRender ? null : (pendingAnchorLock || captureViewportAnchor());
      try {
        ensureBookmarkFallbackStyles();
        sheetEl.querySelectorAll('.paper-block > [data-bm-ui="1"].bm-ribbon').forEach((n) => n.remove());
        sheetEl.querySelectorAll('.paper-block.blk-has-bookmark').forEach((n) => n.classList.remove('blk-has-bookmark'));
        const bmIdx = findBlockIdxForBookmark(currentBookmark);
        sheetEl.querySelectorAll('.paper-block .blk-bm-btn').forEach((btn) => {
          const host = btn.closest('.paper-block');
          const isHit = Boolean(host && bmIdx >= 0 && Number(host.dataset.idx) === bmIdx);
          btn.textContent = isHit ? '📍 当前进度' : '📍 改到这里';
          btn.classList.toggle('is-active', isHit);
        });
        if (bmIdx < 0 || !currentBookmark) return;
        const el = sheetEl.querySelector(`.paper-block[data-idx="${bmIdx}"]`);
        if (!el || isBlockActivelyEditing(el, bmIdx)) return;
        el.classList.add('blk-has-bookmark');
        const ribbon = buildBookmarkRibbonEl(currentBookmark);
        const firstTrailingUi = el.querySelector(':scope > .fig-tag-ghost, :scope > .blk-tag-banner, :scope > .fig-tag-banner, :scope > .fig-tag-editor, :scope > .prop-review-card');
        if (firstTrailingUi) el.insertBefore(ribbon, firstTrailingUi);
        else el.appendChild(ribbon);
      } finally {
        if (vpAnchor) restoreViewportAnchor(vpAnchor);
        updatePageBadge();
      }
    }

    function scrollToBookmark() {
      const idx = findBlockIdxForBookmark(currentBookmark);
      if (idx < 0) return false;
      const el = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
      if (!el) return false;
      pulseJumpHighlight(el);
      return true;
    }

    function scrollToTag(tagItem) {
      if (!tagItem) return false;
      let target = null;
      if (tagItem.targetKind === 'figure' && tagItem.relSrc) {
        const want = normRelKey(tagItem.relSrc);
        target = Array.from(sheetEl.querySelectorAll('.paper-block.paper-type-image')).find((n) => n.dataset.figRel === want) || null;
      } else if (tagItem.anchor) {
        const ai = blockAnchors.indexOf(tagItem.anchor);
        if (ai >= 0) target = sheetEl.querySelector(`.paper-block[data-idx="${ai}"]`);
        if (!target) {
          for (const [idx, entry] of lastMatchedBlockMap.entries()) {
            if (entry && entry.anc === tagItem.anchor) { target = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`); break; }
          }
        }
      }
      if (!target) return false;
      pulseJumpHighlight(target);
      return true;
    }

    function isMovableBlock(blk) {
      if (!blk) return false;
      if (docKind === 'docx') return blk.type !== 'protected' && !blk.hasSectPr && blk.movable !== false;
      return blk.type !== 'texmeta';
    }

    function isMergeableParagraphBlock(b) {
      return Boolean(
        b
        && b.type === 'paragraph'
        && (docKind !== 'docx' || (b.editable !== false && !isHardLockedDocxBlock(b) && !isSoftLockedDocxBlock(b) && isMovableBlock(b))),
      );
    }

    function renderAll(changedSet = null, { preserveAnchor = true } = {}) {
      cleanupDrag();
      const scrollTop = preserveAnchor ? container.scrollTop : 0;
      const vpAnchor = preserveAnchor ? (pendingAnchorLock || captureViewportAnchor()) : null;
      const isDocx = docKind === 'docx';
      const isTex = !isDocx && isTexPath(filePath);
      blocks = isDocx ? ((docxModel && Array.isArray(docxModel.blocks)) ? docxModel.blocks : []) : parseDocBlocks(fullText, isTex).blocks;
      blockAnchors = computeFileBlockAnchors(blocks);
      let eqSeq = 0;
      eqNums = blocks.map((b) => {
        if (!isTex || b.type !== 'math') return 0;
        const m = String(b.raw || '').trim().match(/^\\begin\{([a-zA-Z*]+)\}/);
        return (m && !m[1].endsWith('*')) ? (++eqSeq) : 0;
      });
      sheetEl.innerHTML = '';
      if (headerEl) {
        if (isDocx) {
          chapterHeaderText = (docxModel && docxModel.headerText) || '';
        } else if (isTex && window.TexParser) {
          chapterHeaderText = window.TexParser.extractTexHeader(blocks);
        } else {
          const h1 = blocks.find((b) => b.type === 'heading' && /^#\s+/.test(b.raw));
          chapterHeaderText = h1 ? h1.raw.replace(/^#\s+/, '').trim() : '';
        }
        headerEl.textContent = chapterHeaderText;
      }
      if (!blocks.length) {
        clearPropBlobs();
        const empty = document.createElement('div');
        empty.className = 'paper-empty';
        empty.textContent = isDocx ? '当前 Word 文档暂无可显示的段落块' : '空文档 — 点击此处开始输入正文';
        if (!isDocx) empty.onclick = () => applyNewText('在此输入正文…', { reopenIdx: 0 });
        sheetEl.appendChild(empty);
        totalPages = 1;
        pageTops = [0];
        updatePageBadge();
        return;
      }
      const frag = document.createDocumentFragment();
      blocks.forEach((blk, idx) => {
        const el = document.createElement('div');
        const hardLocked = isHardLockedDocxBlock(blk);
        const softLocked = isSoftLockedDocxBlock(blk);
        const editable = !hardLocked && !softLocked;
        const lockCls = hardLocked ? ' docx-readonly docx-hard-locked' : (softLocked ? ' docx-soft-locked' : ' paper-editable');
        el.className = `paper-block paper-type-${blk.type}${lockCls}`;
        if (changedSet && changedSet.has(idx)) el.classList.add('sync-flash');
        el.dataset.idx = String(idx);
        if (blockAnchors[idx]) el.dataset.anchor = blockAnchors[idx];
        if (blk.type === 'image') {
          const { src } = parseDocImageMeta(blk.raw, isTex, blk);
          if (src) el.dataset.figRel = normRelKey(src);
        }
        if (isDocx && blk.type === 'math' && blk.mathEditable === true) {
          el.title = '双击在框内编辑 Word 原生公式';
        } else if (editable) {
          el.title = '双击编辑，单击可选中复制文字';
        } else if (softLocked) {
          el.title = blk.lockReason || blk.protectedReason || '此段含超链接或特殊内联，双击可确认解锁编辑';
        } else {
          el.title = blk.lockReason || blk.protectedReason || '该 Word 原生对象受保护（只读）';
        }
        const tagBtnHtml = (blk.type !== 'image' && blk.type !== 'texmeta')
          ? `<button type="button" class="blk-tag-btn" data-blk-ui="1" title="给此段落/块添加待修改标签（不改原文件）">🏷 标记待改</button>`
          : '';
        const hoverLabel = hardLocked
          ? `${TYPE_LABELS[blk.type] || '对象'} · 🔒 只读保护`
          : (softLocked ? `${TYPE_LABELS[blk.type] || '段落'} · 🔓 双击解锁` : `${TYPE_LABELS[blk.type] || '段落'} · 双击编辑`);
        el.innerHTML = `<span class="block-hover-tag"><span>${hoverLabel}</span>${tagBtnHtml}</span>${renderDocBlockHtml(blk, isTex, -1, eqNums[idx] || 0, isDocx)}`;
        if (isMovableBlock(blk)) {
          const handleBtn = document.createElement('button');
          handleBtn.type = 'button';
          handleBtn.className = 'blk-drag-handle';
          handleBtn.setAttribute('data-drag-ui', '1');
          handleBtn.title = '按住拖动上下调整位置（Esc 取消）';
          handleBtn.setAttribute('aria-label', '拖动调整段落位置');
          handleBtn.textContent = '⋮⋮';
          el.appendChild(handleBtn);
        }
        const trig = el.querySelector('.blk-tag-btn');
        if (trig) {
          trig.addEventListener('mousedown', (e) => e.stopPropagation());
          trig.addEventListener('dblclick', (e) => e.stopPropagation());
          trig.addEventListener('click', (e) => {
            e.stopPropagation();
            if (activeIdx >= 0) commitActive(false);
            openBlockTagIdx = openBlockTagIdx === idx ? -1 : idx;
            refreshAllBlockTags();
            schedulePaginate(40);
          });
        }
        const hoverBar = el.querySelector('.block-hover-tag');
        if (hoverBar) {
          if (blk.type === 'math') {
            ensureFormulaCopyStyles();
            const copyMathBtn = document.createElement('button');
            copyMathBtn.type = 'button';
            copyMathBtn.className = 'blk-copy-math-btn';
            copyMathBtn.title = '复制原公式源码（可直接粘贴到编辑区）';
            copyMathBtn.textContent = '📋 复制公式';
            copyMathBtn.addEventListener('mousedown', (e) => e.stopPropagation());
            copyMathBtn.addEventListener('dblclick', (e) => e.stopPropagation());
            copyMathBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              const curBlk = blocks[idx] || blk;
              if (docKind === 'docx') {
                const plainText = curBlk.latex ? `$$\n${curBlk.latex}\n$$` : '';
                if (!plainText) {
                  lastCopiedDocxMath = null;
                  if (onReadOnlyNotice) onReadOnlyNotice('该 Word 公式暂无可复制的 LaTeX 源码');
                  return;
                }
                lastCopiedDocxMath = {
                  plainText,
                  docPath: filePath,
                  items: [{
                    bodyIndex: curBlk.bodyIndex,
                    placeholder: '',
                    latex: curBlk.latex || '',
                    latexToken: plainText,
                    mathml: curBlk.mathml || '',
                    ommlXml: curBlk.ommlXml || '',
                  }],
                };
                if (onCopyFormula) onCopyFormula(plainText);
              } else {
                lastCopiedDocxMath = null;
                if (onCopyFormula) onCopyFormula(String(curBlk.raw || ''));
              }
            });
            hoverBar.appendChild(copyMathBtn);
          }
          const bmBtn = document.createElement('button');
          bmBtn.type = 'button';
          bmBtn.className = 'blk-bm-btn';
          bmBtn.setAttribute('data-bm-ui', '1');
          bmBtn.title = '标记上次改到这里，下次打开可一键跳回继续改（不改原文件）';
          bmBtn.textContent = '📍 改到这里';
          bmBtn.addEventListener('mousedown', (e) => e.stopPropagation());
          bmBtn.addEventListener('dblclick', (e) => e.stopPropagation());
          bmBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const targetFile = filePath;
            let effIdx = idx;
            if (activeIdx >= 0) {
              const prevActive = activeIdx;
              const prevCount = blocks.length;
              commitActive(false);
              if (effIdx > prevActive) effIdx += (blocks.length - prevCount);
            }
            const curBmIdx = findBlockIdxForBookmark(currentBookmark);
            if (curBmIdx >= 0 && curBmIdx === effIdx) {
              bookmarkNoteOpen = !bookmarkNoteOpen;
              refreshBookmarkUi();
              if (!bookmarkNoteOpen && activeIdx < 0) schedulePaginate(40);
              return;
            }
            const targetBlk = blocks[effIdx];
            if (!targetBlk) return;
            const anchor = blockAnchors[effIdx] || computeBlockAnchor(targetBlk.raw, 0);
            const payload = {
              mdPath: targetFile,
              anchor,
              bodyIndex: Number.isInteger(targetBlk.bodyIndex) ? targetBlk.bodyIndex : -1,
              blockType: targetBlk.type,
              startLine: targetBlk.startLine + 1,
              snippet: makeBlockSnippet(targetBlk.raw),
              heading: findNearestHeadingText(effIdx),
              note: '',
            };
            bookmarkNoteOpen = false;
            if (onSaveBookmark) {
              const saved = await onSaveBookmark(payload);
              if (filePath !== targetFile) return;
              if (saved && typeof saved === 'object') currentBookmark = saved;
              else if (saved !== null) currentBookmark = { ...payload, updatedAt: Date.now() };
            } else {
              currentBookmark = { ...payload, updatedAt: Date.now() };
            }
            refreshBookmarkUi();
            if (activeIdx < 0) schedulePaginate(40);
          });
          hoverBar.appendChild(bmBtn);
        }
        el.addEventListener('dblclick', (e) => {
          const targetEl = (typeof Element !== 'undefined' && e.target instanceof Element)
            ? e.target
            : (e.target && e.target.nodeType === 1 ? e.target : (e.target && e.target.parentElement));
          if (el.classList.contains('editing') || (targetEl && targetEl.closest && targetEl.closest(INTERACTIVE_BLOCK_UI_SEL))) return;
          if (hardLocked) {
            if (onReadOnlyNotice) onReadOnlyNotice(blk.lockReason || blk.protectedReason || '该 Word 原生对象受保护（只读）');
            return;
          }
          e.preventDefault();
          try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch {}
          if (softLocked) { showSoftUnlockBar(idx); return; }
          openBlockEditor(idx, { clickPoint: { x: e.clientX, y: e.clientY } });
        });
        frag.appendChild(el);
      });
      sheetEl.appendChild(frag);
      inBatchRender = true;
      try {
        hydrateImages(sheetEl);
        refreshAllFigureTags();
        refreshAllBlockTags();
        refreshAllProposals();
        refreshBookmarkUi();
      } finally {
        inBatchRender = false;
      }
      if (vpAnchor) {
        restoreViewportAnchor(vpAnchor, { keepLockMs: 900 });
      } else {
        container.scrollTop = scrollTop;
      }
      schedulePaginate(20);
    }

    ['wheel', 'pointerdown', 'touchstart'].forEach((evName) => {
      container.addEventListener(evName, clearPendingAnchorLock, { passive: true });
    });

    const SCROLL_NAV_KEYS = new Set(['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End', ' ']);
    document.addEventListener('keydown', (e) => {
      if (!pendingAnchorLock || !SCROLL_NAV_KEYS.has(e.key)) return;
      const raw = e.target;
      const t = raw && (raw.nodeType === 1 ? raw : raw.parentElement);
      if (t && (t.isContentEditable || (typeof t.closest === 'function' && t.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')))) {
        return;
      }
      clearPendingAnchorLock();
    }, { passive: true });

    container.addEventListener('scroll', () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; updatePageBadge(); });
    }, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        syncResolvedPagePadX();
        schedulePaginate(120);
      });
      ro.observe(container);
      const pageEl = sheetEl && sheetEl.closest ? sheetEl.closest('.paper-page') : null;
      if (pageEl && pageEl !== container) ro.observe(pageEl);
    }

    if (pageBadgeEl) {
      pageBadgeEl.addEventListener('click', (e) => {
        if (e.target.closest('.pb-mode-toggle')) {
          setA4PagedMode(!a4PagedMode);
          return;
        }
        if (e.target.closest('.pb-bm-pill')) {
          if (!scrollToBookmark() && onReadOnlyNotice) {
            onReadOnlyNotice('未在当前视图找到上次书签位置（对应段落可能已被删改）');
          }
          return;
        }
        if (e.target.closest('.pb-review-pill') && onOpenReviewDrawer) {
          onOpenReviewDrawer();
          return;
        }
        const allPending = [...pendingFigItems, ...pendingBlockItems].sort((a, b) => a.idx - b.idx);
        if (e.target.closest('.pb-dispatch-btn') && allPending.length && onDispatchAll) {
          onDispatchAll(pendingFigItems, pendingBlockItems);
          return;
        }
        if (e.target.closest('.pb-copy-btn') && allPending.length && onCopyPrompt) {
          onCopyPrompt(formatRevisionPrompt(pendingFigItems, pendingBlockItems, filePath), allPending.length);
          return;
        }
        if (e.target.closest('.pb-fig-pill') && allPending.length) {
          const item = allPending[figJumpCursor % allPending.length];
          figJumpCursor++;
          if (item && item.el) {
            clearPendingAnchorLock();
            item.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            item.el.classList.remove('sync-flash');
            void item.el.offsetWidth;
            item.el.classList.add('sync-flash');
          }
          return;
        }
        if (e.target.closest('.pb-warn-pill') && wideMathBlocks.length) {
          const target = wideMathBlocks[wideJumpCursor % wideMathBlocks.length];
          wideJumpCursor++;
          if (target) {
            clearPendingAnchorLock();
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            target.classList.remove('sync-flash');
            void target.offsetWidth;
            target.classList.add('sync-flash');
          }
        }
      });
    }

    const toTargetEl = (t) => {
      if (!t) return null;
      if (typeof Element !== 'undefined' ? t instanceof Element : t.nodeType === 1) return t;
      return t.parentElement || null;
    };

    const COPY_UI_OVERLAY_SEL = '.prop-review-card, .blk-tag-banner, .fig-tag-banner, .bm-ribbon, .soft-unlock-bar, .fig-tag-editor';

    const COPY_UI_STRIP_SEL = [
      '.block-hover-tag', '.blk-drag-handle', '[data-blk-ui="1"]', '[data-fig-ui="1"]',
      '[data-prop-ui="1"]', '[data-bm-ui="1"]', '[data-drag-ui="1"]', '.bm-ribbon',
      '.blk-tag-banner', '.prop-review-card', '.paper-math-tag',
      '.paper-math-spacer', '.docx-lock-badge', '.soft-unlock-bar',
      '[data-visual-only="1"]',
    ].join(', ');

    function findAncestorMathNode(node, boundary) {
      let cur = node;
      while (cur && cur !== boundary) {
        if (cur.nodeType === 1 && typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-math-src')) {
          return cur;
        }
        cur = cur.parentNode;
      }
      return null;
    }

    function extractDocxMathItemFromNode(mathEl) {
      if (docKind !== 'docx' || !mathEl || typeof mathEl.getAttribute !== 'function') return null;
      const latexToken = mathEl.getAttribute('data-math-src') || '';
      const ommlIdxAttr = mathEl.getAttribute('data-docx-omml-idx');
      const bodyIdxAttr = mathEl.getAttribute('data-docx-body-idx');
      if (ommlIdxAttr !== null && ommlIdxAttr !== '' && bodyIdxAttr !== null && bodyIdxAttr !== '') {
        const ommlIdx = Number(ommlIdxAttr);
        const bodyIndex = Number(bodyIdxAttr);
        const blk = blocks.find((b) => b && b.bodyIndex === bodyIndex);
        const im = blk && Array.isArray(blk.inlineMaths)
          ? (blk.inlineMaths[ommlIdx] || blk.inlineMaths.find((x) => x && x.idx === ommlIdx + 1))
          : null;
        if (!im) return null;
        const placeholder = im.placeholder || im.token || `⟦公式${im.idx || (ommlIdx + 1)}⟧`;
        return {
          bodyIndex,
          placeholder,
          latex: im.latex || '',
          latexToken: latexToken || (im.latex ? `$${im.latex}$` : placeholder),
          mathml: im.mathml || '',
          ommlXml: im.ommlXml || '',
        };
      }
      const dispBodyAttr = mathEl.getAttribute('data-docx-display-body-idx');
      if (dispBodyAttr !== null && dispBodyAttr !== '') {
        const bodyIndex = Number(dispBodyAttr);
        const blk = blocks.find((b) => b && b.bodyIndex === bodyIndex);
        if (!blk) return null;
        return {
          bodyIndex,
          placeholder: '',
          latex: blk.latex || '',
          latexToken: latexToken || (blk.latex ? `$$\n${blk.latex}\n$$` : ''),
          mathml: blk.mathml || '',
          ommlXml: blk.ommlXml || '',
        };
      }
      return null;
    }

    function serializeCopyNode(node) {
      if (!node) return '';
      if (node.nodeType === 3) return node.nodeValue || '';
      if (node.nodeType !== 1 && node.nodeType !== 11) return '';
      const tag = node.nodeType === 1 ? String(node.tagName || '').toUpperCase() : '';
      if (tag === 'BR') return '\n';
      const children = Array.from(node.childNodes || []);
      if (node.nodeType === 11) {
        const hasPaperBlock = children.some((c) => c.nodeType === 1 && c.classList && c.classList.contains('paper-block'));
        if (hasPaperBlock) {
          const parts = [];
          for (const ch of children) {
            const txt = serializeCopyNode(ch).replace(/^\n+|\n+$/g, '');
            if (txt) parts.push(txt);
          }
          return parts.join('\n\n');
        }
        const joined = children.map(serializeCopyNode).join('');
        const hasBlockChild = children.some((c) => c.nodeType === 1 && /^(?:P|H[1-6]|LI|TR|BLOCKQUOTE|PRE|UL|OL|TABLE|THEAD|TBODY|DIV|FIGURE|FIGCAPTION)$/.test(String(c.tagName || '').toUpperCase()));
        return hasBlockChild ? joined.replace(/^\n+|\n+$/g, '') : joined;
      }
      if (node.classList && node.classList.contains('paper-block')) {
        return children.map(serializeCopyNode).join('').replace(/^\n+|\n+$/g, '');
      }
      if (tag === 'TR') {
        const cells = children.filter((c) => c.nodeType === 1 && /^(?:TD|TH)$/i.test(String(c.tagName || '')));
        if (cells.length) return `${cells.map((c) => serializeCopyNode(c).replace(/^\n+|\n+$/g, '').trim()).join('\t')}\n`;
      }
      if (tag === 'LI') {
        return `${children.map(serializeCopyNode).join('').replace(/^\n+|\n+$/g, '')}\n`;
      }
      if (
        /^(?:P|H[1-6]|BLOCKQUOTE|PRE|FIGCAPTION)$/.test(tag)
        || (tag === 'DIV' && node.classList && (node.classList.contains('paper-caption') || node.classList.contains('paper-math-block')))
      ) {
        const inner = children.map(serializeCopyNode).join('');
        return inner ? (inner.endsWith('\n') ? inner : `${inner}\n`) : '';
      }
      return children.map(serializeCopyNode).join('');
    }

    sheetEl.addEventListener('copy', (e) => {
      const targetEl = toTargetEl(e.target);
      if (targetEl && targetEl.closest && targetEl.closest('textarea, input, .block-editor-box')) return;
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount < 1 || !e.clipboardData) return;
      const range = sel.getRangeAt(0);
      if (!range || range.collapsed) return;
      const commonEl = toTargetEl(range.commonAncestorContainer);
      if (commonEl && commonEl.closest && commonEl.closest(COPY_UI_OVERLAY_SEL)) return;

      const docxItems = [];
      let outText = '';
      const singleMathEl = findAncestorMathNode(range.commonAncestorContainer, sheetEl);
      if (singleMathEl) {
        outText = singleMathEl.getAttribute('data-math-src') || '';
        const item = extractDocxMathItemFromNode(singleMathEl);
        if (item) docxItems.push(item);
      } else {
        const r = range.cloneRange();
        const mStart = findAncestorMathNode(r.startContainer, sheetEl);
        if (mStart) r.setStartBefore(mStart);
        const mEnd = findAncestorMathNode(r.endContainer, sheetEl);
        if (mEnd) r.setEndAfter(mEnd);
        const frag = r.cloneContents();
        const hasMath = Boolean(mStart || mEnd || frag.querySelector('[data-math-src]'));
        const hasUi = Boolean(frag.querySelector(COPY_UI_STRIP_SEL));
        if (!hasMath && !hasUi) return;
        Array.from(frag.querySelectorAll(COPY_UI_STRIP_SEL)).forEach((n) => {
          if (n.parentNode) n.parentNode.removeChild(n);
        });
        for (const mEl of Array.from(frag.querySelectorAll('[data-math-src]'))) {
          if (!mEl.parentNode) continue;
          const src = mEl.getAttribute('data-math-src') || '';
          const item = extractDocxMathItemFromNode(mEl);
          if (item) docxItems.push(item);
          mEl.parentNode.replaceChild(document.createTextNode(src), mEl);
        }
        outText = serializeCopyNode(frag).replace(/\n{3,}/g, '\n\n');
      }

      e.preventDefault();
      e.clipboardData.setData('text/plain', outText);
      if (docKind === 'docx' && docxItems.length > 0) {
        const payload = { plainText: outText, docPath: filePath, items: docxItems };
        try { e.clipboardData.setData('application/x-paperpane-docx-math', JSON.stringify(payload)); } catch {}
        lastCopiedDocxMath = payload;
      } else {
        lastCopiedDocxMath = null;
      }
    });

    function isNoopBlockMove(fromIdx, targetIdx, position) {
      return fromIdx === targetIdx
        || (position === 'before' && fromIdx === targetIdx - 1)
        || (position === 'after' && fromIdx === targetIdx + 1);
    }

    function cleanupDrag() {
      const d = dragState;
      if (!d) return;
      dragState = null;
      if (d.scrollTimer) clearInterval(d.scrollTimer);
      if (d.onMove) window.removeEventListener('pointermove', d.onMove, true);
      if (d.onUp) window.removeEventListener('pointerup', d.onUp, true);
      if (d.onCancel) window.removeEventListener('pointercancel', d.onCancel, true);
      if (d.onKeyDown) window.removeEventListener('keydown', d.onKeyDown, true);
      if (d.onBlur) window.removeEventListener('blur', d.onBlur);
      if (d.srcEl) d.srcEl.classList.remove('is-dragging-block');
      if (d.mergeTargetEl) d.mergeTargetEl.classList.remove('is-merge-drop-target');
      sheetEl.classList.remove('is-block-reordering');
      if (d.ghostEl && d.ghostEl.parentNode) d.ghostEl.parentNode.removeChild(d.ghostEl);
      if (d.indicatorEl && d.indicatorEl.parentNode) d.indicatorEl.parentNode.removeChild(d.indicatorEl);
      if (d.handleEl && d.pointerId !== undefined) {
        try {
          if (typeof d.handleEl.releasePointerCapture === 'function') {
            d.handleEl.releasePointerCapture(d.pointerId);
          }
        } catch {}
      }
    }

    function findBlockDropTarget(clientY, fromIdx) {
      const nodes = sheetEl.querySelectorAll('.paper-block[data-idx]');
      let best = null;
      let bestDist = Infinity;
      let bestMidDist = Infinity;
      const srcMergeable = Number.isInteger(fromIdx) && isMergeableParagraphBlock(blocks[fromIdx]);
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (el.getAttribute('data-visual-only') === '1') continue;
        const idx = Number(el.dataset.idx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length) continue;
        const blk = blocks[idx];
        if (!blk || (docKind === 'tex' && blk.type === 'texmeta')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0 || rect.width <= 0) continue;
        const dist = clientY < rect.top ? (rect.top - clientY) : (clientY > rect.bottom ? (clientY - rect.bottom) : 0);
        const mid = rect.top + rect.height / 2;
        const midDist = Math.abs(clientY - mid);
        if (dist < bestDist || (dist === bestDist && midDist < bestMidDist)) {
          bestDist = dist;
          bestMidDist = midDist;
          const rel = (clientY - rect.top) / Math.max(1, rect.height);
          const insideY = clientY >= rect.top && clientY <= rect.bottom;
          const canMerge = insideY && srcMergeable && idx !== fromIdx && isMergeableParagraphBlock(blk);
          if (canMerge && rel >= 0.28 && rel <= 0.72) {
            best = {
              targetIdx: idx, rect, targetEl: el,
              position: 'merge', placement: fromIdx > idx ? 'append' : 'prepend',
            };
          } else {
            best = { targetIdx: idx, rect, targetEl: el, position: rel < 0.5 ? 'before' : 'after', placement: '' };
          }
        }
      }
      return best;
    }

    function performBlockMove(fromIdx, targetIdx, position, placement = '') {
      const srcBlk = blocks[fromIdx];
      const tgtBlk = blocks[targetIdx];
      if (!srcBlk || !tgtBlk) return;
      if (position === 'merge') {
        if (fromIdx === targetIdx || !isMergeableParagraphBlock(srcBlk) || !isMergeableParagraphBlock(tgtBlk)) return;
        const effPlacement = placement === 'prepend' ? 'prepend' : 'append';
        if (docKind === 'docx') {
          if (onDocxPatch && Number.isInteger(srcBlk.bodyIndex) && Number.isInteger(tgtBlk.bodyIndex)) {
            onDocxPatch({
              op: 'merge_paragraphs',
              dragMerge: true,
              placement: effPlacement,
              bodyIndex: tgtBlk.bodyIndex,
              mergeBodyIndex: srcBlk.bodyIndex,
              origRaw: tgtBlk.raw ?? '',
              origType: tgtBlk.type || '',
              mergeOrigRaw: srcBlk.raw ?? '',
            });
          }
          return;
        }
        const next = mergeArbitraryParagraphsText(fullText, blocks, targetIdx, fromIdx, effPlacement, { isTex: isTexPath(filePath) });
        if (next !== fullText) {
          syncMergedBlockTags(targetIdx, fromIdx, next);
          applyNewText(next, { saveNow: false });
        }
        return;
      }
      if (isNoopBlockMove(fromIdx, targetIdx, position) || !isMovableBlock(srcBlk)) return;
      if (docKind === 'docx') {
        if (onDocxPatch && Number.isInteger(srcBlk.bodyIndex) && Number.isInteger(tgtBlk.bodyIndex)) {
          onDocxPatch({
            op: 'move_block',
            bodyIndex: srcBlk.bodyIndex,
            targetBodyIndex: tgtBlk.bodyIndex,
            position,
            origRaw: srcBlk.raw ?? '',
            origType: srcBlk.type || '',
          });
        }
        return;
      }
      const next = moveBlockText(fullText, blocks, fromIdx, targetIdx, position);
      if (next !== fullText) applyNewText(next, { saveNow: false });
    }

    function updateDragTargetAndVisuals(d, clientX, clientY) {
      d.lastClientX = clientX;
      d.lastClientY = clientY;
      if (d.ghostEl) {
        const gx = Math.min(Math.max(8, clientX + 14), Math.max(8, window.innerWidth - 300));
        const gy = Math.min(Math.max(8, clientY + 10), Math.max(8, window.innerHeight - 36));
        d.ghostEl.style.left = `${Math.round(gx)}px`;
        d.ghostEl.style.top = `${Math.round(gy)}px`;
      }
      const hit = findBlockDropTarget(clientY, d.fromIdx);
      if (hit && hit.position === 'merge') {
        d.targetIdx = hit.targetIdx;
        d.position = 'merge';
        d.placement = hit.placement;
        if (d.mergeTargetEl !== hit.targetEl) {
          if (d.mergeTargetEl) d.mergeTargetEl.classList.remove('is-merge-drop-target');
          d.mergeTargetEl = hit.targetEl || null;
          if (d.mergeTargetEl) d.mergeTargetEl.classList.add('is-merge-drop-target');
        }
        if (d.indicatorEl) d.indicatorEl.style.display = 'none';
        if (d.ghostEl) {
          d.ghostEl.classList.add('is-merge-mode');
          d.ghostEl.textContent = `${hit.placement === 'append' ? '⊕ 松手合并到该段末尾 · ' : '⊕ 松手合并到该段开头 · '}${d.snippet}`;
        }
        return;
      }
      if (d.mergeTargetEl) {
        d.mergeTargetEl.classList.remove('is-merge-drop-target');
        d.mergeTargetEl = null;
      }
      d.placement = '';
      if (d.ghostEl) {
        d.ghostEl.classList.remove('is-merge-mode');
        d.ghostEl.textContent = d.baseGhostText;
      }
      if (!hit || isNoopBlockMove(d.fromIdx, hit.targetIdx, hit.position)) {
        d.targetIdx = -1;
        d.position = '';
        if (d.indicatorEl) d.indicatorEl.style.display = 'none';
        return;
      }
      d.targetIdx = hit.targetIdx;
      d.position = hit.position;
      if (d.indicatorEl) {
        d.indicatorEl.style.display = '';
        d.indicatorEl.style.left = `${Math.round(hit.rect.left)}px`;
        d.indicatorEl.style.width = `${Math.max(24, Math.round(hit.rect.width))}px`;
        const indTop = hit.position === 'before' ? (hit.rect.top - 2) : (hit.rect.bottom + 1);
        d.indicatorEl.style.top = `${Math.round(indTop)}px`;
      }
    }

    sheetEl.addEventListener('pointerdown', (e) => {
      const targetEl = toTargetEl(e.target);
      const handle = targetEl && targetEl.closest ? targetEl.closest('.blk-drag-handle') : null;
      if (!handle || e.button !== 0 || activeIdx >= 0 || blocks.length < 2) return;
      const blkEl = handle.closest('.paper-block[data-idx]');
      if (!blkEl) return;
      const fromIdx = Number(blkEl.dataset.idx);
      const srcBlk = blocks[fromIdx];
      if (!Number.isInteger(fromIdx) || !isMovableBlock(srcBlk)) return;
      e.preventDefault();
      e.stopPropagation();
      cleanupDrag();
      clearPendingAnchorLock();
      try { if (typeof handle.setPointerCapture === 'function') handle.setPointerCapture(e.pointerId); } catch {}
      const snippet = makeBlockSnippet(srcBlk.raw, 28);
      const d = {
        fromIdx, srcBlk, srcEl: blkEl, handleEl: handle,
        pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
        lastClientX: e.clientX, lastClientY: e.clientY,
        active: false, targetIdx: -1, position: '', placement: '',
        snippet, baseGhostText: `${TYPE_LABELS[srcBlk.type] || '段落'} · ${snippet}`,
        mergeTargetEl: null, ghostEl: null, indicatorEl: null, scrollTimer: null,
        onMove: null, onUp: null, onCancel: null, onKeyDown: null, onBlur: null,
      };
      const activateDrag = () => {
        d.active = true;
        d.srcEl.classList.add('is-dragging-block');
        sheetEl.classList.add('is-block-reordering');
        const ghost = document.createElement('div');
        ghost.className = 'pp-drag-ghost';
        ghost.setAttribute('data-drag-ui', '1');
        ghost.textContent = d.baseGhostText;
        document.body.appendChild(ghost);
        d.ghostEl = ghost;
        const ind = document.createElement('div');
        ind.className = 'pp-drop-indicator';
        ind.setAttribute('data-drag-ui', '1');
        ind.style.display = 'none';
        document.body.appendChild(ind);
        d.indicatorEl = ind;
        d.scrollTimer = setInterval(() => {
          if (!dragState || !dragState.active || !container) return;
          const cr = container.getBoundingClientRect();
          let step = 0;
          if (dragState.lastClientY < cr.top + 48) step = -Math.max(3, Math.round(((cr.top + 48 - dragState.lastClientY) / 48) * 16));
          else if (dragState.lastClientY > cr.bottom - 48) step = Math.max(3, Math.round(((dragState.lastClientY - (cr.bottom - 48)) / 48) * 16));
          if (!step) return;
          const prevTop = container.scrollTop;
          container.scrollTop = Math.max(0, Math.min(Math.max(0, container.scrollHeight - container.clientHeight), prevTop + step));
          if (container.scrollTop !== prevTop) updateDragTargetAndVisuals(dragState, dragState.lastClientX, dragState.lastClientY);
        }, 16);
      };
      d.onMove = (ev) => {
        if (dragState !== d || (ev.pointerId !== undefined && d.pointerId !== undefined && ev.pointerId !== d.pointerId)) return;
        if (!d.active) {
          if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < 4) return;
          activateDrag();
        }
        ev.preventDefault();
        updateDragTargetAndVisuals(d, ev.clientX, ev.clientY);
      };
      d.onUp = (ev) => {
        if (dragState !== d || (ev.pointerId !== undefined && d.pointerId !== undefined && ev.pointerId !== d.pointerId)) return;
        const ok = d.active && d.targetIdx >= 0 && (d.position === 'before' || d.position === 'after' || d.position === 'merge');
        const { fromIdx: f, targetIdx: t, position: p, placement: pl } = d;
        cleanupDrag();
        if (ok) performBlockMove(f, t, p, pl);
      };
      d.onCancel = () => { if (dragState === d) cleanupDrag(); };
      d.onKeyDown = (ev) => {
        if (dragState === d && ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cleanupDrag(); }
      };
      d.onBlur = () => { if (dragState === d) cleanupDrag(); };
      dragState = d;
      window.addEventListener('pointermove', d.onMove, true);
      window.addEventListener('pointerup', d.onUp, true);
      window.addEventListener('pointercancel', d.onCancel, true);
      window.addEventListener('keydown', d.onKeyDown, true);
      window.addEventListener('blur', d.onBlur);
    });

    let mdStartedInEditing = false;
    container.addEventListener('mousedown', (e) => {
      const targetEl = toTargetEl(e.target);
      mdStartedInEditing = Boolean(activeIdx >= 0 && targetEl && targetEl.closest && targetEl.closest('.paper-block.editing'));
    });
    container.addEventListener('click', (e) => {
      if (activeIdx < 0) return;
      if (mdStartedInEditing) { mdStartedInEditing = false; return; }
      const targetEl = toTargetEl(e.target);
      if (targetEl && targetEl.closest && (targetEl.closest('.paper-block.editing') || targetEl.closest(INTERACTIVE_BLOCK_UI_SEL))) return;
      const sel = window.getSelection ? window.getSelection().toString() : '';
      if (sel) return;
      commitActive(false);
    });

    return {
      syncFromSource(nextText, { nextPath, preset, highlightChanges = false } = {}) {
        const switched = Boolean((nextPath && nextPath !== filePath) || docKind === 'docx');
        if (switched) {
          clearImgCache();
          clearPendingAnchorLock();
          if (nextPath) filePath = nextPath;
          undoStack.length = 0;
          figureTagsByRel = {};
          blockTagsByAnchor = {};
          proposals = [];
          currentBookmark = null;
          bookmarkNoteOpen = false;
        }
        docKind = isTexPath(filePath) ? 'tex' : 'md';
        docxModel = null;
        if (preset) { currentPreset = preset; applyPresetStyle(sheetEl, preset); }
        const normalizedNext = String(nextText || '');
        if (!switched && !highlightChanges && activeIdx < 0 && normalizedNext === fullText && blocks.length > 0) {
          return;
        }
        if (highlightChanges) undoStack.length = 0;
        openTagIdx = -1;
        openBlockTagIdx = -1;
        softUnlockIdx = -1;
        const prevRaws = highlightChanges ? blocks.map((b) => b.raw) : null;
        fullText = normalizedNext;
        clearActiveEditorState();
        const nextBlocks = parseDocBlocks(fullText, isTexPath(filePath)).blocks;
        let changed = null;
        if (prevRaws) {
          changed = new Set();
          nextBlocks.forEach((b, i) => { if (prevRaws[i] !== b.raw) changed.add(i); });
        }
        renderAll(changed, { preserveAnchor: !switched });
      },
      syncFromDocx(nextDocx, { nextPath, preset, highlightChanges = false, reopenBodyIndex = -1 } = {}) {
        const switched = Boolean((nextPath && nextPath !== filePath) || docKind !== 'docx');
        if (switched) {
          clearImgCache();
          clearPendingAnchorLock();
          if (nextPath) filePath = nextPath;
          undoStack.length = 0;
          figureTagsByRel = {};
          blockTagsByAnchor = {};
          proposals = [];
          currentBookmark = null;
          bookmarkNoteOpen = false;
        }
        docKind = 'docx';
        if (preset) { currentPreset = preset; applyPresetStyle(sheetEl, preset); }
        const prevRaws = highlightChanges ? blocks.map((b) => b.raw) : null;
        docxModel = nextDocx || { blocks: [], plainText: '', headerText: '' };
        fullText = String(docxModel.plainText || '');
        openTagIdx = -1;
        openBlockTagIdx = -1;
        softUnlockIdx = -1;
        clearActiveEditorState();
        let changed = null;
        if (prevRaws && Array.isArray(docxModel.blocks)) {
          changed = new Set();
          docxModel.blocks.forEach((b, i) => { if (prevRaws[i] !== b.raw) changed.add(i); });
        }
        renderAll(changed, { preserveAnchor: !switched });
        if (reopenBodyIndex >= 0) {
          const targetIdx = blocks.findIndex((b) => b.bodyIndex === reopenBodyIndex);
          if (targetIdx >= 0) openBlockEditor(targetIdx);
        }
      },
      isDocxMode() { return docKind === 'docx'; },
      clear() {
        cleanupDrag();
        clearImgCache();
        clearPropBlobs();
        clearPendingAnchorLock();
        fullText = '';
        filePath = '';
        docKind = 'md';
        docxModel = null;
        blocks = [];
        blockAnchors = [];
        eqNums = [];
        clearActiveEditorState();
        openTagIdx = -1;
        openBlockTagIdx = -1;
        softUnlockIdx = -1;
        figureTagsByRel = {};
        blockTagsByAnchor = {};
        proposals = [];
        currentBookmark = null;
        bookmarkNoteOpen = false;
        pendingFigItems = [];
        pendingBlockItems = [];
        undoStack.length = 0;
        sheetEl.innerHTML = '';
        if (headerEl) headerEl.textContent = '';
        if (pageBadgeEl) pageBadgeEl.classList.add('hidden');
      },
      applyPreset(preset) { currentPreset = preset; applyPresetStyle(sheetEl, preset); schedulePaginate(40); },
      setFigureTags(byRel) { figureTagsByRel = byRel || {}; refreshAllFigureTags(); if (activeIdx < 0) schedulePaginate(40); },
      setBlockTags(byAnchor) { blockTagsByAnchor = byAnchor || {}; refreshAllBlockTags(); if (activeIdx < 0) schedulePaginate(40); },
      setProposals(items) { proposals = Array.isArray(items) ? items : []; refreshAllProposals(); if (activeIdx < 0) schedulePaginate(40); },
      setBookmark(bm) {
        currentBookmark = (bm && typeof bm === 'object') ? bm : null;
        bookmarkNoteOpen = false;
        refreshBookmarkUi();
        if (activeIdx < 0) schedulePaginate(40);
      },
      scrollToBookmark,
      scrollToProposal,
      scrollToTag,
      scrollToBlockIndex(idx) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length) return false;
        const el = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
        if (!el) return false;
        pulseJumpHighlight(el);
        return true;
      },
      getBlocksSnapshot() {
        return blocks.map((b, idx) => ({
          idx,
          type: (b && b.type) || 'paragraph',
          level: (b && b.level) || 0,
          raw: (b && b.raw) || '',
          tag: (b && b.tag) || '',
          anchor: blockAnchors[idx] || '',
          bodyIndex: (b && Number.isInteger(b.bodyIndex)) ? b.bodyIndex : -1,
          startLine: (b && Number.isInteger(b.startLine)) ? (b.startLine + 1) : 0,
          endLine: (b && Number.isInteger(b.endLine)) ? (b.endLine + 1) : 0,
        }));
      },
      closeTagEditors() {
        const hadSoft = softUnlockIdx >= 0;
        if (hadSoft) clearSoftUnlockBar();
        const hadBmNote = bookmarkNoteOpen;
        if (hadBmNote) { bookmarkNoteOpen = false; refreshBookmarkUi(); }
        if (openTagIdx < 0 && openBlockTagIdx < 0) {
          if (hadSoft || hadBmNote) schedulePaginate(40);
          return hadSoft || hadBmNote;
        }
        openTagIdx = -1;
        openBlockTagIdx = -1;
        refreshAllFigureTags();
        refreshAllBlockTags();
        schedulePaginate(40);
        return true;
      },
      refreshImages() { clearImgCache(); hydrateImages(sheetEl, true); },
      getEditingBlockMeta() {
        if (activeIdx < 0 || !activeTa || !blocks[activeIdx]) return null;
        return { idx: activeIdx, baseRaw: blocks[activeIdx].raw, liveRaw: activeTa.value };
      },
      getBlockContextAt(nodeOrIdx) {
        if (Number.isInteger(nodeOrIdx)) return buildBlockContextMeta(nodeOrIdx);
        if (!nodeOrIdx || typeof nodeOrIdx !== 'object') return null;
        const el = nodeOrIdx.nodeType === 1 ? nodeOrIdx : nodeOrIdx.parentElement;
        const blkEl = (el && typeof el.closest === 'function') ? el.closest('.paper-block') : null;
        if (!blkEl || (sheetEl && !sheetEl.contains(blkEl))) return null;
        const rawIdx = blkEl.dataset ? blkEl.dataset.idx : '';
        if (rawIdx === undefined || rawIdx === null || rawIdx === '') return null;
        return buildBlockContextMeta(Number(rawIdx));
      },
      getEditingBlockContext() {
        if (activeIdx < 0 || !blocks[activeIdx]) return null;
        const meta = buildBlockContextMeta(activeIdx);
        if (!meta) return null;
        return {
          ...meta,
          draftText: String((activeTa && activeTa.value) || '').slice(0, 8000),
        };
      },
      getViewportBlockContext,
      getActiveEditSnapshot,
      reopenBlockWithDraft,
      getViewportAnchor: captureViewportAnchor,
      restoreViewportAnchor,
      clearPendingAnchorLock,
      getPageCount() { return totalPages; },
      isA4PagedMode() { return a4PagedMode; },
      setA4PagedMode,
      getLiveContent,
      isEditing() { return activeIdx >= 0; },
      commitActive,
      async flushActiveCommit() {
        commitActive(false);
        let guard = 0;
        while (pendingCommitPromise && guard < 8) {
          guard++;
          const p = pendingCommitPromise;
          try { await p; } catch {}
        }
      },
      undo() {
        if (activeIdx >= 0 || !undoStack.length) return false;
        const prev = undoStack.pop();
        fullText = prev;
        openTagIdx = -1;
        openBlockTagIdx = -1;
        softUnlockIdx = -1;
        renderAll();
        if (onTextChange) onTextChange(fullText, { immediateSave: true });
        return true;
      },
      getBlockCount() { return blocks.length; },
    };
  }

  window.PaperEditor = {
    createPaperEditor, parseBlocks, spliceBlockText, moveBlockText, mergeArbitraryParagraphsText, renderRichSnippetHtml,
  };
})();
