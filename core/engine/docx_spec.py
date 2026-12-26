# -*- coding: utf-8 -*-
"""Word style metadata detection, spec extraction, and in-place layout/style application."""

import os
import re
import sys
import zipfile
from pathlib import Path

_ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
if _ENGINE_DIR not in sys.path:
    sys.path.insert(0, _ENGINE_DIR)

from docx_xml import (
    M, PPR_ORDER, RPR_ORDER, SECTPR_ORDER, TBLPR_ORDER, TCPR_ORDER, VALID_ALIGNS, W,
    _ensure_first, _ensure_ordered, _local, _p_text, _parse_xml_safe,
    _read_zip_capped, _rewrite_docx_xml_atomic, _run_flags, _set_bdr, _sha1_bytes,
)


def _load_style_meta(zin: zipfile.ZipFile) -> dict:
    meta = {}
    if "word/styles.xml" not in zin.namelist():
        return meta
    root = _parse_xml_safe(_read_zip_capped(zin, "word/styles.xml"))
    for st in root.findall(f"{W}style"):
        sid = st.get(f"{W}styleId", "")
        if not sid:
            continue
        name_el = st.find(f"{W}name")
        name = name_el.get(f"{W}val", "") if name_el is not None else ""
        lvl_el = st.find(f"{W}pPr/{W}outlineLvl")
        olvl = int(lvl_el.get(f"{W}val")) if (lvl_el is not None and (lvl_el.get(f"{W}val") or "").isdigit()) else None
        meta[sid] = {"id": sid, "name": name, "outlineLvl": olvl, "el": st}
    return meta


def _detect_heading_level(p, style_meta: dict) -> int:
    ppr = p.find(f"{W}pPr")
    if ppr is None:
        return 0
    ol = ppr.find(f"{W}outlineLvl")
    if ol is not None and (ol.get(f"{W}val") or "").isdigit():
        v = int(ol.get(f"{W}val"))
        if 0 <= v <= 3:
            return v + 1
    ps = ppr.find(f"{W}pStyle")
    if ps is not None:
        sid = ps.get(f"{W}val", "")
        info = style_meta.get(sid, {})
        if info.get("outlineLvl") is not None and 0 <= info["outlineLvl"] <= 3:
            return info["outlineLvl"] + 1
        probe = f"{sid} {info.get('name', '')}".lower()
        m = re.search(r"(?:heading|标题)\s*([1-4])", probe)
        if m:
            return int(m.group(1))
        if sid in ("1", "2", "3", "4"):
            return int(sid)
    return 0


def _extract_header_text(zin: zipfile.ZipFile) -> str:
    hdr_names = sorted(
        (n for n in zin.namelist() if re.match(r"^word/header\d+\.xml$", n)),
        key=lambda n: int(re.search(r"(\d+)", n).group(1)),
    )
    front_re = re.compile(r"^(?:摘\s*要|ABSTRACT|目\s*录|图目录|表目录|主要符号表|缩略词表|致\s*谢)$", re.I)
    first_any = ""
    first_body = ""
    for name in hdr_names:
        try:
            hroot = _parse_xml_safe(_read_zip_capped(zin, name))
            txt = " ".join(_p_text(p).strip() for p in hroot.findall(f".//{W}p") if _p_text(p).strip())
            if not txt:
                continue
            if not first_any:
                first_any = txt[:120]
            if not front_re.match(txt):
                if re.search(r"学位论文|大学|University|Thesis|Dissertation", txt, re.I):
                    return txt[:120]
                if not first_body:
                    first_body = txt[:120]
        except Exception:
            pass
    return first_body or first_any


_CAPTION_PREFIX_RE = re.compile(r"^(?:图|表)\s*[0-9A-Za-z]+[-—.][0-9A-Za-z]+(?:\s|[:：]|$)")
_CAPTION_PROSE_PRED_RE = re.compile(
    r"^(?:图|表)\s*[0-9A-Za-z]+[-—.][0-9A-Za-z]+(?:\s*\([A-Za-z0-9]+\))?\s*"
    r"(?:(?:展示|给出|列出|表明|描绘|反映|呈现|刻画|归纳|揭示|体现)了?|"
    r"(?:对比|说明|统计|显示|总结|比较|验证|绘制|分析|汇总|记录)了|"
    r"所示|可见|可以看出|中(?:展示|给出|列出|表明|可见|所示|可以看出|包含|，|的)|"
    r"为(?:了|此|如下|本文)|是|与|和|分别)"
)


def _is_docx_caption_p(p_el, txt: str, style_id: str, style_name: str) -> bool:
    if re.search(r"caption|题注|图题|表题", f"{style_id} {style_name}", re.I):
        return True
    s = (txt or "").strip()
    if not s or len(s) > 80:
        return False
    if not _CAPTION_PREFIX_RE.match(s):
        return False
    if any(ch in s for ch in ("。", "；", "！", "？")):
        return False
    if _CAPTION_PROSE_PRED_RE.match(s):
        return False
    ppr = p_el.find(f"{W}pPr") if p_el is not None else None
    if ppr is not None:
        jc = ppr.find(f"{W}jc")
        jc_val = (jc.get(f"{W}val") or "").lower() if jc is not None else ""
        if jc_val in ("both", "left"):
            return False
        ind = ppr.find(f"{W}ind")
        if ind is not None:
            for attr in (f"{W}firstLine", f"{W}firstLineChars"):
                raw_v = ind.get(attr) or ""
                if raw_v.isdigit() and int(raw_v) > 0:
                    return False
    return True


def _twips_to_cm(val, default_cm: float) -> float:
    try:
        return round(int(val) / 567.0, 2)
    except Exception:
        return default_cm


def _read_rpr_props(rpr) -> dict:
    out = {}
    if rpr is None:
        return out
    rf = rpr.find(f"{W}rFonts")
    if rf is not None:
        if rf.get(f"{W}eastAsia"):
            out["font_cn"] = rf.get(f"{W}eastAsia")
        if rf.get(f"{W}ascii") or rf.get(f"{W}hAnsi"):
            out["font_en"] = rf.get(f"{W}ascii") or rf.get(f"{W}hAnsi")
    sz = rpr.find(f"{W}sz")
    if sz is not None and (sz.get(f"{W}val") or "").isdigit():
        out["size_pt"] = round(int(sz.get(f"{W}val")) / 2.0, 1)
    if rpr.find(f"{W}b") is not None:
        bval = rpr.find(f"{W}b").get(f"{W}val", "1")
        out["bold"] = bval not in ("0", "false")
    return out


def _read_ppr_props(ppr) -> dict:
    out = {}
    if ppr is None:
        return out
    sp = ppr.find(f"{W}spacing")
    if sp is not None:
        lr = sp.get(f"{W}lineRule", "")
        lv = sp.get(f"{W}line", "")
        if lv.isdigit():
            if lr == "exact":
                out["line_spacing_type"] = "exact"
                out["line_spacing_val"] = round(int(lv) / 20.0, 1)
            else:
                out["line_spacing_type"] = "multiple"
                out["line_spacing_val"] = round(int(lv) / 240.0, 2)
        if (sp.get(f"{W}before") or "").isdigit():
            out["space_before_pt"] = round(int(sp.get(f"{W}before")) / 20.0, 1)
        if (sp.get(f"{W}after") or "").isdigit():
            out["space_after_pt"] = round(int(sp.get(f"{W}after")) / 20.0, 1)
    ind = ppr.find(f"{W}ind")
    if ind is not None:
        if (ind.get(f"{W}firstLineChars") or "").isdigit():
            out["first_line_indent_chars"] = round(int(ind.get(f"{W}firstLineChars")) / 100.0, 1)
        elif (ind.get(f"{W}firstLine") or "").isdigit():
            out["first_line_indent_chars"] = round(int(ind.get(f"{W}firstLine")) / 240.0, 1)
    jc = ppr.find(f"{W}jc")
    if jc is not None and jc.get(f"{W}val") in ("left", "center", "right", "both"):
        out["align"] = "left" if jc.get(f"{W}val") == "both" else jc.get(f"{W}val")
    return out


def extract_spec_from_docx(docx_path: str) -> dict:
    abs_path = os.path.abspath(docx_path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"Word 模板不存在: {abs_path}")
    spec = {
        "name": Path(abs_path).stem + "（提取规范）",
        "description": f"从 {Path(abs_path).name} 自动提取的真实 Word 样式规范",
        "margin_top_cm": 2.54, "margin_bottom_cm": 2.54,
        "margin_left_cm": 3.17, "margin_right_cm": 3.17,
        "body_font_cn": "SimSun", "body_font_en": "Times New Roman", "body_size_pt": 12.0,
        "line_spacing_type": "multiple", "line_spacing_val": 1.5, "first_line_indent_chars": 2.0,
        "space_before_pt": 0.0, "space_after_pt": 0.0,
        "h1": {"font_cn": "SimHei", "font_en": "Times New Roman", "size_pt": 16.0, "bold": True, "align": "center", "space_before_pt": 18.0, "space_after_pt": 12.0},
        "h2": {"font_cn": "SimHei", "font_en": "Times New Roman", "size_pt": 14.0, "bold": True, "align": "left", "space_before_pt": 12.0, "space_after_pt": 6.0},
        "h3": {"font_cn": "SimHei", "font_en": "Times New Roman", "size_pt": 12.0, "bold": True, "align": "left", "space_before_pt": 6.0, "space_after_pt": 4.0},
        "three_line_table": True, "table_size_pt": 10.5, "page_number": True, "header_text": "",
    }
    notes = []
    with zipfile.ZipFile(abs_path, "r") as zin:
        spec["header_text"] = _extract_header_text(zin)
        doc_root = _parse_xml_safe(_read_zip_capped(zin, "word/document.xml"))
        pg_mar = doc_root.find(f"{W}body/{W}sectPr/{W}pgMar")
        if pg_mar is None:
            all_mars = doc_root.findall(f".//{W}sectPr/{W}pgMar")
            pg_mar = all_mars[-1] if all_mars else None
        if pg_mar is not None:
            spec["margin_top_cm"] = _twips_to_cm(pg_mar.get(f"{W}top"), 2.54)
            spec["margin_bottom_cm"] = _twips_to_cm(pg_mar.get(f"{W}bottom"), 2.54)
            spec["margin_left_cm"] = _twips_to_cm(pg_mar.get(f"{W}left"), 3.17)
            spec["margin_right_cm"] = _twips_to_cm(pg_mar.get(f"{W}right"), 3.17)
            notes.append(f"页边距 {spec['margin_top_cm']}/{spec['margin_bottom_cm']}/{spec['margin_left_cm']}/{spec['margin_right_cm']}cm")

        if "word/styles.xml" in zin.namelist():
            sroot = _parse_xml_safe(_read_zip_capped(zin, "word/styles.xml"))
            def_r = _read_rpr_props(sroot.find(f"{W}docDefaults/{W}rPrDefault/{W}rPr"))
            def_p = _read_ppr_props(sroot.find(f"{W}docDefaults/{W}pPrDefault/{W}pPr"))
            if def_r.get("font_cn"): spec["body_font_cn"] = def_r["font_cn"]
            if def_r.get("font_en"): spec["body_font_en"] = def_r["font_en"]
            if def_r.get("size_pt"): spec["body_size_pt"] = def_r["size_pt"]
            for k in ("line_spacing_type", "line_spacing_val", "first_line_indent_chars", "space_before_pt", "space_after_pt"):
                if k in def_p: spec[k] = def_p[k]

            for st in sroot.findall(f"{W}style"):
                if st.get(f"{W}type") != "paragraph":
                    continue
                sid = st.get(f"{W}styleId", "")
                nm_el = st.find(f"{W}name")
                nm = (nm_el.get(f"{W}val", "") if nm_el is not None else "").lower()
                is_normal = (
                    st.get(f"{W}default") == "1"
                    or nm in ("normal", "正文")
                    or (sid.lower() == "normal" and not st.get(f"{W}customStyle"))
                )
                rp = _read_rpr_props(st.find(f"{W}rPr"))
                pp = _read_ppr_props(st.find(f"{W}pPr"))
                if is_normal:
                    if rp.get("font_cn"): spec["body_font_cn"] = rp["font_cn"]
                    if rp.get("font_en"): spec["body_font_en"] = rp["font_en"]
                    if rp.get("size_pt"): spec["body_size_pt"] = rp["size_pt"]
                    for k in ("line_spacing_type", "line_spacing_val", "first_line_indent_chars", "space_before_pt", "space_after_pt"):
                        if k in pp: spec[k] = pp[k]
                else:
                    m = re.search(r"(?:heading|标题)\s*([1-3])", f"{sid} {nm}", re.I)
                    if m:
                        hk = f"h{m.group(1)}"
                        for k in ("font_cn", "font_en", "size_pt", "bold"):
                            if k in rp: spec[hk][k] = rp[k]
                        for k in ("align", "space_before_pt", "space_after_pt"):
                            if k in pp: spec[hk][k] = pp[k]
        notes.append(f"正文 {spec['body_font_cn']}/{spec['body_font_en']} {spec['body_size_pt']}pt")
        notes.append(f"行距 {spec['line_spacing_type']}={spec['line_spacing_val']} · 缩进 {spec['first_line_indent_chars']}字符")
        if spec["header_text"]:
            notes.append(f"页眉「{spec['header_text'][:24]}」")
    return {"ok": True, "spec": spec, "matched_notes": notes}


def _set_rpr_from_spec(rpr, font_cn: str, font_en: str, size_pt: float, bold: bool = False):
    rf = _ensure_ordered(rpr, "rFonts", RPR_ORDER)
    rf.set(f"{W}ascii", font_en)
    rf.set(f"{W}hAnsi", font_en)
    rf.set(f"{W}eastAsia", font_cn)
    rf.set(f"{W}cs", font_en)
    hp = str(int(round(float(size_pt) * 2.0)))
    _ensure_ordered(rpr, "sz", RPR_ORDER).set(f"{W}val", hp)
    _ensure_ordered(rpr, "szCs", RPR_ORDER).set(f"{W}val", hp)
    for bt in ("b", "bCs"):
        el = rpr.find(f"{W}{bt}")
        if bold:
            if el is None:
                el = _ensure_ordered(rpr, bt, RPR_ORDER)
            el.attrib.pop(f"{W}val", None)
        elif el is not None:
            rpr.remove(el)


def _apply_role_spec_to_p(p, role: str, spec: dict, style_ids: dict = None, preserve_style: bool = False):
    if not spec:
        return
    ppr = _ensure_first(p, "pPr")
    style_ids = style_ids or {}
    body_cn = spec.get("body_font_cn", "SimSun")
    body_en = spec.get("body_font_en", "Times New Roman")
    body_sz = float(spec.get("body_size_pt", 12.0))

    if role in ("h1", "h2", "h3"):
        lvl = int(role[1])
        hcfg = spec.get(role) or {}
        fn_cn = hcfg.get("font_cn", "SimHei")
        fn_en = hcfg.get("font_en", body_en)
        sz_pt = float(hcfg.get("size_pt", {1: 16.0, 2: 14.0, 3: 12.0}[lvl]))
        bold = hcfg.get("bold", True)
        raw_al = str(hcfg.get("align", "center" if lvl == 1 else "left")).lower()
        align = raw_al if raw_al in VALID_ALIGNS else ("center" if lvl == 1 else "left")
        sb = int(round(float(hcfg.get("space_before_pt", 12.0)) * 20))
        sa = int(round(float(hcfg.get("space_after_pt", 6.0)) * 20))
        sid = style_ids.get(role) or f"Heading{lvl}"
        if not preserve_style:
            _ensure_ordered(ppr, "pStyle", PPR_ORDER).set(f"{W}val", sid)
        _ensure_ordered(ppr, "outlineLvl", PPR_ORDER).set(f"{W}val", str(lvl - 1))
        _ensure_ordered(ppr, "jc", PPR_ORDER).set(f"{W}val", align)
        ind = _ensure_ordered(ppr, "ind", PPR_ORDER)
        ind.set(f"{W}firstLine", "0")
        ind.set(f"{W}firstLineChars", "0")
        sp = _ensure_ordered(ppr, "spacing", PPR_ORDER)
        sp.set(f"{W}before", str(sb))
        sp.set(f"{W}after", str(sa))
        if spec.get("line_spacing_type") == "exact":
            lv = float(spec.get("line_spacing_val", 20.0))
            if lv >= sz_pt:
                sp.set(f"{W}line", str(int(round(lv * 20))))
                sp.set(f"{W}lineRule", "exact")
            else:
                sp.set(f"{W}line", "240")
                sp.set(f"{W}lineRule", "auto")
        else:
            sp.set(f"{W}line", "240")
            sp.set(f"{W}lineRule", "auto")
    else:
        ps = ppr.find(f"{W}pStyle")
        if not preserve_style:
            if role == "caption" and style_ids.get("caption"):
                _ensure_ordered(ppr, "pStyle", PPR_ORDER).set(f"{W}val", style_ids["caption"])
            elif ps is not None:
                _ensure_ordered(ppr, "pStyle", PPR_ORDER).set(f"{W}val", style_ids.get("normal") or "Normal")
            ol = ppr.find(f"{W}outlineLvl")
            if ol is not None:
                ppr.remove(ol)
        fn_cn, fn_en = body_cn, body_en
        sz_pt = float(spec.get("table_size_pt", 10.5)) if role == "caption" else body_sz
        bold = False
        _ensure_ordered(ppr, "jc", PPR_ORDER).set(f"{W}val", "center" if role == "caption" else "both")
        ind = _ensure_ordered(ppr, "ind", PPR_ORDER)
        if role == "paragraph":
            txt_lead = _p_text(p).strip()
            no_indent = bool(re.match(r"^(?:式中|其中[，,:：]|注[:：]|注意[:：])", txt_lead))
            ch = 0.0 if no_indent else float(spec.get("first_line_indent_chars", 2.0))
            ind.set(f"{W}firstLineChars", str(int(round(ch * 100))))
            ind.set(f"{W}firstLine", str(int(round(ch * body_sz * 20))))
        else:
            ind.set(f"{W}firstLineChars", "0")
            ind.set(f"{W}firstLine", "0")
        sp = _ensure_ordered(ppr, "spacing", PPR_ORDER)
        sp.set(f"{W}before", str(int(round(float(spec.get("space_before_pt", 0.0)) * 20))))
        sp.set(f"{W}after", str(int(round(float(spec.get("space_after_pt", 0.0)) * 20))))
        if spec.get("line_spacing_type") == "exact":
            sp.set(f"{W}line", str(int(round(float(spec.get("line_spacing_val", 20.0)) * 20))))
            sp.set(f"{W}lineRule", "exact")
        else:
            sp.set(f"{W}line", str(int(round(float(spec.get("line_spacing_val", 1.5)) * 240))))
            sp.set(f"{W}lineRule", "auto")

    pr_rpr = _ensure_ordered(ppr, "rPr", PPR_ORDER)
    _set_rpr_from_spec(pr_rpr, fn_cn, fn_en, sz_pt, bold=bold)
    for r in p.findall(f"{W}r"):
        if r.find(f"{W}drawing") is not None:
            continue
        run_bold = bold if role in ("h1", "h2", "h3") else _run_flags(r)[0]
        _set_rpr_from_spec(_ensure_first(r, "rPr"), fn_cn, fn_en, sz_pt, bold=run_bold)


def _apply_tbl_spec(tbl, spec: dict):
    if not spec or not spec.get("three_line_table", True):
        return
    tblPr = _ensure_first(tbl, "tblPr")
    _ensure_ordered(tblPr, "jc", TBLPR_ORDER).set(f"{W}val", "center")
    borders = _ensure_ordered(tblPr, "tblBorders", TBLPR_ORDER)
    _set_bdr(borders, "top", "single", 12)
    _set_bdr(borders, "left", "none")
    _set_bdr(borders, "bottom", "single", 12)
    for side in ("right", "insideH", "insideV"):
        _set_bdr(borders, side, "none")
    fn_cn = spec.get("body_font_cn", "SimSun")
    fn_en = spec.get("body_font_en", "Times New Roman")
    t_sz = float(spec.get("table_size_pt", 10.5))
    for r_idx, tr in enumerate(tbl.findall(f"{W}tr")):
        for tc in tr.findall(f"{W}tc"):
            tcPr = _ensure_first(tc, "tcPr")
            if r_idx == 0:
                _set_bdr(_ensure_ordered(tcPr, "tcBorders", TCPR_ORDER), "bottom", "single", 6)
            _ensure_ordered(tcPr, "vAlign", TCPR_ORDER).set(f"{W}val", "center")
            for p in tc.findall(f"{W}p"):
                ppr = _ensure_first(p, "pPr")
                ind = ppr.find(f"{W}ind")
                if ind is not None:
                    ppr.remove(ind)
                for r in p.findall(f"{W}r"):
                    _set_rpr_from_spec(_ensure_first(r, "rPr"), fn_cn, fn_en, t_sz, bold=(r_idx == 0))


def _apply_sect_margins(doc_root, spec: dict):
    if not spec:
        return
    for sect in doc_root.findall(f".//{W}sectPr"):
        pg_mar = _ensure_ordered(sect, "pgMar", SECTPR_ORDER)
        pg_mar.set(f"{W}top", str(int(round(float(spec.get("margin_top_cm", 2.54)) * 567))))
        pg_mar.set(f"{W}bottom", str(int(round(float(spec.get("margin_bottom_cm", 2.54)) * 567))))
        pg_mar.set(f"{W}left", str(int(round(float(spec.get("margin_left_cm", 3.17)) * 567))))
        pg_mar.set(f"{W}right", str(int(round(float(spec.get("margin_right_cm", 3.17)) * 567))))


def _resolve_style_ids(zin: zipfile.ZipFile) -> dict:
    ids = {"normal": "Normal", "h1": "Heading1", "h2": "Heading2", "h3": "Heading3", "caption": ""}
    meta = _load_style_meta(zin)
    for sid, info in meta.items():
        nm = (info.get("name") or "").lower()
        if nm in ("normal", "正文") or sid.lower() == "normal":
            ids["normal"] = sid
        elif re.search(r"caption|题注", f"{sid} {nm}", re.I):
            ids["caption"] = sid
        else:
            m = re.search(r"(?:heading|标题)\s*([1-3])", f"{sid} {nm}", re.I)
            if m:
                ids[f"h{m.group(1)}"] = sid
    return ids


def apply_spec_to_docx(
    docx_path: str, spec: dict, expected_hash: str = "", *,
    parse_docx_fn=None, has_complex_inline_fn=None,
) -> dict:
    if parse_docx_fn is None or has_complex_inline_fn is None:
        from docx_bridge import _has_complex_inline as _default_has_complex_inline
        from docx_bridge import parse_docx as _default_parse_docx
        if parse_docx_fn is None:
            parse_docx_fn = _default_parse_docx
        if has_complex_inline_fn is None:
            has_complex_inline_fn = _default_has_complex_inline
    abs_path = os.path.abspath(docx_path)
    if not os.path.isfile(abs_path):
        raise FileNotFoundError(f"Word 文档不存在: {abs_path}")
    if not isinstance(spec, dict) or not spec:
        raise ValueError("缺少有效的格式规范 spec")
    if expected_hash:
        disk_hash = _sha1_bytes(Path(abs_path).read_bytes())
        if disk_hash != expected_hash:
            return {"ok": False, "conflict": True, "diskHash": disk_hash, "error": "磁盘 .docx 已被外部或 AI 更新"}
    with zipfile.ZipFile(abs_path, "r") as zin:
        style_meta = _load_style_meta(zin)
        style_ids = _resolve_style_ids(zin)
        doc_root = _parse_xml_safe(_read_zip_capped(zin, "word/document.xml"))

    _apply_sect_margins(doc_root, spec)
    body = doc_root.find(f"{W}body")
    formatted_p = 0
    formatted_tbl = 0
    for child in list(body):
        loc = _local(child.tag)
        if loc == "tbl":
            if child.find(f".//{W}tbl") is None and child.find(f".//{M}oMathPara") is None and child.find(f".//{M}oMath") is None:
                _apply_tbl_spec(child, spec)
                formatted_tbl += 1
        elif loc == "p":
            if child.find(f".//{M}oMathPara") is not None:
                ppr = _ensure_first(child, "pPr")
                ind = _ensure_ordered(ppr, "ind", PPR_ORDER)
                ind.set(f"{W}firstLine", "0")
                ind.set(f"{W}firstLineChars", "0")
                continue
            if child.find(f".//{W}drawing") is not None and not _p_text(child).strip():
                ppr = _ensure_first(child, "pPr")
                ind = _ensure_ordered(ppr, "ind", PPR_ORDER)
                ind.set(f"{W}firstLine", "0")
                ind.set(f"{W}firstLineChars", "0")
                _ensure_ordered(ppr, "jc", PPR_ORDER).set(f"{W}val", "center")
                continue
            txt = _p_text(child).strip()
            if not txt or has_complex_inline_fn(child, allow_inline_math=True):
                continue
            lvl = _detect_heading_level(child, style_meta)
            has_num = child.find(f"{W}pPr/{W}numPr") is not None
            ps_el = child.find(f"{W}pPr/{W}pStyle")
            sid = ps_el.get(f"{W}val", "") if ps_el is not None else ""
            sname = style_meta.get(sid, {}).get("name", "") if sid else ""
            is_cap = _is_docx_caption_p(child, txt, sid, sname)
            if lvl > 0:
                role = f"h{min(3, lvl)}"
            elif is_cap:
                role = "caption"
            elif has_num:
                role = "list"
            else:
                role = "paragraph"
            _apply_role_spec_to_p(child, role, spec, style_ids, preserve_style=True)
            formatted_p += 1

    _rewrite_docx_xml_atomic(abs_path, doc_root)
    res = parse_docx_fn(abs_path)
    res["formattedParagraphs"] = formatted_p
    res["formattedTables"] = formatted_tbl
    return res
