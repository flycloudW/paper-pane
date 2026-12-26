#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { listBlockTags, upsertBlockTag } from './block-tags.mjs';
import { createBridge, extractMarkdownImageRefs } from './bridge.mjs';
import { isEntrypoint, resolveDataDir, resolveDataPaths } from './env.mjs';
import { assertDocPath, isDocxPath, listFigureTags, resolveFigureAbs, upsertFigureTag } from './figure-tags.mjs';
import { assertNoUnsafePath, assertOutsideDataDir as assertOutsideDataDirBase } from './path-guard.mjs';
import {
  appendProposalFeedback, cleanupStaleTagsForDocument, cleanupSupersededTags,
  cleanupTagAfterProposalRemoved, clearStaleProposals, collectLiveDocxSignatures,
  collectLiveTextBlockSignatures, listProposals, markProposalStatus, submitProposal,
} from './proposals.mjs';
import { callInstanceApi, findActiveInstance } from './runtime-registry.mjs';

const CLI_DATA_DIR_ERROR = '禁止通过提案 CLI 访问插件内部数据目录';

function assertOutsideDataDir(rawPath, dataDir) {
  return assertOutsideDataDirBase(rawPath, { dataDir, errorMessage: CLI_DATA_DIR_ERROR });
}

const BOOLEAN_FLAGS = new Set(['all', 'orphan-tags', 'help']);

const DIRECT_FLAG_MAP = [
  ['file', 'mdPath'],
  ['md-path', 'mdPath'],
  ['kind', 'targetKind'],
  ['target-kind', 'targetKind'],
  ['anchor', 'anchor'],
  ['body-index', 'bodyIndex'],
  ['occurrence', 'occurrence'],
  ['rel-src', 'relSrc'],
  ['base-text', 'baseText'],
  ['proposed-text', 'proposedText'],
  ['proposed-image', 'proposedImagePath'],
  ['proposed-image-path', 'proposedImagePath'],
  ['role', 'role'],
  ['rationale', 'rationale'],
  ['worker', 'workerLabel'],
  ['worker-label', 'workerLabel'],
  ['ticket', 'ticketId'],
  ['ticket-id', 'ticketId'],
];

const HELP_TEXT = [
  'PaperPane 非破坏性改稿提案 CLI (proposal-cli.mjs)',
  '',
  '用法:',
  '  node proposal-cli.mjs <queue|submit|reply|dismiss|clear-stale|help> [选项]',
  '',
  '子命令:',
  '  queue       [--file <doc>] [--all] [--data-dir <dir>]',
  '              读取待改标注与待审阅/已打回提案列表',
  '  submit      [直接参数 | --json <json> | --json-file <path> | stdin] [--data-dir <dir>]',
  '              提交段内或插图暂存提案（不覆写原文件，直接挂在目标段落下方等用户 1 键采纳/打回）',
  '  reply       --id <proposal_id> --message <text> [--data-dir <dir>]',
  '              在指定提案卡片下追加 AI 回复或澄清问题',
  '  dismiss     --id <proposal_id> [--data-dir <dir>]',
  '              放弃指定待审阅提案，删除暂存候选图并联动清理孤儿 review 标签',
  '  clear-stale --file <doc> [--all] [--orphan-tags] [--data-dir <dir>]',
  '              清理目标文档中已失效的待审阅提案与孤儿标签（--all 清全部 pending；--orphan-tags 连孤儿 todo/doing 一并清理）',
  '',
  'submit 常用选项（可与 --json / --json-file 混用，命令行选项优先）:',
  '  --file / --md-path <path>          目标文档（.md / .tex / .docx）',
  '  --kind / --target-kind <kind>      block（默认）或 figure',
  '  --worker / --worker-label <label>  来源标识（主对话传 "主对话"，子代理传如 "Subagent-B1"）',
  '  --base-text <text>                 原段落文本（未预先打标签时自动计算 anchor 并渲染词级 Diff）',
  '  --proposed-text <text>             修改后的段落文本',
  '  --rationale <text>                 修改说明（直接展示在段落下方审阅卡片顶部）',
  '  --anchor <id>                      可选，段落锚点；--body-index <n> 可选，.docx 段落序号',
  '  --occurrence <n>                   可选，重复段落的 0-based 序号',
  '  --rel-src <rel>                    插图相对路径（targetKind=figure 时必填）',
  '  --proposed-image <path>            候选新图路径（targetKind=figure 时必填，勿覆盖原图）',
  '  --role <role>                      可选，.docx 语义角色（paragraph/h1/h2/h3/caption/list）',
  '  --ticket / --ticket-id <id>        可选，工单编号（如 B1 / F1）',
  '',
  '典型示例 — 主对话直接提交未标注段落润色提案（命令行参数）:',
  '  node proposal-cli.mjs submit --file chapter1.md --worker "主对话" --base-text "原始段落文本。" --proposed-text "润色后的段落文本。" --rationale "精简句式并统一术语"',
  '',
  '典型示例 — 主对话通过 --json 提交提案:',
  '  node proposal-cli.mjs submit --worker "主对话" --json "{\\"file_path\\":\\"chapter1.md\\",\\"base_text\\":\\"原始段落文本。\\",\\"proposed_text\\":\\"润色后的段落文本。\\",\\"rationale\\":\\"优化段落衔接\\"}"',
  '',
  '典型示例 — 子代理通过 --json-file 提交工单提案（多行内容 / Windows 推荐）:',
  '  node proposal-cli.mjs submit --json-file ticket_B1.json',
  '  # JSON 内容示例: {"mdPath":"chapter1.md","targetKind":"block","anchor":"...","baseText":"...","proposedText":"...","rationale":"按标注精简表述","workerLabel":"Subagent-B1","ticketId":"B1"}',
].join('\n');

function parseFlags(argv) {
  const flags = {};
  const pos = [];
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] ?? '');
    if (endOfFlags) { pos.push(a); continue; }
    if (a === '--') { endOfFlags = true; continue; }
    if (a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags[k] = BOOLEAN_FLAGS.has(k) ? (v !== 'false' && v !== '0') : v;
      } else {
        const k = a.slice(2);
        if (BOOLEAN_FLAGS.has(k)) flags[k] = true;
        else if (i + 1 < argv.length && !String(argv[i + 1] ?? '').startsWith('--')) flags[k] = argv[++i];
        else flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0] || '', pos: pos.slice(1), flags };
}

function parseJsonObject(rawText, label) {
  const clean = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!clean) throw new Error(`缺少 JSON 输入（${label}为空）`);
  const parsed = JSON.parse(clean);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 输入必须是 JSON 对象`);
  }
  return parsed;
}

function hasDirectSubmitFlags(flags) {
  return DIRECT_FLAG_MAP.some(([flagName]) => Object.prototype.hasOwnProperty.call(flags, flagName));
}

function applyDirectSubmitFlags(baseObj, flags) {
  const out = { ...baseObj };
  for (const [flagName, propKey] of DIRECT_FLAG_MAP) {
    if (!Object.prototype.hasOwnProperty.call(flags, flagName)) continue;
    const val = flags[flagName];
    if (val === true) throw new Error(`参数 --${flagName} 缺少取值`);
    if (typeof val === 'string') out[propKey] = val;
  }
  return out;
}

function readPayload(flags) {
  let base = null;
  if (flags['json-file'] === true) throw new Error('--json-file 缺少文件路径参数');
  if (typeof flags['json-file'] === 'string' && flags['json-file'].trim()) {
    const jp = assertNoUnsafePath(flags['json-file']);
    base = parseJsonObject(readFileSync(resolve(jp), 'utf8'), '--json-file');
  } else if (flags.json === true) {
    throw new Error('--json 缺少 JSON 字符串参数');
  } else if (typeof flags.json === 'string' && flags.json.trim()) {
    base = parseJsonObject(flags.json, '--json');
  } else if (hasDirectSubmitFlags(flags)) {
    base = {};
  } else if (process.stdin.isTTY) {
    throw new Error('缺少提案参数：请使用 --file + --base-text + --proposed-text、--json <json>、--json-file <path> 或 stdin（详见 --help）');
  } else {
    const stdin = readFileSync(0, 'utf8');
    base = parseJsonObject(stdin, 'stdin');
  }
  return applyDirectSubmitFlags(base, flags);
}

function parseOptionalBodyIndex(v) {
  if (v === undefined || v === null || typeof v === 'boolean') return -1;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t || !/^-?\d+$/.test(t)) return -1;
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : -1;
  }
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : -1;
}

function parseOptionalNonNegInt(v) {
  const n = parseOptionalBodyIndex(v);
  return n >= 0 ? n : -1;
}

export async function runProposalCli(argv = process.argv.slice(2)) {
  const { cmd, pos, flags } = parseFlags(argv);
  if (flags.help || cmd === 'help' || (!cmd && !pos.length)) {
    return { ok: true, isHelp: true, help: HELP_TEXT };
  }
  const flagDataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : '';
  const paths = resolveDataPaths(resolveDataDir(flagDataDir || process.env.MD_WORD_PREVIEW_DATA_DIR || ''));

  if (cmd === 'queue') {
    const flagFile = typeof flags.file === 'string' ? flags.file : '';
    const fp = (flagFile || pos[0] || '').trim();
    const abs = fp ? assertOutsideDataDir(assertDocPath(assertNoUnsafePath(fp)), paths.dataDir) : '';
    const blocks = listBlockTags(paths.blockTagsPath, { filePath: abs }).items.filter((x) => x.status !== 'done');
    const figures = listFigureTags(paths.figureTagsPath, { filePath: abs }).items.filter((x) => x.status !== 'done');
    const allProposals = listProposals(paths.proposalsPath, { filePath: abs }).items;
    const proposals = flags.all
      ? allProposals
      : allProposals.filter((x) => x && (x.status === 'pending_review' || x.status === 'rejected'));
    return { ok: true, filePath: abs, blocks, figures, proposals };
  }

  if (cmd === 'submit') {
    const raw = readPayload(flags);
    const rawMdPath = raw.mdPath ?? raw.file_path ?? '';
    const mdAbs = assertOutsideDataDir(assertDocPath(assertNoUnsafePath(rawMdPath)), paths.dataDir);
    const kind = String(raw.targetKind || raw.target_kind || 'block').trim().toLowerCase();
    if (kind !== 'block' && kind !== 'figure') throw new Error('targetKind 必须为 block 或 figure');
    const rawImg = raw.proposedImagePath ?? raw.proposed_image_path ?? '';
    if (rawImg !== '' && typeof rawImg !== 'string') throw new Error('proposedImagePath 必须为字符串');
    const imgPath = typeof rawImg === 'string' ? rawImg.trim() : '';
    if (imgPath) assertOutsideDataDir(imgPath, paths.dataDir);
    const rawRel = raw.relSrc ?? raw.rel_src ?? '';
    if (rawRel !== '' && typeof rawRel !== 'string') throw new Error('relSrc 必须为字符串');
    const relSrc = typeof rawRel === 'string' ? rawRel.trim() : '';
    if (kind === 'figure' && relSrc) {
      assertNoUnsafePath(relSrc);
      assertOutsideDataDir(resolveFigureAbs(mdAbs, relSrc).absPath, paths.dataDir);
    }
    const rawBodyIdx = raw.bodyIndex !== undefined ? raw.bodyIndex : raw.body_index;
    const occ = parseOptionalNonNegInt(raw.occurrence);
    const payload = {
      mdPath: mdAbs, targetKind: kind,
      anchor: raw.anchor || '',
      bodyIndex: parseOptionalBodyIndex(rawBodyIdx),
      ...(occ >= 0 ? { occurrence: occ } : {}),
      relSrc, baseText: raw.baseText ?? raw.base_text ?? '',
      proposedText: raw.proposedText ?? raw.proposed_text ?? '',
      proposedImagePath: imgPath ? resolve(imgPath) : '',
      role: raw.role || '', rationale: raw.rationale || '',
      workerLabel: String(raw.workerLabel || raw.worker_label || '').trim() || 'AI',
      ticketId: raw.ticketId || raw.ticket_id || '',
    };
    const active = await findActiveInstance(paths.runtimePath);
    if (active) {
      try {
        const res = await callInstanceApi(active, '/api/proposals/submit', { method: 'POST', body: payload, timeoutMs: 15000 });
        return { ok: true, syncedLive: true, proposal: res.proposal, pendingCount: res.pendingCount, superseded: res.superseded || [] };
      } catch (err) {
        if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
      }
    }
    const out = submitProposal(paths.proposalsPath, paths.stagedAssetsDir, payload);
    const prop = out.proposal;
    if (prop.targetKind === 'figure' && prop.relSrc) {
      try { upsertFigureTag(paths.figureTagsPath, { mdPath: mdAbs, relSrc: prop.relSrc, status: 'review' }); } catch {}
    } else if (prop.anchor) {
      try { upsertBlockTag(paths.blockTagsPath, { mdPath: mdAbs, anchor: prop.anchor, rawText: prop.baseText || '', status: 'review' }); } catch {}
    }
    cleanupSupersededTags(paths, mdAbs, prop, out.superseded);
    return { ok: true, syncedLive: false, proposal: prop, pendingCount: out.pendingCount, superseded: out.superseded || [] };
  }

  if (cmd === 'reply') {
    const hasFlagId = Object.prototype.hasOwnProperty.call(flags, 'id');
    const flagId = typeof flags.id === 'string' ? flags.id.trim() : '';
    const flagMsg = typeof flags.message === 'string' ? flags.message.trim() : '';
    const id = hasFlagId ? flagId : String(pos[0] || '').trim();
    const text = String(flagMsg || (hasFlagId ? pos.join(' ') : pos.slice(1).join(' ')) || '').trim();
    if (!id) throw new Error('reply 缺少提案 ID（请使用 --id <proposal_id> 或位置参数）');
    if (!text) throw new Error('reply 缺少回复内容（请使用 --message <text> 或位置参数）');
    const active = await findActiveInstance(paths.runtimePath);
    if (active) {
      try {
        const res = await callInstanceApi(active, '/api/proposals/feedback', { method: 'POST', body: { id, role: 'agent', text }, timeoutMs: 15000 });
        return { ok: true, syncedLive: true, proposal: res.proposal };
      } catch (err) {
        if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
      }
    }
    const out = appendProposalFeedback(paths.proposalsPath, paths.stagedAssetsDir, id, 'agent', text);
    return { ok: true, syncedLive: false, proposal: out.proposal };
  }

  if (cmd === 'dismiss') {
    const hasFlagId = Object.prototype.hasOwnProperty.call(flags, 'id');
    const flagId = typeof flags.id === 'string' ? flags.id.trim() : '';
    const id = hasFlagId ? flagId : String(pos[0] || '').trim();
    if (!id) throw new Error('dismiss 缺少提案 ID（请使用 --id <proposal_id> 或位置参数）');
    const active = await findActiveInstance(paths.runtimePath);
    if (active) {
      try {
        const res = await callInstanceApi(active, '/api/proposals/dismiss', { method: 'POST', body: { id }, timeoutMs: 15000 });
        return { ok: true, syncedLive: true, proposal: res.proposal, tagCleanup: res.tagCleanup || null };
      } catch (err) {
        if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
      }
    }
    const out = markProposalStatus(paths.proposalsPath, paths.stagedAssetsDir, id, 'dismissed');
    const tagCleanup = cleanupTagAfterProposalRemoved(paths, out.proposal);
    return { ok: true, syncedLive: false, proposal: out.proposal, tagCleanup };
  }

  if (cmd === 'clear-stale') {
    const flagFile = typeof flags.file === 'string' ? flags.file : (typeof flags['md-path'] === 'string' ? flags['md-path'] : '');
    const fp = (flagFile || pos[0] || '').trim();
    if (!fp) throw new Error('clear-stale 缺少目标文档路径（请使用 --file <path> 或位置参数）');
    const mdAbs = assertOutsideDataDir(assertDocPath(assertNoUnsafePath(fp)), paths.dataDir);
    if (!existsSync(mdAbs) || !statSync(mdAbs).isFile()) throw new Error(`找不到目标文档或不是文件: ${mdAbs}`);
    const clearAllPending = Boolean(flags.all);
    const clearOrphanTags = Boolean(flags['orphan-tags']);
    const active = await findActiveInstance(paths.runtimePath);
    if (active) {
      try {
        const res = await callInstanceApi(active, '/api/proposals/clear-stale', {
          method: 'POST',
          body: { path: mdAbs, clearAllPending, clearOrphanTags },
          timeoutMs: 30000,
        });
        return { ...res, ok: true, syncedLive: true };
      } catch (err) {
        if (err && (err.isHttpError || err.name === 'AbortError')) throw err;
      }
    }
    let liveAnchors = null;
    let liveBaseNorms = null;
    let liveBodyIndices = null;
    let liveFigRels = null;
    if (isDocxPath(mdAbs)) {
      const br = createBridge({ dataDir: paths.dataDir });
      const parsed = await br.runPython('docx_bridge.py', ['parse', mdAbs]);
      const sig = collectLiveDocxSignatures(parsed);
      liveAnchors = sig.anchors;
      liveBaseNorms = sig.baseNorms;
      liveBodyIndices = sig.bodyIndices;
      liveFigRels = sig.figRels;
    } else {
      const fullText = readFileSync(mdAbs, 'utf8');
      const sig = collectLiveTextBlockSignatures(fullText, { isTex: extname(mdAbs).toLowerCase() === '.tex' });
      liveAnchors = sig.anchors;
      liveBaseNorms = sig.baseNorms;
      liveFigRels = new Set(extractMarkdownImageRefs(fullText));
    }
    const propOut = clearStaleProposals(paths.proposalsPath, paths.stagedAssetsDir, {
      filePath: mdAbs, clearAllPending, liveAnchors, liveBaseNorms, liveBodyIndices, liveFigRels,
    });
    const tagOut = cleanupStaleTagsForDocument(paths, {
      filePath: mdAbs, liveAnchors, liveFigRels, clearOrphanTags,
    });
    return {
      ok: true,
      syncedLive: false,
      path: mdAbs,
      clearAllPending,
      clearOrphanTags,
      ...propOut,
      clearedBlockTags: tagOut.clearedBlockTags,
      clearedFigureTags: tagOut.clearedFigureTags,
      revertedBlockTags: tagOut.revertedBlockTags,
      revertedFigureTags: tagOut.revertedFigureTags,
      clearedTagsCount: tagOut.clearedBlockTags.length + tagOut.clearedFigureTags.length,
    };
  }

  throw new Error('未知子命令。用法: node proposal-cli.mjs <queue|submit|reply|dismiss|clear-stale|help> [选项]（运行 --help 查看完整示例）');
}

if (isEntrypoint(import.meta.url)) {
  runProposalCli()
    .then((out) => {
      if (out && out.isHelp && typeof out.help === 'string') console.log(out.help);
      else console.log(JSON.stringify(out, null, 2));
    })
    .catch((err) => {
      console.error(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
      process.exit(1);
    });
}
