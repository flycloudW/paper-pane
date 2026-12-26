#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPython } from '../../../core/lib/env.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = resolve(__dirname, '..');
const REPO_ROOT = resolve(EXT_DIR, '..', '..');
const CORE_SRC = join(REPO_ROOT, 'core');
const DIST_DIR = join(REPO_ROOT, 'dist');

function escXml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildContentTypesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".mjs" ContentType="application/javascript"/>
  <Default Extension=".py" ContentType="text/x-python"/>
  <Default Extension=".html" ContentType="text/html"/>
  <Default Extension=".css" ContentType="text/css"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".woff2" ContentType="font/woff2"/>
  <Default Extension=".woff" ContentType="font/woff"/>
  <Default Extension=".ttf" ContentType="font/ttf"/>
  <Default Extension=".txt" ContentType="text/plain"/>
  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>
</Types>\n`;
}

function buildVsixManifest(pkg) {
  const tags = Array.isArray(pkg.keywords) ? pkg.keywords.join(',') : '';
  const cats = Array.isArray(pkg.categories) ? pkg.categories.join(',') : 'Other';
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escXml(pkg.name)}" Version="${escXml(pkg.version)}" Publisher="${escXml(pkg.publisher || pkg.name)}" />
    <DisplayName>${escXml(pkg.displayName || pkg.name)}</DisplayName>
    <Description xml:space="preserve">${escXml(pkg.description || '')}</Description>
    <Tags>${escXml(tags)}</Tags>
    <Categories>${escXml(cats)}</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escXml((pkg.engines && pkg.engines.vscode) || '^1.85.0')}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
  </Assets>
</PackageManifest>\n`;
}

const SKIP_NAMES = new Set(['__pycache__', 'cache', 'history', 'staged_assets', 'node_modules', '.git', 'state.json', 'figure-tags.json', 'block-tags.json', 'bookmarks.json', 'proposals.json', 'runtime.json']);

function escapeRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeCopyFilter(baseDir) {
  return (srcPath) => {
    const rel = relative(baseDir, srcPath);
    if (!rel) return true;
    const parts = rel.split(/[\\/]/);
    return !parts.some((p) => SKIP_NAMES.has(p)) && !srcPath.endsWith('.pyc') && !srcPath.endsWith('.lock') && !srcPath.endsWith('.tmp');
  };
}

function main() {
  const pkg = JSON.parse(readFileSync(join(EXT_DIR, 'package.json'), 'utf8'));
  const stageDir = join(DIST_DIR, '_vsix_stage');
  const extStage = join(stageDir, 'extension');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(extStage, { recursive: true });

  writeFileSync(join(stageDir, '[Content_Types].xml'), buildContentTypesXml(), 'utf8');
  writeFileSync(join(stageDir, 'extension.vsixmanifest'), buildVsixManifest(pkg), 'utf8');

  for (const rel of ['package.json', 'README.md', 'media', 'src']) {
    const src = join(EXT_DIR, rel);
    if (existsSync(src)) cpSync(src, join(extStage, rel), { recursive: true, filter: makeCopyFilter(EXT_DIR) });
  }
  for (const topDoc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const src = join(REPO_ROOT, topDoc);
    if (existsSync(src)) cpSync(src, join(extStage, topDoc));
  }
  cpSync(CORE_SRC, join(extStage, 'core'), { recursive: true, filter: makeCopyFilter(CORE_SRC) });

  const outVsix = join(DIST_DIR, `${pkg.name}-${pkg.version}.vsix`);
  const staleVsixRe = new RegExp(`^${escapeRegex(pkg.name)}-.*\\.vsix$`);
  if (existsSync(DIST_DIR)) {
    for (const ent of readdirSync(DIST_DIR, { withFileTypes: true })) {
      if (ent.isFile() && staleVsixRe.test(ent.name)) {
        rmSync(join(DIST_DIR, ent.name), { force: true });
      }
    }
  }
  rmSync(outVsix, { force: true });

  const py = detectPython();
  if (!py.ok) throw new Error('打包 .vsix 需要可用 Python (zipfile)');
  const zipCode = [
    'import os, sys, zipfile',
    'src, out = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
    '    for root, _, files in os.walk(src):',
    '        for fn in sorted(files):',
    '            full = os.path.join(root, fn)',
    '            arc = os.path.relpath(full, src).replace(os.sep, "/")',
    '            zf.write(full, arc)',
    'print(out)',
  ].join('\n');
  const r = spawnSync(py.command, [...py.prefixArgs, '-c', zipCode, stageDir, outVsix], {
    encoding: 'utf8', windowsHide: true,
  });
  rmSync(stageDir, { recursive: true, force: true });
  if (r.status !== 0 || !existsSync(outVsix)) {
    throw new Error(`打包 .vsix 失败: ${r.stderr || r.stdout}`);
  }
  console.log(`[build-vsix] Built standalone VSIX: ${outVsix}`);
}

main();
