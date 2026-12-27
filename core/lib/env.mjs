import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const CORE_DIR = resolve(__dirname, '..');
export const PUBLIC_DIR = join(CORE_DIR, 'public');
export const ENGINE_DIR = join(CORE_DIR, 'engine');

export function resolveDataDir(override = '') {
  const raw = String(override || process.env.MD_WORD_PREVIEW_DATA_DIR || '').trim();
  if (raw) return resolve(raw);
  return join(homedir(), '.md-word-preview');
}

export function resolveDataPaths(dataDir) {
  const root = resolve(dataDir);
  return {
    dataDir: root,
    presetsDir: join(root, 'presets'),
    cacheDir: join(root, 'cache'),
    statePath: join(root, 'state.json'),
    figureTagsPath: join(root, 'figure-tags.json'),
    blockTagsPath: join(root, 'block-tags.json'),
    bookmarksPath: join(root, 'bookmarks.json'),
    proposalsPath: join(root, 'proposals.json'),
    stagedAssetsDir: join(root, 'staged_assets'),
    historyDir: join(root, 'history'),
    runtimePath: join(root, 'runtime.json'),
  };
}

let cachedPythonMap = new Map();

const PYTHON_PROBE_CODE = 'import importlib.util, json, sys; vi = sys.version_info; print(json.dumps({"executable": sys.executable, "version": f"{vi.major}.{vi.minor}.{vi.micro}", "major": int(vi.major), "minor": int(vi.minor), "lxml": importlib.util.find_spec("lxml") is not None, "pymupdf": importlib.util.find_spec("fitz") is not None, "wordCom": bool(sys.platform == "win32" and importlib.util.find_spec("win32com") is not None)}))';

function stripMatchingQuotes(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function getEnvVal(env, key, platform = process.platform) {
  if (!env || typeof env !== 'object') return '';
  if (env[key] !== undefined && env[key] !== null) return String(env[key]);
  if (platform === 'win32') {
    const lower = key.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === lower && env[k] !== undefined && env[k] !== null) return String(env[k]);
    }
  }
  return '';
}

function canonicalPathKey(p, platform = process.platform) {
  const raw = stripMatchingQuotes(p);
  if (!raw) return '';
  let real = raw;
  try {
    real = realpathSync(raw);
  } catch {
    real = (platform === process.platform || !raw.startsWith('/')) ? resolve(raw) : raw.replace(/\/+/g, '/');
  }
  return (platform === 'win32' || platform === 'darwin') ? real.toLowerCase() : real;
}

export function canonicalPythonKey(p, platform = process.platform) {
  const raw = stripMatchingQuotes(p);
  if (!raw) return '';
  const normCase = (s) => ((platform === 'win32' || platform === 'darwin') ? s.toLowerCase() : s);
  const abs = (platform === process.platform || !raw.startsWith('/'))
    ? resolve(raw)
    : raw.replace(/\/+/g, '/');
  const dir1 = dirname(abs);
  const dir2 = dirname(dir1);
  let venvRoot = '';
  try {
    if (dir1 && existsSync(join(dir1, 'pyvenv.cfg'))) venvRoot = dir1;
    else if (dir2 && dir2 !== dir1 && existsSync(join(dir2, 'pyvenv.cfg'))) venvRoot = dir2;
  } catch {}
  if (venvRoot) {
    let rootReal = venvRoot;
    try { rootReal = realpathSync(venvRoot); } catch { rootReal = resolve(venvRoot); }
    return `${normCase(rootReal)}::venv`;
  }
  let real = abs;
  try { real = realpathSync(abs); } catch { real = abs; }
  return normCase(real);
}

function isPathInsideDir(targetPath, baseDir, platform = process.platform) {
  if (!targetPath || !baseDir) return false;
  const pathApi = platform === 'win32' ? win32 : posix;
  const normTarget = platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normBase = platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const rel = pathApi.relative(normBase, normTarget);
  if (!rel || rel === '.') return true;
  const isOutside = rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || pathApi.isAbsolute(rel);
  return !isOutside;
}

function isRunnableFile(filePath, platform = process.platform) {
  try {
    if (!filePath || !existsSync(filePath)) return false;
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isWindowsStorePythonStub(candidatePath, platform = process.platform) {
  if (platform !== 'win32') return false;
  const raw = stripMatchingQuotes(candidatePath);
  if (!raw) return false;
  const norm = raw.replace(/\//g, '\\');
  return /(?:^|[\\/])microsoft[\\/]windowsapps[\\/]python(?:w|\d+(?:\.\d+)*)?\.exe$/i.test(norm);
}

export function isValidPythonBasename(candidatePath) {
  const raw = stripMatchingQuotes(candidatePath);
  if (!raw || /[\\/]$/.test(raw)) return false;
  const name = basename(raw.replace(/\\/g, '/'));
  return /^python(?:3(?:\.\d+)*)?(?:\.exe)?$/i.test(name);
}

export function validatePythonExecutablePath(
  rawPath,
  { platform = process.platform, dataDir = '', dataDirReal = '', requireExists = true } = {},
) {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'invalid_type', error: 'pythonPath 必须为字符串' };
  }
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath)) {
    return { ok: false, reason: 'unsafe_chars', error: 'Python 路径不能包含空字节或换行符' };
  }
  if (rawPath.length > 1024) {
    return { ok: false, reason: 'too_long', error: 'pythonPath 长度不能超过 1024 个字符' };
  }
  const cleaned = stripMatchingQuotes(rawPath);
  if (!cleaned) {
    return { ok: false, reason: 'empty', error: 'Python 路径不能为空' };
  }
  if (cleaned.length > 1024) {
    return { ok: false, reason: 'too_long', error: 'pythonPath 长度不能超过 1024 个字符' };
  }
  if (/^[\\/]{2}[?.][\\/]/.test(cleaned)) {
    return { ok: false, reason: 'device_path', error: '禁止使用 Windows 扩展设备路径作为 Python 路径' };
  }
  if (platform === 'win32' && /^[\\/]{2}/.test(cleaned)) {
    return { ok: false, reason: 'unc_path', error: '禁止使用 UNC 网络共享路径作为 Python 路径' };
  }
  const pathApi = platform === 'win32' ? win32 : posix;
  const resolveForPlatform = (p) => (platform === process.platform ? resolve(p) : pathApi.resolve(p));
  if (!pathApi.isAbsolute(cleaned) && (platform !== process.platform || !isAbsolute(cleaned))) {
    return { ok: false, reason: 'not_absolute', error: '请填写 Python 可执行文件的绝对路径' };
  }
  if (isWindowsStorePythonStub(cleaned, platform)) {
    return { ok: false, reason: 'windows_store_stub', error: '检测到 Microsoft Store 空壳占位程序（WindowsApps），请指定实际安装的 Python 路径' };
  }
  if (!isValidPythonBasename(cleaned)) {
    return { ok: false, reason: 'invalid_basename', error: '仅允许指向 python / python3 可执行文件（如 python.exe 或 python3）' };
  }
  const abs = resolveForPlatform(cleaned);
  const dataDirAbs = dataDir ? resolveForPlatform(dataDir) : '';
  let resolvedDataDirReal = dataDirReal ? resolveForPlatform(dataDirReal) : '';
  if (!resolvedDataDirReal && dataDirAbs && platform === process.platform) {
    try {
      if (existsSync(dataDirAbs)) resolvedDataDirReal = realpathSync(dataDirAbs);
    } catch {}
  }
  if ((dataDirAbs && isPathInsideDir(abs, dataDirAbs, platform))
      || (resolvedDataDirReal && isPathInsideDir(abs, resolvedDataDirReal, platform))) {
    return { ok: false, reason: 'inside_data_dir', error: '禁止将插件内部数据目录中的文件指定为 Python 解释器' };
  }
  if (!requireExists) {
    return { ok: true, abs, real: abs };
  }
  let st;
  try {
    if (!existsSync(abs)) {
      return { ok: false, reason: 'not_found', error: `找不到指定的 Python 可执行文件: ${abs}` };
    }
    st = statSync(abs);
  } catch {
    return { ok: false, reason: 'not_found', error: `找不到指定的 Python 可执行文件: ${abs}` };
  }
  if (!st.isFile()) {
    return { ok: false, reason: 'not_file', error: `指定路径不是有效的 Python 可执行文件: ${abs}` };
  }
  if (platform !== 'win32') {
    try {
      accessSync(abs, constants.X_OK);
    } catch {
      return { ok: false, reason: 'not_executable', error: `指定的 Python 文件缺少可执行权限: ${abs}` };
    }
  }
  let real;
  try {
    real = realpathSync(abs);
  } catch {
    return { ok: false, reason: 'realpath_failed', error: `无法解析指定的 Python 真实路径: ${abs}` };
  }
  if (/^[\\/]{2}[?.][\\/]/.test(real)) {
    return { ok: false, reason: 'device_path', error: '禁止通过符号链接指向 Windows 扩展设备路径' };
  }
  if (platform === 'win32' && /^[\\/]{2}/.test(real)) {
    return { ok: false, reason: 'unc_path', error: '禁止通过符号链接指向 UNC 网络共享路径' };
  }
  if (isWindowsStorePythonStub(real, platform)) {
    return { ok: false, reason: 'windows_store_stub', error: '符号链接指向 Microsoft Store 空壳占位程序（WindowsApps），请指定实际安装的 Python 路径' };
  }
  if (!isValidPythonBasename(real)) {
    return { ok: false, reason: 'symlink_target_invalid', error: '符号链接指向的目标不是合法的 python / python3 可执行文件，已拒绝执行' };
  }
  if ((dataDirAbs && isPathInsideDir(real, dataDirAbs, platform))
      || (resolvedDataDirReal && isPathInsideDir(real, resolvedDataDirReal, platform))) {
    return { ok: false, reason: 'inside_data_dir', error: '禁止通过符号链接指向插件内部数据目录中的文件' };
  }
  return { ok: true, abs, real };
}

export function scorePythonCandidate(probe, { hasSoffice = false } = {}) {
  if (!probe || !probe.ok) return -1;
  return 100
    + (probe.lxml ? 400 : 0)
    + (probe.pymupdf ? 200 : 0)
    + (probe.wordCom ? 80 : 0)
    + (probe.pymupdf && hasSoffice && !probe.wordCom ? 20 : 0);
}

export function probePythonCandidate(command, prefixArgs = [], { timeoutMs = 4500, platform = process.platform } = {}) {
  const cmd = stripMatchingQuotes(command);
  const args = Array.isArray(prefixArgs) ? prefixArgs : [];
  if (!cmd || isWindowsStorePythonStub(cmd, platform)) return null;
  try {
    const res = spawnSync(cmd, [...args, '-c', PYTHON_PROBE_CODE], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    const rawOut = String(res.stdout || '').trim();
    if (res.status !== 0 || !rawOut) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(rawOut);
    } catch {
      const lines = rawOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
          try { parsed = JSON.parse(lines[i]); break; } catch {}
        }
      }
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const executable = String(parsed.executable || '').trim();
    if (!executable || isWindowsStorePythonStub(executable, platform)) return null;
    return {
      ok: true,
      command: cmd,
      prefixArgs: args,
      executable,
      version: String(parsed.version || ''),
      major: Number.isFinite(Number(parsed.major)) ? Number(parsed.major) : 0,
      minor: Number.isFinite(Number(parsed.minor)) ? Number(parsed.minor) : 0,
      lxml: Boolean(parsed.lxml),
      pymupdf: Boolean(parsed.pymupdf),
      wordCom: Boolean(parsed.wordCom),
    };
  } catch {
    return null;
  }
}

function listSubdirs(dir, { prefix = '', max = 24 } = {}) {
  if (!dir || !existsSync(dir)) return [];
  try {
    const pref = prefix.toLowerCase();
    return readdirSync(dir, { withFileTypes: true })
      .filter((ent) => (ent.isDirectory() || ent.isSymbolicLink()) && (!pref || ent.name.toLowerCase().startsWith(pref)))
      .map((ent) => ent.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      .slice(0, max);
  } catch {
    return [];
  }
}

function scanWindowsPyLauncher(addCandidate) {
  try {
    const res = spawnSync('py', ['-0p'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
    if (res.status !== 0 || !res.stdout) return;
    for (const line of String(res.stdout).split(/\r?\n/)) {
      const cleaned = line.replace(/^\s*-[^\s]+\s*(?:\*\s*)?/, '').trim();
      if (!cleaned || !/^[A-Za-z]:[\\/]/.test(cleaned)) continue;
      if (isValidPythonBasename(cleaned)) addCandidate(cleaned, 'auto');
    }
  } catch {}
}

function scanWindowsRegistryPython(addCandidate, env, canContinue) {
  const regKeys = [
    'HKCU\\Software\\Python\\PythonCore',
    'HKLM\\Software\\Python\\PythonCore',
    'HKLM\\Software\\WOW6432Node\\Python\\PythonCore',
  ];
  for (const key of regKeys) {
    for (const queryArgs of [['query', key, '/s', '/v', 'ExecutablePath'], ['query', key, '/s', '/ve']]) {
      if (!canContinue()) return;
      try {
        const res = spawnSync('reg.exe', queryArgs, {
          encoding: 'utf8',
          timeout: 1500,
          windowsHide: true,
        });
        if (res.status !== 0 || !res.stdout) continue;
        const isDefaultQuery = queryArgs.includes('/ve');
        let currentKey = '';
        for (const line of String(res.stdout).split(/\r?\n/)) {
          const trimmed = line.trim();
          if (/^HKEY_/i.test(trimmed)) {
            currentKey = trimmed;
            continue;
          }
          if (isDefaultQuery && !/\\InstallPath$/i.test(currentKey)) continue;
          const m = line.match(/^\s*(?:ExecutablePath|\([^)]+\))\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
          if (!m) continue;
          const expanded = stripMatchingQuotes(m[1]).replace(/%([^%]+)%/g, (_, k) => getEnvVal(env, k, 'win32'));
          if (!expanded) continue;
          const target = /\.exe$/i.test(expanded) ? expanded : join(expanded, 'python.exe');
          if (isValidPythonBasename(target)) addCandidate(target, 'auto');
        }
      } catch {}
    }
  }
}

function collectCondaPythons(condaRoots, platform, addCandidate) {
  const seenRoots = new Set();
  const validRoots = [];
  for (const root of condaRoots) {
    const cleaned = stripMatchingQuotes(root);
    if (!cleaned || !existsSync(cleaned)) continue;
    const key = canonicalPathKey(cleaned, platform);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    validRoots.push(cleaned);
    if (platform === 'win32') {
      addCandidate(join(cleaned, 'python.exe'), 'auto');
    } else {
      addCandidate(join(cleaned, 'bin', 'python3'), 'auto');
      addCandidate(join(cleaned, 'bin', 'python'), 'auto');
    }
  }
  for (const root of validRoots) {
    const envsDir = join(root, 'envs');
    for (const sub of listSubdirs(envsDir, { max: 12 })) {
      if (platform === 'win32') {
        addCandidate(join(envsDir, sub, 'python.exe'), 'auto');
      } else {
        addCandidate(join(envsDir, sub, 'bin', 'python'), 'auto');
        addCandidate(join(envsDir, sub, 'bin', 'python3'), 'auto');
      }
    }
  }
}

function collectWorkspaceVenvs(roots, platform, addCandidate) {
  const seenRoots = new Set();
  for (const r of roots) {
    const cleaned = stripMatchingQuotes(r);
    if (!cleaned || !existsSync(cleaned)) continue;
    const key = canonicalPathKey(cleaned, platform);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    for (const v of ['.venv', 'venv', 'env']) {
      if (platform === 'win32') {
        addCandidate(join(cleaned, v, 'Scripts', 'python.exe'), 'auto');
      } else {
        addCandidate(join(cleaned, v, 'bin', 'python'), 'auto');
        addCandidate(join(cleaned, v, 'bin', 'python3'), 'auto');
      }
    }
  }
}

export function discoverPythonCandidates(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || homedir();
  const cwd = options.cwd !== undefined ? options.cwd : process.cwd();
  const extraRoots = Array.isArray(options.extraRoots) ? options.extraRoots : [];
  const skipRegistry = Boolean(options.skipRegistry);
  const skipPyLauncher = Boolean(options.skipPyLauncher);
  const skipSystemScan = Boolean(options.skipSystemScan);
  const envNoAuto = getEnvVal(env, 'MD_WORD_PREVIEW_NO_AUTO_PYTHON', platform) === '1';
  const skipAutoDiscovery = Boolean(options.skipAutoDiscovery || envNoAuto);
  const extraCandidates = Array.isArray(options.extraCandidates) ? options.extraCandidates : [];

  const MAX_DISCOVERED = 24;
  const results = [];
  const seen = new Set();
  const canAddMore = () => results.length < MAX_DISCOVERED;

  function addCandidate(rawPath, source, prefixArgs = [], forceAllow = false) {
    if (!forceAllow && !canAddMore()) return;
    const cleaned = stripMatchingQuotes(rawPath);
    if (!cleaned || isWindowsStorePythonStub(cleaned, platform)) return;
    if (!isValidPythonBasename(cleaned)) return;
    if (!isRunnableFile(cleaned, platform)) return;
    let real = '';
    try {
      real = realpathSync(cleaned);
    } catch {
      return;
    }
    if (isWindowsStorePythonStub(real, platform) || !isValidPythonBasename(real)) return;
    const baseKey = canonicalPythonKey(cleaned, platform);
    const args = Array.isArray(prefixArgs) ? prefixArgs : [];
    const key = args.length ? `${baseKey}\0${args.join('\0')}` : baseKey;
    if (!key || seen.has(key)) return;
    seen.add(key);
    results.push({ command: cleaned, prefixArgs: args, source });
  }

  // Tier 2: PATH enumeration
  const pathEnv = getEnvVal(env, 'PATH', platform);
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathNames = platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
  for (const rawDir of pathEnv.split(pathSep)) {
    if (!canAddMore()) break;
    const dir = stripMatchingQuotes(rawDir);
    if (!dir) continue;
    if (platform === 'win32' && /microsoft[\\/]windowsapps[\\/]?$/i.test(dir)) continue;
    for (const name of pathNames) addCandidate(join(dir, name), 'path');
  }

  // Explicit extra candidates (preserving PATH dedup priority)
  for (const item of extraCandidates) {
    if (typeof item === 'string') {
      addCandidate(item, 'auto', [], true);
    } else if (item && typeof item === 'object') {
      const cmd = item.command || item.path || item.executable || '';
      const src = item.source === 'path' ? 'path' : 'auto';
      addCandidate(cmd, src, item.prefixArgs, true);
    }
  }

  if (skipAutoDiscovery || !canAddMore()) return results.slice(0, MAX_DISCOVERED);

  // Tier 3: Active virtualenvs & workspace virtualenvs
  const virtualEnv = getEnvVal(env, 'VIRTUAL_ENV', platform);
  if (virtualEnv) {
    if (platform === 'win32') addCandidate(join(virtualEnv, 'Scripts', 'python.exe'), 'auto');
    else {
      addCandidate(join(virtualEnv, 'bin', 'python'), 'auto');
      addCandidate(join(virtualEnv, 'bin', 'python3'), 'auto');
    }
  }
  const condaPrefix = getEnvVal(env, 'CONDA_PREFIX', platform);
  if (condaPrefix) {
    if (platform === 'win32') addCandidate(join(condaPrefix, 'python.exe'), 'auto');
    else {
      addCandidate(join(condaPrefix, 'bin', 'python'), 'auto');
      addCandidate(join(condaPrefix, 'bin', 'python3'), 'auto');
    }
  }
  collectWorkspaceVenvs([cwd, ...extraRoots], platform, addCandidate);

  const condaExe = getEnvVal(env, 'CONDA_EXE', platform);
  const condaExeBase = condaExe ? dirname(dirname(stripMatchingQuotes(condaExe))) : '';
  const mambaRoot = getEnvVal(env, 'MAMBA_ROOT_PREFIX', platform);
  const uvDirEnv = getEnvVal(env, 'UV_PYTHON_INSTALL_DIR', platform);

  if (platform === 'win32') {
    if (!skipPyLauncher && !skipSystemScan && canAddMore()) scanWindowsPyLauncher(addCandidate);
    if (!skipRegistry && !skipSystemScan && canAddMore()) scanWindowsRegistryPython(addCandidate, env, canAddMore);
    const userProfile = getEnvVal(env, 'USERPROFILE', platform) || homeDir;
    const localAppData = getEnvVal(env, 'LOCALAPPDATA', platform) || join(userProfile, 'AppData', 'Local');
    const appData = getEnvVal(env, 'APPDATA', platform) || join(userProfile, 'AppData', 'Roaming');
    const programFiles = getEnvVal(env, 'ProgramFiles', platform) || 'C:\\Program Files';

    const localPyDir = join(localAppData, 'Programs', 'Python');
    for (const sub of listSubdirs(localPyDir, { prefix: 'Python' })) addCandidate(join(localPyDir, sub, 'python.exe'), 'auto');
    if (!skipSystemScan) {
      for (const sub of listSubdirs(programFiles, { prefix: 'Python' })) addCandidate(join(programFiles, sub, 'python.exe'), 'auto');
      for (const sub of listSubdirs('C:\\', { prefix: 'Python' })) addCandidate(join('C:\\', sub, 'python.exe'), 'auto');
    }

    const uvDirs = [uvDirEnv, join(appData, 'uv', 'python'), join(localAppData, 'uv', 'python'), join(userProfile, '.local', 'share', 'uv', 'python')].filter(Boolean);
    for (const ud of uvDirs) {
      for (const sub of listSubdirs(ud, { max: 12 })) {
        addCandidate(join(ud, sub, 'python.exe'), 'auto');
        addCandidate(join(ud, sub, 'install', 'python.exe'), 'auto');
      }
    }
    const pyenvVersions = join(userProfile, '.pyenv', 'pyenv-win', 'versions');
    for (const sub of listSubdirs(pyenvVersions, { max: 12 })) addCandidate(join(pyenvVersions, sub, 'python.exe'), 'auto');
    addCandidate(join(userProfile, 'scoop', 'apps', 'python', 'current', 'python.exe'), 'auto');

    const condaBases = [condaExeBase, mambaRoot];
    const condaParents = skipSystemScan ? [userProfile, localAppData] : [userProfile, localAppData, 'C:\\ProgramData'];
    for (const parent of condaParents) {
      for (const name of ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge']) {
        condaBases.push(join(parent, name));
      }
    }
    collectCondaPythons(condaBases, platform, addCandidate);
  } else if (platform === 'darwin') {
    if (!skipSystemScan) {
      addCandidate('/opt/homebrew/bin/python3', 'auto');
      addCandidate('/usr/local/bin/python3', 'auto');
      const fwDir = '/Library/Frameworks/Python.framework/Versions';
      for (const sub of listSubdirs(fwDir, { max: 12 })) addCandidate(join(fwDir, sub, 'bin', 'python3'), 'auto');
    }
    const userLibPy = join(homeDir, 'Library', 'Python');
    for (const sub of listSubdirs(userLibPy, { max: 12 })) addCandidate(join(userLibPy, sub, 'bin', 'python3'), 'auto');
    const uvDirs = [uvDirEnv, join(homeDir, '.local', 'share', 'uv', 'python')].filter(Boolean);
    for (const ud of uvDirs) {
      for (const sub of listSubdirs(ud, { max: 12 })) addCandidate(join(ud, sub, 'bin', 'python3'), 'auto');
    }
    const pyenvDir = join(homeDir, '.pyenv', 'versions');
    for (const sub of listSubdirs(pyenvDir, { max: 12 })) addCandidate(join(pyenvDir, sub, 'bin', 'python3'), 'auto');
    const miseDir = join(homeDir, '.local', 'share', 'mise', 'installs', 'python');
    for (const sub of listSubdirs(miseDir, { max: 12 })) addCandidate(join(miseDir, sub, 'bin', 'python3'), 'auto');
    const darwinCondaBases = [
      condaExeBase, mambaRoot,
      join(homeDir, 'miniconda3'), join(homeDir, 'anaconda3'),
      join(homeDir, 'miniforge3'), join(homeDir, 'mambaforge'),
    ];
    if (!skipSystemScan) darwinCondaBases.push('/opt/miniconda3', '/opt/homebrew/Caskroom/miniconda/base');
    collectCondaPythons(darwinCondaBases, platform, addCandidate);
  } else {
    if (!skipSystemScan) {
      addCandidate('/usr/local/bin/python3', 'auto');
      addCandidate('/usr/bin/python3', 'auto');
    }
    const xdgData = getEnvVal(env, 'XDG_DATA_HOME', platform);
    const uvDirs = [
      uvDirEnv,
      xdgData ? join(xdgData, 'uv', 'python') : '',
      join(homeDir, '.local', 'share', 'uv', 'python'),
    ].filter(Boolean);
    for (const ud of uvDirs) {
      for (const sub of listSubdirs(ud, { max: 12 })) addCandidate(join(ud, sub, 'bin', 'python3'), 'auto');
    }
    const pyenvDir = join(homeDir, '.pyenv', 'versions');
    for (const sub of listSubdirs(pyenvDir, { max: 12 })) addCandidate(join(pyenvDir, sub, 'bin', 'python3'), 'auto');
    const miseDir = join(homeDir, '.local', 'share', 'mise', 'installs', 'python');
    for (const sub of listSubdirs(miseDir, { max: 12 })) addCandidate(join(miseDir, sub, 'bin', 'python3'), 'auto');
    const linuxCondaBases = [
      condaExeBase, mambaRoot,
      join(homeDir, 'miniconda3'), join(homeDir, 'anaconda3'),
      join(homeDir, 'miniforge3'), join(homeDir, 'mambaforge'),
    ];
    if (!skipSystemScan) linuxCondaBases.push('/opt/conda');
    collectCondaPythons(linuxCondaBases, platform, addCandidate);
  }

  return results.slice(0, MAX_DISCOVERED);
}

function resolveStatePathArg(dataDirOrStatePath = '') {
  const raw = String(dataDirOrStatePath || '').trim();
  if (raw && raw.toLowerCase().endsWith('.json')) return resolve(raw);
  return resolveDataPaths(resolveDataDir(raw)).statePath;
}

export function readSavedPythonPath(dataDirOrStatePath = '') {
  try {
    const statePath = resolveStatePathArg(dataDirOrStatePath);
    if (!existsSync(statePath)) return '';
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return '';
    const raw = typeof parsed.pythonPath === 'string' ? parsed.pythonPath : '';
    if (!raw || raw.includes('\0')) return '';
    const cleaned = stripMatchingQuotes(raw);
    if (!cleaned || cleaned.length > 1024) return '';
    return cleaned;
  } catch {
    return '';
  }
}

export function invalidatePythonCache() {
  cachedPythonMap.clear();
}

export function detectPython(override = '', options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const hasSoffice = Boolean(options.hasSoffice);
  const cleanOverride = stripMatchingQuotes(override);
  const cleanEnvPy = stripMatchingQuotes(getEnvVal(env, 'MD_WORD_PREVIEW_PYTHON', platform));
  const explicitPy = cleanOverride || cleanEnvPy;
  const statePath = resolveStatePathArg(
    options.statePath || options.dataDir || getEnvVal(env, 'MD_WORD_PREVIEW_DATA_DIR', platform),
  );
  const savedPythonPath = options.savedPythonPath !== undefined
    ? stripMatchingQuotes(options.savedPythonPath)
    : readSavedPythonPath(statePath);
  const pathStr = getEnvVal(env, 'PATH', platform);
  const envNoAuto = getEnvVal(env, 'MD_WORD_PREVIEW_NO_AUTO_PYTHON', platform) === '1';
  const probeFn = typeof options.probeFn === 'function' ? options.probeFn : probePythonCandidate;

  const canCache = !options.extraCandidates
    && !options.env
    && !options.platform
    && options.savedPythonPath === undefined
    && !options.skipAutoDiscovery
    && !options.skipRegistry
    && !options.skipPyLauncher
    && !options.skipSystemScan
    && !options.extraRoots
    && !options.homeDir
    && !options.cwd
    && !options.probeFn;
  const cacheKey = `${cleanOverride}|${cleanEnvPy}|${statePath}|${savedPythonPath}|${pathStr}|${envNoAuto ? '1' : '0'}|${hasSoffice ? '1' : '0'}`;
  if (canCache && !options.forceRefresh && cachedPythonMap.has(cacheKey)) return cachedPythonMap.get(cacheKey);

  const storeResult = (res) => {
    if (canCache && res && res.ok) {
      if (cachedPythonMap.size >= 32) cachedPythonMap.clear();
      cachedPythonMap.set(cacheKey, res);
    }
    return res;
  };

  if (explicitPy) {
    const source = cleanOverride ? 'override' : 'env';
    const probe = probeFn(explicitPy, [], { platform });
    if (probe && probe.ok) {
      const score = scorePythonCandidate(probe, { hasSoffice });
      return storeResult({
        ...probe,
        source,
        score,
        lockedByEnv: true,
        savedPythonPath,
        candidates: [{
          executable: probe.executable, version: probe.version, source,
          lxml: probe.lxml, pymupdf: probe.pymupdf, wordCom: probe.wordCom, score, selected: true,
        }],
      });
    }
    return {
      ok: false, command: explicitPy, prefixArgs: [], executable: '',
      version: '', major: 0, minor: 0, lxml: false, pymupdf: false, wordCom: false,
      source, score: -1, lockedByEnv: true, savedPythonPath, candidates: [],
    };
  }

  const savedValidation = savedPythonPath
    ? (options.probeFn
      ? { ok: !isWindowsStorePythonStub(savedPythonPath, platform) && !savedPythonPath.includes('\0'), abs: savedPythonPath }
      : validatePythonExecutablePath(savedPythonPath, { platform, dataDir: dirname(statePath), requireExists: true }))
    : { ok: false };
  if (savedValidation.ok) {
    const probeTarget = savedValidation.abs || savedPythonPath;
    const probe = probeFn(probeTarget, [], { platform });
    if (probe && probe.ok) {
      const score = scorePythonCandidate(probe, { hasSoffice });
      const candidates = [{
        executable: probe.executable, version: probe.version, source: 'state',
        lxml: probe.lxml, pymupdf: probe.pymupdf, wordCom: probe.wordCom, score, selected: true,
      }];
      if (!probe.lxml && !options.skipAutoDiscovery && !envNoAuto) {
        const seenAlt = new Set([canonicalPythonKey(probe.executable, platform)]);
        for (const altItem of discoverPythonCandidates(options).slice(0, 8)) {
          if (candidates.length >= 8) break;
          const altProbe = probeFn(altItem.command, altItem.prefixArgs, { platform });
          if (!altProbe || !altProbe.ok) continue;
          const altKey = canonicalPythonKey(altProbe.executable, platform);
          if (altKey && seenAlt.has(altKey)) continue;
          if (altKey) seenAlt.add(altKey);
          candidates.push({
            executable: altProbe.executable,
            version: altProbe.version,
            source: altItem.source,
            lxml: altProbe.lxml,
            pymupdf: altProbe.pymupdf,
            wordCom: altProbe.wordCom,
            score: scorePythonCandidate(altProbe, { hasSoffice }),
            selected: false,
          });
        }
      }
      return storeResult({
        ...probe,
        source: 'state',
        score,
        lockedByEnv: false,
        savedPythonPath,
        candidates,
      });
    }
  }

  const discovered = (options.probeFn && Array.isArray(options.extraCandidates) && options.extraCandidates.length > 0 && options.skipAutoDiscovery)
    ? options.extraCandidates.map((c) => (typeof c === 'string'
      ? { command: c, prefixArgs: [], source: 'auto' }
      : { command: c.command || c.path || c.executable || '', prefixArgs: c.prefixArgs || [], source: c.source === 'path' ? 'path' : 'auto' }))
      .filter((c) => c.command && !isWindowsStorePythonStub(c.command, platform))
    : discoverPythonCandidates(options).slice(0, 16);
  const probedList = [];
  const seenExec = new Set();
  for (const item of discovered) {
    const probe = probeFn(item.command, item.prefixArgs, { platform });
    if (!probe || !probe.ok) continue;
    const execKey = canonicalPythonKey(probe.executable, platform);
    if (execKey && seenExec.has(execKey)) continue;
    if (execKey) seenExec.add(execKey);
    const score = scorePythonCandidate(probe, { hasSoffice });
    const rank = score + (item.source === 'path' ? 10 : 0) + (probe.minor || 0) * 0.01;
    probedList.push({ probe, source: item.source, score, rank });
    if (probe.lxml && probe.pymupdf && (platform !== 'win32' || probe.wordCom)) break;
  }

  if (probedList.length === 0) {
    return {
      ok: false, command: 'python', prefixArgs: [], executable: '',
      version: '', major: 0, minor: 0, lxml: false, pymupdf: false, wordCom: false,
      source: 'none', score: -1, lockedByEnv: false, savedPythonPath, candidates: [],
    };
  }

  probedList.sort((a, b) => b.rank - a.rank);
  const best = probedList[0];
  const candidates = probedList.slice(0, 8).map((entry, idx) => ({
    executable: entry.probe.executable,
    version: entry.probe.version,
    source: entry.source,
    lxml: entry.probe.lxml,
    pymupdf: entry.probe.pymupdf,
    wordCom: entry.probe.wordCom,
    score: entry.score,
    selected: idx === 0,
  }));

  return storeResult({
    ...best.probe,
    source: best.source,
    score: best.score,
    lockedByEnv: false,
    savedPythonPath,
    candidates,
  });
}

function probeCommandOk(cmd, args = ['--version']) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 4000, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

export function detectSoffice() {
  const envBin = String(process.env.MD_WORD_PREVIEW_SOFFICE || '').trim();
  const candidates = [envBin, 'soffice', 'libreoffice'].filter(Boolean);
  if (process.platform === 'darwin') {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
  } else if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    );
  }
  for (const c of candidates) {
    if ((c.includes('/') || c.includes('\\')) && !existsSync(c)) continue;
    if (probeCommandOk(c, ['--version'])) return c;
  }
  return '';
}

export function detectTexEngine() {
  const envTex = String(process.env.MD_WORD_PREVIEW_TEX_ENGINE || '').trim();
  const candidates = (envTex && envTex !== 'auto' && envTex !== 'pandoc')
    ? [envTex]
    : ['xelatex', 'lualatex', 'pdflatex'];
  for (const c of candidates) {
    if (probeCommandOk(c, ['--version'])) return c;
  }
  return '';
}

export function detectCapabilities(pythonOverride = '', options = {}) {
  const platform = options.platform || process.platform;
  const pandoc = probeCommandOk('pandoc', ['--version']);
  const soffice = detectSoffice();
  const texEngine = detectTexEngine();
  const py = detectPython(pythonOverride, { ...options, hasSoffice: Boolean(soffice) });
  const lxml = Boolean(py.ok && py.lxml);
  const pymupdf = Boolean(py.ok && py.pymupdf);
  const wordCom = Boolean(py.ok && py.wordCom);

  const preferredRenderBackend = platform === 'win32'
    ? (wordCom ? 'word' : (soffice ? 'libreoffice' : 'none'))
    : (soffice ? 'libreoffice' : 'none');

  return {
    platform,
    python: Boolean(py.ok),
    pythonExecutable: py.executable || '',
    pythonVersion: py.version || '',
    pythonSource: py.source || (py.ok ? 'auto' : 'none'),
    pythonScore: Number.isFinite(py.score) ? py.score : -1,
    savedPythonPath: py.savedPythonPath || '',
    pythonLockedByEnv: Boolean(py.lockedByEnv),
    pythonCandidates: Array.isArray(py.candidates) ? py.candidates : [],
    pandoc,
    lxml,
    pymupdf,
    wordCom,
    libreoffice: Boolean(soffice),
    sofficePath: soffice,
    texEngine,
    preferredRenderBackend,
    canRealRender: Boolean(py.ok && pymupdf && ((pandoc && preferredRenderBackend !== 'none') || texEngine)),
    docxReady: Boolean(py.ok && lxml),
    pythonIssue: !py.ok ? 'missing_python' : (!lxml ? 'missing_lxml' : ''),
  };
}

export function isEntrypoint(importMetaUrl) {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    let real;
    try { real = realpathSync(p); } catch { real = resolve(p); }
    return (process.platform === 'win32' || process.platform === 'darwin') ? real.toLowerCase() : real;
  };
  return norm(fileURLToPath(importMetaUrl)) === norm(process.argv[1]);
}

export function normalizeConnectHost(host = '127.0.0.1') {
  const h = String(host || '127.0.0.1').trim();
  if (!h || h === '0.0.0.0' || h === '::') return '127.0.0.1';
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

export function atomicWriteFileSync(targetPath, content, encoding = 'utf8', { mode } = {}) {
  let abs = resolve(String(targetPath));
  let preserveMode = mode;
  try {
    if (existsSync(abs)) {
      abs = realpathSync(abs);
      if (preserveMode === undefined && process.platform !== 'win32') {
        preserveMode = statSync(abs).mode & 0o777;
      }
    }
  } catch {}
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const writeOpts = preserveMode !== undefined ? { encoding, mode: preserveMode } : encoding;
    writeFileSync(tmp, content, writeOpts);
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(tmp, abs);
        return;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 3) {
          const sab = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(sab, 0, 0, 25 * (attempt + 1));
          continue;
        }
        break;
      }
    }
    if (lastErr && lastErr.code === 'EXDEV') {
      copyFileSync(tmp, abs);
      return;
    }
    throw lastErr;
  } finally {
    try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch {}
  }
}

export function openTargetWithSystem(target) {
  const raw = String(target || '').trim();
  if (!raw) return false;
  if (process.platform === 'win32') {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:MDWP_OPEN_TARGET'],
      { env: { ...process.env, MDWP_OPEN_TARGET: raw }, detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.on('error', () => {});
    child.unref();
    return true;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(opener, [raw], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return true;
}

export function openFileWithSystem(targetPath) {
  const abs = resolve(String(targetPath || ''));
  if (!existsSync(abs)) return false;
  return openTargetWithSystem(abs);
}
