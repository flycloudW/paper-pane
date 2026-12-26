import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const DEFAULT_DATA_DIR_ERROR = '禁止通过文档接口访问插件内部数据目录';

export function assertNoUnsafePath(rawPath) {
  const raw = String(rawPath ?? '');
  const trimmed = raw.trim();
  if (raw.includes('\0') || /^[\\/]{2}[?.][\\/]/.test(trimmed)) {
    throw Object.assign(new Error('禁止使用扩展设备路径或空字节路径'), { statusCode: 400 });
  }
  return trimmed;
}

export function resolveRealWithParent(absPath) {
  const trimmed = assertNoUnsafePath(absPath);
  let cur = resolve(trimmed);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''));
    cur = parent;
  }
  let realBase = cur;
  try { realBase = realpathSync(cur); } catch {}
  const out = tail.length ? resolve(realBase, ...tail) : realBase;
  assertNoUnsafePath(out);
  return out;
}

export function assertOutsideDataDir(absPath, dataDirOrOpts = {}, legacyMsg = '') {
  const trimmed = assertNoUnsafePath(absPath);
  const abs = resolve(trimmed);
  let dataDir = '';
  let dataDirReal = '';
  let errorMessage = DEFAULT_DATA_DIR_ERROR;

  if (typeof dataDirOrOpts === 'string') {
    dataDir = dataDirOrOpts;
    if (legacyMsg) errorMessage = String(legacyMsg);
  } else if (dataDirOrOpts && typeof dataDirOrOpts === 'object') {
    if (typeof dataDirOrOpts.dataDir === 'string') dataDir = dataDirOrOpts.dataDir;
    if (typeof dataDirOrOpts.dataDirReal === 'string') dataDirReal = dataDirOrOpts.dataDirReal;
    if (typeof dataDirOrOpts.errorMessage === 'string' && dataDirOrOpts.errorMessage) {
      errorMessage = dataDirOrOpts.errorMessage;
    }
  }

  const resolvedDataDir = dataDirReal || resolveRealWithParent(dataDir);
  const cmp = resolveRealWithParent(abs);
  const baseCmp = process.platform === 'win32' ? resolvedDataDir.toLowerCase() : resolvedDataDir;
  const targetCmp = process.platform === 'win32' ? cmp.toLowerCase() : cmp;
  const rel = relative(baseCmp, targetCmp);
  const isOutside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!rel || !isOutside) {
    throw Object.assign(new Error(errorMessage), { statusCode: 403 });
  }
  return abs;
}
