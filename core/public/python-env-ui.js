(function () {
  'use strict';

  function normalizePythonPathInput(raw) {
    let s = String(raw || '').trim();
    while (s.length >= 2) {
      const a = s[0];
      const b = s[s.length - 1];
      const matched = (a === '"' && b === '"')
        || (a === "'" && b === "'")
        || (a === '`' && b === '`')
        || (a === '\u201c' && b === '\u201d')
        || (a === '\u2018' && b === '\u2019');
      if (!matched) break;
      s = s.slice(1, -1).trim();
    }
    return s;
  }

  function isPythonError(err) {
    if (!err) return false;
    const data = err && typeof err === 'object' ? err.data : null;
    const code = data && typeof data === 'object' ? String(data.code || '') : '';
    if (code === 'PYTHON_MISSING' || code === 'PYTHON_LXML_MISSING') return true;
    const rawStatus = (err && typeof err === 'object' && err.status !== undefined)
      ? err.status
      : (data && typeof data === 'object' ? data.status : 0);
    const status = Number(rawStatus) || 0;
    if (status && !(status >= 500 || status === 400)) return false;
    const msg = String((err && typeof err === 'object' && err.message) ? err.message : err);
    return /未检测到可用 Python|No module named ['"]lxml['"]|缺少 lxml/i.test(msg);
  }

  function formatSourceLabel(source) {
    const s = String(source || '').trim().toLowerCase();
    if (s === 'state') return '共享配置 (state)';
    if (s === 'path') return '系统 PATH (path)';
    if (s === 'auto') return '自动探测 (auto)';
    if (s === 'env') return '环境变量 (env)';
    if (s === 'override') return '启动参数 (override)';
    return s ? `(${s})` : '自动探测 (auto)';
  }

  function shortExeName(p) {
    return String(p || '').split(/[\\/]/).pop() || 'python';
  }

  function extractCapabilities(res) {
    if (!res || typeof res !== 'object') return null;
    if (res.capabilities && typeof res.capabilities === 'object') return res.capabilities;
    if ('python' in res) return res;
    return null;
  }

  function createPythonEnvUi(opts = {}) {
    const {
      getEl = null,
      api = null,
      toast = () => {},
      getCapabilities = () => null,
      setCapabilities = () => {},
      getCurrentFile = () => '',
      retryOpenDocx = null,
    } = opts;

    let dismissed = false;
    let manualOpen = false;
    let pendingRetryDocxPath = '';
    let pendingRetryAutoPreview = false;
    let busy = false;
    let lastCaps = null;
    let lastReasonMessage = '';
    let mutationVersion = 0;
    let settingsReadSeq = 0;

    function clearPendingRetry() {
      pendingRetryDocxPath = '';
      pendingRetryAutoPreview = false;
    }

    function isSameDocPath(a, b) {
      const sa = String(a || '').trim();
      const sb = String(b || '').trim();
      if (!sa || !sb) return false;
      const caps = (typeof getCapabilities === 'function' ? getCapabilities() : null) || lastCaps;
      if (caps && caps.platform === 'linux') return sa === sb;
      if (caps && caps.platform === 'win32') {
        return sa.replace(/\\/g, '/').toLowerCase() === sb.replace(/\\/g, '/').toLowerCase();
      }
      return sa.toLowerCase() === sb.toLowerCase();
    }

    function canRetryPendingDocx() {
      if (!pendingRetryDocxPath || typeof retryOpenDocx !== 'function') return false;
      const cur = typeof getCurrentFile === 'function' ? String(getCurrentFile() || '').trim() : '';
      if (cur && !isSameDocPath(cur, pendingRetryDocxPath)) return false;
      return true;
    }

    function resolveEl(id) {
      if (typeof getEl === 'function') return getEl(id);
      return (typeof document !== 'undefined' && document.getElementById) ? document.getElementById(id) : null;
    }

    function isConfigPanelVisible() {
      const panel = resolveEl('pyConfigPanel');
      const banner = resolveEl('pythonEnvBanner');
      return Boolean(panel && banner && !banner.classList.contains('hidden') && !panel.classList.contains('hidden'));
    }

    function setHint(text, kind = '') {
      const el = resolveEl('pyConfigHint');
      if (!el) return;
      const msg = String(text || '').trim();
      el.classList.remove('is-error', 'is-ok', 'is-warn');
      if (!msg) {
        el.textContent = '';
        el.classList.add('hidden');
        return;
      }
      if (kind === 'error') el.classList.add('is-error');
      else if (kind === 'ok') el.classList.add('is-ok');
      else if (kind === 'warn') el.classList.add('is-warn');
      el.textContent = msg;
      el.classList.remove('hidden');
    }

    function setBusy(nextBusy, mode = '') {
      busy = Boolean(nextBusy);
      const saveBtn = resolveEl('btnPySavePath');
      const redetectBtn = resolveEl('btnPyRedetect');
      const clearBtn = resolveEl('btnPyClearPath');
      const browseBtn = resolveEl('btnPyBrowse');
      if (saveBtn) {
        saveBtn.disabled = busy;
        saveBtn.textContent = (busy && mode === 'save') ? '校验中…' : '保存并应用';
      }
      if (redetectBtn) {
        redetectBtn.disabled = busy;
        redetectBtn.textContent = (busy && mode === 'redetect') ? '检测中…' : '重新检测';
      }
      if (clearBtn) clearBtn.disabled = busy;
      if (browseBtn) browseBtn.disabled = busy;
      const candRow = resolveEl('pyCandidatesRow');
      if (candRow) {
        candRow.querySelectorAll('button.py-cand-chip').forEach((btn) => {
          btn.disabled = busy;
        });
      }
    }

    function focusPathInput() {
      const inp = resolveEl('pyPathInput');
      if (!inp) return;
      const run = () => {
        try {
          inp.focus();
          inp.select();
        } catch {}
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else run();
    }

    function renderCandidates(candidates) {
      const row = resolveEl('pyCandidatesRow');
      if (!row) return;
      while (row.firstChild) row.removeChild(row.firstChild);
      const list = Array.isArray(candidates)
        ? candidates.filter((c) => c && typeof c.executable === 'string' && c.executable.trim())
        : [];
      if (!list.length) {
        row.classList.add('hidden');
        return;
      }
      row.classList.remove('hidden');
      const label = document.createElement('span');
      label.className = 'py-candidates-label';
      label.textContent = '本机已发现：';
      row.appendChild(label);

      for (const cand of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = cand.selected ? 'py-cand-chip is-selected' : 'py-cand-chip';
        btn.setAttribute('aria-pressed', cand.selected ? 'true' : 'false');
        btn.disabled = busy;
        const ver = cand.version ? `Python ${cand.version}` : shortExeName(cand.executable);
        const parts = [ver, `lxml ${cand.lxml ? '✓' : '✕'}`];
        if (cand.pymupdf) parts.push('pymupdf ✓');
        if (cand.wordCom) parts.push('wordCom ✓');
        btn.textContent = `${cand.selected ? '✓ ' : ''}${parts.join(' · ')}`;
        btn.title = cand.source
          ? `${cand.executable}\n来源：${formatSourceLabel(cand.source)}`
          : cand.executable;
        btn.addEventListener('click', () => {
          if (busy) return;
          const inp = resolveEl('pyPathInput');
          if (inp) inp.value = cand.executable;
          savePath(cand.executable);
        });
        row.appendChild(btn);
      }
    }

    function syncFromCapabilities(caps, { forceOpen = false, expandConfig = false, reasonMessage = '' } = {}) {
      lastCaps = (caps && typeof caps === 'object') ? caps : null;
      const hasIssue = !lastCaps || !lastCaps.python || !lastCaps.lxml;
      const cleanReason = String(reasonMessage || '').trim();
      if (cleanReason) lastReasonMessage = cleanReason;
      else if (!hasIssue) lastReasonMessage = '';

      const banner = resolveEl('pythonEnvBanner');
      const titleEl = resolveEl('pyBannerTitle');
      const descEl = resolveEl('pyBannerDesc');
      const configPanel = resolveEl('pyConfigPanel');
      const toggleBtn = resolveEl('btnPyToggleConfig');
      const pathInput = resolveEl('pyPathInput');
      const clearBtn = resolveEl('btnPyClearPath');

      let title = '';
      let desc = '';
      if (!lastCaps || !lastCaps.python) {
        title = '未检测到可用 Python 环境';
        desc = cleanReason || lastReasonMessage
          || 'Word (.docx) 编辑与真分页渲染需要本地 Python（含 lxml），指定路径后将写入共享配置跨 Antigravity / VS Code / Codex 生效。';
      } else if (!lastCaps.lxml) {
        title = '当前 Python 缺少 lxml 依赖';
        const pyTag = [
          lastCaps.pythonVersion ? `Python ${lastCaps.pythonVersion}` : '',
          lastCaps.pythonExecutable || '',
        ].filter(Boolean).join(' · ') || '当前解释器';
        desc = cleanReason || lastReasonMessage
          || `当前解释器（${pyTag}）缺少 lxml，无法编辑 .docx。可切换含 lxml 的 Python 路径，或执行 pip install lxml 后点「重新检测」。`;
      } else {
        title = 'Python 环境已就绪';
        const verPart = lastCaps.pythonVersion ? `Python ${lastCaps.pythonVersion}` : 'Python';
        const exePart = lastCaps.pythonExecutable ? ` (${lastCaps.pythonExecutable})` : '';
        const srcPart = ` · 来源：${formatSourceLabel(lastCaps.pythonSource)}`;
        const depPart = ` · lxml ${lastCaps.lxml ? '✓' : '✕'} · pymupdf ${lastCaps.pymupdf ? '✓' : '✕'} · wordCom ${lastCaps.wordCom ? '✓' : '✕'}`;
        desc = `${verPart}${exePart}${srcPart}${depPart}`;
      }
      if (lastCaps && lastCaps.pythonLockedByEnv) {
        desc += '（注：当前进程已由 MD_WORD_PREVIEW_PYTHON / CLI 参数覆盖锁定。）';
      }

      if (titleEl) titleEl.textContent = title;
      if (descEl) descEl.textContent = desc;

      if (pathInput && (typeof document === 'undefined' || document.activeElement !== pathInput)) {
        const nextVal = (lastCaps && (lastCaps.savedPythonPath || lastCaps.pythonExecutable)) || '';
        if (nextVal || !pathInput.value.trim()) pathInput.value = nextVal;
      }
      if (clearBtn) {
        clearBtn.classList.toggle('hidden', !Boolean(lastCaps && lastCaps.savedPythonPath));
      }

      renderCandidates(lastCaps && lastCaps.pythonCandidates);

      const shouldShow = (hasIssue && !dismissed) || Boolean(forceOpen) || manualOpen;
      if (banner) {
        banner.setAttribute('role', hasIssue ? 'alert' : 'status');
        banner.classList.toggle('is-ok', !hasIssue);
        banner.classList.toggle('hidden', !shouldShow);
      }
      if (configPanel) {
        if (expandConfig && shouldShow) {
          configPanel.classList.remove('hidden');
          if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
        } else if (!shouldShow) {
          configPanel.classList.add('hidden');
          if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
        }
      }
    }

    function handlePythonError(err, { docxPath = '', autoPreview = false } = {}) {
      if (!isPythonError(err)) return false;
      const cleanDocx = String(docxPath || '').trim();
      if (cleanDocx && /\.docx$/i.test(cleanDocx)) {
        pendingRetryDocxPath = cleanDocx;
        pendingRetryAutoPreview = Boolean(autoPreview);
      } else {
        clearPendingRetry();
      }
      dismissed = false;
      const msg = String((err && typeof err === 'object' && err.message) ? err.message : (err || '')).trim();
      const data = err && typeof err === 'object' ? err.data : null;
      const code = data && typeof data === 'object' ? String(data.code || '') : '';
      const base = getCapabilities() || lastCaps || {};
      let effectiveCaps = { ...base };
      if (code === 'PYTHON_MISSING' || (!code && /未检测到可用 Python/i.test(msg))) {
        effectiveCaps = { ...base, python: false, lxml: false, pythonIssue: 'missing_python' };
      } else if (code === 'PYTHON_LXML_MISSING' || /No module named ['"]lxml['"]|缺少 lxml/i.test(msg)) {
        effectiveCaps = { ...base, python: true, lxml: false, pythonIssue: 'missing_lxml' };
      }
      setHint('');
      syncFromCapabilities(effectiveCaps, {
        forceOpen: true,
        expandConfig: true,
        reasonMessage: msg,
      });
      focusPathInput();
      return true;
    }

    function openSettings() {
      manualOpen = true;
      dismissed = false;
      if (!busy) setHint('');
      syncFromCapabilities(getCapabilities() || lastCaps, {
        forceOpen: true,
        expandConfig: true,
      });
      focusPathInput();
      if (busy || typeof api !== 'function') return;
      const readSeq = ++settingsReadSeq;
      const mutVer = mutationVersion;
      api('/api/capabilities').then((res) => {
        if (readSeq !== settingsReadSeq || mutVer !== mutationVersion || busy) return;
        const caps = extractCapabilities(res);
        if (!caps) return;
        setCapabilities(caps);
        syncFromCapabilities(caps, {
          forceOpen: manualOpen,
          expandConfig: manualOpen,
        });
      }).catch(() => {});
    }

    async function consumeAndRetryDocx() {
      if (!pendingRetryDocxPath || typeof retryOpenDocx !== 'function') {
        clearPendingRetry();
        return false;
      }
      const retryPath = pendingRetryDocxPath;
      const retryAuto = pendingRetryAutoPreview;
      clearPendingRetry();
      const cur = typeof getCurrentFile === 'function' ? String(getCurrentFile() || '').trim() : '';
      if (cur && !isSameDocPath(cur, retryPath)) return false;
      try {
        await retryOpenDocx(retryPath, retryAuto);
      } catch (retryErr) {
        const msg = (retryErr && retryErr.message) ? retryErr.message : String(retryErr || '未知错误');
        toast(`自动重开文档失败: ${msg}`, true);
      }
      return true;
    }

    async function savePath(rawPath) {
      if (busy) return false;
      const inp = resolveEl('pyPathInput');
      const pythonPath = normalizePythonPathInput(rawPath !== undefined ? rawPath : (inp ? inp.value : ''));
      if (inp) inp.value = pythonPath;
      if (!pythonPath) {
        setHint('请输入或粘贴 python.exe / python3 的完整路径。', 'error');
        focusPathInput();
        return false;
      }
      if (typeof api !== 'function') return false;
      ++mutationVersion;
      setBusy(true, 'save');
      setHint('正在校验 Python 解释器与依赖…');
      let shouldRetry = false;
      try {
        const res = await api('/api/python/configure', {
          method: 'POST',
          body: { action: 'set', pythonPath },
        });
        const caps = extractCapabilities(res);
        if (caps) setCapabilities(caps);
        if (res && res.overriddenByEnv) {
          manualOpen = true;
          dismissed = false;
          syncFromCapabilities(caps || lastCaps, { forceOpen: true, expandConfig: true });
          setHint('路径已写入共享配置，但当前进程由 MD_WORD_PREVIEW_PYTHON / CLI 参数覆盖锁定，取消环境变量后将生效。', 'warn');
          toast('路径已保存（当前受环境变量覆盖）');
          return true;
        }
        if (caps && caps.python && caps.lxml) {
          manualOpen = false;
          dismissed = false;
          lastReasonMessage = '';
          setHint('');
          syncFromCapabilities(caps, { forceOpen: false, expandConfig: false });
          shouldRetry = canRetryPendingDocx();
          if (!shouldRetry) clearPendingRetry();
          toast(shouldRetry ? 'Python 环境已就绪，正在自动打开文档…' : 'Python 路径已保存并跨全端生效');
          return true;
        }
        lastReasonMessage = '';
        syncFromCapabilities(caps || lastCaps, { forceOpen: true, expandConfig: true });
        setHint('路径已写入共享配置，但该解释器缺少 lxml 依赖，请执行 pip install lxml 后点「重新检测」，或换选含 lxml 的解释器。', 'warn');
        if (!isConfigPanelVisible()) toast('路径已保存，但该解释器缺少 lxml 依赖', true);
        return true;
      } catch (err) {
        const msg = (err && err.message) ? String(err.message) : 'Python 路径无效或校验失败';
        setHint(msg, 'error');
        if (!isConfigPanelVisible()) toast(msg, true);
        return false;
      } finally {
        setBusy(false);
        if (shouldRetry) await consumeAndRetryDocx();
      }
    }

    async function redetect() {
      if (busy || typeof api !== 'function') return false;
      ++mutationVersion;
      setBusy(true, 'redetect');
      setHint('正在重新检测本机 Python 环境…');
      let shouldRetry = false;
      try {
        const res = await api('/api/python/configure', {
          method: 'POST',
          body: { action: 'redetect' },
        });
        const caps = extractCapabilities(res);
        if (caps) setCapabilities(caps);
        if (caps && caps.python && caps.lxml) {
          if (canRetryPendingDocx()) {
            manualOpen = false;
            dismissed = false;
            lastReasonMessage = '';
            setHint('');
            syncFromCapabilities(caps, { forceOpen: false, expandConfig: false });
            shouldRetry = true;
            toast('已检测到可用 Python 环境，正在自动打开文档…');
          } else if (manualOpen) {
            clearPendingRetry();
            lastReasonMessage = '';
            syncFromCapabilities(caps, { forceOpen: true, expandConfig: true });
            setHint('重新检测完成：当前 Python 环境已就绪。', 'ok');
            toast('Python 环境已就绪');
          } else {
            clearPendingRetry();
            dismissed = false;
            lastReasonMessage = '';
            setHint('');
            syncFromCapabilities(caps, { forceOpen: false, expandConfig: false });
            toast('已检测到可用 Python 环境');
          }
          return true;
        }
        lastReasonMessage = '';
        const panel = resolveEl('pyConfigPanel');
        const isExpanded = Boolean(panel && !panel.classList.contains('hidden'));
        syncFromCapabilities(caps || lastCaps, { forceOpen: true, expandConfig: isExpanded });
        const msg = (!caps || !caps.python)
          ? '重新检测完成：仍未检测到可用 Python，请手动指定解释器路径。'
          : '重新检测完成：当前 Python 仍缺少 lxml 依赖，请切换解释器或安装 lxml。';
        setHint(msg, 'warn');
        if (!isConfigPanelVisible()) toast(msg, true);
        return false;
      } catch (err) {
        const msg = (err && err.message) ? String(err.message) : '重新检测失败';
        setHint(msg, 'error');
        if (!isConfigPanelVisible()) toast(msg, true);
        return false;
      } finally {
        setBusy(false);
        if (shouldRetry) await consumeAndRetryDocx();
      }
    }

    async function clearSavedPath() {
      if (busy || typeof api !== 'function') return false;
      ++mutationVersion;
      setBusy(true, 'clear');
      setHint('正在清除共享配置并恢复自动检测…');
      let shouldRetry = false;
      try {
        const res = await api('/api/python/configure', {
          method: 'POST',
          body: { action: 'clear', pythonPath: '' },
        });
        const caps = extractCapabilities(res);
        if (caps) setCapabilities(caps);
        const inp = resolveEl('pyPathInput');
        if (inp) inp.value = (caps && caps.pythonExecutable) || '';
        if (caps && caps.python && caps.lxml) {
          if (canRetryPendingDocx()) {
            manualOpen = false;
            dismissed = false;
            lastReasonMessage = '';
            setHint('');
            syncFromCapabilities(caps, { forceOpen: false, expandConfig: false });
            shouldRetry = true;
            toast('已恢复自动检测并就绪，正在自动打开文档…');
          } else {
            clearPendingRetry();
            lastReasonMessage = '';
            syncFromCapabilities(caps, { forceOpen: manualOpen, expandConfig: manualOpen });
            setHint('已清除自定义路径，当前使用自动检测到的 Python 环境。', 'ok');
            toast('已恢复自动检测 Python');
          }
          return true;
        }
        lastReasonMessage = '';
        syncFromCapabilities(caps || lastCaps, { forceOpen: true, expandConfig: true });
        setHint('已清除自定义路径，但自动检测未找到含 lxml 的 Python。', 'warn');
        if (!isConfigPanelVisible()) toast('已清除保存路径，但自动检测未找到可用 Python', true);
        return false;
      } catch (err) {
        const msg = (err && err.message) ? String(err.message) : '恢复自动检测失败';
        setHint(msg, 'error');
        if (!isConfigPanelVisible()) toast(msg, true);
        return false;
      } finally {
        setBusy(false);
        if (shouldRetry) await consumeAndRetryDocx();
      }
    }

    function bindEvents() {
      const toggleBtn = resolveEl('btnPyToggleConfig');
      const redetectBtn = resolveEl('btnPyRedetect');
      const dismissBtn = resolveEl('btnPyDismiss');
      const saveBtn = resolveEl('btnPySavePath');
      const clearBtn = resolveEl('btnPyClearPath');
      const browseBtn = resolveEl('btnPyBrowse');
      const picker = resolveEl('pyNativePicker');
      const pathInput = resolveEl('pyPathInput');
      const configPanel = resolveEl('pyConfigPanel');
      const banner = resolveEl('pythonEnvBanner');

      if (toggleBtn && configPanel) {
        toggleBtn.addEventListener('click', () => {
          const willOpen = configPanel.classList.contains('hidden');
          configPanel.classList.toggle('hidden', !willOpen);
          toggleBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
          if (willOpen) focusPathInput();
        });
      }
      if (redetectBtn) {
        redetectBtn.addEventListener('click', () => { redetect(); });
      }
      if (dismissBtn) {
        dismissBtn.addEventListener('click', () => {
          dismissed = true;
          manualOpen = false;
          if (banner) banner.classList.add('hidden');
          if (configPanel) configPanel.classList.add('hidden');
          if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
          setHint('');
        });
      }
      if (saveBtn) {
        saveBtn.addEventListener('click', () => { savePath(); });
      }
      if (clearBtn) {
        clearBtn.addEventListener('click', () => { clearSavedPath(); });
      }
      if (pathInput) {
        pathInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            savePath(pathInput.value);
          }
        });
      }
      if (browseBtn && picker) {
        browseBtn.addEventListener('click', () => {
          if (busy) return;
          picker.click();
        });
      }
      if (picker) {
        picker.addEventListener('change', (e) => {
          const inp = e.target;
          const file = inp && inp.files && inp.files[0] ? inp.files[0] : null;
          try {
            if (!file) return;
            const fullPath = typeof file.path === 'string' ? file.path.trim() : '';
            if (fullPath) {
              if (pathInput) pathInput.value = fullPath;
              focusPathInput();
              setHint('已填入所选 Python 路径，点击「保存并应用」即可校验并生效。', 'ok');
            } else {
              focusPathInput();
              setHint(`当前浏览器环境隐藏了文件完整路径（仅获得文件名：${file.name}）。请在文件管理器中按住 Shift 右键目标 python 可执行文件选择「复制文件地址」（Copy as path），再粘贴到上方输入框。`, 'warn');
            }
          } finally {
            if (inp) inp.value = '';
          }
        });
      }
    }

    bindEvents();

    return {
      syncFromCapabilities,
      handlePythonError,
      clearPendingRetry,
      openSettings,
      savePath,
      redetect,
      clearSavedPath,
      isPythonError,
    };
  }

  window.PaperPanePythonEnvUI = { createPythonEnvUi, isPythonError };
})();
