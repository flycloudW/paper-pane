(function () {
  'use strict';

  const {
    TYPE_LABELS, FIG_STATUS_META, DOCX_RICH_HINT_RE,
    isTexPath, parseDocBlocks, parseDocImageMeta, renderDocBlockHtml,
    parseBlocks, spliceBlockText, insertAfterBlockText, deleteBlockText,
    mergeArbitraryParagraphsText, moveBlockText,
    escHtml, renderKatex, renderRichSnippetHtml, stripDisplayMathDelimiters, applyPresetStyle,
    sanitizeDocxMathHtml,
    normRelKey, normalizeBlockRaw, computeBlockAnchor, makeBlockSnippet,
    computeFileBlockAnchors, formatRevisionPrompt,
  } = window.PaperBlocks || {};

  const {
    autoResize, stripUnallocatedPastedMathTokens,
    buildEditorBox, buildFigureTagEditor,
    setLastCopiedDocxMath = () => {},
  } = window.PaperEditorUI || {};

  const INTERACTIVE_BLOCK_UI_SEL = [
    'button', 'a', 'input', 'select', 'textarea',
    '.fig-tag-bar', '.blk-tag-bar', '.fig-tag-banner', '.blk-tag-banner',
    '.fig-tag-ghost', '.fig-tag-editor', '.prop-review-card',
    '.blk-bm-btn', '.bm-ribbon', '.bm-note-editor',
    '.blk-drag-handle', '.block-hover-tag',
    '.block-editor', '.block-editor-box', '.wys-math-pop', '.soft-unlock-bar', '.pp-aigc-pill',
    '[data-fig-ui="1"]', '[data-blk-ui="1"]', '[data-prop-ui="1"]', '[data-bm-ui="1"]', '[data-drag-ui="1"]',
  ].join(', ');

  function createPaperEditor(opts) {
    const {
      container, sheetEl, headerEl, pageBadgeEl, fetchBlobUrl,
      onTextChange, onLiveInput, onEditStateChange, onSaveRequest, onSaveFigureTag, onSaveBlockTag, onCopyPrompt,
      onCopyFormula,
      onSaveBookmark, onClearBookmark,
      onDocxPatch, onConvertDocxLatex, onReadOnlyNotice,
      onAcceptProposal, onRejectProposal, onDismissProposal, onDiscussProposal, onOpenReviewDrawer,
      onStepProposal, onDispatchItem, onDispatchAll, onAfterRender,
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
    let textSelState = null;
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
    const A4_PAGE_WIDTH_PX = 794;
    const MIN_PAPER_SCALE = 0.32;
    const PAPER_ZOOM_STORAGE_KEY = 'pp_paper_zoom_mode_v1';
    const readSavedA4PagedMode = () => {
      try { return localStorage.getItem(A4_PAGED_STORAGE_KEY) !== '0'; } catch { return true; }
    };
    const writeSavedA4PagedMode = (val) => {
      try { localStorage.setItem(A4_PAGED_STORAGE_KEY, val ? '1' : '0'); } catch {}
    };
    const readSavedPaperZoomMode = () => {
      try { return localStorage.getItem(PAPER_ZOOM_STORAGE_KEY) === '100' ? '100' : 'fit'; } catch { return 'fit'; }
    };
    const writeSavedPaperZoomMode = (val) => {
      try { localStorage.setItem(PAPER_ZOOM_STORAGE_KEY, val === '100' ? '100' : 'fit'); } catch {}
    };
    let a4PagedMode = readSavedA4PagedMode();
    let paperZoomMode = readSavedPaperZoomMode();
    let currentFitScale = 1;
    let currentPaperScale = 1;
    let lastAppliedMode = '';
    const undoStack = [];
    const imgCache = new Map();
    const crossRefNav = (window.PaperPaneCrossRefs && typeof window.PaperPaneCrossRefs.createCrossRefNavigator === 'function')
      ? window.PaperPaneCrossRefs.createCrossRefNavigator({
          sheetEl,
          getScrollContainer: () => container,
          onJumpToBlock: (targetIdx) => {
            if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= blocks.length) return false;
            const el = sheetEl.querySelector(`.paper-block[data-idx="${targetIdx}"]`);
            if (!el) return false;
            pulseJumpHighlight(el);
            return true;
          },
          onBeforeRestore: () => clearPendingAnchorLock(),
        })
      : null;

    function syncPagedModeClass() {
      const pageEl = sheetEl && sheetEl.closest ? sheetEl.closest('.paper-page') : null;
      if (pageEl) pageEl.classList.toggle('is-continuous-mode', !a4PagedMode);
    }

    function syncResolvedPagePadX() {
      const pageEl = sheetEl && sheetEl.closest ? sheetEl.closest('.paper-page') : null;
      if (!pageEl || typeof getComputedStyle !== 'function') return;
      const cs = getComputedStyle(pageEl);
      const padL = parseFloat(cs.paddingLeft);
      const padR = parseFloat(cs.paddingRight);
      if (Number.isFinite(padL) && padL > 0) {
        pageEl.style.setProperty('--page-pad-x-px', `${padL.toFixed(2)}px`);
      }
      if (Number.isFinite(padR)) {
        pageEl.classList.toggle('is-narrow-right-margin', padR < 90);
      }
    }

    function applyPaperWrapScale(scale) {
      const effScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
      const wrapEl = (container && container.closest && container.closest('.paper-wrap'))
        || (container && container.parentElement)
        || null;
      if (!wrapEl) return;
      if (wrapEl.style && typeof wrapEl.style.setProperty === 'function') {
        wrapEl.style.setProperty('--paper-scale', String(effScale));
      }
      if (wrapEl.classList && typeof wrapEl.classList.toggle === 'function') {
        wrapEl.classList.toggle('is-narrow-scale', effScale < 0.72);
      }
    }

    function syncPaperScale({ preserveViewport = false, skipBadge = false } = {}) {
      const pageEl = sheetEl && sheetEl.closest ? sheetEl.closest('.paper-page') : null;
      if (!container || !pageEl || container.clientWidth <= 0 || typeof getComputedStyle !== 'function') return false;
      const cs = getComputedStyle(container);
      const padH = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const availW = container.clientWidth - padH - 4;
      const fitScale = availW >= A4_PAGE_WIDTH_PX * 0.995
        ? 1
        : Math.max(MIN_PAPER_SCALE, Math.floor((availW / A4_PAGE_WIDTH_PX) * 1000) / 1000);
      currentFitScale = fitScale;
      const nextScale = paperZoomMode === '100' ? 1 : fitScale;
      const needsHorizScroll = (paperZoomMode === '100' && availW < A4_PAGE_WIDTH_PX - 2)
        || (A4_PAGE_WIDTH_PX * nextScale > availW + 2);
      container.classList.toggle('is-paper-manual-100', needsHorizScroll);
      const prevScale = currentPaperScale > 0 ? currentPaperScale : 1;
      if (Math.abs(nextScale - prevScale) < 0.004 && lastAppliedMode === paperZoomMode) {
        applyPaperWrapScale(currentPaperScale);
        if (!skipBadge) updatePageBadge();
        return false;
      }
      const vpAnchor = (preserveViewport && blocks.length > 0 && prevScale !== nextScale)
        ? captureViewportAnchor()
        : null;
      currentPaperScale = nextScale;
      lastAppliedMode = paperZoomMode;
      pageEl.style.zoom = nextScale < 0.999 ? String(nextScale) : '';
      applyPaperWrapScale(nextScale);
      if (vpAnchor) {
        vpAnchor.offsetY = Math.round(vpAnchor.offsetY * (nextScale / prevScale));
        restoreViewportAnchor(vpAnchor);
      }
      syncResolvedPagePadX();
      if (!skipBadge) updatePageBadge();
      return true;
    }

    function setPaperZoomMode(nextMode) {
      paperZoomMode = nextMode === '100' ? '100' : 'fit';
      writeSavedPaperZoomMode(paperZoomMode);
      syncPaperScale({ preserveViewport: true });
      schedulePaginate(40);
      return paperZoomMode;
    }

    syncPagedModeClass();
    syncResolvedPagePadX();
    applyPaperWrapScale(currentPaperScale);
    syncPaperScale({ preserveViewport: false, skipBadge: true });

    function clearImgCache() {
      for (const u of imgCache.values()) URL.revokeObjectURL(u);
      imgCache.clear();
    }

    function getPageBodyHeightPx() {
      const mt = Number(currentPreset && currentPreset.margin_top_cm) || 2.54;
      const mb = Number(currentPreset && currentPreset.margin_bottom_cm) || 2.54;
      const usableMm = Math.max(150, 297 - (mt + mb) * 10);
      return Math.round((usableMm / 25.4) * 96 - 12);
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
      const scalePct = Math.round((currentPaperScale > 0 ? currentPaperScale : 1) * 100);
      const showScaleBtn = currentFitScale < 0.995 || paperZoomMode === '100';
      const scaleTitle = paperZoomMode === '100'
        ? '当前为 100% 原寸（可横向滚动）；点击恢复等比适应页宽'
        : `已按真实 A4 纸宽等比缩放到 ${scalePct}%（保持原版行长）；点击切换 100% 原寸`;
      const scaleBtnHtml = showScaleBtn
        ? `<button type="button" class="pb-scale-toggle${paperZoomMode === '100' ? ' is-manual' : ''}" title="${scaleTitle}">🔍 ${scalePct}%</button>`
        : '';
      const nextHtml = `<span class="pb-num">第 ${cur} / ${totalPages} 页</span>${modeBtnHtml}${scaleBtnHtml}${revTxt}${figTxt}${bmTxt}${warnTxt}`;
      if (nextHtml !== lastPageBadgeHtml) {
        pageBadgeEl.innerHTML = nextHtml;
        lastPageBadgeHtml = nextHtml;
      }
      pageBadgeEl.classList.remove('hidden');
    }

    function checkMathOverflow() {
      wideMathBlocks = [];
      const scale = currentPaperScale > 0 ? currentPaperScale : 1;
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
        formulaW /= scale;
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
      const meta = {
        idx,
        bodyIndex: Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : -1,
        anchor: blockAnchors[idx] || '',
        blockType: blk.type || 'paragraph',
        startLine: Number.isInteger(blk.startLine) ? blk.startLine + 1 : 0,
        endLine: Number.isInteger(blk.endLine) ? blk.endLine + 1 : 0,
        raw: String(blk.raw || '').slice(0, 8000),
      };
      if (blk.type === 'math') {
        meta.latex = String(blk.latex || '').slice(0, 4000);
      }
      if (Array.isArray(blk.inlineMaths) && blk.inlineMaths.length > 0) {
        meta.inlineMaths = blk.inlineMaths.map((m, i) => ({
          idx: Number.isInteger(m && m.idx) ? m.idx : (i + 1),
          latex: String((m && m.latex) || ''),
        }));
      }
      return meta;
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
      syncPaperScale({ preserveViewport: false, skipBadge: true });
      syncResolvedPagePadX();
      if (activeIdx >= 0 || openTagIdx >= 0 || openBlockTagIdx >= 0 || softUnlockIdx >= 0 || bookmarkNoteOpen) return;
      const vpAnchor = (opts && opts.vpAnchor) || pendingAnchorLock || captureViewportAnchor();
      syncPagedModeClass();
      sheetEl.querySelectorAll('[data-visual-only="1"]').forEach((n) => n.remove());
      const nodes = Array.from(sheetEl.querySelectorAll('.paper-block'));
      if (!nodes.length) { totalPages = 1; pageTops = [0]; updatePageBadge(); return; }

      const scale = currentPaperScale > 0 ? currentPaperScale : 1;
      const limitH = getPageBodyHeightPx();
      const contentHeightOf = (node) => {
        let h = node.getBoundingClientRect().height / scale;
        node.querySelectorAll('[data-fig-ui="1"], [data-blk-ui="1"]:not(.blk-tag-btn), [data-prop-ui="1"], [data-bm-ui="1"]:not(.blk-bm-btn), .soft-unlock-bar').forEach((ui) => {
          h -= (ui.getBoundingClientRect().height / scale) + 6;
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

    function openBlockEditor(idx, { forceUnlock = false, clickPoint = null, clickCell = null } = {}) {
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
      node.removeAttribute('data-aigc-level');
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
            const rawRows = (commitOpts && Array.isArray(commitOpts.rows)) ? commitOpts.rows : null;
            const scanText = rawRows ? `${val}\n${rawRows.map((r) => (Array.isArray(r) ? r.join('\n') : '')).join('\n')}` : val;
            const usedExtra = collectUsedExtraAssets(scanText);
            const safeVal = stripUnallocatedPastedMathTokens(val, usedExtra.extraOmmls);
            const safeRows = rawRows
              ? rawRows.map((r) => (Array.isArray(r) ? r.map((c) => stripUnallocatedPastedMathTokens(c ?? '', usedExtra.extraOmmls)) : []))
              : null;
            const anchorMeta = buildDocxAnchorMeta(idx, blk);
            clearActiveEditorState();
            const rowsChanged = Boolean(safeRows && (!Array.isArray(blk.rows) || JSON.stringify(safeRows) !== JSON.stringify(blk.rows)));
            const changed = safeVal !== blk.raw || rowsChanged || (role && role !== blk.role) || Boolean(usedExtra.extraOmmls) || conflictOverride;
            renderAll();
            if (changed && onDocxPatch) {
              const op = !safeVal.trim() ? 'delete' : 'update';
              onDocxPatch({
                op,
                bodyIndex: blk.bodyIndex,
                text: safeVal,
                ...(safeRows && op === 'update' ? { rows: safeRows } : {}),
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
        clickCell,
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
          return;
        }

        const bar = document.createElement('div');
        bar.setAttribute('data-fig-ui', '1');
        if (meta) {
          const hasNote = Boolean(String(tag.note || '').trim());
          const canDispatch = hasNote && tag.status !== 'done';
          bar.className = `fig-tag-banner ${meta.cls}`;
          bar.innerHTML = `
            <span class="fig-badge ${meta.cls}">${meta.icon} ${meta.label}</span>
            <span class="fig-note-text" title="双击直接原地编辑标注">${tag.note ? renderRichSnippetHtml(tag.note, { isDocx: false, allowDisplayMath: false }) : escHtml(tag.status === 'doing' ? '修改中，可双击继续调整；完成后点「删除」清除标签' : '未填写具体修改说明，双击或点右侧编辑补充')}</span>
            <div class="fig-banner-acts">
              ${canDispatch ? '<button type="button" class="fig-mini-btn fig-mini-dispatch" data-fact="dispatch" title="直接自动派发给子代理重绘/修改此图，完成后原地并排对比供你选择采纳或拒绝">⚡ 派子代理改</button>' : ''}
              <button type="button" class="fig-mini-btn" data-fact="edit">编辑</button>
              ${hasNote ? '<button type="button" class="fig-mini-btn" data-fact="copy" title="复制此图路径与修改说明">复制</button>' : ''}
              <button type="button" class="fig-mini-btn fig-mini-danger" data-fact="clear" title="直接删除此图片标签（不改原文件）">删除</button>
            </div>`;
        } else {
          bar.className = 'fig-tag-ghost';
          bar.innerHTML = `<button type="button" class="fig-add-btn" data-fact="edit" title="给此图添加待修改标签与修改备注（不写入原文件）">+ 标记待改</button>`;
        }
        ['mousedown', 'click', 'dblclick'].forEach((ev) => bar.addEventListener(ev, (e) => e.stopPropagation()));
        if (meta) {
          bar.addEventListener('dblclick', (e) => {
            if (e.target.closest('button')) return;
            e.preventDefault();
            let effIdx = idx;
            if (activeIdx >= 0) {
              const prevActive = activeIdx;
              const prevCount = blocks.length;
              commitActive(false);
              if (effIdx > prevActive) effIdx += (blocks.length - prevCount);
            }
            openTagIdx = effIdx;
            refreshAllFigureTags();
            schedulePaginate(40);
          });
        }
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
        if (hoverBtn) {
          hoverBtn.innerHTML = `<svg class="blk-act-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg><span>${meta ? '编辑待改' : '标记待改'}</span>`;
          hoverBtn.classList.toggle('is-tagged', Boolean(meta));
          hoverBtn.setAttribute('aria-label', meta ? '编辑待改' : '标记待改');
          hoverBtn.title = meta
            ? `编辑待改标签（当前：${meta.label}，不改原文件）`
            : '给此段落添加待修改标签（不改原文件）';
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
          return;
        }

        if (meta) {
          const hasNote = Boolean(String(tag.note || '').trim());
          const canDispatch = hasNote && tag.status !== 'done';
          const bar = document.createElement('div');
          bar.setAttribute('data-blk-ui', '1');
          bar.className = `fig-tag-banner blk-tag-banner ${meta.cls}`;
          bar.innerHTML = `
            <span class="fig-badge ${meta.cls}">${meta.icon} ${meta.label}</span>
            <span class="fig-note-text" title="双击直接原地编辑标注">${tag.note ? renderRichSnippetHtml(tag.note, { isDocx: docKind === 'docx', inlineMaths: blk.inlineMaths, bodyIndex: blk.bodyIndex, allowDisplayMath: false, allowMarkdown: true }) : escHtml(tag.status === 'doing' ? '修改中，可双击继续微调；完成后点「删除」清除标签' : '未填写具体修改说明，双击或点右侧编辑补充')}</span>
            <div class="fig-banner-acts">
              ${canDispatch ? '<button type="button" class="fig-mini-btn fig-mini-dispatch" data-bact="dispatch" title="直接自动派发给子代理修改此段，完成后原地弹 Diff 供你选择采纳或拒绝">⚡ 派子代理改</button>' : ''}
              <button type="button" class="fig-mini-btn" data-bact="edit">编辑</button>
              ${hasNote ? '<button type="button" class="fig-mini-btn" data-bact="copy" title="复制此段原文与修改要求">复制</button>' : ''}
              <button type="button" class="fig-mini-btn fig-mini-danger" data-bact="clear" title="直接删除此段落标签（不改原文件）">删除</button>
            </div>`;
          ['mousedown', 'click', 'dblclick'].forEach((ev) => bar.addEventListener(ev, (e) => e.stopPropagation()));
          bar.addEventListener('dblclick', (e) => {
            if (e.target.closest('button')) return;
            e.preventDefault();
            let effIdx = idx;
            if (activeIdx >= 0) {
              const prevActive = activeIdx;
              const prevCount = blocks.length;
              commitActive(false);
              if (effIdx > prevActive) effIdx += (blocks.length - prevCount);
            }
            openBlockTagIdx = effIdx;
            refreshAllBlockTags();
            schedulePaginate(40);
          });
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
      });
      syncMountedProposalOrigNotes();
      if (vpAnchor) restoreViewportAnchor(vpAnchor);
      updatePageBadge();
    }

    function clearPropBlobs() {
      propBlobGen++;
      while (propBlobUrls.length) URL.revokeObjectURL(propBlobUrls.pop());
    }

    function normalizeMathLatexText(s) {
      const stripped = typeof stripDisplayMathDelimiters === 'function'
        ? stripDisplayMathDelimiters(s)
        : String(s || '').trim().replace(/^\$\$|\$\$$/g, '').trim();
      return normalizeBlockRaw(stripped);
    }

    function blockMatchesProposalBase(blk, baseText) {
      if (!blk) return false;
      if (!baseText) return true;
      if (normalizeBlockRaw(blk.raw) === normalizeBlockRaw(baseText)) return true;
      if (docKind === 'docx' && blk.type === 'math') {
        const want = normalizeMathLatexText(baseText);
        if (want && (normalizeMathLatexText(blk.latex) === want || normalizeMathLatexText(blk.raw) === want)) {
          return true;
        }
      }
      return false;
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
        if (bi >= 0 && blockMatchesProposalBase(blocks[bi], prop.baseText)) {
          return bi;
        }
      }
      if (prop.anchor) {
        const ai = blockAnchors.indexOf(prop.anchor);
        if (ai >= 0) {
          if (docKind !== 'docx' || blockMatchesProposalBase(blocks[ai], prop.baseText)) return ai;
        } else if (docKind === 'docx' && typeof computeBlockAnchor === 'function') {
          const mathAnchorHits = [];
          for (let i = 0; i < blocks.length; i++) {
            const b = blocks[i];
            if (!b || b.type !== 'math' || !b.mathEditable || !b.latex) continue;
            const ml = typeof stripDisplayMathDelimiters === 'function'
              ? stripDisplayMathDelimiters(b.latex)
              : String(b.latex || '').trim();
            if (!ml) continue;
            if (
              prop.anchor === computeBlockAnchor(ml, 0)
              || prop.anchor === computeBlockAnchor(`$$${ml}$$`, 0)
              || prop.anchor === computeBlockAnchor(`$$\n${ml}\n$$`, 0)
              || prop.anchor === computeBlockAnchor(`\\[${ml}\\]`, 0)
            ) {
              mathAnchorHits.push(i);
            }
          }
          if (mathAnchorHits.length === 1 && blockMatchesProposalBase(blocks[mathAnchorHits[0]], prop.baseText)) {
            return mathAnchorHits[0];
          }
        }
      }
      if (prop.baseText) {
        const needle = normalizeBlockRaw(prop.baseText);
        const hits = blocks.map((b, i) => (b && normalizeBlockRaw(b.raw) === needle ? i : -1)).filter((i) => i >= 0);
        if (hits.length === 1) return hits[0];
        if (docKind === 'docx') {
          const wantLatex = normalizeMathLatexText(prop.baseText);
          if (wantLatex) {
            const mathHits = blocks
              .map((b, i) => (b && b.type === 'math' && (normalizeMathLatexText(b.latex) === wantLatex || normalizeMathLatexText(b.raw) === wantLatex) ? i : -1))
              .filter((i) => i >= 0);
            if (mathHits.length === 1) return mathHits[0];
          }
        }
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
        const isDocxMathBlock = Boolean(isDocxCur && blk && blk.type === 'math');
        const renderRichOpts = {
          isDocx: isDocxCur,
          inlineMaths: blk && blk.inlineMaths,
          bodyIndex: blk && blk.bodyIndex,
          allowInlineLatex: true,
        };
        const renderRenderedPreview = (proposedText) => {
          const text = String(proposedText ?? '');
          if (isDocxCur) {
            if (isDocxMathBlock) {
              const stripped = typeof stripDisplayMathDelimiters === 'function' ? stripDisplayMathDelimiters(text) : text.trim();
              const rawSrc = stripped ? `$$\n${stripped}\n$$` : '';
              const coreHtml = typeof renderKatex === 'function' ? renderKatex(stripped, true, rawSrc) : escHtml(stripped);
              if (blk && blk.tag && !/\\tag\*?\{/.test(stripped)) {
                return `<div class="paper-math-block"><div class="paper-math-row"><span class="paper-math-spacer" aria-hidden="true"></span>${coreHtml}<span class="paper-math-tag">${escHtml(blk.tag)}</span></div></div>`;
              }
              return `<div class="paper-math-block">${coreHtml}</div>`;
            }
            if (blk && blk.type === 'table') {
              const fakeBlk = { ...blk, raw: text, cellHtmlRows: null, htmlPreview: '' };
              return renderDocBlockHtml(fakeBlk, false, -1, 0, true);
            }
            const innerHtml = renderRichSnippetHtml(text, { ...renderRichOpts, allowDisplayMath: true, allowInlineLatex: true, allowMarkdown: false });
            if (blk && blk.type === 'heading') {
              const lvl = Math.max(1, Math.min(4, Number(blk.level) || 2));
              return `<h${lvl} class="paper-h paper-h${lvl}">${innerHtml}</h${lvl}>`;
            }
            if (blk && blk.type === 'caption') return `<div class="paper-caption">${innerHtml}</div>`;
            if (blk && blk.type === 'list') return `<ul class="paper-list"><li>${innerHtml}</li></ul>`;
            const noIndent = /^(?:式中|其中|注[:：]|注意[:：])/.test(text.trim());
            return `<p class="paper-p${noIndent ? ' no-indent' : ''}">${innerHtml}</p>`;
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
          isDocx: isDocxCur,
          isTex: isTexCur,
          docPath: filePath,
          targetBlock: blk ? {
            type: blk.type,
            level: blk.level || 0,
            role: blk.role || '',
            bodyIndex: blk.bodyIndex ?? -1,
            inlineMaths: blk.inlineMaths || null,
          } : null,
          docxInlineMaths: (blk && blk.inlineMaths) || null,
          isDocxMathBlock,
          docxBlockLatex: (blk && blk.latex) || '',
          docxBlockMathml: (blk && blk.mathml) || '',
          renderInlineMathHtml: (tex) => renderKatex(tex, false),
          sanitizeDocxMathHtml,
          renderDiffSegment: (seg) => renderRichSnippetHtml(seg, { ...renderRichOpts, allowDisplayMath: true, allowInlineLatex: true, allowMarkdown: !isDocxCur }),
          renderNoteHtml: (txt) => renderRichSnippetHtml(txt, { ...renderRichOpts, allowDisplayMath: false, allowInlineLatex: true, allowMarkdown: true }),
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
      st.textContent = '.blk-copy-math-btn{min-width:20px;height:20px;padding:0 4px;margin:0;border-radius:4px;border:1px solid rgba(24,24,27,0.14);background:rgba(255,255,255,0.78);color:#3f3f46;font-size:11px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background .12s;}.blk-copy-math-btn:hover{background:var(--wp-accent-soft,rgba(79,70,229,.09));border-color:var(--wp-accent-border,rgba(79,70,229,.28));color:var(--wp-accent,#4f46e5);}';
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
        '.blk-bm-btn{min-width:20px;height:20px;padding:0 4px;margin:0;border-radius:4px;border:1px solid var(--wp-border,#e4e7ec);background:var(--wp-surface,#fff);color:var(--wp-text-secondary,#52525b);font-size:11px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;}',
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
          btn.innerHTML = `<svg class="blk-act-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg><span>${isHit ? '已标此处' : '改到这里'}</span>`;
          btn.classList.toggle('is-active', isHit);
          btn.setAttribute('aria-label', isHit ? '已标此处' : '改到这里');
          btn.title = isHit
            ? '当前进度标记（点此写备忘，不改原文件）'
            : '标记上次改到这里，下次打开可一键跳回继续改（不改原文件）';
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
      cleanupTextSelection();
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
        if (crossRefNav) crossRefNav.refresh([], [], docKind);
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
        if (Number.isInteger(blk.bodyIndex) && blk.bodyIndex >= 0) el.dataset.bodyIndex = String(blk.bodyIndex);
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
        const lockIndHtml = hardLocked
          ? '<span class="blk-lock-ind is-hard" title="Word 原生受保护只读对象" aria-label="Word 原生受保护只读对象">🔒 只读</span>'
          : (softLocked ? '<span class="blk-lock-ind is-soft" title="含超链接或特殊内联，双击确认解锁编辑" aria-label="含超链接或特殊内联，双击确认解锁编辑">🔓 可解锁</span>' : '');
        const tagBtnHtml = (blk.type !== 'image' && blk.type !== 'texmeta')
          ? '<button type="button" class="blk-tag-btn" data-blk-ui="1" aria-label="标记待改" title="给此段落添加待修改标签（不改原文件）"><svg class="blk-act-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg><span>标记待改</span></button>'
          : '';
        el.innerHTML = `<span class="block-hover-tag">${lockIndHtml}${tagBtnHtml}</span>${renderDocBlockHtml(blk, isTex, -1, eqNums[idx] || 0, isDocx)}`;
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
            copyMathBtn.setAttribute('aria-label', '复制公式');
            copyMathBtn.title = '复制原公式源码（可直接粘贴到编辑区）';
            copyMathBtn.innerHTML = '<svg class="blk-act-ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>复制公式</span>';
            copyMathBtn.addEventListener('mousedown', (e) => e.stopPropagation());
            copyMathBtn.addEventListener('dblclick', (e) => e.stopPropagation());
            copyMathBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              const curBlk = blocks[idx] || blk;
              if (docKind === 'docx') {
                const plainText = curBlk.latex ? `$$\n${curBlk.latex}\n$$` : '';
                if (!plainText) {
                  setLastCopiedDocxMath(null);
                  if (onReadOnlyNotice) onReadOnlyNotice('该 Word 公式暂无可复制的 LaTeX 源码');
                  return;
                }
                setLastCopiedDocxMath({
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
                });
                if (onCopyFormula) onCopyFormula(plainText);
              } else {
                setLastCopiedDocxMath(null);
                if (onCopyFormula) onCopyFormula(String(curBlk.raw || ''));
              }
            });
            hoverBar.appendChild(copyMathBtn);
          }
          const bmBtn = document.createElement('button');
          bmBtn.type = 'button';
          bmBtn.className = 'blk-bm-btn';
          bmBtn.setAttribute('data-bm-ui', '1');
          bmBtn.setAttribute('aria-label', '改到这里');
          bmBtn.title = '标记上次改到这里，下次打开可一键跳回继续改（不改原文件）';
          bmBtn.innerHTML = '<svg class="blk-act-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg><span>改到这里</span>';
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
          if ((e.ctrlKey || e.metaKey) && targetEl && targetEl.closest && targetEl.closest('.xref-link')) return;
          if (el.classList.contains('editing') || (targetEl && targetEl.closest && targetEl.closest(INTERACTIVE_BLOCK_UI_SEL))) return;
          if (hardLocked) {
            if (onReadOnlyNotice) onReadOnlyNotice(blk.lockReason || blk.protectedReason || '该 Word 原生对象受保护（只读）');
            return;
          }
          e.preventDefault();
          try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch {}
          if (softLocked) { showSoftUnlockBar(idx); return; }
          let clickCell = null;
          if (blk.type === 'table' && targetEl && targetEl.closest) {
            const cellEl = targetEl.closest('td, th');
            if (cellEl && el.contains(cellEl)) {
              const rAttr = Number(cellEl.dataset && cellEl.dataset.tblRow);
              const cAttr = Number(cellEl.dataset && cellEl.dataset.tblCol);
              if (Number.isInteger(rAttr) && Number.isInteger(cAttr)) {
                let mathIndex = -1;
                const mathWrap = targetEl.closest('.paper-math-inline');
                if (mathWrap && cellEl.contains(mathWrap)) {
                  mathIndex = Array.from(cellEl.querySelectorAll('.paper-math-inline')).indexOf(mathWrap);
                } else {
                  const rawMath = targetEl.closest('math');
                  if (rawMath && cellEl.contains(rawMath)) {
                    mathIndex = Array.from(cellEl.querySelectorAll('math')).indexOf(rawMath);
                  }
                }
                clickCell = { row: rAttr, col: cAttr, mathIndex };
              }
            }
          }
          openBlockEditor(idx, { clickPoint: { x: e.clientX, y: e.clientY }, clickCell });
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
        if (crossRefNav) crossRefNav.refresh(blocks, eqNums, docKind);
        if (typeof onAfterRender === 'function') {
          try { onAfterRender(sheetEl, blocks); } catch {}
        }
      } finally {
        inBatchRender = false;
      }
      syncPaperScale({ preserveViewport: false, skipBadge: true });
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

    let paperResizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
      paperResizeObserver = new ResizeObserver(() => {
        syncPaperScale({ preserveViewport: true });
        schedulePaginate(120);
      });
      paperResizeObserver.observe(container);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', () => {
        syncPaperScale({ preserveViewport: true });
        schedulePaginate(120);
      }, { passive: true });
    }

    if (pageBadgeEl) {
      pageBadgeEl.addEventListener('click', (e) => {
        if (e.target.closest('.pb-mode-toggle')) {
          setA4PagedMode(!a4PagedMode);
          return;
        }
        if (e.target.closest('.pb-scale-toggle')) {
          setPaperZoomMode(paperZoomMode === '100' ? 'fit' : '100');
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

    function readLatexFromMathEl(mathEl) {
      if (!mathEl || typeof mathEl.getAttribute !== 'function') return '';
      const direct = (mathEl.getAttribute('data-latex') || '').trim();
      if (direct) return direct;
      if (typeof mathEl.querySelector === 'function') {
        const dl = mathEl.querySelector('[data-latex]');
        if (dl) {
          const v = (dl.getAttribute('data-latex') || '').trim();
          if (v) return v;
        }
        const ann = mathEl.querySelector('annotation[encoding="application/x-tex"], annotation[encoding="text/x-latex"], annotation');
        if (ann && ann.textContent && ann.textContent.trim()) return ann.textContent.trim();
      }
      const srcAttr = (mathEl.getAttribute('data-math-src') || '').trim();
      if (srcAttr.startsWith('$$') && srcAttr.endsWith('$$') && srcAttr.length > 4) return srcAttr.slice(2, -2).trim();
      if (srcAttr.startsWith('$') && srcAttr.endsWith('$') && srcAttr.length > 2) return srcAttr.slice(1, -1).trim();
      return '';
    }

    function findAncestorMathNode(node, boundary) {
      let cur = node;
      let mathFallback = null;
      while (cur && cur !== boundary) {
        if (cur.nodeType === 1 && typeof cur.hasAttribute === 'function') {
          if (cur.hasAttribute('data-math-src')) return cur;
          const tag = String(cur.tagName || '').toLowerCase();
          if (tag === 'span' && cur.classList && cur.classList.contains('paper-math-inline')) {
            if (readLatexFromMathEl(cur)) return cur;
          } else if (tag === 'math' && !mathFallback) {
            if (readLatexFromMathEl(cur)) mathFallback = cur;
          }
        }
        cur = cur.parentNode;
      }
      return mathFallback;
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
      const latex = readLatexFromMathEl(mathEl);
      const tok = latexToken || (latex ? `$${latex}$` : '');
      if (latex || tok) {
        const blkEl = typeof mathEl.closest === 'function' ? mathEl.closest('.paper-block[data-idx]') : null;
        const blk = blkEl ? blocks[Number(blkEl.dataset.idx)] : null;
        const fallbackBodyIdx = (bodyIdxAttr !== null && bodyIdxAttr !== '' && Number.isFinite(Number(bodyIdxAttr)))
          ? Number(bodyIdxAttr)
          : (blk && Number.isInteger(blk.bodyIndex) ? blk.bodyIndex : -1);
        const mmlNode = String(mathEl.tagName || '').toLowerCase() === 'math'
          ? mathEl
          : (typeof mathEl.querySelector === 'function' ? mathEl.querySelector('math') : null);
        return {
          bodyIndex: fallbackBodyIdx,
          placeholder: '',
          latex,
          latexToken: tok,
          mathml: mmlNode ? (mmlNode.outerHTML || '') : '',
          ommlXml: '',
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
        const item = extractDocxMathItemFromNode(singleMathEl);
        outText = singleMathEl.getAttribute('data-math-src') || (item && item.latexToken) || '';
        if (item) docxItems.push(item);
      } else {
        const r = range.cloneRange();
        const mStart = findAncestorMathNode(r.startContainer, sheetEl);
        if (mStart) r.setStartBefore(mStart);
        const mEnd = findAncestorMathNode(r.endContainer, sheetEl);
        if (mEnd) r.setEndAfter(mEnd);
        const frag = r.cloneContents();
        const mathNodes = Array.from(frag.querySelectorAll('[data-math-src], .paper-math-inline, math'));
        const hasMath = Boolean(mStart || mEnd || mathNodes.length > 0);
        const hasUi = Boolean(frag.querySelector(COPY_UI_STRIP_SEL));
        if (!hasMath && !hasUi) return;
        Array.from(frag.querySelectorAll(COPY_UI_STRIP_SEL)).forEach((n) => {
          if (n.parentNode) n.parentNode.removeChild(n);
        });
        for (const mEl of Array.from(frag.querySelectorAll('[data-math-src], .paper-math-inline, math'))) {
          if (!mEl.parentNode) continue;
          const item = extractDocxMathItemFromNode(mEl);
          const src = mEl.getAttribute('data-math-src') || (item && item.latexToken) || '';
          if (!src) continue;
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
        setLastCopiedDocxMath(payload);
      } else {
        setLastCopiedDocxMath(null);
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

    function cleanupTextSelection() {
      const s = textSelState;
      textSelState = null;
      if (s) {
        if (s.onMove) window.removeEventListener('pointermove', s.onMove, true);
        if (s.onUp) window.removeEventListener('pointerup', s.onUp, true);
        if (s.onCancel) window.removeEventListener('pointercancel', s.onCancel, true);
        if (s.onBlur) window.removeEventListener('blur', s.onBlur);
      }
      sheetEl.classList.remove('is-text-selecting');
    }

    sheetEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const targetEl = toTargetEl(e.target);
      if (!targetEl || !targetEl.closest) return;
      const blkEl = targetEl.closest('.paper-block');
      if (!blkEl || blkEl.classList.contains('editing')) return;
      if (targetEl.closest('.block-hover-tag, .blk-drag-handle, button, input, textarea, select')) return;
      cleanupTextSelection();
      const s = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        onMove: null,
        onUp: null,
        onCancel: null,
        onBlur: null,
      };
      s.onMove = (ev) => {
        if (textSelState !== s || (ev.pointerId !== undefined && s.pointerId !== undefined && ev.pointerId !== s.pointerId)) return;
        if (!s.active && Math.hypot(ev.clientX - s.startX, ev.clientY - s.startY) > 3) {
          s.active = true;
          sheetEl.classList.add('is-text-selecting');
        }
      };
      s.onUp = (ev) => {
        if (textSelState === s && (ev.pointerId === undefined || s.pointerId === undefined || ev.pointerId === s.pointerId)) {
          cleanupTextSelection();
        }
      };
      s.onCancel = () => { if (textSelState === s) cleanupTextSelection(); };
      s.onBlur = () => { if (textSelState === s) cleanupTextSelection(); };
      textSelState = s;
      window.addEventListener('pointermove', s.onMove, true);
      window.addEventListener('pointerup', s.onUp, true);
      window.addEventListener('pointercancel', s.onCancel, true);
      window.addEventListener('blur', s.onBlur);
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
          if (crossRefNav) crossRefNav.clearHistory();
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
          if (crossRefNav) crossRefNav.clearHistory();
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
        cleanupTextSelection();
        clearImgCache();
        clearPropBlobs();
        clearPendingAnchorLock();
        if (crossRefNav) crossRefNav.clearHistory();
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
      applyPreset(preset) { currentPreset = preset; applyPresetStyle(sheetEl, preset); syncPaperScale({ preserveViewport: false }); schedulePaginate(40); },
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
      getProposalTargetBlock(prop) {
        const idx = findBlockIdxForProposal(prop);
        return idx >= 0 ? (blocks[idx] || null) : null;
      },
      scrollToBlockIndex(idx) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length) return false;
        const el = sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`);
        if (!el) return false;
        pulseJumpHighlight(el);
        return true;
      },
      scrollToAnchor(anchor) {
        const key = String(anchor || '').trim();
        if (!key) return false;
        const idx = blockAnchors.indexOf(key);
        let el = idx >= 0 ? sheetEl.querySelector(`.paper-block[data-idx="${idx}"]`) : null;
        if (!el) {
          el = Array.from(sheetEl.querySelectorAll('.paper-block')).find((n) => n.dataset && n.dataset.anchor === key) || null;
        }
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
          inlineMaths: (b && Array.isArray(b.inlineMaths)) ? b.inlineMaths : undefined,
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
      syncPaperScale,
      getPaperScale() { return currentPaperScale; },
      setPaperZoomMode,
      _paperResizeObserver: paperResizeObserver,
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
