# -*- coding: utf-8 -*-
"""Surgical OOXML (.docx) parser, inline editor, lossless XML patcher, and CLI bridge."""

import base64
import copy
import html
import json
import math
import os
import posixpath
import re
import sys
import zipfile
from pathlib import Path
from lxml import etree

_ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
if _ENGINE_DIR not in sys.path:
    sys.path.insert(0, _ENGINE_DIR)

from docx_xml import (
    A, A_NS, BDR_ORDER, IMAGE_MIME, M, MAX_MEDIA_BYTES, MAX_OMML_DEPTH, MAX_XML_BYTES,
    MC, MC_NS, M_NS, PPR_ORDER, R, REL_NS, RPR_ORDER, R_NS, SAFE_XML_PARSER,
    SECTPR_ORDER, TBLPR_ORDER, TCPR_ORDER, VALID_ALIGNS, W, WP, WP_NS, W_NS, XML_NS,
    _SecurityBlockedError, _ensure_first, _ensure_ordered, _local, _p_text,
    _parse_xml_safe, _read_zip_capped, _rewrite_docx_xml_atomic, _run_flags,
    _set_bdr, _sha1_bytes, _strip_bookmarks,
)
from docx_math import (
    EXTRA_OMML_KEY_RE, MATHML_NS, MAX_EXTRA_OMML_BYTES, MAX_EXTRA_OMML_ITEMS,
    MAX_EXTRA_OMML_NODES, MAX_INLINE_LATEX_SPANS, MAX_LATEX_CHARS, _ALLOWED_OMML_ATTR_NS, _EXTRA_OMML_PARSER,
    _FORBIDDEN_TEX_MACRO_RE, _LATEX_CMD_END_RE, _MML_ACC_CHARS, _MML_BAR_CHARS,
    _MML_NARY_OPS, _OFFICE_XSLT_CACHE, _OMML_ACC_MAP, _OMML_DELIM_MAP,
    _OMML_KNOWN_FUNCS, _OMML_NARY_MAP, _OMML_SKIP_PROPS, _OMML_UNICODE_TO_LATEX,
    _SAFE_W_RPR_CHILDREN, _STDERR_PATH_RES, _combine_omaths, _finalize_omml_result,
    _find_office_mml2omml_xsl, _find_pandoc_exe, _has_top_level_line_break,
    _is_forbidden_xml_node, _join_latex_parts, _latex_from_text, _latex_to_omml_pandoc,
    _latex_to_omml_pandoc_mathml,
    _mathml_to_omml_builtin, _mathml_to_omml_office_xsl, _mml_append_to, _mml_mk_run,
    _omml_children_latex, _omml_children_mml, _omml_d_to_latex, _omml_func_to_latex,
    _omml_nary_to_latex, _omml_node_to_latex, _omml_node_to_mml, _omml_to_latex,
    _omml_val, _parse_extra_ommls, _parse_safe_mathml_root, _sanitize_pandoc_stderr,
    _serialize_omml_xml, _split_xml_tag, _tokenize_math_text,
    _validate_latex_math_input, _validate_omml_subtree,
    compile_inline_latex_tokens,
    latex_to_omml as _docx_math_latex_to_omml, omml_to_mathml,
    strip_display_math_delimiters,
)
from docx_spec import (
    _CAPTION_PREFIX_RE, _CAPTION_PROSE_PRED_RE, _apply_role_spec_to_p,
    _apply_sect_margins, _apply_tbl_spec, _detect_heading_level, _extract_header_text,
    _is_docx_caption_p, _load_doc_default_sz_pt, _load_style_meta, _read_ppr_props,
    _read_rpr_props, _resolve_style_ids, _resolve_table_font_size_pt,
    _set_rpr_from_spec, _twips_to_cm,
    apply_spec_to_docx as _docx_spec_apply_spec_to_docx, extract_spec_from_docx,
)
from docx_diff import (
    _HARD_LOCK_MSG, _PARA_TYPES, _align_replace_slice, _make_docx_delete_hunk,
    _make_docx_insert_hunk, _make_docx_replace_hunk, _norm_docx_block_key,
    _same_table_shape, diff_docx_paragraphs as _docx_diff_paragraphs,
)


def latex_to_omml(latex: str, display: bool = False, mathml_fallback: str = "") -> dict:
    return _docx_math_latex_to_omml(
        latex,
        display=display,
        mathml_fallback=mathml_fallback,
        find_pandoc_exe=_find_pandoc_exe,
        find_office_xsl=_find_office_mml2omml_xsl,
        latex_to_omml_pandoc=_latex_to_omml_pandoc,
        latex_to_omml_pandoc_mathml=_latex_to_omml_pandoc_mathml,
        mathml_to_omml_office_xsl=_mathml_to_omml_office_xsl,
        mathml_to_omml_builtin=_mathml_to_omml_builtin,
    )


def apply_spec_to_docx(docx_path: str, spec: dict, expected_hash: str = "") -> dict:
    return _docx_spec_apply_spec_to_docx(
        docx_path, spec, expected_hash,
        parse_docx_fn=parse_docx, has_complex_inline_fn=_has_complex_inline,
    )


def diff_docx_paragraphs(snap_docx_path: str, cur_docx_path: str) -> dict:
    return _docx_diff_paragraphs(snap_docx_path, cur_docx_path, parse_docx_fn=parse_docx)


def _load_rels(zin: zipfile.ZipFile) -> dict:
    rels = {}
    if "word/_rels/document.xml.rels" not in zin.namelist():
        return rels
    root = _parse_xml_safe(_read_zip_capped(zin, "word/_rels/document.xml.rels"))
    for rel in root.findall(f"{{{REL_NS}}}Relationship"):
        if (rel.get("TargetMode") or "").lower() == "external":
            continue
        rid = rel.get("Id", "")
        tgt = rel.get("Target", "")
        if rid and tgt:
            rels[rid] = tgt.lstrip("/")
    return rels


def _sym_to_text(sym_el) -> str:
    code = (sym_el.get(f"{W}char") or "").strip()
    if not code:
        return ""
    try:
        cp = int(code, 16)
    except ValueError:
        return ""
    if (0x0020 <= cp <= 0xD7FF) or (0xF900 <= cp <= 0xFFFD):
        return chr(cp)
    return ""


def _run_plain_text(r, *, include_sym: bool = False) -> str:
    parts = []
    for sub in r:
        sl = _local(sub.tag)
        if sl == "t" and sub.text:
            parts.append(sub.text)
        elif sl == "tab":
            parts.append("\t")
        elif sl in ("br", "cr"):
            parts.append("\n")
        elif include_sym and sl == "sym":
            sym_ch = _sym_to_text(sub)
            if sym_ch:
                parts.append(sym_ch)
    return "".join(parts)


def _iter_p_inline_nodes(
    container, *, include_soft: bool = False, unwrap_single_omathpara: bool = False, depth: int = 0
):
    if depth > 20:
        return
    for ch in container:
        loc = _local(ch.tag)
        if loc in ("r", "oMath"):
            yield ch
        elif unwrap_single_omathpara and loc == "oMathPara":
            sub_oms = [c for c in ch if _local(c.tag) == "oMath"]
            if len(sub_oms) == 1:
                yield sub_oms[0]
        elif include_soft and loc in ("hyperlink", "smartTag", "customXml", "oMathPara"):
            yield from _iter_p_inline_nodes(ch, include_soft=True, depth=depth + 1)
        elif include_soft and ch.tag == f"{MC}AlternateContent":
            choice = ch.find(f"{MC}Choice")
            fallback = ch.find(f"{MC}Fallback")
            picked = []
            if choice is not None:
                picked = list(_iter_p_inline_nodes(choice, include_soft=True, depth=depth + 1))
                has_content = any(
                    _local(n.tag) == "oMath" or _run_plain_text(n, include_sym=True) for n in picked
                )
                if not has_content:
                    picked = []
            if not picked and fallback is not None:
                picked = list(_iter_p_inline_nodes(fallback, include_soft=True, depth=depth + 1))
            for n in picked:
                yield n


def _p_inline_html(p, is_heading: bool = False) -> str:
    chunks = []
    for ch in _iter_p_inline_nodes(p, include_soft=True):
        loc = _local(ch.tag)
        if loc == "r":
            b, it, va = _run_flags(ch)
            inner = []
            for sub in ch:
                sl = _local(sub.tag)
                if sl == "t" and sub.text:
                    inner.append(html.escape(sub.text))
                elif sl == "tab":
                    inner.append("&emsp;")
                elif sl in ("br", "cr"):
                    inner.append("<br/>")
                elif sl == "sym":
                    sym_ch = _sym_to_text(sub)
                    if sym_ch:
                        inner.append(html.escape(sym_ch))
            seg = "".join(inner)
            if not seg:
                continue
            if va == "superscript":
                seg = f'<sup class="paper-cite">{seg}</sup>'
            elif va == "subscript":
                seg = f"<sub>{seg}</sub>"
            if it:
                seg = f"<em>{seg}</em>"
            if b and not is_heading:
                seg = f"<strong>{seg}</strong>"
            chunks.append(seg)
        elif loc == "oMath":
            tex = _omml_to_latex(ch)
            src_attr = f' data-math-src="{html.escape("$" + tex + "$", quote=True)}"' if tex else ""
            chunks.append(f'<span class="paper-math-inline"{src_attr}>{omml_to_mathml(ch, False)}</span>')
    return "".join(chunks)


def _serialize_p_editable(
    p, is_heading: bool = False, *, include_soft: bool = False, unwrap_single_omathpara: bool = False
):
    items = []
    inline_maths = []
    non_empty_flags = []
    for ch in _iter_p_inline_nodes(
        p, include_soft=include_soft, unwrap_single_omathpara=unwrap_single_omathpara
    ):
        loc = _local(ch.tag)
        if loc == "oMath":
            idx = len(inline_maths) + 1
            tok = f"⟦公式{idx}⟧"
            inline_maths.append({
                "idx": idx,
                "token": tok,
                "mathml": omml_to_mathml(ch, False),
                "latex": _omml_to_latex(ch),
                "ommlXml": _serialize_omml_xml(ch),
            })
            items.append(("math", tok))
        elif loc == "r":
            txt = _run_plain_text(ch, include_sym=include_soft)
            if not txt:
                continue
            fl = _run_flags(ch)
            if txt.strip():
                non_empty_flags.append(fl)
            if items and items[-1][0] == "r" and items[-1][1] == fl:
                items[-1] = ("r", fl, items[-1][2] + txt)
            else:
                items.append(("r", fl, txt))
    all_bold = bool(non_empty_flags) and all(f[0] for f in non_empty_flags)
    out = []
    has_rich = bool(inline_maths)
    for it in items:
        if it[0] == "math":
            out.append(it[1])
            continue
        (b, itl, va), txt = it[1], it[2]
        if not txt.strip():
            out.append(txt)
            continue
        lead = txt[: len(txt) - len(txt.lstrip(" "))]
        trail = txt[len(txt.rstrip(" ")) :]
        core = txt.strip(" ")
        if va == "superscript":
            core = f"<sup>{core}</sup>"
            has_rich = True
        elif va == "subscript":
            core = f"<sub>{core}</sub>"
            has_rich = True
        if itl:
            core = f"<i>{core}</i>"
            has_rich = True
        if b and not (is_heading and all_bold):
            core = f"<b>{core}</b>"
            has_rich = True
        out.append(f"{lead}{core}{trail}")
    return "".join(out), inline_maths, has_rich


def _has_mixed_run_formatting(p) -> bool:
    sigs = set()
    for r in p.findall(f"{W}r"):
        if not _run_plain_text(r).strip():
            continue
        sigs.add(_run_flags(r))
        if len(sigs) > 1:
            return True
    return False


def _classify_p_lock(el, *, allow_inline_math: bool = False, allow_single_omathpara: bool = False):
    """Classify element protection as ('hard', reason), ('soft', reason), or ('', '')."""
    if (
        el.find(f".//{W}fldChar") is not None
        or el.find(f".//{W}fldSimple") is not None
        or el.find(f".//{W}instrText") is not None
        or el.find(f".//{W}delInstrText") is not None
    ):
        return ("hard", "含 Word 域代码 / 交叉引用 / 文献引用（强制保护，防破坏域代码）")
    if (
        el.find(f".//{W}commentRangeStart") is not None
        or el.find(f".//{W}commentRangeEnd") is not None
        or el.find(f".//{W}commentReference") is not None
    ):
        return ("hard", "含 Word 审阅批注（强制保护，防丢失批注）")
    if any(
        el.find(f".//{W}{t}") is not None
        for t in (
            "ins", "del", "moveFrom", "moveTo",
            "moveFromRangeStart", "moveFromRangeEnd", "moveToRangeStart", "moveToRangeEnd",
            "rPrChange", "pPrChange",
        )
    ):
        return ("hard", "含 Word 修订模式痕迹（强制保护，防破坏修订记录）")
    if el.find(f".//{W}sdt") is not None:
        return ("hard", "含内嵌 Word 目录 / 内容控件（强制保护，防破坏文档结构）")
    if el.find(f".//{W}footnoteReference") is not None or el.find(f".//{W}endnoteReference") is not None:
        return ("hard", "含 Word 脚注 / 尾注引用（强制保护，防破坏注释结构）")
    if el.find(f".//{W}object") is not None or el.find(f".//{W}pict") is not None:
        return ("hard", "含嵌入 OLE 对象 / 图片（强制保护，防破坏文档结构）")
    if (
        el.find(f".//{W}drawing") is not None
        or el.find(f".//{A}graphic") is not None
        or el.find(f".//{A}blip") is not None
    ):
        return ("hard", "含内嵌图形对象（强制保护，防破坏文档结构）")
    if el.find(f".//{W}sym") is not None:
        return ("hard", "含 Word 特殊符号节点 <w:sym>（强制保护，防丢失 Symbol/Wingdings 字符）")
    if el.find(f".//{W}ruby") is not None:
        return ("hard", "含 Word 拼音指南 <w:ruby>（强制保护，防丢失注音结构）")
    if el.find(f".//{W}control") is not None or el.find(f".//{W}subDoc") is not None:
        return ("hard", "含嵌入控件 / 子文档节点（强制保护，防破坏文档结构）")
    if el.find(f".//{W}permStart") is not None or el.find(f".//{W}permEnd") is not None:
        return ("hard", "含 Word 权限保护标记（强制保护，防破坏权限结构）")
    om_paras = el.findall(f".//{M}oMathPara")
    if om_paras:
        is_single_cell_omp = (
            allow_single_omathpara
            and len(om_paras) == 1
            and len([c for c in om_paras[0] if _local(c.tag) == "oMath"]) == 1
        )
        if not is_single_cell_omp:
            return ("hard", "含 Word 独立公式（强制保护，防破坏 OMML）")
    if not allow_inline_math and el.find(f".//{M}oMath") is not None:
        return ("hard", "含 Word 原生公式（表格内保护只读，防破坏 OMML）")
    if not allow_inline_math and _local(el.tag) == "p" and _has_mixed_run_formatting(el):
        return ("hard", "含段内多样式混排（保护只读防扁平化）")

    has_hyperlink = el.find(f".//{W}hyperlink") is not None
    has_special = (
        el.find(f".//{W}smartTag") is not None
        or el.find(f".//{W}customXml") is not None
        or el.find(f".//{MC}AlternateContent") is not None
    )
    if has_hyperlink and has_special:
        return ("soft", "含超链接及特殊内联元素（双击可确认强制解锁编辑）")
    if has_hyperlink:
        return ("soft", "含超链接（双击可确认强制解锁编辑）")
    if has_special:
        return ("soft", "含特殊内联扩展元素（双击可确认强制解锁编辑）")
    return ("", "")


def _has_complex_inline(el, allow_inline_math: bool = False) -> str:
    _, reason = _classify_p_lock(el, allow_inline_math=allow_inline_math)
    return reason


def _p_has_visible_content(p) -> bool:
    if _p_text(p).strip():
        return True
    return (
        p.find(f".//{M}oMath") is not None
        or p.find(f".//{M}oMathPara") is not None
        or p.find(f".//{W}drawing") is not None
        or p.find(f".//{W}object") is not None
        or p.find(f".//{W}pict") is not None
    )


def _has_table_structure_lock(tbl) -> str:
    if tbl.find(f".//{W}tbl") is not None:
        return "含嵌套表格（保护只读）"
    if (
        tbl.find(f".//{W}gridSpan") is not None
        or tbl.find(f".//{W}vMerge") is not None
        or tbl.find(f".//{W}hMerge") is not None
        or tbl.find(f".//{W}gridBefore") is not None
        or tbl.find(f".//{W}gridAfter") is not None
    ):
        return "含合并单元格（保护只读，防错位）"
    trs = tbl.findall(f"{W}tr")
    if not trs:
        return "空表格（保护只读）"
    col_counts = [len(tr.findall(f"{W}tc")) for tr in trs]
    if not col_counts or min(col_counts) <= 0 or len(set(col_counts)) > 1:
        return "含非规则行列结构（保护只读，防错位）"
    return ""


def _classify_table_cell(tc):
    ps = tc.findall(f"{W}p")
    if not ps:
        return ("hard", "单元格缺少段落节点（保护只读）", None)
    non_empty_ps = [p for p in ps if _p_has_visible_content(p)]
    if len(non_empty_ps) > 1:
        return ("hard", "含多段落单元格（该格只读）", None)
    target_p = non_empty_ps[0] if len(non_empty_ps) == 1 else ps[0]
    kind, reason = _classify_p_lock(tc, allow_inline_math=True, allow_single_omathpara=True)
    if kind:
        return ("hard", reason, target_p)
    return ("", "", target_p)


def _has_complex_table(tbl) -> str:
    struct_reason = _has_table_structure_lock(tbl)
    if struct_reason:
        return struct_reason
    first_cell_reason = ""
    has_editable_cell = False
    for tc in tbl.findall(f"{W}tr/{W}tc"):
        ck, creason, _ = _classify_table_cell(tc)
        if not ck:
            has_editable_cell = True
        elif not first_cell_reason:
            first_cell_reason = creason
    return "" if has_editable_cell else (first_cell_reason or "表格单元格均受保护只读")


def _has_table_delete_lock(tbl) -> str:
    struct_reason = _has_table_structure_lock(tbl)
    if struct_reason:
        return struct_reason
    if tbl.find(f".//{M}oMath") is not None or tbl.find(f".//{M}oMathPara") is not None:
        return "含 Word 原生公式（为防误删已禁止直接整表删除）"
    for tc in tbl.findall(f"{W}tr/{W}tc"):
        ck, creason, _ = _classify_table_cell(tc)
        if ck:
            return creason
    return ""


def _extract_drawing_info(p, rels: dict):
    blip = p.find(f".//{A}blip")
    if blip is None:
        return None
    rid = blip.get(f"{R}embed") or ""
    tgt = rels.get(rid, "")
    if not tgt:
        return None
    norm_rel = posixpath.normpath(tgt.replace("\\", "/")).lstrip("/")
    if norm_rel.startswith("word/"):
        norm_rel = norm_rel[5:]
    if not norm_rel.startswith("media/") or ".." in norm_rel.split("/"):
        return None
    docpr = p.find(f".//{WP}docPr")
    alt = ""
    if docpr is not None:
        alt = (docpr.get("descr") or docpr.get("title") or docpr.get("name") or "").strip()
    return {"imageRel": norm_rel, "imageAlt": alt or posixpath.basename(norm_rel)}


def _rows_to_pipe(rows) -> str:
    if not rows:
        return ""
    ncols = max((len(r) for r in rows), default=1)
    def fmt_row(r):
        padded = [(r[i] if i < len(r) else "").replace("|", "\\|").replace("\n", " ").strip() for i in range(ncols)]
        return "| " + " | ".join(padded) + " |"
    lines = [fmt_row(rows[0]), "| " + " | ".join(["---"] * ncols) + " |"]
    for r in rows[1:]:
        lines.append(fmt_row(r))
    return "\n".join(lines)


def parse_docx(docx_path: str) -> dict:
    abs_path = os.path.abspath(docx_path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"Word 文档不存在: {abs_path}")
    raw_bytes = Path(abs_path).read_bytes()
    file_hash = _sha1_bytes(raw_bytes)
    blocks = []
    plain_lines = []
    header_text = ""

    with zipfile.ZipFile(abs_path, "r") as zin:
        rels = _load_rels(zin)
        style_meta = _load_style_meta(zin)
        doc_default_sz_pt = _load_doc_default_sz_pt(zin)
        header_text = _extract_header_text(zin)
        doc_root = _parse_xml_safe(_read_zip_capped(zin, "word/document.xml"))
        body = doc_root.find(f"{W}body")
        if body is None:
            raise ValueError("无效的 .docx 文件：缺少 word/document.xml <w:body>")

        for idx, child in enumerate(list(body)):
            loc = _local(child.tag)
            if loc == "sectPr":
                continue
            if loc == "sdt":
                snippet = " ".join(_p_text(p).strip() for p in child.findall(f".//{W}p") if _p_text(p).strip())[:120]
                sdt_reason = "Word 目录 / 内容控件（保护只读，编辑正文后可在 Word 中更新域）"
                blocks.append({
                    "bodyIndex": idx, "startLine": idx, "endLine": idx,
                    "type": "protected", "role": "protected",
                    "raw": snippet or "[Word 目录 / 内容控件]",
                    "editable": False,
                    "movable": False,
                    "softLocked": False,
                    "hardLocked": True,
                    "lockReason": sdt_reason,
                    "protectedReason": sdt_reason,
                })
                plain_lines.append(snippet or "[SDT]")
                continue
            if loc == "tbl":
                trs = child.findall(f"{W}tr")
                eq_om = child.find(f".//{M}oMathPara")
                if eq_om is None:
                    eq_om = child.find(f".//{M}oMath")
                if len(trs) == 1 and eq_om is not None:
                    tag_txt = ""
                    for tc in trs[0].findall(f"{W}tc"):
                        if tc.find(f".//{M}oMathPara") is None and tc.find(f".//{M}oMath") is None:
                            ct = " ".join(_p_text(p).strip() for p in tc.findall(f"{W}p") if _p_text(p).strip())
                            if ct:
                                tag_txt = ct
                    raw_eq = f"[公式] {tag_txt}".strip()
                    eq_tbl_reason = "Word 原生公式表（保护只读，防破坏 OMML 与编号排版）"
                    blocks.append({
                        "bodyIndex": idx, "startLine": idx, "endLine": idx,
                        "type": "math", "role": "math", "raw": raw_eq,
                        "mathml": omml_to_mathml(eq_om, True),
                        "latex": _omml_to_latex(eq_om),
                        "ommlXml": _serialize_omml_xml(eq_om),
                        "tag": tag_txt,
                        "editable": False,
                        "movable": True,
                        "mathEditable": True,
                        "softLocked": False,
                        "hardLocked": True,
                        "lockReason": eq_tbl_reason,
                        "protectedReason": eq_tbl_reason,
                    })
                    plain_lines.append(raw_eq)
                    continue
                rows = []
                plain_rows = []
                cell_html_rows = []
                cell_inline_maths = []
                cell_locks = []
                has_cell_html = False
                has_cell_math = False
                has_cell_lock = False
                struct_reason = _has_table_structure_lock(child)
                complex_reason = _has_complex_table(child)
                for r_i, tr in enumerate(trs):
                    row_cells = []
                    row_plain = []
                    row_htmls = []
                    row_ims = []
                    row_locks = []
                    for tc in tr.findall(f"{W}tc"):
                        ps = tc.findall(f"{W}p")
                        plain_txt = "\n".join(_p_text(p) for p in ps).strip()
                        row_plain.append(plain_txt)
                        if not struct_reason:
                            ck, creason, target_p = _classify_table_cell(tc)
                        else:
                            ck, creason, target_p = ("hard", struct_reason, None)
                        if not ck and target_p is not None:
                            cell_edit, ims, _ = _serialize_p_editable(
                                target_p, is_heading=(r_i == 0), unwrap_single_omathpara=True
                            )
                            row_cells.append(cell_edit)
                            compact_ims = [
                                {"idx": im["idx"], "token": im["token"], "latex": im["latex"], "mathml": im["mathml"]}
                                for im in ims
                            ]
                            if compact_ims:
                                has_cell_math = True
                            row_ims.append(compact_ims)
                            row_locks.append("")
                        else:
                            row_cells.append(plain_txt)
                            row_ims.append([])
                            row_locks.append(creason or struct_reason)
                            if creason:
                                has_cell_lock = True
                        p_htmls = [_p_inline_html(p) for p in ps]
                        while p_htmls and not p_htmls[0].strip():
                            p_htmls.pop(0)
                        while p_htmls and not p_htmls[-1].strip():
                            p_htmls.pop()
                        cell_html = "<br>".join(p_htmls)
                        if not has_cell_html and (
                            tc.find(f".//{M}oMath") is not None
                            or any(tag in cell_html for tag in ("<strong>", "<em>", "<sup", "<sub>"))
                        ):
                            has_cell_html = True
                        row_htmls.append(cell_html)
                    rows.append(row_cells)
                    plain_rows.append(row_plain)
                    cell_html_rows.append(row_htmls)
                    cell_inline_maths.append(row_ims)
                    cell_locks.append(row_locks)
                pipe = _rows_to_pipe(rows)
                tbl_blk = {
                    "bodyIndex": idx, "startLine": idx, "endLine": idx,
                    "type": "table", "role": "table", "raw": pipe, "rows": rows,
                    "editable": not bool(complex_reason),
                    "movable": True,
                    "softLocked": False,
                    "hardLocked": bool(complex_reason),
                    "lockReason": complex_reason,
                    "protectedReason": complex_reason,
                }
                if has_cell_html:
                    tbl_blk["cellHtmlRows"] = cell_html_rows
                if has_cell_math:
                    tbl_blk["cellInlineMaths"] = cell_inline_maths
                if not complex_reason and has_cell_lock:
                    tbl_blk["cellLocks"] = cell_locks
                tbl_sz_pt = _resolve_table_font_size_pt(child, style_meta, doc_default_sz_pt)
                if isinstance(tbl_sz_pt, (int, float)) and not isinstance(tbl_sz_pt, bool) and math.isfinite(tbl_sz_pt):
                    tbl_blk["tableFontSizePt"] = float(tbl_sz_pt)
                blocks.append(tbl_blk)
                plain_lines.append(_rows_to_pipe(plain_rows))
                continue
            if loc != "p":
                continue
            has_sect_pr = child.find(f"{W}pPr/{W}sectPr") is not None

            omath_para = child.find(f"{M}oMathPara")
            if omath_para is not None:
                txt = _p_text(child).strip()
                om_reason = "Word 原生公式（Phase 1 保护只读，防破坏 OMML）"
                blocks.append({
                    "bodyIndex": idx, "startLine": idx, "endLine": idx,
                    "type": "math", "role": "math", "raw": txt or "[公式]",
                    "mathml": omml_to_mathml(omath_para, True),
                    "latex": _omml_to_latex(omath_para),
                    "ommlXml": _serialize_omml_xml(omath_para),
                    "editable": False,
                    "movable": not has_sect_pr,
                    "hasSectPr": has_sect_pr,
                    "mathEditable": True,
                    "softLocked": False,
                    "hardLocked": True,
                    "lockReason": om_reason,
                    "protectedReason": om_reason,
                })
                plain_lines.append(f"[公式] {txt}")
                continue

            img_info = _extract_drawing_info(child, rels)
            txt = _p_text(child)
            if img_info and not txt.strip():
                alt = img_info["imageAlt"]
                rel_src = img_info["imageRel"]
                img_reason = "Word 内嵌插图（可点击「+ 标记待改」记录修改要求）"
                blocks.append({
                    "bodyIndex": idx, "startLine": idx, "endLine": idx,
                    "type": "image", "role": "image",
                    "raw": f"![{alt}]({rel_src})",
                    "imageRel": rel_src, "imageAlt": alt,
                    "editable": False,
                    "movable": not has_sect_pr,
                    "hasSectPr": has_sect_pr,
                    "softLocked": False,
                    "hardLocked": True,
                    "lockReason": img_reason,
                    "protectedReason": img_reason,
                })
                plain_lines.append(f"![{alt}]({rel_src})")
                continue

            if not txt.strip():
                continue

            lvl = _detect_heading_level(child, style_meta)
            has_num = child.find(f"{W}pPr/{W}numPr") is not None
            ps_el = child.find(f"{W}pPr/{W}pStyle")
            style_id = ps_el.get(f"{W}val", "") if ps_el is not None else ""
            style_name = (style_meta.get(style_id, {}).get("name", "") if style_id else "")
            is_cap = _is_docx_caption_p(child, txt, style_id, style_name)
            lock_kind, lock_reason = _classify_p_lock(child, allow_inline_math=True)

            if lvl > 0:
                btype, role = "heading", f"h{min(3, lvl)}"
            elif is_cap:
                btype, role = "caption", "caption"
            elif has_num:
                btype, role = "list", "list"
            else:
                btype, role = "paragraph", "paragraph"

            is_hd = lvl > 0
            if lock_kind == "":
                raw_edit, inline_maths, has_rich = _serialize_p_editable(child, is_heading=is_hd)
            elif lock_kind == "soft":
                raw_edit, inline_maths, has_rich = _serialize_p_editable(child, is_heading=is_hd, include_soft=True)
            else:
                raw_edit, inline_maths, has_rich = txt, [], False
            blk = {
                "bodyIndex": idx, "startLine": idx, "endLine": idx,
                "type": btype, "role": role, "level": lvl, "styleId": style_id,
                "raw": raw_edit or txt,
                "editable": lock_kind == "",
                "movable": not has_sect_pr,
                "hasSectPr": has_sect_pr,
                "softLocked": lock_kind == "soft",
                "hardLocked": lock_kind == "hard",
                "lockReason": lock_reason,
                "protectedReason": lock_reason,
                "hasRich": bool(has_rich),
            }
            if inline_maths:
                blk["inlineMaths"] = inline_maths
            if has_rich or inline_maths or child.find(f".//{M}oMath") is not None:
                blk["htmlPreview"] = _p_inline_html(child, is_heading=is_hd)
            blocks.append(blk)
            plain_lines.append(txt)

    if not header_text:
        for b in blocks:
            if b["type"] == "heading" and b.get("level") == 1:
                header_text = b["raw"].strip()
                break

    st = os.stat(abs_path)
    return {
        "ok": True,
        "docKind": "docx",
        "path": abs_path,
        "fileHash": file_hash,
        "mtimeMs": st.st_mtime * 1000.0,
        "size": st.st_size,
        "headerText": header_text,
        "plainText": "\n".join(plain_lines),
        "blocks": blocks,
    }


INLINE_TAG_TOKEN_RE = re.compile(r"(⟦公式(\d+)⟧|⟦粘贴公式([1-9]\d?)⟧|<(/)?(b|i|sup|sub)>)")


def _parse_inline_tokens(s: str):
    tokens = []
    pos = 0
    for m in INLINE_TAG_TOKEN_RE.finditer(s):
        if m.start() > pos:
            tokens.append(("text", s[pos : m.start()]))
        if m.group(2) is not None:
            tokens.append(("math", int(m.group(2)), m.group(0)))
        elif m.group(3) is not None:
            tokens.append(("extra_math", m.group(0)))
        elif m.group(4):
            tokens.append(("close", m.group(5), m.group(0)))
        else:
            tokens.append(("open", m.group(5), m.group(0)))
        pos = m.end()
    if pos < len(s):
        tokens.append(("text", s[pos:]))

    matched = set()
    stack = []
    for idx, tok in enumerate(tokens):
        if tok[0] == "open":
            stack.append((tok[1], idx))
        elif tok[0] == "close":
            tag = tok[1]
            match_pos = -1
            for si in range(len(stack) - 1, -1, -1):
                if stack[si][0] == tag:
                    match_pos = si
                    break
            if match_pos != -1:
                matched.add(stack[match_pos][1])
                matched.add(idx)
                del stack[match_pos:]

    events = []
    b_depth = 0
    i_depth = 0
    va_stack = []

    def cur_state():
        return (b_depth > 0, i_depth > 0, va_stack[-1] if va_stack else "")

    def push_text(chunk: str):
        if not chunk:
            return
        st = cur_state()
        if events and events[-1][0] == "text" and events[-1][2] == st:
            events[-1] = ("text", events[-1][1] + chunk, st)
        else:
            events.append(("text", chunk, st))

    for idx, tok in enumerate(tokens):
        kind = tok[0]
        if kind == "text":
            push_text(tok[1])
        elif kind == "math":
            events.append(("math", tok[1], tok[2], cur_state()))
        elif kind == "extra_math":
            events.append(("extra_math", tok[1], cur_state()))
        elif kind == "open":
            if idx in matched:
                tag = tok[1]
                if tag == "b":
                    b_depth += 1
                elif tag == "i":
                    i_depth += 1
                elif tag == "sup":
                    va_stack.append("superscript")
                elif tag == "sub":
                    va_stack.append("subscript")
            else:
                push_text(tok[2])
        elif kind == "close":
            if idx in matched:
                tag = tok[1]
                if tag == "b":
                    b_depth = max(0, b_depth - 1)
                elif tag == "i":
                    i_depth = max(0, i_depth - 1)
                elif tag in ("sup", "sub"):
                    target_va = "superscript" if tag == "sup" else "subscript"
                    for si in range(len(va_stack) - 1, -1, -1):
                        if va_stack[si] == target_va:
                            del va_stack[si]
                            break
            else:
                push_text(tok[2])
    return events


def _append_text_run(p, text: str, base_rpr, *, bold: bool = False, italic: bool = False, vert_align: str = ""):
    if not text:
        return
    r = etree.SubElement(p, f"{W}r")
    rpr = copy.deepcopy(base_rpr) if base_rpr is not None else None
    if bold or italic or vert_align:
        if rpr is None:
            rpr = etree.Element(f"{W}rPr")
        if bold:
            for bt in ("b", "bCs"):
                el = _ensure_ordered(rpr, bt, RPR_ORDER)
                el.attrib.pop(f"{W}val", None)
        if italic:
            for it_t in ("i", "iCs"):
                el = _ensure_ordered(rpr, it_t, RPR_ORDER)
                el.attrib.pop(f"{W}val", None)
        if vert_align:
            _ensure_ordered(rpr, "vertAlign", RPR_ORDER).set(f"{W}val", vert_align)
    if rpr is not None:
        r.append(rpr)
    lines = str(text).replace("\r\n", "\n").split("\n")
    for li, ln in enumerate(lines):
        if li > 0:
            etree.SubElement(r, f"{W}br")
        tab_parts = ln.split("\t")
        for ti, seg in enumerate(tab_parts):
            if ti > 0:
                etree.SubElement(r, f"{W}tab")
            t = etree.SubElement(r, f"{W}t")
            if seg.startswith(" ") or seg.endswith(" ") or "  " in seg:
                t.set(f"{{{XML_NS}}}space", "preserve")
            t.text = seg


def _normalize_rpr_order(rpr):
    if rpr is None or len(rpr) <= 1:
        return rpr
    rank = {name: i for i, name in enumerate(RPR_ORDER)}
    ordered = sorted(
        enumerate(list(rpr)),
        key=lambda pair: (rank.get(_local(pair[1].tag), len(RPR_ORDER)), pair[0]),
    )
    for _, ch in ordered:
        rpr.append(ch)
    return rpr


def _collect_p_bookmarks(container, *, include_soft: bool = False, depth: int = 0):
    starts, ends = [], []
    if depth > 20:
        return starts, ends
    for ch in container:
        loc = _local(ch.tag)
        if loc == "bookmarkStart":
            starts.append(copy.deepcopy(ch))
        elif loc == "bookmarkEnd":
            ends.append(copy.deepcopy(ch))
        elif include_soft and loc in ("hyperlink", "smartTag", "customXml"):
            sub_s, sub_e = _collect_p_bookmarks(ch, include_soft=True, depth=depth + 1)
            starts.extend(sub_s)
            ends.extend(sub_e)
        elif include_soft and ch.tag == f"{MC}AlternateContent":
            choice = ch.find(f"{MC}Choice")
            fallback = ch.find(f"{MC}Fallback")
            branch = None
            if choice is not None:
                picked = list(_iter_p_inline_nodes(choice, include_soft=True, depth=depth + 1))
                if any(_local(n.tag) == "oMath" or _run_plain_text(n, include_sym=True) for n in picked):
                    branch = choice
            if branch is None and fallback is not None:
                branch = fallback
            if branch is None and choice is not None:
                branch = choice
            if branch is not None:
                sub_s, sub_e = _collect_p_bookmarks(branch, include_soft=True, depth=depth + 1)
                starts.extend(sub_s)
                ends.extend(sub_e)
    return starts, ends


def _is_hyperlink_style(style_id: str, style_meta: dict = None) -> bool:
    sid = (style_id or "").strip()
    if not sid:
        return False
    if "hyperlink" in sid.lower() or "超链接" in sid:
        return True
    if style_meta and sid in style_meta:
        sname = (style_meta[sid].get("name") or "").strip()
        if "hyperlink" in sname.lower() or "超链接" in sname:
            return True
    return False


def _run_inside_hyperlink(r) -> bool:
    cur = r.getparent()
    while cur is not None:
        loc = _local(cur.tag)
        if loc == "hyperlink":
            return True
        if loc == "p":
            break
        cur = cur.getparent()
    return False


def _strip_rpr_tags(rpr, *, keep_bold: bool, keep_italic: bool, strip_hyperlink: bool, strip_link_visuals: bool, style_meta: dict = None):
    if rpr is None:
        return None
    strip_tags = ["vertAlign"]
    if not keep_bold:
        strip_tags.extend(["b", "bCs"])
    if not keep_italic:
        strip_tags.extend(["i", "iCs"])
    if strip_link_visuals:
        strip_tags.extend(["u", "color"])
    for tag in strip_tags:
        for el in list(rpr.findall(f"{W}{tag}")):
            rpr.remove(el)
    if strip_hyperlink:
        for el in list(rpr.findall(f"{W}rStyle")):
            if _is_hyperlink_style(el.get(f"{W}val"), style_meta):
                rpr.remove(el)
    return rpr if len(rpr) > 0 else None


def _select_dominant_rpr(
    p, *, parse_inline: bool = True, is_heading: bool = False, include_soft: bool = False, style_meta: dict = None
):
    direct_runs = p.findall(f"{W}r")
    if direct_runs and any(_run_plain_text(r, include_sym=include_soft).strip() for r in direct_runs):
        runs = direct_runs
    elif include_soft:
        soft_runs = [el for el in _iter_p_inline_nodes(p, include_soft=True) if _local(el.tag) == "r"]
        runs = soft_runs if soft_runs else direct_runs
    else:
        runs = direct_runs

    non_empty_flags = []
    best_plain_len = -1
    best_plain_rpr = None
    best_plain_run = None
    has_plain_run = False
    for r in runs:
        txt = _run_plain_text(r, include_sym=include_soft)
        fl = _run_flags(r)
        stripped = txt.strip()
        if stripped:
            non_empty_flags.append(fl)
            if not fl[0] and not fl[1] and not fl[2]:
                has_plain_run = True
                if len(stripped) > best_plain_len:
                    best_plain_len = len(stripped)
                    best_plain_rpr = r.find(f"{W}rPr")
                    best_plain_run = r

    all_bold = bool(non_empty_flags) and all(f[0] for f in non_empty_flags)
    all_italic = bool(non_empty_flags) and all(f[1] for f in non_empty_flags)

    dom_rpr = None
    selected_run = None
    from_ppr = False
    if has_plain_run:
        if best_plain_rpr is not None:
            dom_rpr = copy.deepcopy(best_plain_rpr)
            selected_run = best_plain_run
    else:
        for r in runs:
            rpr = r.find(f"{W}rPr")
            if rpr is not None and not _run_flags(r)[2]:
                dom_rpr = copy.deepcopy(rpr)
                selected_run = r
                break
        if dom_rpr is None:
            for r in runs:
                rpr = r.find(f"{W}rPr")
                if rpr is not None:
                    dom_rpr = copy.deepcopy(rpr)
                    selected_run = r
                    break
        if dom_rpr is None:
            ppr = p.find(f"{W}pPr")
            if ppr is not None and ppr.find(f"{W}rPr") is not None:
                dom_rpr = copy.deepcopy(ppr.find(f"{W}rPr"))
                from_ppr = True

    keep_bold = (is_heading and all_bold) or (not parse_inline and all_bold)
    keep_italic = (not parse_inline and all_italic)
    if dom_rpr is not None:
        from_hyperlink = selected_run is not None and _run_inside_hyperlink(selected_run)
        had_link_rstyle = any(
            _is_hyperlink_style(el.get(f"{W}val"), style_meta) for el in dom_rpr.findall(f"{W}rStyle")
        )
        dom_rpr = _strip_rpr_tags(
            dom_rpr,
            keep_bold=keep_bold,
            keep_italic=keep_italic,
            strip_hyperlink=include_soft,
            strip_link_visuals=bool(include_soft and (from_hyperlink or had_link_rstyle)),
            style_meta=style_meta,
        )
        if dom_rpr is None and not from_ppr and include_soft and (from_hyperlink or had_link_rstyle):
            ppr = p.find(f"{W}pPr")
            if ppr is not None and ppr.find(f"{W}rPr") is not None:
                dom_rpr = _strip_rpr_tags(
                    copy.deepcopy(ppr.find(f"{W}rPr")),
                    keep_bold=keep_bold,
                    keep_italic=keep_italic,
                    strip_hyperlink=True,
                    strip_link_visuals=False,
                    style_meta=style_meta,
                )
    if keep_bold:
        if dom_rpr is None:
            dom_rpr = etree.Element(f"{W}rPr")
        el = _ensure_ordered(dom_rpr, "b", RPR_ORDER)
        el.attrib.pop(f"{W}val", None)
    return _normalize_rpr_order(dom_rpr)


def _replace_p_runs_preserving_props(
    p,
    new_text: str,
    parse_inline: bool = True,
    is_heading: bool = False,
    *,
    flatten_soft: bool = False,
    style_meta: dict = None,
    extra_ommls: dict = None,
    fallback_rpr=None,
    unwrap_single_omathpara: bool = False,
    allow_math_override: bool = True,
):
    dom_rpr = _select_dominant_rpr(
        p, parse_inline=parse_inline, is_heading=is_heading, include_soft=flatten_soft, style_meta=style_meta
    )
    if dom_rpr is None and fallback_rpr is not None:
        dom_rpr = copy.deepcopy(fallback_rpr)

    orig_maths = [
        copy.deepcopy(el)
        for el in _iter_p_inline_nodes(
            p, include_soft=flatten_soft, unwrap_single_omathpara=unwrap_single_omathpara
        )
        if _local(el.tag) == "oMath"
    ]
    keep_bookmarks_start, keep_bookmarks_end = _collect_p_bookmarks(p, include_soft=flatten_soft)
    for ch in list(p):
        if _local(ch.tag) != "pPr":
            p.remove(ch)

    for bm in keep_bookmarks_start:
        p.append(bm)
    s = str(new_text).replace("\r\n", "\n")
    if not parse_inline:
        if s:
            _append_text_run(p, s, dom_rpr)
    else:
        used_maths = set()
        for ev in _parse_inline_tokens(s):
            if ev[0] == "text":
                b, itl, va = ev[2]
                _append_text_run(p, ev[1], dom_rpr, bold=b, italic=itl, vert_align=va)
            elif ev[0] == "math":
                mi, raw_tok, (b, itl, va) = ev[1], ev[2], ev[3]
                if allow_math_override and extra_ommls and raw_tok in extra_ommls:
                    node = copy.deepcopy(extra_ommls[raw_tok])
                    _strip_bookmarks(node)
                    used_maths.add(mi)
                    p.append(node)
                elif 1 <= mi <= len(orig_maths):
                    node = copy.deepcopy(orig_maths[mi - 1])
                    if mi in used_maths:
                        _strip_bookmarks(node)
                    else:
                        used_maths.add(mi)
                    p.append(node)
                else:
                    _append_text_run(p, raw_tok, dom_rpr, bold=b, italic=itl, vert_align=va)
            elif ev[0] == "extra_math":
                raw_tok, (b, itl, va) = ev[1], ev[2]
                if extra_ommls and raw_tok in extra_ommls:
                    node = copy.deepcopy(extra_ommls[raw_tok])
                    _strip_bookmarks(node)
                    p.append(node)
                else:
                    _append_text_run(p, raw_tok, dom_rpr, bold=b, italic=itl, vert_align=va)
    for bm in keep_bookmarks_end:
        p.append(bm)


def _select_table_cell_fallback_rpr(tbl, tr, tc, *, is_header_row: bool = False, style_meta: dict = None):
    cands = [c for c in tr.findall(f"{W}tc") if c is not tc]
    for other_tr in tbl.findall(f"{W}tr"):
        if other_tr is not tr:
            cands.extend(other_tr.findall(f"{W}tc"))
    for cand_tc in cands:
        for cand_p in cand_tc.findall(f"{W}p"):
            rpr = _select_dominant_rpr(
                cand_p, parse_inline=True, is_heading=is_header_row, style_meta=style_meta
            )
            if rpr is not None:
                return rpr
    return None


def _split_pipe_table_line(line: str) -> list:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        bs = 0
        k = len(s) - 2
        while k >= 0 and s[k] == "\\":
            bs += 1
            k -= 1
        if bs % 2 == 0:
            s = s[:-1]
    cells = []
    buf = []
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            if s[i + 1] == "|":
                buf.append("|")
                i += 2
                continue
            buf.append(ch)
            buf.append(s[i + 1])
            i += 2
            continue
        if ch == "$" and (i + 1 < n and s[i + 1] != "$"):
            j = i + 1
            end = -1
            while j < n:
                if s[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if s[j] == "$":
                    if j > i + 1 and s[j - 1] not in (" ", "\t"):
                        end = j
                    break
                j += 1
            if end > i + 1:
                buf.append(s[i : end + 1])
                i = end + 1
                continue
        if ch == "|":
            cells.append("".join(buf).strip())
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    cells.append("".join(buf).strip())
    return cells


def _parse_pipe_table_text(pipe_text: str):
    raw_lines = [ln.strip() for ln in str(pipe_text or "").replace("\r\n", "\n").split("\n") if ln.strip()]
    rows = []
    for ln in raw_lines:
        if re.match(r"^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$", ln):
            continue
        rows.append(_split_pipe_table_line(ln))
    return rows


def _make_new_paragraph(body, ref_idx: int, text: str, role: str, spec: dict, style_ids: dict, *, extra_ommls: dict = None):
    new_p = etree.Element(f"{W}p")
    children = list(body)
    ref_p = None
    if not spec:
        for cand in [children[ref_idx]] + children[max(0, ref_idx - 3):ref_idx + 4]:
            if _local(cand.tag) == "p" and cand.find(f"{W}pPr/{W}sectPr") is None and cand.find(f"{W}pPr/{W}outlineLvl") is None:
                ref_p = cand
                break
    if ref_p is not None and ref_p.find(f"{W}pPr") is not None:
        ppr = copy.deepcopy(ref_p.find(f"{W}pPr"))
        for bad in ppr.findall(f"{W}sectPr"):
            ppr.remove(bad)
        new_p.append(ppr)
        dom_seed = _select_dominant_rpr(ref_p, parse_inline=True, is_heading=False)
        if dom_seed is not None:
            r_el = etree.SubElement(new_p, f"{W}r")
            r_el.append(dom_seed)
    _replace_p_runs_preserving_props(
        new_p, text, parse_inline=True, is_heading=role in ("h1", "h2", "h3"), extra_ommls=extra_ommls
    )
    if spec:
        _apply_role_spec_to_p(new_p, role or "paragraph", spec, style_ids)
    return new_p


_SPACER_FORBIDDEN_W = (
    "drawing", "pict", "object", "sectPr",
    "bookmarkStart", "bookmarkEnd",
    "fldChar", "fldSimple", "instrText", "delInstrText",
    "commentRangeStart", "commentRangeEnd", "commentReference",
    "footnoteReference", "endnoteReference",
    "sdt", "ins", "del", "sym", "hyperlink",
)


def _is_pure_empty_spacer_p(el) -> bool:
    if _local(el.tag) != "p":
        return False
    if _p_text(el).strip():
        return False
    if el.find(f".//{M}oMath") is not None or el.find(f".//{M}oMathPara") is not None:
        return False
    if el.find(f".//{A}graphic") is not None or el.find(f".//{A}blip") is not None:
        return False
    if any(el.find(f".//{W}{tag}") is not None for tag in _SPACER_FORBIDDEN_W):
        return False
    pb = el.find(f"{W}pPr/{W}pageBreakBefore")
    if pb is not None and (pb.get(f"{W}val") or "1").lower() not in ("0", "false"):
        return False
    for br in el.findall(f".//{W}br"):
        if (br.get(f"{W}type") or "").lower() in ("page", "column"):
            return False
    return True


def _replace_omath_in_para(omp, new_om):
    insert_at = None
    for ch in list(omp):
        if _local(ch.tag) == "oMath":
            if insert_at is None:
                insert_at = list(omp).index(ch)
            omp.remove(ch)
    if insert_at is None:
        omp.append(new_om)
    else:
        omp.insert(insert_at, new_om)


def _needs_ascii_space(raw_left: str, raw_right: str) -> bool:
    t_left, t_right = raw_left.rstrip(), raw_right.lstrip()
    return bool(
        t_left and t_right
        and not raw_left[-1].isspace() and not raw_right[0].isspace()
        and t_left[-1].isascii() and t_left[-1].isalnum()
        and t_right[0].isascii() and t_right[0].isalnum()
    )


def _make_space_run(base_rpr):
    r = etree.Element(f"{W}r")
    if base_rpr is not None:
        r.append(copy.deepcopy(base_rpr))
    t = etree.SubElement(r, f"{W}t")
    t.set(f"{{{XML_NS}}}space", "preserve")
    t.text = " "
    return r


def _drag_merge_docx_paragraphs(
    body, children: list, keep_idx: int, absorb_idx: int, placement: str, *,
    rels: dict, style_meta: dict, style_ids: dict, spec, role: str, enforce_spec: bool,
):
    if not (0 <= keep_idx < len(children)) or not (0 <= absorb_idx < len(children)) or keep_idx == absorb_idx:
        raise ValueError(f"无效的拖拽合并段落索引: {keep_idx} <- {absorb_idx}")
    keep_p, absorb_p = children[keep_idx], children[absorb_idx]
    if _local(keep_p.tag) != "p" or _local(absorb_p.tag) != "p":
        raise ValueError("仅支持拖拽合并两个普通 Word 段落")
    if keep_p.find(f".//{M}oMathPara") is not None or absorb_p.find(f".//{M}oMathPara") is not None:
        raise ValueError("独立公式段落禁止拖拽合并")
    if _extract_drawing_info(keep_p, rels) is not None or _extract_drawing_info(absorb_p, rels) is not None:
        raise ValueError("包含内嵌插图的段落禁止拖拽合并")
    if _detect_heading_level(keep_p, style_meta) > 0 or _detect_heading_level(absorb_p, style_meta) > 0:
        raise ValueError("标题段落禁止拖拽合并")
    if keep_p.find(f"{W}pPr/{W}sectPr") is not None or absorb_p.find(f"{W}pPr/{W}sectPr") is not None:
        raise ValueError("待合并段落包含页面分节符（控制页眉/页边距），为保护排版禁止合并")

    lock_keep, _ = _classify_p_lock(keep_p, allow_inline_math=True)
    lock_absorb, _ = _classify_p_lock(absorb_p, allow_inline_math=True)
    if lock_keep == "hard" or lock_absorb == "hard":
        raise ValueError("待合并段落包含目录、域代码、脚注或内嵌图形，已强制保护禁止合并")
    if lock_keep == "soft" or lock_absorb == "soft":
        raise ValueError("拖拽合并仅支持未锁定的普通可编辑段落（含超链接或特殊内联段落禁止合并）")

    dom_rpr = _select_dominant_rpr(keep_p, parse_inline=True, is_heading=False, style_meta=style_meta)
    if placement == "append":
        if _needs_ascii_space(_p_text(keep_p), _p_text(absorb_p)):
            keep_p.append(_make_space_run(dom_rpr))
        for ch in list(absorb_p):
            if _local(ch.tag) != "pPr":
                keep_p.append(ch)
    else:
        ins_nodes = [ch for ch in list(absorb_p) if _local(ch.tag) != "pPr"]
        if _needs_ascii_space(_p_text(absorb_p), _p_text(keep_p)):
            ins_nodes.append(_make_space_run(dom_rpr))
        ppr = keep_p.find(f"{W}pPr")
        ins_pos = list(keep_p).index(ppr) + 1 if ppr is not None else 0
        for offset, node in enumerate(ins_nodes):
            keep_p.insert(ins_pos + offset, node)

    lo, hi = min(keep_idx, absorb_idx), max(keep_idx, absorb_idx)
    mids = children[lo + 1 : hi]
    if mids and all(_is_pure_empty_spacer_p(mid) for mid in mids):
        for mid in mids:
            body.remove(mid)
    body.remove(absorb_p)
    if spec and enforce_spec:
        _apply_role_spec_to_p(keep_p, role or "paragraph", spec, style_ids)


def _merge_docx_paragraphs(
    body, children: list, first_idx: int, payload: dict, *,
    rels: dict, style_meta: dict, style_ids: dict,
    spec, role: str, enforce_spec: bool, force_unlock: bool, extra_ommls: dict,
):
    merge_idx_raw = payload.get("mergeBodyIndex", -1)
    if isinstance(merge_idx_raw, bool) or not isinstance(merge_idx_raw, int):
        raise ValueError("mergeBodyIndex 必须为整数")
    second_idx = int(merge_idx_raw)
    placement = str(payload.get("placement") or "append").strip()
    if placement not in ("append", "prepend"):
        raise ValueError(f"无效的合并位置参数 placement: {placement}")
    if bool(payload.get("dragMerge", False)):
        _drag_merge_docx_paragraphs(
            body, children, first_idx, second_idx, placement,
            rels=rels, style_meta=style_meta, style_ids=style_ids,
            spec=spec, role=role, enforce_spec=enforce_spec,
        )
        return
    if not (0 <= first_idx < second_idx < len(children)):
        raise ValueError(f"无效的合并段落索引: {first_idx} -> {second_idx}")
    first_p, second_p = children[first_idx], children[second_idx]
    if _local(first_p.tag) != "p" or _local(second_p.tag) != "p":
        raise ValueError("仅支持合并两个普通 Word 段落")
    if first_p.find(f".//{M}oMathPara") is not None or second_p.find(f".//{M}oMathPara") is not None:
        raise ValueError("独立公式段落禁止合并")
    if _extract_drawing_info(first_p, rels) is not None or _extract_drawing_info(second_p, rels) is not None:
        raise ValueError("包含内嵌插图的段落禁止合并")
    if _detect_heading_level(first_p, style_meta) > 0 or _detect_heading_level(second_p, style_meta) > 0:
        raise ValueError("标题段落禁止合并")
    if first_p.find(f"{W}pPr/{W}sectPr") is not None or second_p.find(f"{W}pPr/{W}sectPr") is not None:
        raise ValueError("待合并段落包含页面分节符（控制页眉/页边距），为保护排版禁止合并")

    lock_first, _ = _classify_p_lock(first_p, allow_inline_math=True)
    lock_second, _ = _classify_p_lock(second_p, allow_inline_math=True)
    if lock_first == "hard" or lock_second == "hard":
        raise ValueError("待合并段落包含目录、域代码、脚注或内嵌图形，已强制保护禁止合并")
    edited_side = str(payload.get("editedSide") or "").strip()
    if edited_side not in ("", "first", "second"):
        raise ValueError(f"非法的 editedSide 参数: {edited_side}")
    if lock_first == "soft" and not (edited_side == "first" and force_unlock):
        raise ValueError("上一段含超链接或特殊内联，请先解锁后再合并")
    if lock_second == "soft" and not (edited_side == "second" and force_unlock):
        raise ValueError("下一段含超链接或特殊内联，请先解锁后再合并")

    mids = children[first_idx + 1 : second_idx]
    if any(not _is_pure_empty_spacer_p(mid) for mid in mids):
        raise ValueError("两段之间包含分页、书签、表格或受保护内容，无法直接合并")

    if edited_side == "first" and "text" in payload and payload.get("text") is not None:
        _replace_p_runs_preserving_props(
            first_p, str(payload.get("text") or ""), parse_inline=True, is_heading=False,
            flatten_soft=(lock_first == "soft"), style_meta=style_meta, extra_ommls=extra_ommls,
        )
    elif edited_side == "second" and "text" in payload and payload.get("text") is not None:
        _replace_p_runs_preserving_props(
            second_p, str(payload.get("text") or ""), parse_inline=True, is_heading=False,
            flatten_soft=(lock_second == "soft"), style_meta=style_meta, extra_ommls=extra_ommls,
        )

    raw_t1, raw_t2 = _p_text(first_p), _p_text(second_p)
    t1, t2 = raw_t1.rstrip(), raw_t2.lstrip()
    if (
        t1 and t2 and not raw_t1[-1].isspace() and not raw_t2[0].isspace()
        and t1[-1].isascii() and t1[-1].isalnum() and t2[0].isascii() and t2[0].isalnum()
    ):
        dom_rpr = _select_dominant_rpr(
            first_p, parse_inline=True, is_heading=False, include_soft=(lock_first == "soft"), style_meta=style_meta
        )
        _append_text_run(first_p, " ", dom_rpr)

    for ch in list(second_p):
        if _local(ch.tag) != "pPr":
            first_p.append(ch)
    for mid in mids:
        body.remove(mid)
    body.remove(second_p)
    if spec and (enforce_spec or (edited_side == "first" and role)):
        _apply_role_spec_to_p(first_p, role or "paragraph", spec, style_ids)


def patch_docx(docx_path: str, payload: dict, *, force=None) -> dict:
    abs_path = os.path.abspath(docx_path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"Word 文档不存在: {abs_path}")
    disk_hash = _sha1_bytes(Path(abs_path).read_bytes())
    expected = (payload.get("expectedHash") or "").strip()
    if expected and expected != disk_hash:
        return {"ok": False, "conflict": True, "diskHash": disk_hash, "error": "磁盘 .docx 已被外部或 AI 更新"}

    op = str(payload.get("op") or "update").strip()
    raw_body_idx = payload.get("bodyIndex", -1)
    if isinstance(raw_body_idx, bool) or not isinstance(raw_body_idx, int):
        raise ValueError("bodyIndex 必须为整数")
    body_idx = raw_body_idx
    role = str(payload.get("role") or "").strip()
    spec = payload.get("spec") if isinstance(payload.get("spec"), dict) else None
    enforce_spec = bool(payload.get("enforceSpec", False))
    force_unlock = (
        bool(payload.get("force", False) or payload.get("forceUnlock", False))
        if force is None
        else bool(force)
    )
    raw_extra = payload.get("extraOmmls")
    extra_ommls = _parse_extra_ommls(raw_extra)
    compile_latex_math = bool(payload.get("compileLatexMath", False))
    mathml_fallbacks = payload.get("mathmlFallbacks") if isinstance(payload.get("mathmlFallbacks"), dict) else {}

    with zipfile.ZipFile(abs_path, "r") as zin:
        rels = _load_rels(zin)
        style_meta = _load_style_meta(zin)
        style_ids = _resolve_style_ids(zin)
        doc_root = _parse_xml_safe(_read_zip_capped(zin, "word/document.xml"))
    body = doc_root.find(f"{W}body")
    children = list(body)
    if body_idx < 0 or body_idx >= len(children):
        raise IndexError(f"无效的文档块索引: {body_idx}")
    target = children[body_idx]
    loc = _local(target.tag)
    if loc == "sectPr":
        raise ValueError("禁止修改或删除文档分节符 <w:sectPr>")

    if op == "insert_after":
        text = str(payload.get("text") or "在此输入新段落…")
        if compile_latex_math:
            text, merged_extra, compiled_count = compile_inline_latex_tokens(
                text,
                extra_ommls=raw_extra,
                mathml_fallbacks=mathml_fallbacks,
                latex_to_omml_fn=latex_to_omml,
            )
            if compiled_count > 0:
                extra_ommls = _parse_extra_ommls(
                    merged_extra,
                    max_items=MAX_EXTRA_OMML_ITEMS + MAX_INLINE_LATEX_SPANS,
                )
        new_p = _make_new_paragraph(body, body_idx, text, role or "paragraph", spec, style_ids, extra_ommls=extra_ommls)
        body.insert(body_idx + 1, new_p)
    elif op == "delete":
        if target.find(f"{W}pPr/{W}sectPr") is not None:
            raise ValueError("该段落包含页面分节符（控制页眉/页边距），为保护排版已禁止删除")
        if target.find(f".//{W}bookmarkStart") is not None or target.find(f".//{W}bookmarkEnd") is not None:
            raise ValueError("该块含交叉引用书签标记，为防止交叉引用失效已禁止删除")
        if loc == "sdt" or (loc == "tbl" and _has_table_delete_lock(target)):
            raise ValueError("该块含 Word 保护对象（公式/域代码/目录/图片/批注/合并表），Phase 1 禁止直接删除")
        if loc == "p":
            lock_kind, _ = _classify_p_lock(target, allow_inline_math=True)
            if lock_kind == "hard":
                raise ValueError("该段落包含目录、域代码、脚注或内嵌图形，已强制保护以防破坏原文档")
            if lock_kind == "soft" and not force_unlock:
                raise ValueError("该段落包含超链接或特殊内联元素，请双击确认解锁后再删除")
        elif _has_complex_inline(target, allow_inline_math=True):
            raise ValueError("该块含 Word 保护对象（公式/域代码/目录/图片/批注/合并表），Phase 1 禁止直接删除")
        body.remove(target)
    elif op == "update":
        if loc == "p":
            lock_kind, _ = _classify_p_lock(target, allow_inline_math=True)
            if lock_kind == "hard":
                raise ValueError("该段落包含目录、域代码、脚注或内嵌图形，已强制保护以防破坏原文档")
            if lock_kind == "soft" and not force_unlock:
                raise ValueError("该段落包含超链接或特殊内联元素，请双击确认解锁后再编辑")
            is_hd = (role in ("h1", "h2", "h3")) if role else (_detect_heading_level(target, style_meta) > 0)
            text_to_write = str(payload.get("text") or "")
            if compile_latex_math:
                text_to_write, merged_extra, compiled_count = compile_inline_latex_tokens(
                    text_to_write,
                    extra_ommls=raw_extra,
                    mathml_fallbacks=mathml_fallbacks,
                    latex_to_omml_fn=latex_to_omml,
                )
                if compiled_count > 0:
                    extra_ommls = _parse_extra_ommls(
                        merged_extra,
                        max_items=MAX_EXTRA_OMML_ITEMS + MAX_INLINE_LATEX_SPANS,
                    )
            _replace_p_runs_preserving_props(
                target,
                text_to_write,
                parse_inline=True,
                is_heading=is_hd,
                flatten_soft=(lock_kind == "soft"),
                style_meta=style_meta,
                extra_ommls=extra_ommls,
            )
            if spec and (enforce_spec or role):
                _apply_role_spec_to_p(target, role or "paragraph", spec, style_ids)
        elif loc == "tbl":
            tbl_reason = _has_complex_table(target)
            if tbl_reason:
                raise ValueError(f"受保护表格不可直接改写: {tbl_reason}")
            from_rows = isinstance(payload.get("rows"), list)
            rows = payload.get("rows") if from_rows else _parse_pipe_table_text(payload.get("text") or "")
            trs = target.findall(f"{W}tr")
            if len(rows) != len(trs):
                raise ValueError(f"表格行数不匹配（原表 {len(trs)} 行，提交 {len(rows)} 行）；Phase 1 仅支持原地改写已有单元格内容")
            for r_i, tr in enumerate(trs):
                tcs = tr.findall(f"{W}tc")
                if not isinstance(rows[r_i], list) or len(rows[r_i]) != len(tcs):
                    got_n = len(rows[r_i]) if isinstance(rows[r_i], list) else 0
                    raise ValueError(f"表格第 {r_i + 1} 行列数不匹配（原 {len(tcs)} 列，提交 {got_n} 列）")
            pending_updates = []
            for r_i, tr in enumerate(trs):
                tcs = tr.findall(f"{W}tc")
                for c_i, tc in enumerate(tcs):
                    ck, creason, target_p = _classify_table_cell(tc)
                    if not ck and target_p is not None:
                        orig_txt, _, _ = _serialize_p_editable(
                            target_p, is_heading=(r_i == 0), unwrap_single_omathpara=True
                        )
                    else:
                        orig_txt = "\n".join(_p_text(p) for p in tc.findall(f"{W}p")).strip()
                    raw_val = rows[r_i][c_i]
                    new_txt = "" if raw_val is None else str(raw_val)
                    unchanged = (new_txt == orig_txt) if from_rows else (new_txt.strip() == orig_txt.strip())
                    if unchanged:
                        continue
                    if ck or target_p is None:
                        raise ValueError(f"表格第 {r_i + 1} 行第 {c_i + 1} 列受保护只读，不可改写: {creason}")
                    cell_text_out = new_txt
                    cell_extra = extra_ommls
                    if compile_latex_math:
                        cell_text_out, merged_extra, compiled_count = compile_inline_latex_tokens(
                            new_txt,
                            extra_ommls=raw_extra,
                            mathml_fallbacks=mathml_fallbacks,
                            latex_to_omml_fn=latex_to_omml,
                        )
                        if compiled_count > 0:
                            cell_extra = _parse_extra_ommls(
                                merged_extra,
                                max_items=MAX_EXTRA_OMML_ITEMS + MAX_INLINE_LATEX_SPANS,
                            )
                    pending_updates.append((r_i, tr, tc, target_p, cell_text_out, cell_extra))
            if not pending_updates:
                return {**parse_docx(abs_path), "noop": True}
            for r_i, tr, tc, target_p, cell_text_out, cell_extra in pending_updates:
                fb_rpr = _select_table_cell_fallback_rpr(
                    target, tr, tc, is_header_row=(r_i == 0), style_meta=style_meta
                )
                _replace_p_runs_preserving_props(
                    target_p,
                    cell_text_out,
                    parse_inline=True,
                    is_heading=(r_i == 0),
                    style_meta=style_meta,
                    extra_ommls=cell_extra,
                    fallback_rpr=fb_rpr,
                    unwrap_single_omathpara=True,
                    allow_math_override=False,
                )
        else:
            raise ValueError(f"不支持修改该类型节点: {loc}")
    elif op == "update_math":
        omml_xml = payload.get("ommlXml")
        if not isinstance(omml_xml, str) or not omml_xml.strip():
            if "latex" not in payload or not isinstance(payload.get("latex"), str):
                raise ValueError("update_math 缺少有效的 ommlXml 或 latex 参数")
            clean_latex = strip_display_math_delimiters(payload.get("latex", ""))
            mml_fb = payload.get("mathmlFallback") or payload.get("mathml") or ""
            if not isinstance(mml_fb, str):
                mml_fb = ""
            conv = latex_to_omml(clean_latex, display=True, mathml_fallback=mml_fb)
            if not isinstance(conv, dict) or not conv.get("ok") or not conv.get("ommlXml"):
                raise ValueError((conv.get("error") if isinstance(conv, dict) else None) or "独立公式 LaTeX 转换失败")
            omml_xml = conv["ommlXml"]
        new_om = _parse_extra_ommls({"⟦公式1⟧": omml_xml})["⟦公式1⟧"]
        if loc == "p":
            omp = target.find(f"{M}oMathPara")
            if omp is None:
                raise ValueError("该段落不含可原地替换的 Word 独立公式 <m:oMathPara>")
            _replace_omath_in_para(omp, new_om)
        elif loc == "tbl":
            if len(target.findall(f"{W}tr")) != 1:
                raise ValueError("该表格不是可原地替换的单行 Word 公式表")
            omp = target.find(f".//{M}oMathPara")
            if omp is not None:
                _replace_omath_in_para(omp, new_om)
            else:
                om = target.find(f".//{M}oMath")
                if om is None:
                    raise ValueError("该表格不是可原地替换的 Word 公式表")
                parent = om.getparent()
                idx_in_parent = list(parent).index(om)
                parent.remove(om)
                parent.insert(idx_in_parent, new_om)
        else:
            raise ValueError("该块不是可原地替换的 Word 原生公式块")
    elif op == "merge_paragraphs":
        _merge_docx_paragraphs(
            body, children, body_idx, payload,
            rels=rels, style_meta=style_meta, style_ids=style_ids,
            spec=spec, role=role, enforce_spec=enforce_spec,
            force_unlock=force_unlock, extra_ommls=extra_ommls,
        )
    elif op == "move_block":
        target_raw = payload.get("targetBodyIndex", -1)
        if not isinstance(target_raw, int) or isinstance(target_raw, bool):
            raise ValueError("targetBodyIndex 必须为整数")
        target_idx = int(target_raw)
        position = str(payload.get("position") or "before").strip()
        if position not in ("before", "after"):
            raise ValueError(f"无效的移动目标位置: {position}")
        if not (0 <= body_idx < len(children)) or not (0 <= target_idx < len(children)):
            raise ValueError(f"无效的文档块移动索引: {body_idx} -> {target_idx}")
        src_el = children[body_idx]
        tgt_el = children[target_idx]
        if _local(src_el.tag) in ("sectPr", "sdt"):
            raise ValueError("受保护的目录或分节符不可拖动调整位置")
        if _local(src_el.tag) == "p" and src_el.find(f"{W}pPr/{W}sectPr") is not None:
            raise ValueError("该段落包含页面分节符（控制页眉/页边距），禁止拖动调整位置")
        if _local(src_el.tag) not in ("p", "tbl"):
            raise ValueError(f"不支持拖动调整该类型节点位置: {_local(src_el.tag)}")
        if _local(tgt_el.tag) == "sectPr":
            raise ValueError("不可将段落移动到文档末尾分节符之后")
        if (
            body_idx == target_idx
            or (position == "before" and body_idx == target_idx - 1)
            or (position == "after" and body_idx == target_idx + 1)
        ):
            return {**parse_docx(abs_path), "noop": True}
        body.remove(src_el)
        new_tgt_idx = list(body).index(tgt_el)
        body.insert(new_tgt_idx if position == "before" else new_tgt_idx + 1, src_el)
    else:
        raise ValueError(f"未知操作类型: {op}")

    _rewrite_docx_xml_atomic(abs_path, doc_root)
    return parse_docx(abs_path)


def extract_text(docx_path: str) -> dict:
    parsed = parse_docx(docx_path)
    return {"ok": True, "path": parsed["path"], "fileHash": parsed["fileHash"], "plainText": parsed["plainText"]}


def read_media(docx_path: str, rel_target: str) -> dict:
    abs_path = os.path.abspath(docx_path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"Word 文档不存在: {abs_path}")
    clean = posixpath.normpath(str(rel_target or "").replace("\\", "/")).lstrip("/")
    if clean.startswith("word/"):
        clean = clean[5:]
    if not clean.startswith("media/") or ".." in clean.split("/"):
        raise ValueError(f"非法的 Word 内嵌媒体路径: {rel_target}")
    ext = Path(clean).suffix.lower()
    if ext not in IMAGE_MIME:
        raise ValueError(f"不支持预览的内嵌图片格式: {ext}")
    member = f"word/{clean}"
    with zipfile.ZipFile(abs_path, "r") as zin:
        if member not in zin.namelist():
            raise FileNotFoundError(f"Word 内嵌图片不存在: {member}")
        raw = _read_zip_capped(zin, member, MAX_MEDIA_BYTES)
    return {"ok": True, "mime": IMAGE_MIME[ext], "ext": ext, "base64": base64.b64encode(raw).decode("ascii")}


def main():
    try:
        cmd = sys.argv[1] if len(sys.argv) > 1 else ""
        if cmd == "parse":
            out = parse_docx(sys.argv[2])
        elif cmd == "diff-docx":
            if len(sys.argv) < 4:
                raise ValueError("diff-docx 命令需要 <snap_docx> <cur_docx> 两个路径参数")
            out = diff_docx_paragraphs(sys.argv[2], sys.argv[3])
        elif cmd == "patch":
            cli_args = sys.argv[2:]
            cli_force = "--force" in cli_args
            pos_args = [a for a in cli_args if a != "--force"]
            if not pos_args:
                raise ValueError("patch 命令缺少目标 .docx 路径")
            payload = json.loads(sys.stdin.read() or "{}")
            if cli_force:
                payload["force"] = True
            out = patch_docx(pos_args[0], payload)
        elif cmd == "extract-spec":
            out = extract_spec_from_docx(sys.argv[2])
        elif cmd == "apply-spec":
            payload = json.loads(sys.stdin.read() or "{}")
            out = apply_spec_to_docx(sys.argv[2], payload.get("spec") or payload, str(payload.get("expectedHash") or ""))
        elif cmd == "extract-text":
            out = extract_text(sys.argv[2])
        elif cmd == "read-media":
            out = read_media(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "")
        elif cmd == "latex-to-omml":
            payload = json.loads(sys.stdin.read() or "{}")
            if not isinstance(payload, dict):
                raise ValueError("latex-to-omml 输入必须为 JSON 对象")
            raw_mml = payload.get("mathml", "")
            if raw_mml is None:
                raw_mml = ""
            if not isinstance(raw_mml, str):
                raise ValueError("mathml 参数必须为字符串")
            out = latex_to_omml(payload.get("latex"), bool(payload.get("display", False)), raw_mml)
        else:
            raise ValueError(f"Unknown command: {cmd}")
        print(json.dumps(out, ensure_ascii=False))
    except PermissionError as exc:
        print(json.dumps({"ok": False, "locked": True, "error": str(exc)}, ensure_ascii=False))
        sys.exit(2)
    except (ValueError, IndexError) as exc:
        print(json.dumps({"ok": False, "statusCode": 400, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
