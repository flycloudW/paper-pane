(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const IGNORED_CLASSES = new Set([
    'blk-tag-banner',
    'fig-tag-banner',
    'fig-tag-editor',
    'blk-tag-btn',
    'blk-bm-btn',
    'bm-ribbon',
    'bm-note-editor',
    'block-hover-tag',
    'prop-review-card',
    'block-editor',
    'block-editor-box',
    'soft-unlock-bar',
    'katex-mathml',
    'preview-caret',
  ]);
  const HEADING_SEL = 'h1, h2, h3, h4, h5, h6, .paper-h1, .paper-h2, .paper-h3, .paper-h4';
  const MODAL_GUARD_SEL = '.modal:not(.hidden), .onb-modal:not(.hidden)';
  const TEX_LEVEL_MAP = { chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 4 };
  const SCROLLSPY_OFFSET = 96;
  const MUTATION_DEBOUNCE_MS = 60;
  const PULSE_DURATION_MS = 1100;
  const JUMP_LOCK_MS = 600;

  function clearNode(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function hasIgnoredClass(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.classList) {
      for (const cls of IGNORED_CLASSES) {
        if (node.classList.contains(cls)) return true;
      }
      return false;
    }
    const parts = String(node.className || '').trim().split(/\s+/);
    return parts.some((cls) => IGNORED_CLASSES.has(cls));
  }

  function isInsideIgnoredUi(node, stopEl) {
    let cur = node;
    while (cur && cur !== stopEl) {
      if (hasIgnoredClass(cur)) return true;
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }

  function collectCleanText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.nodeValue ?? node.textContent ?? '');
    if (node.nodeType === 1) {
      if (hasIgnoredClass(node)) return '';
      if (String(node.tagName || '').toUpperCase() === 'BR') return ' ';
    }
    const children = node.childNodes;
    if (children && children.length) {
      let out = '';
      for (let i = 0; i < children.length; i++) out += collectCleanText(children[i]);
      return out;
    }
    return String(node.textContent || '');
  }

  function resolveHeadingLevel(hEl) {
    const tag = String(hEl && hEl.tagName || '').toUpperCase();
    if (/^H[1-6]$/.test(tag)) return Math.min(4, Number(tag.charAt(1)));
    const cls = String(hEl && hEl.className || '');
    const m = cls.match(/\bpaper-h([1-4])\b/);
    return m ? Number(m[1]) : 2;
  }

  function truncateSeg(text, maxLen) {
    const s = String(text || '').trim();
    if (s.length <= maxLen) return s;
    return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }

  function buildCrumbStrings(stack) {
    const n = stack.length;
    const shortParts = stack.map((item, i) => {
      const cap = n === 1 ? 32 : (i === n - 1 ? 24 : 18);
      return truncateSeg(item.text, cap);
    });
    return {
      crumb: shortParts.join(' › '),
      fullCrumb: stack.map((item) => item.text).join(' › '),
    };
  }

  function extractEditingHeading(blockEl, prev) {
    const ta = typeof blockEl.querySelector === 'function' ? blockEl.querySelector('.block-editor-ta') : null;
    if (ta && typeof ta.value === 'string') {
      const raw = ta.value.trim();
      if (raw) {
        let level = prev ? prev.level : 2;
        let body = raw;
        const mdM = raw.match(/^(#{1,6})\s+([\s\S]*)$/);
        const texM = !mdM && raw.match(/^\\(chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{([\s\S]*)\}\s*$/);
        if (mdM) {
          level = Math.min(4, mdM[1].length);
          body = mdM[2];
        } else if (texM) {
          level = TEX_LEVEL_MAP[texM[1]] || 2;
          body = texM[2];
        } else if (typeof blockEl.querySelector === 'function') {
          const roleSel = blockEl.querySelector('.be-role-select');
          const roleM = roleSel && String(roleSel.value || '').match(/^h([1-4])$/i);
          if (roleM) level = Number(roleM[1]);
        }
        const cleaned = body.replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/\s+/g, ' ').trim();
        if (cleaned) return { text: cleaned, level };
      }
    }
    return prev ? { text: prev.text, level: prev.level } : null;
  }

  function extractHeadings(sheetEl, prevHeadings) {
    if (!sheetEl || typeof sheetEl.querySelectorAll !== 'function') return [];
    const prevByBlockIdx = new Map();
    if (Array.isArray(prevHeadings)) {
      for (let i = 0; i < prevHeadings.length; i++) {
        const p = prevHeadings[i];
        if (p && p.blockIdx >= 0) prevByBlockIdx.set(p.blockIdx, p);
      }
    }
    const blocks = sheetEl.querySelectorAll('.paper-block.paper-type-heading');
    const out = [];
    const stack = [];
    for (let i = 0; i < blocks.length; i++) {
      const blockEl = blocks[i];
      if (!blockEl || typeof blockEl.querySelectorAll !== 'function') continue;
      const rawIdx = (blockEl.dataset && blockEl.dataset.idx !== undefined)
        ? blockEl.dataset.idx
        : (typeof blockEl.getAttribute === 'function' ? blockEl.getAttribute('data-idx') : '');
      const parsedIdx = rawIdx !== '' && rawIdx !== null && rawIdx !== undefined ? Number(rawIdx) : NaN;
      const blockIdx = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : -1;

      let text = '';
      let level = 2;
      if (blockEl.classList && blockEl.classList.contains('editing')) {
        const edited = extractEditingHeading(blockEl, prevByBlockIdx.get(blockIdx) || null);
        if (!edited) continue;
        text = edited.text;
        level = edited.level;
      } else {
        const cands = blockEl.querySelectorAll(HEADING_SEL);
        let hEl = null;
        for (let k = 0; k < cands.length; k++) {
          if (!isInsideIgnoredUi(cands[k], blockEl)) {
            hEl = cands[k];
            break;
          }
        }
        if (!hEl) continue;
        text = collectCleanText(hEl).replace(/\s+/g, ' ').trim();
        if (!text) continue;
        level = resolveHeadingLevel(hEl);
      }
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, text });
      const { crumb, fullCrumb } = buildCrumbStrings(stack);
      out.push({ idx: out.length, blockIdx, level, text, el: blockEl, crumb, fullCrumb });
    }
    return out;
  }

  function createSvgIcon(kind) {
    if (typeof document.createElementNS !== 'function') {
      const sp = document.createElement('span');
      sp.className = 'ol-ic';
      sp.setAttribute('aria-hidden', 'true');
      return sp;
    }
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'ol-ic');
    svg.setAttribute('aria-hidden', 'true');
    const add = (tag, attrs) => {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      svg.appendChild(el);
    };
    if (kind === 'search') {
      add('circle', { cx: 7, cy: 7, r: 4.5 });
      add('line', { x1: 10.5, y1: 10.5, x2: 14, y2: 14 });
    } else {
      add('line', { x1: 2.5, y1: 4, x2: 13.5, y2: 4 });
      add('line', { x1: 4.5, y1: 8, x2: 13.5, y2: 8 });
      add('line', { x1: 6.5, y1: 12, x2: 13.5, y2: 12 });
    }
    return svg;
  }

  function buildCrumbBarDom() {
    const bar = document.createElement('div');
    bar.id = 'outlineCrumbBar';
    bar.className = 'outline-crumb-bar hidden';
    bar.setAttribute('role', 'navigation');
    bar.setAttribute('aria-label', '当前章节路径');

    const btn = document.createElement('button');
    btn.id = 'outlineCrumbBtn';
    btn.type = 'button';
    btn.className = 'ol-crumb-btn';
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-controls', 'outlineCrumbMenu');

    const textEl = document.createElement('span');
    textEl.id = 'outlineCrumbText';
    textEl.className = 'ol-crumb-text';
    const caret = document.createElement('span');
    caret.className = 'ol-crumb-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.textContent = '▾';
    btn.appendChild(createSvgIcon('outline'));
    btn.appendChild(textEl);
    btn.appendChild(caret);

    const bmPill = document.createElement('button');
    bmPill.id = 'outlineBookmarkPill';
    bmPill.type = 'button';
    bmPill.className = 'ol-bm-pill hidden';
    bmPill.setAttribute('aria-label', '跳转到上次修改位置');

    const badge = document.createElement('span');
    badge.id = 'outlineCountBadge';
    badge.className = 'ol-count-badge';
    badge.textContent = '0 节 · Ctrl+Shift+O';

    const menu = document.createElement('div');
    menu.id = 'outlineCrumbMenu';
    menu.className = 'ol-crumb-menu hidden';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-label', '搜索并跳转章节');

    const searchWrap = document.createElement('div');
    searchWrap.className = 'ol-search-wrap';
    const searchInput = document.createElement('input');
    searchInput.id = 'outlineSearchInput';
    searchInput.className = 'ol-search-input';
    searchInput.type = 'text';
    searchInput.placeholder = '搜索章节标题…';
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;
    searchInput.setAttribute('aria-label', '搜索章节标题');
    searchWrap.appendChild(createSvgIcon('search'));
    searchWrap.appendChild(searchInput);

    const listEl = document.createElement('div');
    listEl.id = 'outlineCrumbList';
    listEl.className = 'ol-crumb-list';
    listEl.setAttribute('role', 'listbox');
    listEl.setAttribute('aria-label', '章节列表');

    menu.appendChild(searchWrap);
    menu.appendChild(listEl);
    bar.appendChild(btn);
    bar.appendChild(bmPill);
    bar.appendChild(badge);
    bar.appendChild(menu);

    return { bar, btn, textEl, bmPill, badge, menu, searchInput, listEl };
  }

  function buildRailDom(isFixed) {
    const railEl = document.createElement('aside');
    railEl.id = 'outlineRail';
    railEl.className = `outline-rail hidden${isFixed ? ' is-fixed' : ''}`;
    railEl.setAttribute('aria-label', '章节大纲导览轨');

    const ticksEl = document.createElement('div');
    ticksEl.className = 'ol-ticks';
    ticksEl.setAttribute('aria-label', '章节层级刻度');
    ticksEl.title = '悬停预览或点击固定章节大纲';

    const popoverEl = document.createElement('div');
    popoverEl.className = 'ol-popover';
    popoverEl.setAttribute('role', 'dialog');
    popoverEl.setAttribute('aria-label', '章节大纲');

    const head = document.createElement('div');
    head.className = 'ol-pop-head';
    const titleEl = document.createElement('span');
    titleEl.id = 'outlinePopTitle';
    titleEl.className = 'ol-pop-title';
    titleEl.textContent = '章节大纲 (0)';

    const acts = document.createElement('div');
    acts.className = 'ol-pop-acts';
    const pinBtn = document.createElement('button');
    pinBtn.id = 'btnOutlinePin';
    pinBtn.type = 'button';
    pinBtn.className = 'ol-pin-btn';
    pinBtn.setAttribute('aria-pressed', 'false');
    pinBtn.title = '固定章节大纲浮层';
    pinBtn.textContent = '固定';

    const closeBtn = document.createElement('button');
    closeBtn.id = 'btnOutlineClose';
    closeBtn.type = 'button';
    closeBtn.className = 'ol-close-btn';
    closeBtn.title = '收起大纲 (Esc)';
    closeBtn.setAttribute('aria-label', '收起');
    closeBtn.textContent = '✕';

    acts.appendChild(pinBtn);
    acts.appendChild(closeBtn);
    head.appendChild(titleEl);
    head.appendChild(acts);

    const listEl = document.createElement('div');
    listEl.id = 'outlinePopList';
    listEl.className = 'ol-pop-list';
    listEl.setAttribute('aria-label', '章节大纲列表');

    popoverEl.appendChild(head);
    popoverEl.appendChild(listEl);
    railEl.appendChild(ticksEl);
    railEl.appendChild(popoverEl);

    return { railEl, ticksEl, popoverEl, titleEl, pinBtn, closeBtn, listEl };
  }

  function create(rawOpts) {
    const opts = rawOpts || {};
    const paperWrapEl = opts.paperWrapEl || document.getElementById('paperWrap');
    const canvasEl = opts.canvasEl || document.getElementById('paperCanvas');
    const sheetEl = opts.sheetEl || document.getElementById('paperSheet');

    if (!paperWrapEl) {
      return {
        refresh() {},
        clear() {},
        openSearch() { return false; },
        closeAll() {},
        jumpToIndex() { return false; },
        getHeadings() { return []; },
        setBookmark() {},
        destroy() {},
      };
    }

    if (typeof paperWrapEl.__outlineDestroy === 'function') paperWrapEl.__outlineDestroy();
    const prevRail = document.getElementById('outlineRail');
    if (prevRail && typeof prevRail.__outlineDestroy === 'function') prevRail.__outlineDestroy();
    const prevBar = document.getElementById('outlineCrumbBar');
    if (prevBar && typeof prevBar.__outlineDestroy === 'function') prevBar.__outlineDestroy();
    if (prevRail && prevRail.parentNode) prevRail.parentNode.removeChild(prevRail);
    if (prevBar && prevBar.parentNode) prevBar.parentNode.removeChild(prevBar);

    let isFixed = paperWrapEl === document.body || paperWrapEl === document.documentElement;
    if (!isFixed && typeof window.getComputedStyle === 'function') {
      try { isFixed = /^(auto|scroll)$/i.test(window.getComputedStyle(paperWrapEl).overflowY || ''); } catch {}
    }

    const crumb = buildCrumbBarDom();
    const rail = buildRailDom(isFixed);
    if (canvasEl && canvasEl.parentNode === paperWrapEl) {
      paperWrapEl.insertBefore(crumb.bar, canvasEl);
    } else if (paperWrapEl.firstChild) {
      paperWrapEl.insertBefore(crumb.bar, paperWrapEl.firstChild);
    } else {
      paperWrapEl.appendChild(crumb.bar);
    }
    paperWrapEl.appendChild(rail.railEl);

    let headings = [];
    let filteredHeadings = [];
    let tickEls = [];
    let popRowEls = [];
    let menuRowEls = [];
    let activeIdx = -1;
    let bookmark = null;
    let onBookmarkJump = null;
    let lastScrolledActiveIdx = -1;
    let menuFocusIdx = 0;
    let hoverOpen = false;
    let popoverPinned = false;
    let menuOpen = false;
    let destroyed = false;
    let lastSig = '';
    let lastEls = [];
    let leaveTimer = null;
    let mutTimer = null;
    let pulseTimer = null;
    let pulsedEl = null;
    let scrollRaf = 0;
    let scrollRafIsTimeout = false;
    let jumpLockUntil = 0;

    const scheduleRaf = (fn) => {
      if (typeof window.requestAnimationFrame === 'function') {
        scrollRafIsTimeout = false;
        return window.requestAnimationFrame(fn);
      }
      scrollRafIsTimeout = true;
      return setTimeout(fn, 16);
    };
    const cancelRaf = (id) => {
      if (!id) return;
      if (!scrollRafIsTimeout && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      } else {
        clearTimeout(id);
      }
    };

    function clearPulse() {
      clearTimeout(pulseTimer);
      pulseTimer = null;
      if (pulsedEl && pulsedEl.classList) pulsedEl.classList.remove('prop-jump-highlight');
      pulsedEl = null;
    }

    function pulseHeadingEl(el) {
      clearPulse();
      if (!el || !el.classList) return;
      el.classList.remove('prop-jump-highlight', 'sync-flash');
      void el.offsetWidth;
      el.classList.add('prop-jump-highlight');
      pulsedEl = el;
      pulseTimer = setTimeout(() => {
        if (pulsedEl && pulsedEl.classList) pulsedEl.classList.remove('prop-jump-highlight');
        pulsedEl = null;
        pulseTimer = null;
      }, PULSE_DURATION_MS);
    }

    function setBookmark(bm, onJump) {
      if (destroyed) return;
      bookmark = (bm && typeof bm === 'object') ? bm : null;
      onBookmarkJump = typeof onJump === 'function' ? onJump : null;
      crumb.bmPill.classList.add('hidden');
      crumb.bmPill.textContent = '';
      crumb.bmPill.title = '';
      syncRailState();
    }

    function syncRailState() {
      const hasHeadings = headings.length > 0;
      const openNow = hasHeadings && (hoverOpen || popoverPinned);
      rail.railEl.classList.toggle('hidden', !hasHeadings);
      crumb.bar.classList.toggle('hidden', !hasHeadings);
      crumb.btn.classList.toggle('hidden', !hasHeadings);
      crumb.badge.classList.toggle('hidden', !hasHeadings);
      rail.railEl.classList.toggle('is-open', openNow);
      rail.railEl.classList.toggle('is-pinned', popoverPinned);
      rail.pinBtn.classList.toggle('is-pinned', popoverPinned);
      rail.pinBtn.textContent = popoverPinned ? '取消固定' : '固定';
      rail.pinBtn.setAttribute('aria-pressed', popoverPinned ? 'true' : 'false');
      rail.pinBtn.title = popoverPinned ? '取消固定大纲浮层' : '固定章节大纲浮层';
    }

    function syncActiveVisuals() {
      const cur = (activeIdx >= 0 && activeIdx < headings.length) ? headings[activeIdx] : null;
      crumb.textEl.textContent = cur ? cur.crumb : '';
      crumb.btn.title = cur ? cur.fullCrumb : '点击展开章节大纲';
      for (let i = 0; i < tickEls.length; i++) {
        tickEls[i].classList.toggle('is-active', i === activeIdx);
      }
      for (let i = 0; i < popRowEls.length; i++) {
        popRowEls[i].classList.toggle('is-active', i === activeIdx);
      }
      for (let i = 0; i < menuRowEls.length; i++) {
        const idx = Number(menuRowEls[i].dataset.outlineIdx);
        menuRowEls[i].classList.toggle('is-active', idx === activeIdx);
      }
      if (activeIdx >= 0 && activeIdx !== lastScrolledActiveIdx) {
        lastScrolledActiveIdx = activeIdx;
        const activeTick = tickEls[activeIdx];
        if (activeTick && typeof activeTick.scrollIntoView === 'function') {
          const railOverflow = headings.length > 35 || (rail.ticksEl.scrollHeight > rail.ticksEl.clientHeight);
          if (railOverflow) activeTick.scrollIntoView({ block: 'nearest' });
        }
        const activeRow = popRowEls[activeIdx];
        if (activeRow && (hoverOpen || popoverPinned) && typeof activeRow.scrollIntoView === 'function') {
          const popOverflow = headings.length > 35 || (rail.listEl.scrollHeight > rail.listEl.clientHeight);
          if (popOverflow) activeRow.scrollIntoView({ block: 'nearest' });
        }
      }
    }

    function syncMenuFocus(scrollIntoView) {
      for (let i = 0; i < menuRowEls.length; i++) {
        const focused = i === menuFocusIdx;
        menuRowEls[i].classList.toggle('is-focused', focused);
        menuRowEls[i].setAttribute('aria-selected', focused ? 'true' : 'false');
        if (focused && scrollIntoView && typeof menuRowEls[i].scrollIntoView === 'function') {
          menuRowEls[i].scrollIntoView({ block: 'nearest' });
        }
      }
    }

    function buildHeadingRow(h, fromMenu) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `ol-row ol-row-l${h.level}${h.idx === activeIdx ? ' is-active' : ''}`;
      row.dataset.outlineIdx = String(h.idx);
      row.title = h.fullCrumb || h.text;
      if (fromMenu) row.setAttribute('role', 'option');
      const txt = document.createElement('span');
      txt.className = 'ol-row-text';
      txt.textContent = h.text;
      row.appendChild(txt);
      row.onclick = (e) => {
        e.stopPropagation();
        jumpToIndex(h.idx);
        if (fromMenu) {
          closeMenu(false);
        } else if (!popoverPinned) {
          hoverOpen = false;
          syncRailState();
        }
      };
      return row;
    }

    function renderTicksAndPopover() {
      clearNode(rail.ticksEl);
      clearNode(rail.listEl);
      tickEls = [];
      popRowEls = [];
      lastScrolledActiveIdx = -1;
      rail.titleEl.textContent = `章节大纲 (${headings.length})`;
      crumb.badge.textContent = `${headings.length} 节 · Ctrl+Shift+O`;
      for (let i = 0; i < headings.length; i++) {
        const h = headings[i];
        const tick = document.createElement('button');
        tick.type = 'button';
        tick.className = `ol-tick ol-tick-l${h.level}${i === activeIdx ? ' is-active' : ''}`;
        tick.dataset.outlineIdx = String(h.idx);
        tick.title = h.fullCrumb || h.text;
        tick.setAttribute('aria-label', h.text);
        tick.onclick = (e) => {
          e.stopPropagation();
          jumpToIndex(h.idx);
        };
        rail.ticksEl.appendChild(tick);
        tickEls.push(tick);

        const row = buildHeadingRow(h, false);
        rail.listEl.appendChild(row);
        popRowEls.push(row);
      }
    }

    function renderMenuList(rawQuery) {
      const q = String(rawQuery || '').trim().toLowerCase();
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
      if (!tokens.length) {
        filteredHeadings = headings.slice();
      } else {
        const byTitle = headings.filter((h) => {
          const t = h.text.toLowerCase();
          return tokens.every((tok) => t.includes(tok));
        });
        filteredHeadings = byTitle.length
          ? byTitle
          : headings.filter((h) => {
            const hay = `${h.text} ${h.fullCrumb || h.crumb}`.toLowerCase();
            return tokens.every((tok) => hay.includes(tok));
          });
      }

      clearNode(crumb.listEl);
      menuRowEls = [];
      if (!filteredHeadings.length) {
        menuFocusIdx = -1;
        const empty = document.createElement('div');
        empty.className = 'ol-empty';
        empty.textContent = '未找到匹配的章节标题';
        crumb.listEl.appendChild(empty);
        return;
      }
      for (let i = 0; i < filteredHeadings.length; i++) {
        const row = buildHeadingRow(filteredHeadings[i], true);
        crumb.listEl.appendChild(row);
        menuRowEls.push(row);
      }
      if (!tokens.length) {
        const curPos = filteredHeadings.findIndex((h) => h.idx === activeIdx);
        menuFocusIdx = curPos >= 0 ? curPos : 0;
      } else {
        menuFocusIdx = 0;
      }
      syncMenuFocus(false);
    }

    function syncScrollSpy(force) {
      if (!headings.length) return;
      const canvasRect = (canvasEl && typeof canvasEl.getBoundingClientRect === 'function')
        ? canvasEl.getBoundingClientRect()
        : null;
      const canvasIsDocRoot = canvasEl === document.body || canvasEl === document.documentElement;
      const canvasHidden = Boolean(
        canvasEl && (
          (!canvasIsDocRoot && canvasEl.offsetParent === null) ||
          (canvasRect && canvasRect.height === 0)
        )
      );
      if (canvasHidden) {
        const clamped = Math.max(0, Math.min(activeIdx < 0 ? 0 : activeIdx, headings.length - 1));
        if (force || clamped !== activeIdx) {
          activeIdx = clamped;
          syncActiveVisuals();
        }
        return;
      }
      if (Date.now() < jumpLockUntil) {
        if (force) syncActiveVisuals();
        return;
      }
      const canvasTop = canvasRect ? canvasRect.top : 0;
      const atBottom = Boolean(
        canvasEl &&
        Number(canvasEl.scrollTop) > 0 &&
        Number(canvasEl.clientHeight) > 0 &&
        Number(canvasEl.scrollHeight) > 0 &&
        (canvasEl.scrollTop + canvasEl.clientHeight >= canvasEl.scrollHeight - 4)
      );
      if (atBottom && activeIdx >= 0 && activeIdx < headings.length) {
        const curEl = headings[activeIdx].el;
        if (curEl && typeof curEl.getBoundingClientRect === 'function') {
          const curTop = curEl.getBoundingClientRect().top;
          const canvasBottom = (canvasRect && typeof canvasRect.bottom === 'number')
            ? canvasRect.bottom
            : (canvasTop + (canvasRect && canvasRect.height ? canvasRect.height : canvasEl.clientHeight));
          if (curTop >= canvasTop - 8 && curTop <= canvasBottom) {
            if (force) syncActiveVisuals();
            return;
          }
        }
      }
      const threshold = canvasTop + SCROLLSPY_OFFSET;
      let next = 0;
      for (let i = 0; i < headings.length; i++) {
        const el = headings[i].el;
        if (el && typeof el.getBoundingClientRect === 'function') {
          if (el.getBoundingClientRect().top <= threshold) next = i;
        }
      }
      if (force || next !== activeIdx) {
        activeIdx = next;
        syncActiveVisuals();
      }
    }

    function jumpToIndex(i) {
      if (destroyed || !Number.isInteger(i) || i < 0 || i >= headings.length) return false;
      const h = headings[i];
      jumpLockUntil = Date.now() + JUMP_LOCK_MS;
      activeIdx = i;
      syncActiveVisuals();
      if (typeof opts.onBeforeJump === 'function') opts.onBeforeJump();
      if (h.el && typeof h.el.scrollIntoView === 'function') {
        h.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      pulseHeadingEl(h.el);
      return true;
    }

    function closeMenu(restoreFocus) {
      if (!menuOpen) return;
      menuOpen = false;
      crumb.menu.classList.add('hidden');
      crumb.btn.setAttribute('aria-expanded', 'false');
      if (restoreFocus && typeof crumb.btn.focus === 'function') crumb.btn.focus();
    }

    function closePopover() {
      clearTimeout(leaveTimer);
      leaveTimer = null;
      hoverOpen = false;
      popoverPinned = false;
      syncRailState();
    }

    function closeAll() {
      if (destroyed) return;
      closeMenu(false);
      closePopover();
    }

    function openSearch() {
      if (destroyed || !headings.length) return false;
      if (hoverOpen || popoverPinned) closePopover();
      menuOpen = true;
      crumb.menu.classList.remove('hidden');
      crumb.btn.setAttribute('aria-expanded', 'true');
      crumb.searchInput.value = '';
      renderMenuList('');
      if (typeof crumb.searchInput.focus === 'function') crumb.searchInput.focus();
      return true;
    }

    function refresh() {
      if (destroyed) return;
      const next = extractHeadings(sheetEl, headings);
      if (!next.length) {
        if (headings.length || lastSig) {
          headings = [];
          filteredHeadings = [];
          tickEls = [];
          popRowEls = [];
          menuRowEls = [];
          activeIdx = -1;
          lastSig = '';
          lastEls = [];
          clearNode(rail.ticksEl);
          clearNode(rail.listEl);
          clearNode(crumb.listEl);
          crumb.textEl.textContent = '';
          crumb.badge.textContent = '0 节 · Ctrl+Shift+O';
          rail.titleEl.textContent = '章节大纲 (0)';
        }
        closeAll();
        syncRailState();
        return;
      }
      const sig = next.map((h) => `${h.level}\u0001${h.blockIdx}\u0001${h.text}`).join('\u0002');
      const sameEls = next.length === lastEls.length && next.every((h, i) => h.el === lastEls[i]);
      if (sig === lastSig && sameEls) {
        syncScrollSpy(false);
        syncRailState();
        return;
      }
      headings = next;
      lastSig = sig;
      lastEls = next.map((h) => h.el);
      if (activeIdx < 0 || activeIdx >= headings.length) activeIdx = 0;
      renderTicksAndPopover();
      if (menuOpen) renderMenuList(crumb.searchInput.value);
      syncScrollSpy(true);
      syncRailState();
    }

    function clear() {
      if (destroyed) return;
      clearPulse();
      jumpLockUntil = 0;
      lastScrolledActiveIdx = -1;
      headings = [];
      filteredHeadings = [];
      tickEls = [];
      popRowEls = [];
      menuRowEls = [];
      activeIdx = -1;
      lastSig = '';
      lastEls = [];
      clearNode(rail.ticksEl);
      clearNode(rail.listEl);
      clearNode(crumb.listEl);
      crumb.textEl.textContent = '';
      crumb.badge.textContent = '0 节 · Ctrl+Shift+O';
      rail.titleEl.textContent = '章节大纲 (0)';
      bookmark = null;
      onBookmarkJump = null;
      crumb.bmPill.classList.add('hidden');
      crumb.bmPill.textContent = '';
      crumb.bmPill.title = '';
      closeAll();
      syncRailState();
    }

    function getHeadings() {
      return headings.map(({ idx, blockIdx, level, text, el, crumb: c }) => ({
        idx, blockIdx, level, text, el, crumb: c,
      }));
    }

    const toTargetEl = (t) => {
      if (!t) return null;
      if (typeof Element !== 'undefined' ? t instanceof Element : t.nodeType === 1) return t;
      return t.parentElement || null;
    };

    const onRailEnter = () => {
      clearTimeout(leaveTimer);
      if (menuOpen) closeMenu(false);
      hoverOpen = true;
      syncRailState();
    };
    const onRailLeave = () => {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => { hoverOpen = false; syncRailState(); }, 180);
    };
    const onRailFocusIn = () => {
      clearTimeout(leaveTimer);
      if (menuOpen) closeMenu(false);
      hoverOpen = true;
      syncRailState();
    };
    const onRailFocusOut = (e) => {
      if (e && e.relatedTarget && rail.railEl.contains(e.relatedTarget)) return;
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => { hoverOpen = false; syncRailState(); }, 120);
    };
    const onRailClick = (e) => e.stopPropagation();
    const onTicksClick = (e) => {
      e.stopPropagation();
      const tEl = toTargetEl(e.target);
      if (tEl && typeof tEl.closest === 'function' && tEl.closest('.ol-tick')) return;
      popoverPinned = !popoverPinned;
      if (popoverPinned && menuOpen) closeMenu(false);
      if (!popoverPinned) hoverOpen = false;
      syncRailState();
    };
    const onPinClick = (e) => {
      e.stopPropagation();
      popoverPinned = !popoverPinned;
      if (popoverPinned && menuOpen) closeMenu(false);
      syncRailState();
    };
    const onCloseClick = (e) => {
      e.stopPropagation();
      closePopover();
    };

    const onCrumbBarClick = (e) => e.stopPropagation();
    const onCrumbBtnClick = (e) => {
      e.stopPropagation();
      if (menuOpen) closeMenu(false);
      else openSearch();
    };
    const onBmPillClick = (e) => {
      e.stopPropagation();
      if (menuOpen) closeMenu(false);
      if (typeof onBookmarkJump === 'function') onBookmarkJump(bookmark);
    };
    const onSearchInput = () => {
      renderMenuList(crumb.searchInput.value);
    };
    const onSearchKeydown = (e) => {
      if (!menuOpen || !e || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!filteredHeadings.length) return;
        menuFocusIdx = (menuFocusIdx + 1) % filteredHeadings.length;
        syncMenuFocus(true);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!filteredHeadings.length) return;
        menuFocusIdx = (menuFocusIdx - 1 + filteredHeadings.length) % filteredHeadings.length;
        syncMenuFocus(true);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const tEl = toTargetEl(e.target);
        const rowBtn = tEl && typeof tEl.closest === 'function' ? tEl.closest('.ol-row') : null;
        if (rowBtn && rowBtn.dataset && rowBtn.dataset.outlineIdx !== undefined) {
          jumpToIndex(Number(rowBtn.dataset.outlineIdx));
          closeMenu(false);
          return;
        }
        if (!filteredHeadings.length) return;
        const idx = Math.max(0, Math.min(menuFocusIdx, filteredHeadings.length - 1));
        jumpToIndex(filteredHeadings[idx].idx);
        closeMenu(false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      }
    };

    const onUserScrollIntent = () => {
      jumpLockUntil = 0;
    };

    const onCanvasScroll = () => {
      if (destroyed || scrollRaf) return;
      scrollRaf = scheduleRaf(() => {
        scrollRaf = 0;
        if (!destroyed) syncScrollSpy(false);
      });
    };

    const onDocClick = (e) => {
      const target = e && e.target;
      if (menuOpen && (!target || !crumb.bar.contains(target))) {
        closeMenu(false);
      }
    };

    const onDocKeydown = (e) => {
      if (!e || destroyed) return;
      const modalOpen = typeof document.querySelector === 'function' && Boolean(document.querySelector(MODAL_GUARD_SEL));
      if (modalOpen) return;
      const key = String(e.key || '');
      if (key === 'Escape') {
        if (menuOpen) {
          e.preventDefault();
          closeMenu(true);
          return;
        }
        if (popoverPinned || hoverOpen) {
          closePopover();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && key.toLowerCase() === 'o') {
        const wrapIsDocRoot = paperWrapEl === document.body || paperWrapEl === document.documentElement;
        if (!paperWrapEl || (!wrapIsDocRoot && paperWrapEl.offsetParent === null)) return;
        if (!headings.length) return;
        e.preventDefault();
        if (menuOpen) closeMenu(true);
        else openSearch();
      }
    };

    rail.railEl.addEventListener('mouseenter', onRailEnter);
    rail.railEl.addEventListener('mouseleave', onRailLeave);
    rail.railEl.addEventListener('focusin', onRailFocusIn);
    rail.railEl.addEventListener('focusout', onRailFocusOut);
    rail.railEl.addEventListener('click', onRailClick);
    rail.ticksEl.addEventListener('click', onTicksClick);
    rail.pinBtn.addEventListener('click', onPinClick);
    rail.closeBtn.addEventListener('click', onCloseClick);
    crumb.bar.addEventListener('click', onCrumbBarClick);
    crumb.btn.addEventListener('click', onCrumbBtnClick);
    crumb.bmPill.addEventListener('click', onBmPillClick);
    crumb.searchInput.addEventListener('input', onSearchInput);
    crumb.menu.addEventListener('keydown', onSearchKeydown);
    if (canvasEl) {
      canvasEl.addEventListener('scroll', onCanvasScroll, { passive: true });
      canvasEl.addEventListener('wheel', onUserScrollIntent, { passive: true });
      canvasEl.addEventListener('pointerdown', onUserScrollIntent, { passive: true });
      canvasEl.addEventListener('touchstart', onUserScrollIntent, { passive: true });
    }
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onDocKeydown);

    let observer = null;
    if (sheetEl && typeof MutationObserver === 'function') {
      observer = new MutationObserver(() => {
        if (destroyed) return;
        clearTimeout(mutTimer);
        mutTimer = setTimeout(() => {
          mutTimer = null;
          if (!destroyed) refresh();
        }, MUTATION_DEBOUNCE_MS);
      });
      observer.observe(sheetEl, { childList: true, subtree: true, characterData: true });
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      jumpLockUntil = 0;
      clearTimeout(leaveTimer);
      clearTimeout(mutTimer);
      clearPulse();
      cancelRaf(scrollRaf);
      leaveTimer = null;
      mutTimer = null;
      scrollRaf = 0;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      rail.railEl.removeEventListener('mouseenter', onRailEnter);
      rail.railEl.removeEventListener('mouseleave', onRailLeave);
      rail.railEl.removeEventListener('focusin', onRailFocusIn);
      rail.railEl.removeEventListener('focusout', onRailFocusOut);
      rail.railEl.removeEventListener('click', onRailClick);
      rail.ticksEl.removeEventListener('click', onTicksClick);
      rail.pinBtn.removeEventListener('click', onPinClick);
      rail.closeBtn.removeEventListener('click', onCloseClick);
      crumb.bar.removeEventListener('click', onCrumbBarClick);
      crumb.btn.removeEventListener('click', onCrumbBtnClick);
      crumb.bmPill.removeEventListener('click', onBmPillClick);
      crumb.searchInput.removeEventListener('input', onSearchInput);
      crumb.menu.removeEventListener('keydown', onSearchKeydown);
      if (canvasEl) {
        canvasEl.removeEventListener('scroll', onCanvasScroll);
        canvasEl.removeEventListener('wheel', onUserScrollIntent);
        canvasEl.removeEventListener('pointerdown', onUserScrollIntent);
        canvasEl.removeEventListener('touchstart', onUserScrollIntent);
      }
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKeydown);
      if (paperWrapEl.__outlineDestroy === destroy) delete paperWrapEl.__outlineDestroy;
      if (rail.railEl.__outlineDestroy === destroy) delete rail.railEl.__outlineDestroy;
      if (crumb.bar.__outlineDestroy === destroy) delete crumb.bar.__outlineDestroy;
      if (rail.railEl.parentNode) rail.railEl.parentNode.removeChild(rail.railEl);
      if (crumb.bar.parentNode) crumb.bar.parentNode.removeChild(crumb.bar);
      headings = [];
      filteredHeadings = [];
      tickEls = [];
      popRowEls = [];
      menuRowEls = [];
      lastEls = [];
      bookmark = null;
      onBookmarkJump = null;
    }

    paperWrapEl.__outlineDestroy = destroy;
    rail.railEl.__outlineDestroy = destroy;
    crumb.bar.__outlineDestroy = destroy;

    refresh();

    return {
      refresh,
      clear,
      openSearch,
      closeAll,
      jumpToIndex,
      getHeadings,
      setBookmark,
      destroy,
    };
  }

  window.PaperPaneOutline = { create };
})();
