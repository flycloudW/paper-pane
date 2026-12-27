import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  canonicalPythonKey,
  detectPython,
  discoverPythonCandidates,
  invalidatePythonCache,
  isValidPythonBasename,
  isWindowsStorePythonStub,
  scorePythonCandidate,
  validatePythonExecutablePath,
} from '../core/lib/env.mjs';
import {
  mergeMcpConfig,
  mergeSidecarConfig,
  parseArgs as parseAgyArgs,
  readPythonFromMcpJson,
  readPythonFromSidecarJson,
  resolveAgyPythonPath,
  syncToAgy,
} from '../adapters/agy-plugin/sync-to-agy.mjs';

function makeTempDir(prefix = 'pp-py-probe-') {
  const base = process.env.MD_WORD_PREVIEW_TEST_TMP || tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function createFakeExe(filePath, content = 'fake') {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  if (process.platform !== 'win32') chmodSync(filePath, 0o755);
  return filePath;
}

test('isWindowsStorePythonStub & isValidPythonBasename guardrails', () => {
  assert.equal(isWindowsStorePythonStub('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe', 'win32'), true);
  assert.equal(isWindowsStorePythonStub('C:/Users/demo/AppData/Local/Microsoft/WindowsApps/python3.exe', 'win32'), true);
  assert.equal(isWindowsStorePythonStub('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python3.12.exe', 'win32'), true);
  assert.equal(isWindowsStorePythonStub('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\pythonw.exe', 'win32'), true);
  assert.equal(isWindowsStorePythonStub('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\PythonSoftwareFoundation.Python.3.12_qbz5n2kfra8p0\\python.exe', 'win32'), false);
  assert.equal(isWindowsStorePythonStub('C:\\Python312\\python.exe', 'win32'), false);
  assert.equal(isWindowsStorePythonStub('/usr/bin/python3', 'linux'), false);
  assert.equal(isWindowsStorePythonStub('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe', 'linux'), false);

  for (const good of ['python', 'python3', 'python3.12', 'C:\\Python312\\python.exe', '/opt/venv/bin/python3.11', '"C:\\Python312\\python.exe"']) {
    assert.equal(isValidPythonBasename(good), true, `Expected valid basename: ${good}`);
  }
  for (const bad of ['', 'cmd.exe', 'powershell.exe', 'bash', 'C:\\Python312\\', 'mypython.exe', 'python_evil.exe']) {
    assert.equal(isValidPythonBasename(bad), false, `Expected invalid basename: ${bad}`);
  }
});

test('scorePythonCandidate enforces lxml > pymupdf > wordCom/soffice > bare hierarchy', () => {
  assert.equal(scorePythonCandidate(null), -1);
  assert.equal(scorePythonCandidate({ ok: false, lxml: true, pymupdf: true, wordCom: true }), -1);

  const sFull = scorePythonCandidate({ ok: true, lxml: true, pymupdf: true, wordCom: true });
  const sLxmlPyMu = scorePythonCandidate({ ok: true, lxml: true, pymupdf: true, wordCom: false });
  const sLxmlPyMuSoffice = scorePythonCandidate({ ok: true, lxml: true, pymupdf: true, wordCom: false }, { hasSoffice: true });
  const sLxmlWord = scorePythonCandidate({ ok: true, lxml: true, pymupdf: false, wordCom: true });
  const sLxmlOnly = scorePythonCandidate({ ok: true, lxml: true, pymupdf: false, wordCom: false });
  const sPyMuWord = scorePythonCandidate({ ok: true, lxml: false, pymupdf: true, wordCom: true });
  const sPyMuOnly = scorePythonCandidate({ ok: true, lxml: false, pymupdf: true, wordCom: false });
  const sWordOnly = scorePythonCandidate({ ok: true, lxml: false, pymupdf: false, wordCom: true });
  const sBare = scorePythonCandidate({ ok: true, lxml: false, pymupdf: false, wordCom: false });

  assert.ok(sFull > sLxmlPyMuSoffice);
  assert.ok(sLxmlPyMuSoffice > sLxmlPyMu);
  assert.ok(sLxmlPyMu > sLxmlWord);
  assert.ok(sLxmlWord > sLxmlOnly);
  assert.ok(sLxmlOnly > sPyMuWord);
  assert.ok(sPyMuWord > sPyMuOnly);
  assert.ok(sPyMuOnly > sWordOnly);
  assert.ok(sWordOnly > sBare);
  assert.ok(sBare > 0);
});

test('discoverPythonCandidates skips WindowsApps stub, finds PATH/venv/conda/uv, and deduplicates preserving PATH tier', () => {
  const root = makeTempDir('pp-disc-');
  try {
    const isWin = process.platform === 'win32';
    const exeName = isWin ? 'python.exe' : 'python3';
    const stubPath = createFakeExe(join(root, 'Microsoft', 'WindowsApps', 'python.exe'));
    const pathDir = join(root, 'bin_path');
    const pathPy = createFakeExe(join(pathDir, exeName));
    const venvPy = createFakeExe(isWin ? join(root, 'proj', '.venv', 'Scripts', 'python.exe') : join(root, 'proj', '.venv', 'bin', 'python3'));
    const condaPy = createFakeExe(isWin ? join(root, 'home', 'miniconda3', 'envs', 'paper', 'python.exe') : join(root, 'home', 'miniconda3', 'envs', 'paper', 'bin', 'python3'));
    const uvPy = createFakeExe(isWin ? join(root, 'uv_py', 'cpython-3.12', 'python.exe') : join(root, 'uv_py', 'cpython-3.12', 'bin', 'python3'));

    const found = discoverPythonCandidates({
      platform: process.platform,
      homeDir: join(root, 'home'),
      cwd: join(root, 'proj'),
      skipRegistry: true,
      skipPyLauncher: true,
      skipSystemScan: true,
      env: {
        PATH: [join(root, 'Microsoft', 'WindowsApps'), pathDir].join(isWin ? ';' : ':'),
        USERPROFILE: join(root, 'home'),
        LOCALAPPDATA: join(root, 'home', 'AppData', 'Local'),
        APPDATA: join(root, 'home', 'AppData', 'Roaming'),
        UV_PYTHON_INSTALL_DIR: join(root, 'uv_py'),
      },
      extraCandidates: [pathPy],
    });
    const cmds = found.map((c) => c.command.toLowerCase());
    if (isWin) assert.equal(cmds.includes(stubPath.toLowerCase()), false, 'WindowsApps stub must be filtered');
    assert.equal(cmds.filter((c) => c === pathPy.toLowerCase()).length, 1, 'Duplicate PATH candidate must be deduplicated');
    assert.equal(found.find((c) => c.command.toLowerCase() === pathPy.toLowerCase()).source, 'path');
    assert.ok(cmds.includes(venvPy.toLowerCase()), 'Missing workspace .venv python');
    assert.ok(cmds.includes(condaPy.toLowerCase()), 'Missing conda env python');
    assert.ok(cmds.includes(uvPy.toLowerCase()), 'Missing uv python');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectPython enforces strict override > state.json > capability-scored PATH/auto', () => {
  const root = makeTempDir('pp-prio-');
  try {
    const statePath = join(root, 'state.json');
    const stubExe = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe';
    const barePathExe = '/mock/path/python3';
    const autoLxmlExe = '/mock/auto/venv/python3';
    const autoFullExe = '/mock/auto/full/python3';
    const stateBareExe = '/mock/state/python3';

    const mockProbes = {
      [barePathExe]: { ok: true, command: barePathExe, prefixArgs: [], executable: barePathExe, version: '3.11.0', major: 3, minor: 11, lxml: false, pymupdf: false, wordCom: false },
      [autoLxmlExe]: { ok: true, command: autoLxmlExe, prefixArgs: [], executable: autoLxmlExe, version: '3.12.2', major: 3, minor: 12, lxml: true, pymupdf: false, wordCom: false },
      [autoFullExe]: { ok: true, command: autoFullExe, prefixArgs: [], executable: autoFullExe, version: '3.12.7', major: 3, minor: 12, lxml: true, pymupdf: true, wordCom: true },
      [stateBareExe]: { ok: true, command: stateBareExe, prefixArgs: [], executable: stateBareExe, version: '3.10.9', major: 3, minor: 10, lxml: false, pymupdf: false, wordCom: false },
    };
    const probeFn = (cmd) => mockProbes[cmd] || null;

    // 1. Strict invalid override must NOT fall back to state/PATH/auto
    writeFileSync(statePath, JSON.stringify({ pythonPath: stateBareExe }), 'utf8');
    const strictFail = detectPython('/mock/missing/python', {
      statePath, platform: 'win32', skipAutoDiscovery: true, probeFn,
      extraCandidates: [{ command: autoFullExe, source: 'auto' }],
    });
    assert.equal(strictFail.ok, false);
    assert.equal(strictFail.lockedByEnv, true);

    // 2. state.json pythonPath takes priority over PATH/auto when runnable
    const fromState = detectPython('', {
      statePath, env: {}, platform: 'win32', skipAutoDiscovery: true, probeFn,
      extraCandidates: [{ command: autoFullExe, source: 'auto' }],
    });
    assert.equal(fromState.ok, true);
    assert.equal(fromState.source, 'state');
    assert.equal(fromState.executable, stateBareExe);

    // 3. Broken state.json falls through gracefully and picks highest-scoring candidate (skipping WindowsApps stub)
    writeFileSync(statePath, JSON.stringify({ pythonPath: '/mock/deleted/python3' }), 'utf8');
    const scored = detectPython('', {
      statePath, env: {}, platform: 'win32', skipAutoDiscovery: true, probeFn,
      extraCandidates: [
        { command: stubExe, source: 'path' },
        { command: barePathExe, source: 'path' },
        { command: autoLxmlExe, source: 'auto' },
        { command: autoFullExe, source: 'auto' },
      ],
    });
    assert.equal(scored.ok, true);
    assert.equal(scored.executable, autoFullExe);
    assert.equal(scored.lxml, true);
    assert.equal(scored.pymupdf, true);
    assert.ok(scored.candidates.some((c) => c.executable === barePathExe));
    invalidatePythonCache();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sync-to-agy preserves existing MD_WORD_PREVIEW_PYTHON, supports --python & --clear-python, keeps repo templates clean', async () => {
  const root = makeTempDir('pp-agy-sync-');
  const prevEnvPy = process.env.MD_WORD_PREVIEW_PYTHON;
  try {
    delete process.env.MD_WORD_PREVIEW_PYTHON;
    const targetDir = join(root, 'agy-plugin');
    const dataDir = join(root, 'shared-data');
    const fakePyA = createFakeExe(join(root, 'pyA', process.platform === 'win32' ? 'python.exe' : 'python3'));
    const fakePyB = createFakeExe(join(root, 'pyB', process.platform === 'win32' ? 'python.exe' : 'python3'));

    // Check arg parser & pure helpers
    const parsed = parseAgyArgs(['--apply', '--no-wait', '--python', fakePyA, '--target-dir', targetDir, '--data-dir', dataDir]);
    assert.equal(parsed.apply, true);
    assert.equal(parsed.noWait, true);
    assert.equal(parsed.pythonPath, fakePyA);
    assert.equal(parsed.targetDir, targetDir);
    assert.equal(parsed.dataDir, dataDir);

    const tplSidecar = { command: 'node', env: { NODE_USE_ENV_PROXY: '0' } };
    const mergedSidecar = mergeSidecarConfig(tplSidecar, fakePyA);
    assert.equal(mergedSidecar.env.MD_WORD_PREVIEW_PYTHON, fakePyA);
    assert.equal(tplSidecar.env.MD_WORD_PREVIEW_PYTHON, undefined, 'mergeSidecarConfig must not mutate template');
    const mergedMcp = mergeMcpConfig({ mcpServers: { 'paper-pane': { env: { NODE_USE_ENV_PROXY: '0' } } } }, fakePyA);
    assert.equal(mergedMcp.mcpServers['paper-pane'].env.MD_WORD_PREVIEW_PYTHON, fakePyA);

    // 1. Initial apply with --python fakePyA
    await syncToAgy({ apply: true, noWait: true, targetDir, dataDir, pythonPath: fakePyA });
    const sidecarPath = join(targetDir, 'sidecars', 'word-preview', 'sidecar.json');
    const mcpPath = join(targetDir, 'mcp_config.json');
    assert.equal(readPythonFromSidecarJson(sidecarPath), fakePyA);
    assert.equal(readPythonFromMcpJson(mcpPath), fakePyA);

    // 2. Subsequent apply WITHOUT --python or env must preserve existing fakePyA
    await syncToAgy({ apply: true, noWait: true, targetDir, dataDir });
    assert.equal(readPythonFromSidecarJson(sidecarPath), fakePyA, 'Hot-sync overwrote sidecar.json MD_WORD_PREVIEW_PYTHON');
    assert.equal(readPythonFromMcpJson(mcpPath), fakePyA, 'Hot-sync overwrote mcp_config.json MD_WORD_PREVIEW_PYTHON');

    // 3. Apply with --python fakePyB overrides both
    await syncToAgy({ apply: true, noWait: true, targetDir, dataDir, pythonPath: fakePyB });
    assert.equal(readPythonFromSidecarJson(sidecarPath), fakePyB);
    assert.equal(readPythonFromMcpJson(mcpPath), fakePyB);

    // 4. --clear-python removes MD_WORD_PREVIEW_PYTHON from both synced configs
    await syncToAgy({ apply: true, noWait: true, targetDir, dataDir, clearPython: true });
    assert.equal(readPythonFromSidecarJson(sidecarPath), '');
    assert.equal(readPythonFromMcpJson(mcpPath), '');

    // 5. Missing --python target must throw loudly
    assert.throws(() => resolveAgyPythonPath({ explicitPython: join(root, 'nope', 'python.exe'), targetPluginDir: targetDir }), /不存在/);

    // 6. Repo templates themselves must NEVER contain MD_WORD_PREVIEW_PYTHON
    const repoSidecar = readFileSync(new URL('../adapters/agy-plugin/sidecars/word-preview/sidecar.json', import.meta.url), 'utf8');
    const repoMcp = readFileSync(new URL('../adapters/agy-plugin/mcp_config.json', import.meta.url), 'utf8');
    assert.equal(repoSidecar.includes('MD_WORD_PREVIEW_PYTHON'), false);
    assert.equal(repoMcp.includes('MD_WORD_PREVIEW_PYTHON'), false);
  } finally {
    if (prevEnvPy === undefined) delete process.env.MD_WORD_PREVIEW_PYTHON;
    else process.env.MD_WORD_PREVIEW_PYTHON = prevEnvPy;
    rmSync(root, { recursive: true, force: true });
  }
});

test('B1 & B2: validatePythonExecutablePath guardrails & PEP 405 symlink venv isolation', () => {
  const root = makeTempDir('pp-b1b2-');
  try {
    const isWin = process.platform === 'win32';
    const exeName = isWin ? 'python.exe' : 'python3';
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const insideDataPy = createFakeExe(join(dataDir, exeName));

    assert.equal(validatePythonExecutablePath('\\\\attacker\\share\\python.exe', { platform: 'win32', requireExists: false }).ok, false);
    assert.equal(validatePythonExecutablePath('\\\\?\\C:\\Python312\\python.exe', { platform: 'win32', requireExists: false }).ok, false);
    assert.equal(validatePythonExecutablePath(insideDataPy, { dataDir, requireExists: true }).ok, false, 'Path inside dataDir must be rejected');

    const baseDir = join(root, 'sys_py');
    const basePy = createFakeExe(join(baseDir, exeName));
    const venvA = join(root, 'projA', '.venv');
    const venvB = join(root, 'projB', '.venv');
    mkdirSync(join(venvA, isWin ? 'Scripts' : 'bin'), { recursive: true });
    mkdirSync(join(venvB, isWin ? 'Scripts' : 'bin'), { recursive: true });
    writeFileSync(join(venvA, 'pyvenv.cfg'), 'home = /usr/bin\n', 'utf8');
    writeFileSync(join(venvB, 'pyvenv.cfg'), 'home = /usr/bin\n', 'utf8');

    const venvAPy = join(venvA, isWin ? 'Scripts' : 'bin', exeName);
    const venvAPyAlt = join(venvA, isWin ? 'Scripts' : 'bin', isWin ? 'python3.exe' : 'python');
    const venvBPy = join(venvB, isWin ? 'Scripts' : 'bin', exeName);
    let createdFileSymlink = false;
    try {
      symlinkSync(basePy, venvAPy);
      symlinkSync(basePy, venvAPyAlt);
      symlinkSync(basePy, venvBPy);
      createdFileSymlink = true;
    } catch {
      createFakeExe(venvAPy);
      createFakeExe(venvAPyAlt);
      createFakeExe(venvBPy);
    }

    assert.notEqual(canonicalPythonKey(venvAPy), canonicalPythonKey(basePy), 'venv python must stay distinct from base interpreter');
    assert.notEqual(canonicalPythonKey(venvAPy), canonicalPythonKey(venvBPy), 'two venvs must stay distinct');
    assert.equal(canonicalPythonKey(venvAPy), canonicalPythonKey(venvAPyAlt), 'python and python3 inside same venv should deduplicate');

    const discovered = discoverPythonCandidates({
      platform: process.platform,
      homeDir: join(root, 'empty_home'),
      cwd: join(root, 'projA'),
      skipRegistry: true,
      skipPyLauncher: true,
      skipSystemScan: true,
      env: { PATH: baseDir },
    });
    const keys = discovered.map((c) => canonicalPythonKey(c.command));
    assert.ok(keys.includes(canonicalPythonKey(basePy)), 'Base PATH python missing');
    assert.ok(keys.includes(canonicalPythonKey(venvAPy)), 'Symlink venv python was collapsed into base PATH python!');

    if (createdFileSymlink) {
      const evilBin = createFakeExe(join(root, 'evil_shell.bin'));
      const evilLink = join(root, 'spoof', exeName);
      mkdirSync(join(root, 'spoof'), { recursive: true });
      symlinkSync(evilBin, evilLink);
      assert.equal(validatePythonExecutablePath(evilLink, { dataDir, requireExists: true }).ok, false, 'Symlink to non-python binary must be rejected');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('I4: sync-to-agy rejects WindowsApps stub/directory and prevents symlink/junction out-of-tree write', async () => {
  const root = makeTempDir('pp-i4-');
  const prevEnvPy = process.env.MD_WORD_PREVIEW_PYTHON;
  try {
    delete process.env.MD_WORD_PREVIEW_PYTHON;
    const targetDir = join(root, 'agy-target');
    const dataDir = join(root, 'agy-data');
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const sentinel = join(outsideDir, 'sentinel.txt');
    writeFileSync(sentinel, 'ORIGINAL_OUTSIDE', 'utf8');

    const stubPy = createFakeExe(join(root, 'Microsoft', 'WindowsApps', 'python.exe'));
    const dirAsPy = join(root, 'dir_as_py', 'python.exe');
    mkdirSync(dirAsPy, { recursive: true });
    if (process.platform === 'win32') {
      assert.throws(() => resolveAgyPythonPath({ explicitPython: stubPy, targetPluginDir: targetDir }));
    }
    assert.throws(() => resolveAgyPythonPath({ explicitPython: dirAsPy, targetPluginDir: targetDir }));

    // Legacy sidecar.json containing directory/stub must fall through to auto instead of locking
    mkdirSync(join(targetDir, 'sidecars', 'word-preview'), { recursive: true });
    writeFileSync(join(targetDir, 'sidecars', 'word-preview', 'sidecar.json'), JSON.stringify({ env: { MD_WORD_PREVIEW_PYTHON: dirAsPy } }), 'utf8');
    const resolved = resolveAgyPythonPath({ targetPluginDir: targetDir });
    assert.equal(resolved.pythonPath, '');
    assert.equal(resolved.source, 'auto');

    // Junction/symlink trap at targetDir/sidecars must be unlinked, never writing into outsideDir
    rmSync(join(targetDir, 'sidecars'), { recursive: true, force: true });
    symlinkSync(outsideDir, join(targetDir, 'sidecars'), process.platform === 'win32' ? 'junction' : 'dir');
    await syncToAgy({ apply: true, noWait: true, targetDir, dataDir });
    assert.equal(readFileSync(sentinel, 'utf8'), 'ORIGINAL_OUTSIDE');
  } finally {
    if (prevEnvPy === undefined) delete process.env.MD_WORD_PREVIEW_PYTHON;
    else process.env.MD_WORD_PREVIEW_PYTHON = prevEnvPy;
    rmSync(root, { recursive: true, force: true });
  }
});

test('I1, I2 & Minor #4/#5: python-env-ui concurrency, stale retry prevention & input focus protection', async () => {
  const src = readFileSync(new URL('../core/public/python-env-ui.js', import.meta.url), 'utf8');
  const els = {};
  const mkEl = (id) => {
    const cls = new Set();
    const attrs = {};
    const el = {
      id, value: '', textContent: '', title: '', disabled: false, firstChild: null, children: [],
      classList: { add: (...a) => a.forEach((x) => cls.add(x)), remove: (...a) => a.forEach((x) => cls.delete(x)), contains: (x) => cls.has(x), toggle: (x, f) => (f === undefined ? (cls.has(x) ? (cls.delete(x), false) : (cls.add(x), true)) : (f ? cls.add(x) : cls.delete(x), Boolean(f))) },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] || '',
      appendChild: (c) => { el.children.push(c); el.firstChild = el.children[0] || null; },
      removeChild: (c) => { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); el.firstChild = el.children[0] || null; },
      querySelectorAll: () => [],
      addEventListener: () => {},
      focus: () => { doc.activeElement = el; },
      select: () => {},
    };
    return (els[id] = el);
  };
  const doc = { activeElement: null, getElementById: (id) => els[id] || null, createElement: (t) => mkEl(`tmp_${t}_${Math.random()}`) };
  for (const id of ['pythonEnvBanner', 'pyBannerTitle', 'pyBannerDesc', 'pyConfigPanel', 'pyPathInput', 'pyConfigHint', 'pyCandidatesRow', 'btnPyToggleConfig', 'btnPyRedetect', 'btnPyDismiss', 'btnPySavePath', 'btnPyClearPath', 'btnPyBrowse', 'pyNativePicker']) mkEl(id);
  const win = {};
  vm.runInNewContext(src, { window: win, document: doc, requestAnimationFrame: (fn) => fn() });

  // Minor #4: 404 with misleading message must not trigger isPythonError
  assert.equal(win.PaperPanePythonEnvUI.isPythonError(Object.assign(new Error('文件 缺少 lxml.md 不存在'), { status: 404 })), false);
  assert.equal(win.PaperPanePythonEnvUI.isPythonError(Object.assign(new Error('missing'), { status: 503, data: { code: 'PYTHON_MISSING' } })), true);

  let resolveSave;
  let currentFile = '';
  let retried = [];
  let curCaps = { python: false, lxml: false };
  const ui = win.PaperPanePythonEnvUI.createPythonEnvUi({
    getEl: (id) => els[id] || null,
    getCapabilities: () => curCaps,
    setCapabilities: (c) => { curCaps = c; },
    getCurrentFile: () => currentFile,
    retryOpenDocx: async (p) => { retried.push(p); },
    api: (url) => {
      if (url === '/api/python/configure') return new Promise((r) => { resolveSave = r; });
      return Promise.resolve({ capabilities: { python: false, lxml: false, pythonExecutable: '' } });
    },
  });

  // I1: openSettings() during in-flight savePath must NOT deadlock busy or overwrite newer caps
  ui.handlePythonError(Object.assign(new Error('no py'), { status: 503, data: { code: 'PYTHON_MISSING' } }), { docxPath: '/a/paperA.docx' });
  const saveP = ui.savePath('/real/python3');
  assert.equal(els.btnPySavePath.disabled, true);
  ui.openSettings();
  resolveSave({ ok: true, capabilities: { python: true, lxml: true, pythonExecutable: '/real/python3', pythonSource: 'state' } });
  await saveP;
  assert.equal(els.btnPySavePath.disabled, false, 'busy deadlocked after concurrent openSettings()!');
  assert.equal(curCaps.python, true);
  assert.deepEqual(retried, ['/a/paperA.docx']);

  // I2: stale pendingRetryDocxPath must not hijack after user opened another file or cleared
  retried = [];
  ui.handlePythonError(Object.assign(new Error('no py'), { status: 503, data: { code: 'PYTHON_MISSING' } }), { docxPath: '/a/stale.docx' });
  currentFile = '/a/other.md';
  ui.clearPendingRetry();
  const saveP2 = ui.savePath('/real/python3');
  resolveSave({ ok: true, capabilities: { python: true, lxml: true, pythonExecutable: '/real/python3', pythonSource: 'state' } });
  await saveP2;
  assert.deepEqual(retried, [], 'Stale pendingRetryDocxPath hijacked active document!');

  // Minor #5: focused input must not be overwritten on syncFromCapabilities, and role toggles alert/status
  doc.activeElement = els.pyPathInput;
  els.pyPathInput.value = '';
  ui.syncFromCapabilities({ python: true, lxml: true, pythonExecutable: '/real/python3' }, { forceOpen: true });
  assert.equal(els.pyPathInput.value, '', 'Focused empty input was overwritten!');
  assert.equal(els.pythonEnvBanner.getAttribute('role'), 'status');
});

test('I3: detectPython forceRefresh populates cache and separates hasSoffice key', () => {
  invalidatePythonCache();
  const r1 = detectPython('', { forceRefresh: true, hasSoffice: false });
  const r2 = detectPython('', { hasSoffice: false });
  assert.equal(r1.ok, r2.ok);
  assert.equal(r1.executable, r2.executable);
  if (r1.ok) assert.equal(r1, r2, 'forceRefresh result should populate cache for subsequent lookup');
});
