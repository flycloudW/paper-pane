import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { computeBlockAnchor, listBlockTags, loadBlockTags, makeBlockSnippet, normalizeBlockRaw, saveBlockTags, upsertBlockTag } from './block-tags.mjs';
import { atomicWriteFileSync } from './env.mjs';
import {
  assertDocPath, cleanAssetRelPath, isDocxPath, listFigureTags, loadFigureTags,
  normPathKey, readFileRetrySync, resolveFigureAbs, saveFigureTags, withFileLock,
} from './figure-tags.mjs';

const MAX_PROPOSALS = 400;
const MAX_STAGED_IMAGE_BYTES = 25 * 1024 * 1024;
const ALLOWED_IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp']);
const IMG_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml; charset=utf-8', '.bmp': 'image/bmp',
};
const PROPOSAL_ID_RE = /^p_[a-z0-9]+_[a-f0-9]{6}$/;
const STAGED_IMAGE_NAME_RE = /^p_[a-z0-9]+_[a-f0-9]{6}\.(?:png|jpe?g|gif|webp|svg|bmp)$/i;

function unlinkStagedImageSafe(stagedDir, stagedImageName) {
  if (!stagedDir || !stagedImageName) return;
  const safeName = basename(String(stagedImageName));
  if (!STAGED_IMAGE_NAME_RE.test(safeName)) return;
  try { unlinkSync(join(stagedDir, safeName)); } catch {}
}

function makeProposalId() {
  return `p_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

export function loadProposals(storePath, { strict = false } = {}) {
  try {
    if (!existsSync(storePath)) return {};
    const parsed = JSON.parse(readFileRetrySync(storePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    if (strict) throw new Error('proposals.json 格式损坏');
    return {};
  } catch (err) {
    if (strict) throw Object.assign(new Error(`读取 ${basename(storePath)} 失败: ${err.message}`), { statusCode: 500 });
    return {};
  }
}

function saveProposalsUnlocked(storePath, stagedDir, allMap) {
  const entries = Object.entries(allMap);
  if (entries.length > MAX_PROPOSALS) {
    entries.sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')));
    const dropped = entries.slice(MAX_PROPOSALS);
    for (const [id, item] of dropped) {
      if (item && item.status === 'pending_review') continue;
      delete allMap[id];
      if (item && item.stagedImageName && stagedDir) {
        unlinkStagedImageSafe(stagedDir, item.stagedImageName);
      }
    }
  }
  atomicWriteFileSync(storePath, JSON.stringify(allMap, null, 2), 'utf8');
}

function stageCandidateImage(stagedDir, id, sourceImagePath) {
  const abs = resolve(String(sourceImagePath || '').trim());
  if (!existsSync(abs)) throw Object.assign(new Error(`找不到候选图片: ${abs}`), { statusCode: 404 });
  const real = realpathSync(abs);
  const st = statSync(real);
  if (!st.isFile()) throw Object.assign(new Error('候选图片路径不是文件'), { statusCode: 400 });
  if (st.size > MAX_STAGED_IMAGE_BYTES) throw Object.assign(new Error('候选图片体积超过 25MB 上限'), { statusCode: 413 });
  const ext = extname(real).toLowerCase();
  if (!ALLOWED_IMG_EXTS.has(ext)) throw Object.assign(new Error(`不支持的候选图片格式: ${ext}`), { statusCode: 400 });
  mkdirSync(stagedDir, { recursive: true });
  const stagedName = `${id}${ext}`;
  copyFileSync(real, join(stagedDir, stagedName));
  return stagedName;
}

export function submitProposal(storePath, stagedDir, payload = {}) {
  const mdAbs = assertDocPath(payload.mdPath);
  const targetKind = String(payload.targetKind || 'block').trim().toLowerCase();
  if (targetKind !== 'block' && targetKind !== 'figure') {
    throw Object.assign(new Error('targetKind 必须为 block 或 figure'), { statusCode: 400 });
  }
  const mdKey = normPathKey(mdAbs);
  let anchor = String(payload.anchor || '').trim();
  const baseText = String(payload.baseText ?? payload.rawText ?? '');
  const proposedText = typeof payload.proposedText === 'string' ? payload.proposedText : '';
  const bodyIndex = Number.isInteger(Number(payload.bodyIndex)) && payload.bodyIndex !== '' && payload.bodyIndex !== null && payload.bodyIndex !== undefined
    ? Number(payload.bodyIndex) : -1;
  let relSrc = '';
  let targetAbsPath = '';

  if (targetKind === 'block') {
    if (!anchor && baseText) anchor = computeBlockAnchor(baseText, Number.isInteger(payload.occurrence) ? payload.occurrence : 0);
    if (!anchor && bodyIndex < 0) throw Object.assign(new Error('段落提案缺少 anchor / baseText / bodyIndex'), { statusCode: 400 });
    if (!proposedText.trim()) throw Object.assign(new Error('段落提案缺少 proposedText'), { statusCode: 400 });
  } else {
    if (isDocxPath(mdAbs)) {
      throw Object.assign(new Error('Word 内嵌图暂不支持直接替换提案，请先导出或单独替换后在 Word 中更新'), { statusCode: 400 });
    }
    const rawRel = String(payload.relSrc || '').trim();
    if (!rawRel || isAbsolute(rawRel) || /^[A-Za-z]:/.test(rawRel)) {
      throw Object.assign(new Error('插图提案的 relSrc 必须为相对路径'), { statusCode: 400 });
    }
    const resolved = resolveFigureAbs(mdAbs, rawRel);
    relSrc = resolved.rel;
    targetAbsPath = resolved.absPath;
    const tgtExt = extname(targetAbsPath).toLowerCase();
    if (!ALLOWED_IMG_EXTS.has(tgtExt)) {
      throw Object.assign(new Error(`插图提案目标必须为图片文件（收到: ${tgtExt || '无扩展名'}）`), { statusCode: 400 });
    }
    if (!payload.proposedImagePath) throw Object.assign(new Error('插图提案缺少 proposedImagePath'), { statusCode: 400 });
  }

  const id = makeProposalId();
  const stagedImageName = targetKind === 'figure' ? stageCandidateImage(stagedDir, id, payload.proposedImagePath) : '';
  if (targetKind === 'figure' && extname(stagedImageName).toLowerCase() !== extname(targetAbsPath).toLowerCase()) {
    unlinkStagedImageSafe(stagedDir, stagedImageName);
    throw Object.assign(new Error(`候选新图格式 (${extname(stagedImageName)}) 与原图 (${extname(targetAbsPath)}) 不一致`), { statusCode: 400 });
  }
  const now = new Date().toISOString();

  try {
    return withFileLock(storePath, () => {
      const all = loadProposals(storePath, { strict: true });
      let prevFeedback = [];
      let nextRound = 1;
      const superseded = [];
      for (const item of Object.values(all)) {
        if (!item || normPathKey(item.mdPath) !== mdKey || item.targetKind !== targetKind) continue;
        const sameTarget = targetKind === 'block'
          ? ((anchor && item.anchor === anchor) || (bodyIndex >= 0 && item.bodyIndex === bodyIndex))
          : (normPathKey(item.targetAbsPath || '') === normPathKey(targetAbsPath));
        if (!sameTarget) continue;
        if (Array.isArray(item.feedbackHistory) && item.feedbackHistory.length >= prevFeedback.length) {
          prevFeedback = [...item.feedbackHistory];
        }
        if (Number(item.round) >= nextRound) nextRound = Number(item.round) + 1;
        if (item.status === 'pending_review') {
          item.status = 'superseded';
          item.updatedAt = now;
          if (item.stagedImageName && stagedDir) {
            unlinkStagedImageSafe(stagedDir, item.stagedImageName);
            item.stagedImageName = '';
          }
          superseded.push({
            id: item.id,
            targetKind: item.targetKind,
            anchor: item.anchor || '',
            relSrc: item.relSrc || '',
            targetAbsPath: item.targetAbsPath || '',
          });
        }
      }
      const rationale = String(payload.rationale || '').trim().slice(0, 800);
      const entry = {
        id,
        mdPath: mdAbs,
        targetKind,
        anchor: anchor || (bodyIndex >= 0 ? `docx_b${bodyIndex}` : ''),
        bodyIndex,
        relSrc,
        targetAbsPath,
        status: 'pending_review',
        ticketId: String(payload.ticketId || '').trim().slice(0, 32),
        workerLabel: String(payload.workerLabel || '子代理').trim().slice(0, 64),
        rationale,
        baseText,
        proposedText,
        stagedImageName,
        role: String(payload.role || '').trim(),
        feedbackHistory: prevFeedback.slice(-20),
        round: nextRound,
        createdAt: now,
        updatedAt: now,
      };
      all[id] = entry;
      saveProposalsUnlocked(storePath, stagedDir, all);
      const pendingCount = Object.values(all).filter((x) => x && normPathKey(x.mdPath) === mdKey && x.status === 'pending_review').length;
      return { proposal: entry, pendingCount, superseded, storePath };
    });
  } catch (err) {
    if (stagedImageName && stagedDir) {
      unlinkStagedImageSafe(stagedDir, stagedImageName);
    }
    throw err;
  }
}

export function listProposals(storePath, { filePath = '', status = '' } = {}) {
  const all = loadProposals(storePath);
  const fKey = filePath ? normPathKey(filePath) : '';
  const stFilter = String(status || '').trim().toLowerCase();
  const items = [];
  for (const item of Object.values(all)) {
    if (!item || typeof item !== 'object') continue;
    if (fKey && (!item.mdPath || normPathKey(item.mdPath) !== fKey)) continue;
    if (stFilter && item.status !== stFilter) continue;
    items.push(item);
  }
  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const pendingCount = items.filter((x) => x.status === 'pending_review').length;
  return { items, pendingCount, storePath };
}

export function getProposalById(storePath, id) {
  const cleanId = String(id || '').trim();
  if (!PROPOSAL_ID_RE.test(cleanId)) throw Object.assign(new Error('非法提案 ID'), { statusCode: 400 });
  const all = loadProposals(storePath);
  const item = all[cleanId];
  if (!item) throw Object.assign(new Error(`未找到提案: ${cleanId}`), { statusCode: 404 });
  return item;
}

export function markProposalStatus(storePath, stagedDir, id, nextStatus, extra = {}) {
  const cleanId = String(id || '').trim();
  if (!PROPOSAL_ID_RE.test(cleanId)) throw Object.assign(new Error('非法提案 ID'), { statusCode: 400 });
  return withFileLock(storePath, () => {
    const all = loadProposals(storePath, { strict: true });
    const item = all[cleanId];
    if (!item) throw Object.assign(new Error(`未找到提案: ${cleanId}`), { statusCode: 404 });
    if (nextStatus === 'dismissed' && item.status !== 'pending_review') {
      throw Object.assign(new Error(`仅待验收提案可忽略（当前状态: ${item.status}）`), { statusCode: 400 });
    }
    item.status = nextStatus;
    item.updatedAt = new Date().toISOString();
    Object.assign(item, extra);
    if (nextStatus === 'dismissed' && item.stagedImageName) {
      unlinkStagedImageSafe(stagedDir, item.stagedImageName);
      item.stagedImageName = '';
    }
    saveProposalsUnlocked(storePath, stagedDir, all);
    return { proposal: item };
  });
}

export function rejectProposal(storePath, stagedDir, id, feedback = '') {
  const cleanId = String(id || '').trim();
  if (!PROPOSAL_ID_RE.test(cleanId)) throw Object.assign(new Error('非法提案 ID'), { statusCode: 400 });
  const fb = String(feedback || '').trim().slice(0, 800);
  return withFileLock(storePath, () => {
    const all = loadProposals(storePath, { strict: true });
    const item = all[cleanId];
    if (!item) throw Object.assign(new Error(`未找到提案: ${cleanId}`), { statusCode: 404 });
    if (item.status !== 'pending_review') {
      throw Object.assign(new Error(`仅待验收提案可打回（当前状态: ${item.status}）`), { statusCode: 400 });
    }
    item.status = 'rejected';
    item.updatedAt = new Date().toISOString();
    if (!Array.isArray(item.feedbackHistory)) item.feedbackHistory = [];
    if (fb) item.feedbackHistory.push({ role: 'user', text: fb, round: item.round || 1, ts: item.updatedAt });
    saveProposalsUnlocked(storePath, stagedDir, all);
    return { proposal: item };
  });
}

export function appendProposalFeedback(storePath, stagedDir, id, role, text) {
  const cleanId = String(id || '').trim();
  if (!PROPOSAL_ID_RE.test(cleanId)) throw Object.assign(new Error('非法提案 ID'), { statusCode: 400 });
  const msg = String(text || '').trim().slice(0, 800);
  if (!msg) throw Object.assign(new Error('反馈内容不能为空'), { statusCode: 400 });
  return withFileLock(storePath, () => {
    const all = loadProposals(storePath, { strict: true });
    const item = all[cleanId];
    if (!item) throw Object.assign(new Error(`未找到提案: ${cleanId}`), { statusCode: 404 });
    if (!Array.isArray(item.feedbackHistory)) item.feedbackHistory = [];
    item.feedbackHistory.push({
      role: role === 'user' ? 'user' : 'agent',
      text: msg,
      round: item.round || 1,
      ts: new Date().toISOString(),
    });
    item.feedbackHistory = item.feedbackHistory.slice(-20);
    item.updatedAt = new Date().toISOString();
    saveProposalsUnlocked(storePath, stagedDir, all);
    return { proposal: item };
  });
}

export function readStagedImage(storePath, stagedDir, id) {
  const item = getProposalById(storePath, id);
  if (!item.stagedImageName) throw Object.assign(new Error('该提案无暂存候选图片'), { statusCode: 404 });
  const safeName = basename(item.stagedImageName);
  const full = resolve(stagedDir, safeName);
  if (!existsSync(full)) throw Object.assign(new Error('暂存候选图片已不存在'), { statusCode: 404 });
  const rootReal = realpathSync(stagedDir);
  const fullReal = realpathSync(full);
  const rel = relative(rootReal, fullReal);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw Object.assign(new Error('非法暂存图片路径'), { statusCode: 403 });
  }
  const st = lstatSync(fullReal);
  if (!st.isFile() || st.size > MAX_STAGED_IMAGE_BYTES) throw Object.assign(new Error('暂存候选图片异常或超限'), { statusCode: 400 });
  const ext = extname(safeName).toLowerCase();
  if (!ALLOWED_IMG_EXTS.has(ext)) throw Object.assign(new Error('非法图片类型'), { statusCode: 400 });
  return { path: fullReal, ext, mime: IMG_MIME[ext] || 'application/octet-stream', buffer: readFileRetrySync(fullReal, null) };
}

const IMG_LINE_RE = /^!\[[^\]]*\]\((<[^>]+>|(?:[^()]|\([^)]*\))+?)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const LIST_LINE_RE = /^\s*(?:[-*+]\s+|\d+\.\s+)/;

function isMdBoundary(lines, i) {
  const t = (lines[i] || '').trim();
  if (!t) return true;
  if (/^#{1,6}\s+/.test(t) || /^```/.test(t) || t.startsWith('$$') || IMG_LINE_RE.test(t)) return true;
  if (/^(?:---|\*\*\*|___)\s*$/.test(t) || t.startsWith('>') || LIST_LINE_RE.test(lines[i])) return true;
  if (t.includes('|') && TABLE_SEP_RE.test(lines[i + 1] || '')) return true;
  return false;
}

function parseMdBlocksLite(text) {
  const lines = String(text || '').split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t) { i++; continue; }
    const start = i;
    if (/^```/.test(t)) {
      if (t.length >= 6 && t.slice(3).includes('```')) i++;
      else { i++; while (i < lines.length && !/^```/.test(lines[i].trim())) i++; if (i < lines.length) i++; }
    } else if (t.startsWith('$$')) {
      if (t.length >= 4 && t.endsWith('$$')) i++;
      else { i++; while (i < lines.length && !lines[i].trim().endsWith('$$')) i++; if (i < lines.length) i++; }
    } else if (/^#{1,6}\s+/.test(t) || /^(?:---|\*\*\*|___)\s*$/.test(t) || IMG_LINE_RE.test(t)) {
      i++;
    } else if (t.includes('|') && TABLE_SEP_RE.test(lines[i + 1] || '')) {
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) i++;
    } else if (t.startsWith('>')) {
      i++;
      while (i < lines.length && lines[i].trim().startsWith('>')) i++;
    } else if (LIST_LINE_RE.test(lines[i])) {
      i++;
      while (i < lines.length && lines[i].trim() && (LIST_LINE_RE.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) i++;
    } else {
      i++;
      while (i < lines.length && !isMdBoundary(lines, i)) i++;
    }
    blocks.push({ startLine: start, endLine: i - 1, raw: lines.slice(start, i).join('\n') });
  }
  const counts = new Map();
  for (const b of blocks) {
    const base = computeBlockAnchor(b.raw, 0);
    const occ = counts.get(base) || 0;
    counts.set(base, occ + 1);
    b.anchor = occ > 0 ? `${base}#${occ}` : base;
  }
  return { blocks, lines };
}

export function locateAndSpliceTextBlock(fullText, { anchor = '', baseText = '', proposedText = '' }) {
  const src = String(fullText ?? '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const nextRaw = String(proposedText ?? '').replace(/\r\n/g, '\n');
  const { blocks, lines } = parseMdBlocksLite(src);

  const computePostAnchor = (nextText, targetStartLine) => {
    const post = parseMdBlocksLite(nextText).blocks;
    const exact = post.find((b) => b.startLine === targetStartLine);
    return exact ? exact.anchor : computeBlockAnchor(nextRaw, 0);
  };

  const hit = anchor ? blocks.find((b) => b.anchor === anchor) : null;
  if (hit) {
    if (baseText && normalizeBlockRaw(hit.raw) !== normalizeBlockRaw(baseText)) {
      return { ok: false, error: '原段落内容与提案基准文本不一致，已中止采纳以防误覆盖' };
    }
    const rep = nextRaw.split('\n');
    const outLines = [...lines];
    outLines.splice(hit.startLine, hit.endLine - hit.startLine + 1, ...rep);
    const nextText = outLines.join(eol);
    return {
      ok: true, nextText, newAnchor: computePostAnchor(nextText, hit.startLine), newSnippet: makeBlockSnippet(nextRaw),
      startLine: hit.startLine + 1, endLine: hit.startLine + rep.length,
    };
  }

  const baseNorm = normalizeBlockRaw(baseText);
  if (baseNorm.length >= 4 && !anchor.includes('#')) {
    const blkHits = blocks.filter((b) => normalizeBlockRaw(b.raw) === baseNorm);
    if (blkHits.length === 1) {
      const b = blkHits[0];
      const rep = nextRaw.split('\n');
      const outLines = [...lines];
      outLines.splice(b.startLine, b.endLine - b.startLine + 1, ...rep);
      const nextText = outLines.join(eol);
      return {
        ok: true, nextText, newAnchor: computePostAnchor(nextText, b.startLine), newSnippet: makeBlockSnippet(nextRaw),
        startLine: b.startLine + 1, endLine: b.startLine + rep.length,
      };
    }
    const needleLines = String(baseText || '').replace(/\r\n/g, '\n').split('\n');
    while (needleLines.length && !needleLines[0].trim()) needleLines.shift();
    while (needleLines.length && !needleLines[needleLines.length - 1].trim()) needleLines.pop();
    if (needleLines.length > 0) {
      const matches = [];
      for (let i = 0; i <= lines.length - needleLines.length; i++) {
        let same = true;
        for (let j = 0; j < needleLines.length; j++) {
          if (lines[i + j].trim() !== needleLines[j].trim()) { same = false; break; }
        }
        if (same) matches.push(i);
      }
      if (matches.length === 1) {
        const idx = matches[0];
        const rep = nextRaw.split('\n');
        const outLines = [...lines];
        outLines.splice(idx, needleLines.length, ...rep);
        const nextText = outLines.join(eol);
        return {
          ok: true, nextText, newAnchor: computePostAnchor(nextText, idx), newSnippet: makeBlockSnippet(nextRaw),
          startLine: idx + 1, endLine: idx + rep.length,
        };
      }
    }
  }
  return { ok: false, conflict: true, error: '原段落已被手动改动或无法唯一定位，已中止自动落盘以防误覆盖' };
}


const IMG_EXT_SUFFIX_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i;
const TEX_SIGNAL_RE = /\\(?:documentclass|usepackage|section|subsection|subsubsection|chapter|begin\{|end\{|includegraphics)\b/;
const TEX_MATH_ENVS = new Set([
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*',
  'multline', 'multline*', 'eqnarray', 'eqnarray*', 'flalign', 'flalign*',
]);
const TEX_BLOCK_ENVS = new Set([
  'figure', 'figure*', 'table', 'table*', 'tabular', 'tabular*', 'longtable',
  'itemize', 'enumerate', 'description', 'abstract', 'quote', 'quotation',
  'verbatim', 'lstlisting', 'minted',
]);
const TEX_META_CMD_RE = /^(?:\\(?:begin|end)\{document\}|\\(?:documentclass|usepackage|RequirePackage|title|author|date|thanks|institute|affiliation|maketitle|tableofcontents|listoffigures|listoftables|bibliography|bibliographystyle|addbibresource|printbibliography|newcommand|renewcommand|DeclareMathOperator|newtheorem|geometry|hypersetup|graphicspath|setlength|pagestyle|thispagestyle|input|include|appendix|clearpage|newpage|vspace|hspace|noindent)\b)/;
const TEX_HEADING_RE = /^\\(chapter|section|subsection|subsubsection|paragraph)\*?(?:\s*\[[^\]]*\])?\s*\{/;

function normRelKey(rel) {
  return cleanAssetRelPath(rel).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function isFigureLive(relSrc, liveFigRels) {
  if (liveFigRels == null) return true;
  const target = normRelKey(relSrc);
  if (!target) return false;
  const exact = new Set();
  const stems = new Set();
  const extless = new Set();
  for (const r of liveFigRels) {
    const k = normRelKey(r);
    if (!k) continue;
    exact.add(k);
    stems.add(k.replace(IMG_EXT_SUFFIX_RE, ''));
    if (!IMG_EXT_SUFFIX_RE.test(k)) extless.add(k);
  }
  if (exact.has(target)) return true;
  if (!IMG_EXT_SUFFIX_RE.test(target) && stems.has(target)) return true;
  if (IMG_EXT_SUFFIX_RE.test(target) && extless.has(target.replace(IMG_EXT_SUFFIX_RE, ''))) return true;
  return false;
}

function buildLiveFigureAbsSet(mdAbs, liveFigRels) {
  if (liveFigRels == null) return null;
  const absSet = new Set();
  for (const r of liveFigRels) {
    const raw = String(r || '').trim();
    if (!raw) continue;
    try {
      const resolved = resolveFigureAbs(mdAbs, raw);
      if (resolved && resolved.absPath) absSet.add(normPathKey(resolved.absPath));
    } catch {}
  }
  return absSet;
}

function isFigureLiveWithAbs(mdAbs, relSrc, absPath, liveFigRels, liveFigAbs) {
  if (liveFigRels == null) return true;
  if (isFigureLive(relSrc, liveFigRels)) return true;
  if (!liveFigAbs || liveFigAbs.size === 0) return false;
  if (absPath && liveFigAbs.has(normPathKey(absPath))) return true;
  if (relSrc) {
    try {
      const resolved = resolveFigureAbs(mdAbs, relSrc);
      if (resolved && resolved.absPath && liveFigAbs.has(normPathKey(resolved.absPath))) return true;
    } catch {}
  }
  return false;
}

function isTexBoundaryLite(lines, i) {
  const t = (lines[i] || '').trim();
  if (!t || t.startsWith('%')) return true;
  if (TEX_HEADING_RE.test(t) || TEX_META_CMD_RE.test(t)) return true;
  if (t.startsWith('$$') || t.startsWith('\\[') || /^\\includegraphics(?:\s*\[[^\]]*\])?\s*\{/.test(t)) return true;
  const bm = t.match(/^\\begin\{([a-zA-Z*]+)\}/);
  return Boolean(bm && (TEX_MATH_ENVS.has(bm[1]) || TEX_BLOCK_ENVS.has(bm[1])));
}

function parseTexBlocksLite(text) {
  const lines = String(text || '').split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t) { i++; continue; }
    const start = i;
    const bm = t.match(/^\\begin\{([a-zA-Z*]+)\}/);
    if (t.startsWith('%')) {
      i++; while (i < lines.length && lines[i].trim().startsWith('%')) i++;
    } else if (bm && (TEX_MATH_ENVS.has(bm[1]) || TEX_BLOCK_ENVS.has(bm[1]))) {
      const endTok = `\\end{${bm[1]}}`;
      if (!t.includes(endTok)) { i++; while (i < lines.length && !lines[i].includes(endTok)) i++; }
      if (i < lines.length) i++;
    } else if (t.startsWith('\\[')) {
      if (!t.includes('\\]')) { i++; while (i < lines.length && !lines[i].includes('\\]')) i++; }
      if (i < lines.length) i++;
    } else if (t.startsWith('$$')) {
      if (t.length >= 4 && t.endsWith('$$')) i++;
      else { i++; while (i < lines.length && !lines[i].trim().endsWith('$$')) i++; if (i < lines.length) i++; }
    } else if (TEX_HEADING_RE.test(t) || /^\\includegraphics(?:\s*\[[^\]]*\])?\s*\{/.test(t)) {
      i++;
    } else if (TEX_META_CMD_RE.test(t)) {
      i++; while (i < lines.length && lines[i].trim() && (TEX_META_CMD_RE.test(lines[i].trim()) || lines[i].trim().startsWith('%'))) i++;
    } else {
      i++; while (i < lines.length && !isTexBoundaryLite(lines, i)) i++;
    }
    blocks.push({ raw: lines.slice(start, i).join('\n') });
  }
  const counts = new Map();
  for (const b of blocks) {
    const base = computeBlockAnchor(b.raw, 0);
    const occ = counts.get(base) || 0;
    counts.set(base, occ + 1);
    b.anchor = occ > 0 ? `${base}#${occ}` : base;
  }
  return blocks;
}

export function collectLiveTextBlockSignatures(fullText, { isTex = false } = {}) {
  const src = String(fullText ?? '');
  const anchors = new Set();
  const baseNorms = new Set();
  const addBlocks = (blks) => {
    for (const b of blks) {
      if (!b) continue;
      if (b.anchor) anchors.add(b.anchor);
      const norm = normalizeBlockRaw(b.raw);
      if (norm) baseNorms.add(norm);
    }
  };
  addBlocks(parseMdBlocksLite(src).blocks);
  if (isTex || TEX_SIGNAL_RE.test(src)) {
    addBlocks(parseTexBlocksLite(src));
    const blankChunks = src.split(/\r?\n\s*\r?\n/);
    const chunkCounts = new Map();
    for (const ch of blankChunks) {
      const norm = normalizeBlockRaw(ch);
      if (!norm) continue;
      baseNorms.add(norm);
      const base = computeBlockAnchor(ch, 0);
      const occ = chunkCounts.get(base) || 0;
      chunkCounts.set(base, occ + 1);
      anchors.add(occ > 0 ? `${base}#${occ}` : base);
    }
  }
  return { anchors, baseNorms };
}

function isEscapedAt(s, idx) {
  let bs = 0;
  for (let k = idx - 1; k >= 0 && s[k] === '\\'; k--) bs += 1;
  return (bs % 2) === 1;
}

function hasUnescapedSeq(s, seq) {
  let pos = 0;
  while (pos <= s.length - seq.length) {
    const hit = s.indexOf(seq, pos);
    if (hit < 0) return false;
    if (!isEscapedAt(s, hit)) return true;
    pos = hit + 1;
  }
  return false;
}

export function stripDisplayMathDelimiters(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 4) {
    if (s.startsWith('$$') && s.endsWith('$$') && !isEscapedAt(s, s.length - 2)) {
      const inner = s.slice(2, -2);
      if (!hasUnescapedSeq(inner, '$$')) return inner.trim();
    }
    if (s.startsWith('\\[') && s.endsWith('\\]') && !isEscapedAt(s, s.length - 2)) {
      const inner = s.slice(2, -2);
      if (!hasUnescapedSeq(inner, '\\]')) return inner.trim();
    }
  }
  return s;
}

export function collectLiveDocxSignatures(parsedDocx) {
  const anchors = new Set();
  const baseNorms = new Set();
  const bodyIndices = new Map();
  const figRels = new Set();
  const occCounts = new Map();
  const blks = (parsedDocx && Array.isArray(parsedDocx.blocks)) ? parsedDocx.blocks : [];
  for (const b of blks) {
    if (!b || typeof b !== 'object') continue;
    const raw = String(b.raw || '');
    const base = computeBlockAnchor(raw, 0);
    const occ = occCounts.get(base) || 0;
    occCounts.set(base, occ + 1);
    anchors.add(occ > 0 ? `${base}#${occ}` : base);
    const norm = normalizeBlockRaw(raw);
    if (norm) baseNorms.add(norm);
    const mathLatex = b.type === 'math' && typeof b.latex === 'string' ? stripDisplayMathDelimiters(b.latex) : '';
    const mathNorm = mathLatex ? normalizeBlockRaw(mathLatex) : '';
    if (mathNorm) {
      baseNorms.add(mathNorm);
      anchors.add(computeBlockAnchor(mathLatex, 0));
      anchors.add(computeBlockAnchor(`$$${mathLatex}$$`, 0));
      anchors.add(computeBlockAnchor(`$$\n${mathLatex}\n$$`, 0));
      anchors.add(computeBlockAnchor(`\\[${mathLatex}\\]`, 0));
    }
    if (Number.isInteger(b.bodyIndex) && b.bodyIndex >= 0) {
      if (mathNorm && mathNorm !== norm) {
        bodyIndices.set(b.bodyIndex, new Set([norm, mathNorm].filter(Boolean)));
      } else {
        bodyIndices.set(b.bodyIndex, norm);
      }
      anchors.add(`docx_b${b.bodyIndex}`);
    }
    if (b.imageRel) figRels.add(normRelKey(b.imageRel));
  }
  return { anchors, baseNorms, bodyIndices, figRels };
}

function lookupBodyNorm(liveBodyIndices, bodyIndex) {
  if (!liveBodyIndices || !Number.isInteger(bodyIndex) || bodyIndex < 0) return { hit: false, norm: null };
  const wrapVal = (v) => {
    if (v === null || v === undefined) return null;
    if (v instanceof Set) return v;
    if (Array.isArray(v)) return new Set(v.map((x) => String(x ?? '')));
    return String(v);
  };
  if (liveBodyIndices instanceof Map) {
    return liveBodyIndices.has(bodyIndex) ? { hit: true, norm: wrapVal(liveBodyIndices.get(bodyIndex)) } : { hit: false, norm: null };
  }
  if (liveBodyIndices instanceof Set) {
    return liveBodyIndices.has(bodyIndex) ? { hit: true, norm: null } : { hit: false, norm: null };
  }
  if (typeof liveBodyIndices === 'object' && Object.prototype.hasOwnProperty.call(liveBodyIndices, String(bodyIndex))) {
    return { hit: true, norm: wrapVal(liveBodyIndices[String(bodyIndex)]) };
  }
  return { hit: false, norm: null };
}

export function clearStaleProposals(storePath, stagedDir, {
  filePath, clearAllPending = false,
  liveAnchors = null, liveBaseNorms = null, liveBodyIndices = null, liveFigRels = null,
} = {}) {
  const mdAbs = assertDocPath(filePath);
  const mdKey = normPathKey(mdAbs);
  const docxMode = isDocxPath(mdAbs);
  const liveFigAbs = buildLiveFigureAbsSet(mdAbs, liveFigRels);
  const now = new Date().toISOString();

  const isProposalLive = (item) => {
    if (item.targetKind === 'figure') {
      return isFigureLiveWithAbs(mdAbs, item.relSrc, item.targetAbsPath, liveFigRels, liveFigAbs);
    }
    const anchor = String(item.anchor || '').trim();
    const baseNorm = normalizeBlockRaw(item.baseText || '');
    const baseMathNorm = docxMode ? normalizeBlockRaw(stripDisplayMathDelimiters(item.baseText || '')) : '';
    const hasDupSuffix = anchor.includes('#');
    if (docxMode) {
      if (liveBodyIndices == null && liveAnchors == null && liveBaseNorms == null) return true;
      const matchesNorm = (targetNorm) => {
        if (targetNorm === null) return true;
        if (targetNorm instanceof Set) {
          return (Boolean(baseNorm) && targetNorm.has(baseNorm))
            || (Boolean(baseMathNorm) && targetNorm.has(baseMathNorm));
        }
        return (Boolean(baseNorm) && targetNorm === baseNorm)
          || (Boolean(baseMathNorm) && targetNorm === baseMathNorm);
      };
      const hasLiveBase = () => (
        !liveBaseNorms
        || !baseNorm
        || liveBaseNorms.has(baseNorm)
        || (Boolean(baseMathNorm) && liveBaseNorms.has(baseMathNorm))
      );
      const bi = lookupBodyNorm(liveBodyIndices, Number(item.bodyIndex));
      if (bi.hit && (!baseNorm || matchesNorm(bi.norm))) return true;
      if (anchor && liveAnchors != null && liveAnchors.has(anchor) && hasLiveBase()) return true;
      if (!hasDupSuffix && baseNorm && liveBaseNorms != null && (liveBaseNorms.has(baseNorm) || (Boolean(baseMathNorm) && liveBaseNorms.has(baseMathNorm)))) return true;
      return false;
    }
    if (liveAnchors == null && liveBaseNorms == null) return true;
    if (anchor && liveAnchors != null && liveAnchors.has(anchor) && (!baseNorm || !liveBaseNorms || liveBaseNorms.has(baseNorm))) return true;
    if (!hasDupSuffix && baseNorm && liveBaseNorms != null && liveBaseNorms.has(baseNorm)) return true;
    return false;
  };

  return withFileLock(storePath, () => {
    const all = loadProposals(storePath, { strict: true });
    const clearedProposals = [];
    let remainingPending = 0;
    for (const item of Object.values(all)) {
      if (!item || !item.mdPath || normPathKey(item.mdPath) !== mdKey) continue;
      if (item.status !== 'pending_review') continue;
      if (clearAllPending || !isProposalLive(item)) {
        item.status = 'dismissed';
        item.staleCleared = true;
        item.updatedAt = now;
        if (item.stagedImageName) {
          unlinkStagedImageSafe(stagedDir, item.stagedImageName);
          item.stagedImageName = '';
        }
        clearedProposals.push(item);
      } else {
        remainingPending += 1;
      }
    }
    if (clearedProposals.length > 0) saveProposalsUnlocked(storePath, stagedDir, all);
    return { clearedProposals, clearedCount: clearedProposals.length, remainingPending };
  });
}

export function cleanupTagAfterProposalRemoved(paths, prop, {
  forceClearIfOrphan = false, liveAnchors = null, liveFigRels = null, onlyClearEmptyNote = false,
} = {}) {
  const noop = { changed: false, kind: '', nextStatus: '', anchor: '', relSrc: '' };
  if (!paths || !prop || !prop.mdPath) return noop;
  const remaining = listProposals(paths.proposalsPath, { filePath: prop.mdPath, status: 'pending_review' }).items;

  if (prop.targetKind === 'figure' && prop.relSrc) {
    const targetRelKey = normRelKey(prop.relSrc);
    let targetAbsKey = prop.targetAbsPath ? normPathKey(prop.targetAbsPath) : '';
    if (!targetAbsKey) {
      try { targetAbsKey = normPathKey(resolveFigureAbs(prop.mdPath, prop.relSrc).absPath); } catch {}
    }
    const hasOtherPending = remaining.some((x) => {
      if (!x || x.id === prop.id || x.targetKind !== 'figure') return false;
      if (targetAbsKey) {
        let xAbsKey = x.targetAbsPath ? normPathKey(x.targetAbsPath) : '';
        if (!xAbsKey && x.relSrc) {
          try { xAbsKey = normPathKey(resolveFigureAbs(prop.mdPath, x.relSrc).absPath); } catch {}
        }
        if (xAbsKey && xAbsKey === targetAbsKey) return true;
      }
      return Boolean(targetRelKey && normRelKey(x.relSrc) === targetRelKey);
    });
    if (hasOtherPending) return { ...noop, kind: 'figure', relSrc: prop.relSrc };
    try {
      const figList = listFigureTags(paths.figureTagsPath, { filePath: prop.mdPath });
      let curTag = (figList.byRel && figList.byRel[targetRelKey]) || null;
      if (!curTag && targetAbsKey) {
        curTag = (figList.items || []).find((it) => it && normPathKey(it.absPath || '') === targetAbsKey) || null;
      }
      if (!curTag || curTag.status !== 'review') return { ...noop, kind: 'figure', relSrc: prop.relSrc };
      const hasNote = Boolean(String(curTag.note || '').trim());
      const liveFigAbs = buildLiveFigureAbsSet(prop.mdPath, liveFigRels);
      const isOrphan = liveFigRels != null
        ? !isFigureLiveWithAbs(prop.mdPath, curTag.relSrc || prop.relSrc, curTag.absPath || prop.targetAbsPath, liveFigRels, liveFigAbs)
        : false;
      if (onlyClearEmptyNote && hasNote) return { ...noop, kind: 'figure', relSrc: curTag.relSrc || prop.relSrc };
      const nextStatus = (!hasNote || (forceClearIfOrphan && isOrphan)) ? 'none' : 'todo';
      const updated = withFileLock(paths.figureTagsPath, () => {
        const allTags = loadFigureTags(paths.figureTagsPath, { strict: true });
        const cur = allTags[curTag.key];
        if (!cur || cur.status !== 'review') return false;
        if (nextStatus === 'none') delete allTags[curTag.key];
        else allTags[curTag.key] = { ...cur, status: nextStatus, updatedAt: new Date().toISOString() };
        saveFigureTags(paths.figureTagsPath, allTags);
        return true;
      });
      return { changed: updated, kind: 'figure', nextStatus: updated ? nextStatus : '', anchor: '', relSrc: curTag.relSrc || prop.relSrc };
    } catch {
      return { ...noop, kind: 'figure', relSrc: prop.relSrc };
    }
  }

  if (prop.anchor) {
    const hasOtherPending = remaining.some((x) => x && x.id !== prop.id && x.targetKind !== 'figure' && x.anchor === prop.anchor);
    if (hasOtherPending) return { ...noop, kind: 'block', anchor: prop.anchor };
    try {
      const blkList = listBlockTags(paths.blockTagsPath, { filePath: prop.mdPath });
      const curTag = (blkList.byAnchor && blkList.byAnchor[prop.anchor]) || null;
      if (!curTag || curTag.status !== 'review') return { ...noop, kind: 'block', anchor: prop.anchor };
      const hasNote = Boolean(String(curTag.note || '').trim());
      const isOrphan = liveAnchors != null ? !liveAnchors.has(prop.anchor) : false;
      if (onlyClearEmptyNote && hasNote) return { ...noop, kind: 'block', anchor: prop.anchor };
      const nextStatus = (!hasNote || (forceClearIfOrphan && isOrphan)) ? 'none' : 'todo';
      upsertBlockTag(paths.blockTagsPath, { mdPath: prop.mdPath, anchor: prop.anchor, status: nextStatus });
      return { changed: true, kind: 'block', nextStatus, anchor: prop.anchor, relSrc: '' };
    } catch {
      return { ...noop, kind: 'block', anchor: prop.anchor };
    }
  }
  return noop;
}

export function cleanupSupersededTags(paths, mdPath, newProp, supersededList = []) {
  const result = { blockChanged: false, figureChanged: false, clearedAnchors: [], clearedFigRels: [] };
  if (!paths || !mdPath || !Array.isArray(supersededList) || !supersededList.length) return result;
  const newAnchor = String((newProp && newProp.anchor) || '').trim();
  const newRelKey = normRelKey((newProp && newProp.relSrc) || '');
  let newAbsKey = (newProp && newProp.targetAbsPath) ? normPathKey(newProp.targetAbsPath) : '';
  if (!newAbsKey && newProp && newProp.targetKind === 'figure' && newProp.relSrc) {
    try { newAbsKey = normPathKey(resolveFigureAbs(mdPath, newProp.relSrc).absPath); } catch {}
  }
  for (const oldProp of supersededList) {
    if (!oldProp || typeof oldProp !== 'object') continue;
    if (oldProp.targetKind === 'figure') {
      const oldRelKey = normRelKey(oldProp.relSrc || '');
      let oldAbsKey = oldProp.targetAbsPath ? normPathKey(oldProp.targetAbsPath) : '';
      if (!oldAbsKey && oldProp.relSrc) {
        try { oldAbsKey = normPathKey(resolveFigureAbs(mdPath, oldProp.relSrc).absPath); } catch {}
      }
      if ((!oldRelKey && !oldAbsKey) || (oldRelKey && oldRelKey === newRelKey) || (oldAbsKey && newAbsKey && oldAbsKey === newAbsKey)) continue;
      const r = cleanupTagAfterProposalRemoved(paths, { ...oldProp, mdPath });
      if (r.changed) { result.figureChanged = true; result.clearedFigRels.push(r.relSrc || oldProp.relSrc); }
    } else {
      const oldAnchor = String(oldProp.anchor || '').trim();
      if (!oldAnchor || oldAnchor === newAnchor) continue;
      const r = cleanupTagAfterProposalRemoved(paths, { ...oldProp, mdPath });
      if (r.changed) { result.blockChanged = true; result.clearedAnchors.push(oldAnchor); }
    }
  }
  return result;
}

export function cleanupStaleTagsForDocument(paths, {
  filePath, liveAnchors = null, liveFigRels = null, clearOrphanTags = false,
} = {}) {
  const mdAbs = assertDocPath(filePath);
  const mdKey = normPathKey(mdAbs);
  const liveFigAbs = buildLiveFigureAbsSet(mdAbs, liveFigRels);
  const remaining = listProposals(paths.proposalsPath, { filePath: mdAbs, status: 'pending_review' }).items;
  const pendingBlockAnchors = new Set();
  const pendingFigRels = new Set();
  const pendingFigAbs = new Set();
  for (const p of remaining) {
    if (!p) continue;
    if (p.targetKind === 'figure') {
      if (p.relSrc) pendingFigRels.add(normRelKey(p.relSrc));
      if (p.targetAbsPath) pendingFigAbs.add(normPathKey(p.targetAbsPath));
      else if (p.relSrc) {
        try { pendingFigAbs.add(normPathKey(resolveFigureAbs(mdAbs, p.relSrc).absPath)); } catch {}
      }
    } else if (p.anchor) {
      pendingBlockAnchors.add(String(p.anchor));
    }
  }

  const clearedBlockTags = [];
  const revertedBlockTags = [];
  const clearedFigureTags = [];
  const revertedFigureTags = [];
  const now = new Date().toISOString();

  withFileLock(paths.blockTagsPath, () => {
    const allTags = loadBlockTags(paths.blockTagsPath, { strict: true });
    let dirty = false;
    for (const [key, item] of Object.entries(allTags)) {
      if (!item || !item.mdPath || normPathKey(item.mdPath) !== mdKey) continue;
      const anchor = String(item.anchor || '');
      const hasPending = pendingBlockAnchors.has(anchor);
      const isLive = liveAnchors != null ? liveAnchors.has(anchor) : true;
      const hasNote = Boolean(String(item.note || '').trim());
      if (!hasPending && !isLive && (clearOrphanTags || item.status === 'review')) {
        delete allTags[key];
        clearedBlockTags.push(anchor);
        dirty = true;
      } else if (item.status === 'review' && !hasPending) {
        if (!hasNote) {
          delete allTags[key];
          clearedBlockTags.push(anchor);
        } else {
          allTags[key] = { ...item, status: 'todo', updatedAt: now };
          revertedBlockTags.push(anchor);
        }
        dirty = true;
      }
    }
    if (dirty) saveBlockTags(paths.blockTagsPath, allTags);
  });

  withFileLock(paths.figureTagsPath, () => {
    const allTags = loadFigureTags(paths.figureTagsPath, { strict: true });
    let dirty = false;
    for (const [key, item] of Object.entries(allTags)) {
      if (!item || !item.mdPath || normPathKey(item.mdPath) !== mdKey) continue;
      const rel = String(item.relSrc || '');
      let itemAbsKey = item.absPath ? normPathKey(item.absPath) : '';
      if (!itemAbsKey && rel) {
        try { itemAbsKey = normPathKey(resolveFigureAbs(mdAbs, rel).absPath); } catch {}
      }
      const hasPending = Boolean(itemAbsKey && pendingFigAbs.has(itemAbsKey))
        || (pendingFigRels.size > 0 && isFigureLive(rel, pendingFigRels));
      const isLive = isFigureLiveWithAbs(mdAbs, rel, item.absPath, liveFigRels, liveFigAbs);
      const hasNote = Boolean(String(item.note || '').trim());
      if (!hasPending && !isLive && (clearOrphanTags || item.status === 'review')) {
        delete allTags[key];
        clearedFigureTags.push(rel || key);
        dirty = true;
      } else if (item.status === 'review' && !hasPending) {
        if (!hasNote) {
          delete allTags[key];
          clearedFigureTags.push(rel || key);
        } else {
          allTags[key] = { ...item, status: 'todo', updatedAt: now };
          revertedFigureTags.push(rel || key);
        }
        dirty = true;
      }
    }
    if (dirty) saveFigureTags(paths.figureTagsPath, allTags);
  });

  return { clearedBlockTags, revertedBlockTags, clearedFigureTags, revertedFigureTags };
}
