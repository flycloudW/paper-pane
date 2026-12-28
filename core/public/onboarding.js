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
        ['支持原生 ', { c: '.md' }, ' / ', { c: '.tex' }, ' / ', { c: '.docx' }, ' 文档原位编辑，保存直接写回原文件。'],
        ['可从', { b: '系统文件夹直接拖入' }, '（上半区打开编辑，下半区导入格式模板），或点「', { b: '选择文件 / 粘贴路径打开' }, '」。'],
        ['在空白处按 ', { k: 'Ctrl+V' }, ' 粘贴已复制的本地路径即秒开，无需再按回车。'],
      ],
    },
    {
      badge: '第 2 步 · 纸面编辑、三线表与公式',
      title: '双击直改正文、含公式三线表与公式框',
      bullets: [
        ['单击自由划词复制；', { b: '双击正文、标题或 .docx 三线表单元格' }, '原位直改（未改单元格、边框与 ', { c: '⟦公式k⟧' }, ' 逐字节无损；点 ', { c: '✎' }, ' 展开 LaTeX，输入 ', { c: '$...$' }, ' 自动编译为原生 ', { c: '<m:oMath>' }, '）。'],
        ['单击行内公式芯片或 ', { c: '∑' }, ' 唤出 ', { b: 'Word 式公式框' }, '（自动保留独立公式右对齐编号），编辑态字号字体与纸面排版一致。'],
        ['窄侧栏采用 ', { b: 'A4 等比缩放' }, '（绝不挤窄单行字数）；悬停', { b: '右侧留白' }, '浮出 ', { c: '标记待改' }, ' / ', { c: '改到这里' }, '，不遮挡正文划词。'],
      ],
    },
    {
      badge: '第 3 步 · 拖拽、交叉引用与看图',
      title: '三区拖拽排序/合并 · 交叉引用跳转 · 放大看图',
      bullets: [
        ['拖动左侧 ', { c: '⋮⋮' }, ' 把手：上/下边缘（', { b: '蓝紫线' }, '）无损调序；中间区域（', { b: '翠绿框' }, '）双向合并（上并末尾 / 下并开头，完整保留 ', { c: '.docx' }, ' 公式、加粗与书签）。'],
        ['按住 ', { k: 'Ctrl+左键' }, ' 点击正文引用（', { c: '图 2-1' }, ' / ', { c: '表 2-1' }, ' / ', { c: '式(2-13)' }, ' / ', { c: '[4, 5]' }, '），直跳对应图表、公式或参考文献条目。'],
        ['单击正文插图或对比图打开', { b: '纯白底灯箱' }, '：支持 ', { c: '25%–600%' }, ' 缩放、拖拽平移、', { c: '1:1' }, '、旋转 90° 与 ', { k: '←/→' }, ' 翻图。'],
      ],
    },
    {
      badge: '第 4 步 · 划选直连与原地微调审阅',
      title: '划选直连主对话 + 双击原地微调审阅卡',
      bullets: [
        [{ b: '零按钮划选直连 AI' }, '：划选正文后回主对话说“改一下这段”，AI 自动读取上下文与 ', { c: '.docx' }, ' 公式并出审阅卡（或批量打标点 ', { c: '⚡ 派子代理改' }, '）。'],
        [{ b: '双击 Diff 卡片直接原地微调' }, '，支持逐处改动保留/撤销及 ', { c: '.docx' }, ' 可视化公式 Diff（', { c: '⟦公式k⟧' }, ' / ', { c: '$...$' }, ' 采纳即编译为原生 ', { c: '<m:oMath>' }, '）。'],
        ['右侧', { b: '四色导航轨' }, '（紫提案 / 红标注 / 橙查重 / 青 AI）支持', { b: '多选显示开关' }, '（', { c: '✓ 审阅' }, ' / ', { c: '✓ 查重' }, ' / ', { c: '✓ AI率' }, ' / ', { c: '仅高危' }, ' / ', { c: '全显' }, '）与 ', { k: 'Alt+J/K' }, ' 巡检。'],
      ],
    },
    {
      badge: '第 5 步 · 离线查重与双语 AIGC 体检',
      title: '100% 本地离线查重与双语 AIGC 体检',
      bullets: [
        ['点击顶栏「', { b: '体检' }, '」：', { b: '100% 本地离线推理' }, '（论文绝不出本机）；按需选三档（零下载极速 / 轻快双语 / 高精学术），或本地导入知网 / 维普 / PaperPass 报告。'],
        ['悬停/点击高亮弹出单行动作条：', { c: '忽略本处' }, '（仅此句）/ ', { c: '全篇忽略术语' }, '（可改词）/ ', { c: '✓ 已挂引用' }, ' / ', { c: '⚡ 降重' }, '；右侧筛选开关 ', { b: '0 ms' }, ' 同步纸面高亮。'],
        [{ b: '双击改写时原句常驻编辑框下方' }, '：命中片段与文献原句实时对照；改完保存后，已消除的橙色/青色风险卡自动消失。'],
      ],
    },
    {
      badge: '第 6 步 · 格式体检、书签与时光机',
      title: '格式体检 · 进度书签 · 按块回退时光机',
      bullets: [
        ['顶栏 ', { c: '···' }, ' →「', { b: '论文格式体检' }, '」秒查跳号、孤立图表与中英文混用标点；悬停右侧留白标 ', { c: '改到这里' }, '，底栏点 ', { c: '上次改到' }, ' 一键跳回。'],
        ['每次 AI 修改、拖拽调序或「', { b: '全篇排版' }, '」前自动拍快照（', { c: '.docx' }, ' 逐字节备份），打开「', { b: '历史' }, '」即可按块局部回退。'],
        ['支持', { b: '编辑防打断零重启热更新' }, '；随时点击顶栏右上角 ', { c: '?' }, ' 按钮可重看本教程。'],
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

  var CODEX_STEP6 = {
    badge: STEPS[5].badge,
    title: STEPS[5].title,
    bullets: [
      STEPS[5].bullets[0],
      STEPS[5].bullets[1],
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
      if (index === 5) return CODEX_STEP6;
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
      el('span', { className: 'onb-chip', text: '选择文件 / 粘贴路径打开' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-drop-pair' }, [topZone, bottomZone]),
      pasteBar,
    ]);
  }

  function buildStageStep2() {
    var tbl = el('table', { className: 'onb-mini-tbl', 'aria-label': '含公式三线表示例' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', { text: '方法' }),
          el('th', { text: '核心参数' }),
          el('th', { text: '误差' }),
        ]),
      ]),
      el('tbody', null, [
        el('tr', null, [
          el('td', { text: '基准方案' }),
          el('td', { text: '固定步长' }),
          el('td', { text: '2.14%' }),
        ]),
        el('tr', null, [
          el('td', { text: '改进算法' }),
          el('td', { className: 'is-editing-cell' }, [
            el('span', { className: 'onb-formula-tok', text: '⟦公式1⟧ ✎' }),
          ]),
          el('td', { text: '0.82%' }),
        ]),
      ]),
    ]);
    var paper = el('div', { className: 'onb-paper-mini' }, [
      el('div', { className: 'onb-paper-top' }, [
        el('div', { className: 'onb-spec-bar', text: '📐 A4 等比缩放 · 编辑态字号一致' }),
        el('div', { className: 'onb-margin-pills' }, [
          el('span', { className: 'onb-margin-pill', text: '标记待改' }),
          el('span', { className: 'onb-margin-pill', text: '改到这里' }),
        ]),
      ]),
      tbl,
      el('div', { className: 'onb-protect-row' }, [
        el('span', { className: 'onb-chip onb-chip-accent', text: '∑ Word 式公式框' }),
        el('span', { className: 'onb-chip', text: '$...$ → <m:oMath>' }),
        el('span', { className: 'onb-chip onb-chip-ok', text: '未改单元格零损' }),
      ]),
    ]);
    return el('div', { className: 'onb-stage' }, [paper]);
  }

  function buildStageStep3() {
    var demo = el('div', { className: 'onb-drag-demo' }, [
      el('div', { className: 'onb-drop-line', 'aria-hidden': 'true' }),
      el('div', { className: 'onb-drag-row' }, [
        el('span', { className: 'onb-drag-handle' }, [
          el('span', { className: 'onb-drag-dots', text: '⋮⋮' }),
          '拖至上/下边缘（蓝紫线）',
        ]),
        el('span', { className: 'onb-chip onb-chip-accent', text: '无损调整顺序' }),
      ]),
      el('div', { className: 'onb-drag-row is-merge' }, [
        el('span', { className: 'onb-drag-handle' }, [
          el('span', { className: 'onb-drag-dots', text: '⋮⋮' }),
          '拖至段中（翠绿框）',
        ]),
        el('span', { className: 'onb-chip onb-chip-ok', text: '⊕ 上并末尾 / 下并开头' }),
      ]),
    ]);
    var xrefBar = el('div', { className: 'onb-xref-bar' }, [
      el('span', { className: 'onb-xref-links' }, [
        el('kbd', { className: 'onb-kbd', text: 'Ctrl+左键' }),
        el('span', { className: 'onb-xref-chip', text: '图 2-1' }),
        el('span', { className: 'onb-xref-chip', text: '表 2-1' }),
        el('span', { className: 'onb-xref-chip', text: '式(2-13)' }),
        el('span', { className: 'onb-xref-chip', text: '[4, 5]' }),
      ]),
      el('span', { className: 'onb-chip onb-chip-accent', text: '秒跳定位' }),
    ]);
    var lbBar = el('div', { className: 'onb-lb-bar' }, [
      el('span', { className: 'onb-xref-links' }, [
        el('span', { className: 'onb-lb-swatch', text: '图' }),
        el('strong', { text: '纯白底看图灯箱' }),
      ]),
      el('span', { className: 'onb-chip', text: '25%–600% · 1:1 · 旋转 90° · ←/→' }),
    ]);
    return el('div', { className: 'onb-stage' }, [demo, xrefBar, lbBar]);
  }

  function buildStageStep4() {
    var diffCard = el('div', { className: 'onb-diff-card' }, [
      el('div', { className: 'onb-diff-head' }, [
        el('span', { className: 'onb-chip onb-chip-accent', text: '双击对比区原地微调' }),
        el('span', { className: 'onb-dispatch-pill', text: '⚡ 派子代理改' }),
      ]),
      el('div', { className: 'onb-diff-box' }, [
        el('span', { className: 'onb-del', text: '原表述略显冗长' }),
        el('span', { className: 'onb-add', text: '精炼为学术表述' }),
        el('span', { className: 'onb-formula-tok', text: '⟦公式1⟧' }),
      ]),
      el('div', { className: 'onb-diff-acts' }, [
        el('span', { className: 'onb-mini-act is-ok', text: '✓ 采纳修改' }),
        el('span', { className: 'onb-mini-act is-no', text: '不修改' }),
        el('span', { className: 'onb-mini-act is-redo', text: '打回重改' }),
      ]),
    ]);
    var rail = el('div', { className: 'onb-rail', 'aria-hidden': 'true' }, [
      el('span', { className: 'onb-rail-nav', text: '↑' }),
      el('div', { className: 'onb-rail-ticks' }, [
        el('span', { className: 'onb-tick is-prop' }),
        el('span', { className: 'onb-tick is-tag' }),
        el('span', { className: 'onb-tick is-plag' }),
        el('span', { className: 'onb-tick is-aigc' }),
      ]),
      el('span', { className: 'onb-rail-nav', text: '↓' }),
    ]);
    var filterBar = el('div', { className: 'onb-filter-bar' }, [
      el('span', { className: 'onb-filter-pill is-rev', text: '✓ 审阅' }),
      el('span', { className: 'onb-filter-pill is-plag', text: '✓ 查重' }),
      el('span', { className: 'onb-filter-pill is-aigc', text: '✓ AI率' }),
      el('span', { className: 'onb-filter-pill is-off', text: '仅高危' }),
      el('span', { className: 'onb-filter-all', text: '全显' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-review-wrap' }, [diffCard, rail]),
      filterBar,
    ]);
  }

  function buildStageStep5() {
    var card = el('div', { className: 'onb-integrity-card' }, [
      el('div', { className: 'onb-int-head' }, [
        el('span', { className: 'onb-chip onb-chip-ok', text: '🔒 推理 100% 离线' }),
        el('span', { className: 'onb-int-tiers', text: '零下载极速 · 轻快双语 · 高精学术' }),
      ]),
      el('div', { className: 'onb-int-lines' }, [
        el('span', { className: 'onb-plag-wavy', text: '采用多尺度特征融合策略提升精度' }),
        el('span', { className: 'onb-aigc-pill', text: 'AI 中危' }),
      ]),
      el('div', { className: 'onb-pop-acts' }, [
        el('span', { className: 'onb-pop-pill', text: '忽略本处' }),
        el('span', { className: 'onb-pop-pill', text: '全篇忽略术语' }),
        el('span', { className: 'onb-pop-pill is-cite', text: '✓ 已挂引用' }),
        el('span', { className: 'onb-pop-pill is-rewrite', text: '⚡ 降重' }),
      ]),
    ]);
    var refStrip = el('div', { className: 'onb-ref-strip' }, [
      el('span', { className: 'onb-ref-label', text: '来源原句参考条' }),
      el('span', { className: 'onb-ref-quote', text: '对照文献原句改写，保存后风险卡自动消失' }),
    ]);
    return el('div', { className: 'onb-stage' }, [card, refStrip]);
  }

  function buildStageStep6() {
    var snap1 = el('div', { className: 'onb-snap-item is-featured' }, [
      el('div', { className: 'onb-snap-left' }, [
        el('span', { className: 'onb-snap-dot is-warn' }),
        el('div', null, [
          el('div', { className: 'onb-snap-title', text: 'AI 修改 / 拖拽前自动快照' }),
          el('div', { className: 'onb-snap-meta', text: '打开「历史」支持按块对比与局部回退' }),
        ]),
      ]),
      el('span', { className: 'onb-chip onb-chip-accent', text: '按块回退' }),
    ]);
    var snap2 = el('div', { className: 'onb-snap-item' }, [
      el('div', { className: 'onb-snap-left' }, [
        el('span', { className: 'onb-snap-dot is-ok' }),
        el('div', null, [
          el('div', { className: 'onb-snap-title', text: '全篇排版前 .docx 逐字节备份' }),
          el('div', { className: 'onb-snap-meta', text: '原样留档，防止公式、编号与模板样式丢失' }),
        ]),
      ]),
      el('span', { className: 'onb-chip onb-chip-ok', text: '.docx 原样' }),
    ]);
    var tipBar = el('div', { className: 'onb-paste-bar' }, [
      el('span', null, [el('code', { className: 'onb-code', text: '···' }), ' 论文格式体检 · 底栏 ', el('code', { className: 'onb-code', text: '上次改到' }), ' 一键跳回']),
      el('span', { className: 'onb-chip', text: '? 随时重看教程' }),
    ]);
    return el('div', { className: 'onb-stage' }, [
      el('div', { className: 'onb-timeline' }, [snap1, snap2]),
      tipBar,
    ]);
  }

  var STAGE_BUILDERS = [
    buildStageStep1,
    buildStageStep2,
    buildStageStep3,
    buildStageStep4,
    buildStageStep5,
    buildStageStep6,
  ];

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
