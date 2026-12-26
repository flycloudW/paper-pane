# -*- coding: utf-8 -*-
"""Surgical OOXML (.docx) parser, OMML->MathML previewer, and lossless XML patcher."""

import base64
import copy
import difflib
import hashlib
import html
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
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


def _omml_val(parent, child_name: str, default: str = "") -> str:
    if parent is None:
        return default
    el = parent.find(f"{M}{child_name}")
    if el is None:
        return default
    return el.get(f"{M}val", default)


def _omml_children_mml(el, depth: int = 0) -> str:
    if el is None or depth > MAX_OMML_DEPTH:
        return "<mrow/>"
    parts = [_omml_node_to_mml(ch, depth + 1) for ch in el]
    parts = [p for p in parts if p]
    if not parts:
        return "<mrow/>"
    return parts[0] if len(parts) == 1 else f"<mrow>{''.join(parts)}</mrow>"


def _tokenize_math_text(txt: str) -> str:
    out = []
    i = 0
    n = len(txt)
    while i < n:
        ch = txt[i]
        if ch.isspace():
            i += 1
            continue
        if ch.isdigit():
            j = i + 1
            while j < n and (txt[j].isdigit() or txt[j] == "."):
                j += 1
            out.append(f"<mn>{html.escape(txt[i:j])}</mn>")
            i = j
        elif ch in "+-=<>*/()[]{}|,;:!·×÷±≤≥≠≈∈∉∑∫∂∇∞→←↔":
            out.append(f"<mo>{html.escape(ch)}</mo>")
            i += 1
        else:
            out.append(f"<mi>{html.escape(ch)}</mi>")
            i += 1
    if not out:
        return ""
    return out[0] if len(out) == 1 else f"<mrow>{''.join(out)}</mrow>"


def _omml_node_to_mml(el, depth: int = 0) -> str:
    if depth > MAX_OMML_DEPTH:
        return "<mtext>…</mtext>"
    loc = _local(el.tag)
    if loc in ("oMathParaPr", "rPr", "ctrlPr", "fPr", "sSupPr", "sSubPr", "sSubSupPr", "radPr", "dPr", "mPr", "naryPr", "accPr", "barPr", "limLowPr", "limUppPr", "funcPr", "boxPr"):
        return ""
    if loc in ("oMathPara", "oMath", "e", "box", "borderBox"):
        return _omml_children_mml(el, depth + 1)
    if loc == "r":
        txt = "".join(t.text or "" for t in el.findall(f"{M}t"))
        if not txt:
            return ""
        rpr = el.find(f"{M}rPr")
        sty = _omml_val(rpr, "sty", "")
        if sty == "p" or el.find(f"{M}rPr/{M}nor") is not None:
            return f"<mtext>{html.escape(txt)}</mtext>"
        return _tokenize_math_text(txt)
    if loc == "f":
        return f"<mfrac>{_omml_children_mml(el.find(f'{M}num'))}{_omml_children_mml(el.find(f'{M}den'))}</mfrac>"
    if loc == "sSup":
        return f"<msup>{_omml_children_mml(el.find(f'{M}e'))}{_omml_children_mml(el.find(f'{M}sup'))}</msup>"
    if loc == "sSub":
        return f"<msub>{_omml_children_mml(el.find(f'{M}e'))}{_omml_children_mml(el.find(f'{M}sub'))}</msub>"
    if loc == "sSubSup":
        return f"<msubsup>{_omml_children_mml(el.find(f'{M}e'))}{_omml_children_mml(el.find(f'{M}sub'))}{_omml_children_mml(el.find(f'{M}sup'))}</msubsup>"
    if loc == "rad":
        deg = el.find(f"{M}deg")
        base = _omml_children_mml(el.find(f"{M}e"))
        if deg is not None and len(deg):
            return f"<mroot>{base}{_omml_children_mml(deg)}</mroot>"
        return f"<msqrt>{base}</msqrt>"
    if loc == "d":
        dpr = el.find(f"{M}dPr")
        beg = html.escape(_omml_val(dpr, "begChr", "("))
        end = html.escape(_omml_val(dpr, "endChr", ")"))
        sep = html.escape(_omml_val(dpr, "sepChr", ","))
        es = [_omml_children_mml(c) for c in el.findall(f"{M}e")]
        mid = f"<mo>{sep}</mo>".join(es)
        return f"<mrow><mo>{beg}</mo>{mid}<mo>{end}</mo></mrow>"
    if loc == "nary":
        npr = el.find(f"{M}naryPr")
        op = html.escape(_omml_val(npr, "chr", "∫"))
        sub = el.find(f"{M}sub")
        sup = el.find(f"{M}sup")
        body = _omml_children_mml(el.find(f"{M}e"))
        has_sub = sub is not None and len(sub) > 0
        has_sup = sup is not None and len(sup) > 0
        if has_sub and has_sup:
            head = f"<msubsup><mo>{op}</mo>{_omml_children_mml(sub)}{_omml_children_mml(sup)}</msubsup>"
        elif has_sub:
            head = f"<msub><mo>{op}</mo>{_omml_children_mml(sub)}</msub>"
        elif has_sup:
            head = f"<msup><mo>{op}</mo>{_omml_children_mml(sup)}</msup>"
        else:
            head = f"<mo>{op}</mo>"
        return f"<mrow>{head}{body}</mrow>"
    if loc == "acc":
        ch = html.escape(_omml_val(el.find(f"{M}accPr"), "chr", "^"))
        return f"<mover>{_omml_children_mml(el.find(f'{M}e'))}<mo>{ch}</mo></mover>"
    if loc == "bar":
        pos = _omml_val(el.find(f"{M}barPr"), "pos", "top")
        tag = "munder" if pos == "bot" else "mover"
        return f"<{tag}>{_omml_children_mml(el.find(f'{M}e'))}<mo>‾</mo></{tag}>"
    if loc == "func":
        return f"<mrow>{_omml_children_mml(el.find(f'{M}fName'))}{_omml_children_mml(el.find(f'{M}e'))}</mrow>"
    if loc in ("limLow", "limUpp"):
        tag = "munder" if loc == "limLow" else "mover"
        return f"<{tag}>{_omml_children_mml(el.find(f'{M}e'))}{_omml_children_mml(el.find(f'{M}lim'))}</{tag}>"
    if loc == "m":
        rows = []
        for mr in el.findall(f"{M}mr"):
            cells = "".join(f"<mtd>{_omml_children_mml(c)}</mtd>" for c in mr.findall(f"{M}e"))
            rows.append(f"<mtr>{cells}</mtr>")
        return f"<mtable>{''.join(rows)}</mtable>"
    if loc == "eqArr":
        rows = "".join(f"<mtr><mtd>{_omml_children_mml(c)}</mtd></mtr>" for c in el.findall(f"{M}e"))
        return f"<mtable>{rows}</mtable>"
    return _omml_children_mml(el)


def omml_to_mathml(el, display_block: bool = True) -> str:
    inner = _omml_node_to_mml(el)
    if inner and inner != "<mrow/>" and not (inner.startswith("<mrow>") and inner.endswith("</mrow>")):
        inner = f"<mrow>{inner}</mrow>"
    disp = ' display="block"' if display_block else ""
    return f'<math xmlns="http://www.w3.org/1998/Math/MathML"{disp}>{inner}</math>'


MAX_EXTRA_OMML_BYTES = 65536
MAX_EXTRA_OMML_ITEMS = 32
EXTRA_OMML_KEY_RE = re.compile(r"^⟦(?:粘贴)?公式([1-9]\d?)⟧\Z")
_LATEX_CMD_END_RE = re.compile(r"\\[A-Za-z]+\Z")

_OMML_UNICODE_TO_LATEX = {
    "α": "\\alpha", "β": "\\beta", "γ": "\\gamma", "δ": "\\delta",
    "ε": "\\varepsilon", "ϵ": "\\epsilon", "ζ": "\\zeta", "η": "\\eta",
    "θ": "\\theta", "ϑ": "\\vartheta", "ι": "\\iota", "κ": "\\kappa",
    "λ": "\\lambda", "μ": "\\mu", "ν": "\\nu", "ξ": "\\xi",
    "π": "\\pi", "ϖ": "\\varpi", "ρ": "\\rho", "ϱ": "\\varrho",
    "σ": "\\sigma", "ς": "\\varsigma", "τ": "\\tau", "υ": "\\upsilon",
    "φ": "\\phi", "ϕ": "\\varphi", "χ": "\\chi", "ψ": "\\psi", "ω": "\\omega",
    "Γ": "\\Gamma", "Δ": "\\Delta", "Θ": "\\Theta", "Λ": "\\Lambda",
    "Ξ": "\\Xi", "Π": "\\Pi", "Σ": "\\Sigma", "Υ": "\\Upsilon",
    "Φ": "\\Phi", "Ψ": "\\Psi", "Ω": "\\Omega",
    "≤": "\\le", "≥": "\\ge", "≠": "\\ne", "≈": "\\approx",
    "≡": "\\equiv", "∼": "\\sim", "≃": "\\simeq", "≅": "\\cong", "∝": "\\propto",
    "×": "\\times", "÷": "\\div", "·": "\\cdot", "⋅": "\\cdot",
    "±": "\\pm", "∓": "\\mp", "−": "-", "∞": "\\infty",
    "∂": "\\partial", "∇": "\\nabla", "∈": "\\in", "∉": "\\notin",
    "⊂": "\\subset", "⊆": "\\subseteq", "⊃": "\\supset", "⊇": "\\supseteq",
    "∪": "\\cup", "∩": "\\cap", "∀": "\\forall", "∃": "\\exists",
    "→": "\\to", "←": "\\leftarrow", "↔": "\\leftrightarrow",
    "⇒": "\\Rightarrow", "⇐": "\\Leftarrow", "⇔": "\\Leftrightarrow",
    "⊤": "\\top", "⊥": "\\perp", "⋯": "\\cdots", "…": "\\ldots",
    "⋮": "\\vdots", "⋱": "\\ddots", "⟨": "\\langle", "⟩": "\\rangle",
    "‖": "\\|", "°": "^\\circ", "′": "'", "″": "''",
    "∑": "\\sum", "∏": "\\prod", "∫": "\\int", "∬": "\\iint",
    "∭": "\\iiint", "∮": "\\oint",
    "ℝ": "\\mathbb{R}", "ℕ": "\\mathbb{N}", "ℤ": "\\mathbb{Z}", "ℂ": "\\mathbb{C}",
}
_OMML_NARY_MAP = {
    "∑": "\\sum", "∫": "\\int", "∬": "\\iint", "∭": "\\iiint",
    "∮": "\\oint", "∯": "\\oiint", "∏": "\\prod", "∐": "\\coprod",
    "⋃": "\\bigcup", "⋂": "\\bigcap", "⋁": "\\bigvee", "⋀": "\\bigwedge",
    "⨁": "\\bigoplus", "⨂": "\\bigotimes",
}
_OMML_ACC_MAP = {
    "^": "\\hat", "\u0302": "\\hat", "ˆ": "\\hat",
    "‾": "\\bar", "¯": "\\bar", "_": "\\bar", "-": "\\bar", "\u0304": "\\bar", "\u0305": "\\bar",
    "→": "\\vec", "\u20d7": "\\vec",
    "~": "\\tilde", "˜": "\\tilde", "\u0303": "\\tilde", "∼": "\\tilde",
    ".": "\\dot", "˙": "\\dot", "\u0307": "\\dot",
    "¨": "\\ddot", "\u0308": "\\ddot",
    "\u0301": "\\acute", "\u0300": "\\grave", "\u0306": "\\breve", "\u030c": "\\check",
}
_OMML_DELIM_MAP = {
    "": ".", "(": "(", ")": ")", "[": "[", "]": "]",
    "{": "\\{", "}": "\\}", "|": "|", "‖": "\\|", "∥": "\\|",
    "⟨": "\\langle", "〈": "\\langle", "⟩": "\\rangle", "〉": "\\rangle",
    "⌈": "\\lceil", "⌉": "\\rceil", "⌊": "\\lfloor", "⌋": "\\rfloor",
}
_OMML_KNOWN_FUNCS = {
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
    "sinh", "cosh", "tanh", "coth", "exp", "ln", "log", "lg",
    "lim", "limsup", "liminf", "max", "min", "sup", "inf",
    "arg", "deg", "det", "dim", "gcd", "hom", "ker", "Pr", "mod",
}
_OMML_SKIP_PROPS = {
    "oMathParaPr", "rPr", "ctrlPr", "fPr", "sSupPr", "sSubPr", "sSubSupPr", "sPrePr",
    "radPr", "dPr", "mPr", "naryPr", "accPr", "barPr", "limLowPr", "limUppPr",
    "funcPr", "boxPr", "borderBoxPr", "eqArrPr", "groupChrPr", "phantPr", "mc", "mcs",
}


def _join_latex_parts(parts) -> str:
    out = ""
    for part in parts:
        if not part:
            continue
        if out and _LATEX_CMD_END_RE.search(out) and part[0].isascii() and part[0].isalnum():
            out += " " + part
        else:
            out += part
    return out


def _latex_from_text(txt: str) -> str:
    if not txt:
        return ""
    parts = []
    for ch in txt:
        if ch == "\u00a0":
            parts.append(" ")
        elif ch in _OMML_UNICODE_TO_LATEX:
            parts.append(_OMML_UNICODE_TO_LATEX[ch])
        else:
            parts.append(ch)
    return _join_latex_parts(parts)


def _omml_children_latex(el, depth: int = 0) -> str:
    if el is None or depth > MAX_OMML_DEPTH:
        return ""
    parts = [_omml_node_to_latex(ch, depth + 1) for ch in el]
    return _join_latex_parts([p for p in parts if p])


def _omml_nary_to_latex(el, depth: int) -> str:
    npr = el.find(f"{M}naryPr")
    ch = _omml_val(npr, "chr", "∫")
    op_cmd = _OMML_NARY_MAP.get(ch) or _latex_from_text(ch).strip() or "\\int"
    sub_hide = _omml_val(npr, "subHide", "") in ("1", "on", "true")
    sup_hide = _omml_val(npr, "supHide", "") in ("1", "on", "true")
    sub = "" if sub_hide else _omml_children_latex(el.find(f"{M}sub"), depth + 1).strip()
    sup = "" if sup_hide else _omml_children_latex(el.find(f"{M}sup"), depth + 1).strip()
    body = _omml_children_latex(el.find(f"{M}e"), depth + 1).strip()
    head = op_cmd
    if sub:
        head += f"_{{{sub}}}"
    if sup:
        head += f"^{{{sup}}}"
    return f"{head} {body}".strip() if body else head


def _omml_d_to_latex(el, depth: int) -> str:
    dpr = el.find(f"{M}dPr")
    beg_raw = _omml_val(dpr, "begChr", "(")
    end_raw = _omml_val(dpr, "endChr", ")")
    sep_raw = _omml_val(dpr, "sepChr", ",")
    beg = _OMML_DELIM_MAP.get(beg_raw, _latex_from_text(beg_raw) or ".")
    end = _OMML_DELIM_MAP.get(end_raw, _latex_from_text(end_raw) or ".")
    sep = _latex_from_text(sep_raw)
    es = [_omml_children_latex(c, depth + 1).strip() for c in el.findall(f"{M}e")]
    mid = f"{sep} ".join(es) if sep == "," else sep.join(es)
    return _join_latex_parts([f"\\left{beg}", mid, f"\\right{end}"])


def _omml_func_to_latex(el, depth: int) -> str:
    fn_el = el.find(f"{M}fName")
    body = _omml_children_latex(el.find(f"{M}e"), depth + 1).strip()
    f_tex = ""
    if fn_el is not None:
        has_struct = any(_local(c.tag) not in ("r", "ctrlPr") for c in fn_el)
        if has_struct:
            f_tex = _omml_children_latex(fn_el, depth + 1).strip()
        else:
            raw_fn = "".join(t.text or "" for t in fn_el.findall(f".//{M}t")).strip()
            if raw_fn in _OMML_KNOWN_FUNCS or re.fullmatch(r"[A-Za-z]+", raw_fn):
                f_tex = f"\\{raw_fn}"
            else:
                f_tex = _latex_from_text(raw_fn).strip()
    return f"{f_tex} {body}".strip() if body else f_tex


def _omml_node_to_latex(el, depth: int = 0) -> str:
    if el is None or depth > MAX_OMML_DEPTH:
        return ""
    loc = _local(el.tag)
    if loc in _OMML_SKIP_PROPS:
        return ""
    if loc == "oMathPara":
        maths = [ch for ch in el if _local(ch.tag) == "oMath"]
        if len(maths) > 1:
            rows = [_omml_node_to_latex(m, depth + 1).strip() for m in maths]
            return "\\begin{aligned} " + " \\\\ ".join(rows) + " \\end{aligned}"
        return _omml_children_latex(el, depth + 1)
    if loc in ("oMath", "e", "box", "borderBox", "phant"):
        return _omml_children_latex(el, depth + 1)
    if loc == "t":
        return _latex_from_text(el.text or "")
    if loc == "r":
        txt = "".join(t.text or "" for t in el.findall(f"{M}t"))
        return _latex_from_text(txt)
    if loc == "f":
        num = _omml_children_latex(el.find(f"{M}num"), depth + 1).strip()
        den = _omml_children_latex(el.find(f"{M}den"), depth + 1).strip()
        return f"\\frac{{{num}}}{{{den}}}"
    if loc == "sSup":
        return f"{{{_omml_children_latex(el.find(f'{M}e'), depth + 1).strip()}}}^{{{_omml_children_latex(el.find(f'{M}sup'), depth + 1).strip()}}}"
    if loc == "sSub":
        return f"{{{_omml_children_latex(el.find(f'{M}e'), depth + 1).strip()}}}_{{{_omml_children_latex(el.find(f'{M}sub'), depth + 1).strip()}}}"
    if loc == "sSubSup":
        b = _omml_children_latex(el.find(f"{M}e"), depth + 1).strip()
        sb = _omml_children_latex(el.find(f"{M}sub"), depth + 1).strip()
        sp = _omml_children_latex(el.find(f"{M}sup"), depth + 1).strip()
        return f"{{{b}}}_{{{sb}}}^{{{sp}}}"
    if loc == "sPre":
        b = _omml_children_latex(el.find(f"{M}e"), depth + 1).strip()
        sb = _omml_children_latex(el.find(f"{M}sub"), depth + 1).strip()
        sp = _omml_children_latex(el.find(f"{M}sup"), depth + 1).strip()
        return f"{{}}_{{{sb}}}^{{{sp}}}{{{b}}}"
    if loc == "rad":
        deg_hide = _omml_val(el.find(f"{M}radPr"), "degHide", "") in ("1", "on", "true")
        deg = "" if deg_hide else _omml_children_latex(el.find(f"{M}deg"), depth + 1).strip()
        body = _omml_children_latex(el.find(f"{M}e"), depth + 1).strip()
        return f"\\sqrt[{deg}]{{{body}}}" if deg else f"\\sqrt{{{body}}}"
    if loc == "nary":
        return _omml_nary_to_latex(el, depth)
    if loc == "d":
        return _omml_d_to_latex(el, depth)
    if loc == "func":
        return _omml_func_to_latex(el, depth)
    if loc == "acc":
        ch = _omml_val(el.find(f"{M}accPr"), "chr", "\u0302")
        cmd = _OMML_ACC_MAP.get(ch, "\\hat")
        return f"{cmd}{{{_omml_children_latex(el.find(f'{M}e'), depth + 1).strip()}}}"
    if loc == "bar":
        pos = _omml_val(el.find(f"{M}barPr"), "pos", "top")
        cmd = "\\underline" if pos == "bot" else "\\overline"
        return f"{cmd}{{{_omml_children_latex(el.find(f'{M}e'), depth + 1).strip()}}}"
    if loc in ("limLow", "limUpp"):
        base = _omml_children_latex(el.find(f"{M}e"), depth + 1).strip()
        lim = _omml_children_latex(el.find(f"{M}lim"), depth + 1).strip()
        if base in _OMML_KNOWN_FUNCS:
            return f"\\{base}_{{{lim}}}" if loc == "limLow" else f"\\{base}^{{{lim}}}"
        return f"\\underset{{{lim}}}{{{base}}}" if loc == "limLow" else f"\\overset{{{lim}}}{{{base}}}"
    if loc == "m":
        rows = [" & ".join(_omml_children_latex(c, depth + 1).strip() for c in mr.findall(f"{M}e")) for mr in el.findall(f"{M}mr")]
        return "\\begin{matrix} " + " \\\\ ".join(rows) + " \\end{matrix}"
    if loc == "eqArr":
        rows = [_omml_children_latex(c, depth + 1).strip() for c in el.findall(f"{M}e")]
        return "\\begin{aligned} " + " \\\\ ".join(rows) + " \\end{aligned}"
    if loc == "groupChr":
        gpr = el.find(f"{M}groupChrPr")
        cmd = "\\overbrace" if (_omml_val(gpr, "chr", "⏟") in ("⏞", "︷") or _omml_val(gpr, "pos", "bot") == "top") else "\\underbrace"
        return f"{cmd}{{{_omml_children_latex(el.find(f'{M}e'), depth + 1).strip()}}}"
    return _omml_children_latex(el, depth + 1)


def _omml_to_latex(omml_el) -> str:
    if omml_el is None:
        return ""
    return re.sub(r"[ \t]+", " ", _omml_node_to_latex(omml_el, 0)).strip()


def _serialize_omml_xml(omml_el) -> str:
    if omml_el is None:
        return ""
    target = omml_el
    if target.tag == f"{M}oMathPara":
        first = target.find(f"{M}oMath")
        if first is None:
            first = target.find(f".//{M}oMath")
        if first is None:
            return ""
        target = first
    elif target.tag != f"{M}oMath":
        return ""
    try:
        xml_str = etree.tostring(target, encoding="unicode")
    except Exception:
        return ""
    return "" if len(xml_str.encode("utf-8")) > MAX_EXTRA_OMML_BYTES else xml_str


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


def _iter_p_inline_nodes(container, *, include_soft: bool = False, depth: int = 0):
    if depth > 20:
        return
    for ch in container:
        loc = _local(ch.tag)
        if loc in ("r", "oMath"):
            yield ch
        elif include_soft and loc in ("hyperlink", "smartTag", "customXml"):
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
            chunks.append(f'<span class="paper-math-inline">{omml_to_mathml(ch, False)}</span>')
    return "".join(chunks)


def _serialize_p_editable(p, is_heading: bool = False, *, include_soft: bool = False):
    items = []
    inline_maths = []
    non_empty_flags = []
    for ch in _iter_p_inline_nodes(p, include_soft=include_soft):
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


def _classify_p_lock(el, *, allow_inline_math: bool = False):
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
    if el.find(f".//{M}oMathPara") is not None:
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


def _has_complex_table(tbl) -> str:
    if tbl.find(f".//{W}tbl") is not None:
        return "含嵌套表格（保护只读）"
    if tbl.find(f".//{W}gridSpan") is not None or tbl.find(f".//{W}vMerge") is not None or tbl.find(f".//{W}hMerge") is not None:
        return "含合并单元格（保护只读，防错位）"
    for tc in tbl.findall(f"{W}tr/{W}tc"):
        non_empty_ps = [p for p in tc.findall(f"{W}p") if _p_text(p).strip()]
        if len(non_empty_ps) > 1:
            return "含多段落单元格（保护只读）"
        reason = _has_complex_inline(tc)
        if reason:
            return reason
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
                complex_reason = _has_complex_table(child)
                for tr in child.findall(f"{W}tr"):
                    row_cells = []
                    for tc in tr.findall(f"{W}tc"):
                        cell_txt = "\n".join(_p_text(p) for p in tc.findall(f"{W}p")).strip()
                        row_cells.append(cell_txt)
                    rows.append(row_cells)
                pipe = _rows_to_pipe(rows)
                blocks.append({
                    "bodyIndex": idx, "startLine": idx, "endLine": idx,
                    "type": "table", "role": "table", "raw": pipe, "rows": rows,
                    "editable": not bool(complex_reason),
                    "movable": True,
                    "softLocked": False,
                    "hardLocked": bool(complex_reason),
                    "lockReason": complex_reason,
                    "protectedReason": complex_reason,
                })
                plain_lines.append(pipe)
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


_EXTRA_OMML_PARSER = etree.XMLParser(
    resolve_entities=False, no_network=True, huge_tree=False, load_dtd=False
)
MAX_EXTRA_OMML_NODES = 2000
_SAFE_W_RPR_CHILDREN = frozenset(RPR_ORDER)
_ALLOWED_OMML_ATTR_NS = {None, M_NS, W_NS, XML_NS}


def _is_forbidden_xml_node(node) -> bool:
    return (
        not isinstance(node.tag, str)
        or isinstance(node, (etree._ProcessingInstruction, etree._Entity, etree._Comment))
        or node.tag is etree.ProcessingInstruction
        or node.tag is etree.Entity
        or node.tag is etree.Comment
    )


def _split_xml_tag(tag):
    if not isinstance(tag, str):
        return None, ""
    if tag.startswith("{") and "}" in tag:
        ns, loc = tag[1:].split("}", 1)
        return ns, loc
    return None, tag


def _validate_omml_subtree(om_el, key: str):
    stack = [(om_el, 0, None, "")]
    node_count = 0
    while stack:
        node, depth, parent_ns, parent_loc = stack.pop()
        node_count += 1
        if node_count > MAX_EXTRA_OMML_NODES:
            raise _SecurityBlockedError(f"粘贴公式 {key} 子树节点数超过安全上限 ({MAX_EXTRA_OMML_NODES})")
        if depth > MAX_OMML_DEPTH:
            raise _SecurityBlockedError(f"粘贴公式 {key} 嵌套深度超过安全上限 ({MAX_OMML_DEPTH})")
        if _is_forbidden_xml_node(node):
            raise _SecurityBlockedError(f"粘贴公式 {key} 含非法 XML 注释、处理指令或实体节点（已拦截）")
        for attr_k in node.attrib:
            attr_ns, _ = _split_xml_tag(attr_k)
            if attr_ns not in _ALLOWED_OMML_ATTR_NS:
                raise _SecurityBlockedError(f"粘贴公式 {key} 含禁止的属性命名空间: {attr_k}")
        ns, loc = _split_xml_tag(node.tag)
        if depth == 0:
            if ns != M_NS or loc != "oMath":
                raise _SecurityBlockedError(f"粘贴公式 {key} 根节点必须为 <m:oMath>")
        elif ns == M_NS:
            if loc in ("oMathPara", "oMathParaPr"):
                raise _SecurityBlockedError(f"粘贴公式 {key} 后代禁止嵌套 <m:{loc}>")
            if parent_ns == W_NS:
                raise _SecurityBlockedError(f"粘贴公式 {key} 禁止在 <w:{parent_loc}> 内嵌入 <m:{loc}>")
        elif ns == W_NS:
            if parent_ns == W_NS and parent_loc == "rPr":
                if loc not in _SAFE_W_RPR_CHILDREN or len(node) > 0:
                    raise _SecurityBlockedError(f"粘贴公式 {key} <w:rPr> 内含禁止标签: <w:{loc}>")
            elif parent_ns == W_NS and parent_loc == "r":
                if loc not in ("rPr", "t"):
                    raise _SecurityBlockedError(f"粘贴公式 {key} <w:r> 内仅允许 <w:rPr>/<w:t>，禁止 <w:{loc}>")
                if loc == "t" and len(node) > 0:
                    raise _SecurityBlockedError(f"粘贴公式 {key} <w:t> 禁止含子元素")
            elif parent_ns == W_NS:
                raise _SecurityBlockedError(f"粘贴公式 {key} 禁止在 <w:{parent_loc}> 内嵌套 <w:{loc}>")
            else:
                if loc not in ("rPr", "r", "t", "br", "tab"):
                    raise _SecurityBlockedError(f"粘贴公式 {key} 含禁止的 WordprocessingML 标签: <w:{loc}>")
                if loc in ("t", "br", "tab") and len(node) > 0:
                    raise _SecurityBlockedError(f"粘贴公式 {key} <w:{loc}> 禁止含子元素")
        else:
            raise _SecurityBlockedError(f"粘贴公式 {key} 含禁止的 XML 命名空间标签: {node.tag}")
        for ch in reversed(list(node)):
            stack.append((ch, depth + 1, ns, loc))


def _parse_extra_ommls(raw_extra) -> dict:
    if raw_extra is None:
        return {}
    if not isinstance(raw_extra, dict):
        raise ValueError("extraOmmls 必须为字典对象")
    if len(raw_extra) > MAX_EXTRA_OMML_ITEMS:
        raise ValueError(f"extraOmmls 项数超过安全上限 ({MAX_EXTRA_OMML_ITEMS})")
    out = {}
    for key, val in raw_extra.items():
        if not isinstance(key, str) or not EXTRA_OMML_KEY_RE.match(key):
            raise ValueError(f"非法的粘贴公式键名: {key!r}")
        if not isinstance(val, str) or not val.strip():
            raise ValueError(f"粘贴公式 {key} 的 XML 内容必须为非空字符串")
        raw_bytes = val.encode("utf-8")
        if len(raw_bytes) > MAX_EXTRA_OMML_BYTES:
            raise ValueError(f"粘贴公式 {key} 的 XML 超过 64KB 安全上限")
        upper_bytes = raw_bytes.upper()
        if b"<!DOCTYPE" in upper_bytes or b"<!ENTITY" in upper_bytes:
            raise ValueError(f"粘贴公式 {key} 含非法 DOCTYPE/ENTITY 声明（已拦截 XXE）")
        try:
            root = etree.fromstring(raw_bytes, parser=_EXTRA_OMML_PARSER)
        except etree.XMLSyntaxError as exc:
            raise ValueError(f"粘贴公式 {key} 的 XML 语法非法: {exc}") from exc
        for nav in ("getprevious", "getnext"):
            sib = getattr(root, nav)()
            while sib is not None:
                if _is_forbidden_xml_node(sib):
                    raise ValueError(f"粘贴公式 {key} 含非法 XML 处理指令或外部实体（已拦截）")
                sib = getattr(sib, nav)()
        for node in root.iter():
            if _is_forbidden_xml_node(node):
                raise ValueError(f"粘贴公式 {key} 含非法 XML 处理指令或外部实体（已拦截）")
        if root.tag == f"{M}oMath":
            om_el = copy.deepcopy(root)
        elif root.tag == f"{M}oMathPara":
            first_om = root.find(f"{M}oMath")
            if first_om is None:
                raise ValueError(f"粘贴公式 {key} 的 <m:oMathPara> 中缺少 <m:oMath> 子节点")
            om_el = copy.deepcopy(first_om)
        else:
            raise ValueError(f"粘贴公式 {key} 根节点必须为 <m:oMath>，禁止插入 {root.tag}")
        _strip_bookmarks(om_el)
        _validate_omml_subtree(om_el, key)
        out[key] = om_el
    return out


MAX_LATEX_CHARS = 4096
_OFFICE_XSLT_CACHE = {}
_FORBIDDEN_TEX_MACRO_RE = re.compile(
    r"\\(?:input|include|includeonly|includegraphics|verbatiminput|lstinputlisting|"
    r"bibliography|addbibresource|import|subimport|openin|openout|read|write|"
    r"immediate|catcode|usepackage|documentclass|directlua|newwrite|newread|csname)\b"
)
_STDERR_PATH_RES = (
    re.compile(r"(?:file|https?|ftp)://[^\s\"'<>)\]}]+", re.I),
    re.compile(r"\"[^\"\r\n]*[\\/][^\"\r\n]*\""),
    re.compile(r"'[^'\r\n]*[\\/][^'\r\n]*'"),
    re.compile(r"(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s\"'<>|)\]},;]+"),
    re.compile(r"\\\\[^\s\"'<>|)\]},;]+"),
    re.compile(r"(?<![A-Za-z0-9_:/])/(?:[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)+)"),
)


def _validate_latex_math_input(latex_clean: str) -> None:
    i, n = 0, len(latex_clean)
    while i < n:
        ch = latex_clean[i]
        if ch == "\\":
            if i + 1 >= n:
                raise ValueError("公式 LaTeX 末尾不允许存在未配对的反斜杠")
            i += 2
            continue
        if ch == "$":
            raise ValueError("公式 LaTeX 不允许包含未转义的 $ 符号（如需字面美元符号请使用 \\$）")
        i += 1
    m = _FORBIDDEN_TEX_MACRO_RE.search(latex_clean)
    if m:
        raise ValueError(f"公式 LaTeX 包含被禁止的宏命令: {m.group(0)}")


def _has_top_level_line_break(latex_clean: str) -> bool:
    i, n, env_depth = 0, len(latex_clean), 0
    while i < n:
        if latex_clean[i] != "\\":
            i += 1
            continue
        if i + 1 < n and latex_clean[i + 1] == "\\":
            if env_depth == 0:
                return True
            i += 2
            continue
        if latex_clean.startswith("\\begin{", i):
            end_b = latex_clean.find("}", i + 7)
            if end_b != -1:
                env_depth += 1
                i = end_b + 1
                continue
        if latex_clean.startswith("\\end{", i):
            end_b = latex_clean.find("}", i + 5)
            if end_b != -1:
                env_depth = max(0, env_depth - 1)
                i = end_b + 1
                continue
        i += 2
    return False


def _sanitize_pandoc_stderr(stderr_txt: str, temp_dir: str = "") -> str:
    txt = str(stderr_txt or "").strip()
    if not txt:
        return ""
    if temp_dir:
        for variant in {temp_dir, temp_dir.replace("\\", "/")}:
            txt = re.sub(
                re.escape(variant) + r"[^\s\"'<>|)\]},;]*",
                "<path>",
                txt,
                flags=re.I if os.name == "nt" else 0,
            )
    for rx in _STDERR_PATH_RES:
        txt = rx.sub("<path>", txt)
    return re.sub(r"\s+", " ", txt).strip()[:240]


def _find_pandoc_exe() -> str:
    found = shutil.which("pandoc")
    if found and os.path.isfile(found):
        return found
    candidates = [
        os.path.join(sys.base_prefix, "Library", "bin", "pandoc.exe"),
        os.path.join(sys.prefix, "Library", "bin", "pandoc.exe"),
        r"C:\Program Files\Pandoc\pandoc.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Pandoc\pandoc.exe"),
        "/opt/homebrew/bin/pandoc",
        "/usr/local/bin/pandoc",
    ]
    for cand in candidates:
        if cand and os.path.isfile(cand):
            return cand
    return ""


def _find_office_mml2omml_xsl() -> str:
    candidates = [
        r"C:\Program Files\Microsoft Office\root\Office16\MML2OMML.XSL",
        r"C:\Program Files (x86)\Microsoft Office\root\Office16\MML2OMML.XSL",
        r"C:\Program Files\Microsoft Office\Office16\MML2OMML.XSL",
        r"C:\Program Files (x86)\Microsoft Office\Office16\MML2OMML.XSL",
        r"C:\Program Files\Microsoft Office\root\Office15\MML2OMML.XSL",
        r"C:\Program Files (x86)\Microsoft Office\root\Office15\MML2OMML.XSL",
        r"C:\Program Files\Microsoft Office\Office15\MML2OMML.XSL",
        r"C:\Program Files (x86)\Microsoft Office\Office15\MML2OMML.XSL",
    ]
    for cand in candidates:
        if os.path.isfile(cand):
            return cand
    return ""


def _combine_omaths(oms: list):
    if len(oms) == 1:
        return copy.deepcopy(oms[0])
    wrap = etree.Element(f"{M}oMath", nsmap={"m": M_NS, "w": W_NS})
    eq_arr = etree.SubElement(wrap, f"{M}eqArr")
    for item in oms:
        row_e = etree.SubElement(eq_arr, f"{M}e")
        for ch in list(item):
            row_e.append(copy.deepcopy(ch))
    return wrap


def _finalize_omml_result(om, latex_clean: str, display: bool, engine: str) -> dict:
    _strip_bookmarks(om)
    etree.cleanup_namespaces(om)
    _validate_omml_subtree(om, "latex_to_omml")
    omml_xml = _serialize_omml_xml(om)
    if not omml_xml:
        raise ValueError("转换后的 Word 公式 XML 为空或超过 64KB 安全上限")
    return {
        "ok": True,
        "ommlXml": omml_xml,
        "mathml": omml_to_mathml(om, display),
        "latex": latex_clean,
        "roundtripLatex": _omml_to_latex(om),
        "engine": engine,
    }


def _latex_to_omml_pandoc(latex_clean: str, display: bool, pandoc_exe: str) -> dict:
    pandoc_latex = latex_clean
    if display and _has_top_level_line_break(latex_clean):
        pandoc_latex = f"\\begin{{aligned}}\n{latex_clean}\n\\end{{aligned}}"
    tex_src = f"$$\n{pandoc_latex}\n$$\n" if display else f"${pandoc_latex}$\n"
    with tempfile.TemporaryDirectory(prefix="pp_omml_") as td:
        out_docx = os.path.join(td, "formula.docx")
        run_kw = {
            "input": tex_src.encode("utf-8"),
            "cwd": td,
            "capture_output": True,
            "timeout": 10,
            "shell": False,
        }
        if os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW"):
            run_kw["creationflags"] = subprocess.CREATE_NO_WINDOW
        proc = subprocess.run(
            [pandoc_exe, "--sandbox", "--from=latex", "--to=docx", "-o", out_docx],
            **run_kw,
        )
        stderr_raw = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        stderr_safe = _sanitize_pandoc_stderr(stderr_raw, td)
        if proc.returncode != 0 or not os.path.isfile(out_docx):
            detail = stderr_safe or f"退出码 {proc.returncode}"
            raise ValueError(f"Pandoc 解析 LaTeX 失败: {detail}")
        if "Could not load include file" in stderr_raw or "Could not fetch resource" in stderr_raw:
            raise _SecurityBlockedError(f"Pandoc 沙箱已拦截外部文件或资源访问: {stderr_safe}")
        with zipfile.ZipFile(out_docx, "r") as zin:
            if "word/document.xml" not in zin.namelist():
                raise ValueError("Pandoc 输出缺少 word/document.xml")
            doc_root = _parse_xml_safe(_read_zip_capped(zin, "word/document.xml"))
    if doc_root.find(f".//{W}drawing") is not None or doc_root.find(f".//{W}pict") is not None:
        raise _SecurityBlockedError("Pandoc 输出包含非公式图形对象（已拦截）")
    for t_el in doc_root.findall(f".//{W}t"):
        cleaned_t = (t_el.text or "").strip(" \t\r\n\u00a0\u200b\u200c\u200d\u2060\ufeff")
        if cleaned_t and not any(anc.tag == f"{M}oMath" for anc in t_el.iterancestors()):
            raise _SecurityBlockedError("Pandoc 输出包含脱离数学模式的非公式文本（已拦截）")
    oms = doc_root.findall(f".//{M}oMath")
    if not oms:
        detail = stderr_safe or "未生成有效 <m:oMath> 节点"
        raise ValueError(f"Pandoc 未能将 LaTeX 转为 Word 公式: {detail}")
    return _finalize_omml_result(_combine_omaths(oms), latex_clean, display, "pandoc")


MATHML_NS = "http://www.w3.org/1998/Math/MathML"


def _parse_safe_mathml_root(mathml_fallback: str):
    raw_bytes = mathml_fallback.strip().encode("utf-8")
    if not raw_bytes:
        raise ValueError("MathML 回退内容为空")
    if len(raw_bytes) > MAX_EXTRA_OMML_BYTES:
        raise _SecurityBlockedError("MathML 回退内容超过 64KB 安全上限")
    upper_bytes = raw_bytes.upper()
    if b"<!DOCTYPE" in upper_bytes or b"<!ENTITY" in upper_bytes:
        raise _SecurityBlockedError("MathML 含非法 DOCTYPE/ENTITY 声明（已拦截 XXE）")
    try:
        mml_root = etree.fromstring(raw_bytes, parser=_EXTRA_OMML_PARSER)
    except etree.XMLSyntaxError as exc:
        raise ValueError(f"MathML 语法非法: {exc}") from exc
    for nav in ("getprevious", "getnext"):
        sib = getattr(mml_root, nav)()
        while sib is not None:
            if _is_forbidden_xml_node(sib):
                raise _SecurityBlockedError("MathML 含非法顶层 XML 注释、处理指令或实体节点（已拦截）")
            sib = getattr(sib, nav)()
    ns, loc = _split_xml_tag(mml_root.tag)
    if loc != "math" or ns not in (None, MATHML_NS):
        raise _SecurityBlockedError(f"MathML 根节点必须为 MathML <math>，实际为 {mml_root.tag}")
    stack = [(mml_root, 0)]
    node_count = 0
    while stack:
        node, depth = stack.pop()
        node_count += 1
        if node_count > MAX_EXTRA_OMML_NODES:
            raise _SecurityBlockedError(f"MathML 节点数超过安全上限 ({MAX_EXTRA_OMML_NODES})")
        if depth > MAX_OMML_DEPTH:
            raise _SecurityBlockedError(f"MathML 嵌套深度超过安全上限 ({MAX_OMML_DEPTH})")
        if _is_forbidden_xml_node(node):
            raise _SecurityBlockedError("MathML 含非法 XML 注释、处理指令或实体节点（已拦截）")
        for ch in reversed(list(node)):
            stack.append((ch, depth + 1))
    return mml_root


_MML_NARY_OPS = frozenset(_OMML_NARY_MAP.keys())
_MML_BAR_CHARS = frozenset({"‾", "¯", "_", "―", "—", "\u0304", "\u0305"})
_MML_ACC_CHARS = frozenset({"^", "ˆ", "\u0302", "~", "˜", "\u0303", "→", "\u20d7", ".", "˙", "\u0307", "¨", "\u0308", "\u0301", "\u0300", "\u0306", "\u030c"})


def _mml_mk_run(text: str, *, normal: bool = False, bold: bool = False, upright: bool = False):
    r = etree.Element(f"{M}r")
    if normal:
        rpr = etree.SubElement(r, f"{M}rPr")
        etree.SubElement(rpr, f"{M}nor")
        if bold:
            wrpr = etree.SubElement(r, f"{W}rPr")
            etree.SubElement(wrpr, f"{W}b")
    elif bold or upright:
        rpr = etree.SubElement(r, f"{M}rPr")
        if bold and not upright:
            etree.SubElement(rpr, f"{M}sty").set(f"{M}val", "bi")
        elif bold:
            etree.SubElement(rpr, f"{M}sty").set(f"{M}val", "b")
        else:
            etree.SubElement(rpr, f"{M}sty").set(f"{M}val", "p")
    t = etree.SubElement(r, f"{M}t")
    if text.startswith(" ") or text.endswith(" ") or "  " in text:
        t.set(f"{{{XML_NS}}}space", "preserve")
    t.text = text
    return r


def _mml_append_to(parent, el, depth: int):
    if el is None:
        return
    if depth > MAX_OMML_DEPTH:
        raise _SecurityBlockedError(f"MathML 嵌套深度超过安全上限 ({MAX_OMML_DEPTH})")
    loc = _local(el.tag)
    if loc in ("annotation", "annotation-xml", "merror"):
        return
    if loc == "semantics":
        kids = [c for c in el if _local(c.tag) not in ("annotation", "annotation-xml")]
        if kids:
            _mml_append_to(parent, kids[0], depth + 1)
        return
    if loc in ("math", "mrow", "mstyle", "mpadded", "mphantom", "menclose"):
        for ch in el:
            _mml_append_to(parent, ch, depth + 1)
        return
    if loc == "mspace":
        if el.get("width"):
            parent.append(_mml_mk_run(" ", upright=True))
        return
    if loc in ("mi", "mn", "mo", "mtext", "ms"):
        txt = "".join(el.itertext())
        if not txt:
            return
        mv = (el.get("mathvariant") or "").lower()
        is_normal = loc in ("mtext", "ms")
        is_bold = "bold" in mv
        is_upright = is_normal or loc in ("mn", "mo") or mv in ("normal", "bold") or (loc == "mi" and len(txt.strip()) > 1 and "italic" not in mv)
        parent.append(_mml_mk_run(txt, normal=is_normal, bold=is_bold, upright=is_upright))
        return
    kids = list(el)
    if loc == "mfrac" and len(kids) >= 2:
        f = etree.SubElement(parent, f"{M}f")
        if (el.get("linethickness") or "").strip() in ("0", "0px", "0pt", "0em"):
            fpr = etree.SubElement(f, f"{M}fPr")
            etree.SubElement(fpr, f"{M}type").set(f"{M}val", "noBar")
        _mml_append_to(etree.SubElement(f, f"{M}num"), kids[0], depth + 1)
        _mml_append_to(etree.SubElement(f, f"{M}den"), kids[1], depth + 1)
        return
    if loc == "msup" and len(kids) >= 2:
        sup = etree.SubElement(parent, f"{M}sSup")
        _mml_append_to(etree.SubElement(sup, f"{M}e"), kids[0], depth + 1)
        _mml_append_to(etree.SubElement(sup, f"{M}sup"), kids[1], depth + 1)
        return
    if loc == "msub" and len(kids) >= 2:
        sub = etree.SubElement(parent, f"{M}sSub")
        _mml_append_to(etree.SubElement(sub, f"{M}e"), kids[0], depth + 1)
        _mml_append_to(etree.SubElement(sub, f"{M}sub"), kids[1], depth + 1)
        return
    if loc == "msubsup" and len(kids) >= 3:
        op_txt = "".join(kids[0].itertext()).strip()
        if op_txt in _MML_NARY_OPS:
            nary = etree.SubElement(parent, f"{M}nary")
            npr = etree.SubElement(nary, f"{M}naryPr")
            etree.SubElement(npr, f"{M}chr").set(f"{M}val", op_txt)
            etree.SubElement(npr, f"{M}limLoc").set(f"{M}val", "subSup")
            _mml_append_to(etree.SubElement(nary, f"{M}sub"), kids[1], depth + 1)
            _mml_append_to(etree.SubElement(nary, f"{M}sup"), kids[2], depth + 1)
            etree.SubElement(nary, f"{M}e")
            return
        ss = etree.SubElement(parent, f"{M}sSubSup")
        _mml_append_to(etree.SubElement(ss, f"{M}e"), kids[0], depth + 1)
        _mml_append_to(etree.SubElement(ss, f"{M}sub"), kids[1], depth + 1)
        _mml_append_to(etree.SubElement(ss, f"{M}sup"), kids[2], depth + 1)
        return
    if loc == "msqrt":
        rad = etree.SubElement(parent, f"{M}rad")
        rpr = etree.SubElement(rad, f"{M}radPr")
        etree.SubElement(rpr, f"{M}degHide").set(f"{M}val", "1")
        etree.SubElement(rad, f"{M}deg")
        e_el = etree.SubElement(rad, f"{M}e")
        for ch in kids:
            _mml_append_to(e_el, ch, depth + 1)
        return
    if loc == "mroot" and len(kids) >= 2:
        rad = etree.SubElement(parent, f"{M}rad")
        _mml_append_to(etree.SubElement(rad, f"{M}deg"), kids[1], depth + 1)
        _mml_append_to(etree.SubElement(rad, f"{M}e"), kids[0], depth + 1)
        return
    if loc in ("mover", "munder", "munderover") and len(kids) >= 2:
        base_txt = "".join(kids[0].itertext()).strip()
        if base_txt in _MML_NARY_OPS:
            nary = etree.SubElement(parent, f"{M}nary")
            npr = etree.SubElement(nary, f"{M}naryPr")
            etree.SubElement(npr, f"{M}chr").set(f"{M}val", base_txt)
            etree.SubElement(npr, f"{M}limLoc").set(f"{M}val", "undOvr")
            sub_el = etree.SubElement(nary, f"{M}sub")
            sup_el = etree.SubElement(nary, f"{M}sup")
            if loc == "munder":
                etree.SubElement(npr, f"{M}supHide").set(f"{M}val", "1")
                _mml_append_to(sub_el, kids[1], depth + 1)
            elif loc == "mover":
                etree.SubElement(npr, f"{M}subHide").set(f"{M}val", "1")
                _mml_append_to(sup_el, kids[1], depth + 1)
            elif len(kids) >= 3:
                _mml_append_to(sub_el, kids[1], depth + 1)
                _mml_append_to(sup_el, kids[2], depth + 1)
            etree.SubElement(nary, f"{M}e")
            return
        if loc in ("mover", "munder"):
            mark = "".join(kids[1].itertext()).strip()
            if mark in _MML_BAR_CHARS:
                bar = etree.SubElement(parent, f"{M}bar")
                bpr = etree.SubElement(bar, f"{M}barPr")
                etree.SubElement(bpr, f"{M}pos").set(f"{M}val", "top" if loc == "mover" else "bot")
                _mml_append_to(etree.SubElement(bar, f"{M}e"), kids[0], depth + 1)
                return
            if loc == "mover" and mark in _MML_ACC_CHARS:
                acc = etree.SubElement(parent, f"{M}acc")
                apr = etree.SubElement(acc, f"{M}accPr")
                etree.SubElement(apr, f"{M}chr").set(f"{M}val", mark)
                _mml_append_to(etree.SubElement(acc, f"{M}e"), kids[0], depth + 1)
                return
            tag = "limUpp" if loc == "mover" else "limLow"
            lim_el = etree.SubElement(parent, f"{M}{tag}")
            _mml_append_to(etree.SubElement(lim_el, f"{M}e"), kids[0], depth + 1)
            _mml_append_to(etree.SubElement(lim_el, f"{M}lim"), kids[1], depth + 1)
            return
        if len(kids) >= 3:
            lu = etree.SubElement(parent, f"{M}limUpp")
            ll = etree.SubElement(etree.SubElement(lu, f"{M}e"), f"{M}limLow")
            _mml_append_to(etree.SubElement(ll, f"{M}e"), kids[0], depth + 1)
            _mml_append_to(etree.SubElement(ll, f"{M}lim"), kids[1], depth + 1)
            _mml_append_to(etree.SubElement(lu, f"{M}lim"), kids[2], depth + 1)
            return
    if loc == "mfenced":
        def _clamp_delim(val: str, default: str) -> str:
            s = (val if val is not None else default).strip()
            if s == "||":
                return "‖"
            return s[:1]
        d_el = etree.SubElement(parent, f"{M}d")
        dpr = etree.SubElement(d_el, f"{M}dPr")
        etree.SubElement(dpr, f"{M}begChr").set(f"{M}val", _clamp_delim(el.get("open"), "("))
        etree.SubElement(dpr, f"{M}endChr").set(f"{M}val", _clamp_delim(el.get("close"), ")"))
        e_el = etree.SubElement(d_el, f"{M}e")
        for ch in kids:
            _mml_append_to(e_el, ch, depth + 1)
        return
    if loc == "mtable":
        m_el = etree.Element(f"{M}m")
        for tr in kids:
            if _local(tr.tag) not in ("mtr", "mlabeledtr"):
                continue
            tds = [td for td in tr if _local(td.tag) == "mtd"]
            if not tds:
                continue
            mr = etree.SubElement(m_el, f"{M}mr")
            for td in tds:
                _mml_append_to(etree.SubElement(mr, f"{M}e"), td, depth + 1)
        if len(m_el) > 0:
            parent.append(m_el)
        return
    for ch in kids:
        _mml_append_to(parent, ch, depth + 1)


def _mathml_to_omml_builtin(mathml_fallback: str, latex_clean: str, display: bool) -> dict:
    mml_root = _parse_safe_mathml_root(mathml_fallback)
    om = etree.Element(f"{M}oMath", nsmap={"m": M_NS, "w": W_NS})
    _mml_append_to(om, mml_root, 0)
    if len(om) == 0:
        raise ValueError("内置 MathML 转换结果为空")
    return _finalize_omml_result(om, latex_clean, display, "builtin_mml")


def _mathml_to_omml_office_xsl(mathml_fallback: str, latex_clean: str, display: bool, xsl_path: str) -> dict:
    mml_root = _parse_safe_mathml_root(mathml_fallback)
    transform = _OFFICE_XSLT_CACHE.get(xsl_path)
    if transform is None:
        xsl_doc = etree.parse(xsl_path, parser=SAFE_XML_PARSER)
        transform = etree.XSLT(xsl_doc, access_control=etree.XSLTAccessControl.DENY_ALL)
        _OFFICE_XSLT_CACHE[xsl_path] = transform
    res = transform(mml_root)
    res_root = res.getroot() if res is not None else None
    if res_root is None:
        raise ValueError("Office MML2OMML.XSL 转换结果为空")
    if res_root.tag == f"{M}oMath":
        om = copy.deepcopy(res_root)
    elif res_root.tag == f"{M}oMathPara":
        oms = res_root.findall(f"{M}oMath")
        if not oms:
            raise ValueError("Office MML2OMML.XSL 输出缺少 <m:oMath>")
        om = _combine_omaths(oms)
    else:
        oms = res_root.findall(f".//{M}oMath")
        if not oms:
            raise ValueError(f"Office MML2OMML.XSL 输出不含 <m:oMath>（根节点 {res_root.tag}）")
        om = _combine_omaths(oms)
    return _finalize_omml_result(om, latex_clean, display, "office_xsl")


def latex_to_omml(latex: str, display: bool = False, mathml_fallback: str = "") -> dict:
    if not isinstance(latex, str):
        raise ValueError("公式 LaTeX 必须为字符串")
    if "\x00" in latex:
        raise ValueError("公式 LaTeX 包含非法空字节")
    latex_clean = latex.strip()
    if not latex_clean:
        raise ValueError("公式 LaTeX 内容不能为空")
    if len(latex_clean) > MAX_LATEX_CHARS:
        raise ValueError(f"公式 LaTeX 长度超过 {MAX_LATEX_CHARS} 字符安全上限")
    _validate_latex_math_input(latex_clean)
    mml_str = mathml_fallback if isinstance(mathml_fallback, str) else ""

    pandoc_exe = _find_pandoc_exe()
    pandoc_err = ""
    if pandoc_exe:
        try:
            return _latex_to_omml_pandoc(latex_clean, bool(display), pandoc_exe)
        except _SecurityBlockedError:
            raise
        except subprocess.TimeoutExpired:
            pandoc_err = "Pandoc 转换超时（>10s）"
        except Exception as exc:
            pandoc_err = str(exc)

    fallback_errs = []
    if mml_str.strip():
        xsl_path = _find_office_mml2omml_xsl()
        if xsl_path:
            try:
                return _mathml_to_omml_office_xsl(mml_str, latex_clean, bool(display), xsl_path)
            except _SecurityBlockedError:
                raise
            except Exception as exc:
                fallback_errs.append(f"Office MML2OMML: {exc}")
        try:
            return _mathml_to_omml_builtin(mml_str, latex_clean, bool(display))
        except _SecurityBlockedError:
            raise
        except Exception as exc:
            fallback_errs.append(f"内置 MathML→OMML: {exc}")

    fb_detail = f"；回退失败（{'；'.join(fallback_errs)}）" if fallback_errs else ""
    if pandoc_err:
        raise ValueError(f"LaTeX 转 Word 公式失败，请检查 LaTeX 语法是否正确（{pandoc_err}）{fb_detail}")
    raise ValueError(f"未检测到 Pandoc 且未提供可用 MathML 回退{fb_detail}，请安装 Pandoc 或通过界面实时预览转换")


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


def _strip_bookmarks(node):
    for bm_tag in (f"{W}bookmarkStart", f"{W}bookmarkEnd"):
        for bm_el in list(node.findall(f".//{bm_tag}")):
            parent = bm_el.getparent()
            if parent is not None:
                parent.remove(bm_el)
    return node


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
):
    dom_rpr = _select_dominant_rpr(
        p, parse_inline=parse_inline, is_heading=is_heading, include_soft=flatten_soft, style_meta=style_meta
    )

    orig_maths = [
        copy.deepcopy(el)
        for el in _iter_p_inline_nodes(p, include_soft=flatten_soft)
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
                if extra_ommls and raw_tok in extra_ommls:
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


def _parse_pipe_table_text(pipe_text: str):
    raw_lines = [ln.strip() for ln in str(pipe_text or "").replace("\r\n", "\n").split("\n") if ln.strip()]
    rows = []
    for ln in raw_lines:
        if re.match(r"^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$", ln):
            continue
        s = ln[1:] if ln.startswith("|") else ln
        s = s[:-1] if s.endswith("|") else s
        cells = [c.replace("\\|", "|").strip() for c in re.split(r"(?<!\\)\|", s)]
        rows.append(cells)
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
    extra_ommls = _parse_extra_ommls(payload.get("extraOmmls"))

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
        new_p = _make_new_paragraph(body, body_idx, text, role or "paragraph", spec, style_ids, extra_ommls=extra_ommls)
        body.insert(body_idx + 1, new_p)
    elif op == "delete":
        if target.find(f"{W}pPr/{W}sectPr") is not None:
            raise ValueError("该段落包含页面分节符（控制页眉/页边距），为保护排版已禁止删除")
        if target.find(f".//{W}bookmarkStart") is not None or target.find(f".//{W}bookmarkEnd") is not None:
            raise ValueError("该块含交叉引用书签标记，为防止交叉引用失效已禁止删除")
        if loc == "sdt" or (loc == "tbl" and _has_complex_table(target)):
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
            _replace_p_runs_preserving_props(
                target,
                str(payload.get("text") or ""),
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
            rows = payload.get("rows") if isinstance(payload.get("rows"), list) else _parse_pipe_table_text(payload.get("text") or "")
            trs = target.findall(f"{W}tr")
            if len(rows) != len(trs):
                raise ValueError(f"表格行数不匹配（原表 {len(trs)} 行，提交 {len(rows)} 行）；Phase 1 仅支持原地改写已有单元格内容")
            for r_i, tr in enumerate(trs):
                tcs = tr.findall(f"{W}tc")
                if len(rows[r_i]) != len(tcs):
                    raise ValueError(f"表格第 {r_i + 1} 行列数不匹配（原 {len(tcs)} 列，提交 {len(rows[r_i])} 列）")
            for r_i, tr in enumerate(trs):
                tcs = tr.findall(f"{W}tc")
                for c_i, tc in enumerate(tcs):
                    ps = tc.findall(f"{W}p")
                    if ps:
                        _replace_p_runs_preserving_props(ps[0], str(rows[r_i][c_i]), parse_inline=False)
            if spec and enforce_spec:
                _apply_tbl_spec(target, spec)
        else:
            raise ValueError(f"不支持修改该类型节点: {loc}")
    elif op == "update_math":
        omml_xml = payload.get("ommlXml")
        if not isinstance(omml_xml, str) or not omml_xml.strip():
            raise ValueError("update_math 缺少有效的 ommlXml 参数")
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


def apply_spec_to_docx(docx_path: str, spec: dict, expected_hash: str = "") -> dict:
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
            if not txt or _has_complex_inline(child, allow_inline_math=True):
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
    res = parse_docx(abs_path)
    res["formattedParagraphs"] = formatted_p
    res["formattedTables"] = formatted_tbl
    return res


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


def diff_docx_paragraphs(snap_docx_path: str, cur_docx_path: str) -> dict:
    snap_parsed = parse_docx(snap_docx_path)
    cur_parsed = parse_docx(cur_docx_path)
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


if __name__ == "__main__":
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
