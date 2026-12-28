# -*- coding: utf-8 -*-
"""Automated OOXML roundtrip + HTTP API + Headless Edge CDP E2E tests for lossless .docx table editing."""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from lxml import etree

REPO_ROOT = Path(__file__).resolve().parent.parent
ENGINE_DIR = REPO_ROOT / "core" / "engine"
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
W = f"{{{W_NS}}}"
M = f"{{{M_NS}}}"

CONTENT_TYPES_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    '</Types>'
)
RELS_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    '</Relationships>'
)


def _rpr(sz: str = "21", bold: bool = False) -> str:
    b = "<w:b/>" if bold else ""
    return f'<w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="SimSun" w:hAnsi="Times New Roman"/>{b}<w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/></w:rPr>'


def _omath_frac_parallel() -> str:
    return (
        "<m:oMath><m:f>"
        "<m:num><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:t>meas,m</m:t></m:r></m:sub></m:sSub>"
        "<m:r><m:t>-</m:t></m:r>"
        "<m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:t>empty,m</m:t></m:r></m:sub></m:sSub></m:num>"
        "<m:den><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:t>full,m</m:t></m:r></m:sub></m:sSub>"
        "<m:r><m:t>-</m:t></m:r>"
        "<m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:t>empty,m</m:t></m:r></m:sub></m:sSub></m:den>"
        "</m:f></m:oMath>"
    )


def _omath_log_norm() -> str:
    return (
        "<m:oMath><m:r><m:t>ln(</m:t></m:r><m:f>"
        "<m:num><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:t>m</m:t></m:r></m:sub></m:sSub></m:num>"
        "<m:den><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:t>0</m:t></m:r></m:sub></m:sSub></m:den>"
        "</m:f><m:r><m:t>)</m:t></m:r></m:oMath>"
    )


def build_test_docx(out_path: Path) -> None:
    three_line_tbl = (
        '<w:tbl>'
        '<w:tblPr><w:jc w:val="center"/><w:tblBorders>'
        '<w:top w:val="single" w:sz="12" w:space="0" w:color="000000"/>'
        '<w:left w:val="none"/><w:bottom w:val="single" w:sz="12" w:space="0" w:color="000000"/>'
        '<w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>'
        '</w:tblBorders></w:tblPr>'
        '<w:tblGrid><w:gridCol w:w="2200"/><w:gridCol w:w="3200"/><w:gridCol w:w="4200"/></w:tblGrid>'
        '<w:tr>'
        f'<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{_rpr("21", True)}<w:t>归一化方式</w:t></w:r></w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="3200" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{_rpr("21", True)}<w:t>数学表达式</w:t></w:r></w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="4200" w:type="dxa"/><w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/></w:tcBorders><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{_rpr("21", True)}<w:t>物理意义与特点</w:t></w:r></w:p></w:tc>'
        '</w:tr>'
        '<w:tr>'
        f'<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{_rpr("21")}<w:t>并联归一化</w:t></w:r></w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="3200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr>{_omath_frac_parallel()}</w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="4200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:bookmarkStart w:id="7" w:name="bk_tbl_c3"/><w:r>{_rpr("21")}<w:t>以满空场标定差为基准进行线性映射</w:t></w:r><w:bookmarkEnd w:id="7"/></w:p></w:tc>'
        '</w:tr>'
        '<w:tr>'
        f'<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{_rpr("21")}<w:t>串联归一化</w:t></w:r></w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="3200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><m:oMathPara><m:oMath><m:r><m:t>1/C=a+b</m:t></m:r></m:oMath></m:oMathPara></w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="4200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r>{_rpr("21")}<w:t>基于倒数关系插值</w:t></w:r></w:p></w:tc>'
        '</w:tr>'
        '<w:tr>'
        f'<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{_rpr("21")}<w:t>对数归一化</w:t></w:r></w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="3200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="center"/></w:pPr>{_omath_log_norm()}</w:p></w:tc>'
        f'<w:tc><w:tcPr><w:tcW w:w="4200" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r>{_rpr("21")}<w:t>压缩大动态范围幅值差异</w:t></w:r></w:p></w:tc>'
        '</w:tr>'
        '</w:tbl>'
    )
    eq_1x3_tbl = (
        '<w:tbl><w:tr>'
        '<w:tc><w:p/></w:tc>'
        '<w:tc><w:p><m:oMathPara><m:oMath><m:r><m:t>y=kx+b</m:t></m:r></m:oMath></m:oMathPara></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:t>(2-1)</w:t></w:r></w:p></w:tc>'
        '</w:tr></w:tbl>'
    )
    merged_tbl = (
        '<w:tbl>'
        '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>合并表头</w:t></w:r></w:p></w:tc></w:tr>'
        '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>左列</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>右列</w:t></w:r></w:p></w:tc></w:tr>'
        '</w:tbl>'
    )
    nested_tbl = (
        '<w:tbl><w:tr>'
        '<w:tc><w:p><w:r><w:t>外层</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>内嵌</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/></w:tc>'
        '</w:tr></w:tbl>'
    )
    partial_lock_tbl = (
        '<w:tbl>'
        '<w:tr><w:tc><w:p><w:r><w:t>项</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>值</w:t></w:r></w:p></w:tc></w:tr>'
        '<w:tr><w:tc><w:p><w:r><w:t>页码域</w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:t>可改说明</w:t></w:r></w:p></w:tc></w:tr>'
        '</w:tbl>'
    )
    doc_xml = (
        f'<?xml version="1.0" encoding="UTF-8"?>'
        f'<w:document xmlns:w="{W_NS}" xmlns:m="{M_NS}"><w:body>'
        f'<w:p><w:r>{_rpr("24")}<w:t>表 2-1 常用归一化方法对比</w:t></w:r></w:p>'
        f'{three_line_tbl}{eq_1x3_tbl}{merged_tbl}{nested_tbl}{partial_lock_tbl}'
        f'</w:body></w:document>'
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_path, "w") as zout:
        zout.writestr("[Content_Types].xml", CONTENT_TYPES_XML)
        zout.writestr("_rels/.rels", RELS_XML)
        zout.writestr("word/document.xml", doc_xml)


def _read_doc_root(docx_path: Path):
    with zipfile.ZipFile(docx_path, "r") as zin:
        return etree.fromstring(zin.read("word/document.xml"))


def _xml_str(el) -> str:
    return etree.tostring(el, encoding="unicode")


def _api_json(url: str, *, method: str = "GET", body=None, token: str = ""):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {}
    if token:
        headers["X-Sidecar-Token"] = token
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, {"ok": False, "error": raw}


def _find_node_bin() -> str:
    found = shutil.which("node")
    if found:
        return found
    for cand in (r"D:\Program Files\nodejs\node.exe", r"C:\Program Files\nodejs\node.exe"):
        if Path(cand).is_file():
            return cand
    return "node"


def start_server(data_dir: Path, initial_file: Path | None = None, token: str = ""):
    data_dir.mkdir(parents=True, exist_ok=True)
    cmd = [_find_node_bin(), str(REPO_ROOT / "core" / "server.mjs"), "--port", "0", "--data-dir", str(data_dir), "--python", sys.executable, "--no-registry"]
    if token:
        cmd.extend(["--token", token])
    if initial_file:
        cmd.extend(["--file", str(initial_file)])
    env = {k: v for k, v in os.environ.items() if not k.startswith("ANTIGRAVITY_SIDECAR_")}
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, text=True, encoding="utf-8")
    t0 = time.time()
    url = ""
    while time.time() - t0 < 15:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                raise RuntimeError(f"server exited early: {proc.stderr.read()}")
            time.sleep(0.05)
            continue
        m = re.search(r"listening on (http://127\.0\.0\.1:\d+)", line)
        if m:
            url = m.group(1)
            break
    if not url:
        proc.terminate()
        raise RuntimeError("Failed to parse server listening URL")
    return proc, url


def run_ooxml_and_api_tests(work_dir: Path, data_dir: Path) -> None:
    docx_path = work_dir / "three_line_math.docx"
    build_test_docx(docx_path)
    orig_bytes = docx_path.read_bytes()
    orig_root = _read_doc_root(docx_path)
    orig_tbls = orig_root.findall(f"{W}body/{W}tbl")
    orig_tbl0 = orig_tbls[0]
    orig_tbl0_pr = _xml_str(orig_tbl0.find(f"{W}tblPr"))
    orig_tbl0_grid = _xml_str(orig_tbl0.find(f"{W}tblGrid"))
    orig_r1_c1_tc = _xml_str(orig_tbl0.findall(f"{W}tr")[1].findall(f"{W}tc")[0])
    orig_r1_c2_tc = _xml_str(orig_tbl0.findall(f"{W}tr")[1].findall(f"{W}tc")[1])
    orig_r1_c2_om = _xml_str(orig_tbl0.findall(f"{W}tr")[1].findall(f"{W}tc")[1].find(f".//{M}oMath"))
    orig_r2_c2_tc = _xml_str(orig_tbl0.findall(f"{W}tr")[2].findall(f"{W}tc")[1])
    orig_merged_xml = _xml_str(orig_tbls[2])
    orig_nested_xml = _xml_str(orig_tbls[3])

    token = "docx_tbl_test_tok"
    proc, url = start_server(data_dir, token=token)
    try:
        st, r_open = _api_json(f"{url}/api/file?path={urllib.parse.quote(str(docx_path))}", token=token)
        assert st == 200 and r_open["ok"], r_open
        blks = r_open["docx"]["blocks"]
        tbl_main = blks[1]
        eq_1x3 = blks[2]
        tbl_merged = blks[3]
        tbl_nested = blks[4]
        tbl_partial = blks[5]

        # Verify block classification
        assert tbl_main["type"] == "table" and tbl_main["editable"] is True and tbl_main["hardLocked"] is False, tbl_main
        assert tbl_main["rows"][1][1] == "⟦公式1⟧" and tbl_main["rows"][2][1] == "⟦公式1⟧", tbl_main["rows"]
        assert len(tbl_main["cellInlineMaths"][1][1]) == 1 and "\\frac" in tbl_main["cellInlineMaths"][1][1][0]["latex"]
        assert eq_1x3["type"] == "math" and eq_1x3["mathEditable"] is True and eq_1x3["editable"] is False, eq_1x3
        assert tbl_merged["type"] == "table" and tbl_merged["editable"] is False and tbl_merged["hardLocked"] is True, tbl_merged
        assert tbl_nested["type"] == "table" and tbl_nested["editable"] is False and tbl_nested["hardLocked"] is True, tbl_nested
        assert tbl_partial["type"] == "table" and tbl_partial["editable"] is True and bool(tbl_partial["cellLocks"][1][0]), tbl_partial

        # (a) Edit column 3 text -> verify untouched col 1 & col 2 (<m:oMath> & <m:oMathPara>) + borders + w:sz="21" + bookmark
        rows_a = [list(r) for r in tbl_main["rows"]]
        rows_a[1][2] = "以满空场标定差为基准线性映射至 [0,1] 区间"
        st, r_a = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_open["contentHash"], "op": "update",
            "bodyIndex": tbl_main["bodyIndex"], "rows": rows_a, "presetId": "cn-thesis-20pt", "enforceSpec": True,
        })
        assert st == 200 and r_a["ok"], r_a
        root_a = _read_doc_root(docx_path)
        t0_a = root_a.findall(f"{W}body/{W}tbl")[0]
        assert _xml_str(t0_a.find(f"{W}tblPr")) == orig_tbl0_pr, "tblPr three-line borders mutated!"
        assert _xml_str(t0_a.find(f"{W}tblGrid")) == orig_tbl0_grid, "tblGrid widths mutated!"
        assert _xml_str(t0_a.findall(f"{W}tr")[1].findall(f"{W}tc")[0]) == orig_r1_c1_tc, "Untouched col 1 mutated!"
        assert _xml_str(t0_a.findall(f"{W}tr")[1].findall(f"{W}tc")[1]) == orig_r1_c2_tc, "Untouched col 2 <m:oMath> mutated!"
        assert _xml_str(t0_a.findall(f"{W}tr")[2].findall(f"{W}tc")[1]) == orig_r2_c2_tc, "Untouched row 2 col 2 <m:oMathPara> mutated!"
        c3_a = t0_a.findall(f"{W}tr")[1].findall(f"{W}tc")[2]
        c3_xml = _xml_str(c3_a)
        assert "线性映射至 [0,1] 区间" in c3_xml and 'w:val="21"' in c3_xml and "bk_tbl_c3" in c3_xml, c3_xml
        assert list(c3_a)[0].tag == f"{W}tcPr" and list(c3_a.find(f"{W}p"))[0].tag == f"{W}pPr"

        # 409 conflict guard on stale hash
        st_409, r_409 = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_open["contentHash"], "op": "update",
            "bodyIndex": tbl_main["bodyIndex"], "rows": rows_a,
        })
        assert st_409 == 409 and r_409.get("conflict") is True, (st_409, r_409)

        # (b) Edit cell with ⟦公式1⟧ + add $x^2$ -> compiles $x^2$ to <m:oMath> while keeping ⟦公式1⟧ byte-identical!
        rows_b = [list(r) for r in r_a["docx"]["blocks"][1]["rows"]]
        rows_b[1][1] = "⟦公式1⟧ + $x^2$"
        st, r_b = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_a["contentHash"], "op": "update",
            "bodyIndex": tbl_main["bodyIndex"], "rows": rows_b, "compileLatexMath": True,
        })
        assert st == 200 and r_b["ok"], r_b
        root_b = _read_doc_root(docx_path)
        c2_b = root_b.findall(f"{W}body/{W}tbl")[0].findall(f"{W}tr")[1].findall(f"{W}tc")[1]
        oms_b = c2_b.findall(f"{W}p/{M}oMath")
        assert len(oms_b) == 2, f"Expected 2 <m:oMath> nodes in edited formula cell, got {len(oms_b)}: {_xml_str(c2_b)}"
        assert _xml_str(oms_b[0]) == orig_r1_c2_om, "Original ⟦公式1⟧ <m:oMath> was not preserved byte-for-byte!"
        assert "sSup" in _xml_str(oms_b[1]) and "x" in _xml_str(oms_b[1]) and "2" in _xml_str(oms_b[1]), _xml_str(oms_b[1])
        assert 'w:val="21"' in _xml_str(c2_b.find(f"{W}p/{W}r/{W}rPr")), "Added run in formula cell failed to inherit w:sz=21!"

        # (b2) Replace row 1 col 2 formula via ⟦粘贴公式1⟧ + extraOmmls without touching row 2/3 ⟦公式1⟧, then delete formula cleanly
        st_l2o, r_l2o = _api_json(f"{url}/api/docx/latex-to-omml", method="POST", token=token, body={"latex": r"\alpha + \beta", "display": False})
        assert st_l2o == 200 and r_l2o["ok"] and r_l2o.get("ommlXml"), r_l2o
        orig_r3_c2_tc = _xml_str(_read_doc_root(docx_path).findall(f"{W}body/{W}tbl")[0].findall(f"{W}tr")[3].findall(f"{W}tc")[1])
        rows_b2 = [list(r) for r in r_b["docx"]["blocks"][1]["rows"]]
        rows_b2[1][1] = "⟦粘贴公式1⟧"
        st, r_b2 = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_b["contentHash"], "op": "update",
            "bodyIndex": tbl_main["bodyIndex"], "rows": rows_b2,
            "extraOmmls": {"⟦粘贴公式1⟧": r_l2o["ommlXml"]},
        })
        assert st == 200 and r_b2["ok"], r_b2
        t0_b2 = _read_doc_root(docx_path).findall(f"{W}body/{W}tbl")[0]
        assert len(t0_b2.findall(f"{W}tr")[1].findall(f"{W}tc")[1].findall(f"{W}p/{M}oMath")) == 1
        assert _xml_str(t0_b2.findall(f"{W}tr")[2].findall(f"{W}tc")[1]) == orig_r2_c2_tc, "Row 2 col 2 mutated!"
        assert _xml_str(t0_b2.findall(f"{W}tr")[3].findall(f"{W}tc")[1]) == orig_r3_c2_tc, "Row 3 col 2 mutated!"
        rows_b3 = [list(r) for r in r_b2["docx"]["blocks"][1]["rows"]]
        rows_b3[1][1] = "无公式说明"
        st, r_b = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_b2["contentHash"], "op": "update",
            "bodyIndex": tbl_main["bodyIndex"], "rows": rows_b3,
        })
        assert st == 200 and r_b["ok"], r_b
        t0_b3 = _read_doc_root(docx_path).findall(f"{W}body/{W}tbl")[0]
        assert len(t0_b3.findall(f"{W}tr")[1].findall(f"{W}tc")[1].findall(f"{W}p/{M}oMath")) == 0
        assert _xml_str(t0_b3.findall(f"{W}tr")[3].findall(f"{W}tc")[1]) == orig_r3_c2_tc, "Deleting formula touched sibling row!"

        # (c) Merged cells, nested table, 1x3 display eq table, and locked field cell must be guarded
        for bad_blk in (tbl_merged, tbl_nested, eq_1x3):
            st_bad, _ = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
                "path": str(docx_path), "baseHash": r_b["contentHash"], "op": "update",
                "bodyIndex": bad_blk["bodyIndex"], "text": "| A | B |\n|---|---|\n| 1 | 2 |",
            })
            assert st_bad == 400, f"Expected 400 for protected table {bad_blk['bodyIndex']}, got {st_bad}"
        root_c = _read_doc_root(docx_path)
        assert _xml_str(root_c.findall(f"{W}body/{W}tbl")[2]) == orig_merged_xml
        assert _xml_str(root_c.findall(f"{W}body/{W}tbl")[3]) == orig_nested_xml

        # Partially locked table: reject modifying locked field cell, allow modifying unlocked sibling cell
        p_rows_bad = [list(r) for r in tbl_partial["rows"]]
        p_rows_bad[1][0] = "尝试改域格"
        st_pl_bad, _ = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_b["contentHash"], "op": "update",
            "bodyIndex": tbl_partial["bodyIndex"], "rows": p_rows_bad,
        })
        assert st_pl_bad == 400, f"Locked cell modification must return 400, got {st_pl_bad}"
        p_rows_ok = [list(r) for r in tbl_partial["rows"]]
        p_rows_ok[1][1] = "已无损更新右侧说明"
        st_pl_ok, r_pl = _api_json(f"{url}/api/docx/patch", method="POST", token=token, body={
            "path": str(docx_path), "baseHash": r_b["contentHash"], "op": "update",
            "bodyIndex": tbl_partial["bodyIndex"], "rows": p_rows_ok,
        })
        assert st_pl_ok == 200 and r_pl["ok"], r_pl
        assert "fldSimple" in _xml_str(_read_doc_root(docx_path).findall(f"{W}body/{W}tbl")[4])

        # Verify pre-edit history binary restore restores exact original .docx bytes
        st_h, r_h = _api_json(f"{url}/api/history?path={urllib.parse.quote(str(docx_path))}", token=token)
        assert st_h == 200 and r_h["count"] >= 2, r_h
        base_id = next(e["id"] for e in r_h["entries"] if e["source"] == "baseline")
        st_rst, r_rst = _api_json(f"{url}/api/history/restore", method="POST", token=token, body={"path": str(docx_path), "id": base_id})
        assert st_rst == 200 and r_rst["ok"], r_rst
        assert docx_path.read_bytes() == orig_bytes, "History binary restore did not match original .docx bytes!"
        print("PASS [A+B+C] OOXML byte-lossless roundtrip, ⟦公式1⟧+$x^2$, merged/nested/field guards, 409 conflict & history restore")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def _find_edge_bin() -> Path:
    env_bin = os.environ.get("E2E_BROWSER_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return Path(env_bin)
    for cand in (
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ):
        if Path(cand).is_file():
            return Path(cand)
    raise RuntimeError("No Chromium/Edge binary found")


def run_edge_e2e_test(work_dir: Path, data_dir: Path, shot_dir: Path) -> None:
    import websocket

    docx_path = work_dir / "three_line_e2e.docx"
    build_test_docx(docx_path)
    orig_root = _read_doc_root(docx_path)
    orig_t0 = orig_root.findall(f"{W}body/{W}tbl")[0]
    orig_r2_c2_tc = _xml_str(orig_t0.findall(f"{W}tr")[2].findall(f"{W}tc")[1])
    orig_r3_c2_tc = _xml_str(orig_t0.findall(f"{W}tr")[3].findall(f"{W}tc")[1])
    orig_tbl_pr = _xml_str(orig_t0.find(f"{W}tblPr"))

    md_path = work_dir / "three_line_md_e2e.md"
    md_path.write_text(
        "# 数值方法对照\n\n"
        "表 3-1 常见正则化策略对比\n\n"
        "| 策略名称 | 目标函数表达式 | 核心特点与适用场景 |\n"
        "| :---: | :---: | :--- |\n"
        "| 岭回归 | $\\frac{1}{2}\\|Ax-b\\|_2^2 + \\lambda\\|x\\|_2^2$ | 解析求解平滑稳定，抑制高频噪声放大 |\n"
        "| 稀疏约束 | $\\|Ax-b\\|_2^2 + \\mu|x|_1$ | 保持 **边界锐利**，适用于稀疏目标恢复 |\n",
        encoding="utf-8",
    )

    srv_proc, url = start_server(data_dir, initial_file=docx_path)
    cdp_port = 49239
    prof_dir = work_dir / "edge_prof"
    edge_proc = subprocess.Popen(
        [
            str(_find_edge_bin()), "--headless=new", "--disable-gpu",
            f"--remote-debugging-port={cdp_port}", f"--user-data-dir={prof_dir}",
            "--window-size=960,1040", url,
        ],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    ws = None
    try:
        ws_url = ""
        for _ in range(50):
            time.sleep(0.25)
            try:
                tabs = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=2).read())
                for t in tabs:
                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                        ws_url = t["webSocketDebuggerUrl"]
                        break
                if ws_url:
                    break
            except Exception:
                pass
        assert ws_url, "Edge CDP failed to open page"
        ws = websocket.create_connection(ws_url, timeout=20)
        seq = [0]
        errors: list[str] = []
        bad_http: list[tuple[int, str]] = []

        def cdp_send(method: str, params=None):
            seq[0] += 1
            cid = seq[0]
            ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
            while True:
                msg = json.loads(ws.recv())
                if msg.get("id") == cid:
                    if "error" in msg:
                        raise RuntimeError(f"CDP error {method}: {msg['error']}")
                    return msg.get("result", {})
                m = msg.get("method")
                p = msg.get("params", {})
                if m == "Runtime.exceptionThrown":
                    errors.append(str(p.get("exceptionDetails", {}).get("text", p)))
                elif m == "Network.responseReceived":
                    st_code = int(p.get("response", {}).get("status", 200))
                    if st_code >= 400:
                        bad_http.append((st_code, p.get("response", {}).get("url", "")))

        def cdp_eval(expr: str):
            r = cdp_send("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
            if "exceptionDetails" in r:
                raise RuntimeError(f"JS exception: {r['exceptionDetails']}")
            return r.get("result", {}).get("value")

        def wait_for(expr: str, timeout_s: float = 14.0):
            t0 = time.time()
            while time.time() - t0 < timeout_s:
                if cdp_eval(expr):
                    return
                time.sleep(0.15)
            raise AssertionError(f"Timeout waiting for: {expr} | errors={errors} | bad_http={bad_http}")

        cdp_send("Page.enable")
        cdp_send("Runtime.enable")
        cdp_send("Network.enable")
        wait_for("document.querySelectorAll('.paper-block.paper-type-table').length >= 1")
        # Dismiss onboarding modal if visible
        cdp_eval("(() => { const b = document.getElementById('btnOnbSkip'); if (b && !document.getElementById('onboardingModal').classList.contains('hidden')) b.click(); })()")
        wait_for("document.querySelector('.paper-block.paper-type-table').classList.contains('paper-editable')")
        assert cdp_eval("document.querySelectorAll('.paper-block.paper-type-table math').length >= 3"), "Table math did not render"

        # 1. Double-click row 1 col 3 cell of the first three-line .docx table
        cdp_eval("""(() => {
          const td = document.querySelector('.paper-block.paper-type-table td[data-tbl-row="1"][data-tbl-col="2"]');
          td.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        })()""")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-table')) && !document.querySelector('.be-tbl-btns')")
        wait_for("document.querySelector('.block-live-preview').classList.contains('hidden')")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-cell[data-row=\"1\"][data-col=\"2\"].is-cell-active .be-wysiwyg-surface'))")
        assert cdp_eval("document.querySelectorAll('input.be-tbl-cell').length === 0"), "Old <input> grid must not be rendered!"
        assert cdp_eval("document.querySelectorAll('.be-tbl-wys-table math').length >= 3"), "Rendered formulas missing in table!"
        assert cdp_eval("!document.querySelector('.be-tbl-wys-table').textContent.includes('⟦公式')"), "Raw placeholder leaked in WYSIWYG table!"

        # Edit text in active cell (1, 2) via WYSIWYG surface and verify natural wrapping
        cdp_eval("""(() => {
          const surf = document.querySelector('.be-tbl-wys-cell[data-row="1"][data-col="2"] .be-wysiwyg-surface');
          surf.textContent = '以满空场标定差为基准进行线性映射，支持多行自动换行且无损保留格式';
          surf.dispatchEvent(new Event('input', { bubbles: true }));
        })()""")
        time.sleep(0.25)
        shot_dir.mkdir(parents=True, exist_ok=True)
        (shot_dir / "docx_table_wysiwyg_edit.png").write_bytes(base64.b64decode(cdp_send("Page.captureScreenshot", {"format": "png"})["data"]))

        # 2. 1-click directly on rendered formula inside inactive cell (1, 1) -> activates cell & opens unclipped Word formula popover!
        cdp_eval("""(() => {
          const m = document.querySelector('.be-tbl-wys-cell[data-row="1"][data-col="1"] .paper-math-inline');
          m.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        })()""")
        wait_for("Boolean(document.querySelector('.be-tbl-math-pop-host .wys-math-pop:not(.hidden)'))")
        pop_geom = cdp_eval("""(() => {
          const pop = document.querySelector('.be-tbl-math-pop-host .wys-math-pop').getBoundingClientRect();
          const scr = document.querySelector('.be-tbl-scroll').getBoundingClientRect();
          return { w: pop.width, h: pop.height, top: pop.top, left: pop.left, right: pop.right, scrW: scr.width };
        })()""")
        assert pop_geom["w"] >= pop_geom["scrW"] * 0.90 and pop_geom["h"] >= 110, f"Popover cramped/clipped: {pop_geom}"
        time.sleep(0.25)
        (shot_dir / "docx_table_formula_popover.png").write_bytes(base64.b64decode(cdp_send("Page.captureScreenshot", {"format": "png"})["data"]))

        # Edit formula inside popover & press Update -> compiles to native Word OMML via ⟦粘贴公式1⟧
        cdp_eval("""(() => {
          const inp = document.querySelector('.wys-math-pop .wys-mp-input');
          inp.value = '\\\\frac{C_m - C_0}{C_f - C_0}';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.wys-math-pop .be-primary').click();
        })()""")
        wait_for("document.querySelector('.be-tbl-math-pop-host').classList.contains('is-empty')")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-cell[data-row=\"1\"][data-col=\"1\"] .wys-docx-math-chip[data-wys-token=\"⟦粘贴公式1⟧\"]'))")

        # 3. Click cell (3, 2) and click ∑ toolbar button to insert a new Word native formula
        cdp_eval("document.querySelector('.be-tbl-wys-cell[data-row=\"3\"][data-col=\"2\"]').click()")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-cell[data-row=\"3\"][data-col=\"2\"].is-cell-active .be-wysiwyg-surface'))")
        cdp_eval("document.querySelector('.block-editor-bar .be-fmt-btn[data-fmt=\"math\"]').click()")
        wait_for("Boolean(document.querySelector('.be-tbl-math-pop-host .wys-math-pop:not(.hidden)'))")
        cdp_eval("""(() => {
          const inp = document.querySelector('.wys-math-pop .wys-mp-input');
          inp.value = '\\\\alpha^2';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.wys-math-pop .be-primary').click();
        })()""")
        wait_for("document.querySelector('.be-tbl-math-pop-host').classList.contains('is-empty')")

        # Save via Done button and verify DOM + disk XML
        cdp_eval("document.querySelector('.block-editor-bar [data-act=\"done\"]').click()")
        wait_for("!document.querySelector('.block-editor-box') && document.querySelector('.paper-table').textContent.includes('无损保留格式')")
        time.sleep(0.3)

        final_root = _read_doc_root(docx_path)
        t0_f = final_root.findall(f"{W}body/{W}tbl")[0]
        assert _xml_str(t0_f.find(f"{W}tblPr")) == orig_tbl_pr, "tblPr mutated in E2E save"
        assert _xml_str(t0_f.findall(f"{W}tr")[2].findall(f"{W}tc")[1]) == orig_r2_c2_tc, "Row 2 col 2 untouched <m:oMathPara> mutated!"
        assert _xml_str(t0_f.findall(f"{W}tr")[3].findall(f"{W}tc")[1]) == orig_r3_c2_tc, "Row 3 col 2 untouched <m:oMath> mutated!"
        c3_f = _xml_str(t0_f.findall(f"{W}tr")[1].findall(f"{W}tc")[2])
        assert "无损保留格式" in c3_f and 'w:val="21"' in c3_f and "bk_tbl_c3" in c3_f, c3_f
        r1_c2_oms = t0_f.findall(f"{W}tr")[1].findall(f"{W}tc")[1].findall(f"{W}p/{M}oMath")
        assert len(r1_c2_oms) == 1 and "C" in _xml_str(r1_c2_oms[0]) and "f" in _xml_str(r1_c2_oms[0]), _xml_str(r1_c2_oms[0])
        r3_c3_oms = t0_f.findall(f"{W}tr")[3].findall(f"{W}tc")[2].findall(f"{W}p/{M}oMath")
        assert len(r3_c3_oms) == 1 and "sSup" in _xml_str(r3_c3_oms[0]), _xml_str(r3_c3_oms[0])
        # 4. Open .md three-line table -> WYSIWYG in-place edit + formula popover + +加行 + pipe preservation
        cdp_eval(f"""(() => {{
          const bar = document.getElementById('pathInputBar');
          if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
          document.getElementById('filePathInput').value = {json.dumps(str(md_path))};
          document.getElementById('btnOpenPath').click();
        }})()""")
        wait_for("document.getElementById('fileNameLabel').textContent === 'three_line_md_e2e.md' && document.querySelectorAll('.paper-block.paper-type-table math').length >= 2")
        cdp_eval("""(() => {
          const td = document.querySelector('.paper-block.paper-type-table td[data-tbl-row="1"][data-tbl-col="2"]');
          td.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        })()""")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-table')) && Boolean(document.querySelector('.be-tbl-btns'))")
        wait_for("document.querySelector('.block-live-preview').classList.contains('hidden')")
        assert cdp_eval("document.querySelectorAll('.be-tbl-wys-table math').length >= 2"), ".md table math did not render in WYSIWYG"
        assert cdp_eval("!document.querySelector('.be-tbl-wys-table').textContent.includes('$')"), "Raw $ leaked in .md WYSIWYG table!"

        # Click rendered formula in row 2 col 2 ($||Ax-b||_2^2 + \mu|x|_1$) -> edit via Word formula popover
        cdp_eval("""(() => {
          const m = document.querySelector('.be-tbl-wys-cell[data-row="2"][data-col="1"] .paper-math-inline');
          m.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        })()""")
        wait_for("Boolean(document.querySelector('.be-tbl-math-pop-host .wys-math-pop:not(.hidden)'))")
        cdp_eval("""(() => {
          const inp = document.querySelector('.wys-math-pop .wys-mp-input');
          inp.value = '\\\\|Ax-b\\\\|_2^2 + \\\\mu|x|_1 + \\\\gamma';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.wys-math-pop .be-primary').click();
        })()""")
        wait_for("document.querySelector('.be-tbl-math-pop-host').classList.contains('is-empty')")

        # Click + 加行 -> type row name + click Tab + click ∑ to add formula
        cdp_eval("Array.from(document.querySelectorAll('.be-tbl-btns .be-btn')).find(b => b.textContent.includes('加行')).click()")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-cell[data-row=\"3\"][data-col=\"0\"].is-cell-active .be-wysiwyg-surface'))")
        cdp_eval("""(() => {
          const s0 = document.querySelector('.be-tbl-wys-cell[data-row="3"][data-col="0"] .be-wysiwyg-surface');
          s0.textContent = '混合正则';
          s0.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.be-tbl-wys-cell[data-row="3"][data-col="2"]').click();
        })()""")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-cell[data-row=\"3\"][data-col=\"2\"].is-cell-active .be-wysiwyg-surface'))")
        cdp_eval("""(() => {
          const s2 = document.querySelector('.be-tbl-wys-cell[data-row="3"][data-col="2"] .be-wysiwyg-surface');
          s2.textContent = '兼顾平滑稳定与边缘保持，适合复杂介质场景';
          s2.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.be-tbl-wys-cell[data-row="3"][data-col="1"]').click();
        })()""")
        wait_for("Boolean(document.querySelector('.be-tbl-wys-cell[data-row=\"3\"][data-col=\"1\"].is-cell-active .be-wysiwyg-surface'))")
        cdp_eval("document.querySelector('.block-editor-bar .be-fmt-btn[data-fmt=\"math\"]').click()")
        wait_for("Boolean(document.querySelector('.be-tbl-math-pop-host .wys-math-pop:not(.hidden)'))")
        cdp_eval("""(() => {
          const inp = document.querySelector('.wys-math-pop .wys-mp-input');
          inp.value = '\\\\lambda_1|x|_1 + \\\\lambda_2\\\\|x\\\\|_2^2';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.wys-math-pop .be-primary').click();
        })()""")
        wait_for("document.querySelector('.be-tbl-math-pop-host').classList.contains('is-empty')")
        time.sleep(0.25)
        (shot_dir / "md_table_wysiwyg_edit.png").write_bytes(base64.b64decode(cdp_send("Page.captureScreenshot", {"format": "png"})["data"]))

        # Verify 管道源码 toggle reveals live preview, then save and inspect disk Markdown
        cdp_eval("document.querySelector('[data-act=\"toggle-tbl-mode\"]').click()")
        wait_for("!document.querySelector('.block-editor-ta').classList.contains('hidden') && !document.querySelector('.block-live-preview').classList.contains('hidden')")
        cdp_eval("document.querySelector('[data-act=\"toggle-tbl-mode\"]').click()")
        wait_for("document.querySelector('.block-live-preview').classList.contains('hidden')")
        cdp_eval("document.querySelector('.block-editor-bar [data-act=\"save\"]').click()")
        wait_for("!document.querySelector('.block-editor-box') && document.getElementById('dirtyDot').classList.contains('hidden')")
        disk_md = md_path.read_text(encoding="utf-8")
        assert "混合正则" in disk_md and "$\\|Ax-b\\|_2^2 + \\mu|x|_1 + \\gamma$" in disk_md and "$\\lambda_1|x|_1 + \\lambda_2\\|x\\|_2^2$" in disk_md, disk_md
        assert not errors, f"JS runtime errors: {errors}"
        assert not bad_http, f"Bad HTTP responses: {bad_http}"
        print(f"PASS [D+E] Headless Edge CDP E2E .docx + .md WYSIWYG three-line tables + popovers -> {shot_dir}")
    finally:
        if ws is not None:
            try:
                ws.close()
            except Exception:
                pass
        edge_proc.terminate()
        srv_proc.terminate()
        for p in (edge_proc, srv_proc):
            try:
                p.wait(timeout=5)
            except Exception:
                p.kill()


def main() -> None:
    shot_dir_env = os.environ.get("DOCX_TBL_SHOT_DIR", "").strip()
    shot_dir = Path(shot_dir_env) if shot_dir_env else (REPO_ROOT / "tests" / "artifacts")
    with tempfile.TemporaryDirectory(prefix="pp_docx_tbl_") as td:
        root = Path(td)
        run_ooxml_and_api_tests(root / "work_api", root / "data_api")
        run_edge_e2e_test(root / "work_e2e", root / "data_e2e", shot_dir)
    print("ALL_DOCX_TABLE_TESTS_PASSED")


if __name__ == "__main__":
    main()
