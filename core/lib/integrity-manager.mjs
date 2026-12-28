import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, rmSync, statfsSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { CORE_DIR, ENGINE_DIR, atomicWriteFileSync, detectPython } from './env.mjs';
import { assertDocPath, readFileRetrySync, withFileLock } from './figure-tags.mjs';
import { readJson, sendJson } from './http-helpers.mjs';
import { assertNoUnsafePath, assertOutsideDataDir, resolveRealWithParent } from './path-guard.mjs';

export const SENTINEL_NAME = '.paperpane-integrity-model.json';

export const HF_MIRRORS = Object.freeze({
  'hf-mirror': Object.freeze({
    id: 'hf-mirror',
    label: 'HF-Mirror 国内镜像',
    endpoint: 'https://hf-mirror.com',
  }),
  official: Object.freeze({
    id: 'official',
    label: 'Hugging Face 官方源',
    endpoint: 'https://huggingface.co',
  }),
});

export const MODEL_CATALOG = Object.freeze({
  'bge-small-zh-v1.5': Object.freeze({
    id: 'bge-small-zh-v1.5',
    name: 'BGE-small-zh-v1.5',
    repoId: 'BAAI/bge-small-zh-v1.5',
    repos: Object.freeze(['BAAI/bge-small-zh-v1.5']),
    tier: 'L1',
    layer: 'L1',
    approxSizeMb: 95,
    requiresGpu: false,
    crossLingual: false,
    requiredVramMb: 512,
    purpose: 'semantic_similarity',
    description: '中文语义查重向量模型（L1 语料语义比对，约 95 MB）',
  }),
  'multilingual-e5-small': Object.freeze({
    id: 'multilingual-e5-small',
    name: 'Multilingual-E5-Small（中英跨语言语义）',
    repoId: 'intfloat/multilingual-e5-small',
    repos: Object.freeze(['intfloat/multilingual-e5-small']),
    tier: 'L1',
    layer: 'L1',
    approxSizeMb: 470,
    requiresGpu: false,
    crossLingual: true,
    requiredVramMb: 1024,
    purpose: 'semantic_similarity',
    description: '中英跨语言语义查重向量模型（L1 跨语种语料语义比对，约 470 MB）',
  }),
  'aigc-bilingual-mmbert': Object.freeze({
    id: 'aigc-bilingual-mmbert',
    name: 'AIGC 双语监督分类器（mmBERT）',
    repoId: 'EEU/EEU-AIGC-Detector-mmBERT-v1',
    repos: Object.freeze(['EEU/EEU-AIGC-Detector-mmBERT-v1']),
    tier: 'L2',
    layer: 'L2',
    archType: 'classifier',
    approxSizeMb: 587,
    requiresGpu: false,
    bilingual: true,
    crossLingual: true,
    legacyZeroShot: false,
    requiredVramMb: 1024,
    purpose: 'ai_style_scoring',
    description: '中英双语监督 AIGC 分类器（mmBERT，约 587 MB，CPU/GPU 均可流畅运行）',
  }),
  'aigc-zh-en-pro': Object.freeze({
    id: 'aigc-zh-en-pro',
    name: 'AIGC 中英双语集成 Pro（BERT + mmBERT）',
    repoId: 'AnxForever/chinese-ai-detector-bert',
    repos: Object.freeze(['AnxForever/chinese-ai-detector-bert', 'EEU/EEU-AIGC-Detector-mmBERT-v1']),
    tier: 'L2',
    layer: 'L2',
    archType: 'classifier_ensemble',
    approxSizeMb: 977,
    requiresGpu: false,
    bilingual: true,
    crossLingual: true,
    legacyZeroShot: false,
    requiredVramMb: 1536,
    purpose: 'ai_style_scoring',
    description: '中文 BERT + 双语 mmBERT 双监督集成 AIGC 分类器（约 977 MB，CPU/GPU 均可运行）',
  }),
  'qwen2.5-0.5b': Object.freeze({
    id: 'qwen2.5-0.5b',
    name: 'Qwen2.5-0.5B',
    repoId: 'Qwen/Qwen2.5-0.5B',
    repos: Object.freeze(['Qwen/Qwen2.5-0.5B', 'Qwen/Qwen2.5-0.5B-Instruct']),
    tier: 'L2',
    layer: 'L2',
    archType: 'causal_pair',
    approxSizeMb: 2000,
    requiresGpu: true,
    bilingual: true,
    crossLingual: true,
    legacyZeroShot: true,
    requiredVramMb: 2048,
    purpose: 'ai_style_scoring',
    description: '旧版零样本双模型（L2 交叉困惑度分析，约 2.0 GB，建议 GPU）',
  }),
  'qwen2.5-1.5b': Object.freeze({
    id: 'qwen2.5-1.5b',
    name: 'Qwen2.5-1.5B',
    repoId: 'Qwen/Qwen2.5-1.5B',
    repos: Object.freeze(['Qwen/Qwen2.5-1.5B', 'Qwen/Qwen2.5-1.5B-Instruct']),
    tier: 'L2',
    layer: 'L2',
    archType: 'causal_pair',
    approxSizeMb: 6000,
    requiresGpu: true,
    bilingual: true,
    crossLingual: true,
    legacyZeroShot: true,
    requiredVramMb: 4096,
    purpose: 'ai_style_scoring',
    description: '旧版零样本高精度双模型（L2 交叉困惑度分析，约 6.0 GB，建议 GPU）',
  }),
});

export const DEFAULT_INTEGRITY_CONFIG = Object.freeze({
  pythonId: 'auto',
  cacheRootDir: '',
  hfMirror: 'hf-mirror',
  corpusDirs: [],
  plagL1Model: 'bge-small-zh-v1.5',
  l1ModelId: 'bge-small-zh-v1.5',
  l2ModelId: 'none',
  aigcModelTier: 'none',
  enableL1: true,
  enablePlagL1: true,
  enableL2: false,
  includeTables: true,
  plagSensitivity: 'standard',
  aiSensitivity: 'standard',
  whitelistTerms: [],
  topK: 5,
  simWarnThreshold: 0.72,
  simHighThreshold: 0.85,
  updatedAt: '',
});

const CACHE_SCOPE_SUBDIRS = Object.freeze({
  para_cache: ['para_cache'],
  para: ['para_cache'],
  corpus: ['corpus'],
  index: ['corpus'],
  all: ['para_cache', 'corpus'],
});

const CACHE_SUBDIR_MARKERS = Object.freeze({
  corpus: 'corpus_manifest.json',
  para_cache: 'cache.sqlite',
});

const OFFLINE_WORKER_ENV = Object.freeze({
  HF_HUB_OFFLINE: '1',
  TRANSFORMERS_OFFLINE: '1',
  HF_DATASETS_OFFLINE: '1',
  HF_HUB_DISABLE_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
  HTTP_PROXY: '',
  HTTPS_PROXY: '',
  http_proxy: '',
  https_proxy: '',
  NO_PROXY: '*',
  no_proxy: '*',
});

const FORBIDDEN_CONFIG_PATH_KEYS = ['pythonExecutable', 'executable', 'pythonCmd', 'workerScript', 'binary'];
const MAX_CORPUS_DIRS = 20;
const PROBE_CACHE_TTL_MS = 60 * 1000;
const MAX_STDERR_BYTES = 16 * 1024;
const INLINE_PROBE_PY = [
  'import importlib.util, json, platform, sys',
  'has = lambda m: importlib.util.find_spec(m) is not None',
  'info = {"ok": True, "pythonVersion": platform.python_version(), "executable": sys.executable, "prefix": sys.prefix, "torch": has("torch"), "transformers": has("transformers"), "fitz": has("fitz"), "numpy": has("numpy"), "huggingfaceHub": has("huggingface_hub"), "cuda": False, "mps": False, "gpuName": "", "vramMb": 0, "device": "cpu"}',
  'if info["torch"]:',
  '  try:',
  '    import torch',
  '    info["torchVersion"] = getattr(torch, "__version__", "")',
  '    if torch.cuda.is_available():',
  '      info["cuda"] = True; info["device"] = "cuda"',
  '      try:',
  '        p = torch.cuda.get_device_properties(0)',
  '        info["gpuName"] = getattr(p, "name", "") or torch.cuda.get_device_name(0)',
  '        info["vramMb"] = int(getattr(p, "total_memory", 0) // (1024 * 1024))',
  '      except Exception: pass',
  '    elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():',
  '      info["mps"] = True; info["device"] = "mps"',
  '  except Exception: pass',
  'print(json.dumps(info, ensure_ascii=False))',
].join('\n');

function sha1Hex(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex');
}

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function normCmpPath(p) {
  const abs = resolve(String(p || ''));
  const root = parse(abs).root;
  const trimmed = abs === root ? abs : abs.replace(/[\\/]+$/, '');
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? trimmed.toLowerCase()
    : trimmed;
}

function isSameOrInside(targetAbs, baseAbs) {
  const t = normCmpPath(targetAbs);
  const b = normCmpPath(baseAbs);
  const rel = relative(b, t);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasOwnCatalogModel(modelId) {
  return typeof modelId === 'string' && Object.prototype.hasOwnProperty.call(MODEL_CATALOG, modelId);
}

function isValidL2ModelId(modelId) {
  return hasOwnCatalogModel(modelId) && MODEL_CATALOG[modelId].tier === 'L2';
}

function hasOwnMirror(mirrorId) {
  return typeof mirrorId === 'string' && Object.prototype.hasOwnProperty.call(HF_MIRRORS, mirrorId);
}

const POSIX_FORBIDDEN_RE = /^\/(?:etc|usr|system|bin|sbin|lib|lib64|proc|sys|dev|boot|library|private\/etc)(?:\/|$)/i;
const WIN_FORBIDDEN_RE = /^[a-z]:\\(?:windows|program files|program files \(x86\)|programdata|system volume information|\$recycle\.bin)(?:\\|$)/i;

function assertNotForbiddenSystemPath(rawTrimmed, absPath, label) {
  const posixSlash = rawTrimmed.replace(/\\/g, '/');
  if (POSIX_FORBIDDEN_RE.test(posixSlash)) {
    throw Object.assign(new Error(`禁止将系统目录用作${label}: ${rawTrimmed}`), { statusCode: 403 });
  }
  const realAbs = resolveRealWithParent(absPath);
  const homeAbs = resolve(homedir());
  const coreReal = resolveRealWithParent(CORE_DIR);
  for (const cand of [absPath, realAbs]) {
    if (parse(cand).root === cand) {
      throw Object.assign(new Error(`禁止将磁盘或系统根目录用作${label}: ${cand}`), { statusCode: 403 });
    }
    if (normCmpPath(cand) === normCmpPath(homeAbs)) {
      throw Object.assign(new Error(`禁止将用户主目录直接用作${label}，请选择子目录`), { statusCode: 403 });
    }
    if (isSameOrInside(cand, CORE_DIR) || isSameOrInside(cand, coreReal)) {
      throw Object.assign(new Error(`禁止将插件程序目录用作${label}`), { statusCode: 403 });
    }
    if (WIN_FORBIDDEN_RE.test(cand) || POSIX_FORBIDDEN_RE.test(cand.replace(/\\/g, '/'))) {
      throw Object.assign(new Error(`禁止将系统受保护目录用作${label}: ${cand}`), { statusCode: 403 });
    }
    for (const envKey of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
      const sysDir = String(process.env[envKey] || '').trim();
      if (sysDir && isSameOrInside(cand, sysDir)) {
        throw Object.assign(new Error(`禁止将系统目录用作${label}: ${cand}`), { statusCode: 403 });
      }
    }
  }
  return realAbs;
}

function assertNoSymlinkPath(absPath, label, { mustExist = false } = {}) {
  let st = null;
  try {
    st = lstatSync(absPath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw Object.assign(new Error(`无法访问${label}: ${err.message}`), { statusCode: 400 });
    }
  }
  if (st) {
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`禁止将符号链接/目录联接用作${label}`), { statusCode: 403 });
    }
    if (!st.isDirectory()) {
      throw Object.assign(new Error(`${label}必须是文件夹路径`), { statusCode: 400 });
    }
    return;
  }
  if (mustExist) {
    throw Object.assign(new Error(`${label}不存在: ${absPath}`), { statusCode: 400 });
  }
  const parent = dirname(absPath);
  if (parent && parent !== absPath) {
    try {
      const pst = lstatSync(parent);
      if (pst.isSymbolicLink()) {
        throw Object.assign(new Error(`禁止在符号链接父目录下创建${label}`), { statusCode: 403 });
      }
    } catch (err) {
      if (err && err.statusCode) throw err;
    }
  }
}

export function validateCacheRootDir(rawPath, { dataDir = '', dataDirReal = '' } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw Object.assign(new Error('请设置有效的本地模型缓存目录'), { statusCode: 400 });
  }
  const trimmed = assertNoUnsafePath(rawPath);
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed) || trimmed === '/' || trimmed === '\\') {
    throw Object.assign(new Error('禁止将磁盘根目录用作模型缓存目录，请指定独立子目录'), { statusCode: 403 });
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw Object.assign(new Error('禁止使用网络共享（UNC）路径作为模型缓存目录'), { statusCode: 400 });
  }
  if (!isAbsolute(trimmed)) {
    throw Object.assign(new Error('模型缓存目录必须为绝对路径'), { statusCode: 400 });
  }
  const abs = resolve(trimmed);
  assertOutsideDataDir(abs, { dataDir, dataDirReal, errorMessage: '禁止将插件内部数据目录用作模型缓存目录' });
  assertNotForbiddenSystemPath(trimmed, abs, '模型缓存目录');
  assertNoSymlinkPath(abs, '模型缓存目录', { mustExist: false });
  return abs;
}

export function validateCorpusDir(rawPath, { dataDir = '', dataDirReal = '', requireExisting = true } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw Object.assign(new Error('文献语料目录不能为空'), { statusCode: 400 });
  }
  const trimmed = assertNoUnsafePath(rawPath);
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed) || trimmed === '/' || trimmed === '\\') {
    throw Object.assign(new Error('禁止将磁盘根目录用作文献语料目录'), { statusCode: 403 });
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    throw Object.assign(new Error('禁止使用网络共享（UNC）路径作为文献语料目录'), { statusCode: 400 });
  }
  if (!isAbsolute(trimmed)) {
    throw Object.assign(new Error('文献语料目录必须为绝对路径'), { statusCode: 400 });
  }
  const abs = resolve(trimmed);
  assertOutsideDataDir(abs, { dataDir, dataDirReal, errorMessage: '禁止将插件内部数据目录用作文献语料目录' });
  assertNotForbiddenSystemPath(trimmed, abs, '文献语料目录');
  assertNoSymlinkPath(abs, '文献语料目录', { mustExist: requireExisting });
  return abs;
}

export function checkDiskSpace(targetDir, requiredMb = 0) {
  let probeDir = resolve(String(targetDir || ''));
  while (probeDir && !existsSync(probeDir)) {
    const parent = dirname(probeDir);
    if (!parent || parent === probeDir) break;
    probeDir = parent;
  }
  if (!probeDir || !existsSync(probeDir) || typeof statfsSync !== 'function') {
    return { ok: true, unknown: true, probeDir, freeMb: null, totalMb: null, requiredMb };
  }
  try {
    const st = statfsSync(probeDir);
    const bsize = Number(st.bsize) || 4096;
    const availBlocks = Number.isFinite(Number(st.bavail)) ? Number(st.bavail) : Number(st.bfree);
    const freeMb = Number.isFinite(availBlocks) ? Math.floor((availBlocks * bsize) / (1024 * 1024)) : null;
    const totalMb = Number.isFinite(Number(st.blocks)) ? Math.floor((Number(st.blocks) * bsize) / (1024 * 1024)) : null;
    const enough = freeMb === null ? true : freeMb >= requiredMb;
    return { ok: enough, unknown: freeMb === null, probeDir, freeMb, totalMb, requiredMb };
  } catch {
    return { ok: true, unknown: true, probeDir, freeMb: null, totalMb: null, requiredMb };
  }
}

export function suggestCacheRootDir() {
  if (process.platform === 'win32') {
    for (let code = 68; code <= 90; code++) {
      const root = `${String.fromCharCode(code)}:\\`;
      try {
        if (existsSync(root) && statSync(root).isDirectory()) {
          return `${root}PaperPane_Cache`;
        }
      } catch {}
    }
    return '';
  }
  return join(homedir(), 'PaperPane_Cache');
}

function collectPythonCandidates() {
  const rawList = [];
  const push = (exe, source, priority) => {
    const s = String(exe || '').trim();
    if (!s || s.includes('\0')) return;
    rawList.push({ rawPath: s, source, priority });
  };

  if (process.env.MD_WORD_PREVIEW_INTEGRITY_PYTHON) {
    push(process.env.MD_WORD_PREVIEW_INTEGRITY_PYTHON, 'env_integrity', 60);
  }
  if (process.env.MD_WORD_PREVIEW_PYTHON) {
    push(process.env.MD_WORD_PREVIEW_PYTHON, 'env_python', 50);
  }
  const detected = detectPython();
  if (detected && detected.ok && detected.executable) {
    push(detected.executable, 'detect_python', 35);
  }
  if (process.env.VIRTUAL_ENV) {
    push(join(process.env.VIRTUAL_ENV, 'Scripts', 'python.exe'), 'virtual_env', 45);
    push(join(process.env.VIRTUAL_ENV, 'bin', 'python'), 'virtual_env', 45);
  }
  if (process.env.CONDA_PREFIX) {
    push(join(process.env.CONDA_PREFIX, 'python.exe'), 'conda_prefix', 44);
    push(join(process.env.CONDA_PREFIX, 'bin', 'python'), 'conda_prefix', 44);
  }

  const envScanRoots = String(process.env.MD_WORD_PREVIEW_SCAN_ROOTS || '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map((s) => s.trim())
    .filter(Boolean);
  const roots = [];
  const seenRoots = new Set();
  for (const r of [process.cwd(), ...envScanRoots]) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const abs = resolve(r.trim());
    if (parse(abs).root === abs || !existsSync(abs)) continue;
    const key = normCmpPath(abs);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push(abs);
    if (roots.length >= 10) break;
  }

  for (const rootDir of roots) {
    for (const rel of [
      join('.venv', 'Scripts', 'python.exe'),
      join('.venv', 'bin', 'python'),
      join('venv', 'Scripts', 'python.exe'),
      join('venv', 'bin', 'python'),
    ]) {
      push(join(rootDir, rel), 'project_venv', 48);
    }
    const envsDir = join(rootDir, '_envs');
    if (existsSync(envsDir)) {
      try {
        const subs = readdirSync(envsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).slice(0, 20);
        for (const sub of subs) {
          push(join(envsDir, sub.name, 'Scripts', 'python.exe'), 'project_envs', 49);
          push(join(envsDir, sub.name, 'bin', 'python'), 'project_envs', 49);
          push(join(envsDir, sub.name, 'python.exe'), 'project_envs', 49);
        }
      } catch {}
    }
  }

  const home = homedir();
  for (const condaName of ['anaconda3', 'miniconda3', 'miniforge3', 'mambaforge']) {
    if (process.platform === 'win32') {
      push(join(home, condaName, 'python.exe'), 'home_conda', 25);
    } else {
      push(join(home, condaName, 'bin', 'python'), 'home_conda', 25);
    }
  }

  const dedup = new Map();
  for (const item of rawList) {
    try {
      const abs = resolve(item.rawPath);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const isPosixVenv = process.platform !== 'win32' && existsSync(join(dirname(dirname(abs)), 'pyvenv.cfg'));
      const effectivePath = isPosixVenv ? abs : realpathSync(abs);
      const key = normCmpPath(effectivePath);
      const prev = dedup.get(key);
      if (!prev || item.priority > prev.priority) {
        dedup.set(key, { executable: effectivePath, dedupKey: key, source: item.source, priority: item.priority });
      }
    } catch {}
  }
  return [...dedup.values()].sort((a, b) => b.priority - a.priority).slice(0, 12);
}

function parseLastJsonLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      return JSON.parse(lines[i]);
    } catch {}
  }
  return null;
}

function scorePythonCandidate(info, priority = 0) {
  let score = 100;
  if (info.cuda && info.transformers && info.fitz) score = 400;
  else if (info.transformers && info.fitz) score = 300;
  else if (info.fitz) score = 200;
  else if (info.transformers) score = 150;
  if (info.cuda) score += 25;
  else if (info.mps) score += 15;
  if (info.huggingfaceHub) score += 8;
  if (info.torch) score += 6;
  if (info.numpy) score += 3;
  return score * 100 + priority;
}

function probeSinglePython(entry) {
  const workerScript = join(ENGINE_DIR, 'integrity_worker.py');
  const useWorker = existsSync(workerScript);
  const args = useWorker ? ['-I', '-X', 'utf8', workerScript, 'probe'] : ['-I', '-X', 'utf8', '-c', INLINE_PROBE_PY];
  try {
    const res = spawnSync(entry.executable, args, {
      input: '{}',
      encoding: 'utf8',
      shell: false,
      timeout: 20000,
      windowsHide: true,
      env: { ...process.env, ...OFFLINE_WORKER_ENV, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    if (res.error || res.status !== 0) return null;
    const raw = parseLastJsonLine(res.stdout);
    if (!raw || raw.ok === false) return null;
    const cuda = Boolean(raw.cuda ?? raw.cuda_available ?? raw.cudaAvailable);
    const mps = Boolean(raw.mps ?? raw.mps_available ?? raw.mpsAvailable);
    const transformers = Boolean(raw.transformers ?? raw.has_transformers);
    const fitz = Boolean(raw.fitz ?? raw.pymupdf ?? raw.has_fitz ?? raw.has_pymupdf);
    const torch = Boolean(raw.torch ?? raw.has_torch);
    const numpy = Boolean(raw.numpy ?? raw.has_numpy);
    const huggingfaceHub = Boolean(raw.huggingfaceHub ?? raw.huggingface_hub ?? raw.has_huggingface_hub);
    const rawVramGb = Number(raw.vramGb ?? raw.vram_gb);
    const rawVramMb = Number(raw.vramMb ?? raw.vram_mb ?? raw.vramTotalMb ?? raw.vram_total_mb);
    const vramMb = Number.isFinite(rawVramMb) && rawVramMb > 0
      ? Math.round(rawVramMb)
      : (Number.isFinite(rawVramGb) && rawVramGb > 0 ? Math.round(rawVramGb * 1024) : 0);
    const vramGb = Number.isFinite(rawVramGb) && rawVramGb > 0
      ? Math.round(rawVramGb * 100) / 100
      : (vramMb > 0 ? Math.round((vramMb / 1024) * 100) / 100 : 0);
    const gpuName = String(raw.gpuName || raw.gpu_name || raw.device_name || '');
    const pythonVersion = String(raw.pythonVersion || raw.python_version || raw.version || '');
    const id = `py_${sha1Hex(entry.dedupKey).slice(0, 10)}`;
    const normalized = {
      id,
      path: id,
      label: entry.executable,
      executable: entry.executable,
      source: entry.source,
      version: pythonVersion,
      pythonVersion,
      prefix: String(raw.prefix || ''),
      torch,
      torchVersion: String(raw.torchVersion || raw.torch_version || ''),
      cuda,
      cudaAvailable: cuda,
      mps,
      device: String(raw.device || (cuda ? 'cuda' : (mps ? 'mps' : 'cpu'))),
      gpuName,
      vramMb,
      vramGb,
      freeVramGb: Number(raw.freeVramGb || 0) || 0,
      bf16Supported: Boolean(raw.bf16Supported),
      gpu: { available: cuda, name: gpuName, vramGb },
      deps: { torch, cuda, transformers, pymupdf: fitz, fitz, numpy, huggingfaceHub },
      transformers,
      fitz,
      numpy,
      huggingfaceHub,
      probeMode: useWorker ? 'worker' : 'inline',
    };
    normalized.score = scorePythonCandidate(normalized, entry.priority);
    return normalized;
  } catch {
    return null;
  }
}

function measureDirBytesBounded(rootDir, maxEntries = 2000) {
  let bytes = 0;
  let count = 0;
  const stack = [rootDir];
  while (stack.length > 0 && count < maxEntries) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (++count >= maxEntries) break;
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try { bytes += statSync(full).size; } catch {}
      }
    }
  }
  return bytes;
}

function inspectModelDir(cacheRoot, modelId) {
  if (!cacheRoot) {
    return { installed: false, hasSentinel: false, status: 'not_installed', localPath: '', sizeBytes: 0, sizeMb: 0, sentinelMeta: null };
  }
  const modelsDir = join(cacheRoot, 'models');
  const targetDir = resolve(modelsDir, modelId);
  if (relative(modelsDir, targetDir) !== modelId) {
    return { installed: false, hasSentinel: false, status: 'not_installed', localPath: '', sizeBytes: 0, sizeMb: 0, sentinelMeta: null };
  }
  let dirSt = null;
  try { dirSt = lstatSync(targetDir); } catch { return { installed: false, hasSentinel: false, status: 'not_installed', localPath: '', sizeBytes: 0, sizeMb: 0, sentinelMeta: null }; }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    return { installed: false, hasSentinel: false, status: 'invalid', localPath: '', sizeBytes: 0, sizeMb: 0, sentinelMeta: null };
  }
  const sentinelPath = join(targetDir, SENTINEL_NAME);
  let sentSt = null;
  try { sentSt = lstatSync(sentinelPath); } catch {}
  let hasSentinel = false;
  let sentinelMeta = null;
  if (sentSt && !sentSt.isSymbolicLink() && sentSt.isFile()) {
    try {
      const raw = readFileSync(sentinelPath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        const declared = isPlainObject(parsed) ? (parsed.modelId || parsed.model_id) : '';
        if (typeof declared === 'string' && declared === modelId) {
          hasSentinel = true;
          sentinelMeta = parsed;
        }
      }
    } catch {}
  }
  const sizeBytes = measureDirBytesBounded(targetDir);
  return {
    installed: hasSentinel,
    hasSentinel,
    status: hasSentinel ? 'installed' : 'incomplete',
    localPath: hasSentinel ? targetDir : '',
    sizeBytes,
    sizeMb: Math.round((sizeBytes / (1024 * 1024)) * 10) / 10,
    sentinelMeta,
  };
}

function deleteModelVerified(cacheRoot, modelId) {
  if (!hasOwnCatalogModel(modelId)) {
    throw Object.assign(new Error(`未知或非法的模型 ID: ${String(modelId ?? '')}`), { statusCode: 400 });
  }
  const modelsDir = join(cacheRoot, 'models');
  if (existsSync(modelsDir)) {
    const mst = lstatSync(modelsDir);
    if (mst.isSymbolicLink() || !mst.isDirectory()) {
      throw Object.assign(new Error('拒绝操作符号链接或非法的 models 目录'), { statusCode: 403 });
    }
  }
  const targetDir = resolve(modelsDir, modelId);
  if (relative(modelsDir, targetDir) !== modelId) {
    throw Object.assign(new Error(`非法模型目录路径: ${modelId}`), { statusCode: 400 });
  }
  let dirSt;
  try {
    dirSt = lstatSync(targetDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw Object.assign(new Error(`模型目录不存在: ${modelId}`), { statusCode: 404 });
    }
    throw Object.assign(new Error(`无法访问模型目录: ${err.message}`), { statusCode: 400 });
  }
  if (dirSt.isSymbolicLink()) {
    throw Object.assign(new Error(`安全拦截：禁止删除符号链接模型目录 (${modelId})`), { statusCode: 403 });
  }
  if (!dirSt.isDirectory()) {
    throw Object.assign(new Error(`模型目标不是有效目录 (${modelId})`), { statusCode: 400 });
  }
  const realRoot = realpathSync(cacheRoot);
  const realTarget = realpathSync(targetDir);
  if (!isSameOrInside(realTarget, realRoot) || normCmpPath(realTarget) === normCmpPath(realRoot)) {
    throw Object.assign(new Error('安全拦截：模型真实路径超出缓存根目录范围'), { statusCode: 403 });
  }
  const sentinelPath = join(targetDir, SENTINEL_NAME);
  let sentSt = null;
  try { sentSt = lstatSync(sentinelPath); } catch {}
  if (!sentSt || sentSt.isSymbolicLink() || !sentSt.isFile()) {
    throw Object.assign(
      new Error(`安全拦截：目录缺少受管哨兵文件 ${SENTINEL_NAME}，拒绝递归删除`),
      { statusCode: 403 },
    );
  }
  let parsedSentinel = null;
  try {
    const raw = readFileSync(sentinelPath, 'utf8').trim();
    if (!raw) {
      throw Object.assign(new Error(`安全拦截：哨兵文件 ${SENTINEL_NAME} 内容为空，拒绝删除`), { statusCode: 403 });
    }
    parsedSentinel = JSON.parse(raw);
  } catch (err) {
    if (err && err.statusCode) throw err;
    throw Object.assign(new Error(`安全拦截：哨兵文件 ${SENTINEL_NAME} JSON 损坏或不可解析，拒绝删除`), { statusCode: 403 });
  }
  const declared = isPlainObject(parsedSentinel) ? (parsedSentinel.modelId || parsedSentinel.model_id) : '';
  if (typeof declared !== 'string' || declared !== modelId) {
    throw Object.assign(
      new Error(`安全拦截：哨兵标记 (${String(declared || '缺失')}) 与目标模型 (${modelId}) 不匹配，拒绝删除`),
      { statusCode: 403 },
    );
  }
  rmSync(targetDir, { recursive: true, force: true });
  return { deleted: true, modelId, path: targetDir };
}

function clearCacheVerified(cacheRoot, scope = 'all') {
  const key = String(scope || 'all').trim();
  if (!Object.prototype.hasOwnProperty.call(CACHE_SCOPE_SUBDIRS, key)) {
    throw Object.assign(new Error(`不支持的缓存清理范围: ${key}（仅允许 para_cache / corpus / all）`), { statusCode: 400 });
  }
  const targets = CACHE_SCOPE_SUBDIRS[key];
  const realRoot = existsSync(cacheRoot) ? realpathSync(cacheRoot) : cacheRoot;
  const cleared = [];
  for (const subName of targets) {
    const subPath = resolve(cacheRoot, subName);
    if (relative(cacheRoot, subPath) !== subName) {
      throw Object.assign(new Error(`非法缓存子目录: ${subName}`), { statusCode: 400 });
    }
    let st = null;
    try { st = lstatSync(subPath); } catch (err) {
      if (err && err.code === 'ENOENT') {
        cleared.push({ name: subName, existed: false, cleared: false, freedBytes: 0 });
        continue;
      }
      throw Object.assign(new Error(`无法访问缓存子目录 ${subName}: ${err.message}`), { statusCode: 400 });
    }
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`安全拦截：禁止清理符号链接缓存目录 (${subName})`), { statusCode: 403 });
    }
    if (!st.isDirectory()) {
      throw Object.assign(new Error(`缓存目标 ${subName} 不是有效目录`), { statusCode: 400 });
    }
    const realSub = realpathSync(subPath);
    if (!isSameOrInside(realSub, realRoot) || normCmpPath(realSub) === normCmpPath(realRoot)) {
      throw Object.assign(new Error(`安全拦截：缓存子目录 ${subName} 越界`), { statusCode: 403 });
    }
    const markerName = CACHE_SUBDIR_MARKERS[subName];
    if (markerName) {
      const markerPath = join(subPath, markerName);
      let mst = null;
      try { mst = lstatSync(markerPath); } catch {}
      if (!mst || mst.isSymbolicLink() || !mst.isFile()) {
        throw Object.assign(
          new Error(`安全拦截：缓存子目录 ${subName} 缺少 PaperPane 专属标记文件 (${markerName})，拒绝递归删除`),
          { statusCode: 403 },
        );
      }
    }
    const freedBytes = measureDirBytesBounded(subPath);
    rmSync(subPath, { recursive: true, force: true });
    cleared.push({ name: subName, existed: true, cleared: true, freedBytes });
  }
  return { scope: key, cleared };
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeStoredIntegrityConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const pythonId = typeof src.pythonId === 'string' && /^(?:auto|py_[a-f0-9]{10})$/.test(src.pythonId.trim())
    ? src.pythonId.trim()
    : 'auto';
  const cacheRootDir = typeof src.cacheRootDir === 'string' ? src.cacheRootDir.trim() : '';
  const hfMirror = hasOwnMirror(src.hfMirror) ? src.hfMirror : DEFAULT_INTEGRITY_CONFIG.hfMirror;
  const corpusDirs = Array.isArray(src.corpusDirs)
    ? src.corpusDirs.filter((d) => typeof d === 'string' && d.trim()).slice(0, MAX_CORPUS_DIRS)
    : [];
  const l1ModelId = hasOwnCatalogModel(src.l1ModelId) && MODEL_CATALOG[src.l1ModelId].tier === 'L1'
    ? src.l1ModelId
    : DEFAULT_INTEGRITY_CONFIG.l1ModelId;
  let plagL1Model = DEFAULT_INTEGRITY_CONFIG.plagL1Model;
  if (src.plagL1Model === 'none') {
    plagL1Model = 'none';
  } else if (hasOwnCatalogModel(src.plagL1Model) && MODEL_CATALOG[src.plagL1Model].tier === 'L1') {
    plagL1Model = src.plagL1Model;
  } else if (src.enablePlagL1 === false || src.enableL1 === false) {
    plagL1Model = 'none';
  } else {
    plagL1Model = l1ModelId;
  }
  const effectiveL1Id = plagL1Model !== 'none' ? plagL1Model : l1ModelId;
  const enableL1 = plagL1Model !== 'none';
  let l2ModelId = DEFAULT_INTEGRITY_CONFIG.l2ModelId;
  if (src.l2ModelId === 'none') {
    l2ModelId = 'none';
  } else if (isValidL2ModelId(src.l2ModelId)) {
    l2ModelId = src.l2ModelId;
  } else if (src.aigcModelTier === 'none') {
    l2ModelId = 'none';
  } else if (isValidL2ModelId(src.aigcModelTier)) {
    l2ModelId = src.aigcModelTier;
  }
  const enableL2 = l2ModelId !== 'none'
    && (typeof src.enableL2 === 'boolean'
      ? src.enableL2
      : (isValidL2ModelId(src.aigcModelTier) ? true : DEFAULT_INTEGRITY_CONFIG.enableL2));
  const includeTables = typeof src.includeTables === 'boolean' ? src.includeTables : DEFAULT_INTEGRITY_CONFIG.includeTables;
  const validSens = new Set(['relaxed', 'standard', 'strict']);
  const plagSensitivity = validSens.has(String(src.plagSensitivity || '').toLowerCase())
    ? String(src.plagSensitivity).toLowerCase()
    : DEFAULT_INTEGRITY_CONFIG.plagSensitivity;
  const aiSensitivity = validSens.has(String(src.aiSensitivity || '').toLowerCase())
    ? String(src.aiSensitivity).toLowerCase()
    : DEFAULT_INTEGRITY_CONFIG.aiSensitivity;
  const whitelistTerms = Array.isArray(src.whitelistTerms || src.ignoreTerms)
    ? [...new Set((src.whitelistTerms || src.ignoreTerms).map((t) => String(t || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200)
    : [];
  const customCliches = Array.isArray(src.customCliches)
    ? [...new Set(src.customCliches.map((t) => String(t || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200)
    : [];
  const topK = Math.round(clampNum(src.topK, 1, 20, DEFAULT_INTEGRITY_CONFIG.topK));
  const simWarnThreshold = Math.round(clampNum(src.simWarnThreshold, 0.1, 0.98, DEFAULT_INTEGRITY_CONFIG.simWarnThreshold) * 1000) / 1000;
  const simHighThreshold = Math.round(clampNum(src.simHighThreshold, simWarnThreshold, 0.99, DEFAULT_INTEGRITY_CONFIG.simHighThreshold) * 1000) / 1000;
  const updatedAt = typeof src.updatedAt === 'string' ? src.updatedAt : '';
  return {
    pythonId,
    pythonPath: pythonId,
    cacheRootDir,
    cacheDir: cacheRootDir,
    hfMirror,
    hfSource: hfMirror === 'official' ? 'official' : 'mirror',
    corpusDirs,
    plagL1Model,
    l1Model: plagL1Model,
    l1ModelId: effectiveL1Id,
    l2ModelId,
    aigcModelTier: enableL2 ? l2ModelId : 'none',
    enableL1,
    enablePlagL1: enableL1,
    enableL1Semantic: enableL1,
    enableL2,
    includeTables,
    plagSensitivity,
    aiSensitivity,
    sensitivity: plagSensitivity === 'relaxed' ? 'loose' : plagSensitivity,
    whitelistTerms,
    ignoreTerms: whitelistTerms,
    customCliches,
    topK,
    simWarnThreshold,
    simHighThreshold,
    updatedAt,
  };
}

function readStateSafe(bridge) {
  try {
    const loaded = bridge && typeof bridge.loadState === 'function' ? bridge.loadState() : null;
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) return loaded;
  } catch {}
  const sp = bridge && bridge.paths && bridge.paths.statePath;
  if (sp && existsSync(sp)) {
    try {
      const parsed = JSON.parse(readFileRetrySync(sp, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function saveIntegrityConfigLocked(bridge, nextConfig) {
  const clean = normalizeStoredIntegrityConfig({ ...nextConfig, updatedAt: new Date().toISOString() });
  const statePath = bridge && bridge.paths && bridge.paths.statePath;
  if (statePath) {
    return withFileLock(statePath, () => {
      const cur = readStateSafe(bridge);
      atomicWriteFileSync(statePath, JSON.stringify({ ...cur, integrity: clean }, null, 2), 'utf8');
      return clean;
    });
  }
  if (bridge && typeof bridge.saveState === 'function') {
    bridge.saveState({ integrity: clean });
  }
  return clean;
}

function killProcessTree(child) {
  if (!child) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    if (pid) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 5000,
        });
      } catch {}
    }
    try { child.kill('SIGKILL'); } catch {}
    return;
  }
  if (pid) {
    try { process.kill(-pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch {}
    }
    const killer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 1500);
    killer.unref();
  } else {
    try { child.kill('SIGTERM'); } catch {}
  }
}

function buildJobContextFields(meta = {}) {
  const safeMeta = isPlainObject(meta) ? { ...meta } : {};
  const out = { meta: safeMeta };
  if (typeof safeMeta.modelId === 'string' && safeMeta.modelId) out.modelId = safeMeta.modelId;
  if (typeof safeMeta.docPath === 'string' && safeMeta.docPath) out.docPath = safeMeta.docPath;
  return out;
}

function serializeActiveJob(job) {
  if (!job) return null;
  const ctx = buildJobContextFields(job.meta);
  return {
    jobId: job.jobId,
    type: job.type,
    kind: job.type,
    status: job.status,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    stage: job.stage,
    progress: job.progress,
    message: job.message,
    ...ctx,
  };
}

export function createIntegrityManager({ bridge, dataDirReal = '', broadcast } = {}) {
  const dataDir = (bridge && bridge.paths && bridge.paths.dataDir) || '';
  const pathOpts = { dataDir, dataDirReal };
  const emit = typeof broadcast === 'function' ? broadcast : () => {};

  let envCache = null;
  let candidateById = new Map();
  let activeJob = null;
  let activeChild = null;
  let cancelRequested = false;
  let lastPartial = null;
  let lastResult = null;
  let lastError = null;
  const reportsDir = dataDir ? join(dataDir, 'integrity-reports') : '';

  function getDocReportFile(normDocPath) {
    if (!reportsDir || !normDocPath || normDocPath === '__invalid_query_path__') return '';
    return join(reportsDir, `${sha1Hex(normDocPath).slice(0, 16)}.json`);
  }

  function loadPersistedDocReport(queryNorm) {
    const fp = getDocReportFile(queryNorm);
    if (!fp || !existsSync(fp)) return { scanResult: null, importedResult: null };
    try {
      const parsed = JSON.parse(readFileRetrySync(fp, 'utf8'));
      if (!isPlainObject(parsed)) return { scanResult: null, importedResult: null };
      if (parsed.docNorm && parsed.docNorm !== queryNorm) return { scanResult: null, importedResult: null };
      return {
        scanResult: isPlainObject(parsed.scanResult) ? parsed.scanResult : null,
        importedResult: isPlainObject(parsed.importedResult) ? parsed.importedResult : null,
      };
    } catch {
      return { scanResult: null, importedResult: null };
    }
  }

  function persistDocReport(docPath, slot, entry) {
    if (!reportsDir || !docPath || !entry || (slot !== 'scanResult' && slot !== 'importedResult')) return;
    try {
      const docNorm = normCmpPath(docPath);
      const fp = getDocReportFile(docNorm);
      if (!fp) return;
      mkdirSync(reportsDir, { recursive: true });
      const prev = loadPersistedDocReport(docNorm);
      const next = {
        docPath,
        docNorm,
        updatedAt: new Date().toISOString(),
        scanResult: slot === 'scanResult' ? entry : prev.scanResult,
        importedResult: slot === 'importedResult' ? entry : prev.importedResult,
      };
      atomicWriteFileSync(fp, JSON.stringify(next), 'utf8');
      // Bound persisted report files to most recent 30 documents
      try {
        const files = readdirSync(reportsDir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => { const p = join(reportsDir, f); return { p, m: statSync(p).mtimeMs }; })
          .sort((a, b) => b.m - a.m);
        for (const old of files.slice(30)) {
          try { rmSync(old.p, { force: true }); } catch {}
        }
      } catch {}
    } catch {}
  }

  function clearPersistedDocReports() {
    if (!reportsDir || !existsSync(reportsDir)) return;
    try {
      for (const f of readdirSync(reportsDir)) {
        if (f.endsWith('.json')) {
          try { rmSync(join(reportsDir, f), { force: true }); } catch {}
        }
      }
    } catch {}
  }

  function getConfig() {
    const state = readStateSafe(bridge);
    return normalizeStoredIntegrityConfig(state.integrity);
  }

  function probeEnvironment({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && envCache && now - envCache.ts < PROBE_CACHE_TTL_MS) {
      const cfg = getConfig();
      const selected = resolveSelectedPythonInternal(cfg.pythonId, false);
      return {
        ...envCache.data,
        selectedId: cfg.pythonId,
        selectedPython: (selected && selected.id) || envCache.data.recommendedId || 'auto',
        effectivePythonId: selected ? selected.id : '',
      };
    }
    const discovered = collectPythonCandidates();
    const candidates = [];
    const nextMap = new Map();
    for (const entry of discovered) {
      const probed = probeSinglePython(entry);
      if (!probed) continue;
      candidates.push(probed);
      nextMap.set(probed.id, probed);
    }
    candidates.sort((a, b) => b.score - a.score);
    candidateById = nextMap;
    const recommendedId = candidates.length > 0 ? candidates[0].id : '';
    const decorated = candidates.map((c) => ({ ...c, recommended: c.id === recommendedId }));
    const suggestedCacheRoot = suggestCacheRootDir();
    const cfg = getConfig();
    const selected = resolveSelectedPythonInternal(cfg.pythonId, false);
    const activeInfo = selected || decorated[0] || null;
    const diskProbeDir = cfg.cacheRootDir || suggestedCacheRoot;
    const disk = diskProbeDir ? checkDiskSpace(diskProbeDir, 0) : null;
    const data = {
      platform: process.platform,
      candidates: decorated,
      pythonCandidates: decorated,
      recommendedId,
      suggestedCacheRoot,
      recommendedCacheDir: suggestedCacheRoot,
      gpu: activeInfo ? activeInfo.gpu : { available: false, name: '', vramGb: 0 },
      deps: activeInfo ? activeInfo.deps : { torch: false, cuda: false, transformers: false, pymupdf: false },
      cudaAvailable: activeInfo ? activeInfo.cuda : false,
      gpuName: activeInfo ? activeInfo.gpuName : '',
      vramGb: activeInfo ? activeInfo.vramGb : 0,
      freeBytes: disk && disk.freeMb !== null ? disk.freeMb * 1024 * 1024 : 0,
      mirrors: Object.values(HF_MIRRORS),
      modelsCatalog: Object.values(MODEL_CATALOG),
      workerAvailable: existsSync(join(ENGINE_DIR, 'integrity_worker.py')),
      probedAt: new Date().toISOString(),
    };
    envCache = { ts: now, data };
    return {
      ...data,
      selectedId: cfg.pythonId,
      selectedPython: (selected && selected.id) || recommendedId || 'auto',
      effectivePythonId: selected ? selected.id : '',
    };
  }

  function resolveSelectedPythonInternal(pythonId, allowProbe = true) {
    if (allowProbe && (!envCache || candidateById.size === 0)) {
      probeEnvironment({ refresh: false });
    }
    const id = String(pythonId || 'auto').trim();
    if (id && id !== 'auto') {
      const direct = candidateById.get(id);
      if (direct) return direct;
      if (allowProbe) {
        probeEnvironment({ refresh: true });
        return candidateById.get(id) || null;
      }
      return null;
    }
    if (envCache && envCache.data && envCache.data.recommendedId) {
      return candidateById.get(envCache.data.recommendedId) || null;
    }
    return null;
  }

  function assertIdle() {
    if (activeJob) {
      throw Object.assign(
        new Error('当前已有正在运行的学术规范/查重任务，请等待完成或先取消'),
        { statusCode: 409, busy: true, activeJob: serializeActiveJob(activeJob) },
      );
    }
  }

  function getValidatedCacheRoot(overrideRoot = '') {
    const raw = overrideRoot !== '' ? overrideRoot : getConfig().cacheRootDir;
    return validateCacheRootDir(raw, pathOpts);
  }

  function updateConfig(rawPatch) {
    if (!isPlainObject(rawPatch)) {
      throw Object.assign(new Error('配置请求体必须为 JSON 对象'), { statusCode: 400 });
    }
    for (const forbidden of FORBIDDEN_CONFIG_PATH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(rawPatch, forbidden)) {
        throw Object.assign(
          new Error(`禁止通过配置接口传入 ${forbidden}，仅允许选择服务端探测的 pythonId`),
          { statusCode: 400 },
        );
      }
    }
    const cur = getConfig();
    const next = { ...cur };

    if (Object.prototype.hasOwnProperty.call(rawPatch, 'pythonId') || Object.prototype.hasOwnProperty.call(rawPatch, 'pythonPath')) {
      const hasExplicitId = Object.prototype.hasOwnProperty.call(rawPatch, 'pythonId');
      const rawVal = hasExplicitId ? rawPatch.pythonId : rawPatch.pythonPath;
      const rawId = typeof rawVal === 'string' ? rawVal.trim() : '';
      if (!rawId && hasExplicitId) {
        throw Object.assign(new Error('pythonId 不能为空'), { statusCode: 400 });
      }
      if (!rawId || rawId === 'auto') {
        next.pythonId = 'auto';
      } else {
        if (!/^py_[a-f0-9]{10}$/.test(rawId)) {
          throw Object.assign(new Error('禁止通过配置接口传入任意 Python 可执行路径，请仅选择服务端探测的候选环境 ID'), { statusCode: 400 });
        }
        const hit = resolveSelectedPythonInternal(rawId, true);
        if (!hit) {
          throw Object.assign(new Error(`无效的 pythonId（不在服务端已探测白名单内）: ${rawId}`), { statusCode: 400 });
        }
        next.pythonId = rawId;
      }
    }

    if (Object.prototype.hasOwnProperty.call(rawPatch, 'cacheRootDir') || Object.prototype.hasOwnProperty.call(rawPatch, 'cacheDir')) {
      const rawCache = Object.prototype.hasOwnProperty.call(rawPatch, 'cacheRootDir') ? rawPatch.cacheRootDir : rawPatch.cacheDir;
      if (rawCache === '' || rawCache === null) {
        next.cacheRootDir = '';
      } else {
        next.cacheRootDir = validateCacheRootDir(rawCache, pathOpts);
      }
    }

    if (Object.prototype.hasOwnProperty.call(rawPatch, 'hfMirror') || Object.prototype.hasOwnProperty.call(rawPatch, 'hfSource')) {
      const rawMirror = Object.prototype.hasOwnProperty.call(rawPatch, 'hfMirror') ? rawPatch.hfMirror : rawPatch.hfSource;
      const mappedMirror = rawMirror === 'mirror' ? 'hf-mirror' : rawMirror;
      if (!hasOwnMirror(mappedMirror)) {
        throw Object.assign(new Error(`不支持的镜像源: ${String(rawMirror ?? '')}`), { statusCode: 400 });
      }
      next.hfMirror = mappedMirror;
    }

    if (Object.prototype.hasOwnProperty.call(rawPatch, 'corpusDirs')) {
      if (!Array.isArray(rawPatch.corpusDirs)) {
        throw Object.assign(new Error('corpusDirs 必须为目录路径数组'), { statusCode: 400 });
      }
      if (rawPatch.corpusDirs.length > MAX_CORPUS_DIRS) {
        throw Object.assign(new Error(`文献语料目录数量超出上限（最多 ${MAX_CORPUS_DIRS} 个）`), { statusCode: 400 });
      }
      const seen = new Set();
      const validatedDirs = [];
      for (const item of rawPatch.corpusDirs) {
        if (isPlainObject(item) && item.enabled === false) continue;
        const d = isPlainObject(item) ? item.path : item;
        const abs = validateCorpusDir(d, { ...pathOpts, requireExisting: true });
        if (next.cacheRootDir && isSameOrInside(abs, next.cacheRootDir)) {
          throw Object.assign(new Error(`文献语料目录不可位于缓存目录内部: ${abs}`), { statusCode: 400 });
        }
        const k = normCmpPath(abs);
        if (!seen.has(k)) {
          seen.add(k);
          validatedDirs.push(abs);
        }
      }
      next.corpusDirs = validatedDirs;
    }

    if (Object.prototype.hasOwnProperty.call(rawPatch, 'l1ModelId')) {
      if (!hasOwnCatalogModel(rawPatch.l1ModelId) || MODEL_CATALOG[rawPatch.l1ModelId].tier !== 'L1') {
        throw Object.assign(new Error(`非法的 L1 语义模型 ID: ${String(rawPatch.l1ModelId ?? '')}`), { statusCode: 400 });
      }
      next.l1ModelId = rawPatch.l1ModelId;
      if (next.plagL1Model !== 'none') next.plagL1Model = rawPatch.l1ModelId;
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'plagL1Model') || Object.prototype.hasOwnProperty.call(rawPatch, 'l1Model')) {
      const rawPm = Object.prototype.hasOwnProperty.call(rawPatch, 'plagL1Model') ? rawPatch.plagL1Model : rawPatch.l1Model;
      const pm = typeof rawPm === 'string' ? rawPm.trim() : '';
      if (pm !== 'none' && (!hasOwnCatalogModel(pm) || MODEL_CATALOG[pm].tier !== 'L1')) {
        throw Object.assign(new Error(`非法的 plagL1Model: ${String(rawPm ?? '')}`), { statusCode: 400 });
      }
      next.plagL1Model = pm;
      next.enableL1 = pm !== 'none';
      next.enablePlagL1 = pm !== 'none';
      if (pm !== 'none') next.l1ModelId = pm;
    } else if (
      Object.prototype.hasOwnProperty.call(rawPatch, 'enablePlagL1')
      || Object.prototype.hasOwnProperty.call(rawPatch, 'enableL1')
      || Object.prototype.hasOwnProperty.call(rawPatch, 'enableL1Semantic')
    ) {
      const enabled = Object.prototype.hasOwnProperty.call(rawPatch, 'enablePlagL1')
        ? Boolean(rawPatch.enablePlagL1)
        : (Object.prototype.hasOwnProperty.call(rawPatch, 'enableL1')
          ? Boolean(rawPatch.enableL1)
          : Boolean(rawPatch.enableL1Semantic));
      next.enableL1 = enabled;
      next.enablePlagL1 = enabled;
      next.plagL1Model = enabled ? (next.l1ModelId || 'bge-small-zh-v1.5') : 'none';
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'aigcModelTier')) {
      if (rawPatch.aigcModelTier !== null && typeof rawPatch.aigcModelTier !== 'string') {
        throw Object.assign(new Error(`非法的 aigcModelTier: ${String(rawPatch.aigcModelTier)}`), { statusCode: 400 });
      }
      const tier = typeof rawPatch.aigcModelTier === 'string' ? rawPatch.aigcModelTier.trim() : '';
      if (tier === 'none' || tier === '') {
        next.l2ModelId = 'none';
        next.enableL2 = false;
      } else if (isValidL2ModelId(tier)) {
        next.l2ModelId = tier;
        next.enableL2 = true;
      } else {
        throw Object.assign(new Error(`非法的 aigcModelTier: ${tier}`), { statusCode: 400 });
      }
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'l2ModelId')) {
      const rawL2 = typeof rawPatch.l2ModelId === 'string' ? rawPatch.l2ModelId.trim() : '';
      if (rawL2 === 'none') {
        next.l2ModelId = 'none';
        next.enableL2 = false;
      } else if (isValidL2ModelId(rawL2)) {
        next.l2ModelId = rawL2;
      } else {
        throw Object.assign(new Error(`非法的 L2 模型 ID: ${String(rawPatch.l2ModelId ?? '')}`), { statusCode: 400 });
      }
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'enableL2')) {
      next.enableL2 = Boolean(rawPatch.enableL2) && next.l2ModelId !== 'none';
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'includeTables')) next.includeTables = Boolean(rawPatch.includeTables);
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'sensitivity')) {
      const rawS = String(rawPatch.sensitivity || '').trim().toLowerCase();
      const s = rawS === 'loose' ? 'relaxed' : rawS;
      if (!['relaxed', 'standard', 'strict'].includes(s)) {
        throw Object.assign(new Error(`非法的 sensitivity: ${rawS}`), { statusCode: 400 });
      }
      next.plagSensitivity = s;
      next.aiSensitivity = s;
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'plagSensitivity')) {
      const rawS = String(rawPatch.plagSensitivity || '').trim().toLowerCase();
      const s = rawS === 'loose' ? 'relaxed' : rawS;
      if (!['relaxed', 'standard', 'strict'].includes(s)) {
        throw Object.assign(new Error(`非法的 plagSensitivity: ${rawS}`), { statusCode: 400 });
      }
      next.plagSensitivity = s;
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'aiSensitivity')) {
      const rawS = String(rawPatch.aiSensitivity || '').trim().toLowerCase();
      const s = rawS === 'loose' ? 'relaxed' : rawS;
      if (!['relaxed', 'standard', 'strict'].includes(s)) {
        throw Object.assign(new Error(`非法的 aiSensitivity: ${rawS}`), { statusCode: 400 });
      }
      next.aiSensitivity = s;
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'whitelistTerms') || Object.prototype.hasOwnProperty.call(rawPatch, 'ignoreTerms')) {
      const list = Object.prototype.hasOwnProperty.call(rawPatch, 'whitelistTerms') ? rawPatch.whitelistTerms : rawPatch.ignoreTerms;
      if (!Array.isArray(list)) {
        throw Object.assign(new Error('whitelistTerms / ignoreTerms 必须为字符串数组'), { statusCode: 400 });
      }
      next.whitelistTerms = [...new Set(list.map((t) => String(t || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200);
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'customCliches')) {
      if (!Array.isArray(rawPatch.customCliches)) {
        throw Object.assign(new Error('customCliches 必须为字符串数组'), { statusCode: 400 });
      }
      next.customCliches = [...new Set(rawPatch.customCliches.map((t) => String(t || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200);
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'topK')) {
      next.topK = Math.round(clampNum(rawPatch.topK, 1, 20, cur.topK));
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'simWarnThreshold')) {
      next.simWarnThreshold = Math.round(clampNum(rawPatch.simWarnThreshold, 0.1, 0.98, cur.simWarnThreshold) * 1000) / 1000;
    }
    if (Object.prototype.hasOwnProperty.call(rawPatch, 'simHighThreshold')) {
      next.simHighThreshold = Math.round(clampNum(rawPatch.simHighThreshold, next.simWarnThreshold, 0.99, cur.simHighThreshold) * 1000) / 1000;
    }
    return saveIntegrityConfigLocked(bridge, next);
  }

  function listModels({ excludeJobId = '' } = {}) {
    const cfg = getConfig();
    let cacheRoot = '';
    if (cfg.cacheRootDir) {
      try { cacheRoot = validateCacheRootDir(cfg.cacheRootDir, pathOpts); } catch { cacheRoot = ''; }
    }
    const diskSpace = cacheRoot ? checkDiskSpace(cacheRoot, 0) : null;
    const isActiveDl = Boolean(
      activeJob
      && activeJob.type === 'download_model'
      && (!excludeJobId || activeJob.jobId !== excludeJobId)
      && activeJob.meta,
    );
    const activeDownloadModelId = isActiveDl ? activeJob.meta.modelId : '';
    const models = Object.values(MODEL_CATALOG).map((entry) => {
      const inspected = inspectModelDir(cacheRoot, entry.id);
      const status = activeDownloadModelId === entry.id ? 'downloading' : inspected.status;
      return { ...entry, ...inspected, status };
    });
    return {
      cacheRootDir: cacheRoot,
      diskSpace,
      mirrors: Object.values(HF_MIRRORS),
      models,
      activeJob: serializeActiveJob(activeJob),
    };
  }

  function deleteModel(modelId, cacheRootOverride = '') {
    assertIdle();
    const cacheRoot = getValidatedCacheRoot(cacheRootOverride);
    const res = deleteModelVerified(cacheRoot, modelId);
    return { ...res, models: listModels().models };
  }

  function clearCache(scope = 'all', cacheRootOverride = '') {
    assertIdle();
    const cacheRoot = getValidatedCacheRoot(cacheRootOverride);
    const res = clearCacheVerified(cacheRoot, scope);
    const normScope = String(scope || 'all').trim().toLowerCase();
    if (normScope === 'para_cache' || normScope === 'para' || normScope === 'all') {
      clearPersistedDocReports();
    }
    return { ...res, cacheRootDir: cacheRoot };
  }

  function filterEntryForDocQuery(entry, queryNorm) {
    if (!entry) return null;
    if (!queryNorm) return entry;
    const entryKind = String(entry.jobType || entry.kind || entry.type || '');
    if (entryKind === 'scan' || entryKind === 'import_report') {
      const entryDoc = String(entry.docPath || (entry.meta && entry.meta.docPath) || '').trim();
      if (!entryDoc) return null;
      return normCmpPath(entryDoc) === queryNorm ? entry : null;
    }
    return entry;
  }

  function getStatus(queryPath = '') {
    let queryNorm = '';
    if (typeof queryPath === 'string' && queryPath.trim()) {
      try {
        queryNorm = normCmpPath(assertNoUnsafePath(queryPath));
      } catch {
        queryNorm = '__invalid_query_path__';
      }
    }
    const memResult = filterEntryForDocQuery(lastResult, queryNorm);
    const persisted = queryNorm ? loadPersistedDocReport(queryNorm) : { scanResult: null, importedResult: null };
    return {
      busy: Boolean(activeJob),
      activeJob: serializeActiveJob(activeJob),
      lastPartial: filterEntryForDocQuery(lastPartial, queryNorm),
      lastResult: memResult || persisted.scanResult || persisted.importedResult || null,
      savedScan: persisted.scanResult || null,
      savedImported: persisted.importedResult || null,
      lastError: filterEntryForDocQuery(lastError, queryNorm),
      config: getConfig(),
    };
  }

  function cancel() {
    if (!activeJob && !activeChild) {
      return { cancelled: false, message: '当前无运行中的任务' };
    }
    const jobId = activeJob ? activeJob.jobId : '';
    cancelRequested = true;
    killProcessTree(activeChild);
    return { cancelled: true, jobId };
  }

  function shutdown() {
    if (activeChild) {
      cancelRequested = true;
      killProcessTree(activeChild);
      activeChild = null;
    }
    activeJob = null;
  }

  function startWorkerJob({ type, command, payload, meta = {}, extraEnv = {} }) {
    assertIdle();
    const cfg = getConfig();
    const py = resolveSelectedPythonInternal(cfg.pythonId, true);
    if (!py || !py.executable) {
      throw Object.assign(new Error('未找到可用的 Python 解释器，请先检查本地环境配置'), { statusCode: 400 });
    }
    const workerScript = join(ENGINE_DIR, 'integrity_worker.py');
    if (!existsSync(workerScript)) {
      throw Object.assign(new Error('后端检测引擎 integrity_worker.py 尚未安装就绪'), { statusCode: 503 });
    }

    const jobId = `int_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
    const startedAt = new Date().toISOString();
    const ctxFields = buildJobContextFields(meta);
    const job = {
      jobId,
      type,
      status: 'running',
      startedAt,
      updatedAt: startedAt,
      stage: 'starting',
      progress: 0,
      message: '正在启动本地检测引擎...',
      meta: ctxFields.meta,
    };

    const isOfflineCommand = command !== 'download_model';
    const childEnv = {
      ...process.env,
      ...(isOfflineCommand ? OFFLINE_WORKER_ENV : {}),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      DO_NOT_TRACK: '1',
      ...extraEnv,
    };
    const child = spawn(py.executable, ['-I', '-X', 'utf8', workerScript, command], {
      cwd: CORE_DIR,
      env: childEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    activeJob = job;
    activeChild = child;
    cancelRequested = false;
    lastPartial = null;
    lastError = null;

    const fullPayload = { ...payload, action: command, jobId };
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(fullPayload), 'utf8');

    emit('integrity-event', {
      type: 'started',
      jobId,
      jobType: type,
      kind: type,
      status: 'running',
      startedAt,
      ...ctxFields,
      ts: Date.now(),
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let finalResult = null;
    let workerError = '';
    let finalized = false;

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) return;
      let evt;
      try { evt = JSON.parse(line); } catch { return; }
      if (!evt || typeof evt !== 'object') return;
      const evtType = String(evt.type || evt.event || 'progress');
      let enriched = {
        ...evt,
        type: evtType,
        jobId,
        jobType: type,
        kind: type,
        ...ctxFields,
        ts: Date.now(),
      };
      if (activeJob && activeJob.jobId === jobId) {
        activeJob.updatedAt = new Date().toISOString();
        if (typeof evt.stage === 'string') activeJob.stage = evt.stage;
        if (typeof evt.message === 'string') activeJob.message = evt.message;
        else if (typeof evt.detail === 'string') activeJob.message = evt.detail;
        if (Number.isFinite(Number(evt.progress))) {
          activeJob.progress = Math.max(0, Math.min(100, Number(evt.progress)));
        } else if (Number.isFinite(Number(evt.current)) && Number.isFinite(Number(evt.total)) && Number(evt.total) > 0) {
          activeJob.progress = Math.max(0, Math.min(100, Math.round((Number(evt.current) / Number(evt.total)) * 100)));
        }
      }
      if (evtType === 'error' || evt.ok === false) {
        workerError = String(evt.error || evt.message || '检测引擎返回错误');
        lastError = {
          jobId,
          type,
          kind: type,
          finishedAt: new Date().toISOString(),
          error: workerError,
          ...ctxFields,
          detail: evt,
        };
      } else if (evtType === 'result' || evtType === 'done' || evtType === 'complete' || evtType === 'finished') {
        finalResult = evt.result !== undefined ? evt.result : (evt.data !== undefined ? evt.data : evt);
        const refreshedModels = type === 'download_model' ? listModels({ excludeJobId: jobId }).models : undefined;
        if (refreshedModels) {
          enriched = { ...enriched, models: refreshedModels };
        }
        lastResult = {
          jobId,
          type,
          kind: type,
          status: 'completed',
          finishedAt: new Date().toISOString(),
          ...ctxFields,
          ...(refreshedModels ? { models: refreshedModels } : {}),
          result: finalResult,
        };
        if (type === 'scan' && ctxFields.docPath && finalResult) {
          persistDocReport(ctxFields.docPath, 'scanResult', lastResult);
        }
      } else {
        lastPartial = enriched;
      }
      emit('integrity-event', enriched);
    };

    const finalize = (code, signal, spawnErr = null) => {
      if (finalized) return;
      finalized = true;
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (activeChild === child) activeChild = null;
      if (activeJob && activeJob.jobId === jobId) activeJob = null;

      if (cancelRequested) {
        cancelRequested = false;
        lastResult = {
          jobId,
          type,
          kind: type,
          status: 'cancelled',
          finishedAt: new Date().toISOString(),
          ...ctxFields,
          result: null,
        };
        emit('integrity-event', {
          type: 'cancelled',
          jobId,
          jobType: type,
          kind: type,
          status: 'cancelled',
          message: '任务已取消',
          ...ctxFields,
          ts: Date.now(),
        });
        return;
      }
      if (!spawnErr && code === 0 && !workerError) {
        if (!finalResult) {
          const fallbackRes = lastPartial || { ok: true };
          const refreshedModels = type === 'download_model' ? listModels({ excludeJobId: jobId }).models : undefined;
          lastResult = {
            jobId,
            type,
            kind: type,
            status: 'completed',
            finishedAt: new Date().toISOString(),
            ...ctxFields,
            ...(refreshedModels ? { models: refreshedModels } : {}),
            result: fallbackRes,
          };
          emit('integrity-event', {
            type: 'completed',
            jobId,
            jobType: type,
            kind: type,
            status: 'completed',
            ...ctxFields,
            ...(refreshedModels ? { models: refreshedModels } : {}),
            result: fallbackRes,
            ts: Date.now(),
          });
        }
        return;
      }
      const errMsg = (spawnErr && spawnErr.message)
        || workerError
        || stderrBuf.trim()
        || `检测引擎异常退出 (code=${code}, signal=${signal || 'none'})`;
      lastError = {
        jobId,
        type,
        kind: type,
        finishedAt: new Date().toISOString(),
        error: errMsg,
        ...ctxFields,
        code,
        signal: signal || null,
      };
      emit('integrity-event', {
        type: 'error',
        jobId,
        jobType: type,
        kind: type,
        status: 'failed',
        error: errMsg,
        ...ctxFields,
        code,
        ts: Date.now(),
      });
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx);
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > MAX_STDERR_BYTES) {
        stderrBuf = stderrBuf.slice(stderrBuf.length - MAX_STDERR_BYTES);
      }
    });
    child.on('error', (err) => finalize(-1, null, err));
    child.on('close', (code, signal) => finalize(code, signal, null));

    return { jobId, type, kind: type, status: 'running', startedAt, ...ctxFields };
  }

  function startDownloadModel(body = {}) {
    if (!isPlainObject(body)) {
      throw Object.assign(new Error('请求体必须为 JSON 对象'), { statusCode: 400 });
    }
    const modelId = String(body.modelId || '').trim();
    if (!hasOwnCatalogModel(modelId)) {
      throw Object.assign(new Error(`未知或不支持的模型 ID: ${modelId}`), { statusCode: 400 });
    }
    const cfg = getConfig();
    const rawMirror = String(body.mirror || body.hfMirror || body.hfSource || cfg.hfMirror || 'hf-mirror').trim();
    const mirrorId = rawMirror === 'mirror' ? 'hf-mirror' : rawMirror;
    if (!hasOwnMirror(mirrorId)) {
      throw Object.assign(new Error(`不支持的镜像源: ${rawMirror}`), { statusCode: 400 });
    }
    const rawCache = typeof body.cacheRootDir === 'string' && body.cacheRootDir.trim()
      ? body.cacheRootDir
      : (typeof body.cacheDir === 'string' && body.cacheDir.trim() ? body.cacheDir : '');
    const cacheRoot = getValidatedCacheRoot(rawCache);
    const model = MODEL_CATALOG[modelId];
    const requiredMb = Math.ceil(model.approxSizeMb * 2);
    const space = checkDiskSpace(cacheRoot, requiredMb);
    if (!space.ok) {
      throw Object.assign(
        new Error(`磁盘剩余空间不足：${space.probeDir} 仅剩 ${space.freeMb} MB，下载 ${model.name} 至少需要 ${requiredMb} MB（含暂存与最终目录 2× 预留空间）`),
        { statusCode: 400, freeMb: space.freeMb, requiredMb },
      );
    }
    assertIdle();
    mkdirSync(join(cacheRoot, 'models'), { recursive: true });
    const mirrorObj = HF_MIRRORS[mirrorId];
    return startWorkerJob({
      type: 'download_model',
      command: 'download_model',
      meta: { modelId, mirror: mirrorId, approxSizeMb: model.approxSizeMb },
      extraEnv: { HF_ENDPOINT: mirrorObj.endpoint },
      payload: {
        modelId,
        repoId: model.repoId,
        mirror: mirrorId,
        hfEndpoint: mirrorObj.endpoint,
        cacheRoot,
        cacheRootDir: cacheRoot,
        targetDir: join(cacheRoot, 'models', modelId),
        sentinelName: SENTINEL_NAME,
      },
    });
  }

  function startIndexCorpus(body = {}) {
    if (!isPlainObject(body)) {
      throw Object.assign(new Error('请求体必须为 JSON 对象'), { statusCode: 400 });
    }
    const cfg = getConfig();
    const bodyCfg = isPlainObject(body.config) ? body.config : {};
    const rawCache = String(body.cacheRootDir || body.cacheDir || bodyCfg.cacheRootDir || bodyCfg.cacheDir || '').trim();
    const cacheRoot = getValidatedCacheRoot(rawCache);
    const rawDirs = Array.isArray(body.corpusDirs)
      ? body.corpusDirs
      : (Array.isArray(bodyCfg.corpusDirs) ? bodyCfg.corpusDirs : cfg.corpusDirs);
    if (!Array.isArray(rawDirs) || rawDirs.length === 0) {
      throw Object.assign(new Error('请先配置至少一个本地文献语料目录'), { statusCode: 400 });
    }
    if (rawDirs.length > MAX_CORPUS_DIRS) {
      throw Object.assign(new Error(`文献语料目录数量超出上限（最多 ${MAX_CORPUS_DIRS} 个）`), { statusCode: 400 });
    }
    const corpusDirs = [];
    for (const item of rawDirs) {
      if (isPlainObject(item) && item.enabled === false) continue;
      corpusDirs.push(validateCorpusDir(isPlainObject(item) ? item.path : item, { ...pathOpts, requireExisting: true }));
    }
    if (corpusDirs.length === 0) {
      throw Object.assign(new Error('请先启用至少一个本地文献语料目录'), { statusCode: 400 });
    }
    const hasExplicitL1 = [body.modelId, body.plagL1Model, body.l1Model, bodyCfg.plagL1Model, bodyCfg.l1Model]
      .some((v) => typeof v === 'string' && v.trim() !== '');
    const explicitL1 = String(
      body.modelId || body.plagL1Model || body.l1Model || bodyCfg.plagL1Model || bodyCfg.l1Model || '',
    ).trim();
    const selectedL1 = hasExplicitL1
      ? explicitL1
      : (body.enablePlagL1 === false || body.enableL1 === false || bodyCfg.enableL1Semantic === false
        ? 'none'
        : String(cfg.plagL1Model || 'none').trim());
    if (selectedL1 !== 'none' && (!hasOwnCatalogModel(selectedL1) || MODEL_CATALOG[selectedL1].tier !== 'L1')) {
      throw Object.assign(new Error(`非法的语料索引 L1 模型 ID: ${selectedL1}`), { statusCode: 400 });
    }
    const isL1Selected = selectedL1 !== 'none';
    const isL1Installed = isL1Selected ? inspectModelDir(cacheRoot, selectedL1).installed : false;
    const buildBge = isL1Selected && isL1Installed && body.buildBge !== false;
    return startWorkerJob({
      type: 'index_corpus',
      command: 'index_corpus',
      meta: {
        plagL1Model: selectedL1,
        ...(isL1Selected ? { modelId: selectedL1 } : {}),
        buildBge,
        corpusCount: corpusDirs.length,
      },
      payload: {
        cacheRoot,
        cacheRootDir: cacheRoot,
        corpusDirs,
        modelId: selectedL1,
        l1ModelId: selectedL1,
        plagL1Model: selectedL1,
        buildBge,
        modelDir: isL1Selected ? join(cacheRoot, 'models', selectedL1) : '',
        force: Boolean(body.force),
      },
    });
  }

  function startScan(body = {}) {
    if (!isPlainObject(body)) {
      throw Object.assign(new Error('请求体必须为 JSON 对象'), { statusCode: 400 });
    }
    const rawDoc = String(body.path || body.docPath || body.filePath || '').trim();
    if (!rawDoc) {
      throw Object.assign(new Error('缺少待检测文档路径 path / docPath'), { statusCode: 400 });
    }
    const absDoc = assertOutsideDataDir(assertDocPath(assertNoUnsafePath(rawDoc)), {
      ...pathOpts,
      errorMessage: '禁止通过检测接口访问插件内部数据目录',
    });
    if (!existsSync(absDoc)) {
      throw Object.assign(new Error(`待检测文档不存在: ${absDoc}`), { statusCode: 404 });
    }
    const cfg = getConfig();
    const bodyCfg = isPlainObject(body.config) ? body.config : {};
    const rawPlagModel = String(body.plagL1Model || body.l1Model || bodyCfg.plagL1Model || bodyCfg.l1Model || '').trim();
    let plagL1Model = cfg.plagL1Model;
    if (rawPlagModel) {
      if (rawPlagModel !== 'none' && (!hasOwnCatalogModel(rawPlagModel) || MODEL_CATALOG[rawPlagModel].tier !== 'L1')) {
        throw Object.assign(new Error(`非法的 plagL1Model: ${rawPlagModel}`), { statusCode: 400 });
      }
      plagL1Model = rawPlagModel;
    } else if (body.enablePlagL1 === false || body.enableL1 === false || bodyCfg.enableL1Semantic === false) {
      plagL1Model = 'none';
    } else if ((body.enablePlagL1 === true || body.enableL1 === true || bodyCfg.enableL1Semantic === true) && plagL1Model === 'none') {
      plagL1Model = cfg.l1ModelId || 'bge-small-zh-v1.5';
    }
    const enableL1 = plagL1Model !== 'none';
    const hasBodyTier = Object.prototype.hasOwnProperty.call(body, 'aigcModelTier');
    const hasCfgTier = Object.prototype.hasOwnProperty.call(bodyCfg, 'aigcModelTier');
    const rawTierOpt = hasBodyTier ? body.aigcModelTier : (hasCfgTier ? bodyCfg.aigcModelTier : undefined);
    if ((hasBodyTier || hasCfgTier) && rawTierOpt !== null && typeof rawTierOpt !== 'string') {
      throw Object.assign(new Error(`非法的 aigcModelTier: ${String(rawTierOpt)}`), { statusCode: 400 });
    }
    const tierOpt = typeof rawTierOpt === 'string' ? rawTierOpt.trim() : '';
    if ((hasBodyTier || hasCfgTier) && tierOpt !== '' && tierOpt !== 'none' && !isValidL2ModelId(tierOpt)) {
      throw Object.assign(new Error(`非法的 aigcModelTier: ${tierOpt}`), { statusCode: 400 });
    }
    const hasBodyL2 = Object.prototype.hasOwnProperty.call(body, 'l2ModelId');
    const rawL2Opt = hasBodyL2 ? body.l2ModelId : undefined;
    const explicitL2 = typeof rawL2Opt === 'string' ? rawL2Opt.trim() : '';
    if (hasBodyL2 && explicitL2 !== 'none' && !isValidL2ModelId(explicitL2)) {
      throw Object.assign(new Error(`非法的 L2 模型 ID: ${String(rawL2Opt ?? '')}`), { statusCode: 400 });
    }
    const l2ModelId = hasBodyL2
      ? explicitL2
      : ((hasBodyTier || hasCfgTier) ? (tierOpt || 'none') : (cfg.l2ModelId || 'none'));
    if (l2ModelId !== 'none' && !isValidL2ModelId(l2ModelId)) {
      throw Object.assign(new Error(`非法的 L2 模型 ID: ${l2ModelId}`), { statusCode: 400 });
    }
    const rawEnableL2 = body.enableL2 !== undefined
      ? Boolean(body.enableL2)
      : (body.enableAigcL2 !== undefined
        ? Boolean(body.enableAigcL2)
        : ((hasBodyTier || hasCfgTier) ? (tierOpt !== '' && tierOpt !== 'none') : cfg.enableL2));
    const enableL2 = l2ModelId !== 'none' && rawEnableL2;
    const includeTables = body.includeTables !== undefined
      ? Boolean(body.includeTables)
      : (bodyCfg.includeTables !== undefined ? Boolean(bodyCfg.includeTables) : cfg.includeTables);
    const l1ModelId = enableL1 ? plagL1Model : cfg.l1ModelId;
    const rawCache = String(body.cacheRootDir || body.cacheDir || bodyCfg.cacheRootDir || bodyCfg.cacheDir || cfg.cacheRootDir || '').trim();
    const cacheRoot = rawCache ? validateCacheRootDir(rawCache, pathOpts) : '';
    if (!cacheRoot) {
      throw Object.assign(new Error('启动离线检测前请先设置有效的本地模型/段落缓存目录'), { statusCode: 400 });
    }
    const rawDirs = Array.isArray(body.corpusDirs)
      ? body.corpusDirs
      : (Array.isArray(bodyCfg.corpusDirs) ? bodyCfg.corpusDirs : cfg.corpusDirs);
    const corpusDirs = [];
    if (Array.isArray(rawDirs)) {
      for (const item of rawDirs.slice(0, MAX_CORPUS_DIRS)) {
        if (isPlainObject(item) && item.enabled === false) continue;
        corpusDirs.push(validateCorpusDir(isPlainObject(item) ? item.path : item, { ...pathOpts, requireExisting: true }));
      }
    }
    const rawSens = String(body.sensitivity || body.plagSensitivity || bodyCfg.sensitivity || cfg.plagSensitivity || 'standard').toLowerCase();
    const sensitivity = rawSens === 'loose' ? 'relaxed' : (['relaxed', 'standard', 'strict'].includes(rawSens) ? rawSens : 'standard');
    const ignoreTerms = Array.isArray(body.ignoreTerms || body.whitelistTerms || bodyCfg.ignoreTerms)
      ? [...new Set((body.ignoreTerms || body.whitelistTerms || bodyCfg.ignoreTerms).map((t) => String(t || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200)
      : cfg.whitelistTerms;
    const customCliches = Array.isArray(body.customCliches || bodyCfg.customCliches)
      ? [...new Set((body.customCliches || bodyCfg.customCliches).map((t) => String(t || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 200)
      : cfg.customCliches;

    return startWorkerJob({
      type: 'scan',
      command: 'scan',
      meta: { docPath: absDoc, plagL1Model, enableL1, enableL2, l2ModelId: enableL2 ? l2ModelId : 'none', includeTables },
      payload: {
        docPath: absDoc,
        filePath: absDoc,
        excludeFile: absDoc,
        cacheRoot,
        cacheRootDir: cacheRoot,
        corpusDirs,
        reindexIfStale: body.reindexIfStale !== false,
        enablePlag: body.checkPlagiarism !== undefined ? Boolean(body.checkPlagiarism) : (body.enablePlag !== undefined ? Boolean(body.enablePlag) : true),
        enableAigc: body.checkAigc !== undefined ? Boolean(body.checkAigc) : (body.enableAigc !== undefined ? Boolean(body.enableAigc) : true),
        enableL0: body.enableL0 !== undefined ? Boolean(body.enableL0) : true,
        enableL1,
        enablePlagL1: enableL1,
        plagL1Model,
        enableL2,
        enableAigcL2: enableL2,
        aigcModelTier: enableL2 ? l2ModelId : 'none',
        includeTables,
        sensitivity,
        plagSensitivity: sensitivity,
        aiSensitivity: sensitivity,
        ignoreTerms,
        whitelistTerms: ignoreTerms,
        customCliches,
        l1ModelId,
        l1ModelDir: join(cacheRoot, 'models', l1ModelId),
        l2ModelId,
        l2ModelDir: (l2ModelId && l2ModelId !== 'none') ? join(cacheRoot, 'models', l2ModelId) : '',
        topK: Math.round(clampNum(body.topK, 1, 20, cfg.topK)),
        simWarnThreshold: clampNum(body.simWarnThreshold, 0.1, 0.98, cfg.simWarnThreshold),
        simHighThreshold: clampNum(body.simHighThreshold, 0.1, 0.99, cfg.simHighThreshold),
        force: Boolean(body.force),
        ...(Array.isArray(body.blocks) ? { blocks: body.blocks.slice(0, 5000) } : {}),
      },
    });
  }

  const REPORT_ALLOWED_EXTS = new Set(['.html', '.htm', '.pdf', '.txt']);
  const MAX_REPORT_FILE_BYTES = 30 * 1024 * 1024;
  const MAX_REPORT_PASTE_BYTES = 500 * 1024;

  function validateReportFilePath(rawReport) {
    if (typeof rawReport !== 'string' || !rawReport.trim()) return '';
    const trimmed = assertNoUnsafePath(rawReport);
    if (/^(?:\\\\|\/\/)/.test(trimmed)) {
      throw Object.assign(new Error('禁止使用网络共享（UNC）路径作为查重报告路径'), { statusCode: 400 });
    }
    if (!isAbsolute(trimmed)) {
      throw Object.assign(new Error('查重报告文件路径必须为绝对路径'), { statusCode: 400 });
    }
    const abs = resolve(trimmed);
    assertOutsideDataDir(abs, { ...pathOpts, errorMessage: '禁止通过查重报告接口访问插件内部数据目录' });
    const ext = extname(abs).toLowerCase();
    if (!REPORT_ALLOWED_EXTS.has(ext)) {
      throw Object.assign(new Error(`查重报告仅支持 .html / .htm / .pdf / .txt 格式（收到: ${ext || '无扩展名'}）`), { statusCode: 400 });
    }
    let st;
    try { st = lstatSync(abs); } catch (err) {
      if (err && err.code === 'ENOENT') throw Object.assign(new Error(`查重报告文件不存在: ${abs}`), { statusCode: 404 });
      throw Object.assign(new Error(`无法访问查重报告文件: ${err.message}`), { statusCode: 400 });
    }
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error('安全拦截：禁止读取符号链接查重报告文件'), { statusCode: 403 });
    }
    if (!st.isFile()) {
      throw Object.assign(new Error('查重报告路径必须是普通文件'), { statusCode: 400 });
    }
    const real = realpathSync(abs);
    assertOutsideDataDir(real, { ...pathOpts, errorMessage: '禁止通过查重报告接口访问插件内部数据目录' });
    if (!REPORT_ALLOWED_EXTS.has(extname(real).toLowerCase())) {
      throw Object.assign(new Error('查重报告真实文件扩展名不受支持'), { statusCode: 400 });
    }
    if (st.size > MAX_REPORT_FILE_BYTES) {
      throw Object.assign(new Error(`查重报告文件超过 30 MB 安全上限（当前 ${(st.size / (1024 * 1024)).toFixed(1)} MB）`), { statusCode: 413 });
    }
    return abs;
  }

  async function importReport(body = {}) {
    if (!isPlainObject(body)) {
      throw Object.assign(new Error('请求体必须为 JSON 对象'), { statusCode: 400 });
    }
    const rawDoc = String(body.filePath || body.path || body.docPath || '').trim();
    let absDoc = '';
    if (rawDoc) {
      absDoc = assertOutsideDataDir(assertDocPath(assertNoUnsafePath(rawDoc)), {
        ...pathOpts,
        errorMessage: '禁止通过查重报告接口访问插件内部数据目录',
      });
      if (!existsSync(absDoc)) {
        throw Object.assign(new Error(`目标论文文档不存在: ${absDoc}`), { statusCode: 404 });
      }
    }
    const reportPath = validateReportFilePath(body.reportPath || '');
    const pastedText = body.pastedText === undefined || body.pastedText === null ? '' : body.pastedText;
    if (typeof pastedText !== 'string') {
      throw Object.assign(new Error('pastedText 必须为字符串'), { statusCode: 400 });
    }
    if (pastedText.includes('\0')) {
      throw Object.assign(new Error('pastedText 不可包含空字节'), { statusCode: 400 });
    }
    if (Buffer.byteLength(pastedText, 'utf8') > MAX_REPORT_PASTE_BYTES) {
      throw Object.assign(new Error('粘贴的查重报告文本超过 500 KB 安全上限'), { statusCode: 413 });
    }
    if (!reportPath && !pastedText.trim()) {
      throw Object.assign(new Error('请提供本地查重报告路径 (reportPath) 或粘贴查重报告文本 (pastedText)'), { statusCode: 400 });
    }
    let blocks = [];
    if (body.blocks !== undefined) {
      if (!Array.isArray(body.blocks)) {
        throw Object.assign(new Error('blocks 必须为数组'), { statusCode: 400 });
      }
      blocks = body.blocks.slice(0, 5000);
    }
    if (!absDoc && blocks.length === 0) {
      throw Object.assign(new Error('请提供论文文件路径 (filePath) 或段落数组 (blocks)'), { statusCode: 400 });
    }

    const cfg = getConfig();
    const py = resolveSelectedPythonInternal(cfg.pythonId, true);
    if (!py || !py.executable) {
      throw Object.assign(new Error('未找到可用的 Python 解释器，请先检查本地环境配置'), { statusCode: 400 });
    }
    const workerScript = join(ENGINE_DIR, 'integrity_worker.py');
    if (!existsSync(workerScript)) {
      throw Object.assign(new Error('后端检测引擎 integrity_worker.py 尚未安装就绪'), { statusCode: 503 });
    }

    const jobId = `int_imp_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
    const cacheRootSafe = cfg.cacheRootDir ? (() => { try { return validateCacheRootDir(cfg.cacheRootDir, pathOpts); } catch { return ''; } })() : '';
    const payload = {
      action: 'import_report',
      jobId,
      cacheRoot: cacheRootSafe,
      filePath: absDoc,
      docPath: absDoc,
      reportPath,
      pastedText,
      blocks,
      sensitivity: cfg.plagSensitivity,
      includeTables: body.includeTables !== undefined ? Boolean(body.includeTables) : cfg.includeTables,
    };

    const parsed = await new Promise((resolveP, rejectP) => {
      const child = spawn(py.executable, ['-I', '-X', 'utf8', workerScript, 'import_report'], {
        cwd: CORE_DIR,
        env: { ...process.env, ...OFFLINE_WORKER_ENV, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProcessTree(child);
        rejectP(Object.assign(new Error('导入查重报告超时（>45s），已中止处理'), { statusCode: 504 }));
      }, 45000);
      timer.unref();
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => { out += c.toString('utf8'); });
      child.stderr.on('data', (c) => {
        err += c.toString('utf8');
        if (err.length > MAX_STDERR_BYTES) err = err.slice(err.length - MAX_STDERR_BYTES);
      });
      child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); rejectP(e); } });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const obj = parseLastJsonLine(out);
        if (code !== 0 || !obj || obj.ok === false) {
          const msg = (obj && (obj.error || obj.message)) || err.trim() || `查重报告解析失败 (code=${code})`;
          const statusCode = obj && Number.isInteger(obj.statusCode) ? obj.statusCode : 400;
          const impCtx = buildJobContextFields(absDoc ? { docPath: absDoc } : {});
          lastError = {
            jobId,
            type: 'import_report',
            kind: 'import_report',
            finishedAt: new Date().toISOString(),
            error: msg,
            ...impCtx,
          };
          return rejectP(Object.assign(new Error(msg), { statusCode }));
        }
        resolveP(obj.result !== undefined && isPlainObject(obj.result) ? obj.result : obj);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload), 'utf8');
    });

    const mappedList = Array.isArray(parsed.mappedParagraphs)
      ? parsed.mappedParagraphs
      : (Array.isArray(parsed.items)
        ? parsed.items
        : (Array.isArray(parsed.paragraphs) ? parsed.paragraphs : Object.values(parsed.paragraphs || {})));
    const impCtx = buildJobContextFields(absDoc ? { docPath: absDoc } : {});
    const result = {
      ...parsed,
      ok: true,
      ...(absDoc ? { docPath: absDoc, filePath: absDoc } : {}),
      summary: isPlainObject(parsed.summary) ? parsed.summary : {},
      paragraphs: parsed.paragraphs !== undefined ? parsed.paragraphs : {},
      importedHits: Number.isFinite(Number(parsed.importedHits))
        ? Number(parsed.importedHits)
        : (Number.isFinite(Number(parsed.alignedSnippets)) ? Number(parsed.alignedSnippets) : mappedList.length),
      mappedParagraphs: mappedList,
    };
    lastResult = {
      jobId,
      type: 'import_report',
      kind: 'import_report',
      status: 'completed',
      finishedAt: new Date().toISOString(),
      ...impCtx,
      result,
    };
    if (absDoc) persistDocReport(absDoc, 'importedResult', lastResult);
    lastError = null;
    emit('integrity-event', {
      type: 'result',
      jobId,
      jobType: 'import_report',
      kind: 'import_report',
      status: 'completed',
      ...impCtx,
      result,
      ts: Date.now(),
    });
    return { ok: true, jobId, ...impCtx, ...result };
  }

  async function handleRoute(req, res, url, method) {
    const p = url.pathname;
    try {
      if (method === 'GET' && p === '/api/integrity/env') {
        const refreshRaw = String(url.searchParams.get('refresh') || '').trim().toLowerCase();
        const refresh = refreshRaw === '1' || refreshRaw === 'true';
        return sendJson(res, 200, { ok: true, ...probeEnvironment({ refresh }) });
      }
      if (method === 'GET' && p === '/api/integrity/config') {
        return sendJson(res, 200, { ok: true, config: getConfig() });
      }
      if (method === 'POST' && p === '/api/integrity/config') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, config: updateConfig(body) });
      }
      if (method === 'GET' && p === '/api/integrity/models') {
        return sendJson(res, 200, { ok: true, ...listModels() });
      }
      if (method === 'POST' && p === '/api/integrity/models/download') {
        const body = await readJson(req);
        return sendJson(res, 202, { ok: true, ...startDownloadModel(body) });
      }
      if (method === 'POST' && p === '/api/integrity/models/delete') {
        const body = await readJson(req);
        if (!isPlainObject(body)) return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
        const cacheOverride = typeof body.cacheRootDir === 'string' && body.cacheRootDir.trim()
          ? body.cacheRootDir
          : (typeof body.cacheDir === 'string' && body.cacheDir.trim() ? body.cacheDir : '');
        return sendJson(res, 200, { ok: true, ...deleteModel(body.modelId, cacheOverride) });
      }
      if (method === 'POST' && p === '/api/integrity/cache/clear') {
        const body = await readJson(req);
        const scope = isPlainObject(body) && body.scope !== undefined ? body.scope : 'all';
        const cacheOverride = isPlainObject(body)
          ? (typeof body.cacheRootDir === 'string' && body.cacheRootDir.trim()
            ? body.cacheRootDir
            : (typeof body.cacheDir === 'string' && body.cacheDir.trim() ? body.cacheDir : ''))
          : '';
        return sendJson(res, 200, { ok: true, ...clearCache(scope, cacheOverride) });
      }
      if (method === 'POST' && (p === '/api/integrity/corpus/index' || p === '/api/integrity/index')) {
        const body = await readJson(req);
        return sendJson(res, 202, { ok: true, ...startIndexCorpus(body) });
      }
      if (method === 'POST' && (p === '/api/integrity/scan' || p === '/api/integrity/run')) {
        const body = await readJson(req, 4 * 1024 * 1024);
        return sendJson(res, 202, { ok: true, ...startScan(body) });
      }
      if (method === 'POST' && p === '/api/integrity/report/import') {
        const body = await readJson(req, 4 * 1024 * 1024);
        return sendJson(res, 200, await importReport(body));
      }
      if (method === 'POST' && (p === '/api/integrity/cancel' || p === '/api/integrity/stop')) {
        return sendJson(res, 200, { ok: true, ...cancel() });
      }
      if (method === 'GET' && p === '/api/integrity/status') {
        const queryPath = String(url.searchParams.get('path') || '').trim();
        return sendJson(res, 200, { ok: true, ...getStatus(queryPath) });
      }
      return sendJson(res, 404, { ok: false, error: `Unknown Integrity API: ${p}` });
    } catch (err) {
      const status = (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600)
        ? err.statusCode
        : 500;
      const payload = { ok: false, error: (err && err.message) || String(err) };
      if (err && err.busy) {
        payload.busy = true;
        payload.activeJob = err.activeJob || serializeActiveJob(activeJob);
      }
      if (err && err.freeMb !== undefined) payload.freeMb = err.freeMb;
      if (err && err.requiredMb !== undefined) payload.requiredMb = err.requiredMb;
      return sendJson(res, status, payload);
    }
  }

  return {
    probeEnvironment,
    getConfig,
    updateConfig,
    listModels,
    deleteModel,
    clearCache,
    startDownloadModel,
    startIndexCorpus,
    startScan,
    importReport,
    getStatus,
    cancel,
    shutdown,
    handleRoute,
  };
}
