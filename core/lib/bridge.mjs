import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  CORE_DIR, ENGINE_DIR, atomicWriteFileSync, canonicalPythonKey, detectCapabilities,
  detectPython, invalidatePythonCache, openFileWithSystem, probePythonCandidate,
  resolveDataDir, resolveDataPaths, validatePythonExecutablePath,
} from './env.mjs';
import { cleanAssetRelPath, isDocxPath, withFileLock } from './figure-tags.mjs';

const BUILTIN_IDS = new Set(['cn-thesis', 'cn-thesis-20pt', 'clean-report', 'academic-en-default']);
const ALLOWED_SPEC_KEYS = new Set([
  'name', 'description',
  'margin_top_cm', 'margin_bottom_cm', 'margin_left_cm', 'margin_right_cm',
  'body_font_cn', 'body_font_en', 'body_size_pt',
  'line_spacing_type', 'line_spacing_val', 'first_line_indent_chars',
  'space_before_pt', 'space_after_pt',
  'h1', 'h2', 'h3', 'three_line_table', 'table_size_pt', 'page_number', 'header_text',
]);
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '__pycache__', '.venv', 'venv', '_envs',
  'cache', 'dist', 'build', '.next', '.idea', '.vscode',
]);

const BASE_SPEC = {
  id: 'cn-thesis',
  name: '通用中文学位论文（1.5倍行距）',
  description: 'A4、小四宋体+Times New Roman、1.5倍行距、首行缩进2字符、黑体三/四/小四标题、三线表与居中页码',
  kind: 'spec',
  margin_top_cm: 2.54, margin_bottom_cm: 2.54, margin_left_cm: 3.17, margin_right_cm: 3.17,
  body_font_cn: 'SimSun', body_font_en: 'Times New Roman', body_size_pt: 12.0,
  line_spacing_type: 'multiple', line_spacing_val: 1.5, first_line_indent_chars: 2.0,
  space_before_pt: 0.0, space_after_pt: 0.0,
  h1: { font_cn: 'SimHei', font_en: 'Times New Roman', size_pt: 16.0, bold: true, align: 'center', space_before_pt: 18.0, space_after_pt: 12.0 },
  h2: { font_cn: 'SimHei', font_en: 'Times New Roman', size_pt: 14.0, bold: true, align: 'left', space_before_pt: 12.0, space_after_pt: 6.0 },
  h3: { font_cn: 'SimHei', font_en: 'Times New Roman', size_pt: 12.0, bold: true, align: 'left', space_before_pt: 6.0, space_after_pt: 4.0 },
  three_line_table: true, table_size_pt: 10.5, page_number: true, header_text: '',
};

const BUILTIN_JSON_SPECS = [
  BASE_SPEC,
  {
    ...BASE_SPEC,
    id: 'cn-thesis-20pt',
    name: '工科硕论紧凑版（固定值20磅）',
    description: 'A4、上下左右2.5cm、小四宋体+Times New Roman、固定值20磅行距、首行缩进2字符、三线表',
    margin_top_cm: 2.5, margin_bottom_cm: 2.5, margin_left_cm: 2.5, margin_right_cm: 2.5,
    line_spacing_type: 'exact', line_spacing_val: 20.0,
  },
  {
    ...BASE_SPEC,
    id: 'clean-report',
    name: '科研汇报 / 简洁文档',
    description: 'A4、微软雅黑+Calibri、1.25倍行距、无首行缩进、段后6磅、三线表',
    margin_top_cm: 2.2, margin_bottom_cm: 2.2, margin_left_cm: 2.4, margin_right_cm: 2.4,
    body_font_cn: 'Microsoft YaHei', body_font_en: 'Calibri', body_size_pt: 10.5,
    line_spacing_type: 'multiple', line_spacing_val: 1.25, first_line_indent_chars: 0.0, space_after_pt: 6.0,
    h1: { font_cn: 'Microsoft YaHei', font_en: 'Calibri', size_pt: 16.0, bold: true, align: 'left', space_before_pt: 14.0, space_after_pt: 8.0 },
    h2: { font_cn: 'Microsoft YaHei', font_en: 'Calibri', size_pt: 13.0, bold: true, align: 'left', space_before_pt: 10.0, space_after_pt: 6.0 },
    h3: { font_cn: 'Microsoft YaHei', font_en: 'Calibri', size_pt: 11.5, bold: true, align: 'left', space_before_pt: 6.0, space_after_pt: 4.0 },
  },
  {
    ...BASE_SPEC,
    id: 'academic-en-default',
    name: '通用英文期刊论文默认（无模板开箱版）',
    description: '无学校/期刊模板时的默认英文学术规范：A4、2.0cm 边距、Times New Roman 10.5pt、1.15 倍行距、无缩进、三线表',
    margin_top_cm: 2.0, margin_bottom_cm: 2.0, margin_left_cm: 2.0, margin_right_cm: 2.0,
    body_font_cn: 'SimSun', body_font_en: 'Times New Roman', body_size_pt: 10.5,
    line_spacing_type: 'multiple', line_spacing_val: 1.15, first_line_indent_chars: 0.0, space_after_pt: 4.0,
    h1: { font_cn: 'SimHei', font_en: 'Times New Roman', size_pt: 14.0, bold: true, align: 'left', space_before_pt: 12.0, space_after_pt: 6.0 },
    h2: { font_cn: 'SimHei', font_en: 'Times New Roman', size_pt: 12.0, bold: true, align: 'left', space_before_pt: 10.0, space_after_pt: 4.0 },
    h3: { font_cn: 'SimHei', font_en: 'Times New Roman', size_pt: 10.5, bold: true, align: 'left', space_before_pt: 6.0, space_after_pt: 3.0 },
  },
];

function slugifyId(name) {
  const clean = String(name || 'preset').trim().replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 32);
  const hash = createHash('md5').update(String(Date.now()) + name).digest('hex').slice(0, 6);
  return `custom_${clean || 'fmt'}_${hash}`;
}

function defaultScanRoots() {
  const envRoots = String(process.env.MD_WORD_PREVIEW_SCAN_ROOTS || '').trim();
  const list = envRoots
    ? envRoots.split(process.platform === 'win32' ? ';' : ':').map((s) => s.trim()).filter(Boolean)
    : [];
  const cwd = process.cwd();
  if (cwd && !list.includes(cwd)) list.push(cwd);
  return list;
}

export function normalizeRawPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/&amp;/g, '&').replace(/^["'<]+|["'>]+$/g, '').trim();
  const mdLink = s.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  if (mdLink) s = mdLink[1].trim();
  const attrMatch = s.match(/(?:href|data-uri|data-path|data-href)=["']([^"']+)["']/i);
  if (attrMatch) s = attrMatch[1].trim();
  s = s.split(/\r?\n/).find((ln) => ln.trim() && !ln.trim().startsWith('#')) || s;
  s = s.trim();
  if (/^(?:file|vscode-file|antigravity):\/\//i.test(s)) {
    s = s.replace(/[#?].*$/, '');
    try { s = decodeURIComponent(s); } catch {}
    s = s.replace(/^vscode-file:\/\/vscode-app\/?/i, '');
    s = s.replace(/^antigravity:\/\/file\/?/i, '');
    s = s.replace(/^file:\/\/(?:localhost)?\/?/i, '');
    if (process.platform === 'win32') {
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
      s = s.replace(/\//g, '\\');
    } else if (!s.startsWith('/')) {
      s = `/${s}`;
    }
  } else {
    s = s.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  }
  return s.trim();
}

export function extractMarkdownImageRefs(mdText) {
  const refs = [];
  const seen = new Set();
  const text = String(mdText || '');
  const mdRe = /!\[[^\]]*\]\((<[^>]+>|(?:[^()]|\([^)]*\))+?)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  let m;
  while ((m = mdRe.exec(text)) !== null) {
    const rel = cleanAssetRelPath(m[1]);
    if (rel && !/^https?:|^data:/i.test(rel) && !seen.has(rel)) { seen.add(rel); refs.push(rel); }
  }
  const htmlRe = /<img\b[^>]*?\bsrc=["']([^"']+)["']/gi;
  while ((m = htmlRe.exec(text)) !== null) {
    const rel = cleanAssetRelPath(m[1]);
    if (rel && !/^https?:|^data:/i.test(rel) && !seen.has(rel)) { seen.add(rel); refs.push(rel); }
  }
  const texRe = /\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;
  while ((m = texRe.exec(text)) !== null) {
    const rel = cleanAssetRelPath(m[1]);
    if (rel && !/^https?:|^data:/i.test(rel) && !seen.has(rel)) { seen.add(rel); refs.push(rel); }
  }
  return refs;
}

const PROBE_IMG_EXTS = ['', '.png', '.svg', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];

export function resolveResourceCandidate(baseDir, rel) {
  const dirs = [baseDir, join(baseDir, 'images'), join(baseDir, 'assets'), join(baseDir, 'figs'), join(baseDir, 'figures')];
  const hasExt = /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i.test(String(rel || ''));
  const exts = hasExt ? [''] : PROBE_IMG_EXTS;
  for (const d of dirs) {
    for (const ext of exts) {
      const cand = resolve(d, `${rel}${ext}`);
      if (existsSync(cand)) return cand;
    }
  }
  return resolve(baseDir, rel);
}

function cleanPythonPathInput(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizePathKey(p) {
  return canonicalPythonKey(p);
}

export function createBridge({ dataDir = '', pythonOverride = '', renderBackend = '' } = {}) {
  const paths = resolveDataPaths(resolveDataDir(dataDir));
  const preferredBackend = String(renderBackend || process.env.MD_WORD_PREVIEW_RENDER_BACKEND || 'auto').trim();
  let cachedCaps = null;
  let lastStateStamp = null;
  let lastObservedPythonPath = '';
  let renderChain = Promise.resolve();

  function readStateStamp() {
    try {
      if (!existsSync(paths.statePath)) return 'missing';
      const st = statSync(paths.statePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'missing';
    }
  }

  function syncStatePythonWatcher() {
    const stamp = readStateStamp();
    if (lastStateStamp === null) {
      lastStateStamp = stamp;
      lastObservedPythonPath = loadState().pythonPath || '';
      return false;
    }
    if (stamp === lastStateStamp) return false;
    lastStateStamp = stamp;
    const curPy = loadState().pythonPath || '';
    if (curPy !== lastObservedPythonPath) {
      lastObservedPythonPath = curPy;
      cachedCaps = null;
      invalidatePythonCache();
      return true;
    }
    return false;
  }

  function getCapabilities(refresh = false) {
    const stateChanged = syncStatePythonWatcher();
    if (!cachedCaps || refresh || stateChanged) {
      if (refresh || stateChanged) invalidatePythonCache();
      cachedCaps = detectCapabilities(pythonOverride, {
        dataDir: paths.dataDir,
        statePath: paths.statePath,
        forceRefresh: Boolean(refresh),
      });
    }
    return cachedCaps;
  }

  function runPython(scriptName, args = [], stdinData = '', timeoutMs = 150000) {
    syncStatePythonWatcher();
    const py = detectPython(pythonOverride, { dataDir: paths.dataDir, statePath: paths.statePath });
    if (!py.ok) {
      return Promise.reject(Object.assign(
        new Error('未检测到可用 Python 环境，请在顶部提示条指定 Python 路径或设置环境变量 MD_WORD_PREVIEW_PYTHON'),
        { code: 'PYTHON_MISSING', statusCode: 503 },
      ));
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const scriptPath = join(ENGINE_DIR, scriptName);
      const child = spawn(py.command, [...py.prefixArgs, scriptPath, ...args], {
        cwd: CORE_DIR,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          if (process.platform === 'win32' && child.pid) {
            spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, timeout: 4000 });
          } else {
            child.kill('SIGKILL');
          }
        } catch {}
        rejectPromise(new Error(`Python 渲染进程 ${scriptName} 超时（>${Math.round(timeoutMs / 1000)}s），已强制终止`));
      }, timeoutMs);
      const out = [];
      const err = [];
      child.stdout.on('data', (c) => out.push(c));
      child.stderr.on('data', (c) => err.push(c));
      child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); rejectPromise(e); } });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = Buffer.concat(out).toString('utf8').trim();
        const stderr = Buffer.concat(err).toString('utf8').trim();
        if (code !== 0) {
          try {
            const parsed = JSON.parse(stdout);
            if (parsed && parsed.error) {
              const e = new Error(parsed.error);
              if (Number.isInteger(parsed.statusCode) && parsed.statusCode >= 400 && parsed.statusCode < 600) {
                e.statusCode = parsed.statusCode;
              }
              if (parsed.locked) e.statusCode = 423;
              if (parsed.conflict) { e.statusCode = 409; e.data = parsed; }
              return rejectPromise(e);
            }
          } catch {}
          if (/No module named ['"]lxml['"]/i.test(stderr)) {
            return rejectPromise(Object.assign(
              new Error('当前 Python 环境缺少 lxml 依赖，无法解析或编辑 Word (.docx) 文档。请在顶部提示条切换含 lxml 的 Python 路径，或执行 pip install lxml。'),
              { code: 'PYTHON_LXML_MISSING', statusCode: 503 },
            ));
          }
          return rejectPromise(new Error(stderr || stdout || `python exited with ${code}`));
        }
        try {
          resolvePromise(stdout ? JSON.parse(stdout) : {});
        } catch {
          rejectPromise(new Error(`Invalid JSON from ${scriptName}: ${stdout.slice(0, 200)}`));
        }
      });
      if (stdinData) child.stdin.write(stdinData, 'utf8');
      child.stdin.end();
    });
  }

  async function ensureInit({ caps = null } = {}) {
    mkdirSync(paths.presetsDir, { recursive: true });
    mkdirSync(paths.cacheDir, { recursive: true });
    for (const preset of BUILTIN_JSON_SPECS) {
      const jp = join(paths.presetsDir, `${preset.id}.json`);
      if (!existsSync(jp)) atomicWriteFileSync(jp, JSON.stringify(preset, null, 2), 'utf8');
    }
    const resolvedCaps = caps || getCapabilities(true);
    if (resolvedCaps.python && resolvedCaps.pandoc && resolvedCaps.lxml) {
      try {
        await runPython('format_builder.py', ['init-presets', paths.presetsDir]);
      } catch (err) {
        console.warn('[md-word-preview] init-presets skipped:', err.message);
      }
    }
  }

  function loadState() {
    const fallback = {
      lastFile: '',
      lastPresetId: 'cn-thesis',
      scanRoots: defaultScanRoots(),
      autoRefresh: true,
      dpi: 150,
      pythonPath: '',
    };
    try {
      if (!existsSync(paths.statePath)) return fallback;
      const parsed = JSON.parse(readFileSync(paths.statePath, 'utf8'));
      const merged = { ...fallback, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
      if (!Array.isArray(merged.scanRoots)) merged.scanRoots = fallback.scanRoots;
      if (typeof merged.pythonPath !== 'string') merged.pythonPath = '';
      return merged;
    } catch {
      return fallback;
    }
  }

  function saveState(patch) {
    const src = patch && typeof patch === 'object' ? patch : {};
    const cleanPatch = {};
    if (typeof src.lastFile === 'string') cleanPatch.lastFile = src.lastFile;
    if (typeof src.lastPresetId === 'string') cleanPatch.lastPresetId = src.lastPresetId;
    if (Array.isArray(src.scanRoots)) cleanPatch.scanRoots = src.scanRoots.filter((s) => typeof s === 'string' && s.trim()).slice(0, 12);
    if (typeof src.autoRefresh === 'boolean') cleanPatch.autoRefresh = src.autoRefresh;
    if (Number.isFinite(Number(src.dpi))) cleanPatch.dpi = Math.max(72, Math.min(600, Math.round(Number(src.dpi))));
    if (typeof src.pythonPath === 'string') {
      if (src.pythonPath.includes('\0')) {
        throw Object.assign(new Error('pythonPath 不能包含空字节'), { statusCode: 400 });
      }
      const cleanedPy = cleanPythonPathInput(src.pythonPath);
      if (cleanedPy.length > 1024) {
        throw Object.assign(new Error('pythonPath 长度不能超过 1024 个字符'), { statusCode: 400 });
      }
      cleanPatch.pythonPath = cleanedPy;
    }
    return withFileLock(paths.statePath, () => {
      const cur = loadState();
      const prevPy = typeof cur.pythonPath === 'string' ? cur.pythonPath : '';
      const next = { ...cur, ...cleanPatch };
      if (typeof cleanPatch.lastFile === 'string' && cleanPatch.lastFile.trim()) {
        const dir = dirname(resolve(cleanPatch.lastFile));
        const prevDirs = Array.isArray(cur.recentDirs) ? cur.recentDirs : [];
        next.recentDirs = [dir, ...prevDirs.filter((d) => d && d.toLowerCase() !== dir.toLowerCase())].slice(0, 16);
      }
      atomicWriteFileSync(paths.statePath, JSON.stringify(next, null, 2), 'utf8');
      const nextPy = typeof next.pythonPath === 'string' ? next.pythonPath : '';
      const pyChanged = (Object.prototype.hasOwnProperty.call(cleanPatch, 'pythonPath') && cleanPatch.pythonPath !== prevPy)
        || (lastStateStamp !== null && nextPy !== lastObservedPythonPath);
      lastStateStamp = readStateStamp();
      lastObservedPythonPath = nextPy;
      if (pyChanged) {
        invalidatePythonCache();
        cachedCaps = null;
      }
      return next;
    });
  }

  function configurePythonPath({ pythonPath, action = '' } = {}) {
    const rawAction = action === undefined || action === null ? '' : action;
    if (typeof rawAction !== 'string') {
      throw Object.assign(new Error(`不支持的操作类型: ${action}`), { statusCode: 400 });
    }
    const act = rawAction.trim().toLowerCase();
    if (act !== '' && act !== 'set' && act !== 'redetect' && act !== 'clear') {
      throw Object.assign(new Error(`不支持的操作类型: ${action}`), { statusCode: 400 });
    }
    if (act === 'redetect' || (pythonPath === undefined && !act)) {
      invalidatePythonCache();
      const capabilities = getCapabilities(true);
      return { ok: true, capabilities, state: loadState() };
    }
    if (act === 'clear') {
      const state = saveState({ pythonPath: '' });
      invalidatePythonCache();
      const capabilities = getCapabilities(true);
      return { ok: true, cleared: true, capabilities, state };
    }
    if (typeof pythonPath !== 'string') {
      throw Object.assign(new Error('pythonPath 必须为字符串'), { statusCode: 400 });
    }
    if (pythonPath.includes('\0') || /[\r\n]/.test(pythonPath)) {
      throw Object.assign(new Error('Python 路径不能包含空字节或换行符'), { statusCode: 400 });
    }
    if (pythonPath.length > 1024) {
      throw Object.assign(new Error('pythonPath 长度不能超过 1024 个字符'), { statusCode: 400 });
    }
    const cleaned = cleanPythonPathInput(pythonPath);
    if (cleaned === '') {
      const state = saveState({ pythonPath: '' });
      invalidatePythonCache();
      const capabilities = getCapabilities(true);
      return { ok: true, cleared: true, capabilities, state };
    }
    let dataDirReal = resolve(paths.dataDir);
    try { dataDirReal = realpathSync(paths.dataDir); } catch {}
    const v = validatePythonExecutablePath(cleaned, {
      dataDir: paths.dataDir,
      dataDirReal,
      requireExists: true,
    });
    if (!v.ok) {
      throw Object.assign(new Error(v.error), { statusCode: 400 });
    }
    const abs = v.abs;
    const probe = probePythonCandidate(abs, []);
    if (!probe || !probe.ok) {
      throw Object.assign(new Error(`指定的 Python 无法正常运行或不是有效的 Python 3 解释器: ${abs}`), { statusCode: 400 });
    }
    const state = saveState({ pythonPath: abs });
    invalidatePythonCache();
    const capabilities = getCapabilities(true);
    const overriddenByEnv = Boolean(
      capabilities.pythonLockedByEnv
      && normalizePathKey(capabilities.pythonExecutable) !== normalizePathKey(probe.executable),
    );
    return { ok: true, pythonPath: abs, probe, capabilities, state, overriddenByEnv };
  }

  function listPresets() {
    mkdirSync(paths.presetsDir, { recursive: true });
    const files = readdirSync(paths.presetsDir).filter((f) => f.endsWith('.json'));
    const items = [];
    for (const f of files) {
      try {
        const obj = JSON.parse(readFileSync(join(paths.presetsDir, f), 'utf8'));
        const id = obj.id || basename(f, '.json');
        const docxPath = join(paths.presetsDir, `${id}.docx`);
        items.push({ ...obj, id, builtin: BUILTIN_IDS.has(id), hasDocx: existsSync(docxPath) });
      } catch {}
    }
    items.sort((a, b) =>
      Number(Boolean(b.builder_script)) - Number(Boolean(a.builder_script)) ||
      Number(b.builtin) - Number(a.builtin) ||
      String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-CN'));
    return items;
  }

  async function saveSpecPreset(specInput) {
    const raw = specInput && typeof specInput === 'object' ? specInput : {};
    const rawId = String(raw.id || '').trim();
    const safeExisting = /^[a-zA-Z0-9_\u4e00-\u9fa5-]{1,64}$/.test(rawId) && !BUILTIN_IDS.has(rawId.toLowerCase()) ? rawId : '';
    const id = safeExisting || slugifyId(raw.name || '自定义格式');
    const filtered = {};
    for (const k of ALLOWED_SPEC_KEYS) {
      if (raw[k] !== undefined) filtered[k] = raw[k];
    }
    const spec = { ...BASE_SPEC, ...filtered, id, kind: 'spec' };
    const jsonPath = resolve(paths.presetsDir, `${id}.json`);
    const docxPath = resolve(paths.presetsDir, `${id}.docx`);
    const relJson = relative(paths.presetsDir, jsonPath);
    if (relJson.startsWith('..') || isAbsolute(relJson)) {
      throw new Error('非法预设 ID');
    }
    const caps = getCapabilities();
    let hasDocx = false;
    if (caps.python && caps.pandoc && caps.lxml) {
      await runPython('format_builder.py', ['build-preset', docxPath], JSON.stringify(spec));
      hasDocx = existsSync(docxPath);
    }
    atomicWriteFileSync(jsonPath, JSON.stringify(spec, null, 2), 'utf8');
    return { ...spec, builtin: false, hasDocx };
  }

  function importDocxPreset({ name, description, sourcePath, base64Data }) {
    if (!name || !String(name).trim()) throw new Error('请填写预设名称');
    const id = slugifyId(name);
    const docxPath = join(paths.presetsDir, `${id}.docx`);
    if (base64Data) {
      const buf = Buffer.from(base64Data, 'base64');
      if (buf.length < 100 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        throw new Error('上传的文件不是有效的 .docx 模板');
      }
      atomicWriteFileSync(docxPath, buf, null);
    } else if (sourcePath) {
      const abs = resolve(sourcePath);
      if (!existsSync(abs) || extname(abs).toLowerCase() !== '.docx') {
        throw new Error(`找不到有效的 .docx 文件: ${abs}`);
      }
      copyFileSync(abs, docxPath);
    } else {
      throw new Error('请提供本地 .docx 路径或上传模板文件');
    }
    const meta = {
      id,
      name: String(name).trim(),
      description: String(description || '从自定义 Word (.docx) 模板导入').trim(),
      kind: 'docx',
      sourcePath: sourcePath || '',
    };
    atomicWriteFileSync(join(paths.presetsDir, `${id}.json`), JSON.stringify(meta, null, 2), 'utf8');
    return { ...meta, builtin: false, hasDocx: true };
  }

  async function importLatexPreset({ name, description, sourcePath, fileName, base64Data }) {
    const label = String(name || '').trim() || (fileName ? basename(fileName, extname(fileName)) : (sourcePath ? basename(sourcePath, extname(sourcePath)) : ''));
    if (!label) throw new Error('请填写 LaTeX 期刊模板名称');
    const id = slugifyId(label);
    const tplDir = join(paths.presetsDir, `${id}_tex`);
    let srcFile = '';
    let tmpDir = '';
    try {
      if (base64Data) {
        const cleanExt = extname(String(fileName || '.tex')).toLowerCase();
        if (!['.tex', '.cls', '.sty', '.zip'].includes(cleanExt)) {
          throw new Error(`仅支持 .tex / .cls / .zip 模板文件（收到: ${cleanExt}）`);
        }
        tmpDir = mkdtempSync(join(paths.cacheDir, 'tex_imp_'));
        srcFile = join(tmpDir, `upload${cleanExt}`);
        atomicWriteFileSync(srcFile, Buffer.from(base64Data, 'base64'), null);
      } else if (sourcePath) {
        srcFile = resolve(sourcePath);
        if (!existsSync(srcFile)) throw new Error(`找不到 LaTeX 模板文件: ${srcFile}`);
      } else {
        throw new Error('请上传或填写本地 .tex / .cls / .zip 模板路径');
      }
      const parsed = await runPython('latex_template.py', ['import', srcFile, tplDir, label]);
      const meta = {
        ...BASE_SPEC,
        ...(parsed.spec || {}),
        id,
        name: label,
        description: String(description || (parsed.spec && parsed.spec.description) || '导入自期刊 LaTeX 模板').trim(),
        kind: 'latex',
        latexMeta: parsed.latexMeta || {},
        matched_notes: parsed.matched_notes || [],
      };
      atomicWriteFileSync(join(paths.presetsDir, `${id}.json`), JSON.stringify(meta, null, 2), 'utf8');
      return { ...meta, builtin: false, hasDocx: false };
    } finally {
      if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    }
  }

  async function exportTexFile({ mdPath, presetId, exportPath }) {
    const absMd = resolve(mdPath);
    const target = exportPath
      ? resolve(exportPath)
      : join(dirname(absMd), `${basename(absMd, extname(absMd))}.tex`);
    if (extname(target).toLowerCase() !== '.tex') {
      throw Object.assign(new Error('导出目标路径必须以 .tex 结尾'), { statusCode: 400 });
    }
    const presets = listPresets();
    const preset = presets.find((p) => p.id === presetId) || presets[0] || BASE_SPEC;
    const tplDir = (preset && preset.kind === 'latex') ? join(paths.presetsDir, `${preset.id}_tex`) : '';
    const mainRel = (preset && preset.latexMeta && preset.latexMeta.mainTex) || '';
    return runPython('latex_template.py', ['export-md'], JSON.stringify({
      md_path: absMd,
      out_tex_path: target,
      template_dir: tplDir && existsSync(tplDir) ? tplDir : '',
      main_tex_rel: mainRel,
      spec: preset,
    }));
  }

  function deletePreset(id) {
    const safe = String(id || '').trim();
    if (!/^[a-zA-Z0-9_\u4e00-\u9fa5-]{1,64}$/.test(safe)) {
      throw Object.assign(new Error('非法预设 ID'), { statusCode: 400 });
    }
    if (BUILTIN_IDS.has(safe.toLowerCase())) throw Object.assign(new Error('内置预设不可删除'), { statusCode: 400 });
    rmSync(join(paths.presetsDir, `${safe}.json`), { force: true });
    rmSync(join(paths.presetsDir, `${safe}.docx`), { force: true });
    rmSync(join(paths.presetsDir, `${safe}_tex`), { recursive: true, force: true });
    return { ok: true, id: safe };
  }

  function scanMarkdownFiles(roots, query = '', limit = 120) {
    const results = [];
    const seen = new Set();
    const q = String(query || '').trim().toLowerCase();
    const deadline = Date.now() + 280;
    let visited = 0;
    const maxVisited = 3000;
    const queue = [];

    for (const r of roots) {
      if (r && existsSync(r)) queue.push({ dir: resolve(r), depth: 0 });
    }
    while (queue.length > 0 && visited < maxVisited && Date.now() <= deadline) {
      const { dir, depth } = queue.shift();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        visited++;
        if (visited >= maxVisited || Date.now() > deadline) break;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          if (depth < 4 && !SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
            queue.push({ dir: full, depth: depth + 1 });
          }
        } else if (ent.isFile() && /\.(md|markdown|tex|docx)$/i.test(ent.name) && !ent.name.startsWith('~$')) {
          const key = process.platform === 'linux' ? full : full.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          if (q && !full.toLowerCase().includes(q)) continue;
          try {
            const st = statSync(full);
            results.push({ path: full, name: ent.name, dir: dirname(full), mtimeMs: st.mtimeMs, size: st.size });
          } catch {}
        }
      }
    }
    results.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return results.slice(0, limit);
  }

  function pruneCache(keepCount = 4) {
    try {
      if (!existsSync(paths.cacheDir)) return;
      const dirs = readdirSync(paths.cacheDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^[a-f0-9]{8,32}$/.test(d.name))
        .map((d) => {
          const full = join(paths.cacheDir, d.name);
          return { full, mtimeMs: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const old of dirs.slice(keepCount)) {
        rmSync(old.full, { recursive: true, force: true });
      }
    } catch {}
  }

  function renderWithCache({ mdPath, presetId, dpi = 150, force = false, backend = '' }) {
    const absMd = resolve(mdPath);
    if (!existsSync(absMd)) throw new Error(`找不到 Markdown 文件: ${absMd}`);
    const presets = listPresets();
    const preset = presets.find((p) => p.id === presetId) || presets[0];
    if (!preset) throw new Error('未找到可用格式预设');
    const safeDpi = Math.max(72, Math.min(600, Math.round(Number(dpi) || 150)));

    const refDocx = join(paths.presetsDir, `${preset.id}.docx`);
    const mdBuf = readFileSync(absMd);
    const isDocx = isDocxPath(absMd);
    const imgParts = [];
    if (!isDocx) {
      const mdText = mdBuf.toString('utf8');
      const baseDir = dirname(absMd);
      for (const rel of extractMarkdownImageRefs(mdText)) {
        try {
          const ist = statSync(resolveResourceCandidate(baseDir, rel));
          imgParts.push(`${rel}:${Math.round(ist.mtimeMs)}:${ist.size}`);
        } catch {
          imgParts.push(`${rel}:0:0`);
        }
      }
    }
    const stampTarget = preset.builder_script ? preset.builder_script : refDocx;
    const presetStat = stampTarget && existsSync(stampTarget) ? statSync(stampTarget).mtimeMs : 0;
    const activeBackend = backend || preferredBackend;
    const pathKey = process.platform === 'linux' ? absMd : absMd.toLowerCase();
    const cacheKey = createHash('sha1')
      .update(pathKey)
      .update(mdBuf)
      .update(imgParts.join('\n'))
      .update(JSON.stringify(preset))
      .update(String(presetStat))
      .update(String(safeDpi))
      .update(String(activeBackend))
      .digest('hex')
      .slice(0, 16);

    const outDir = join(paths.cacheDir, cacheKey);
    const metaPath = join(outDir, 'meta.json');
    if (!force && existsSync(metaPath)) {
      try {
        const cached = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (cached.ok && cached.page_count > 0 && existsSync(join(outDir, cached.pages[0].file))) {
          return Promise.resolve({ ...cached, cacheKey, cached: true, preset });
        }
      } catch {}
    }

    const job = renderChain.then(async () => {
      const payload = {
        md_path: absMd,
        reference_docx: existsSync(refDocx) ? refDocx : '',
        spec: preset,
        out_dir: outDir,
        dpi: safeDpi,
        backend: activeBackend,
      };
      const result = await runPython('render_word.py', [], JSON.stringify(payload));
      const enriched = { ...result, cacheKey, cached: false, preset };
      atomicWriteFileSync(metaPath, JSON.stringify(enriched, null, 2), 'utf8');
      pruneCache(4);
      return enriched;
    });
    renderChain = job.catch(() => {});
    return job;
  }

  async function exportDocxFile({ mdPath, presetId, exportPath, openInWord = false }) {
    const absMd = resolve(mdPath);
    if (isDocxPath(absMd) && !exportPath && openInWord) {
      const opened = openFileWithSystem(absMd);
      return { ok: true, docx_path: absMd, opened, timings_ms: { total: 0 } };
    }
    const target = exportPath
      ? resolve(exportPath)
      : join(dirname(absMd), `${basename(absMd, extname(absMd))}${isDocxPath(absMd) ? '_副本' : ''}.docx`);
    if (extname(target).toLowerCase() !== '.docx') {
      throw Object.assign(new Error('导出目标路径必须以 .docx 结尾'), { statusCode: 400 });
    }
    const presets = listPresets();
    const preset = presets.find((p) => p.id === presetId) || presets[0];
    if (!preset) throw new Error('未找到可用格式预设');
    const refDocx = join(paths.presetsDir, `${preset.id}.docx`);
    mkdirSync(paths.cacheDir, { recursive: true });
    const outDir = mkdtempSync(join(paths.cacheDir, 'export_'));
    try {
      const payload = {
        md_path: absMd,
        reference_docx: existsSync(refDocx) ? refDocx : '',
        spec: preset,
        out_dir: outDir,
        export_only: true,
        export_path: target,
        backend: preferredBackend,
      };
      const result = await runPython('render_word.py', [], JSON.stringify(payload));
      const opened = openInWord ? openFileWithSystem(target) : false;
      return { ok: true, docx_path: target, opened, timings_ms: result.timings_ms };
    } finally {
      try { rmSync(outDir, { recursive: true, force: true }); } catch {}
    }
  }

  const ALLOWED_DROP_EXTS = new Set(['.md', '.markdown', '.tex', '.docx', '.cls', '.sty', '.zip', '.txt', '.json']);
  const dataDirAbs = resolve(paths.dataDir);
  const isInsideDataDir = (p) => {
    const raw = String(p ?? '');
    const trimmed = raw.trim();
    if (raw.includes('\0') || /^[\\/]{2}[?.][\\/]/.test(trimmed)) return true;
    const baseCmp = process.platform === 'win32' ? dataDirAbs.toLowerCase() : dataDirAbs;
    const targetCmp = process.platform === 'win32' ? resolve(trimmed).toLowerCase() : resolve(trimmed);
    const rel = relative(baseCmp, targetCmp);
    const isOutside = /^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel);
    return !rel || !isOutside;
  };
  const isAllowedDropFile = (p) => {
    try {
      const abs = resolve(p);
      if (isInsideDataDir(abs)) return false;
      if (!ALLOWED_DROP_EXTS.has(extname(abs).toLowerCase())) return false;
      return existsSync(abs) && statSync(abs).isFile();
    } catch { return false; }
  };

  function expandDropCandidates(items) {
    const out = [];
    for (const rawItem of items.slice(0, 48)) {
      if (!rawItem || out.length >= 64) continue;
      const s = String(rawItem).trim().slice(0, 4096);
      if (!s) continue;
      if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
        try {
          const parsed = JSON.parse(s);
          const arr = Array.isArray(parsed) ? parsed.slice(0, 24) : [parsed];
          for (const entry of arr) {
            if (typeof entry === 'string') out.push(entry);
            else if (entry && typeof entry === 'object') {
              for (const k of ['resource', 'fsPath', 'path', 'uri', 'url', 'filePath']) {
                const v = entry[k];
                if (typeof v === 'string') out.push(v);
                else if (v && typeof v === 'object') {
                  if (typeof v.fsPath === 'string') out.push(v.fsPath);
                  else if (typeof v.path === 'string') out.push(v.path);
                }
              }
            }
          }
          continue;
        } catch {}
      }
      out.push(s);
    }
    return out;
  }

  function extractDropFileName(rawStr) {
    const s = String(rawStr || '').slice(0, 2048);
    const parts = s.split(/[\\/\r\n\t"'<>()[\]]+/);
    for (let i = parts.length - 1; i >= 0; i--) {
      const seg = parts[i].trim().replace(/[?#].*$/, '');
      if (!seg || seg.length > 260) continue;
      const ext = extname(seg).toLowerCase();
      if (ALLOWED_DROP_EXTS.has(ext) && !/[:*?"<>|]/.test(seg)) return seg;
    }
    return '';
  }

  function resolveDroppedTarget({ raw = '', candidates = [], workspaceRoots = [], fileName = '', fileSize = null, lastModified = 0, requireExactStat = false }) {
    const hasExplicitSize = fileSize !== undefined && fileSize !== null && fileSize !== ''
      && Number.isFinite(Number(fileSize)) && Number(fileSize) >= 0;
    const expectedSize = hasExplicitSize ? Number(fileSize) : 0;
    const expectedMtime = Number(lastModified) || 0;
    const strictExact = Boolean(requireExactStat);
    const st = loadState();
    const wsDirs = (Array.isArray(workspaceRoots) ? workspaceRoots.slice(0, 12) : [])
      .map((u) => normalizeRawPath(u))
      .filter((d) => d && existsSync(d) && !isInsideDataDir(d));
    const tier1 = [...new Set([
      st.lastFile ? dirname(st.lastFile) : '',
      ...(Array.isArray(st.recentDirs) ? st.recentDirs : []),
      ...wsDirs,
    ].filter((d) => d && !isInsideDataDir(d)))];
    const tier2 = [...new Set([
      ...(st.scanRoots || []),
      ...defaultScanRoots(),
      process.cwd(),
    ].filter((d) => d && !isInsideDataDir(d)))];
    const home = homedir();
    const tier3 = ['Desktop', 'Downloads', 'Documents'].map((sub) => join(home, sub)).filter((d) => existsSync(d));
    const allRoots = [...new Set([...tier1, ...tier2])];

    const rawList = expandDropCandidates([raw, ...(Array.isArray(candidates) ? candidates : [])]);
    for (const item of rawList) {
      const norm = normalizeRawPath(item);
      if (!norm) continue;
      if (isAbsolute(norm) && isAllowedDropFile(norm)) return { ok: true, path: resolve(norm), matchType: 'exact' };
      if (!strictExact) {
        for (const r of allRoots) {
          const absR = resolve(r);
          const joined = resolve(absR, norm);
          const rel = relative(absR, joined);
          if (rel.startsWith('..') || isAbsolute(rel)) continue;
          if (isAllowedDropFile(joined)) return { ok: true, path: joined, matchType: 'relative' };
        }
      }
    }

    let targetName = extractDropFileName(fileName);
    if (!targetName) {
      for (const item of rawList) {
        const hit = extractDropFileName(item);
        if (hit) { targetName = hit; break; }
      }
    }
    if (!targetName) return { ok: false, error: '未在拖放内容中识别到支持的文档或模板文件（.md / .tex / .docx / .cls / .zip / .txt）' };
    if (strictExact && !hasExplicitSize) {
      return { ok: false, error: `缺少文件大小元信息，无法安全核验「${targetName}」，请粘贴绝对路径打开` };
    }

    const targetLower = targetName.toLowerCase();
    const matches = [];
    const seenMatchKeys = new Set();
    const normMatchKey = (p) => (process.platform === 'linux' ? p : p.toLowerCase());
    const isExactStatMatch = (m) => m.sizeDiff === 0 && (expectedMtime <= 0 || m.timeDiff <= 5000);
    let exactMatchCount = 0;

    function bfsSearch(roots, maxDepth, budgetMs, maxEntries) {
      const seenDirs = new Set();
      const queue = [];
      for (const r of roots) {
        if (!r || !existsSync(r) || isInsideDataDir(r)) continue;
        const absR = resolve(r);
        const k = normMatchKey(absR);
        if (seenDirs.has(k)) continue;
        seenDirs.add(k);
        queue.push({ dir: absR, depth: 0 });
      }
      const deadline = Date.now() + budgetMs;
      let visited = 0;
      const matchCap = strictExact ? 200 : 40;
      while (queue.length > 0 && visited < maxEntries && Date.now() <= deadline && matches.length < matchCap) {
        const { dir, depth } = queue.shift();
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const ent of entries) {
          visited++;
          if (visited >= maxEntries || Date.now() > deadline) return;
          const full = join(dir, ent.name);
          if (ent.isDirectory()) {
            if (depth < maxDepth && !SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.') && !isInsideDataDir(full)) {
              const k = normMatchKey(full);
              if (!seenDirs.has(k)) { seenDirs.add(k); queue.push({ dir: full, depth: depth + 1 }); }
            }
          } else if (ent.isFile() && ent.name.toLowerCase() === targetLower && !isInsideDataDir(full)) {
            try {
              const fst = statSync(full);
              const sizeDiff = (strictExact || expectedSize > 0) ? Math.abs(fst.size - expectedSize) : 0;
              const timeDiff = expectedMtime > 0 ? Math.abs(fst.mtimeMs - expectedMtime) : 0;
              const mk = normMatchKey(full);
              if (!seenMatchKeys.has(mk)) {
                seenMatchKeys.add(mk);
                const entry = { path: full, sizeDiff, timeDiff, mtimeMs: fst.mtimeMs };
                matches.push(entry);
                if (strictExact && isExactStatMatch(entry)) exactMatchCount++;
              }
              if (strictExact) {
                if (exactMatchCount >= 2) return;
              } else if (expectedSize > 0 && sizeDiff === 0 && (expectedMtime <= 0 || timeDiff < 4000)) {
                return;
              }
            } catch {}
          }
        }
      }
    }

    bfsSearch(tier1, 2, 220, 6000);
    if (strictExact ? exactMatchCount < 2 : !matches.length) bfsSearch([...tier1, ...tier2], 6, 850, 28000);
    if (strictExact ? exactMatchCount < 2 : !matches.length) bfsSearch(tier3, 3, 220, 6000);
    if (strictExact) {
      const seenExact = new Set();
      const exactMatches = [];
      for (const m of matches) {
        if (!isExactStatMatch(m)) continue;
        const k = normMatchKey(m.path);
        if (seenExact.has(k)) continue;
        seenExact.add(k);
        exactMatches.push(m);
      }
      if (exactMatches.length === 1) {
        return { ok: true, path: exactMatches[0].path, matchType: targetLower.endsWith('.docx') ? 'name-docx' : 'name', statVerified: true };
      }
      if (exactMatches.length > 1) {
        exactMatches.sort((a, b) => a.timeDiff - b.timeDiff || b.mtimeMs - a.mtimeMs);
        return {
          ok: false,
          ambiguous: true,
          candidates: exactMatches.slice(0, 6).map((m) => m.path),
          error: `找到 ${exactMatches.length} 个同名且大小一致的「${targetName}」，请通过「选择文件」或粘贴绝对路径确认具体位置`,
        };
      }
      return {
        ok: false,
        statMismatch: matches.length > 0,
        error: matches.length > 0
          ? `工作区同名文件「${targetName}」与所选文件大小或修改时间不一致，为防误改已拦截，请粘贴目标文件绝对路径打开`
          : `在扫描目录中未找到「${targetName}」，请点击左上角「选择文件」扫描其所在目录一次，或粘贴绝对路径打开`,
      };
    }
    if (matches.length > 0) {
      matches.sort((a, b) => a.sizeDiff - b.sizeDiff || a.timeDiff - b.timeDiff || b.mtimeMs - a.mtimeMs);
      return { ok: true, path: matches[0].path, matchType: targetLower.endsWith('.docx') ? 'name-docx' : 'name' };
    }
    return { ok: false, error: `在扫描目录中未找到「${targetName}」，请点击右上角「文件」扫描其所在目录一次，之后拖入即可秒开` };
  }

  return {
    paths, getCapabilities, configurePythonPath, runPython, ensureInit, loadState, saveState,
    listPresets, saveSpecPreset, importDocxPreset, importLatexPreset, deletePreset,
    scanMarkdownFiles, renderWithCache, exportDocxFile, exportTexFile, resolveDroppedTarget,
  };
}
