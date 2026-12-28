(function () {
  'use strict';

  const RAW_HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*\b[^>]*>/;
  const DOCX_TAG_TOKEN_RE = /<(\/?)(b|i|sup|sub)>/gi;
  const DOCX_PH_RE = /⟦(?:公式|粘贴公式)\d+⟧/y;
  const TEX_HEADING_RE = /^(\\(chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{)([\s\S]*?)(\})\s*$/;
  const TEX_HEADING_LEVELS = { chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 4 };

  function isEscapedAt(s, idx) {
    let bs = 0;
    for (let k = idx - 1; k >= 0 && s[k] === '\\'; k--) bs++;
    return (bs % 2) === 1;
  }

  function hasUnescapedTexComment(s) {
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '%' && !isEscapedAt(str, i)) return true;
    }
    return false;
  }

  function hasUnescapedDisplayMath(s) {
    const str = String(s || '');
    for (let i = 0; i < str.length - 1; i++) {
      if (str[i] === '$' && str[i + 1] === '$' && !isEscapedAt(str, i)) return true;
      if (str[i] === '\\' && str[i + 1] === '[' && !isEscapedAt(str, i)) return true;
    }
    return false;
  }

  function findClosingBrace(s, openIdx) {
    if (s[openIdx] !== '{') return -1;
    let depth = 0;
    for (let i = openIdx; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) { i++; continue; }
      if (s[i] === '{') depth++;
      else if (s[i] === '}') {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  function findClosingBracket(s, openIdx) {
    if (s[openIdx] !== '[') return -1;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = openIdx; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) { i++; continue; }
      if (s[i] === '{') cDepth++;
      else if (s[i] === '}' && cDepth > 0) cDepth--;
      else if (cDepth === 0) {
        if (s[i] === '[') bDepth++;
        else if (s[i] === ']') {
          bDepth--;
          if (bDepth === 0) return i;
        }
      }
    }
    return -1;
  }

  function hasBalancedBraces(s) {
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) { i++; continue; }
      if (s[i] === '{') depth++;
      else if (s[i] === '}') {
        depth--;
        if (depth < 0) return false;
      }
    }
    return depth === 0;
  }

  function hasBalancedDocxTags(s) {
    const stack = [];
    DOCX_TAG_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = DOCX_TAG_TOKEN_RE.exec(s)) !== null) {
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      if (!closing) {
        stack.push(tag);
      } else {
        if (!stack.length || stack[stack.length - 1] !== tag) return false;
        stack.pop();
      }
    }
    return stack.length === 0;
  }

  function stripDocxInlineLatexForHtmlCheck(s) {
    const str = String(s || '');
    let out = '';
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '\\' && str[i + 1] === '$' && !isEscapedAt(str, i)) { out += '  '; i++; continue; }
      if (str[i] === '\\' && str[i + 1] === '(' && !isEscapedAt(str, i)) {
        const pe = findClosingDocxParenMath(str, i);
        if (pe > i + 2) { out += ' '; i = pe + 1; continue; }
      }
      if (str[i] === '$' && str[i + 1] !== '$' && !isEscapedAt(str, i)) {
        const de = findClosingDocxInlineDollar(str, i);
        if (de > i + 1) { out += ' '; i = de; continue; }
      }
      out += str[i];
    }
    return out;
  }

  function hasUnrecognizedHtmlInDocx(s, allowInlineLatex = false) {
    const base = allowInlineLatex ? stripDocxInlineLatexForHtmlCheck(s) : String(s || '');
    const stripped = base.replace(/<\/?(?:b|i|sup|sub)>/gi, '');
    return RAW_HTML_TAG_RE.test(stripped);
  }

  function analyzeBlockForWysiwyg(block, { isDocx = false, isTex = false, allowInlineLatexInDocx = false } = {}) {
    if (!block || !['paragraph', 'heading', 'caption'].includes(block.type)) return null;
    const raw = String(block.raw ?? '').replace(/\r\n/g, '\n');
    if (isDocx) {
      if (allowInlineLatexInDocx && hasUnescapedDisplayMath(raw)) return null;
      if (!hasBalancedDocxTags(raw) || hasUnrecognizedHtmlInDocx(raw, allowInlineLatexInDocx)) return null;
      return { kind: 'docx', blockType: block.type, level: block.level || 0, prefix: '', suffix: '', body: raw };
    }
    if (isTex) {
      if (hasUnescapedTexComment(raw) || hasUnescapedDisplayMath(raw) || /\\begin\{/.test(raw) || !hasBalancedBraces(raw)) return null;
      if (block.type === 'heading') {
        const hm = raw.match(TEX_HEADING_RE);
        if (!hm) return null;
        const closeIdx = findClosingBrace(raw, hm[1].length - 1);
        if (closeIdx !== raw.trimEnd().length - 1) return null;
        const body = raw.slice(hm[1].length, closeIdx);
        if (body.includes('\n')) return null;
        const level = TEX_HEADING_LEVELS[hm[2]] || block.level || 2;
        return { kind: 'tex', blockType: 'heading', level, prefix: hm[1], suffix: raw.slice(closeIdx), body };
      }
      if (/\\(?:caption|title|author)\b/.test(raw)) return null;
      return { kind: 'tex', blockType: block.type, level: 0, prefix: '', suffix: '', body: raw };
    }
    // Markdown
    if (RAW_HTML_TAG_RE.test(raw) || hasUnescapedDisplayMath(raw)) return null;
    if (block.type === 'heading') {
      const hm = raw.match(/^(#{1,6}\s+)([^\n]*)$/);
      if (!hm) return null;
      return { kind: 'md', blockType: 'heading', level: Math.min(4, hm[1].trim().length), prefix: hm[1], suffix: '', body: hm[2] };
    }
    return { kind: 'md', blockType: block.type, level: 0, prefix: '', suffix: '', body: raw };
  }

  function findClosingDollar(s, openIdx) {
    if (s[openIdx] !== '$' || s[openIdx + 1] === '$') return -1;
    let j = openIdx + 1;
    while (j < s.length && s[j] !== '\n') {
      if (s[j] === '\\' && j + 1 < s.length && s[j + 1] !== '\n') { j += 2; continue; }
      if (s[j] === '$') return j > openIdx + 1 ? j : -1;
      j++;
    }
    return -1;
  }

  function findClosingBackticks(s, openIdx) {
    if (s[openIdx] !== '`') return null;
    let tickLen = 0;
    while (openIdx + tickLen < s.length && s[openIdx + tickLen] === '`') tickLen++;
    const contentStart = openIdx + tickLen;
    let j = contentStart;
    while (j < s.length) {
      if (s[j] === '\n') return null;
      if (s[j] === '`') {
        let run = 0;
        while (j + run < s.length && s[j + run] === '`') run++;
        if (run === tickLen) {
          let content = s.slice(contentStart, j);
          let padded = false;
          if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content)) {
            content = content.slice(1, -1);
            padded = true;
          }
          return { tickLen, closeStart: j, closeEnd: j + run - 1, content, padded };
        }
        j += run;
        continue;
      }
      j++;
    }
    return null;
  }

  function findClosingMdDelim(s, start, delim) {
    const dLen = delim.length;
    for (let i = start; i <= s.length - dLen; i++) {
      if (s[i] === '\n') return -1;
      if (s[i] === '\\' && s[i + 1] === '(') {
        const pe = s.indexOf('\\)', i + 2);
        if (pe > i + 2 && !s.slice(i + 2, pe).includes('\n')) { i = pe + 1; continue; }
      }
      if (s[i] === '\\' && i + 1 < s.length) { i++; continue; }
      if (s[i] === '`') {
        const bt = findClosingBackticks(s, i);
        if (bt) { i = bt.closeEnd; continue; }
        let run = 0;
        while (i + run < s.length && s[i + run] === '`') run++;
        i += run - 1;
        continue;
      }
      if (s[i] === '$' && s[i + 1] !== '$') {
        const de = findClosingDollar(s, i);
        if (de > i + 1) { i = de; continue; }
      }
      if (s[i] === '[') {
        const lm = s.slice(i).match(/^\[([^\]\n]+)\]\(([^)\n]+)\)/);
        if (lm) { i += lm[0].length - 1; continue; }
      }
      if (delim === '***') {
        if (s.slice(i, i + 3) === '***') {
          if (i > start && s[i - 1] !== '*' && s[i + 3] !== '*' && !/\s/.test(s[i - 1])) return i;
        }
      } else if (delim === '**') {
        if (s.slice(i, i + 3) === '***') {
          if (i > start && s[i - 1] !== '*' && s[i + 3] !== '*' && !/\s/.test(s[i - 1])) return i + 1;
          let run = 0;
          while (i + run < s.length && s[i + run] === '*') run++;
          i += run - 1;
          continue;
        }
        if (s.slice(i, i + 2) === '**') {
          if (i > start && s[i - 1] !== '*' && s[i + 2] !== '*' && !/\s/.test(s[i - 1])) return i;
        }
      } else if (delim === '*') {
        if (s.slice(i, i + 3) === '***') {
          if (i > start && s[i - 1] !== '*' && s[i + 3] !== '*' && !/\s/.test(s[i - 1])) return i + 2;
          let run = 0;
          while (i + run < s.length && s[i + run] === '*') run++;
          i += run - 1;
          continue;
        }
        if (s[i] === '*') {
          if (i > start && s[i - 1] !== '*' && s[i + 1] !== '*' && !/\s/.test(s[i - 1])) return i;
        }
      }
    }
    return -1;
  }

  function makeMathChip(tex, delim, ctx) {
    const sp = document.createElement('span');
    sp.className = 'wys-chip wys-math-chip';
    sp.contentEditable = 'false';
    sp.dataset.wysKind = 'math';
    sp.dataset.wysDelim = delim || '$';
    sp.dataset.wysTex = String(tex || '');
    sp.title = '点击编辑行内公式';
    sp.innerHTML = ctx.renderInlineMathHtml(tex);
    return sp;
  }

  function lookupDocxMathInfo(token, ctx) {
    let base = { mathml: '', latex: '', ommlXml: '', bodyIndex: -1, placeholder: token };
    const ims = Array.isArray(ctx.inlineMaths) ? ctx.inlineMaths : [];
    for (let i = 0; i < ims.length; i++) {
      const im = ims[i];
      if (!im) continue;
      const ph = im.placeholder || im.token || `⟦公式${im.idx || (i + 1)}⟧`;
      if (ph === token) {
        base = {
          mathml: ctx.sanitizeDocxMathHtml(im.mathml || ''),
          latex: String(im.latex || ''),
          ommlXml: String(im.ommlXml || ''),
          bodyIndex: ctx.bodyIndex,
          placeholder: ph,
        };
        break;
      }
    }
    const hasOwn = Object.prototype.hasOwnProperty;
    const hasExtraMml = Boolean(ctx.extraMathmls && hasOwn.call(ctx.extraMathmls, token) && typeof ctx.extraMathmls[token] === 'string');
    const hasExtraOmml = Boolean(ctx.extraOmmls && hasOwn.call(ctx.extraOmmls, token) && typeof ctx.extraOmmls[token] === 'string');
    const hasExtraLatex = Boolean(ctx.extraLatexs && hasOwn.call(ctx.extraLatexs, token) && typeof ctx.extraLatexs[token] === 'string');
    if (hasExtraMml || hasExtraOmml || hasExtraLatex) {
      return {
        mathml: hasExtraMml ? ctx.sanitizeDocxMathHtml(ctx.extraMathmls[token]) : base.mathml,
        latex: hasExtraLatex ? ctx.extraLatexs[token] : base.latex,
        ommlXml: hasExtraOmml ? ctx.extraOmmls[token] : base.ommlXml,
        bodyIndex: hasExtraOmml ? -1 : base.bodyIndex,
        placeholder: base.placeholder || token,
      };
    }
    return base;
  }

  function makeDocxMathChip(token, ctx) {
    const info = lookupDocxMathInfo(token, ctx);
    const sp = document.createElement('span');
    sp.className = 'wys-chip wys-docx-math-chip';
    sp.contentEditable = 'false';
    sp.dataset.wysKind = 'docx-math';
    sp.dataset.wysToken = token;
    if (info.latex) sp.dataset.wysLatex = info.latex;
    sp.title = `Word 原生公式 ${token}（点击在框内直接编辑或复制）`;
    if (info.mathml) sp.innerHTML = info.mathml;
    else if (info.latex) sp.innerHTML = ctx.renderInlineMathHtml(info.latex);
    else sp.textContent = token;
    return sp;
  }

  function makeRawChip(raw, label, cls, title) {
    const sp = document.createElement('span');
    sp.className = `wys-chip ${cls || 'wys-raw-chip'}`;
    sp.contentEditable = 'false';
    sp.dataset.wysKind = 'raw';
    sp.dataset.wysRaw = raw;
    if (title) sp.title = title;
    sp.textContent = label;
    return sp;
  }

  function findClosingDocxInlineDollar(s, openIdx) {
    const fn = window.PaperBlocks && typeof window.PaperBlocks.findClosingInlineDollar === 'function'
      ? window.PaperBlocks.findClosingInlineDollar
      : findClosingDollar;
    const end = fn(s, openIdx);
    if (end <= openIdx + 1) return -1;
    const inner = s.slice(openIdx + 1, end);
    if (/⟦(?:公式|粘贴公式)\d+⟧/.test(inner) || /<\/?(?:b|i|sup|sub)>/i.test(inner)) return -1;
    return end;
  }

  function findClosingDocxParenMath(s, openIdx) {
    if (s[openIdx] !== '\\' || s[openIdx + 1] !== '(') return -1;
    for (let j = openIdx + 2; j < s.length - 1; j++) {
      if (s[j] === '\n') return -1;
      if (s[j] === '\\' && s[j + 1] === ')' && !isEscapedAt(s, j)) {
        const inner = s.slice(openIdx + 2, j);
        if (!inner.trim() || /⟦(?:公式|粘贴公式)\d+⟧/.test(inner) || /<\/?(?:b|i|sup|sub)>/i.test(inner)) return -1;
        return j;
      }
    }
    return -1;
  }

  function appendDocxNodes(parent, text, ctx) {
    const s = String(text || '');
    const stack = [parent];
    let i = 0;
    const pushText = (t) => { if (t) stack[stack.length - 1].appendChild(document.createTextNode(t)); };
    let buf = '';
    while (i < s.length) {
      if (s[i] === '\n') {
        pushText(buf); buf = '';
        const br = document.createElement('br');
        br.dataset.wysNl = '1';
        stack[stack.length - 1].appendChild(br);
        i++;
        continue;
      }
      if (s[i] === '⟦') {
        DOCX_PH_RE.lastIndex = i;
        const pm = DOCX_PH_RE.exec(s);
        if (pm) {
          pushText(buf); buf = '';
          stack[stack.length - 1].appendChild(makeDocxMathChip(pm[0], ctx));
          i += pm[0].length;
          continue;
        }
      }
      if (ctx.allowInlineLatexInDocx) {
        if (s[i] === '\\' && s[i + 1] === '$' && !isEscapedAt(s, i)) {
          buf += '\\$';
          i += 2;
          continue;
        }
        if (s[i] === '\\' && s[i + 1] === '(' && !isEscapedAt(s, i)) {
          const pe = findClosingDocxParenMath(s, i);
          if (pe > i + 2) {
            pushText(buf); buf = '';
            stack[stack.length - 1].appendChild(makeMathChip(s.slice(i + 2, pe), '\\(', ctx));
            i = pe + 2;
            continue;
          }
        }
        if (s[i] === '$' && s[i + 1] !== '$' && !isEscapedAt(s, i)) {
          const de = findClosingDocxInlineDollar(s, i);
          if (de > i + 1) {
            pushText(buf); buf = '';
            stack[stack.length - 1].appendChild(makeMathChip(s.slice(i + 1, de), '$', ctx));
            i = de + 1;
            continue;
          }
        }
      }
      if (s[i] === '<') {
        const tm = s.slice(i).match(/^<(\/?)(b|i|sup|sub)>/i);
        if (tm) {
          pushText(buf); buf = '';
          const closing = tm[1] === '/';
          const tag = tm[2].toLowerCase();
          if (!closing) {
            const el = document.createElement(tag);
            stack[stack.length - 1].appendChild(el);
            stack.push(el);
          } else if (stack.length > 1) {
            stack.pop();
          }
          i += tm[0].length;
          continue;
        }
      }
      buf += s[i];
      i++;
    }
    pushText(buf);
  }

  function appendDocxPasteTokens(parent, text, ctx, { collapseNewlines = false } = {}) {
    let s = String(text || '').replace(/\r\n/g, '\n');
    if (collapseNewlines) s = s.replace(/\n+/g, ' ');
    let buf = '';
    const flush = () => { if (buf) { parent.appendChild(document.createTextNode(buf)); buf = ''; } };
    let i = 0;
    while (i < s.length) {
      if (s[i] === '\n') {
        flush();
        const br = document.createElement('br');
        br.dataset.wysNl = '1';
        parent.appendChild(br);
        i++;
        continue;
      }
      if (s[i] === '⟦') {
        DOCX_PH_RE.lastIndex = i;
        const pm = DOCX_PH_RE.exec(s);
        if (pm) {
          flush();
          parent.appendChild(makeDocxMathChip(pm[0], ctx));
          i += pm[0].length;
          continue;
        }
      }
      buf += s[i];
      i++;
    }
    flush();
  }

  function appendMarkdownNodes(parent, text, ctx) {
    const s = String(text || '');
    let buf = '';
    const flush = () => { if (buf) { parent.appendChild(document.createTextNode(buf)); buf = ''; } };
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\n') {
        flush();
        const br = document.createElement('br');
        br.dataset.wysNl = '1';
        parent.appendChild(br);
        continue;
      }
      if (ch === '\\' && i + 1 < s.length && '`$*\\[]()_~'.includes(s[i + 1])) {
        if (s[i + 1] === '(') {
          const pe = s.indexOf('\\)', i + 2);
          if (pe > i + 2 && !s.slice(i + 2, pe).includes('\n')) {
            flush();
            parent.appendChild(makeMathChip(s.slice(i + 2, pe), '\\(', ctx));
            i = pe + 1;
            continue;
          }
        }
        flush();
        parent.appendChild(makeRawChip(s.slice(i, i + 2), s[i + 1], 'wys-esc-chip', `转义字符 ${s.slice(i, i + 2)}`));
        i++;
        continue;
      }
      if (ch === '`') {
        const bt = findClosingBackticks(s, i);
        if (bt) {
          flush();
          const code = document.createElement('code');
          code.className = 'paper-code-inline';
          if (bt.tickLen > 1) code.dataset.wysTicks = String(bt.tickLen);
          if (bt.padded) code.dataset.wysCodePad = '1';
          else if (bt.tickLen > 1) code.dataset.wysCodePad = '0';
          code.textContent = bt.content;
          parent.appendChild(code);
          i = bt.closeEnd;
          continue;
        }
        let run = 0;
        while (i + run < s.length && s[i + run] === '`') run++;
        buf += s.slice(i, i + run);
        i += run - 1;
        continue;
      }
      if (ch === '$' && s[i + 1] !== '$') {
        const de = findClosingDollar(s, i);
        if (de > i + 1) {
          flush();
          parent.appendChild(makeMathChip(s.slice(i + 1, de), '$', ctx));
          i = de;
          continue;
        }
      }
      if (ch === '[') {
        const lm = s.slice(i).match(/^\[([^\]\n]+)\]\(([^)\n]+)\)/);
        if (lm) {
          flush();
          parent.appendChild(makeRawChip(lm[0], lm[1], 'wys-link-chip', `链接：${lm[2]}（切源码可改地址）`));
          i += lm[0].length - 1;
          continue;
        }
      }
      if (ch === '*') {
        let run = 0;
        while (i + run < s.length && s[i + run] === '*') run++;
        const leftFlanking = (i + run < s.length) && !/\s/.test(s[i + run]);
        if (leftFlanking && run <= 3) {
          if (run === 3) {
            const end3 = findClosingMdDelim(s, i + 3, '***');
            if (end3 > i + 3) {
              flush();
              const st = document.createElement('strong');
              const em = document.createElement('em');
              appendMarkdownNodes(em, s.slice(i + 3, end3), ctx);
              st.appendChild(em);
              parent.appendChild(st);
              i = end3 + 2;
              continue;
            }
            const end2 = findClosingMdDelim(s, i + 2, '**');
            if (end2 > i + 2) {
              const inner2 = s.slice(i + 2, end2);
              if (findClosingMdDelim(inner2, 1, '*') > 1) {
                flush();
                const st = document.createElement('strong');
                appendMarkdownNodes(st, inner2, ctx);
                parent.appendChild(st);
                i = end2 + 1;
                continue;
              }
            }
            const end1 = findClosingMdDelim(s, i + 1, '*');
            if (end1 > i + 1) {
              flush();
              const em = document.createElement('em');
              appendMarkdownNodes(em, s.slice(i + 1, end1), ctx);
              parent.appendChild(em);
              i = end1;
              continue;
            }
          } else if (run === 2) {
            const end2 = findClosingMdDelim(s, i + 2, '**');
            if (end2 > i + 2) {
              flush();
              const st = document.createElement('strong');
              appendMarkdownNodes(st, s.slice(i + 2, end2), ctx);
              parent.appendChild(st);
              i = end2 + 1;
              continue;
            }
          } else if (run === 1) {
            const end1 = findClosingMdDelim(s, i + 1, '*');
            if (end1 > i + 1) {
              flush();
              const em = document.createElement('em');
              appendMarkdownNodes(em, s.slice(i + 1, end1), ctx);
              parent.appendChild(em);
              i = end1;
              continue;
            }
          }
        }
        buf += s.slice(i, i + run);
        i += run - 1;
        continue;
      }
      buf += ch;
    }
    flush();
  }

  function appendTexNodes(parent, text, ctx) {
    const s = String(text || '');
    let buf = '';
    const flush = () => { if (buf) { parent.appendChild(document.createTextNode(buf)); buf = ''; } };
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\n') {
        flush();
        const br = document.createElement('br');
        br.dataset.wysNl = '1';
        parent.appendChild(br);
        continue;
      }
      if (ch === '$' && s[i + 1] !== '$') {
        const de = findClosingDollar(s, i);
        if (de > i + 1) {
          flush();
          parent.appendChild(makeMathChip(s.slice(i + 1, de), '$', ctx));
          i = de;
          continue;
        }
      }
      if (ch === '\\' && s[i + 1] === '(') {
        const pe = s.indexOf('\\)', i + 2);
        if (pe > i + 2 && !s.slice(i + 2, pe).includes('\n')) {
          flush();
          parent.appendChild(makeMathChip(s.slice(i + 2, pe), '\\(', ctx));
          i = pe + 1;
          continue;
        }
      }
      if (ch === '\\') {
        const cmdM = s.slice(i).match(/^\\(textbf|textit|emph|texttt)\{/);
        if (cmdM) {
          const openB = i + cmdM[0].length - 1;
          const closeB = findClosingBrace(s, openB);
          if (closeB > openB) {
            flush();
            const tagName = cmdM[1] === 'textbf' ? 'strong' : (cmdM[1] === 'texttt' ? 'code' : 'em');
            const node = document.createElement(tagName);
            if (tagName === 'code') node.className = 'paper-code-inline';
            if (cmdM[1] === 'emph') node.dataset.wysTexCmd = 'emph';
            appendTexNodes(node, s.slice(openB + 1, closeB), ctx);
            parent.appendChild(node);
            i = closeB;
            continue;
          }
        }
        const cmdHead = s.slice(i).match(/^\\([a-zA-Z]+\*?)/);
        if (cmdHead) {
          let pos = i + cmdHead[0].length;
          let hasBraceArg = false;
          let firstBraceArg = '';
          while (pos < s.length) {
            if (s[pos] === '[') {
              const cb = findClosingBracket(s, pos);
              if (cb < 0) break;
              pos = cb + 1;
            } else if (s[pos] === '{') {
              const cb = findClosingBrace(s, pos);
              if (cb < 0) break;
              if (!hasBraceArg) {
                hasBraceArg = true;
                firstBraceArg = s.slice(pos + 1, cb);
              }
              pos = cb + 1;
            } else {
              break;
            }
          }
          if (hasBraceArg) {
            flush();
            const fullRaw = s.slice(i, pos);
            const cmdName = cmdHead[1];
            const label = /^(?:cite|citep|citet|parencite|textcite)\*?$/.test(cmdName)
              ? `[${firstBraceArg}]`
              : (/^(?:ref|eqref|cref|Cref|autoref)\*?$/.test(cmdName) ? `↗${firstBraceArg}` : fullRaw);
            parent.appendChild(makeRawChip(fullRaw, label, 'wys-tex-chip', `LaTeX 命令：${fullRaw}`));
            i = pos - 1;
            continue;
          }
        }
        if (i + 1 < s.length && '%$&_#{}~\\'.includes(s[i + 1])) {
          flush();
          parent.appendChild(makeRawChip(s.slice(i, i + 2), s[i + 1] === '\\' ? '↵' : s[i + 1], 'wys-esc-chip', `LaTeX 符号 ${s.slice(i, i + 2)}`));
          i++;
          continue;
        }
      }
      buf += ch;
    }
    flush();
  }

  function wrapMdOuterSpace(inner, openTok, closeTok) {
    if (!inner) return '';
    if (inner.includes('\n')) {
      return inner.split('\n').map((line) => wrapMdOuterSpace(line, openTok, closeTok)).join('\n');
    }
    const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!m || !m[2]) return inner;
    return `${m[1]}${openTok}${m[2]}${closeTok}${m[3]}`;
  }

  function wrapMdCodeSpan(inner, el) {
    if (!inner) return '';
    if (inner.includes('\n')) {
      return inner.split('\n').map((line) => wrapMdCodeSpan(line, el)).join('\n');
    }
    const runs = inner.match(/`+/g);
    let maxRun = 0;
    if (runs) {
      for (const r of runs) if (r.length > maxRun) maxRun = r.length;
    }
    const origTicks = el && el.dataset && el.dataset.wysTicks ? parseInt(el.dataset.wysTicks, 10) : 1;
    const tickLen = Math.max(maxRun + 1, Number.isFinite(origTicks) && origTicks >= 1 ? origTicks : 1);
    const ticks = '`'.repeat(tickLen);
    const hasNonSpace = /[^ ]/.test(inner);
    const mustPad = inner.startsWith('`') || inner.endsWith('`')
      || (hasNonSpace && inner.startsWith(' ') && inner.endsWith(' '));
    const origPad = el && el.dataset ? el.dataset.wysCodePad : undefined;
    const pad = mustPad || (hasNonSpace && (origPad === '1' || (tickLen > 1 && origPad !== '0')));
    return pad ? `${ticks} ${inner} ${ticks}` : `${ticks}${inner}${ticks}`;
  }

  function serializeChildNodes(nodes, kind, isRoot = false, activeTags = null) {
    const arr = Array.from(nodes || []);
    const active = activeTags || new Set();
    let out = '';
    for (let i = 0; i < arr.length; i++) {
      const n = arr[i];
      if (!n) continue;
      if (n.nodeType === 3) {
        out += (n.nodeValue || '').replace(/\u200B/g, '');
        continue;
      }
      if (n.nodeType !== 1) continue;
      const wysKind = n.dataset && n.dataset.wysKind;
      if (wysKind === 'tc-del') continue;
      if (wysKind === 'math') {
        const tex = String(n.dataset.wysTex || '').trim();
        if (!tex) continue;
        out += n.dataset.wysDelim === '\\(' ? `\\(${tex}\\)` : `$${tex}$`;
        continue;
      }
      if (wysKind === 'docx-math') {
        out += String(n.dataset.wysToken || '');
        continue;
      }
      if (wysKind === 'raw') {
        out += String(n.dataset.wysRaw || '');
        continue;
      }
      const tag = String(n.tagName || '').toUpperCase();
      if (tag === 'BR') {
        const isTrailingBrowserBr = isRoot && i === arr.length - 1 && !(n.dataset && n.dataset.wysNl === '1');
        if (!isTrailingBrowserBr) out += '\n';
        continue;
      }
      if (tag === 'STRONG' || tag === 'B') {
        const already = active.has('bold');
        const nextActive = already ? active : new Set(active).add('bold');
        const inner = serializeChildNodes(n.childNodes, kind, false, nextActive);
        if (!inner) continue;
        if (already) out += inner;
        else if (kind === 'docx') out += `<b>${inner}</b>`;
        else if (kind === 'tex') out += `\\textbf{${inner}}`;
        else out += wrapMdOuterSpace(inner, '**', '**');
      } else if (tag === 'EM' || tag === 'I') {
        const already = active.has('italic');
        const nextActive = already ? active : new Set(active).add('italic');
        const inner = serializeChildNodes(n.childNodes, kind, false, nextActive);
        if (!inner) continue;
        if (already) out += inner;
        else if (kind === 'docx') out += `<i>${inner}</i>`;
        else if (kind === 'tex') out += (n.dataset && n.dataset.wysTexCmd === 'emph') ? `\\emph{${inner}}` : `\\textit{${inner}}`;
        else out += wrapMdOuterSpace(inner, '*', '*');
      } else if (tag === 'SUP') {
        const already = active.has('sup');
        const nextActive = already ? active : new Set(active).add('sup');
        const inner = serializeChildNodes(n.childNodes, kind, false, nextActive);
        if (!inner) continue;
        out += already ? inner : `<sup>${inner}</sup>`;
      } else if (tag === 'SUB') {
        const already = active.has('sub');
        const nextActive = already ? active : new Set(active).add('sub');
        const inner = serializeChildNodes(n.childNodes, kind, false, nextActive);
        if (!inner) continue;
        out += already ? inner : `<sub>${inner}</sub>`;
      } else if (tag === 'CODE') {
        const already = active.has('code');
        const nextActive = already ? active : new Set(active).add('code');
        const inner = serializeChildNodes(n.childNodes, kind, false, nextActive);
        if (!inner) continue;
        if (already || kind === 'docx') out += inner;
        else if (kind === 'tex') out += `\\texttt{${inner}}`;
        else out += wrapMdCodeSpan(inner, n);
      } else if (tag === 'DIV' || tag === 'P') {
        const inner = serializeChildNodes(n.childNodes, kind, false, active);
        if (out && !out.endsWith('\n')) out += '\n';
        out += inner;
      } else {
        out += serializeChildNodes(n.childNodes, kind, false, active);
      }
    }
    return out;
  }

  function serializeSurfaceToRaw(surfaceEl, meta, opts = {}) {
    if (!surfaceEl || !meta) return '';
    let body = serializeChildNodes(surfaceEl.childNodes, meta.kind, true);
    const effectiveHeading = typeof opts.isHeading === 'boolean' ? opts.isHeading : (meta.blockType === 'heading');
    if (effectiveHeading) body = body.replace(/\r?\n+/g, ' ');
    if (!body.trim()) {
      if (opts.keepEmptyAffixes && (meta.prefix || meta.suffix)) {
        return `${meta.prefix || ''}${meta.suffix || ''}`;
      }
      return '';
    }
    return `${meta.prefix || ''}${body}${meta.suffix || ''}`;
  }

  function findOutermostAncestorTag(node, tagNames, boundary) {
    let cur = node;
    let found = null;
    while (cur && cur !== boundary) {
      if (cur.nodeType === 1 && tagNames.includes(String(cur.tagName || '').toUpperCase())) found = cur;
      cur = cur.parentNode;
    }
    return found;
  }

  function findAncestorChip(node, boundary) {
    let cur = node;
    while (cur && cur !== boundary) {
      if (cur.nodeType === 1 && cur.classList && cur.classList.contains('wys-chip')) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  function unwrapElement(el) {
    const parent = el && el.parentNode;
    if (!parent) return;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
  }

  function unwrapMatchingDescendants(root, aliases) {
    if (!root) return;
    const kids = Array.from(root.childNodes || []);
    for (const child of kids) {
      if (child.nodeType === 1) {
        unwrapMatchingDescendants(child, aliases);
        if (aliases.includes(String(child.tagName || '').toUpperCase())) {
          unwrapElement(child);
        }
      }
    }
  }

  function hasMeaningfulContent(node) {
    if (!node) return false;
    for (let cur = node.firstChild; cur; cur = cur.nextSibling) {
      if (cur.nodeType === 3) {
        if (cur.nodeValue && cur.nodeValue.replace(/\u200B/g, '').length > 0) return true;
      } else if (cur.nodeType === 1) {
        const tag = String(cur.tagName || '').toUpperCase();
        if (tag === 'BR' || (cur.classList && cur.classList.contains('wys-chip')) || hasMeaningfulContent(cur)) return true;
      }
    }
    return false;
  }

  function pruneEmptyInline(root) {
    if (!root) return;
    const kids = Array.from(root.childNodes || []);
    for (const child of kids) {
      if (child.nodeType === 1 && !(child.classList && child.classList.contains('wys-chip'))) {
        const tag = String(child.tagName || '').toUpperCase();
        if (tag === 'BR') continue;
        pruneEmptyInline(child);
        if (['STRONG', 'B', 'EM', 'I', 'SUP', 'SUB', 'CODE'].includes(tag) && !hasMeaningfulContent(child)) {
          if (child.parentNode) child.parentNode.removeChild(child);
        }
      }
    }
  }

  function containsBr(root) {
    if (!root) return false;
    for (let cur = root.firstChild; cur; cur = cur.nextSibling) {
      if (cur.nodeType === 1) {
        if (String(cur.tagName || '').toUpperCase() === 'BR') return true;
        if (!(cur.classList && cur.classList.contains('wys-chip')) && containsBr(cur)) return true;
      }
    }
    return false;
  }

  function splitFragmentByBr(frag) {
    const segments = [document.createDocumentFragment()];
    const brs = [];
    const appendNodes = (parent) => {
      const kids = Array.from(parent.childNodes || []);
      for (const child of kids) {
        if (child.nodeType === 1 && String(child.tagName || '').toUpperCase() === 'BR') {
          brs.push(child);
          segments.push(document.createDocumentFragment());
        } else if (child.nodeType === 1 && !(child.classList && child.classList.contains('wys-chip')) && containsBr(child)) {
          const sub = splitFragmentByBr(child);
          for (let k = 0; k < sub.segments.length; k++) {
            if (k > 0) {
              brs.push(sub.brs[k - 1]);
              segments.push(document.createDocumentFragment());
            }
            if (hasMeaningfulContent(sub.segments[k])) {
              const clone = child.cloneNode(false);
              clone.appendChild(sub.segments[k]);
              segments[segments.length - 1].appendChild(clone);
            } else {
              segments[segments.length - 1].appendChild(sub.segments[k]);
            }
          }
        } else {
          segments[segments.length - 1].appendChild(child);
        }
      }
    };
    appendNodes(frag);
    return { segments, brs };
  }

  function collectDocxMathChips(root, out = []) {
    if (!root) return out;
    for (let cur = root.firstChild; cur; cur = cur.nextSibling) {
      if (cur.nodeType === 1) {
        if (cur.classList && cur.classList.contains('wys-docx-math-chip')) out.push(cur);
        else collectDocxMathChips(cur, out);
      }
    }
    return out;
  }

  function getSafeRangeInSurface(surfaceEl) {
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      if (surfaceEl.contains(r.commonAncestorContainer)) {
        const range = r.cloneRange();
        const startChip = findAncestorChip(range.startContainer, surfaceEl);
        if (startChip) range.setStartAfter(startChip);
        const endChip = findAncestorChip(range.endContainer, surfaceEl);
        if (endChip) range.setEndAfter(endChip);
        return range;
      }
    }
    const fallback = document.createRange();
    fallback.selectNodeContents(surfaceEl);
    fallback.collapse(false);
    return fallback;
  }

  function selectNodeSpanSafe(first, last) {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || !first || !last) return;
    const r = document.createRange();
    r.setStartBefore(first);
    r.setEndAfter(last);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  function selectNodeContentsSafe(node) {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || !node) return;
    const r = document.createRange();
    r.selectNodeContents(node);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  function toggleInlineTag(surfaceEl, tagName, aliases, placeholder, { splitLines = false } = {}) {
    if (!surfaceEl) return;
    const range = getSafeRangeInSurface(surfaceEl);
    const existing = findOutermostAncestorTag(range.commonAncestorContainer, aliases, surfaceEl);
    if (existing) {
      if (range.collapsed) {
        unwrapMatchingDescendants(existing, aliases);
        const first = existing.firstChild;
        const last = existing.lastChild;
        unwrapElement(existing);
        selectNodeSpanSafe(first, last);
        surfaceEl.focus();
        return;
      }
      const beforeRange = document.createRange();
      beforeRange.setStart(existing, 0);
      beforeRange.setEnd(range.startContainer, range.startOffset);
      const afterRange = document.createRange();
      afterRange.setStart(range.endContainer, range.endOffset);
      afterRange.setEnd(existing, existing.childNodes.length);

      const beforeFrag = beforeRange.cloneContents();
      const midFrag = range.cloneContents();
      const afterFrag = afterRange.cloneContents();
      pruneEmptyInline(beforeFrag);
      pruneEmptyInline(afterFrag);
      unwrapMatchingDescendants(midFrag, aliases);
      pruneEmptyInline(midFrag);

      const hasBefore = hasMeaningfulContent(beforeFrag);
      const hasAfter = hasMeaningfulContent(afterFrag);
      if (!hasBefore && !hasAfter) {
        unwrapMatchingDescendants(existing, aliases);
        const first = existing.firstChild;
        const last = existing.lastChild;
        unwrapElement(existing);
        selectNodeSpanSafe(first, last);
        surfaceEl.focus();
        return;
      }

      const rep = document.createDocumentFragment();
      if (hasBefore) {
        const beforeEl = existing.cloneNode(false);
        beforeEl.appendChild(beforeFrag);
        rep.appendChild(beforeEl);
      }
      const midFirst = midFrag.firstChild;
      const midLast = midFrag.lastChild;
      let midNode = midFrag;
      if (midFirst) {
        let anc = range.commonAncestorContainer;
        while (anc && anc !== existing) {
          if (
            anc.nodeType === 1 &&
            !(anc.classList && anc.classList.contains('wys-chip')) &&
            !aliases.includes(String(anc.tagName || '').toUpperCase())
          ) {
            const wrapEl = anc.cloneNode(false);
            wrapEl.appendChild(midNode);
            midNode = wrapEl;
          }
          anc = anc.parentNode;
        }
      }
      rep.appendChild(midNode);
      if (hasAfter) {
        const afterEl = existing.cloneNode(false);
        afterEl.appendChild(afterFrag);
        rep.appendChild(afterEl);
      }
      if (existing.parentNode) {
        existing.parentNode.insertBefore(rep, existing);
        existing.parentNode.removeChild(existing);
      }
      selectNodeSpanSafe(midFirst, midLast);
      surfaceEl.focus();
      return;
    }

    if (range.collapsed) {
      const el = document.createElement(tagName);
      if (tagName === 'code') el.className = 'paper-code-inline';
      el.textContent = placeholder;
      range.insertNode(el);
      selectNodeContentsSafe(el);
      surfaceEl.focus();
      return;
    }

    const frag = range.extractContents();
    const meaningfulTop = Array.from(frag.childNodes).filter((n) => {
      if (n.nodeType === 3) return (n.nodeValue || '').replace(/\u200B/g, '').trim().length > 0;
      return n.nodeType === 1;
    });
    if (
      meaningfulTop.length === 1 &&
      meaningfulTop[0].nodeType === 1 &&
      aliases.includes(String(meaningfulTop[0].tagName || '').toUpperCase())
    ) {
      unwrapMatchingDescendants(frag, aliases);
      const first = frag.firstChild;
      const last = frag.lastChild;
      range.insertNode(frag);
      selectNodeSpanSafe(first, last);
      surfaceEl.focus();
      return;
    }

    unwrapMatchingDescendants(frag, aliases);

    if (splitLines && containsBr(frag)) {
      const { segments, brs } = splitFragmentByBr(frag);
      const outFrag = document.createDocumentFragment();
      for (let idx = 0; idx < segments.length; idx++) {
        if (idx > 0) outFrag.appendChild(brs[idx - 1]);
        if (hasMeaningfulContent(segments[idx])) {
          const el = document.createElement(tagName);
          if (tagName === 'code') el.className = 'paper-code-inline';
          el.appendChild(segments[idx]);
          outFrag.appendChild(el);
        } else {
          outFrag.appendChild(segments[idx]);
        }
      }
      const first = outFrag.firstChild;
      const last = outFrag.lastChild;
      range.insertNode(outFrag);
      selectNodeSpanSafe(first, last);
      surfaceEl.focus();
      return;
    }

    const el = document.createElement(tagName);
    if (tagName === 'code') el.className = 'paper-code-inline';
    el.appendChild(frag);
    range.insertNode(el);
    selectNodeContentsSafe(el);
    surfaceEl.focus();
  }

  function insertPlainTextAtCaret(surfaceEl, text) {
    const range = getSafeRangeInSurface(surfaceEl);
    range.deleteContents();
    const parts = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const frag = document.createDocumentFragment();
    let lastNode = null;
    parts.forEach((part, idx) => {
      if (idx > 0) {
        const br = document.createElement('br');
        br.dataset.wysNl = '1';
        frag.appendChild(br);
        lastNode = br;
      }
      if (part) {
        const tn = document.createTextNode(part);
        frag.appendChild(tn);
        lastNode = tn;
      }
    });
    if (!lastNode) return;
    range.insertNode(frag);
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel) {
      const r = document.createRange();
      r.setStartAfter(lastNode);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }

  function computeSurfaceClass(meta, role, bodyText) {
    const r = String(role || '').toLowerCase();
    if (r === 'h1' || (!r && meta.blockType === 'heading' && meta.level === 1)) return 'be-wysiwyg-surface paper-h paper-h1';
    if (r === 'h2' || (!r && meta.blockType === 'heading' && meta.level === 2)) return 'be-wysiwyg-surface paper-h paper-h2';
    if (r === 'h3' || (!r && meta.blockType === 'heading' && meta.level === 3)) return 'be-wysiwyg-surface paper-h paper-h3';
    if (r === 'h4' || (!r && meta.blockType === 'heading' && meta.level >= 4)) return 'be-wysiwyg-surface paper-h paper-h4';
    if (r === 'caption' || (!r && meta.blockType === 'caption')) return 'be-wysiwyg-surface paper-caption';
    const noIndent = /^(?:式中|其中|注[:：]|注意[:：])/.test(String(bodyText || '').trim());
    return `be-wysiwyg-surface paper-p${noIndent ? ' no-indent' : ''}`;
  }

  function sanitizeMathInput(raw, delim) {
    let s = String(raw || '').replace(/\r?\n/g, ' ').trim();
    let changed = true;
    while (changed && s) {
      changed = false;
      if (s.startsWith('\\(') && s.endsWith('\\)') && s.length >= 4 && !isEscapedAt(s, s.length - 2)) {
        s = s.slice(2, -2).trim();
        changed = true;
      } else if (s.startsWith('$$') && s.endsWith('$$') && s.length >= 4 && !isEscapedAt(s, s.length - 2)) {
        s = s.slice(2, -2).trim();
        changed = true;
      } else if (s.startsWith('$') && s.endsWith('$') && s.length >= 2 && !isEscapedAt(s, s.length - 1)) {
        s = s.slice(1, -1).trim();
        changed = true;
      }
    }
    if (!s) return '';
    let out = '';
    if (delim === '\\(') {
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '\\' && s[i + 1] === ')' && !isEscapedAt(s, i)) {
          i++;
          continue;
        }
        out += s[i];
      }
    } else {
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '$' && !isEscapedAt(s, i)) continue;
        out += s[i];
      }
    }
    return out.trim();
  }

  const MATH_RIBBON_STRUCTS = [
    { label: 'a/b', tpl: '\\frac{«»}{}', title: '分式 \\frac{}{}' },
    { label: 'x²', tpl: '^{«»}', title: '上标 ^{}' },
    { label: 'x₂', tpl: '_{«»}', title: '下标 _{}' },
    { label: 'xᵢⁿ', tpl: '_{«»}^{}', title: '上下标 _{}^{}' },
    { label: '√x', tpl: '\\sqrt{«»}', title: '根号 \\sqrt{}' },
    { label: '( )', tpl: '\\left( «» \\right)', title: '自适应括号' },
    { label: '∑', tpl: '\\sum_{i=1}^{N} ', title: '求和 \\sum' },
    { label: '∫', tpl: '\\int_{«»}^{} ', title: '积分 \\int' },
    { label: 'x̂', tpl: '\\hat{«»}', title: '尖帽 \\hat{}' },
    { label: 'x̄', tpl: '\\bar{«»}', title: '上划线 \\bar{}' },
    { label: '‖·‖', tpl: '\\left\\| «» \\right\\|', title: '范数 \\left\\| \\right\\|' },
  ];
  const MATH_RIBBON_MATRIX = { label: '[⋮]', tpl: '\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}', title: '矩阵 bmatrix' };
  const MATH_RIBBON_SYMBOLS = [
    ['α', '\\alpha'], ['β', '\\beta'], ['γ', '\\gamma'], ['δ', '\\delta'],
    ['ε', '\\varepsilon'], ['θ', '\\theta'], ['λ', '\\lambda'], ['μ', '\\mu'],
    ['π', '\\pi'], ['ρ', '\\rho'], ['σ', '\\sigma'], ['φ', '\\varphi'],
    ['ω', '\\omega'], ['Δ', '\\Delta'], ['Σ', '\\Sigma'], ['Ω', '\\Omega'],
    ['∂', '\\partial'], ['∇', '\\nabla'], ['∈', '\\in'], ['≤', '\\le'],
    ['≥', '\\ge'], ['≠', '\\ne'], ['≈', '\\approx'], ['×', '\\times'],
    ['·', '\\cdot'], ['±', '\\pm'], ['∞', '\\infty'], ['→', '\\to'],
    ['\\mathrm{}', '\\mathrm{«»}'],
  ];

  function insertMathTemplate(inp, tpl, onAfterInsert) {
    if (!inp || inp.disabled) return;
    const val = String(inp.value || '');
    const start = typeof inp.selectionStart === 'number' ? inp.selectionStart : val.length;
    const end = typeof inp.selectionEnd === 'number' ? inp.selectionEnd : start;
    const sel = val.slice(start, end);
    const after = val.slice(end);
    const markerIdx = tpl.indexOf('«»');
    let inserted;
    let caretPos;
    if (markerIdx >= 0) {
      inserted = tpl.slice(0, markerIdx) + sel + tpl.slice(markerIdx + 2);
      if (/\\[A-Za-z]+$/.test(inserted) && /^[A-Za-z]/.test(after)) inserted += ' ';
      caretPos = sel ? (start + inserted.length) : (start + markerIdx);
    } else {
      inserted = tpl;
      if (/\\[A-Za-z]+$/.test(inserted) && /^[A-Za-z]/.test(after)) inserted += ' ';
      caretPos = start + inserted.length;
    }
    inp.value = val.slice(0, start) + inserted + after;
    inp.focus();
    try { inp.setSelectionRange(caretPos, caretPos); } catch {}
    if (typeof onAfterInsert === 'function') onAfterInsert();
  }

  function buildMathSymbolRibbon(inp, onAfterInsert, { showMatrix = false } = {}) {
    const ribbon = document.createElement('div');
    ribbon.className = 'wys-mp-ribbon';
    ribbon.setAttribute('role', 'toolbar');
    ribbon.setAttribute('aria-label', '公式结构与符号快捷插入');

    const mainRow = document.createElement('div');
    mainRow.className = 'wys-mp-rib-row';
    const mkBtn = (label, tpl, title) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wys-mp-sym-btn';
      btn.textContent = label;
      btn.title = title || tpl;
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        insertMathTemplate(inp, tpl, onAfterInsert);
      });
      return btn;
    };

    for (const item of MATH_RIBBON_STRUCTS) {
      mainRow.appendChild(mkBtn(item.label, item.tpl, item.title));
    }
    if (showMatrix) {
      mainRow.appendChild(mkBtn(MATH_RIBBON_MATRIX.label, MATH_RIBBON_MATRIX.tpl, MATH_RIBBON_MATRIX.title));
    }

    const symRow = document.createElement('div');
    symRow.className = 'wys-mp-rib-row wys-mp-sym-drawer hidden';
    for (const [lbl, tpl] of MATH_RIBBON_SYMBOLS) {
      symRow.appendChild(mkBtn(lbl, tpl, tpl));
    }

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'wys-mp-sym-more';
    moreBtn.textContent = 'αβ 符号 ▾';
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.title = '展开或收起常用希腊字母与运算符号';
    moreBtn.addEventListener('mousedown', (e) => e.preventDefault());
    moreBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const collapsed = symRow.classList.toggle('hidden');
      moreBtn.textContent = collapsed ? 'αβ 符号 ▾' : 'αβ 符号 ▴';
      moreBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      moreBtn.classList.toggle('is-open', !collapsed);
      if (inp && !inp.disabled) inp.focus();
    });
    mainRow.appendChild(moreBtn);
    ribbon.appendChild(mainRow);
    ribbon.appendChild(symRow);
    return ribbon;
  }

  function createMathPopover(ctx, {
    onSync, onFocusAfterChip, onCopyDocxChip, onConvertDocxLatex, hasTokenInSurface,
    onAllocDocxMathToken = null, allocNewTokenOnDocxEdit = false, onPopoverToggle = null,
  }) {
    const pop = document.createElement('div');
    pop.className = 'wys-math-pop hidden';
    pop.tabIndex = -1;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '行内公式微调');
    ['mousedown', 'click', 'dblclick'].forEach((ev) => pop.addEventListener(ev, (e) => e.stopPropagation()));

    let activeChip = null;
    let origTex = '';
    let isNewChip = false;
    let activeCommitPromise = null;
    let activeCommitToken = null;
    let activeCommitFn = null;
    let activeInp = null;
    let activeChipKind = '';

    const cleanupUnusedDocxToken = (token) => {
      if (!token) return;
      if (typeof hasTokenInSurface === 'function' && hasTokenInSurface(token)) return;
      if (ctx.extraOmmls) delete ctx.extraOmmls[token];
      if (ctx.extraMathmls) delete ctx.extraMathmls[token];
      if (ctx.extraLatexs) delete ctx.extraLatexs[token];
    };

    const focusMathInput = (inp, selectAll) => {
      inp.focus();
      if (selectAll) inp.select();
      requestAnimationFrame(() => {
        if (inp.isConnected && !pop.classList.contains('hidden') && document.activeElement !== inp) {
          inp.focus();
          if (selectAll) inp.select();
        }
      });
    };

    const close = ({ revert = false, focusSurface = false } = {}) => {
      const chipRef = activeChip;
      const wasNew = isNewChip;
      const savedOrig = origTex;
      activeChip = null;
      origTex = '';
      isNewChip = false;
      activeCommitFn = null;
      activeInp = null;
      activeChipKind = '';
      if (chipRef) chipRef.classList.remove('is-active');
      pop.classList.add('hidden');
      pop.textContent = '';
      if (typeof onPopoverToggle === 'function') onPopoverToggle(false, null);

      let needsSync = false;
      const kind = chipRef && chipRef.dataset ? chipRef.dataset.wysKind : '';
      if (kind === 'math') {
        if (revert) {
          if (wasNew) {
            if (chipRef.parentNode) { chipRef.parentNode.removeChild(chipRef); needsSync = true; }
          } else {
            chipRef.dataset.wysTex = savedOrig;
            chipRef.innerHTML = ctx.renderInlineMathHtml(savedOrig);
            needsSync = true;
          }
        } else if (!String(chipRef.dataset.wysTex || '').trim() && chipRef.parentNode) {
          chipRef.parentNode.removeChild(chipRef);
          needsSync = true;
        }
      } else if (kind === 'docx-math' && wasNew) {
        const tok = String(chipRef.dataset.wysToken || '');
        if (chipRef.parentNode) { chipRef.parentNode.removeChild(chipRef); needsSync = true; }
        cleanupUnusedDocxToken(tok);
      }
      if (needsSync) onSync();
      if (focusSurface && onFocusAfterChip) {
        onFocusAfterChip(chipRef && chipRef.isConnected ? chipRef : null);
      }
    };

    pop.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !pop.classList.contains('hidden')) {
        e.preventDefault();
        e.stopPropagation();
        close({ revert: true, focusSurface: true });
      }
    });

    const closeIfDetached = () => {
      if (activeChip && !activeChip.isConnected) close({ revert: false, focusSurface: false });
    };

    const openForMathChip = (chip, { isNew = false } = {}) => {
      if (activeChip && activeChip !== chip) close({ revert: false, focusSurface: false });
      activeChip = chip;
      origTex = String(chip.dataset.wysTex || '');
      isNewChip = Boolean(isNew);
      chip.classList.add('is-active');
      pop.textContent = '';

      const head = document.createElement('div');
      head.className = 'wys-mp-head';
      const title = document.createElement('span');
      title.className = 'wys-mp-title';
      title.textContent = '∑ 行内公式编辑';
      const btnClose = document.createElement('button');
      btnClose.type = 'button';
      btnClose.className = 'wys-mp-close';
      btnClose.textContent = '✕';
      btnClose.title = '取消并恢复原公式 (Esc)';
      btnClose.onclick = () => close({ revert: true, focusSurface: true });
      head.append(title, btnClose);

      const stage = document.createElement('div');
      stage.className = 'wys-mp-stage';
      stage.title = '点击聚焦公式输入框';
      stage.innerHTML = origTex ? ctx.renderInlineMathHtml(origTex) : '<span class="wys-mp-empty">（输入 LaTeX 表达式）</span>';

      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'wys-mp-input';
      inp.spellcheck = false;
      inp.placeholder = '输入 LaTeX 表达式，如 \\alpha + \\beta';
      inp.value = origTex;
      stage.addEventListener('mousedown', (e) => e.preventDefault());
      stage.addEventListener('click', () => inp.focus());

      const delim = (chip.dataset && chip.dataset.wysDelim) || '$';
      const onInputChanged = () => {
        const nextTex = sanitizeMathInput(inp.value, delim);
        stage.innerHTML = nextTex ? ctx.renderInlineMathHtml(nextTex) : '<span class="wys-mp-empty">（空公式将移除）</span>';
        chip.dataset.wysTex = nextTex;
        chip.innerHTML = nextTex ? ctx.renderInlineMathHtml(nextTex) : '<span class="wys-mp-empty">∅</span>';
        onSync();
      };
      const ribbon = buildMathSymbolRibbon(inp, onInputChanged);

      const foot = document.createElement('div');
      foot.className = 'wys-mp-foot';
      const hint = document.createElement('span');
      hint.className = 'wys-mp-hint';
      hint.textContent = 'Enter 应用 · Esc 取消';
      const acts = document.createElement('div');
      acts.className = 'wys-mp-acts';
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'be-btn be-danger';
      btnDel.textContent = '删除公式';
      btnDel.onclick = () => {
        isNewChip = false;
        if (chip.parentNode) chip.parentNode.removeChild(chip);
        close({ revert: false, focusSurface: true });
        onSync();
      };
      const btnOk = document.createElement('button');
      btnOk.type = 'button';
      btnOk.className = 'be-btn be-primary';
      btnOk.textContent = '更新公式';
      const commitChip = ({ focusSurface = true } = {}) => {
        const nextTex = sanitizeMathInput(inp.value, delim);
        isNewChip = false;
        if (!nextTex) {
          if (chip.parentNode) chip.parentNode.removeChild(chip);
          onSync();
          close({ revert: false, focusSurface });
          return;
        }
        chip.dataset.wysTex = nextTex;
        chip.innerHTML = ctx.renderInlineMathHtml(nextTex);
        onSync();
        close({ revert: false, focusSurface });
      };
      activeChipKind = 'math';
      activeInp = inp;
      activeCommitFn = commitChip;
      btnOk.onclick = () => commitChip();
      acts.append(btnDel, btnOk);
      foot.append(hint, acts);
      pop.append(head, stage, ribbon, inp, foot);

      inp.addEventListener('input', onInputChanged);
      inp.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitChip(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close({ revert: true, focusSurface: true }); }
      });

      pop.classList.remove('hidden');
      if (typeof onPopoverToggle === 'function') onPopoverToggle(true, chip);
      focusMathInput(inp, isNew);
    };

    const openForDocxChip = (chip, { isNew = false, initialLatex = '' } = {}) => {
      if (activeChip && activeChip !== chip) close({ revert: false, focusSurface: false });
      activeChip = chip;
      isNewChip = Boolean(isNew);
      chip.classList.add('is-active');
      const token = String(chip.dataset.wysToken || '');
      const info = lookupDocxMathInfo(token, ctx);
      const origLatex = isNew ? String(initialLatex || chip.dataset.wysLatex || '') : String(info.latex || '');
      origTex = origLatex;
      pop.textContent = '';

      const head = document.createElement('div');
      head.className = 'wys-mp-head';
      const title = document.createElement('span');
      title.className = 'wys-mp-title';
      title.textContent = `∑ Word 原生公式 ${token}（实时改写，自动保护编号）`;
      const btnClose = document.createElement('button');
      btnClose.type = 'button';
      btnClose.className = 'wys-mp-close';
      btnClose.textContent = '✕';
      btnClose.title = '取消 (Esc)';
      btnClose.onclick = () => close({ revert: true, focusSurface: true });
      head.append(title, btnClose);

      const stage = document.createElement('div');
      stage.className = 'wys-mp-stage';
      stage.title = '点击聚焦公式输入框';
      if (!isNew && info.mathml) stage.innerHTML = info.mathml;
      else if (origLatex) stage.innerHTML = ctx.renderInlineMathHtml(origLatex);
      else stage.innerHTML = '<span class="wys-mp-empty">（输入 LaTeX 表达式）</span>';

      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'wys-mp-input';
      inp.spellcheck = false;
      inp.placeholder = '输入 LaTeX 表达式，如 \\alpha + \\beta';
      inp.value = origLatex;
      stage.addEventListener('mousedown', (e) => e.preventDefault());
      stage.addEventListener('click', () => { if (!inp.disabled) inp.focus(); });

      const errEl = document.createElement('div');
      errEl.className = 'wys-mp-err hidden';
      errEl.setAttribute('role', 'alert');

      const onInputChanged = () => {
        errEl.classList.add('hidden');
        errEl.textContent = '';
        const nextTex = sanitizeMathInput(inp.value, '$');
        if (nextTex) {
          stage.innerHTML = ctx.renderInlineMathHtml(nextTex);
        } else {
          stage.innerHTML = '<span class="wys-mp-empty">（清空并应用将删除该公式）</span>';
        }
      };
      const ribbon = buildMathSymbolRibbon(inp, onInputChanged);

      const foot = document.createElement('div');
      foot.className = 'wys-mp-foot';
      const hint = document.createElement('span');
      hint.className = 'wys-mp-hint';
      const isDeferredLatexMode = Boolean(ctx.allowInlineLatexInDocx && typeof onConvertDocxLatex !== 'function');
      hint.textContent = isDeferredLatexMode
        ? 'Enter 应用到提案 · Esc 取消（未改保留原公式，改后采纳时转 Word 原生公式）'
        : 'Enter 转 Word 原生公式 · Esc 取消';
      const acts = document.createElement('div');
      acts.className = 'wys-mp-acts';
      if ((info.latex || info.ommlXml) && onCopyDocxChip) {
        const btnCopy = document.createElement('button');
        btnCopy.type = 'button';
        btnCopy.className = 'be-btn';
        btnCopy.textContent = '📋 复制公式';
        btnCopy.onclick = () => {
          onCopyDocxChip(lookupDocxMathInfo(token, ctx));
          close({ revert: false, focusSurface: true });
        };
        acts.appendChild(btnCopy);
      }
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'be-btn be-danger';
      btnDel.textContent = '删除公式';
      btnDel.onclick = () => {
        isNewChip = false;
        if (chip.parentNode) chip.parentNode.removeChild(chip);
        cleanupUnusedDocxToken(token);
        onSync();
        close({ revert: false, focusSurface: true });
      };
      const btnOk = document.createElement('button');
      btnOk.type = 'button';
      btnOk.className = 'be-btn be-primary';
      btnOk.textContent = '更新公式';

      let busy = false;
      const commitDocxChip = ({ focusSurface = true } = {}) => {
        if (busy && activeCommitPromise) return activeCommitPromise;
        if (busy) return Promise.resolve(false);
        const runToken = {};
        activeCommitToken = runToken;
        const p = (async () => {
          try {
            const nextTex = sanitizeMathInput(inp.value, '$');
            if (!nextTex) {
              isNewChip = false;
              if (chip.parentNode) chip.parentNode.removeChild(chip);
              cleanupUnusedDocxToken(token);
              onSync();
              close({ revert: false, focusSurface });
              return true;
            }
            if (!isNew && nextTex === origLatex && origLatex !== '') {
              close({ revert: false, focusSurface });
              return true;
            }
            if (ctx.allowInlineLatexInDocx && typeof onConvertDocxLatex !== 'function') {
              chip.className = 'wys-chip wys-math-chip';
              chip.dataset.wysKind = 'math';
              chip.dataset.wysDelim = '$';
              chip.dataset.wysTex = nextTex;
              delete chip.dataset.wysToken;
              delete chip.dataset.wysLatex;
              chip.title = '点击编辑行内公式（采纳时自动转为 Word 原生公式）';
              chip.innerHTML = ctx.renderInlineMathHtml(nextTex);
              isNewChip = false;
              onSync();
              close({ revert: false, focusSurface });
              return true;
            }
            if (typeof onConvertDocxLatex !== 'function') {
              errEl.textContent = '当前环境未连接公式转换服务';
              errEl.classList.remove('hidden');
              inp.focus();
              return false;
            }
            busy = true;
            btnOk.disabled = true;
            btnOk.textContent = '转换中…';
            btnDel.disabled = true;
            inp.disabled = true;
            errEl.classList.add('hidden');
            errEl.textContent = '';
            let mmlFallback = '';
            if (window.temml && typeof window.temml.renderToString === 'function') {
              try { mmlFallback = window.temml.renderToString(nextTex, { displayMode: false, xml: true, throwOnError: true }); } catch {}
            }
            const res = await onConvertDocxLatex({ latex: nextTex, display: false, mathml: mmlFallback });
            if (activeChip !== chip || !chip.isConnected) return false;
            if (!res || res.ok === false || !res.ommlXml) {
              throw new Error((res && res.error) || '公式转换失败');
            }
            let targetTok = token;
            if (!isNew && allocNewTokenOnDocxEdit && /^⟦公式\d+⟧$/.test(token) && typeof onAllocDocxMathToken === 'function') {
              const allocated = onAllocDocxMathToken();
              if (!allocated) {
                throw new Error('单次编辑最多同时修改/插入 32 个公式，请先点击「完成」保存后再继续');
              }
              targetTok = allocated;
            }
            if (ctx.extraOmmls) ctx.extraOmmls[targetTok] = res.ommlXml;
            if (ctx.extraMathmls) ctx.extraMathmls[targetTok] = res.mathml || mmlFallback || '';
            if (ctx.extraLatexs) ctx.extraLatexs[targetTok] = nextTex;
            if (targetTok !== token) {
              chip.dataset.wysToken = targetTok;
              chip.title = `Word 原生公式 ${targetTok}（点击在框内直接编辑或复制）`;
            }
            chip.dataset.wysLatex = nextTex;
            chip.innerHTML = (res.mathml ? ctx.sanitizeDocxMathHtml(res.mathml) : '') || ctx.renderInlineMathHtml(nextTex);
            isNewChip = false;
            onSync();
            close({ revert: false, focusSurface });
            return true;
          } catch (err) {
            if (activeChip !== chip || !chip.isConnected) return false;
            busy = false;
            btnOk.disabled = false;
            btnOk.textContent = '更新公式';
            btnDel.disabled = false;
            inp.disabled = false;
            errEl.textContent = `转换失败：${(err && err.message) ? err.message : String(err || '未知错误')}`;
            errEl.classList.remove('hidden');
            inp.focus();
            return false;
          } finally {
            if (activeCommitToken === runToken) {
              activeCommitToken = null;
              activeCommitPromise = null;
            }
          }
        })();
        if (activeCommitToken === runToken) activeCommitPromise = p;
        return p;
      };

      activeChipKind = 'docx-math';
      activeInp = inp;
      activeCommitFn = commitDocxChip;
      btnOk.onclick = () => { commitDocxChip(); };
      acts.append(btnDel, btnOk);
      foot.append(hint, acts);
      pop.append(head, stage, ribbon, inp, errEl, foot);

      inp.addEventListener('input', onInputChanged);
      inp.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitDocxChip(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close({ revert: true, focusSurface: true }); }
      });

      pop.classList.remove('hidden');
      if (typeof onPopoverToggle === 'function') onPopoverToggle(true, chip);
      focusMathInput(inp, isNew);
    };

    const isOpen = () => !pop.classList.contains('hidden');

    const flushBeforeCommit = () => {
      if (activeCommitPromise) {
        return activeCommitPromise.then(() => !isOpen(), () => !isOpen());
      }
      if (!isOpen() || !activeChip) return Promise.resolve(true);
      if (activeChipKind === 'math') {
        if (typeof activeCommitFn === 'function') {
          activeCommitFn({ focusSurface: false });
        } else {
          close({ revert: false, focusSurface: false });
        }
        return Promise.resolve(true);
      }
      if (activeChipKind === 'docx-math') {
        const rawVal = activeInp ? String(activeInp.value || '').trim() : '';
        if (!rawVal) {
          if (!isNewChip && origTex === '') {
            close({ revert: false, focusSurface: false });
            return Promise.resolve(true);
          }
          const chipRef = activeChip;
          const tok = String((chipRef && chipRef.dataset && chipRef.dataset.wysToken) || '');
          isNewChip = false;
          if (chipRef && chipRef.parentNode) chipRef.parentNode.removeChild(chipRef);
          cleanupUnusedDocxToken(tok);
          onSync();
          close({ revert: false, focusSurface: false });
          return Promise.resolve(true);
        }
        if (typeof activeCommitFn === 'function') {
          return Promise.resolve(activeCommitFn({ focusSurface: false })).then(
            (ok) => Boolean(ok) && !isOpen(),
            () => false,
          );
        }
      }
      return Promise.resolve(!isOpen());
    };

    return {
      el: pop,
      openForMathChip,
      openForDocxChip,
      close,
      closeIfDetached,
      flushBeforeCommit,
      isOpen,
      isCommitting: () => Boolean(activeCommitPromise),
    };
  }

  function createWysiwygController(opts) {
    const {
      block, isDocx = false, isTex = false, initialRole = '',
      allowInlineLatexInDocx = false, allowEnterNewline = true, commitOnSave = true, trackChanges = null,
      allocNewTokenOnDocxEdit = false, popoverHost = null, onPopoverToggle = null,
      isDocxTokenInUse = null, onKeyDown = null,
      renderInlineMathHtml, sanitizeDocxMathHtml,
      inlineMaths = null, extraOmmls = null, extraMathmls = null, extraLatexs = null,
      bodyIndex = -1, docPath = '',
      onSyncToTextarea, onCommit, onCancel, onCopyDocxChip, onCopyDocxSelection,
      onDocxPaste, onConvertDocxLatex = null, onAllocDocxMathToken = null,
      onError = null, onTrackCommit = null,
    } = opts;

    const docxInlineLatex = Boolean(isDocx && allowInlineLatexInDocx);
    let meta = analyzeBlockForWysiwyg(block, { isDocx, isTex, allowInlineLatexInDocx: docxInlineLatex });
    if (!meta) return null;

    const ctx = {
      renderInlineMathHtml, sanitizeDocxMathHtml, inlineMaths,
      extraOmmls, extraMathmls, extraLatexs, bodyIndex,
      allowInlineLatexInDocx: docxInlineLatex,
    };
    let curRole = initialRole || (block.role || '');

    const isEffectiveHeading = () => {
      const r = String(curRole || '').toLowerCase();
      return r ? /^h[1-4]$/.test(r) : meta.blockType === 'heading';
    };
    const isSingleLineMode = () => !allowEnterNewline || isEffectiveHeading();

    const wrap = document.createElement('div');
    wrap.className = 'be-wysiwyg-wrap';

    const surface = document.createElement('div');
    surface.className = computeSurfaceClass(meta, curRole, meta.body);
    surface.contentEditable = 'true';
    surface.spellcheck = false;
    surface.setAttribute('role', 'textbox');
    surface.setAttribute('aria-multiline', isSingleLineMode() ? 'false' : 'true');
    surface.setAttribute('aria-label', '所见即所得正文编辑区');

    let mathPop = null;

    const pruneEmptyTcAddSpans = () => {
      const sel = window.getSelection ? window.getSelection() : null;
      const anchor = (sel && sel.rangeCount > 0) ? sel.anchorNode : null;
      surface.querySelectorAll('.wys-tc-add').forEach((sp) => {
        if (anchor && sp.contains(anchor)) return;
        if (!hasMeaningfulContent(sp) && sp.parentNode) sp.parentNode.removeChild(sp);
      });
    };

    const syncNow = () => {
      if (mathPop) mathPop.closeIfDetached();
      if (trackChanges) pruneEmptyTcAddSpans();
      const nextRaw = serializeSurfaceToRaw(surface, meta, { isHeading: isSingleLineMode() });
      const effRole = String(curRole || '').toLowerCase();
      const isEffParagraph = effRole === 'paragraph' || (!effRole && meta.blockType === 'paragraph');
      if (isEffParagraph) {
        const bodyForIndent = meta.prefix ? nextRaw.slice(meta.prefix.length) : nextRaw;
        surface.classList.toggle('no-indent', /^(?:式中|其中|注[:：]|注意[:：])/.test(bodyForIndent.trim()));
      }
      if (onSyncToTextarea) onSyncToTextarea(nextRaw);
    };

    const focusAfterChip = (chip) => {
      if (!chip || !surface.contains(chip)) { surface.focus(); return; }
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel) {
        const r = document.createRange();
        r.setStartAfter(chip);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      surface.focus();
    };

    mathPop = createMathPopover(ctx, {
      onSync: syncNow,
      onFocusAfterChip: focusAfterChip,
      onCopyDocxChip,
      onConvertDocxLatex,
      onAllocDocxMathToken,
      allocNewTokenOnDocxEdit,
      onPopoverToggle,
      hasTokenInSurface: (token) => {
        if (typeof isDocxTokenInUse === 'function' && isDocxTokenInUse(token)) return true;
        const chips = surface.querySelectorAll('.wys-docx-math-chip');
        for (let i = 0; i < chips.length; i++) {
          if (chips[i].dataset && chips[i].dataset.wysToken === token) return true;
        }
        return false;
      },
    });

    const buildEditableFragment = (rawText) => {
      let s = String(rawText ?? '').replace(/\r\n/g, '\n');
      if (isEffectiveHeading()) s = s.replace(/\n+/g, ' ');
      const frag = document.createDocumentFragment();
      if (!s) return frag;
      if (meta.kind === 'docx') {
        if (hasBalancedDocxTags(s) && !hasUnrecognizedHtmlInDocx(s, docxInlineLatex)) {
          appendDocxNodes(frag, s, ctx);
        } else {
          appendDocxPasteTokens(frag, s.replace(/<\/?(?:b|i|sup|sub)>/gi, ''), ctx, { collapseNewlines: isEffectiveHeading() });
        }
      } else if (meta.kind === 'tex') {
        appendTexNodes(frag, s, ctx);
      } else {
        appendMarkdownNodes(frag, s, ctx);
      }
      return frag;
    };

    const populatePlainSurface = (m) => {
      surface.textContent = '';
      if (m.kind === 'docx') appendDocxNodes(surface, m.body, ctx);
      else if (m.kind === 'tex') appendTexNodes(surface, m.body, ctx);
      else appendMarkdownNodes(surface, m.body, ctx);
      surface.className = computeSurfaceClass(m, curRole, m.body) + (trackChanges ? ' is-track-changes' : '');
      surface.setAttribute('aria-multiline', isEffectiveHeading() ? 'false' : 'true');
    };

    const makeTcDelChip = (rawSeg, pairId) => {
      const sp = document.createElement('span');
      sp.className = 'wys-chip wys-tc-del';
      sp.contentEditable = 'false';
      sp.dataset.wysKind = 'tc-del';
      sp.dataset.wysRaw = String(rawSeg || '');
      if (pairId) sp.dataset.tcPair = pairId;
      sp.title = '原文已删：单击选「用回原文 / 删去」，双击直接原地恢复';
      if (trackChanges && typeof trackChanges.renderDeletedHtml === 'function') {
        sp.innerHTML = trackChanges.renderDeletedHtml(rawSeg);
      } else {
        sp.textContent = String(rawSeg || '');
      }
      return sp;
    };

    const renderTcOpsIntoSurface = (m, ops) => {
      surface.textContent = '';
      let pairSeq = 0;
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        if (!op || !op.text) continue;
        if (op.kind === 'del') {
          const nextOp = ops[i + 1];
          const pairId = (nextOp && nextOp.kind === 'add' && nextOp.text) ? `p${++pairSeq}` : '';
          surface.appendChild(makeTcDelChip(op.text, pairId));
          if (pairId) {
            const addSp = document.createElement('span');
            addSp.className = 'wys-tc-add';
            addSp.dataset.tc = 'add';
            addSp.dataset.tcPair = pairId;
            addSp.title = 'AI 新增：可直接改字，或点选下方操作去掉/保留';
            addSp.appendChild(buildEditableFragment(nextOp.text));
            surface.appendChild(addSp);
            i++;
          }
        } else if (op.kind === 'add') {
          const addSp = document.createElement('span');
          addSp.className = 'wys-tc-add';
          addSp.dataset.tc = 'add';
          addSp.title = 'AI 新增：可直接改字，或点选下方操作去掉/保留';
          addSp.appendChild(buildEditableFragment(op.text));
          surface.appendChild(addSp);
        } else {
          surface.appendChild(buildEditableFragment(op.text));
        }
      }
      surface.className = computeSurfaceClass(m, curRole, m.body) + ' is-track-changes';
      surface.setAttribute('aria-multiline', isEffectiveHeading() ? 'false' : 'true');
    };

    const populateSurface = (m) => {
      if (!trackChanges || typeof trackChanges.computeOps !== 'function') {
        populatePlainSurface(m);
        return;
      }
      let baseBody = String(trackChanges.baseRaw ?? '').replace(/\r\n/g, '\n');
      if (m.prefix && baseBody.startsWith(m.prefix)) baseBody = baseBody.slice(m.prefix.length);
      else if (m.kind === 'md' && m.blockType === 'heading') baseBody = baseBody.replace(/^#{1,6}\s+/, '');
      if (m.suffix && baseBody.endsWith(m.suffix)) baseBody = baseBody.slice(0, baseBody.length - m.suffix.length);
      populatePlainSurface(m);
      const expected = serializeSurfaceToRaw(surface, m, { isHeading: isEffectiveHeading() });
      const ops = trackChanges.computeOps(baseBody, m.body);
      renderTcOpsIntoSurface(m, ops);
      const actual = serializeSurfaceToRaw(surface, m, { isHeading: isEffectiveHeading() });
      if (actual !== expected) {
        const coarse = [];
        if (baseBody && baseBody !== m.body) coarse.push({ kind: 'del', text: baseBody });
        if (m.body) coarse.push({ kind: baseBody === m.body ? 'eq' : 'add', text: m.body });
        renderTcOpsIntoSurface(m, coarse);
        if (serializeSurfaceToRaw(surface, m, { isHeading: isEffectiveHeading() }) !== expected) {
          populatePlainSurface(m);
        }
      }
    };

    populateSurface(meta);

    surface.addEventListener('input', syncNow);
    surface.addEventListener('mousedown', (e) => {
      const chip = e.target && e.target.closest ? e.target.closest('.wys-chip') : null;
      if (chip && surface.contains(chip) && (chip.dataset.wysKind === 'math' || chip.dataset.wysKind === 'docx-math' || chip.dataset.wysKind === 'tc-del')) {
        e.preventDefault();
      }
    });
    surface.addEventListener('click', (e) => {
      const chip = e.target && e.target.closest ? e.target.closest('.wys-chip') : null;
      if (!chip || !surface.contains(chip)) {
        if (mathPop.isOpen()) mathPop.close({ revert: false, focusSurface: false });
        return;
      }
      if (chip.dataset.wysKind === 'math') {
        e.preventDefault(); e.stopPropagation();
        mathPop.openForMathChip(chip, { isNew: false });
      } else if (chip.dataset.wysKind === 'docx-math') {
        e.preventDefault(); e.stopPropagation();
        mathPop.openForDocxChip(chip);
      } else if (mathPop.isOpen()) {
        mathPop.close({ revert: false, focusSurface: false });
      }
    });

    let committingFromKey = false;
    const flushAndCommitFromKey = (saveNow) => {
      if (!mathPop.isOpen() && !mathPop.isCommitting()) {
        syncNow();
        onCommit(saveNow);
        return;
      }
      if (committingFromKey) return;
      committingFromKey = true;
      const p = Promise.resolve(mathPop.flushBeforeCommit()).then((ok) => {
        if (ok && surface.isConnected) {
          syncNow();
          onCommit(saveNow);
        }
      }).finally(() => {
        committingFromKey = false;
      });
      if (typeof onTrackCommit === 'function') onTrackCommit(p);
    };

    surface.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (typeof onKeyDown === 'function' && onKeyDown(e) === true) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'b') { e.preventDefault(); e.stopPropagation(); applyFormat('bold'); return; }
        if (k === 'i') { e.preventDefault(); e.stopPropagation(); applyFormat('italic'); return; }
        if (k === 's' && commitOnSave !== false) { e.preventDefault(); e.stopPropagation(); flushAndCommitFromKey(true); return; }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation(); flushAndCommitFromKey(false); return;
      }
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (mathPop.isOpen()) mathPop.close({ revert: true, focusSurface: true });
        else onCancel();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        if (isSingleLineMode()) return;
        insertPlainTextAtCaret(surface, '\n');
        syncNow();
      }
    });

    const handleCopyOrCut = (e, isCut) => {
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.rangeCount === 0) return;
      const rawRange = sel.getRangeAt(0);
      if (rawRange.collapsed || !surface.contains(rawRange.commonAncestorContainer)) return;
      const range = rawRange.cloneRange();
      const startChip = findAncestorChip(range.startContainer, surface);
      if (startChip) range.setStartBefore(startChip);
      const endChip = findAncestorChip(range.endContainer, surface);
      if (endChip) range.setEndAfter(endChip);
      const frag = range.cloneContents();
      const plainText = serializeChildNodes(frag.childNodes, meta.kind, false);
      const cd = e && e.clipboardData;
      if (cd || isCut) e.preventDefault();
      if (cd) {
        cd.setData('text/plain', plainText);
        if (isDocx) {
          const chips = collectDocxMathChips(frag);
          const items = [];
          for (const ch of chips) {
            const tok = String((ch.dataset && ch.dataset.wysToken) || '');
            if (!tok) continue;
            const info = lookupDocxMathInfo(tok, ctx);
            items.push({
              bodyIndex: info.bodyIndex,
              placeholder: info.placeholder || tok,
              latex: info.latex || '',
              latexToken: tok,
              mathml: info.mathml || '',
              ommlXml: info.ommlXml || '',
            });
          }
          const safeDocPath = String(docPath || '');
          if (items.length > 0) {
            try { cd.setData('application/x-paperpane-docx-math', JSON.stringify({ plainText, docPath: safeDocPath, items })); } catch {}
          }
          if (onCopyDocxSelection) onCopyDocxSelection({ plainText, docPath: safeDocPath, items });
        }
      }
      if (isCut) {
        range.deleteContents();
        const collapsed = range.cloneRange();
        collapsed.collapse(true);
        sel.removeAllRanges();
        sel.addRange(collapsed);
        syncNow();
      }
    };

    surface.addEventListener('copy', (e) => handleCopyOrCut(e, false));
    surface.addEventListener('cut', (e) => handleCopyOrCut(e, true));

    surface.addEventListener('paste', (e) => {
      if (isDocx && onDocxPaste) {
        const handled = onDocxPaste(e, (textWithTokens) => {
          const range = getSafeRangeInSurface(surface);
          range.deleteContents();
          const frag = document.createDocumentFragment();
          appendDocxPasteTokens(frag, textWithTokens, ctx, { collapseNewlines: isSingleLineMode() });
          const last = frag.lastChild;
          range.insertNode(frag);
          if (last) {
            const sel = window.getSelection ? window.getSelection() : null;
            if (sel) {
              const r = document.createRange();
              r.setStartAfter(last);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
            }
          }
          syncNow();
        });
        if (handled) return;
      }
      const cd = e && e.clipboardData;
      if (!cd) return;
      e.preventDefault();
      let plain = String(cd.getData('text/plain') || '').replace(/\r\n/g, '\n');
      if (isSingleLineMode()) plain = plain.replace(/\n+/g, ' ');
      insertPlainTextAtCaret(surface, plain);
      syncNow();
    });

    surface.addEventListener('drop', (e) => {
      e.preventDefault();
      const dt = e && e.dataTransfer;
      if (!dt) return;
      let plain = String(dt.getData('text/plain') || '').replace(/\r\n/g, '\n');
      if (!plain) return;
      if (isSingleLineMode()) plain = plain.replace(/\n+/g, ' ');
      if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
        try {
          let r = null;
          if (typeof document.caretRangeFromPoint === 'function') {
            r = document.caretRangeFromPoint(e.clientX, e.clientY);
          } else if (typeof document.caretPositionFromPoint === 'function') {
            const cp = document.caretPositionFromPoint(e.clientX, e.clientY);
            if (cp && cp.offsetNode) {
              r = document.createRange();
              r.setStart(cp.offsetNode, cp.offset);
              r.collapse(true);
            }
          }
          if (r && surface.contains(r.startContainer)) {
            const chip = findAncestorChip(r.startContainer, surface);
            if (chip) r.setStartAfter(chip);
            r.collapse(true);
            const sel = window.getSelection ? window.getSelection() : null;
            if (sel) {
              sel.removeAllRanges();
              sel.addRange(r);
            }
          }
        } catch {}
      }
      insertPlainTextAtCaret(surface, plain);
      syncNow();
    });

    const applyFormat = (kind) => {
      const splitLines = meta.kind === 'md';
      if (kind === 'bold') {
        toggleInlineTag(surface, isDocx ? 'b' : 'strong', ['B', 'STRONG'], '加粗文字', { splitLines });
        syncNow();
      } else if (kind === 'italic') {
        toggleInlineTag(surface, isDocx ? 'i' : 'em', ['I', 'EM'], '斜体文字', { splitLines });
        syncNow();
      } else if (kind === 'sup' && isDocx) {
        toggleInlineTag(surface, 'sup', ['SUP'], '2');
        syncNow();
      } else if (kind === 'sub' && isDocx) {
        toggleInlineTag(surface, 'sub', ['SUB'], '1');
        syncNow();
      } else if (kind === 'code' && !isDocx) {
        toggleInlineTag(surface, 'code', ['CODE'], 'code', { splitLines });
        syncNow();
      } else if (kind === 'math' && (!isDocx || (docxInlineLatex && typeof onAllocDocxMathToken !== 'function'))) {
        const range = getSafeRangeInSurface(surface);
        const selTex = sanitizeMathInput(range.toString(), '$');
        const initTex = selTex || 'x';
        range.deleteContents();
        const chip = makeMathChip(initTex, '$', ctx);
        range.insertNode(chip);
        syncNow();
        mathPop.openForMathChip(chip, { isNew: !selTex });
      } else if (kind === 'math' && isDocx && typeof onAllocDocxMathToken === 'function') {
        const range = getSafeRangeInSurface(surface);
        const selTex = sanitizeMathInput(range.toString(), '$');
        const initTex = selTex || 'x';
        const token = onAllocDocxMathToken();
        if (!token) {
          if (typeof onError === 'function') {
            onError('单段最多支持同时修改/插入 32 个公式，请先点击「完成」保存后再继续');
          }
          return;
        }
        range.deleteContents();
        const chip = makeDocxMathChip(token, ctx);
        chip.dataset.wysLatex = initTex;
        chip.innerHTML = ctx.renderInlineMathHtml(initTex);
        range.insertNode(chip);
        syncNow();
        mathPop.openForDocxChip(chip, { isNew: true, initialLatex: initTex });
      }
    };

    const syncFromRaw = (nextRaw, nextRole) => {
      const nextMeta = analyzeBlockForWysiwyg({ ...block, raw: nextRaw }, { isDocx, isTex, allowInlineLatexInDocx: docxInlineLatex });
      if (!nextMeta) return false;
      mathPop.close({ revert: false, focusSurface: false });
      meta = nextMeta;
      if (nextRole !== undefined) curRole = nextRole;
      populateSurface(meta);
      return true;
    };

    const updateRoleClass = (nextRole) => {
      curRole = nextRole || '';
      const curRaw = serializeSurfaceToRaw(surface, meta, { isHeading: isEffectiveHeading() });
      const bodyTxt = meta.prefix ? curRaw.slice(meta.prefix.length) : curRaw;
      surface.className = computeSurfaceClass(meta, curRole, bodyTxt);
      surface.setAttribute('aria-multiline', isEffectiveHeading() ? 'false' : 'true');
    };

    const focus = (clickPt) => {
      surface.focus();
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel) return;
      if (clickPt && typeof clickPt.x === 'number' && typeof clickPt.y === 'number') {
        try {
          let r = null;
          if (typeof document.caretRangeFromPoint === 'function') {
            r = document.caretRangeFromPoint(clickPt.x, clickPt.y);
          } else if (typeof document.caretPositionFromPoint === 'function') {
            const cp = document.caretPositionFromPoint(clickPt.x, clickPt.y);
            if (cp && cp.offsetNode) {
              r = document.createRange();
              r.setStart(cp.offsetNode, cp.offset);
              r.collapse(true);
            }
          }
          if (r && surface.contains(r.startContainer)) {
            const chip = findAncestorChip(r.startContainer, surface);
            if (chip) r.setStartAfter(chip);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            return;
          }
        } catch {}
      }
      const endR = document.createRange();
      endR.selectNodeContents(surface);
      endR.collapse(false);
      sel.removeAllRanges();
      sel.addRange(endR);
    };

    const insertRawAtCaret = (rawText) => {
      let s = String(rawText ?? '').replace(/\r\n/g, '\n');
      if (!s) return false;
      if (isEffectiveHeading()) s = s.replace(/\n+/g, ' ');
      if (mathPop.isOpen()) mathPop.close({ revert: true, focusSurface: false });
      const frag = buildEditableFragment(s);
      const last = frag.lastChild;
      if (!last) return false;
      const range = getSafeRangeInSurface(surface);
      range.deleteContents();
      range.insertNode(frag);
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel) {
        const r = document.createRange();
        r.setStartAfter(last);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      surface.focus();
      syncNow();
      return true;
    };

    const resolveTcHunk = (action, delEl, addEl) => {
      if (mathPop.isOpen()) mathPop.close({ revert: true, focusSurface: false });
      const hasDel = Boolean(delEl && delEl.isConnected && surface.contains(delEl));
      const hasAdd = Boolean(addEl && addEl.isConnected && surface.contains(addEl));
      if (!hasDel && !hasAdd) return false;
      const anchorEl = hasDel ? delEl : addEl;
      const parent = anchorEl.parentNode;
      if (!parent) return false;
      let caretTarget = null;
      const fallbackPrev = anchorEl.previousSibling;

      if (action === 'restore' && hasDel) {
        const frag = buildEditableFragment(delEl.dataset.wysRaw || '');
        caretTarget = frag.lastChild;
        parent.insertBefore(frag, delEl);
        delEl.remove();
        if (hasAdd) addEl.remove();
      } else if (action === 'accept-add') {
        if (hasDel) delEl.remove();
        if (hasAdd) {
          caretTarget = addEl.lastChild;
          unwrapElement(addEl);
        }
      } else if (action === 'drop') {
        if (hasDel) delEl.remove();
        if (hasAdd) addEl.remove();
      } else {
        return false;
      }

      const sel = window.getSelection ? window.getSelection() : null;
      if (sel) {
        const r = document.createRange();
        if (caretTarget && surface.contains(caretTarget)) {
          r.setStartAfter(caretTarget);
        } else if (fallbackPrev && surface.contains(fallbackPrev)) {
          r.setStartAfter(fallbackPrev);
        } else {
          r.selectNodeContents(surface);
          r.collapse(true);
        }
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      surface.focus();
      syncNow();
      return true;
    };

    const refreshTrackChanges = () => {
      if (!trackChanges) return false;
      const curRaw = serializeSurfaceToRaw(surface, meta, { keepEmptyAffixes: true, isHeading: isEffectiveHeading() });
      return syncFromRaw(curRaw);
    };

    const openMathChipAt = (chipIdx = 0) => {
      const chips = surface.querySelectorAll('.wys-docx-math-chip, .wys-math-chip');
      const idx = Number.isInteger(chipIdx) && chipIdx >= 0 ? chipIdx : 0;
      const chip = chips[idx] || chips[0];
      if (!chip) return false;
      if (chip.dataset.wysKind === 'docx-math') mathPop.openForDocxChip(chip);
      else if (chip.dataset.wysKind === 'math') mathPop.openForMathChip(chip, { isNew: false });
      else return false;
      return true;
    };

    const destroy = () => {
      mathPop.close({ revert: false, focusSurface: false });
      if (popoverHost && mathPop.el && mathPop.el.parentNode === popoverHost) {
        popoverHost.removeChild(mathPop.el);
      }
    };

    wrap.appendChild(surface);
    if (popoverHost && typeof popoverHost.appendChild === 'function') {
      popoverHost.appendChild(mathPop.el);
    } else {
      wrap.appendChild(mathPop.el);
    }

    return {
      el: wrap,
      surfaceEl: surface,
      popEl: mathPop.el,
      applyFormat,
      syncFromRaw,
      updateRoleClass,
      focus,
      insertRawAtCaret,
      resolveTcHunk,
      refreshTrackChanges,
      openMathChipAt,
      destroy,
      isPopOpen: () => mathPop.isOpen(),
      isPopCommitting: () => mathPop.isCommitting(),
      flushPopBeforeCommit: () => mathPop.flushBeforeCommit(),
      closePop: (closeOpts) => mathPop.close({ revert: false, focusSurface: false, ...(closeOpts || {}) }),
      getSerialized: () => serializeSurfaceToRaw(surface, meta, { isHeading: isSingleLineMode() }),
      getSourceText: () => serializeSurfaceToRaw(surface, meta, { keepEmptyAffixes: true, isHeading: isSingleLineMode() }),
    };
  }

  window.PaperPaneWysiwyg = {
    analyzeBlockForWysiwyg,
    buildMathSymbolRibbon,
    createWysiwygController,
    serializeSurfaceToRaw,
  };
})();
