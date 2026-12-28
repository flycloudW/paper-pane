# -*- coding: utf-8 -*-
"""OMML <-> MathML / LaTeX conversion, OMML subtree security validation, and Tier-1/2/3 LaTeX->OMML pipeline."""

import copy
import html
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from lxml import etree

_ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
if _ENGINE_DIR not in sys.path:
    sys.path.insert(0, _ENGINE_DIR)

from docx_xml import (
    M, M_NS, MAX_OMML_DEPTH, RPR_ORDER, SAFE_XML_PARSER, W, W_NS, XML_NS,
    _SecurityBlockedError, _local, _parse_xml_safe, _read_zip_capped, _strip_bookmarks,
)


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
        return f"<mfrac>{_omml_children_mml(el.find(f'{M}num'), depth + 1)}{_omml_children_mml(el.find(f'{M}den'), depth + 1)}</mfrac>"
    if loc == "sSup":
        return f"<msup>{_omml_children_mml(el.find(f'{M}e'), depth + 1)}{_omml_children_mml(el.find(f'{M}sup'), depth + 1)}</msup>"
    if loc == "sSub":
        return f"<msub>{_omml_children_mml(el.find(f'{M}e'), depth + 1)}{_omml_children_mml(el.find(f'{M}sub'), depth + 1)}</msub>"
    if loc == "sSubSup":
        return f"<msubsup>{_omml_children_mml(el.find(f'{M}e'), depth + 1)}{_omml_children_mml(el.find(f'{M}sub'), depth + 1)}{_omml_children_mml(el.find(f'{M}sup'), depth + 1)}</msubsup>"
    if loc == "rad":
        deg = el.find(f"{M}deg")
        base = _omml_children_mml(el.find(f"{M}e"), depth + 1)
        if deg is not None and len(deg):
            return f"<mroot>{base}{_omml_children_mml(deg, depth + 1)}</mroot>"
        return f"<msqrt>{base}</msqrt>"
    if loc == "d":
        dpr = el.find(f"{M}dPr")
        beg = html.escape(_omml_val(dpr, "begChr", "("))
        end = html.escape(_omml_val(dpr, "endChr", ")"))
        sep = html.escape(_omml_val(dpr, "sepChr", ","))
        es = [_omml_children_mml(c, depth + 1) for c in el.findall(f"{M}e")]
        mid = f"<mo>{sep}</mo>".join(es)
        return f"<mrow><mo>{beg}</mo>{mid}<mo>{end}</mo></mrow>"
    if loc == "nary":
        npr = el.find(f"{M}naryPr")
        op = html.escape(_omml_val(npr, "chr", "∫"))
        sub = el.find(f"{M}sub")
        sup = el.find(f"{M}sup")
        body = _omml_children_mml(el.find(f"{M}e"), depth + 1)
        has_sub = sub is not None and len(sub) > 0
        has_sup = sup is not None and len(sup) > 0
        if has_sub and has_sup:
            head = f"<msubsup><mo>{op}</mo>{_omml_children_mml(sub, depth + 1)}{_omml_children_mml(sup, depth + 1)}</msubsup>"
        elif has_sub:
            head = f"<msub><mo>{op}</mo>{_omml_children_mml(sub, depth + 1)}</msub>"
        elif has_sup:
            head = f"<msup><mo>{op}</mo>{_omml_children_mml(sup, depth + 1)}</msup>"
        else:
            head = f"<mo>{op}</mo>"
        return f"<mrow>{head}{body}</mrow>"
    if loc == "acc":
        ch = html.escape(_omml_val(el.find(f"{M}accPr"), "chr", "^"))
        return f"<mover>{_omml_children_mml(el.find(f'{M}e'), depth + 1)}<mo>{ch}</mo></mover>"
    if loc == "bar":
        pos = _omml_val(el.find(f"{M}barPr"), "pos", "top")
        tag = "munder" if pos == "bot" else "mover"
        return f"<{tag}>{_omml_children_mml(el.find(f'{M}e'), depth + 1)}<mo>‾</mo></{tag}>"
    if loc == "func":
        return f"<mrow>{_omml_children_mml(el.find(f'{M}fName'), depth + 1)}{_omml_children_mml(el.find(f'{M}e'), depth + 1)}</mrow>"
    if loc in ("limLow", "limUpp"):
        tag = "munder" if loc == "limLow" else "mover"
        return f"<{tag}>{_omml_children_mml(el.find(f'{M}e'), depth + 1)}{_omml_children_mml(el.find(f'{M}lim'), depth + 1)}</{tag}>"
    if loc == "m":
        rows = []
        for mr in el.findall(f"{M}mr"):
            cells = "".join(f"<mtd>{_omml_children_mml(c, depth + 1)}</mtd>" for c in mr.findall(f"{M}e"))
            rows.append(f"<mtr>{cells}</mtr>")
        return f"<mtable>{''.join(rows)}</mtable>"
    if loc == "eqArr":
        rows = "".join(f"<mtr><mtd>{_omml_children_mml(c, depth + 1)}</mtd></mtr>" for c in el.findall(f"{M}e"))
        return f"<mtable>{rows}</mtable>"
    return _omml_children_mml(el, depth + 1)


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


def _parse_extra_ommls(raw_extra, *, max_items: int = MAX_EXTRA_OMML_ITEMS) -> dict:
    if raw_extra is None:
        return {}
    if not isinstance(raw_extra, dict):
        raise ValueError("extraOmmls 必须为字典对象")
    limit = max(MAX_EXTRA_OMML_ITEMS, int(max_items))
    if len(raw_extra) > limit:
        raise ValueError(f"extraOmmls 项数超过安全上限 ({limit})")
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


_PANDOC_MATH_BLOCK_RE = re.compile(r"<math\b[^>]*>[\s\S]*?</math>", re.I)
_PANDOC_WRAPPER_TAG_RE = re.compile(r"</?(?:p|span|div|br)\b[^>]*>", re.I)


def _wrap_pandoc_latex(latex_clean: str, display: bool) -> str:
    pandoc_latex = latex_clean
    if display and _has_top_level_line_break(latex_clean):
        pandoc_latex = f"\\begin{{aligned}}\n{latex_clean}\n\\end{{aligned}}"
    return f"$$\n{pandoc_latex}\n$$\n" if display else f"${pandoc_latex}$\n"


def _latex_to_omml_pandoc_mathml(latex_clean: str, display: bool, pandoc_exe: str) -> dict:
    tex_src = _wrap_pandoc_latex(latex_clean, display)
    with tempfile.TemporaryDirectory(prefix="pp_omml_") as td:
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
            [pandoc_exe, "--sandbox", "--from=latex", "--to=html5", "--mathml"],
            **run_kw,
        )
        stderr_raw = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        stderr_safe = _sanitize_pandoc_stderr(stderr_raw, td)
        stdout_bytes = proc.stdout or b""
    if "Could not load include file" in stderr_raw or "Could not fetch resource" in stderr_raw:
        raise _SecurityBlockedError(f"Pandoc 沙箱已拦截外部文件或资源访问: {stderr_safe}")
    if proc.returncode != 0:
        detail = stderr_safe or f"退出码 {proc.returncode}"
        raise ValueError(f"Pandoc MathML 解析 LaTeX 失败: {detail}")
    if len(stdout_bytes) > MAX_EXTRA_OMML_BYTES * 4:
        raise _SecurityBlockedError("Pandoc MathML 输出体积超过安全上限（已拦截）")
    stdout_raw = stdout_bytes.decode("utf-8", errors="replace")
    math_blocks = _PANDOC_MATH_BLOCK_RE.findall(stdout_raw)
    stripped_outer = _PANDOC_MATH_BLOCK_RE.sub("", stdout_raw)
    stripped_outer = _PANDOC_WRAPPER_TAG_RE.sub("", stripped_outer)
    stripped_outer = stripped_outer.strip(" \t\r\n\u00a0\u200b\u200c\u200d\u2060\ufeff")
    if stripped_outer:
        raise _SecurityBlockedError("Pandoc MathML 输出包含脱离数学模式的非公式文本（已拦截）")
    if not math_blocks:
        detail = stderr_safe or "未生成有效 <math> 节点"
        raise ValueError(f"Pandoc MathML 未能将 LaTeX 转为 Word 公式: {detail}")
    oms = []
    for mml_chunk in math_blocks:
        mml_root = _parse_safe_mathml_root(mml_chunk)
        om = etree.Element(f"{M}oMath", nsmap={"m": M_NS, "w": W_NS})
        _mml_append_to(om, mml_root, 0)
        if len(om) > 0:
            oms.append(om)
    if not oms:
        detail = stderr_safe or "MathML 转换结果为空"
        raise ValueError(f"Pandoc MathML 未能将 LaTeX 转为 Word 公式: {detail}")
    return _finalize_omml_result(_combine_omaths(oms), latex_clean, display, "pandoc_mathml")


def _latex_to_omml_pandoc(latex_clean: str, display: bool, pandoc_exe: str) -> dict:
    tex_src = _wrap_pandoc_latex(latex_clean, display)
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
        if "Could not load include file" in stderr_raw or "Could not fetch resource" in stderr_raw:
            raise _SecurityBlockedError(f"Pandoc 沙箱已拦截外部文件或资源访问: {stderr_safe}")
        if proc.returncode != 0 or not os.path.isfile(out_docx):
            detail = stderr_safe or f"退出码 {proc.returncode}"
            raise ValueError(f"Pandoc 解析 LaTeX 失败: {detail}")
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


def latex_to_omml(
    latex: str, display: bool = False, mathml_fallback: str = "", *,
    find_pandoc_exe=None, find_office_xsl=None, latex_to_omml_pandoc=None,
    latex_to_omml_pandoc_mathml=None,
    mathml_to_omml_office_xsl=None, mathml_to_omml_builtin=None,
) -> dict:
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

    pandoc_finder = find_pandoc_exe if find_pandoc_exe is not None else _find_pandoc_exe
    xsl_finder = find_office_xsl if find_office_xsl is not None else _find_office_mml2omml_xsl
    pandoc_runner = latex_to_omml_pandoc if latex_to_omml_pandoc is not None else _latex_to_omml_pandoc
    pandoc_mathml_runner = (
        latex_to_omml_pandoc_mathml if latex_to_omml_pandoc_mathml is not None else _latex_to_omml_pandoc_mathml
    )
    xsl_runner = mathml_to_omml_office_xsl if mathml_to_omml_office_xsl is not None else _mathml_to_omml_office_xsl
    builtin_runner = mathml_to_omml_builtin if mathml_to_omml_builtin is not None else _mathml_to_omml_builtin
    pandoc_exe = pandoc_finder()
    pandoc_err = ""
    if pandoc_exe:
        try:
            return pandoc_runner(latex_clean, bool(display), pandoc_exe)
        except _SecurityBlockedError:
            raise
        except subprocess.TimeoutExpired:
            pandoc_err = "Pandoc 转换超时（>10s）"
        except Exception as exc:
            pandoc_err = str(exc)
            if "could not find data file" in pandoc_err.lower():
                try:
                    return pandoc_mathml_runner(latex_clean, bool(display), pandoc_exe)
                except _SecurityBlockedError:
                    raise
                except subprocess.TimeoutExpired:
                    pandoc_err = "Pandoc MathML 转换超时（>10s）"
                except Exception as exc2:
                    pandoc_err = f"{pandoc_err}；Pandoc MathML 回退失败: {exc2}"

    fallback_errs = []
    if mml_str.strip():
        xsl_path = xsl_finder()
        if xsl_path:
            try:
                return xsl_runner(mml_str, latex_clean, bool(display), xsl_path)
            except _SecurityBlockedError:
                raise
            except Exception as exc:
                fallback_errs.append(f"Office MML2OMML: {exc}")
        try:
            return builtin_runner(mml_str, latex_clean, bool(display))
        except _SecurityBlockedError:
            raise
        except Exception as exc:
            fallback_errs.append(f"内置 MathML→OMML: {exc}")

    fb_detail = f"；回退失败（{'；'.join(fallback_errs)}）" if fallback_errs else ""
    if pandoc_err:
        raise ValueError(f"LaTeX 转 Word 公式失败，请检查 LaTeX 语法是否正确（{pandoc_err}）{fb_detail}")
    raise ValueError(f"未检测到 Pandoc 且未提供可用 MathML 回退{fb_detail}，请安装 Pandoc 或通过界面实时预览转换")


MAX_INLINE_LATEX_SPANS = 64
_EXISTING_MATH_TOK_RE = re.compile(r"⟦(?:粘贴)?公式(\d+)⟧")
_PASTED_MATH_TOK_RE = re.compile(r"⟦粘贴公式(\d+)⟧")


def _is_escaped_at(s: str, idx: int) -> bool:
    bs = 0
    k = idx - 1
    while k >= 0 and s[k] == "\\":
        bs += 1
        k -= 1
    return (bs % 2) == 1


def _has_unescaped_seq(s: str, seq: str) -> bool:
    pos = 0
    step = len(seq)
    while pos <= len(s) - step:
        hit = s.find(seq, pos)
        if hit < 0:
            return False
        if not _is_escaped_at(s, hit):
            return True
        pos = hit + 1
    return False


def strip_display_math_delimiters(raw: str) -> str:
    if not isinstance(raw, str):
        return ""
    s = raw.strip()
    if len(s) >= 4:
        if s.startswith("$$") and s.endswith("$$") and not _is_escaped_at(s, len(s) - 2):
            inner = s[2:-2]
            if not _has_unescaped_seq(inner, "$$"):
                return inner.strip()
        if s.startswith("\\[") and s.endswith("\\]") and not _is_escaped_at(s, len(s) - 2):
            inner = s[2:-2]
            if not _has_unescaped_seq(inner, "\\]"):
                return inner.strip()
    return s


def _find_inline_math_close(text: str, start_idx: int) -> int:
    n = len(text)
    j = start_idx + 1
    while j < n:
        ch = text[j]
        if ch in ("\n", "\r"):
            return -1
        if ch == "⟦" and _EXISTING_MATH_TOK_RE.match(text, j):
            return -1
        if ch == "$" and not _is_escaped_at(text, j):
            if j > start_idx + 1 and text[j - 1] not in (" ", "\t") and not (j + 1 < n and "0" <= text[j + 1] <= "9"):
                return j
            return -1
        j += 1
    return -1


def _find_delim_math_close(text: str, start_idx: int, close_delim: str) -> int:
    n = len(text)
    j = start_idx + 2
    while j < n:
        ch = text[j]
        if ch in ("\n", "\r"):
            return -1
        if ch == "⟦" and _EXISTING_MATH_TOK_RE.match(text, j):
            return -1
        if text.startswith(close_delim, j) and not _is_escaped_at(text, j):
            return j
        j += 1
    return -1


def compile_inline_latex_tokens(text: str, extra_ommls=None, mathml_fallbacks=None, *, latex_to_omml_fn=None):
    src = str(text or "")
    if extra_ommls is None:
        next_extra = {}
    elif isinstance(extra_ommls, dict):
        next_extra = dict(extra_ommls)
    else:
        raise ValueError("extraOmmls 必须为字典对象")
    fb_map = mathml_fallbacks if isinstance(mathml_fallbacks, dict) else {}
    converter = latex_to_omml_fn if latex_to_omml_fn is not None else latex_to_omml

    used_indices = {int(m.group(1)) for m in _PASTED_MATH_TOK_RE.finditer(src)}
    for k in next_extra:
        if isinstance(k, str):
            km = _PASTED_MATH_TOK_RE.fullmatch(k)
            if km:
                used_indices.add(int(km.group(1)))

    def alloc_token() -> str:
        cand = 1
        while cand in used_indices:
            cand += 1
        if cand > 99:
            raise ValueError("单段编译公式槽位超过上限 (99)")
        used_indices.add(cand)
        return f"⟦粘贴公式{cand}⟧"

    compiled_count = 0

    def compile_span(raw_inner: str) -> str:
        nonlocal compiled_count
        if compiled_count >= MAX_INLINE_LATEX_SPANS:
            raise ValueError(f"单段行内公式数量超过安全上限 ({MAX_INLINE_LATEX_SPANS})")
        latex_clean = raw_inner.strip()
        fb = fb_map.get(raw_inner)
        if not isinstance(fb, str) or not fb.strip():
            fb = fb_map.get(latex_clean)
        fb_str = fb if isinstance(fb, str) else ""
        res = converter(latex_clean, display=False, mathml_fallback=fb_str)
        if not isinstance(res, dict) or not res.get("ok") or not res.get("ommlXml"):
            err = res.get("error") if isinstance(res, dict) else ""
            raise ValueError(err or f"行内公式转换失败: {latex_clean}")
        tok = alloc_token()
        next_extra[tok] = res["ommlXml"]
        compiled_count += 1
        return tok

    out = []
    i = 0
    n = len(src)
    while i < n:
        if src[i] == "⟦":
            tm = _EXISTING_MATH_TOK_RE.match(src, i)
            if tm:
                out.append(tm.group(0))
                i = tm.end()
                continue
        if src[i] == "\\" and i + 1 < n and src[i + 1] in ("(", "["):
            if not _is_escaped_at(src, i):
                close_delim = "\\)" if src[i + 1] == "(" else "\\]"
                close_idx = _find_delim_math_close(src, i, close_delim)
                if close_idx >= i + 2:
                    raw_inner = src[i + 2 : close_idx]
                    if raw_inner.strip():
                        out.append(compile_span(raw_inner))
                    else:
                        out.append(src[i : close_idx + 2])
                    i = close_idx + 2
                    continue
            out.append(src[i : i + 2])
            i += 2
            continue
        if src[i] == "$":
            if _is_escaped_at(src, i):
                out.append("$")
                i += 1
                continue
            if i + 1 < n and src[i + 1] == "$":
                if i + 2 < n and src[i + 2] == "$":
                    j = i + 3
                    while j < n and src[j] == "$":
                        j += 1
                    out.append(src[i:j])
                    i = j
                    continue
                close_idx = _find_delim_math_close(src, i, "$$")
                if close_idx >= i + 2:
                    raw_inner = src[i + 2 : close_idx]
                    if raw_inner.strip():
                        out.append(compile_span(raw_inner))
                    else:
                        out.append(src[i : close_idx + 2])
                    i = close_idx + 2
                    continue
                out.append("$$")
                i += 2
                continue
            if i + 1 < n and src[i + 1] not in (" ", "\t", "\r", "\n"):
                close_idx = _find_inline_math_close(src, i)
                if close_idx > i + 1:
                    out.append(compile_span(src[i + 1 : close_idx]))
                    i = close_idx + 1
                    continue
        out.append(src[i])
        i += 1

    if compiled_count == 0:
        return src, next_extra, 0
    return "".join(out), next_extra, compiled_count
