# -*- coding: utf-8 -*-
"""Offline plagiarism report importer (HTML / PDF / pasted text) aligned to PaperPane blocks."""

import bisect
import os
import re
from collections import defaultdict
from html.parser import HTMLParser

from integrity_plag import aggregate_plag_hits, get_plag_thresholds, _dispersed_trigram_coverage
from integrity_text import clean_for_match, extract_prose_blocks, split_sentences, strip_inline_markup, strip_stopwords

MAX_REPORT_BYTES = 30 * 1024 * 1024
MAX_REPORT_PDF_PAGES = 200
DEFAULT_REPORT_SOURCE = "导入查重报告"

_NAMED_HIGHLIGHT_COLORS = frozenset({
    "red", "crimson", "firebrick", "darkred", "orangered", "tomato",
    "coral", "orange", "darkorange", "magenta", "deeppink", "indianred",
})
_HIGHLIGHT_CLASS_RE = re.compile(
    r"(?:red|orange|sim|repeat|plag|highlight|dup|copy|match|warn|similar)",
    re.IGNORECASE,
)
_STYLE_COLOR_RE = re.compile(r"(?:^|;)\s*color\s*:\s*([^;]+)", re.IGNORECASE)
_STYLE_BG_RE = re.compile(r"(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)", re.IGNORECASE)
_HEX_COLOR_RE = re.compile(r"#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b")
_RGB_COLOR_RE = re.compile(r"rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})")
_BLOCK_HTML_TAGS = frozenset({"p", "div", "li", "td", "th", "tr", "br", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6"})


def _is_red_rgb(r: int, g: int, b: int) -> bool:
    return r > 160 and r > g + 50 and r > b + 50


def _is_highlight_color_value(val: str) -> bool:
    s = str(val or "").strip().lower()
    if not s:
        return False
    first = s.split()[0]
    if first in _NAMED_HIGHLIGHT_COLORS:
        return True
    m_hex = _HEX_COLOR_RE.search(s)
    if m_hex:
        hx = m_hex.group(1)
        if len(hx) == 3:
            r, g, b = int(hx[0] * 2, 16), int(hx[1] * 2, 16), int(hx[2] * 2, 16)
        else:
            r, g, b = int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16)
        return _is_red_rgb(r, g, b)
    m_rgb = _RGB_COLOR_RE.search(s)
    if m_rgb:
        return _is_red_rgb(int(m_rgb.group(1)), int(m_rgb.group(2)), int(m_rgb.group(3)))
    return False


class _ReportHTMLParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.skip_depth = 0
        self.buf = []
        self.cur_source = ""
        self.snippets = []

    def _flush(self):
        if not self.buf:
            return
        txt = "".join(self.buf).strip()
        self.buf = []
        if txt:
            self.snippets.append((txt, self.cur_source))
        self.cur_source = ""

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in ("script", "style", "noscript"):
            self.skip_depth += 1
            self.stack.append((t, False, ""))
            return
        if t in _BLOCK_HTML_TAGS:
            self._flush()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        style = attr_map.get("style", "")
        cls = attr_map.get("class", "")
        color_attr = attr_map.get("color", "")
        src_hint = attr_map.get("data-source") or attr_map.get("title") or ""

        is_hi = False
        if t == "mark":
            is_hi = True
        elif t == "font" and _is_highlight_color_value(color_attr):
            is_hi = True
        elif cls and _HIGHLIGHT_CLASS_RE.search(cls):
            is_hi = True
        else:
            mc = _STYLE_COLOR_RE.search(style)
            if mc and _is_highlight_color_value(mc.group(1)):
                is_hi = True
            else:
                mb = _STYLE_BG_RE.search(style)
                if mb and (_is_highlight_color_value(mb.group(1)) or "yellow" in mb.group(1).lower()):
                    is_hi = True
        parent_hi = self.stack[-1][1] if self.stack else False
        parent_src = self.stack[-1][2] if self.stack else ""
        self.stack.append((t, is_hi or parent_hi, src_hint or parent_src))

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in _BLOCK_HTML_TAGS:
            self._flush()
        if self.stack:
            popped_t, popped_hi, _ = self.stack.pop()
            if popped_t in ("script", "style", "noscript") and self.skip_depth > 0:
                self.skip_depth -= 1
            now_hi = self.stack[-1][1] if self.stack else False
            if popped_hi and not now_hi:
                self._flush()

    def handle_data(self, data):
        if self.skip_depth > 0 or not self.stack:
            return
        if self.stack[-1][1]:
            self.buf.append(data)
            if not self.cur_source and self.stack[-1][2]:
                self.cur_source = self.stack[-1][2]


def _dedup_snippets(raw_items: list, min_clean: int = 8) -> list:
    seen = set()
    out = []
    for raw_txt, src in raw_items:
        vis = strip_inline_markup(raw_txt)
        if not vis:
            continue
        clean_txt, _ = clean_for_match(vis)
        if len(clean_txt) < min_clean:
            continue
        if clean_txt in seen:
            continue
        seen.add(clean_txt)
        out.append({
            "text": vis,
            "clean": clean_txt,
            "nostop": strip_stopwords(vis),
            "source": str(src or "").strip() or DEFAULT_REPORT_SOURCE,
        })
    return out


def extract_html_report_snippets(abs_path: str) -> list:
    with open(abs_path, "rb") as fh:
        raw = fh.read(MAX_REPORT_BYTES + 1)
    if len(raw) > MAX_REPORT_BYTES:
        raise ValueError("Report file exceeds 30 MB safety cap")
    html_str = None
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            html_str = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if html_str is None:
        html_str = raw.decode("utf-8", errors="ignore")

    parser = _ReportHTMLParser()
    parser.feed(html_str)
    parser._flush()
    return _dedup_snippets(parser.snippets, min_clean=8)


def extract_pdf_report_snippets(abs_path: str) -> list:
    import fitz

    size = os.path.getsize(abs_path)
    if size > MAX_REPORT_BYTES:
        raise ValueError("Report PDF exceeds 30 MB safety cap")

    doc = fitz.open(abs_path)
    raw_items = []
    try:
        if doc.is_encrypted and not doc.authenticate(""):
            raise ValueError("Encrypted PDF report cannot be parsed")
        pages = min(len(doc), MAX_REPORT_PDF_PAGES)
        for pno in range(pages):
            page = doc[pno]
            data = page.get_text("dict")
            for blk in data.get("blocks", []):
                if blk.get("type") != 0:
                    continue
                cur_buf = []
                for line in blk.get("lines", []):
                    for span in line.get("spans", []):
                        c = int(span.get("color") or 0)
                        r = (c >> 16) & 255
                        g = (c >> 8) & 255
                        b = c & 255
                        txt = str(span.get("text") or "")
                        if _is_red_rgb(r, g, b):
                            cur_buf.append(txt)
                        else:
                            if cur_buf:
                                raw_items.append(("".join(cur_buf), DEFAULT_REPORT_SOURCE))
                                cur_buf = []
                if cur_buf:
                    raw_items.append(("".join(cur_buf), DEFAULT_REPORT_SOURCE))
    finally:
        doc.close()
    return _dedup_snippets(raw_items, min_clean=8)


def extract_pasted_report_snippets(pasted_text: str) -> list:
    raw_items = []
    for line in str(pasted_text or "").replace("\r\n", "\n").split("\n"):
        ln = line.strip()
        if not ln:
            continue
        sents = split_sentences(ln)
        if sents:
            for s in sents:
                raw_items.append((s["text"], DEFAULT_REPORT_SOURCE))
        else:
            raw_items.append((ln, DEFAULT_REPORT_SOURCE))
    return _dedup_snippets(raw_items, min_clean=10)


def _align_snippet_to_paragraphs(snippet: dict, para_items: list, sent_5gram_idx: dict, sent_refs: list) -> list:
    vis_snip = snippet["text"]
    clean_snip = snippet["clean"]
    nostop_snip = snippet["nostop"]
    src_label = snippet["source"]
    matches = []

    # Tier 1: Exact substring match on visibleText
    for p in para_items:
        vtxt = p["visibleText"]
        pos = vtxt.find(vis_snip)
        if pos >= 0:
            omap = p["offsetMap"]
            cs = bisect.bisect_left(omap, pos)
            ce = bisect.bisect_left(omap, pos + len(vis_snip))
            if ce > cs:
                matches.append((p["blockId"], cs, ce, 1.0, src_label, vis_snip))
    if matches:
        return matches

    # Tier 2: Normalized CJK/alnum match on cleanText
    for p in para_items:
        ctext = p["cleanText"]
        pos = ctext.find(clean_snip)
        if pos >= 0:
            matches.append((p["blockId"], pos, pos + len(clean_snip), 0.98, src_label, vis_snip))
    if matches:
        return matches

    # Tier 3: 5-gram fuzzy alignment onto target sentences
    if len(nostop_snip) < 10:
        return []
    cand_counts = defaultdict(int)
    seen_grams = set()
    for i in range(0, len(nostop_snip) - 4):
        g = nostop_snip[i: i + 5]
        if g not in seen_grams:
            seen_grams.add(g)
            for sref_id in sent_5gram_idx.get(g, ()):
                cand_counts[sref_id] += 1
    if not cand_counts:
        return []
    best = None
    for _cnt, sref_id in sorted(((c, sid) for sid, c in cand_counts.items()), reverse=True)[:10]:
        p, sent = sent_refs[sref_id]
        s_ns = sent.get("nostop") or ""
        if len(s_ns) < 10:
            continue
        m_a, cov_a = _dispersed_trigram_coverage(s_ns, nostop_snip)
        m_b, cov_b = _dispersed_trigram_coverage(nostop_snip, s_ns)
        matched_c = max(m_a, m_b)
        cov = max(cov_a, cov_b)
        if matched_c >= 10 and cov >= 0.55:
            if best is None or cov > best[0]:
                best = (cov, p["blockId"], sent["cleanStart"], sent["cleanEnd"])
    if best is not None:
        cov, bid, cs, ce = best
        matches.append((bid, cs, ce, round(cov, 4), src_label, vis_snip))
    return matches


def import_plagiarism_report(
    blocks: list,
    report_path: str = None,
    pasted_text: str = None,
    sensitivity: str = "standard",
    include_tables: bool = True,
) -> dict:
    """Parse an offline HTML/PDF/pasted plagiarism report and align hits to PaperPane blocks."""
    snippets = []
    source_mode = "pasted"
    if report_path:
        abs_p = os.path.abspath(str(report_path))
        if not os.path.isfile(abs_p) or os.path.islink(abs_p):
            raise ValueError(f"Invalid or symlink report path: {abs_p}")
        ext = os.path.splitext(abs_p)[1].lower()
        if ext in (".html", ".htm"):
            snippets = extract_html_report_snippets(abs_p)
            source_mode = "html"
        elif ext == ".pdf":
            snippets = extract_pdf_report_snippets(abs_p)
            source_mode = "pdf"
        elif ext == ".txt":
            with open(abs_p, "rb") as fh:
                raw_b = fh.read(MAX_REPORT_BYTES + 1)
            if len(raw_b) > MAX_REPORT_BYTES:
                raise ValueError("Report file exceeds 30 MB safety cap")
            txt_s = raw_b.decode("utf-8-sig", errors="ignore")
            snippets = extract_pasted_report_snippets(txt_s)
            source_mode = "txt"
        else:
            raise ValueError(f"Unsupported report format (expected .html/.htm/.pdf/.txt): {ext}")
    elif pasted_text:
        snippets = extract_pasted_report_snippets(pasted_text)
        source_mode = "pasted"
    else:
        raise ValueError("Either reportPath or pastedText must be provided")

    para_items = extract_prose_blocks(blocks, include_tables=include_tables)
    sent_5gram_idx = defaultdict(list)
    sent_refs = []
    for p in para_items:
        for sent in p["sentences"]:
            s_ns = sent.get("nostop") or ""
            if len(s_ns) >= 10:
                ref_id = len(sent_refs)
                sent_refs.append((p, sent))
                seen = set()
                for i in range(0, len(s_ns) - 4):
                    g = s_ns[i: i + 5]
                    if g not in seen:
                        seen.add(g)
                        sent_5gram_idx[g].append(ref_id)

    hits_by_bid = defaultdict(list)
    matched_snippets = 0
    for snip in snippets:
        aligned = _align_snippet_to_paragraphs(snip, para_items, sent_5gram_idx, sent_refs)
        if aligned:
            matched_snippets += 1
        for bid, cs, ce, score, src_label, raw_snip in aligned:
            hits_by_bid[bid].append({
                "kind": "report",
                "cleanStart": cs,
                "cleanEnd": ce,
                "similarity": score,
                "score": score,
                "sourceTitle": src_label,
                "sourceLabel": src_label,
                "sourceFile": src_label,
                "sourceDocId": "imported_report",
                "sourceText": raw_snip,
            })

    cfg = get_plag_thresholds(sensitivity)
    paragraphs_map = {}
    imported_list = []
    total_chars = 0
    total_cov = 0
    total_excl_cov = 0
    flagged_count = 0

    for p in para_items:
        bid = p["blockId"]
        plag_res = aggregate_plag_hits(p, hits_by_bid.get(bid, []), cfg["para_thresh"])
        if plag_res["hits"]:
            plag_res["flagged"] = True
            for h_idx, h in enumerate(plag_res["hits"]):
                h["singleSourceFlagged"] = True
                h["type"] = "report"
                h["id"] = f"rep_{bid}_{h_idx}"
                h["sourceName"] = h["sourceFile"]
                h["sourceSentence"] = h["sourceText"]
                h["fromOfficialReport"] = True
        total_chars += plag_res["totalChars"]
        total_cov += plag_res["coveredChars"]
        total_excl_cov += plag_res["exclCitationCoveredChars"]
        if plag_res["flagged"]:
            flagged_count += 1
        paragraphs_map[bid] = {
            "blockId": bid,
            "anchor": bid,
            "blockIndex": p["blockIndex"],
            "blockIdx": p["blockIndex"],
            "bodyIndex": p["bodyIndex"],
            "isTable": bool(p.get("isTable")),
            "plag": plag_res,
        }
        if plag_res["hits"]:
            imported_list.append({
                "anchor": bid,
                "blockIdx": p["blockIndex"],
                "bodyIndex": p["bodyIndex"],
                "snippet": p["visibleText"][:180],
                "raw": p["visibleText"],
                "ratio": plag_res["overallRatio"],
                "exclCitationRatio": plag_res["exclCitationRatio"],
                "hasCitation": bool(p.get("hasCitation")),
                "topSource": plag_res["hits"][0]["sourceFile"],
                "hits": plag_res["hits"],
            })

    src_label = os.path.basename(report_path) if report_path else DEFAULT_REPORT_SOURCE
    return {
        "sourceMode": source_mode,
        "sourceLabel": src_label,
        "extractedSnippets": len(snippets),
        "alignedSnippets": matched_snippets,
        "unmatchedCount": max(0, len(snippets) - matched_snippets),
        "paragraphs": paragraphs_map,
        "items": imported_list,
        "imported": {
            "sourceLabel": src_label,
            "unmatchedCount": max(0, len(snippets) - matched_snippets),
            "paragraphs": imported_list,
        },
        "summary": {
            "totalParagraphs": len(para_items),
            "plagOverallRatio": round(total_cov / total_chars, 4) if total_chars > 0 else 0.0,
            "plagExclCitationRatio": round(total_excl_cov / total_chars, 4) if total_chars > 0 else 0.0,
            "plagFlaggedCount": flagged_count,
        },
    }
