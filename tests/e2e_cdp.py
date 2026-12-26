# -*- coding: utf-8 -*-
"""Full headless Edge CDP + stdio MCP E2E verification for standalone md-word-preview."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import websocket

REPO_ROOT = Path(__file__).resolve().parent.parent
SAMPLE_MD = Path(os.environ.get("E2E_SAMPLE_MD") or (REPO_ROOT / "tests" / "fixtures" / "sample_thesis.md"))
SHOT_DIR = Path(os.environ.get("E2E_SHOT_DIR") or (REPO_ROOT / "tests" / "artifacts"))
CDP_PORT = 49231


def find_browser_bin() -> Path:
    env_bin = os.environ.get("E2E_BROWSER_BIN", "").strip()
    if env_bin and Path(env_bin).is_file():
        return Path(env_bin)
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]
    for c in candidates:
        if Path(c).is_file():
            return Path(c)
    for name in ("microsoft-edge", "google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return Path(found)
    raise RuntimeError("No Chromium/Edge browser found; set E2E_BROWSER_BIN")


EDGE_BIN = find_browser_bin()
PNG_1X1 = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c6360000000020001e221bc330000000049454e44ae426082"
)


class CDP:
    def __init__(self, ws_url: str):
        self.ws = websocket.create_connection(ws_url, timeout=20)
        self.seq = 0
        self.errors: list[str] = []
        self.bad_http: list[tuple[int, str]] = []

    def send(self, method: str, params: dict | None = None):
        self.seq += 1
        cid = self.seq
        self.ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == cid:
                if "error" in msg:
                    raise RuntimeError(f"CDP error {method}: {msg['error']}")
                return msg.get("result", {})
            m = msg.get("method")
            p = msg.get("params", {})
            if m == "Runtime.exceptionThrown":
                self.errors.append(str(p.get("exceptionDetails", {}).get("text", p)))
            elif m == "Network.responseReceived":
                resp = p.get("response", {})
                if int(resp.get("status", 200)) >= 400:
                    self.bad_http.append((int(resp["status"]), resp.get("url", "")))

    def eval(self, expr: str):
        r = self.send("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
        if "exceptionDetails" in r:
            raise RuntimeError(f"JS exception: {r['exceptionDetails']}")
        return r.get("result", {}).get("value")

    def shot(self, out_png: Path):
        data = self.send("Page.captureScreenshot", {"format": "png"})["data"]
        out_png.write_bytes(base64.b64decode(data))

    def close(self):
        self.ws.close()


class MCPClient:
    def __init__(self, data_dir: Path):
        env = os.environ.copy()
        env["MD_WORD_PREVIEW_DATA_DIR"] = str(data_dir)
        self.proc = subprocess.Popen(
            ["node", str(REPO_ROOT / "mcp" / "server.mjs")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, text=True, encoding="utf-8",
        )
        self.seq = 0

    def call(self, method: str, params: dict | None = None):
        self.seq += 1
        req = {"jsonrpc": "2.0", "id": self.seq, "method": method, "params": params or {}}
        self.proc.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f"MCP closed unexpectedly: {self.proc.stderr.read()}")
        return json.loads(line)

    def close(self):
        self.proc.terminate()
        self.proc.wait(timeout=5)

def start_core_server(data_dir: Path, initial_file: Path | None = None):
    cmd = ["node", str(REPO_ROOT / "core" / "server.mjs"), "--port", "0", "--data-dir", str(data_dir)]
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
                raise RuntimeError(f"core exited early: {proc.stderr.read()}")
            time.sleep(0.05)
            continue
        m = re.search(r"listening on (http://127\.0\.0\.1:\d+)", line)
        if m:
            url = m.group(1)
            break
    if not url:
        proc.terminate()
        raise RuntimeError("Failed to parse core listening URL")
    return proc, url


def start_edge_cdp(url: str, prof_dir: Path):
    shutil.rmtree(prof_dir, ignore_errors=True)
    proc = subprocess.Popen([
        str(EDGE_BIN), "--headless=new", "--disable-gpu", f"--remote-debugging-port={CDP_PORT}",
        f"--user-data-dir={prof_dir}", "--window-size=920,960", url,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        time.sleep(0.25)
        try:
            tabs = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{CDP_PORT}/json/list", timeout=2).read())
            for t in tabs:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    return proc, t["webSocketDebuggerUrl"]
        except Exception:
            pass
    proc.terminate()
    raise RuntimeError("Edge CDP failed to start")


def wait_for(cdp: CDP, js_cond: str, timeout_s: float = 12.0):
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        if cdp.eval(js_cond):
            return
        time.sleep(0.15)
    diag = cdp.eval("({file: (document.getElementById('fileNameLabel')||{}).textContent, toast: (document.getElementById('toast')||{}).textContent, autoRef: (document.getElementById('chkAutoRefresh')||{}).checked})")
    raise AssertionError(f"Timeout waiting for: {js_cond} | diag={diag} | errors={cdp.errors} | bad_http={cdp.bad_http}")


def audit_sample_math(cdp: CDP):
    wait_for(cdp, "document.querySelectorAll('.paper-block.paper-type-math').length >= 6")
    time.sleep(0.6)
    audit = cdp.eval("""(() => {
      const mBlocks = Array.from(document.querySelectorAll('.paper-block.paper-type-math'));
      let mmlCount = 0, katexFallback = 0, errFallback = 0, tagCollisions = [];
      mBlocks.forEach((b, i) => {
        const m = b.querySelector('math');
        const k = b.querySelector('.katex');
        const f = b.querySelector('.math-fallback');
        if (m) mmlCount++;
        else if (k) katexFallback++;
        else if (f) errFallback++;
        const tag = b.querySelector('.paper-math-tag');
        if (m && tag) {
          const mr = m.getBoundingClientRect(), tr = tag.getBoundingClientRect();
          if (mr.right > tr.left + 2) tagCollisions.push({ idx: i, tag: tag.textContent, overflow: Math.round(mr.right - tr.left) });
        }
      });
      const inlineAll = document.querySelectorAll('.paper-math-inline');
      const inlineMml = document.querySelectorAll('.paper-math-inline math').length;
      const inlineErr = document.querySelectorAll('.tml-error, .katex-error, .math-fallback').length;
      const sampleMath = document.querySelector('.paper-type-math math');
      const fontFam = sampleMath ? getComputedStyle(sampleMath).fontFamily : '';
      const badge = (document.getElementById('paperPageBadge') || {}).textContent || '';
      return { totalDisplay: mBlocks.length, mmlCount, katexFallback, errFallback,
               inlineTotal: inlineAll.length, inlineMml, inlineErr, fontFam, tagCollisions, badge };
    })()""")
    print("MATH_AUDIT:", json.dumps(audit, ensure_ascii=False))
    assert audit["totalDisplay"] >= 6 and audit["mmlCount"] == audit["totalDisplay"], audit
    assert audit["inlineTotal"] >= 20 and audit["inlineMml"] == audit["inlineTotal"], audit
    assert audit["katexFallback"] == 0 and audit["errFallback"] == 0 and audit["inlineErr"] == 0, audit
    assert "Cambria Math" in audit["fontFam"] and len(audit["tagCollisions"]) == 0, audit

    # Verify first-run onboarding tutorial auto-opens, steps 0->4 (5 steps), persists, and reopens via ? 教程 button
    wait_for(cdp, "Boolean(document.getElementById('onboardingModal')) && !document.getElementById('onboardingModal').classList.contains('hidden')")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "10_onboarding_tutorial.png")
    for step_i in range(4):
        cdp.eval("document.getElementById('btnOnbNext').click()")
        time.sleep(0.1)
        if step_i == 1:
            assert cdp.eval("document.getElementById('onbStepCount').textContent === '3 / 5'")
            cdp.shot(SHOT_DIR / "10b_onboarding_drag_lightbox.png")
    assert cdp.eval("document.getElementById('onbStepCount').textContent === '5 / 5' && document.getElementById('btnOnbNext').textContent.includes('开始使用')")
    cdp.eval("document.getElementById('btnOnbNext').click()")
    wait_for(cdp, "document.getElementById('onboardingModal').classList.contains('hidden') && localStorage.getItem('pp_onboarded_v1') === '1'")
    cdp.eval("document.getElementById('btnTutorial').click()")
    wait_for(cdp, "!document.getElementById('onboardingModal').classList.contains('hidden')")
    cdp.eval("document.getElementById('btnOnbSkip').click()")
    wait_for(cdp, "document.getElementById('onboardingModal').classList.contains('hidden')")

    # Verify Stage C dual outline navigation: left Notion hierarchical ticks + top breadcrumb dropdown + search
    wait_for(cdp, "Boolean(document.getElementById('outlineRail')) && !document.getElementById('outlineRail').classList.contains('hidden') && document.querySelectorAll('#outlineRail .ol-tick').length >= 3")
    wait_for(cdp, "Boolean(document.getElementById('outlineCrumbBar')) && !document.getElementById('outlineCrumbBar').classList.contains('hidden') && document.getElementById('outlineCrumbText').textContent.trim().length > 0")
    cdp.eval("document.querySelector('#outlineRail .ol-ticks').click()")
    wait_for(cdp, "document.getElementById('outlineRail').classList.contains('is-open')")
    time.sleep(0.3)
    cdp.shot(SHOT_DIR / "11_outline_nav.png")
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "!document.getElementById('outlineRail').classList.contains('is-open')")
    cdp.eval("document.getElementById('outlineCrumbBtn').click()")
    wait_for(cdp, "!document.getElementById('outlineCrumbMenu').classList.contains('hidden') && document.querySelectorAll('#outlineCrumbList .ol-row').length >= 3")
    cdp.eval("(() => { const rows = document.querySelectorAll('#outlineCrumbList .ol-row'); rows[rows.length - 1].click(); })()")
    wait_for(cdp, "document.getElementById('outlineCrumbMenu').classList.contains('hidden')")
    print("OUTLINE_NAV_E2E_PASSED")

    cdp.eval("""(() => {
      const b = document.querySelector('.paper-block.paper-type-math');
      if (b) b.scrollIntoView({ behavior: 'instant', block: 'start' });
    })()""")
    time.sleep(0.3)
    cdp.shot(SHOT_DIR / "01_sample_math.png")

    # Single click MUST NOT open editor (protects text selection); dblclick opens editor!
    cdp.eval("document.querySelector('.paper-block.paper-type-math').click()")
    time.sleep(0.15)
    assert cdp.eval("document.querySelectorAll('.block-editor-ta').length === 0"), "Single click must NOT open editor!"
    cdp.eval("document.querySelector('.paper-block.paper-type-math').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "document.querySelectorAll('.block-live-preview math').length >= 1")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "02_live_math_editor.png")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"cancel\"]').click()")
    time.sleep(0.25)

def verify_tags_mcp_and_editing(cdp: CDP, data_dir: Path, work_dir: Path, base_url: str):
    fig_img = work_dir / "fig_sample.png"
    fig_img.write_bytes(PNG_1X1 + b"\x00\x00\x00\x00")

    scratch_md = work_dir / "scratch_ch.md"
    scratch_md.write_text(
        "# 独立沙盒测试章\n\n第一段含公式 $y = \\mathbf{w}^\\top \\mathbf{x} + b$ 验证。\n\n"
        "![图1-2 沙盒测试图](fig_sample.png)\n\n第二段用于测试两步删除。\n",
        encoding="utf-8",
    )
    second_md = work_dir / "second_chapter.md"
    second_md.write_text("# MCP 实时切换目标章\n\n由 MCP open_in_preview 实时推入。\n", encoding="utf-8")
    s_sha0 = hashlib.sha256(scratch_md.read_bytes()).hexdigest()

    cdp.eval(f"""(() => {{
      document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(scratch_md))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'scratch_ch.md' && document.querySelectorAll('.fig-add-btn').length === 1")

    # 1. UI figure tag persistence + zero .md mutation
    cdp.eval("document.querySelector('.fig-add-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('.fig-te-ta'))")
    assert cdp.eval("document.querySelectorAll('.paper-block.editing').length === 0")
    cdp.eval("""(() => {
      document.querySelector('.fig-te-ta').value = '字体放大至10pt，换柔和蓝灰配色';
      document.querySelector('.fig-tag-editor [data-act="save"]').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.fig-tag-banner.st-todo'))")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "03_figure_tag_ui.png")
    assert hashlib.sha256(scratch_md.read_bytes()).hexdigest() == s_sha0, "UI tag mutated MD!"

    # 1b. UI paragraph/block tag persistence + zero .md mutation
    cdp.eval("document.querySelectorAll('.paper-block')[1].querySelector('.blk-tag-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('[data-blk-ui=\"1\"] .fig-te-ta'))")
    assert cdp.eval("document.querySelectorAll('.paper-block.editing').length === 0")
    cdp.eval("""(() => {
      document.querySelector('[data-blk-ui="1"] .fig-te-ta').value = '补充对比实验并精简表述';
      document.querySelector('[data-blk-ui="1"] [data-act="save"]').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.blk-tag-banner.st-todo'))")
    assert hashlib.sha256(scratch_md.read_bytes()).hexdigest() == s_sha0, "UI block tag mutated MD!"

    # Reload & verify both figure + block tags persist
    cdp.eval("window.__E2E_MARK = 1")
    cdp.send("Page.reload")
    wait_for(cdp, "window.__E2E_MARK !== 1 && Boolean(document.querySelector('.fig-tag-banner.st-todo')) && Boolean(document.querySelector('.blk-tag-banner.st-todo'))")
    assert "蓝灰配色" in cdp.eval("document.querySelector('.paper-type-image .fig-note-text').textContent")
    assert "补充对比实验" in cdp.eval("document.querySelector('.blk-tag-banner .fig-note-text').textContent")
    assert "1 图 / 1 段待改" in cdp.eval("document.getElementById('paperPageBadge').textContent")

    # 2. Real stdio MCP: initialize -> tools/list -> figure & block tags (SSE live!) -> open_in_preview (SSE live!)
    mcp = MCPClient(data_dir)
    try:
        init_r = mcp.call("initialize", {"protocolVersion": "2024-11-05", "clientInfo": {"name": "e2e", "version": "1.0"}})
        assert init_r["result"]["serverInfo"]["name"] == "md-word-preview-mcp", init_r
        tools_r = mcp.call("tools/list")
        tnames = [t["name"] for t in tools_r["result"]["tools"]]
        assert set(tnames) == {
            "open_in_preview", "list_figure_tags", "update_figure_tag",
            "list_block_tags", "update_block_tag", "create_snapshot", "list_history",
            "read_docx_blocks", "patch_docx_block", "apply_format_spec_to_docx",
            "list_revision_queue", "submit_revision_proposal", "list_proposals", "reply_proposal_feedback",
            "dismiss_proposal", "clear_stale_proposals", "get_active_context",
        }, tnames

        list_r = mcp.call("tools/call", {"name": "list_figure_tags", "arguments": {"file_path": str(scratch_md)}})
        list_data = json.loads(list_r["result"]["content"][0]["text"])
        assert list_data["count"] == 1 and "蓝灰配色" in list_data["items"][0]["note"], list_data

        blist_r = mcp.call("tools/call", {"name": "list_block_tags", "arguments": {"file_path": str(scratch_md)}})
        blist_data = json.loads(blist_r["result"]["content"][0]["text"])
        assert blist_data["count"] == 1 and "补充对比实验" in blist_data["items"][0]["note"], blist_data
        blk_anchor = blist_data["items"][0]["anchor"]

        # MCP updates figure & block tags to 'done' -> verify SSE updates live browser WITHOUT reload!
        upd_r = mcp.call("tools/call", {"name": "update_figure_tag", "arguments": {
            "md_path": str(scratch_md), "rel_src": "fig_sample.png", "status": "done", "note": "已由画图Agent完成改色",
        }})
        upd_data = json.loads(upd_r["result"]["content"][0]["text"])
        assert upd_data["ok"] and upd_data["syncedLive"], upd_data
        wait_for(cdp, "Boolean(document.querySelector('.paper-type-image .fig-tag-banner.st-done')) && document.querySelector('.paper-type-image .fig-note-text').textContent.includes('完成改色')")

        bupd_r = mcp.call("tools/call", {"name": "update_block_tag", "arguments": {
            "md_path": str(scratch_md), "anchor": blk_anchor, "status": "done", "note": "已由AI完成段落润色",
        }})
        bupd_data = json.loads(bupd_r["result"]["content"][0]["text"])
        assert bupd_data["ok"] and bupd_data["syncedLive"], bupd_data
        wait_for(cdp, "Boolean(document.querySelector('.blk-tag-banner.st-done')) && document.querySelector('.blk-tag-banner .fig-note-text').textContent.includes('段落润色')")
        assert hashlib.sha256(scratch_md.read_bytes()).hexdigest() == s_sha0, "MCP tags mutated MD!"

        # MCP open_in_preview switches live browser to second_md via SSE WITHOUT reload!
        open_r = mcp.call("tools/call", {"name": "open_in_preview", "arguments": {"file_path": str(second_md)}})
        open_data = json.loads(open_r["result"]["content"][0]["text"])
        assert open_data["ok"] and open_data["action"] == "switched_live", open_data
        wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'second_chapter.md'")

        # Switch back to scratch_md via MCP & test direct one-click tag delete on BOTH figure & block!
        mcp.call("tools/call", {"name": "open_in_preview", "arguments": {"file_path": str(scratch_md)}})
        wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'scratch_ch.md' && Boolean(document.querySelector('[data-fact=\"clear\"]')) && Boolean(document.querySelector('[data-bact=\"clear\"]'))")
        cdp.eval("document.querySelector('[data-fact=\"clear\"]').click()")
        cdp.eval("document.querySelector('[data-bact=\"clear\"]').click()")
        wait_for(cdp, "document.querySelectorAll('.fig-add-btn').length === 1 && !document.querySelector('.fig-tag-banner')")
        assert hashlib.sha256(scratch_md.read_bytes()).hexdigest() == s_sha0, "Direct clear tags mutated MD!"
        print("MCP_SSE_LIVE_PASSED")
    finally:
        mcp.close()

    # 3. 3-way merge auto-save + image hot-reload + 2-step delete (via dblclick)
    assert len(cdp.bad_http) == 0, f"Unexpected HTTP >=400 before conflict-merge test: {cdp.bad_http}"
    cdp.eval("document.querySelectorAll('.paper-block')[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.block-editor-ta'))")
    cdp.eval("(() => { const ta = document.querySelector('.block-editor-ta'); ta.value = '第一段用户本地编辑并含公式 $N=128$。'; ta.dispatchEvent(new Event('input', {bubbles:true})); })()")
    time.sleep(0.15)
    scratch_md.write_text(
        "# 独立沙盒测试章\n\n第一段含公式 $y = \\mathbf{w}^\\top \\mathbf{x} + b$ 验证。\n\n"
        "![图1-2 沙盒测试图](fig_sample.png)\n\n第二段已被AI更新用于测试删除。\n",
        encoding="utf-8",
    )
    wait_for(cdp, "document.body.innerText.includes('第二段已被AI更新用于测试删除') && document.body.innerText.includes('第一段用户本地编辑')")
    time.sleep(0.35)
    merged_txt = scratch_md.read_text(encoding="utf-8")
    assert "第一段用户本地编辑" in merged_txt and "第二段已被AI更新用于测试删除" in merged_txt, merged_txt
    # At most one expected optimistic-concurrency 409 on /api/file/save if autoSave beat the 1.2s poll
    non_expected = [x for x in cdp.bad_http if not (x[0] == 409 and x[1].endswith('/api/file/save'))]
    assert len(non_expected) == 0 and len(cdp.bad_http) <= 1, f"Unexpected HTTP errors during merge: {cdp.bad_http}"
    cdp.bad_http.clear()

    src_before = cdp.eval("document.querySelector('.paper-img').src")
    fig_img.write_bytes(PNG_1X1)
    wait_for(cdp, f"document.querySelector('.paper-img').src !== {json.dumps(src_before)}")

    # 2-step delete (no window.confirm) & reload persistence
    cdp.eval("document.querySelectorAll('.paper-block')[3].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('[data-act=\"delete\"]'))")
    cdp.eval("document.querySelector('[data-act=\"delete\"]').click()")
    assert cdp.eval("document.querySelector('[data-act=\"delete\"]').textContent.includes('确认删除')")
    cdp.eval("document.querySelector('[data-act=\"delete\"]').click()")
    time.sleep(0.6)
    cdp.eval("window.__E2E_MARK = 2")
    cdp.send("Page.reload")
    wait_for(cdp, "window.__E2E_MARK !== 2 && document.querySelectorAll('.paper-block').length === 3")
    assert "第二段已被AI更新" not in scratch_md.read_text(encoding="utf-8")

    # 4. Version History Modal: inspect auto-captured snapshots, manual snapshot, diff & 2-step restore
    wait_for(cdp, "Number(document.getElementById('historyBadge').textContent || 0) >= 2")
    cdp.eval("document.getElementById('btnHistory').click()")
    wait_for(cdp, "!document.getElementById('historyModal').classList.contains('hidden') && document.querySelectorAll('#historyList .hist-item').length >= 2")
    cdp.eval("""(() => {
      document.getElementById('historyNoteInput').value = 'E2E 手动里程碑快照';
      document.getElementById('btnTakeSnapshot').click();
    })()""")
    wait_for(cdp, "document.getElementById('historyList').innerText.includes('E2E 手动里程碑快照')")
    # Select oldest (baseline) snapshot and switch compareMode -> current so diff shows hunks
    cdp.eval("""(() => {
      const items = document.querySelectorAll('#historyList .hist-item');
      items[items.length - 1].click();
      document.getElementById('btnDiffCurrent').click();
    })()""")
    wait_for(cdp, "document.querySelectorAll('#historyDiffBody .diff-line').length >= 2 && document.querySelectorAll('#historyDiffBody .diff-hunk-revert-btn').length >= 2 && !document.getElementById('btnRestoreSnap').disabled")
    assert "已占" in cdp.eval("document.getElementById('historyStorageStat').textContent")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "05_history_modal.png")
    # 4a. Per-hunk partial revert (2-step arm): revert ONLY hunk 1 (deleted 2nd para) while preserving user's edited 1st para!
    cdp.eval("document.querySelectorAll('#historyDiffBody .diff-hunk-revert-btn')[1].click()")
    wait_for(cdp, "document.querySelectorAll('#historyDiffBody .diff-hunk-revert-btn')[1].classList.contains('btn-danger-armed')")
    cdp.eval("document.querySelectorAll('#historyDiffBody .diff-hunk-revert-btn')[1].click()")
    wait_for(cdp, "document.body.innerText.includes('第二段用于测试两步删除') && document.body.innerText.includes('第一段用户本地编辑') && document.querySelectorAll('.paper-block').length === 4")
    partial_txt = scratch_md.read_text(encoding="utf-8")
    assert "第二段用于测试两步删除" in partial_txt and "第一段用户本地编辑" in partial_txt, partial_txt
    # 4b. Per-item 2-step delete removes redundant manual snapshot without touching live doc
    before_cnt = cdp.eval("document.querySelectorAll('#historyList .hist-item').length")
    cdp.eval("""(() => {
      const it = Array.from(document.querySelectorAll('#historyList .hist-item')).find(n => n.innerText.includes('E2E 手动里程碑快照'));
      if (it) it.querySelector('.hist-del-btn').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('#historyList .hist-del-btn.btn-danger-armed'))")
    cdp.eval("document.querySelector('#historyList .hist-del-btn.btn-danger-armed').click()")
    wait_for(cdp, "!document.getElementById('historyList').innerText.includes('E2E 手动里程碑快照')")
    assert cdp.eval("document.querySelectorAll('#historyList .hist-item').length") == before_cnt - 1
    # 4c. 2-step full restore still works cleanly (select oldest baseline and restore)
    cdp.eval("""(() => {
      const items = document.querySelectorAll('#historyList .hist-item');
      items[items.length - 1].click();
    })()""")
    wait_for(cdp, "!document.getElementById('btnRestoreSnap').disabled")
    cdp.eval("document.getElementById('btnRestoreSnap').click()")
    wait_for(cdp, "document.getElementById('btnRestoreSnap').classList.contains('btn-danger-armed')")
    cdp.eval("document.getElementById('btnRestoreSnap').click()")
    wait_for(cdp, "document.querySelectorAll('.paper-block').length === 4 && !document.body.innerText.includes('第一段用户本地编辑')")
    assert "第二段用于测试两步删除" in scratch_md.read_text(encoding="utf-8")
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "document.getElementById('historyModal').classList.contains('hidden')")
    print("EDIT_MERGE_DELETE_HISTORY_PASSED")

def verify_real_word_render(base_url: str, work_dir: Path):
    mini_md = work_dir / "render_mini.md"
    mini_md.write_text("# 渲染测试\n\n测试正文段落含公式 $E = mc^2$。\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n", encoding="utf-8")
    req = urllib.request.Request(
        f"{base_url}/api/render",
        data=json.dumps({"path": str(mini_md), "presetId": "cn-thesis", "dpi": 120}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    assert data["ok"] and data["page_count"] >= 1, data
    assert data["render_backend"] in ("word", "libreoffice"), data
    pg_url = f"{base_url}/api/page?cacheKey={data['cacheKey']}&file={data['pages'][0]['file']}"
    with urllib.request.urlopen(pg_url, timeout=10) as p_resp:
        png = p_resp.read()
    assert png[:8] == b"\x89PNG\r\n\x1a\n", "Rendered page is not valid PNG"
    (SHOT_DIR / "04_real_word_page1.png").write_bytes(png)
    print(f"REAL_RENDER_PASSED: backend={data['render_backend']} pages={data['page_count']} ms={data['timings_ms']['total']}")


def verify_tex_support(cdp: CDP, work_dir: Path, base_url: str):
    sample_tex_src = REPO_ROOT / "tests" / "fixtures" / "sample_paper.tex"
    sample_fig_src = REPO_ROOT / "tests" / "fixtures" / "sample_fig.svg"
    tex_copy = work_dir / "paper_e2e.tex"
    shutil.copy2(sample_tex_src, tex_copy)
    shutil.copy2(sample_fig_src, work_dir / "sample_fig.svg")
    tex_sha0 = hashlib.sha256(tex_copy.read_bytes()).hexdigest()

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(tex_copy))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'paper_e2e.tex' && document.querySelectorAll('.paper-block.paper-type-math math').length >= 3")
    wait_for(cdp, "Boolean(document.querySelector('.paper-img')) && document.querySelector('.paper-img').complete && document.querySelector('.paper-img').naturalWidth > 0")

    tex_audit = cdp.eval("""(() => ({
      mathBlocks: document.querySelectorAll('.paper-block.paper-type-math math').length,
      mathTags: Array.from(document.querySelectorAll('.paper-math-tag')).map(e => e.textContent.trim()),
      inlineMml: document.querySelectorAll('.paper-math-inline math').length,
      mathErr: document.querySelectorAll('.tml-error, .katex-error, .math-fallback').length,
      tables: document.querySelectorAll('.paper-table').length,
      lists: document.querySelectorAll('.paper-list li').length,
      imgW: document.querySelector('.paper-img') ? document.querySelector('.paper-img').naturalWidth : 0,
    }))()""")
    print("TEX_AUDIT:", json.dumps(tex_audit, ensure_ascii=False))
    assert tex_audit["mathBlocks"] >= 3 and tex_audit["mathErr"] == 0, tex_audit
    assert "(1)" in tex_audit["mathTags"] and "(2)" in tex_audit["mathTags"], tex_audit
    assert tex_audit["inlineMml"] >= 8 and tex_audit["tables"] == 1 and tex_audit["lists"] == 3 and tex_audit["imgW"] > 0, tex_audit

    # Tag figure & closing paragraph in .tex -> verify zero .tex mutation!
    cdp.eval("document.querySelector('.fig-add-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('[data-fig-ui=\"1\"] .fig-te-ta'))")
    cdp.eval("""(() => {
      document.querySelector('[data-fig-ui="1"] .fig-te-ta').value = 'TeX 插图配色微调';
      document.querySelector('[data-fig-ui="1"] [data-act="save"]').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.paper-type-image .fig-tag-banner.st-todo'))")

    cdp.eval("""(() => {
      const ps = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
      ps[ps.length - 1].querySelector('.blk-tag-btn').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('[data-blk-ui=\"1\"] .fig-te-ta'))")
    cdp.eval("""(() => {
      document.querySelector('[data-blk-ui="1"] .fig-te-ta').value = 'TeX 段落润色';
      document.querySelector('[data-blk-ui="1"] [data-act="save"]').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.blk-tag-banner.st-todo'))")
    assert hashlib.sha256(tex_copy.read_bytes()).hexdigest() == tex_sha0, "Tagging mutated .tex file!"
    assert "1 图 / 1 段待改" in cdp.eval("document.getElementById('paperPageBadge').textContent")

    # Lossless in-place edit of closing paragraph -> verify preamble & table untouched (dblclick)
    cdp.eval("""(() => {
      const ps = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
      ps[ps.length - 1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.block-editor-ta'))")
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      ta.value = ta.value + ' Verified lossless TeX edit.';
      document.querySelector('.block-editor-bar [data-act="save"]').click();
    })()""")
    wait_for(cdp, "document.body.innerText.includes('Verified lossless TeX edit.') && document.querySelectorAll('.paper-block.editing').length === 0")
    time.sleep(0.35)
    disk_tex = tex_copy.read_text(encoding="utf-8")
    assert "Verified lossless TeX edit." in disk_tex and "\\documentclass[12pt,a4paper]{article}" in disk_tex and "\\toprule" in disk_tex

    # Real .tex -> .docx export via /api/export (Pandoc -f latex -t docx)
    out_docx = work_dir / "paper_e2e_export.docx"
    req = urllib.request.Request(
        f"{base_url}/api/export",
        data=json.dumps({"path": str(tex_copy), "presetId": "cn-thesis", "exportPath": str(out_docx)}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        exp = json.loads(resp.read().decode("utf-8"))
    assert exp["ok"] and out_docx.exists() and out_docx.read_bytes()[:2] == b"PK", exp
    print(f"TEX_E2E_PASSED: export_docx={out_docx.stat().st_size}B")


def verify_docx_support(cdp: CDP, work_dir: Path, base_url: str):
    src_docx = REPO_ROOT / "tests" / "fixtures" / "sample_paper.docx"
    docx_copy = work_dir / "thesis_e2e.docx"
    shutil.copy2(src_docx, docx_copy)
    docx_sha0 = hashlib.sha256(docx_copy.read_bytes()).hexdigest()

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_copy))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'thesis_e2e.docx' && !document.getElementById('docxFormatBar').classList.contains('hidden')")
    wait_for(cdp, "Boolean(document.querySelector('.paper-img')) && document.querySelector('.paper-img').complete && document.querySelector('.paper-img').naturalWidth > 0")

    docx_audit = cdp.eval("""(() => {
      const m = document.querySelector('.paper-type-math math');
      return {
        mathMml: document.querySelectorAll('.paper-type-math math').length,
        mathFont: m ? getComputedStyle(m).fontFamily : '',
        protectedChips: document.querySelectorAll('.docx-protected-chip').length,
        tables: document.querySelectorAll('.paper-table').length,
        imgW: document.querySelector('.paper-img') ? document.querySelector('.paper-img').naturalWidth : 0,
        lockChecked: Boolean(document.getElementById('chkDocxLockSpec') && document.getElementById('chkDocxLockSpec').checked),
        lockLabel: (document.querySelector('#docxFormatBar .docx-lock-pill') || {}).textContent || '',
      };
    })()""")
    print("DOCX_AUDIT:", json.dumps(docx_audit, ensure_ascii=False))
    assert docx_audit["mathMml"] >= 1 and "Cambria Math" in docx_audit["mathFont"] and docx_audit["protectedChips"] >= 1 and docx_audit["tables"] == 1 and docx_audit["imgW"] > 0 and docx_audit["lockChecked"] and "锁定规范" in docx_audit["lockLabel"], docx_audit

    # Tag embedded Word figure -> verify zero .docx mutation!
    cdp.eval("document.querySelector('.fig-add-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('[data-fig-ui=\"1\"] .fig-te-ta'))")
    cdp.eval("""(() => {
      document.querySelector('[data-fig-ui="1"] .fig-te-ta').value = 'Word 内嵌图清晰度微调';
      document.querySelector('[data-fig-ui="1"] [data-act="save"]').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.paper-type-image .fig-tag-banner.st-todo'))")
    assert hashlib.sha256(docx_copy.read_bytes()).hexdigest() == docx_sha0, "Tagging mutated .docx!"

    # Edit a paragraph with semantic role selector visible (single click must NOT open; dblclick opens!)
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph:not(.docx-readonly)').click()")
    time.sleep(0.12)
    assert cdp.eval("document.querySelectorAll('.block-editor-ta').length === 0"), "Single click on .docx paragraph must NOT open editor!"
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph:not(.docx-readonly)').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-role-select')) && Boolean(document.querySelector('.block-editor-ta'))")
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      ta.value = '前端纸面按学校规范锁定改写后的 Word 正文段落。';
      document.querySelector('.block-editor-bar [data-act="save"]').click();
    })()""")
    wait_for(cdp, "document.body.innerText.includes('按学校规范锁定改写后的 Word 正文段落')")
    time.sleep(0.3)
    cdp.shot(SHOT_DIR / "06_docx_paper_editor.png")

    # Apply current format spec -> auto backup -> binary restore back to byte-identical original!
    cdp.eval("document.getElementById('btnDocxApplySpec').click()")
    wait_for(cdp, "Number(document.getElementById('historyBadge').textContent || 0) >= 3")
    cdp.eval("document.getElementById('btnHistory').click()")
    wait_for(cdp, "!document.getElementById('historyModal').classList.contains('hidden') && document.querySelectorAll('#historyList .hist-item').length >= 3")
    cdp.eval("""(() => {
      const items = document.querySelectorAll('#historyList .hist-item');
      items[items.length - 1].click();
    })()""")
    wait_for(cdp, "!document.getElementById('btnRestoreSnap').disabled")
    cdp.eval("document.getElementById('btnRestoreSnap').click()")
    wait_for(cdp, "document.getElementById('btnRestoreSnap').classList.contains('btn-danger-armed')")
    cdp.eval("document.getElementById('btnRestoreSnap').click()")
    wait_for(cdp, "document.getElementById('paperSheet').innerText.includes('手术刀级无损编辑能力')")
    assert hashlib.sha256(docx_copy.read_bytes()).hexdigest() == docx_sha0, "Binary restore failed to match original .docx SHA-256!"
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")

    # Direct Word COM render of .docx (skipping Pandoc!)
    req = urllib.request.Request(
        f"{base_url}/api/render",
        data=json.dumps({"path": str(docx_copy), "presetId": "cn-thesis", "dpi": 120}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        rdata = json.loads(resp.read().decode("utf-8"))
    assert rdata["ok"] and rdata["page_count"] >= 1 and rdata["timings_ms"]["pandoc"] == 0, rdata
    print(f"DOCX_E2E_PASSED: backend={rdata['render_backend']} pages={rdata['page_count']} pandoc_ms=0")


def verify_close_dark_drop_and_review(cdp: CDP, work_dir: Path, base_url: str):
    # 1. Close current file -> return cleanly to welcome screen
    cdp.eval("document.getElementById('btnCloseFile').click()")
    wait_for(cdp, "document.getElementById('welcomeView').classList.contains('active') && document.getElementById('btnCloseFile').classList.contains('hidden')")

    # 2. Simulate Antigravity host injecting dark Tailwind/shadcn --muted (#27272a) & assert high contrast!
    cdp.eval("""(() => {
      document.documentElement.style.setProperty('--background', '#090b0f');
      document.documentElement.style.setProperty('--foreground', '#edf0f7');
      document.documentElement.style.setProperty('--muted', '#27272a');
      document.documentElement.style.setProperty('--border', '#27272a');
      window.postMessage({ type: 'theme-change', payload: { cssVariables: { '--background': '#090b0f', '--muted': '#27272a' } } }, '*');
    })()""")
    wait_for(cdp, "document.documentElement.dataset.theme === 'dark'")
    contrast = cdp.eval("""(() => {
      const lum = (el) => {
        if (!el) return -1;
        const m = getComputedStyle(el).color.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
        return m ? (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255 : -1;
      };
      return {
        theme: document.documentElement.dataset.theme,
        pLum: lum(document.querySelector('.welcome-card p')),
        titleLum: lum(document.querySelector('.recent-title')),
        pathLum: lum(document.querySelector('.recent-item .rpath')),
        btnText: (document.getElementById('btnWelcomePick') || {}).textContent || '',
      };
    })()""")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "07_welcome_dark.png")
    print("DARK_CONTRAST_AUDIT:", json.dumps(contrast, ensure_ascii=False))
    assert contrast["theme"] == "dark" and contrast["pLum"] > 0.65 and contrast["titleLum"] > 0.55 and ".docx" in contrast["btnText"], contrast

    # 3. File Picker Modal shows MD / TEX / DOCX badges & Word filter chip works
    cdp.eval(f"""(() => {{
      document.getElementById('btnWelcomePick').click();
      document.getElementById('scanRootInput').value = {json.dumps(str(work_dir))};
      document.getElementById('btnScanFiles').click();
    }})()""")
    wait_for(cdp, "document.querySelectorAll('#fileList .ext-badge-docx').length >= 1")
    cdp.eval("document.querySelector('#fileFilterBar [data-ext=\"docx\"]').click()")
    wait_for(cdp, "document.querySelectorAll('#fileList .file-item').length >= 1 && document.querySelectorAll('#fileList .ext-badge-md').length === 0")
    cdp.eval("document.querySelector('#fileFilterBar [data-ext=\"all\"]').click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));")
    wait_for(cdp, "document.getElementById('fileModal').classList.contains('hidden')")

    # 4. Dual-zone dashed drag-and-drop overlay renders both Edit & Format dashed zones + Esc / click / close-btn dismiss
    cdp.eval("window.dispatchEvent(new Event('dragenter', { bubbles: true, cancelable: true }))")
    wait_for(cdp, "!document.getElementById('dropOverlay').classList.contains('hidden') && Boolean(document.getElementById('dropZoneEdit')) && Boolean(document.getElementById('dropZoneFormat')) && Boolean(document.getElementById('btnCloseDropOverlay'))")
    time.sleep(0.2)
    cdp.shot(SHOT_DIR / "08_dual_drop_zones.png")
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "document.getElementById('dropOverlay').classList.contains('hidden')")
    cdp.eval("window.dispatchEvent(new Event('dragenter', { bubbles: true, cancelable: true }))")
    wait_for(cdp, "!document.getElementById('dropOverlay').classList.contains('hidden')")
    cdp.eval("document.getElementById('btnCloseDropOverlay').click()")
    wait_for(cdp, "document.getElementById('dropOverlay').classList.contains('hidden')")
    cdp.eval("window.dispatchEvent(new Event('dragenter', { bubbles: true, cancelable: true }))")
    wait_for(cdp, "!document.getElementById('dropOverlay').classList.contains('hidden')")
    cdp.eval("document.getElementById('dropOverlay').click()")
    wait_for(cdp, "document.getElementById('dropOverlay').classList.contains('hidden')")

    # 5. Welcome "粘贴路径打开" (even if clipboard.readText hangs!) reveals #welcomePathRow and opens pasted Markdown file:// link
    scratch_md = work_dir / "scratch_ch.md"
    scratch_uri = f"[scratch_ch.md]({scratch_md.as_uri()})"
    cdp.eval("""(() => {
      const origClip = navigator.clipboard;
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: () => new Promise(() => {}) },
        });
      } catch {}
      document.getElementById('btnWelcomePaste').click();
      window.__origClipRestore = () => { try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClip }); } catch {} };
    })()""")
    wait_for(cdp, "!document.getElementById('welcomePathRow').classList.contains('hidden')")
    cdp.eval(f"""(() => {{
      const inp = document.getElementById('welcomePathInput');
      const ev = new Event('paste', {{ bubbles: true, cancelable: true }});
      ev.clipboardData = {{ files: [], getData: (t) => (t === 'text/plain' ? {json.dumps(scratch_uri)} : '') }};
      inp.dispatchEvent(ev);
      if (window.__origClipRestore) window.__origClipRestore();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'scratch_ch.md' && document.querySelectorAll('.paper-block').length >= 3")

    # Verify Stage A 1-click subagent dispatch UI controls on tag editor, tag banner, page badge & review drawer
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph .blk-tag-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('[data-blk-ui=\"1\"] [data-act=\"save-dispatch\"]'))")
    cdp.eval("""(() => {
      document.querySelector('[data-blk-ui="1"] .fig-te-ta').value = '请帮我润色此段学术表达';
      document.querySelector('[data-blk-ui="1"] [data-act="save"]').click();
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.blk-tag-banner .fig-mini-dispatch')) && Boolean(document.querySelector('#paperPageBadge .pb-dispatch-btn'))")

    # Submit 2 subagent proposals -> verify NO blocking side drawer, Notion right-edge #reviewRail + 1/2 ↑↓ stepper + in-place jump!
    for idx, (base_t, prop_t, tid) in enumerate([
        ("第一段含公式 $y = \\mathbf{w}^\\top \\mathbf{x} + b$ 验证。", "第一段已由子代理 B1 优化公式与学术衔接。", "B1"),
        ("第二段用于测试两步删除。", "第二段已通过并发子代理优化并由审阅队列原子采纳。", "B2"),
    ]):
        req = urllib.request.Request(
            f"{base_url}/api/proposals/submit",
            data=json.dumps({
                "mdPath": str(scratch_md), "targetKind": "block",
                "baseText": base_t, "proposedText": prop_t,
                "rationale": f"提案 {tid} 学术表达润色", "workerLabel": f"Subagent-{tid}", "ticketId": tid,
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            sub = json.loads(resp.read().decode("utf-8"))
        assert sub["ok"], sub

    wait_for(cdp, "document.querySelectorAll('#paperSheet .prop-review-card').length === 2 && document.getElementById('reviewBadge').textContent === '2'")
    wait_for(cdp, "!document.getElementById('reviewDrawer') && Boolean(document.getElementById('reviewRail')) && !document.getElementById('reviewRail').classList.contains('hidden') && document.querySelectorAll('#reviewRail .rr-tick').length >= 2")
    wait_for(cdp, "!document.getElementById('reviewStepper').classList.contains('hidden') && document.getElementById('reviewStepper').textContent.includes('/2') && document.querySelectorAll('.prop-card-stepper').length === 2")

    # Click topbar ⚡ 子代理审阅 -> jumps directly to 1st in-place proposal (NO side drawer!) & test ↑/↓ stepper
    cdp.eval("document.getElementById('btnReviewQueue').click()")
    wait_for(cdp, "document.getElementById('reviewStepper').textContent.includes('1/2')")
    cdp.eval("document.querySelector('#reviewStepper [data-step=\"1\"]').click()")
    wait_for(cdp, "document.getElementById('reviewStepper').textContent.includes('2/2')")
    cdp.eval("document.querySelector('#reviewStepper [data-step=\"-1\"]').click()")
    wait_for(cdp, "document.getElementById('reviewStepper').textContent.includes('1/2')")
    # Pin Notion rail popover briefly for visual verification screenshot (must NOT leak tags from other files!)
    cdp.eval("document.querySelector('#reviewRail .rr-ticks').click()")
    wait_for(cdp, "document.getElementById('reviewRail').classList.contains('is-open')")
    time.sleep(0.35)
    pop_txt = cdp.eval("document.querySelector('#reviewRail .rr-popover').innerText")
    assert "TeX 插图配色微调" not in pop_txt, f"Cross-file tag leaked into Notion rail: {pop_txt}"
    cdp.shot(SHOT_DIR / "09_review_queue.png")

    # Stage I+J+K: Merged single-card proposal (redundant tag banner hidden, orig note merged),
    # Progress bookmark (ribbon + breadcrumb jump pill + clear), and Lossless formula copy!
    merged_chk = cdp.eval("""(() => {
      const blk = document.querySelector('.paper-block.blk-has-review');
      const ban = blk ? blk.querySelector(':scope > .blk-tag-banner') : null;
      const orig = blk ? blk.querySelector('.prop-orig-note') : null;
      return {
        bannerHidden: !ban || getComputedStyle(ban).display === 'none',
        origNote: orig ? orig.textContent : '',
      };
    })()""")
    assert merged_chk["bannerHidden"] and "润色此段学术表达" in merged_chk["origNote"], merged_chk

    # Formula lossless copy check on rendered inline math ($y = \mathbf{w}^\top \mathbf{x} + b$)
    copied_formula = cdp.eval("""(() => {
      const m = document.querySelector('.paper-math-inline[data-math-src]');
      if (!m) return '';
      const range = document.createRange();
      range.selectNodeContents(m);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      let out = '';
      const ev = new Event('copy', { bubbles: true, cancelable: true });
      ev.clipboardData = { setData: (t, v) => { if (t === 'text/plain') out = v; } };
      m.dispatchEvent(ev);
      sel.removeAllRanges();
      return out;
    })()""")
    assert copied_formula.startswith("$") and "\\mathbf{w}" in copied_formula and copied_formula.endswith("$"), f"Formula copy failed: {copied_formula!r}"

    # Progress bookmark: mark block -> ribbon + bottom badge jump pill (next to pending tags, top crumb stays clean) -> verify highlight & cancel cleanly
    cdp.eval("document.querySelectorAll('.paper-block')[1].querySelector('.blk-bm-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('.bm-ribbon')) && Boolean(document.querySelector('#paperPageBadge .pb-bm-pill')) && Boolean(document.querySelector('#outlineBookmarkPill.hidden'))")
    cdp.eval("document.querySelector('#paperPageBadge .pb-bm-pill').click()")
    wait_for(cdp, "document.querySelectorAll('.paper-block')[1].classList.contains('prop-jump-highlight')")
    assert cdp.eval("!(document.getElementById('toast') && document.getElementById('toast').textContent.includes('未在当前视图找到'))"), "Bookmark jump unexpectedly showed missing-block toast"
    cdp.eval("document.querySelector('.bm-ribbon .bm-btn-clear').click()")
    wait_for(cdp, "!document.querySelector('.bm-ribbon') && !document.querySelector('#paperPageBadge .pb-bm-pill')")

    # Stage G: Subagent model picker (26px topbar height, live pull, custom add/remove, rail sync, Escape focus restore)
    btn_h = cdp.eval("Math.round(document.getElementById('btnAgentModel').getBoundingClientRect().height)")
    assert 24 <= btn_h <= 27, f"Topbar #btnAgentModel height must stay 26px, got {btn_h}"
    cdp.eval("document.getElementById('btnAgentModel').click()")
    wait_for(cdp, "!document.getElementById('agentModelPopover').classList.contains('hidden') && !document.getElementById('reviewRail').classList.contains('is-open') && document.querySelectorAll('#agentModelList .am-item').length >= 4")
    cdp.eval("""(() => {
      const inp = document.getElementById('customModelInput');
      inp.value = 'gemini-4-neon';
      document.getElementById('btnAddCustomModel').click();
    })()""")
    wait_for(cdp, "document.getElementById('railAgentModel').value === 'gemini-4-neon' && document.querySelectorAll('#agentModelList .am-del-btn').length >= 1")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "10_agent_model_picker.png")
    cdp.eval("document.querySelector('#agentModelList .am-del-btn').click()")
    wait_for(cdp, "document.getElementById('railAgentModel').value === 'inherit' && document.querySelectorAll('#agentModelList .am-del-btn').length === 0")
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "document.getElementById('agentModelPopover').classList.contains('hidden')")

    # Accept 2nd proposal & dismiss 1st proposal -> disk updates accurately & badge clears!
    cdp.eval("document.querySelectorAll('#paperSheet .prop-review-card')[1].querySelector('.prop-btn-accept').click()")
    wait_for(cdp, "document.getElementById('paperSheet').innerText.includes('由审阅队列原子采纳') && document.getElementById('reviewBadge').textContent === '1'")
    cdp.eval("document.querySelector('#paperSheet .prop-review-card .prop-btn-dismiss').click()")
    wait_for(cdp, "document.getElementById('reviewBadge').classList.contains('hidden')")
    assert "由审阅队列原子采纳" in scratch_md.read_text(encoding="utf-8")

    # Stage L: Stale anchor detection & 1-click clear stale proposals + orphan review tags
    stale_req = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(scratch_md), "targetKind": "block",
            "baseText": "这段早已被重编替换的失效锚点原文。",
            "proposedText": "候选修改（对应原文已不存在）。",
            "rationale": "E2E 失效锚点一键清理验证",
            "workerLabel": "Subagent-Stale", "ticketId": "S1",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(stale_req, timeout=15) as resp:
        stale_sub = json.loads(resp.read().decode("utf-8"))
    assert stale_sub["ok"], stale_sub

    wait_for(
        cdp,
        "Boolean(document.getElementById('btnRailClearStale'))"
        " && !document.getElementById('btnRailClearStale').classList.contains('hidden')"
        " && document.querySelectorAll('#reviewRail .rr-row-stale').length === 1"
        " && document.querySelector('#reviewRail .rr-row-stale .rr-badge-stale').textContent.trim() === '失效'"
        " && document.querySelector('#reviewRail .rr-stale-text').textContent.includes('1 处失效锚点')",
    )
    cdp.eval("if (!document.getElementById('reviewRail').classList.contains('is-open')) document.querySelector('#reviewRail .rr-ticks').click()")
    wait_for(cdp, "document.getElementById('reviewRail').classList.contains('is-open')")
    cdp.eval("document.querySelector('#reviewRail .rr-row-stale').click()")
    wait_for(
        cdp,
        "document.getElementById('reviewRail').classList.contains('is-open')"
        " && document.getElementById('toast').textContent.includes('清理失效锚点')",
    )
    cdp.eval("document.getElementById('btnRailClearStale').click()")
    wait_for(
        cdp,
        "document.getElementById('btnRailClearStale').classList.contains('hidden')"
        " && document.querySelectorAll('#reviewRail .rr-row-stale').length === 0"
        " && document.getElementById('reviewBadge').classList.contains('hidden')",
    )
    q_file = urllib.parse.quote(str(scratch_md), safe="")
    with urllib.request.urlopen(f"{base_url}/api/proposals?file={q_file}&status=pending_review", timeout=10) as resp:
        rem_props = json.loads(resp.read().decode("utf-8"))
    with urllib.request.urlopen(f"{base_url}/api/block-tags?file={q_file}&status=review", timeout=10) as resp:
        rem_tags = json.loads(resp.read().decode("utf-8"))
    assert len(rem_props.get("items", [])) == 0, f"Stale pending proposals not cleared: {rem_props}"
    assert len(rem_tags.get("items", [])) == 0, f"Orphan review block tags not cleared: {rem_tags}"
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    print("CLOSE_DARK_DROP_REVIEW_E2E_PASSED")


def verify_rendered_proposal_and_tag_math(cdp, work_dir: Path, base_url: str):
    md_file = work_dir / "render_prop_test.md"
    orig_p = "频谱函数 $X(\\omega)$ 与核函数 $h(t)$ 决定滤波响应。"
    prop_p = (
        "频谱函数 $X(\\omega, t)$ 与核函数 $h(t)$ 共同决定**滤波响应**，且考虑 **对偶空间 $X^{**}$ 的性质**。\n\n"
        "$$\\hat{x}(t) = \\int_{-\\infty}^{\\infty} h(\\tau) x(t-\\tau)\\,d\\tau$$"
    )
    md_file.write_text(f"# 渲染提案测试\n\n{orig_p}\n", encoding="utf-8")

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(md_file))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'render_prop_test.md' && document.querySelectorAll('.paper-block').length >= 2")

    # 1. Block tag note renders inline math + bold and blocks XSS
    tag_req = urllib.request.Request(
        f"{base_url}/api/block-tags",
        data=json.dumps({
            "mdPath": str(md_file), "rawText": orig_p, "status": "todo",
            "note": "把 $X(\\omega)$ 改为 **时频谱** <img src=x onerror=\"window.__xssTag=1\">",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(tag_req, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "document.querySelectorAll('.blk-tag-banner .fig-note-text math').length >= 1")
    tag_chk = cdp.eval("""(() => ({
      math: document.querySelectorAll('.blk-tag-banner .fig-note-text math').length,
      strong: document.querySelector('.blk-tag-banner .fig-note-text strong')?.textContent || '',
      xss: Boolean(window.__xssTag),
    }))()""")
    assert tag_chk["math"] >= 1 and tag_chk["strong"] == "时频谱" and not tag_chk["xss"], tag_chk

    # 2. Proposal card: rendered diff (default, preserving $X^{**}$), multi-block preview (Blocker 2), raw diff, orig-note sync (I4)
    prop_req = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(md_file), "targetKind": "block", "baseText": orig_p, "proposedText": prop_p,
            "rationale": "补充 $\\omega$ 卷积表达 <img src=x onerror=\"window.__xssProp=1\">",
            "workerLabel": "主对话",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(prop_req, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "document.querySelectorAll('.prop-review-card .prop-diff-rendered math').length >= 4")
    md_chk = cdp.eval("""(() => ({
      delMath: document.querySelectorAll('.prop-review-card .prop-diff-del math').length,
      addMath: document.querySelectorAll('.prop-review-card .prop-diff-add math').length,
      addStrong: document.querySelector('.prop-review-card .prop-diff-add strong')?.textContent || '',
      ratMath: document.querySelectorAll('.prop-review-card .prop-rationale math').length,
      origBodyMath: document.querySelectorAll('.prop-review-card .prop-orig-note .prop-note-body math').length,
      xss: Boolean(window.__xssProp),
    }))()""")
    assert md_chk["delMath"] >= 1 and md_chk["addMath"] >= 2 and md_chk["addStrong"] == "滤波响应" and md_chk["ratMath"] >= 1 and md_chk["origBodyMath"] >= 1 and not md_chk["xss"], md_chk
    cdp.shot(SHOT_DIR / "12_rendered_proposal_diff.png")

    cdp.eval("document.querySelector('.prop-review-card [data-view-mode=\"preview\"]').click()")
    wait_for(cdp, "document.querySelectorAll('.prop-review-card .prop-preview-box .paper-math-block math').length >= 1")
    pv_chk = cdp.eval("""(() => ({
      pCount: document.querySelectorAll('.prop-review-card .prop-preview-box p.paper-p').length,
      dispMath: document.querySelectorAll('.prop-review-card .prop-preview-box .paper-math-block math').length,
      allMath: document.querySelectorAll('.prop-review-card .prop-preview-box math').length,
    }))()""")
    assert pv_chk["pCount"] >= 1 and pv_chk["dispMath"] >= 1 and pv_chk["allMath"] >= 4, pv_chk

    cdp.eval("document.querySelector('.prop-review-card [data-view-mode=\"raw_diff\"]').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-diff-box:not(.prop-diff-rendered)'))")
    raw_txt = cdp.eval("document.querySelector('.prop-review-card .prop-diff-box').textContent")
    assert "$X(\\omega, t)$" in raw_txt and "$X^{**}$" in raw_txt, raw_txt

    # 2b. Stage N: inline tweak-before-accept with live preview + Alt+J keyboard stepping
    cdp.eval("document.querySelector('.prop-review-card .prop-btn-tweak').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-tweak-ta')) && document.querySelectorAll('.prop-review-card .prop-tweak-preview math').length >= 4")
    tweaked_p = "频谱函数 $X(\\omega, t)$ 经作者微调后与核函数 $h(t)$ 共同决定**滤波响应**。"
    cdp.eval(f"""(() => {{
      const ta = document.querySelector('.prop-review-card .prop-tweak-ta');
      ta.value = {json.dumps(tweaked_p)};
      ta.dispatchEvent(new Event('input', {{ bubbles: true }}));
    }})()""")
    wait_for(cdp, "document.querySelector('.prop-review-card .prop-tweak-preview-body').textContent.includes('经作者微调后')")
    cdp.shot(SHOT_DIR / "13_proposal_tweak_preview.png")
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-box .prop-btn-accept').click()")
    wait_for(cdp, "document.querySelectorAll('.prop-review-card').length === 0 && document.getElementById('paperSheet').textContent.includes('经作者微调后')")
    assert "经作者微调后" in md_file.read_text(encoding="utf-8"), "Disk .md missing tweaked text"

    # Keyboard stepping Alt+J jumps across pending proposals cleanly
    md_step = work_dir / "kbd_step_test.md"
    md_step.write_text("# 键盘批审\n\n第一段待审内容。\n\n第二段待审内容。\n", encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(md_step))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'kbd_step_test.md'")
    for bt, pt in [("第一段待审内容。", "第一段改后内容。"), ("第二段待审内容。", "第二段改后内容。")]:
        req = urllib.request.Request(
            f"{base_url}/api/proposals/submit",
            data=json.dumps({"mdPath": str(md_step), "targetKind": "block", "baseText": bt, "proposedText": pt, "workerLabel": "主对话"}).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "document.querySelectorAll('.prop-review-card').length === 2 && document.getElementById('reviewStepper').textContent.includes('1/2')")
    # Negative check: Alt+J inside .prop-tweak-ta MUST NOT step away
    cdp.eval("""(() => {
      document.querySelector('.prop-review-card .prop-btn-tweak').click();
      const ta = document.querySelector('.prop-review-card .prop-tweak-ta');
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true }));
    })()""")
    assert cdp.eval("document.getElementById('reviewStepper').textContent.includes('1/2')"), "Alt+J must not fire inside tweak textarea"
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-box .prop-btn:not(.prop-btn-accept)').click()")
    # Positive check: Alt+J -> 2/2, Alt+K -> 1/2
    cdp.eval("document.activeElement && document.activeElement.blur(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true }))")
    wait_for(cdp, "document.getElementById('reviewStepper').textContent.includes('2/2')")
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', altKey: true, bubbles: true }))")
    wait_for(cdp, "document.getElementById('reviewStepper').textContent.includes('1/2')")

    # 3. Blocker 1 regression: .tex preview blocks \url{javascript\label{x}:alert(1)}
    tex_file = work_dir / "render_prop_sec.tex"
    tex_base = "Baseline Fourier signal $f(t)$ analysis."
    tex_file.write_text(f"\\section{{Signal}}\n{tex_base}\n", encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(tex_file))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'render_prop_sec.tex' && document.querySelectorAll('.paper-block').length >= 2")
    tex_prop = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(tex_file), "targetKind": "block", "baseText": tex_base,
            "proposedText": "Safe link \\url{https://example.com} and blocked \\url{javascript\\label{x}:alert(1)}.",
            "rationale": "检查链接安全", "workerLabel": "主对话",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(tex_prop, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card [data-view-mode=\"preview\"]'))")
    cdp.eval("document.querySelector('.prop-review-card [data-view-mode=\"preview\"]').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-preview-box'))")
    tex_hrefs = cdp.eval("Array.from(document.querySelectorAll('.prop-review-card .prop-preview-box a')).map(a => a.getAttribute('href') || '')")
    assert tex_hrefs == ["https://example.com"], f"Unsafe tex link leaked: {tex_hrefs}"

    # 4. Native .docx proposal renders live OMML MathML (not raw ⟦公式1⟧), no double-wrapped <sup>, and works in preview
    docx_file = work_dir / "render_prop_omml.docx"
    W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    with zipfile.ZipFile(docx_file, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:t>离散傅里叶变换满足 </w:t></w:r><m:oMath><m:r><m:t>F(k)=X(k)</m:t></m:r></m:oMath><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>[1]</w:t></w:r><w:r><w:t> 关系。</w:t></w:r></w:p></w:body></w:document>')
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_file))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'render_prop_omml.docx' && document.querySelectorAll('.paper-block').length >= 1")
    sub_d = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(docx_file), "targetKind": "block", "bodyIndex": 0,
            "baseText": "离散傅里叶变换满足 ⟦公式1⟧<sup>[1]</sup> 关系。",
            "proposedText": "快速傅里叶变换满足 ⟦公式1⟧<sup>[1]</sup> 与 p<0.05* 和 p<0.01* 关系。",
            "rationale": "将 ⟦公式1⟧ 前缀改为快速变换", "workerLabel": "主对话",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(sub_d, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "document.querySelectorAll('.prop-review-card .prop-diff-rendered math').length >= 1")
    docx_chk = cdp.eval("""(() => ({
      diffMath: document.querySelectorAll('.prop-review-card .prop-diff-rendered math').length,
      ratMath: document.querySelectorAll('.prop-review-card .prop-rationale math').length,
      nestedSup: document.querySelectorAll('.prop-review-card .prop-diff-rendered sup sup').length,
      falseEm: document.querySelectorAll('.prop-review-card .prop-diff-rendered em').length,
      hasRawTok: document.querySelector('.prop-review-card .prop-diff-rendered').textContent.includes('⟦公式1⟧'),
    }))()""")
    assert docx_chk["diffMath"] >= 1 and docx_chk["ratMath"] >= 1 and docx_chk["nestedSup"] == 0 and docx_chk["falseEm"] == 0 and not docx_chk["hasRawTok"], docx_chk
    cdp.eval("document.querySelector('.prop-review-card [data-view-mode=\"preview\"]').click()")
    wait_for(cdp, "document.querySelectorAll('.prop-review-card .prop-preview-box math').length >= 1")
    cdp.eval("document.querySelector('.prop-review-card [data-view-mode=\"raw_diff\"]').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-diff-box:not(.prop-diff-rendered)')) && document.querySelector('.prop-review-card .prop-diff-box').textContent.includes('$F(k)=X(k)$')")
    print("RENDERED_PROPOSAL_AND_TAG_MATH_E2E_PASSED")


def verify_format_checker(cdp, work_dir: Path, base_url: str):
    fc_md = work_dir / "format_check_sample.md"
    punc_line = "中文,混用半角逗号以及（不配对括号) 应当被精准检出。"
    fc_md.write_text(
        "# 第一章 信号分析\n\n"
        "### 1.1.1 直接跳至三级标题\n\n"
        "图 2-1 展示了滤波器幅频响应的对比结果，设 $x$ 为输入，文献 [1], [2] 与纯净公式 $f(x, y) = 3.14$ 及链接 https://example.com/a,b 均不应触发误报。\n\n"
        f"{punc_line}\n\n"
        "图 2-1 滤波器幅频响应\n\n"
        "图 2-3 未被正文引用且跳号的相位曲线\n",
        encoding="utf-8",
    )
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(fc_md))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'format_check_sample.md' && document.querySelectorAll('.paper-block').length >= 6")

    # Pre-attach a user handwritten 'doing' tag on punc_line -> format checker '标为待改' MUST append, NEVER overwrite or downgrade!
    pre_tag = urllib.request.Request(
        f"{base_url}/api/block-tags",
        data=json.dumps({"mdPath": str(fc_md), "rawText": punc_line, "status": "doing", "note": "作者原有手写备注"}).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(pre_tag, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "document.querySelector('.blk-tag-banner .fig-note-text')?.textContent.includes('作者原有手写备注')")

    cdp.eval("document.getElementById('btnMoreMenu').click()")
    wait_for(cdp, "!document.getElementById('moreMenuPopover').classList.contains('hidden') && !document.getElementById('btnFormatCheck').classList.contains('hidden')")
    cdp.eval("document.getElementById('btnFormatCheck').click()")
    wait_for(cdp, "!document.getElementById('formatCheckModal').classList.contains('hidden') && document.querySelectorAll('#fcList .fc-item').length >= 4")
    fc_titles = cdp.eval("Array.from(document.querySelectorAll('#fcList .fc-title')).map(x => x.textContent)")
    fc_snips = cdp.eval("Array.from(document.querySelectorAll('#fcList .fc-snippet')).map(x => x.textContent)")
    assert any("缺少 图 2-2" in t for t in fc_titles), fc_titles
    assert any("正文未引用 图 2-3" in t for t in fc_titles), fc_titles
    assert not any("编号重复：图 2-1" in t for t in fc_titles), f"Prose lead-in falsely treated as duplicate caption: {fc_titles}"
    assert not any("正文未引用 图 2-1" in t for t in fc_titles), fc_titles
    assert any("标题层级跳跃" in t for t in fc_titles), fc_titles
    assert any("混用半角标点" in t for t in fc_titles), fc_titles
    assert not any("纯净公式" in s for s in fc_snips), f"False positive on clean math/citation/URL paragraph: {fc_snips}"
    cdp.shot(SHOT_DIR / "14_format_checker_modal.png")

    # Click '标为待改' on the punctuation finding -> MUST preserve '作者原有手写备注' and keep 'doing' status
    cdp.eval("""(() => {
      const items = Array.from(document.querySelectorAll('#fcList .fc-item'));
      const pItem = items.find((el) => el.textContent.includes('混用半角标点'));
      pItem.querySelector('.btn-soft').click();
    })()""")
    wait_for(cdp, "Array.from(document.querySelectorAll('.blk-tag-banner .fig-note-text')).some(x => x.textContent.includes('作者原有手写备注') && x.textContent.includes('混用半角标点'))")
    q_fc = urllib.parse.quote(str(fc_md), safe="")
    with urllib.request.urlopen(f"{base_url}/api/block-tags?file={q_fc}", timeout=10) as resp:
        fc_tags = json.loads(resp.read().decode("utf-8"))
    assert any(it["status"] == "doing" and "作者原有手写备注" in it["note"] and "混用半角标点" in it["note"] for it in fc_tags.get("items", [])), fc_tags

    # Escape closes #formatCheckModal cleanly
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "document.getElementById('formatCheckModal').classList.contains('hidden')")
    print("FORMAT_CHECKER_E2E_PASSED")


def verify_table_editor_and_fmt_bar(cdp, work_dir: Path, base_url: str):
    tbl_md = work_dir / "table_fmt_sample.md"
    tbl_md.write_text(
        "# 表格与格式栏测试\n\n"
        "用于测试快捷格式栏的核心段落文本。\n\n"
        "| 方法 | 精度 | 耗时 |\n"
        "| :--- | :---: | ---: |\n"
        "| 基线A | 91.2% | 12 ms |\n",
        encoding="utf-8",
    )
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(tbl_md))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'table_fmt_sample.md' && document.querySelectorAll('.paper-block').length >= 3")

    # 1. Double-click Markdown table -> visual grid editor opens, edit cell, add row, toggle source & back, commit
    cdp.eval("document.querySelector('.paper-block.paper-type-table').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-table-visual')) && document.querySelector('.block-editor-ta').classList.contains('hidden')")
    cdp.eval("""(() => {
      const c = document.querySelector('.be-tbl-cell[data-row="1"][data-col="1"]');
      c.value = '98.6%';
      c.dispatchEvent(new Event('input', { bubbles: true }));
      const addRowBtn = Array.from(document.querySelectorAll('.be-tbl-btns .be-btn')).find(b => b.textContent.includes('加行'));
      addRowBtn.click();
      const c2 = document.querySelector('.be-tbl-cell[data-row="2"][data-col="0"]');
      c2.value = '所提方法';
      c2.dispatchEvent(new Event('input', { bubbles: true }));
    })()""")
    wait_for(cdp, "document.querySelector('.block-live-preview').textContent.includes('98.6%') && document.querySelector('.block-live-preview').textContent.includes('所提方法')")
    cdp.shot(SHOT_DIR / "15_visual_table_editor.png")
    cdp.eval("document.querySelector('[data-act=\"toggle-tbl-mode\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-ta').classList.contains('hidden') && document.querySelector('.block-editor-ta').value.includes('所提方法')")
    # I5 check: invalid separator row shows inline error instead of failing silently
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      window.__prevTblSrc = ta.value;
      ta.value = '| broken only one row |';
      document.querySelector('[data-act="toggle-tbl-mode"]').click();
    })()""")
    wait_for(cdp, "!document.querySelector('.be-tbl-err').classList.contains('hidden') && document.querySelector('.be-tbl-err').textContent.includes('规范')")
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      ta.value = window.__prevTblSrc;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-act="toggle-tbl-mode"]').click();
    })()""")
    wait_for(cdp, "!document.querySelector('.be-table-visual').classList.contains('hidden') && document.querySelector('.be-tbl-err').classList.contains('hidden')")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"save\"]').click()")
    wait_for(
        cdp,
        "!document.querySelector('.block-editor-box') && document.getElementById('dirtyDot').classList.contains('hidden')"
        " && document.querySelector('.paper-table').textContent.includes('98.6%') && document.querySelector('.paper-table').textContent.includes('所提方法')",
    )
    disk_tbl = tbl_md.read_text(encoding="utf-8")
    assert "98.6%" in disk_tbl and "所提方法" in disk_tbl, disk_tbl

    # 2. Double-click Markdown heading -> toggle to Source mode -> B keeps '# ' prefix intact (I6)
    cdp.eval("document.querySelector('.paper-block.paper-type-heading').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('[data-act=\"toggle-wysiwyg-mode\"]')) && Boolean(document.querySelector('.be-fmt-btn[data-fmt=\"bold\"]'))")
    cdp.eval("document.querySelector('[data-act=\"toggle-wysiwyg-mode\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-ta').classList.contains('hidden')")
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      ta.focus(); ta.setSelectionRange(0, ta.value.length);
      document.querySelector('.be-fmt-btn[data-fmt="bold"]').click();
    })()""")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.startsWith('# **')")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"cancel\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box')")

    # 2b. Double-click Markdown paragraph -> toggle to Source mode -> B + I combo (***核心段落***), I/code live preview (I8), ∑ math
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('[data-act=\"toggle-wysiwyg-mode\"]')) && Boolean(document.querySelector('.be-fmt-btn[data-fmt=\"bold\"]')) && Boolean(document.querySelector('.be-fmt-btn[data-fmt=\"math\"]'))")
    cdp.eval("document.querySelector('[data-act=\"toggle-wysiwyg-mode\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-ta').classList.contains('hidden')")
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      const idx = ta.value.indexOf('核心段落');
      ta.focus();
      ta.setSelectionRange(idx, idx + 4);
      document.querySelector('.be-fmt-btn[data-fmt="italic"]').click();
    })()""")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.includes('*核心段落*') && !document.querySelector('.block-live-preview').classList.contains('hidden') && document.querySelector('.block-live-preview em')?.textContent === '核心段落'")
    cdp.eval("document.querySelector('.be-fmt-btn[data-fmt=\"bold\"]').click()")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.includes('***核心段落***')")
    cdp.eval("document.querySelector('.be-fmt-btn[data-fmt=\"math\"]').click()")
    wait_for(cdp, "document.querySelectorAll('.block-live-preview math').length >= 1")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"cancel\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box')")

    # 3. .docx paragraph with ⟦公式1⟧ protects placeholder from B split (B3) and .docx table hides add/del & saves $|x|$ (B1/B2)
    docx_tbl = work_dir / "table_fmt_sample.docx"
    W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    with zipfile.ZipFile(docx_tbl, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr(
            "word/document.xml",
            f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>'
            f'<w:p><w:r><w:t>Word公式段 </w:t></w:r><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath><w:r><w:t> 结束。</w:t></w:r></w:p>'
            f'<w:tbl><w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr>'
            f'<w:tr><w:tc><w:p><w:r><w:t>误差</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>0.12</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
            f'</w:body></w:document>',
        )
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_tbl))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'table_fmt_sample.docx' && document.querySelectorAll('.paper-block').length >= 2")
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('[data-act=\"toggle-wysiwyg-mode\"]')) && Boolean(document.querySelector('.be-fmt-btn[data-fmt=\"sup\"]')) && Boolean(document.querySelector('.be-fmt-btn[data-fmt=\"math\"]'))")
    cdp.eval("document.querySelector('[data-act=\"toggle-wysiwyg-mode\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-ta').classList.contains('hidden')")
    cdp.eval("""(() => {
      const ta = document.querySelector('.block-editor-ta');
      const phPos = ta.value.indexOf('⟦公式1⟧');
      ta.focus();
      ta.setSelectionRange(phPos + 2, phPos + 2);
      document.querySelector('.be-fmt-btn[data-fmt="bold"]').click();
    })()""")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.includes('⟦公式1⟧<b>')")
    cdp.eval("document.querySelector('.be-fmt-btn[data-fmt=\"sup\"]').click()")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.includes('<sup>') && document.querySelectorAll('.block-live-preview sup').length >= 1")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"cancel\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box')")

    cdp.eval("document.querySelector('.paper-block.paper-type-table').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-table-visual')) && !document.querySelector('.be-tbl-btns')")
    cdp.eval("""(() => {
      const c = document.querySelector('.be-tbl-cell[data-row="1"][data-col="1"]');
      c.value = '$|x|=0.05$';
      c.dispatchEvent(new Event('input', { bubbles: true }));
    })()""")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"done\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.querySelector('.paper-table').textContent.includes('0.05')")
    print("TABLE_EDITOR_AND_FMT_BAR_E2E_PASSED")


def verify_scroll_sync(cdp, work_dir):
    long_a = work_dir / "scroll_sync_a.md"
    paras = ["# 长文档滚动同步测试\n"]
    for i in range(1, 28):
        paras.append(f"## 1.{i} 章节段落 {i}\n\n" + ("这是用于验证纸面视图与源码视图双向滚动同步的示例学术文本内容，确保切换视图后不丢失当前阅读位置。" * 4) + "\n")
    long_a.write_text("\n".join(paras), encoding="utf-8")
    long_b = work_dir / "scroll_sync_b.md"
    paras_b = ["# 另一篇多屏长文档\n"]
    for i in range(1, 22):
        paras_b.append(f"## 2.{i} 对照章节 {i}\n\n" + ("切换新文档时应自动将滚动条归零，即使新文档本身也超过多屏高度。" * 4) + "\n")
    long_b.write_text("\n".join(paras_b), encoding="utf-8")

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(long_a))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'scroll_sync_a.md' && document.getElementById('paperCanvas').scrollHeight > document.getElementById('paperCanvas').clientHeight + 400")

    target_top = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const t = Math.round((sc.scrollHeight - sc.clientHeight) * 0.45);
      sc.scrollTop = t;
      return sc.scrollTop;
    })()""")
    assert target_top and target_top > 200, f"Unexpected paper scrollTop: {target_top}"

    # 1. paper -> edit (proportional sync) -> paper (exact restore when user did not scroll edit)
    cdp.eval("document.getElementById('btnModeEdit').click()")
    wait_for(cdp, "document.getElementById('editorView').classList.contains('active') && document.getElementById('mdEditor').scrollHeight > document.getElementById('mdEditor').clientHeight && document.getElementById('mdEditor').scrollTop > 50")
    cdp.eval("document.getElementById('btnModePaper').click()")
    wait_for(cdp, f"document.getElementById('paperView').classList.contains('active') && Math.abs(document.getElementById('paperCanvas').scrollTop - {int(target_top)}) <= 25")

    # 2. edit scrolled near bottom -> paper follows proportionally -> back to edit without scrolling preserves exact editTop
    cdp.eval("document.getElementById('btnModeEdit').click()")
    wait_for(cdp, "document.getElementById('editorView').classList.contains('active') && document.getElementById('mdEditor').scrollHeight > document.getElementById('mdEditor').clientHeight")
    edit_bot = cdp.eval("""(() => {
      const ed = document.getElementById('mdEditor');
      ed.scrollTop = Math.round((ed.scrollHeight - ed.clientHeight) * 0.85);
      return ed.scrollTop;
    })()""")
    assert edit_bot and edit_bot > 300, f"Unexpected mdEditor scrollTop: {edit_bot}"
    cdp.eval("document.getElementById('btnModePaper').click()")
    wait_for(cdp, f"document.getElementById('paperView').classList.contains('active') && document.getElementById('paperCanvas').scrollTop > {int(target_top) + 150}")
    cdp.eval("document.getElementById('btnModeEdit').click()")
    wait_for(cdp, f"document.getElementById('editorView').classList.contains('active') && Math.abs(document.getElementById('mdEditor').scrollTop - {int(edit_bot)}) <= 25")

    # 3. Real multi-page paper (75%) -> preview auto-jump -> scroll preview to top -> paper follows back to top
    cdp.eval("document.getElementById('btnModePaper').click()")
    wait_for(cdp, "document.getElementById('paperView').classList.contains('active')")
    cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.75);
    })()""")
    cdp.eval("document.getElementById('btnModePreview').click()")
    wait_for(
        cdp,
        "document.getElementById('previewView').classList.contains('active')"
        " && !document.getElementById('btnModePreview').disabled"
        " && document.querySelectorAll('#pagesContainer .page-card').length >= 2"
        " && Array.from(document.querySelectorAll('#pagesContainer .page-img')).every(i => i.complete && i.naturalHeight > 0)"
        " && document.getElementById('pagesContainer').scrollTop > 150",
        timeout_s=45.0,
    )
    pv_toast = cdp.eval("document.getElementById('toast').textContent")
    assert "已定位至第" in pv_toast, f"Expected multi-page jump hint in toast, got: {pv_toast!r}"
    cdp.eval("document.getElementById('pagesContainer').scrollTop = 0")
    cdp.eval("document.getElementById('btnModePaper').click()")
    wait_for(cdp, "document.getElementById('paperView').classList.contains('active') && document.getElementById('paperCanvas').scrollTop <= 50")

    # 4. Opening another scrollable file resets paper scrollTop to 0 (non-trivial: scrollHeight > clientHeight + 400)
    cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.6);
    })()""")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(long_b))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'scroll_sync_b.md' && document.getElementById('paperCanvas').scrollHeight > document.getElementById('paperCanvas').clientHeight + 400 && document.getElementById('paperCanvas').scrollTop === 0")

    # 5. Close file & reopen resets scrollTop cleanly
    cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      sc.scrollTop = 400;
      document.getElementById('btnCloseFile').click();
    })()""")
    wait_for(cdp, "document.getElementById('welcomeView').classList.contains('active')")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(long_b))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'scroll_sync_b.md' && document.getElementById('paperCanvas').scrollTop === 0")
    print("SCROLL_SYNC_E2E_PASSED")


def verify_wysiwyg_and_bookmark_layout(cdp, work_dir):
    md_f = work_dir / "wysiwyg_sample.md"
    md_f.write_text(
        "# 所见即所得直改测试\n\n"
        "在优化问题中引入 $X(\\omega)$、**对偶空间 \\(X^{**}\\)** 与 **bold *italic***，验证 2 * 3 * 4 = 24 与直改。\n\n"
        "单行短段落测试。\n",
        encoding="utf-8",
    )
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(md_f))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'wysiwyg_sample.md' && document.querySelectorAll('.paper-block').length >= 3")

    # 1. Bookmark ribbon below paragraph under compact 1-line preset (academic-en-default): neutral wording & zero overlap
    cdp.eval("""(() => {
      const sel = document.getElementById('presetSelect');
      window.__prevPresetId = sel.value;
      if (Array.from(sel.options).some(o => o.value === 'academic-en-default')) {
        sel.value = 'academic-en-default';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()""")
    cdp.eval("document.querySelectorAll('.paper-block')[2].querySelector('.blk-bm-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('.bm-ribbon'))")
    cdp.eval("document.querySelector('.bm-ribbon .bm-btn-note').click()")
    wait_for(cdp, "Boolean(document.querySelector('.bm-note-input'))")
    bm_chk = cdp.eval("""(() => {
      const b2 = document.querySelectorAll('.paper-block')[2];
      const rib = b2.querySelector('.bm-ribbon');
      const h2 = b2.querySelector('.block-hover-tag');
      const bmBtn = b2.querySelector('.blk-bm-btn');
      const inp = b2.querySelector('.bm-note-input');
      const rr = rib.getBoundingClientRect();
      const r2 = h2.getBoundingClientRect();
      return {
        txt: rib.innerText,
        btnTitle: bmBtn ? bmBtn.title : '',
        ph: inp ? inp.placeholder : '',
        noOverlapSame: r2.bottom <= rr.top + 1 || r2.left >= rr.right - 1,
        hoverHiddenOnNoteFocus: parseFloat(getComputedStyle(h2).opacity) === 0,
      };
    })()""")
    for s in (bm_chk["txt"], bm_chk["btnTitle"], bm_chk["ph"]):
        assert "明天" not in s and "昨天" not in s and "今天" not in s, bm_chk
    assert "上次改到这里" in bm_chk["txt"] and bm_chk["noOverlapSame"] and bm_chk["hoverHiddenOnNoteFocus"], bm_chk
    cdp.eval("document.querySelector('.bm-ribbon .bm-btn-clear').click()")
    wait_for(cdp, "!document.querySelector('.bm-ribbon')")
    cdp.eval("""(() => {
      const sel = document.getElementById('presetSelect');
      if (window.__prevPresetId) { sel.value = window.__prevPresetId; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    })()""")

    # 2. Double-click Markdown paragraph -> opens directly in WYSIWYG mode with clickable Cambria Math chips
    cdp.eval("document.querySelectorAll('.paper-block')[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(
        cdp,
        "Boolean(document.querySelector('.be-wysiwyg-surface[contenteditable=\"true\"]'))"
        " && document.querySelector('.block-editor-ta').classList.contains('hidden')"
        " && document.querySelector('.block-live-preview').classList.contains('hidden')"
        " && document.querySelectorAll('.be-wysiwyg-surface .wys-math-chip math').length >= 2",
    )
    # 2a. Insert new math chip via ∑ then press Escape -> placeholder $x$ must be removed cleanly (Important 5)
    cdp.eval("document.querySelector('.be-fmt-btn[data-fmt=\"math\"]').click()")
    wait_for(cdp, "Boolean(document.querySelector('.wys-math-pop:not(.hidden) .wys-mp-input')) && document.querySelector('.wys-mp-input').value === 'x'")
    cdp.eval("document.querySelector('.wys-mp-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "document.querySelector('.wys-math-pop').classList.contains('hidden') && !document.querySelector('.block-editor-ta').value.includes('$x$')")

    # 2b. Click first math chip -> miniature LaTeX popover -> edit to X(\omega, t) -> capture visual screenshot -> commit
    cdp.eval("document.querySelector('.be-wysiwyg-surface .wys-math-chip').click()")
    wait_for(cdp, "Boolean(document.querySelector('.wys-math-pop:not(.hidden) .wys-mp-input')) && document.querySelector('.wys-mp-input').value.includes('omega')")
    cdp.eval("""(() => {
      const inp = document.querySelector('.wys-mp-input');
      inp.value = 'X(\\\\omega, t)';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()""")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.includes('$X(\\\\omega, t)$')")
    time.sleep(0.2)
    cdp.shot(SHOT_DIR / "16_wysiwyg_inline_editor.png")
    cdp.eval("document.querySelector('.wys-math-pop .be-primary').click()")
    wait_for(cdp, "document.querySelector('.wys-math-pop').classList.contains('hidden')")
    # 2c. Format plain text '直改' inside WYSIWYG with B button, and verify partial toggle on 'bold' does not emit nested **
    cdp.eval("""(() => {
      const surf = document.querySelector('.be-wysiwyg-surface');
      const w = document.createTreeWalker(surf, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const idx = n.nodeValue.indexOf('直改');
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(n, idx); r.setEnd(n, idx + 2);
          const sel = window.getSelection();
          sel.removeAllRanges(); sel.addRange(r);
          break;
        }
      }
      document.querySelector('.be-fmt-btn[data-fmt="bold"]').click();
    })()""")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value.includes('**直改**')")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"save\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.getElementById('dirtyDot').classList.contains('hidden')")
    disk_md = md_f.read_text(encoding="utf-8")
    assert "$X(\\omega, t)$" in disk_md and "**对偶空间 \\(X^{**}\\)**" in disk_md and "**bold *italic***" in disk_md and "2 * 3 * 4 = 24" in disk_md and "**直改**" in disk_md, disk_md

    # 3. Double-click Markdown heading -> edits rendered paper-h1 without exposing '# ' and preserves '# ' on save
    cdp.eval("document.querySelector('.paper-block.paper-type-heading').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-wysiwyg-surface.paper-h1')) && !document.querySelector('.be-wysiwyg-surface.paper-h1').textContent.startsWith('#')")
    cdp.eval("""(() => {
      const s = document.querySelector('.be-wysiwyg-surface.paper-h1');
      s.textContent = '所见即所得直改标题';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()""")
    wait_for(cdp, "document.querySelector('.block-editor-ta').value === '# 所见即所得直改标题'")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"save\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.getElementById('dirtyDot').classList.contains('hidden')")
    assert md_f.read_text(encoding="utf-8").startswith("# 所见即所得直改标题"), md_f.read_text(encoding="utf-8")

    # 4. .docx Word-style formula box: inline OMML edit + ribbon + insert new inline math + display equation table edit
    docx_w = work_dir / "wysiwyg_docx.docx"
    W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    with zipfile.ZipFile(docx_w, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:t>关键参数 </w:t></w:r><m:oMath><m:r><m:t>y=2x</m:t></m:r></m:oMath><w:r><w:t> 与 </w:t></w:r><m:oMath><m:r><m:t>z=3</m:t></m:r></m:oMath><w:r><w:t> 实测有效。</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><m:oMathPara><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></m:oMathPara></w:p></w:tc><w:tc><w:p><w:r><w:t>(2-9)</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_w))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'wysiwyg_docx.docx' && document.querySelectorAll('.paper-block').length >= 2")
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "document.querySelectorAll('.be-wysiwyg-surface .wys-docx-math-chip math').length === 2")
    cdp.eval("document.querySelector('.be-wysiwyg-surface .wys-docx-math-chip').click()")
    wait_for(cdp, "Boolean(document.querySelector('.wys-math-pop:not(.hidden) .wys-mp-input')) && Boolean(document.querySelector('.wys-math-pop .wys-mp-ribbon')) && document.activeElement === document.querySelector('.wys-math-pop .wys-mp-input')")
    cdp.eval("document.querySelector('.wys-math-pop .wys-mp-sym-more')?.click()")
    time.sleep(0.18)
    cdp.shot(SHOT_DIR / "18_docx_inline_formula_box.png")
    cdp.eval("""(() => {
      const inp = document.querySelector('.wys-math-pop .wys-mp-input');
      inp.value = '\\\\frac{\\\\alpha}{\\\\beta} + x^2';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.wys-math-pop .wys-mp-acts .be-primary').click();
    })()""")
    wait_for(cdp, "document.querySelector('.wys-math-pop').classList.contains('hidden') && Boolean(document.querySelector('.be-wysiwyg-surface .wys-docx-math-chip mfrac'))")
    # Save WITHOUT changing surrounding text (val === blk.raw!) -> must persist updated OMML while keeping ⟦公式2⟧ intact
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"done\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && Boolean(document.querySelector('.paper-block.paper-type-paragraph mfrac'))")
    with zipfile.ZipFile(docx_w, "r") as z:
        dxml = z.read("word/document.xml").decode("utf-8")
        assert "<m:f>" in dxml and "z=3" in dxml, f"Expected updated <m:f> and intact z=3 in docx: {dxml[:400]}"
    # Insert brand-new inline OMML formula via ∑ and click 「完成」 directly while popover is open (auto-flush, zero stray token!)
    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-fmt-btn[data-fmt=\"math\"]'))")
    cdp.eval("document.querySelector('.be-fmt-btn[data-fmt=\"math\"]').click()")
    wait_for(cdp, "Boolean(document.querySelector('.wys-math-pop:not(.hidden) .wys-mp-input'))")
    cdp.eval("""(() => {
      const inp = document.querySelector('.wys-math-pop .wys-mp-input');
      inp.value = 'g(r) \\\\in [0,1]';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.block-editor-bar [data-act="done"]').click();
    })()""")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.querySelectorAll('.paper-block.paper-type-paragraph .paper-math-inline math').length === 3")
    with zipfile.ZipFile(docx_w, "r") as z:
        dxml_ins = z.read("word/document.xml").decode("utf-8")
        assert "⟦粘贴公式" not in dxml_ins and dxml_ins.count("<m:oMath") >= 4, f"Stray token or missing inserted oMath: {dxml_ins[:500]}"
    # Double-click display equation table (2-9) -> Word-style display formula editor preserves (2-9)
    cdp.eval("document.querySelector('.paper-block.paper-type-math').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-docx-math-editor .be-math-ta')) && document.querySelector('.be-math-tag-pill')?.textContent.includes('(2-9)') && Boolean(document.querySelector('.be-docx-math-editor .wys-mp-ribbon'))")
    time.sleep(0.18)
    cdp.shot(SHOT_DIR / "19_docx_display_formula_box.png")
    cdp.eval("""(() => {
      const ta = document.querySelector('.be-docx-math-editor .be-math-ta');
      ta.value = '\\\\sum_{i=1}^{N} g_i = 1';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.block-editor-bar [data-act="done"]').click();
    })()""")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.querySelector('.paper-block.paper-type-math .paper-math-tag')?.textContent === '(2-9)' && (document.querySelector('.paper-block.paper-type-math math')?.textContent || '').includes('∑')")
    with zipfile.ZipFile(docx_w, "r") as z:
        dxml2 = z.read("word/document.xml").decode("utf-8")
        assert "<m:nary>" in dxml2 and "(2-9)" in dxml2, f"Expected updated <m:nary> and preserved (2-9): {dxml2[:500]}"
    print("WYSIWYG_AND_BOOKMARK_LAYOUT_E2E_PASSED")


def verify_image_lightbox(cdp, work_dir):
    # Academic Image Lightbox: click figure -> zoom/rotate/1:1/fit -> screenshot -> Esc close
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(SAMPLE_MD))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'sample_thesis.md' && Boolean(document.querySelector('.paper-img')) && document.querySelector('.paper-img').naturalWidth > 0")
    cdp.eval("document.querySelector('.paper-img').click()")
    wait_for(cdp, "Boolean(document.getElementById('ppImageLightbox')) && !document.getElementById('ppImageLightbox').classList.contains('hidden') && Boolean(document.querySelector('.pp-lb-img')?.naturalWidth > 0)")
    z0 = cdp.eval("document.querySelector('.pp-lb-zoom-label')?.textContent || ''")
    cdp.eval("document.querySelector('#ppImageLightbox [data-act=\"zoom-in\"]').click()")
    wait_for(cdp, f"(document.querySelector('.pp-lb-zoom-label')?.textContent || '') !== {json.dumps(z0)}")
    time.sleep(0.18)
    cdp.shot(SHOT_DIR / "20_image_lightbox.png")
    cdp.eval("document.querySelector('#ppImageLightbox [data-act=\"rotate\"]').click()")
    wait_for(cdp, "(document.querySelector('.pp-lb-img-wrap')?.style.transform || '').includes('rotate(90deg)')")
    cdp.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
    wait_for(cdp, "document.getElementById('ppImageLightbox').classList.contains('hidden')")
    bad_open = cdp.eval("""(() => {
      const res = {
        js: window.PaperPaneLightbox.open('javascript:alert(1)'),
        blobJs: window.PaperPaneLightbox.open('blob:javascript:alert(1)'),
        htmlData: window.PaperPaneLightbox.open('data:text/html,<script>alert(1)</script>'),
        fileUrl: window.PaperPaneLightbox.open({ src: 'file:///C:/Windows/win.ini' }),
        protoRel: window.PaperPaneLightbox.open({ items: [{ src: '//evil.example/a.png' }] }),
        hiddenAfterBad: document.getElementById('ppImageLightbox').classList.contains('hidden'),
        sidecarBlob: window.PaperPaneLightbox.open('blob:sidecar://md-word-preview/00000000-0000-0000-0000-000000000001'),
        vscodeBlob: window.PaperPaneLightbox.open('blob:vscode-webview://abc123/00000000-0000-0000-0000-000000000002'),
      };
      window.PaperPaneLightbox.close();
      res.hiddenEnd = document.getElementById('ppImageLightbox').classList.contains('hidden');
      return res;
    })()""")
    assert bad_open == {
        "js": False, "blobJs": False, "htmlData": False, "fileUrl": False, "protoRel": False,
        "hiddenAfterBad": True, "sidecarBlob": True, "vscodeBlob": True, "hiddenEnd": True,
    }, bad_open
    print("IMAGE_LIGHTBOX_E2E_PASSED")


def verify_drag_reorder_blocks(cdp, work_dir):
    # 1. .md real PointerEvent drag reorder (丙段 -> before 甲段) + Ctrl+Z undo
    md_d = work_dir / "drag_reorder_test.md"
    md_d.write_text("甲段内容。\n\n乙段内容。\n\n丙段内容。\n", encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(md_d))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'drag_reorder_test.md' && document.querySelectorAll('.paper-block.paper-type-paragraph .blk-drag-handle').length === 3")
    assert not cdp.eval("Boolean(document.querySelector('.paper-block[draggable=\"true\"]'))"), "Must NOT set draggable=true on .paper-block!"
    sel_drag = cdp.eval("""(() => {
      const p = document.querySelector('.paper-block.paper-type-paragraph .paper-p');
      p.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
      window.dispatchEvent(new Event('dragenter', { bubbles: true, cancelable: true }));
      window.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
      const hiddenDuring = document.getElementById('dropOverlay').classList.contains('hidden');
      p.dispatchEvent(new Event('dragend', { bubbles: true, cancelable: true }));
      return { hiddenDuring };
    })()""")
    assert sel_drag["hiddenDuring"] is True, sel_drag
    md_drag = cdp.eval("""(() => {
      const blks = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
      const srcH = blks[2].querySelector('.blk-drag-handle');
      const sr = srcH.getBoundingClientRect(), tr = blks[0].getBoundingClientRect();
      const sx = sr.left + sr.width / 2, sy = sr.top + sr.height / 2;
      const tx = tr.left + 20, ty = tr.top + tr.height * 0.25;
      srcH.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 1, clientX: sx, clientY: sy }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 1, clientX: tx, clientY: ty }));
      const st = {
        hasGhost: Boolean(document.querySelector('.pp-drag-ghost')),
        hasInd: Boolean(document.querySelector('.pp-drop-indicator') && document.querySelector('.pp-drop-indicator').style.display !== 'none'),
        dropHidden: document.getElementById('dropOverlay').classList.contains('hidden'),
      };
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, buttons: 0, pointerId: 1, clientX: tx, clientY: ty }));
      return st;
    })()""")
    assert md_drag["hasGhost"] and md_drag["hasInd"] and md_drag["dropHidden"], md_drag
    wait_for(cdp, "!document.querySelector('.pp-drag-ghost') && document.getElementById('dirtyDot').classList.contains('hidden') && Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-p')).map(p => p.textContent.trim()).join('|') === '丙段内容。|甲段内容。|乙段内容。'")
    moved_md = md_d.read_text(encoding="utf-8")
    assert moved_md.index("丙段内容。") < moved_md.index("甲段内容。") < moved_md.index("乙段内容。"), moved_md
    cdp.eval("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))")
    wait_for(cdp, "document.getElementById('dirtyDot').classList.contains('hidden') && Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-p')).map(p => p.textContent.trim()).join('|') === '甲段内容。|乙段内容。|丙段内容。'")
    undone_md = md_d.read_text(encoding="utf-8")
    assert undone_md.index("甲段内容。") < undone_md.index("乙段内容。") < undone_md.index("丙段内容。"), undone_md

    # 1b. .md upward drag-merge (丙段 -> center 50% of 甲段 => append, leaving 乙段 untouched) + Ctrl+Z
    def _drag_center(from_i, to_i, pid):
        return cdp.eval(f"""(() => {{
          const blks = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
          const srcH = blks[{from_i}].querySelector('.blk-drag-handle');
          const sr = srcH.getBoundingClientRect(), tr = blks[{to_i}].getBoundingClientRect();
          const sx = sr.left + sr.width / 2, sy = sr.top + sr.height / 2;
          const tx = tr.left + 20, ty = tr.top + tr.height * 0.50;
          srcH.dispatchEvent(new PointerEvent('pointerdown', {{ bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: {pid}, clientX: sx, clientY: sy }}));
          window.dispatchEvent(new PointerEvent('pointermove', {{ bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: {pid}, clientX: tx, clientY: ty }}));
          const ghost = document.querySelector('.pp-drag-ghost');
          const ind = document.querySelector('.pp-drop-indicator');
          const st = {{
            mergeTarget: blks[{to_i}].classList.contains('is-merge-drop-target'),
            ghostMerge: Boolean(ghost && ghost.classList.contains('is-merge-mode')),
            ghostText: ghost ? ghost.textContent : '',
            indHidden: Boolean(!ind || ind.style.display === 'none'),
            dropHidden: document.getElementById('dropOverlay').classList.contains('hidden'),
          }};
          window.dispatchEvent(new PointerEvent('pointerup', {{ bubbles: true, cancelable: true, button: 0, buttons: 0, pointerId: {pid}, clientX: tx, clientY: ty }}));
          return st;
        }})()""")

    up_m = _drag_center(2, 0, 3)
    assert up_m["mergeTarget"] and up_m["ghostMerge"] and up_m["indHidden"] and up_m["dropHidden"] and "末尾" in up_m["ghostText"], up_m
    wait_for(cdp, "!document.querySelector('.is-merge-drop-target') && document.getElementById('dirtyDot').classList.contains('hidden') && Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-p')).map(p => p.textContent.trim()).join('|') === '甲段内容。丙段内容。|乙段内容。'")
    up_disk = md_d.read_text(encoding="utf-8")
    assert "甲段内容。丙段内容。" in up_disk and "乙段内容。" in up_disk, up_disk
    cdp.eval("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))")
    wait_for(cdp, "document.getElementById('dirtyDot').classList.contains('hidden') && Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-p')).map(p => p.textContent.trim()).join('|') === '甲段内容。|乙段内容。|丙段内容。'")

    # 1c. .md downward drag-merge (甲段 -> center 50% of 乙段 => prepend)
    dn_m = _drag_center(0, 1, 4)
    assert dn_m["mergeTarget"] and dn_m["ghostMerge"] and dn_m["indHidden"] and dn_m["dropHidden"] and "开头" in dn_m["ghostText"], dn_m
    wait_for(cdp, "document.getElementById('dirtyDot').classList.contains('hidden') && Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-p')).map(p => p.textContent.trim()).join('|') === '甲段内容。乙段内容。|丙段内容。'")
    dn_disk = md_d.read_text(encoding="utf-8")
    assert "甲段内容。乙段内容。" in dn_disk and "丙段内容。" in dn_disk, dn_disk

    # 1d. .md tight-layout regression: moving intervening heading out of "P1\n\n# H2\nP3" must NOT fuse P1 & P3
    md_tight = work_dir / "drag_tight_layout.md"
    md_tight.write_text("P1段落。\n\n# H2标题\nP3段落。\n", encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(md_tight))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'drag_tight_layout.md' && document.querySelectorAll('.paper-block').length === 3")
    cdp.eval("""(() => {
      const blks = Array.from(document.querySelectorAll('.paper-block'));
      const srcH = blks[1].querySelector('.blk-drag-handle');
      const sr = srcH.getBoundingClientRect(), tr = blks[0].getBoundingClientRect();
      srcH.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 6, clientX: sr.left + sr.width / 2, clientY: sr.top + sr.height / 2 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 6, clientX: tr.left + 20, clientY: tr.top + tr.height * 0.2 }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, buttons: 0, pointerId: 6, clientX: tr.left + 20, clientY: tr.top + tr.height * 0.2 }));
    })()""")
    wait_for(cdp, "document.getElementById('dirtyDot').classList.contains('hidden') && document.querySelectorAll('.paper-block').length === 3 && document.querySelectorAll('.paper-block')[0].classList.contains('paper-type-heading')")
    tight_disk = md_tight.read_text(encoding="utf-8")
    assert "P1段落。\n\nP3段落。" in tight_disk and tight_disk.startswith("# H2标题\n\nP1段落。"), repr(tight_disk)

    # 2. .docx real PointerEvent drag reorder preserving native inline <m:oMath>
    docx_d = work_dir / "drag_reorder_docx.docx"
    W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    with zipfile.ZipFile(docx_d, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body><w:p><w:r><w:t>上段</w:t></w:r><m:oMath><m:r><m:t>u=1</m:t></m:r></m:oMath></w:p><w:p><w:r><w:t>下段</w:t></w:r><m:oMath><m:r><m:t>v=2</m:t></m:r></m:oMath></w:p></w:body></w:document>')
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_d))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'drag_reorder_docx.docx' && document.querySelectorAll('.paper-block.paper-type-paragraph .blk-drag-handle').length === 2")
    docx_drag = cdp.eval("""(() => {
      const blks = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
      const srcH = blks[1].querySelector('.blk-drag-handle');
      const sr = srcH.getBoundingClientRect(), tr = blks[0].getBoundingClientRect();
      const sx = sr.left + sr.width / 2, sy = sr.top + sr.height / 2;
      const tx = tr.left + 20, ty = tr.top + tr.height * 0.25;
      srcH.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 2, clientX: sx, clientY: sy }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 2, clientX: tx, clientY: ty }));
      const st = { hasGhost: Boolean(document.querySelector('.pp-drag-ghost')), dropHidden: document.getElementById('dropOverlay').classList.contains('hidden') };
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, buttons: 0, pointerId: 2, clientX: tx, clientY: ty }));
      return st;
    })()""")
    assert docx_drag["hasGhost"] and docx_drag["dropHidden"], docx_drag
    wait_for(cdp, "Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-math-inline math')).map(m => (m.textContent || '').replace(/\\s+/g, '')).join('|') === 'v=2|u=1'")
    with zipfile.ZipFile(docx_d, "r") as z:
        body = ET.fromstring(z.read("word/document.xml")).find(f"{{{W}}}body")
        paras = body.findall(f"{{{W}}}p")
        assert len(paras) == 2 and len(paras[0].findall(f".//{{{M}}}oMath")) == 1 and len(paras[1].findall(f".//{{{M}}}oMath")) == 1
        assert "v=2" in "".join(paras[0].itertext()) and "u=1" in "".join(paras[1].itertext())

    # 2b. .docx downward drag-merge (idx 0 v=2 -> center 50% of idx 1 u=1 => prepend into 1 <w:p> with v=2 first, u=1 second)
    docx_m = _drag_center(0, 1, 5)
    assert docx_m["mergeTarget"] and docx_m["ghostMerge"] and docx_m["indHidden"] and docx_m["dropHidden"] and "开头" in docx_m["ghostText"], docx_m
    wait_for(cdp, "document.querySelectorAll('.paper-block.paper-type-paragraph').length === 1 && Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph .paper-math-inline math')).map(m => (m.textContent || '').replace(/\\s+/g, '')).join('|') === 'v=2|u=1'")
    with zipfile.ZipFile(docx_d, "r") as z:
        body = ET.fromstring(z.read("word/document.xml")).find(f"{{{W}}}body")
        paras = body.findall(f"{{{W}}}p")
        assert len(paras) == 1 and len(paras[0].findall(f".//{{{M}}}oMath")) == 2
        joined = "".join(paras[0].itertext())
        assert "v=2" in joined and "u=1" in joined and joined.index("v=2") < joined.index("u=1"), joined
    print("DRAG_REORDER_E2E_PASSED")


def verify_scroll_anchor_stability(cdp, work_dir, base_url):
    doc = work_dir / "anchor_stability.md"
    parts = ["# 视口锚点防偏移测试\n", "首段用于接收上方 AI 提案卡片，验证下方阅读区不发生位移。\n"]
    for i in range(1, 26):
        parts.append(f"## 1.{i} 章节 {i}\n\n" + (f"第 {i} 节稳定锚点验证正文内容，用于检测推送更新、自我编辑提交及刷新页面后的像素级位置保持。" * 3) + "\n")
    doc.write_text("\n".join(parts), encoding="utf-8")

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'anchor_stability.md' && document.querySelectorAll('.paper-block').length >= 30 && document.querySelectorAll('.paper-page-break').length >= 1")

    # Scroll to mid-document (block index 24) and capture its viewport top offset
    before = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const target = document.querySelector('.paper-block[data-idx="24"]');
      sc.scrollTop = Math.max(0, Math.round(target.offsetTop - 90));
      const sr = sc.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      return { top: Math.round(tr.top - sr.top), scrollTop: sc.scrollTop, txt: target.innerText.slice(0, 16) };
    })()""")
    assert before["scrollTop"] > 400, before

    # 1. Push an AI proposal onto block 1 (FAR ABOVE current viewport) -> block 24 must NOT shift!
    sub_req = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(doc), "targetKind": "block",
            "baseText": "首段用于接收上方 AI 提案卡片，验证下方阅读区不发生位移。",
            "proposedText": "首段已被 AI 推送扩展为更长的新版本，用来制造上方高度突变并验证下方阅读段落保持纹丝不动。",
            "rationale": "验证上方推送提案卡片时不造成视口偏移",
            "workerLabel": "主对话",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(sub_req, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "document.querySelectorAll('.prop-review-card').length >= 1")
    time.sleep(0.25)
    after_push = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const target = document.querySelector('.paper-block[data-idx="24"]');
      return { top: Math.round(target.getBoundingClientRect().top - sc.getBoundingClientRect().top), scrollTop: sc.scrollTop };
    })()""")
    assert after_push["scrollTop"] > before["scrollTop"] + 30, f"Expected scrollTop compensation above viewport: before={before} after={after_push}"
    assert abs(after_push["top"] - before["top"]) <= 8, f"Proposal push shifted viewport! before={before} after={after_push}"

    # 2. Self-edit & commit block 24 mid-document -> viewport must NOT jump after '完成' + re-pagination!
    cdp.eval("document.querySelector('.paper-block[data-idx=\"24\"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-wysiwyg-surface'))")
    cdp.eval("""(() => {
      const s = document.querySelector('.be-wysiwyg-surface');
      s.appendChild(document.createTextNode('（已自改验证）'));
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()""")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"done\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.getElementById('dirtyDot').classList.contains('hidden')")
    time.sleep(0.25)
    after_edit = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const target = document.querySelector('.paper-block[data-idx="24"]');
      return { top: Math.round(target.getBoundingClientRect().top - sc.getBoundingClientRect().top), scrollTop: sc.scrollTop };
    })()""")
    assert abs(after_edit["top"] - before["top"]) <= 12, f"Self-edit commit shifted viewport! before={before} after={after_edit}"

    # 3. Full Page.reload -> restores exact reading block & scroll offset (with proposal mounted)!
    cdp.eval("window.__ANCHOR_RELOAD_MARK = 1")
    cdp.send("Page.reload")
    wait_for(
        cdp,
        "window.__ANCHOR_RELOAD_MARK !== 1"
        " && document.getElementById('fileNameLabel')?.textContent === 'anchor_stability.md'"
        " && document.querySelectorAll('.paper-page-break').length >= 1"
        " && document.querySelectorAll('.prop-review-card').length >= 1"
        " && (document.getElementById('paperCanvas')?.scrollTop || 0) > 300",
    )
    time.sleep(0.25)
    after_reload = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const target = document.querySelector('.paper-block[data-idx="24"]');
      return { top: Math.round(target.getBoundingClientRect().top - sc.getBoundingClientRect().top), scrollTop: sc.scrollTop };
    })()""")
    assert abs(after_reload["top"] - before["top"]) <= 18, f"Page reload shifted viewport! before={before} after={after_reload}"

    # 4. Immediate Alt+J proposal jump inside reload anchor-lock window must NOT snap back!
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', code: 'KeyJ', altKey: true, bubbles: true }))")
    wait_for(cdp, "document.getElementById('paperCanvas').scrollTop < 350")
    time.sleep(0.35)
    assert cdp.eval("document.getElementById('paperCanvas').scrollTop < 350"), "Explicit Alt+J jump snapped back!"

    # 5. Populated sessionStorage cleared on closeCurrentFile() -> reopen starts at 0; corrupt JSON tolerated
    cdp.eval("document.getElementById('paperCanvas').scrollTop = 600")
    time.sleep(0.35)
    assert cdp.eval("Object.keys(sessionStorage).some(k => k.startsWith('wp_scroll_v1::'))"), "Expected persisted scroll entry"
    cdp.eval("document.getElementById('btnCloseFile').click()")
    wait_for(cdp, "document.getElementById('welcomeView').classList.contains('active')")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'anchor_stability.md' && document.getElementById('paperCanvas').scrollTop === 0")
    cdp.eval(f"sessionStorage.setItem('wp_scroll_v1::' + {json.dumps(str(doc).lower())}, '{{corrupt-json')")
    cdp.eval("window.__CORRUPT_RELOAD_MARK = 1")
    cdp.send("Page.reload")
    wait_for(cdp, "window.__CORRUPT_RELOAD_MARK !== 1 && document.getElementById('fileNameLabel')?.textContent === 'anchor_stability.md'")
    print("SCROLL_ANCHOR_STABILITY_E2E_PASSED")


def verify_a4_visual_pagination(cdp, work_dir):
    doc = work_dir / "a4_pagination_sample.md"
    parts = [
        "# 多页 A4 视觉分页测试\n",
        "本章节用于验证纸面视图按学校规范自动切分为独立 A4 纸张卡片，并在跨页边界处正确保护表题与表格不被拆散。\n",
    ]
    for i in range(1, 12):
        parts.append(f"## 2.{i} 建模推导第 {i} 节\n\n" + (f"第 {i} 节示例学术论述内容，包含行内公式 $\\alpha_{i} + \\beta_{i} = 1$ 与正文段落排版测试。" * 4) + "\n")
    parts.append(
        "表 2-1 不同算法定量指标对比\n\n"
        "| 方法 | 相对误差 | 相关系数 | 耗时 (ms) |\n"
        "| :---: | :---: | :---: | :---: |\n"
        "| 基线方法 A | 0.284 | 0.861 | 19.2 |\n"
        "| 基线方法 B | 0.251 | 0.884 | 21.5 |\n"
        "| 迭代方法 C | 0.219 | 0.905 | 17.8 |\n"
        "| 迭代方法 D | 0.193 | 0.922 | 16.4 |\n"
        "| 混合方法 E | 0.171 | 0.939 | 14.9 |\n"
        "| 混合方法 F | 0.158 | 0.948 | 13.1 |\n"
        "| 改进方法 G | 0.142 | 0.958 | 11.4 |\n\n"
        "表 2-1 后紧接的总结段落，验证第二页与后续页码的独立 A4 纸张展示。\n"
    )
    for i in range(12, 20):
        parts.append(f"## 2.{i} 实验分析第 {i} 节\n\n" + (f"第 {i} 节实验结果分析正文，用于延伸至多页并校验页脚页码与分页切换防偏移。" * 4) + "\n")
    doc.write_text("\n".join(parts), encoding="utf-8")

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(
        cdp,
        "document.getElementById('fileNameLabel')?.textContent === 'a4_pagination_sample.md'"
        " && document.querySelectorAll('.paper-page-break').length >= 2"
        " && Boolean(document.querySelector('.paper-final-footer'))"
        " && Boolean(document.querySelector('#paperPageBadge .pb-mode-toggle'))",
    )

    # Verify independent A4 break structure (- 1 - footer, gap label, running header, >180px table caption keep-with-next, no horiz overflow)
    a4_chk = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const brk = document.querySelector('.paper-page-break');
      const foot = brk ? brk.querySelector('.pb-footer')?.textContent.trim() : '';
      const gapLbl = brk ? brk.querySelector('.pb-gap-label')?.textContent.trim() : '';
      const hdr = brk ? brk.querySelector('.pb-header')?.textContent.trim() : '';
      const cap = Array.from(document.querySelectorAll('.paper-block.paper-type-caption')).find(n => n.textContent.includes('表 2-1'));
      const tbl = document.querySelector('.paper-block.paper-type-table');
      return {
        foot,
        gapLbl,
        hdr,
        capPage: cap ? cap.dataset.page : '',
        tblPage: tbl ? tbl.dataset.page : '',
        tblH: tbl ? Math.round(tbl.getBoundingClientRect().height) : 0,
        noHorizOverflow: sc ? (sc.scrollWidth <= sc.clientWidth + 2) : false,
        toggleTxt: document.querySelector('#paperPageBadge .pb-mode-toggle')?.textContent.trim() || '',
      };
    })()""")
    assert a4_chk["foot"] == "- 1 -" and "第 1 页" in a4_chk["gapLbl"] and a4_chk["hdr"], a4_chk
    assert a4_chk["tblH"] > 180 and a4_chk["capPage"] and a4_chk["capPage"] == a4_chk["tblPage"], f"Tall caption+table split across pages: {a4_chk}"
    assert a4_chk["noHorizOverflow"], f"Unexpected horizontal overflow in A4 mode: {a4_chk}"

    # Verify hidden-view paginatePaper guard (Important 3): changing preset while in Source mode must NOT collapse pages or lose scroll
    cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.65);
      window.__preHideTop = sc.scrollTop;
    })()""")
    cdp.eval("document.getElementById('btnModeEdit').click()")
    wait_for(cdp, "document.getElementById('editorView').classList.contains('active')")
    cdp.eval("""(() => {
      const sel = document.getElementById('presetSelect');
      window.__preHidePreset = sel.value;
      const alt = Array.from(sel.options).find(o => o.value !== sel.value);
      if (alt) { sel.value = alt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    })()""")
    time.sleep(0.18)
    cdp.eval("document.getElementById('btnModePaper').click()")
    wait_for(cdp, "document.getElementById('paperView').classList.contains('active') && document.querySelectorAll('.paper-page-break').length >= 2 && document.getElementById('paperCanvas').scrollTop > 500")
    cdp.eval("""(() => {
      const sel = document.getElementById('presetSelect');
      if (window.__preHidePreset) { sel.value = window.__preHidePreset; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    })()""")
    time.sleep(0.12)

    # Scroll cleanly to Page 1 -> Page 2 boundary and capture visual screenshot for inspection
    cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const brk = document.querySelector('.paper-page-break');
      if (sc && brk) sc.scrollTop = Math.max(0, Math.round(brk.offsetTop - 220));
    })()""")
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "17_a4_visual_pagination.png")

    # Toggle A4 -> Continuous -> A4 while preserving current reading block anchor
    before_toggle = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const blk = document.querySelector('.paper-block[data-idx="14"]');
      sc.scrollTop = Math.max(0, Math.round(blk.offsetTop - 100));
      return { top: Math.round(blk.getBoundingClientRect().top - sc.getBoundingClientRect().top) };
    })()""")
    cdp.eval("document.querySelector('#paperPageBadge .pb-mode-toggle').click()")
    wait_for(cdp, "document.querySelectorAll('.paper-page-break').length === 0 && document.querySelector('.paper-page').classList.contains('is-continuous-mode') && localStorage.getItem('pp_a4_paged_v1') === '0'")
    after_cont = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const blk = document.querySelector('.paper-block[data-idx="14"]');
      return { top: Math.round(blk.getBoundingClientRect().top - sc.getBoundingClientRect().top) };
    })()""")
    assert abs(after_cont["top"] - before_toggle["top"]) <= 16, f"A4->Continuous shifted anchor: {before_toggle} vs {after_cont}"

    cdp.eval("document.querySelector('#paperPageBadge .pb-mode-toggle').click()")
    wait_for(cdp, "document.querySelectorAll('.paper-page-break').length >= 2 && !document.querySelector('.paper-page').classList.contains('is-continuous-mode') && localStorage.getItem('pp_a4_paged_v1') === '1'")
    after_a4 = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const blk = document.querySelector('.paper-block[data-idx="14"]');
      return { top: Math.round(blk.getBoundingClientRect().top - sc.getBoundingClientRect().top) };
    })()""")
    assert abs(after_a4["top"] - before_toggle["top"]) <= 16, f"Continuous->A4 shifted anchor: {before_toggle} vs {after_a4}"
    print("A4_VISUAL_PAGINATION_E2E_PASSED")


def verify_seamless_hot_reload(cdp, work_dir):
    doc = work_dir / "hot_reload_edit.md"
    parts = ["# 热更新位置与编辑防打断长文测试\n"]
    for i in range(1, 26):
        parts.append(f"## 1.{i} 小节 {i}\n\n第 {i} 段正文用于验证后台热更新前后展开位置保持一致且不打断当前段落编辑。" * 2 + "\n")
    doc.write_text("\n".join(parts), encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'hot_reload_edit.md' && document.querySelectorAll('.paper-block.paper-type-paragraph').length >= 25 && Boolean(window.__paperPaneHotReload)")
    pre_pos = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const blks = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
      const target = blks[13];
      sc.scrollTop = Math.max(0, Math.round(target.offsetTop - 120));
      const sr = sc.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return { scrollTop: Math.round(sc.scrollTop), relTop: Math.round(tr.top - sr.top) };
    })()""")
    assert pre_pos["scrollTop"] > 400, pre_pos
    wait_for(cdp, "Boolean(document.querySelector('.be-wysiwyg-surface[contenteditable=\"true\"]'))")
    cdp.eval("""(() => {
      const s = document.querySelector('.be-wysiwyg-surface');
      s.textContent = s.textContent + '（正在输入未保存内容）';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      window.__beforeHotReloadToken = 'old_doc_instance';
      sessionStorage.setItem('__mdwp_tok__', 'tok_reload_survive');
      window.__paperPaneHotReload.notifyVersionChange({ bootId: 'sim-new-boot', assetVersion: 'sim-new-ver' });
    })()""")
    time.sleep(0.35)
    during = cdp.eval("""(() => ({
      pending: window.__paperPaneHotReload.isPending(),
      scheduled: window.__paperPaneHotReload.isReloadScheduled(),
      stillOpen: Boolean(document.querySelector('.block-editor-box')),
      taVal: document.querySelector('.block-editor-ta')?.value || '',
      samePage: window.__beforeHotReloadToken === 'old_doc_instance',
    }))()""")
    assert during["pending"] is True and during["scheduled"] is False and during["stillOpen"] is True and during["samePage"] is True and "正在输入未保存内容" in during["taVal"], during

    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"save\"]').click()")
    t_rl = time.time()
    reloaded_ok = False
    while time.time() - t_rl < 12.0:
        try:
            if cdp.eval("window.__beforeHotReloadToken === undefined && window.__WORD_PREVIEW_TOKEN__ === 'tok_reload_survive' && document.getElementById('fileNameLabel')?.textContent === 'hot_reload_edit.md' && document.querySelectorAll('.paper-block.paper-type-paragraph').length >= 25 && (document.querySelectorAll('.paper-block.paper-type-paragraph')[13]?.querySelector('.paper-p')?.textContent || '').includes('正在输入未保存内容')"):
                reloaded_ok = True
                break
        except RuntimeError:
            pass
        time.sleep(0.18)
    assert reloaded_ok, f"Seamless hot-reload did not complete after save! errors={cdp.errors}"
    time.sleep(0.35)
    post_pos = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const blks = Array.from(document.querySelectorAll('.paper-block.paper-type-paragraph'));
      const target = blks[13];
      const sr = sc.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      return { scrollTop: Math.round(sc.scrollTop), relTop: Math.round(tr.top - sr.top) };
    })()""")
    assert post_pos["scrollTop"] > 400 and abs(post_pos["relTop"] - pre_pos["relTop"]) <= 24, f"Scroll position drifted after hot-reload: pre={pre_pos} post={post_pos}"
    cdp.eval("sessionStorage.removeItem('__mdwp_tok__')")
    assert "正在输入未保存内容" in doc.read_text(encoding="utf-8")
    print("SEAMLESS_HOT_RELOAD_E2E_PASSED")


def verify_live_selection_context(cdp, work_dir, base_url):
    doc = work_dir / "live_ctx_sel.md"
    doc.write_text("# 选区上下文测试\n\n目标正文段落包含行内公式 $E=mc^2$ 与待润色句子。\n\n尾段内容。\n", encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'live_ctx_sel.md' && document.querySelectorAll('.paper-block.paper-type-paragraph').length >= 2")
    cdp.eval("""(() => {
      const p = document.querySelector('.paper-block.paper-type-paragraph .paper-p');
      const r = document.createRange();
      r.selectNodeContents(p);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    })()""")
    def _get_ctx():
        with urllib.request.urlopen(f"{base_url}/api/context", timeout=5) as resp:
            return json.loads(resp.read().decode("utf-8"))
    t0 = time.time()
    ctx = None
    while time.time() - t0 < 6.0:
        ctx = _get_ctx()
        c = ctx.get("context") or {}
        if ctx.get("hasLiveContext") and "目标正文段落" in (c.get("selection") or "") and c.get("selectionBlock"):
            break
        time.sleep(0.15)
    c = (ctx or {}).get("context") or {}
    assert ctx and ctx.get("hasLiveContext") and "目标正文段落" in (c.get("selection") or ""), ctx
    sb = c.get("selectionBlock") or {}
    assert "$E=mc^2$" in (sb.get("raw") or "") and sb.get("anchor"), ctx
    assert c.get("viewportBlock") is not None, ctx

    cdp.eval("document.querySelector('.paper-block.paper-type-paragraph').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.be-wysiwyg-surface[contenteditable=\"true\"]'))")
    cdp.eval("""(() => {
      const s = document.querySelector('.be-wysiwyg-surface');
      s.textContent = s.textContent + '【实时草稿】';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()""")
    t1 = time.time()
    while time.time() - t1 < 6.0:
        ctx = _get_ctx()
        eb = (ctx.get("context") or {}).get("editingBlock") or {}
        if "实时草稿" in (eb.get("draftText") or ""):
            break
        time.sleep(0.15)
    assert "实时草稿" in (((ctx.get("context") or {}).get("editingBlock") or {}).get("draftText") or ""), ctx
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"cancel\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box')")
    t2 = time.time()
    while time.time() - t2 < 6.0:
        ctx = _get_ctx()
        if (ctx.get("context") or {}).get("editingBlock") is None:
            break
        time.sleep(0.15)
    assert (ctx.get("context") or {}).get("editingBlock") is None, ctx
    print("LIVE_SELECTION_CONTEXT_E2E_PASSED")


def verify_docx_formula_audit_and_table_math(cdp, work_dir: Path, base_url: str):
    docx_f = work_dir / "docx_formula_audit.docx"
    W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    om_lam = '<m:oMath><m:sSub><m:e><m:r><m:t>λ</m:t></m:r></m:e><m:sub><m:r><m:t>m</m:t></m:r></m:sub></m:sSub></m:oMath>'
    om_cfull_short = '<m:oMath><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>full</m:t></m:r></m:sub></m:sSub></m:oMath>'
    om_g_range = '<m:oMath><m:r><m:t>g∈[0,1]</m:t></m:r></m:oMath>'
    om_cfull = '<m:oMath><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>full</m:t></m:r></m:sub></m:sSub><m:r><m:t>∈ </m:t></m:r><m:sSup><m:e><m:r><m:t>ℝ</m:t></m:r></m:e><m:sup><m:r><m:t>M</m:t></m:r></m:sup></m:sSup></m:oMath>'
    om_cempty = '<m:oMath><m:sSub><m:e><m:r><m:t>C</m:t></m:r></m:e><m:sub><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>empty</m:t></m:r></m:sub></m:sSub><m:r><m:t>∈ </m:t></m:r><m:sSup><m:e><m:r><m:t>ℝ</m:t></m:r></m:e><m:sup><m:r><m:t>M</m:t></m:r></m:sup></m:sSup></m:oMath>'
    om_disp = '<m:oMathPara><m:oMath><m:sSup><m:e><m:r><m:t>a</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup><m:r><m:t>+</m:t></m:r><m:sSup><m:e><m:r><m:t>b</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup><m:r><m:t>=</m:t></m:r><m:sSup><m:e><m:r><m:t>c</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath></m:oMathPara>'
    tbl_xml = (
        '<w:tbl>'
        '<w:tr><w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>符号</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>含义说明</w:t></w:r></w:p></w:tc>'
        '<w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>数学表达</w:t></w:r></w:p></w:tc></w:tr>'
        f'<w:tr><w:tc><w:p>{om_lam}</w:p></w:tc><w:tc><w:p><w:r><w:t>正则化权重系数</w:t></w:r></w:p></w:tc><w:tc><w:p>{om_g_range}</w:p></w:tc></w:tr>'
        f'<w:tr><w:tc><w:p>{om_cfull_short}</w:p></w:tc><w:tc><w:p><w:r><w:t>满载参考测量向量</w:t></w:r></w:p></w:tc><w:tc><w:p>{om_cfull}</w:p></w:tc></w:tr>'
        '</w:tbl>'
    )
    doc_xml = (
        f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>'
        f'{tbl_xml}'
        f'<w:p><w:r><w:t>模型标定采用满载向量 </w:t></w:r>{om_cfull}<w:r><w:t> 与空载向量 </w:t></w:r>{om_cempty}<w:r><w:t> 作为归一化基准。</w:t></w:r></w:p>'
        f'<w:p>{om_disp}</w:p>'
        '</w:body></w:document>'
    )
    with zipfile.ZipFile(docx_f, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", doc_xml)

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_f))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'docx_formula_audit.docx' && document.querySelectorAll('.paper-table math').length >= 2")
    tbl_math_cnt = cdp.eval("document.querySelectorAll('.paper-table math').length")
    assert tbl_math_cnt >= 2, f"Expected >=2 MathML nodes inside .paper-table, got {tbl_math_cnt}"

    with urllib.request.urlopen(f"{base_url}/api/file?path={urllib.parse.quote(str(docx_f), safe='')}", timeout=10) as resp:
        opened = json.loads(resp.read().decode("utf-8"))
    blks = opened["docx"]["blocks"]
    inline_blk = next(b for b in blks if b["type"] == "paragraph")
    math_blk = next(b for b in blks if b["type"] == "math")

    for payload in [
        {
            "mdPath": str(docx_f), "targetKind": "block", "bodyIndex": inline_blk["bodyIndex"],
            "baseText": inline_blk["raw"],
            "proposedText": inline_blk["raw"].replace("⟦公式1⟧", "$C_{\\mathrm{full}}$"),
            "rationale": "将 ⟦公式1⟧ 简化为纯符号 $C_{\\mathrm{full}}$，保留 ⟦公式2⟧ 原公式",
            "workerLabel": "主对话", "ticketId": "F1",
        },
        {
            "mdPath": str(docx_f), "targetKind": "block", "bodyIndex": math_blk["bodyIndex"],
            "baseText": f"$${math_blk['latex']}$$",
            "proposedText": "$$x^2 + y^2 = z^2$$",
            "rationale": "统一独立公式变量符号为 $x^2 + y^2 = z^2$",
            "workerLabel": "主对话", "ticketId": "F2",
        },
    ]:
        req = urllib.request.Request(
            f"{base_url}/api/proposals/submit",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            assert json.loads(resp.read().decode("utf-8"))["ok"]

    wait_for(cdp, "document.querySelectorAll('#paperSheet .prop-review-card').length === 2")
    cards_chk = cdp.eval("""(() => {
      const cards = Array.from(document.querySelectorAll('#paperSheet .prop-review-card'));
      const [cIn, cDisp] = cards;
      return {
        chips: cards.map(c => (c.querySelector('.prop-chip-formula')?.textContent || '').trim()),
        inDelMath: cIn.querySelectorAll('.prop-diff-del math, .prop-diff-del .katex').length,
        inAddMath: cIn.querySelectorAll('.prop-diff-add math, .prop-diff-add .katex').length,
        inHasRawTok: (cIn.querySelector('.prop-diff-rendered')?.textContent || '').includes('⟦公式'),
        dispOldMath: cDisp.querySelectorAll('.prop-math-diff-old math, .prop-math-diff-old .katex').length,
        dispNewMath: cDisp.querySelectorAll('.prop-math-diff-new math, .prop-math-diff-new .katex').length,
      };
    })()""")
    assert len(cards_chk["chips"]) == 2 and all("公式审计" in ch for ch in cards_chk["chips"]), cards_chk
    assert cards_chk["inDelMath"] >= 1 and cards_chk["inAddMath"] >= 1 and not cards_chk["inHasRawTok"], cards_chk
    assert cards_chk["dispOldMath"] >= 1 and cards_chk["dispNewMath"] >= 1, cards_chk

    cdp.eval("document.getElementById('paperCanvas').scrollTop = 0")
    time.sleep(0.3)
    cdp.shot(SHOT_DIR / "21_docx_formula_audit_and_table_math.png")

    # Switch inline card to raw_diff ('源码') and verify ⟦公式1⟧ expanded to LaTeX (\in / \mathbb{R})
    cdp.eval("document.querySelectorAll('#paperSheet .prop-review-card')[0].querySelector('[data-view-mode=\"raw_diff\"]').click()")
    wait_for(cdp, "Boolean(document.querySelectorAll('#paperSheet .prop-review-card')[0].querySelector('.prop-diff-box:not(.prop-diff-rendered)'))")
    raw_diff_chk = cdp.eval("""(() => {
      const c0 = document.querySelectorAll('#paperSheet .prop-review-card')[0];
      const box = c0.querySelector('.prop-diff-box');
      return {
        delTxt: Array.from(c0.querySelectorAll('.prop-diff-del')).map(e => e.textContent).join(''),
        boxTxt: box ? box.textContent : '',
      };
    })()""")
    assert "\\in" in raw_diff_chk["delTxt"] and "\\mathbb" in raw_diff_chk["delTxt"] and "\\mathbb{R}" in raw_diff_chk["boxTxt"] and "⟦公式" not in raw_diff_chk["boxTxt"], f"Expected expanded LaTeX diff in raw_diff, got: {raw_diff_chk!r}"
    time.sleep(0.25)
    cdp.shot(SHOT_DIR / "21b_docx_formula_audit_raw_diff.png")

    # Click '✓ 采纳修改' on both cards in live UI (exercises offline Temml mathmlFallbacks end-to-end)
    cdp.eval("document.querySelectorAll('#paperSheet .prop-review-card')[0].querySelector('.prop-btn-accept').click()")
    wait_for(cdp, "document.querySelectorAll('#paperSheet .prop-review-card').length === 1")
    cdp.eval("document.querySelector('#paperSheet .prop-review-card .prop-btn-accept').click()")
    wait_for(cdp, "document.querySelectorAll('#paperSheet .prop-review-card').length === 0 && document.getElementById('reviewBadge').classList.contains('hidden')")
    wait_for(cdp, "document.querySelectorAll('.paper-type-paragraph .paper-math-inline math').length === 2 && (document.querySelector('.paper-type-math math')?.textContent || '').includes('x') && (document.querySelector('.paper-type-math math')?.textContent || '').includes('z')")

    with zipfile.ZipFile(docx_f, "r") as z:
        body = ET.fromstring(z.read("word/document.xml")).find(f"{{{W}}}body")
        ps = body.findall(f"{{{W}}}p")
        in_oms = ps[0].findall(f"{{{M}}}oMath")
        assert len(in_oms) == 2, f"Expected 2 inline <m:oMath>, got {len(in_oms)}"
        t1, t2 = "".join(in_oms[0].itertext()), "".join(in_oms[1].itertext())
        assert "C" in t1 and "full" in t1 and "ℝ" not in t1, f"Formula 1 not updated cleanly: {t1!r}"
        assert "empty" in t2 and "ℝ" in t2, f"Formula 2 should remain untouched: {t2!r}"
        disp_om = ps[1].find(f"{{{M}}}oMathPara/{{{M}}}oMath")
        disp_txt = "".join(disp_om.itertext()) if disp_om is not None else ""
        assert all(ch in disp_txt for ch in ("x", "y", "z")) and "a" not in disp_txt, f"Display math not updated cleanly: {disp_txt!r}"

    q_fa = urllib.parse.quote(str(docx_f), safe="")
    with urllib.request.urlopen(f"{base_url}/api/proposals?file={q_fa}&status=pending_review", timeout=10) as resp:
        rem_fa = json.loads(resp.read().decode("utf-8"))
    assert len(rem_fa.get("items", [])) == 0, f"Expected 0 pending proposals after accept, got: {rem_fa}"
    print("DOCX_FORMULA_AUDIT_AND_TABLE_MATH_E2E_PASSED")


def verify_cross_ref_ctrl_click(cdp, work_dir: Path):
    fig_img = work_dir / "xref_arch.png"
    fig_img.write_bytes(PNG_1X1)
    filler = (
        "离散时间状态空间反演问题具有显著的非线性与病态性，需要结合物理观测模型与多尺度正则化策略"
        "以抑制估计误差并提升空间分辨率。本段用于构建跨屏阅读距离以验证精确跳转与返回原位滚动恢复。"
    )
    parts = [
        "# 第二章 基于先验约束的稀疏反演方法",
        (
            "本章核心框架如图2-4(a)所示，主要性能指标对比见表2-1，正演约束条件由式(2-13)给出，"
            "详细网络结构设计在第2.3节展开，整体脉络承接第二章讨论，相关方法背景可参考文献[1, 2]。未定义引用如图9-9和式(9-9)保持纯文本。"
        ),
        *[f"第 {i} 节前置讨论：{filler}" for i in range(1, 9)],
        "![图2-4 系统架构示意图](xref_arch.png)",
        "图2-4 基于物理先验引导的稀疏反演网络整体架构",
        *[f"图后分析段落 {i}：{filler}" + ("（可进一步参见表2-1）" if i == 1 else "") for i in range(1, 7)],
        "表2-1 不同重建算法在验证集上的定量指标对比",
        "| 方法 | RMSE | CC | SSIM |\n| :--- | :---: | :---: | :---: |\n| Baseline-A | 0.214 | 0.862 | 0.891 |\n| 本文方法 | 0.118 | 0.954 | 0.963 |",
        *[f"表后分析段落 {i}：{filler}" for i in range(1, 7)],
        "$$\\min_{\\mathbf{x}} \\frac{1}{2}\\|\\mathbf{A}\\mathbf{x} - \\mathbf{y}\\|_2^2 + \\lambda \\|\\mathbf{x}\\|_1 \\tag{2-13}$$",
        *[f"公式推导说明 {i}：{filler}" for i in range(1, 7)],
        "## 2.3 多尺度网络结构与残差融合设计",
        f"本节围绕多尺度特征融合模块展开详细阐述。{filler}",
        *[f"章节实验讨论 {i}：{filler}" for i in range(1, 7)],
        "## 参考文献",
        "[1]张三, 李四. 稀疏状态估计与正则化反演方法综述[J]. 信号处理学报, 2025, 41(1): 1-12.",
        "[2] Wang Y, Chen X. Physics-guided sparse inversion for multi-scale signal reconstruction[J]. Signal Proc., 2026, 37(2): 025401.",
    ]
    doc = work_dir / "cross_ref_nav_test.md"
    doc.write_text("\n\n".join(parts) + "\n", encoding="utf-8")

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'cross_ref_nav_test.md' && document.querySelectorAll('#paperSheet .xref-link').length >= 6")
    cdp.eval("document.getElementById('paperCanvas').scrollTop = 0")
    time.sleep(0.25)

    init_chk = cdp.eval("""(() => {
      const sheet = document.getElementById('paperSheet');
      const originBlk = sheet.querySelector('.paper-block[data-idx="1"]');
      const links = Array.from(originBlk.querySelectorAll('.xref-link'));
      const figLink = links.find(l => l.textContent.trim() === '图2-4(a)');
      const cs = figLink ? getComputedStyle(figLink) : null;
      const capBlk = Array.from(sheet.querySelectorAll('.paper-block')).find(b => b.textContent.includes('图2-4 基于物理先验'));
      const ref2Blk = Array.from(sheet.querySelectorAll('.paper-block')).find(b => b.textContent.includes('Wang Y, Chen X'));
      return {
        texts: links.map(l => l.textContent.trim()),
        kinds: links.map(l => l.dataset.xrefKind),
        hasMod: sheet.classList.contains('is-xref-mod'),
        decor: cs ? cs.textDecorationLine : '',
        cursor: cs ? cs.cursor : '',
        capSelfLinks: capBlk ? capBlk.querySelectorAll('.xref-link').length : -1,
        ref2SelfLinks: ref2Blk ? ref2Blk.querySelectorAll('.xref-link').length : -1,
      };
    })()""")
    for want in ("图2-4(a)", "表2-1", "式(2-13)", "第2.3节", "第二章", "1", "2"):
        assert want in init_chk["texts"], f"Missing xref-link {want!r}: {init_chk}"
    assert "图9-9" not in init_chk["texts"] and "式(9-9)" not in init_chk["texts"], init_chk
    assert not init_chk["hasMod"] and init_chk["decor"] == "none" and init_chk["cursor"] != "pointer", init_chk
    assert init_chk["capSelfLinks"] == 0 and init_chk["ref2SelfLinks"] == 0, init_chk

    # Plain click without Ctrl MUST NOT jump or show return pill
    cdp.eval("""(() => {
      const link = Array.from(document.querySelectorAll('.paper-block[data-idx="1"] .xref-link')).find(l => l.textContent.trim() === '图2-4(a)');
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: false }));
    })()""")
    time.sleep(0.15)
    assert cdp.eval("document.getElementById('paperCanvas').scrollTop === 0 && !document.querySelector('.xref-back-pill:not(.hidden)')")

    # Hold Ctrl -> is-xref-mod active; Ctrl+Click on 图2-4(a) -> jumps to 图2-4 caption + shows pill
    cdp.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }))")
    assert cdp.eval("document.getElementById('paperSheet').classList.contains('is-xref-mod')")
    cdp.eval("""(() => {
      const link = Array.from(document.querySelectorAll('.paper-block[data-idx="1"] .xref-link')).find(l => l.textContent.trim() === '图2-4(a)');
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    })()""")
    wait_for(cdp, "Boolean(document.querySelector('.xref-back-pill:not(.hidden)')) && document.getElementById('paperCanvas').scrollTop > 200")
    time.sleep(0.25)
    fig_chk = cdp.eval("""(() => {
      const sc = document.getElementById('paperCanvas');
      const pill = document.querySelector('.xref-back-pill');
      const badge = document.getElementById('paperPageBadge');
      const cap = Array.from(document.querySelectorAll('.paper-block')).find(b => b.textContent.includes('图2-4 基于物理先验'));
      const sr = sc.getBoundingClientRect(), cr = cap.getBoundingClientRect();
      const pr = pill.getBoundingClientRect(), br = badge.getBoundingClientRect();
      return {
        scrollTop: Math.round(sc.scrollTop),
        inView: cr.top >= sr.top - 20 && cr.bottom <= sr.bottom + 20,
        highlighted: cap.classList.contains('prop-jump-highlight'),
        pillText: pill.textContent.trim(),
        noOverlap: pr.right < br.left || pr.bottom < br.top || pr.top > br.bottom,
      };
    })()""")
    assert fig_chk["inView"] and fig_chk["highlighted"] and "返回原位" in fig_chk["pillText"] and fig_chk["noOverlap"], fig_chk
    cdp.shot(SHOT_DIR / "22_cross_ref_jump.png")

    # Multi-step jump stack (depth=2 -> count badge '2' -> Alt+ArrowLeft -> depth=1 -> pill click -> origin)
    cdp.eval("""(() => {
      const p1 = Array.from(document.querySelectorAll('#paperSheet .paper-block')).find(b => b.textContent.includes('图后分析段落 1'));
      const tabLink = p1 && p1.querySelector('.xref-link[data-xref-kind="tab"]');
      if (!tabLink) throw new Error('Missing nested tab link');
      tabLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    })()""")
    wait_for(cdp, "(document.querySelector('.xref-back-count:not(.hidden)')?.textContent || '') === '2'")
    cdp.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))")
    wait_for(cdp, "document.querySelector('.xref-back-count')?.classList.contains('hidden') && Boolean(document.querySelector('.xref-back-pill:not(.hidden)'))")

    # Click .xref-back-pill -> returns cleanly to origin scrollTop = 0 and hides pill
    cdp.eval("document.querySelector('.xref-back-pill').click()")
    wait_for(cdp, "document.getElementById('paperCanvas').scrollTop <= 2 && !document.querySelector('.xref-back-pill:not(.hidden)')")

    # Verify Table, Equation, Section, Reference [2] jumps + Alt+ArrowLeft return
    cases = [
        ("表2-1", ".paper-block.paper-type-caption", "表2-1 不同重建算法"),
        ("式(2-13)", ".paper-block.paper-type-math", "(2-13)"),
        ("第2.3节", ".paper-block.paper-type-heading", "2.3 多尺度网络结构"),
        ("2", ".paper-block.paper-type-paragraph", "Wang Y, Chen X"),
    ]
    for link_txt, block_sel, target_substr in cases:
        cdp.eval(f"""(() => {{
          const link = Array.from(document.querySelectorAll('.paper-block[data-idx="1"] .xref-link'))
            .find(l => l.textContent.trim() === {json.dumps(link_txt)});
          if (!link) throw new Error('Missing link: ' + {json.dumps(link_txt)});
          link.dispatchEvent(new MouseEvent('click', {{ bubbles: true, cancelable: true, button: 0, ctrlKey: true }}));
        }})()""")
        wait_for(cdp, "Boolean(document.querySelector('.xref-back-pill:not(.hidden)')) && document.getElementById('paperCanvas').scrollTop > 300")
        chk = cdp.eval(f"""(() => {{
          const sc = document.getElementById('paperCanvas');
          const tgt = Array.from(document.querySelectorAll({json.dumps(block_sel)}))
            .find(b => b.dataset.idx !== '1' && b.textContent.includes({json.dumps(target_substr)}));
          if (!tgt) return {{ found: false, inView: false, highlighted: false }};
          const sr = sc.getBoundingClientRect(), tr = tgt.getBoundingClientRect();
          return {{ found: true, inView: tr.top >= sr.top - 40 && tr.bottom <= sr.bottom + 40, highlighted: tgt.classList.contains('prop-jump-highlight') }};
        }})()""")
        assert chk["found"] and chk["inView"] and chk["highlighted"], f"Jump failed for {link_txt}: {chk}"
        cdp.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))")
        wait_for(cdp, "document.getElementById('paperCanvas').scrollTop <= 2 && !document.querySelector('.xref-back-pill:not(.hidden)')")

    # Verify .tex (\label / \bibitem / autoEqNum) and .docx (blk.tag / caption) index coverage
    idx_chk = cdp.eval("""(() => {
      const { buildCrossRefIndex, normalizeRefNum } = window.PaperPaneCrossRefs;
      const texIdx = buildCrossRefIndex([
        { type: 'heading', raw: '\\\\section{2.3 Architecture}\\\\label{sec:arch}' },
        { type: 'image', raw: '\\\\begin{figure}\\\\caption{Fig. 2-4 Overview}\\\\label{fig:ov}\\\\end{figure}' },
        { type: 'math', raw: '\\\\begin{equation}E=mc^2\\\\label{eq:emc}\\\\end{equation}' },
        { type: 'paragraph', raw: '\\\\bibitem{smith25} Smith et al., 2025.' },
      ], [0, 0, 7, 0], 'tex');
      const docxIdx = buildCrossRefIndex([
        { type: 'caption', raw: '图２—４ 实测对比' },
        { type: 'math', raw: 'x+y=z', latex: 'x+y=z', tag: '（2-13）' },
      ], [], 'docx');
      return {
        norm: normalizeRefNum(' ２—４．１ '),
        texSec: texIdx.byLabel.get('sec:arch')?.idx,
        texFig: texIdx.byKey.get('fig:2-4')?.idx,
        texEqNum: texIdx.byKey.get('eq:7')?.idx,
        texEqLbl: texIdx.byLabel.get('eq:emc')?.idx,
        texBib: texIdx.byKey.get('bib:smith25')?.idx,
        docxFig: docxIdx.byKey.get('fig:2-4')?.idx,
        docxEq: docxIdx.byKey.get('eq:2-13')?.idx,
      };
    })()""")
    assert idx_chk == {
        "norm": "2-4.1", "texSec": 0, "texFig": 1, "texEqNum": 2, "texEqLbl": 2,
        "texBib": 3, "docxFig": 0, "docxEq": 1,
    }, idx_chk

    cdp.eval("window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false, bubbles: true }))")
    assert not cdp.eval("document.getElementById('paperSheet').classList.contains('is-xref-mod')")
    print("CROSS_REF_CTRL_CLICK_E2E_PASSED")


def verify_narrow_a4_scale_and_edit_typography(cdp, work_dir: Path):
    doc = work_dir / "narrow_a4_typography.md"
    parts = [
        "# 第三章 固定 A4 等比缩放与排版一致性验证\n",
        "本章用于验证在侧栏窄屏条件下保持真实 A4 纸宽与物理页边距不压缩行长，同时在双击段落进入原地所见即所得编辑态时维持与阅读态完全一致的字体字号、行高与首行缩进；其中衰减系数 $\\alpha = 0.25$、正则化系数 $\\lambda = 10^{-3}$ 及决定系数 $R^2 = 0.942$ 均应平齐基线呈现。\n",
        "$$\\hat{\\mathbf{x}} = \\arg\\min_{\\mathbf{x} \\ge 0} \\frac{1}{2}\\|\\mathbf{A}\\mathbf{x} - \\mathbf{y}\\|_2^2 + \\lambda \\|\\mathbf{x}\\|_1 \\tag{3-1}$$\n",
        "表 3-1 不同基准方法定量对比\n\n"
        "| 方法名称 | 均方误差 MSE | 决定系数 R2 |\n"
        "| :---: | :---: | :---: |\n"
        "| 基准方法 A | 0.418 | 0.762 |\n"
        "| 正则化方法 B | 0.246 | 0.889 |\n"
        "| 迭代优化方法 C | 0.132 | 0.958 |\n",
    ]
    for i in range(1, 13):
        parts.append(
            f"## 3.{i} 实验分析与讨论第 {i} 节\n\n"
            + (f"第 {i} 节用于构造稳定的多页 A4 纸面内容，检验缩窄侧栏后页数、断行高度与行内公式 $\\alpha_{i} + \\beta_{i} = 1$ 保持严格比例一致。" * 3)
            + "\n"
        )
    doc.write_text("\n".join(parts), encoding="utf-8")

    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(doc))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(
        cdp,
        "document.getElementById('fileNameLabel')?.textContent === 'narrow_a4_typography.md'"
        " && document.querySelectorAll('.paper-page-break').length >= 1"
        " && document.querySelectorAll('.paper-block.paper-type-math math').length >= 1",
    )
    time.sleep(0.25)

    wide = cdp.eval("""(() => {
      const page = document.querySelector('.paper-page');
      const p = document.querySelector('.paper-block.paper-type-paragraph .paper-p');
      const cs = getComputedStyle(p);
      return {
        pageW: page.offsetWidth,
        zoom: parseFloat(getComputedStyle(page).zoom) || 1,
        hasScaleBtn: Boolean(document.querySelector('#paperPageBadge .pb-scale-toggle')),
        totalPages: document.querySelectorAll('.paper-page-break').length + 1,
        fontFamily: cs.fontFamily,
        fontSize: parseFloat(cs.fontSize),
        lineHeight: parseFloat(cs.lineHeight),
        clientWidth: p.clientWidth,
        offsetHeight: p.offsetHeight,
      };
    })()""")
    print("WIDE_A4_METRICS:", json.dumps(wide, ensure_ascii=False))
    assert wide["pageW"] == 794 and abs(wide["zoom"] - 1.0) < 0.01 and not wide["hasScaleBtn"], wide
    assert wide["totalPages"] >= 2 and wide["offsetHeight"] >= 50, wide

    # Double-click paragraph #1 -> verify 1:1 edit typography parity & minimal line reflow
    cdp.eval("document.getElementById('paperCanvas').scrollTop = 0; document.querySelector('.paper-block.paper-type-paragraph').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));")
    wait_for(cdp, "Boolean(document.querySelector('.be-wysiwyg-surface[contenteditable=\"true\"]'))")
    time.sleep(0.2)
    edit = cdp.eval("""(() => {
      const s = document.querySelector('.be-wysiwyg-surface');
      const cs = getComputedStyle(s);
      return {
        fontFamily: cs.fontFamily,
        fontSize: parseFloat(cs.fontSize),
        lineHeight: parseFloat(cs.lineHeight),
        clientWidth: s.clientWidth,
        mathChips: s.querySelectorAll('.wys-math-chip math').length,
      };
    })()""")
    print("EDIT_TYPOGRAPHY_METRICS:", json.dumps(edit, ensure_ascii=False))
    assert edit["fontFamily"] == wide["fontFamily"] and "Microsoft YaHei" not in edit["fontFamily"], (wide, edit)
    assert abs(edit["fontSize"] - wide["fontSize"]) <= 0.5 and abs(edit["lineHeight"] - wide["lineHeight"]) <= 1.0, (wide, edit)
    assert abs(edit["clientWidth"] - wide["clientWidth"]) <= 12 and edit["mathChips"] >= 3, (wide, edit)
    cdp.shot(SHOT_DIR / "23b_edit_typography_parity.png")
    cdp.eval("document.querySelector('.block-editor-bar [data-act=\"cancel\"]').click()")
    wait_for(cdp, "!document.querySelector('.block-editor-box') && document.querySelectorAll('.paper-page-break').length >= 1")

    # Shrink viewport to narrow sidebar (460x900) and verify true fixed-A4 proportional scaling
    cdp.send("Page.bringToFront")
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 460, "height": 900, "deviceScaleFactor": 1, "mobile": False})
    try:
        wait_for(
            cdp,
            "(parseFloat(getComputedStyle(document.querySelector('.paper-page')).zoom) || 1) < 0.65"
            " && Boolean(document.querySelector('#paperPageBadge .pb-scale-toggle'))",
        )
        time.sleep(0.35)
        narrow = cdp.eval("""(() => {
          const sc = document.getElementById('paperCanvas');
          sc.scrollTop = 0;
          const page = document.querySelector('.paper-page');
          const p = document.querySelector('.paper-block.paper-type-paragraph .paper-p');
          const btn = document.querySelector('#paperPageBadge .pb-scale-toggle');
          return {
            pageW: page.offsetWidth,
            zoom: parseFloat(getComputedStyle(page).zoom) || 1,
            scrollWidth: sc.scrollWidth,
            clientWidth: sc.clientWidth,
            noHorizOverflow: sc.scrollWidth <= sc.clientWidth + 2,
            offsetHeight: p.offsetHeight,
            totalPages: document.querySelectorAll('.paper-page-break').length + 1,
            scaleBtnTxt: btn ? btn.textContent.trim() : '',
          };
        })()""")
        print("NARROW_A4_METRICS:", json.dumps(narrow, ensure_ascii=False))
        assert narrow["pageW"] == 794 and 0.45 <= narrow["zoom"] < 0.65, narrow
        assert narrow["noHorizOverflow"], narrow
        assert abs(narrow["offsetHeight"] - wide["offsetHeight"]) <= 6, (wide, narrow)
        assert narrow["totalPages"] == wide["totalPages"], (wide, narrow)
        m_pct = re.search(r"(\d+)%", narrow["scaleBtnTxt"])
        assert m_pct and 48 <= int(m_pct.group(1)) <= 60, narrow
        cdp.shot(SHOT_DIR / "23_a4_narrow_proportional_fit.png")

        # Toggle to 100% original size (manual horizontal scroll) -> left edge reachable -> toggle back to fit
        cdp.eval("document.querySelector('#paperPageBadge .pb-scale-toggle').click()")
        wait_for(
            cdp,
            "Math.abs((parseFloat(getComputedStyle(document.querySelector('.paper-page')).zoom) || 1) - 1) < 0.01"
            " && document.getElementById('paperCanvas').classList.contains('is-paper-manual-100')"
            " && document.getElementById('paperCanvas').scrollWidth > document.getElementById('paperCanvas').clientWidth + 100"
            " && document.querySelector('#paperPageBadge .pb-scale-toggle').textContent.includes('100%')",
        )
        left_ok = cdp.eval("""(() => {
          const sc = document.getElementById('paperCanvas');
          const page = document.querySelector('.paper-page');
          sc.scrollLeft = 0;
          return page.getBoundingClientRect().left >= sc.getBoundingClientRect().left - 1;
        })()""")
        assert left_ok, "Left edge of 100% A4 page was cut off at scrollLeft=0!"
        cdp.eval("document.querySelector('#paperPageBadge .pb-scale-toggle').click()")
        wait_for(
            cdp,
            "(parseFloat(getComputedStyle(document.querySelector('.paper-page')).zoom) || 1) < 0.65"
            " && !document.getElementById('paperCanvas').classList.contains('is-paper-manual-100')"
            " && document.getElementById('paperCanvas').scrollWidth <= document.getElementById('paperCanvas').clientWidth + 2"
            " && localStorage.getItem('pp_paper_zoom_mode_v1') === 'fit'",
        )
    finally:
        cdp.send("Page.bringToFront")
        cdp.send("Emulation.clearDeviceMetricsOverride")
    wait_for(
        cdp,
        "Math.abs((parseFloat(getComputedStyle(document.querySelector('.paper-page')).zoom) || 1) - 1) < 0.01"
        " && !document.querySelector('#paperPageBadge .pb-scale-toggle')",
    )
    print("NARROW_A4_SCALE_AND_EDIT_TYPOGRAPHY_E2E_PASSED")


def verify_proposal_dblclick_wysiwyg_tweak(cdp, work_dir: Path, base_url: str):
    # 1. Markdown proposal: double-click directly on diff text -> 1:1 WYSIWYG tweak -> Ctrl+Enter accept
    md_f = work_dir / "prop_dblclick_wys.md"
    orig_p = "滤波器脉冲响应 $h(t)$ 与输入信号 $x(t)$ 共同决定系统输出特征。"
    prop_p = "线性时不变滤波器的脉冲响应 $h(t)$ 与输入信号 $x(t)$ 共同决定输出频谱特征。"
    md_f.write_text(f"# 双击微调验证\n\n{orig_p}\n", encoding="utf-8")
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(md_f))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'prop_dblclick_wys.md'")
    req = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(md_f), "targetKind": "block", "baseText": orig_p, "proposedText": prop_p,
            "rationale": "补充线性时不变前提并精准化输出表述", "workerLabel": "主对话",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-diff-slot.is-tweakable .prop-diff-box'))")

    # Double-click directly on the proposal diff box -> single-box in-place track-changes editor!
    cdp.eval("document.querySelector('.prop-review-card .prop-diff-box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-tweak-box .be-wysiwyg-surface.is-track-changes[contenteditable=\"true\"]'))")
    md_st = cdp.eval("""(() => {
      const card = document.querySelector('.prop-review-card');
      const p = card.closest('.paper-block').querySelector('.paper-p');
      const surf = card.querySelector('.prop-tweak-box .be-wysiwyg-surface');
      const pCs = getComputedStyle(p);
      const sCs = getComputedStyle(surf);
      return {
        diffHidden: card.querySelector('.prop-diff-slot').classList.contains('hidden'),
        tcDels: surf.querySelectorAll('.wys-tc-del').length,
        tcAdds: surf.querySelectorAll('.wys-tc-add').length,
        outerActsHidden: card.querySelector(':scope > .prop-acts').classList.contains('hidden'),
        fontMatch: pCs.fontFamily === sCs.fontFamily && Math.abs(parseFloat(pCs.fontSize) - parseFloat(sCs.fontSize)) <= 0.5,
        mathChips: surf.querySelectorAll('.wys-math-chip math').length,
        modeBtnTxt: card.querySelector('.prop-tweak-mode-btn:not(.prop-tc-refresh-btn)')?.textContent?.trim() || '',
      };
    })()""")
    assert md_st["diffHidden"] and md_st["tcDels"] >= 1 and md_st["tcAdds"] >= 1 and md_st["outerActsHidden"] and md_st["fontMatch"] and md_st["mathChips"] == 2 and md_st["modeBtnTxt"] == "源码", md_st

    # 1a. Click a pure green addition ('线性时不变') -> remove it in place via [✕ 去掉新增]
    cdp.eval("document.querySelector('.prop-review-card .wys-tc-add').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-tc-bar:not(.hidden) [data-tc-act=\"drop\"]'))")
    cdp.eval("document.querySelector('.prop-review-card .prop-tc-bar [data-tc-act=\"drop\"]').click()")
    wait_for(cdp, "!document.querySelector('.prop-review-card .prop-tweak-ta').value.includes('线性时不变')")

    # 1b. Click red deleted span ('系统') -> restore IN PLACE via [↩ 恢复原文] (must sit at exact original spot!)
    cdp.eval("document.querySelector('.prop-review-card .wys-tc-del').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-tc-bar:not(.hidden) [data-tc-act=\"restore\"]'))")
    cdp.eval("document.querySelector('.prop-review-card .prop-tc-bar [data-tc-act=\"restore\"]').click()")
    wait_for(cdp, "document.querySelector('.prop-review-card .prop-tweak-ta').value.includes('共同决定系统输出')")

    # 1c. Refresh track-changes diff + toggle 源码/可视化 + direct typing + Ctrl+Enter accept
    cdp.eval("document.querySelector('.prop-review-card .prop-tc-refresh-btn').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .be-wysiwyg-surface.is-track-changes'))")
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-mode-btn:not(.prop-tc-refresh-btn)').click()")
    wait_for(cdp, "!document.querySelector('.prop-review-card .prop-tweak-ta').classList.contains('hidden')")
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-mode-btn:not(.prop-tc-refresh-btn)').click()")
    wait_for(cdp, "document.querySelector('.prop-review-card .prop-tweak-ta').classList.contains('hidden')")
    cdp.eval("""(() => {
      const surf = document.querySelector('.prop-review-card .prop-tweak-box .be-wysiwyg-surface');
      surf.appendChild(document.createTextNode('（单框修订）'));
      surf.dispatchEvent(new Event('input', { bubbles: true }));
      surf.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    })()""")
    wait_for(cdp, "document.querySelectorAll('.prop-review-card').length === 0 && document.getElementById('paperSheet').textContent.includes('（单框修订）')")
    saved_md = md_f.read_text(encoding="utf-8")
    assert "共同决定系统输出" in saved_md and "线性时不变" not in saved_md and "（单框修订）" in saved_md and "$h(t)$" in saved_md and "$x(t)$" in saved_md, saved_md

    # 2. Native .docx proposal: single-box track-changes with untouched ⟦公式1⟧ + paired [红删 β₂][绿增 β_eff]
    docx_f = work_dir / "prop_dblclick_docx.docx"
    W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
    om_a = '<m:oMath><m:sSub><m:e><m:r><m:t>α</m:t></m:r></m:e><m:sub><m:r><m:t>1</m:t></m:r></m:sub></m:sSub></m:oMath>'
    om_b = '<m:oMath><m:sSub><m:e><m:r><m:t>β</m:t></m:r></m:e><m:sub><m:r><m:t>2</m:t></m:r></m:sub></m:sSub></m:oMath>'
    doc_xml = (
        f'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{W}" xmlns:m="{M}"><w:body>'
        f'<w:p><w:r><w:t>采样系数 </w:t></w:r>{om_a}<w:r><w:t> 与衰减因子 </w:t></w:r>{om_b}<w:r><w:t> 控制带通特性。</w:t></w:r></w:p>'
        '</w:body></w:document>'
    )
    with zipfile.ZipFile(docx_f, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", doc_xml)
    cdp.eval(f"""(() => {{
      const bar = document.getElementById('pathInputBar');
      if (bar.classList.contains('hidden')) document.getElementById('btnTogglePathEdit').click();
      document.getElementById('filePathInput').value = {json.dumps(str(docx_f))};
      document.getElementById('btnOpenPath').click();
    }})()""")
    wait_for(cdp, "document.getElementById('fileNameLabel').textContent === 'prop_dblclick_docx.docx'")
    with urllib.request.urlopen(f"{base_url}/api/file?path={urllib.parse.quote(str(docx_f), safe='')}", timeout=10) as resp:
        blk = next(b for b in json.loads(resp.read().decode("utf-8"))["docx"]["blocks"] if b["type"] == "paragraph")
    req2 = urllib.request.Request(
        f"{base_url}/api/proposals/submit",
        data=json.dumps({
            "mdPath": str(docx_f), "targetKind": "block", "bodyIndex": blk["bodyIndex"],
            "baseText": blk["raw"], "proposedText": blk["raw"].replace("⟦公式2⟧", "$\\beta_{\\mathrm{eff}}$"),
            "rationale": "将第二处符号细化为有效衰减因子，保留第一处原公式", "workerLabel": "主对话",
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(req2, timeout=15) as resp:
        assert json.loads(resp.read().decode("utf-8"))["ok"]
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-diff-box'))")
    cdp.eval("document.querySelector('.prop-review-card .prop-diff-box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
    wait_for(cdp, "document.querySelector('.prop-review-card .prop-diff-slot').classList.contains('hidden') && document.querySelectorAll('.prop-review-card .prop-tweak-box .wys-docx-math-chip').length === 1 && document.querySelectorAll('.prop-review-card .prop-tweak-box .wys-math-chip').length === 1 && document.querySelectorAll('.prop-review-card .prop-tweak-box .wys-tc-del').length === 1")
    # Click the paired red deleted β₂ chip -> contextual hunk toolbar highlights BOTH [β₂][β_eff]
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-box .wys-tc-del').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .prop-tc-bar:not(.hidden) [data-tc-act=\"restore\"]')) && Boolean(document.querySelector('.prop-review-card .prop-tc-bar [data-tc-act=\"accept-add\"]')) && Boolean(document.querySelector('.prop-review-card .prop-tc-bar [data-tc-act=\"drop\"]'))")
    time.sleep(0.15)
    cdp.shot(SHOT_DIR / "25_proposal_dblclick_wysiwyg_tweak.png")

    # Click untouched ⟦公式1⟧ chip, edit LaTeX -> Enter converts to $...$, then accept onto .docx
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-box .wys-docx-math-chip').click()")
    wait_for(cdp, "Boolean(document.querySelector('.prop-review-card .wys-math-pop:not(.hidden) .wys-mp-input'))")
    cdp.eval("""(() => {
      const inp = document.querySelector('.prop-review-card .wys-math-pop .wys-mp-input');
      inp.value = '\\\\gamma_1';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()""")
    wait_for(cdp, "document.querySelector('.prop-review-card .prop-tweak-ta').value.includes('$\\\\gamma_1$')")
    ta_after = cdp.eval("document.querySelector('.prop-review-card .prop-tweak-ta').value")
    assert "$\\gamma_1$" in ta_after and "$\\beta_{\\mathrm{eff}}$" in ta_after and "⟦公式1⟧" not in ta_after, ta_after
    cdp.eval("document.querySelector('.prop-review-card .prop-tweak-box .prop-btn-accept').click()")
    wait_for(cdp, "document.querySelectorAll('.prop-review-card').length === 0")
    with zipfile.ZipFile(docx_f, "r") as z:
        xml_after = z.read("word/document.xml").decode("utf-8")
    plain_xml = re.sub(r"<[^>]+>", "", xml_after)
    assert "γ1" in plain_xml and "βeff" in plain_xml and "oMath" in xml_after, xml_after
    print("PROPOSAL_DBLCLICK_WYSIWYG_TWEAK_E2E_PASSED")


def main():
    assert SAMPLE_MD.exists(), f"Missing sample fixture: {SAMPLE_MD}"
    assert EDGE_BIN.exists(), f"Missing browser binary: {EDGE_BIN}"
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    sample_sha0 = hashlib.sha256(SAMPLE_MD.read_bytes()).hexdigest()

    tmp_root = Path(tempfile.mkdtemp(prefix="mdwp_e2e_"))
    data_dir = tmp_root / "data"
    work_dir = tmp_root / "work"
    prof_dir = tmp_root / "edge_prof"
    data_dir.mkdir(); work_dir.mkdir()

    srv, base_url = start_core_server(data_dir, initial_file=SAMPLE_MD)
    edge = None
    cdp = None
    try:
        edge, ws_url = start_edge_cdp(base_url, prof_dir)
        cdp = CDP(ws_url)
        cdp.send("Page.enable"); cdp.send("Runtime.enable"); cdp.send("Network.enable")

        audit_sample_math(cdp)
        verify_tags_mcp_and_editing(cdp, data_dir, work_dir, base_url)
        verify_tex_support(cdp, work_dir, base_url)
        verify_docx_support(cdp, work_dir, base_url)
        verify_close_dark_drop_and_review(cdp, work_dir, base_url)
        verify_rendered_proposal_and_tag_math(cdp, work_dir, base_url)
        verify_format_checker(cdp, work_dir, base_url)
        verify_table_editor_and_fmt_bar(cdp, work_dir, base_url)
        verify_scroll_sync(cdp, work_dir)
        verify_wysiwyg_and_bookmark_layout(cdp, work_dir)
        verify_image_lightbox(cdp, work_dir)
        verify_drag_reorder_blocks(cdp, work_dir)
        verify_scroll_anchor_stability(cdp, work_dir, base_url)
        verify_a4_visual_pagination(cdp, work_dir)
        verify_live_selection_context(cdp, work_dir, base_url)
        verify_seamless_hot_reload(cdp, work_dir)
        verify_docx_formula_audit_and_table_math(cdp, work_dir, base_url)
        verify_cross_ref_ctrl_click(cdp, work_dir)
        verify_narrow_a4_scale_and_edit_typography(cdp, work_dir)
        verify_proposal_dblclick_wysiwyg_tweak(cdp, work_dir, base_url)
        verify_real_word_render(base_url, work_dir)

        assert len(cdp.errors) == 0, f"Console/JS errors: {cdp.errors}"
        assert len(cdp.bad_http) == 0, f"HTTP >=400: {cdp.bad_http}"
        assert hashlib.sha256(SAMPLE_MD.read_bytes()).hexdigest() == sample_sha0, "Sample MD mutated!"
        print("ALL_STANDALONE_E2E_PASSED!")
    finally:
        if cdp:
            try: cdp.close()
            except Exception: pass
        if edge:
            edge.terminate()
        srv.terminate()
        try: srv.wait(timeout=5)
        except Exception: srv.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    main()
