/* PaperPane Academic Image Zoom Lightbox (zero-dependency) */
(function initPaperPaneLightbox() {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.PaperPaneLightbox) return;

  const MIN_WHEEL_SCALE = 0.2;
  const MIN_BTN_SCALE = 0.25;
  const MAX_SCALE = 6.0;
  const MAX_FIT_SCALE = 2.5;
  const TRIGGER_SEL = '.paper-img, .prop-fig-pane img, .prop-img-box img';
  const PROP_IMG_SEL = '.prop-fig-pane img, .prop-img-box img';

  const state = {
    open: false,
    items: [],
    index: 0,
    naturalW: 0,
    naturalH: 0,
    scale: 1,
    fitScale: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    previousFocus: null,
    drag: null,
    ignoreNextBackdropClick: false,
  };

  let dom = null;
  let bound = false;
  let stageResizeObserver = null;
  let codexHostContextBound = false;

  function clamp(val, lo, hi) {
    return Math.min(hi, Math.max(lo, val));
  }

  function cleanText(raw) {
    return String(raw || '').replace(/\s+/g, ' ').trim();
  }

  function getImgSrc(img) {
    if (!img) return '';
    return String(img.currentSrc || (img.getAttribute && img.getAttribute('src')) || img.src || '').trim();
  }

  function isSafeImageSrc(raw) {
    const s = String(raw || '').trim();
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/^\/(?!\/)/.test(s)) return true;
    if (/^(?:https?:\/\/|sidecar:\/\/|vscode-webview:\/\/)/i.test(s)) return true;
    if (/^blob:(?:https?:\/\/|sidecar:\/\/|vscode-webview:\/\/|null\/)/i.test(s)) return true;
    const orig = (window.location && typeof window.location.origin === 'string') ? window.location.origin : '';
    if (orig && orig !== 'null' && s.startsWith('blob:' + orig + '/')) return true;
    if (/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|svg\+xml)(?:[;,]|$)/i.test(s)) return true;
    return false;
  }

  function isLoadedImage(img) {
    if (!img) return false;
    const src = getImgSrc(img);
    if (!isSafeImageSrc(src)) return false;
    return Number(img.naturalWidth) > 0;
  }

  function basenameOf(pathStr) {
    const s = cleanText(pathStr).split('?')[0].split('#')[0];
    if (!s) return '';
    const parts = s.split(/[\\/]/);
    return parts[parts.length - 1] || s;
  }

  function extractPaperCaption(img) {
    const blk = img.closest ? img.closest('.paper-block') : null;
    if (blk) {
      let sib = blk.nextElementSibling;
      let steps = 0;
      while (sib && steps < 3) {
        if (sib.classList && sib.classList.contains('paper-page-break')) {
          sib = sib.nextElementSibling;
          continue;
        }
        steps += 1;
        if (sib.classList && sib.classList.contains('paper-type-caption')) {
          const capEl = sib.querySelector ? sib.querySelector('.paper-caption') : null;
          const capTxt = cleanText(capEl ? capEl.textContent : sib.textContent);
          if (capTxt) return capTxt;
        }
        break;
      }
    }
    const fig = img.closest ? img.closest('.paper-figure') : null;
    if (fig && fig.querySelector) {
      const altEl = fig.querySelector('.paper-img-alt');
      const altTxt = cleanText(altEl && altEl.textContent);
      if (altTxt) return altTxt;
    }
    const altAttr = cleanText((img.getAttribute && img.getAttribute('alt')) || img.alt);
    if (altAttr) return altAttr;
    return basenameOf((img.getAttribute && (img.getAttribute('data-rel-src') || img.getAttribute('data-docx-rel'))) || '');
  }

  function extractPropCaption(img) {
    const pane = img.closest ? img.closest('.prop-fig-pane, .prop-img-box') : null;
    const lblEl = pane && pane.querySelector ? pane.querySelector('span, figcaption, .prop-img-label') : null;
    const lbl = cleanText(lblEl && lblEl.textContent);
    const alt = cleanText((img.getAttribute && img.getAttribute('alt')) || img.alt);
    if (lbl && alt && lbl !== alt) return `${lbl} · ${alt}`;
    return lbl || alt || '候选对比图';
  }

  function buildItemFromImg(img, isProp) {
    return {
      src: getImgSrc(img),
      caption: isProp ? extractPropCaption(img) : extractPaperCaption(img),
      naturalWidth: Number(img.naturalWidth) || 0,
      naturalHeight: Number(img.naturalHeight) || 0,
    };
  }

  function collectGalleryForImg(img) {
    const isProp = Boolean(img.matches && img.matches(PROP_IMG_SEL));
    let scope = null;
    let sel = '.paper-img';
    if (isProp) {
      scope = img.closest ? img.closest('.prop-review-card, .drawer-prop-card, .prop-fig-compare') : null;
      sel = PROP_IMG_SEL;
    } else {
      scope = (img.closest && img.closest('#paperSheet')) || document.getElementById('paperSheet');
    }
    const rawList = (scope && scope.querySelectorAll) ? Array.from(scope.querySelectorAll(sel)) : [img];
    const loaded = rawList.filter((el) => el === img || isLoadedImage(el));
    if (!loaded.includes(img)) loaded.unshift(img);
    const items = loaded.map((el) => buildItemFromImg(el, isProp));
    return { items, index: Math.max(0, loaded.indexOf(img)) };
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function makeBtn(className, text, title, act) {
    const btn = makeEl('button', className, text);
    btn.setAttribute('type', 'button');
    if (title) btn.setAttribute('title', title);
    if (act) btn.setAttribute('data-act', act);
    return btn;
  }

  function ensureDom() {
    if (dom && dom.root && dom.root.parentNode) return dom;
    const root = makeEl('div', 'pp-lightbox hidden');
    root.id = 'ppImageLightbox';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', '图片放大查看');

    const topbar = makeEl('div', 'pp-lb-topbar');
    const topLeft = makeEl('div', 'pp-lb-top-left');
    const indexEl = makeEl('span', 'pp-lb-index', '');
    const captionEl = makeEl('span', 'pp-lb-caption', '');
    topLeft.appendChild(indexEl);
    topLeft.appendChild(captionEl);

    const topRight = makeEl('div', 'pp-lb-top-right');
    const resEl = makeEl('span', 'pp-lb-res', '');
    const closeBtn = makeBtn('pp-lb-close', '✕', '关闭 (Esc)', 'close');
    closeBtn.setAttribute('aria-label', '关闭放大查看');
    topRight.appendChild(resEl);
    topRight.appendChild(closeBtn);
    topbar.appendChild(topLeft);
    topbar.appendChild(topRight);

    const stage = makeEl('div', 'pp-lb-stage');
    const imgWrap = makeEl('div', 'pp-lb-img-wrap');
    const imgEl = makeEl('img', 'pp-lb-img');
    imgEl.setAttribute('draggable', 'false');
    imgEl.setAttribute('alt', '');
    imgWrap.appendChild(imgEl);
    stage.appendChild(imgWrap);

    const prevBtn = makeBtn('pp-lb-nav pp-lb-prev', '‹', '上一张 (←)', 'prev');
    prevBtn.setAttribute('aria-label', '上一张');
    const nextBtn = makeBtn('pp-lb-nav pp-lb-next', '›', '下一张 (→)', 'next');
    nextBtn.setAttribute('aria-label', '下一张');
    stage.appendChild(prevBtn);
    stage.appendChild(nextBtn);

    const foot = makeEl('div', 'pp-lb-foot');
    const toolbar = makeEl('div', 'pp-lb-toolbar');
    const zoomOutBtn = makeBtn('pp-lb-btn pp-lb-btn-icon', '−', '缩小 (-)', 'zoom-out');
    zoomOutBtn.setAttribute('aria-label', '缩小');
    const zoomLabel = makeEl('span', 'pp-lb-zoom-label', '100%');
    const zoomInBtn = makeBtn('pp-lb-btn pp-lb-btn-icon', '+', '放大 (+)', 'zoom-in');
    zoomInBtn.setAttribute('aria-label', '放大');
    const sep = makeEl('span', 'pp-lb-sep');
    sep.setAttribute('aria-hidden', 'true');
    const fitBtn = makeBtn('pp-lb-btn', '适应窗口', '适应窗口 (0)', 'fit');
    const actualBtn = makeBtn('pp-lb-btn', '1:1 原图', '原始 1:1 像素 (1)', 'actual');
    const rotateBtn = makeBtn('pp-lb-btn', '⟲ 旋转', '顺时针旋转 90° (R)', 'rotate');
    toolbar.appendChild(zoomOutBtn);
    toolbar.appendChild(zoomLabel);
    toolbar.appendChild(zoomInBtn);
    toolbar.appendChild(sep);
    toolbar.appendChild(fitBtn);
    toolbar.appendChild(actualBtn);
    toolbar.appendChild(rotateBtn);

    const hintEl = makeEl('div', 'pp-lb-hint', '滚轮缩放 · 拖拽平移 · 双击切换 200% · Esc 关闭');
    foot.appendChild(toolbar);
    foot.appendChild(hintEl);

    root.appendChild(topbar);
    root.appendChild(stage);
    root.appendChild(foot);
    document.body.appendChild(root);

    dom = {
      root, topbar, indexEl, captionEl, resEl, closeBtn,
      stage, imgWrap, imgEl, prevBtn, nextBtn,
      toolbar, zoomLabel, fitBtn, actualBtn,
    };
    bindModalEvents(dom);
    if (typeof ResizeObserver === 'function') {
      if (stageResizeObserver) {
        try { stageResizeObserver.disconnect(); } catch {}
      }
      stageResizeObserver = new ResizeObserver(() => {
        if (state.open) onResize();
      });
      try { stageResizeObserver.observe(stage); } catch {}
    }
    if (!codexHostContextBound) {
      const codexBridge = window.__WORD_PREVIEW_CODEX_BRIDGE__;
      if (codexBridge && typeof codexBridge.onHostContext === 'function') {
        codexHostContextBound = true;
        try {
          codexBridge.onHostContext(() => {
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => { if (state.open) onResize(); });
            } else {
              setTimeout(() => { if (state.open) onResize(); }, 0);
            }
          });
        } catch {}
      }
    }
    return dom;
  }

  function getStageAvail() {
    const rect = dom && dom.stage && dom.stage.getBoundingClientRect ? dom.stage.getBoundingClientRect() : null;
    const w = (rect && rect.width > 0) ? rect.width : (window.innerWidth || 960);
    const h = (rect && rect.height > 0) ? rect.height : Math.max(240, (window.innerHeight || 680) - 116);
    const padX = w < 480 ? 24 : 76;
    const padY = h < 420 ? 24 : 44;
    return { availW: Math.max(120, w - padX), availH: Math.max(120, h - padY) };
  }

  function computeFitScale() {
    if (!state.naturalW || !state.naturalH) return 1;
    const nw = state.naturalW;
    const nh = state.naturalH;
    const swapped = (state.rotation % 180) !== 0;
    const effW = swapped ? nh : nw;
    const effH = swapped ? nw : nh;
    const { availW, availH } = getStageAvail();
    return clamp(Math.min(availW / effW, availH / effH), MIN_WHEEL_SCALE, MAX_FIT_SCALE);
  }

  function renderTransform() {
    if (!dom) return;
    if (state.naturalW > 0 && state.naturalH > 0) {
      dom.imgEl.style.width = `${state.naturalW}px`;
      dom.imgEl.style.height = `${state.naturalH}px`;
    } else {
      dom.imgEl.style.width = '';
      dom.imgEl.style.height = '';
    }
    const tx = Math.round(state.panX * 100) / 100;
    const ty = Math.round(state.panY * 100) / 100;
    const sc = Math.round(state.scale * 10000) / 10000;
    dom.imgWrap.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${sc}) rotate(${state.rotation}deg)`;
    dom.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;
    const isFit = Math.abs(state.scale - state.fitScale) <= 0.015 && Math.abs(state.panX) < 1 && Math.abs(state.panY) < 1;
    const isOne = Math.abs(state.scale - 1) <= 0.015;
    dom.fitBtn.classList.toggle('is-active', isFit);
    dom.actualBtn.classList.toggle('is-active', isOne);
  }

  function updateHud() {
    if (!dom) return;
    const total = state.items.length;
    const item = state.items[state.index] || {};
    dom.indexEl.textContent = total > 1 ? `图 ${state.index + 1} / ${total}` : '图片查看';
    const cap = cleanText(item.caption);
    dom.captionEl.textContent = cap || '未命名插图';
    dom.captionEl.setAttribute('title', cap || '');
    if (state.naturalW > 0 && state.naturalH > 0) {
      dom.resEl.textContent = `${state.naturalW} × ${state.naturalH} px`;
      dom.resEl.classList.remove('hidden');
    } else {
      dom.resEl.textContent = '';
      dom.resEl.classList.add('hidden');
    }
    const multi = total > 1;
    dom.prevBtn.classList.toggle('hidden', !multi);
    dom.nextBtn.classList.toggle('hidden', !multi);
  }

  function applyFit() {
    state.fitScale = computeFitScale();
    state.scale = state.fitScale;
    state.panX = 0;
    state.panY = 0;
    renderTransform();
  }

  function applyActualSize() {
    state.fitScale = computeFitScale();
    state.scale = 1;
    state.panX = 0;
    state.panY = 0;
    renderTransform();
  }

  function zoomTo(targetScale, clientX, clientY) {
    const oldScale = state.scale || 1;
    const newScale = clamp(targetScale, MIN_WHEEL_SCALE, MAX_SCALE);
    if (Math.abs(newScale - oldScale) < 1e-6) return;
    if (typeof clientX === 'number' && typeof clientY === 'number' && dom && dom.stage && dom.stage.getBoundingClientRect) {
      const rect = dom.stage.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const mx = clientX - (rect.left + rect.width / 2);
        const my = clientY - (rect.top + rect.height / 2);
        const ratio = newScale / oldScale;
        state.panX = mx - (mx - state.panX) * ratio;
        state.panY = my - (my - state.panY) * ratio;
      }
    }
    state.scale = newScale;
    renderTransform();
  }

  function zoomInStep() {
    zoomTo(Math.min(MAX_SCALE, state.scale * 1.25));
  }

  function zoomOutStep() {
    const next = state.scale > MIN_BTN_SCALE
      ? Math.max(MIN_BTN_SCALE, state.scale * 0.8)
      : state.scale;
    zoomTo(next);
  }

  function rotateRight() {
    state.rotation = (state.rotation + 90) % 360;
    applyFit();
  }

  function stepGallery(delta) {
    const len = state.items.length;
    if (len <= 1) return;
    const nextIdx = (state.index + delta + len) % len;
    showIndex(nextIdx);
  }

  function showIndex(idx) {
    const len = state.items.length;
    if (!len) return;
    const d = ensureDom();
    state.index = clamp(idx, 0, len - 1);
    const item = state.items[state.index];
    if (!item || !isSafeImageSrc(item.src)) {
      close();
      return;
    }
    state.rotation = 0;
    state.panX = 0;
    state.panY = 0;
    state.naturalW = Number(item.naturalWidth) || 0;
    state.naturalH = Number(item.naturalHeight) || 0;
    d.imgEl.setAttribute('alt', cleanText(item.caption));
    d.imgEl.src = item.src || '';
    if ((!state.naturalW || !state.naturalH) && Number(d.imgEl.naturalWidth) > 0) {
      state.naturalW = Number(d.imgEl.naturalWidth);
      state.naturalH = Number(d.imgEl.naturalHeight);
    }
    updateHud();
    applyFit();
  }

  function normalizeInput(target, opts) {
    if (opts && Array.isArray(opts.items) && opts.items.length > 0) {
      const items = opts.items
        .map((it) => ({
          src: String((it && it.src) || '').trim(),
          caption: cleanText(it && (it.caption || it.alt)),
          naturalWidth: Number(it && it.naturalWidth) || 0,
          naturalHeight: Number(it && it.naturalHeight) || 0,
        }))
        .filter((it) => isSafeImageSrc(it.src));
      if (!items.length) return null;
      const idx = clamp(Number(opts.index) || 0, 0, Math.max(0, items.length - 1));
      return { items, index: idx };
    }
    if (target && target.nodeType === 1) {
      if (!isLoadedImage(target)) return null;
      return collectGalleryForImg(target);
    }
    if (target && typeof target === 'object') {
      if (Array.isArray(target.items) && target.items.length > 0) {
        return normalizeInput(null, target);
      }
      const src = String(target.src || '').trim();
      if (!isSafeImageSrc(src)) return null;
      return {
        items: [{
          src,
          caption: cleanText(target.caption || target.alt),
          naturalWidth: Number(target.naturalWidth) || 0,
          naturalHeight: Number(target.naturalHeight) || 0,
        }],
        index: 0,
      };
    }
    if (typeof target === 'string' && target.trim()) {
      const src = target.trim();
      if (!isSafeImageSrc(src)) return null;
      return {
        items: [{ src, caption: cleanText(opts && opts.caption), naturalWidth: 0, naturalHeight: 0 }],
        index: 0,
      };
    }
    return null;
  }

  function onKeyDown(e) {
    if (!state.open) return;
    const k = e.key;
    if (k === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (k === '+' || k === '=') {
      e.preventDefault();
      e.stopPropagation();
      zoomInStep();
    } else if (k === '-' || k === '_') {
      e.preventDefault();
      e.stopPropagation();
      zoomOutStep();
    } else if (k === '0') {
      e.preventDefault();
      e.stopPropagation();
      applyFit();
    } else if (k === '1') {
      e.preventDefault();
      e.stopPropagation();
      applyActualSize();
    } else if (k === 'r' || k === 'R') {
      e.preventDefault();
      e.stopPropagation();
      rotateRight();
    } else if (k === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      stepGallery(-1);
    } else if (k === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      stepGallery(1);
    }
  }

  function onResize() {
    if (!state.open) return;
    const wasFit = Math.abs(state.scale - state.fitScale) <= 0.02 && Math.abs(state.panX) < 2 && Math.abs(state.panY) < 2;
    state.fitScale = computeFitScale();
    if (wasFit) {
      state.scale = state.fitScale;
      state.panX = 0;
      state.panY = 0;
    }
    renderTransform();
  }

  function open(target, opts) {
    const payload = normalizeInput(target, opts);
    if (!payload || !payload.items.length) return false;
    const d = ensureDom();
    if (!state.open) {
      state.previousFocus = document.activeElement || null;
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', onResize);
    }
    state.items = payload.items;
    state.open = true;
    state.drag = null;
    state.ignoreNextBackdropClick = false;
    d.root.classList.remove('hidden');
    if (document.documentElement) document.documentElement.classList.add('pp-lb-open');
    showIndex(payload.index);
    try { d.closeBtn.focus({ preventScroll: true }); } catch {}
    return true;
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    state.drag = null;
    state.ignoreNextBackdropClick = false;
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onResize);
    if (dom && dom.root) {
      dom.root.classList.add('hidden');
      dom.stage.classList.remove('is-dragging');
    }
    if (document.documentElement) document.documentElement.classList.remove('pp-lb-open');
    const prev = state.previousFocus;
    state.previousFocus = null;
    if (prev && typeof prev.focus === 'function') {
      try { prev.focus({ preventScroll: true }); } catch {}
    }
  }

  function isOpen() {
    return Boolean(state.open);
  }

  function handleToolbarAction(act) {
    if (act === 'close') close();
    else if (act === 'prev') stepGallery(-1);
    else if (act === 'next') stepGallery(1);
    else if (act === 'zoom-in') zoomInStep();
    else if (act === 'zoom-out') zoomOutStep();
    else if (act === 'fit') applyFit();
    else if (act === 'actual') applyActualSize();
    else if (act === 'rotate') rotateRight();
  }

  function bindModalEvents(d) {
    d.root.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (btn) {
        e.preventDefault();
        e.stopPropagation();
        handleToolbarAction(btn.getAttribute('data-act'));
      }
    });

    d.imgEl.addEventListener('load', () => {
      if (!state.open) return;
      const nw = Number(d.imgEl.naturalWidth) || 0;
      const nh = Number(d.imgEl.naturalHeight) || 0;
      if (nw > 0 && nh > 0 && (nw !== state.naturalW || nh !== state.naturalH)) {
        state.naturalW = nw;
        state.naturalH = nh;
        if (state.items[state.index]) {
          state.items[state.index].naturalWidth = nw;
          state.items[state.index].naturalHeight = nh;
        }
        updateHud();
        applyFit();
      }
    });

    d.stage.addEventListener('wheel', (e) => {
      if (!state.open) return;
      e.preventDefault();
      e.stopPropagation();
      const factor = Math.exp(-(Number(e.deltaY) || 0) * 0.0018);
      zoomTo(state.scale * factor, e.clientX, e.clientY);
    }, { passive: false });

    d.stage.addEventListener('dblclick', (e) => {
      if (!state.open) return;
      if (e.target && e.target.closest && e.target.closest('.pp-lb-nav, [data-act]')) return;
      e.preventDefault();
      e.stopPropagation();
      const fit = computeFitScale();
      state.fitScale = fit;
      const nearFit = Math.abs(state.scale - fit) <= Math.max(0.05, fit * 0.08);
      if (nearFit) {
        const target = Math.min(MAX_SCALE, Math.max(fit * 2, 1.5));
        zoomTo(target, e.clientX, e.clientY);
      } else {
        applyFit();
      }
    });

    d.stage.addEventListener('pointerdown', (e) => {
      if (!state.open) return;
      if (e.button != null && e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('.pp-lb-nav, [data-act]')) return;
      const onImg = Boolean(e.target && e.target.closest && e.target.closest('.pp-lb-img-wrap'));
      state.drag = {
        pointerId: e.pointerId,
        startX: e.clientX || 0,
        startY: e.clientY || 0,
        origPanX: state.panX,
        origPanY: state.panY,
        moved: false,
        onImg,
      };
      if (onImg) {
        d.stage.classList.add('is-dragging');
        if (typeof d.stage.setPointerCapture === 'function' && e.pointerId != null) {
          try { d.stage.setPointerCapture(e.pointerId); } catch {}
        }
      }
    });

    d.stage.addEventListener('pointermove', (e) => {
      if (!state.drag) return;
      if (state.drag.pointerId != null && e.pointerId != null && e.pointerId !== state.drag.pointerId) return;
      const dx = (e.clientX || 0) - state.drag.startX;
      const dy = (e.clientY || 0) - state.drag.startY;
      if (!state.drag.moved && Math.hypot(dx, dy) > 4) {
        state.drag.moved = true;
        d.stage.classList.add('is-dragging');
        if (typeof d.stage.setPointerCapture === 'function' && e.pointerId != null) {
          try { d.stage.setPointerCapture(e.pointerId); } catch {}
        }
      }
      if (state.drag.moved) {
        state.panX = state.drag.origPanX + dx;
        state.panY = state.drag.origPanY + dy;
        renderTransform();
      }
    });

    function finishDrag(e) {
      if (!state.drag) return;
      if (state.drag.pointerId != null && e && e.pointerId != null && e.pointerId !== state.drag.pointerId) return;
      const wasMoved = state.drag.moved;
      const pid = state.drag.pointerId;
      state.drag = null;
      d.stage.classList.remove('is-dragging');
      if (typeof d.stage.releasePointerCapture === 'function' && pid != null) {
        try { d.stage.releasePointerCapture(pid); } catch {}
      }
      if (wasMoved) {
        state.ignoreNextBackdropClick = true;
        setTimeout(() => { state.ignoreNextBackdropClick = false; }, 0);
      }
    }

    d.stage.addEventListener('pointerup', finishDrag);
    d.stage.addEventListener('pointercancel', finishDrag);

    d.stage.addEventListener('click', (e) => {
      if (!state.open) return;
      if (state.ignoreNextBackdropClick) {
        state.ignoreNextBackdropClick = false;
        return;
      }
      if (e.target && e.target.closest && e.target.closest('.pp-lb-img-wrap, .pp-lb-nav, .pp-lb-toolbar, .pp-lb-topbar')) {
        return;
      }
      close();
    });
  }

  function findTriggerImage(target) {
    if (!target || target.nodeType !== 1) return null;
    if (target.closest && target.closest('#ppImageLightbox, .block-editor-box')) return null;
    const img = target.closest ? target.closest(TRIGGER_SEL) : (target.matches && target.matches(TRIGGER_SEL) ? target : null);
    return img || null;
  }

  function hasTextSelection() {
    try {
      const sel = window.getSelection && window.getSelection();
      return Boolean(sel && !sel.isCollapsed);
    } catch {
      return false;
    }
  }

  function onDocumentClick(e) {
    if (state.open) return;
    if (e.button != null && e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const img = findTriggerImage(e.target);
    if (!img) return;
    if (hasTextSelection()) return;
    if (!isLoadedImage(img)) return;
    e.preventDefault();
    e.stopPropagation();
    open(img);
  }

  function onDocumentDblClick(e) {
    const img = findTriggerImage(e.target);
    if (!img) return;
    if (img.classList && img.classList.contains('paper-img')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function bindDocumentDelegation() {
    if (bound) return;
    bound = true;
    document.addEventListener('click', onDocumentClick, true);
    document.addEventListener('dblclick', onDocumentDblClick, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindDocumentDelegation, { once: true });
  } else {
    bindDocumentDelegation();
  }

  window.PaperPaneLightbox = {
    open,
    close,
    isOpen,
  };
})();
