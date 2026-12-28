# -*- coding: utf-8 -*-
"""Paragraph- and table-level structural diff engine for .docx snapshots."""

import difflib
import os
import re
import sys

_ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
if _ENGINE_DIR not in sys.path:
    sys.path.insert(0, _ENGINE_DIR)


_HARD_LOCK_MSG = "该块为 Word 原生受保护对象，需使用整篇恢复"
_PARA_TYPES = ("paragraph", "heading", "caption", "list")


def _norm_docx_block_key(blk: dict):
    raw_norm = re.sub(r"\s+", " ", str(blk.get("raw") or "").strip())
    return (str(blk.get("type") or ""), raw_norm)


def _same_table_shape(rows_a, rows_b) -> bool:
    if not isinstance(rows_a, list) or not isinstance(rows_b, list) or not rows_a or len(rows_a) != len(rows_b):
        return False
    return all(isinstance(ra, list) and isinstance(rb, list) and len(ra) == len(rb) for ra, rb in zip(rows_a, rows_b))


def _make_docx_replace_hunk(hunk_idx: int, snap_blk: dict, cur_blk: dict) -> dict:
    snap_txt = str(snap_blk.get("raw") or "")
    cur_txt = str(cur_blk.get("raw") or "")
    snap_type = str(snap_blk.get("type") or "")
    cur_type = str(cur_blk.get("type") or "")
    editable = bool(cur_blk.get("editable"))
    soft_locked = bool(cur_blk.get("softLocked"))
    hard_locked = bool(cur_blk.get("hardLocked"))
    lock_reason = str(cur_blk.get("lockReason") or "")
    revertible = False

    if hard_locked or bool(snap_blk.get("hardLocked")) or cur_type in ("math", "image", "protected") or snap_type in ("math", "image", "protected"):
        editable, soft_locked, hard_locked, revertible = False, False, True, False
        lock_reason = _HARD_LOCK_MSG
    elif cur_type in _PARA_TYPES and snap_type in _PARA_TYPES:
        if len(snap_blk.get("inlineMaths") or []) > len(cur_blk.get("inlineMaths") or []):
            editable, soft_locked, hard_locked, revertible = False, False, True, False
            lock_reason = "该段落内联公式已被删改，需使用整篇恢复"
        else:
            revertible = bool(editable or soft_locked)
    elif cur_type == "table" and snap_type == "table":
        if editable and bool(snap_blk.get("editable")) and _same_table_shape(snap_blk.get("rows"), cur_blk.get("rows")):
            snap_ims = snap_blk.get("cellInlineMaths") or []
            cur_ims = cur_blk.get("cellInlineMaths") or []
            cur_locks = cur_blk.get("cellLocks") or []
            snap_rows = snap_blk.get("rows") or []
            cur_rows = cur_blk.get("rows") or []
            cell_blocked = False
            for r_i, (s_row, c_row) in enumerate(zip(snap_rows, cur_rows)):
                for c_i, (s_val, c_val) in enumerate(zip(s_row, c_row)):
                    s_cnt = len(snap_ims[r_i][c_i]) if r_i < len(snap_ims) and c_i < len(snap_ims[r_i]) else 0
                    c_cnt = len(cur_ims[r_i][c_i]) if r_i < len(cur_ims) and c_i < len(cur_ims[r_i]) else 0
                    if s_cnt > c_cnt:
                        cell_blocked = True
                        lock_reason = "该表格内联公式已被删改，需使用整篇恢复"
                        break
                    c_lock = cur_locks[r_i][c_i] if r_i < len(cur_locks) and c_i < len(cur_locks[r_i]) else ""
                    if c_lock and str(s_val) != str(c_val):
                        cell_blocked = True
                        lock_reason = f"该表格受保护单元格已变动（{c_lock}），需使用整篇恢复"
                        break
                if cell_blocked:
                    break
            if cell_blocked:
                editable, soft_locked, hard_locked, revertible = False, False, True, False
            else:
                revertible = True
        else:
            editable, soft_locked, hard_locked, revertible = False, False, True, False
            lock_reason = str(cur_blk.get("lockReason") or "表格行列结构已变化或受保护，需使用整篇恢复")
    else:
        editable, soft_locked, hard_locked, revertible = False, False, True, False
        lock_reason = _HARD_LOCK_MSG

    s_p = re.sub(r"\s+", " ", snap_txt).strip()[:36]
    c_p = re.sub(r"\s+", " ", cur_txt).strip()[:36]
    item = {
        "hunkIndex": hunk_idx, "kind": "docx_paragraph", "action": "replace",
        "snapText": snap_txt, "curText": cur_txt,
        "curBodyIndex": int(cur_blk.get("bodyIndex", -1)), "insertAfterBodyIndex": -1,
        "snapRole": str(snap_blk.get("role") or ""), "curRole": str(cur_blk.get("role") or ""),
        "editable": editable, "softLocked": soft_locked, "hardLocked": hard_locked,
        "revertible": revertible, "lockReason": lock_reason, "preview": f"{s_p} → {c_p}",
    }
    if cur_type == "table" and snap_type == "table" and revertible and isinstance(snap_blk.get("rows"), list):
        item["snapRows"] = snap_blk["rows"]
    return item


def _make_docx_delete_hunk(hunk_idx: int, cur_blk: dict) -> dict:
    cur_txt = str(cur_blk.get("raw") or "")
    cur_edit = bool(cur_blk.get("editable"))
    cur_soft = bool(cur_blk.get("softLocked"))
    cur_hard = bool(cur_blk.get("hardLocked"))
    lock_reason = _HARD_LOCK_MSG if cur_hard else ("" if cur_edit else str(cur_blk.get("lockReason") or "该块受保护，需使用整篇恢复"))
    c_prev = re.sub(r"\s+", " ", cur_txt).strip()[:60]
    return {
        "hunkIndex": hunk_idx, "kind": "docx_paragraph", "action": "delete_current",
        "snapText": "", "curText": cur_txt,
        "curBodyIndex": int(cur_blk.get("bodyIndex", -1)), "insertAfterBodyIndex": -1,
        "snapRole": "", "curRole": str(cur_blk.get("role") or ""),
        "editable": cur_edit, "softLocked": cur_soft, "hardLocked": cur_hard,
        "revertible": cur_edit, "lockReason": lock_reason,
        "preview": f"新增：{c_prev}",
    }


def _make_docx_insert_hunk(hunk_idx: int, snap_blk: dict, insert_after_idx: int) -> dict:
    snap_txt = str(snap_blk.get("raw") or "")
    is_para = str(snap_blk.get("type") or "") in _PARA_TYPES
    snap_edit = bool(snap_blk.get("editable")) and is_para
    snap_soft = bool(snap_blk.get("softLocked")) and is_para
    snap_hard = bool(snap_blk.get("hardLocked")) or (not is_para)
    has_math = bool(snap_blk.get("inlineMaths"))
    if snap_hard:
        lock_reason = _HARD_LOCK_MSG
    elif has_math:
        lock_reason = "已删除段落含内联 OMML 公式，需使用整篇恢复"
    elif not snap_edit:
        lock_reason = str(snap_blk.get("lockReason") or "该历史段落受保护，需使用整篇恢复")
    elif insert_after_idx < 0:
        lock_reason = "文档首部缺少前置锚点段落，需使用整篇恢复"
    else:
        lock_reason = ""
    s_prev = re.sub(r"\s+", " ", snap_txt).strip()[:60]
    return {
        "hunkIndex": hunk_idx, "kind": "docx_paragraph", "action": "insert_from_snap",
        "snapText": snap_txt, "curText": "",
        "curBodyIndex": -1, "insertAfterBodyIndex": int(insert_after_idx),
        "snapRole": str(snap_blk.get("role") or ""), "curRole": "",
        "editable": snap_edit, "softLocked": snap_soft, "hardLocked": snap_hard,
        "revertible": bool(snap_edit and not has_math and insert_after_idx >= 0),
        "lockReason": lock_reason,
        "preview": f"已删除：{s_prev}",
    }


def _align_replace_slice(s_slice: list, c_slice: list) -> list:
    m, n = len(s_slice), len(c_slice)
    if m == n:
        return [("pair", k, k) for k in range(m)]
    if m * n > 200:
        k = min(m, n)
        return [("pair", i, i) for i in range(k)] + [("del", i) for i in range(k, m)] + [("ins", j) for j in range(k, n)]
    dp = [[0.0] * (n + 1) for _ in range(m + 1)]
    bt = [[0] * (n + 1) for _ in range(m + 1)]
    for i in range(m - 1, -1, -1):
        s_txt = str(s_slice[i].get("raw") or "")
        s_tp = s_slice[i].get("type")
        for j in range(n - 1, -1, -1):
            c_txt = str(c_slice[j].get("raw") or "")
            sim = difflib.SequenceMatcher(None, s_txt, c_txt, autojunk=False).ratio()
            if s_tp == c_slice[j].get("type"):
                sim += 0.15
            cand_pair = (sim if sim >= 0.2 else -1.0) + dp[i + 1][j + 1]
            cand_del = dp[i + 1][j]
            cand_ins = dp[i][j + 1]
            if cand_pair >= cand_del and cand_pair >= cand_ins and sim >= 0.2:
                dp[i][j], bt[i][j] = cand_pair, 1
            elif cand_del >= cand_ins:
                dp[i][j], bt[i][j] = cand_del, 2
            else:
                dp[i][j], bt[i][j] = cand_ins, 3
    ops, i, j = [], 0, 0
    while i < m or j < n:
        if i < m and j < n and bt[i][j] == 1:
            ops.append(("pair", i, j)); i += 1; j += 1
        elif i < m and (j == n or bt[i][j] == 2):
            ops.append(("del", i)); i += 1
        else:
            ops.append(("ins", j)); j += 1
    return ops


def diff_docx_paragraphs(snap_docx_path: str, cur_docx_path: str, *, parse_docx_fn=None) -> dict:
    if parse_docx_fn is None:
        from docx_bridge import parse_docx as parse_docx_fn
    snap_parsed = parse_docx_fn(snap_docx_path)
    cur_parsed = parse_docx_fn(cur_docx_path)
    snap_blocks = [b for b in (snap_parsed.get("blocks") or []) if str(b.get("raw") or "").strip()]
    cur_blocks = [b for b in (cur_parsed.get("blocks") or []) if str(b.get("raw") or "").strip()]
    snap_keys = [_norm_docx_block_key(b) for b in snap_blocks]
    cur_keys = [_norm_docx_block_key(b) for b in cur_blocks]
    sm = difflib.SequenceMatcher(None, snap_keys, cur_keys, autojunk=False)

    hunks = []
    added = 0
    removed = 0
    last_cur_body_idx = -1

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            if j2 > j1:
                last_cur_body_idx = int(cur_blocks[j2 - 1].get("bodyIndex", -1))
            continue
        if tag == "replace":
            s_slice = snap_blocks[i1:i2]
            c_slice = cur_blocks[j1:j2]
            for op in _align_replace_slice(s_slice, c_slice):
                if op[0] == "pair":
                    sb, cb = s_slice[op[1]], c_slice[op[2]]
                    hunks.append(_make_docx_replace_hunk(len(hunks), sb, cb))
                    added += 1
                    removed += 1
                    last_cur_body_idx = int(cb.get("bodyIndex", -1))
                elif op[0] == "del":
                    hunks.append(_make_docx_insert_hunk(len(hunks), s_slice[op[1]], last_cur_body_idx))
                    removed += 1
                else:
                    cb = c_slice[op[1]]
                    hunks.append(_make_docx_delete_hunk(len(hunks), cb))
                    added += 1
                    last_cur_body_idx = int(cb.get("bodyIndex", -1))
        elif tag == "delete":
            for sb in snap_blocks[i1:i2]:
                hunks.append(_make_docx_insert_hunk(len(hunks), sb, last_cur_body_idx))
                removed += 1
        elif tag == "insert":
            for cb in cur_blocks[j1:j2]:
                hunks.append(_make_docx_delete_hunk(len(hunks), cb))
                added += 1
                last_cur_body_idx = int(cb.get("bodyIndex", -1))

    return {"ok": True, "hunks": hunks, "added": added, "removed": removed, "totalHunks": len(hunks)}
