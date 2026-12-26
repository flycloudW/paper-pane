(function () {
  'use strict';

  const AGENT_MODEL_STORAGE_KEY = 'wp_agent_model';

  const AGENT_MODEL_GROUPS = {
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

  function getSavedAgentModelId() {
    try {
      const v = String(localStorage.getItem(AGENT_MODEL_STORAGE_KEY) || '').trim();
      return v || '';
    } catch { return ''; }
  }

  function saveAgentModelIdLocal(modelId) {
    try { localStorage.setItem(AGENT_MODEL_STORAGE_KEY, String(modelId || 'inherit').trim() || 'inherit'); } catch {}
  }

  function shortenModelLabel(raw) {
    const s = String(raw || '').trim();
    if (!s || s === 'inherit') return '模型';
    return s.length > 16 ? `${s.slice(0, 15)}…` : s;
  }

  function createAgentModelsUi(opts = {}) {
    const {
      state = {},
      el = null,
      getEl = null,
      api = null,
      toast = () => {},
      isVscodeHost = () => false,
      isCodexAppHost = () => false,
      postToHostParent = () => {},
      closeMoreMenu = () => {},
      getReviewQueue = () => null,
      getOutlineRail = () => null,
      onModelChanged = null,
    } = opts;

    let agentModelSelectSeq = 0;

    function resolveEl(id) {
      if (typeof getEl === 'function') return getEl(id);
      if (typeof el === 'function') return el(id);
      if (el && typeof el === 'object' && id in el) {
        const v = el[id];
        return typeof v === 'function' ? v() : v;
      }
      return (typeof document !== 'undefined' && document.getElementById) ? document.getElementById(id) : null;
    }

    function getMergedAgentModels() {
      const fallbackInherit = {
        id: 'inherit', label: '跟随主对话', shortLabel: '模型',
        group: 'default', desc: '不强制覆盖，沿用当前对话模型', removable: false,
      };
      const backend = Array.isArray(state.agentModels) ? state.agentModels : [];
      const seen = new Set();
      let inheritItem = null;
      const hostItems = [];
      const restItems = [];

      for (const raw of backend) {
        if (!raw || typeof raw !== 'object') continue;
        const id = String(raw.id || '').trim();
        if (!id) continue;
        if (id === 'inherit') {
          if (!inheritItem) inheritItem = { ...fallbackInherit, ...raw, id: 'inherit', removable: false };
        } else if (String(raw.group || '').toLowerCase() === 'host') {
          if (!seen.has(id)) { seen.add(id); hostItems.push({ ...raw, id }); }
        }
      }
      for (const hm of (Array.isArray(state.hostAgentModels) ? state.hostAgentModels : [])) {
        if (!hm || typeof hm !== 'object') continue;
        const id = String(hm.id || '').trim();
        if (!id || id === 'inherit' || seen.has(id)) continue;
        seen.add(id);
        const label = String(hm.name || id).trim();
        const descParts = [hm.vendor, hm.family, hm.maxInputTokens ? `${Math.round(Number(hm.maxInputTokens) / 1000)}k` : ''].filter(Boolean);
        hostItems.push({
          id,
          label,
          shortLabel: shortenModelLabel(label),
          group: 'host',
          desc: descParts.join(' · ') || 'VS Code 宿主实时模型',
          removable: false,
        });
      }
      for (const raw of backend) {
        if (!raw || typeof raw !== 'object') continue;
        const id = String(raw.id || '').trim();
        if (!id || id === 'inherit' || seen.has(id)) continue;
        seen.add(id);
        restItems.push({ ...raw, id });
      }
      return [inheritItem || fallbackInherit, ...hostItems, ...restItems];
    }

    function getSelectedModelInfo() {
      const id = String(state.agentModelId || 'inherit').trim() || 'inherit';
      const merged = getMergedAgentModels();
      const hit = merged.find((m) => m.id === id);
      if (hit) {
        return {
          id: hit.id,
          label: hit.label || hit.id,
          shortLabel: hit.id === 'inherit' ? '模型' : (hit.shortLabel || shortenModelLabel(hit.label || hit.id)),
        };
      }
      return { id, label: id, shortLabel: shortenModelLabel(id) };
    }

    function getAgentModelsMetaText() {
      const hm = state.hostModelsMeta;
      const hostCount = Array.isArray(state.hostAgentModels) ? state.hostAgentModels.length : 0;
      if (hm && hm.available && hostCount > 0) {
        const src = hm.source || 'vscode.lm';
        return `${src} · ${hostCount} 个实时`;
      }
      if (state.agentModelsMeta) return state.agentModelsMeta;
      return state.agentModelsLive ? '已实时刷新' : '内置档位';
    }

    function positionAgentModelPopover() {
      const pop = resolveEl('agentModelPopover');
      const btn = resolveEl('btnAgentModel');
      if (!pop || !btn || pop.classList.contains('hidden')) return;
      const rect = btn.getBoundingClientRect();
      const popW = Math.min(268, Math.max(220, window.innerWidth - 16));
      let left = rect.right - popW;
      if (left < 8) left = 8;
      if (left + popW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - popW - 8);
      const top = Math.min(Math.max(8, rect.bottom + 6), Math.max(8, window.innerHeight - 180));
      pop.style.left = `${Math.round(left)}px`;
      pop.style.right = 'auto';
      pop.style.top = `${Math.round(top)}px`;
      pop.style.maxHeight = `${Math.max(180, Math.min(410, window.innerHeight - top - 12))}px`;
    }

    function scrollSelectedAgentModelIntoView() {
      const listEl = resolveEl('agentModelList');
      if (!listEl) return;
      const sel = listEl.querySelector('.am-item.is-selected');
      if (sel && typeof sel.scrollIntoView === 'function') {
        sel.scrollIntoView({ block: 'nearest' });
      }
    }

    function closeAgentModelPopover(restoreFocus = false) {
      const pop = resolveEl('agentModelPopover');
      const btn = resolveEl('btnAgentModel');
      const wasOpen = Boolean(pop && !pop.classList.contains('hidden'));
      const hadFocus = Boolean(
        (pop && document.activeElement && pop.contains(document.activeElement))
        || (btn && document.activeElement === btn)
      );
      if (pop) pop.classList.add('hidden');
      if (btn) {
        btn.classList.remove('is-open');
        btn.setAttribute('aria-expanded', 'false');
        if (restoreFocus && wasOpen && hadFocus) btn.focus();
      }
    }

    function renderAgentModelUi() {
      const merged = getMergedAgentModels();
      const cur = getSelectedModelInfo();
      const metaText = state.agentModelsLoading ? '正在实时拉取…' : getAgentModelsMetaText();
      const lbl = resolveEl('agentModelLabel');
      const btn = resolveEl('btnAgentModel');
      const metaEl = resolveEl('agentModelMeta');
      const refreshBtn = resolveEl('btnRefreshAgentModels');
      const listEl = resolveEl('agentModelList');

      if (lbl) lbl.textContent = cur.id === 'inherit' ? '模型' : (cur.shortLabel || '模型');
      if (btn) {
        btn.classList.toggle('is-custom', cur.id !== 'inherit');
        btn.title = `子代理模型：${cur.label}（${cur.id}）· 点击切换或实时拉取`;
      }
      if (metaEl) metaEl.textContent = metaText;
      if (refreshBtn) refreshBtn.classList.toggle('is-spinning', Boolean(state.agentModelsLoading));

      if (listEl) {
        while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
        const buckets = new Map();
        const topItems = [];
        for (const item of merged) {
          if (item.id === 'inherit') { topItems.push(item); continue; }
          const gKey = String(item.group || 'tier').trim().toLowerCase();
          const gMeta = AGENT_MODEL_GROUPS[gKey] || { order: 5, title: item.group || '其他模型' };
          const bKey = `${gMeta.order}:${gMeta.title}`;
          if (!buckets.has(bKey)) buckets.set(bKey, { order: gMeta.order, title: gMeta.title, items: [] });
          buckets.get(bKey).items.push(item);
        }
        const appendItemRow = (item) => {
          const isSel = item.id === cur.id;
          const row = document.createElement('div');
          row.className = 'am-item-row';
          const optBtn = document.createElement('button');
          optBtn.type = 'button';
          optBtn.className = `am-item${isSel ? ' is-selected' : ''}`;
          optBtn.setAttribute('role', 'radio');
          optBtn.setAttribute('aria-checked', isSel ? 'true' : 'false');
          optBtn.title = `${item.label || item.id} (${item.id})`;
          const main = document.createElement('span');
          main.className = 'am-item-main';
          const nameEl = document.createElement('span');
          nameEl.className = 'am-item-name';
          nameEl.textContent = item.label || item.id;
          main.appendChild(nameEl);
          const subText = item.desc || (item.label && item.label !== item.id ? item.id : '');
          if (subText) {
            const descEl = document.createElement('span');
            descEl.className = 'am-item-desc';
            descEl.textContent = subText;
            main.appendChild(descEl);
          }
          const chk = document.createElement('span');
          chk.className = 'am-item-check';
          chk.setAttribute('aria-hidden', 'true');
          chk.textContent = isSel ? '✓' : '';
          optBtn.appendChild(main);
          optBtn.appendChild(chk);
          optBtn.onclick = () => selectAgentModel(item.id, { closeAfter: true });
          row.appendChild(optBtn);
          if (item.id !== 'inherit' && (item.removable || String(item.group || '').toLowerCase() === 'custom')) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'am-del-btn';
            delBtn.title = `移除自定义模型 ${item.id}`;
            delBtn.setAttribute('aria-label', `移除自定义模型 ${item.id}`);
            delBtn.textContent = '×';
            delBtn.onclick = (ev) => { ev.stopPropagation(); removeCustomAgentModel(item.id); };
            row.appendChild(delBtn);
          }
          listEl.appendChild(row);
        };
        for (const item of topItems) appendItemRow(item);
        for (const b of Array.from(buckets.values()).sort((a, b) => a.order - b.order)) {
          const hdr = document.createElement('div');
          hdr.className = 'am-group-label';
          hdr.textContent = b.title;
          listEl.appendChild(hdr);
          for (const item of b.items) appendItemRow(item);
        }
      }
      const reviewQueue = getReviewQueue();
      if (reviewQueue && typeof reviewQueue.setAgentModels === 'function') {
        reviewQueue.setAgentModels(merged, cur.id, metaText);
      }
      if (reviewQueue && typeof reviewQueue.setModelsRefreshing === 'function') {
        reviewQueue.setModelsRefreshing(state.agentModelsLoading);
      }
      if (typeof onModelChanged === 'function') {
        onModelChanged({ merged, selected: cur, metaText, loading: Boolean(state.agentModelsLoading) });
      }
    }

    function isHostOnlyModel(modelId) {
      const id = String(modelId || '').trim();
      if (!id || id === 'inherit') return false;
      const inBackend = Array.isArray(state.agentModels) && state.agentModels.some((m) => m && m.id === id);
      if (inBackend) return false;
      return Array.isArray(state.hostAgentModels) && state.hostAgentModels.some((m) => m && String(m.id || '').trim() === id);
    }

    async function loadAgentModels({ refresh = false, silent = true } = {}) {
      const seqAtStart = agentModelSelectSeq;
      state.agentModelsLoading = true;
      renderAgentModelUi();
      if (isVscodeHost()) {
        postToHostParent({ type: 'mdwp:request-models', refresh: Boolean(refresh) });
      }
      try {
        const qs = new URLSearchParams();
        if (refresh) qs.set('refresh', '1');
        if (isCodexAppHost()) qs.set('host', 'codex-app');
        const url = qs.toString() ? `/api/agent/models?${qs.toString()}` : '/api/agent/models';
        const res = await api(url);
        if (Array.isArray(res.models)) state.agentModels = res.models;
        state.agentModelsLive = Boolean(res.live);
        state.agentModelsMeta = String(res.sourceLabel || '').trim();
        if (seqAtStart === agentModelSelectSeq && typeof res.selectedModel === 'string' && res.selectedModel.trim()) {
          state.agentModelId = res.selectedModel.trim();
          saveAgentModelIdLocal(state.agentModelId);
        }
        if (!silent) toast(`已刷新可用模型列表（${getMergedAgentModels().length} 项）`);
      } catch (err) {
        if (!silent) toast(`拉取模型列表失败: ${err.message}`, true);
      } finally {
        state.agentModelsLoading = false;
        renderAgentModelUi();
      }
    }

    async function selectAgentModel(modelId, { closeAfter = false } = {}) {
      const id = String(modelId || 'inherit').trim() || 'inherit';
      const mySeq = ++agentModelSelectSeq;
      const hostProvided = isHostOnlyModel(id);
      state.agentModelId = id;
      saveAgentModelIdLocal(id);
      renderAgentModelUi();
      if (closeAfter) closeAgentModelPopover(false);
      try {
        const body = { modelId: id, hostProvided };
        if (isCodexAppHost()) body.host = 'codex-app';
        const res = await api('/api/agent/models/select', { method: 'POST', body });
        if (mySeq !== agentModelSelectSeq) return;
        if (Array.isArray(res.models)) state.agentModels = res.models;
        if (typeof res.selectedModel === 'string' && res.selectedModel.trim()) {
          state.agentModelId = res.selectedModel.trim();
          saveAgentModelIdLocal(state.agentModelId);
        }
        renderAgentModelUi();
      } catch (err) {
        toast(`保存模型偏好失败（已本地暂存）: ${err.message}`, true);
      }
    }

    async function addCustomAgentModel(rawId) {
      const id = String(rawId || '').trim();
      if (!id) { toast('请输入自定义模型 ID', true); return; }
      if (!/^[A-Za-z0-9][A-Za-z0-9 ._()/:+-]{0,119}$/.test(id)) {
        toast('非法模型 ID（须以字母或数字开头，长度 ≤ 120，禁止引号与控制字符）', true);
        return;
      }
      const mySeq = ++agentModelSelectSeq;
      try {
        const body = { action: 'add', modelId: id, select: true };
        if (isCodexAppHost()) body.host = 'codex-app';
        const res = await api('/api/agent/models/custom', {
          method: 'POST',
          body,
        });
        if (mySeq !== agentModelSelectSeq) return;
        if (Array.isArray(res.models)) state.agentModels = res.models;
        state.agentModelId = String(res.selectedModel || id).trim() || id;
        saveAgentModelIdLocal(state.agentModelId);
        const inp = resolveEl('customModelInput');
        if (inp) inp.value = '';
        renderAgentModelUi();
        scrollSelectedAgentModelIntoView();
        toast(`已添加并选中自定义模型：${state.agentModelId}`);
      } catch (err) {
        toast(`添加自定义模型失败: ${err.message}`, true);
      }
    }

    async function removeCustomAgentModel(modelId) {
      const id = String(modelId || '').trim();
      if (!id) return;
      const mySeq = ++agentModelSelectSeq;
      try {
        const body = { action: 'remove', modelId: id };
        if (isCodexAppHost()) body.host = 'codex-app';
        const res = await api('/api/agent/models/custom', {
          method: 'POST',
          body,
        });
        if (mySeq !== agentModelSelectSeq) return;
        if (Array.isArray(res.models)) state.agentModels = res.models;
        state.agentModelId = String(res.selectedModel || (state.agentModelId === id ? 'inherit' : state.agentModelId)).trim() || 'inherit';
        saveAgentModelIdLocal(state.agentModelId);
        renderAgentModelUi();
        toast(`已移除自定义模型：${id}`);
      } catch (err) {
        toast(`移除自定义模型失败: ${err.message}`, true);
      }
    }

    function bindAgentModelEvents() {
      const btnModel = resolveEl('btnAgentModel');
      if (btnModel) {
        btnModel.onclick = (e) => {
          e.stopPropagation();
          const pop = resolveEl('agentModelPopover');
          if (!pop) return;
          const willOpen = pop.classList.contains('hidden');
          if (willOpen) {
            closeMoreMenu();
            const outlineRail = getOutlineRail();
            const reviewQueue = getReviewQueue();
            if (outlineRail) outlineRail.closeAll();
            if (reviewQueue) reviewQueue.close();
            pop.classList.remove('hidden');
            btnModel.classList.add('is-open');
            btnModel.setAttribute('aria-expanded', 'true');
            positionAgentModelPopover();
            scrollSelectedAgentModelIntoView();
            loadAgentModels({ refresh: true, silent: true }).then(() => {
              if (!pop.classList.contains('hidden')) scrollSelectedAgentModelIntoView();
            }).catch(() => {});
          } else {
            closeAgentModelPopover();
          }
        };
        document.addEventListener('pointerdown', (e) => {
          const pop = resolveEl('agentModelPopover');
          const btn = resolveEl('btnAgentModel');
          if (!pop || pop.classList.contains('hidden')) return;
          if (pop.contains(e.target) || (btn && btn.contains(e.target))) return;
          closeAgentModelPopover();
        }, true);
        window.addEventListener('resize', () => positionAgentModelPopover());
      }
      const btnRefresh = resolveEl('btnRefreshAgentModels');
      if (btnRefresh) {
        btnRefresh.onclick = (e) => {
          e.stopPropagation();
          loadAgentModels({ refresh: true, silent: false }).catch(() => {});
        };
      }
      const btnAdd = resolveEl('btnAddCustomModel');
      if (btnAdd) {
        btnAdd.onclick = () => {
          const inp = resolveEl('customModelInput');
          addCustomAgentModel(inp ? inp.value : '');
        };
      }
      const inpCustom = resolveEl('customModelInput');
      if (inpCustom) {
        inpCustom.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            addCustomAgentModel(e.target.value);
          }
        });
      }
    }

    return {
      getSavedAgentModelId,
      saveAgentModelIdLocal,
      shortenModelLabel,
      getMergedAgentModels,
      getSelectedModelInfo,
      getAgentModelsMetaText,
      positionAgentModelPopover,
      scrollSelectedAgentModelIntoView,
      closeAgentModelPopover,
      renderAgentModelUi,
      isHostOnlyModel,
      loadAgentModels,
      selectAgentModel,
      addCustomAgentModel,
      removeCustomAgentModel,
      bindAgentModelEvents,
    };
  }

  window.PaperPaneAgentModelsUI = {
    AGENT_MODEL_STORAGE_KEY,
    getSavedAgentModelId,
    saveAgentModelIdLocal,
    shortenModelLabel,
    createAgentModelsUi,
  };
})();
