# -*- coding: utf-8 -*-
"""Low-level OOXML namespaces, safety parsers, XML ordering, and atomic archive helpers."""

import hashlib
import os
import zipfile
from lxml import etree


W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
WP_NS = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
XML_NS = "http://www.w3.org/XML/1998/namespace"

W = f"{{{W_NS}}}"
M = f"{{{M_NS}}}"
R = f"{{{R_NS}}}"
A = f"{{{A_NS}}}"
WP = f"{{{WP_NS}}}"
MC = f"{{{MC_NS}}}"

IMAGE_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml; charset=utf-8",
    ".bmp": "image/bmp",
}

MAX_XML_BYTES = 20 * 1024 * 1024
MAX_MEDIA_BYTES = 25 * 1024 * 1024
MAX_OMML_DEPTH = 40
SAFE_XML_PARSER = etree.XMLParser(
    resolve_entities=False, no_network=True, load_dtd=False, dtd_validation=False, huge_tree=False
)


def _read_zip_capped(zin: zipfile.ZipFile, member: str, max_bytes: int = MAX_XML_BYTES) -> bytes:
    chunks = []
    total = 0
    with zin.open(member, "r") as fp:
        while True:
            buf = fp.read(65536)
            if not buf:
                break
            total += len(buf)
            if total > max_bytes:
                raise ValueError(f"压缩包内成员解压体积超过安全上限 ({max_bytes // (1024 * 1024)}MB): {member}")
            chunks.append(buf)
    return b"".join(chunks)


class _SecurityBlockedError(ValueError):
    """Raised when an untrusted input triggers an explicit security rejection (must fail closed)."""


def _parse_xml_safe(data: bytes):
    if b"<!DOCTYPE" in data[:4096].upper() or b"<!ENTITY" in data[:4096].upper():
        raise _SecurityBlockedError("OOXML XML 含非法 DOCTYPE/ENTITY 声明（已拦截 XXE）")
    return etree.fromstring(data, parser=SAFE_XML_PARSER)


def _sha1_bytes(data: bytes) -> str:
    return hashlib.sha1(data).hexdigest()


def _local(tag) -> str:
    if not isinstance(tag, str):
        return ""
    return tag.split("}", 1)[-1]


def _p_text(p) -> str:
    parts = []
    for node in p.iter():
        loc = _local(node.tag)
        if loc == "t" and node.text:
            parts.append(node.text)
        elif loc == "tab":
            parts.append("\t")
        elif loc in ("br", "cr"):
            parts.append("\n")
    return "".join(parts)


def _run_flags(r):
    rpr = r.find(f"{W}rPr")
    if rpr is None:
        return (False, False, "")
    b_el = rpr.find(f"{W}b")
    i_el = rpr.find(f"{W}i")
    va_el = rpr.find(f"{W}vertAlign")
    b = b_el is not None and (b_el.get(f"{W}val", "1") not in ("0", "false"))
    it = i_el is not None and (i_el.get(f"{W}val", "1") not in ("0", "false"))
    va = va_el.get(f"{W}val", "") if va_el is not None else ""
    return (b, it, va)


PPR_ORDER = [
    "pStyle", "keepNext", "keepLines", "pageBreakBefore", "framePr", "widowControl",
    "numPr", "suppressLineNumbers", "pBdr", "shd", "tabs", "suppressAutoHyphens",
    "kinsoku", "wordWrap", "overflowPunct", "topLinePunct", "autoSpaceDE", "autoSpaceDN",
    "bidi", "adjustRightInd", "snapToGrid", "spacing", "ind", "contextualSpacing",
    "mirrorIndents", "suppressOverlap", "jc", "textDirection", "textAlignment",
    "textboxTightWrap", "outlineLvl", "divId", "cnfStyle", "rPr", "sectPr", "pPrChange",
]
RPR_ORDER = [
    "rStyle", "rFonts", "b", "bCs", "i", "iCs", "caps", "smallCaps", "strike", "dstrike",
    "outline", "shadow", "emboss", "imprint", "noProof", "snapToGrid", "vanish", "webHidden",
    "color", "spacing", "w", "kern", "position", "sz", "szCs", "highlight", "u", "effect",
    "bdr", "shd", "fitText", "vertAlign", "rtl", "cs", "em", "lang", "eastAsianLayout",
    "specVanish", "oMath",
]
TBLPR_ORDER = [
    "tblStyle", "tblpPr", "tblOverlap", "bidiVisual", "tblStyleRowBandSize", "tblStyleColBandSize",
    "tblW", "jc", "tblCellSpacing", "tblInd", "tblBorders", "shd", "tblLayout", "tblCellMar",
    "tblLook", "tblCaption", "tblDescription",
]
BDR_ORDER = ["top", "left", "bottom", "right", "insideH", "insideV"]
TCPR_ORDER = [
    "cnfStyle", "tcW", "gridSpan", "hMerge", "vMerge", "tcBorders", "shd", "noWrap",
    "tcMar", "textDirection", "tcFitText", "vAlign", "hideMark", "headers",
]
SECTPR_ORDER = [
    "headerReference", "footerReference", "footnotePr", "endnotePr", "type", "pgSz", "pgMar",
    "paperSrc", "pgBorders", "lnNumType", "pgNumType", "cols", "formProt", "vAlign",
    "noEndnote", "titlePg", "textDirection", "bidi", "rtlGutter", "docGrid", "printerSettings",
]
VALID_ALIGNS = {"left", "center", "right", "both"}


def _ensure_first(parent, tag):
    el = parent.find(f"{W}{tag}")
    if el is None:
        el = etree.Element(f"{W}{tag}")
        parent.insert(0, el)
    return el


def _ensure_ordered(parent, tag, order_list):
    el = parent.find(f"{W}{tag}")
    if el is not None:
        return el
    el = etree.Element(f"{W}{tag}")
    rank = {name: i for i, name in enumerate(order_list)}
    my_r = rank.get(tag, len(order_list))
    ins_at = len(parent)
    for idx, ch in enumerate(parent):
        ch_r = rank.get(_local(ch.tag), len(order_list))
        if ch_r > my_r:
            ins_at = idx
            break
    parent.insert(ins_at, el)
    return el


def _set_bdr(parent, side, val, sz=None, color="000000"):
    b = _ensure_ordered(parent, side, BDR_ORDER)
    b.set(f"{W}val", val)
    if sz is not None:
        b.set(f"{W}sz", str(sz))
        b.set(f"{W}space", "0")
        b.set(f"{W}color", color)
    else:
        for k in ("sz", "space", "color"):
            b.attrib.pop(f"{W}{k}", None)


def _strip_bookmarks(node):
    for bm_tag in (f"{W}bookmarkStart", f"{W}bookmarkEnd"):
        for bm_el in list(node.findall(f".//{bm_tag}")):
            parent = bm_el.getparent()
            if parent is not None:
                parent.remove(bm_el)
    return node


def _rewrite_docx_xml_atomic(docx_path: str, new_doc_root):
    abs_path = os.path.abspath(docx_path)
    tmp_path = f"{abs_path}.{os.getpid()}.tmp"
    xml_bytes = etree.tostring(new_doc_root, xml_declaration=True, encoding="UTF-8", standalone="yes")
    try:
        with zipfile.ZipFile(abs_path, "r") as zin, zipfile.ZipFile(tmp_path, "w") as zout:
            for item in zin.infolist():
                data = xml_bytes if item.filename == "word/document.xml" else zin.read(item.filename)
                info = zipfile.ZipInfo(item.filename, date_time=item.date_time)
                info.compress_type = item.compress_type
                info.external_attr = item.external_attr
                zout.writestr(info, data)
        os.replace(tmp_path, abs_path)
    except PermissionError as exc:
        raise PermissionError(f"LOCKED: 该 .docx 文件正被桌面 Word 或其他程序锁定占用，请先关闭 Word 窗口后重试保存 ({exc})") from exc
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except Exception:
                pass
