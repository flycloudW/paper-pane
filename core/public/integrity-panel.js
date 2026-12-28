(function () {
  'use strict';

  const HONEST_PLAG_DISCLAIMER = '⚠ 提示：本地查重仅比对您手动添加的本地文献库与章节，不含知网/万方全网库，也不含图片 OCR，结果较粗糙，仅用于写作期防手头文献或跨章撞句自检，不可替代官方终检。';
  const AIGC_STATISTICAL_NOTE = '说明：评分基于本地统计特征与离线神经网络模型信号，仅作写作期 AI 腔风险提示，不可作为权威认定结论。';

  const PROSE_CONTAINERS_SEL = '.paper-p, .paper-list li, .paper-quote, .paper-table td, .paper-table th';
  const SKIP_WALKER_SEL = [
    'math', '.paper-math-inline', '.katex',
    '.block-hover-tag', '.prop-review-card',
    '.blk-tag-banner', '.fig-tag-banner', '.fig-tag-editor',
    '.bm-ribbon', '.pp-plag-hit', '[data-visual-only="1"]',
    '.xref-link', '.block-editor-box',
  ].join(', ');

  const POLL_INTERVAL_MS = 1200;
  const SSE_SILENCE_MS = 3000;

  const MODEL_CATALOG = [
    {
      key: 'l1_bge',
      defaultId: 'bge-small-zh-v1.5',
      aliases: ['bge-small-zh-v1.5', 'l1_bge', 'l1_bge_small', 'bge_small', 'bge'],
      kind: 'l1',
      tierValue: 'bge-small-zh-v1.5',
      title: 'L1 中文语义查重：bge-small-zh-v1.5',
      sizeHint: '~95 MB',
      badge: '中文语义',
      desc: '中文向量语义撞句识别（余弦 ≥ 0.85），体积小巧，CPU 亦可流畅运行。',
    },
    {
      key: 'l1_e5',
      defaultId: 'multilingual-e5-small',
      aliases: ['multilingual-e5-small', 'l1_e5', 'e5_small', 'e5', 'intfloat/multilingual-e5-small'],
      kind: 'l1',
      tierValue: 'multilingual-e5-small',
      title: 'L1 跨语言语义查重：multilingual-e5-small',
      sizeHint: '~470 MB',
      badge: '中英跨语言',
      desc: '支持中英跨语言语义查重，防范直接翻译英文 SCI 论文导致的语义撞句。',
    },
    {
      key: 'l2_bilingual',
      defaultId: 'aigc-bilingual-mmbert',
      aliases: ['aigc-bilingual-mmbert', 'l2_bilingual', 'mmbert'],
      kind: 'l2',
      tierValue: 'aigc-bilingual-mmbert',
      shortTitle: '双语轻快版',
      title: '双语轻快版：aigc-bilingual-mmbert',
      sizeHint: '~587 MB',
      approxBytes: 587 * 1024 * 1024,
      badge: '中英双语·含润色',
      desc: '单模型通吃中文与英文论文，支持识别 AI 润色痕迹，CPU/显卡均 1–3 秒跑完',
    },
    {
      key: 'l2_pro',
      defaultId: 'aigc-zh-en-pro',
      aliases: ['aigc-zh-en-pro', 'l2_pro', 'zh_en_pro'],
      kind: 'l2',
      tierValue: 'aigc-zh-en-pro',
      shortTitle: '中英双引擎高精版',
      title: '中英双引擎高精版：aigc-zh-en-pro',
      sizeHint: '~977 MB',
      approxBytes: 977 * 1024 * 1024,
      badge: '推荐',
      desc: '中文双分类器协同（实测低误报）+ 英文双语引擎自动路由，中英论文全能主力',
    },
    {
      key: 'l2_light',
      defaultId: 'qwen2.5-0.5b',
      aliases: ['qwen2.5-0.5b', 'qwen2.5-0.5b-pair', 'l2_light', 'light', '0.5b'],
      kind: 'l2',
      legacyZeroShot: true,
      tierValue: 'qwen2.5-0.5b',
      shortTitle: 'Qwen2.5-0.5B（旧版）',
      title: '旧版零样本：Qwen2.5-0.5B 双模型',
      sizeHint: '~2.0 GB',
      approxBytes: 2.0 * 1024 * 1024 * 1024,
      badge: '旧版零样本',
      desc: '旧版零样本困惑度模型，跨家族学术区分力弱于上方分类器；如已下载可在此一键删除释放空间',
    },
    {
      key: 'l2_standard',
      defaultId: 'qwen2.5-1.5b',
      aliases: ['qwen2.5-1.5b', 'qwen2.5-1.5b-pair', 'l2_standard', 'standard', '1.5b'],
      kind: 'l2',
      legacyZeroShot: true,
      tierValue: 'qwen2.5-1.5b',
      shortTitle: 'Qwen2.5-1.5B（旧版）',
      title: '旧版零样本：Qwen2.5-1.5B 双模型',
      sizeHint: '~6.0 GB',
      approxBytes: 6.0 * 1024 * 1024 * 1024,
      badge: '旧版零样本',
      desc: '旧版零样本困惑度模型，跨家族学术区分力弱于上方分类器；如已下载可在此一键删除释放空间',
    },
  ];

  const PLAG_TYPE_META = {
    report: { label: '官方报告标红', short: '报告标红', cls: 'report', priority: 4 },
    exact: { label: '精确 ≥13字', short: '精确', cls: 'exact', priority: 3 },
    fuzzy: { label: '模糊改写', short: '模糊', cls: 'fuzzy', priority: 2 },
    semantic: { label: '语义撞句', short: '语义', cls: 'semantic', priority: 1 },
  };

  function el(tag, cls, text, attrs) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (attrs && typeof attrs === 'object') {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = attrs[k];
        if (v === undefined || v === null || v === false) continue;
        if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      }
    }
    return node;
  }

  function clearEl(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function fmtPct(v) {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    const pct = n <= 1 && n >= 0 ? n * 100 : n;
    return `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
  }

  function fmtScore(v, digits) {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(digits === undefined ? 2 : digits);
  }

  function parseTermList(text) {
    if (Array.isArray(text)) {
      return Array.from(new Set(text.map((s) => String(s || '').trim()).filter(Boolean)));
    }
    const raw = String(text || '');
    return Array.from(new Set(
      raw.split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean)
    ));
  }

  function trimSnippet(text, maxLen) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    const lim = maxLen || 110;
    return s.length > lim ? `${s.slice(0, lim - 1)}…` : s;
  }

  function isCDrivePath(p) {
    return /^c:[\\/]/i.test(String(p || '').trim());
  }

  function validBodyIndex(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }

  function normFilePath(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function isMatchingDocPath(payloadPath, activePath) {
    const pp = normFilePath(payloadPath);
    if (!pp) return true;
    const ap = normFilePath(activePath);
    if (!ap) return false;
    return pp === ap;
  }

  function extractPayloadDocPath(obj) {
    if (!obj || typeof obj !== 'object') return '';
    return String(
      obj.docPath || obj.filePath || obj.path
      || (obj.meta && (obj.meta.docPath || obj.meta.filePath || obj.meta.path))
      || (obj.result && (obj.result.docPath || obj.result.filePath || obj.result.path))
      || ''
    ).trim();
  }

  function hasNum(v) {
    return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  }

  function formatAigcModelShortLabel(modelId) {
    const raw = String(modelId || '').trim();
    if (!raw || raw.toLowerCase() === 'none') return '极速文风';
    const cat = matchCatalogItem(raw);
    if (cat && cat.shortTitle) return cat.shortTitle;
    return raw;
  }

  function isLegacyZeroShotTier(tierVal) {
    const cat = matchCatalogItem(tierVal);
    return Boolean(cat && cat.legacyZeroShot);
  }

  function matchCatalogItem(rawId) {
    const norm = String(rawId || '').trim().toLowerCase();
    for (let i = 0; i < MODEL_CATALOG.length; i++) {
      const cat = MODEL_CATALOG[i];
      if (cat.aliases.some((a) => a.toLowerCase() === norm)) return cat;
    }
    return null;
  }

  function normalizeEnv(raw) {
    const src = (raw && raw.env && typeof raw.env === 'object') ? raw.env : (raw || {});
    const rawList = Array.isArray(src.pythonCandidates)
      ? src.pythonCandidates
      : (Array.isArray(src.candidates) ? src.candidates : (Array.isArray(src.pythons) ? src.pythons : []));
    const candidates = rawList.map((item, idx) => {
      if (typeof item === 'string') {
        return {
          id: `py_${idx}`,
          executable: item,
          label: item,
          version: '',
          recommended: idx === 0,
          gpu: { available: false, name: '', vramGb: 0, cudaVersion: '' },
          deps: { torch: false, cuda: false, transformers: false, pymupdf: false },
        };
      }
      const exe = String(item.executable || item.path || item.pythonPath || '').trim();
      const id = String(item.id || exe || `py_${idx}`).trim();
      const depsObj = item.deps || item.packages || item.readiness || {};
      const gpuSrc = item.gpu && typeof item.gpu === 'object' ? item.gpu : {};
      const vramMb = Number(item.vramMb ?? gpuSrc.vramMb ?? gpuSrc.vramMB ?? 0) || 0;
      const vramGb = Number.isFinite(Number(gpuSrc.vramGb))
        ? Number(gpuSrc.vramGb)
        : (vramMb > 0 ? vramMb / 1024 : 0);
      const cuda = Boolean(item.cuda ?? depsObj.cuda ?? item.cudaAvailable ?? gpuSrc.available);
      const gpuName = String(item.gpuName || gpuSrc.name || '').trim();
      return {
        id,
        executable: exe,
        label: String(item.label || item.name || exe || id),
        version: String(item.pythonVersion || item.version || ''),
        recommended: Boolean(item.recommended || item.isDefault),
        gpu: {
          available: Boolean(cuda || gpuName),
          name: gpuName,
          vramGb,
          cudaVersion: String(gpuSrc.cudaVersion || item.cudaVersion || ''),
        },
        deps: {
          torch: Boolean(item.torch ?? depsObj.torch ?? depsObj.pytorch ?? item.hasTorch),
          cuda,
          transformers: Boolean(item.transformers ?? depsObj.transformers ?? item.hasTransformers),
          pymupdf: Boolean(item.fitz ?? item.pymupdf ?? depsObj.pymupdf ?? depsObj.fitz ?? item.hasPyMuPDF),
        },
      };
    }).filter((c) => c.id);

    const recommendedId = String(src.recommendedId || (candidates.find((c) => c.recommended) || candidates[0] || {}).id || '').trim();
    const selectedId = String(src.selectedId || src.pythonId || 'auto').trim() || 'auto';
    const effectivePythonId = String(src.effectivePythonId || (selectedId === 'auto' ? recommendedId : selectedId) || '').trim();
    const effCand = candidates.find((c) => c.id === effectivePythonId) || candidates[0] || null;

    const gpuSrc = src.gpu && typeof src.gpu === 'object' ? src.gpu : {};
    const vramGb = effCand && effCand.gpu.vramGb > 0
      ? effCand.gpu.vramGb
      : (Number.isFinite(Number(gpuSrc.vramGb)) ? Number(gpuSrc.vramGb) : 0);
    const gpuName = (effCand && effCand.gpu.name) || String(gpuSrc.name || src.gpuName || '').trim();
    const depsRoot = src.deps || src.packages || src.readiness || {};
    const diskSrc = src.diskSpace || src.cacheDisk || src.disk || {};
    const freeMb = Number(diskSrc.freeMb);
    const freeBytes = Number.isFinite(freeMb) && freeMb >= 0
      ? freeMb * 1024 * 1024
      : (Number(diskSrc.freeBytes ?? src.freeBytes ?? 0) || 0);
    const recDir = String(src.recommendedCacheDir || src.suggestedCacheRoot || src.defaultCacheDir || '').trim();

    return {
      probed: true,
      selectedId,
      effectivePythonId,
      recommendedId,
      candidates,
      gpu: {
        available: Boolean((effCand && effCand.gpu.available) || gpuSrc.available || src.cudaAvailable || gpuName),
        name: gpuName,
        vramGb,
        cudaVersion: (effCand && effCand.gpu.cudaVersion) || String(gpuSrc.cudaVersion || src.cudaVersion || ''),
      },
      deps: effCand ? effCand.deps : {
        torch: Boolean(depsRoot.torch || depsRoot.pytorch),
        cuda: Boolean(depsRoot.cuda || gpuSrc.available || src.cudaAvailable),
        transformers: Boolean(depsRoot.transformers),
        pymupdf: Boolean(depsRoot.pymupdf || depsRoot.fitz),
      },
      recommendedCacheDir: recDir && !isCDrivePath(recDir) ? recDir : (recDir || 'D:\\PaperPane_Cache'),
      freeBytes,
      cacheDrive: String(diskSrc.probeDir || diskSrc.drive || src.cacheDrive || '').trim(),
    };
  }

  function normalizeConfig(raw, prevConfig) {
    const src = (raw && raw.config && typeof raw.config === 'object') ? raw.config : (raw || {});
    const dirsRaw = Array.isArray(src.corpusDirs)
      ? src.corpusDirs
      : (Array.isArray(src.referenceDirs) ? src.referenceDirs : []);
    const enabledSet = new Set();
    const corpusDirs = [];
    dirsRaw.forEach((d) => {
      const p = typeof d === 'string' ? d.trim() : String((d && d.path) || '').trim();
      const en = typeof d === 'string' ? true : (d && d.enabled !== false);
      if (!p) return;
      enabledSet.add(p.toLowerCase());
      corpusDirs.push({ path: p, enabled: en });
    });
    if (prevConfig && Array.isArray(prevConfig.corpusDirs)) {
      prevConfig.corpusDirs.forEach((d) => {
        if (d && d.path && d.enabled === false && !enabledSet.has(d.path.toLowerCase())) {
          corpusDirs.push({ path: d.path, enabled: false });
        }
      });
    }

    const sens = String(src.plagSensitivity || src.sensitivity || 'standard').toLowerCase();
    const sensitivity = (sens === 'relaxed' || sens === 'loose') ? 'relaxed' : (sens === 'strict' ? 'strict' : 'standard');
    const hfRaw = String(src.hfMirror || src.hfSource || src.mirror || src.downloadSource || 'hf-mirror').toLowerCase();
    const hfMirror = (hfRaw === 'official' || hfRaw === 'huggingface' || hfRaw === 'hf') ? 'official' : 'hf-mirror';

    const enableL2 = src.enableL2 !== undefined
      ? Boolean(src.enableL2)
      : Boolean(src.aigcModelTier && src.aigcModelTier !== 'none');
    const l2Raw = String(src.l2ModelId || src.aigcModelTier || src.l2Model || 'aigc-zh-en-pro').trim();
    const matchedL2 = matchCatalogItem(l2Raw);
    const l2ModelId = (matchedL2 && matchedL2.kind === 'l2') ? matchedL2.tierValue : 'aigc-zh-en-pro';
    const aigcModelTier = enableL2 ? l2ModelId : 'none';

    const l1Raw = String(
      src.plagL1Model !== undefined
        ? src.plagL1Model
        : (src.l1Model || ((src.enablePlagL1 ?? src.enableL1 ?? src.enableL1Semantic) ? (src.l1ModelId || 'bge-small-zh-v1.5') : 'none'))
    ).trim().toLowerCase();
    let l1Model = 'none';
    if (l1Raw.includes('e5')) l1Model = 'multilingual-e5-small';
    else if (l1Raw && l1Raw !== 'none' && l1Raw !== 'off' && l1Raw !== 'false') l1Model = 'bge-small-zh-v1.5';

    return {
      pythonId: String(src.pythonId || 'auto').trim() || 'auto',
      cacheDir: String(src.cacheRootDir ?? src.cacheDir ?? '').trim(),
      corpusDirs,
      sensitivity,
      includeTables: src.includeTables !== false,
      ignoreTerms: parseTermList(src.whitelistTerms || src.ignoreTerms || src.whitelist || []),
      customCliches: parseTermList(src.customCliches || src.aiCliches || (prevConfig && prevConfig.customCliches) || []),
      hfMirror,
      l1Model,
      enableL1Semantic: l1Model !== 'none',
      l2ModelId,
      aigcModelTier,
    };
  }

  function buildConfigPatch(cfg) {
    const enabledDirs = (cfg.corpusDirs || []).filter((d) => d && d.enabled !== false && d.path).map((d) => d.path);
    const patch = {
      pythonId: cfg.pythonId || 'auto',
      cacheRootDir: cfg.cacheDir || '',
      hfMirror: cfg.hfMirror === 'official' ? 'official' : 'hf-mirror',
      corpusDirs: enabledDirs,
      plagL1Model: cfg.l1Model || 'none',
      l1ModelId: (cfg.l1Model && cfg.l1Model !== 'none') ? cfg.l1Model : 'bge-small-zh-v1.5',
      enableL1: Boolean(cfg.l1Model && cfg.l1Model !== 'none'),
      enablePlagL1: Boolean(cfg.l1Model && cfg.l1Model !== 'none'),
      l2ModelId: (cfg.aigcModelTier && cfg.aigcModelTier !== 'none') ? cfg.aigcModelTier : (cfg.l2ModelId || 'aigc-zh-en-pro'),
      enableL2: Boolean(cfg.aigcModelTier && cfg.aigcModelTier !== 'none'),
      includeTables: cfg.includeTables !== false,
      plagSensitivity: cfg.sensitivity === 'relaxed' || cfg.sensitivity === 'strict' ? cfg.sensitivity : 'standard',
      aiSensitivity: cfg.sensitivity === 'relaxed' || cfg.sensitivity === 'strict' ? cfg.sensitivity : 'standard',
      whitelistTerms: parseTermList(cfg.ignoreTerms || []),
      customCliches: parseTermList(cfg.customCliches || []),
    };
    return patch;
  }

  function normalizeModels(raw) {
    const src = (raw && raw.models) ? raw.models : raw;
    const list = Array.isArray(src)
      ? src
      : (src && typeof src === 'object' ? Object.keys(src).map((k) => ({ id: k, ...(src[k] || {}) })) : []);
    const map = {};
    for (let i = 0; i < MODEL_CATALOG.length; i++) {
      const cat = MODEL_CATALOG[i];
      map[cat.key] = {
        key: cat.key,
        id: cat.defaultId,
        installed: false,
        downloading: false,
        progress: 0,
        diskBytes: 0,
        stageText: '',
        error: '',
      };
    }
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      const cat = matchCatalogItem(item.id || item.key || item.modelId || item.name);
      if (!cat) continue;
      const progRaw = Number(item.progress ?? item.percent ?? 0);
      const progress = Number.isFinite(progRaw) ? (progRaw <= 1 && progRaw > 0 ? progRaw * 100 : progRaw) : 0;
      const bytes = Number(item.sizeBytes ?? item.diskBytes ?? item.bytesOnDisk ?? (Number(item.sizeMb) > 0 ? Number(item.sizeMb) * 1024 * 1024 : 0)) || 0;
      map[cat.key] = {
        key: cat.key,
        id: String(item.id || item.modelId || cat.defaultId),
        installed: Boolean(item.installed ?? item.downloaded ?? item.status === 'installed' ?? item.ready ?? false),
        downloading: Boolean(item.downloading || item.status === 'downloading'),
        progress: Math.max(0, Math.min(100, progress)),
        diskBytes: bytes,
        stageText: String(item.stageText || item.message || ''),
        error: String(item.error || ''),
      };
    }
    return map;
  }

  function normalizePlagHit(h, idx, fallbackType) {
    if (!h || typeof h !== 'object') return null;
    const rawType = String(h.kind || h.type || h.matchType || fallbackType || 'exact').toLowerCase();
    let type = 'exact';
    if (rawType === 'report' || rawType === 'official' || rawType === 'imported') type = 'report';
    else if (rawType.includes('sem') || rawType === 'l1') type = 'semantic';
    else if (rawType.includes('fuz') || rawType.includes('approx') || rawType.includes('jaccard')) type = 'fuzzy';
    const score = Number(h.similarity ?? h.score ?? h.ratio);
    return {
      id: String(h.id || h.hitId || `hit_${idx}_${type}`),
      type,
      score: Number.isFinite(score) ? score : (type === 'exact' || type === 'report' ? 1 : 0),
      matchedText: String(h.matchedText || h.spanText || h.queryText || h.text || h.phrase || '').trim(),
      sourceName: String(h.sourceTitle || h.sourceLabel || h.sourceName || h.sourceFile || h.refTitle || h.source || (type === 'report' ? '官方查重报告标红' : '本地比对库')).trim(),
      sourcePath: String(h.sourcePath || h.sourceFile || '').trim(),
      sourcePage: h.sourcePage ?? h.page ?? '',
      sourceSection: String(h.sourceSection || h.section || '').trim(),
      sourceSentence: String(h.sourceText || h.sourceSentence || h.refSentence || h.refText || h.matchedRef || '').trim(),
      hasCitation: Boolean(h.hasCitation),
      fromOfficialReport: Boolean(h.fromOfficialReport || type === 'report'),
    };
  }

  function normalizePlagParagraph(p, idx, fallbackType, blockLookup) {
    if (!p || typeof p !== 'object') return null;
    const pl = (p.plag && typeof p.plag === 'object') ? p.plag : p;
    const rawHits = Array.isArray(pl.hits) ? pl.hits : (Array.isArray(pl.matches) ? pl.matches : []);
    const hits = rawHits.map((h, hi) => normalizePlagHit(h, `${idx}_${hi}`, fallbackType)).filter(Boolean);
    const ratio = Number(pl.overallRatio ?? pl.ratio ?? pl.dupRatio ?? pl.localRatio ?? pl.maxScore ?? 0) || 0;
    const topSource = String(
      pl.topSource || pl.topMatchName
      || (hits[0] && hits[0].sourceName)
      || (Array.isArray(pl.flaggedSources) && pl.flaggedSources[0]) || ''
    ).trim();
    const anchor = String(p.anchor || p.blockId || pl.blockId || '').trim();
    const bIdxRaw = p.blockIndex ?? p.blockIdx ?? p.idx ?? pl.blockIndex ?? pl.blockIdx;
    const blockIdx = (bIdxRaw !== null && bIdxRaw !== undefined && Number.isInteger(Number(bIdxRaw)) && Number(bIdxRaw) >= 0) ? Number(bIdxRaw) : -1;
    const bodyIndex = validBodyIndex(p.bodyIndex ?? pl.bodyIndex);
    const matchedBlk = blockLookup ? blockLookup(anchor, blockIdx, bodyIndex) : null;
    const rawTxt = String(p.raw || pl.raw || (matchedBlk && matchedBlk.raw) || p.text || p.snippet || (hits[0] && hits[0].matchedText) || '').trim();
    return {
      anchor,
      blockIdx,
      bodyIndex,
      isTable: Boolean(p.isTable || pl.isTable),
      snippet: String(p.snippet || pl.snippet || rawTxt).trim(),
      raw: rawTxt,
      ratio,
      exclCitationRatio: Number.isFinite(Number(pl.exclCitationRatio)) ? Number(pl.exclCitationRatio) : null,
      flagged: pl.flagged !== undefined ? Boolean(pl.flagged) : hits.length > 0,
      hasCitation: Boolean(p.hasCitation || pl.hasCitation || hits.some((h) => h.hasCitation)),
      topSource,
      hits,
    };
  }

  function normalizeAigcParagraph(p, blockLookup) {
    if (!p || typeof p !== 'object') return null;
    const ai = (p.aigc && typeof p.aigc === 'object') ? p.aigc : p;
    const m = ai.metrics && typeof ai.metrics === 'object' ? ai.metrics : ai;
    const lvlRaw = String(ai.level || ai.riskLevel || 'low').toLowerCase();
    const level = (lvlRaw === 'high' || lvlRaw === 'mid') ? lvlRaw : 'low';
    const scoreRaw = Number(ai.score ?? ai.riskScore ?? ai.styleScore ?? 0) || 0;
    const score = scoreRaw > 1 ? scoreRaw / 100 : scoreRaw;
    const anchor = String(p.anchor || p.blockId || ai.blockId || '').trim();
    const bIdxRaw = p.blockIndex ?? p.blockIdx ?? p.idx ?? ai.blockIndex;
    const blockIdx = (bIdxRaw !== null && bIdxRaw !== undefined && Number.isInteger(Number(bIdxRaw)) && Number(bIdxRaw) >= 0) ? Number(bIdxRaw) : -1;
    const bodyIndex = validBodyIndex(p.bodyIndex ?? ai.bodyIndex);
    const matchedBlk = blockLookup ? blockLookup(anchor, blockIdx, bodyIndex) : null;
    const rawTxt = String(p.raw || ai.raw || (matchedBlk && matchedBlk.raw) || p.text || p.snippet || '').trim();
    return {
      anchor,
      blockIdx,
      bodyIndex,
      snippet: String(p.snippet || ai.snippet || rawTxt).trim(),
      raw: rawTxt,
      level,
      score,
      tier: String(ai.tier || 'L0').toLowerCase(),
      l2Kind: String(ai.l2Kind || m.l2Kind || '').trim().toLowerCase(),
      modelId: String(ai.modelId || '').trim(),
      cached: Boolean(ai.cached || ai.cacheHit || p.cached),
      skipped: Boolean(ai.shortSkipped || ai.skipped || p.skipped),
      skipReason: String(ai.skipReason || (ai.shortSkipped ? '短段跳过' : '')),
      metrics: {
        classifierProb: m.classifierProb ?? ai.classifierProb ?? null,
        aiGeneratedProb: m.aiGeneratedProb ?? ai.aiGeneratedProb ?? null,
        aiRevisedProb: m.aiRevisedProb ?? ai.aiRevisedProb ?? null,
        binoculars: m.binoculars ?? m.binocularsScore ?? null,
        fastDetectZ: m.fastDetectZ ?? m.fast_detect_z ?? m.zScore ?? null,
        style: m.styleScore ?? m.style ?? m.stylometry ?? m.l0Score ?? null,
      },
      cliches: Array.isArray(ai.cliches) ? ai.cliches : (Array.isArray(ai.matchedCliches) ? ai.matchedCliches : []),
      reasons: Array.isArray(ai.reasons) ? ai.reasons : [],
    };
  }

  function makeBlockLookup(blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    const byAnc = new Map();
    const byBody = new Map();
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (!b) continue;
      if (b.anchor) byAnc.set(b.anchor, b);
      const vb = validBodyIndex(b.bodyIndex);
      if (vb !== null) byBody.set(vb, b);
    }
    return (anchor, blockIdx, bodyIndex) => {
      const vb = validBodyIndex(bodyIndex);
      return (anchor && byAnc.get(anchor))
        || (vb !== null && byBody.get(vb))
        || (blockIdx >= 0 && list[blockIdx])
        || null;
    };
  }

  function normalizeReport(raw, prevReport, blocks) {
    const src = (raw && raw.report && typeof raw.report === 'object')
      ? raw.report
      : ((raw && raw.result && typeof raw.result === 'object') ? raw.result : (raw || {}));
    const base = prevReport || { plagiarism: null, aigc: null, importedReport: null };
    const out = {
      plagiarism: base.plagiarism,
      aigc: base.aigc,
      importedReport: base.importedReport,
      updatedAt: Date.now(),
    };
    const lookup = makeBlockLookup(blocks);

    // Legacy paragraphs-map fallback only when structured plagiarism/aigc arrays are absent
    if (!src.plagiarism && !src.aigc && src.paragraphs && !Array.isArray(src.paragraphs) && typeof src.paragraphs === 'object') {
      const sum = src.summary || {};
      const entries = Object.values(src.paragraphs);
      const plagParas = [];
      const aigcParas = [];
      let exactC = 0;
      let fuzzyC = 0;
      let semC = 0;
      let hasAnyPlag = false;
      let hasAnyAigc = false;
      entries.forEach((entry, idx) => {
        if (!entry || typeof entry !== 'object') return;
        if (entry.plag && typeof entry.plag === 'object') {
          hasAnyPlag = true;
          const np = normalizePlagParagraph(entry, idx, null, lookup);
          if (np && np.hits.length > 0) {
            np.hits.forEach((h) => {
              if (h.type === 'exact') exactC++;
              else if (h.type === 'fuzzy') fuzzyC++;
              else if (h.type === 'semantic') semC++;
            });
            plagParas.push(np);
          }
        }
        if (entry.aigc && typeof entry.aigc === 'object') {
          hasAnyAigc = true;
          const na = normalizeAigcParagraph(entry, lookup);
          if (na) aigcParas.push(na);
        }
      });

      const tiers = Array.isArray(sum.tiersExecuted) ? sum.tiersExecuted : [];
      const corpusStats = sum.corpusStats || {};
      const cacheStats = sum.cacheStats || src.cacheStats || {};
      if (hasAnyPlag || tiers.some((t) => String(t).startsWith('plag_'))) {
        const exclRaw = sum.plagExclCitationRatio ?? sum.exclCitationRatio;
        out.plagiarism = {
          summary: {
            flaggedParagraphs: Number(sum.plagFlaggedCount ?? plagParas.length) || 0,
            totalParagraphs: Number(sum.totalParagraphs ?? entries.length) || 0,
            estimatedRatio: Number(sum.plagOverallRatio ?? 0) || 0,
            exclCitationRatio: (exclRaw !== undefined && exclRaw !== null && Number.isFinite(Number(exclRaw))) ? Number(exclRaw) : null,
            citationParagraphs: plagParas.filter((x) => x.hasCitation).length,
            exactCount: exactC,
            fuzzyCount: fuzzyC,
            semanticCount: semC,
            corpusDocCount: Number(corpusStats.totalFiles ?? corpusStats.docCount ?? 0) || 0,
          },
          paragraphs: plagParas,
        };
      }
      if (hasAnyAigc || tiers.some((t) => String(t).startsWith('aigc_'))) {
        const l2Tag = tiers.find((t) => String(t).startsWith('aigc_L2'));
        const l2Para = aigcParas.find((p) => p.tier === 'l2');
        const modelName = (l2Tag && String(l2Tag).includes(':'))
          ? String(l2Tag).split(':').slice(1).join(':')
          : ((l2Para && l2Para.modelId) || '');
        const aigcCacheHits = (Number(cacheStats.aigcL0 && cacheStats.aigcL0.hits) || 0)
          + (Number(cacheStats.aigcL2 && cacheStats.aigcL2.hits) || 0);
        out.aigc = {
          tier: (l2Tag || l2Para) ? 'l2' : 'l0',
          modelName,
          summary: {
            highCount: Number(sum.aigcHighCount ?? aigcParas.filter((x) => !x.skipped && x.level === 'high').length) || 0,
            midCount: Number(sum.aigcMidCount ?? aigcParas.filter((x) => !x.skipped && x.level === 'mid').length) || 0,
            lowCount: aigcParas.filter((x) => !x.skipped && x.level === 'low').length,
            cacheHits: aigcCacheHits,
            skippedShort: aigcParas.filter((x) => x.skipped).length,
          },
          paragraphs: aigcParas,
        };
      }
      return out;
    }

    if (src.plagiarism && typeof src.plagiarism === 'object') {
      const ps = src.plagiarism;
      const sum = ps.summary || {};
      const listRaw = Array.isArray(ps.paragraphs) ? ps.paragraphs : (Array.isArray(ps.items) ? ps.items : []);
      const paragraphs = listRaw
        .map((p, i) => normalizePlagParagraph(p, i, null, lookup))
        .filter((p) => p && p.hits.length > 0);
      const exclRaw = sum.exclCitationRatio ?? sum.ratioExclCitation ?? ps.exclCitationRatio;
      out.plagiarism = {
        summary: {
          flaggedParagraphs: Number(sum.flaggedParagraphs ?? paragraphs.filter((x) => x.hits.length > 0).length) || 0,
          totalParagraphs: Number(sum.totalParagraphs ?? ps.totalParagraphs ?? 0) || 0,
          estimatedRatio: Number(sum.estimatedRatio ?? sum.localRatio ?? sum.dupRatio ?? sum.ratio ?? 0) || 0,
          exclCitationRatio: (exclRaw !== undefined && exclRaw !== null && Number.isFinite(Number(exclRaw))) ? Number(exclRaw) : null,
          citationParagraphs: Number(sum.citationParagraphs ?? sum.citedCount ?? 0) || 0,
          exactCount: Number(sum.exactCount ?? 0) || 0,
          fuzzyCount: Number(sum.fuzzyCount ?? 0) || 0,
          semanticCount: Number(sum.semanticCount ?? 0) || 0,
          corpusDocCount: Number(sum.corpusDocCount ?? sum.indexedDocCount ?? sum.corpusDocs ?? 0) || 0,
        },
        paragraphs,
      };
    }

    if (src.aigc && typeof src.aigc === 'object') {
      const ag = src.aigc;
      const sum = ag.summary || {};
      const listRaw = Array.isArray(ag.paragraphs) ? ag.paragraphs : (Array.isArray(ag.items) ? ag.items : []);
      const paragraphs = listRaw.map((p) => normalizeAigcParagraph(p, lookup)).filter(Boolean);
      const tierRaw = String(ag.tier || ag.mode || sum.tier || 'l0').toLowerCase();
      out.aigc = {
        tier: tierRaw.includes('l2') ? 'l2' : 'l0',
        modelName: String(ag.modelName || ag.modelLabel || sum.modelName || '').trim(),
        summary: {
          highCount: Number(sum.highCount ?? paragraphs.filter((x) => !x.skipped && x.level === 'high').length) || 0,
          midCount: Number(sum.midCount ?? paragraphs.filter((x) => !x.skipped && x.level === 'mid').length) || 0,
          lowCount: Number(sum.lowCount ?? paragraphs.filter((x) => !x.skipped && x.level === 'low').length) || 0,
          cacheHits: Number(sum.cacheHits ?? sum.cachedCount ?? paragraphs.filter((x) => x.cached).length) || 0,
          skippedShort: Number(sum.skippedShort ?? sum.skippedCount ?? paragraphs.filter((x) => x.skipped).length) || 0,
        },
        paragraphs,
      };
    }

    return out;
  }

  function normalizeImportedReport(raw, blocks) {
    const src = (raw && raw.imported && typeof raw.imported === 'object')
      ? raw.imported
      : ((raw && raw.result && typeof raw.result === 'object') ? raw.result : (raw || {}));
    const lookup = makeBlockLookup(blocks);
    let listRaw = [];
    if (Array.isArray(src.paragraphs)) listRaw = src.paragraphs;
    else if (src.paragraphs && typeof src.paragraphs === 'object') listRaw = Object.values(src.paragraphs);
    else if (Array.isArray(src.mappedParagraphs)) listRaw = src.mappedParagraphs;
    else if (Array.isArray(src.mapped)) listRaw = src.mapped;
    else if (Array.isArray(src.items)) listRaw = src.items;
    const paragraphs = listRaw
      .map((p, i) => normalizePlagParagraph(p, i, 'report', lookup))
      .filter((p) => p && p.hits.length > 0);
    return {
      sourceLabel: String(src.sourceLabel || src.reportName || src.sourceMode || src.format || '官方查重报告').trim(),
      extractedSnippets: Number(src.extractedSnippets ?? 0) || 0,
      alignedSnippets: Number(src.alignedSnippets ?? 0) || 0,
      paragraphs,
    };
  }

  function isHitIgnored(hit, ignoreTerms) {
    if (!hit || !Array.isArray(ignoreTerms) || !ignoreTerms.length) return false;
    if (hit.type === 'report') return false;
    const phrase = String(hit.matchedText || '').replace(/\s+/g, '').toLowerCase();
    if (!phrase) return false;
    let remaining = phrase;
    let strippedAny = false;
    for (let i = 0; i < ignoreTerms.length; i++) {
      const term = String(ignoreTerms[i] || '').replace(/\s+/g, '').toLowerCase();
      if (!term) continue;
      if (phrase === term || (term.length >= 4 && phrase.length <= term.length + 2 && term.includes(phrase))) {
        return true;
      }
      if (term.length >= 2 && remaining.includes(term)) {
        remaining = remaining.split(term).join('');
        strippedAny = true;
      }
    }
    if (strippedAny) {
      const remCompact = remaining.replace(/[\s，。、；：！？“”‘’（）()【】\[\]《》<>—\-–·,.;:!?'"\/\\|~`@#$%^&*+=_{}]/g, '');
      const minRem = /[\u4e00-\u9fff]/.test(phrase) ? 8 : 14;
      if (remCompact.length < minRem) return true;
    }
    return false;
  }

  function makeCitedHitKey(para, hit) {
    const pKey = (para && (para.anchor || (para.bodyIndex !== null && para.bodyIndex !== undefined ? `bi:${para.bodyIndex}` : `idx:${para.blockIdx}`))) || 'p';
    const phrase = String((hit && hit.matchedText) || '').replace(/\s+/g, '').toLowerCase().slice(0, 48);
    return `${pKey}::${phrase || (hit && hit.id) || 'hit'}`;
  }

  function citedStorageKey(docPath) {
    const norm = normFilePath(docPath);
    return norm ? `pp_integrity_cited_v1::${norm}` : '';
  }

  function dismissedStorageKey(docPath) {
    const norm = normFilePath(docPath);
    return norm ? `pp_integrity_dismissed_v1::${norm}` : '';
  }

  function loadDocKeySet(sk) {
    const set = new Set();
    try {
      if (!sk || typeof localStorage === 'undefined') return set;
      const raw = localStorage.getItem(sk);
      if (!raw) return set;
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) arr.forEach((k) => { if (typeof k === 'string' && k) set.add(k); });
    } catch {}
    return set;
  }

  function saveDocKeySet(sk, keySet) {
    try {
      if (!sk || typeof localStorage === 'undefined') return;
      const arr = Array.from(keySet || []).slice(0, 500);
      if (arr.length) localStorage.setItem(sk, JSON.stringify(arr));
      else localStorage.removeItem(sk);
    } catch {}
  }

  function loadDocCitedKeys(docPath) { return loadDocKeySet(citedStorageKey(docPath)); }
  function saveDocCitedKeys(docPath, keySet) { saveDocKeySet(citedStorageKey(docPath), keySet); }
  function loadDocDismissedKeys(docPath) { return loadDocKeySet(dismissedStorageKey(docPath)); }
  function saveDocDismissedKeys(docPath, keySet) { saveDocKeySet(dismissedStorageKey(docPath), keySet); }

  function loadIntegrityUiPrefs() {
    try {
      if (typeof localStorage === 'undefined') return { highlightsVisible: true, hideAutoCited: false };
      const raw = localStorage.getItem('pp_integrity_ui_prefs_v1');
      if (!raw) return { highlightsVisible: true, hideAutoCited: false };
      const p = JSON.parse(raw);
      return {
        highlightsVisible: p && typeof p.highlightsVisible === 'boolean' ? p.highlightsVisible : true,
        hideAutoCited: Boolean(p && p.hideAutoCited),
      };
    } catch {
      return { highlightsVisible: true, hideAutoCited: false };
    }
  }

  function saveIntegrityUiPrefs(st) {
    try {
      if (typeof localStorage === 'undefined' || !st) return;
      localStorage.setItem('pp_integrity_ui_prefs_v1', JSON.stringify({
        highlightsVisible: Boolean(st.highlightsVisible),
        hideAutoCited: Boolean(st.hideAutoCited),
      }));
    } catch {}
  }

  function cleanTextForIntegrityCompare(rawText) {
    let s = String(rawText || '').replace(/\r\n?/g, '\n');
    s = s.replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, ' ');
    s = s.replace(/\\\([\s\S]*?\\\)|(?<!\\)\$[^$\n]{1,300}?(?<!\\)\$|⟦(?:粘贴)?公式\d+⟧/g, ' ');
    s = s.replace(/\\(?:cite[a-z]*|ref|eqref|autoref|pageref|label|footnote)\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}/gi, '');
    s = s.replace(/<\/?(?:b|i|strong|em|sup|sub|span|u|mark|code)\b[^>]*>/gi, '');
    s = s.replace(/\[\s*\d+(?:\s*[-–—,，]\s*\d+)*\s*\]/g, '');
    s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    s = s.replace(/\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g, (_, a, b) => (a !== undefined ? a : b));
    s = s.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '$1').replace(/`([^`\n]+?)`/g, '$1');
    return s.replace(/\s+/g, ' ').trim();
  }

  function extractBlockRawForCompare(blk) {
    if (!blk || typeof blk !== 'object') return '';
    if (blk.raw) return String(blk.raw);
    if (Array.isArray(blk.rows)) {
      return blk.rows.map((r) => (Array.isArray(r) ? r.join(' ') : '')).join(' ');
    }
    return '';
  }

  function compactForStaleCheck(s) {
    return String(s || '')
      .replace(/[\s，。、；：！？“”‘’（）()【】\[\]《》<>—\-–·,.;:!?'"\/\\|~`@#$%^&*+=_{}]/g, '')
      .toLowerCase();
  }

  function makeCharBigrams(s) {
    const out = new Set();
    if (!s || s.length < 2) return out;
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  }

  function bigramCoverage(needle, haystack) {
    const a = makeCharBigrams(needle);
    if (!a.size) return needle && haystack.includes(needle) ? 1 : 0;
    const b = makeCharBigrams(haystack);
    let hit = 0;
    a.forEach((g) => { if (b.has(g)) hit++; });
    return hit / a.size;
  }

  function bigramJaccard(s1, s2) {
    if (!s1 && !s2) return 1;
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;
    const a = makeCharBigrams(s1);
    const b = makeCharBigrams(s2);
    if (!a.size || !b.size) return 0;
    let inter = 0;
    a.forEach((g) => { if (b.has(g)) inter++; });
    const union = a.size + b.size - inter;
    return union > 0 ? inter / union : 0;
  }

  function hasContiguousSubstr(needle, haystack, minLen) {
    if (!needle || !haystack || needle.length < minLen || haystack.length < minLen) return false;
    for (let i = 0; i <= needle.length - minLen; i++) {
      if (haystack.includes(needle.slice(i, i + minLen))) return true;
    }
    return false;
  }

  function isPlagHitStillPresent(liveClean, liveCompact, hit) {
    const phraseClean = cleanTextForIntegrityCompare(hit && hit.matchedText);
    const phraseCompact = compactForStaleCheck(phraseClean);
    if (!phraseCompact) return true;
    if (!liveCompact) return false;
    if (liveCompact.includes(phraseCompact)) return true;
    if (phraseCompact.length < 4) return liveClean.includes(phraseClean);
    const cov = bigramCoverage(phraseCompact, liveCompact);
    if (hit.type === 'exact') {
      const minRun = Math.min(phraseCompact.length, /[\u4e00-\u9fff]/.test(phraseCompact) ? 10 : 16);
      return hasContiguousSubstr(phraseCompact, liveCompact, minRun) && cov >= 0.72;
    }
    return cov >= 0.72;
  }

  function getEffectiveAigcParagraphs(aigcReport, blocks) {
    const rawList = (aigcReport && Array.isArray(aigcReport.paragraphs)) ? aigcReport.paragraphs : [];
    const hasBlocks = Array.isArray(blocks) && blocks.length > 0;
    if (!hasBlocks) return rawList;
    const out = [];
    for (let i = 0; i < rawList.length; i++) {
      const p = rawList[i];
      if (!p) continue;
      const blk = resolveParagraphBlock(p, blocks);
      if (!blk) continue;
      const liveClean = cleanTextForIntegrityCompare(extractBlockRawForCompare(blk));
      const scanClean = cleanTextForIntegrityCompare(p.raw || p.snippet || '');
      const liveCompact = compactForStaleCheck(liveClean);
      const scanCompact = compactForStaleCheck(scanClean);
      if (scanCompact && liveCompact !== scanCompact && bigramJaccard(liveCompact, scanCompact) < 0.82) {
        continue;
      }
      out.push(p);
    }
    return out;
  }

  function buildEffectivePlagiarismView(report, ignoreTerms, citedOpts) {
    const localPlag = report && report.plagiarism;
    const imported = report && report.importedReport;
    const cOpts = citedOpts && typeof citedOpts === 'object' ? citedOpts : {};
    const hideAutoCited = Boolean(cOpts.hideAutoCited);
    const showMarkedCited = Boolean(cOpts.showMarkedCited);
    const showDismissedHits = Boolean(cOpts.showDismissedHits);
    const citedKeys = cOpts.citedKeys instanceof Set ? cOpts.citedKeys : null;
    const dismissedKeys = cOpts.dismissedKeys instanceof Set ? cOpts.dismissedKeys : null;
    const liveBlocks = Array.isArray(cOpts.blocks) && cOpts.blocks.length ? cOpts.blocks : null;
    const byKey = new Map();
    let autoCitedCount = 0;
    let markedCitedCount = 0;
    let dismissedCount = 0;

    const mergePara = (para, isImported) => {
      if (!para) return;
      let liveClean = '';
      let liveCompact = '';
      let editedSinceScan = false;
      if (liveBlocks) {
        const blk = resolveParagraphBlock(para, liveBlocks);
        if (!blk) return;
        liveClean = cleanTextForIntegrityCompare(extractBlockRawForCompare(blk));
        const scanClean = cleanTextForIntegrityCompare(para.raw || para.snippet || '');
        liveCompact = compactForStaleCheck(liveClean);
        const scanCompact = compactForStaleCheck(scanClean);
        editedSinceScan = Boolean(scanCompact && liveCompact !== scanCompact);
      }
      const key = para.anchor || `idx:${para.blockIdx}`;
      const keptHits = [];
      const rawHits = Array.isArray(para.hits) ? para.hits : [];
      for (let i = 0; i < rawHits.length; i++) {
        const h = rawHits[i];
        if (isHitIgnored(h, ignoreTerms)) continue;
        if (editedSinceScan && !isPlagHitStillPresent(liveClean, liveCompact, h)) continue;
        const cKey = makeCitedHitKey(para, h);
        const isMarked = Boolean(citedKeys && citedKeys.has(cKey));
        const isDismissed = Boolean(dismissedKeys && dismissedKeys.has(cKey));
        const isAuto = Boolean(h.hasCitation);
        if (isMarked) markedCitedCount++;
        if (isDismissed) dismissedCount++;
        if (isAuto) autoCitedCount++;
        if (isMarked && !showMarkedCited) continue;
        if (isDismissed && !showDismissedHits) continue;
        if (isAuto && hideAutoCited) continue;
        keptHits.push({ ...h, citedKey: cKey, isMarkedCited: isMarked, isDismissed, isAutoCited: isAuto });
      }
      if (!keptHits.length) return;
      const effSnippet = editedSinceScan && liveClean ? trimSnippet(liveClean, 180) : para.snippet;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          ...para,
          snippet: effSnippet,
          hits: keptHits.slice(),
          hasOfficialReport: Boolean(isImported || keptHits.some((h) => h.type === 'report')),
        });
      } else {
        const seenIds = new Set(existing.hits.map((h) => h.id));
        for (let i = 0; i < keptHits.length; i++) {
          if (!seenIds.has(keptHits[i].id)) existing.hits.push(keptHits[i]);
        }
        existing.ratio = Math.max(existing.ratio || 0, para.ratio || 0);
        if (isImported || keptHits.some((h) => h.type === 'report')) existing.hasOfficialReport = true;
        if (!existing.topSource && para.topSource) existing.topSource = para.topSource;
      }
    };

    if (localPlag && Array.isArray(localPlag.paragraphs)) {
      localPlag.paragraphs.forEach((p) => mergePara(p, false));
    }
    if (imported && Array.isArray(imported.paragraphs)) {
      imported.paragraphs.forEach((p) => mergePara(p, true));
    }

    const paragraphs = Array.from(byKey.values()).sort((a, b) => {
      if (a.hasOfficialReport !== b.hasOfficialReport) return a.hasOfficialReport ? -1 : 1;
      return (b.ratio || 0) - (a.ratio || 0);
    });

    let exactCount = 0;
    let fuzzyCount = 0;
    let semanticCount = 0;
    let reportCount = 0;
    paragraphs.forEach((p) => {
      p.hits.forEach((h) => {
        if (h.type === 'report') reportCount++;
        else if (h.type === 'exact') exactCount++;
        else if (h.type === 'fuzzy') fuzzyCount++;
        else if (h.type === 'semantic') semanticCount++;
      });
    });

    const baseSum = (localPlag && localPlag.summary) || {};
    return {
      hasLocal: Boolean(localPlag),
      hasImported: Boolean(imported && imported.paragraphs && imported.paragraphs.length),
      importedSourceLabel: (imported && imported.sourceLabel) || '',
      summary: {
        flaggedParagraphs: paragraphs.length,
        totalParagraphs: baseSum.totalParagraphs || 0,
        estimatedRatio: baseSum.estimatedRatio || 0,
        exclCitationRatio: baseSum.exclCitationRatio ?? null,
        citationParagraphs: baseSum.citationParagraphs || 0,
        autoCitedCount,
        markedCitedCount,
        dismissedCount,
        exactCount,
        fuzzyCount,
        semanticCount,
        reportCount,
        corpusDocCount: baseSum.corpusDocCount || 0,
      },
      paragraphs,
    };
  }

  function resolveParagraphBlock(item, blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    if (item && item.anchor) {
      const byAnchor = list.find((b) => b && b.anchor === item.anchor);
      if (byAnchor) return byAnchor;
    }
    const vb = validBodyIndex(item && item.bodyIndex);
    if (vb !== null) {
      const byBody = list.find((b) => b && validBodyIndex(b.bodyIndex) === vb);
      if (byBody) return byBody;
    }
    if (item && Number.isInteger(item.blockIdx) && item.blockIdx >= 0 && list[item.blockIdx]) {
      return list[item.blockIdx];
    }
    return null;
  }

  function buildDocxFormulaRuleLine(docKind, rawText) {
    if (docKind !== 'docx' && !/⟦(?:粘贴)?公式\d+⟧/.test(String(rawText || ''))) return '';
    return '2. 【.docx 公式编号严格保护】未改动的原公式必须严格沿用原文 `⟦公式k⟧` 原始编号（删减或调整语序时也绝不可从 1 重新顺排，保持原 OMML 无损）；确需改动或新增的行内公式请直接写为 `$...$`。';
  }

  function buildPlagiarismRewritePrompt({ fileCtx, para, hit, blocks }) {
    const blk = resolveParagraphBlock(para, blocks);
    const filePath = String((fileCtx && (fileCtx.filePath || fileCtx.path)) || '').trim();
    const docKind = String((fileCtx && fileCtx.docKind) || '').toLowerCase();
    const anchor = (para && para.anchor) || (blk && blk.anchor) || '';
    const paraBody = validBodyIndex(para && para.bodyIndex);
    const bodyIndex = paraBody !== null ? paraBody : validBodyIndex(blk && blk.bodyIndex);
    const rawText = (blk && blk.raw) || (para && (para.raw || para.snippet)) || '';
    const targetHits = hit ? [hit] : (para && Array.isArray(para.hits) ? para.hits.slice(0, 3) : []);
    const formulaRule = buildDocxFormulaRuleLine(docKind, rawText);
    const lines = [
      '# 论文段落降重改写请求（来自 PaperPane 本地查重）',
      filePath ? `- 目标文件：\`${filePath}\`` : '',
      anchor ? `- 段落锚点（anchor）：\`${anchor}\`` : '',
      (docKind === 'docx' && bodyIndex !== null) ? `- Word 段落索引（bodyIndex）：\`${bodyIndex}\`` : '',
      (para && Number.isFinite(para.ratio) && para.ratio > 0) ? `- 本地文献命中占比（本段）：${fmtPct(para.ratio)}` : '',
      '',
      '## 当前段落原文',
      '```',
      rawText,
      '```',
      '',
      '## 命中的相似来源与片段',
    ];
    targetHits.forEach((h, i) => {
      const meta = PLAG_TYPE_META[h.type] || PLAG_TYPE_META.exact;
      const loc = [h.sourcePage ? `第 ${h.sourcePage} 页` : '', h.sourceSection || ''].filter(Boolean).join(' · ');
      lines.push(`${i + 1}. [${meta.label}${h.score ? ` · ${fmtPct(h.score)}` : ''}] 来源：${h.sourceName}${loc ? `（${loc}）` : ''}`);
      if (h.matchedText) lines.push(`   - 当前命中片段：「${h.matchedText}」`);
      if (h.sourceSentence) lines.push(`   - 参考来源原句：「${h.sourceSentence}」`);
    });
    lines.push(
      '',
      '## 改写与提交要求',
      '1. 严格保持学术语义、实验数据、物理量与专业术语准确不变，通过调整论述结构、主被动语态与句式重组消除连续撞句，保持严谨学术表达。',
      formulaRule,
      `${formulaRule ? '3' : '2'}. **严禁直接覆写原文件或直接调用 \`patch_docx_block\`**；请务必调用 PaperPane MCP 工具 \`submit_revision_proposal\`（传 \`worker_label="主对话"\`，并写明简短 \`rationale\` 降重说明），在纸面原地生成词级 Diff 审批卡片由我决定是否采纳。`
    );
    return {
      prompt: lines.filter((x) => x !== '').join('\n'),
      meta: { kind: 'plagiarism', filePath, docKind, anchor, bodyIndex, blockIdx: para ? para.blockIdx : -1, title: 'PaperPane 本地查重降重', selection: trimSnippet(rawText, 80) },
    };
  }

  function fmtPct100(v) {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return `${Math.max(0, Math.min(100, n)).toFixed(1)}%`;
  }

  function formatClfProb(val, para) {
    const m = (para && para.metrics) || {};
    const scale100 = Boolean(
      (para && para.l2Kind === 'classifier')
      || Number(m.classifierProb) > 1
      || Number(m.aiGeneratedProb) > 1
      || Number(m.aiRevisedProb) > 1
    );
    return scale100 ? fmtPct100(val) : fmtPct(val);
  }

  function buildAigcMetricChips(para) {
    const m = (para && para.metrics) || {};
    const row = el('div', 'ip-metrics-row');
    if (hasNum(m.classifierProb)) {
      row.appendChild(el('span', 'ip-metric-chip is-primary', `分类器 AI 概率 ${formatClfProb(m.classifierProb, para)}`));
      if (hasNum(m.aiGeneratedProb) && hasNum(m.aiRevisedProb)) {
        row.appendChild(el('span', 'ip-metric-chip', `AI生成 ${formatClfProb(m.aiGeneratedProb, para)}`));
        row.appendChild(el('span', 'ip-metric-chip', `AI润色 ${formatClfProb(m.aiRevisedProb, para)}`));
      }
      row.appendChild(el('span', 'ip-metric-chip', `文风 ${fmtScore(m.style, 1)}`));
      return row;
    }
    if (hasNum(m.binoculars) || hasNum(m.fastDetectZ)) {
      row.appendChild(el('span', 'ip-metric-chip', `Binoculars ${fmtScore(m.binoculars, 3)}`));
      row.appendChild(el('span', 'ip-metric-chip', `Fast-DetectGPT Z ${fmtScore(m.fastDetectZ, 2)}`));
      row.appendChild(el('span', 'ip-metric-chip', `文风 ${fmtScore(m.style, 1)}`));
      return row;
    }
    row.appendChild(el('span', 'ip-metric-chip', `文风 ${fmtScore(m.style, 1)}`));
    return row;
  }

  function formatAigcDiagText(para) {
    const m = (para && para.metrics) || {};
    const parts = [`综合 ${fmtPct(para ? para.score : 0)}`];
    if (hasNum(m.classifierProb)) {
      parts.push(`分类器 AI 概率=${formatClfProb(m.classifierProb, para)}`);
      if (hasNum(m.aiGeneratedProb) && hasNum(m.aiRevisedProb)) {
        parts.push(`AI生成=${formatClfProb(m.aiGeneratedProb, para)}`);
        parts.push(`AI润色=${formatClfProb(m.aiRevisedProb, para)}`);
      }
      parts.push(`文风指纹=${fmtScore(m.style, 1)}`);
    } else if (hasNum(m.binoculars) || hasNum(m.fastDetectZ)) {
      parts.push(`Binoculars=${fmtScore(m.binoculars, 3)}`);
      parts.push(`Fast-DetectGPT Z=${fmtScore(m.fastDetectZ, 2)}`);
      parts.push(`文风指纹=${fmtScore(m.style, 1)}`);
    } else {
      parts.push(`文风指纹=${fmtScore(m.style, 1)}`);
    }
    return parts.join('；');
  }

  function buildAigcRewritePrompt({ fileCtx, para, aigcTierLabel, blocks }) {
    const blk = resolveParagraphBlock(para, blocks);
    const filePath = String((fileCtx && (fileCtx.filePath || fileCtx.path)) || '').trim();
    const docKind = String((fileCtx && fileCtx.docKind) || '').toLowerCase();
    const anchor = (para && para.anchor) || (blk && blk.anchor) || '';
    const paraBody = validBodyIndex(para && para.bodyIndex);
    const bodyIndex = paraBody !== null ? paraBody : validBodyIndex(blk && blk.bodyIndex);
    const rawText = (blk && blk.raw) || (para && (para.raw || para.snippet)) || '';
    const lvlTxt = para && para.level === 'high' ? '高风险' : (para && para.level === 'mid' ? '中风险' : '低风险');
    const formulaRule = buildDocxFormulaRuleLine(docKind, rawText);
    const lines = [
      '# 论文段落降 AI 味润色请求（来自 PaperPane 本地 AIGC 体检）',
      filePath ? `- 目标文件：\`${filePath}\`` : '',
      anchor ? `- 段落锚点（anchor）：\`${anchor}\`` : '',
      (docKind === 'docx' && bodyIndex !== null) ? `- Word 段落索引（bodyIndex）：\`${bodyIndex}\`` : '',
      aigcTierLabel ? `- 体检档位：${aigcTierLabel}` : '',
      `- 风险诊断：${lvlTxt}（${formatAigcDiagText(para)}）`,
      (para && para.cliches && para.cliches.length) ? `- 命中 AI 套话/模板表达：${para.cliches.join('、')}` : '',
      (para && para.reasons && para.reasons.length) ? `- 触发原因：${para.reasons.join('；')}` : '',
      '',
      '## 当前段落原文',
      '```',
      rawText,
      '```',
      '',
      '## 润色与提交要求',
      '1. 忠实保留原文技术细节、参数数据与因果逻辑，去除空泛套话、机械连接词与过度工整的排比句式，改写为克制、自然、具体的中文学术语言。',
      formulaRule,
      `${formulaRule ? '3' : '2'}. **严禁直接覆写原文件或直接调用 \`patch_docx_block\`**；请务必调用 PaperPane MCP 工具 \`submit_revision_proposal\`（传 \`worker_label="主对话"\`，并写明简短 \`rationale\` 降 AI 说明），在纸面原地生成 Diff 审批卡片由我决定是否采纳。`
    ];
    return {
      prompt: lines.filter((x) => x !== '').join('\n'),
      meta: { kind: 'aigc', filePath, docKind, anchor, bodyIndex, blockIdx: para ? para.blockIdx : -1, title: 'PaperPane AIGC 降 AI 润色', selection: trimSnippet(rawText, 80) },
    };
  }

  function findPhraseInTextNode(text, phrase) {
    if (!text || !phrase) return null;
    const directIdx = text.indexOf(phrase);
    if (directIdx >= 0) return { start: directIdx, end: directIdx + phrase.length };

    const compactPhrase = phrase.replace(/\s+/g, '');
    if (compactPhrase.length < 4) return null;
    const map = [];
    let compactText = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (!/\s/.test(ch)) {
        map.push(i);
        compactText += ch;
      }
    }
    const cIdx = compactText.indexOf(compactPhrase);
    if (cIdx >= 0) {
      const endPos = cIdx + compactPhrase.length - 1;
      return { start: map[cIdx], end: map[endPos] + 1 };
    }

    const minSeg = /[\u4e00-\u9fff]/.test(compactPhrase) ? 6 : 12;
    if (compactPhrase.length > minSeg && compactText.length >= minSeg) {
      let bestLen = 0;
      let bestStart = -1;
      for (let len = Math.min(compactPhrase.length - 1, 24); len >= minSeg; len -= 2) {
        for (let off = 0; off <= compactPhrase.length - len; off += 2) {
          const sub = compactPhrase.slice(off, off + len);
          const pos = compactText.indexOf(sub);
          if (pos >= 0) {
            bestLen = len;
            bestStart = pos;
            break;
          }
        }
        if (bestStart >= 0) break;
      }
      if (bestStart >= 0) {
        return { start: map[bestStart], end: map[bestStart + bestLen - 1] + 1 };
      }
    }
    return null;
  }

  function isSkippedTextNode(textNode, rootBoundary) {
    if (!textNode || textNode.nodeType !== 3) return true;
    if (!textNode.nodeValue || !textNode.nodeValue.trim()) return true;
    let cur = textNode.parentNode;
    while (cur && cur !== rootBoundary) {
      if (cur.nodeType === 1 && typeof cur.matches === 'function' && cur.matches(SKIP_WALKER_SEL)) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  function collectSafeTextNodes(container) {
    const out = [];
    if (!container || typeof document.createTreeWalker !== 'function') return out;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return isSkippedTextNode(node, container)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    let cur = walker.nextNode();
    while (cur) {
      out.push(cur);
      cur = walker.nextNode();
    }
    return out;
  }

  function applyPlagHitsToBlock(blockEl, plagPara, anchorKey) {
    if (!blockEl || !plagPara || !Array.isArray(plagPara.hits) || !plagPara.hits.length) return;
    const containers = Array.from(blockEl.querySelectorAll(PROSE_CONTAINERS_SEL));
    if (!containers.length) return;

    const sortedHits = plagPara.hits.slice().sort((a, b) => {
      const pa = (PLAG_TYPE_META[a.type] && PLAG_TYPE_META[a.type].priority) || 0;
      const pb = (PLAG_TYPE_META[b.type] && PLAG_TYPE_META[b.type].priority) || 0;
      if (pb !== pa) return pb - pa;
      return (b.matchedText || '').length - (a.matchedText || '').length;
    });

    for (let ci = 0; ci < containers.length; ci++) {
      const box = containers[ci];
      if (box.closest(SKIP_WALKER_SEL)) continue;
      const textNodes = collectSafeTextNodes(box);
      for (let ti = 0; ti < textNodes.length; ti++) {
        const tNode = textNodes[ti];
        const val = tNode.nodeValue || '';
        const intervals = [];
        for (let hi = 0; hi < sortedHits.length; hi++) {
          const hit = sortedHits[hi];
          if (!hit.matchedText || hit.matchedText.length < 4) continue;
          const span = findPhraseInTextNode(val, hit.matchedText);
          if (!span || span.end <= span.start) continue;
          const overlaps = intervals.some((iv) => !(span.end <= iv.start || span.start >= iv.end));
          if (!overlaps) intervals.push({ start: span.start, end: span.end, hit });
        }
        if (!intervals.length) continue;
        intervals.sort((a, b) => a.start - b.start);
        const frag = document.createDocumentFragment();
        let cursor = 0;
        for (let ii = 0; ii < intervals.length; ii++) {
          const iv = intervals[ii];
          if (iv.start > cursor) {
            frag.appendChild(document.createTextNode(val.slice(cursor, iv.start)));
          }
          const typeCls = (PLAG_TYPE_META[iv.hit.type] && PLAG_TYPE_META[iv.hit.type].cls) || 'exact';
          const mark = el('mark', `pp-plag-hit pp-plag-${typeCls}`, val.slice(iv.start, iv.end), {
            'data-plag-anchor': anchorKey,
            'data-plag-hit-id': iv.hit.id,
          });
          frag.appendChild(mark);
          cursor = iv.end;
        }
        if (cursor < val.length) {
          frag.appendChild(document.createTextNode(val.slice(cursor)));
        }
        if (tNode.parentNode) tNode.parentNode.replaceChild(frag, tNode);
      }
    }
  }

  function ensureAigcPill(blockEl, level, anchorKey) {
    if (!blockEl || blockEl.classList.contains('editing')) return;
    if (blockEl.querySelector('.pp-aigc-pill')) return;
    const label = level === 'high' ? 'AI 高危' : 'AI 中危';
    const pill = el('span', `pp-aigc-pill pp-aigc-pill-${level}`, label, {
      'data-visual-only': '1',
      'data-pp-integrity-ui': '1',
      'data-aigc-anchor': anchorKey,
      contenteditable: 'false',
      title: '悬停或点击查看本地 AIGC 风险拆解',
    });
    blockEl.appendChild(pill);
  }

  function clearPaperDecorations(sheetEl) {
    if (!sheetEl) return;
    const blocks = sheetEl.querySelectorAll('.paper-block');
    for (let i = 0; i < blocks.length; i++) {
      const blkEl = blocks[i];
      if (blkEl.classList.contains('editing') || blkEl.closest('.block-editor-box')) continue;
      blkEl.removeAttribute('data-aigc-level');
      blkEl.removeAttribute('data-pp-integrity-anchor');
      const pills = blkEl.querySelectorAll('.pp-aigc-pill');
      for (let pi = 0; pi < pills.length; pi++) {
        if (pills[pi].parentNode) pills[pi].parentNode.removeChild(pills[pi]);
      }
      const marks = blkEl.querySelectorAll('mark.pp-plag-hit');
      const parents = new Set();
      for (let mi = 0; mi < marks.length; mi++) {
        const m = marks[mi];
        const p = m.parentNode;
        if (!p) continue;
        p.replaceChild(document.createTextNode(m.textContent || ''), m);
        parents.add(p);
      }
      parents.forEach((p) => { if (typeof p.normalize === 'function') p.normalize(); });
    }
  }

  function createHoverPopover(callbacks) {
    const pop = el('div', 'ip-popover hidden', null, {
      id: 'integrityHoverPopover',
      role: 'tooltip',
      'aria-hidden': 'true',
    });
    document.body.appendChild(pop);

    let hideTimer = null;
    let currentKey = '';
    let editingTerm = false;

    function cancelHide() {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    }

    function hideNow() {
      cancelHide();
      editingTerm = false;
      currentKey = '';
      pop.classList.add('hidden');
      pop.setAttribute('aria-hidden', 'true');
      clearEl(pop);
    }

    function scheduleHide(delay) {
      if (editingTerm) return;
      cancelHide();
      hideTimer = setTimeout(hideNow, delay === undefined ? 180 : delay);
    }

    function positionNearRect(rect) {
      if (!rect) return;
      pop.classList.remove('hidden');
      pop.setAttribute('aria-hidden', 'false');
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const pw = pop.offsetWidth || 340;
      const ph = pop.offsetHeight || 220;
      let left = Math.max(10, Math.min(rect.left, vw - pw - 10));
      let top = rect.bottom + 8;
      if (top + ph > vh - 10 && rect.top - ph - 8 >= 10) {
        top = rect.top - ph - 8;
      } else if (top + ph > vh - 10) {
        top = Math.max(10, vh - ph - 10);
      }
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    }

    function showPlagiarism(para, hit, anchorRect) {
      if (!para || !hit) return;
      cancelHide();
      const key = `plag:${para.anchor}:${hit.id}`;
      if (currentKey === key && !pop.classList.contains('hidden')) {
        positionNearRect(anchorRect);
        return;
      }
      editingTerm = false;
      currentKey = key;
      clearEl(pop);

      const meta = PLAG_TYPE_META[hit.type] || PLAG_TYPE_META.exact;
      const head = el('div', 'ip-pop-head');
      const badges = el('div', 'ip-item-badges');
      badges.appendChild(el('span', `ip-pill ip-pill-${meta.cls}`, meta.label));
      if (hit.score > 0) {
        badges.appendChild(el('span', 'ip-pill ip-pill-muted', `相似度 ${fmtPct(hit.score)}`));
      }
      if (hit.isDismissed) {
        badges.appendChild(el('span', 'ip-pill ip-pill-muted', '已忽略本处'));
      }
      if (hit.isMarkedCited) {
        badges.appendChild(el('span', 'ip-pill ip-pill-low', '已挂引用'));
      } else if (hit.hasCitation || hit.isAutoCited) {
        badges.appendChild(el('span', 'ip-pill ip-pill-low', '含引用'));
      }
      head.appendChild(badges);
      pop.appendChild(head);

      const locParts = [hit.sourceName];
      if (hit.sourcePage) locParts.push(`第 ${hit.sourcePage} 页`);
      if (hit.sourceSection) locParts.push(hit.sourceSection);
      pop.appendChild(el('div', 'ip-pop-source', `来源：${locParts.filter(Boolean).join(' · ')}`));

      const quotes = el('div', 'ip-pop-quote-box');
      if (hit.matchedText) {
        const curBox = el('div', 'ip-pop-quote');
        curBox.appendChild(el('span', 'ip-pop-quote-lbl', '当前命中片段'));
        curBox.appendChild(document.createTextNode(trimSnippet(hit.matchedText, 180)));
        quotes.appendChild(curBox);
      }
      if (hit.sourceSentence) {
        const refBox = el('div', 'ip-pop-quote');
        refBox.appendChild(el('span', 'ip-pop-quote-lbl', '参考来源原句'));
        refBox.appendChild(document.createTextNode(trimSnippet(hit.sourceSentence, 200)));
        quotes.appendChild(refBox);
      }
      if (quotes.childNodes.length) pop.appendChild(quotes);

      const acts = el('div', 'ip-pop-acts');
      let termBar = null;
      if (hit.type !== 'report') {
        const dismissBtn = el('button', 'ip-btn ip-btn-xs', hit.isDismissed ? '撤销忽略' : '忽略本处', {
          type: 'button',
          title: hit.isDismissed ? '恢复该处查重提示' : '仅忽略当前这一句的本次命中（不影响其他段落与全局白名单）',
        });
        dismissBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          hideNow();
          if (callbacks && callbacks.onToggleDismissed) callbacks.onToggleDismissed(para, hit);
        });
        acts.appendChild(dismissBtn);
      }
      if (hit.type !== 'report' && hit.matchedText) {
        termBar = el('div', 'ip-pop-term-bar hidden');
        termBar.appendChild(el('div', 'ip-pop-term-hint', '输入要全篇忽略的特定术语（加入全局术语白名单，全篇及后续体检均自动跳过）：'));
        const termRow = el('div', 'ip-pop-term-row');
        const termInp = el('input', 'ip-input', null, { type: 'text', placeholder: '输入特定术语词条…', spellcheck: 'false' });
        const okTermBtn = el('button', 'ip-btn ip-btn-primary ip-btn-xs', '确定全篇忽略', { type: 'button' });
        const cancelTermBtn = el('button', 'ip-btn ip-btn-xs', '取消', { type: 'button' });
        const commitTerm = () => {
          const val = String(termInp.value || '').trim();
          if (!val) { termInp.focus(); return; }
          hideNow();
          if (callbacks && callbacks.onIgnoreTerm) callbacks.onIgnoreTerm(val);
        };
        okTermBtn.addEventListener('click', (e) => { e.stopPropagation(); commitTerm(); });
        cancelTermBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          editingTerm = false;
          termBar.classList.add('hidden');
        });
        termInp.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') { e.preventDefault(); commitTerm(); }
          else if (e.key === 'Escape') { e.preventDefault(); editingTerm = false; termBar.classList.add('hidden'); }
        });
        termRow.appendChild(termInp);
        termRow.appendChild(okTermBtn);
        termRow.appendChild(cancelTermBtn);
        termBar.appendChild(termRow);

        const ignoreBtn = el('button', 'ip-btn ip-btn-xs', '全篇忽略术语', {
          type: 'button',
          title: '可编辑具体专业术语加入全局白名单，全篇及后续体检均跳过该术语',
        });
        ignoreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          cancelHide();
          const show = termBar.classList.toggle('hidden');
          editingTerm = !show;
          if (!show) {
            const selTxt = (typeof window !== 'undefined' && window.getSelection)
              ? String(window.getSelection().toString() || '').trim()
              : '';
            const seed = (selTxt && selTxt.length >= 2 && selTxt.length <= 40 && hit.matchedText.includes(selTxt))
              ? selTxt
              : hit.matchedText;
            termInp.value = seed;
            positionNearRect(anchorRect);
            termInp.focus();
            termInp.select();
          }
        });
        acts.appendChild(ignoreBtn);
      }
      if (hit.type !== 'report') {
        const citedBtn = el('button', 'ip-btn ip-btn-xs', hit.isMarkedCited ? '撤销已挂引用' : '✓ 已挂引用', {
          type: 'button',
          title: hit.isMarkedCited ? '恢复该处查重提示' : '标记为已规范挂引用并收起告警（不修改原文件）',
        });
        citedBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          hideNow();
          if (callbacks && callbacks.onToggleCited) callbacks.onToggleCited(para, hit);
        });
        acts.appendChild(citedBtn);
      }
      const rewriteBtn = el('button', 'ip-dispatch-btn', '⚡ 降重', { type: 'button', title: '发给主对话降重改写' });
      rewriteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideNow();
        if (callbacks && callbacks.onRewritePlag) callbacks.onRewritePlag(para, hit);
      });
      acts.appendChild(rewriteBtn);
      if (termBar) pop.appendChild(termBar);
      pop.appendChild(acts);
      positionNearRect(anchorRect);
    }

    function showAigc(para, anchorRect) {
      if (!para) return;
      cancelHide();
      const key = `aigc:${para.anchor}:${para.blockIdx}`;
      if (currentKey === key && !pop.classList.contains('hidden')) {
        positionNearRect(anchorRect);
        return;
      }
      editingTerm = false;
      currentKey = key;
      clearEl(pop);

      const head = el('div', 'ip-pop-head');
      const badges = el('div', 'ip-item-badges');
      const isHigh = para.level === 'high';
      badges.appendChild(el('span', `ip-pill ${isHigh ? 'ip-pill-high' : 'ip-pill-mid'}`, isHigh ? 'AI 高危' : 'AI 中风险'));
      badges.appendChild(el('span', 'ip-pill ip-pill-muted', `综合 ${fmtPct(para.score)}`));
      head.appendChild(badges);
      pop.appendChild(head);

      pop.appendChild(buildAigcMetricChips(para));

      if (Array.isArray(para.cliches) && para.cliches.length) {
        const cRow = el('div', 'ip-cliche-row');
        cRow.appendChild(el('span', 'ip-hint', '命中套话：'));
        para.cliches.slice(0, 6).forEach((c) => {
          cRow.appendChild(el('span', 'ip-cliche-chip', c));
        });
        pop.appendChild(cRow);
      }

      if (Array.isArray(para.reasons) && para.reasons.length) {
        const ul = el('ul', 'ip-pop-reasons');
        para.reasons.slice(0, 4).forEach((r) => ul.appendChild(el('li', '', r)));
        pop.appendChild(ul);
      }

      const acts = el('div', 'ip-pop-acts');
      const rewriteBtn = el('button', 'ip-dispatch-btn', '⚡ 发给主对话降AI', { type: 'button' });
      rewriteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideNow();
        if (callbacks && callbacks.onRewriteAigc) callbacks.onRewriteAigc(para);
      });
      acts.appendChild(rewriteBtn);
      pop.appendChild(acts);
      positionNearRect(anchorRect);
    }

    const onOutsideClick = (e) => {
      if (pop.classList.contains('hidden')) return;
      const t = e && e.target;
      if (t && pop.contains(t)) return;
      if (t && t.nodeType === 1 && typeof t.closest === 'function' && t.closest('mark.pp-plag-hit, .pp-aigc-pill')) return;
      hideNow();
    };
    pop.addEventListener('mouseenter', cancelHide);
    pop.addEventListener('mouseleave', () => scheduleHide(160));
    document.addEventListener('click', onOutsideClick);

    return {
      el: pop,
      showPlagiarism,
      showAigc,
      scheduleHide,
      hideNow,
      destroy() {
        hideNow();
        document.removeEventListener('click', onOutsideClick);
        if (pop.parentNode) pop.parentNode.removeChild(pop);
      },
    };
  }

  function buildDrawerShell(mountHost) {
    const host = mountHost || document.body;
    const isFixed = host === document.body;
    const drawer = el('aside', `ip-drawer${isFixed ? ' is-fixed-host' : ''}`, null, {
      id: 'integrityDrawer',
      role: 'complementary',
      'aria-label': '本地查重与 AIGC 体检',
      'aria-hidden': 'true',
    });

    const head = el('div', 'ip-head');
    const headLeft = el('div', 'ip-head-left');
    headLeft.appendChild(el('h3', 'ip-title', '本地查重与 AIGC 体检'));
    headLeft.appendChild(el('span', 'ip-offline-badge', '🔒 推理 100% 离线'));
    const headRight = el('div', 'ip-head-right');
    const btnToggleHl = el('button', 'ip-hl-toggle is-active', '隐藏高亮', {
      type: 'button',
      title: '切换纸面查重下划线与 AIGC 左侧风险条显示',
    });
    const btnClose = el('button', 'ip-close-btn', '×', {
      type: 'button',
      title: '关闭体检面板 (Esc)',
      'aria-label': '关闭体检面板',
    });
    headRight.appendChild(btnToggleHl);
    headRight.appendChild(btnClose);
    head.appendChild(headLeft);
    head.appendChild(headRight);

    const actionStrip = el('div', 'ip-action-strip');
    const actionRow = el('div', 'ip-action-row');
    const checks = el('div', 'ip-checks');
    const chkPlag = el('input', '', null, { type: 'checkbox', checked: true });
    const lblPlag = el('label', 'ip-check-lbl');
    lblPlag.appendChild(chkPlag);
    lblPlag.appendChild(document.createTextNode('本地查重'));
    const chkAigc = el('input', '', null, { type: 'checkbox', checked: true });
    const lblAigc = el('label', 'ip-check-lbl');
    lblAigc.appendChild(chkAigc);
    lblAigc.appendChild(document.createTextNode('AIGC 体检'));
    checks.appendChild(lblPlag);
    checks.appendChild(lblAigc);
    const btnRun = el('button', 'ip-run-btn', '开始体检', { type: 'button' });
    actionRow.appendChild(checks);
    actionRow.appendChild(btnRun);

    const progWrap = el('div', 'ip-progress-wrap hidden');
    const progBar = el('div', 'ip-progress-bar');
    const progFill = el('div', 'ip-progress-fill');
    progBar.appendChild(progFill);
    const stageText = el('div', 'ip-stage-text', '');
    progWrap.appendChild(progBar);
    progWrap.appendChild(stageText);
    actionStrip.appendChild(actionRow);
    actionStrip.appendChild(progWrap);

    const tabs = el('div', 'ip-tabs', null, { role: 'tablist' });
    const makeTab = (id, label) => {
      const btn = el('button', 'ip-tab-btn', null, {
        type: 'button',
        role: 'tab',
        'data-ip-tab': id,
        'aria-selected': 'false',
      });
      btn.appendChild(el('span', '', label));
      const badge = el('span', 'ip-tab-count hidden', '0');
      btn.appendChild(badge);
      return { btn, badge };
    };
    const tabPlag = makeTab('plagiarism', '查重报告');
    const tabAigc = makeTab('aigc', 'AIGC 体检');
    const tabSettings = makeTab('settings', '离线设置与模型');
    tabs.appendChild(tabPlag.btn);
    tabs.appendChild(tabAigc.btn);
    tabs.appendChild(tabSettings.btn);

    const body = el('div', 'ip-body');
    const panePlag = el('section', 'ip-pane', null, { role: 'tabpanel' });
    const paneAigc = el('section', 'ip-pane hidden', null, { role: 'tabpanel' });
    const paneSettings = el('section', 'ip-pane hidden', null, { role: 'tabpanel' });
    body.appendChild(panePlag);
    body.appendChild(paneAigc);
    body.appendChild(paneSettings);

    drawer.appendChild(head);
    drawer.appendChild(actionStrip);
    drawer.appendChild(tabs);
    drawer.appendChild(body);
    host.appendChild(drawer);

    return {
      drawer,
      btnToggleHl,
      btnClose,
      chkPlag,
      chkAigc,
      btnRun,
      progWrap,
      progFill,
      stageText,
      tabs: { plagiarism: tabPlag, aigc: tabAigc, settings: tabSettings },
      panes: { plagiarism: panePlag, aigc: paneAigc, settings: paneSettings },
    };
  }

  function buildReportImportBox(st, actions) {
    const box = el('div', 'ip-import-box');
    const toggleBtn = el('button', 'ip-import-toggle', null, {
      type: 'button',
      'aria-expanded': st.importBoxOpen ? 'true' : 'false',
    });
    toggleBtn.appendChild(el('span', '', '📥 导入官方查重报告（知网 / 维普 / PaperPass，100% 本地解析）'));
    toggleBtn.appendChild(el('span', 'ip-hint', st.importBoxOpen ? '▾' : '▸'));
    toggleBtn.addEventListener('click', () => {
      st.importBoxOpen = !st.importBoxOpen;
      actions.renderPlagiarism();
    });
    box.appendChild(toggleBtn);

    const body = el('div', `ip-import-body${st.importBoxOpen ? '' : ' hidden'}`);
    const pathInp = el('input', 'ip-input', null, {
      type: 'text',
      placeholder: '输入或拖入本地报告路径（.html / .htm / .pdf / .txt）',
      value: st.importReportPath || '',
      spellcheck: 'false',
    });
    pathInp.addEventListener('input', () => { st.importReportPath = pathInp.value; });

    const pasteTa = el('textarea', 'ip-textarea', null, {
      placeholder: '或直接粘贴查重报告中的标红句子/片段（每行一段，100% 本地映射到纸面）',
    });
    pasteTa.value = st.importPastedText || '';
    pasteTa.addEventListener('input', () => { st.importPastedText = pasteTa.value; });

    const row = el('div', 'ip-row');
    const parseBtn = el('button', 'ip-btn ip-btn-primary ip-btn-xs', st.importingReport ? '解析映射中…' : '解析并映射到纸面', {
      type: 'button',
      disabled: st.importingReport,
    });
    parseBtn.addEventListener('click', () => {
      actions.importOfficialReport(pathInp.value.trim(), pasteTa.value.trim());
    });
    row.appendChild(parseBtn);
    if (st.report && st.report.importedReport && st.report.importedReport.paragraphs.length) {
      const clearBtn = el('button', 'ip-btn ip-btn-xs', '清除导入标红', { type: 'button' });
      clearBtn.addEventListener('click', () => actions.clearImportedReport());
      row.appendChild(clearBtn);
    }

    body.appendChild(pathInp);
    body.appendChild(pasteTa);
    body.appendChild(row);
    body.appendChild(el('div', 'ip-hint', '支持拖入报告文件到本框；所有解析仅在本地运行，不上传任何稿件。'));

    box.addEventListener('dragover', (e) => {
      e.preventDefault();
      box.classList.add('is-dragover');
    });
    box.addEventListener('dragleave', () => box.classList.remove('is-dragover'));
    box.addEventListener('drop', (e) => {
      e.preventDefault();
      box.classList.remove('is-dragover');
      const dt = e.dataTransfer;
      if (!dt) return;
      const f = dt.files && dt.files[0];
      if (f && f.path) {
        st.importBoxOpen = true;
        st.importReportPath = String(f.path);
        actions.renderPlagiarism();
        return;
      }
      if (f && /\.(?:html?|txt)$/i.test(f.name || '') && typeof FileReader === 'function') {
        const reader = new FileReader();
        reader.onload = () => {
          st.importBoxOpen = true;
          st.importPastedText = String(reader.result || '').slice(0, 120000);
          actions.renderPlagiarism();
        };
        reader.readAsText(f);
        return;
      }
      const txt = dt.getData('text/plain');
      if (txt) {
        st.importBoxOpen = true;
        const clean = txt.trim().replace(/^["']|["']$/g, '').replace(/^file:\/\/\/?/i, '');
        if (/\.(?:html?|pdf|txt)$/i.test(clean)) st.importReportPath = clean;
        else st.importPastedText = txt;
        actions.renderPlagiarism();
      }
    });

    box.appendChild(body);
    return box;
  }

  function renderPlagiarismPane(pane, st, actions) {
    clearEl(pane);
    pane.appendChild(el('div', 'ip-disclaimer', HONEST_PLAG_DISCLAIMER));
    pane.appendChild(buildReportImportBox(st, actions));

    const liveBlocks = actions && typeof actions.getLiveBlocks === 'function' ? actions.getLiveBlocks() : [];
    const view = buildEffectivePlagiarismView(st.report, st.config.ignoreTerms, {
      hideAutoCited: st.hideAutoCited,
      showMarkedCited: st.showMarkedCited,
      showDismissedHits: st.showDismissedHits,
      citedKeys: st.citedKeys,
      dismissedKeys: st.dismissedKeys,
      blocks: liveBlocks,
    });
    const sum = view.summary;
    const corpusCount = sum.corpusDocCount || st.corpus.indexedDocCount || 0;

    const grid = el('div', 'ip-stat-grid');
    const c1 = el('div', 'ip-stat-card');
    c1.appendChild(el('span', 'ip-stat-label', '命中段落数'));
    c1.appendChild(el('span', `ip-stat-val${sum.flaggedParagraphs > 0 ? ' is-danger' : ''}`, String(sum.flaggedParagraphs)));
    if (sum.totalParagraphs > 0) c1.appendChild(el('span', 'ip-stat-sub', `共扫描 ${sum.totalParagraphs} 段`));

    const c2 = el('div', 'ip-stat-card');
    c2.appendChild(el('span', 'ip-stat-label', '本地文献命中占比'));
    c2.appendChild(el('span', `ip-stat-val${sum.estimatedRatio >= 0.15 ? ' is-danger' : (sum.estimatedRatio >= 0.05 ? ' is-amber' : '')}`, view.hasLocal ? fmtPct(sum.estimatedRatio) : '—'));
    if (sum.exclCitationRatio !== null && sum.exclCitationRatio !== undefined) {
      c2.appendChild(el('span', 'ip-stat-sub', `去除含引用句占比：${fmtPct(sum.exclCitationRatio)}`));
    } else if (view.hasImported) {
      c2.appendChild(el('span', 'ip-stat-sub', `已映射官方报告 ${sum.reportCount} 处`));
    }

    const c3 = el('div', 'ip-stat-card');
    c3.appendChild(el('span', 'ip-stat-label', '精确 / 模糊 / 语义命中'));
    c3.appendChild(el('span', 'ip-stat-val is-compact', `精确 ${sum.exactCount} · 模糊 ${sum.fuzzyCount} · 语义 ${sum.semanticCount}`));
    c3.appendChild(el('span', 'ip-stat-sub', '≥13字 / ≥50% / ≥0.85'));

    const c4 = el('div', 'ip-stat-card');
    c4.appendChild(el('span', 'ip-stat-label', '当前比对库文献数'));
    c4.appendChild(el('span', 'ip-stat-val', String(corpusCount)));
    if (corpusCount <= 0) {
      const goBtn = el('button', 'ip-cta-link', '去配置比对库 →', { type: 'button' });
      goBtn.addEventListener('click', () => actions.switchTab('settings'));
      c4.appendChild(goBtn);
    } else {
      c4.appendChild(el('span', 'ip-stat-sub', '已建立本地离线索引'));
    }

    grid.appendChild(c1);
    grid.appendChild(c2);
    grid.appendChild(c3);
    grid.appendChild(c4);
    pane.appendChild(grid);

    if (sum.autoCitedCount > 0 || sum.markedCitedCount > 0 || sum.dismissedCount > 0) {
      const fRow = el('div', 'ip-list-head');
      if (sum.autoCitedCount > 0) {
        const lbl = el('label', 'ip-mini-toggle');
        const cb = el('input', '', null, { type: 'checkbox', checked: Boolean(st.hideAutoCited) });
        cb.addEventListener('change', () => {
          st.hideAutoCited = cb.checked;
          saveIntegrityUiPrefs(st);
          actions.refreshHighlightsAndReports();
        });
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(`隐藏含引用句 (${sum.autoCitedCount})`));
        fRow.appendChild(lbl);
      }
      if (sum.markedCitedCount > 0) {
        const lbl2 = el('label', 'ip-mini-toggle');
        const cb2 = el('input', '', null, { type: 'checkbox', checked: Boolean(st.showMarkedCited) });
        cb2.addEventListener('change', () => {
          st.showMarkedCited = cb2.checked;
          actions.refreshHighlightsAndReports();
        });
        lbl2.appendChild(cb2);
        lbl2.appendChild(document.createTextNode(`显示「已挂引用」(${sum.markedCitedCount})`));
        fRow.appendChild(lbl2);
      }
      if (sum.dismissedCount > 0) {
        const lbl3 = el('label', 'ip-mini-toggle');
        const cb3 = el('input', '', null, { type: 'checkbox', checked: Boolean(st.showDismissedHits) });
        cb3.addEventListener('change', () => {
          st.showDismissedHits = cb3.checked;
          actions.refreshHighlightsAndReports();
        });
        lbl3.appendChild(cb3);
        lbl3.appendChild(document.createTextNode(`显示「已忽略本处」(${sum.dismissedCount})`));
        fRow.appendChild(lbl3);
      }
      pane.appendChild(fRow);
    }

    if (!view.paragraphs.length) {
      const empty = el('div', 'ip-empty');
      if (!view.hasLocal && !view.hasImported) {
        empty.appendChild(el('span', '', corpusCount > 0
          ? '点击上方「开始体检」运行本地查重，或在上方导入官方查重报告一键映射降重。'
          : '尚未配置本地比对库。请先添加参考 PDF / 章节目录并建索引，或直接导入官方查重报告。'));
        if (corpusCount <= 0) {
          const btn = el('button', 'ip-btn ip-btn-primary ip-btn-xs', '前往离线设置与模型', { type: 'button' });
          btn.addEventListener('click', () => actions.switchTab('settings'));
          empty.appendChild(btn);
        }
      } else {
        empty.appendChild(el('span', '', (sum.autoCitedCount > 0 || sum.markedCitedCount > 0 || sum.dismissedCount > 0)
          ? '其余命中片段均已忽略或标记为「已挂引用」并隐藏，可勾选上方筛选查看或撤销。'
          : '未发现超过阈值的本地重复或跨章撞句片段。'));
      }
      pane.appendChild(empty);
      return;
    }

    const list = el('div', 'ip-list');
    view.paragraphs.forEach((para) => {
      list.appendChild(buildPlagiarismCard(para, actions));
    });
    pane.appendChild(list);
  }

  function buildPlagiarismCard(para, actions) {
    const counts = { report: 0, exact: 0, fuzzy: 0, semantic: 0 };
    (para.hits || []).forEach((h) => {
      if (counts[h.type] !== undefined) counts[h.type]++;
    });
    const severityCls = counts.report > 0
      ? 'is-report'
      : (counts.exact > 0 || para.ratio >= 0.25 ? 'is-high' : (counts.fuzzy > 0 ? 'is-mid' : 'is-semantic'));
    const card = el('div', `ip-item ${severityCls}`, null, { role: 'button', tabindex: '0' });

    const head = el('div', 'ip-item-head');
    const badges = el('div', 'ip-item-badges');
    if (counts.report > 0) badges.appendChild(el('span', 'ip-pill ip-pill-report', `官方报告标红 ${counts.report}`));
    if (para.ratio > 0) badges.appendChild(el('span', 'ip-pill ip-pill-high', `占比 ${fmtPct(para.ratio)}`));
    if (counts.exact > 0) badges.appendChild(el('span', 'ip-pill ip-pill-exact', `精确 ${counts.exact}`));
    if (counts.fuzzy > 0) badges.appendChild(el('span', 'ip-pill ip-pill-fuzzy', `模糊 ${counts.fuzzy}`));
    if (counts.semantic > 0) badges.appendChild(el('span', 'ip-pill ip-pill-semantic', `语义 ${counts.semantic}`));
    if ((para.hits || []).some((h) => h.isDismissed)) {
      badges.appendChild(el('span', 'ip-pill ip-pill-muted', '已忽略本处'));
    }
    if ((para.hits || []).some((h) => h.isMarkedCited)) {
      badges.appendChild(el('span', 'ip-pill ip-pill-low', '已挂引用'));
    } else if (para.hasCitation || (para.hits || []).some((h) => h.hasCitation || h.isAutoCited)) {
      badges.appendChild(el('span', 'ip-pill ip-pill-low', '含引用'));
    }
    head.appendChild(badges);
    card.appendChild(head);

    card.appendChild(el('div', 'ip-item-snippet', trimSnippet(para.snippet || para.raw, 120)));

    const topHit = para.hits && para.hits[0];
    const topName = para.topSource || (topHit && topHit.sourceName) || '';
    if (topName) {
      card.appendChild(el('div', 'ip-item-meta', `最高匹配：${topName}（共 ${para.hits.length} 处）`));
    }

    const foot = el('div', 'ip-item-foot');
    foot.appendChild(el('span', 'ip-hint', '点击定位到纸面段落'));
    const actRow = el('div', 'ip-row');
    if (topHit && topHit.type !== 'report' && actions && typeof actions.toggleDismissedHit === 'function') {
      const allDism = (para.hits || []).every((h) => h.isDismissed);
      const dismBtn = el('button', 'ip-btn ip-btn-xs', allDism ? '撤销忽略' : '忽略本处', {
        type: 'button',
        title: allDism ? '恢复该段查重提示' : '仅忽略当前这一处查重提示（不影响全局术语白名单）',
      });
      dismBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        actions.toggleDismissedHit(para, topHit);
      });
      actRow.appendChild(dismBtn);
    }
    if (topHit && topHit.type !== 'report' && actions && typeof actions.toggleCitedHit === 'function') {
      const allMarked = (para.hits || []).every((h) => h.isMarkedCited);
      const citeBtn = el('button', 'ip-btn ip-btn-xs', allMarked ? '撤销引用' : '✓ 已挂引用', {
        type: 'button',
        title: allMarked ? '恢复该段查重提示' : '标记为已规范挂引用并收起告警（不修改原文件）',
      });
      citeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        actions.toggleCitedHit(para, topHit);
      });
      actRow.appendChild(citeBtn);
    }
    const btn = el('button', 'ip-dispatch-btn', '⚡ 发给主对话降重', { type: 'button' });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.dispatchPlagRewrite(para, topHit || null);
    });
    actRow.appendChild(btn);
    foot.appendChild(actRow);
    card.appendChild(foot);

    const onJump = () => actions.jumpToParagraph(para);
    card.addEventListener('click', onJump);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onJump(); } });
    return card;
  }

  function renderAigcPane(pane, st, actions) {
    clearEl(pane);
    const ag = st.report && st.report.aigc;
    const isL2 = ag
      ? ag.tier === 'l2'
      : (st.config.aigcModelTier && st.config.aigcModelTier !== 'none');
    const modelRaw = (ag && ag.modelName) || st.config.aigcModelTier || '';
    const modelLabel = formatAigcModelShortLabel(modelRaw);
    const tierText = isL2
      ? `当前：L2 深度模型 + 文风融合（${modelLabel}）`
      : '当前：仅 L0 文风指纹（未启用 L2 深度模型）';

    const banner = el('div', 'ip-tier-banner');
    const top = el('div', 'ip-tier-top');
    top.appendChild(el('span', `ip-tier-pill${isL2 ? ' is-l2' : ''}`, tierText));
    if (!isL2) {
      const goL2 = el('button', 'ip-cta-link', '启用 L2 模型 →', { type: 'button' });
      goL2.addEventListener('click', () => actions.switchTab('settings'));
      top.appendChild(goL2);
    }
    banner.appendChild(top);
    banner.appendChild(el('div', 'ip-tier-note', AIGC_STATISTICAL_NOTE));
    pane.appendChild(banner);

    const liveBlocks = actions && typeof actions.getLiveBlocks === 'function' ? actions.getLiveBlocks() : [];
    const allParas = getEffectiveAigcParagraphs(ag, liveBlocks);
    const baseSum = (ag && ag.summary) || { highCount: 0, midCount: 0, lowCount: 0, cacheHits: 0, skippedShort: 0 };
    const sum = ag ? {
      ...baseSum,
      highCount: allParas.filter((x) => !x.skipped && x.level === 'high').length,
      midCount: allParas.filter((x) => !x.skipped && x.level === 'mid').length,
      lowCount: allParas.filter((x) => !x.skipped && x.level === 'low').length,
    } : baseSum;
    const grid = el('div', 'ip-stat-grid');
    const addStat = (label, val, cls, sub) => {
      const c = el('div', 'ip-stat-card');
      c.appendChild(el('span', 'ip-stat-label', label));
      c.appendChild(el('span', `ip-stat-val${cls ? ` ${cls}` : ''}`, String(val)));
      if (sub) c.appendChild(el('span', 'ip-stat-sub', sub));
      grid.appendChild(c);
    };
    addStat('高风险段数', sum.highCount, sum.highCount > 0 ? 'is-danger' : '');
    addStat('中风险段数', sum.midCount, sum.midCount > 0 ? 'is-amber' : '');
    addStat('低风险段数', sum.lowCount, sum.lowCount > 0 ? 'is-success' : '');
    addStat('缓存 / 短段跳过', `${sum.cacheHits} / ${sum.skippedShort}`, 'is-compact', '命中缓存段 · 短段跳过数');
    pane.appendChild(grid);

    if (!allParas.length) {
      const empty = el('div', 'ip-empty');
      empty.appendChild(el('span', '', ag
        ? '本次体检未检出需要关注的风险段落。'
        : '勾选上方「AIGC 体检」并点击「开始体检」，即可在本地进行文风指纹与可选 L2 双模型分析。'));
      pane.appendChild(empty);
      return;
    }

    const sorted = allParas.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
    const flagged = sorted.filter((p) => !p.skipped && (p.level === 'high' || p.level === 'mid'));
    const shown = st.showLowAigc ? sorted : flagged;

    const listHead = el('div', 'ip-list-head');
    listHead.appendChild(el('span', '', `风险段落 ${flagged.length} 段（按风险分降序）`));
    if (sorted.length > flagged.length) {
      const lbl = el('label', 'ip-mini-toggle');
      const cb = el('input', '', null, { type: 'checkbox', checked: st.showLowAigc });
      cb.addEventListener('change', () => { st.showLowAigc = cb.checked; actions.renderAigc(); });
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(`显示低风险/跳过 (${sorted.length - flagged.length})`));
      listHead.appendChild(lbl);
    }
    pane.appendChild(listHead);

    if (!shown.length) {
      const empty = el('div', 'ip-empty');
      empty.appendChild(el('span', '', '太棒了，当前文档无中高 AIGC 风险段落！可勾选右上角查看低风险或短段跳过详情。'));
      pane.appendChild(empty);
      return;
    }

    const list = el('div', 'ip-list');
    shown.forEach((para) => {
      const isHigh = para.level === 'high';
      const isMid = para.level === 'mid';
      const card = el('div', `ip-item ${para.skipped ? '' : (isHigh ? 'is-high' : (isMid ? 'is-mid' : 'is-low'))}`, null, {
        role: 'button',
        tabindex: '0',
      });
      const head = el('div', 'ip-item-head');
      const badges = el('div', 'ip-item-badges');
      if (para.skipped) {
        badges.appendChild(el('span', 'ip-pill ip-pill-muted', para.skipReason || '短段跳过'));
      } else {
        badges.appendChild(el('span', `ip-pill ${isHigh ? 'ip-pill-high' : (isMid ? 'ip-pill-mid' : 'ip-pill-low')}`, isHigh ? '高危' : (isMid ? '中风险' : '低风险')));
        badges.appendChild(el('span', 'ip-pill ip-pill-muted', `风险 ${fmtPct(para.score)}`));
        if (para.cached) badges.appendChild(el('span', 'ip-pill ip-pill-muted', '缓存'));
      }
      head.appendChild(badges);
      card.appendChild(head);

      card.appendChild(buildAigcMetricChips(para));

      if (para.cliches && para.cliches.length) {
        const cRow = el('div', 'ip-cliche-row');
        para.cliches.slice(0, 6).forEach((c) => cRow.appendChild(el('span', 'ip-cliche-chip', c)));
        card.appendChild(cRow);
      }

      card.appendChild(el('div', 'ip-item-snippet', trimSnippet(para.snippet || para.raw, 115)));

      const foot = el('div', 'ip-item-foot');
      foot.appendChild(el('span', 'ip-hint', '点击定位到纸面段落'));
      if (!para.skipped) {
        const btn = el('button', 'ip-dispatch-btn', '⚡ 发给主对话降AI', { type: 'button' });
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          actions.dispatchAigcRewrite(para, tierText);
        });
        foot.appendChild(btn);
      }
      card.appendChild(foot);

      const onJump = () => actions.jumpToParagraph(para);
      card.addEventListener('click', onJump);
      card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onJump(); } });
      list.appendChild(card);
    });
    pane.appendChild(list);
  }

  function resolveEnvSnapshot(st) {
    const cands = st.env.candidates || [];
    const curId = st.config.pythonId || st.env.selectedId || 'auto';
    const effId = curId === 'auto' ? (st.env.effectivePythonId || st.env.recommendedId) : curId;
    const activeCand = cands.find((c) => c.id === effId) || cands[0] || null;
    const deps = (activeCand && activeCand.deps) ? activeCand.deps : st.env.deps;
    const gpu = (activeCand && activeCand.gpu) ? activeCand.gpu : st.env.gpu;
    const vram = gpu && gpu.available ? (Number(gpu.vramGb) || 0) : 0;
    const recAigcTier = (gpu && gpu.available && vram >= 10)
      ? 'qwen2.5-1.5b'
      : ((gpu && gpu.available && vram >= 4) ? 'qwen2.5-0.5b' : 'none');
    return { cands, curId, activeCand, deps, gpu, vram, recAigcTier };
  }

  function getModelStateByTier(st, tierVal) {
    const cat = matchCatalogItem(tierVal);
    if (!cat) return { cat: null, mState: null };
    const mState = st.models[cat.key] || {
      key: cat.key, id: cat.defaultId, installed: false, downloading: false, progress: 0, diskBytes: 0, stageText: '', error: '',
    };
    return { cat, mState };
  }

  function makeReadyPill(tierVal, st) {
    if (!tierVal || tierVal === 'none') return el('span', 'ip-pill ip-pill-low', '已就绪');
    const { mState } = getModelStateByTier(st, tierVal);
    if (mState && mState.downloading) return el('span', 'ip-pill ip-pill-info', `下载中 ${Math.round(mState.progress)}%`);
    if (mState && mState.installed) return el('span', 'ip-pill ip-pill-low', '已就绪');
    return el('span', 'ip-pill ip-pill-mid', '待下载');
  }

  function buildPlanOverviewCard(st, actions) {
    const snap = resolveEnvSnapshot(st);
    const card = el('div', 'ip-overview');
    const grid = el('div', 'ip-ov-grid');

    const plagLabel = st.config.l1Model === 'multilingual-e5-small'
      ? '中英跨语言'
      : (st.config.l1Model === 'bge-small-zh-v1.5' ? '中文语义' : '仅字面');
    const c1 = el('div', 'ip-ov-cell');
    c1.appendChild(el('span', 'ip-ov-lbl', '语义查重'));
    const r1 = el('div', 'ip-ov-val-row');
    r1.appendChild(el('span', 'ip-ov-val', plagLabel));
    r1.appendChild(makeReadyPill(st.config.l1Model, st));
    c1.appendChild(r1);

    const aigcLabel = formatAigcModelShortLabel(st.config.aigcModelTier);
    const c2 = el('div', 'ip-ov-cell');
    c2.appendChild(el('span', 'ip-ov-lbl', 'AI 率检测'));
    const r2 = el('div', 'ip-ov-val-row');
    r2.appendChild(el('span', 'ip-ov-val', aigcLabel));
    r2.appendChild(makeReadyPill(st.config.aigcModelTier, st));
    c2.appendChild(r2);

    grid.appendChild(c1);
    grid.appendChild(c2);
    card.appendChild(grid);

    const hwStrip = el('div', 'ip-hw-strip');
    const hwTxt = (st.probingEnv || !st.env.probed)
      ? '正在探测环境…'
      : (snap.gpu && snap.gpu.available
        ? `🟢 ${snap.gpu.name || 'CUDA 显卡'}${snap.vram > 0 ? ` · ${snap.vram.toFixed(1)} GB 显存` : ''}${st.env.freeBytes > 0 ? ` · 剩余 ${fmtBytes(st.env.freeBytes)}` : ''}`
        : `⚪ CPU 模式（无 CUDA 显卡）${st.env.freeBytes > 0 ? ` · 剩余 ${fmtBytes(st.env.freeBytes)}` : ''}`);
    hwStrip.appendChild(el('span', 'ip-hw-text', hwTxt, { title: hwTxt }));
    const reBtn = el('button', 'ip-btn ip-btn-xs', st.probingEnv ? '探测中' : '重测', {
      type: 'button',
      disabled: st.probingEnv,
    });
    reBtn.addEventListener('click', () => actions.probeEnv(true));
    hwStrip.appendChild(reBtn);
    card.appendChild(hwStrip);

    const presets = [
      { name: '零下载极速', sub: '0 MB', l1: 'none', l2: 'none' },
      { name: '轻快双语', sub: '95M + 587M', l1: 'bge-small-zh-v1.5', l2: 'aigc-bilingual-mmbert' },
      { name: '高精学术', sub: '470M + 977M', l1: 'multilingual-e5-small', l2: 'aigc-zh-en-pro' },
    ];
    const pRow = el('div', 'ip-preset-row');
    presets.forEach((p) => {
      const active = st.config.l1Model === p.l1 && st.config.aigcModelTier === p.l2;
      const btn = el('button', `ip-preset-btn${active ? ' is-active' : ''}`, null, {
        type: 'button',
        title: '仅切换方案档位，不会自动联网下载模型',
      });
      btn.appendChild(el('span', 'ip-preset-name', p.name));
      btn.appendChild(el('span', 'ip-preset-sub', p.sub));
      btn.addEventListener('click', () => {
        st.config.l1Model = p.l1;
        st.config.enableL1Semantic = p.l1 !== 'none';
        st.config.aigcModelTier = p.l2;
        if (p.l2 !== 'none') st.config.l2ModelId = p.l2;
        actions.saveConfig({ quiet: false });
        actions.renderSettings();
        actions.renderAigc();
      });
      pRow.appendChild(btn);
    });
    card.appendChild(pRow);
    return card;
  }

  function buildCompactTierRow(opt, st, actions) {
    const row = el('div', `ip-tier-row${opt.selected ? ' is-selected' : ''}`);
    const main = el('div', 'ip-tier-main');
    const pick = el('label', 'ip-tier-pick');
    const radio = el('input', '', null, { type: 'radio', name: opt.radioName, checked: opt.selected });
    radio.addEventListener('change', () => { if (radio.checked) opt.onSelect(); });

    const info = el('div', 'ip-tier-info');
    const tLine = el('div', 'ip-tier-title-line');
    tLine.appendChild(el('span', 'ip-tier-name', opt.label));
    tLine.appendChild(el('span', 'ip-tier-size', opt.sizeHint));
    if (opt.recommended) tLine.appendChild(el('span', 'ip-pill ip-pill-info', '推荐'));
    else if (opt.badge) tLine.appendChild(el('span', 'ip-pill ip-pill-muted', opt.badge));
    if (opt.modelId) tLine.appendChild(el('span', 'ip-tier-code', opt.modelId, { title: `模型标识：${opt.modelId}` }));
    info.appendChild(tLine);
    info.appendChild(el('div', 'ip-tier-desc', opt.desc));
    pick.appendChild(radio);
    pick.appendChild(info);
    main.appendChild(pick);

    const acts = el('div', 'ip-tier-acts');
    const { cat, mState } = opt.modelId ? getModelStateByTier(st, opt.modelId) : { cat: null, mState: null };
    if (!cat || !mState) {
      acts.appendChild(el('span', 'ip-pill ip-pill-low', '已就绪'));
    } else if (mState.downloading) {
      acts.appendChild(el('button', 'ip-btn ip-btn-xs', `${Math.round(mState.progress)}%`, { type: 'button', disabled: true }));
    } else if (mState.installed) {
      const sz = mState.diskBytes > 0 ? fmtBytes(mState.diskBytes) : opt.sizeHint;
      acts.appendChild(el('span', 'ip-pill ip-pill-low', '已就绪', { title: `已下载，占用 ${sz}` }));
      const delBtn = el('button', 'ip-btn ip-btn-danger ip-btn-xs', '删除', { type: 'button', title: `删除本地模型 ${cat.defaultId}` });
      delBtn.addEventListener('click', (e) => { e.stopPropagation(); actions.deleteModel(cat, mState); });
      acts.appendChild(delBtn);
    } else {
      acts.appendChild(el('span', 'ip-pill ip-pill-mid', '待下载'));
      const dlBtn = el('button', `ip-btn ip-btn-primary ip-btn-xs${opt.selected ? ' ip-btn-cta-dl' : ''}`, '下载', {
        type: 'button',
        title: `手动下载 ${cat.defaultId}（${opt.sizeHint}）`,
      });
      dlBtn.addEventListener('click', (e) => { e.stopPropagation(); actions.downloadModel(cat, mState); });
      acts.appendChild(dlBtn);
    }
    main.appendChild(acts);
    row.appendChild(main);

    if (mState && mState.downloading) {
      const bar = el('div', 'ip-progress-bar');
      const fill = el('div', `ip-progress-fill${mState.progress <= 0 ? ' is-indeterminate' : ''}`);
      if (mState.progress > 0) fill.style.width = `${Math.round(mState.progress)}%`;
      bar.appendChild(fill);
      row.appendChild(bar);
      row.appendChild(el('div', 'ip-hint', mState.stageText || `正在下载（${Math.round(mState.progress)}%）…`));
    } else if (mState && mState.error) {
      row.appendChild(el('div', 'ip-stage-text is-error', `下载失败：${mState.error}`));
    }
    return row;
  }

  function buildPlagPlanCard(st, actions) {
    const sec = el('div', 'ip-sec');
    sec.appendChild(el('h4', 'ip-sec-title', '本地查重方案'));

    const list = el('div', 'ip-tier-list');
    const selectL1 = (val) => {
      st.config.l1Model = val;
      st.config.enableL1Semantic = val !== 'none';
      actions.saveConfig({ quiet: false });
      actions.renderSettings();
    };
    list.appendChild(buildCompactTierRow({
      radioName: 'ip_l1_model',
      label: '基础字面',
      sizeHint: '0 MB',
      desc: '精确 + 模糊查重，零下载即用。',
      selected: st.config.l1Model === 'none',
      onSelect: () => selectL1('none'),
    }, st, actions));
    list.appendChild(buildCompactTierRow({
      radioName: 'ip_l1_model',
      label: '中文语义',
      sizeHint: '~95 MB',
      modelId: 'bge-small-zh-v1.5',
      desc: '抓中文换词洗稿，CPU 亦可流畅运行。',
      selected: st.config.l1Model === 'bge-small-zh-v1.5',
      onSelect: () => selectL1('bge-small-zh-v1.5'),
    }, st, actions));
    list.appendChild(buildCompactTierRow({
      radioName: 'ip_l1_model',
      label: '中英跨语言',
      sizeHint: '~470 MB',
      modelId: 'multilingual-e5-small',
      desc: '额外抓直译英文论文造成的语义撞句。',
      selected: st.config.l1Model === 'multilingual-e5-small',
      onSelect: () => selectL1('multilingual-e5-small'),
    }, st, actions));
    sec.appendChild(list);

    sec.appendChild(el('div', 'ip-divider'));

    const cHead = el('div', 'ip-sec-head');
    cHead.appendChild(el('span', 'ip-field-lbl', '本地比对文献目录'));
    const idxBtn = el('button', 'ip-btn ip-btn-primary ip-btn-xs', st.indexingCorpus ? '建索引中…' : '建立/刷新索引', {
      type: 'button',
      disabled: st.indexingCorpus,
    });
    idxBtn.addEventListener('click', () => actions.rebuildIndex());
    cHead.appendChild(idxBtn);
    sec.appendChild(cHead);

    const dirList = el('div', 'ip-dir-list');
    if (!st.config.corpusDirs.length) {
      dirList.appendChild(el('div', 'ip-hint', '暂未添加目录（支持 PDF / Word / Markdown / LaTeX / TXT）。'));
    } else {
      st.config.corpusDirs.forEach((entry, idx) => {
        const row = el('div', 'ip-dir-row');
        const cb = el('input', '', null, { type: 'checkbox', checked: entry.enabled !== false });
        cb.addEventListener('change', () => {
          st.config.corpusDirs[idx].enabled = cb.checked;
          actions.saveConfig({ quiet: true });
        });
        row.appendChild(cb);
        row.appendChild(el('span', 'ip-dir-path', entry.path, { title: entry.path }));
        const delBtn = el('button', 'ip-dir-del', '×', { type: 'button', title: '移除此目录', 'aria-label': '移除此目录' });
        delBtn.addEventListener('click', () => {
          st.config.corpusDirs.splice(idx, 1);
          actions.saveConfig({ quiet: false });
          actions.renderSettings();
        });
        row.appendChild(delBtn);
        dirList.appendChild(row);
      });
    }
    sec.appendChild(dirList);

    const addRow = el('div', 'ip-row ip-row-nowrap');
    const addInp = el('input', 'ip-input', null, {
      type: 'text',
      placeholder: '粘贴本地文献或论文草稿文件夹绝对路径…',
      spellcheck: 'false',
    });
    const doAdd = () => {
      const val = addInp.value.trim().replace(/^["']|["']$/g, '');
      if (!val) return;
      if (!st.config.corpusDirs.some((d) => d.path.toLowerCase() === val.toLowerCase())) {
        st.config.corpusDirs.push({ path: val, enabled: true });
        actions.saveConfig({ quiet: false });
        actions.renderSettings();
      }
      addInp.value = '';
    };
    addInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
    const addBtn = el('button', 'ip-btn ip-btn-xs', '添加目录', { type: 'button' });
    addBtn.addEventListener('click', doAdd);
    addRow.appendChild(addInp);
    addRow.appendChild(addBtn);
    sec.appendChild(addRow);

    if (st.corpus.indexedDocCount > 0 || st.corpus.stageText) {
      const statTxt = st.corpus.stageText || `已索引 ${st.corpus.indexedDocCount} 篇本地文献${st.corpus.indexedChunks ? `（${st.corpus.indexedChunks} 句）` : ''}`;
      sec.appendChild(el('div', 'ip-hint', statTxt));
    }

    const sensLbl = el('div', 'ip-field-lbl');
    sensLbl.appendChild(el('span', '', '查重灵敏度'));
    const seg = el('div', 'ip-seg');
    [
      { val: 'relaxed', text: '宽松' },
      { val: 'standard', text: '标准' },
      { val: 'strict', text: '严格' },
    ].forEach((opt) => {
      const b = el('button', `ip-seg-btn${st.config.sensitivity === opt.val ? ' is-active' : ''}`, opt.text, { type: 'button' });
      b.addEventListener('click', () => {
        st.config.sensitivity = opt.val;
        actions.saveConfig({ quiet: false });
        actions.renderSettings();
      });
      seg.appendChild(b);
    });
    sensLbl.appendChild(seg);
    sec.appendChild(sensLbl);
    return sec;
  }

  function buildAigcPlanCard(st, actions) {
    const sec = el('div', 'ip-sec');
    const head = el('div', 'ip-sec-head');
    head.appendChild(el('h4', 'ip-sec-title', 'AI 率检测方案'));

    const mirrorSeg = el('div', 'ip-mini-seg', null, {
      title: '仅点击「下载」时联网拉取权重，下载后体检推理 100% 物理断网',
    });
    [
      { val: 'hf-mirror', text: '国内镜像' },
      { val: 'official', text: '官方源' },
    ].forEach((opt) => {
      const b = el('button', `ip-mini-seg-btn${st.config.hfMirror === opt.val ? ' is-active' : ''}`, opt.text, { type: 'button' });
      b.addEventListener('click', () => {
        st.config.hfMirror = opt.val;
        actions.saveConfig({ quiet: true });
        actions.renderSettings();
      });
      mirrorSeg.appendChild(b);
    });
    head.appendChild(mirrorSeg);
    sec.appendChild(head);

    const list = el('div', 'ip-tier-list');
    const selectL2 = (val) => {
      st.config.aigcModelTier = val;
      if (val !== 'none') st.config.l2ModelId = val;
      actions.saveConfig({ quiet: false });
      actions.renderSettings();
      actions.renderAigc();
    };
    list.appendChild(buildCompactTierRow({
      radioName: 'ip_l2_model',
      label: '极速文风',
      sizeHint: '0 MB',
      desc: '统计套话与句式特征，零下载无需显卡。',
      selected: st.config.aigcModelTier === 'none',
      onSelect: () => selectL2('none'),
    }, st, actions));
    list.appendChild(buildCompactTierRow({
      radioName: 'ip_l2_model',
      label: '双语轻快版',
      sizeHint: '~587 MB',
      modelId: 'aigc-bilingual-mmbert',
      badge: '中英双语·含润色',
      desc: '单模型通吃中文与英文论文，支持识别 AI 润色痕迹，CPU/显卡均 1–3 秒跑完。',
      selected: st.config.aigcModelTier === 'aigc-bilingual-mmbert',
      onSelect: () => selectL2('aigc-bilingual-mmbert'),
    }, st, actions));
    list.appendChild(buildCompactTierRow({
      radioName: 'ip_l2_model',
      label: '中英双引擎高精版',
      sizeHint: '~977 MB',
      modelId: 'aigc-zh-en-pro',
      recommended: true,
      desc: '中文双分类器协同（实测低误报）+ 英文双语引擎自动路由，中英论文全能主力。',
      selected: st.config.aigcModelTier === 'aigc-zh-en-pro',
      onSelect: () => selectL2('aigc-zh-en-pro'),
    }, st, actions));
    sec.appendChild(list);

    const legacyCats = MODEL_CATALOG.filter((c) => c.kind === 'l2' && c.legacyZeroShot);
    let legacyBytes = 0;
    let legacyInstalledCount = 0;
    legacyCats.forEach((cat) => {
      const m = st.models[cat.key];
      if (m && m.installed) {
        legacyInstalledCount++;
        legacyBytes += (m.diskBytes > 0 ? m.diskBytes : (cat.approxBytes || 0));
      }
    });
    const legacyFold = el('details', 'ip-sub-fold');
    const autoOpenLegacy = isLegacyZeroShotTier(st.config.aigcModelTier);
    const shouldOpenLegacy = (st.advFolds && st.advFolds.legacyL2 !== null && st.advFolds.legacyL2 !== undefined)
      ? Boolean(st.advFolds.legacyL2)
      : autoOpenLegacy;
    legacyFold.open = shouldOpenLegacy;
    if (shouldOpenLegacy) legacyFold.setAttribute('open', '');
    legacyFold.addEventListener('toggle', () => {
      if (st.advFolds) st.advFolds.legacyL2 = Boolean(legacyFold.open);
    });

    const legSum = el('summary', '');
    const legLeft = el('span', 'ip-adv-sum-left');
    legLeft.appendChild(el('span', 'ip-adv-caret', '▸'));
    legLeft.appendChild(document.createTextNode('旧版零样本大模型（Qwen2.5 · 兼容保留 / 可清理空间）'));
    legSum.appendChild(legLeft);
    if (legacyInstalledCount > 0) {
      legSum.appendChild(el('span', 'ip-pill ip-pill-mid', `已占用 ${fmtBytes(legacyBytes)}`));
    }
    legacyFold.appendChild(legSum);

    const legBody = el('div', 'ip-sub-fold-body');
    legBody.appendChild(el('div', 'ip-hint', '旧版零样本困惑度模型，跨家族学术区分力弱于上方监督分类器；如已下载可在此一键删除释放空间。'));
    const legList = el('div', 'ip-tier-list');
    legacyCats.forEach((cat) => {
      legList.appendChild(buildCompactTierRow({
        radioName: 'ip_l2_model',
        label: cat.shortTitle || cat.defaultId,
        sizeHint: cat.sizeHint,
        modelId: cat.defaultId,
        desc: cat.desc,
        selected: st.config.aigcModelTier === cat.tierValue,
        onSelect: () => selectL2(cat.tierValue),
      }, st, actions));
    });
    legBody.appendChild(legList);
    legacyFold.appendChild(legBody);
    sec.appendChild(legacyFold);

    if (isCDrivePath(st.config.cacheDir)) {
      const warnBar = el('div', 'ip-cwarn-bar');
      warnBar.appendChild(el('span', '', '⚠ 当前缓存目录位于 C 盘，建议切换非系统盘后再下载模型。'));
      const moveBtn = el('button', 'ip-btn ip-btn-xs', '改到推荐非 C 盘目录', { type: 'button' });
      moveBtn.addEventListener('click', () => {
        st.config.cacheDir = st.env.recommendedCacheDir || 'D:\\PaperPane_Cache';
        actions.saveConfig({ quiet: false });
        actions.renderSettings();
      });
      warnBar.appendChild(moveBtn);
      sec.appendChild(warnBar);
    }
    return sec;
  }

  function buildTermsFold(st, actions) {
    const det = el('details', 'ip-adv-fold');
    det.open = Boolean(st.advFolds && st.advFolds.terms);
    if (det.open) det.setAttribute('open', '');
    det.addEventListener('toggle', () => {
      if (st.advFolds) st.advFolds.terms = Boolean(det.open);
    });

    const sum = el('summary', '');
    const left = el('span', 'ip-adv-sum-left');
    left.appendChild(el('span', 'ip-adv-caret', '▸'));
    left.appendChild(document.createTextNode('术语白名单与 AI 套话词库'));
    sum.appendChild(left);
    const totalTerms = (st.config.ignoreTerms || []).length + (st.config.customCliches || []).length;
    if (totalTerms > 0) {
      sum.appendChild(el('span', 'ip-pill ip-pill-muted', `已设 ${totalTerms} 项`));
    }
    det.appendChild(sum);

    const body = el('div', 'ip-adv-body');
    const tblLbl = el('label', 'ip-check-lbl');
    const tblCb = el('input', '', null, { type: 'checkbox', checked: st.config.includeTables !== false });
    tblCb.addEventListener('change', () => {
      st.config.includeTables = tblCb.checked;
      actions.saveConfig({ quiet: true });
    });
    tblLbl.appendChild(tblCb);
    tblLbl.appendChild(document.createTextNode('纳入文本表格文字（自动跳过纯数字与公式）'));
    body.appendChild(tblLbl);
    body.appendChild(el('div', 'ip-hint', '触发口径：单源 ≥5% 段落触发（知网 5.3 口径），自动跳过短语与数学公式。'));

    const wlLbl = el('label', 'ip-field-lbl');
    wlLbl.appendChild(el('span', '', '专有名词忽略白名单（逗号或换行分隔，防长术语误报）'));
    const wlTa = el('textarea', 'ip-textarea', null, {
      placeholder: '例如：标准试验方法名称、特定材料或设备专有全称…',
    });
    wlTa.value = (st.config.ignoreTerms || []).join('\n');
    wlLbl.appendChild(wlTa);
    body.appendChild(wlLbl);

    const clLbl = el('label', 'ip-field-lbl');
    clLbl.appendChild(el('span', '', '自定义 AI 套话词库（逗号或换行分隔）'));
    const clTa = el('textarea', 'ip-textarea', null, {
      placeholder: '例如：综上所述, 值得注意的是, 极大地提升了, 不可忽视的是…',
    });
    clTa.value = (st.config.customCliches || []).join('\n');
    clLbl.appendChild(clTa);
    body.appendChild(clLbl);

    const saveBtn = el('button', 'ip-btn ip-btn-xs', '保存白名单与词库', { type: 'button' });
    saveBtn.addEventListener('click', () => {
      st.config.ignoreTerms = parseTermList(wlTa.value);
      st.config.customCliches = parseTermList(clTa.value);
      actions.saveConfig({ quiet: false });
      actions.refreshHighlightsAndReports();
      actions.renderSettings();
    });
    body.appendChild(saveBtn);
    det.appendChild(body);
    return det;
  }

  function buildSystemFold(st, actions) {
    const snap = resolveEnvSnapshot(st);
    const det = el('details', 'ip-adv-fold');
    det.open = Boolean(st.advFolds && st.advFolds.system);
    if (det.open) det.setAttribute('open', '');
    det.addEventListener('toggle', () => {
      if (st.advFolds) st.advFolds.system = Boolean(det.open);
    });

    const sum = el('summary', '');
    const left = el('span', 'ip-adv-sum-left');
    left.appendChild(el('span', 'ip-adv-caret', '▸'));
    left.appendChild(document.createTextNode('高级设置（缓存目录 · Python 环境 · 清理缓存）'));
    sum.appendChild(left);
    if (isCDrivePath(st.config.cacheDir)) {
      sum.appendChild(el('span', 'ip-pill ip-pill-mid', '⚠ C盘'));
    }
    det.appendChild(sum);

    const body = el('div', 'ip-adv-body');
    const cLbl = el('div', 'ip-field-lbl');
    cLbl.appendChild(el('span', '', '模型权重与缓存目录（推荐非 C 盘）'));
    const cRow = el('div', 'ip-row ip-row-nowrap');
    const inp = el('input', 'ip-input', null, {
      type: 'text',
      placeholder: st.env.recommendedCacheDir || 'D:\\PaperPane_Cache',
      value: st.config.cacheDir || '',
      spellcheck: 'false',
    });
    inp.addEventListener('input', () => { st.config.cacheDir = inp.value.trim(); });
    inp.addEventListener('blur', () => actions.saveConfig({ quiet: true }));
    const fillBtn = el('button', 'ip-btn ip-btn-xs', '填入推荐路径', {
      type: 'button',
      title: `一键填入推荐非 C 盘目录：${st.env.recommendedCacheDir}`,
    });
    fillBtn.addEventListener('click', () => {
      st.config.cacheDir = st.env.recommendedCacheDir || 'D:\\PaperPane_Cache';
      actions.saveConfig({ quiet: false });
      actions.renderSettings();
    });
    cRow.appendChild(inp);
    cRow.appendChild(fillBtn);
    cLbl.appendChild(cRow);
    body.appendChild(cLbl);

    const freeTxt = st.env.freeBytes > 0
      ? `目标磁盘剩余空间：${fmtBytes(st.env.freeBytes)}${st.env.cacheDrive ? `（${st.env.cacheDrive}）` : ''}`
      : '请设置非 C 盘目录存放模型权重、文献索引与段落缓存。';
    body.appendChild(el('div', 'ip-hint', freeTxt));

    const clrRow = el('div', 'ip-row');
    const clrParaBtn = el('button', 'ip-btn ip-btn-xs', '清空段落缓存', { type: 'button' });
    clrParaBtn.addEventListener('click', () => actions.clearCache('para_cache'));
    const clrIdxBtn = el('button', 'ip-btn ip-btn-xs', '清空索引缓存', { type: 'button' });
    clrIdxBtn.addEventListener('click', () => actions.clearCache('corpus'));
    clrRow.appendChild(clrParaBtn);
    clrRow.appendChild(clrIdxBtn);
    body.appendChild(clrRow);

    body.appendChild(el('div', 'ip-divider'));

    const pHead = el('div', 'ip-sec-head');
    pHead.appendChild(el('span', 'ip-field-lbl', 'Python 离线推理环境'));
    const refBtn = el('button', 'ip-btn ip-btn-xs', st.probingEnv ? '探测中…' : '刷新探测', {
      type: 'button',
      disabled: st.probingEnv,
    });
    refBtn.addEventListener('click', () => actions.probeEnv(true));
    pHead.appendChild(refBtn);
    body.appendChild(pHead);

    const sel = el('select', 'ip-select', null, { 'aria-label': '选择 Python 环境' });
    const autoOpt = el('option', '', '自动选择最佳环境（推荐）', { value: 'auto' });
    if (snap.curId === 'auto') autoOpt.selected = true;
    sel.appendChild(autoOpt);
    snap.cands.forEach((c) => {
      const text = `${c.label}${c.version ? ` (Python ${c.version})` : ''}${c.recommended ? ' [推荐]' : ''}`;
      const opt = el('option', '', text, { value: c.id });
      if (c.id === snap.curId) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', () => {
      st.config.pythonId = sel.value || 'auto';
      actions.saveConfig({ quiet: false });
      actions.renderSettings();
    });
    body.appendChild(sel);

    const lamps = el('div', 'ip-lamps');
    [
      { key: 'torch', label: 'PyTorch' },
      { key: 'cuda', label: 'CUDA' },
      { key: 'transformers', label: 'Transformers' },
      { key: 'pymupdf', label: 'PyMuPDF' },
    ].forEach((it) => {
      const ok = Boolean(snap.deps && snap.deps[it.key]);
      const lamp = el('span', `ip-lamp ${st.env.probed ? (ok ? 'is-ready' : 'is-missing') : ''}`);
      lamp.appendChild(el('span', 'ip-lamp-dot'));
      lamp.appendChild(document.createTextNode(it.label));
      lamps.appendChild(lamp);
    });
    body.appendChild(lamps);
    det.appendChild(body);
    return det;
  }

  function renderSettingsPane(pane, st, actions) {
    clearEl(pane);
    pane.appendChild(buildPlanOverviewCard(st, actions));
    pane.appendChild(buildPlagPlanCard(st, actions));
    pane.appendChild(buildAigcPlanCard(st, actions));
    pane.appendChild(buildTermsFold(st, actions));
    pane.appendChild(buildSystemFold(st, actions));
  }

  function create(opts) {
    const cfg = opts || {};
    const api = typeof cfg.api === 'function' ? cfg.api : null;
    const toast = typeof cfg.toast === 'function' ? cfg.toast : (() => {});
    const isCodexHost = typeof cfg.isCodexHost === 'function' ? cfg.isCodexHost : (() => false);
    const getSheetEl = typeof cfg.getSheetEl === 'function' ? cfg.getSheetEl : (() => document.getElementById('paperSheet'));
    const getFileContext = typeof cfg.getFileContext === 'function' ? cfg.getFileContext : (() => ({ filePath: '', docKind: 'md' }));
    const getBlocks = typeof cfg.getBlocks === 'function' ? cfg.getBlocks : (() => []);
    const jumpToAnchor = typeof cfg.jumpToAnchor === 'function' ? cfg.jumpToAnchor : (() => {});
    const onDispatchRewrite = typeof cfg.onDispatchRewrite === 'function' ? cfg.onDispatchRewrite : null;
    const onFindingsChange = typeof cfg.onFindingsChange === 'function' ? cfg.onFindingsChange : null;

    const savedPrefs = loadIntegrityUiPrefs();
    const st = {
      open: false,
      activeTab: 'plagiarism',
      highlightsVisible: savedPrefs.highlightsVisible,
      loadedOnce: false,
      probingEnv: false,
      indexingCorpus: false,
      importingReport: false,
      importBoxOpen: false,
      importReportPath: '',
      importPastedText: '',
      showLowAigc: false,
      hideAutoCited: savedPrefs.hideAutoCited,
      showMarkedCited: false,
      showDismissedHits: false,
      citedKeys: new Set(),
      dismissedKeys: new Set(),
      advFolds: { terms: false, system: false, legacyL2: null },
      activeFilePath: '',
      run: { status: 'idle', jobId: '', progress: 0, stageText: '', isError: false },
      env: {
        probed: false,
        selectedId: 'auto',
        effectivePythonId: '',
        recommendedId: '',
        candidates: [],
        gpu: { available: false, name: '', vramGb: 0, cudaVersion: '' },
        deps: { torch: false, cuda: false, transformers: false, pymupdf: false },
        recommendedCacheDir: 'D:\\PaperPane_Cache',
        freeBytes: 0,
        cacheDrive: '',
      },
      config: normalizeConfig({}),
      models: normalizeModels([]),
      corpus: { indexedDocCount: 0, indexedChunks: 0, stageText: '' },
      report: { plagiarism: null, aigc: null, importedReport: null, updatedAt: 0 },
    };

    const ui = buildDrawerShell(cfg.mountHost || document.body);
    let pollTimer = null;
    let pollInFlight = false;
    let jobLaunchInFlight = false;
    let statusSeq = 0;
    let lastSseAt = 0;
    let boundSheetEl = null;
    let plagLookupByAnchor = new Map();
    let aigcLookupByAnchor = new Map();

    const popover = createHoverPopover({
      onIgnoreTerm(term) {
        const clean = String(term || '').trim();
        if (!clean) return;
        if (!st.config.ignoreTerms.includes(clean)) {
          st.config.ignoreTerms = st.config.ignoreTerms.concat([clean]);
          actions.saveConfig({ quiet: true });
          actions.refreshHighlightsAndReports();
          toast(`已将「${trimSnippet(clean, 24)}」加入全篇术语白名单（全篇及后续体检将自动跳过）`);
        } else {
          toast(`「${trimSnippet(clean, 24)}」已在全篇术语白名单中`);
        }
      },
      onToggleDismissed(para, hit) { actions.toggleDismissedHit(para, hit); },
      onToggleCited(para, hit) { actions.toggleCitedHit(para, hit); },
      onRewritePlag(para, hit) { actions.dispatchPlagRewrite(para, hit); },
      onRewriteAigc(para) { actions.dispatchAigcRewrite(para, getCurrentAigcTierLabel()); },
    });

    function getCurrentAigcTierLabel() {
      const ag = st.report && st.report.aigc;
      if (ag && ag.tier === 'l2') return `L2 深度模型 + 文风融合（${formatAigcModelShortLabel(ag.modelName || st.config.aigcModelTier)}）`;
      if (st.config.aigcModelTier && st.config.aigcModelTier !== 'none') return `L2 深度模型（${formatAigcModelShortLabel(st.config.aigcModelTier)}）`;
      return '仅 L0 文风指纹（未启用 L2 深度模型）';
    }

    function syncTriggerBtn() {
      const btn = cfg.triggerBtn;
      if (!btn) return;
      btn.setAttribute('aria-expanded', st.open ? 'true' : 'false');
      btn.classList.toggle('ip-trigger-active', st.open);
      btn.classList.toggle('is-running', st.run.status === 'running');
    }

    function syncRunControls() {
      const running = st.run.status === 'running';
      ui.btnRun.textContent = running ? '⏹ 停止' : '开始体检';
      ui.btnRun.classList.toggle('is-running', running);
      ui.chkPlag.disabled = running;
      ui.chkAigc.disabled = running;
      const showProg = running || Boolean(st.run.stageText);
      ui.progWrap.classList.toggle('hidden', !showProg);
      ui.stageText.textContent = st.run.stageText || '';
      ui.stageText.classList.toggle('is-error', Boolean(st.run.isError));
      const pct = Number(st.run.progress) || 0;
      if (running && pct <= 0) {
        ui.progFill.style.width = '';
        ui.progFill.classList.add('is-indeterminate');
      } else {
        ui.progFill.classList.remove('is-indeterminate');
        ui.progFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      }
      syncTriggerBtn();
    }

    function getCitedViewOpts(blocksArg) {
      return {
        hideAutoCited: st.hideAutoCited,
        showMarkedCited: st.showMarkedCited,
        showDismissedHits: st.showDismissedHits,
        citedKeys: st.citedKeys,
        dismissedKeys: st.dismissedKeys,
        blocks: Array.isArray(blocksArg) ? blocksArg : (getBlocks({ flush: false }) || []),
      };
    }

    function syncTabBadges(blocksArg) {
      const blocks = Array.isArray(blocksArg) ? blocksArg : (getBlocks({ flush: false }) || []);
      const plagView = buildEffectivePlagiarismView(st.report, st.config.ignoreTerms, getCitedViewOpts(blocks));
      const plagN = plagView.summary.flaggedParagraphs;
      ui.tabs.plagiarism.badge.textContent = String(plagN);
      ui.tabs.plagiarism.badge.classList.toggle('hidden', plagN <= 0);

      const effAigc = getEffectiveAigcParagraphs(st.report && st.report.aigc, blocks);
      const aigcN = effAigc.filter((x) => !x.skipped && (x.level === 'high' || x.level === 'mid')).length;
      ui.tabs.aigc.badge.textContent = String(aigcN);
      ui.tabs.aigc.badge.classList.toggle('hidden', aigcN <= 0);
    }

    function switchTab(tabId) {
      const valid = tabId === 'aigc' || tabId === 'settings' ? tabId : 'plagiarism';
      st.activeTab = valid;
      ['plagiarism', 'aigc', 'settings'].forEach((k) => {
        const active = k === valid;
        ui.tabs[k].btn.classList.toggle('is-active', active);
        ui.tabs[k].btn.setAttribute('aria-selected', active ? 'true' : 'false');
        ui.panes[k].classList.toggle('hidden', !active);
      });
      if (valid === 'plagiarism') renderPlagiarismPane(ui.panes.plagiarism, st, actions);
      else if (valid === 'aigc') renderAigcPane(ui.panes.aigc, st, actions);
      else renderSettingsPane(ui.panes.settings, st, actions);
    }

    function onSheetMouseOver(e) {
      if (!st.highlightsVisible) return;
      const target = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!target) return;
      const mark = target.closest('mark.pp-plag-hit');
      if (mark) {
        const anc = mark.getAttribute('data-plag-anchor') || '';
        const hid = mark.getAttribute('data-plag-hit-id') || '';
        const para = plagLookupByAnchor.get(anc);
        const hit = para && para.hits.find((h) => h.id === hid);
        if (para && hit) popover.showPlagiarism(para, hit, mark.getBoundingClientRect());
        return;
      }
      const pill = target.closest('.pp-aigc-pill');
      if (pill) {
        const anc = pill.getAttribute('data-aigc-anchor') || '';
        const para = aigcLookupByAnchor.get(anc);
        if (para) popover.showAigc(para, pill.getBoundingClientRect());
        return;
      }
      const blkEl = target.closest('.paper-block[data-aigc-level]');
      if (blkEl && !blkEl.classList.contains('editing')) {
        const shEl = getSheetEl();
        if (shEl && shEl.classList.contains('pp-hide-aigc')) return;
        const anc = blkEl.getAttribute('data-pp-integrity-anchor') || blkEl.dataset.anchor || `idx:${blkEl.dataset.idx}`;
        const para = aigcLookupByAnchor.get(anc);
        if (para) {
          if (shEl && shEl.classList.contains('pp-aigc-high-only') && para.level !== 'high') return;
          ensureAigcPill(blkEl, para.level, anc);
          const rect = blkEl.getBoundingClientRect();
          if (e.clientX >= rect.left - 18 && e.clientX <= rect.left + 12) {
            popover.showAigc(para, { left: rect.left, right: rect.left + 12, top: rect.top, bottom: rect.top + 24 });
          }
        }
      }
    }

    function onSheetMouseOut(e) {
      const rel = e.relatedTarget;
      if (rel && popover.el.contains(rel)) return;
      const target = e.target && e.target.nodeType === 1 ? e.target : null;
      if (target && (target.closest('mark.pp-plag-hit') || target.closest('.pp-aigc-pill') || target.closest('.paper-block[data-aigc-level]'))) {
        popover.scheduleHide(180);
      }
    }

    function onSheetPillClick(e) {
      const target = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!target) return;
      const pill = target.closest ? target.closest('.pp-aigc-pill') : null;
      if (pill) {
        e.stopPropagation();
        if (e.type === 'click') {
          const anc = pill.getAttribute('data-aigc-anchor') || '';
          const para = aigcLookupByAnchor.get(anc);
          if (para) popover.showAigc(para, pill.getBoundingClientRect());
        }
        return;
      }
      if (e.type === 'click' && st.highlightsVisible) {
        const mark = target.closest ? target.closest('mark.pp-plag-hit') : null;
        if (mark) {
          const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
          if (sel && !sel.isCollapsed && String(sel.toString() || '').trim()) return;
          const anc = mark.getAttribute('data-plag-anchor') || '';
          const hid = mark.getAttribute('data-plag-hit-id') || '';
          const para = plagLookupByAnchor.get(anc);
          const hit = para && para.hits.find((h) => h.id === hid);
          if (para && hit) popover.showPlagiarism(para, hit, mark.getBoundingClientRect());
        }
      }
    }

    function bindSheet(sheetEl) {
      if (boundSheetEl === sheetEl) return;
      if (boundSheetEl) {
        boundSheetEl.removeEventListener('mouseover', onSheetMouseOver);
        boundSheetEl.removeEventListener('mouseout', onSheetMouseOut);
        boundSheetEl.removeEventListener('click', onSheetPillClick, true);
        boundSheetEl.removeEventListener('mousedown', onSheetPillClick, true);
        boundSheetEl.removeEventListener('dblclick', onSheetPillClick, true);
      }
      boundSheetEl = sheetEl || null;
      if (boundSheetEl) {
        boundSheetEl.addEventListener('mouseover', onSheetMouseOver);
        boundSheetEl.addEventListener('mouseout', onSheetMouseOut);
        boundSheetEl.addEventListener('click', onSheetPillClick, true);
        boundSheetEl.addEventListener('mousedown', onSheetPillClick, true);
        boundSheetEl.addEventListener('dblclick', onSheetPillClick, true);
      }
    }

    function notifyRailFindings(blocksArg) {
      if (!onFindingsChange) return;
      try {
        if (!st.highlightsVisible) {
          onFindingsChange({ visible: false, plagItems: [], aigcItems: [] });
          return;
        }
        const blocks = Array.isArray(blocksArg) ? blocksArg : (getBlocks({ flush: false }) || []);
        const plagView = buildEffectivePlagiarismView(st.report, st.config.ignoreTerms, getCitedViewOpts(blocks));
        const plagItems = plagView.paragraphs.map((p) => ({
          key: p.anchor || (`idx:${p.blockIdx}`),
          anchor: p.anchor,
          blockIdx: p.blockIdx,
          bodyIndex: p.bodyIndex,
          ratio: p.ratio,
          hasOfficialReport: Boolean(p.hasOfficialReport),
          topSource: p.topSource || (p.hits[0] && p.hits[0].sourceName) || '',
          snippet: p.snippet || p.raw || '',
          hitCount: p.hits.length,
          topHit: p.hits[0] || null,
          para: p,
        }));
        const tierLabel = getCurrentAigcTierLabel();
        const rawAigc = getEffectiveAigcParagraphs(st.report && st.report.aigc, blocks);
        const aigcItems = rawAigc
          .filter((p) => !p.skipped && (p.level === 'high' || p.level === 'mid'))
          .map((p) => ({
            key: p.anchor || (`idx:${p.blockIdx}`),
            anchor: p.anchor,
            blockIdx: p.blockIdx,
            bodyIndex: p.bodyIndex,
            level: p.level,
            score: p.score,
            cliches: p.cliches || [],
            reasons: p.reasons || [],
            snippet: p.snippet || p.raw || '',
            para: p,
            tierLabel,
          }));
        onFindingsChange({ visible: true, plagItems, aigcItems });
      } catch {}
    }

    function syncEditingBlockHint(sheetElArg, blocksArg) {
      const sheetEl = sheetElArg || getSheetEl();
      if (!sheetEl) return;
      sheetEl.querySelectorAll('.ip-edit-hint').forEach((n) => n.remove());
      const editBlk = sheetEl.querySelector('.paper-block.editing');
      if (!editBlk) return;
      popover.hideNow();
      if (!st.highlightsVisible) return;
      const edBox = editBlk.querySelector('.block-editor-box');
      if (!edBox) return;

      const blocks = Array.isArray(blocksArg) ? blocksArg : (getBlocks({ flush: false }) || []);
      const anc = editBlk.dataset.anchor || '';
      const idx = Number(editBlk.dataset.idx);
      const blkObj = Number.isInteger(idx) && blocks[idx] ? blocks[idx] : null;
      const bIdx = validBodyIndex(blkObj ? blkObj.bodyIndex : editBlk.dataset.bodyIndex);

      const hidePlag = sheetEl.classList.contains('pp-hide-plag');
      const hideAigc = sheetEl.classList.contains('pp-hide-aigc');
      const aigcHighOnly = sheetEl.classList.contains('pp-aigc-high-only');

      let plagPara = null;
      if (!hidePlag) {
        const plagView = buildEffectivePlagiarismView(st.report, st.config.ignoreTerms, getCitedViewOpts(blocks));
        plagPara = plagView.paragraphs.find((p) => (
          (anc && p.anchor === anc)
          || (bIdx !== null && validBodyIndex(p.bodyIndex) === bIdx)
          || (Number.isInteger(idx) && idx >= 0 && p.blockIdx === idx)
        )) || null;
      }
      let aigcPara = null;
      if (!hideAigc && st.report && st.report.aigc) {
        const effAigcList = getEffectiveAigcParagraphs(st.report.aigc, blocks);
        aigcPara = effAigcList.find((p) => (
          !p.skipped
          && (p.level === 'high' || (!aigcHighOnly && p.level === 'mid'))
          && ((anc && p.anchor === anc)
            || (bIdx !== null && validBodyIndex(p.bodyIndex) === bIdx)
            || (Number.isInteger(idx) && idx >= 0 && p.blockIdx === idx))
        )) || null;
      }
      if ((!plagPara || !plagPara.hits.length) && !aigcPara) return;

      const hint = el('div', 'ip-edit-hint', null, { 'data-visual-only': '1', contenteditable: 'false' });
      const stopEv = (e) => e.stopPropagation();
      hint.addEventListener('mousedown', stopEv);
      hint.addEventListener('click', stopEv);
      hint.addEventListener('dblclick', stopEv);

      const head = el('div', 'ip-eh-head');
      const titleParts = [];
      if (plagPara && plagPara.hits.length) titleParts.push(`查重 ${plagPara.hits.length} 处`);
      if (aigcPara) titleParts.push(aigcPara.level === 'high' ? `AI高危 ${fmtPct(aigcPara.score)}` : `AI中危 ${fmtPct(aigcPara.score)}`);
      head.appendChild(el('span', 'ip-eh-title', `体检改写参考（${titleParts.join(' · ')}，不写入原文）`));
      const body = el('div', 'ip-eh-body');
      const togBtn = el('button', 'ip-eh-toggle', '收起', { type: 'button' });
      togBtn.addEventListener('click', () => {
        const collapsed = body.classList.toggle('hidden');
        togBtn.textContent = collapsed ? '展开参考' : '收起';
      });
      head.appendChild(togBtn);
      hint.appendChild(head);

      if (plagPara && plagPara.hits.length) {
        plagPara.hits.slice(0, 3).forEach((h) => {
          const item = el('div', 'ip-eh-item is-plag');
          const meta = PLAG_TYPE_META[h.type] || PLAG_TYPE_META.exact;
          const row1 = el('div', 'ip-eh-row');
          const left = el('div', 'ip-item-badges');
          left.appendChild(el('span', `ip-pill ip-pill-${meta.cls}`, meta.label));
          if (h.score > 0) left.appendChild(el('span', 'ip-pill ip-pill-muted', fmtPct(h.score)));
          if (h.hasCitation || h.isAutoCited) left.appendChild(el('span', 'ip-pill ip-pill-low', '含引用'));
          if (h.sourceName) left.appendChild(el('span', 'ip-eh-src', `来源：${h.sourceName}`));
          row1.appendChild(left);
          const btns = el('div', 'ip-row');
          if (h.type !== 'report') {
            const dBtn = el('button', 'ip-btn ip-btn-xs', h.isDismissed ? '撤销忽略' : '忽略本处', { type: 'button' });
            dBtn.addEventListener('click', () => actions.toggleDismissedHit(plagPara, h));
            btns.appendChild(dBtn);
            const cBtn = el('button', 'ip-btn ip-btn-xs', h.isMarkedCited ? '撤销引用' : '✓ 已挂引用', { type: 'button' });
            cBtn.addEventListener('click', () => actions.toggleCitedHit(plagPara, h));
            btns.appendChild(cBtn);
          }
          const rBtn = el('button', 'ip-dispatch-btn', '⚡ 降重', { type: 'button' });
          rBtn.addEventListener('click', () => actions.dispatchPlagRewrite(plagPara, h));
          btns.appendChild(rBtn);
          row1.appendChild(btns);
          item.appendChild(row1);
          if (h.matchedText) item.appendChild(el('div', 'ip-eh-quote', `当前命中：「${trimSnippet(h.matchedText, 120)}」`));
          if (h.sourceSentence) item.appendChild(el('div', 'ip-eh-quote is-ref', `来源原句：「${trimSnippet(h.sourceSentence, 140)}」`));
          body.appendChild(item);
        });
      }

      if (aigcPara) {
        const aiItem = el('div', 'ip-eh-item is-aigc');
        const row1 = el('div', 'ip-eh-row');
        const left = el('div', 'ip-item-badges');
        left.appendChild(el('span', `ip-pill ${aigcPara.level === 'high' ? 'ip-pill-high' : 'ip-pill-mid'}`, aigcPara.level === 'high' ? 'AI高危' : 'AI中危'));
        left.appendChild(buildAigcMetricChips(aigcPara));
        row1.appendChild(left);
        const aiBtn = el('button', 'ip-dispatch-btn', '⚡ 降AI', { type: 'button' });
        aiBtn.addEventListener('click', () => actions.dispatchAigcRewrite(aigcPara, getCurrentAigcTierLabel()));
        row1.appendChild(aiBtn);
        aiItem.appendChild(row1);
        if (Array.isArray(aigcPara.cliches) && aigcPara.cliches.length) {
          aiItem.appendChild(el('div', 'ip-eh-quote', `命中套话：${aigcPara.cliches.slice(0, 6).join('、')}`));
        }
        body.appendChild(aiItem);
      }

      popover.hideNow();
      hint.appendChild(body);
      edBox.appendChild(hint);
    }

    let refreshingDrawerFromDecorate = false;

    function applyPaperDecorations(sheetElArg, blocksArg) {
      const sheetEl = sheetElArg || getSheetEl();
      const blocks = Array.isArray(blocksArg) ? blocksArg : (getBlocks({ flush: false }) || []);
      if (!sheetEl) {
        syncTabBadges(blocks);
        notifyRailFindings(blocks);
        return;
      }
      bindSheet(sheetEl);
      clearPaperDecorations(sheetEl);
      plagLookupByAnchor.clear();
      aigcLookupByAnchor.clear();
      if (!st.highlightsVisible) {
        syncTabBadges(blocks);
        notifyRailFindings(blocks);
        return;
      }

      const plagView = buildEffectivePlagiarismView(st.report, st.config.ignoreTerms, getCitedViewOpts(blocks));
      const plagByAnchor = new Map();
      const plagByIdx = new Map();
      const plagByBody = new Map();
      plagView.paragraphs.forEach((p) => {
        if (p.anchor) plagByAnchor.set(p.anchor, p);
        if (p.blockIdx >= 0) plagByIdx.set(p.blockIdx, p);
        const pb = validBodyIndex(p.bodyIndex);
        if (pb !== null) plagByBody.set(pb, p);
      });

      const aigcList = getEffectiveAigcParagraphs(st.report && st.report.aigc, blocks);
      const aigcByAnchor = new Map();
      const aigcByIdx = new Map();
      const aigcByBody = new Map();
      aigcList.forEach((p) => {
        if (p.skipped || (p.level !== 'high' && p.level !== 'mid')) return;
        if (p.anchor) aigcByAnchor.set(p.anchor, p);
        if (p.blockIdx >= 0) aigcByIdx.set(p.blockIdx, p);
        const ab = validBodyIndex(p.bodyIndex);
        if (ab !== null) aigcByBody.set(ab, p);
      });

      const nodes = sheetEl.querySelectorAll('.paper-block');
      for (let i = 0; i < nodes.length; i++) {
        const blkEl = nodes[i];
        if (blkEl.classList.contains('editing') || blkEl.closest('.block-editor-box') || blkEl.querySelector('.block-editor-box')) continue;
        const anc = blkEl.dataset.anchor || '';
        const idx = Number(blkEl.dataset.idx);
        const blkObj = Number.isInteger(idx) && blocks[idx] ? blocks[idx] : null;
        const bIdx = validBodyIndex(blkObj && blkObj.bodyIndex);
        const key = anc || `idx:${idx}`;

        const plagPara = (anc && plagByAnchor.get(anc))
          || (bIdx !== null && plagByBody.get(bIdx))
          || (Number.isInteger(idx) && idx >= 0 && plagByIdx.get(idx))
          || null;
        if (plagPara && plagPara.hits.length) {
          plagLookupByAnchor.set(key, plagPara);
          applyPlagHitsToBlock(blkEl, plagPara, key);
        }

        const aigcPara = (anc && aigcByAnchor.get(anc))
          || (bIdx !== null && aigcByBody.get(bIdx))
          || (Number.isInteger(idx) && idx >= 0 && aigcByIdx.get(idx))
          || null;
        if (aigcPara) {
          aigcLookupByAnchor.set(key, aigcPara);
          blkEl.setAttribute('data-aigc-level', aigcPara.level);
          blkEl.setAttribute('data-pp-integrity-anchor', key);
          ensureAigcPill(blkEl, aigcPara.level, key);
        }
      }
      syncEditingBlockHint(sheetEl, blocks);
      syncTabBadges(blocks);
      notifyRailFindings(blocks);
      if (st.open && !refreshingDrawerFromDecorate && (st.activeTab === 'plagiarism' || st.activeTab === 'aigc')) {
        refreshingDrawerFromDecorate = true;
        try {
          if (st.activeTab === 'plagiarism') renderPlagiarismPane(ui.panes.plagiarism, st, actions);
          else renderAigcPane(ui.panes.aigc, st, actions);
        } finally {
          refreshingDrawerFromDecorate = false;
        }
      }
    }

    const processedJobIds = new Set();

    function getActiveFilePath() {
      const fc = getFileContext() || {};
      return String(st.activeFilePath || fc.filePath || fc.path || '').trim();
    }

    async function loadModels() {
      if (!api) return;
      try {
        const r = await api('/api/integrity/models');
        if (!r) return;
        st.models = normalizeModels(r);
        if (r.diskSpace) applyDiskSpace(r.diskSpace);
        if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
      } catch {}
    }

    function hasDownloadingModel() {
      return Object.keys(st.models).some((k) => st.models[k] && st.models[k].downloading);
    }

    function serializeBlocksForBackend(opt) {
      const flush = Boolean(opt && opt.flush);
      return (getBlocks({ flush }) || []).map((b, idx) => ({
        idx,
        id: (b && (b.anchor || b.id)) ? String(b.anchor || b.id) : `b${idx}`,
        anchor: b && b.anchor ? b.anchor : '',
        bodyIndex: validBodyIndex(b && b.bodyIndex),
        type: b && b.type ? b.type : 'paragraph',
        raw: b && b.raw ? b.raw : '',
        ...(b && Array.isArray(b.rows) ? { rows: b.rows } : {}),
      }));
    }

    function applyDiskSpace(ds) {
      if (!ds || typeof ds !== 'object') return;
      const mb = Number(ds.freeMb);
      if (Number.isFinite(mb) && mb >= 0) st.env.freeBytes = mb * 1024 * 1024;
      if (ds.probeDir) st.env.cacheDrive = String(ds.probeDir);
    }

    function applyStatusPayload(data, opt) {
      if (!data || typeof data !== 'object') return;
      const isInitial = Boolean(opt && opt.isInitial);
      const activeFp = getActiveFilePath();
      const blocksNow = getBlocks({ flush: false }) || [];
      if (data.env) st.env = normalizeEnv(data.env);
      if (data.config) st.config = normalizeConfig(data.config, st.config);
      if (data.models) st.models = normalizeModels(data.models);
      if (data.diskSpace) applyDiskSpace(data.diskSpace);
      if (data.corpus && typeof data.corpus === 'object') {
        st.corpus.indexedDocCount = Number(data.corpus.indexedDocCount ?? data.corpus.docCount ?? st.corpus.indexedDocCount) || 0;
        st.corpus.indexedChunks = Number(data.corpus.indexedChunks ?? data.corpus.chunkCount ?? st.corpus.indexedChunks) || 0;
        if (data.corpus.stageText !== undefined) st.corpus.stageText = String(data.corpus.stageText || '');
        if (typeof data.corpus.indexing === 'boolean') st.indexingCorpus = data.corpus.indexing;
      }

      const activeJob = data.activeJob && typeof data.activeJob === 'object' ? data.activeJob : null;
      if (activeJob) {
        const jType = String(activeJob.type || '').toLowerCase();
        const prog = Number(activeJob.progress) || 0;
        const msg = String(activeJob.message || activeJob.stage || '');
        if (jType === 'download_model') {
          const cat = matchCatalogItem(activeJob.meta && activeJob.meta.modelId);
          if (cat && st.models[cat.key]) {
            st.models[cat.key].downloading = true;
            st.models[cat.key].progress = Math.max(0, Math.min(100, prog));
            st.models[cat.key].stageText = msg;
          }
        } else if (jType === 'index_corpus') {
          st.indexingCorpus = true;
          st.corpus.stageText = msg || '正在建立本地文献索引…';
        } else if (isMatchingDocPath(extractPayloadDocPath(activeJob), activeFp)) {
          st.run.status = 'running';
          st.run.jobId = String(activeJob.jobId || st.run.jobId || '');
          st.run.progress = Math.max(0, Math.min(100, prog));
          st.run.stageText = msg || '正在运行本地离线体检…';
          st.run.isError = false;
        }
      } else if (data.busy === false) {
        if (st.indexingCorpus) {
          st.indexingCorpus = false;
          st.corpus.stageText = '';
        }
        Object.keys(st.models).forEach((k) => {
          if (st.models[k] && st.models[k].downloading) st.models[k].downloading = false;
        });
        if (st.run.status === 'running') {
          if (data.lastError && data.lastError.type === 'scan') {
            st.run.status = 'error';
            st.run.isError = true;
            st.run.stageText = String(data.lastError.error || '体检发生错误');
          } else if (data.lastResult && data.lastResult.status === 'cancelled') {
            st.run.status = 'stopped';
            st.run.isError = false;
            st.run.stageText = '体检已停止';
          } else {
            st.run.status = 'done';
            st.run.progress = 100;
            st.run.isError = false;
            st.run.stageText = '体检完成';
          }
        }
      }

      if (data.lastError && typeof data.lastError === 'object') {
        const le = data.lastError;
        const leId = le.jobId ? `err:${le.jobId}` : '';
        if (!leId || !processedJobIds.has(leId)) {
          if (leId) processedJobIds.add(leId);
          const errText = String(le.error || '后台任务执行失败');
          if (le.type === 'download_model') {
            const cat = matchCatalogItem((le.detail && (le.detail.modelId || (le.detail.meta && le.detail.meta.modelId))) || le.modelId);
            if (cat && st.models[cat.key]) {
              st.models[cat.key].downloading = false;
              st.models[cat.key].error = errText;
            }
            if (!isInitial) toast(`模型下载失败：${errText}`, true);
          } else if (le.type === 'index_corpus') {
            st.indexingCorpus = false;
            st.corpus.stageText = errText;
            if (!isInitial) toast(`建立索引失败：${errText}`, true);
          }
        }
      }

      let reportUpdated = false;
      if (data.savedScan && typeof data.savedScan === 'object' && data.savedScan.result
        && isMatchingDocPath(extractPayloadDocPath(data.savedScan), activeFp)) {
        st.report = normalizeReport(data.savedScan.result, st.report, blocksNow);
        reportUpdated = true;
      }
      if (data.savedImported && typeof data.savedImported === 'object' && data.savedImported.result
        && isMatchingDocPath(extractPayloadDocPath(data.savedImported), activeFp)) {
        st.report.importedReport = normalizeImportedReport(data.savedImported.result, blocksNow);
        reportUpdated = true;
      }
      if (data.lastPartial && typeof data.lastPartial === 'object'
        && (data.lastPartial.paragraphs || data.lastPartial.plagiarism || data.lastPartial.aigc)
        && isMatchingDocPath(extractPayloadDocPath(data.lastPartial), activeFp)) {
        st.report = normalizeReport(data.lastPartial, st.report, blocksNow);
        reportUpdated = true;
      }
      if (data.lastResult && typeof data.lastResult === 'object') {
        const lr = data.lastResult;
        const lrId = lr.jobId ? `res:${lr.jobId}` : '';
        const isFreshJob = Boolean(lrId && !processedJobIds.has(lrId));
        if (lr.type === 'download_model' && isFreshJob) {
          processedJobIds.add(lrId);
          const mid = (lr.result && (lr.result.modelId || lr.result.id)) || (lr.meta && lr.meta.modelId);
          const cat = matchCatalogItem(mid);
          if (cat && st.models[cat.key]) {
            st.models[cat.key].downloading = false;
            if (lr.status !== 'cancelled') {
              st.models[cat.key].installed = true;
              st.models[cat.key].progress = 100;
              st.models[cat.key].error = '';
            }
          }
          if (lr.result && lr.result.models) st.models = normalizeModels(lr.result);
          else loadModels();
          if (!isInitial && lr.status !== 'cancelled') {
            toast(`模型 ${(cat && cat.defaultId) || mid || ''} 下载完成（后续推理 100% 离线）`);
          }
        } else if (lr.result) {
          if (lr.type === 'scan' && isMatchingDocPath(extractPayloadDocPath(lr), activeFp)) {
            st.report = normalizeReport(lr.result, st.report, blocksNow);
            reportUpdated = true;
          } else if (lr.type === 'import_report' && isMatchingDocPath(extractPayloadDocPath(lr), activeFp)) {
            st.report.importedReport = normalizeImportedReport(lr.result, blocksNow);
            reportUpdated = true;
          } else if (lr.type === 'index_corpus' && lr.result.stats) {
            st.corpus.indexedDocCount = Number(lr.result.stats.totalFiles ?? st.corpus.indexedDocCount) || 0;
            st.corpus.indexedChunks = Number(lr.result.stats.totalSentences ?? st.corpus.indexedChunks) || 0;
            if (isFreshJob) {
              processedJobIds.add(lrId);
              if (!isInitial) toast(`本地比对库索引完成（共 ${st.corpus.indexedDocCount} 篇）`);
            }
          }
        }
      }
      if (reportUpdated) applyPaperDecorations();

      const payloadDocOk = isMatchingDocPath(extractPayloadDocPath(data), activeFp);
      if (data.status !== undefined && !activeJob && payloadDocOk) {
        const s = String(data.status || 'idle').toLowerCase();
        st.run.status = (s === 'running' || s === 'done' || s === 'completed' || s === 'error' || s === 'failed' || s === 'stopped' || s === 'cancelled')
          ? (s === 'completed' ? 'done' : (s === 'failed' ? 'error' : s))
          : 'idle';
        if (data.jobId) st.run.jobId = String(data.jobId);
        const progRaw = Number(data.progress ?? (data.total > 0 ? (Number(data.current ?? data.done ?? 0) / Number(data.total)) * 100 : st.run.progress));
        if (Number.isFinite(progRaw)) {
          st.run.progress = progRaw <= 1 && progRaw > 0 ? progRaw * 100 : progRaw;
        }
        if (data.detail || data.stageText || data.message || data.stage) {
          st.run.stageText = String(data.detail || data.stageText || data.message || data.stage);
        }
        if (st.run.status === 'done') {
          st.run.progress = 100;
          st.run.isError = false;
          st.run.stageText = '';
        } else if (st.run.status === 'stopped' || st.run.status === 'cancelled' || st.run.status === 'idle') {
          st.run.isError = false;
          st.run.stageText = '';
        } else if (st.run.status === 'error') {
          st.run.isError = true;
          st.run.stageText = String(data.error || st.run.stageText || '体检发生错误');
        } else {
          st.run.isError = false;
        }
      }

      if (payloadDocOk && (data.report || data.result || data.paragraphs || data.plagiarism || data.aigc)) {
        st.report = normalizeReport(data, st.report, blocksNow);
        applyPaperDecorations();
      }

      syncRunControls();
      syncTabBadges();
      if (st.activeTab === 'plagiarism') renderPlagiarismPane(ui.panes.plagiarism, st, actions);
      else if (st.activeTab === 'aigc') renderAigcPane(ui.panes.aigc, st, actions);
      else renderSettingsPane(ui.panes.settings, st, actions);
      syncPolling();
    }

    function ensureApi() {
      if (api) return true;
      toast('后端接口尚未连接', true);
      return false;
    }

    const actions = {
      switchTab,
      getLiveBlocks: () => (getBlocks({ flush: false }) || []),
      renderPlagiarism() { renderPlagiarismPane(ui.panes.plagiarism, st, actions); },
      renderAigc() { renderAigcPane(ui.panes.aigc, st, actions); },
      renderSettings() { renderSettingsPane(ui.panes.settings, st, actions); },
      refreshHighlightsAndReports() {
        syncTabBadges();
        applyPaperDecorations();
        if (st.activeTab === 'plagiarism') renderPlagiarismPane(ui.panes.plagiarism, st, actions);
        else if (st.activeTab === 'aigc') renderAigcPane(ui.panes.aigc, st, actions);
      },
      jumpToParagraph(para) {
        if (!para) return;
        const idx = Number.isInteger(para.blockIdx) && para.blockIdx >= 0 ? para.blockIdx : -1;
        jumpToAnchor(para.anchor || '', idx);
      },
      async dispatchPlagRewrite(para, hit) {
        const fileCtx = getFileContext() || {};
        const payload = buildPlagiarismRewritePrompt({ fileCtx, para, hit, blocks: getBlocks({ flush: false }) || [] });
        if (!onDispatchRewrite) { toast('未配置主对话派发通道', true); return; }
        try {
          await onDispatchRewrite(payload.prompt, payload.meta);
        } catch (err) {
          toast(`派发降重失败：${err && err.message ? err.message : err}`, true);
        }
      },
      async dispatchAigcRewrite(para, tierLabel) {
        const fileCtx = getFileContext() || {};
        const payload = buildAigcRewritePrompt({ fileCtx, para, aigcTierLabel: tierLabel, blocks: getBlocks({ flush: false }) || [] });
        if (!onDispatchRewrite) { toast('未配置主对话派发通道', true); return; }
        try {
          await onDispatchRewrite(payload.prompt, payload.meta);
        } catch (err) {
          toast(`派发降AI失败：${err && err.message ? err.message : err}`, true);
        }
      },
      async probeEnv(notify) {
        if (!ensureApi()) return;
        st.probingEnv = true;
        if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
        try {
          const res = await api(`/api/integrity/env${notify ? '?refresh=1' : ''}`);
          st.env = normalizeEnv(res);
          if (!st.config.cacheDir && st.env.recommendedCacheDir && !isCDrivePath(st.env.recommendedCacheDir)) {
            st.config.cacheDir = st.env.recommendedCacheDir;
          }
          if (notify) toast('已刷新本地 Python 与 GPU 环境状态');
        } catch (err) {
          if (notify) toast(`环境探测失败：${err && err.message ? err.message : err}`, true);
        } finally {
          st.probingEnv = false;
          if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
        }
      },
      async saveConfig(opt) {
        if (!api) return;
        const quiet = Boolean(opt && opt.quiet);
        try {
          const res = await api('/api/integrity/config', { method: 'POST', body: buildConfigPatch(st.config) });
          if (res && res.config) st.config = normalizeConfig(res, st.config);
          if (!quiet) toast('离线体检设置已保存');
        } catch (err) {
          if (!quiet) toast(`保存设置失败：${err && err.message ? err.message : err}`, true);
        }
      },
      async rebuildIndex() {
        if (!ensureApi()) return;
        const enabledDirs = (st.config.corpusDirs || []).filter((d) => d.enabled !== false && d.path).map((d) => d.path);
        if (!enabledDirs.length) { toast('请先至少勾选一个本地文献/章节目录', true); return; }
        st.indexingCorpus = true;
        statusSeq += 1;
        jobLaunchInFlight = true;
        st.corpus.stageText = '正在扫描并建立本地文献离线索引…';
        renderSettingsPane(ui.panes.settings, st, actions);
        try {
          const l1Val = st.config.l1Model || 'none';
          const res = await api('/api/integrity/corpus/index', {
            method: 'POST',
            body: {
              cacheRootDir: st.config.cacheDir,
              corpusDirs: enabledDirs,
              modelId: l1Val,
              plagL1Model: l1Val,
            },
          });
          jobLaunchInFlight = false;
          if (res && res.status === 'running') {
            st.indexingCorpus = true;
            toast('已启动后台建立本地文献索引…');
            syncPolling();
          } else {
            st.indexingCorpus = false;
            st.corpus.stageText = '';
            if (res && res.stats) {
              st.corpus.indexedDocCount = Number(res.stats.totalFiles ?? 0) || 0;
              st.corpus.indexedChunks = Number(res.stats.totalSentences ?? 0) || 0;
            }
            toast(`本地比对库索引已就绪（${st.corpus.indexedDocCount} 篇文献）`);
          }
        } catch (err) {
          jobLaunchInFlight = false;
          st.indexingCorpus = false;
          st.corpus.stageText = '';
          toast(`建立索引失败：${err && err.message ? err.message : err}`, true);
        } finally {
          if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
          else if (st.activeTab === 'plagiarism') renderPlagiarismPane(ui.panes.plagiarism, st, actions);
        }
      },
      async clearCache(scope) {
        if (!ensureApi()) return;
        const wireScope = scope === 'paragraphs' ? 'para_cache' : (scope === 'index' ? 'corpus' : scope);
        try {
          await api('/api/integrity/cache/clear', { method: 'POST', body: { scope: wireScope, cacheRootDir: st.config.cacheDir } });
          if (wireScope === 'corpus' || wireScope === 'all') { st.corpus.indexedDocCount = 0; st.corpus.indexedChunks = 0; }
          toast(wireScope === 'corpus' ? '已清空本地比对库索引缓存' : '已清空段落推理缓存');
          actions.refreshHighlightsAndReports();
          if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
        } catch (err) {
          toast(`清空缓存失败：${err && err.message ? err.message : err}`, true);
        }
      },
      async downloadModel(cat, mState) {
        if (!ensureApi()) return;
        if (!st.config.cacheDir) {
          toast('请先设置非 C 盘缓存目录再下载模型', true);
          return;
        }
        if (isCDrivePath(st.config.cacheDir)) {
          toast('请先将缓存目录设置为非 C 盘路径再下载大模型', true);
          return;
        }
        mState.downloading = true;
        statusSeq += 1;
        jobLaunchInFlight = true;
        mState.progress = 1;
        mState.error = '';
        mState.stageText = '正在请求下载权重…';
        renderSettingsPane(ui.panes.settings, st, actions);
        try {
          await api('/api/integrity/models/download', {
            method: 'POST',
            body: {
              modelId: mState.id || cat.defaultId,
              mirror: st.config.hfMirror === 'official' ? 'official' : 'hf-mirror',
              cacheRootDir: st.config.cacheDir,
            },
          });
          jobLaunchInFlight = false;
          toast(`已开始手动下载 ${cat.defaultId}`);
          syncPolling();
        } catch (err) {
          jobLaunchInFlight = false;
          mState.downloading = false;
          mState.error = err && err.message ? err.message : String(err);
          toast(`启动下载失败：${mState.error}`, true);
          renderSettingsPane(ui.panes.settings, st, actions);
        }
      },
      async deleteModel(cat, mState) {
        if (!ensureApi()) return;
        try {
          const res = await api('/api/integrity/models/delete', {
            method: 'POST',
            body: { modelId: mState.id || cat.defaultId, cacheRootDir: st.config.cacheDir },
          });
          if (res && res.models) st.models = normalizeModels(res);
          else {
            mState.installed = false;
            mState.diskBytes = 0;
            mState.error = '';
          }
          toast(`已删除本地模型 ${cat.defaultId}`);
          renderSettingsPane(ui.panes.settings, st, actions);
        } catch (err) {
          toast(`删除模型失败：${err && err.message ? err.message : err}`, true);
        }
      },
      async importOfficialReport(reportPath, pastedText) {
        if (!ensureApi()) return;
        if (!reportPath && !pastedText) {
          toast('请输入报告文件路径或粘贴报告标红内容', true);
          return;
        }
        const fileCtx = getFileContext() || {};
        const filePath = String(fileCtx.filePath || fileCtx.path || '').trim();
        if (!filePath) { toast('请先打开一篇论文文档后再导入查重报告', true); return; }
        st.importingReport = true;
        renderPlagiarismPane(ui.panes.plagiarism, st, actions);
        try {
          const blocks = serializeBlocksForBackend({ flush: true });
          const res = await api('/api/integrity/report/import', {
            method: 'POST',
            body: {
              filePath,
              reportPath,
              pastedText,
              blocks,
              includeTables: st.config.includeTables !== false,
            },
          });
          if (!isMatchingDocPath(filePath, getActiveFilePath())) return;
          st.report.importedReport = normalizeImportedReport(res, blocks);
          const mappedN = st.report.importedReport.paragraphs.length;
          toast(mappedN > 0
            ? `已本地解析并映射 ${mappedN} 个标红段落到纸面`
            : '已解析报告，但未在当前文档中匹配到对应段落', mappedN <= 0);
          actions.refreshHighlightsAndReports();
        } catch (err) {
          toast(`导入查重报告失败：${err && err.message ? err.message : err}`, true);
        } finally {
          st.importingReport = false;
          renderPlagiarismPane(ui.panes.plagiarism, st, actions);
        }
      },
      clearImportedReport() {
        st.report.importedReport = null;
        actions.refreshHighlightsAndReports();
        toast('已清除导入的官方报告标红');
      },
      toggleDismissedHit(para, hit) {
        if (!para || !hit) return;
        const key = hit.citedKey || makeCitedHitKey(para, hit);
        if (!key) return;
        const fp = getActiveFilePath();
        if (st.dismissedKeys.has(key)) {
          st.dismissedKeys.delete(key);
          saveDocDismissedKeys(fp, st.dismissedKeys);
          actions.refreshHighlightsAndReports();
          toast('已撤销「忽略本处」，恢复该句查重提示');
        } else {
          st.dismissedKeys.add(key);
          saveDocDismissedKeys(fp, st.dismissedKeys);
          actions.refreshHighlightsAndReports();
          toast('已仅忽略当前这一句（可在查重报告顶栏勾选「显示『已忽略本处』」随时撤销）');
        }
      },
      toggleCitedHit(para, hit) {
        if (!para || !hit) return;
        const key = hit.citedKey || makeCitedHitKey(para, hit);
        if (!key) return;
        const fp = getActiveFilePath();
        if (st.citedKeys.has(key)) {
          st.citedKeys.delete(key);
          saveDocCitedKeys(fp, st.citedKeys);
          actions.refreshHighlightsAndReports();
          toast('已撤销「已挂引用」标记，恢复查重提示');
        } else {
          st.citedKeys.add(key);
          saveDocCitedKeys(fp, st.citedKeys);
          actions.refreshHighlightsAndReports();
          toast('已标记为「已挂引用」并收起告警（可在查重报告顶栏随时切换查看）');
        }
      },
    };

    function stopPolling() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    async function pollStatusOnce() {
      if (!api || pollInFlight || jobLaunchInFlight) return;
      const shouldPoll = st.run.status === 'running' || st.indexingCorpus || hasDownloadingModel();
      if (!shouldPoll) { stopPolling(); return; }
      const codex = Boolean(isCodexHost());
      if (!codex && lastSseAt > 0 && (Date.now() - lastSseAt) < SSE_SILENCE_MS) return;
      const reqSeq = statusSeq;
      pollInFlight = true;
      try {
        const fp = getActiveFilePath();
        const qs = fp ? `?path=${encodeURIComponent(fp)}` : '';
        const res = await api(`/api/integrity/status${qs}`);
        if (reqSeq !== statusSeq) return;
        applyStatusPayload(res);
      } catch {} finally {
        pollInFlight = false;
      }
    }

    function syncPolling() {
      const need = st.run.status === 'running' || st.indexingCorpus || hasDownloadingModel();
      if (!need) { stopPolling(); return; }
      if (!pollTimer) pollTimer = setInterval(pollStatusOnce, POLL_INTERVAL_MS);
    }

    async function loadInitial() {
      if (!api || st.loadedOnce) return;
      st.loadedOnce = true;
      const fc = getFileContext() || {};
      const fp = String(fc.filePath || fc.path || '').trim();
      st.activeFilePath = fp;
      st.citedKeys = loadDocCitedKeys(fp);
      st.dismissedKeys = loadDocDismissedKeys(fp);
      const initStatusSeq = statusSeq;
      const tasks = [
        api('/api/integrity/config').then((r) => { if (r) st.config = normalizeConfig(r, st.config); }).catch(() => {}),
        api('/api/integrity/env').then((r) => {
          if (!r) return;
          st.env = normalizeEnv(r);
          if (!st.config.cacheDir && st.env.recommendedCacheDir && !isCDrivePath(st.env.recommendedCacheDir)) {
            st.config.cacheDir = st.env.recommendedCacheDir;
          }
        }).catch(() => {}),
        api('/api/integrity/models').then((r) => {
          if (!r) return;
          st.models = normalizeModels(r);
          if (r.diskSpace) applyDiskSpace(r.diskSpace);
        }).catch(() => {}),
        api(`/api/integrity/status${fp ? `?path=${encodeURIComponent(fp)}` : ''}`).then((r) => {
          if (r && initStatusSeq === statusSeq) applyStatusPayload(r, { isInitial: true });
        }).catch(() => {}),
      ];
      await Promise.all(tasks);
      syncRunControls();
      syncTabBadges();
      switchTab(st.activeTab);
    }

    async function startRun() {
      if (!ensureApi()) return;
      const checkPlagiarism = Boolean(ui.chkPlag.checked);
      const checkAigc = Boolean(ui.chkAigc.checked);
      if (!checkPlagiarism && !checkAigc) { toast('请至少勾选「本地查重」或「AIGC 体检」之一', true); return; }
      const fc = getFileContext() || {};
      const filePath = String(fc.filePath || fc.path || '').trim();
      if (!filePath) { toast('请先打开一篇论文文档后再开始体检', true); return; }
      st.activeFilePath = filePath;
      statusSeq += 1;
      jobLaunchInFlight = true;
      st.run = { status: 'running', jobId: '', progress: 2, stageText: '正在启动本地离线体检…', isError: false };
      lastSseAt = 0;
      syncRunControls();
      try {
        const blocks = serializeBlocksForBackend({ flush: true });
        const enabledDirs = (st.config.corpusDirs || []).filter((d) => d && d.enabled !== false && d.path).map((d) => d.path);
        const enableL1 = checkPlagiarism && Boolean(st.config.l1Model && st.config.l1Model !== 'none');
        const enableL2 = checkAigc && Boolean(st.config.aigcModelTier && st.config.aigcModelTier !== 'none');
        const res = await api('/api/integrity/scan', {
          method: 'POST',
          body: {
            path: filePath,
            docPath: filePath,
            filePath,
            docKind: fc.docKind || 'md',
            blocks,
            enablePlag: checkPlagiarism,
            enableAigc: checkAigc,
            enableL0: true,
            enableL1,
            enablePlagL1: enableL1,
            plagL1Model: enableL1 ? st.config.l1Model : 'none',
            enableL2,
            enableAigcL2: enableL2,
            l2ModelId: enableL2 ? st.config.aigcModelTier : 'none',
            includeTables: st.config.includeTables !== false,
            plagSensitivity: st.config.sensitivity || 'standard',
            aiSensitivity: st.config.sensitivity || 'standard',
            whitelistTerms: st.config.ignoreTerms || [],
            customCliches: st.config.customCliches || [],
            corpusDirs: enabledDirs,
            cacheRootDir: st.config.cacheDir || '',
          },
        });
        jobLaunchInFlight = false;
        applyStatusPayload(res);
      } catch (err) {
        jobLaunchInFlight = false;
        st.run = { status: 'error', jobId: '', progress: 0, stageText: `启动体检失败：${err && err.message ? err.message : err}`, isError: true };
        syncRunControls();
        stopPolling();
        toast(st.run.stageText, true);
      }
    }

    async function stopRun() {
      if (!ensureApi()) return;
      try {
        statusSeq += 1;
        await api('/api/integrity/cancel', { method: 'POST', body: { jobId: st.run.jobId, path: st.activeFilePath } });
        st.run.status = 'stopped';
        st.run.stageText = '已停止本次体检（已保留已完成阶段结果）';
        st.run.isError = false;
        syncRunControls();
        stopPolling();
      } catch (err) {
        toast(`停止体检失败：${err && err.message ? err.message : err}`, true);
      }
    }

    function handleSseEvent(evt) {
      if (!evt || typeof evt !== 'object') return;
      const payload = (evt.data && typeof evt.data === 'object') ? evt.data : evt;
      lastSseAt = Date.now();
      const kind = String(payload.type || payload.event || payload.kind || '').toLowerCase();
      const jobType = String(payload.jobType || (payload.meta && payload.meta.type) || '').toLowerCase();

      if (jobType === 'download_model' || kind === 'model_progress' || kind === 'model_done' || kind === 'model_error') {
        const mid = payload.modelId
          || (payload.meta && payload.meta.modelId)
          || payload.id
          || (payload.result && (payload.result.modelId || payload.result.id));
        const cat = matchCatalogItem(mid);
        const m = (cat && st.models[cat.key]) ? st.models[cat.key] : null;
        if (kind === 'model_done' || kind === 'result' || kind === 'completed' || kind === 'done') {
          if (payload.jobId) processedJobIds.add(`res:${payload.jobId}`);
          if (m) {
            m.downloading = false;
            m.installed = true;
            m.progress = 100;
            m.error = '';
            const bytes = Number(payload.diskBytes || payload.sizeBytes || (payload.result && payload.result.sizeBytes) || 0) || 0;
            if (bytes > 0) m.diskBytes = bytes;
          }
          if (payload.models || (payload.result && payload.result.models)) {
            st.models = normalizeModels(payload.models ? payload : payload.result);
          } else {
            loadModels();
          }
          toast(`模型 ${(cat && cat.defaultId) || mid || ''} 下载完成（后续推理 100% 离线）`);
        } else if (kind === 'model_error' || kind === 'error' || kind === 'failed' || kind === 'cancelled') {
          if (payload.jobId) processedJobIds.add(`${kind === 'cancelled' ? 'res' : 'err'}:${payload.jobId}`);
          const errMsg = String(payload.error || payload.message || '下载中断');
          if (m) {
            m.downloading = false;
            m.error = kind === 'cancelled' ? '' : errMsg;
          } else {
            Object.keys(st.models).forEach((k) => {
              if (st.models[k] && st.models[k].downloading) st.models[k].downloading = false;
            });
          }
          if (kind !== 'cancelled') toast(`模型下载失败：${errMsg}`, true);
        } else if (m) {
          m.downloading = true;
          const p = Number(payload.progress ?? payload.percent ?? (payload.total > 0 ? (Number(payload.current || 0) / Number(payload.total)) * 100 : m.progress));
          m.progress = Number.isFinite(p) ? (p <= 1 && p > 0 ? p * 100 : p) : m.progress;
          m.stageText = String(payload.detail || payload.stageText || payload.message || '');
        }
        if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
        syncPolling();
        return;
      }

      if (jobType === 'index_corpus' || kind === 'index_progress' || kind === 'index_done' || kind === 'index_error') {
        if (kind === 'index_done' || kind === 'result' || kind === 'completed' || kind === 'done') {
          if (payload.jobId) processedJobIds.add(`res:${payload.jobId}`);
          st.indexingCorpus = false;
          const resObj = payload.result || payload;
          const stats = resObj.stats || resObj;
          st.corpus.indexedDocCount = Number(stats.totalFiles ?? stats.indexedDocCount ?? stats.docCount ?? st.corpus.indexedDocCount) || 0;
          st.corpus.indexedChunks = Number(stats.totalSentences ?? stats.indexedChunks ?? stats.chunkCount ?? st.corpus.indexedChunks) || 0;
          st.corpus.stageText = '';
          toast(`本地比对库索引完成（共 ${st.corpus.indexedDocCount} 篇）`);
        } else if (kind === 'index_error' || kind === 'error' || kind === 'failed' || kind === 'cancelled') {
          if (payload.jobId) processedJobIds.add(`${kind === 'cancelled' ? 'res' : 'err'}:${payload.jobId}`);
          st.indexingCorpus = false;
          st.corpus.stageText = String(payload.error || payload.message || '索引失败');
          if (kind !== 'cancelled') toast(`建立索引失败：${st.corpus.stageText}`, true);
        } else {
          st.indexingCorpus = true;
          st.corpus.stageText = String(payload.detail || payload.stageText || payload.message || '正在建立索引…');
        }
        if (st.activeTab === 'settings') renderSettingsPane(ui.panes.settings, st, actions);
        else if (st.activeTab === 'plagiarism') renderPlagiarismPane(ui.panes.plagiarism, st, actions);
        syncPolling();
        return;
      }

      const activeFp = getActiveFilePath();
      const evtDocPath = extractPayloadDocPath(payload);
      if (evtDocPath && !isMatchingDocPath(evtDocPath, activeFp)) {
        return;
      }

      if (jobType === 'import_report' && (kind === 'result' || kind === 'completed')) {
        st.report.importedReport = normalizeImportedReport(payload.result || payload, getBlocks({ flush: false }) || []);
        actions.refreshHighlightsAndReports();
        return;
      }

      if (kind === 'started' || kind === 'partial' || kind === 'progress' || kind === 'stage') {
        const pct = Number.isFinite(Number(payload.progress))
          ? Number(payload.progress)
          : (payload.total > 0 ? Math.round((Number(payload.current || 0) / Number(payload.total)) * 100) : undefined);
        const stageText = payload.detail
          || payload.stageText
          || payload.message
          || (payload.stage === 'l0' ? 'L0 查重与文风完成，正在推进深度阶段…' : (payload.stage ? `正在执行 ${payload.stage}…` : undefined));
        applyStatusPayload({ ...payload, status: 'running', ...(pct !== undefined ? { progress: pct } : {}), ...(stageText ? { stageText } : {}) });
      } else if (kind === 'result' || kind === 'done' || kind === 'completed' || kind === 'complete') {
        applyStatusPayload({ ...payload, status: 'done', stageText: '', progress: 100 });
      } else if (kind === 'error' || kind === 'failed') {
        applyStatusPayload({ ...payload, status: 'error' });
      } else if (kind === 'stopped' || kind === 'cancelled') {
        applyStatusPayload({ ...payload, status: 'stopped', stageText: '' });
      } else {
        applyStatusPayload(payload);
      }
    }

    function open(tabId) {
      st.open = true;
      ui.drawer.classList.add('is-open');
      ui.drawer.setAttribute('aria-hidden', 'false');
      if (tabId) switchTab(tabId);
      else switchTab(st.activeTab);
      syncTriggerBtn();
      loadInitial();
    }

    function close() {
      st.open = false;
      ui.drawer.classList.remove('is-open');
      ui.drawer.setAttribute('aria-hidden', 'true');
      popover.hideNow();
      syncTriggerBtn();
    }

    function toggle() {
      if (st.open) close();
      else open();
    }

    function onDocumentChanged(nextPath) {
      const fp = String(nextPath || (getFileContext() && (getFileContext().filePath || getFileContext().path)) || '').trim();
      popover.hideNow();
      const sheetEl = getSheetEl();
      if (sheetEl) clearPaperDecorations(sheetEl);
      if (normFilePath(fp) !== normFilePath(st.activeFilePath)) {
        st.activeFilePath = fp;
        st.citedKeys = loadDocCitedKeys(fp);
        st.dismissedKeys = loadDocDismissedKeys(fp);
        st.report = { plagiarism: null, aigc: null, importedReport: null, updatedAt: 0 };
        if (st.run.status !== 'running') {
          st.run = { status: 'idle', jobId: '', progress: 0, stageText: '', isError: false };
        }
        syncRunControls();
        syncTabBadges();
        notifyRailFindings();
        if (st.open) switchTab(st.activeTab);
        if (fp && api) {
          const docStatusSeq = statusSeq;
          api(`/api/integrity/status?path=${encodeURIComponent(fp)}`).then((r) => {
            if (r && docStatusSeq === statusSeq && normFilePath(st.activeFilePath) === normFilePath(fp)) {
              applyStatusPayload(r, { isInitial: true });
            }
          }).catch(() => {});
        }
      }
    }

    const onTriggerClick = () => toggle();
    if (cfg.triggerBtn) cfg.triggerBtn.addEventListener('click', onTriggerClick);

    ui.btnClose.addEventListener('click', close);
    ui.btnToggleHl.textContent = st.highlightsVisible ? '隐藏高亮' : '显示高亮';
    ui.btnToggleHl.classList.toggle('is-active', st.highlightsVisible);
    ui.btnToggleHl.addEventListener('click', () => {
      st.highlightsVisible = !st.highlightsVisible;
      saveIntegrityUiPrefs(st);
      ui.btnToggleHl.textContent = st.highlightsVisible ? '隐藏高亮' : '显示高亮';
      ui.btnToggleHl.classList.toggle('is-active', st.highlightsVisible);
      popover.hideNow();
      applyPaperDecorations();
    });
    ui.btnRun.addEventListener('click', () => {
      if (st.run.status === 'running') stopRun();
      else startRun();
    });
    ['plagiarism', 'aigc', 'settings'].forEach((k) => {
      ui.tabs[k].btn.addEventListener('click', () => switchTab(k));
    });

    const onDocKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (!popover.el.classList.contains('hidden')) popover.hideNow();
        else if (st.open) close();
      }
    };
    const onGlobalScroll = (e) => {
      const t = e && e.target;
      if (t && t.nodeType === 1 && (popover.el === t || popover.el.contains(t))) return;
      if (t && t.nodeType === 1 && ui.drawer && (ui.drawer === t || ui.drawer.contains(t))) return;
      popover.hideNow();
    };
    document.addEventListener('keydown', onDocKeyDown);
    window.addEventListener('scroll', onGlobalScroll, true);

    syncRunControls();
    syncTabBadges();
    syncTriggerBtn();

    return {
      open,
      close,
      toggle,
      isOpen: () => st.open,
      handleSseEvent,
      applyPaperDecorations,
      syncEditingBlockHint,
      clearPaperDecorations: (sheetElArg) => {
        popover.hideNow();
        clearPaperDecorations(sheetElArg || getSheetEl());
      },
      dispatchPlagFinding: (para, hit) => actions.dispatchPlagRewrite(
        para,
        hit !== undefined ? hit : ((para && Array.isArray(para.hits) && para.hits[0]) || null)
      ),
      dispatchAigcFinding: (para) => actions.dispatchAigcRewrite(para, getCurrentAigcTierLabel()),
      onDocumentChanged,
      destroy() {
        stopPolling();
        bindSheet(null);
        popover.destroy();
        if (onFindingsChange) {
          try { onFindingsChange({ visible: false, plagItems: [], aigcItems: [] }); } catch {}
        }
        if (cfg.triggerBtn) cfg.triggerBtn.removeEventListener('click', onTriggerClick);
        document.removeEventListener('keydown', onDocKeyDown);
        window.removeEventListener('scroll', onGlobalScroll, true);
        if (ui.drawer.parentNode) ui.drawer.parentNode.removeChild(ui.drawer);
      },
    };
  }

  window.IntegrityPanel = { create };
})();
