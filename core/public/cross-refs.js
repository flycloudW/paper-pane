(function () {
  'use strict';

  const IS_MAC = typeof navigator !== 'undefined'
    && /mac|iphone|ipad|ipod/i.test(String(navigator.platform || navigator.userAgent || ''));
  const MOD_LABEL = IS_MAC ? 'Cmd' : 'Ctrl';

  const FULLWIDTH_MAP = {
    '０': '0', '１': '1', '２': '2', '３': '3', '４': '4',
    '５': '5', '６': '6', '７': '7', '８': '8', '９': '9',
    '．': '.', '－': '-', '–': '-', '—': '-', '−': '-', '﹣': '-',
  };

  function normalizeRefNum(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/[０-９．－–—−﹣]/g, (ch) => FULLWIDTH_MAP[ch] || ch);
    s = s.replace(/[Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    s = s.replace(/\s*([-./])\s*/g, '$1').replace(/\s+/g, '');
    return s.toUpperCase();
  }

  function cleanPreview(raw, maxLen = 80) {
    let s = String(raw || '')
      .replace(/\\label\s*\{[^}]*\}/g, '')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      .replace(/\*\*|__/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length > maxLen) s = `${s.slice(0, maxLen - 1).trimEnd()}…`;
    return s;
  }

  function stripLeadMarkers(raw) {
    return String(raw || '')
      .trim()
      .replace(/^(?:\*\*|__|<\/?(?:b|i|strong|em)>)+/gi, '')
      .replace(/(?:\*\*|__|<\/?(?:b|i|strong|em)>)+$/gi, '')
      .replace(/<\/?(?:b|i|strong|em|sup|sub)>/gi, '')
      .trim();
  }

  function isProseLeadIn(plain) {
    const t = String(plain || '').trim();
    if (!t) return true;
    if (t.length > 120 || /[。！？!?]$/.test(t) || t.includes('。')) return true;
    return /^(?:图|表)\s*[A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*(?:\s*[（(][A-Za-z0-9,，\-–—\s]{1,12}[)）])?\s*(?:(?:展示|给出|列出|对比|表明|说明|描绘|统计|反映|显示|总结|比较|验证|呈现|刻画|归纳|揭示|体现|绘制|分析|汇总|记录)了?|所示|可见|可以看出|中(?:展示|给出|列出|表明|可见|所示|可以看出|包含|，|的)|为(?:了|此|如下|本文)|是|与|和|分别)/.test(t);
  }

  function extractTexCommandArg(str, cmdName) {
    const src = String(str || '');
    const re = new RegExp(`\\\\${cmdName}\\*?(?:\\s*\\[[^\\]]*\\])?\\s*\\{`);
    const m = re.exec(src);
    if (!m) return '';
    let depth = 0;
    const start = m.index + m[0].length - 1;
    for (let i = start; i < src.length; i++) {
      if (src[i] === '\\') { i++; continue; }
      if (src[i] === '{') depth++;
      else if (src[i] === '}') {
        depth--;
        if (depth === 0) return src.slice(start + 1, i).trim();
      }
    }
    return '';
  }

  function extractTexLabels(raw) {
    const out = [];
    const s = String(raw || '');
    const re = /\\label\s*\{([^}]+)\}/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const lbl = m[1].trim();
      if (lbl && !out.includes(lbl)) out.push(lbl);
    }
    return out;
  }

  const CN_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  function parseCnChapterNum(s) {
    const t = String(s || '').trim();
    if (!t) return '';
    if (t === '十') return '10';
    if (t.length === 1 && CN_NUM[t]) return String(CN_NUM[t]);
    const m = t.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
    if (!m) return '';
    const tens = m[1] ? CN_NUM[m[1]] : 1;
    const ones = m[2] ? CN_NUM[m[2]] : 0;
    return String(tens * 10 + ones);
  }

  const FIG_CAP_RE = /^\s*(?:图\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)|(?:Fig\.?|Figure)\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*))(?:\s|$|[：:.、，,（(])/i;
  const FIG_CAP_STRICT_CJK_RE = /^\s*(?:图\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)|(?:Fig\.?|Figure)\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*))(?:\s|$|[：:.、，,（(]|[\u4e00-\u9fff])/i;
  const TAB_CAP_RE = /^\s*(?:表\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)|Table\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*))(?:\s|$|[：:.、，,（(])/i;
  const TAB_CAP_STRICT_CJK_RE = /^\s*(?:表\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)|Table\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*))(?:\s|$|[：:.、，,（(]|[\u4e00-\u9fff])/i;

  function extractEqTags(blk, autoEqNum) {
    const found = [];
    const seen = new Map();
    const pushTag = (rawTag, prio) => {
      const stripped = String(rawTag || '').trim().replace(/^[(\uff08]+|[)\uff09]+$/g, '').trim();
      const num = normalizeRefNum(stripped);
      if (!num || !/^[A-Z]?\d+(?:[-.]\d+)*$/.test(num)) return;
      const prev = seen.get(num);
      if (prev === undefined) {
        const entry = { num, prio };
        seen.set(num, entry);
        found.push(entry);
      } else if (prio > prev.prio) {
        prev.prio = prio;
      }
    };
    if (blk.tag) pushTag(blk.tag, 3);
    const sources = [String(blk.raw || ''), String(blk.latex || '')];
    for (const src of sources) {
      if (!src) continue;
      const tagRe = /\\tag\*?\s*\{([^{}]+)\}/g;
      let m;
      while ((m = tagRe.exec(src)) !== null) pushTag(m[1], 3);
    }
    if (!found.length) {
      const rawTrim = String(blk.raw || '').trim();
      const inner = rawTrim
        .replace(/^(?:\$\$|\\\[)/, '')
        .replace(/(?:\$\$|\\\])$/, '')
        .trim();
      for (const cand of [rawTrim, inner]) {
        const tm = cand.match(/(?:^|[\s\\])(?:quad|qquad)?\s*[(\uff08]\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)\s*[)\uff09]\s*$/);
        if (tm && tm[1]) pushTag(tm[1], 2);
      }
    }
    if (!found.length && Number(autoEqNum) > 0) pushTag(String(autoEqNum), 1);
    return found;
  }

  function extractHeadingMeta(blk, docKind) {
    const raw = String(blk.raw || '').trim();
    let lvl = Number(blk.level) || 0;
    let body = raw;
    const mdM = raw.match(/^(#{1,6})\s+([\s\S]*)$/);
    if (mdM) {
      if (!lvl) lvl = mdM[1].length;
      body = mdM[2].trim();
    } else if (docKind === 'tex' || /^\\(?:chapter|section|subsection|subsubsection|paragraph)\b/.test(raw)) {
      const tm = raw.match(/^\\(chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{/);
      if (tm) {
        const lvlMap = { chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5 };
        if (!lvl) lvl = lvlMap[tm[1]] || 2;
        body = extractTexCommandArg(raw, tm[1]) || body;
      }
    }
    const clean = cleanPreview(body, 120);
    const isRefHeading = /(?:参考文献|\b(?:references|bibliography)\b)/i.test(clean);
    let num = '';
    const chArM = clean.match(/^第\s*([\d０-９]+(?:[.．][\d０-９]+)*)\s*[章节]/);
    if (chArM) {
      num = normalizeRefNum(chArM[1]);
    } else {
      const chCnM = clean.match(/^第\s*([一二三四五六七八九十]+)\s*章/);
      if (chCnM) {
        num = parseCnChapterNum(chCnM[1]);
      } else {
        const numM = clean.match(/^([\d０-９]{1,3}(?:[.．][\d０-９]{1,3})*)(?=\s|$|[.．、：:]|[\u4e00-\u9fff])(?![\d０-９]*(?:年|月|日|%))/);
        if (numM) num = normalizeRefNum(numM[1]);
      }
    }
    return { level: lvl || 2, clean, num, isRefHeading };
  }

  function buildCrossRefIndex(blocks, eqNums = [], docKind = 'md') {
    const byKey = new Map();
    const byLabel = new Map();
    const keyPrio = new Map();
    const labelPrio = new Map();
    const list = Array.isArray(blocks) ? blocks : [];

    const regKey = (key, target, prio) => {
      if (!key) return;
      const cur = keyPrio.get(key) || 0;
      if (!byKey.has(key) || prio > cur) {
        byKey.set(key, target);
        keyPrio.set(key, prio);
      }
    };
    const regLabel = (lbl, target, prio) => {
      const k = String(lbl || '').trim();
      if (!k) return;
      const cur = labelPrio.get(k) || 0;
      if (!byLabel.has(k) || prio > cur) {
        byLabel.set(k, target);
        labelPrio.set(k, prio);
      }
    };

    let inRefSection = false;
    let refHeadingLevel = 0;
    let bibSeq = 0;
    let refListSeq = 0;

    for (let idx = 0; idx < list.length; idx++) {
      const blk = list[idx];
      if (!blk || typeof blk !== 'object') continue;
      const raw = String(blk.raw || '');
      const type = String(blk.type || 'paragraph');
      if (type === 'code' || type === 'hr' || type === 'texmeta') continue;

      const labels = extractTexLabels(raw + (blk.latex ? `\n${blk.latex}` : ''));

      if (type === 'heading') {
        const hm = extractHeadingMeta(blk, docKind);
        if (hm.isRefHeading) {
          inRefSection = true;
          refHeadingLevel = hm.level;
        } else if (inRefSection && hm.level <= refHeadingLevel) {
          inRefSection = false;
        }
        const target = { idx, kind: 'sec', num: hm.num, label: labels[0] || '', preview: cleanPreview(hm.clean) };
        if (hm.num) regKey(`sec:${hm.num}`, target, 3);
        labels.forEach((l) => regLabel(l, { ...target, label: l }, 3));
        continue;
      }

      if (type === 'math') {
        const tags = extractEqTags(blk, Array.isArray(eqNums) ? eqNums[idx] : 0);
        const bodyPrev = cleanPreview(blk.latex || raw.replace(/^\$\$|\$\$$/g, ''), 64);
        const primaryNum = tags[0] ? tags[0].num : '';
        const basePrev = primaryNum ? `式 (${primaryNum}) ${bodyPrev}` : `公式 ${bodyPrev}`;
        tags.forEach(({ num, prio }) => {
          regKey(`eq:${num}`, { idx, kind: 'eq', num, label: labels[0] || '', preview: cleanPreview(`式 (${num}) ${bodyPrev}`) }, prio);
        });
        labels.forEach((l) => {
          regLabel(l, { idx, kind: 'eq', num: primaryNum, label: l, preview: cleanPreview(basePrev) }, 3);
        });
        continue;
      }

      if (type === 'image') {
        let capTxt = '';
        let prio = 2;
        if (docKind === 'tex') {
          capTxt = extractTexCommandArg(raw, 'caption');
          if (capTxt) prio = 3;
        } else if (blk.imageAlt) {
          capTxt = String(blk.imageAlt);
        } else {
          const am = raw.trim().match(/^!\[([^\]]+)\]\(/);
          if (am) capTxt = am[1];
        }
        const plainCap = stripLeadMarkers(capTxt);
        const fm = plainCap.match(FIG_CAP_STRICT_CJK_RE);
        const num = fm ? normalizeRefNum(fm[1] || fm[2]) : '';
        const target = { idx, kind: 'fig', num, label: labels[0] || '', preview: cleanPreview(plainCap || `图 ${num || idx + 1}`) };
        if (num) regKey(`fig:${num}`, target, prio);
        labels.forEach((l) => regLabel(l, { ...target, label: l }, 3));
        continue;
      }

      if (type === 'table') {
        const capTxt = docKind === 'tex' ? extractTexCommandArg(raw, 'caption') : '';
        const plainCap = stripLeadMarkers(capTxt);
        const tm = plainCap.match(TAB_CAP_STRICT_CJK_RE);
        const num = tm ? normalizeRefNum(tm[1] || tm[2]) : '';
        const target = { idx, kind: 'tab', num, label: labels[0] || '', preview: cleanPreview(plainCap || `表 ${num || idx + 1}`) };
        if (num) regKey(`tab:${num}`, target, 3);
        labels.forEach((l) => regLabel(l, { ...target, label: l }, 3));
        continue;
      }

      const plain = stripLeadMarkers(raw);
      if (type === 'caption' || type === 'paragraph') {
        const prevType = idx > 0 && list[idx - 1] ? list[idx - 1].type : '';
        const nextType = idx + 1 < list.length && list[idx + 1] ? list[idx + 1].type : '';
        const figRe = type === 'caption' ? FIG_CAP_STRICT_CJK_RE : FIG_CAP_RE;
        const tabRe = type === 'caption' ? TAB_CAP_STRICT_CJK_RE : TAB_CAP_RE;
        const fm = plain.match(figRe);
        if (fm) {
          const adjImg = prevType === 'image' || nextType === 'image';
          if (type === 'caption' || (!isProseLeadIn(plain) && (adjImg || plain.length <= 90))) {
            const num = normalizeRefNum(fm[1] || fm[2]);
            const prio = type === 'caption' ? 3 : (adjImg ? 2 : 1);
            const target = { idx, kind: 'fig', num, label: labels[0] || '', preview: cleanPreview(plain) };
            regKey(`fig:${num}`, target, prio);
            labels.forEach((l) => regLabel(l, { ...target, label: l }, prio));
          }
        }
        const tm = plain.match(tabRe);
        if (tm) {
          const adjTbl = prevType === 'table' || nextType === 'table';
          if (type === 'caption' || (!isProseLeadIn(plain) && (adjTbl || plain.length <= 90))) {
            const num = normalizeRefNum(tm[1] || tm[2]);
            const prio = type === 'caption' ? 3 : (adjTbl ? 2 : 1);
            const target = { idx, kind: 'tab', num, label: labels[0] || '', preview: cleanPreview(plain) };
            regKey(`tab:${num}`, target, prio);
            labels.forEach((l) => regLabel(l, { ...target, label: l }, prio));
          }
        }
        if (labels.length) {
          const fallbackTarget = { idx, kind: 'ref', num: '', label: labels[0], preview: cleanPreview(plain) };
          labels.forEach((l) => regLabel(l, { ...fallbackTarget, label: l }, 1));
        }
      }

      if (type === 'paragraph' || type === 'list' || type === 'blockquote') {
        const lines = raw.split(/\r?\n/);
        let matchedAnyRef = false;
        for (const ln of lines) {
          const tr = stripLeadMarkers(ln);
          if (!tr) continue;
          const bibM = tr.match(/^\\bibitem(?:\[[^\]]*\])?\s*\{([^}]+)\}([\s\S]*)$/);
          if (bibM) {
            matchedAnyRef = true;
            const bKey = bibM[1].trim();
            const seq = String(++bibSeq);
            const prev = cleanPreview(bibM[2] || `[${seq}] ${bKey}`);
            const target = { idx, kind: 'ref', num: seq, label: bKey, preview: prev };
            regKey(`bib:${bKey}`, target, 3);
            regKey(`ref:${seq}`, target, 2);
            regLabel(bKey, target, 3);
            continue;
          }
          const brkRe = inRefSection
            ? /^(?:[-*+]\s+)?(?:\\?\[|［)\s*([\d０-９]+)\s*(?:\\?\]|］)\s*\S/
            : /^(?:[-*+]\s+)?(?:\\?\[|［)\s*([\d０-９]+)\s*(?:\\?\]|］)\s+\S/;
          const brkM = tr.match(brkRe);
          if (brkM) {
            matchedAnyRef = true;
            const num = normalizeRefNum(brkM[1]);
            const target = { idx, kind: 'ref', num, label: '', preview: cleanPreview(tr) };
            regKey(`ref:${num}`, target, inRefSection ? 3 : 2);
            continue;
          }
          if (inRefSection) {
            const ordM = tr.match(/^([\d０-９]+)\.\s+\S/);
            if (ordM) {
              matchedAnyRef = true;
              const num = normalizeRefNum(ordM[1]);
              const target = { idx, kind: 'ref', num, label: '', preview: cleanPreview(tr) };
              regKey(`ref:${num}`, target, 3);
            }
          }
        }
        if (inRefSection && type === 'list' && !matchedAnyRef && plain) {
          const num = String(++refListSeq);
          regKey(`ref:${num}`, { idx, kind: 'ref', num, label: '', preview: cleanPreview(plain) }, 1);
        }
      }
    }

    return { byKey, byLabel, size: byKey.size + byLabel.size };
  }

  const SKIP_ANCESTOR_SEL = [
    '.block-hover-tag', '.blk-drag-handle', '.prop-review-card',
    '.blk-tag-card', '.fig-tag-card', '.blk-tag-banner', '.fig-tag-banner',
    '.fig-tag-ghost', '.fig-tag-editor', '.bm-ribbon', '.bm-note-editor',
    '.soft-unlock-bar', '.block-editor-box', '.paper-img-alt',
    '.paper-math-tag', '.paper-math-spacer',
    'math', '.katex', '.paper-math-inline', '.paper-math-block',
    'code', 'pre', 'a', 'button', 'textarea', 'input', 'select',
    'script', 'style', '.xref-link',
    '[data-fig-ui="1"]', '[data-blk-ui="1"]', '[data-prop-ui="1"]',
    '[data-bm-ui="1"]', '[data-drag-ui="1"]', '[data-visual-only="1"]',
  ].join(', ');

  function collectTextMatches(text, curBlockIdx, index, parentEl) {
    const cands = [];
    const pushIfValid = (start, end, target) => {
      if (!target || target.idx === curBlockIdx || end <= start) return;
      cands.push({ start, end, target });
    };
    const lookupKey = (prefix, rawNum) => {
      const n = normalizeRefNum(rawNum);
      return n ? index.byKey.get(`${prefix}:${n}`) : null;
    };

    const figRe = /(?:图\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)(?:\s*[（(][a-zA-Z0-9,，\-–—\s]{1,12}[)）])?|\b(?:Fig\.?|Figure)\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*)(?:\s*\([a-zA-Z0-9,\-\s]{1,12}\))?)/gi;
    let m;
    while ((m = figRe.exec(text)) !== null) {
      pushIfValid(m.index, m.index + m[0].length, lookupKey('fig', m[1] || m[2]));
    }

    const tabRe = /(?:表\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)|\bTable\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*))/gi;
    while ((m = tabRe.exec(text)) !== null) {
      pushIfValid(m.index, m.index + m[0].length, lookupKey('tab', m[1] || m[2]));
    }

    const eqRe = /(?:(?:公式|式)\s*(?:[（(]\s*([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*)\s*[)）]|([A-Za-zＡ-Ｚａ-ｚ]?[\d０-９]+(?:[-–—−－.．][\d０-９]+)*))|\b(?:Eq\.?|Equation)\s*(?:\(\s*([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*)\s*\)|([A-Za-z]?[\d]+(?:[-–—−－.．][\d]+)*)))/gi;
    while ((m = eqRe.exec(text)) !== null) {
      pushIfValid(m.index, m.index + m[0].length, lookupKey('eq', m[1] || m[2] || m[3] || m[4]));
    }

    const secChRe = /第\s*([\d０-９]+(?:[.．][\d０-９]+)*)\s*[章节]/g;
    while ((m = secChRe.exec(text)) !== null) {
      pushIfValid(m.index, m.index + m[0].length, lookupKey('sec', m[1]));
    }
    const secCnRe = /第\s*([一二三四五六七八九十]+)\s*章/g;
    while ((m = secCnRe.exec(text)) !== null) {
      const n = parseCnChapterNum(m[1]);
      if (n) pushIfValid(m.index, m.index + m[0].length, index.byKey.get(`sec:${n}`));
    }
    const secDotRe = /(?:^|[^\d０-９.．])([\d０-９]+(?:[.．][\d０-９]+)+)\s*节/g;
    while ((m = secDotRe.exec(text)) !== null) {
      const lead = m[0].indexOf(m[1]);
      pushIfValid(m.index + lead, m.index + m[0].length, lookupKey('sec', m[1]));
    }
    const secEnRe = /\b(?:Section|Sec\.?)\s*(\d+(?:\.\d+)*)/gi;
    while ((m = secEnRe.exec(text)) !== null) {
      pushIfValid(m.index, m.index + m[0].length, lookupKey('sec', m[1]));
    }

    const citeRe = /[[\uff3b]([\d０-９]+(?:\s*[-–—−－,，]\s*[\d０-９]+)*)[\]\uff3d]/g;
    while ((m = citeRe.exec(text)) !== null) {
      const innerStart = m.index + 1;
      const numRe = /[\d０-９]+/g;
      let nm;
      while ((nm = numRe.exec(m[1])) !== null) {
        pushIfValid(innerStart + nm.index, innerStart + nm.index + nm[0].length, lookupKey('ref', nm[0]));
      }
    }

    if (index.byLabel.size > 0) {
      const rawRefRe = /\\(?:eq|auto|c|C)?ref\s*\{([^}]+)\}/g;
      while ((m = rawRefRe.exec(text)) !== null) {
        pushIfValid(m.index, m.index + m[0].length, index.byLabel.get(m[1].trim()));
      }
      const rawCiteRe = /\\cite[pt]?\*?(?:\[[^\]]*\])*\s*\{([^}]+)\}/g;
      while ((m = rawCiteRe.exec(text)) !== null) {
        const inner = m[1];
        const base = m.index + m[0].indexOf('{') + 1;
        const keyRe = /[^,\s]+/g;
        let km;
        while ((km = keyRe.exec(inner)) !== null) {
          const t = index.byLabel.get(km[0]) || index.byKey.get(`bib:${km[0]}`);
          pushIfValid(base + km.index, base + km.index + km[0].length, t);
        }
      }
      if (parentEl && parentEl.classList) {
        if (parentEl.classList.contains('tex-ref')) {
          const tm = text.match(/^[\[(]([^\]()]+)[\])]$/);
          if (tm) pushIfValid(0, text.length, index.byLabel.get(tm[1].trim()));
        } else if (parentEl.classList.contains('paper-cite')) {
          const cm = text.match(/^\[([^\]]+)\]$/);
          if (cm) {
            const keyRe = /[^,\s]+/g;
            let km;
            while ((km = keyRe.exec(cm[1])) !== null) {
              const t = index.byLabel.get(km[0]) || index.byKey.get(`bib:${km[0]}`);
              pushIfValid(1 + km.index, 1 + km.index + km[0].length, t);
            }
          }
        }
      }
    }

    if (!cands.length) return cands;
    cands.sort((a, b) => (a.start - b.start) || ((b.end - b.start) - (a.end - a.start)));
    const resolved = [];
    let cursor = 0;
    for (const c of cands) {
      if (c.start >= cursor) {
        resolved.push(c);
        cursor = c.end;
      }
    }
    return resolved;
  }

  function annotateCrossRefs(sheetEl, blocks, index) {
    if (!sheetEl || !index || !index.size || typeof document === 'undefined') return 0;
    const blockEls = sheetEl.querySelectorAll('.paper-block:not(.editing)');
    if (!blockEls.length) return 0;

    const filterFlag = (typeof NodeFilter !== 'undefined')
      ? (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
      : 5;
    const ACCEPT = (typeof NodeFilter !== 'undefined') ? NodeFilter.FILTER_ACCEPT : 1;
    const REJECT = (typeof NodeFilter !== 'undefined') ? NodeFilter.FILTER_REJECT : 2;
    const SKIP = (typeof NodeFilter !== 'undefined') ? NodeFilter.FILTER_SKIP : 3;
    const hintPrefix = `${MOD_LABEL}+左键跳转 → `;
    let count = 0;

    for (let i = 0; i < blockEls.length; i++) {
      const blkEl = blockEls[i];
      if (!blkEl || blkEl.classList.contains('editing')) continue;
      const curIdx = Number(blkEl.dataset.idx);
      if (!Number.isInteger(curIdx)) continue;

      const walker = document.createTreeWalker(blkEl, filterFlag, {
        acceptNode(node) {
          if (node.nodeType === 1) {
            if (node !== blkEl && typeof node.matches === 'function' && node.matches(SKIP_ANCESTOR_SEL)) {
              return REJECT;
            }
            return SKIP;
          }
          if (node.nodeType === 3) {
            return node.nodeValue && node.nodeValue.trim() ? ACCEPT : SKIP;
          }
          return SKIP;
        },
      });

      const textNodes = [];
      let cur;
      while ((cur = walker.nextNode())) textNodes.push(cur);

      for (let t = 0; t < textNodes.length; t++) {
        const tn = textNodes[t];
        const parent = tn.parentNode;
        if (!parent) continue;
        const text = tn.nodeValue || '';
        const hits = collectTextMatches(text, curIdx, index, parent.nodeType === 1 ? parent : null);
        if (!hits.length) continue;

        const frag = document.createDocumentFragment();
        let pos = 0;
        for (let h = 0; h < hits.length; h++) {
          const hit = hits[h];
          if (hit.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, hit.start)));
          const span = document.createElement('span');
          span.className = 'xref-link';
          span.dataset.xrefTarget = String(hit.target.idx);
          span.dataset.xrefKind = hit.target.kind;
          span.title = hintPrefix + (hit.target.preview || '');
          span.textContent = text.slice(hit.start, hit.end);
          frag.appendChild(span);
          pos = hit.end;
          count++;
        }
        if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
        parent.replaceChild(frag, tn);
      }
    }
    return count;
  }

  function isEditableFocus(target) {
    const el = target && target.nodeType === 1 ? target : (target && target.parentElement);
    if (!el) return false;
    if (el.isContentEditable) return true;
    return Boolean(typeof el.closest === 'function' && el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
  }

  function createCrossRefNavigator({ sheetEl, getScrollContainer, onJumpToBlock, onBeforeRestore } = {}) {
    const MAX_STACK = 20;
    const jumpStack = [];
    let currentIndex = { byKey: new Map(), byLabel: new Map(), size: 0 };
    let modActive = false;
    let pillEl = null;
    let pillCountEl = null;

    const hasMod = (e) => (IS_MAC ? Boolean(e && e.metaKey) : Boolean(e && e.ctrlKey));
    const isModKey = (e) => (IS_MAC ? e.key === 'Meta' : e.key === 'Control');

    function setModActive(active) {
      const next = Boolean(active);
      if (modActive === next) return;
      modActive = next;
      if (sheetEl && sheetEl.classList) sheetEl.classList.toggle('is-xref-mod', next);
    }

    function ensurePill() {
      if (pillEl && pillEl.isConnected) return pillEl;
      if (typeof document === 'undefined') return null;
      const sc = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
      const host = (sc && sc.parentElement) || sc;
      if (!host) return null;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'xref-back-pill hidden';
      btn.setAttribute('aria-label', '返回跳转前的位置');
      const arrow = document.createElement('span');
      arrow.className = 'xref-back-arrow';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.textContent = '↩';
      const label = document.createElement('span');
      label.className = 'xref-back-label';
      label.textContent = '返回原位';
      const count = document.createElement('span');
      count.className = 'xref-back-count hidden';
      const kbd = document.createElement('kbd');
      kbd.className = 'xref-back-kbd';
      kbd.textContent = 'Alt+←';
      btn.appendChild(arrow);
      btn.appendChild(label);
      btn.appendChild(count);
      btn.appendChild(kbd);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        goBack();
      });
      host.appendChild(btn);
      pillEl = btn;
      pillCountEl = count;
      return pillEl;
    }

    function updatePill() {
      const btn = jumpStack.length ? ensurePill() : pillEl;
      if (!btn) return;
      const depth = jumpStack.length;
      btn.classList.toggle('hidden', depth === 0);
      if (pillCountEl) {
        pillCountEl.textContent = depth > 1 ? String(depth) : '';
        pillCountEl.classList.toggle('hidden', depth <= 1);
      }
      if (depth > 0) {
        const top = jumpStack[depth - 1];
        btn.title = top && top.label
          ? `返回「${top.label}」所在位置 (Alt+←)`
          : '返回跳转前的位置 (Alt+←)';
      }
    }

    function goBack() {
      if (!jumpStack.length) return false;
      const entry = jumpStack.pop();
      updatePill();
      if (typeof onBeforeRestore === 'function') {
        try { onBeforeRestore(); } catch {}
      }
      const sc = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
      if (sc) sc.scrollTop = Math.max(0, Math.round(Number(entry.scrollTop) || 0));
      if (sheetEl && Number.isInteger(entry.fromIdx) && entry.fromIdx >= 0) {
        const originEl = sheetEl.querySelector(`.paper-block[data-idx="${entry.fromIdx}"]`);
        if (originEl) {
          originEl.classList.remove('prop-jump-highlight', 'sync-flash');
          void originEl.offsetWidth;
          originEl.classList.add('prop-jump-highlight');
        }
      }
      return true;
    }

    function onKeyDown(e) {
      if (isModKey(e) || hasMod(e)) setModActive(true);
      if (
        e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey
        && e.key === 'ArrowLeft'
        && jumpStack.length > 0
        && !isEditableFocus(e.target)
      ) {
        const sc = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
        if (!sc || sc.clientHeight <= 0) return;
        if (typeof document !== 'undefined' && document.querySelector('.modal:not(.hidden), .onb-modal:not(.hidden), .pp-lightbox')) return;
        e.preventDefault();
        e.stopPropagation();
        goBack();
      }
    }

    function onKeyUp(e) {
      if (isModKey(e) || !hasMod(e)) setModActive(false);
    }

    function onWindowBlur() { setModActive(false); }
    function onVisChange() { if (typeof document !== 'undefined' && document.hidden) setModActive(false); }
    function onSheetMouseMove(e) { setModActive(hasMod(e)); }

    function onSheetClick(e) {
      if (!hasMod(e) || e.altKey || e.button !== 0) return;
      const rawT = e.target;
      const el = rawT && rawT.nodeType === 1 ? rawT : (rawT && rawT.parentElement);
      const link = el && typeof el.closest === 'function' ? el.closest('.xref-link') : null;
      if (!link || !sheetEl || !sheetEl.contains(link)) return;
      const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
      if (sel && !sel.isCollapsed) return;
      const targetIdx = Number(link.dataset.xrefTarget);
      if (!Number.isInteger(targetIdx) || targetIdx < 0) return;

      e.preventDefault();
      e.stopPropagation();
      const sc = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
      const fromBlk = typeof link.closest === 'function' ? link.closest('.paper-block[data-idx]') : null;
      const fromIdx = fromBlk ? Number(fromBlk.dataset.idx) : -1;
      const entry = {
        scrollTop: sc ? sc.scrollTop : 0,
        fromIdx: Number.isInteger(fromIdx) ? fromIdx : -1,
        label: (link.textContent || '').trim(),
      };
      const ok = typeof onJumpToBlock === 'function' ? onJumpToBlock(targetIdx) : false;
      if (ok !== false) {
        jumpStack.push(entry);
        while (jumpStack.length > MAX_STACK) jumpStack.shift();
        updatePill();
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keyup', onKeyUp, true);
      window.addEventListener('blur', onWindowBlur);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisChange);
    }
    if (sheetEl) {
      sheetEl.addEventListener('mousemove', onSheetMouseMove, { passive: true });
      sheetEl.addEventListener('click', onSheetClick, true);
    }

    return {
      refresh(blocks, eqNums = [], docKind = 'md') {
        currentIndex = buildCrossRefIndex(blocks, eqNums, docKind);
        if (sheetEl && currentIndex.size > 0) annotateCrossRefs(sheetEl, blocks, currentIndex);
        return currentIndex;
      },
      clearHistory() {
        jumpStack.length = 0;
        updatePill();
      },
      goBack,
      getStackDepth() { return jumpStack.length; },
      getIndex() { return currentIndex; },
      destroy() {
        setModActive(false);
        jumpStack.length = 0;
        if (pillEl && pillEl.parentNode) pillEl.parentNode.removeChild(pillEl);
        pillEl = null;
        pillCountEl = null;
        if (typeof window !== 'undefined') {
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('keyup', onKeyUp, true);
          window.removeEventListener('blur', onWindowBlur);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisChange);
        }
        if (sheetEl) {
          sheetEl.removeEventListener('mousemove', onSheetMouseMove);
          sheetEl.removeEventListener('click', onSheetClick, true);
        }
      },
    };
  }

  window.PaperPaneCrossRefs = {
    normalizeRefNum,
    buildCrossRefIndex,
    annotateCrossRefs,
    createCrossRefNavigator,
  };
})();
