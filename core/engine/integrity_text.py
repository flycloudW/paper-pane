# -*- coding: utf-8 -*-
"""Clean prose extraction, offset-mapped normalization, stopword stripping, and corpus parsers."""

import os
import re
import zipfile
from xml.etree import ElementTree as ET

PROSE_BLOCK_TYPES = frozenset({"paragraph", "list", "blockquote"})
SKIP_BLOCK_TYPES = frozenset(
    {"heading", "math", "image", "table", "caption", "code", "hr", "texmeta", "protected"}
)
MAX_CORPUS_FILE_BYTES = 50 * 1024 * 1024
MAX_PDF_PAGES = 200

_BACKMATTER_ZH_RE = re.compile(
    r"^(?:参考文献|致\s*谢|附\s*录)(?:\s|$|[：:（(\[0-9A-Za-z一二三四五六七八九十])"
)
_BACKMATTER_EN_RE = re.compile(
    r"^(?:References|Acknowledgements?|Acknowledgments?|Appendix)\b",
    re.IGNORECASE,
)
_HEADING_PREFIX_RE = re.compile(
    r"^\s*(?:#{1,6}\s*|\\(?:chapter|section|subsection|paragraph)\*?\s*\{|\d+(?:\.\d+)*\s+)"
)
_DISPLAY_MATH_RE = re.compile(r"\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]")
_INLINE_MATH_RE = re.compile(r"\\\([\s\S]*?\\\)|(?<!\\)\$[^$\n]{1,300}?(?<!\\)\$|⟦(?:粘贴)?公式\d+⟧")
_LATEX_STRIP_RE = re.compile(
    r"\\(?:cite[a-z]*|ref|eqref|autoref|pageref|label|footnote)\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}",
    re.IGNORECASE,
)
_LATEX_UNWRAP_RE = re.compile(
    r"\\(?:textbf|textit|emph|textrm|texttt|underline|text)\s*\{([^{}]*)\}"
)
_NUM_CITE_RE = re.compile(r"\[\s*\d+(?:\s*[-–—,，]\s*\d+)*\s*\]")
_RICH_TAG_RE = re.compile(r"</?(?:b|i|strong|em|sup|sub|span|u|mark|code)\b[^>]*>", re.IGNORECASE)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MD_BOLD_RE = re.compile(r"\*\*([^*\n]+?)\*\*|__([^_\n]+?)__")
_MD_ITALIC_RE = re.compile(r"(?<!\*)\*([^*\n]+?)\*(?!\*)")
_MD_CODE_RE = re.compile(r"`([^`\n]+?)`")
_LINE_PREFIX_RE = re.compile(r"(?m)^\s*(?:(?:>\s*)+|(?:[-*+•]\s+|\d+[.)]\s+))")


def is_backmatter_heading(text: str) -> bool:
    s = str(text or "").strip()
    if not s or len(s) > 64:
        return False
    s = _HEADING_PREFIX_RE.sub("", s).strip()
    s = s.rstrip("}").strip()
    s = _RICH_TAG_RE.sub("", s).strip()
    if not s or len(s) > 48:
        return False
    return bool(_BACKMATTER_ZH_RE.match(s) or _BACKMATTER_EN_RE.match(s))


_CITE_SENTINEL = "\uE001"
_LATEX_CITE_ONLY_RE = re.compile(
    r"\\cite[a-z]*\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}",
    re.IGNORECASE,
)
_MD_TABLE_SEP_RE = re.compile(r"^\s*\|?[\s:\-|]+\|?\s*$")


def _strip_inline_markup_impl(raw_text: str, mark_citations: bool = False) -> str:
    s = str(raw_text or "").replace("\r\n", "\n").replace("\r", "\n")
    s = _DISPLAY_MATH_RE.sub(" ", s)
    s = _INLINE_MATH_RE.sub(" ", s)
    if mark_citations:
        s = _LATEX_CITE_ONLY_RE.sub(_CITE_SENTINEL, s)
    s = _LATEX_STRIP_RE.sub("", s)
    for _ in range(2):
        s = _LATEX_UNWRAP_RE.sub(r"\1", s)
    s = _RICH_TAG_RE.sub("", s)
    s = _NUM_CITE_RE.sub(_CITE_SENTINEL if mark_citations else "", s)
    s = _MD_LINK_RE.sub(r"\1", s)
    s = _MD_BOLD_RE.sub(lambda m: m.group(1) if m.group(1) is not None else m.group(2), s)
    s = _MD_ITALIC_RE.sub(r"\1", s)
    s = _MD_CODE_RE.sub(r"\1", s)
    s = _LINE_PREFIX_RE.sub("", s)
    s = re.sub(r"[ \t\f\v]+", " ", s)
    s = re.sub(r"\n+", " ", s)
    return s.strip()


def strip_inline_markup(raw_text: str) -> str:
    """Strip inline math, LaTeX/numeric citations, markdown emphasis, and rich HTML tags."""
    return _strip_inline_markup_impl(raw_text, mark_citations=False)


def _strip_sentinels_with_positions(marked: str) -> tuple:
    out = []
    cite_positions = []
    for ch in marked:
        if ch == _CITE_SENTINEL:
            cite_positions.append(len(out))
        else:
            out.append(ch)
    text = "".join(out)
    # Trim leading/trailing spaces while adjusting citation offsets
    l_trim = len(text) - len(text.lstrip())
    r_len = len(text.rstrip())
    trimmed = text[l_trim:r_len]
    adj = [max(0, min(len(trimmed), p - l_trim)) for p in cite_positions]
    return trimmed, adj


def _is_prose_table_cell(cell_vis: str) -> bool:
    non_space = 0
    cjk_alpha = 0
    for ch in cell_vis:
        if ch.isspace():
            continue
        non_space += 1
        code = ord(ch)
        if (
            0x4E00 <= code <= 0x9FFF
            or 0x3400 <= code <= 0x4DBF
            or 0x41 <= code <= 0x5A
            or 0x61 <= code <= 0x7A
        ):
            cjk_alpha += 1
    if cjk_alpha < 8 or non_space == 0:
        return False
    return ((non_space - cjk_alpha) / non_space) <= 0.60


def extract_table_prose_marked(blk: dict, raw_str: str) -> str:
    """Extract prose cells from a pipe-table or structured rows block, skipping numeric cells."""
    raw_cells = []
    rows = blk.get("rows")
    if isinstance(rows, list):
        for row in rows:
            if isinstance(row, list):
                for cell in row:
                    if isinstance(cell, dict):
                        raw_cells.append(str(cell.get("text") or cell.get("raw") or ""))
                    else:
                        raw_cells.append(str(cell or ""))
    else:
        for line in raw_str.replace("\r\n", "\n").split("\n"):
            ln = line.strip()
            if not ln or _MD_TABLE_SEP_RE.match(ln):
                continue
            if "|" in ln:
                parts = ln.strip("|").split("|")
                raw_cells.extend(parts)
            else:
                raw_cells.append(ln)
    kept = []
    for cell in raw_cells:
        marked = _strip_inline_markup_impl(cell, mark_citations=True)
        plain = marked.replace(_CITE_SENTINEL, "").strip()
        if _is_prose_table_cell(plain):
            kept.append(marked.strip())
    return "；".join(kept)


def extract_prose_blocks(blocks: list, include_tables: bool = True) -> list:
    """Extract clean prose paragraphs (and optionally prose table cells), halting at backmatter."""
    out = []
    if not isinstance(blocks, list):
        return out
    for idx, blk in enumerate(blocks):
        if not isinstance(blk, dict):
            continue
        btype = str(blk.get("type") or "").strip().lower()
        raw = blk.get("text")
        if raw is None or raw == "":
            raw = blk.get("raw") or blk.get("plainText") or blk.get("displayText") or ""
        raw_str = str(raw)
        if btype == "heading":
            if is_backmatter_heading(raw_str):
                break
            continue
        is_table = btype == "table"
        if is_table:
            if not include_tables:
                continue
            marked = extract_table_prose_marked(blk, raw_str)
        elif btype in PROSE_BLOCK_TYPES:
            marked = _strip_inline_markup_impl(raw_str, mark_citations=True)
        else:
            continue
        visible, cite_positions = _strip_sentinels_with_positions(marked)
        if not visible:
            continue
        clean_txt, offset_map = clean_for_match(visible)
        if not clean_txt:
            continue
        block_id = str(blk.get("id") or blk.get("anchor") or f"b{idx}")
        raw_bidx = blk.get("bodyIndex")
        if raw_bidx is None or isinstance(raw_bidx, bool):
            body_idx = None
        else:
            try:
                iv = int(raw_bidx)
                body_idx = iv if iv >= 0 else None
            except (TypeError, ValueError):
                body_idx = None
        sents = split_sentences(visible, clean_txt, offset_map)
        for s_idx, sent in enumerate(sents):
            vs, ve = sent["visStart"], sent["visEnd"]
            sent["hasCitation"] = any(
                (vs < p <= ve) or (s_idx == 0 and p == vs) for p in cite_positions
            )
        out.append({
            "blockId": block_id,
            "blockIndex": idx,
            "bodyIndex": body_idx,
            "type": btype,
            "isTable": is_table,
            "hasCitation": bool(cite_positions),
            "visibleText": visible,
            "cleanText": clean_txt,
            "offsetMap": offset_map,
            "sentences": sents,
        })
    return out


def _norm_match_char(ch: str) -> str:
    code = ord(ch)
    if 0x4E00 <= code <= 0x9FFF or 0x3400 <= code <= 0x4DBF:
        return ch
    if 0x30 <= code <= 0x39 or 0x61 <= code <= 0x7A:
        return ch
    if 0x41 <= code <= 0x5A:
        return chr(code + 32)
    # Full-width digits and Latin letters -> ASCII lowercase
    if 0xFF10 <= code <= 0xFF19:
        return chr(code - 0xFF10 + 0x30)
    if 0xFF21 <= code <= 0xFF3A:
        return chr(code - 0xFF21 + 0x61)
    if 0xFF41 <= code <= 0xFF5A:
        return chr(code - 0xFF41 + 0x61)
    return ""


def clean_for_match(text: str) -> tuple:
    """Keep CJK + lowercase alnum and return (clean_str, offset_map_to_input_text)."""
    s = str(text or "")
    chars = []
    offsets = []
    for idx, ch in enumerate(s):
        norm = _norm_match_char(ch)
        if norm:
            chars.append(norm)
            offsets.append(idx)
    return "".join(chars), offsets


def count_text_units(text: str) -> tuple:
    """Return (cjk_char_count, english_word_count)."""
    s = str(text or "")
    cjk = sum(1 for ch in s if 0x4E00 <= ord(ch) <= 0x9FFF or 0x3400 <= ord(ch) <= 0x4DBF)
    en_words = len(re.findall(r"[A-Za-z]{2,}", s))
    return cjk, en_words


_ZH_MULTI_STOPWORDS = (
    "综上所述", "由此可见", "总而言之", "值得注意的是", "需要指出的是", "在此基础上",
    "相较于", "本研究", "本论文", "进一步", "实际上", "事实上", "具体而言", "换言之",
    "本文", "通过", "采用", "利用", "基于", "针对", "为了", "由于", "因此", "从而",
    "进而", "然而", "此外", "同时", "另外", "并且", "以及", "可以", "能够", "进行",
    "实现", "具有", "表明", "显示", "其中", "相比", "一种", "一个", "有效", "显著",
    "全新", "较为", "相对", "一定", "主要", "通常", "一般", "尤其", "特别", "逐渐",
)
_ZH_SINGLE_STOPWORDS = frozenset(
    "的了在是和与及或为对将把被由于中上下之其该此这那等以可能并且而但则若如所地得着过就也都还已很更最仅只各每某较"
)
_ZH_MULTI_STOP_RE = re.compile("|".join(re.escape(w) for w in sorted(_ZH_MULTI_STOPWORDS, key=len, reverse=True)))

_EN_STOPWORDS = frozenset({
    "the", "a", "an", "of", "in", "on", "at", "to", "for", "with", "by", "from", "as",
    "is", "are", "was", "were", "be", "been", "being", "that", "this", "these", "those",
    "it", "its", "and", "or", "but", "if", "then", "than", "so", "such", "into", "through",
    "during", "before", "after", "above", "below", "between", "under", "over", "can",
    "could", "may", "might", "must", "shall", "should", "will", "would", "we", "our",
    "their", "which", "who", "whom", "whose", "where", "when", "while", "also", "however",
    "therefore", "moreover", "furthermore", "thus", "hence", "using", "used", "based",
    "proposed", "paper", "study", "results", "show", "shown", "respectively", "very",
    "effectively", "significantly", "novel", "new",
})
_EN_WORD_RE = re.compile(r"[A-Za-z]+")


def strip_stopwords(text: str) -> str:
    """Remove Chinese & English academic stopwords and return clean lowercase token string."""
    s = str(text or "")
    s = _EN_WORD_RE.sub(lambda m: "" if m.group(0).lower() in _EN_STOPWORDS else m.group(0).lower(), s)
    s = _ZH_MULTI_STOP_RE.sub("", s)
    out = []
    for ch in s:
        norm = _norm_match_char(ch)
        if not norm:
            continue
        if norm in _ZH_SINGLE_STOPWORDS:
            continue
        out.append(norm)
    return "".join(out)


_SENT_SPLIT_RE = re.compile(r"[。！？；!?;]+")
_EN_ABBREV_TAIL_RE = re.compile(
    r"(?:\b(?:fig|eq|tab|sec|vol|no|dr|prof|mr|ms|vs|etc|al|e\.g|i\.e)|\b[A-Za-z]|\d)\.$",
    re.IGNORECASE,
)


def _find_sentence_boundaries(text: str) -> list:
    n = len(text)
    if n == 0:
        return []
    cuts = []
    i = 0
    while i < n:
        ch = text[i]
        if ch in "。！？；!?;":
            j = i + 1
            while j < n and text[j] in "。！？；!?;”’\"')）】》":
                j += 1
            cuts.append(j)
            i = j
            continue
        if ch == "." and i + 1 < n and text[i + 1].isspace():
            nxt = i + 1
            while nxt < n and text[nxt].isspace():
                nxt += 1
            if nxt < n and (text[nxt].isupper() or 0x4E00 <= ord(text[nxt]) <= 0x9FFF):
                prefix = text[max(0, i - 12): i + 1]
                if not _EN_ABBREV_TAIL_RE.search(prefix):
                    cuts.append(i + 1)
        i += 1
    spans = []
    start = 0
    for end in cuts:
        if end > start:
            spans.append((start, end))
            start = end
    if start < n:
        spans.append((start, n))
    return spans


def split_sentences(text: str, clean_text: str = None, offset_map: list = None) -> list:
    """Split text on sentence delimiters while preserving exact visible & clean spans."""
    import bisect

    vis = str(text or "")
    if clean_text is None or offset_map is None:
        clean_text, offset_map = clean_for_match(vis)
    results = []
    for raw_s, raw_e in _find_sentence_boundaries(vis):
        s, e = raw_s, raw_e
        while s < e and vis[s].isspace():
            s += 1
        while e > s and vis[e - 1].isspace():
            e -= 1
        if s >= e:
            continue
        cs = bisect.bisect_left(offset_map, s)
        ce = bisect.bisect_left(offset_map, e)
        c_sub = clean_text[cs:ce]
        if not c_sub:
            continue
        results.append({
            "sentIndex": len(results),
            "text": vis[s:e],
            "visStart": s,
            "visEnd": e,
            "cleanText": c_sub,
            "cleanStart": cs,
            "cleanEnd": ce,
            "nostop": strip_stopwords(vis[s:e]),
        })
    return results


_TOC_HEADING_RE = re.compile(
    r"^(?:目\s*录|图\s*目\s*录|表\s*目\s*录|插\s*图\s*目\s*录|附\s*表\s*目\s*录|"
    r"table\s+of\s+contents|contents|list\s+of\s+(?:figures|tables))$",
    re.IGNORECASE,
)
_TOC_LEADER_RE = re.compile(r"\.{4,}|…{2,}|·{4,}|。{4,}")
_TOC_PAGENO_RE = re.compile(r"\s+(?:\d{1,4}|[IVXLCDM]{1,6})$")
_NUMBERED_ITEM_RE = re.compile(r"^(?:\d+(?:\.\d+)+\s+|第[一二三四五六七八九十\d]+[章节条])")
_SENT_END_PUNCT_RE = re.compile(r"[。！？；!?;]|\.$")


def _is_pdf_toc_page(page_text: str) -> bool:
    """Detect PDF table-of-contents pages (heading, dot leaders, or page-numbered entries)."""
    lines = [ln.strip() for ln in str(page_text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n") if ln.strip()]
    if not lines:
        return False
    for ln in lines[:6]:
        if _TOC_HEADING_RE.match(ln):
            return True
    if len(lines) < 4:
        return False
    toc_like = 0
    for ln in lines:
        if _TOC_LEADER_RE.search(ln) or (len(ln) <= 64 and _TOC_PAGENO_RE.search(ln)):
            toc_like += 1
    return (toc_like / len(lines)) >= 0.35


def _merge_line_block(blk_lines: list) -> tuple:
    """Merge a single blank-line-delimited block, separating flowcharts/lists and numbered items."""
    filtered = []
    hit_backmatter = False
    for line in blk_lines:
        if is_backmatter_heading(line):
            hit_backmatter = True
            break
        filtered.append(line)
    if not filtered:
        return [], hit_backmatter

    if len(filtered) >= 4:
        short_unpunct = sum(
            1 for ln in filtered if len(ln) <= 24 and not _SENT_END_PUNCT_RE.search(ln)
        )
        if (short_unpunct / len(filtered)) >= 0.55:
            return filtered, hit_backmatter

    paragraphs = []
    buf = []
    for line in filtered:
        if _NUMBERED_ITEM_RE.match(line):
            if buf:
                paragraphs.append("".join(buf))
                buf = []
            if len(line) <= 44 and not _SENT_END_PUNCT_RE.search(line):
                paragraphs.append(line)
            else:
                buf.append(line)
            continue
        if buf:
            prev = buf[-1]
            if prev.endswith("-") and len(prev) > 1 and prev[-2].isascii() and line[0].isascii():
                buf[-1] = prev[:-1]
                buf.append(line)
            elif prev[-1].isascii() and line[0].isascii():
                buf.append(" " + line)
            else:
                buf.append(line)
        else:
            buf.append(line)
    if buf:
        paragraphs.append("".join(buf))
    return paragraphs, hit_backmatter


def _merge_wrapped_lines(raw_text: str) -> list:
    """Convert raw text lines into paragraphs, halting cleanly on backmatter headings."""
    paragraphs = []
    cur_blk = []
    for raw_line in str(raw_text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.strip()
        if not line:
            if cur_blk:
                blk_paras, hit_bm = _merge_line_block(cur_blk)
                paragraphs.extend(blk_paras)
                cur_blk = []
                if hit_bm:
                    return paragraphs
            continue
        cur_blk.append(line)
    if cur_blk:
        blk_paras, _ = _merge_line_block(cur_blk)
        paragraphs.extend(blk_paras)
    return paragraphs


def _parse_pdf_paragraphs(abs_path: str) -> tuple:
    """Return (paragraphs, title_or_none, skip_reason_or_none)."""
    try:
        import fitz

        doc = fitz.open(abs_path)
        try:
            if doc.is_encrypted and not doc.authenticate(""):
                return [], None, "encrypted_pdf"
            meta_title = (doc.metadata or {}).get("title") or ""
            pages = min(len(doc), MAX_PDF_PAGES)
            chunks = []
            for pno in range(pages):
                page = doc[pno]
                rect = page.rect
                if rect.height > 20:
                    clip = fitz.Rect(
                        rect.x0,
                        rect.y0 + rect.height * 0.08,
                        rect.x1,
                        rect.y1 - rect.height * 0.08,
                    )
                    txt = page.get_text("text", clip=clip) or ""
                else:
                    txt = page.get_text("text") or ""
                if txt.strip() and not _is_pdf_toc_page(txt):
                    chunks.append(txt)
            full_text = "\n\n".join(chunks)
            return _merge_wrapped_lines(full_text), meta_title.strip() or None, None
        finally:
            doc.close()
    except ImportError:
        pass
    except Exception as exc:
        msg = str(exc).lower()
        if "encrypt" in msg or "password" in msg:
            return [], None, "encrypted_pdf"
        try:
            import pypdf

            reader = pypdf.PdfReader(abs_path)
            if reader.is_encrypted:
                return [], None, "encrypted_pdf"
            chunks = []
            for page in reader.pages[:MAX_PDF_PAGES]:
                txt = page.extract_text() or ""
                if txt.strip() and not _is_pdf_toc_page(txt):
                    chunks.append(txt)
            return _merge_wrapped_lines("\n\n".join(chunks)), None, None
        except Exception:
            return [], None, f"corrupt_pdf:{type(exc).__name__}"

    try:
        import pypdf

        reader = pypdf.PdfReader(abs_path)
        if reader.is_encrypted:
            return [], None, "encrypted_pdf"
        chunks = []
        for page in reader.pages[:MAX_PDF_PAGES]:
            txt = page.extract_text() or ""
            if txt.strip() and not _is_pdf_toc_page(txt):
                chunks.append(txt)
        return _merge_wrapped_lines("\n\n".join(chunks)), None, None
    except Exception as exc:
        return [], None, f"pdf_parse_error:{type(exc).__name__}"


_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
_MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
_SKIP_DOCX_TAGS = frozenset({
    f"{{{_M_NS}}}oMath",
    f"{{{_M_NS}}}oMathPara",
    f"{{{_MC_NS}}}Fallback",
    f"{{{_W_NS}}}delText",
    f"{{{_W_NS}}}instrText",
})


def _extract_docx_p_text(p_el) -> str:
    parts = []

    def walk(node):
        if node.tag in _SKIP_DOCX_TAGS:
            return
        if node.tag == f"{{{_W_NS}}}t" and node.text:
            parts.append(node.text)
        elif node.tag in (f"{{{_W_NS}}}tab", f"{{{_W_NS}}}br", f"{{{_W_NS}}}cr"):
            parts.append(" ")
        for ch in node:
            walk(ch)

    walk(p_el)
    return "".join(parts).strip()


def _parse_docx_paragraphs(abs_path: str) -> tuple:
    try:
        with zipfile.ZipFile(abs_path, "r") as zf:
            try:
                info = zf.getinfo("word/document.xml")
            except KeyError:
                return [], None, "invalid_docx"
            if info.file_size > MAX_CORPUS_FILE_BYTES:
                return [], None, "docx_xml_too_large"
            with zf.open(info, "r") as zfh:
                xml_bytes = zfh.read(MAX_CORPUS_FILE_BYTES + 1)
        if len(xml_bytes) > MAX_CORPUS_FILE_BYTES:
            return [], None, "docx_xml_too_large"
        root = ET.fromstring(xml_bytes)
    except Exception as exc:
        return [], None, f"corrupt_docx:{type(exc).__name__}"

    body = root.find(f"{{{_W_NS}}}body")
    if body is None:
        return [], None, "empty_docx"
    paras = []
    title = None
    for p in body.findall(f"{{{_W_NS}}}p"):
        txt = _extract_docx_p_text(p)
        if not txt:
            continue
        if is_backmatter_heading(txt):
            break
        if title is None and len(txt) <= 80:
            title = txt
        paras.append(txt)
    return paras, title, None


_FENCED_CODE_RE = re.compile(r"```[\s\S]*?```|~~~[\s\S]*?~~~")
_YAML_FRONTMATTER_RE = re.compile(r"\A---\s*\n[\s\S]*?\n---\s*(?:\n|$)")
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_TEX_COMMENT_RE = re.compile(r"(?m)(?<!\\)%.*$")
_TEX_ENV_SKIP_RE = re.compile(
    r"\\begin\{(?:equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?|tabular\*?|figure\*?|table\*?|lstlisting|verbatim)\}[\s\S]*?\\end\{(?:equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?|tabular\*?|figure\*?|table\*?|lstlisting|verbatim)\}",
    re.IGNORECASE,
)


def _read_text_auto(abs_path: str) -> str:
    with open(abs_path, "rb") as fh:
        raw = fh.read(MAX_CORPUS_FILE_BYTES + 1)
    if len(raw) > MAX_CORPUS_FILE_BYTES:
        raise ValueError("file_too_large")
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="ignore")


def _parse_text_paragraphs(abs_path: str, ext: str) -> tuple:
    try:
        content = _read_text_auto(abs_path)
    except Exception as exc:
        return [], None, f"read_error:{type(exc).__name__}"

    if ext == ".md":
        content = _YAML_FRONTMATTER_RE.sub("", content)
        content = _HTML_COMMENT_RE.sub("", content)
        content = _FENCED_CODE_RE.sub("\n", content)
        content = _DISPLAY_MATH_RE.sub("\n", content)
    elif ext == ".tex":
        content = _TEX_COMMENT_RE.sub("", content)
        m_beg = re.search(r"\\begin\{document\}", content)
        if m_beg:
            content = content[m_beg.end():]
        m_end = re.search(
            r"\\end\{document\}|\\begin\{thebibliography\}|\\bibliography\s*\{|\\printbibliography\b",
            content,
        )
        if m_end:
            content = content[:m_end.start()]
        content = _TEX_ENV_SKIP_RE.sub("\n", content)

    paras = []
    buf = []
    title = None
    for raw_line in content.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw_line.strip()
        if not line:
            if buf:
                paras.append(" ".join(buf))
                buf = []
            continue
        if ext == ".md" and line.startswith("|") and line.endswith("|"):
            continue
        if ext == ".md" and line.startswith("#"):
            h_txt = line.lstrip("#").strip()
            if is_backmatter_heading(h_txt):
                break
            if title is None and h_txt:
                title = h_txt
            if buf:
                paras.append(" ".join(buf))
                buf = []
            continue
        if is_backmatter_heading(line):
            break
        buf.append(line)
    if buf:
        paras.append(" ".join(buf))
    return paras, title, None


_GENERIC_TITLES = frozenset({
    "原文", "正文", "论文", "全文", "文档", "资料", "附件",
    "paper", "thesis", "main", "document", "fulltext", "full_text", "full-text",
    "readme", "index", "article", "manuscript", "pdf", "draft", "untitled",
    "noname", "default", "download", "file", "text", "content", "output",
    "merged", "final", "book", "report", "chapter", "ch",
})
_GENERIC_CONTAINER_DIRS = frozenset({
    "pdfs", "pdf", "papers", "paper", "docs", "doc", "files", "file",
    "raw", "data", "downloads", "download", "literature", "references",
    "ref", "refs", "文献", "论文", "资料", "附件", "正文", "原文", "全文",
    "文档", "output", "merged", "final", "book", "books", "report", "reports",
})
_GENERIC_CH_EN_RE = re.compile(r"^ch(?:apter)?[\s_-]*\d+$", re.IGNORECASE)
_GENERIC_CH_ZH_RE = re.compile(r"^第[一二三四五六七八九十\d]+章$")
_OVERLONG_SPLIT_RE = re.compile(r"([，,、；;：:\s]+)")


def _is_generic_title(name: str) -> bool:
    s = str(name or "").strip()
    if not s:
        return True
    compact = re.sub(r"\s+", "", s)
    if len(compact) <= 2 or compact.isdigit():
        return True
    low = compact.lower()
    low_ws = s.lower()
    if low in _GENERIC_TITLES or low_ws in _GENERIC_TITLES:
        return True
    if _GENERIC_CH_EN_RE.match(low_ws) or _GENERIC_CH_ZH_RE.match(compact):
        return True
    if low_ws.startswith(("microsoft word", "wps", "adobe")):
        return True
    if low_ws.endswith((".doc", ".docx", ".pdf", ".tex")):
        return True
    return False


def _resolve_corpus_title(abs_path: str, extracted_title: str = None) -> str:
    """Resolve readable corpus document title, falling back to parent folder for generic stems."""
    if extracted_title and not _is_generic_title(extracted_title):
        return str(extracted_title).strip()
    path = os.path.abspath(abs_path)
    stem = os.path.splitext(os.path.basename(path))[0].strip()
    if stem and not _is_generic_title(stem):
        return stem
    cur = os.path.dirname(path)
    for _ in range(2):
        if not cur:
            break
        parent_name = os.path.basename(cur.rstrip("\\/")).strip()
        if (
            parent_name
            and parent_name.lower() not in _GENERIC_CONTAINER_DIRS
            and not _is_generic_title(parent_name)
        ):
            return parent_name
        nxt = os.path.dirname(cur)
        if nxt == cur:
            break
        cur = nxt
    return stem or os.path.basename(path)


def _split_overlong_sentence(text: str, max_clean: int = 160, target_clean: int = 100) -> list:
    """Split >160 clean-char unpunctuated blobs on clauses/spaces or ~100-char chunks."""
    vis = str(text or "").strip()
    clean_txt, _ = clean_for_match(vis)
    if len(clean_txt) <= max_clean:
        return [vis]

    parts = [p for p in _OVERLONG_SPLIT_RE.split(vis) if p]
    chunks = []
    cur_parts = []
    cur_clean_len = 0
    for part in parts:
        p_clean_len = len(clean_for_match(part)[0])
        if cur_parts and cur_clean_len + p_clean_len > target_clean:
            joined = "".join(cur_parts).strip()
            if joined:
                chunks.append(joined)
            cur_parts = [part]
            cur_clean_len = p_clean_len
        else:
            cur_parts.append(part)
            cur_clean_len += p_clean_len
    if cur_parts:
        joined = "".join(cur_parts).strip()
        if joined:
            chunks.append(joined)

    final_chunks = []
    for ch in chunks:
        c_str, _ = clean_for_match(ch)
        if len(c_str) <= max_clean:
            final_chunks.append(ch)
        else:
            for start in range(0, len(ch), target_clean):
                sub = ch[start: start + target_clean].strip()
                if sub:
                    final_chunks.append(sub)
    return final_chunks


def parse_corpus_file(abs_path: str) -> dict:
    """Parse a corpus file (.pdf/.docx/.md/.txt/.tex) into cleaned sentences."""
    path = os.path.abspath(abs_path)
    fallback_title = _resolve_corpus_title(path, None)
    if not os.path.isfile(path) or os.path.islink(path):
        return {"ok": False, "skipped": True, "reason": "not_regular_file", "title": fallback_title, "sentences": []}
    try:
        size = os.path.getsize(path)
    except OSError:
        return {"ok": False, "skipped": True, "reason": "stat_failed", "title": fallback_title, "sentences": []}
    if size <= 0 or size > MAX_CORPUS_FILE_BYTES:
        return {"ok": False, "skipped": True, "reason": "size_out_of_range", "title": fallback_title, "sentences": []}

    ext = os.path.splitext(path)[1].lower()
    if ext == ".pdf":
        paras, title, reason = _parse_pdf_paragraphs(path)
    elif ext == ".docx":
        paras, title, reason = _parse_docx_paragraphs(path)
    elif ext in (".md", ".txt", ".tex"):
        paras, title, reason = _parse_text_paragraphs(path, ext)
    else:
        return {"ok": False, "skipped": True, "reason": "unsupported_ext", "title": fallback_title, "sentences": []}

    resolved_title = _resolve_corpus_title(path, title)
    if reason:
        return {"ok": False, "skipped": True, "reason": reason, "title": resolved_title, "sentences": []}

    sentences = []
    for p in paras:
        vis = strip_inline_markup(p)
        if not vis:
            continue
        for sent in split_sentences(vis):
            if len(sent["cleanText"]) < 8:
                continue
            if len(sent["cleanText"]) > 160:
                for sub_vis in _split_overlong_sentence(sent["text"], max_clean=160, target_clean=100):
                    sub_clean, _ = clean_for_match(sub_vis)
                    if len(sub_clean) < 8:
                        continue
                    sentences.append({
                        "text": sub_vis,
                        "clean": sub_clean,
                        "nostop": strip_stopwords(sub_vis),
                    })
            else:
                sentences.append({
                    "text": sent["text"],
                    "clean": sent["cleanText"],
                    "nostop": sent["nostop"],
                })
    return {
        "ok": True,
        "skipped": False,
        "reason": None,
        "title": resolved_title,
        "sentences": sentences,
    }


def load_blocks_from_file(abs_path: str) -> list:
    """Fallback block loader when caller passes docPath/filePath without pre-parsed blocks."""
    path = os.path.abspath(str(abs_path))
    if not os.path.isfile(path) or os.path.islink(path):
        raise ValueError(f"Document not found or symlink rejected: {path}")
    ext = os.path.splitext(path)[1].lower()
    if ext == ".docx":
        try:
            import docx_bridge
            parsed = docx_bridge.parse_docx(path)
            if isinstance(parsed, dict) and isinstance(parsed.get("blocks"), list):
                return parsed["blocks"]
        except Exception:
            pass
        paras, _title, reason = _parse_docx_paragraphs(path)
        if reason:
            raise ValueError(f"Failed to parse docx: {reason}")
        return [{"id": f"b{i}", "type": "paragraph", "text": p, "bodyIndex": i} for i, p in enumerate(paras)]

    content = _read_text_auto(path)
    lines = content.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks = []
    buf = []
    cur_type = "paragraph"
    in_code = False

    def flush():
        nonlocal buf, cur_type
        if not buf:
            return
        raw = "\n".join(buf).strip()
        if raw:
            blocks.append({"id": f"b{len(blocks)}", "type": cur_type, "raw": raw, "text": raw})
        buf = []
        cur_type = "paragraph"

    for raw_ln in lines:
        ln = raw_ln.strip()
        if ln.startswith("```") or ln.startswith("~~~"):
            flush()
            in_code = not in_code
            continue
        if in_code:
            continue
        if not ln:
            flush()
            continue
        if ext == ".md" and ln.startswith("#"):
            flush()
            blocks.append({"id": f"b{len(blocks)}", "type": "heading", "raw": ln, "text": ln.lstrip("#").strip()})
            continue
        if ext == ".tex" and re.match(r"^\\(?:chapter|section|subsection)\*?\s*\{", ln):
            flush()
            blocks.append({"id": f"b{len(blocks)}", "type": "heading", "raw": ln, "text": ln})
            continue
        if ext == ".md" and ln.startswith("|") and ln.endswith("|"):
            if cur_type != "table":
                flush()
                cur_type = "table"
            buf.append(ln)
            continue
        if cur_type == "table":
            flush()
        buf.append(ln)
    flush()
    return blocks
