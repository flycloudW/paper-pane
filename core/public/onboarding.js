(function (global) {
  'use strict';

  var STORAGE_KEY = 'pp_onboarded_v1';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var state = {
    initialized: false,
    keyBound: false,
    mounted: false,
    isOpen: false,
    hasExplicitCodexFlag: false,
    isCodexHost: false,
    currentStep: 0,
    autoShowTimer: null,
    previousFocus: null,
    callbacks: {
      onOpenPicker: null,
      onOpenDemo: null,
      onJumpReview: null,
    },
    els: {},
  };

  function isDone() {
    try {
      return !!(global.localStorage && global.localStorage.getItem(STORAGE_KEY) === '1');
    } catch (_) {
      return false;
    }
  }

  function markDone() {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY, '1');
      }
    } catch (_) {}
  }

  function clearDone() {
    try {
      if (global.localStorage) {
        global.localStorage.removeItem(STORAGE_KEY);
      }
    } catch (_) {}
  }

  function hasNoTutorialParam() {
    try {
      var search = (global.location && global.location.search) || '';
      if (!search) return false;
      if (typeof global.URLSearchParams === 'function') {
        return new global.URLSearchParams(search).has('noTutorial');
      }
      return /(?:^|[?&])noTutorial(?:=|&|$)/.test(search);
    } catch (_) {
      return false;
    }
  }

  function el(tag, attrs, children) {
    var node = global.document.createElement(tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'disabled') node.disabled = !!v;
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (children) {
      for (var j = 0; j < children.length; j++) {
        var child = children[j];
        if (child === null || child === undefined || child === false) continue;
        if (typeof child === 'string') {
          node.appendChild(global.document.createTextNode(child));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  function svgIcon(paths, cls) {
    var doc = global.document;
    var createSvg = typeof doc.createElementNS === 'function'
      ? function (t) { return doc.createElementNS(SVG_NS, t); }
      : function (t) { return doc.createElement(t); };
    var svg = createSvg('svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', cls || 'onb-ic');
    for (var i = 0; i < paths.length; i++) {
      var item = paths[i];
      var shape = createSvg(item.tag);
      var pKeys = Object.keys(item.attrs);
      for (var k = 0; k < pKeys.length; k++) {
        shape.setAttribute(pKeys[k], item.attrs[pKeys[k]]);
      }
      svg.appendChild(shape);
    }
    return svg;
  }

  function renderSegments(parts) {
    var nodes = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (typeof seg === 'string') {
        nodes.push(seg);
      } else if (seg.b) {
        nodes.push(el('strong', { text: seg.b }));
      } else if (seg.c) {
        nodes.push(el('code', { className: 'onb-code', text: seg.c }));
      } else if (seg.k) {
        nodes.push(el('kbd', { className: 'onb-kbd', text: seg.k }));
      }
    }
    return nodes;
  }

  var STEPS = [
    {
      badge: '第 1 步 · 打开与导入',
      title: '打开论文与导入格式',
      bullets: [
        ['支持原生 ', { c: '.md' }, ' / ', { c: '.tex' }, ' / ', { c: '.docx' }, ' 文档，原位读取并直接保存回原文件。'],
        ['可直接从', { b: '系统文件夹拖入' }, '（上半区编辑，下半区导入格式模板），或在文件弹窗点「', { b: '浏览电脑…' }, '」/ 快捷目录芯片。'],
        ['在空白处或路径框按 ', { k: 'Ctrl+V' }, ' 粘贴本地路径即秒开，无需再按回车。'],
      ],
    },
    {
      badge: '第 2 步 · 纸面编辑与公式',
      title: '双击直改正文、表格与 Word 式公式框',
      bullets: [
        ['单击自由划词复制，双击进入', { b: '所见即所得正文 / 标题 / 三线表直改' }, '，随时可切「', { c: '源码' }, '」兜底；点「', { b: '锁定规范' }, '」自动套模板。'],
        ['点击行内公式芯片或 ', { c: '∑' }, ' 弹出 ', { b: 'Word 式交互公式框' }, '（含符号快捷栏与 Cambria Math 实时预览，双击独立公式自动保留右对齐编号）。'],
        ['默认呈', { b: '多页 A4 视觉分页' }, '（右下角切换连续纸面），切视图、保存与热更新均稳锁当前阅读位置。'],
      ],
    },
    {
      badge: '第 3 步 · 拖拽与看图',
      title: '三区拖拽排序 / 合并 + 学术插图放大',
      bullets: [
        ['悬停段落左侧拖动 ', { c: '⋮⋮' }, ' 把手：拖到目标块', { b: '上/下边缘（蓝紫横线）' }, '纯调顺序，无损保留 ', { c: '.docx' }, ' 公式、加粗、书签与表格。'],
        ['拖到目标段', { b: '中间区域（翠绿虚线框）' }, '自动双向合并：', { b: '向上拖并入末尾，向下拖并入开头' }, '（无需冗余按钮，', { c: '.md' }, '/', { c: '.tex' }, ' 支持 ', { k: 'Ctrl+Z' }, ' 撤销）。'],
        ['单击正文插图或审批对比图可打开', { b: '纯白底看图弹窗' }, '：支持滚轮缩放（25%–600%）、拖拽平移、', { c: '1:1 原图' }, '、旋转 90° 与 ', { k: '←/→' }, ' 翻图。'],
      ],
    },
    {
      badge: '第 4 步 · 划选直连与审阅',
      title: '划选直连主对话 + 1-to-1 原地审阅',
      bullets: [
        [{ b: '零按钮划选直连 AI' }, '：在侧栏划选任意段落后直接回主对话说“改一下我选的这段”，AI 自动读取原文与公式定位并在原地出审阅卡。'],
        ['也可给多处段落或插图打标注，点击 ', { c: '⚡ 派子代理改' }, ' 并发修改；提案原地浮出', { b: '渲染态红绿 Diff' }, '，支持 ', { k: 'Alt+J/K' }, ' 与右侧刻度条巡检。'],
        ['每条提案可直接 ', { c: '✓ 采纳修改' }, '、点 ', { c: '微调' }, ' 改两字再采纳，或选择 ', { c: '不修改' }, ' / ', { c: '打回重改' }, '。'],
      ],
    },
    {
      badge: '第 5 步 · 体检、书签与时光机',
      title: '格式体检 · 进度书签 · 按块回退时光机',
      bullets: [
        ['顶栏 ', { c: '···' }, ' 内置「', { b: '论文格式体检' }, '」秒查跳号/孤立图表/标点；任意段可标 ', { c: '📍 改到这里' }, '，下次打开在底栏一键跳回。'],
        ['每次 AI 修改、拖拽调整或「', { b: '全篇排版' }, '」前自动拍快照（', { c: '.docx' }, ' 逐字节留档），支持在「历史」中', { b: '按块局部还原' }, '。'],
        ['插件更新支持', { b: '编辑防打断无感热更新' }, '；随时点击顶栏右上角 ', { c: '?' }, ' 按钮可重看本教程。'],
      ],
    },
  ];

  var CODEX_STEP1 = {
    badge: STEPS[0].badge,
    title: STEPS[0].title,
    bullets: [
      [
        '点击「', { b: '选择文件' }, '」快速切换已同步的 Codex 工作区目录，或点「', { b: '浏览电脑…' }, '」从系统文件框选取 ',
        { c: '.md' }, ' / ', { c: '.tex' }, ' / ', { c: '.docx' }, ' 原位编辑。',
      ],
      [
        '复制本地路径后在空白处按 ', { k: 'Ctrl+V' }, ' 秒开，或在 ', { b: 'Codex 对话与文件栏' }, '直接点击文档唤起；导入格式模板请点顶部「', { c: '+' }, '」上传文件。',
      ],
    ],
  };

  var CODEX_STEP5 = {
    badge: STEPS[4].badge,
    title: STEPS[4].title,
    bullets: [
      STEPS[4].bullets[0],
      STEPS[4].bullets[1],
      [
        { b: '后端与 MCP 支持无感热重载' },
        '，更新插件后重开侧栏即可加载最新界面；随时点击顶栏右上角 ', { c: '?' }, ' 按钮可重看本教程。',
      ],
    ],
  };

  function isCodexMode() {
    if (state.hasExplicitCodexFlag) return Boolean(state.isCodexHost);
    return Boolean(
      state.isCodexHost
      || (typeof window !== 'undefined' && window.__WORD_PREVIEW_HOST__ === 'codex-app')
      || (global && global.__WORD_PREVIEW_HOST__ === 'codex-app')
    );
  }

  function getStep(index) {
    if (isCodexMode()) {
      if (index === 0) return CODEX_STEP1;
      if (index === 4) return CODEX_STEP5;
    }
    return STEPS[index];
  }

  function iconDoc() {
    return svgIcon([
      { tag: 'path', attrs: { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' } },
      { tag: 'polyline', attrs: { points: '14 2 14 8 20 8' } },
      { tag: 'line', attrs: { x1: '8', y1: '13', x2: '16', y2: '13' } },
    ], 'onb-ic onb-ic-sm');
  }

  function iconTemplate() {
    return svgIcon([
      { tag: 'rect', attrs: { x: '3', y: '4', width: '18', height: '16', rx: '2' } },
      { tag: 'line', attrs: { x1: '7', y1: '9', x2: '17', y2: '9' } },
      { tag: 'line', attrs: { x1: '7', y1: '13', x2: '13', y2: '13' } },
    ], 'onb-ic onb-ic-sm');
  }

  function iconClose() {
    return svgIcon([
      { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
      { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
    ], 'onb-ic');
  }

  function buildStageStep1Codex() {
    var topZone = el('div', { className: 'onb-drop-box' }, [
      el('div', { className: 'onb-drop-left' }, [
        el('span', { className: 'onb-drop-badge' }, [iconDoc()]),
        el('div', null, [
          el('div', { className: 'onb-drop-title', text: '选择文件 · 已同步 Codex 工作区' }),
          el('div', { className: 'onb-drop-sub', text: '支持一键切换目录或「浏览电脑…」选取原位编辑' }),
        ]),
      ]),
      el('div', { className: 'onb-ext-row' }, [
        el('span', { className: 'onb-chip onb-chip-accent', text: '.md' }),
        el('span', { className: 'onb-chip onb-chip-accent', text: '.tex' }),
        el('span', { className: 'onb-chip onb-chip-accent', text: '.docx' }),
      ]),
    ]);
    var bottomZone = el('div', { className: 'onb-drop-box is-format' }, [
      el('div', { className: 'onb-drop-left' }, [
        el('span', { className: 'onb-drop-badge' }, [iconTemplate()]),
        el('div', null, [
          el('div', { className: 'onb-drop-title', text: 'Ctrl+V 粘贴路径 · 或点击 Codex 对话文件' }),
          el('div', { className: 'onb-drop-sub', text: '顶部「+」按钮可上传官方 Word / LaTeX 格式模板' }),
        ]),
      ]),
      el('div', { className: 'onb-ext-row' }, [
        el('span', { className: 'onb-chip onb-chip-violet', text: '顶部 +' }),
        el('span', { className: 'onb-chip onb-chip-violet', text: '.docx/.cls' }),
      ]),
    ]);
    var pasteBar = el('div', { className: 'onb-paste-bar' }, [
      el('span', null, ['空白处按 ', el('kbd', { className: 'onb-kbd', text: 'Ctrl+V' }), ' 粘贴路径即开']),
      el('span', { className: 'onb-chip', text: '浏览电脑选文件' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-drop-pair' }, [topZone, bottomZone]),
      pasteBar,
    ]);
  }

  function buildStageStep1() {
    if (isCodexMode()) return buildStageStep1Codex();
    var topZone = el('div', { className: 'onb-drop-box' }, [
      el('div', { className: 'onb-drop-left' }, [
        el('span', { className: 'onb-drop-badge' }, [iconDoc()]),
        el('div', null, [
          el('div', { className: 'onb-drop-title', text: '上半区 · 拖入打开并编辑' }),
          el('div', { className: 'onb-drop-sub', text: '从系统文件夹直接拖入原位编辑' }),
        ]),
      ]),
      el('div', { className: 'onb-ext-row' }, [
        el('span', { className: 'onb-chip onb-chip-accent', text: '.md' }),
        el('span', { className: 'onb-chip onb-chip-accent', text: '.tex' }),
        el('span', { className: 'onb-chip onb-chip-accent', text: '.docx' }),
      ]),
    ]);
    var bottomZone = el('div', { className: 'onb-drop-box is-format' }, [
      el('div', { className: 'onb-drop-left' }, [
        el('span', { className: 'onb-drop-badge' }, [iconTemplate()]),
        el('div', null, [
          el('div', { className: 'onb-drop-title', text: '下半区 · 拖入格式模板' }),
          el('div', { className: 'onb-drop-sub', text: '一键解析学校或期刊排版要求' }),
        ]),
      ]),
      el('div', { className: 'onb-ext-row' }, [
        el('span', { className: 'onb-chip onb-chip-violet', text: '文字规范' }),
        el('span', { className: 'onb-chip onb-chip-violet', text: '.docx/.cls' }),
      ]),
    ]);
    var pasteBar = el('div', { className: 'onb-paste-bar' }, [
      el('span', null, ['空白处按 ', el('kbd', { className: 'onb-kbd', text: 'Ctrl+V' }), ' 粘贴路径即开']),
      el('span', { className: 'onb-chip', text: '选择文件浏览' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-drop-pair' }, [topZone, bottomZone]),
      pasteBar,
    ]);
  }

  function buildStageStep2() {
    var paper = el('div', { className: 'onb-paper-mini' }, [
      el('div', { className: 'onb-spec-bar', text: '☑ 📐 锁定规范 · 多页 A4 视觉分页' }),
      el('div', { className: 'onb-paper-line' }, [
        el('span', { className: 'onb-sel-mark', text: '单击自由划词' }),
        ' · ',
        el('span', { className: 'onb-chip onb-chip-accent', text: '双击正文 / 三线表直改' }),
      ]),
      el('div', { className: 'onb-paper-line' }, [
        '点公式芯片 ',
        el('span', { className: 'onb-formula-tok', text: '∑ α/β + x²' }),
        ' 弹出 Word 式公式框，自动保留 (2-1) 编号',
      ]),
      el('div', { className: 'onb-protect-row' }, [
        el('span', { className: 'onb-chip', text: '🔒 目录 / 域代码受保护' }),
        el('span', { className: 'onb-chip onb-chip-warn', text: '🔓 超链接段可双击解锁' }),
      ]),
    ]);
    return el('div', { className: 'onb-stage' }, [paper]);
  }

  function buildStageStep3DragAndZoom() {
    var demo = el('div', { className: 'onb-drag-demo' }, [
      el('div', { className: 'onb-drop-line', 'aria-hidden': 'true' }),
      el('div', { className: 'onb-drag-row' }, [
        el('span', { className: 'onb-drag-handle' }, [
          el('span', { className: 'onb-drag-dots', text: '⋮⋮' }),
          '拖到上/下边缘（蓝紫线）',
        ]),
        el('span', { className: 'onb-chip onb-chip-accent', text: '无损调整顺序' }),
      ]),
      el('div', { className: 'onb-drag-row is-merge' }, [
        el('span', { className: 'onb-drag-handle' }, [
          el('span', { className: 'onb-drag-dots', text: '⋮⋮' }),
          '拖到段中（翠绿框）',
        ]),
        el('span', { className: 'onb-chip onb-chip-ok', text: '⊕ 上并末尾 / 下并开头' }),
      ]),
    ]);
    var lbBar = el('div', { className: 'onb-lb-bar' }, [
      el('span', null, ['🔍 单击正文插图 / 审批对比图 → ', el('strong', { text: '纯白底放大看图' })]),
      el('span', { className: 'onb-chip', text: '25%–600% · 旋转 90°' }),
    ]);
    return el('div', { className: 'onb-stage' }, [demo, lbBar]);
  }

  function buildStageStep3() {
    var diffCard = el('div', { className: 'onb-diff-card' }, [
      el('div', { className: 'onb-diff-head' }, [
        el('span', { className: 'onb-chip onb-chip-accent', text: '划选段落 → 主对话直读' }),
        el('span', { className: 'onb-dispatch-pill', text: '⚡ 派子代理改' }),
      ]),
      el('div', { className: 'onb-diff-box' }, [
        el('span', { className: 'onb-del', text: '原表述略显冗长' }),
        el('span', { className: 'onb-add', text: '精炼为学术规范表达' }),
      ]),
      el('div', { className: 'onb-diff-acts' }, [
        el('span', { className: 'onb-mini-act is-ok', text: '✓ 采纳修改' }),
        el('span', { className: 'onb-mini-act', text: '微调' }),
        el('span', { className: 'onb-mini-act is-no', text: '不修改' }),
        el('span', { className: 'onb-mini-act is-redo', text: '打回重改' }),
      ]),
    ]);
    var rail = el('div', { className: 'onb-rail', 'aria-hidden': 'true' }, [
      el('span', { className: 'onb-rail-nav', text: '↑' }),
      el('div', { className: 'onb-rail-ticks' }, [
        el('span', { className: 'onb-tick' }),
        el('span', { className: 'onb-tick active' }),
        el('span', { className: 'onb-tick mid' }),
        el('span', { className: 'onb-tick' }),
      ]),
      el('span', { className: 'onb-rail-nav', text: '↓' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-review-wrap' }, [diffCard, rail]),
    ]);
  }

  function buildStageStep4() {
    var snap1 = el('div', { className: 'onb-snap-item is-featured' }, [
      el('div', { className: 'onb-snap-left' }, [
        el('span', { className: 'onb-snap-dot is-warn' }),
        el('div', null, [
          el('div', { className: 'onb-snap-title', text: 'AI 修改前自动快照' }),
          el('div', { className: 'onb-snap-meta', text: '含完整原文与逐行差异对比' }),
        ]),
      ]),
      el('span', { className: 'onb-chip onb-chip-accent', text: '一键无损回退' }),
    ]);
    var snap2 = el('div', { className: 'onb-snap-item' }, [
      el('div', { className: 'onb-snap-left' }, [
        el('span', { className: 'onb-snap-dot is-ok' }),
        el('div', null, [
          el('div', { className: 'onb-snap-title', text: '全篇排版前二进制备份' }),
          el('div', { className: 'onb-snap-meta', text: '.docx 文档逐字节留档防样式丢失' }),
        ]),
      ]),
      el('span', { className: 'onb-chip onb-chip-ok', text: '.docx 原样' }),
    ]);
    var tipBar = el('div', { className: 'onb-paste-bar' }, [
      el('span', null, ['底栏 ', el('code', { className: 'onb-code', text: '📍 上次改到' }), ' 一键跳回 · ', el('code', { className: 'onb-code', text: '历史' }), ' 按块回退']),
      el('span', { className: 'onb-chip', text: '? 教程 随时重看' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-timeline' }, [snap1, snap2]),
      tipBar,
    ]);
  }

  var STAGE_BUILDERS = [buildStageStep1, buildStageStep2, buildStageStep3DragAndZoom, buildStageStep3, buildStageStep4];

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function ensureMounted() {
    if (state.mounted && state.els.modal) return true;
    var doc = global.document;
    if (!doc || !doc.body) return false;
    var existing = typeof doc.getElementById === 'function' ? doc.getElementById('onboardingModal') : null;
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

    var brandBadge = el('span', { id: 'onbStepBadge', className: 'onb-brand-pill' });
    var stepCount = el('span', { id: 'onbStepCount', className: 'onb-step-count' });
    var btnClose = el('button', {
      id: 'btnOnbClose', className: 'onb-close', type: 'button',
      title: '关闭教程 (Esc)', 'aria-label': '关闭教程',
    }, [iconClose()]);
    var head = el('div', { className: 'onb-head' }, [
      el('div', { className: 'onb-head-left' }, [brandBadge, stepCount]),
      btnClose,
    ]);

    var dots = [];
    var dotsBar = el('div', { className: 'onb-dots-bar', role: 'tablist', 'aria-label': '教程步骤' });
    for (var i = 0; i < STEPS.length; i++) {
      (function (idx) {
        var dot = el('button', {
          type: 'button', className: 'onb-dot', role: 'tab',
          'data-step': String(idx),
          'aria-label': '第 ' + (idx + 1) + ' 步：' + STEPS[idx].title,
        });
        dot.addEventListener('click', function () { renderStep(idx); });
        dots.push(dot);
        dotsBar.appendChild(dot);
      })(i);
    }

    var body = el('div', { id: 'onbBody', className: 'onb-body' });
    var btnSkip = el('button', { id: 'btnOnbSkip', type: 'button', className: 'onb-btn onb-btn-ghost', text: '跳过教程' });
    var btnTryFile = el('button', { id: 'btnOnbTryFile', type: 'button', className: 'onb-btn onb-btn-soft hidden', text: '打开文件试试' });
    var btnPrev = el('button', { id: 'btnOnbPrev', type: 'button', className: 'onb-btn onb-btn-outline', text: '上一步' });
    var btnNext = el('button', { id: 'btnOnbNext', type: 'button', className: 'onb-btn onb-btn-primary', text: '下一步' });

    var foot = el('div', { className: 'onb-foot' }, [
      el('div', { className: 'onb-foot-left' }, [btnSkip, btnTryFile]),
      el('div', { className: 'onb-foot-right' }, [btnPrev, btnNext]),
    ]);
    var card = el('div', { className: 'onb-card', tabindex: '-1' }, [head, dotsBar, body, foot]);
    var modal = el('div', {
      id: 'onboardingModal', className: 'onb-modal hidden',
      role: 'dialog', 'aria-modal': 'true', 'aria-hidden': 'true',
      'aria-labelledby': 'onbStepTitle',
    }, [card]);

    btnClose.addEventListener('click', function () { close(); });
    btnSkip.addEventListener('click', function () { close(); });
    btnTryFile.addEventListener('click', function () {
      var cb = state.callbacks.onOpenPicker;
      close();
      if (typeof cb === 'function') cb();
    });
    btnPrev.addEventListener('click', function () {
      if (state.currentStep > 0) renderStep(state.currentStep - 1);
    });
    btnNext.addEventListener('click', function () {
      if (state.currentStep < STEPS.length - 1) renderStep(state.currentStep + 1);
      else close();
    });
    modal.addEventListener('click', function (e) {
      if (e.target === modal) close();
    });

    doc.body.appendChild(modal);
    state.els = { modal: modal, card: card, brandBadge: brandBadge, stepCount: stepCount, dots: dots, body: body, btnTryFile: btnTryFile, btnPrev: btnPrev, btnNext: btnNext };
    state.mounted = true;
    return true;
  }

  function renderStep(index) {
    var clamped = typeof index === 'number' && isFinite(index) ? Math.floor(index) : 0;
    if (clamped < 0) clamped = 0;
    if (clamped >= STEPS.length) clamped = STEPS.length - 1;
    state.currentStep = clamped;
    if (!ensureMounted()) return;

    var step = getStep(clamped);
    var els = state.els;
    els.brandBadge.textContent = step.badge;
    els.stepCount.textContent = (clamped + 1) + ' / ' + STEPS.length;

    for (var i = 0; i < els.dots.length; i++) {
      var dot = els.dots[i];
      dot.className = 'onb-dot' + (i === clamped ? ' active' : (i < clamped ? ' passed' : ''));
      dot.setAttribute('aria-selected', i === clamped ? 'true' : 'false');
    }

    clearChildren(els.body);
    els.body.appendChild(STAGE_BUILDERS[clamped]());

    var listItems = [];
    for (var b = 0; b < step.bullets.length; b++) {
      listItems.push(el('li', null, renderSegments(step.bullets[b])));
    }
    var copyWrap = el('div', { className: 'onb-copy' }, [
      el('h3', { id: 'onbStepTitle', className: 'onb-title', text: step.title }),
      el('ul', { className: 'onb-list' }, listItems),
    ]);

    var extras = [];
    if (clamped === 0 && typeof state.callbacks.onOpenDemo === 'function') {
      var btnDemo = el('button', { type: 'button', className: 'onb-btn onb-btn-soft', text: '打开示例文档' });
      btnDemo.addEventListener('click', function () { var cb = state.callbacks.onOpenDemo; close(); cb(); });
      extras.push(btnDemo);
    }
    if (clamped === 3 && typeof state.callbacks.onJumpReview === 'function') {
      var btnRev = el('button', { type: 'button', className: 'onb-btn onb-btn-soft', text: '打开子代理审阅队列' });
      btnRev.addEventListener('click', function () { var cb = state.callbacks.onJumpReview; close(); cb(); });
      extras.push(btnRev);
    }
    if (extras.length > 0) {
      copyWrap.appendChild(el('div', { className: 'onb-inline-actions' }, extras));
    }
    els.body.appendChild(copyWrap);

    var isLast = clamped === STEPS.length - 1;
    els.btnPrev.disabled = clamped === 0;
    els.btnNext.textContent = isLast ? '开始使用' : '下一步';

    var showTry = isLast && typeof state.callbacks.onOpenPicker === 'function';
    if (showTry) els.btnTryFile.classList.remove('hidden');
    else els.btnTryFile.classList.add('hidden');
  }

  function clearAutoShow() {
    if (state.autoShowTimer !== null) {
      global.clearTimeout(state.autoShowTimer);
      state.autoShowTimer = null;
    }
  }

  function safeFocus(node) {
    if (!node || typeof node.focus !== 'function') return;
    if (global.parent && global.parent !== global && global.navigator && global.navigator.userActivation && !global.navigator.userActivation.isActive) {
      return;
    }
    try { node.focus({ preventScroll: true }); } catch (_) {
      try { node.focus(); } catch (__) {}
    }
  }

  function isInside(container, target) {
    if (!container || !target) return false;
    if (typeof container.contains === 'function') return container.contains(target);
    var cur = target;
    while (cur) {
      if (cur === container) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function isVisibleFocusable(node, root) {
    if (!node || node.disabled) return false;
    if (typeof node.offsetParent !== 'undefined' && node.offsetParent === null) return false;
    var cur = node;
    while (cur && cur !== root) {
      if (cur.classList && cur.classList.contains('hidden')) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  function getFocusableEls() {
    var modal = state.els.modal;
    if (!modal) return [];
    var raw = [];
    if (typeof modal.querySelectorAll === 'function') {
      raw = modal.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    } else {
      (function walk(n) {
        if (!n) return;
        var tag = (n.tagName || '').toLowerCase();
        var ti = typeof n.getAttribute === 'function' ? n.getAttribute('tabindex') : null;
        if (tag === 'button' || tag === 'a' || tag === 'input' || tag === 'select' || tag === 'textarea' || (ti !== null && ti !== '-1')) {
          raw.push(n);
        }
        var kids = n.children || [];
        for (var i = 0; i < kids.length; i++) walk(kids[i]);
      })(modal);
    }
    var list = [];
    for (var i = 0; i < raw.length; i++) {
      if (raw[i] !== state.els.card && isVisibleFocusable(raw[i], modal)) list.push(raw[i]);
    }
    return list;
  }

  function stopKeyEvent(e) {
    if (typeof e.preventDefault === 'function') e.preventDefault();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  }

  function handleKeydown(e) {
    if (!state.isOpen || !e) return;
    if (e.key === 'Escape') {
      stopKeyEvent(e);
      close();
      return;
    }
    if (e.key === 'Tab') {
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      var focusables = getFocusableEls();
      if (!focusables.length) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        safeFocus(state.els.card);
        return;
      }
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      var active = global.document ? global.document.activeElement : null;
      var inside = isInside(state.els.modal, active);
      if (e.shiftKey) {
        if (!inside || active === first || active === state.els.card) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          safeFocus(last);
        }
      } else if (!inside || active === last) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        safeFocus(first);
      }
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      var chord = typeof e.key === 'string' ? e.key.toLowerCase() : '';
      if (chord === 's' || chord === 'z' || chord === 'enter') {
        stopKeyEvent(e);
      }
      return;
    }
    if (!e.altKey && e.key === 'ArrowRight') {
      stopKeyEvent(e);
      if (state.currentStep < STEPS.length - 1) renderStep(state.currentStep + 1);
    } else if (!e.altKey && e.key === 'ArrowLeft') {
      stopKeyEvent(e);
      if (state.currentStep > 0) renderStep(state.currentStep - 1);
    }
  }

  function bindKeyboardOnce() {
    if (state.keyBound || !global.document || typeof global.document.addEventListener !== 'function') return;
    global.document.addEventListener('keydown', handleKeydown, true);
    state.keyBound = true;
  }

  function open(stepIndex) {
    clearAutoShow();
    if (!ensureMounted()) return;
    bindKeyboardOnce();
    if (!state.isOpen && global.document) {
      var curActive = global.document.activeElement || null;
      state.previousFocus = isInside(state.els.modal, curActive) ? null : curActive;
    }
    renderStep(stepIndex === undefined ? 0 : stepIndex);
    state.els.modal.classList.remove('hidden');
    state.els.modal.setAttribute('aria-hidden', 'false');
    state.isOpen = true;
    safeFocus(state.els.card);
  }

  function close() {
    clearAutoShow();
    markDone();
    var wasOpen = state.isOpen;
    state.isOpen = false;
    if (state.mounted && state.els.modal) {
      state.els.modal.classList.add('hidden');
      state.els.modal.setAttribute('aria-hidden', 'true');
    }
    var prev = state.previousFocus;
    state.previousFocus = null;
    if (wasOpen && prev && !isInside(state.els.modal, prev)) {
      safeFocus(prev);
    }
  }

  function reset() {
    clearAutoShow();
    clearDone();
    state.currentStep = 0;
  }

  function init(opts) {
    var cfg = opts && typeof opts === 'object' ? opts : {};
    if (typeof cfg.isCodexHost === 'boolean') {
      state.hasExplicitCodexFlag = true;
      state.isCodexHost = cfg.isCodexHost;
    } else {
      state.hasExplicitCodexFlag = false;
      state.isCodexHost = Boolean(
        (cfg && cfg.hostMode === 'codex-app')
        || (typeof window !== 'undefined' && window.__WORD_PREVIEW_HOST__ === 'codex-app')
        || (global && global.__WORD_PREVIEW_HOST__ === 'codex-app')
      );
    }
    state.callbacks.onOpenPicker = typeof cfg.onOpenPicker === 'function' ? cfg.onOpenPicker : null;
    state.callbacks.onOpenDemo = typeof cfg.onOpenDemo === 'function' ? cfg.onOpenDemo : null;
    state.callbacks.onJumpReview = typeof cfg.onJumpReview === 'function' ? cfg.onJumpReview : null;
    state.initialized = true;
    ensureMounted();
    bindKeyboardOnce();

    if (cfg.autoShow !== false && !isDone() && !hasNoTutorialParam()) {
      clearAutoShow();
      state.autoShowTimer = global.setTimeout(function () {
        state.autoShowTimer = null;
        if (!isDone()) open(0);
      }, 220);
    }
  }

  global.PaperPaneOnboarding = {
    init: init,
    open: open,
    close: close,
    reset: reset,
    isDone: isDone,
  };
})(typeof window !== 'undefined' ? window : globalThis);
