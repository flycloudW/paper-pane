#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TARGET_DIRS = ['core', 'mcp', 'adapters', 'scripts'];
const SKIP_DIRS = new Set(['vendor', 'node_modules', 'tests', '.git']);

function collectJsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      collectJsFiles(join(dir, ent.name), out);
    } else if ((ent.isFile() || ent.isSymbolicLink()) && /\.(?:m?js)$/i.test(ent.name)) {
      out.push(join(dir, ent.name));
    }
  }
  return out;
}

const files = [];
for (const sub of TARGET_DIRS) {
  collectJsFiles(join(REPO_ROOT, sub), files);
}

const failures = [];
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (res.error || res.status !== 0) {
    const detail = (res.stderr && res.stderr.trim())
      || (res.error && res.error.message)
      || `exit ${res.status}`;
    failures.push({ file: relative(REPO_ROOT, file), detail });
  }
}

if (failures.length > 0) {
  for (const f of failures) {
    console.error(`[check-syntax] FAIL: ${f.file}\n${f.detail}`);
  }
  console.error(`[check-syntax] ${failures.length}/${files.length} JS/MJS file(s) failed syntax check.`);
  process.exit(1);
}

console.log(`[check-syntax] OK: ${files.length} JS/MJS files checked.`);
