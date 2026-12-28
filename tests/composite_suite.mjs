#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { detectCapabilities, detectPython } from '../core/lib/env.mjs';
import { loadFigureTags } from '../core/lib/figure-tags.mjs';
import { HOT_RELOAD_EXIT_CODE, startBackendWatcher } from '../core/lib/hot-reload.mjs';
import { findActiveInstance } from '../core/lib/runtime-registry.mjs';
import { startServer } from '../core/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');
const MCP_BIN = join(REPO, 'mcp', 'server.mjs');
const CLI_BIN = join(REPO, 'adapters', 'cli-app', 'index.mjs');
const PNG_1X1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');

function runMcpRaw(dataDir, chunks, extraEnv = {}) {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, MD_WORD_PREVIEW_DATA_DIR: dataDir, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', rejectP);
    child.on('close', (code) => resolveP({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    (async () => {
      for (const ch of chunks) {
        child.stdin.write(ch);
        await new Promise((r) => setTimeout(r, 1));
      }
      child.stdin.end();
    })();
  });
}

async function testMcpChaosAndLock(root) {
  const dataDir = join(root, 'mcp_data');
  const workDir = join(root, 'mcp_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const md = join(workDir, 'doc.md');
  writeFileSync(md, '# 测试\n\n![图](f0.png)\n', 'utf8');

  // 1. Non-'{' malformed NDJSON + >70 leading spaces + no-'\n' EOF
  const r1 = await runMcpRaw(dataDir, [
    'THIS IS NOT JSON AT ALL\n',
    '123invalid\n',
    ' '.repeat(72) + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  ]);
  assert.equal(r1.code, 0, r1.stderr);
  const lines1 = r1.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines1.filter((x) => x.error && x.error.code === -32700).length, 2, lines1);
  assert.deepEqual(lines1.filter((x) => x.id !== null).map((x) => x.id), [1, 2], lines1);

  // 2. Content-Type before Content-Length + UTF-8 multi-byte chunked
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'update_figure_tag', arguments: { md_path: md, rel_src: 'f0.png', status: 'todo', note: '中文备注🎨换蓝', alt: '图1' } },
  });
  const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
  const frameBuf = Buffer.from(frame, 'utf8');
  const splitChunks = [];
  for (let i = 0; i < frameBuf.length; i += 3) splitChunks.push(frameBuf.slice(i, i + 3));
  const r2 = await runMcpRaw(dataDir, splitChunks);
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(r2.stdout.startsWith('Content-Length:'), r2.stdout);
  const body2 = JSON.parse(r2.stdout.split('\r\n\r\n')[1]);
  const res2 = JSON.parse(body2.result.content[0].text);
  assert.equal(res2.ok, true);
  assert.equal(res2.tag.note, '中文备注🎨换蓝');

  // 3. Omitting note/alt on status='doing' MUST preserve existing note & alt
  const r3 = await runMcpRaw(dataDir, [
    JSON.stringify({
      jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name: 'update_figure_tag', arguments: { md_path: md, rel_src: 'f0.png', status: 'doing' } },
    }) + '\n',
  ]);
  const res3 = JSON.parse(JSON.parse(r3.stdout.trim()).result.content[0].text);
  assert.equal(res3.tag.status, 'doing');
  assert.equal(res3.tag.note, '中文备注🎨换蓝', 'Omitted note was wiped!');
  assert.equal(res3.tag.alt, '图1', 'Omitted alt was wiped!');

  // 4. 5 concurrent offline MCP processes x 5 disjoint tags = 25/25 persisted (zero lost updates!)
  const concData = join(root, 'conc_data');
  mkdirSync(concData, { recursive: true });
  const workers = Array.from({ length: 5 }, (_, ci) => {
    const reqs = Array.from({ length: 5 }, (__, fi) =>
      JSON.stringify({
        jsonrpc: '2.0', id: fi + 1, method: 'tools/call',
        params: { name: 'update_figure_tag', arguments: { md_path: md, rel_src: `u_${ci}_${fi}.png`, status: 'todo', note: `n_${ci}_${fi}` } },
      }) + '\n',
    );
    return runMcpRaw(concData, reqs);
  });
  const outs = await Promise.all(workers);
  for (const o of outs) assert.equal(o.code, 0, o.stderr);
  const stored = loadFigureTags(join(concData, 'figure-tags.json'));
  assert.equal(Object.keys(stored).length, 25, `Expected 25 persisted tags, got ${Object.keys(stored).length}`);
  const leftovers = readdirSync(concData).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
  assert.equal(leftovers.length, 0, `Leftover temp/lock files: ${leftovers}`);
  console.log('PASS [1] MCP chaos + note preservation + 5x5 offline lock stress (25/25)');
}

async function testSpecialCharsSecurityAndScan(root) {
  const dataDir = join(root, 'sec_data');
  const workDir = join(root, 'sec_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const md = join(workDir, '测试 #1 & a+b (2026).md');
  const img = join(workDir, '图表 #1 & a+b.png');
  const svg = join(workDir, 'diag.svg');
  writeFileSync(img, PNG_1X1);
  writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  writeFileSync(md, '# 特殊字符\n\n![图1](图表 #1 & a+b.png)\n\n![图2](diag.svg)\n', 'utf8');

  const srv = await startServer({ port: 0, dataDir, token: 'sec-tok', mode: 'test' });
  try {
    const hdr = { 'X-Sidecar-Token': 'sec-tok' };
    // Special '#' image in /api/asset
    const aRes = await fetch(`${srv.url}/api/asset?base=${encodeURIComponent(md)}&rel=${encodeURIComponent('图表 #1 & a+b.png')}`, { headers: hdr });
    assert.equal(aRes.status, 200, 'Image with # failed /api/asset');
    // SVG sandbox CSP + nosniff
    const svgRes = await fetch(`${srv.url}/api/asset?base=${encodeURIComponent(md)}&rel=diag.svg`, { headers: hdr });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-security-policy'), 'sandbox');
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
    // Special '#' image in /api/figure-tags
    const tRes = await (await fetch(`${srv.url}/api/figure-tags`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mdPath: md, relSrc: '图表 #1 & a+b.png', status: 'todo', note: '保留#号' }),
    })).json();
    assert.equal(tRes.ok, true);
    assert.equal(tRes.tag.relSrc, '图表 #1 & a+b.png');
    // assetsStamp MUST NOT be hash of missing '0:0'
    const st1 = await (await fetch(`${srv.url}/api/file/stat?path=${encodeURIComponent(md)}`, { headers: hdr })).json();
    writeFileSync(img, Buffer.concat([PNG_1X1, Buffer.from([0, 0, 0, 0])]));
    const st2 = await (await fetch(`${srv.url}/api/file/stat?path=${encodeURIComponent(md)}`, { headers: hdr })).json();
    assert.notEqual(st1.assetsStamp, st2.assetsStamp, 'assetsStamp failed to detect # filename change!');
    // Cross-origin CSRF 403 & wrong token 401
    const csrfRes = await fetch(`${srv.url}/api/bootstrap`, { headers: { ...hdr, Origin: 'https://evil.example' } });
    assert.equal(csrfRes.status, 403);
    const unauthRes = await fetch(`${srv.url}/api/bootstrap`);
    assert.equal(unauthRes.status, 401);
    // /vendor/ existence oracle closed: both existing & nonexistent outside paths -> 403
    const outsideExisting = process.platform === 'win32' ? 'C:%5CWindows%5Cwin.ini' : '%2Fetc%2Fhosts';
    const outsideMissing = process.platform === 'win32' ? 'C:%5CWindows%5Cno_such_99999.ini' : '%2Fnonexistent_path_99999';
    const v1 = await fetch(`${srv.url}/vendor/${outsideExisting}`);
    const v2 = await fetch(`${srv.url}/vendor/${outsideMissing}`);
    assert.equal(v1.status, 403);
    assert.equal(v2.status, 403);
    // Large synthetic directory scan must stay within BFS time budget (<900ms)
    const bigDir = join(root, 'big_scan');
    mkdirSync(join(bigDir, 'sub_a'), { recursive: true });
    mkdirSync(join(bigDir, 'sub_b'), { recursive: true });
    writeFileSync(join(bigDir, 'chapter.md'), '# Top\n', 'utf8');
    for (let i = 0; i < 600; i++) writeFileSync(join(bigDir, 'sub_a', `f_${i}.dat`), '');
    const t0 = Date.now();
    const scanned = srv.bridge.scanMarkdownFiles([bigDir]);
    assert.ok(Date.now() - t0 < 900, `Large scan blocked too long: ${Date.now() - t0}ms`);
    assert.ok(scanned.some((f) => f.name === 'chapter.md'), 'BFS scan missed shallow .md');
    // Explicit invalid Python override must NOT silently fall back to PATH
    const badCaps = detectCapabilities(join(root, 'nonexistent_python_xyz_999'));
    assert.equal(badCaps.python, false, 'Explicit invalid python silently fell back to PATH!');
  } finally {
    await srv.close();
  }
  console.log('PASS [2] Special #/&/+ paths + security headers + oracle closed + scan cap + strict Python override');
}

async function testCliAppCleanReuse(root) {
  const dataDir = join(root, 'cli_data');
  const workDir = join(root, 'cli_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const md1 = join(workDir, 'a.md');
  const md2 = join(workDir, 'b.md');
  writeFileSync(md1, '# A\n', 'utf8');
  writeFileSync(md2, '# B\n', 'utf8');

  const p1 = spawn(process.execPath, [CLI_BIN, '--no-browser', '--port', '0', '--data-dir', dataDir, '--file', md1], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  try {
    let alive = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      alive = await findActiveInstance(join(dataDir, 'runtime.json'), 800);
      if (alive) break;
    }
    assert.ok(alive && alive.token && alive.token.length >= 16, 'cli-app failed to boot with random token');
    const r2 = spawnSync(process.execPath, [CLI_BIN, '--no-browser', '--data-dir', dataDir, '--file', md2], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    assert.equal(r2.status, 0, `cli-app reuse crashed: status=${r2.status} stderr=${r2.stderr}`);
    assert.equal(r2.stderr.trim(), '', `cli-app reuse stderr not empty: ${r2.stderr}`);
  } finally {
    p1.kill();
  }
  console.log('PASS [3] CLI-App cold start + clean exit-0 reuse (no Node 24 libuv crash)');
}

async function testUnpackedVsixMockHost(root) {
  const extPkg = JSON.parse(readFileSync(join(REPO, 'adapters', 'vscode-ext', 'package.json'), 'utf8'));
  const vsixPath = join(REPO, 'dist', `${extPkg.name}-${extPkg.version}.vsix`);
  assert.ok(existsSync(vsixPath), `Run npm run build:vsix before composite_suite (missing ${vsixPath})`);
  const unpackDir = join(root, 'vsix_unpacked');
  const dataDir = join(root, 'vsix_data');
  const workDir = join(root, 'vsix_work');
  mkdirSync(unpackDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const py = detectPython();
  assert.ok(py.ok, 'Python required to unpack VSIX in test');
  const pyRes = spawnSync(py.command, [...py.prefixArgs, '-c', 'import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', vsixPath, unpackDir], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(pyRes.status, 0, pyRes.stderr);

  const trickyMd = join(workDir, '第一章 # & + 空格 中文.md');
  writeFileSync(trickyMd, '# 特殊文件名\n\n测试正文。\n', 'utf8');

  const harness = `
const Module = require('node:module');
const origLoad = Module._load;
let registeredProvider = null;
const commands = {};
const mockVscode = {
  Uri: {
    parse(s) {
      const u = new URL(s);
      return {
        toString(skip) {
          if (skip) return u.toString();
          return u.origin + u.pathname + (u.search ? '?' + encodeURIComponent(u.search.slice(1)) : '');
        },
      };
    },
  },
  env: {
    async asExternalUri(uri) { return uri; },
    clipboard: { async writeText(t) { copiedTexts.push(t); } },
  },
  ViewColumn: { Beside: 2 },
  ConfigurationTarget: { Global: 1 },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: ${JSON.stringify(workDir)} } }],
    onDidChangeConfiguration() { return { dispose(){} }; },
    getConfiguration: () => ({
      get(k, def) {
        if (k === 'dataDir') return ${JSON.stringify(dataDir)};
        return def;
      },
      async update() {},
    }),
  },
  window: {
    activeTextEditor: { document: { isUntitled: false, uri: { fsPath: ${JSON.stringify(trickyMd)} } } },
    registerWebviewViewProvider(id, prov) { registeredProvider = prov; return { dispose(){} }; },
    onDidChangeActiveTextEditor() { return { dispose(){} }; },
    showInformationMessage() {},
    createWebviewPanel() { return { webview: { html: '', postMessage(){}, onDidReceiveMessage(){ return { dispose(){} }; } }, reveal(){}, onDidDispose(){} }; },
  },
  commands: {
    registerCommand(id, fn) { commands[id] = fn; return { dispose(){} }; },
    async executeCommand(id, arg) { executedCmds.push({ id, arg }); },
  },
};
const copiedTexts = [];
const executedCmds = [];
Module._load = (req, parent, isMain) => req === 'vscode' ? mockVscode : origLoad(req, parent, isMain);
const ext = require(${JSON.stringify(join(unpackDir, 'extension', 'src', 'extension.js'))});
(async () => {
  ext.activate({ extensionPath: ${JSON.stringify(join(unpackDir, 'extension'))}, subscriptions: [] });
  let msgHandler = null;
  const fakeView = {
    webview: {
      options: {}, html: '', postMessage(){},
      onDidReceiveMessage(fn) { msgHandler = fn; return { dispose(){} }; },
    },
    onDidDispose(){},
  };
  await registeredProvider.resolveWebviewView(fakeView);
  if (typeof msgHandler === 'function') {
    await msgHandler({ type: 'mdwp:dispatch-agent', prompt: 'VSIX_DISPATCH_TEST_PROMPT' });
  }
  const m = fakeView.webview.html.match(/src="([^"]+)"/);
  if (!m) throw new Error('Missing iframe src');
  const decodedAttr = m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"');
  const parsed = new URL(decodedAttr);
  console.log(JSON.stringify({
    token: parsed.searchParams.get('token'),
    host: parsed.searchParams.get('host'),
    file: parsed.searchParams.get('file'),
    origin: parsed.origin,
    copied: copiedTexts[0] || '',
    chatOpened: executedCmds.some((c) => c.id === 'workbench.action.chat.open'),
  }));
  ext.deactivate();
})().catch((e) => { console.error(e); process.exit(1); });
`;
  const run = spawnSync(process.execPath, ['-e', harness], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(run.status, 0, `VSIX harness failed: ${run.stderr || run.stdout}`);
  const out = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
  assert.ok(out.token && out.token.length >= 16, `Mangled token: ${JSON.stringify(out)}`);
  assert.equal(out.host, 'vscode');
  assert.equal(out.file, trickyMd, `Mangled file param: ${out.file}`);
  assert.equal(out.copied, 'VSIX_DISPATCH_TEST_PROMPT', `VSIX dispatch relay failed: ${JSON.stringify(out)}`);
  assert.equal(out.chatOpened, true, `VSIX chat open not triggered: ${JSON.stringify(out)}`);
  assert.ok(!existsSync(join(dataDir, 'runtime.json')), 'runtime.json leaked after deactivate()');
  console.log('PASS [4] Standalone unpacked VSIX + mock VSCode host + #/&/+ iframe URL + clean deactivate');
}

async function testSecurityHardeningAndBlockTags(root) {
  const dataDir = join(root, 'sec_data');
  const workDir = join(root, 'sec_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mdPath = join(workDir, 'sec_ch.md');
  writeFileSync(mdPath, '# Security\n\n原始段落内容。\n', 'utf8');

  const srv = await startServer({ port: 0, dataDir, token: 'sec_tok_123', registerRuntime: false });
  try {
    // 1. Origin: null CSRF blocked (403) + text/plain simple POST blocked (415)
    const rNullOrigin = await fetch(`${srv.url}/api/state`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Origin': 'null', 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoRefresh: false }),
    });
    assert.equal(rNullOrigin.status, 403, 'Origin: null must be rejected');

    const rPlain = await fetch(`${srv.url}/api/state`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ autoRefresh: false }),
    });
    assert.equal(rPlain.status, 415, 'text/plain JSON POST must be rejected');

    // 2. save-spec must strip builder_script / builder_python
    const rSpec = await fetch(`${srv.url}/api/presets/save-spec`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec: { name: '安全测试预设', builder_script: 'evil.py', builder_python: 'evil_py', header_text: 'Test "Header" & <XML>' } }),
    });
    const specData = await rSpec.json();
    assert.equal(rSpec.status, 200, JSON.stringify(specData));
    assert.equal(specData.preset.builder_script, undefined, 'builder_script leaked into saved preset!');
    assert.equal(specData.preset.builder_python, undefined, 'builder_python leaked into saved preset!');

    // 3. Builtin preset deletion bypass blocked (../cn-thesis and CN-THESIS)
    for (const badId of ['../cn-thesis', 'CN-THESIS', '!!!']) {
      const rDel = await fetch(`${srv.url}/api/presets/delete`, {
        method: 'POST',
        headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: badId }),
      });
      assert.equal(rDel.status, 400, `Builtin delete bypass succeeded for ${badId}`);
    }

    // 4. .json & dataDir blocked on /api/file and /api/file/save; missing content rejected without truncation
    const rJsonRead = await fetch(`${srv.url}/api/file?path=${encodeURIComponent(join(dataDir, 'state.json'))}`, {
      headers: { 'X-Sidecar-Token': srv.token },
    });
    assert.ok(rJsonRead.status === 400 || rJsonRead.status === 403, `Reading state.json allowed: ${rJsonRead.status}`);
    const rMissingContent = await fetch(`${srv.url}/api/file/save`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: mdPath }),
    });
    assert.equal(rMissingContent.status, 400, 'Missing content must return 400');
    assert.ok(readFileSync(mdPath, 'utf8').includes('原始段落内容'), 'File was truncated on missing content!');

    // 5. Block-tag prevAnchor atomic migration + null/empty status validation
    const rBadStatus = await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mdPath, anchor: 'aaaa1111bbbb2222', status: '' }),
    });
    assert.equal(rBadStatus.status, 400, 'Empty status must return 400');
    const rAdd = await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mdPath, anchor: 'aaaa1111bbbb2222', status: 'todo', note: '原备注', snippet: '原摘录', startLine: 3, endLine: 3 }),
    });
    const addJson = await rAdd.json();
    assert.ok(addJson.ok && addJson.tagsStamp, 'Missing tagsStamp on block-tag save');
    const rMig = await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mdPath, prevAnchor: 'aaaa1111bbbb2222', anchor: 'cccc3333dddd4444', status: 'doing' }),
    });
    const migJson = await rMig.json();
    assert.ok(migJson.byAnchor['cccc3333dddd4444'] && !migJson.byAnchor['aaaa1111bbbb2222'], 'prevAnchor migration failed');
    assert.equal(migJson.byAnchor['cccc3333dddd4444'].note, '原备注', 'prevAnchor migration lost note');

    // 6. Verify OOXML header1.xml + footer1.xml exist in built preset docx when pandoc+lxml present
    const builtDocx = join(dataDir, 'presets', `${specData.preset.id}.docx`);
    if (existsSync(builtDocx)) {
      const py = detectPython();
      const chk = spawnSync(py.command, [...py.prefixArgs, '-c',
        'import sys, zipfile; z=set(zipfile.ZipFile(sys.argv[1]).namelist()); assert "word/footer1.xml" in z and "word/header1.xml" in z, z; print("OOXML_HF_OK")',
        builtDocx,
      ], { encoding: 'utf8', windowsHide: true });
      assert.equal(chk.status, 0, chk.stderr || chk.stdout);
    }
  } finally {
    await srv.close();
  }

  // 7. Concurrent 5x5 offline MCP block-tags lock stress
  const stressDir = join(root, 'blk_stress');
  mkdirSync(stressDir, { recursive: true });
  const workers = Array.from({ length: 5 }, (_, w) => new Promise((res, rej) => {
    const c = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, MD_WORD_PREVIEW_DATA_DIR: stressDir },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '';
    c.stdout.on('data', (d) => { out += d.toString('utf8'); });
    c.on('close', (code) => code === 0 ? res(out) : rej(new Error(`blk worker ${w} exit ${code}`)));
    for (let k = 0; k < 5; k++) {
      c.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: k + 1, method: 'tools/call',
        params: { name: 'update_block_tag', arguments: { md_path: mdPath, raw_text: `并发段落_${w}_${k}`, status: 'todo', note: `bn_${w}_${k}` } },
      }) + '\n');
    }
    c.stdin.end();
  }));
  await Promise.all(workers);
  const blkStore = JSON.parse(readFileSync(join(stressDir, 'block-tags.json'), 'utf8'));
  assert.equal(Object.keys(blkStore).length, 25, `Expected 25 concurrent block tags, got ${Object.keys(blkStore).length}`);
  console.log('PASS [5] Security (CSRF/builder_script/builtin/dataDir) + block-tag lock 25/25 + OOXML header/footer');
}

async function testLatexSupport(root) {
  const dataDir = join(root, 'tex_data');
  const workDir = join(root, 'tex_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const texPath = join(workDir, 'paper_demo.tex');
  const figSrc = join(REPO, 'tests', 'fixtures', 'sample_fig.svg');
  writeFileSync(texPath, readFileSync(join(REPO, 'tests', 'fixtures', 'sample_paper.tex'), 'utf8'), 'utf8');
  writeFileSync(join(workDir, 'sample_fig.svg'), readFileSync(figSrc));

  const srv = await startServer({ port: 0, dataDir, token: 'tex_tok_999', registerRuntime: false });
  try {
    // 1. Scanner discovers .tex files
    const scanned = srv.bridge.scanMarkdownFiles([workDir]);
    assert.ok(scanned.some((f) => f.name === 'paper_demo.tex'), 'scanMarkdownFiles missed .tex');

    // 2. /api/file reads .tex and computes assetsStamp for extensionless \includegraphics{sample_fig}
    const rFile = await fetch(`${srv.url}/api/file?path=${encodeURIComponent(texPath)}`, {
      headers: { 'X-Sidecar-Token': srv.token },
    });
    const fJson = await rFile.json();
    assert.equal(rFile.status, 200, JSON.stringify(fJson));
    assert.notEqual(fJson.assetsStamp, 'none', 'assetsStamp missed extensionless \\includegraphics{sample_fig}');

    // 3. /api/asset resolves extensionless sample_fig -> sample_fig.svg with sandbox CSP
    const rAsset = await fetch(`${srv.url}/api/asset?base=${encodeURIComponent(texPath)}&rel=sample_fig`, {
      headers: { 'X-Sidecar-Token': srv.token },
    });
    assert.equal(rAsset.status, 200, 'Extensionless LaTeX asset failed to resolve');
    assert.equal(rAsset.headers.get('content-security-policy'), 'sandbox');

    // 4. Out-of-band figure tag + block tag on .tex without mutating .tex
    const sha0 = readFileSync(texPath, 'utf8');
    const rFig = await fetch(`${srv.url}/api/figure-tags`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mdPath: texPath, relSrc: 'sample_fig', status: 'todo', note: '调整 TeX 图宽', alt: 'Arch' }),
    });
    const figJson = await rFig.json();
    assert.equal(rFig.status, 200, JSON.stringify(figJson));
    assert.ok(figJson.byRel['sample_fig'] && figJson.byRel['sample_fig.svg'], 'Extensionless & full keys must both map');

    const rBlk = await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mdPath: texPath, rawText: 'Table~\\ref{tab:backends} summarizes the trade-off.', status: 'doing', note: '补充实验结论' }),
    });
    const blkJson = await rBlk.json();
    assert.equal(rBlk.status, 200, JSON.stringify(blkJson));
    assert.equal(Object.keys(blkJson.byAnchor).length, 1);
    assert.equal(readFileSync(texPath, 'utf8'), sha0, 'Tagging mutated .tex source!');
  } finally {
    await srv.close();
  }
  console.log('PASS [6] Native LaTeX (.tex) scan + extensionless \\includegraphics + out-of-band figure/block tags');
}

async function testHistoryVaultAndPreAiProtection(root) {
  const dataDir = join(root, 'hist_data');
  const workDir = join(root, 'hist_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mdPath = join(workDir, 'chapter_hist.md');
  const texPath = join(workDir, 'chapter_hist.tex');
  const v0 = '# 第一章\n\n初始基线段落。\n';
  const vUser = '# 第一章\n\n用户认真手改后的核心推导段落。\n';
  const vAi1 = '# 第一章\n\nAI 覆盖改写后的版本 1。\n';
  const vAi2 = '# 第一章\n\nAI 再次并发改写后的版本 2。\n';
  writeFileSync(mdPath, v0, 'utf8');
  writeFileSync(texPath, '\\section{Intro}\nOriginal LaTeX sentence.\n', 'utf8');

  const srv = await startServer({ port: 0, dataDir, token: 'hist_tok_777', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Open creates baseline
    const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(rOpen.ok, true);
    assert.equal(rOpen.historyCount, 1);

    // 2. User saves -> user_save
    const rSave = await (await fetch(`${srv.url}/api/file/save`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: mdPath, content: vUser, baseHash: rOpen.contentHash }),
    })).json();
    assert.equal(rSave.ok, true);
    assert.equal(rSave.historyCount, 2);

    // 3. External AI overwrites disk -> /api/file/stat auto-pins user_before_ai + ai_edit
    writeFileSync(mdPath, vAi1, 'utf8');
    const rStat = await (await fetch(`${srv.url}/api/file/stat?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(rStat.ok, true);
    assert.equal(rStat.historyCount, 3, `Expected 3 entries (baseline, user_before_ai, ai_edit), got ${rStat.historyCount}`);

    const h1 = await (await fetch(`${srv.url}/api/history?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    const userSnap = h1.entries.find((e) => e.source === 'user_before_ai');
    const aiSnap = h1.entries.find((e) => e.source === 'ai_edit');
    assert.ok(userSnap && userSnap.pinned, 'user_before_ai must be pinned');
    assert.ok(aiSnap && aiSnap.pinned, 'ai_edit must be pinned');

    // 4. Diff check (prev & current)
    const dCur = await (await fetch(`${srv.url}/api/history/diff?path=${encodeURIComponent(mdPath)}&id=${encodeURIComponent(userSnap.id)}&compare=current`, { headers: hdr })).json();
    assert.equal(dCur.snapshotContent, vUser);
    assert.ok(dCur.hunks.length >= 1 && dCur.added >= 1 && dCur.removed >= 1, JSON.stringify(dCur));

    // 5. 409 conflict also captures AI disk update into history immediately
    writeFileSync(mdPath, vAi2, 'utf8');
    const r409 = await fetch(`${srv.url}/api/file/save`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: mdPath, content: vUser + '冲突编辑\n', baseHash: rSave.contentHash }),
    });
    assert.equal(r409.status, 409);
    const j409 = await r409.json();
    assert.ok(j409.historyCount >= 4, `409 must preserve disk AI update in history, got ${j409.historyCount}`);

    // 6. Restore user_before_ai -> restores exact human text + creates restore_backup/restore
    const rRes = await (await fetch(`${srv.url}/api/history/restore`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: mdPath, id: userSnap.id }),
    })).json();
    assert.equal(rRes.ok, true);
    assert.equal(readFileSync(mdPath, 'utf8'), vUser, 'Restore did not recover exact user text');
    const h2 = await (await fetch(`${srv.url}/api/history?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(h2.entries[0].source, 'restore');
    assert.ok(h2.entries.some((e) => e.hash === j409.diskHash), 'Pre-restore AI version must remain recoverable');

    // 7. MCP create_snapshot (pre_ai) + list_history on .tex + security check on dataDir
    const mcpOut = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_snapshot', arguments: { file_path: texPath, source: 'pre_ai', note: 'AI润色前自动保底' } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_history', arguments: { file_path: texPath } } }) + '\n',
    ]);
    assert.equal(mcpOut.code, 0, mcpOut.stderr);
    const [m1, m2] = mcpOut.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(JSON.parse(l).result.content[0].text));
    assert.equal(m1.ok, true);
    assert.equal(m1.syncedLive, true);
    assert.equal(m1.entry.source, 'pre_ai');
    assert.equal(m2.count, 1);

    const rBad = await fetch(`${srv.url}/api/history?path=${encodeURIComponent(join(dataDir, 'state.json'))}`, { headers: hdr });
    assert.ok(rBad.status === 400 || rBad.status === 403, `History endpoint leaked dataDir: ${rBad.status}`);
  } finally {
    await srv.close();
  }
  console.log('PASS [7] Pre-AI auto-snapshot vault + 409 preservation + diff + safe restore + MCP pre_ai (.tex)');
}

async function testDocxSurgicalEditingAndFormatLock(root) {
  const caps = detectCapabilities();
  if (!caps.python || !caps.lxml) {
    console.log('SKIP [8] Native Word (.docx) OOXML surgical test (Python/lxml unavailable in this env)');
    return;
  }
  const dataDir = join(root, 'docx_data');
  const workDir = join(root, 'docx_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const srcFixture = join(REPO, 'tests', 'fixtures', 'sample_paper.docx');
  const docxPath = join(workDir, 'thesis_edit.docx');
  writeFileSync(docxPath, readFileSync(srcFixture));
  writeFileSync(join(workDir, '~$thesis_edit.docx'), 'lock');
  const origBytes = readFileSync(docxPath);

  const srv = await startServer({ port: 0, dataDir, token: 'docx_tok_888', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Scanner finds .docx and ignores ~$ temp lock file
    const scanned = srv.bridge.scanMarkdownFiles([workDir]);
    assert.ok(scanned.some((f) => f.name === 'thesis_edit.docx'), 'Scanner missed .docx');
    assert.ok(!scanned.some((f) => f.name.startsWith('~$')), 'Scanner leaked ~$ lock file');

    // 2. Open .docx + embedded media + block raw /api/file/save corruption
    const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    assert.equal(rOpen.ok, true);
    assert.equal(rOpen.docKind, 'docx');
    assert.equal(rOpen.historyCount, 1);
    const imgBlk = rOpen.docx.blocks.find((b) => b.type === 'image');
    const mathBlk = rOpen.docx.blocks.find((b) => b.type === 'math');
    const sdtBlk = rOpen.docx.blocks.find((b) => b.type === 'protected');
    const bodyBlk = rOpen.docx.blocks.find((b) => b.type === 'paragraph' && b.raw.includes('手术刀'));
    const tblBlk = rOpen.docx.blocks.find((b) => b.type === 'table');
    assert.ok(imgBlk && mathBlk && mathBlk.mathml.includes('<math') && sdtBlk && bodyBlk && tblBlk, 'Missing expected docx blocks');

    const rMedia = await fetch(`${srv.url}/api/docx/asset?base=${encodeURIComponent(docxPath)}&rel=${encodeURIComponent(imgBlk.imageRel)}`, { headers: hdr });
    assert.equal(rMedia.status, 200);
    const rBadMedia = await fetch(`${srv.url}/api/docx/asset?base=${encodeURIComponent(docxPath)}&rel=../document.xml`, { headers: hdr });
    assert.ok(rBadMedia.status >= 400, 'Traversal in /api/docx/asset must fail');
    const rRawSave = await fetch(`${srv.url}/api/file/save`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docxPath, content: 'corrupt' }) });
    assert.equal(rRawSave.status, 400, '/api/file/save must reject binary .docx');

    // 3. Protected nodes refused; surgical body edit preserves bookmark, TOC, OMML, header
    const rProt = await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, baseHash: rOpen.contentHash, op: 'update', bodyIndex: mathBlk.bodyIndex, text: 'hack' }),
    });
    assert.ok(rProt.status >= 400, 'Protected OMML math must refuse update');

    const rEdit = await (await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        path: docxPath, baseHash: rOpen.contentHash, op: 'update', bodyIndex: bodyBlk.bodyIndex,
        text: '手术刀原地改写后的正文段落，书签与页眉完整保留。', role: 'paragraph', presetId: 'cn-thesis-20pt', enforceSpec: true,
      }),
    })).json();
    assert.equal(rEdit.ok, true, JSON.stringify(rEdit));
    assert.ok(rEdit.content.includes('手术刀原地改写后的正文段落'));

    // 4. Table cell surgical edit + insert H2 with role lock
    const rTbl = await (await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        path: docxPath, baseHash: rEdit.contentHash, op: 'update', bodyIndex: tblBlk.bodyIndex,
        text: '| 对比方法 | 重建误差 (RE) | 结构相似性 (SSIM) | 耗时 (ms) |\n| --- | --- | --- | --- |\n| 传统正则化 | 0.245 | 0.812 | 42.0 |\n| 本文改进模型 | 0.112 | 0.951 | 12.4 |',
        presetId: 'cn-thesis-20pt', enforceSpec: true,
      }),
    })).json();
    assert.equal(rTbl.ok, true);
    assert.ok(rTbl.content.includes('0.951'));

    // Verify bookmark + TOC + OMML + header survived + strict ECMA-376 child ordering (pPr/rPr/tblPr/tcPr child 0!)
    const py = detectPython();
    const xmlChk = spawnSync(py.command, [...py.prefixArgs, '-c',
      'import sys, zipfile; from lxml import etree; W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; z=zipfile.ZipFile(sys.argv[1]); raw=z.read("word/document.xml"); d=raw.decode("utf-8"); assert "bk_intro" in d and "<w:sdt" in d and "oMathPara" in d and "word/header1.xml" in z.namelist(); r=etree.fromstring(raw)\n' +
      'for p in r.findall(f".//{W}p"):\n  if p.find(f"{W}pPr") is not None: assert list(p).index(p.find(f"{W}pPr")) == 0\n' +
      'for run in r.findall(f".//{W}r"):\n  if run.find(f"{W}rPr") is not None: assert list(run).index(run.find(f"{W}rPr")) == 0\n' +
      'for tbl in r.findall(f".//{W}tbl"):\n  if tbl.find(f"{W}tblPr") is not None: assert list(tbl).index(tbl.find(f"{W}tblPr")) == 0\n' +
      'print("XML_ORDER_AND_INTACT")',
      docxPath,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(xmlChk.status, 0, xmlChk.stderr || xmlChk.stdout);

    // 4b. Bookmark delete refused + table row-mismatch refused + dataDir exportPath & MCP escape refused
    const rDelBk = await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, baseHash: rTbl.contentHash, op: 'delete', bodyIndex: bodyBlk.bodyIndex }),
    });
    assert.ok(rDelBk.status >= 400, 'Deleting paragraph with bookmarkStart must be blocked');
    const rBadTbl = await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, baseHash: rTbl.contentHash, op: 'update', bodyIndex: tblBlk.bodyIndex, text: '| A | B |\n|---|---|\n| 1 | 2 |' }),
    });
    assert.ok(rBadTbl.status >= 400, 'Table shape mismatch must be rejected');
    const rEscExp = await fetch(`${srv.url}/api/export`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, exportPath: join(dataDir, 'presets', 'cn-thesis.docx') }),
    });
    assert.equal(rEscExp.status, 403, 'exportPath into dataDir must return 403');
    const mcpEsc = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_docx_blocks', arguments: { file_path: join(dataDir, 'presets', 'cn-thesis.docx') } } }) + '\n',
    ]);
    assert.equal(JSON.parse(mcpEsc.stdout.trim()).result.isError, true, 'MCP read_docx_blocks into dataDir must fail');

    // 5. Extract spec + Apply format spec (auto format_backup) + Binary restore to exact original bytes!
    const rExt = await (await fetch(`${srv.url}/api/docx/extract-spec`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docxPath }) })).json();
    assert.equal(rExt.ok, true);
    assert.equal(rExt.spec.body_font_cn, 'SimSun');

    const rApp = await (await fetch(`${srv.url}/api/docx/apply-spec`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docxPath, presetId: 'cn-thesis-20pt' }) })).json();
    assert.equal(rApp.ok, true);
    assert.ok(rApp.formattedParagraphs >= 5 && rApp.formattedTables >= 1);

    const hList = await (await fetch(`${srv.url}/api/history?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    const baseEntry = hList.entries.find((e) => e.source === 'baseline');
    assert.ok(hList.entries.some((e) => e.source === 'format_backup'), 'Missing format_backup snapshot');
    const rRestore = await (await fetch(`${srv.url}/api/history/restore`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docxPath, id: baseEntry.id }) })).json();
    assert.equal(rRestore.ok, true);
    assert.ok(Buffer.compare(readFileSync(docxPath), origBytes) === 0, 'Binary restore did not match original .docx byte-for-byte!');

    // 6. MCP read_docx_blocks + patch_docx_block (auto pre_ai snapshot) + apply_format_spec_to_docx
    const mcpOut = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_docx_blocks', arguments: { file_path: docxPath } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'patch_docx_block', arguments: { file_path: docxPath, body_index: bodyBlk.bodyIndex, op: 'update', text: 'MCP 按规范无损改写的 Word 段落。', role: 'paragraph', enforce_spec: true } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'apply_format_spec_to_docx', arguments: { file_path: docxPath, preset_id: 'cn-thesis-20pt' } } }) + '\n',
    ]);
    assert.equal(mcpOut.code, 0, mcpOut.stderr);
    const [mRead, mPatch, mApply] = mcpOut.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(JSON.parse(l).result.content[0].text));
    assert.equal(mRead.ok, true);
    assert.equal(mPatch.ok, true);
    assert.ok(mPatch.backupSnapshotId, 'MCP patch_docx_block must auto-create pre_ai backup');
    assert.equal(mApply.ok, true);
  } finally {
    await srv.close();
  }
  console.log('PASS [8] Native Word (.docx) OOXML surgical edit + format-lock + byte-exact binary restore + MCP tools');
}

async function testLatexTemplateImportAndExport(root) {
  const py = detectPython();
  if (!py.ok) {
    console.log('SKIP [9] LaTeX template import test (Python unavailable)');
    return;
  }
  const dataDir = join(root, 'ltx_data');
  const workDir = join(root, 'ltx_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mdPath = join(workDir, 'draft.md');
  writeFileSync(mdPath, '# Introduction\n\nWe evaluate $E = mc^2$ across datasets.\n', 'utf8');

  const goodZip = join(workDir, 'IEEEtran_demo.zip');
  const evilZip = join(workDir, 'evil_slip.zip');
  const mkZips = spawnSync(py.command, [...py.prefixArgs, '-c',
    'import sys, zipfile\n' +
    'with zipfile.ZipFile(sys.argv[1], "w") as z:\n' +
    '    z.writestr("IEEEtran_custom.cls", "\\\\ProvidesClass{IEEEtran_custom}\\n\\\\LoadClass{article}\\n")\n' +
    '    z.writestr("bare_jrnl.tex", "\\\\documentclass[10pt,twocolumn]{IEEEtran_custom}\\n\\\\usepackage[top=1.9cm,bottom=2.5cm,left=1.5cm,right=1.5cm]{geometry}\\n\\\\begin{document}\\nSample body\\n\\\\end{document}\\n")\n' +
    'with zipfile.ZipFile(sys.argv[2], "w") as z:\n' +
    '    z.writestr("../escape.tex", "evil")\n',
    goodZip, evilZip,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(mkZips.status, 0, mkZips.stderr);

  const srv = await startServer({ port: 0, dataDir, token: 'ltx_tok_321', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Built-in default presets include academic-en-default & cn-thesis
    const boot = await (await fetch(`${srv.url}/api/bootstrap`, { headers: hdr })).json();
    assert.ok(boot.presets.some((p) => p.id === 'academic-en-default' && p.builtin), 'Missing built-in academic-en-default preset');

    // 2. Import journal .zip template -> parses docClass, twocolumn, geometry margins, 10pt
    const rImp = await (await fetch(`${srv.url}/api/presets/import-latex`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ name: 'IEEE Demo Journal', sourcePath: goodZip }),
    })).json();
    assert.equal(rImp.ok, true, JSON.stringify(rImp));
    assert.equal(rImp.preset.kind, 'latex');
    assert.equal(rImp.preset.latexMeta.docClass, 'IEEEtran_custom');
    assert.equal(rImp.preset.latexMeta.twocolumn, true);
    assert.equal(rImp.preset.margin_top_cm, 1.9);
    assert.equal(rImp.preset.margin_left_cm, 1.5);
    assert.equal(rImp.preset.body_size_pt, 10);

    // 3. Zip Slip blocked
    const rEvil = await fetch(`${srv.url}/api/presets/import-latex`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ name: 'Evil Zip', sourcePath: evilZip }),
    });
    assert.ok(rEvil.status >= 400, 'Zip Slip must be rejected');

    // 4. Export Markdown -> journal template .tex (copies .cls alongside!)
    const outJournalTex = join(workDir, 'out_journal', 'paper_ieee.tex');
    const rExp1 = await (await fetch(`${srv.url}/api/export-tex`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: mdPath, presetId: rImp.preset.id, exportPath: outJournalTex }),
    })).json();
    assert.equal(rExp1.ok, true, JSON.stringify(rExp1));
    assert.equal(rExp1.used_template, 'bare_jrnl.tex');
    const jTxt = readFileSync(outJournalTex, 'utf8');
    assert.ok(jTxt.includes('\\documentclass[10pt,twocolumn]{IEEEtran_custom}') && jTxt.includes('Introduction'), jTxt);
    assert.ok(existsSync(join(workDir, 'out_journal', 'IEEEtran_custom.cls')), 'Journal .cls not copied beside exported .tex');

    // 5. Export Markdown -> built-in default template (no journal template required)
    const outDefTex = join(workDir, 'paper_default.tex');
    const rExp2 = await (await fetch(`${srv.url}/api/export-tex`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: mdPath, presetId: 'academic-en-default', exportPath: outDefTex }),
    })).json();
    assert.equal(rExp2.ok, true, JSON.stringify(rExp2));
    assert.equal(rExp2.used_template, 'builtin-default');
    assert.ok(readFileSync(outDefTex, 'utf8').includes('\\documentclass[10pt,a4paper]{article}'));

    // 6. Delete preset cleans up _tex dir
    const tplDir = join(dataDir, 'presets', `${rImp.preset.id}_tex`);
    assert.ok(existsSync(tplDir));
    const rDel = await (await fetch(`${srv.url}/api/presets/delete`, { method: 'POST', headers: hdr, body: JSON.stringify({ id: rImp.preset.id }) })).json();
    assert.equal(rDel.ok, true);
    assert.ok(!existsSync(tplDir), 'deletePreset leaked _tex directory');
  } finally {
    await srv.close();
  }
  console.log('PASS [9] Journal LaTeX template (.zip/.cls/.tex) import + Zip-Slip guard + default/template .tex export');
}

async function testSubagentProposalQueueAndDropResolution(root) {
  const dataDir = join(root, 'prop_data');
  const workDir = join(root, 'prop_work');
  const nestedDir = join(workDir, 'deep', 'sub', 'chapter2');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(nestedDir, { recursive: true });
  const mdPath = join(nestedDir, 'chap_prop.md');
  const origMd = '# 并发审阅测试\n\n第一段待润色文本，表达略显冗长。\n\n![实验图1](fig1.png)\n\n第二段需要补充定量误差指标。\n';
  writeFileSync(mdPath, origMd, 'utf8');
  const fig1 = join(nestedDir, 'fig1.png');
  const origPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  const candPng = Buffer.concat([origPng, Buffer.from('CAND_V2')]);
  writeFileSync(fig1, origPng);
  const candFile = join(workDir, 'cand_fig1.png');
  writeFileSync(candFile, candPng);

  const srv = await startServer({ port: 0, dataDir, token: 'prop_tok_987', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Tag 2 blocks & 1 figure, verify MD untouched
    const t1 = await (await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, rawText: '第一段待润色文本，表达略显冗长。', status: 'todo', note: '精简去AI味' }),
    })).json();
    const t2 = await (await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, rawText: '第二段需要补充定量误差指标。', status: 'todo', note: '补 SSIM=0.94' }),
    })).json();
    await fetch(`${srv.url}/api/figure-tags`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, relSrc: 'fig1.png', alt: '实验图1', status: 'todo', note: '放大字号' }),
    });

    // 2. Parallel MCP subagent proposal submissions (2 blocks + 1 figure) -> original files MUST remain untouched!
    const mcpSub = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_revision_queue', arguments: { file_path: mdPath } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'submit_revision_proposal', arguments: { file_path: mdPath, target_kind: 'block', anchor: t1.tag.anchor, base_text: '第一段待润色文本，表达略显冗长。', proposed_text: '第一段经子代理精简后的学术表述。', rationale: '去除冗余修饰', worker_label: 'Subagent-B1', ticket_id: 'B1' } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'submit_revision_proposal', arguments: { file_path: mdPath, target_kind: 'block', anchor: t2.tag.anchor, base_text: '第二段需要补充定量误差指标。', proposed_text: '第二段初稿（尚未含具体数值）。', rationale: '第一轮初稿', worker_label: 'Subagent-B2', ticket_id: 'B2' } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'submit_revision_proposal', arguments: { file_path: mdPath, target_kind: 'figure', rel_src: 'fig1.png', proposed_image_path: candFile, rationale: '已重绘并放大刻度字号', worker_label: 'Subagent-F1', ticket_id: 'F1' } } }) + '\n',
    ]);
    assert.equal(mcpSub.code, 0, mcpSub.stderr);
    const [q1, pB1, pB2, pF1] = mcpSub.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(JSON.parse(l).result.content[0].text));
    assert.equal(q1.count, 3, JSON.stringify(q1));
    assert.equal(pB1.ok && pB2.ok && pF1.ok, true);
    assert.equal(readFileSync(mdPath, 'utf8'), origMd, 'Staged proposals MUST NOT mutate original .md');
    assert.ok(Buffer.compare(readFileSync(fig1), origPng) === 0, 'Staged figure proposal MUST NOT overwrite original .png');

    // 3. Reject B2 with feedback -> verify round-2 submission increments round + carries feedback + reply works
    const rRej = await (await fetch(`${srv.url}/api/proposals/reject`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pB2.proposal.id, feedback: '请写明具体数值 SSIM=0.94' }),
    })).json();
    assert.equal(rRej.ok, true);
    const mcpR2 = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_revision_queue', arguments: { file_path: mdPath } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'submit_revision_proposal', arguments: { file_path: mdPath, target_kind: 'block', anchor: t2.tag.anchor, base_text: '第二段需要补充定量误差指标。', proposed_text: '第二段补充定量结果：SSIM 达 0.94。', rationale: '按第1轮反馈补齐数值', worker_label: 'Subagent-B2', ticket_id: 'B2' } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'submit_revision_proposal', arguments: { file_path: mdPath, target_kind: 'figure', rel_src: 'fig1.png', proposed_image_path: join(dataDir, 'proposals.json') } } }) + '\n',
    ]);
    const r2Lines = mcpR2.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const q2 = JSON.parse(r2Lines[0].result.content[0].text);
    const pB2R2 = JSON.parse(r2Lines[1].result.content[0].text);
    assert.ok(q2.summary.includes('SSIM=0.94'), q2.summary);
    assert.equal(pB2R2.proposal.round, 2);
    assert.equal(r2Lines[2].result.isError, true, 'dataDir image path must be blocked');

    // 4. Batch accept-all applies all 3 atomically (auto pre_ai snapshot + original figure backup + mixed latestDoc & refreshedImage!)
    const rAll = await (await fetch(`${srv.url}/api/proposals/accept-all`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath }),
    })).json();
    assert.equal(rAll.ok, true, JSON.stringify(rAll));
    assert.equal(rAll.applied.length, 3, JSON.stringify(rAll));
    assert.equal(rAll.conflicts.length, 0);
    assert.equal(rAll.refreshedImage, true, 'Mixed batch must report refreshedImage=true');
    assert.ok(rAll.latestDoc && rAll.latestDoc.content.includes('SSIM 达 0.94。'), 'Mixed batch must preserve latestDoc');
    const finalMd = readFileSync(mdPath, 'utf8');
    assert.ok(finalMd.includes('第一段经子代理精简后的学术表述。') && finalMd.includes('SSIM 达 0.94。'), finalMd);
    assert.ok(Buffer.compare(readFileSync(fig1), candPng) === 0, 'Figure bytes not replaced on accept');
    const hist = await (await fetch(`${srv.url}/api/history?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.ok(hist.count >= 2, 'Accepting proposals must auto-snapshot before apply');
    const [bAfter, fAfter] = await Promise.all([
      (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json(),
      (await fetch(`${srv.url}/api/figure-tags?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json(),
    ]);
    assert.equal(bAfter.items.length, 0, `Accepted blocks must auto-clear tag cleanly: ${JSON.stringify(bAfter.items)}`);
    assert.equal(fAfter.items.length, 0, `Accepted figure must auto-clear tag cleanly: ${JSON.stringify(fAfter.items)}`);

    // 4b. Security regressions: non-image figure target rejected, rejecting accepted proposal blocked, resolve into dataDir blocked
    const rNonImg = await fetch(`${srv.url}/api/proposals/submit`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, targetKind: 'figure', relSrc: 'chap_prop.md', proposedImagePath: candFile }),
    });
    assert.ok(rNonImg.status >= 400, 'Non-image figure target must be rejected');
    const rRejAccepted = await fetch(`${srv.url}/api/proposals/reject`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pB1.proposal.id, feedback: 'late reject' }),
    });
    assert.equal(rRejAccepted.status, 400, 'Rejecting already-accepted proposal must return 400');
    const rResDataDir = await fetch(`${srv.url}/api/file/resolve`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ candidates: [join(dataDir, 'proposals.json')] }),
    });
    assert.ok(rResDataDir.status >= 400, 'Resolving path inside dataDir must be rejected');

    // 5. Stale 409 conflict guard
    const pStale = await (await fetch(`${srv.url}/api/proposals/submit`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, targetKind: 'block', anchor: 'deadbeef00000000', baseText: '已经不存在的旧段落', proposedText: '新内容' }),
    })).json();
    const rStale = await fetch(`${srv.url}/api/proposals/accept`, { method: 'POST', headers: hdr, body: JSON.stringify({ id: pStale.proposal.id }) });
    assert.equal(rStale.status, 409, 'Stale proposal must fail with 409');

    // 6. ADE link + Explorer BFS drop resolution (even after clearing lastFile!)
    await fetch(`${srv.url}/api/file?path=${encodeURIComponent(mdPath)}`, { headers: hdr });
    await fetch(`${srv.url}/api/state`, { method: 'POST', headers: hdr, body: JSON.stringify({ lastFile: '' }) });
    const d1 = await (await fetch(`${srv.url}/api/file/resolve`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ candidates: [JSON.stringify([`file:///${mdPath.replace(/\\/g, '/')}`])] }),
    })).json();
    assert.equal(d1.ok && d1.path.toLowerCase() === mdPath.toLowerCase(), true, JSON.stringify(d1));
    const d2 = await (await fetch(`${srv.url}/api/file/resolve`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ fileName: 'chap_prop.md', workspaceRoots: [workDir] }),
    })).json();
    assert.equal(d2.ok && d2.path.toLowerCase() === mdPath.toLowerCase(), true, JSON.stringify(d2));
  } finally {
    await srv.close();
  }
  console.log('PASS [10] Parallel subagent proposal queue + R2 reject/accept-all + 409 guard + ADE/BFS drop resolution');
}

async function testWordCompatAndFormatParserRegressions(root) {
  const py = detectPython();
  if (!py.ok) {
    console.log('SKIP [11] Word compat regressions (Python unavailable)');
    return;
  }
  const dataDir = join(root, 'compat_data');
  const workDir = join(root, 'compat_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const compatDocx = join(workDir, 'compat_tpl.docx');

  // Synthesize a clean .docx exercising: custom styleId="a" (10.5pt) vs default="1" styleId="a1" (12pt exact 20pt),
  // header1="摘 要" / header2="目 录" / header3="示例大学硕士学位论文", 1x3 borderless OMML equation table "(2-1)",
  // "式中，" paragraph, H2 heading, and 1 real data table.
  const buildPy = [
    'import sys, zipfile',
    'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
    'M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
    'ct="""<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>"""',
    'rels="""<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
    'styles=f"""<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="{W}"><w:style w:type="paragraph" w:customStyle="1" w:styleId="a"><w:name w:val="参考文献"/><w:pPr><w:spacing w:line="400" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:eastAsia="SimSun" w:ascii="Times New Roman"/><w:sz w:val="21"/></w:rPr></w:style><w:style w:type="paragraph" w:default="1" w:styleId="a1"><w:name w:val="正文"/><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr><w:rPr><w:rFonts w:eastAsia="SimSun" w:ascii="Times New Roman"/><w:sz w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:sz w:val="28"/></w:rPr></w:style></w:styles>"""',
    'doc=f"""<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>2.1 数学模型</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p/></w:tc><w:tc><w:p><m:oMathPara><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></m:oMathPara></w:p></w:tc><w:tc><w:p><w:r><w:t>(2-1)</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>式中，E 表示总能量。</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>精度</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0.99</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sectPr><w:pgMar w:top="1417" w:bottom="1417" w:left="1701" w:right="1701"/></w:sectPr></w:body></w:document>"""',
    'h1=f"""<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="{W}"><w:p><w:r><w:t>摘 要</w:t></w:r></w:p></w:hdr>"""',
    'h2=f"""<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="{W}"><w:p><w:r><w:t>目 录</w:t></w:r></w:p></w:hdr>"""',
    'h3=f"""<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="{W}"><w:p><w:r><w:t>示例大学硕士学位论文</w:t></w:r></w:p></w:hdr>"""',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:\n  z.writestr("[Content_Types].xml", ct); z.writestr("_rels/.rels", rels); z.writestr("word/styles.xml", styles); z.writestr("word/document.xml", doc); z.writestr("word/header1.xml", h1); z.writestr("word/header2.xml", h2); z.writestr("word/header3.xml", h3)',
  ].join('\n');
  const mk = spawnSync(py.command, [...py.prefixArgs, '-c', buildPy, compatDocx], { encoding: 'utf8', windowsHide: true });
  assert.equal(mk.status, 0, mk.stderr);

  const srv = await startServer({ port: 0, dataDir, token: 'compat_tok_555', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Multi-header extraction skips 摘要/目录 + 1x3 equation table parsed as protected math with tag "(2-1)"
    const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(compatDocx)}`, { headers: hdr })).json();
    assert.equal(rOpen.ok, true, JSON.stringify(rOpen));
    assert.equal(rOpen.docx.headerText, '示例大学硕士学位论文', `Wrong header: ${rOpen.docx.headerText}`);
    const eqTbl = rOpen.docx.blocks.find((b) => b.type === 'math' && b.tag === '(2-1)');
    assert.ok(eqTbl && eqTbl.editable === false && eqTbl.mathml.includes('<math'), JSON.stringify(rOpen.docx.blocks));

    // 2. extract_spec ignores custom styleId="a" (10.5pt) and reads default="1" styleId="a1" (12pt exact 20pt)
    const rExt = await (await fetch(`${srv.url}/api/docx/extract-spec`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: compatDocx }) })).json();
    assert.equal(rExt.ok, true);
    assert.equal(rExt.spec.body_size_pt, 12, `Mistook custom styleId="a" as body: ${JSON.stringify(rExt.spec)}`);
    assert.equal(rExt.spec.line_spacing_type, 'exact');
    assert.equal(rExt.spec.line_spacing_val, 20);

    // 3. apply_spec skips 1x3 equation table (only formats 1 real table), keeps "式中，" zero-indent & H2 exact 20pt
    const rApp = await (await fetch(`${srv.url}/api/docx/apply-spec`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: compatDocx, presetId: 'cn-thesis-20pt' }) })).json();
    assert.equal(rApp.ok, true);
    assert.equal(rApp.formattedTables, 1, `Equation table should not receive three-line borders: ${rApp.formattedTables}`);
    const verifyPy = [
      'import sys, zipfile; from lxml import etree',
      'W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; M="{http://schemas.openxmlformats.org/officeDocument/2006/math}"',
      'r=etree.fromstring(zipfile.ZipFile(sys.argv[1]).read("word/document.xml"))',
      'tbls=r.findall(f".//{W}body/{W}tbl"); eq_t=[t for t in tbls if t.find(f".//{M}oMath") is not None][0]',
      'assert eq_t.find(f"{W}tblPr/{W}tblBorders") is None, "Equation table must stay borderless!"',
      'ps=r.findall(f".//{W}body/{W}p")',
      'h2_sp=ps[0].find(f"{W}pPr/{W}spacing"); assert h2_sp is not None and h2_sp.get(f"{W}lineRule")=="exact" and h2_sp.get(f"{W}line")=="400"',
      'shizhong_ind=ps[1].find(f"{W}pPr/{W}ind"); assert shizhong_ind is not None and shizhong_ind.get(f"{W}firstLineChars")=="0"',
    ].join('\n');
    const vc = spawnSync(py.command, [...py.prefixArgs, '-c', verifyPy, compatDocx], { encoding: 'utf8', windowsHide: true });
    assert.equal(vc.status, 0, vc.stderr || vc.stdout);

    // 4. format_builder mm/毫米 & "上下左右 30 mm" priority over "左右"
    const p1 = await (await fetch(`${srv.url}/api/presets/parse`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ text: '页边距：上下左右 30 mm\n正文：小四宋体，固定值20磅' }),
    })).json();
    assert.equal(p1.spec.margin_top_cm, 3);
    assert.equal(p1.spec.margin_bottom_cm, 3);
    assert.equal(p1.spec.margin_left_cm, 3);
    assert.equal(p1.spec.margin_right_cm, 3);
    const p2 = await (await fetch(`${srv.url}/api/presets/parse`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ text: '页边距：上 25 毫米，下 20 mm，左右 30 毫米' }),
    })).json();
    assert.equal(p2.spec.margin_top_cm, 2.5);
    assert.equal(p2.spec.margin_bottom_cm, 2);
    assert.equal(p2.spec.margin_left_cm, 3);
    assert.equal(p2.spec.margin_right_cm, 3);

    // 5. sync-to-agy.mjs copies core before sidecars (Windows hot-restart safe, no upfront rmSync(targetSidecar))
    const syncSrc = readFileSync(join(REPO, 'adapters', 'agy-plugin', 'sync-to-agy.mjs'), 'utf8');
    assert.ok(!syncSrc.includes('rmSync(targetSidecar'), 'sync-to-agy must not rmSync(targetSidecar) upfront on Windows');
    assert.ok(syncSrc.indexOf('copyTreeIfChanged(CORE_SRC') >= 0 && syncSrc.indexOf('copyTreeIfChanged(CORE_SRC') < syncSrc.indexOf("['plugin.json', 'assets', 'skills', 'sidecars']"), 'core must be synced before main.mjs');
  } finally {
    await srv.close();
  }
  console.log('PASS [11] Word compat (styleId=a / multi-header / 1x3 eq-table / 式中 zero-indent / H2 exact) + mm margins + Windows-safe sync');
}

async function testInlineMathDocxAndDirectDispatchBridge(root) {
  const py = detectPython();
  const dataDir = join(root, 'disp_data');
  const workDir = join(root, 'disp_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const srv = await startServer({ port: 0, dataDir, token: 'disp_tok_456', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. /_sidecar/* endpoints enforce token auth + flag-injection guard + 501 outside AGY host
    const rNoTok = await fetch(`${srv.url}/_sidecar/send-message`, { method: 'POST', body: JSON.stringify({ conversationId: 'c1', message: 'hi' }) });
    assert.equal(rNoTok.status, 401, '/_sidecar/send-message must reject missing token');
    const rBadId = await fetch(`${srv.url}/_sidecar/send-message`, { method: 'POST', headers: hdr, body: JSON.stringify({ conversationId: '--evil', message: 'hi' }) });
    assert.equal(rBadId.status, 400, '/_sidecar/send-message must block flag-like conversationId');
    const rBadModel = await fetch(`${srv.url}/_sidecar/new-conversation`, { method: 'POST', headers: hdr, body: JSON.stringify({ model: '--evil', message: 'hi' }) });
    assert.equal(rBadModel.status, 400, '/_sidecar/new-conversation must reject flag-like model');
    const rNoHost = await fetch(`${srv.url}/_sidecar/new-conversation`, { method: 'POST', headers: hdr, body: JSON.stringify({ message: 'hi' }) });
    assert.equal(rNoHost.status, 501, 'Standalone mode must fail-closed with 501 on /_sidecar/new-conversation');

    // 2. proposal-cli.mjs live roundtrip (BOM UTF-8 JSON -> queue -> submit -> live accept) + dataDir & \\?\ escape blocked
    const mdPath = join(workDir, 'cli_ch.md');
    writeFileSync(mdPath, '# CLI 测试\n\n原始待改段落文本。\n', 'utf8');
    const tRes = await (await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, rawText: '原始待改段落文本。', status: 'todo', note: '用CLI提交提案' }),
    })).json();
    const cliScript = join(REPO, 'core', 'lib', 'proposal-cli.mjs');
    const runCliAsync = (args) => new Promise((resP) => {
      const p = spawn(process.execPath, [cliScript, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = ''; let stderr = '';
      p.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      p.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      p.on('close', (status) => resP({ status, stdout, stderr }));
    });
    const qOut = await runCliAsync(['queue', mdPath, '--data-dir', dataDir]);
    assert.equal(qOut.status, 0, qOut.stderr);
    assert.equal(JSON.parse(qOut.stdout).blocks.length, 1);

    const payloadFile = join(workDir, 'sub.json');
    writeFileSync(payloadFile, '\uFEFF' + JSON.stringify({
      mdPath, targetKind: 'block', anchor: tRes.tag.anchor,
      baseText: '原始待改段落文本。', proposedText: '通过零依赖 proposal-cli 提交并采纳的段落。',
      rationale: 'CLI 直连测试', workerLabel: 'Subagent-CLI', ticketId: 'B1',
    }), 'utf8');
    const sOut = await runCliAsync(['submit', '--json-file', payloadFile, '--data-dir', dataDir]);
    assert.equal(sOut.status, 0, sOut.stderr);
    const subJson = JSON.parse(sOut.stdout);
    assert.equal(subJson.ok && subJson.syncedLive, true, sOut.stdout);

    const accRes = await (await fetch(`${srv.url}/api/proposals/accept`, { method: 'POST', headers: hdr, body: JSON.stringify({ id: subJson.proposal.id }) })).json();
    assert.equal(accRes.ok, true);
    assert.ok(readFileSync(mdPath, 'utf8').includes('通过零依赖 proposal-cli 提交并采纳的段落。'));

    const evilPayload = join(workDir, 'evil.json');
    writeFileSync(evilPayload, JSON.stringify({ mdPath: join(dataDir, 'state.json'), targetKind: 'block', baseText: 'a', proposedText: 'b' }), 'utf8');
    const eOut = await runCliAsync(['submit', '--json-file', evilPayload, '--data-dir', dataDir]);
    assert.notEqual(eOut.status, 0, 'proposal-cli must reject dataDir targets');
    const extPrefixPayload = join(workDir, 'evil_ext.json');
    writeFileSync(extPrefixPayload, JSON.stringify({ mdPath: `\\\\?\\${join(dataDir, 'README.md')}`, targetKind: 'block', baseText: 'a', proposedText: 'b' }), 'utf8');
    const eExt = await runCliAsync(['submit', '--json-file', extPrefixPayload, '--data-dir', dataDir]);
    assert.notEqual(eExt.status, 0, 'proposal-cli must reject \\\\?\\ extended path bypass');

    // 3. .docx paragraph with inline <m:oMath> + <sup> + <b> + literal 10~20 / 40*40 / 10^3 lossless round-trip (no bold bleed!)
    if (py.ok) {
      const richDocx = join(workDir, 'rich_inline.docx');
      const mkPy = [
        'import sys, zipfile',
        'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
        'ct="""<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""',
        'rels="""<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
        'doc=f"""<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>核心结论：</w:t></w:r><w:r><w:t>尺寸 10~20 mm 与 30~40 mm，网格 40*40*84，范围 10^3 至 10^6，当 </w:t></w:r><m:oMath><m:sSub><m:e><m:r><m:t>ε</m:t></m:r></m:e><m:sub><m:r><m:t>r</m:t></m:r></m:sub></m:sSub></m:oMath><w:r><w:t> 时满足线性关系</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>[1-3]</w:t></w:r><w:r><w:t>。</w:t></w:r></w:p></w:body></w:document>"""',
        'with zipfile.ZipFile(sys.argv[1], "w") as z: z.writestr("[Content_Types].xml", ct); z.writestr("_rels/.rels", rels); z.writestr("word/document.xml", doc)',
      ].join('\n');
      assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, richDocx], { encoding: 'utf8', windowsHide: true }).status, 0);
      const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(richDocx)}`, { headers: hdr })).json();
      const blk = rOpen.docx.blocks[0];
      assert.equal(blk.editable, true, `Inline math + superscript paragraph must be editable: ${JSON.stringify(blk)}`);
      assert.ok(blk.raw.includes('⟦公式1⟧') && blk.raw.includes('<sup>[1-3]</sup>') && blk.raw.includes('<b>核心结论：</b>'), blk.raw);
      assert.ok(blk.raw.includes('10~20 mm 与 30~40 mm') && blk.raw.includes('40*40*84') && blk.raw.includes('10^3 至 10^6'), blk.raw);

      const editedText = blk.raw.replace('满足线性关系', '满足精确正演线性关系');
      const rPatch = await (await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: richDocx, baseHash: rOpen.contentHash, op: 'update', bodyIndex: blk.bodyIndex, text: editedText, role: 'paragraph', presetId: 'cn-thesis-20pt', enforceSpec: true }),
      })).json();
      assert.equal(rPatch.ok, true, JSON.stringify(rPatch));
      const chkXml = spawnSync(py.command, [...py.prefixArgs, '-c',
        'import sys, zipfile; from lxml import etree; W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; raw=zipfile.ZipFile(sys.argv[1]).read("word/document.xml"); s=raw.decode("utf-8"); assert "<m:oMath>" in s and "<m:sSub>" in s and "满足精确正演线性关系" in s and "10~20 mm 与 30~40 mm，网格 40*40*84，范围 10^3 至 10^6" in s; r=etree.fromstring(raw); runs=[( "".join(x.text or "" for x in run.findall(f"{W}t")), run.find(f"{W}rPr/{W}b") is not None, (run.find(f"{W}rPr/{W}vertAlign").get(f"{W}val") if run.find(f"{W}rPr/{W}vertAlign") is not None else "") ) for run in r.findall(f".//{W}p/{W}r")]; assert any(t=="核心结论：" and b for t,b,v in runs), runs; assert any("满足精确正演线性关系" in t and not b for t,b,v in runs), runs; assert any(t=="[1-3]" and v=="superscript" for t,b,v in runs), runs; assert all(list(run).index(run.find(f"{W}rPr"))==0 for run in r.findall(f".//{W}r") if run.find(f"{W}rPr") is not None)',
        richDocx,
      ], { encoding: 'utf8', windowsHide: true });
      assert.equal(chkXml.status, 0, chkXml.stderr || chkXml.stdout);
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [12] .docx inline-math/bold/superscript lossless edit + proposal-cli live roundtrip + /_sidecar auth');
}

async function testDocxSoftUnlockAndOnboardingAssets(root) {
  const py = detectPython();
  const dataDir = join(root, 'b_data');
  const workDir = join(root, 'b_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const srv = await startServer({ port: 0, dataDir, token: 'b_tok_789', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Onboarding & Outline standalone assets served cleanly & topbar has ? tutorial + no wide reviewDrawer
    const [rJs, rCss, rOlJs, rOlCss, rFcJs, rHtml] = await Promise.all([
      fetch(`${srv.url}/onboarding.js`),
      fetch(`${srv.url}/onboarding.css`),
      fetch(`${srv.url}/outline-rail.js`),
      fetch(`${srv.url}/outline-rail.css`),
      fetch(`${srv.url}/format-checker.js`),
      fetch(`${srv.url}/`),
    ]);
    assert.equal(rJs.status, 200);
    assert.equal(rCss.status, 200);
    assert.equal(rOlJs.status, 200);
    assert.equal(rOlCss.status, 200);
    assert.equal(rFcJs.status, 200);
    const html = await rHtml.text();
    assert.ok(html.includes('id="btnTutorial"') && html.includes('id="reviewStepper"') && html.includes('id="paperWrap"') && html.includes('id="btnFormatCheck"') && html.includes('id="formatCheckModal"'), 'Missing Stage B/O UI hooks');
    assert.ok(!html.includes('id="reviewDrawer"'), 'Legacy blocking wide reviewDrawer must be removed');

    // 2. .docx soft-lock (<w:hyperlink>) vs hard-lock (<w:fldChar>) + forceUnlock does NOT bypass 409 conflict!
    if (py.ok) {
      const lockDocx = join(workDir, 'soft_hard_lock.docx');
      const mkPy = [
        'import sys, zipfile',
        'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
        'ct="""<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""',
        'rels="""<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
        'doc=f"""<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}"><w:body><w:p><w:r><w:t>参考链接：</w:t></w:r><w:hyperlink><w:r><w:t>PaperPane</w:t></w:r></w:hyperlink></w:p><w:p><w:r><w:t>当前页码：</w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:body></w:document>"""',
        'with zipfile.ZipFile(sys.argv[1], "w") as z: z.writestr("[Content_Types].xml", ct); z.writestr("_rels/.rels", rels); z.writestr("word/document.xml", doc)',
      ].join('\n');
      assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, lockDocx], { encoding: 'utf8', windowsHide: true }).status, 0);

      const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(lockDocx)}`, { headers: hdr })).json();
      const bSoft = rOpen.docx.blocks[0];
      const bHard = rOpen.docx.blocks[1];
      assert.equal(bSoft.editable, false);
      assert.equal(bSoft.softLocked, true, JSON.stringify(bSoft));
      assert.equal(bSoft.hardLocked, false);
      assert.ok(bSoft.raw.includes('PaperPane'), bSoft.raw);
      assert.equal(bHard.hardLocked, true, JSON.stringify(bHard));

      // Without forceUnlock -> must reject
      const rNoForce = await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: lockDocx, baseHash: rOpen.contentHash, op: 'update', bodyIndex: bSoft.bodyIndex, text: '已改写', role: 'paragraph' }),
      });
      assert.notEqual(rNoForce.status, 200, 'Soft-locked block must reject without forceUnlock');

      // Stale baseHash WITH forceUnlock: true -> MUST still return 409 (forceUnlock must NOT bypass conflict guard!)
      const rStale = await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: lockDocx, baseHash: 'deadbeef0000', op: 'update', bodyIndex: bSoft.bodyIndex, text: '已改写', role: 'paragraph', forceUnlock: true }),
      });
      assert.equal(rStale.status, 409, 'forceUnlock must NOT bypass 409 optimistic-lock conflict guard');

      // Valid baseHash + forceUnlock: true -> succeeds cleanly!
      const rOk = await (await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: lockDocx, baseHash: rOpen.contentHash, op: 'update', bodyIndex: bSoft.bodyIndex, text: '已确认解锁改写链接段落。', role: 'paragraph', forceUnlock: true }),
      })).json();
      assert.equal(rOk.ok, true, JSON.stringify(rOk));
      assert.ok(rOk.content.includes('已确认解锁改写链接段落。'));

      // Hard-locked field paragraph WITH forceUnlock: true -> MUST still reject!
      const rHardFail = await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: lockDocx, baseHash: rOk.contentHash, op: 'update', bodyIndex: bHard.bodyIndex, text: '试图强改域代码', role: 'paragraph', forceUnlock: true }),
      });
      assert.notEqual(rHardFail.status, 200, 'Hard-locked field paragraph must reject even with forceUnlock: true');
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [13] Onboarding assets + .docx soft-unlock (with 409 guard preserved) + hard-lock enforcement');
}

async function testPartialRevertHistoryGovernanceAndMainChatProposal(root) {
  const py = detectPython();
  const dataDir = join(root, 'ep_data');
  const workDir = join(root, 'ep_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const srv = await startServer({ port: 0, dataDir, token: 'ep_tok_321', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Per-hunk partial revert on 2-paragraph .md (reverts ONLY hunk 0, keeps paragraph B, creates restore_backup, 409 on stale baseHash)
    const mdPath = join(workDir, 'partial_ch.md');
    writeFileSync(mdPath, '# 局部还原\n\n段落A原始文本。\n\n中间过渡段。\n\n段落B原始文本。\n', 'utf8');
    const r0 = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    const s0 = await (await fetch(`${srv.url}/api/history/snapshot`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, note: '基线版本' }),
    })).json();
    assert.equal(s0.ok, true);
    const editedMd = '# 局部还原\n\n段落A已改为新版。\n\n中间过渡段。\n\n段落B也已改为新版。\n';
    const rSave = await (await fetch(`${srv.url}/api/file/save`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, content: editedMd, baseHash: r0.contentHash }),
    })).json();
    assert.equal(rSave.ok, true);

    const dCur = await (await fetch(`${srv.url}/api/history/diff?path=${encodeURIComponent(mdPath)}&id=${encodeURIComponent(s0.entry.id)}&compare=current`, { headers: hdr })).json();
    assert.equal(dCur.ok && dCur.hunks.length, 2, JSON.stringify(dCur));
    assert.equal(dCur.hunks[0].revertible, true);

    const rStale = await fetch(`${srv.url}/api/history/revert-hunk`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, id: s0.entry.id, hunkIndex: 0, baseHash: 'deadbeef' }),
    });
    assert.equal(rStale.status, 409, 'revert-hunk must enforce 409 baseHash guard');

    const rRev = await (await fetch(`${srv.url}/api/history/revert-hunk`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, id: s0.entry.id, hunkIndex: 0, baseHash: rSave.contentHash }),
    })).json();
    assert.equal(rRev.ok, true, JSON.stringify(rRev));
    const afterMd = readFileSync(mdPath, 'utf8');
    assert.ok(afterMd.includes('段落A原始文本。') && afterMd.includes('段落B也已改为新版。'), afterMd);

    // 2. History governance: deduplicated usage, deleteSnapshots frees disk blobs, settings quota & pruneHistory
    const hList1 = await (await fetch(`${srv.url}/api/history?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.ok(hList1.ok && hList1.totalBytes > 0 && hList1.blobCount >= 2 && hList1.settings.maxEntries === 40, JSON.stringify(hList1));
    assert.ok(hList1.entries.some((e) => e.source === 'restore_backup'), 'revert-hunk must create restore_backup');

    const targetDel = hList1.entries[hList1.entries.length - 1];
    const rDel = await (await fetch(`${srv.url}/api/history/delete`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, id: targetDel.id }),
    })).json();
    assert.equal(rDel.ok && rDel.deletedIds.includes(targetDel.id) && rDel.count === hList1.count - 1, true, JSON.stringify(rDel));

    const rSet = await (await fetch(`${srv.url}/api/history/settings`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, maxEntries: 20, maxMB: 100, applyNow: true }),
    })).json();
    assert.equal(rSet.ok && rSet.settings.maxEntries === 20 && rSet.settings.maxMB === 100, true, JSON.stringify(rSet));

    const rPrune = await (await fetch(`${srv.url}/api/history/prune`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ path: mdPath, keepLatest: 2, keepPinned: false }),
    })).json();
    assert.equal(rPrune.ok && rPrune.count <= 2, true, JSON.stringify(rPrune));

    // 3. Main-chat untagged proposal (NO pre-existing block-tag!) -> pending_review -> accept cleanly
    const mcpMain = await runMcpRaw(dataDir, [
      JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'submit_revision_proposal',
          arguments: {
            file_path: mdPath, target_kind: 'block',
            base_text: '段落B也已改为新版。', proposed_text: '段落B经主对话段内提案润色完成。',
            rationale: '主对话直接挂段内修改说明，避免整篇刷新', worker_label: '主对话',
          },
        },
      }) + '\n',
    ]);
    assert.equal(mcpMain.code, 0, mcpMain.stderr);
    const pMain = JSON.parse(JSON.parse(mcpMain.stdout.trim()).result.content[0].text);
    assert.equal(pMain.ok && pMain.syncedLive && pMain.proposal.workerLabel === '主对话', true, JSON.stringify(pMain));
    assert.ok(readFileSync(mdPath, 'utf8').includes('段落B也已改为新版。'), 'Main-chat proposal must NOT overwrite file before accept');
    const accMain = await (await fetch(`${srv.url}/api/proposals/accept`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pMain.proposal.id }),
    })).json();
    assert.equal(accMain.ok, true);
    assert.ok(readFileSync(mdPath, 'utf8').includes('段落B经主对话段内提案润色完成。'));

    // 4. Per-paragraph partial revert on .docx (reverts ONLY para A, preserves para B + inline <m:oMath>, blocks hardLocked)
    if (py.ok) {
      const pDocx = join(workDir, 'partial_doc.docx');
      const mkPy = [
        'import sys, zipfile',
        'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
        'ct="""<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""',
        'rels="""<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
        'doc=f"""<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:t>甲段原稿含公式 </w:t></w:r><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p><w:p><w:r><w:t>乙段原稿。</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:body></w:document>"""',
        'with zipfile.ZipFile(sys.argv[1], "w") as z: z.writestr("[Content_Types].xml", ct); z.writestr("_rels/.rels", rels); z.writestr("word/document.xml", doc)',
      ].join('\n');
      assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, pDocx], { encoding: 'utf8', windowsHide: true }).status, 0);
      const d0 = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(pDocx)}`, { headers: hdr })).json();
      const snapD = await (await fetch(`${srv.url}/api/history/snapshot`, {
        method: 'POST', headers: hdr, body: JSON.stringify({ path: pDocx, note: 'Word 基线' }),
      })).json();
      const pA = await (await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: pDocx, baseHash: d0.contentHash, op: 'update', bodyIndex: 0, text: '甲段新版含公式 ⟦公式1⟧', role: 'paragraph' }),
      })).json();
      const pB = await (await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({ path: pDocx, baseHash: pA.contentHash, op: 'update', bodyIndex: 1, text: '乙段新版。', role: 'paragraph' }),
      })).json();
      assert.equal(pA.ok && pB.ok, true);

      const dDiff = await (await fetch(`${srv.url}/api/history/diff?path=${encodeURIComponent(pDocx)}&id=${encodeURIComponent(snapD.entry.id)}&compare=current`, { headers: hdr })).json();
      assert.equal(dDiff.ok && dDiff.docKind === 'docx' && dDiff.docxHunks.length === 2, true, JSON.stringify(dDiff));
      const rDocRev = await (await fetch(`${srv.url}/api/history/revert-hunk`, {
        method: 'POST', headers: hdr, body: JSON.stringify({ path: pDocx, id: snapD.entry.id, hunkIndex: 0, baseHash: pB.contentHash }),
      })).json();
      assert.equal(rDocRev.ok, true, JSON.stringify(rDocRev));
      assert.ok(rDocRev.content.includes('甲段原稿含公式') && rDocRev.content.includes('乙段新版。'), rDocRev.content);
      const chkOmml = spawnSync(py.command, [...py.prefixArgs, '-c',
        'import sys, zipfile; s=zipfile.ZipFile(sys.argv[1]).read("word/document.xml").decode("utf-8"); assert "<m:oMath>" in s and "甲段原稿含公式" in s and "乙段新版。" in s',
        pDocx,
      ], { encoding: 'utf8', windowsHide: true });
      assert.equal(chkOmml.status, 0, chkOmml.stderr);
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [14] Per-hunk partial revert (.md + .docx OMML) + history delete/prune/quota + main-chat untagged proposal');
}

async function testAgentModelDiscoveryCustomAndDispatch(root) {
  const dataDir = join(root, 'am_data');
  mkdirSync(dataDir, { recursive: true });
  const srv = await startServer({ port: 0, dataDir, token: 'am_tok_654', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Auth enforced + GET /api/agent/models returns tiers & default inherit
    const rNoTok = await fetch(`${srv.url}/api/agent/models`);
    assert.equal(rNoTok.status, 401, '/api/agent/models must require token');
    const rList = await (await fetch(`${srv.url}/api/agent/models?refresh=1`, { headers: hdr })).json();
    assert.equal(rList.ok, true, JSON.stringify(rList));
    assert.equal(rList.selectedModel, 'inherit');
    assert.ok(['inherit', 'flash_lite', 'flash', 'pro'].every((id) => rList.models.some((m) => m.id === id)), JSON.stringify(rList.models));

    // 2. Select built-in tier + add/remove custom model + reject flag-like/invalid model IDs
    const rSel = await (await fetch(`${srv.url}/api/agent/models/select`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ modelId: 'pro' }),
    })).json();
    assert.equal(rSel.ok && rSel.selectedModel === 'pro', true, JSON.stringify(rSel));

    const rBad = await fetch(`${srv.url}/api/agent/models/custom`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ action: 'add', modelId: '--evil-flag' }),
    });
    assert.equal(rBad.status, 400, 'Flag-like custom modelId must be rejected');

    const rAdd = await (await fetch(`${srv.url}/api/agent/models/custom`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ action: 'add', modelId: 'gemini-4-neon', label: 'Neon Custom', select: true }),
    })).json();
    assert.equal(rAdd.ok && rAdd.selectedModel === 'gemini-4-neon' && rAdd.models.some((m) => m.id === 'gemini-4-neon' && m.removable), true, JSON.stringify(rAdd));

    const rBoot = await (await fetch(`${srv.url}/api/bootstrap`, { headers: hdr })).json();
    assert.equal(rBoot.agentDispatch.selectedModel, 'gemini-4-neon', 'bootstrap must reflect persisted selectedModel');

    const rRm = await (await fetch(`${srv.url}/api/agent/models/custom`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ action: 'remove', modelId: 'gemini-4-neon' }),
    })).json();
    assert.equal(rRm.ok && rRm.selectedModel === 'inherit' && !rRm.models.some((m) => m.id === 'gemini-4-neon'), true, JSON.stringify(rRm));

    // 3. /_sidecar/new-conversation validates model & title cleanly (400 on bad, 501 outside AGY)
    const rBadModel = await fetch(`${srv.url}/_sidecar/new-conversation`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ model: '-x', message: 'hi' }),
    });
    assert.equal(rBadModel.status, 400);
    const rValidTitle = await fetch(`${srv.url}/_sidecar/new-conversation`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ model: 'pro', title: 'PaperPane Task', message: 'hi' }),
    });
    assert.equal(rValidTitle.status, 501);
  } finally {
    await srv.close();
  }
  console.log('PASS [15] Dynamic agent model discovery + custom model persistence + /_sidecar model/title validation');
}

async function testProgressBookmarkAndDocxOmmlCopyPaste(root) {
  const py = detectPython();
  const dataDir = join(root, 'bm_data');
  const workDir = join(root, 'bm_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mdPath = join(workDir, 'bm_ch.md');
  writeFileSync(mdPath, '# 进度书签章\n\n第一段测试。\n\n## 1.2 实验分析\n\n第二段停顿点。\n', 'utf8');

  const srv = await startServer({ port: 0, dataDir, token: 'bm_tok_777', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    // 1. Progress bookmark: null -> set -> move forward (single per doc) -> clear + tagsStamp sync
    const stBeforeBm = await (await fetch(`${srv.url}/api/file/stat?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    const b0 = await (await fetch(`${srv.url}/api/bookmark?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(b0.ok && b0.bookmark === null, true, JSON.stringify(b0));
    const b1 = await (await fetch(`${srv.url}/api/bookmark`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, anchor: 'a1', heading: '进度书签章', snippet: '第一段测试。', note: '明天继续' }),
    })).json();
    assert.equal(b1.ok && b1.bookmark.note === '明天继续', true, JSON.stringify(b1));
    assert.ok(typeof b1.tagsStamp === 'string' && b1.tagsStamp.length > 0, `POST /api/bookmark missing tagsStamp: ${JSON.stringify(b1)}`);
    const stAfterBm1 = await (await fetch(`${srv.url}/api/file/stat?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.notEqual(stAfterBm1.tagsStamp, stBeforeBm.tagsStamp, 'GET /api/file/stat tagsStamp did not change after setting bookmark');
    const b2 = await (await fetch(`${srv.url}/api/bookmark`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, anchor: 'a2', heading: '1.2 实验分析', snippet: '第二段停顿点。', note: '补图1-2' }),
    })).json();
    assert.equal(b2.ok && b2.bookmark.anchor === 'a2' && b2.bookmark.heading === '1.2 实验分析', true, JSON.stringify(b2));
    assert.ok(typeof b2.tagsStamp === 'string' && b2.tagsStamp.length > 0, JSON.stringify(b2));
    const bGet = await (await fetch(`${srv.url}/api/bookmark?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(bGet.bookmark.anchor, 'a2');
    const bClr = await (await fetch(`${srv.url}/api/bookmark`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ mdPath, clear: true }),
    })).json();
    assert.equal(bClr.ok && bClr.bookmark === null, true);
    assert.ok(typeof bClr.tagsStamp === 'string' && bClr.tagsStamp.length > 0, JSON.stringify(bClr));
    const stAfterClr = await (await fetch(`${srv.url}/api/file/stat?path=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.notEqual(stAfterClr.tagsStamp, stAfterBm1.tagsStamp, 'GET /api/file/stat tagsStamp did not change after clearing bookmark');

    // 2. .docx OMML-to-LaTeX export + cross-paragraph extraOmmls lossless paste + XXE/invalid-tag rejection
    if (py.ok) {
      const ommlDocx = join(workDir, 'omml_copy.docx');
      const mkPy = [
        'import sys, zipfile',
        'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
        'ct="""<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""',
        'rels="""<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
        'doc=f"""<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:t>原段含公式 </w:t></w:r><m:oMath><m:f><m:num><m:r><m:t>ε</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath><w:r><w:t>。</w:t></w:r></w:p><w:p><w:r><w:t>目标段落等待粘贴。</w:t></w:r></w:p></w:body></w:document>"""',
        'with zipfile.ZipFile(sys.argv[1], "w") as z: z.writestr("[Content_Types].xml", ct); z.writestr("_rels/.rels", rels); z.writestr("word/document.xml", doc)',
      ].join('\n');
      assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, ommlDocx], { encoding: 'utf8', windowsHide: true }).status, 0);

      const d0 = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(ommlDocx)}`, { headers: hdr })).json();
      const im0 = d0.docx.blocks[0].inlineMaths[0];
      assert.ok(im0 && im0.latex && im0.latex.includes('\\frac') && im0.ommlXml && im0.ommlXml.includes('oMath'), JSON.stringify(im0));

      const pPaste = await (await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({
          path: ommlDocx, baseHash: d0.contentHash, op: 'update', bodyIndex: 1,
          text: '目标段落已粘贴 ⟦粘贴公式1⟧ 完成。', role: 'paragraph',
          extraOmmls: { '⟦粘贴公式1⟧': im0.ommlXml },
        }),
      })).json();
      assert.equal(pPaste.ok, true, JSON.stringify(pPaste));
      assert.ok(pPaste.docx.blocks[1].inlineMaths.length === 1 && pPaste.docx.blocks[1].inlineMaths[0].latex.includes('\\frac'), JSON.stringify(pPaste.docx.blocks[1]));

      // Reject XXE / non-oMath payload cleanly
      const pEvil = await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({
          path: ommlDocx, baseHash: pPaste.contentHash, op: 'update', bodyIndex: 1,
          text: '试图注入 ⟦粘贴公式1⟧', role: 'paragraph',
          extraOmmls: { '⟦粘贴公式1⟧': '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' },
        }),
      });
      assert.equal(pEvil.status, 400, 'Non-oMath / XXE extraOmmls must return 400');

      // Reject nested OOXML subtree injection vectors (fldSimple, fldChar/instrText, hyperlink, XML comment) -> all 400
      const M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
      const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
      const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
      const subtreeInjections = [
        ['fldSimple', `<m:oMath xmlns:m="${M_NS}" xmlns:w="${W_NS}"><w:fldSimple w:instr="INCLUDEPICTURE http://evil.test/x"/></m:oMath>`],
        ['fldChar+instrText', `<m:oMath xmlns:m="${M_NS}" xmlns:w="${W_NS}"><w:r><w:fldChar w:fldCharType="begin"/><w:instrText>DDEAUTO cmd</w:instrText></w:r></m:oMath>`],
        ['hyperlink', `<m:oMath xmlns:m="${M_NS}" xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:hyperlink r:id="rId1"><w:r><w:t>x</w:t></w:r></w:hyperlink></m:oMath>`],
        ['xml-comment', `<m:oMath xmlns:m="${M_NS}"><!-- comment --><m:r><m:t>x</m:t></m:r></m:oMath>`],
      ];
      for (const [label, payloadXml] of subtreeInjections) {
        const rInj = await fetch(`${srv.url}/api/docx/patch`, {
          method: 'POST', headers: hdr,
          body: JSON.stringify({
            path: ommlDocx, baseHash: pPaste.contentHash, op: 'update', bodyIndex: 1,
            text: '试图子树注入 ⟦粘贴公式1⟧', role: 'paragraph',
            extraOmmls: { '⟦粘贴公式1⟧': payloadXml },
          }),
        });
        assert.equal(rInj.status, 400, `Subtree OOXML injection (${label}) must return 400, got ${rInj.status}`);
      }

      // Reject > 32 extraOmmls entries with 400 (no silent truncation)
      const tooManyOmmls = {};
      for (let i = 1; i <= 33; i++) tooManyOmmls[`⟦粘贴公式${i}⟧`] = im0.ommlXml;
      const rTooMany = await fetch(`${srv.url}/api/docx/patch`, {
        method: 'POST', headers: hdr,
        body: JSON.stringify({
          path: ommlDocx, baseHash: pPaste.contentHash, op: 'update', bodyIndex: 1,
          text: '超限粘贴 ⟦粘贴公式1⟧', role: 'paragraph',
          extraOmmls: tooManyOmmls,
        }),
      });
      assert.equal(rTooMany.status, 400, `>32 extraOmmls must return 400, got ${rTooMany.status}`);
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [16] Progress bookmark API (tagsStamp) + .docx OMML-to-LaTeX & extraOmmls subtree-injection / limit guards');
}

async function testProposalSupersedeDismissAndClearStale(root) {
  const py = detectPython();
  const dataDir = join(root, 'stale_data');
  const workDir = join(root, 'stale_work');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mdPath = join(workDir, 'stale_ch.md');
  const figKeep = join(workDir, 'fig_keep.png');
  const figDrop = join(workDir, 'fig_drop.png');
  const candImg = join(workDir, 'cand_img.png');
  writeFileSync(figKeep, PNG_1X1);
  writeFileSync(figDrop, PNG_1X1);
  writeFileSync(candImg, Buffer.concat([PNG_1X1, Buffer.from('STAGED_IMG')]));
  writeFileSync(mdPath, '# 清理测试\n\n段落一待撤销无备注。\n\n段落二带手写备注。\n\n段落A将被外部重写。\n\n段落B保持原文不变。\n\n![保留图](fig_keep.png)\n\n![待删图](fig_drop.png)\n', 'utf8');

  const srv = await startServer({ port: 0, dataDir, token: 'stale_tok_17', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  const callMcp = async (name, argsObj) => {
    const out = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: argsObj } }) + '\n',
    ]);
    assert.equal(out.code, 0, out.stderr);
    const rpc = JSON.parse(out.stdout.trim().split(/\r?\n/)[0]);
    assert.equal(rpc.result.isError, false, JSON.stringify(rpc));
    return JSON.parse(rpc.result.content[0].text);
  };
  try {
    // 1. Verify 17 MCP tools + dismiss_proposal & clear_stale_proposals + get_active_context + .docx ⟦公式k⟧ guard
    const listOut = await runMcpRaw(dataDir, [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n']);
    const tools = JSON.parse(listOut.stdout.trim()).result.tools;
    assert.equal(tools.length, 17, `Expected 17 MCP tools, got ${tools.length}`);
    assert.ok(tools.some((t) => t.name === 'dismiss_proposal') && tools.some((t) => t.name === 'clear_stale_proposals'));
    const subTool = tools.find((t) => t.name === 'submit_revision_proposal');
    assert.ok(subTool.description.includes('⟦公式k⟧') && subTool.description.includes('主对话'), subTool.description);

    // 2. MCP dismiss_proposal: live sync + clear empty-note review tag + restore noted review tag to todo + unlink staged image
    const p1 = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'block', base_text: '段落一待撤销无备注。',
      proposed_text: '段落一新版。', rationale: '测试撤销', worker_label: '主对话',
    });
    const t2Pre = await (await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, rawText: '段落二带手写备注。', status: 'todo', note: '保留我的手写批注' }),
    })).json();
    const p2 = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'block', anchor: t2Pre.tag.anchor,
      base_text: '段落二带手写备注。', proposed_text: '段落二新版。', rationale: '测试回退todo', worker_label: '主对话',
    });
    const pFigDis = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'figure', rel_src: 'fig_keep.png',
      proposed_image_path: candImg, rationale: '测试插图撤销', worker_label: '主对话',
    });
    const stagedFile1 = join(srv.bridge.paths.stagedAssetsDir, pFigDis.proposal.stagedImageName);
    assert.ok(existsSync(stagedFile1), 'Staged figure must exist before dismiss');

    const d1 = await callMcp('dismiss_proposal', { proposal_id: p1.proposal.id });
    const d2 = await callMcp('dismiss_proposal', { proposal_id: p2.proposal.id });
    const dFig = await callMcp('dismiss_proposal', { proposal_id: pFigDis.proposal.id });
    assert.equal(d1.syncedLive && d1.proposal.status === 'dismissed', true, JSON.stringify(d1));
    assert.equal(d2.syncedLive && d2.proposal.status === 'dismissed', true, JSON.stringify(d2));
    assert.equal(dFig.syncedLive && dFig.proposal.stagedImageName === '', true, JSON.stringify(dFig));
    assert.ok(!existsSync(stagedFile1), 'Dismissed figure staged image must be deleted from disk');

    const blksAfterDis = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(blksAfterDis.byAnchor[p1.proposal.anchor], undefined, 'Empty-note review tag must clear to none on dismiss');
    assert.equal(blksAfterDis.byAnchor[t2Pre.tag.anchor]?.status, 'todo', 'Noted review tag must revert to todo on dismiss');
    assert.equal(blksAfterDis.byAnchor[t2Pre.tag.anchor]?.note, '保留我的手写批注');

    // 3. External .md rewrite -> clear_stale_proposals precision cleanup + clear_all_pending & clear_orphan_tags
    const pA = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'block', base_text: '段落A将被外部重写。',
      proposed_text: '段落A提案改法。', rationale: '将失效', worker_label: '主对话',
    });
    const pB = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'block', base_text: '段落B保持原文不变。',
      proposed_text: '段落B提案改法。', rationale: '应保留', worker_label: '主对话',
    });
    const pDropFig = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'figure', rel_src: 'fig_drop.png',
      proposed_image_path: candImg, rationale: '待删图提案', worker_label: '主对话',
    });
    const stagedDrop = join(srv.bridge.paths.stagedAssetsDir, pDropFig.proposal.stagedImageName);
    const orphanTodo = await (await fetch(`${srv.url}/api/block-tags`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ mdPath, rawText: '已消失的孤儿todo段落。', status: 'todo', note: '孤儿待办' }),
    })).json();

    writeFileSync(mdPath, '# 清理测试\n\n段落一待撤销无备注。\n\n段落二带手写备注。\n\n段落A已由外部彻底改写完成。\n\n段落B保持原文不变。\n\n![保留图](fig_keep.png)\n', 'utf8');
    const c1 = await callMcp('clear_stale_proposals', { file_path: mdPath });
    assert.equal(c1.ok && c1.syncedLive, true, JSON.stringify(c1));
    assert.equal(c1.clearedCount, 2, `Expected 2 stale proposals cleared (pA + fig_drop), got ${JSON.stringify(c1)}`);
    assert.equal(c1.remainingPending, 1, 'Valid proposal pB must remain pending');
    assert.ok(!existsSync(stagedDrop), 'Stale figure staged image must be removed');
    const blksAfterC1 = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(blksAfterC1.byAnchor[pA.proposal.anchor], undefined, 'Stale review tag for pA must be cleared');
    assert.equal(blksAfterC1.byAnchor[pB.proposal.anchor]?.status, 'review', 'Live proposal pB review tag must stay');
    assert.equal(blksAfterC1.byAnchor[orphanTodo.tag.anchor]?.status, 'todo', 'Orphan todo tag must remain when clear_orphan_tags=false');

    const c2 = await callMcp('clear_stale_proposals', { file_path: mdPath, clear_all_pending: true, clear_orphan_tags: true });
    assert.equal(c2.ok && c2.clearedCount === 1 && c2.remainingPending === 0, true, JSON.stringify(c2));
    const blksAfterC2 = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(mdPath)}`, { headers: hdr })).json();
    assert.equal(blksAfterC2.byAnchor[pB.proposal.anchor], undefined, 'clear_all_pending must clear pB empty-note review tag');
    assert.equal(blksAfterC2.byAnchor[orphanTodo.tag.anchor], undefined, 'clear_orphan_tags=true must clear orphan todo tag');
    // 4. .docx superseded old-anchor orphan review cleanup + external .docx edit clear_stale_proposals + proposal-cli
    if (py.ok) {
      const docxPath = join(workDir, 'stale_doc.docx');
      const writeDocx = (p0Text, p1Text) => {
        const mkPy = [
          'import sys, zipfile',
          'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
          'ct="""<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"""',
          'rels="""<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"""',
          'p0, p1 = sys.argv[2], sys.argv[3]',
          'doc=f"""<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:t>{p0}</w:t></w:r><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p><w:p><w:r><w:t>{p1}</w:t></w:r></w:p></w:body></w:document>"""',
          'with zipfile.ZipFile(sys.argv[1], "w") as z: z.writestr("[Content_Types].xml", ct); z.writestr("_rels/.rels", rels); z.writestr("word/document.xml", doc)',
        ].join('\n');
        const r = spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, docxPath, p0Text, p1Text], { encoding: 'utf8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      };
      writeDocx('甲段原稿含公式 ', '乙段原稿保持不变。');
      const dRead = await callMcp('read_docx_blocks', { file_path: docxPath });
      const b0 = dRead.blocks[0];
      const b1 = dRead.blocks[1];

      // Submit proposal on body_index=0 with legacy anchor, then supersede on same body_index with real anchor -> old empty-note review tag auto-cleared!
      const pOld = await callMcp('submit_revision_proposal', {
        file_path: docxPath, target_kind: 'block', anchor: 'old_anchor_dead01', body_index: b0.bodyIndex,
        base_text: b0.raw, proposed_text: '旧改法 ⟦公式1⟧', rationale: '初版', worker_label: '主对话',
      });
      const pNew = await callMcp('submit_revision_proposal', {
        file_path: docxPath, target_kind: 'block', body_index: b0.bodyIndex,
        base_text: b0.raw, proposed_text: '新改法 ⟦公式1⟧', rationale: '新版替代', worker_label: '主对话',
      });
      assert.equal(pNew.superseded.length, 1, JSON.stringify(pNew));
      assert.equal(pNew.superseded[0].id, pOld.proposal.id);
      const docxBlksAfterSup = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
      assert.equal(docxBlksAfterSup.byAnchor['old_anchor_dead01'], undefined, 'Superseded old-anchor empty-note review tag must be auto-cleared');
      assert.equal(docxBlksAfterSup.byAnchor[pNew.proposal.anchor]?.status, 'review');

      const pDocB1 = await callMcp('submit_revision_proposal', {
        file_path: docxPath, target_kind: 'block', body_index: b1.bodyIndex,
        base_text: b1.raw, proposed_text: '乙段润色版。', rationale: '润色乙段', worker_label: '主对话',
      });

      // Externally rewrite bodyIndex=0 while keeping bodyIndex=1 intact -> clear_stale_proposals clears ONLY b0!
      writeDocx('甲段已被外部重新编译改写 ', '乙段原稿保持不变。');
      const dc1 = await callMcp('clear_stale_proposals', { file_path: docxPath });
      assert.equal(dc1.ok && dc1.syncedLive && dc1.clearedCount === 1 && dc1.remainingPending === 1, true, JSON.stringify(dc1));
      const docxBlksAfterDc1 = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
      assert.equal(docxBlksAfterDc1.byAnchor[pNew.proposal.anchor], undefined, 'Stale .docx b0 review tag must be cleared');
      assert.equal(docxBlksAfterDc1.byAnchor[pDocB1.proposal.anchor]?.status, 'review', 'Valid .docx b1 review tag must stay');

      // CLI dismiss & clear-stale roundtrip
      const cliScript = join(REPO, 'core', 'lib', 'proposal-cli.mjs');
      const runCliAsync = (args) => new Promise((resP) => {
        const p = spawn(process.execPath, [cliScript, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let stdout = ''; let stderr = '';
        p.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
        p.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
        p.on('close', (status) => resP({ status, stdout, stderr }));
      });
      const cliDis = await runCliAsync(['dismiss', '--id', pDocB1.proposal.id, '--data-dir', dataDir]);
      assert.equal(cliDis.status, 0, cliDis.stderr);
      const cliDisJson = JSON.parse(cliDis.stdout);
      assert.equal(cliDisJson.ok && cliDisJson.syncedLive && cliDisJson.proposal.status === 'dismissed', true, cliDis.stdout);

      const cliClr = await runCliAsync(['clear-stale', '--file', docxPath, '--all', '--orphan-tags', '--data-dir', dataDir]);
      assert.equal(cliClr.status, 0, cliClr.stderr);
      const cliClrJson = JSON.parse(cliClr.stdout);
      assert.equal(cliClrJson.ok && cliClrJson.syncedLive && cliClrJson.remainingPending === 0, true, cliClr.stdout);

      // I2 regression: body_index-only .docx proposal (anchor=docx_b1) + clear_orphan_tags=true must NOT wipe its review tag
      const pIdxOnly = await callMcp('submit_revision_proposal', {
        file_path: docxPath, target_kind: 'block', body_index: b1.bodyIndex,
        proposed_text: '仅按索引提交的乙段修改。', rationale: 'I2索引保护', worker_label: '主对话',
      });
      assert.equal(pIdxOnly.proposal.anchor, `docx_b${b1.bodyIndex}`);
      const dcI2 = await callMcp('clear_stale_proposals', { file_path: docxPath, clear_orphan_tags: true });
      assert.equal(dcI2.clearedCount === 0 && dcI2.remainingPending === 1, true, JSON.stringify(dcI2));
      const docxBlksI2 = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
      assert.equal(docxBlksI2.byAnchor[`docx_b${b1.bodyIndex}`]?.status, 'review', 'I2: live docx_b<N> review tag must survive clear_orphan_tags=true');
    }

    // 5. Audit regressions: I1 (.tex fragment without TEX_SIGNAL_RE keywords), I3 (figure supersede spelling), I4 (search-dir figure)
    const texFrag = join(workDir, 'frag_only.tex');
    const texFragPara = 'Pure fragment paragraph without section or begin keywords.';
    writeFileSync(texFrag, `% leading latex comment\n${texFragPara}\n`, 'utf8');
    const pTexFrag = await callMcp('submit_revision_proposal', {
      file_path: texFrag, target_kind: 'block',
      base_text: texFragPara, proposed_text: 'Refined fragment paragraph.', rationale: 'I1检查', worker_label: '主对话',
    });
    const dcI1 = await callMcp('clear_stale_proposals', { file_path: texFrag, clear_orphan_tags: true });
    assert.equal(dcI1.clearedCount === 0 && dcI1.remainingPending === 1, true, `I1 failed: ${JSON.stringify(dcI1)}`);
    const fragBlks = await (await fetch(`${srv.url}/api/block-tags?file=${encodeURIComponent(texFrag)}`, { headers: hdr })).json();
    assert.equal(fragBlks.byAnchor[pTexFrag.proposal.anchor]?.status, 'review', 'I1: live .tex fragment review tag must survive');

    const imgDir = join(workDir, 'images');
    mkdirSync(imgDir, { recursive: true });
    writeFileSync(join(imgDir, 'fig1.png'), PNG_1X1);
    const candFigA = join(workDir, 'cand_a.png');
    const candFigB = join(workDir, 'cand_b.png');
    writeFileSync(candFigA, PNG_1X1);
    writeFileSync(candFigB, PNG_1X1);
    const texFig = join(workDir, 'fig_search.tex');
    writeFileSync(texFig, '\\section{Results}\n\\includegraphics{fig1}\n', 'utf8');
    await callMcp('submit_revision_proposal', {
      file_path: texFig, target_kind: 'figure', rel_src: 'fig1', proposed_image_path: candFigA, rationale: '初版图', worker_label: '主对话',
    });
    const pFigNew = await callMcp('submit_revision_proposal', {
      file_path: texFig, target_kind: 'figure', rel_src: 'images/fig1.png', proposed_image_path: candFigB, rationale: '新版图', worker_label: '主对话',
    });
    assert.equal(pFigNew.superseded.length, 1, 'I3: different relSrc spelling targeting same image must supersede old');
    const figsAfterSup = await (await fetch(`${srv.url}/api/figure-tags?file=${encodeURIComponent(texFig)}`, { headers: hdr })).json();
    assert.equal(figsAfterSup.items.some((x) => x.status === 'review'), true, 'I3: superseding with different relSrc must keep new review tag');
    const dcI4 = await callMcp('clear_stale_proposals', { file_path: texFig, clear_orphan_tags: true });
    assert.equal(dcI4.clearedCount === 0 && dcI4.remainingPending === 1, true, `I4 failed: ${JSON.stringify(dcI4)}`);
    const figsAfterI4 = await (await fetch(`${srv.url}/api/figure-tags?file=${encodeURIComponent(texFig)}`, { headers: hdr })).json();
    assert.equal(figsAfterI4.items.some((x) => x.status === 'review'), true, 'I4: search-dir figure review tag must survive clear_orphan_tags=true');

    // 6. Stage N: accept with overrideText (tweak-before-accept) + validation guards (.md & .docx)
    const badEmpty = await fetch(`${srv.url}/api/proposals/accept`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pFigNew.proposal.id, overrideText: 'bad on fig' }),
    });
    assert.equal(badEmpty.status, 400, 'overrideText on figure proposal must be rejected');

    const pTwkMd = await callMcp('submit_revision_proposal', {
      file_path: mdPath, target_kind: 'block', base_text: '段落B保持原文不变。',
      proposed_text: '段落B人工智能建议稿。', rationale: '待微调', worker_label: '主对话',
    });
    for (const badOv of ['', '   ', 'bad\0nul', 12345, null]) {
      const br = await fetch(`${srv.url}/api/proposals/accept`, {
        method: 'POST', headers: hdr, body: JSON.stringify({ id: pTwkMd.proposal.id, overrideText: badOv }),
      });
      assert.equal(br.status, 400, `Invalid overrideText ${JSON.stringify(badOv)} must return 400`);
    }
    const bigRes = await fetch(`${srv.url}/api/proposals/accept`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pTwkMd.proposal.id, overrideText: '字'.repeat(70000) }),
    });
    assert.equal(bigRes.status, 413, 'Oversized UTF-8 overrideText (>200KB) must return 413');
    const okTwkMd = await (await fetch(`${srv.url}/api/proposals/accept`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pTwkMd.proposal.id, overrideText: '段落B作者微调定稿。\r\n' }),
    })).json();
    assert.equal(okTwkMd.ok && okTwkMd.proposal.tweaked === true && okTwkMd.proposal.acceptedText === '段落B作者微调定稿。\n', true, JSON.stringify(okTwkMd));
    assert.equal(readFileSync(mdPath, 'utf8').includes('段落B作者微调定稿。'), true, 'Disk .md must reflect tweaked text');

    const okTwkTex = await (await fetch(`${srv.url}/api/proposals/accept`, {
      method: 'POST', headers: hdr, body: JSON.stringify({ id: pTexFrag.proposal.id, overrideText: 'Author tweaked TeX fragment.' }),
    })).json();
    assert.equal(okTwkTex.ok && okTwkTex.proposal.tweaked === true, true, JSON.stringify(okTwkTex));
    assert.equal(readFileSync(texFrag, 'utf8').includes('Author tweaked TeX fragment.'), true, 'Disk .tex must reflect tweaked text');

    if (py.ok) {
      const docxPath = join(workDir, 'stale_doc.docx');
      const dBefore = await callMcp('read_docx_blocks', { file_path: docxPath });
      const b0Cur = dBefore.blocks[0];
      const pTwkDocx = await callMcp('submit_revision_proposal', {
        file_path: docxPath, target_kind: 'block', body_index: b0Cur.bodyIndex,
        base_text: b0Cur.raw, proposed_text: '甲段建议版 ⟦公式1⟧', rationale: '待微调Word', worker_label: '主对话',
      });
      const okTwkDocx = await (await fetch(`${srv.url}/api/proposals/accept`, {
        method: 'POST', headers: hdr, body: JSON.stringify({ id: pTwkDocx.proposal.id, overrideText: '甲段手动微调版 ⟦公式1⟧' }),
      })).json();
      assert.equal(okTwkDocx.ok && okTwkDocx.proposal.tweaked === true, true, JSON.stringify(okTwkDocx));
      const dAfter = await callMcp('read_docx_blocks', { file_path: docxPath });
      assert.equal(dAfter.blocks[0].raw.includes('甲段手动微调版 ⟦公式1⟧'), true, JSON.stringify(dAfter.blocks[0]));
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [17] Proposal supersede orphan cleanup + MCP dismiss_proposal + clear_stale_proposals (.md & .docx) + CLI');
}

async function testCodexMcpAppsAndPluginBundle(root) {
  const dataDir = join(root, 'codex_app_data');
  const workDir = join(root, 'codex_app_work');
  const stageDir = join(root, 'codex_mkt');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const mdPath = join(workDir, 'thesis_codex.md');
  writeFileSync(mdPath, '# Codex 原生测试\n\n这是用于验证 MCP Apps 原生接管的正文段落。\n', 'utf8');

  const srv = await startServer({ port: 0, mode: 'cli-app', dataDir, token: 'codex_tok_18', registerRuntime: true });
  try {
    // 1. core/server.mjs CSP (including cli-app mode) + Referrer-Policy
    const rCodexOk = await fetch(`${srv.url}/?host=codex-app&token=${encodeURIComponent(srv.token)}`);
    const cspOk = rCodexOk.headers.get('content-security-policy') || '';
    assert.equal(rCodexOk.status, 200);
    assert.equal(rCodexOk.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(!cspOk.includes('frame-ancestors'), `Authenticated codex-app must omit frame-ancestors, got: ${cspOk}`);

    const rCodexBad = await fetch(`${srv.url}/?host=codex-app&token=wrong_tok`);
    assert.ok((rCodexBad.headers.get('content-security-policy') || '').includes("frame-ancestors 'self'"), 'Bad token on cli-app must keep frame-ancestors');

    const rWys = await fetch(`${srv.url}/wysiwyg-block.js`);
    assert.equal(rWys.status, 200, 'wysiwyg-block.js must be served in Codex mode');

    const rStd = await fetch(`${srv.url}/?token=${encodeURIComponent(srv.token)}`);
    assert.ok((rStd.headers.get('content-security-policy') || '').includes("frame-ancestors 'self'"), 'cli-app without host=codex-app must keep frame-ancestors');

    // 2. MCP initialize capability negotiation + 20 tools + 3 UI resources + script syntax validation + token redaction
    const rpcOut = await runMcpRaw(dataDir, [
      JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2026-01-26', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } },
      }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list' }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://paper-pane/file-v5' } }) + '\n',
      JSON.stringify({
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: {
          name: 'paperpane_open_file',
          arguments: { file: { name: 'thesis_codex.md', resourceUri: 'codex://file/1' } },
          _meta: { 'openai/resource': { path: mdPath } },
        },
      }) + '\n',
      JSON.stringify({
        jsonrpc: '2.0', id: 6, method: 'tools/call',
        params: {
          name: 'paperpane_bootstrap_session',
          arguments: { surface: 'file', file_name: 'thesis_codex.md' },
          _meta: { 'openai/resource': { path: mdPath } },
        },
      }) + '\n',
      JSON.stringify({
        jsonrpc: '2.0', id: 7, method: 'tools/call',
        params: {
          name: 'paperpane_rpc_fetch',
          arguments: { method: 'GET', path: '/api/bootstrap?host=codex-app' },
        },
      }) + '\n',
      JSON.stringify({
        jsonrpc: '2.0', id: 8, method: 'tools/call',
        params: {
          name: 'paperpane_rpc_fetch',
          arguments: { method: 'GET', path: '//evil.example/steal' },
        },
      }) + '\n',
      JSON.stringify({
        jsonrpc: '2.0', id: 9, method: 'tools/call',
        params: {
          name: 'paperpane_rpc_fetch',
          arguments: { method: 'GET', path: '/index.html' },
        },
      }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'ui://paper-pane/file-v2' } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'ui://paper-pane/thread-v1' } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'ui://paper-pane/global-v3' } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'ui://paper-pane/file-v4' } }) + '\n',
      JSON.stringify({
        jsonrpc: '2.0', id: 14, method: 'tools/call',
        params: {
          name: 'paperpane_rpc_fetch',
          arguments: { method: 'POST', path: '/api/context', body: JSON.stringify({ filePath: mdPath, docKind: 'md', mode: 'paper', host: 'codex-app' }) },
        },
      }) + '\n',
    ], { MD_WORD_PREVIEW_PORT: String(srv.port) });
    assert.equal(rpcOut.code, 0, rpcOut.stderr);
    const msgs = rpcOut.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const initRes = msgs.find((m) => m.id === 1).result;
    assert.ok(initRes.capabilities.extensions && initRes.capabilities.extensions['io.modelcontextprotocol/ui'], 'Must advertise MCP UI extension');
    assert.equal(initRes.serverInfo.version, '2.4.4', 'MCP serverInfo.version must be 2.4.4');

    const { UI_SURFACES, resolveSurfaceByUri } = await import('../mcp/codex-app-shell.mjs');
    assert.deepEqual(UI_SURFACES, {
      file: 'ui://paper-pane/file-v5',
      thread: 'ui://paper-pane/thread-v5',
      global: 'ui://paper-pane/global-v5',
    });
    for (const s of ['file', 'thread', 'global']) {
      assert.equal(resolveSurfaceByUri(`ui://paper-pane/${s}-v5`), s);
      assert.equal(resolveSurfaceByUri(`ui://paper-pane/${s}-v4`), s);
      assert.equal(resolveSurfaceByUri(`ui://paper-pane/${s}-v3`), s);
      assert.equal(resolveSurfaceByUri(`ui://paper-pane/${s}-v2`), s);
      assert.equal(resolveSurfaceByUri(`ui://paper-pane/${s}-v1`), s);
    }
    assert.equal(resolveSurfaceByUri('ui://paper-pane/file-v99'), '');

    const tools = msgs.find((m) => m.id === 2).result.tools;
    assert.equal(tools.length, 22, `Expected 22 tools in MCP Apps mode, got ${tools.length}`);
    const openFileTool = tools.find((t) => t.name === 'paperpane_open_file');
    assert.deepEqual(openFileTool._meta['openai/ui'].entrypoints[0].extensions, ['.docx', '.md', '.tex']);
    assert.equal(openFileTool._meta.ui.resourceUri, 'ui://paper-pane/file-v5');
    const threadTool = tools.find((t) => t.name === 'paperpane_thread_editor');
    assert.ok(threadTool.inputSchema.properties.file_path, 'paperpane_thread_editor must declare optional file_path');
    const rpcTool = tools.find((t) => t.name === 'paperpane_rpc_fetch');
    assert.deepEqual(rpcTool._meta.ui.visibility, ['app']);
    const patchDocxTool = tools.find((t) => t.name === 'patch_docx_block');
    assert.equal(patchDocxTool?.inputSchema?.properties?.rows?.type, 'array', 'patch_docx_block must declare rows 2D array');

    const resources = msgs.find((m) => m.id === 3).result.resources;
    assert.equal(resources.length, 3, `Expected 3 UI resources, got ${resources.length}`);
    assert.deepEqual(resources.map((r) => r.uri), [
      'ui://paper-pane/file-v5',
      'ui://paper-pane/thread-v5',
      'ui://paper-pane/global-v5',
    ]);

    const readRes = msgs.find((m) => m.id === 4).result.contents[0];
    assert.equal(readRes.mimeType, 'text/html;profile=mcp-app');
    assert.ok(!/<iframe\b/i.test(readRes.text), 'Single-file Codex MCP App must not use nested iframe');
    assert.ok(!/<iframe\b[^>]*127\.0\.0\.1/i.test(readRes.text), 'Single-file Codex MCP App must not contain 127.0.0.1 loopback iframe');
    assert.ok(!/<script\s+src=/i.test(readRes.text), 'All scripts must be inlined in single-file MCP App');
    assert.ok(!/<script\b[^>]*\bsrc=["']https?:\/\//i.test(readRes.text), 'Single-file Codex MCP App must contain zero external http(s) <script> tags');
    assert.ok(!/<link\s+rel=["']stylesheet["']/i.test(readRes.text), 'All stylesheets must be inlined in single-file MCP App');
    assert.ok(!/<link\b[^>]*\bhref=["']https?:\/\//i.test(readRes.text), 'Single-file Codex MCP App must contain zero external http(s) <link> tags');
    for (const parityId of ['welcomeLead', 'btnWelcomePaste', 'btnNativeFilePick', 'nativeFilePickerInput', 'fileQuickRoots', 'btnIntegrity']) {
      assert.ok(readRes.text.includes(`id="${parityId}"`), `Single-file Codex MCP App HTML missing id="${parityId}"`);
    }
    for (const modName of ['cross-refs.js', 'paper-blocks.js', 'paper-editor-ui.js', 'host-context.js', 'session-state.js', 'agent-models-ui.js', 'integrity-panel.js', 'python-env-ui.js']) {
      assert.ok(readRes.text.includes(`data-inlined="/${modName}"`), `Single-file Codex MCP App HTML missing inlined /${modName}`);
    }
    assert.ok(readRes.text.includes('data-inlined="/integrity-panel.css"'), 'Codex MCP App HTML must inline /integrity-panel.css');
    const scriptBlocks = [...readRes.text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptBlocks.length >= 16, `Expected >=16 inlined scripts, got ${scriptBlocks.length}`);
    for (const sb of scriptBlocks) new Function(sb[1]);
    assert.ok(scriptBlocks[0][1].includes('paperpane_rpc_fetch') && scriptBlocks[0][1].includes('/[\\\\/]/'));
    assert.ok(scriptBlocks[0][1].includes('docKind') && scriptBlocks[0][1].includes('selectionBlock'), 'Codex preload updateModelContext must forward docKind & selectionBlock');
    assert.ok(scriptBlocks[0][1].includes("version: '2.4.4'"), 'Codex MCP App ui/initialize appInfo.version must be 2.4.4');
    assert.deepEqual(readRes._meta.ui.csp.frameDomains, [], 'Single-file MCP App needs no frameDomains');
    assert.deepEqual(readRes._meta.ui.csp.connectDomains, [], 'Single-file MCP App needs no connectDomains');

    const readV2 = msgs.find((m) => m.id === 10).result.contents[0];
    const readV1 = msgs.find((m) => m.id === 11).result.contents[0];
    const readV3 = msgs.find((m) => m.id === 12).result.contents[0];
    const readV4 = msgs.find((m) => m.id === 13).result.contents[0];
    const rpcCtxPost = msgs.find((m) => m.id === 14).result;
    assert.equal(readV2.uri, 'ui://paper-pane/file-v2');
    assert.equal(readV2.mimeType, 'text/html;profile=mcp-app');
    assert.equal(readV1.uri, 'ui://paper-pane/thread-v1');
    assert.equal(readV1.mimeType, 'text/html;profile=mcp-app');
    assert.equal(readV3.uri, 'ui://paper-pane/global-v3');
    assert.equal(readV3.mimeType, 'text/html;profile=mcp-app');
    assert.equal(readV4.uri, 'ui://paper-pane/file-v4');
    assert.equal(readV4.mimeType, 'text/html;profile=mcp-app');
    assert.equal(rpcCtxPost.isError, false, JSON.stringify(rpcCtxPost));
    assert.equal(rpcCtxPost.structuredContent.status, 200);

    const openCall = msgs.find((m) => m.id === 5).result;
    assert.equal(openCall.isError, false, JSON.stringify(openCall));
    assert.ok(!openCall.content[0].text.includes(srv.token), 'Model-visible entrypoint must never leak auth token');
    assert.equal(openCall.structuredContent.token, undefined, 'Model-visible structuredContent must not include token');

    const bootCall = msgs.find((m) => m.id === 6).result;
    assert.equal(bootCall.isError, false, JSON.stringify(bootCall));
    assert.ok(!bootCall.content[0].text.includes(srv.token), 'Bootstrap text content must never leak auth token');
    assert.equal(bootCall.structuredContent.token, undefined, 'Zero-iframe bootstrap must not expose auth token to browser');
    assert.equal(bootCall.structuredContent.transport, 'mcp-rpc');
    assert.equal(bootCall.structuredContent.hostPathResolved, true);
    assert.equal(resolve(bootCall.structuredContent.filePath), resolve(mdPath));

    const rpcBoot = msgs.find((m) => m.id === 7).result;
    assert.equal(rpcBoot.isError, false, JSON.stringify(rpcBoot));
    assert.equal(rpcBoot.structuredContent.status, 200);
    const bootJson = JSON.parse(rpcBoot.structuredContent.bodyText);
    assert.equal(bootJson.ok, true);
    assert.ok(Array.isArray(bootJson.presets) && bootJson.presets.length > 0);
    assert.equal(msgs.find((m) => m.id === 8).result.isError, true, 'Cross-origin //evil path must be rejected');
    assert.equal(msgs.find((m) => m.id === 9).result.isError, true, 'Non-API /index.html path must be rejected');

    // 2b. Codex RPC /api/integrity/config + /api/docx/patch + MCP read_docx_blocks & patch_docx_block rows support
    const intCfgOut = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'paperpane_rpc_fetch', arguments: { method: 'POST', path: '/api/integrity/config', body: JSON.stringify({ plagSensitivity: 'strict', includeTables: true }) } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'paperpane_rpc_fetch', arguments: { method: 'GET', path: '/api/integrity/config' } } }) + '\n',
    ], { MD_WORD_PREVIEW_MCP_APPS: '1', MD_WORD_PREVIEW_PORT: String(srv.port) });
    assert.equal(intCfgOut.code, 0, intCfgOut.stderr);
    const intMsgs = intCfgOut.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const intPost = intMsgs.find((m) => m.id === 1).result;
    const intGet = intMsgs.find((m) => m.id === 2).result;
    assert.equal(intPost.isError, false, JSON.stringify(intPost));
    assert.equal(intPost.structuredContent.status, 200);
    assert.equal(JSON.parse(intGet.structuredContent.bodyText).config.plagSensitivity, 'strict');

    const codexCaps = detectCapabilities();
    if (codexCaps.python && codexCaps.lxml) {
      const py = detectPython();
      const codexTblDocx = join(workDir, 'codex_tbl_rpc.docx');
      const mkTbl = [
        'import sys, zipfile',
        'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
        'om = "<m:oMath><m:sSub><m:e><m:r><m:t>λ</m:t></m:r></m:e><m:sub><m:r><m:t>0</m:t></m:r></m:sub></m:sSub></m:oMath>"',
        'doc = (f\'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>\'',
        ' f\'<w:tbl><w:tr><w:tc><w:p><w:r><w:t>符号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr>\'',
        ' f\'<w:tr><w:tc><w:p>{om}</w:p></w:tc><w:tc><w:p><w:r><w:t>0.5</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sectPr/></w:body></w:document>\')',
        'with zipfile.ZipFile(sys.argv[1], "w") as z:',
        ' z.writestr("[Content_Types].xml", \'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
        ' z.writestr("_rels/.rels", \'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
        ' z.writestr("word/document.xml", doc)',
      ].join('\n');
      assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkTbl, codexTblDocx], { encoding: 'utf8', windowsHide: true }).status, 0);

      const tblRpcOut = await runMcpRaw(dataDir, [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_docx_blocks', arguments: { file_path: codexTblDocx } } }) + '\n',
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'patch_docx_block', arguments: { file_path: codexTblDocx, body_index: 0, op: 'update', rows: [['符号', '数值'], ['⟦公式1⟧', '新值 $x^2$']] } } }) + '\n',
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'paperpane_rpc_fetch', arguments: { method: 'POST', path: '/api/docx/patch', body: JSON.stringify({ path: codexTblDocx, op: 'update', bodyIndex: 0, rows: [['符号', '数值'], ['⟦公式1⟧', 'RPC更新']] }) } } }) + '\n',
      ], { MD_WORD_PREVIEW_MCP_APPS: '1', MD_WORD_PREVIEW_PORT: String(srv.port) });
      assert.equal(tblRpcOut.code, 0, tblRpcOut.stderr);
      const tMsgs = tblRpcOut.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const readTbl = JSON.parse(tMsgs.find((m) => m.id === 1).result.content[0].text);
      assert.equal(readTbl.ok, true);
      assert.ok(typeof readTbl.plainText === 'string' && readTbl.plainText.includes('0.5'), JSON.stringify(readTbl));
      const cIm = readTbl.blocks[0].cellInlineMaths?.[1]?.[0]?.[0];
      assert.ok(cIm && cIm.token === '⟦公式1⟧' && !('mathml' in cIm), JSON.stringify(readTbl.blocks[0].cellInlineMaths));
      const patchRowsRes = JSON.parse(tMsgs.find((m) => m.id === 2).result.content[0].text);
      assert.equal(patchRowsRes.ok, true, JSON.stringify(patchRowsRes));
      const rpcPatchRes = tMsgs.find((m) => m.id === 3).result;
      assert.equal(rpcPatchRes.isError, false, JSON.stringify(rpcPatchRes));
      assert.equal(rpcPatchRes.structuredContent.status, 200);
      const rpcPatchBody = JSON.parse(rpcPatchRes.structuredContent.bodyText);
      assert.equal(rpcPatchBody.ok, true);
      assert.equal(rpcPatchBody.docx.blocks[0].rows[1][1], 'RPC更新');
      assert.equal(rpcPatchBody.docx.blocks[0].cellInlineMaths[1][0].length, 1);
    }

    // 3. TOML deduper unit check (preserves [[array]], multiline strings, strips quoted/commented legacy blocks)
    const { stripLegacyMcpTomlSections } = await import('../adapters/codex-plugin/sync-to-codex.mjs');
    const sampleToml = [
      'model = "gpt-5"',
      '[mcp_servers."md-word-preview"] # legacy',
      'command = "node"',
      '[mcp_servers.md-word-preview.env]',
      'NODE_USE_ENV_PROXY = "0"',
      '[[projects]]',
      'path = "D:/demo"',
      'note = """',
      '[mcp_servers.md-word-preview]',
      '"""',
    ].join('\n');
    const stripped = stripLegacyMcpTomlSections(sampleToml);
    assert.equal(stripped.removedMcp, true);
    assert.ok(stripped.text.includes('[[projects]]') && stripped.text.includes('path = "D:/demo"'), stripped.text);
    assert.ok(!stripped.text.includes('command = "node"'), stripped.text);

    // 4. Codex model catalog + trusted workspace roots discovery
    const { discoverAgentModels, discoverCodexWorkspaceRoots } = await import('../core/lib/agent-models.mjs');
    const mockCodexDir = join(root, 'mock_codex_home');
    const mockProjDir = join(root, 'mock_thesis_proj');
    mkdirSync(mockCodexDir, { recursive: true });
    mkdirSync(mockProjDir, { recursive: true });
    writeFileSync(join(mockCodexDir, 'catalog.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 2 },
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1 },
        { slug: 'hidden-internal', display_name: 'Hidden', visibility: 'hide', priority: 0 },
      ],
    }), 'utf8');
    const mockCfg = join(mockCodexDir, 'config.toml');
    writeFileSync(mockCfg, [
      'model = "gpt-6.2-sol"',
      'model_catalog_json = "catalog.json"',
      `[projects.'${mockProjDir}']`,
      'trust_level = "trusted"',
      "[projects.'Z:\\nonexistent_dir_xyz']",
      'trust_level = "trusted"',
    ].join('\n'), 'utf8');
    const cdxModels = await discoverAgentModels({ clientHost: 'codex-app', statePath: join(dataDir, 'state.json'), codexConfigPath: mockCfg });
    assert.equal(cdxModels.host, 'codex-app');
    assert.ok(!cdxModels.models.some((m) => m.id === 'flash' || m.id === 'flash_lite' || m.id === 'pro'), 'Codex mode must hide Antigravity tiers');
    assert.equal(cdxModels.models[1].id, 'gpt-6.2-sol', 'Configured default Codex model must be promoted first');
    assert.ok(cdxModels.models.some((m) => m.id === 'gpt-6.3-astra') && !cdxModels.models.some((m) => m.id === 'hidden-internal'));
    const cdxRoots = discoverCodexWorkspaceRoots(mockCfg);
    assert.deepEqual(cdxRoots, [resolve(mockProjDir)]);

    // 4b. Sandboxed <input type="file"> fallback: resolveDroppedTarget({ workspaceRoots, fileName, fileSize })
    //     without file.path resolves the exact local fixture .docx cleanly (including fileSize disambiguation)
    const fixtureDocx = join(REPO, 'tests', 'fixtures', 'sample_paper.docx');
    const fixtureSize = statSync(fixtureDocx).size;
    const pickedFixture = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [join(REPO, 'tests')],
      fileName: 'sample_paper.docx',
      fileSize: fixtureSize,
    });
    assert.equal(pickedFixture.ok, true, JSON.stringify(pickedFixture));
    assert.equal(resolve(pickedFixture.path).toLowerCase(), resolve(fixtureDocx).toLowerCase(), JSON.stringify(pickedFixture));
    assert.equal(pickedFixture.matchType, 'name-docx', JSON.stringify(pickedFixture));

    const decoyDir = join(workDir, 'a_decoy');
    const realDir = join(workDir, 'b_real');
    mkdirSync(decoyDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(decoyDir, 'sample_paper.docx'), Buffer.from('wrong-size-decoy'));
    const realCopyDocx = join(realDir, 'sample_paper.docx');
    writeFileSync(realCopyDocx, readFileSync(fixtureDocx));
    const pickedBySize = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [workDir],
      fileName: 'sample_paper.docx',
      fileSize: fixtureSize,
    });
    assert.equal(pickedBySize.ok, true, JSON.stringify(pickedBySize));
    assert.equal(resolve(pickedBySize.path).toLowerCase(), resolve(realCopyDocx).toLowerCase(), JSON.stringify(pickedBySize));

    // 4c. Strict stat verification (requireExactStat: true): exact hit, 1-byte decoy rejection, ambiguous duplicate rejection
    const fixtureBuf = readFileSync(fixtureDocx);
    const exactDir = join(root, 'codex_stat_exact');
    mkdirSync(exactDir, { recursive: true });
    const exactDocx = join(exactDir, 'codex_exact_stat_target.docx');
    writeFileSync(exactDocx, fixtureBuf);
    const exactStat = statSync(exactDocx);
    const exactOk = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [exactDir],
      fileName: 'codex_exact_stat_target.docx',
      fileSize: exactStat.size,
      lastModified: exactStat.mtimeMs,
      requireExactStat: true,
    });
    assert.equal(exactOk.ok, true, JSON.stringify(exactOk));
    assert.equal(exactOk.statVerified, true, JSON.stringify(exactOk));
    assert.equal(resolve(exactOk.path).toLowerCase(), resolve(exactDocx).toLowerCase(), JSON.stringify(exactOk));

    const mismatchDir = join(root, 'codex_stat_mismatch');
    mkdirSync(mismatchDir, { recursive: true });
    writeFileSync(join(mismatchDir, 'codex_mismatch_1byte_decoy.docx'), Buffer.from('x'));
    const mismatchRes = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [mismatchDir],
      fileName: 'codex_mismatch_1byte_decoy.docx',
      fileSize: fixtureSize,
      lastModified: exactStat.mtimeMs,
      requireExactStat: true,
    });
    assert.equal(mismatchRes.ok, false, JSON.stringify(mismatchRes));
    assert.equal(mismatchRes.statMismatch, true, JSON.stringify(mismatchRes));

    const ambigRoot = join(root, 'codex_stat_ambig');
    const ambigSubA = join(ambigRoot, 'sub_a');
    const ambigSubB = join(ambigRoot, 'sub_b');
    mkdirSync(ambigSubA, { recursive: true });
    mkdirSync(ambigSubB, { recursive: true });
    const ambigDocA = join(ambigSubA, 'codex_ambig_copy.docx');
    const ambigDocB = join(ambigSubB, 'codex_ambig_copy.docx');
    writeFileSync(ambigDocA, fixtureBuf);
    writeFileSync(ambigDocB, fixtureBuf);
    const sharedStamp = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
    utimesSync(ambigDocA, sharedStamp, sharedStamp);
    utimesSync(ambigDocB, sharedStamp, sharedStamp);
    const ambigStat = statSync(ambigDocA);
    const ambigRes = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [ambigRoot],
      fileName: 'codex_ambig_copy.docx',
      fileSize: ambigStat.size,
      lastModified: ambigStat.mtimeMs,
      requireExactStat: true,
    });
    assert.equal(ambigRes.ok, false, JSON.stringify(ambigRes));
    assert.equal(ambigRes.ambiguous, true, JSON.stringify(ambigRes));
    assert.ok(Array.isArray(ambigRes.candidates) && ambigRes.candidates.length >= 2, JSON.stringify(ambigRes));

    // Same-size but stale mtime (>5000ms) must also be rejected under requireExactStat
    const mtimeMismatch = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [exactDir],
      fileName: 'codex_exact_stat_target.docx',
      fileSize: exactStat.size,
      lastModified: exactStat.mtimeMs - 30000,
      requireExactStat: true,
    });
    assert.equal(mtimeMismatch.ok, false, JSON.stringify(mtimeMismatch));
    assert.equal(mtimeMismatch.statMismatch, true, JSON.stringify(mtimeMismatch));

    // 0-byte file under requireExactStat must NOT fail open onto a non-empty file of the same name
    const zeroDir = join(root, 'codex_stat_zero');
    mkdirSync(zeroDir, { recursive: true });
    writeFileSync(join(zeroDir, 'codex_zero_guard.md'), 'non-empty content', 'utf8');
    const zeroMismatch = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [zeroDir],
      fileName: 'codex_zero_guard.md',
      fileSize: 0,
      lastModified: Date.now(),
      requireExactStat: true,
    });
    assert.equal(zeroMismatch.ok, false, JSON.stringify(zeroMismatch));
    assert.equal(zeroMismatch.statMismatch, true, JSON.stringify(zeroMismatch));
    const emptyMd = join(zeroDir, 'codex_true_empty.md');
    writeFileSync(emptyMd, '', 'utf8');
    const emptyStat = statSync(emptyMd);
    const zeroExact = srv.bridge.resolveDroppedTarget({
      workspaceRoots: [zeroDir],
      fileName: 'codex_true_empty.md',
      fileSize: 0,
      lastModified: emptyStat.mtimeMs,
      requireExactStat: true,
    });
    assert.equal(zeroExact.ok, true, JSON.stringify(zeroExact));
    assert.equal(zeroExact.statVerified, true, JSON.stringify(zeroExact));

    // 4d. GET /api/files?root=<manualDir>&host=codex-app returns availableRoots immediately including <manualDir>
    const manualDir = join(root, 'codex_manual_root');
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(join(manualDir, 'manual_doc.md'), '# Manual Root\n', 'utf8');
    const rFiles = await fetch(
      `${srv.url}/api/files?root=${encodeURIComponent(manualDir)}&host=codex-app`,
      { headers: { 'X-Sidecar-Token': srv.token } },
    );
    assert.equal(rFiles.status, 200);
    const filesJson = await rFiles.json();
    assert.equal(filesJson.ok, true, JSON.stringify(filesJson));
    assert.ok(Array.isArray(filesJson.availableRoots), `availableRoots missing: ${JSON.stringify(filesJson)}`);
    assert.ok(
      filesJson.availableRoots.some((r) => resolve(r).toLowerCase() === resolve(manualDir).toLowerCase()),
      `availableRoots must include manualDir (${manualDir}): ${JSON.stringify(filesJson.availableRoots)}`,
    );

    // 4e. core/public/onboarding.js in-memory Node VM check (Codex vs non-Codex Slide 1 & explicit isCodexHost flag)
    const onbSrc = readFileSync(join(REPO, 'core', 'public', 'onboarding.js'), 'utf8');
    const renderOnboardingSlide1 = (initOpts, hostGlobal = '') => {
      const mkNode = (tag, textVal = null) => {
        const attrs = new Map();
        const cls = new Set();
        const childNodes = [];
        let txt = textVal;
        const n = {
          tagName: tag ? String(tag).toUpperCase() : '',
          id: '', disabled: false, parentNode: null, childNodes,
          get firstChild() { return childNodes[0] || null; },
          get children() { return childNodes.filter((c) => c.tagName); },
          get className() { return [...cls].join(' '); },
          set className(v) { cls.clear(); for (const t of String(v || '').split(/\s+/).filter(Boolean)) cls.add(t); },
          classList: {
            add(...a) { for (const c of a) if (c) cls.add(c); },
            remove(...a) { for (const c of a) cls.delete(c); },
            contains(c) { return cls.has(c); },
          },
          get textContent() { return txt !== null ? txt : childNodes.map((c) => c.textContent).join(''); },
          set textContent(v) { childNodes.length = 0; txt = String(v ?? ''); },
          setAttribute(k, v) { const s = String(v); attrs.set(k, s); if (k === 'id') n.id = s; if (k === 'class') n.className = s; },
          getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
          appendChild(ch) { if (!ch) return ch; txt = null; ch.parentNode = n; childNodes.push(ch); return ch; },
          removeChild(ch) { const i = childNodes.indexOf(ch); if (i >= 0) { childNodes.splice(i, 1); ch.parentNode = null; } return ch; },
          contains(t) { for (let c = t; c; c = c.parentNode) if (c === n) return true; return false; },
          addEventListener() {}, focus() {},
        };
        return n;
      };
      const body = mkNode('body');
      const findById = (node, id) => {
        if (!node) return null;
        if (node.id === id) return node;
        for (const ch of node.childNodes) { const hit = findById(ch, id); if (hit) return hit; }
        return null;
      };
      const store = new Map();
      const doc = {
        body, activeElement: null,
        createElement: (t) => mkNode(t),
        createElementNS: (_ns, t) => mkNode(t),
        createTextNode: (s) => mkNode('', String(s)),
        getElementById: (id) => findById(body, id),
        addEventListener() {},
      };
      const ctx = {
        URLSearchParams, location: { search: '' },
        localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
        setTimeout: () => 1, clearTimeout() {},
        __WORD_PREVIEW_HOST__: hostGlobal,
        document: doc,
      };
      ctx.window = ctx; ctx.globalThis = ctx; ctx.parent = ctx;
      vm.runInNewContext(onbSrc, ctx, { filename: 'onboarding.js' });
      ctx.PaperPaneOnboarding.init({ autoShow: false, ...initOpts });
      ctx.PaperPaneOnboarding.open(0);
      const onbBody = doc.getElementById('onbBody');
      assert.ok(onbBody, 'onbBody must be mounted after onboarding.open(0)');
      return onbBody.textContent;
    };
    const codexSlide1 = renderOnboardingSlide1({ isCodexHost: true });
    assert.ok(codexSlide1.includes('已同步 Codex 工作区'), codexSlide1);
    assert.ok(codexSlide1.includes('已同步的 Codex 工作区目录'), codexSlide1);
    assert.ok(!codexSlide1.includes('信任目录'), codexSlide1);
    assert.ok(!codexSlide1.includes('系统文件夹直接拖入'), codexSlide1);
    const stdSlide1 = renderOnboardingSlide1({ isCodexHost: false });
    assert.ok(stdSlide1.includes('系统文件夹直接拖入'), stdSlide1);
    assert.ok(!stdSlide1.includes('已同步 Codex 工作区'), stdSlide1);
    const overrideSlide1 = renderOnboardingSlide1({ isCodexHost: false }, 'codex-app');
    assert.ok(overrideSlide1.includes('系统文件夹直接拖入'), `Explicit isCodexHost:false must override __WORD_PREVIEW_HOST__: ${overrideSlide1}`);
    assert.ok(!overrideSlide1.includes('已同步 Codex 工作区'), overrideSlide1);

    // 4f. Keyboard accessibility: btnNativeFilePick must be a <button>, not a <label>
    const indexHtml = readFileSync(join(REPO, 'core', 'public', 'index.html'), 'utf8');
    assert.match(indexHtml, /<button\b[^>]*\bid=["']btnNativeFilePick["']/i, 'btnNativeFilePick must be a keyboard-focusable <button>');
    assert.doesNotMatch(indexHtml, /<label\b[^>]*\bid=["']btnNativeFilePick["']/i, 'btnNativeFilePick must not be a <label>');

    // 5. Stage local Codex plugin marketplace cleanly without invoking external CLI
    const syncBin = join(REPO, 'adapters', 'codex-plugin', 'sync-to-codex.mjs');
    const st = spawnSync(process.execPath, [syncBin, '--apply', '--no-cli', '--marketplace-dir', stageDir], { encoding: 'utf8' });
    assert.equal(st.status, 0, st.stderr || st.stdout);
    const mktJson = JSON.parse(readFileSync(join(stageDir, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
    assert.equal(mktJson.plugins[0].name, 'paper-pane');
    const stagedPlugin = JSON.parse(readFileSync(join(stageDir, 'plugins', 'paper-pane', '.codex-plugin', 'plugin.json'), 'utf8'));
    assert.equal(stagedPlugin.version, '2.4.4');
    const stagedMcp = JSON.parse(readFileSync(join(stageDir, 'plugins', 'paper-pane', '.mcp.json'), 'utf8'));
    assert.equal(stagedMcp.mcpServers['paper-pane'].env.MD_WORD_PREVIEW_MCP_APPS, '1');
    const stagedRoot = join(stageDir, 'plugins', 'paper-pane');
    assert.ok(existsSync(join(stagedRoot, 'mcp', 'codex-app-shell.mjs')));
    assert.ok(existsSync(join(stagedRoot, 'mcp', 'runtime.mjs')));
    assert.ok(existsSync(join(stagedRoot, 'mcp', 'worker.mjs')));
    assert.ok(existsSync(join(stagedRoot, 'core', 'lib', 'hot-reload.mjs')));
    assert.ok(existsSync(join(stagedRoot, 'core', 'public', 'image-lightbox.js')));
    assert.ok(existsSync(join(stagedRoot, 'skills', 'paper-pane', 'SKILL.md')));
    assert.ok(existsSync(join(stagedRoot, 'core', 'public', 'wysiwyg-block.js')));
    assert.ok(existsSync(join(stagedRoot, 'adapters', 'cli-app', 'index.mjs')));

    // Second --apply into same staging dir must sync incrementally (preserve unchanged mtimes & prune stale files)
    const stagedRuntime = join(stagedRoot, 'mcp', 'runtime.mjs');
    const stagedMcpJson = join(stagedRoot, '.mcp.json');
    const pastTime = new Date(Date.now() - 10000);
    utimesSync(stagedRuntime, pastTime, pastTime);
    utimesSync(stagedMcpJson, pastTime, pastTime);
    const runtimeMtimeBefore = statSync(stagedRuntime).mtimeMs;
    const mcpJsonMtimeBefore = statSync(stagedMcpJson).mtimeMs;
    const staleProbe = join(stagedRoot, 'mcp', '__stale_incremental_probe__.mjs');
    writeFileSync(staleProbe, '// stale\n', 'utf8');
    const st2 = spawnSync(process.execPath, [syncBin, '--apply', '--no-cli', '--marketplace-dir', stageDir], { encoding: 'utf8' });
    assert.equal(st2.status, 0, st2.stderr || st2.stdout);
    assert.equal(statSync(stagedRuntime).mtimeMs, runtimeMtimeBefore, 'Incremental sync must preserve mtime of unchanged runtime.mjs');
    assert.equal(statSync(stagedMcpJson).mtimeMs, mcpJsonMtimeBefore, 'Incremental sync must preserve mtime of unchanged .mcp.json');
    assert.ok(!existsSync(staleProbe), 'Incremental sync must prune stale extra files');

    // Symlink/junction safety: pruning a symlink inside pluginDir must unlink it without touching external target
    const canaryDir = join(root, 'codex_symlink_canary');
    const canaryFile = join(canaryDir, 'precious.txt');
    mkdirSync(canaryDir, { recursive: true });
    writeFileSync(canaryFile, 'CANARY_DO_NOT_DELETE\n', 'utf8');
    const extLink = join(stagedRoot, 'core', 'external_link');
    let linkCreated = false;
    try {
      symlinkSync(canaryDir, extLink, process.platform === 'win32' ? 'dir' : undefined);
      linkCreated = true;
    } catch {
      if (process.platform === 'win32') {
        try {
          symlinkSync(canaryDir, extLink, 'junction');
          linkCreated = true;
        } catch {}
      }
    }
    if (linkCreated) {
      assert.equal(lstatSync(extLink).isSymbolicLink(), true, 'Expected symlink/junction at core/external_link');
      const st3 = spawnSync(process.execPath, [syncBin, '--apply', '--no-cli', '--marketplace-dir', stageDir], { encoding: 'utf8' });
      assert.equal(st3.status, 0, st3.stderr || st3.stdout);
      assert.throws(() => lstatSync(extLink), { code: 'ENOENT' }, 'Incremental sync must remove symlink inside pluginDir');
      assert.equal(existsSync(canaryFile), true, 'External canary file must remain intact after symlink prune');
      assert.equal(readFileSync(canaryFile, 'utf8'), 'CANARY_DO_NOT_DELETE\n', 'External canary content must be 100% untouched');
    }
  } finally {
    await srv.close();
  }

  // 6. handleCodexRpcFetch transient 401 token rotation (strictly at most 1 retry; never retries non-401 4xx/5xx)
  const { createServer: createHttpServer } = await import('node:http');
  const { writeRuntimeInfo } = await import('../core/lib/runtime-registry.mjs');
  const { executeTool: execTool18 } = await import('../mcp/runtime.mjs');
  const authDataDir = join(root, 'codex_auth_retry_data');
  mkdirSync(authDataDir, { recursive: true });
  const authRtPath = join(authDataDir, 'runtime.json');
  const hits = { rotate: 0, always401: 0, err500: 0 };
  let mockPort = 0;
  const authMock = createHttpServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') { res.end(JSON.stringify({ ok: true, bootId: 'auth_mock' })); return; }
    if (req.url === '/api/rotate') {
      hits.rotate += 1;
      if (req.headers['x-sidecar-token'] !== 'tok_v2') {
        writeRuntimeInfo(authRtPath, { pid: process.pid, host: '127.0.0.1', port: mockPort, token: 'tok_v2', mode: 'standalone', bootId: 'auth_mock', startedAt: new Date().toISOString() });
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, rotated: true }));
      return;
    }
    if (req.url === '/api/always401') { hits.always401 += 1; res.statusCode = 401; res.end(JSON.stringify({ ok: false })); return; }
    if (req.url === '/api/err500') { hits.err500 += 1; res.statusCode = 500; res.end(JSON.stringify({ ok: false })); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => authMock.listen(0, '127.0.0.1', r));
  mockPort = authMock.address().port;
  writeRuntimeInfo(authRtPath, { pid: process.pid, host: '127.0.0.1', port: mockPort, token: 'tok_v1', mode: 'standalone', bootId: 'auth_mock', startedAt: new Date().toISOString() });
  const prevAuthEnv = { dataDir: process.env.MD_WORD_PREVIEW_DATA_DIR, port: process.env.MD_WORD_PREVIEW_PORT };
  process.env.MD_WORD_PREVIEW_DATA_DIR = authDataDir;
  process.env.MD_WORD_PREVIEW_PORT = String(mockPort);
  try {
    const rRot = await execTool18('paperpane_rpc_fetch', { method: 'GET', path: '/api/rotate' });
    assert.equal(rRot.ok && rRot.status === 200 && JSON.parse(rRot.bodyText).rotated === true, true, JSON.stringify(rRot));
    assert.equal(hits.rotate, 2, `Expected 2 hits on transient 401 rotation, got ${hits.rotate}`);
    const rPersist = await execTool18('paperpane_rpc_fetch', { method: 'GET', path: '/api/always401' });
    assert.equal(rPersist.status, 401, JSON.stringify(rPersist));
    assert.equal(hits.always401, 2, `Persistent 401 must retry strictly once (2 hits), got ${hits.always401}`);
    const r500 = await execTool18('paperpane_rpc_fetch', { method: 'GET', path: '/api/err500' });
    assert.equal(r500.status, 500, JSON.stringify(r500));
    assert.equal(hits.err500, 1, `Non-401 500 must not retry, got ${hits.err500}`);
  } finally {
    if (prevAuthEnv.dataDir === undefined) delete process.env.MD_WORD_PREVIEW_DATA_DIR;
    else process.env.MD_WORD_PREVIEW_DATA_DIR = prevAuthEnv.dataDir;
    if (prevAuthEnv.port === undefined) delete process.env.MD_WORD_PREVIEW_PORT;
    else process.env.MD_WORD_PREVIEW_PORT = prevAuthEnv.port;
    if (typeof authMock.closeAllConnections === 'function') authMock.closeAllConnections();
    await new Promise((r) => authMock.close(r));
  }

  // 4g. Behavioral VM check of codex-app-shell updateModelContext sanitization edge cases
  {
    const { buildCodexAppShellHtml: buildShellVm } = await import('../mcp/codex-app-shell.mjs');
    const shellHtmlForVm = buildShellVm({ surface: 'thread' });
    const preloadMatch = shellHtmlForVm.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(preloadMatch && preloadMatch[1], 'Missing inline preload script in Codex shell HTML');
    const postedMsgs = [];
    const listeners = {};
    const vmWin = {
      parent: {
        postMessage(msg) {
          postedMsgs.push(msg);
          if (msg && msg.method === 'ui/initialize' && msg.id !== undefined) {
            const h = listeners.message || [];
            for (const fn of h) {
              fn({ source: vmWin.parent, data: { jsonrpc: '2.0', id: msg.id, result: { hostCapabilities: { updateModelContext: { structuredContent: true } }, hostContext: { theme: 'light' } } } });
            }
          } else if (msg && msg.method === 'ui/update-model-context' && msg.id !== undefined) {
            const h = listeners.message || [];
            for (const fn of h) fn({ source: vmWin.parent, data: { jsonrpc: '2.0', id: msg.id, result: {} } });
          }
        },
      },
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      innerHeight: 800,
    };
    const vmCtx = vm.createContext({
      window: vmWin,
      document: { title: '', documentElement: { dataset: {}, style: { setProperty() {} } } },
      setTimeout: (fn, ms) => { if (Number(ms) < 1000) fn(); return 1; },
      clearTimeout() {},
      Promise, Number, String, Object, Array, Map, Boolean, Error, JSON, URL,
    });
    vm.runInContext(preloadMatch[1], vmCtx);
    const bridge = vmWin.__WORD_PREVIEW_CODEX_BRIDGE__;
    assert.ok(bridge && typeof bridge.updateModelContext === 'function', 'Missing bridge.updateModelContext');
    await bridge.ready();
    bridge.updateModelContext(null);
    bridge.updateModelContext({ docKind: { bad: 1 }, selectionBlock: ['bad'] });
    bridge.updateModelContext({ docKind: '   ', selectionBlock: { bodyIndex: -1, anchor: '  ', blockType: {}, heading: '' } });
    bridge.updateModelContext({ docKind: ' md ', selectionBlock: { bodyIndex: false, anchor: 'a1' } });
    bridge.updateModelContext({ docKind: 'docx', selectionBlock: { bodyIndex: 1.5, anchor: 'a2' } });
    bridge.updateModelContext({ filePath: '/tmp/ch5.docx', docKind: 'docx', selectionBlock: { bodyIndex: 0, anchor: ' b0 ', blockType: 'paragraph', heading: ' 第5章 ' } });
    const ctxCalls = postedMsgs.filter((m) => m && m.method === 'ui/update-model-context').map((m) => m.params.structuredContent);
    assert.equal(ctxCalls.length, 6, `Expected 6 ctx updates, got ${ctxCalls.length}`);
    assert.equal(ctxCalls[0].filePath, null);
    assert.equal('docKind' in ctxCalls[1], false, JSON.stringify(ctxCalls[1]));
    assert.equal('selectionBlock' in ctxCalls[1], false, JSON.stringify(ctxCalls[1]));
    assert.equal('docKind' in ctxCalls[2], false, JSON.stringify(ctxCalls[2]));
    assert.equal('selectionBlock' in ctxCalls[2], false, JSON.stringify(ctxCalls[2]));
    assert.equal(ctxCalls[3].docKind, 'md');
    assert.equal('bodyIndex' in ctxCalls[3].selectionBlock, false, JSON.stringify(ctxCalls[3]));
    assert.equal('bodyIndex' in ctxCalls[4].selectionBlock, false, JSON.stringify(ctxCalls[4]));
    assert.equal(ctxCalls[5].docKind, 'docx');
    assert.deepEqual(JSON.parse(JSON.stringify(ctxCalls[5].selectionBlock)), { bodyIndex: 0, anchor: 'b0', blockType: 'paragraph', heading: '第5章' });
  }
  console.log('PASS [18] Codex MCP Apps UI resources + script syntax + token redaction + cli-app CSP + TOML & bundle');
}

async function testDocxFormulaEditingAndLatexToOmml(root) {
  const py = detectPython();
  if (!py.ok) {
    console.log('SKIP [19] Python/lxml unavailable for DOCX formula edit test');
    return;
  }
  const workDir = join(root, 'work_docx_formula_edit');
  const dataDir = join(root, 'data_docx_formula_edit');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const docxPath = join(workDir, 'formula_edit.docx');
  const mkPy = [
    'import sys, zipfile',
    'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
    'doc = (f\'<?xml version="1.0" encoding="UTF-8"?>\'',
    ' f\'<w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>\'',
    ' \'<w:p><w:r><w:t>前置 </w:t></w:r><m:oMath><m:r><m:t>a+b</m:t></m:r></m:oMath><w:r><w:t> 与 </w:t></w:r><m:oMath><m:r><m:t>c+d</m:t></m:r></m:oMath><w:r><w:t> 后置。</w:t></w:r></w:p>\'',
    ' \'<w:tbl><w:tr><w:tc><w:p><m:oMathPara><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></m:oMathPara></w:p></w:tc><w:tc><w:p><w:r><w:t>(2-9)</w:t></w:r></w:p></w:tc></w:tr></w:tbl>\'',
    ' \'<w:p><m:oMathPara><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></m:oMathPara></w:p>\'',
    ' \'<w:p><m:oMathPara><m:oMath><m:r><m:t>a=1</m:t></m:r></m:oMath><m:oMath><m:r><m:t>b=2</m:t></m:r></m:oMath></m:oMathPara></w:p>\'',
    ' \'</w:body></w:document>\')',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:',
    ' z.writestr("[Content_Types].xml", \'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
    ' z.writestr("_rels/.rels", \'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
    ' z.writestr("word/document.xml", doc)',
  ].join('\n');
  const mk = spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, docxPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(mk.status, 0, mk.stderr);

  const srv = await startServer({ port: 0, dataDir, token: 'formula_tok_18', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  try {
    const rBad = await fetch(`${srv.url}/api/docx/latex-to-omml`, { method: 'POST', headers: hdr, body: JSON.stringify({ latex: '   ' }) });
    assert.equal(rBad.status, 400, 'Empty latex must return 400');
    for (const badLatex of [
      'x$ \\input{C:/Windows/win.ini} $y',
      '\\input{foo.tex}',
      '\\includegraphics{http://127.0.0.1:9/a.png}',
      'x + y\\',
      'x + y\\\\\\',
    ]) {
      const rEv = await fetch(`${srv.url}/api/docx/latex-to-omml`, {
        method: 'POST', headers: hdr, body: JSON.stringify({ latex: badLatex, display: false }),
      });
      assert.equal(rEv.status, 400, `Breakout/LFI payload must return 400: ${badLatex}`);
      const jEv = await rEv.json();
      const errTxt = String(jEv.error || '');
      assert.equal(jEv.ok, false);
      assert.ok(!/\[fonts\]|\[extensions\]|win\.ini|c:[\\/]+windows/i.test(errTxt), `Leaked file content or path: ${errTxt}`);
    }
    const rMulti = await (await fetch(`${srv.url}/api/docx/latex-to-omml`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        latex: 'a = 1 \\\\ b = 2',
        display: true,
        mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mtable><mtr><mtd><mi>a</mi><mo>=</mo><mn>1</mn></mtd></mtr><mtr><mtd><mi>b</mi><mo>=</mo><mn>2</mn></mtd></mtr></mtable></math>',
      }),
    })).json();
    assert.equal(rMulti.ok, true, JSON.stringify(rMulti));
    assert.ok(rMulti.ommlXml.includes('oMath') && rMulti.mathml.includes('<math'), JSON.stringify(rMulti));
    const rConv = await (await fetch(`${srv.url}/api/docx/latex-to-omml`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        latex: '\\frac{\\alpha}{\\beta} + x^2',
        display: false,
        mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mfrac><mi>α</mi><mi>β</mi></mfrac><mo>+</mo><msup><mi>x</mi><mn>2</mn></msup></mrow></math>',
      }),
    })).json();
    assert.equal(rConv.ok, true, JSON.stringify(rConv));
    assert.ok(rConv.ommlXml.includes('oMath') && rConv.mathml.includes('<math'), JSON.stringify(rConv));

    // Tier-3 zero-dependency pure-Python builtin MathML->OMML converter + security & caption regression checks
    const builtinCheckPy = [
      'import sys; sys.path.insert(0, sys.argv[1]); import docx_bridge as db',
      'from lxml import etree',
      'orig_pandoc, orig_xsl, orig_run, orig_mml_run = db._find_pandoc_exe, db._find_office_mml2omml_xsl, db._latex_to_omml_pandoc, db._latex_to_omml_pandoc_mathml',
      'db._find_pandoc_exe = lambda: ""; db._find_office_mml2omml_xsl = lambda: ""',
      'mml = \'<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>N</mi></munderover><mfrac><msqrt><msub><mi>x</mi><mi>i</mi></msub></msqrt><mover><mi>y</mi><mo>^</mo></mover></mfrac><mo>+</mo><mtext>单位</mtext><mtext mathvariant="bold">粗</mtext><mfenced open="||" close="||"><mi>v</mi></mfenced><mtable><mtr/><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr></mtable><mtable/></mrow></math>\'',
      'res = db.latex_to_omml(r"\\sum_{i=1}^{N} \\frac{\\sqrt{x_i}}{\\hat{y}}", True, mml)',
      'assert res["ok"] and res["engine"] == "builtin_mml" and "<m:nary>" in res["ommlXml"] and "<m:f>" in res["ommlXml"] and "<m:rad>" in res["ommlXml"] and "<m:acc>" in res["ommlXml"] and "<m:m>" in res["ommlXml"], res',
      'assert "<m:nor/><m:sty" not in res["ommlXml"] and "<m:nor/>" in res["ommlXml"] and "<w:b/>" in res["ommlXml"], res["ommlXml"]',
      'assert "<m:m/>" not in res["ommlXml"] and "<m:mr/>" not in res["ommlXml"] and \'m:val="‖"\' in res["ommlXml"], res["ommlXml"]',
      'deep_mml = \'<math xmlns="http://www.w3.org/1998/Math/MathML">\' + ("<mrow>" * 45) + "<mi>x</mi>" + ("</mrow>" * 45) + "</math>"',
      'for bad in [\'<!DOCTYPE x><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>\', \'<?xml-stylesheet type="text/xsl" href="http://x/a.xsl"?><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>\', \'<!-- c --><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>\', \'<math xmlns="http://evil.example/ns"><mi>x</mi></math>\', \'<svg xmlns="http://www.w3.org/2000/svg"/>\', deep_mml]:',
      '    try:',
      '        db.latex_to_omml("x", False, bad); raise AssertionError(f"Expected rejection: {bad[:40]}")',
      '    except db._SecurityBlockedError: pass',
      'def _fake_sec_block(*a, **kw): raise db._SecurityBlockedError("mock forbidden tag")',
      'db._find_pandoc_exe = lambda: "fake_pandoc"; db._latex_to_omml_pandoc = _fake_sec_block',
      'try:',
      '    db.latex_to_omml("x", False, \'<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>\'); raise AssertionError("Security block must not fall back")',
      'except db._SecurityBlockedError: pass',
      'def _fake_data_missing(*a, **kw): raise ValueError("Pandoc 解析 LaTeX 失败: Could not find data file data/data/docx/[Content_Types].xml")',
      'db._latex_to_omml_pandoc = _fake_data_missing',
      'db._latex_to_omml_pandoc_mathml = lambda l, d, p: {**db._mathml_to_omml_builtin(\'<math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mi>x</mi><mn>2</mn></msup></math>\', l, d), "engine": "pandoc_mathml"}',
      'res_fb_stub = db.latex_to_omml("x^2", False, "")',
      'assert res_fb_stub["ok"] and res_fb_stub["engine"] == "pandoc_mathml" and "<m:sSup>" in res_fb_stub["ommlXml"], res_fb_stub',
      'db._latex_to_omml_pandoc_mathml = _fake_sec_block',
      'try:',
      '    db.latex_to_omml("x", False, \'<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>\'); raise AssertionError("MathML fallback security block must not fall back")',
      'except db._SecurityBlockedError: pass',
      'real_pandoc = orig_pandoc()',
      'if real_pandoc:',
      '    db._find_pandoc_exe = orig_pandoc; db._latex_to_omml_pandoc_mathml = orig_mml_run',
      '    pm1 = db._latex_to_omml_pandoc_mathml("x^2", False, real_pandoc)',
      '    assert pm1["ok"] and pm1["engine"] == "pandoc_mathml" and "<m:sSup>" in pm1["ommlXml"], pm1',
      '    pm2 = db._latex_to_omml_pandoc_mathml(r"\\frac{\\alpha}{\\beta} + x^2", False, real_pandoc)',
      '    assert pm2["ok"] and pm2["engine"] == "pandoc_mathml" and "<m:f>" in pm2["ommlXml"] and "<m:sSup>" in pm2["ommlXml"], pm2',
      '    pm3 = db._latex_to_omml_pandoc_mathml(r"a = 1 \\\\ b = 2", True, real_pandoc)',
      '    assert pm3["ok"] and pm3["engine"] == "pandoc_mathml" and "<m:m>" in pm3["ommlXml"], pm3',
      '    for evil in [r"x$ \\input{foo} $y", "x$ leaked text $y", r"x$ \\includegraphics{a.png} $y"]:',
      '        try:',
      '            db._latex_to_omml_pandoc_mathml(evil, False, real_pandoc); raise AssertionError(f"Expected security block: {evil}")',
      '        except db._SecurityBlockedError: pass',
      '    res_fb_real = db.latex_to_omml("x^2", False, "")',
      '    assert res_fb_real["ok"] and res_fb_real["engine"] == "pandoc_mathml" and "<m:sSup>" in res_fb_real["ommlXml"], res_fb_real',
      'db._find_pandoc_exe, db._find_office_mml2omml_xsl, db._latex_to_omml_pandoc, db._latex_to_omml_pandoc_mathml = orig_pandoc, orig_xsl, orig_run, orig_mml_run',
      'W = db.W',
      'p_prose = etree.fromstring(f\'<w:p xmlns:w="{db.W_NS}"><w:pPr><w:jc w:val="both"/><w:ind w:firstLineChars="200"/></w:pPr></w:p>\')',
      'assert not db._is_docx_caption_p(p_prose, "图2-4 给出了仿真结果。在图2-4(a)中可见误差增大。", "Normal", "Normal")',
      'p_plain = etree.fromstring(f\'<w:p xmlns:w="{db.W_NS}"></w:p>\')',
      'assert not db._is_docx_caption_p(p_plain, "图2-4 给出了模型对比结果。", "", "")',
      'assert not db._is_docx_caption_p(p_plain, "表2-1 对比了不同参数的性能。", "", "")',
      'assert db._is_docx_caption_p(p_plain, "图2-4 二维静电场仿真结果", "", "")',
      'assert db._is_docx_caption_p(p_plain, "图2-1 中心截面的灵敏度分布", "", "")',
      'assert db._is_docx_caption_p(p_plain, "表2-1 对比实验参数配置", "", "")',
      'assert db._is_docx_caption_p(p_plain, "图3-5 统计直方图", "", "")',
    ].join('\n');
    const bChk = spawnSync(py.command, [...py.prefixArgs, '-c', builtinCheckPy, join(REPO, 'core', 'engine')], { encoding: 'utf8', windowsHide: true });
    assert.equal(bChk.status, 0, bChk.stderr || bChk.stdout);

    const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    const pBlk = rOpen.docx.blocks[0];
    const eqTbl = rOpen.docx.blocks.find((b) => b.type === 'math' && b.tag === '(2-9)');
    const eqPara = rOpen.docx.blocks.find((b) => b.type === 'math' && !b.tag);
    const eqMultiPara = rOpen.docx.blocks[3];
    assert.ok(eqTbl && eqTbl.editable === false && eqTbl.mathEditable === true, JSON.stringify(eqTbl));
    assert.ok(eqTbl.mathml.includes('<mrow>') && eqTbl.mathml.includes('</mrow>'), `Missing <mrow> wrap: ${eqTbl.mathml}`);
    assert.ok(eqPara && eqPara.editable === false && eqPara.mathEditable === true, JSON.stringify(eqPara));
    assert.ok(
      eqMultiPara && eqMultiPara.latex.includes('\\begin{aligned}') && eqMultiPara.latex.includes('\\\\') && eqMultiPara.latex.includes('\\end{aligned}'),
      `Multi-oMath oMathPara must round-trip with aligned env: ${JSON.stringify(eqMultiPara)}`,
    );

    // In-place override of ⟦公式1⟧ preserves ⟦公式2⟧ ("c+d") untouched!
    const rInline = await (await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        path: docxPath, baseHash: rOpen.contentHash, op: 'update', bodyIndex: pBlk.bodyIndex,
        text: pBlk.raw, extraOmmls: { '⟦公式1⟧': rConv.ommlXml },
      }),
    })).json();
    assert.equal(rInline.ok, true, JSON.stringify(rInline));
    assert.equal(rInline.docx.blocks[0].inlineMaths.length, 2);
    assert.ok(rInline.docx.blocks[0].inlineMaths[0].latex.includes('\\frac'), JSON.stringify(rInline.docx.blocks[0].inlineMaths));
    assert.ok(rInline.docx.blocks[0].inlineMaths[1].latex.includes('c+d'), JSON.stringify(rInline.docx.blocks[0].inlineMaths));

    // Display equation table surgical update_math preserves right-aligned "(2-9)" tag
    const rDispConv = await (await fetch(`${srv.url}/api/docx/latex-to-omml`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        latex: '\\sum_{i=1}^{N} g_i = 1',
        display: true,
        mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>N</mi></munderover><msub><mi>g</mi><mi>i</mi></msub><mo>=</mo><mn>1</mn></mrow></math>',
      }),
    })).json();
    assert.equal(rDispConv.ok, true, JSON.stringify(rDispConv));
    const rEqTbl = await (await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, baseHash: rInline.contentHash, op: 'update_math', bodyIndex: eqTbl.bodyIndex, ommlXml: rDispConv.ommlXml }),
    })).json();
    assert.equal(rEqTbl.ok, true, JSON.stringify(rEqTbl));
    const eqTblAfter = rEqTbl.docx.blocks.find((b) => b.bodyIndex === eqTbl.bodyIndex);
    assert.ok(eqTblAfter && eqTblAfter.tag === '(2-9)' && eqTblAfter.latex.includes('\\sum'), JSON.stringify(eqTblAfter));

    // Standalone <m:oMathPara> update_math + XXE / blind update rejection
    const rXxe = await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, baseHash: rEqTbl.contentHash, op: 'update_math', bodyIndex: eqPara.bodyIndex, ommlXml: '<!DOCTYPE x><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"/>' }),
    });
    assert.ok(rXxe.status >= 400, 'XXE ommlXml must be rejected');
    const rEqPara = await (await fetch(`${srv.url}/api/docx/patch`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, baseHash: rEqTbl.contentHash, op: 'update_math', bodyIndex: eqPara.bodyIndex, ommlXml: rConv.ommlXml }),
    })).json();
    assert.equal(rEqPara.ok, true, JSON.stringify(rEqPara));
    const eqParaAfter = rEqPara.docx.blocks.find((b) => b.bodyIndex === eqPara.bodyIndex);
    assert.ok(eqParaAfter && eqParaAfter.latex.includes('\\frac'), JSON.stringify(eqParaAfter));
  } finally {
    await srv.close();
  }
  console.log('PASS [19] DOCX LaTeX->OMML API + in-place ⟦公式k⟧ override + display equation table/para update_math + XXE guard');
}

async function testDocxParagraphMergeLossless(root) {
  const py = detectPython();
  if (!py.ok) {
    console.log('SKIP [20] Python/lxml unavailable for DOCX paragraph merge test');
    return;
  }
  const workDir = join(root, 'work_docx_merge');
  const dataDir = join(root, 'data_docx_merge');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const docxPath = join(workDir, 'merge_lossless.docx');
  const mkPy = [
    'import sys, zipfile',
    'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
    'doc = (f\'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>\'',
    ' \'<w:p><w:bookmarkStart w:id="0" w:name="bk_merge_a"/><w:r><w:t>甲段正文含</w:t></w:r><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath><w:r><w:t>结束，</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>\'',
    ' \'<w:p/>\'',
    ' \'<w:p><w:r><w:t>乙段原稿含</w:t></w:r><m:oMath><m:r><m:t>y=2</m:t></m:r></m:oMath><w:r><w:rPr><w:b/></w:rPr><w:t>加粗</w:t></w:r><w:r><w:t>收尾。</w:t></w:r></w:p>\'',
    ' \'<w:p><w:r><w:t>First word</w:t></w:r></w:p><w:p><w:r><w:t>second word</w:t></w:r></w:p>\'',
    ' \'<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>分节末尾段落。</w:t></w:r></w:p><w:p><w:r><w:t>校验段落。</w:t></w:r></w:p>\'',
    ' \'<w:p><w:r><w:t>域段：</w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:body></w:document>\')',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:',
    ' z.writestr("[Content_Types].xml", \'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
    ' z.writestr("_rels/.rels", \'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
    ' z.writestr("word/document.xml", doc)',
  ].join('\n');
  assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, docxPath], { encoding: 'utf8', windowsHide: true }).status, 0);

  const srv = await startServer({ port: 0, dataDir, token: 'merge_tok_20', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  const patch = (payload) => fetch(`${srv.url}/api/docx/patch`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docxPath, op: 'merge_paragraphs', ...payload }) });
  try {
    const r0 = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    assert.equal(r0.ok && r0.historyCount === 1, true, JSON.stringify(r0));
    const [bA, bB] = [r0.docx.blocks[0], r0.docx.blocks[1]];
    assert.equal(bA.bodyIndex === 0 && bB.bodyIndex === 2, true, JSON.stringify(r0.docx.blocks));

    const rAB = await (await patch({
      baseHash: r0.contentHash, bodyIndex: bA.bodyIndex, mergeBodyIndex: bB.bodyIndex,
      editedSide: 'second', text: '乙段改写含⟦公式1⟧与<b>加粗</b>收尾。',
    })).json();
    assert.equal(rAB.ok, true, JSON.stringify(rAB));
    assert.ok(rAB.historyCount >= 2, `Merge must record history snapshot: ${rAB.historyCount}`);
    const mA = rAB.docx.blocks[0];
    assert.ok(mA.raw.includes('结束，乙段改写含') && !mA.raw.includes('结束， 乙段改写含') && mA.raw.includes('<b>加粗</b>'), mA.raw);
    assert.equal(mA.inlineMaths.length, 2, JSON.stringify(mA.inlineMaths));
    assert.ok(mA.inlineMaths[0].latex.includes('x=1') && mA.inlineMaths[1].latex.includes('y=2'), JSON.stringify(mA.inlineMaths));
    const xmlChk = spawnSync(py.command, [...py.prefixArgs, '-c',
      'import sys, zipfile; from lxml import etree; W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; M="{http://schemas.openxmlformats.org/officeDocument/2006/math}"; raw=zipfile.ZipFile(sys.argv[1]).read("word/document.xml"); s=raw.decode("utf-8"); r=etree.fromstring(raw); ps=r.findall(f"{W}body/{W}p"); assert len(ps)==6, len(ps); assert "bk_merge_a" in s and len(ps[0].findall(f"{M}oMath"))==2; assert any(run.find(f"{W}rPr/{W}b") is not None and "".join(t.text or "" for t in run.findall(f"{W}t"))=="加粗" for run in ps[0].findall(f"{W}r"))',
      docxPath,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(xmlChk.status, 0, xmlChk.stderr || xmlChk.stdout);

    const [bC, bD] = [rAB.docx.blocks[1], rAB.docx.blocks[2]];
    const rCD = await (await patch({ baseHash: rAB.contentHash, bodyIndex: bC.bodyIndex, mergeBodyIndex: bD.bodyIndex })).json();
    assert.equal(rCD.ok, true, JSON.stringify(rCD));
    assert.equal(rCD.docx.blocks[1].raw, 'First word second word');

    const [bCD, bE, bG, bF] = [rCD.docx.blocks[1], rCD.docx.blocks[2], rCD.docx.blocks[3], rCD.docx.blocks[4]];
    for (const bad of [
      { bodyIndex: bCD.bodyIndex, mergeBodyIndex: bE.bodyIndex },
      { bodyIndex: bE.bodyIndex, mergeBodyIndex: bG.bodyIndex },
      { bodyIndex: bG.bodyIndex, mergeBodyIndex: bF.bodyIndex },
      { bodyIndex: bCD.bodyIndex, mergeBodyIndex: bG.bodyIndex },
      { bodyIndex: bCD.bodyIndex, mergeBodyIndex: bCD.bodyIndex },
      { bodyIndex: bG.bodyIndex, mergeBodyIndex: bCD.bodyIndex },
      { bodyIndex: bCD.bodyIndex, mergeBodyIndex: bG.bodyIndex, editedSide: 'third' },
    ]) {
      const rBad = await patch({ baseHash: rCD.contentHash, ...bad });
      assert.equal(rBad.status, 400, `Expected 400 for ${JSON.stringify(bad)}, got ${rBad.status}`);
    }
    const hList = await (await fetch(`${srv.url}/api/history?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    assert.ok(hList.ok && hList.count >= 2, JSON.stringify(hList));

    // Bidirectional drag-to-merge (append across middle para + prepend with pPr/OMML/EN-space + guards)
    const dragDocx = join(workDir, 'drag_merge.docx');
    const mkDragPy = [
      'import sys, zipfile',
      'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
      'doc = (f\'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>\'',
      ' \'<w:p><w:r><w:t>首段甲</w:t></w:r><m:oMath><m:r><m:t>p=1</m:t></m:r></m:oMath></w:p>\'',
      ' \'<w:p><w:r><w:t>中间保留段落。</w:t></w:r></w:p>\'',
      ' \'<w:p><w:r><w:t>尾段乙</w:t></w:r><m:oMath><m:r><m:t>q=2</m:t></m:r></m:oMath></w:p>\'',
      ' \'<w:p><w:r><w:t>Prefix </w:t></w:r><m:oMath><m:r><m:t>r=3</m:t></m:r></m:oMath><w:r><w:t> hello</w:t></w:r></w:p>\'',
      ' \'<w:p/>\'',
      ' \'<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>world </w:t></w:r><m:oMath><m:r><m:t>s=4</m:t></m:r></m:oMath></w:p>\'',
      ' \'<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>分节段</w:t></w:r></w:p>\'',
      ' \'<w:p><w:r><w:t>域段</w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:body></w:document>\')',
      'with zipfile.ZipFile(sys.argv[1], "w") as z:',
      ' z.writestr("[Content_Types].xml", \'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
      ' z.writestr("_rels/.rels", \'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
      ' z.writestr("word/document.xml", doc)',
    ].join('\n');
    assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkDragPy, dragDocx], { encoding: 'utf8', windowsHide: true }).status, 0);
    const dPatch = (payload) => fetch(`${srv.url}/api/docx/patch`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: dragDocx, op: 'merge_paragraphs', ...payload }) });
    const dm0 = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(dragDocx)}`, { headers: hdr })).json();
    assert.equal(dm0.ok && dm0.docx.blocks.length === 7, true, JSON.stringify(dm0));

    const dm1 = await (await dPatch({ baseHash: dm0.contentHash, bodyIndex: 0, mergeBodyIndex: 2, dragMerge: true, placement: 'append' })).json();
    assert.equal(dm1.ok && dm1.docx.blocks.length === 6, true, JSON.stringify(dm1));
    assert.ok(dm1.docx.blocks[0].raw.includes('首段甲') && dm1.docx.blocks[0].raw.includes('尾段乙') && dm1.docx.blocks[0].inlineMaths.length === 2);
    assert.ok(dm1.docx.blocks[0].inlineMaths[0].latex.includes('p=1') && dm1.docx.blocks[0].inlineMaths[1].latex.includes('q=2'));
    assert.equal(dm1.docx.blocks[1].raw, '中间保留段落。');

    const dm2 = await (await dPatch({ baseHash: dm1.contentHash, bodyIndex: 4, mergeBodyIndex: 2, dragMerge: true, placement: 'prepend' })).json();
    assert.equal(dm2.ok && dm2.docx.blocks.length === 5, true, JSON.stringify(dm2));
    assert.ok(dm2.docx.blocks[2].raw.startsWith('Prefix ') && dm2.docx.blocks[2].raw.includes('hello world '), dm2.docx.blocks[2].raw);
    assert.equal(dm2.docx.blocks[2].inlineMaths.length, 2, JSON.stringify(dm2.docx.blocks[2].inlineMaths));
    assert.ok(dm2.docx.blocks[2].inlineMaths[0].latex.includes('r=3') && dm2.docx.blocks[2].inlineMaths[1].latex.includes('s=4'));
    const dmXmlChk = spawnSync(py.command, [...py.prefixArgs, '-c',
      'import sys, zipfile; from lxml import etree; W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; M="{http://schemas.openxmlformats.org/officeDocument/2006/math}"; r=etree.fromstring(zipfile.ZipFile(sys.argv[1]).read("word/document.xml")); ps=r.findall(f"{W}body/{W}p"); assert len(ps)==5, len(ps); ppr=ps[2].find(f"{W}pPr"); assert ppr is not None and list(ps[2]).index(ppr)==0 and ppr.find(f"{W}jc").get(f"{W}val")=="center" and len(ps[2].findall(f"{M}oMath"))==2',
      dragDocx,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(dmXmlChk.status, 0, dmXmlChk.stderr || dmXmlChk.stdout);

    for (const bad of [
      { bodyIndex: 1, mergeBodyIndex: 3, dragMerge: true, placement: 'append' },
      { bodyIndex: 3, mergeBodyIndex: 1, dragMerge: true, placement: 'append' },
      { bodyIndex: 3, mergeBodyIndex: 1, dragMerge: true, placement: 'prepend' },
      { bodyIndex: 1, mergeBodyIndex: 4, dragMerge: true, placement: 'append' },
      { bodyIndex: 4, mergeBodyIndex: 1, dragMerge: true, placement: 'prepend' },
      { bodyIndex: 1.5, mergeBodyIndex: 0, dragMerge: true, placement: 'append' },
      { bodyIndex: 0, mergeBodyIndex: 1, dragMerge: true, placement: 'invalid' },
      { bodyIndex: 1, mergeBodyIndex: 1, dragMerge: true, placement: 'append' },
    ]) {
      const rBad = await dPatch({ baseHash: dm2.contentHash, ...bad });
      assert.equal(rBad.status, 400, `Expected 400 for dragMerge ${JSON.stringify(bad)}, got ${rBad.status}`);
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [20] DOCX lossless paragraph merge (inline OMML + bold + bookmark + spacer removal + EN joiner + bidirectional dragMerge + guards)');
}

async function testDocxBlockMoveLossless(root) {
  const py = detectPython();
  if (!py.ok) {
    console.log('SKIP [21] Python/lxml unavailable for DOCX block move test');
    return;
  }
  const workDir = join(root, 'work_docx_move');
  const dataDir = join(root, 'data_docx_move');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const docxPath = join(workDir, 'move_lossless.docx');
  const mkPy = [
    'import sys, zipfile',
    'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
    'doc = (f\'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>\'',
    ' \'<w:p><w:bookmarkStart w:id="1" w:name="bm1"/><w:r><w:t>第一段</w:t></w:r><m:oMath><m:r><m:t>u=1</m:t></m:r></m:oMath><w:bookmarkEnd w:id="1"/></w:p>\'',
    ' \'<w:p><w:r><w:t>第二段</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>加粗</w:t></w:r><m:oMath><m:r><m:t>v=2</m:t></m:r></m:oMath></w:p>\'',
    ' \'<w:tbl><w:tr><w:tc><w:p><w:r><w:t>H1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>H2</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>A2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>\'',
    ' \'<w:sdt><w:sdtContent><w:p><w:r><w:t>保护目录控件</w:t></w:r></w:p></w:sdtContent></w:sdt>\'',
    ' \'<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>分节末尾段落</w:t></w:r></w:p>\'',
    ' \'<w:sectPr/></w:body></w:document>\')',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:',
    ' z.writestr("[Content_Types].xml", \'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
    ' z.writestr("_rels/.rels", \'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
    ' z.writestr("word/document.xml", doc)',
  ].join('\n');
  assert.equal(spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, docxPath], { encoding: 'utf8', windowsHide: true }).status, 0);

  const srv = await startServer({ port: 0, dataDir, token: 'move_tok_21', registerRuntime: false });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  const move = (payload) => fetch(`${srv.url}/api/docx/patch`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docxPath, op: 'move_block', ...payload }) });
  try {
    const r0 = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    assert.equal(r0.ok && r0.historyCount === 1, true, JSON.stringify(r0));
    assert.equal(r0.docx.blocks[0].movable === true && r0.docx.blocks[0].hasSectPr === false, true);
    assert.equal(r0.docx.blocks[2].type === 'table' && r0.docx.blocks[2].movable === true, true);
    assert.equal(r0.docx.blocks[3].type === 'protected' && r0.docx.blocks[3].movable === false, true);
    assert.equal(r0.docx.blocks[4].hasSectPr === true && r0.docx.blocks[4].movable === false, true);

    const r1 = await (await move({ baseHash: r0.contentHash, bodyIndex: 1, targetBodyIndex: 0, position: 'before' })).json();
    assert.equal(r1.ok && r1.historyCount >= 2, true, JSON.stringify(r1));
    assert.ok(r1.docx.blocks[0].raw.includes('第二段') && r1.docx.blocks[0].raw.includes('<b>加粗</b>') && r1.docx.blocks[0].inlineMaths[0].latex.includes('v=2'));
    assert.ok(r1.docx.blocks[1].raw.includes('第一段') && r1.docx.blocks[1].inlineMaths[0].latex.includes('u=1'));
    const xmlChk = spawnSync(py.command, [...py.prefixArgs, '-c',
      'import sys, zipfile; from lxml import etree; W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; M="{http://schemas.openxmlformats.org/officeDocument/2006/math}"; raw=zipfile.ZipFile(sys.argv[1]).read("word/document.xml"); r=etree.fromstring(raw); ch=list(r.find(f"{W}body")); assert len(ch[0].findall(f"{M}oMath"))==1 and any(run.find(f"{W}rPr/{W}b") is not None for run in ch[0].findall(f"{W}r")); assert len(ch[1].findall(f"{M}oMath"))==1 and ch[1].find(f"{W}bookmarkStart").get(f"{W}name")=="bm1" and ch[1].find(f"{W}bookmarkEnd") is not None',
      docxPath,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(xmlChk.status, 0, xmlChk.stderr || xmlChk.stdout);

    const r2 = await (await move({ baseHash: r1.contentHash, bodyIndex: 2, targetBodyIndex: 0, position: 'before' })).json();
    assert.equal(r2.ok && r2.docx.blocks[0].type === 'table', true, JSON.stringify(r2));
    assert.deepEqual(r2.docx.blocks[0].rows, [['H1', 'H2'], ['A1', 'A2']]);
    assert.ok(r2.docx.blocks[1].raw.includes('第二段') && r2.docx.blocks[2].raw.includes('第一段'));

    const rNoop = await (await move({ baseHash: r2.contentHash, bodyIndex: 0, targetBodyIndex: 1, position: 'before' })).json();
    assert.equal(rNoop.ok && rNoop.noop === true && rNoop.contentHash === r2.contentHash, true, JSON.stringify(rNoop));
    assert.equal(rNoop.historyCount === r2.historyCount && rNoop.historyStamp === r2.historyStamp, true);
    assert.equal(rNoop.docx.blocks[0].type, 'table');

    for (const bad of [
      { bodyIndex: 3, targetBodyIndex: 0, position: 'before' },
      { bodyIndex: 4, targetBodyIndex: 0, position: 'before' },
      { bodyIndex: 0, targetBodyIndex: 5, position: 'after' },
      { bodyIndex: 0, targetBodyIndex: 1, position: 'middle' },
    ]) {
      const rBad = await move({ baseHash: r2.contentHash, ...bad });
      assert.equal(rBad.status, 400, `Expected 400 for ${JSON.stringify(bad)}, got ${rBad.status}`);
    }
  } finally {
    await srv.close();
  }
  console.log('PASS [21] DOCX lossless block move (OMML + bold + bookmark + table + noop + SDT/sectPr/position guards)');
}

async function testZeroRestartHotReload(root) {
  assert.equal(HOT_RELOAD_EXIT_CODE, 75);
  const wDir = join(root, 'hot_watch');
  mkdirSync(wDir, { recursive: true });
  const jsF = join(wDir, 'mod.mjs');
  writeFileSync(jsF, 'export const v = 1;\n', 'utf8');
  let restarts = 0;
  const watcher = startBackendWatcher({
    files: [jsF],
    intervalMs: 60,
    stableTicks: 2,
    onRestart: () => { restarts += 1; },
  });
  try {
    writeFileSync(jsF, 'export const v = (((;\n', 'utf8');
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(restarts, 0, 'Broken JS syntax must NOT trigger hot-reload');
    writeFileSync(jsF, '', 'utf8');
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(restarts, 0, '0-byte truncated JS must NOT trigger hot-reload');
    rmSync(jsF, { force: true });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(restarts, 0, 'Deleted watched JS must NOT trigger hot-reload');
    writeFileSync(jsF, 'export const v = 2;\n', 'utf8');
    for (let i = 0; i < 40 && restarts === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(restarts, 1, 'Valid JS edit must trigger hot-reload once');
  } finally {
    watcher.stop();
  }

  const tmpRepo = join(root, 'hot_mcp_repo');
  const tmpData = join(root, 'hot_mcp_data');
  mkdirSync(join(tmpRepo, 'core'), { recursive: true });
  mkdirSync(tmpData, { recursive: true });
  cpSync(join(REPO, 'mcp'), join(tmpRepo, 'mcp'), { recursive: true });
  cpSync(join(REPO, 'core', 'lib'), join(tmpRepo, 'core', 'lib'), { recursive: true });
  cpSync(join(REPO, 'core', 'public'), join(tmpRepo, 'core', 'public'), { recursive: true });
  const rtPath = join(tmpRepo, 'mcp', 'runtime.mjs');
  const origRt = readFileSync(rtPath, 'utf8');

  const child = spawn(process.execPath, [join(tmpRepo, 'mcp', 'server.mjs')], {
    env: { ...process.env, MD_WORD_PREVIEW_DATA_DIR: tmpData, MD_WORD_PREVIEW_MCP_WATCH_MS: '120' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const msgs = [];
  const waiters = [];
  let lineBuf = '';
  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const ln = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!ln) continue;
      const obj = JSON.parse(ln);
      msgs.push(obj);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(obj)) { const w = waiters.splice(i, 1)[0]; w.res(obj); }
      }
    }
  });
  const waitMsg = (pred, ms = 8000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('MCP hot-reload wait timeout')), ms);
      waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
    });
  };
  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    const initRes = await waitMsg((m) => m.id === 1);
    assert.equal(initRes.result?.capabilities?.tools?.listChanged, true);

    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const l1 = await waitMsg((m) => m.id === 2);
    assert.ok(Array.isArray(l1.result?.tools) && l1.result.tools.length >= 16);

    writeFileSync(rtPath, `${origRt}\nconst broken = (((;\n`, 'utf8');
    await new Promise((r) => setTimeout(r, 320));
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    const lBroken = await waitMsg((m) => m.id === 3);
    assert.equal(lBroken.result?.tools?.length, l1.result.tools.length);

    writeFileSync(rtPath, '', 'utf8');
    await new Promise((r) => setTimeout(r, 320));
    send({ jsonrpc: '2.0', id: 31, method: 'tools/list', params: {} });
    const lEmpty = await waitMsg((m) => m.id === 31);
    assert.equal(lEmpty.result?.tools?.length, l1.result.tools.length);

    rmSync(rtPath, { force: true });
    await new Promise((r) => setTimeout(r, 320));
    send({ jsonrpc: '2.0', id: 32, method: 'tools/list', params: {} });
    const lMissing = await waitMsg((m) => m.id === 32);
    assert.equal(lMissing.result?.tools?.length, l1.result.tools.length);

    writeFileSync(rtPath, origRt.replace('Open a local Markdown (.md) file', '[HOT_RELOAD_OK] Open a local Markdown (.md) file'), 'utf8');
    await waitMsg((m) => m.method === 'notifications/tools/list_changed', 8000);
    send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    const l2 = await waitMsg((m) => m.id === 4);
    const openTool = l2.result.tools.find((t) => t.name === 'open_in_preview');
    assert.ok(openTool && openTool.description.includes('[HOT_RELOAD_OK]'), JSON.stringify(openTool));
  } finally {
    child.stdin.end();
  }
  const exitCode = await new Promise((res) => child.on('close', res));
  assert.equal(exitCode, 0, `MCP server exited with ${exitCode}`);

  // MCP Apps (io.modelcontextprotocol/ui) worker hot-reload: codex-app-shell edit -> resources/list_changed -> fresh HTML + tools/call
  const tmpAppsData = join(root, 'hot_mcp_apps_data');
  mkdirSync(tmpAppsData, { recursive: true });
  const appsSrv = await startServer({ port: 0, mode: 'standalone', token: 'hot-apps-tok', dataDir: tmpAppsData, registerRuntime: true });
  try {
    const appsChild = spawn(process.execPath, [join(tmpRepo, 'mcp', 'server.mjs')], {
      env: { ...process.env, MD_WORD_PREVIEW_DATA_DIR: tmpAppsData, MD_WORD_PREVIEW_PORT: String(appsSrv.port), MD_WORD_PREVIEW_MCP_WATCH_MS: '120' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const appsMsgs = [];
    const appsWaiters = [];
    let appsBuf = '';
    appsChild.stdout.on('data', (chunk) => {
      appsBuf += chunk.toString('utf8');
      let nl;
      while ((nl = appsBuf.indexOf('\n')) >= 0) {
        const ln = appsBuf.slice(0, nl).trim();
        appsBuf = appsBuf.slice(nl + 1);
        if (!ln) continue;
        const obj = JSON.parse(ln);
        appsMsgs.push(obj);
        for (let i = appsWaiters.length - 1; i >= 0; i--) {
          if (appsWaiters[i].pred(obj)) { const w = appsWaiters.splice(i, 1)[0]; w.res(obj); }
        }
      }
    });
    const waitApps = (pred, ms = 8000) => {
      const hit = appsMsgs.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('MCP Apps hot-reload wait timeout')), ms);
        appsWaiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
      });
    };
    const sendApps = (o) => appsChild.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      sendApps({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2026-01-26', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } },
      });
      const initApps = await waitApps((m) => m.id === 1);
      assert.equal(initApps.result?.capabilities?.resources?.listChanged, true);

      sendApps({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'ui://paper-pane/file-v5' } });
      const htmlBefore = (await waitApps((m) => m.id === 2)).result?.contents?.[0]?.text || '';
      assert.ok(htmlBefore.includes('codexHostLayout') && !htmlBefore.includes('/*HOT_CODEX_SHELL_OK*/'));

      const shellPath = join(tmpRepo, 'mcp', 'codex-app-shell.mjs');
      const origShell = readFileSync(shellPath, 'utf8');
      writeFileSync(shellPath, origShell.replace("const hostLayoutCss = '", "const hostLayoutCss = '/*HOT_CODEX_SHELL_OK*/"), 'utf8');
      await waitApps((m) => m.method === 'notifications/resources/list_changed', 8000);

      sendApps({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://paper-pane/file-v5' } });
      const htmlAfter = (await waitApps((m) => m.id === 3)).result?.contents?.[0]?.text || '';
      assert.ok(htmlAfter.includes('/*HOT_CODEX_SHELL_OK*/'), 'Swapped MCP Apps worker must serve updated codex-app-shell HTML');

      sendApps({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'paperpane_rpc_fetch', arguments: { method: 'GET', path: '/health' } } });
      const rpcAfter = (await waitApps((m) => m.id === 4)).result;
      assert.equal(rpcAfter.isError, false, JSON.stringify(rpcAfter));
      assert.equal(rpcAfter.structuredContent.status, 200);
      assert.equal(JSON.parse(rpcAfter.structuredContent.bodyText).ok, true);
    } finally {
      appsChild.stdin.end();
    }
    const appsExit = await new Promise((res) => appsChild.on('close', res));
    assert.equal(appsExit, 0, `MCP Apps server exited with ${appsExit}`);
  } finally {
    await appsSrv.close({ forceAllConnections: true });
  }

  const srv = await startServer({ port: 0, mode: 'standalone', token: 'hot-sse-tok', dataDir: tmpData, registerRuntime: false });
  const srvPort = srv.port;
  try {
    const preloadTxt = await (await fetch(`${srv.url}/preload.js`)).text();
    assert.ok(preloadTxt.includes('sessionStorage') && preloadTxt.includes('__mdwp_tok__'), 'UNIVERSAL_PRELOAD must persist token across reload');
    const ctrl = new AbortController();
    const sseResp = await fetch(`${srv.url}/api/events?token=hot-sse-tok`, { signal: ctrl.signal });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const dec = new TextDecoder();
    let sseText = '';
    const readUntil = async (needle) => {
      const dl = Date.now() + 5000;
      while (!sseText.includes(needle) && Date.now() < dl) {
        const { value, done } = await reader.read();
        if (done) break;
        sseText += dec.decode(value, { stream: true });
      }
      assert.ok(sseText.includes(needle), `Missing SSE ${needle} in: ${sseText}`);
    };
    await readUntil('event: hello');
    assert.ok(sseText.includes('"assetVersion"'), sseText);
    srv.notifyRestarting('hot-reload');
    await readUntil('event: server-restarting');
    ctrl.abort();
    setTimeout(() => { srv.close({ forceAllConnections: true }).catch(() => {}); }, 120);
    const srv2 = await startServer({ port: srvPort, mode: 'standalone', token: 'hot-sse-tok', dataDir: tmpData, registerRuntime: false, retryBind: true });
    try {
      assert.equal(srv2.port, srvPort);
    } finally {
      await srv2.close({ forceAllConnections: true });
    }
  } finally {
    await srv.close({ forceAllConnections: true });
  }
  console.log('PASS [22] Zero-restart hot reload (MCP Worker swap + list_changed + syntax guard + hot-reload.mjs + SSE restart/hello)');
}

async function testActiveContextAndMcpTool(root) {
  const workDir = join(root, 'ctx_work');
  const dataDir = join(root, 'ctx_data');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const docA = join(workDir, 'chapter_a.md');
  const docB = join(workDir, 'chapter_b.md');
  writeFileSync(docA, '# 第一章\n\n这是用来测试划选同步的段落 $x=1$。\n', 'utf8');
  writeFileSync(docB, '# 第二章\n\n另一份文档内容。\n', 'utf8');

  const tok = 'ctx-sec-tok';
  const hdr = { 'Content-Type': 'application/json', 'X-Sidecar-Token': tok };
  const srv = await startServer({ port: 0, mode: 'standalone', token: tok, dataDir, file: docA, registerRuntime: true });
  try {
    assert.equal((await fetch(`${srv.url}/api/context`)).status, 401);
    assert.equal((await fetch(`${srv.url}/api/context`, { method: 'POST', headers: hdr, body: JSON.stringify({ filePath: join(dataDir, 'secret.md') }) })).status, 403);
    assert.equal((await fetch(`${srv.url}/api/context`, { method: 'POST', headers: hdr, body: JSON.stringify({ filePath: `${docA}\0bad` }) })).status, 400);

    const postRes = await (await fetch(`${srv.url}/api/context`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        filePath: docA,
        fileName: 'chapter_a.md',
        docKind: 'md',
        mode: 'paper',
        selection: '测试划选同步的段落' + 'A'.repeat(3000),
        selectionBlock: { idx: 1, bodyIndex: 2, anchor: 'blk_ctx1', blockType: 'paragraph', startLine: 3, endLine: 3, raw: '这是用来测试划选同步的段落 $x=1$。', draftText: 'should_strip' },
        editingBlock: { idx: 1, bodyIndex: 2, anchor: 'blk_ctx1', blockType: 'paragraph', startLine: 3, endLine: 3, raw: '原文', draftText: '草稿中' },
        viewportBlock: { idx: 0, bodyIndex: 0, anchor: 'blk_h1', blockType: 'heading', startLine: 1, endLine: 1, raw: '# 第一章' },
        openBlockCount: 2,
        openFigureCount: 1,
        pendingProposalCount: 3,
        host: 'agy',
      }),
    })).json();
    assert.equal(postRes.ok, true, JSON.stringify(postRes));
    assert.equal(postRes.context.selection.length, 2400);
    assert.equal('draftText' in postRes.context.selectionBlock, false);
    assert.equal(postRes.context.editingBlock.draftText, '草稿中');

    const mcpLive = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_active_context', arguments: {} } }) + '\n',
    ]);
    assert.equal(mcpLive.code, 0, mcpLive.stderr);
    const callLine = mcpLive.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((m) => m.id === 2);
    const liveOut = JSON.parse(callLine.result.content[0].text);
    assert.equal(liveOut.ok && liveOut.syncedLive && liveOut.hasLiveContext, true, JSON.stringify(liveOut));
    assert.equal(liveOut.context.selectionBlock.bodyIndex, 2);
    assert.ok(liveOut.context.selectionBlock.raw.includes('$x=1$'));
    assert.equal(liveOut.context.pendingProposalCount, 3);

    await fetch(`${srv.url}/api/open-file`, { method: 'POST', headers: hdr, body: JSON.stringify({ path: docB }) });
    const afterSwitch = await (await fetch(`${srv.url}/api/context`, { headers: hdr })).json();
    assert.equal(afterSwitch.context.selection, '', 'Switching file via /api/open-file must clear stale selection');
    assert.equal(afterSwitch.context.selectionBlock, null);
  } finally {
    await srv.close({ forceAllConnections: true });
  }

  const mcpOff = await runMcpRaw(dataDir, [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_active_context', arguments: {} } }) + '\n',
  ]);
  assert.equal(mcpOff.code, 0, mcpOff.stderr);
  const offLine = mcpOff.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((m) => m.id === 2);
  const offOut = JSON.parse(offLine.result.content[0].text);
  assert.equal(offOut.ok === true && offOut.syncedLive === false && offOut.hasLiveContext === false, true, JSON.stringify(offOut));

  // Multi-instance Codex loopback priority: mcpAppsEnabled selects 3789-3793 even when a non-Codex server is newer
  const { createServer: createNetServer } = await import('node:net');
  const { executeTool } = await import('../mcp/runtime.mjs');
  let codexPort = 0;
  for (const p of [3789, 3790, 3791, 3792, 3793]) {
    const free = await new Promise((resP) => {
      const s = createNetServer();
      s.once('error', () => resP(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resP(true)));
    });
    if (free) { codexPort = p; break; }
  }
  const multiDataDir = join(root, 'ctx_multi_data');
  mkdirSync(multiDataDir, { recursive: true });
  const codexSrv = await startServer({ port: codexPort, mode: 'standalone', token: 'ctx-codex-tok', dataDir: multiDataDir, file: docA, registerRuntime: true });
  let otherSrv = null;
  const prevEnv = {
    dataDir: process.env.MD_WORD_PREVIEW_DATA_DIR,
    port: process.env.MD_WORD_PREVIEW_PORT,
    apps: process.env.MD_WORD_PREVIEW_MCP_APPS,
  };
  try {
    await fetch(`${codexSrv.url}/api/context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': codexSrv.token },
      body: JSON.stringify({ filePath: docA, docKind: 'md', mode: 'paper', selection: 'codex-loopback-selection', host: 'codex-app' }),
    });
    await new Promise((r) => setTimeout(r, 35));
    otherSrv = await startServer({ port: 0, mode: 'vscode', token: 'ctx-other-tok', dataDir: multiDataDir, file: docB, registerRuntime: true });
    assert.ok(![3789, 3790, 3791, 3792, 3793].includes(otherSrv.port), `Expected non-Codex port, got ${otherSrv.port}`);
    await fetch(`${otherSrv.url}/api/context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': otherSrv.token },
      body: JSON.stringify({ filePath: docB, docKind: 'md', mode: 'paper', selection: 'other-newer-selection', host: 'agy' }),
    });

    process.env.MD_WORD_PREVIEW_DATA_DIR = multiDataDir;
    delete process.env.MD_WORD_PREVIEW_MCP_APPS;
    if (codexPort > 0) delete process.env.MD_WORD_PREVIEW_PORT;
    else process.env.MD_WORD_PREVIEW_PORT = String(codexSrv.port);

    const directCodex = await executeTool('get_active_context', {}, null, { mcpAppsEnabled: true });
    assert.equal(directCodex.ok && directCodex.syncedLive && directCodex.context.selection === 'codex-loopback-selection', true, JSON.stringify(directCodex));
    assert.equal(resolve(directCodex.context.filePath), resolve(docA));

    const directOther = await executeTool('get_active_context', {}, null, { mcpAppsEnabled: false });
    assert.equal(directOther.ok && directOther.syncedLive && directOther.context.selection === 'other-newer-selection', true, JSON.stringify(directOther));

    const stdioCodex = await runMcpRaw(multiDataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-01-26', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_active_context', arguments: {} } }) + '\n',
    ], codexPort > 0 ? { MD_WORD_PREVIEW_PORT: '' } : { MD_WORD_PREVIEW_PORT: String(codexSrv.port) });
    assert.equal(stdioCodex.code, 0, stdioCodex.stderr);
    const stdioCtx = JSON.parse(stdioCodex.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((m) => m.id === 2).result.content[0].text);
    assert.equal(stdioCtx.ok && stdioCtx.syncedLive && stdioCtx.context.selection === 'codex-loopback-selection', true, JSON.stringify(stdioCtx));

    await codexSrv.close({ forceAllConnections: true });
    const fallbackCtx = await executeTool('get_active_context', {}, null, { mcpAppsEnabled: true });
    assert.equal(fallbackCtx.ok && fallbackCtx.syncedLive && fallbackCtx.context.selection === 'other-newer-selection', true, JSON.stringify(fallbackCtx));
  } finally {
    if (prevEnv.dataDir === undefined) delete process.env.MD_WORD_PREVIEW_DATA_DIR;
    else process.env.MD_WORD_PREVIEW_DATA_DIR = prevEnv.dataDir;
    if (prevEnv.port === undefined) delete process.env.MD_WORD_PREVIEW_PORT;
    else process.env.MD_WORD_PREVIEW_PORT = prevEnv.port;
    if (prevEnv.apps === undefined) delete process.env.MD_WORD_PREVIEW_MCP_APPS;
    else process.env.MD_WORD_PREVIEW_MCP_APPS = prevEnv.apps;
    await codexSrv.close({ forceAllConnections: true }).catch(() => {});
    if (otherSrv) await otherSrv.close({ forceAllConnections: true }).catch(() => {});
  }
  console.log('PASS [23] Live sidebar selection/block context sync (/api/context security + MCP get_active_context live/offline/multi-instance)');
}

async function testDocxTableMathAndFormulaAudit(root) {
  const py = detectPython();
  if (!py.ok) {
    console.log('SKIP [24] Python/lxml unavailable for DOCX table math & formula audit test');
    return;
  }
  const workDir = join(root, 'work_docx_audit24');
  const dataDir = join(root, 'data_docx_audit24');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const docxPath = join(workDir, 'formula_audit24.docx');
  const mkPy = [
    'import sys, zipfile',
    'W="http://schemas.openxmlformats.org/wordprocessingml/2006/main"; M="http://schemas.openxmlformats.org/officeDocument/2006/math"',
    'om_lam = "<m:oMath><m:sSub><m:e><m:r><m:t>λ</m:t></m:r></m:e><m:sub><m:r><m:t>m</m:t></m:r></m:sub></m:sSub></m:oMath>"',
    'om_x0 = "<m:oMath><m:sSub><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sub><m:r><m:t>0</m:t></m:r></m:sub></m:sSub><m:r><m:t>=1</m:t></m:r></m:oMath>"',
    'om_cfull = "<m:oMath><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:rPr><m:sty m:val=\\"p\\"/></m:rPr><m:t>full</m:t></m:r></m:sub></m:sSub><m:r><m:t>∈ </m:t></m:r><m:sSup><m:e><m:r><m:t>ℝ</m:t></m:r></m:e><m:sup><m:r><m:t>M</m:t></m:r></m:sup></m:sSup></m:oMath>"',
    'doc = (f\'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>\'',
    ' f\'<w:tbl><w:tr><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>符号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>说明</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p>{om_lam}</w:p></w:tc><w:tc><w:p><w:r><w:t>权重参数</w:t></w:r></w:p></w:tc></w:tr></w:tbl>\'',
    ' \'<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>RMSE</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0.12</w:t></w:r></w:p></w:tc></w:tr></w:tbl>\'',
    ' f\'<w:p><w:r><w:t>参考公式 </w:t></w:r>{om_x0}<w:r><w:t> 与 </w:t></w:r>{om_cfull}<w:r><w:t>，预算为 $100 and $200。</w:t></w:r></w:p>\'',
    ' \'<w:p><m:oMathPara><m:oMath><m:r><m:t>E=mc</m:t></m:r><m:sSup><m:e><m:r><m:t>2</m:t></m:r></m:e><m:sup><m:r><m:t>k</m:t></m:r></m:sup></m:sSup></m:oMath></m:oMathPara></w:p>\'',
    ' \'</w:body></w:document>\')',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:',
    ' z.writestr("[Content_Types].xml", \'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
    ' z.writestr("_rels/.rels", \'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
    ' z.writestr("word/document.xml", doc)',
  ].join('\n');
  const mkRes = spawnSync(py.command, [...py.prefixArgs, '-c', mkPy, docxPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(mkRes.status, 0, mkRes.stderr);

  const srv = await startServer({ port: 0, mode: 'standalone', dataDir, token: 'audit_tok_24', registerRuntime: true });
  const hdr = { 'X-Sidecar-Token': srv.token, 'Content-Type': 'application/json' };
  const callMcp = async (name, args = {}) => {
    const out = await runMcpRaw(dataDir, [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
    ]);
    assert.equal(out.code, 0, out.stderr);
    const parsed = JSON.parse(out.stdout.trim());
    assert.equal(parsed.result?.isError, false, JSON.stringify(parsed));
    return JSON.parse(parsed.result.content[0].text);
  };
  try {
    // 1. parse_docx: math table has cellHtmlRows with <math and data-math-src; plain table omits cellHtmlRows
    const rOpen = await (await fetch(`${srv.url}/api/file?path=${encodeURIComponent(docxPath)}`, { headers: hdr })).json();
    assert.equal(rOpen.ok, true, JSON.stringify(rOpen));
    const [mathTbl, plainTbl, inlineP, dispMath] = rOpen.docx.blocks;
    assert.equal(mathTbl.type === 'table' && Array.isArray(mathTbl.cellHtmlRows), true, JSON.stringify(mathTbl));
    const flatHtml = mathTbl.cellHtmlRows.flat().join(' ');
    assert.ok(flatHtml.includes('<math') && flatHtml.includes('data-math-src='), flatHtml);
    assert.equal(plainTbl.type === 'table' && !Object.prototype.hasOwnProperty.call(plainTbl, 'cellHtmlRows'), true, JSON.stringify(plainTbl));

    // 2. MCP read_docx_blocks: compact inlineMaths [{ idx, latex }] + mathEditable/latex without bulky XML/cellHtmlRows
    const mcpRead = await callMcp('read_docx_blocks', { file_path: docxPath });
    const [mTbl, , mInlineP, mDisp] = mcpRead.blocks;
    assert.equal('cellHtmlRows' in mTbl, false, JSON.stringify(mTbl));
    assert.equal(Array.isArray(mInlineP.inlineMaths) && mInlineP.inlineMaths.length === 2, true, JSON.stringify(mInlineP));
    for (const im of mInlineP.inlineMaths) assert.deepEqual(Object.keys(im).sort(), ['idx', 'latex']);
    assert.ok(mInlineP.inlineMaths[1].latex.includes('\\in') && mInlineP.inlineMaths[1].latex.includes('\\mathbb{R}'), JSON.stringify(mInlineP.inlineMaths));
    assert.equal(mDisp.type === 'math' && mDisp.mathEditable === true && Boolean(mDisp.latex), true, JSON.stringify(mDisp));
    assert.equal('ommlXml' in mDisp || 'mathml' in mDisp || 'htmlPreview' in mInlineP, false, JSON.stringify({ mDisp, mInlineP }));

    // 3. /api/context & MCP get_active_context preserve sanitized inlineMaths & latex
    const postCtx = await (await fetch(`${srv.url}/api/context`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        filePath: docxPath, fileName: 'formula_audit24.docx', docKind: 'docx', mode: 'paper',
        selection: '参考公式',
        selectionBlock: { idx: 2, bodyIndex: inlineP.bodyIndex, anchor: 'blk_fa_p', blockType: 'paragraph', startLine: 2, endLine: 2, raw: inlineP.raw, inlineMaths: [{ idx: 1, latex: mInlineP.inlineMaths[0].latex, ommlXml: '<strip/>' }, { idx: 2, latex: mInlineP.inlineMaths[1].latex }] },
        viewportBlock: { idx: 3, bodyIndex: dispMath.bodyIndex, anchor: 'blk_fa_m', blockType: 'math', startLine: 3, endLine: 3, raw: dispMath.raw, latex: dispMath.latex },
      }),
    })).json();
    assert.equal(postCtx.ok, true, JSON.stringify(postCtx));
    assert.deepEqual(postCtx.context.selectionBlock.inlineMaths, mInlineP.inlineMaths);
    assert.equal(postCtx.context.viewportBlock.latex, dispMath.latex);
    const mcpCtx = await callMcp('get_active_context', {});
    assert.equal(mcpCtx.ok && mcpCtx.syncedLive && mcpCtx.hasLiveContext, true, JSON.stringify(mcpCtx));
    assert.deepEqual(mcpCtx.context.selectionBlock.inlineMaths, mInlineP.inlineMaths);
    assert.equal(mcpCtx.context.viewportBlock.latex, dispMath.latex);
    // 4. Submit inline-math audit proposal + standalone display math proposal -> clear-stale keeps BOTH live (0 cleared)
    const pInline = await (await fetch(`${srv.url}/api/proposals/submit`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        mdPath: docxPath, targetKind: 'block', bodyIndex: inlineP.bodyIndex,
        baseText: inlineP.raw,
        proposedText: inlineP.raw.replace('⟦公式2⟧', '$C_{\\mathrm{full}}$'),
        rationale: '将公式2简化为 $C_{\\mathrm{full}}$，保持公式1与预算原文不变',
        workerLabel: '主对话', ticketId: 'FA1',
      }),
    })).json();
    const pDisp = await (await fetch(`${srv.url}/api/proposals/submit`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        mdPath: docxPath, targetKind: 'block', bodyIndex: dispMath.bodyIndex,
        baseText: `$$${dispMath.latex}$$`,
        proposedText: '$$\\alpha + \\beta$$',
        rationale: '更新独立公式为 $\\alpha + \\beta$',
        workerLabel: '主对话', ticketId: 'FA2',
      }),
    })).json();
    assert.equal(pInline.ok && pDisp.ok, true, JSON.stringify({ pInline, pDisp }));

    const clrRes = await (await fetch(`${srv.url}/api/proposals/clear-stale`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({ path: docxPath, clearOrphanTags: true }),
    })).json();
    assert.equal(clrRes.ok && clrRes.clearedCount === 0 && clrRes.remainingPending === 2, true, JSON.stringify(clrRes));

    // 5. Accept BOTH via accept-all with mathmlFallbacksById + verify native <m:oMath>, untouched ⟦公式1⟧, literal $100 and $200, and in-place display math
    const mmlCFull = '<math xmlns="http://www.w3.org/1998/Math/MathML"><msub><mi>C</mi><mtext>full</mtext></msub></math>';
    const mmlAlphaBeta = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>α</mi><mo>+</mo><mi>β</mi></mrow></math>';
    const accAll = await (await fetch(`${srv.url}/api/proposals/accept-all`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        path: docxPath,
        mathmlFallbacksById: {
          [pInline.proposal.id]: { 'C_{\\mathrm{full}}': mmlCFull },
          [pDisp.proposal.id]: { '\\alpha + \\beta': mmlAlphaBeta },
        },
      }),
    })).json();
    assert.equal(accAll.ok && accAll.applied.length === 2 && accAll.conflicts.length === 0, true, JSON.stringify(accAll));
    const afterBlocks = accAll.latestDoc.docx.blocks;
    const afterInline = afterBlocks[2];
    const afterDisp = afterBlocks[3];
    assert.equal(afterInline.inlineMaths.length, 2, JSON.stringify(afterInline));
    assert.ok(afterInline.inlineMaths[0].latex.includes('x') && afterInline.inlineMaths[0].latex.includes('0') && afterInline.inlineMaths[0].latex.includes('1'), JSON.stringify(afterInline.inlineMaths[0]));
    assert.ok(afterInline.inlineMaths[1].latex.includes('C') && afterInline.inlineMaths[1].latex.includes('full') && !afterInline.inlineMaths[1].latex.includes('\\in'), JSON.stringify(afterInline.inlineMaths[1]));
    assert.ok(afterInline.raw.includes('$100 and $200'), `Currency literal must stay untouched: ${afterInline.raw}`);
    assert.ok(afterDisp.latex.includes('\\alpha') && afterDisp.latex.includes('\\beta'), JSON.stringify(afterDisp));

    const xmlVerify = spawnSync(py.command, [...py.prefixArgs, '-c',
      'import sys, zipfile; from lxml import etree; W="{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"; M="{http://schemas.openxmlformats.org/officeDocument/2006/math}"; root=etree.fromstring(zipfile.ZipFile(sys.argv[1]).read("word/document.xml")); ps=root.findall(f"{W}body/{W}p"); oms=ps[0].findall(f"{M}oMath"); assert len(oms)==2, len(oms); assert "full" in "".join(oms[1].itertext()) and "$100 and $200" in "".join(ps[0].itertext()); dp=ps[1].find(f"{M}oMathPara/{M}oMath"); assert dp is not None and "α" in "".join(dp.itertext()) and "β" in "".join(dp.itertext())',
      docxPath,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(xmlVerify.status, 0, xmlVerify.stderr || xmlVerify.stdout);

    // 5b. Single /api/proposals/accept with mathmlFallbacks + pure offline MathML->OMML check (no Pandoc)
    const pDisp2 = await (await fetch(`${srv.url}/api/proposals/submit`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        mdPath: docxPath, targetKind: 'block', bodyIndex: afterDisp.bodyIndex,
        baseText: `$$${afterDisp.latex}$$`, proposedText: '$$\\gamma + \\delta$$',
        rationale: '单条 accept 回退测试', workerLabel: '主对话',
      }),
    })).json();
    const accOne = await (await fetch(`${srv.url}/api/proposals/accept`, {
      method: 'POST', headers: hdr,
      body: JSON.stringify({
        id: pDisp2.proposal.id,
        mathmlFallbacks: { '\\gamma + \\delta': '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow><mi>γ</mi><mo>+</mo><mi>δ</mi></mrow></math>' },
      }),
    })).json();
    assert.equal(accOne.ok && accOne.docx.blocks[3].latex.includes('\\gamma') && accOne.docx.blocks[3].latex.includes('\\delta'), true, JSON.stringify(accOne));
    const offChk = spawnSync(py.command, [...py.prefixArgs, '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); from docx_math import compile_inline_latex_tokens, latex_to_omml\n' +
      't, ex, n = compile_inline_latex_tokens("保留 ⟦公式1⟧ 与 $C_{\\\\mathrm{full}}$ 预算 $100 and $200", mathml_fallbacks={"C_{\\\\mathrm{full}}": sys.argv[2]}, latex_to_omml_fn=lambda l, display=False, mathml_fallback="": latex_to_omml(l, display=display, mathml_fallback=mathml_fallback, find_pandoc_exe=lambda: ""))\n' +
      'assert n == 1 and "⟦公式1⟧" in t and "$100 and $200" in t and any("<m:oMath" in v and "full" in v for v in ex.values()), (t, ex, n)',
      join(REPO, 'core', 'engine'), mmlCFull,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(offChk.status, 0, offChk.stderr || offChk.stdout);
  } finally {
    await srv.close();
  }
  console.log('PASS [24] DOCX table cell OMML HTML + inline/display formula audit proposals & offline OMML accept');
}

async function testPythonSmartProbeAndFallbackApi(root) {
  const unitRun = spawnSync(process.execPath, ['--test', join(REPO, 'tests', 'python_smart_probe.test.mjs')], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    env: { ...process.env, MD_WORD_PREVIEW_TEST_TMP: root },
  });
  assert.equal(unitRun.status, 0, `python_smart_probe.test.mjs failed:\n${unitRun.stdout}\n${unitRun.stderr}`);

  const { buildCodexAppShellHtml } = await import('../mcp/codex-app-shell.mjs');
  const shellHtml = buildCodexAppShellHtml({ surface: 'file' });
  assert.ok(shellHtml.includes('data-inlined="/python-env-ui.js"') && shellHtml.includes('id="pythonEnvBanner"'), 'Codex shell missing inlined python-env-ui.js or banner');

  const realPy = detectPython();
  const dataDir = join(root, 'py_probe_data');
  const workDir = join(root, 'py_probe_work');
  const stubDir = join(root, 'fake_bin', 'Microsoft', 'WindowsApps');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, 'python.exe'), '', 'utf8');
  const sampleDocx = join(workDir, 'probe_sample.docx');
  writeFileSync(sampleDocx, readFileSync(join(REPO, 'tests', 'fixtures', 'sample_paper.docx')));

  const tok = 'py-probe-tok-999';
  const childEnv = { ...process.env, MD_WORD_PREVIEW_DATA_DIR: dataDir, MD_WORD_PREVIEW_NO_AUTO_PYTHON: '1', PATH: stubDir };
  delete childEnv.MD_WORD_PREVIEW_PYTHON;
  delete childEnv.Path;
  const child = spawn(process.execPath, [
    join(REPO, 'core', 'server.mjs'), '--host', '127.0.0.1', '--port', '0',
    '--mode', 'test', '--token', tok, '--data-dir', dataDir, '--no-registry',
  ], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let baseUrl = '';
  let stderrBuf = '';
  child.stderr.on('data', (c) => { stderrBuf += c.toString('utf8'); });
  try {
    baseUrl = await new Promise((resolveUrl, rejectUrl) => {
      let buf = '';
      const timer = setTimeout(() => rejectUrl(new Error(`Probe server startup timeout: ${stderrBuf}`)), 12000);
      child.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const m = buf.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (m) { clearTimeout(timer); resolveUrl(m[1]); }
      });
      child.once('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`Probe server exited ${code}: ${stderrBuf}`)); });
    });

    const hdr = { 'X-Sidecar-Token': tok, 'Content-Type': 'application/json' };
    const boot = await (await fetch(`${baseUrl}/api/bootstrap`, { headers: { 'X-Sidecar-Token': tok } })).json();
    assert.equal(boot.capabilities.python, false, JSON.stringify(boot.capabilities));
    assert.equal(boot.capabilities.pythonIssue, 'missing_python', JSON.stringify(boot.capabilities));

    const rDocFail = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(sampleDocx)}`, { headers: { 'X-Sidecar-Token': tok } });
    const dDocFail = await rDocFail.json();
    assert.equal(rDocFail.status, 503, JSON.stringify(dDocFail));
    assert.equal(dDocFail.code, 'PYTHON_MISSING', JSON.stringify(dDocFail));

    const insideDataPy = join(dataDir, process.platform === 'win32' ? 'python.exe' : 'python3');
    writeFileSync(insideDataPy, '', 'utf8');
    const badPaths = [
      join(stubDir, 'python.exe'),
      join(root, 'cmd.exe'),
      join(root, 'missing_python.exe'),
      insideDataPy,
      'relative/python3',
      ...(process.platform === 'win32' ? ['\\\\attacker\\share\\python.exe', '\\\\?\\C:\\Python312\\python.exe'] : []),
    ];
    for (const badPath of badPaths) {
      const rBad = await fetch(`${baseUrl}/api/python/configure`, { method: 'POST', headers: hdr, body: JSON.stringify({ action: 'set', pythonPath: badPath }) });
      assert.equal(rBad.status, 400, `Expected 400 for ${badPath}, got ${rBad.status}`);
    }
    const rBadAct = await fetch(`${baseUrl}/api/python/configure`, { method: 'POST', headers: hdr, body: JSON.stringify({ action: 'unknown', pythonPath: insideDataPy }) });
    assert.equal(rBadAct.status, 400, 'Unknown action must return 400');
    const rStateBad = await fetch(`${baseUrl}/api/state`, { method: 'POST', headers: hdr, body: JSON.stringify({ pythonPath: join(root, 'cmd.exe') }) });
    assert.equal(rStateBad.status, 400, 'POST /api/state must reject invalid pythonPath');

    if (realPy.ok && realPy.executable) {
      const rSet = await fetch(`${baseUrl}/api/python/configure`, {
        method: 'POST', headers: hdr, body: JSON.stringify({ action: 'set', pythonPath: `"${realPy.executable}"` }),
      });
      const dSet = await rSet.json();
      assert.equal(rSet.status, 200, JSON.stringify(dSet));
      assert.equal(dSet.capabilities.python, true, JSON.stringify(dSet));
      assert.equal(dSet.capabilities.pythonSource, 'state', JSON.stringify(dSet));
      const savedState = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'));
      assert.equal(savedState.pythonPath, dSet.pythonPath);

      if (dSet.capabilities.lxml) {
        const rDocOk = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(sampleDocx)}`, { headers: { 'X-Sidecar-Token': tok } });
        const dDocOk = await rDocOk.json();
        assert.equal(rDocOk.status, 200, JSON.stringify(dDocOk));
        assert.equal(dDocOk.docKind, 'docx');
        assert.ok(Array.isArray(dDocOk.docx?.blocks) && dDocOk.docx.blocks.length > 0);
      }

      const rClr = await fetch(`${baseUrl}/api/python/configure`, { method: 'POST', headers: hdr, body: JSON.stringify({ action: 'clear', pythonPath: '' }) });
      const dClr = await rClr.json();
      assert.equal(rClr.status, 200, JSON.stringify(dClr));
      assert.equal(dClr.capabilities.python, false, JSON.stringify(dClr));
    }
  } finally {
    try { child.kill(); } catch {}
  }
  console.log('PASS [25] Smart Python probe + WindowsApps filter + capability scoring + state.json API + AGY sync anti-overwrite');
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'mdwp-composite-'));
  try {
    await testMcpChaosAndLock(root);
    await testSpecialCharsSecurityAndScan(root);
    await testCliAppCleanReuse(root);
    await testUnpackedVsixMockHost(root);
    await testSecurityHardeningAndBlockTags(root);
    await testLatexSupport(root);
    await testHistoryVaultAndPreAiProtection(root);
    await testDocxSurgicalEditingAndFormatLock(root);
    await testLatexTemplateImportAndExport(root);
    await testSubagentProposalQueueAndDropResolution(root);
    await testWordCompatAndFormatParserRegressions(root);
    await testInlineMathDocxAndDirectDispatchBridge(root);
    await testDocxSoftUnlockAndOnboardingAssets(root);
    await testPartialRevertHistoryGovernanceAndMainChatProposal(root);
    await testAgentModelDiscoveryCustomAndDispatch(root);
    await testProgressBookmarkAndDocxOmmlCopyPaste(root);
    await testProposalSupersedeDismissAndClearStale(root);
    await testCodexMcpAppsAndPluginBundle(root);
    await testDocxFormulaEditingAndLatexToOmml(root);
    await testDocxParagraphMergeLossless(root);
    await testDocxBlockMoveLossless(root);
    await testZeroRestartHotReload(root);
    await testActiveContextAndMcpTool(root);
    await testDocxTableMathAndFormulaAudit(root);
    await testPythonSmartProbeAndFallbackApi(root);
    console.log('ALL_COMPOSITE_SUITE_PASSED!');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('COMPOSITE_SUITE_FAILED:', err);
  process.exit(1);
});
