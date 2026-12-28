# -*- coding: utf-8 -*-
"""NDJSON CLI worker for offline PaperPane Integrity Engine (Plagiarism L0/L1 & AIGC L0/L2)."""

import hashlib
import json
import os
import sqlite3
import sys
import time

_ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
if _ENGINE_DIR not in sys.path:
    sys.path.insert(0, _ENGINE_DIR)

ALGO_VERSION = "1.3"


def _setup_proto_stream():
    """Duplicate FD 1 for exclusive NDJSON output and redirect FD 1 -> FD 2."""
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    proto_out = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr
    return proto_out


def _make_emitter(proto_out):
    def emit(obj: dict) -> None:
        proto_out.write(json.dumps(obj, ensure_ascii=False) + "\n")
        proto_out.flush()

    def emit_progress(stage: str, current: int, total: int, detail: str = "", **extra) -> None:
        tot = int(max(1, total))
        cur = int(current)
        pct = max(0, min(100, int(round(cur * 100.0 / tot))))
        evt = {
            "type": "progress",
            "stage": stage,
            "current": cur,
            "total": tot,
            "progress": pct,
            "detail": str(detail or ""),
            "message": str(detail or ""),
        }
        if extra:
            evt.update(extra)
        emit(evt)

    return emit, emit_progress


def _sha256_text(text: str) -> str:
    return hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()


def _stable_list_hash(items: list) -> str:
    norm = sorted({str(x or "").strip().lower() for x in (items or []) if str(x or "").strip()})
    return hashlib.sha256("\n".join(norm).encode("utf-8")).hexdigest()[:16]


class ParaCache:
    """SQLite WAL paragraph result cache keyed by (para_sha256, task_kind, sig, algo_version)."""

    def __init__(self, cache_root: str):
        cache_dir = os.path.join(os.path.abspath(cache_root), "para_cache")
        os.makedirs(cache_dir, exist_ok=True)
        self.db_path = os.path.join(cache_dir, "cache.sqlite")
        self.conn = sqlite3.connect(self.db_path, timeout=10.0)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.execute("PRAGMA busy_timeout=5000")
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS para_cache (
                para_sha256  TEXT NOT NULL,
                task_kind    TEXT NOT NULL,
                sig          TEXT NOT NULL,
                algo_version TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                updated_at   REAL NOT NULL,
                PRIMARY KEY (para_sha256, task_kind, sig, algo_version)
            )
            """
        )
        self.conn.commit()

    def get(self, para_sha256: str, task_kind: str, sig: str):
        cur = self.conn.execute(
            "SELECT payload_json FROM para_cache WHERE para_sha256=? AND task_kind=? AND sig=? AND algo_version=?",
            (para_sha256, task_kind, sig, ALGO_VERSION),
        )
        row = cur.fetchone()
        if not row:
            return None
        try:
            return json.loads(row[0])
        except Exception:
            return None

    def put_many(self, rows: list) -> None:
        if not rows:
            return
        now = time.time()
        self.conn.executemany(
            """
            INSERT OR REPLACE INTO para_cache
            (para_sha256, task_kind, sig, algo_version, payload_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            [
                (sha, kind, sig, ALGO_VERSION, json.dumps(payload, ensure_ascii=False), now)
                for sha, kind, sig, payload in rows
            ],
        )
        self.conn.commit()

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:
            pass


def _probe_module(mod_name: str) -> dict:
    import importlib
    import importlib.util

    spec = importlib.util.find_spec(mod_name)
    if spec is None:
        return {"installed": False, "version": None}
    try:
        mod = importlib.import_module(mod_name)
        ver = getattr(mod, "__version__", None)
        if ver is None and mod_name == "fitz":
            ver = getattr(mod, "VersionBind", None)
        return {"installed": True, "version": str(ver) if ver is not None else "unknown"}
    except Exception as exc:
        return {"installed": False, "version": None, "error": f"{type(exc).__name__}: {exc}"}


def cmd_probe(payload: dict, emit, _emit_progress) -> None:
    from integrity_models import HF_MIRRORS, MODEL_CATALOG, get_model_status

    pkgs = {}
    for name in ("torch", "transformers", "huggingface_hub", "fitz", "pypdf", "docx", "numpy", "safetensors"):
        pkgs[name] = _probe_module(name)

    cuda_avail = False
    gpu_name = None
    vram_gb = 0.0
    free_vram_gb = 0.0
    bf16_ok = False
    if pkgs["torch"]["installed"]:
        try:
            import torch

            cuda_avail = bool(torch.cuda.is_available())
            if cuda_avail:
                gpu_name = str(torch.cuda.get_device_name(0))
                free_b, total_b = torch.cuda.mem_get_info(0)
                vram_gb = round(total_b / (1024 ** 3), 2)
                free_vram_gb = round(free_b / (1024 ** 3), 2)
                bf16_ok = bool(torch.cuda.is_bf16_supported())
        except Exception:
            pass

    cache_root = payload.get("cacheRoot") or payload.get("cacheRootDir")
    models = get_model_status(cache_root) if cache_root else None
    vram_mb = int(round(vram_gb * 1024))
    emit({
        "type": "result",
        "ok": True,
        "command": "probe",
        "pythonVersion": sys.version.split()[0],
        "pythonExecutable": sys.executable,
        "prefix": sys.prefix,
        "torch": pkgs["torch"]["installed"],
        "torchVersion": pkgs["torch"]["version"],
        "cuda": cuda_avail,
        "cudaAvailable": cuda_avail,
        "device": "cuda" if cuda_avail else "cpu",
        "gpuName": gpu_name or "",
        "vramGb": vram_gb,
        "vramMb": vram_mb,
        "freeVramGb": free_vram_gb,
        "bf16Supported": bf16_ok,
        "transformers": pkgs["transformers"]["installed"],
        "huggingface_hub": pkgs["huggingface_hub"]["installed"],
        "huggingfaceHub": pkgs["huggingface_hub"]["installed"],
        "fitz": pkgs["fitz"]["installed"],
        "docx": pkgs["docx"]["installed"],
        "numpy": pkgs["numpy"]["installed"],
        "packages": pkgs,
        "catalog": MODEL_CATALOG,
        "mirrors": list(HF_MIRRORS.keys()),
        "models": models,
    })


def cmd_download_model(payload: dict, emit, emit_progress) -> None:
    from integrity_models import download_model, get_model_status

    model_id = payload.get("modelId")
    cache_root = payload.get("cacheRoot") or payload.get("cacheRootDir")
    mirror_key = payload.get("mirror") or payload.get("hfMirror") or "hf-mirror"
    if not cache_root:
        raise ValueError("cacheRoot is required")

    def dl_progress(stage: str, current: int, total: int, detail: str = "") -> None:
        emit_progress(stage, current, total, detail, modelId=model_id)

    status = download_model(model_id, cache_root, mirror_key=mirror_key, emit_progress=dl_progress)
    emit({
        "type": "result",
        "ok": True,
        "command": "download_model",
        "modelId": model_id,
        "model": status,
        "models": get_model_status(cache_root),
    })


def cmd_index_corpus(payload: dict, emit, emit_progress) -> None:
    from integrity_models import enforce_offline_env

    cache_root = payload.get("cacheRoot") or payload.get("cacheRootDir")
    if not cache_root:
        raise ValueError("cacheRoot is required")
    enforce_offline_env(cache_root)

    from integrity_plag import index_corpus

    manifest = index_corpus(
        corpus_dirs=payload.get("corpusDirs") or [],
        cache_root=cache_root,
        exclude_file=payload.get("excludeFile") or payload.get("docPath") or payload.get("filePath"),
        build_bge=bool(payload.get("buildBge", False)),
        emit_progress=emit_progress,
        l1_model_id=payload.get("plagL1Model") or payload.get("l1ModelId") or payload.get("modelId"),
    )
    emit({
        "type": "result",
        "ok": True,
        "command": "index_corpus",
        "fingerprint": manifest.get("fingerprint"),
        "stats": manifest.get("stats"),
        "l1Embeddings": manifest.get("l1Embeddings"),
    })


def cmd_import_report(payload: dict, emit, _emit_progress) -> None:
    from integrity_models import enforce_offline_env

    cache_root = payload.get("cacheRoot") or payload.get("cacheRootDir")
    if cache_root:
        enforce_offline_env(cache_root)
    else:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"

    from integrity_report_import import import_plagiarism_report
    from integrity_text import load_blocks_from_file

    blocks = payload.get("blocks") or []
    doc_path = payload.get("filePath") or payload.get("docPath") or ""
    if not blocks and doc_path:
        blocks = load_blocks_from_file(doc_path)

    res = import_plagiarism_report(
        blocks=blocks,
        report_path=payload.get("reportPath"),
        pasted_text=payload.get("pastedText"),
        sensitivity=payload.get("plagSensitivity") or payload.get("sensitivity") or "standard",
        include_tables=bool(payload.get("includeTables", True)),
    )
    emit({
        "type": "result",
        "ok": True,
        "command": "import_report",
        "filePath": doc_path,
        **res,
    })


def _assemble_scan_output(
    para_items: list,
    plag_map: dict,
    aigc_map: dict,
    tiers_executed: list,
    corpus_stats: dict,
    cache_stats: dict,
    t0: float,
) -> dict:
    paragraphs = {}
    plag_list = []
    aigc_list = []
    total_chars = 0
    total_cov = 0
    total_excl_cov = 0
    plag_flagged = 0
    cited_paras = 0
    exact_cnt = 0
    fuzzy_cnt = 0
    sem_cnt = 0
    aigc_high = 0
    aigc_mid = 0
    aigc_low = 0
    aigc_skipped = 0
    aigc_scores = []
    prose_count = 0
    table_count = 0

    for p in para_items:
        bid = p["blockId"]
        is_tbl = bool(p.get("isTable"))
        if is_tbl:
            table_count += 1
        else:
            prose_count += 1
        pl = plag_map.get(bid)
        ai = aigc_map.get(bid)
        if pl:
            total_chars += int(pl.get("totalChars") or 0)
            total_cov += int(pl.get("coveredChars") or 0)
            total_excl_cov += int(pl.get("exclCitationCoveredChars") or 0)
            if pl.get("flagged"):
                plag_flagged += 1
            if p.get("hasCitation"):
                cited_paras += 1
            ui_hits = []
            for hi, h in enumerate(pl.get("hits") or []):
                k = h.get("kind", "exact")
                if k == "exact":
                    exact_cnt += 1
                elif k == "fuzzy":
                    fuzzy_cnt += 1
                elif k == "semantic":
                    sem_cnt += 1
                ui_hits.append({
                    **h,
                    "id": h.get("id") or f"{bid}_{hi}_{k}",
                    "type": k,
                    "sourceName": h.get("sourceTitle") or h.get("sourceFile") or h.get("sourceLabel") or "",
                    "sourceSentence": h.get("sourceText") or "",
                })
            top_src = ui_hits[0]["sourceName"] if ui_hits else ""
            plag_list.append({
                "anchor": bid,
                "blockIdx": p["blockIndex"],
                "bodyIndex": p["bodyIndex"],
                "isTable": is_tbl,
                "snippet": p["visibleText"][:180],
                "raw": p["visibleText"],
                "ratio": pl.get("overallRatio", 0.0),
                "exclCitationRatio": pl.get("exclCitationRatio", 0.0),
                "maxSingleSourceRatio": pl.get("maxSingleSourceRatio", 0.0),
                "flagged": bool(pl.get("flagged")),
                "hasCitation": bool(p.get("hasCitation")),
                "topSource": top_src,
                "hits": ui_hits,
            })
        if ai:
            if ai.get("shortSkipped"):
                aigc_skipped += 1
            else:
                lvl = ai.get("level")
                if lvl == "high":
                    aigc_high += 1
                elif lvl == "mid":
                    aigc_mid += 1
                else:
                    aigc_low += 1
                aigc_scores.append(float(ai.get("score") or 0.0))
            aigc_list.append({
                "anchor": bid,
                "blockIdx": p["blockIndex"],
                "bodyIndex": p["bodyIndex"],
                "snippet": p["visibleText"][:180],
                "raw": p["visibleText"],
                "level": ai.get("level", "low"),
                "score": float(ai.get("score") or 0.0),
                "l2Kind": ai.get("l2Kind"),
                "modelId": ai.get("modelId"),
                "cached": bool(ai.get("_cached", False)),
                "skipped": bool(ai.get("shortSkipped", False)),
                "skipReason": (ai.get("reasons") or [""])[0] if ai.get("shortSkipped") else "",
                "metrics": {
                    "l2Kind": ai.get("l2Kind"),
                    "classifierProb": ai.get("classifierProb"),
                    "aiGeneratedProb": ai.get("aiGeneratedProb"),
                    "aiRevisedProb": ai.get("aiRevisedProb"),
                    "binoculars": ai.get("binoculars"),
                    "fastDetectZ": ai.get("fastDetectZ"),
                    "style": ai.get("styleScore"),
                    "sentLenCv": ai.get("sentLenCv"),
                    "shortSentRatio": ai.get("shortSentRatio"),
                    "hollowAdvPer100": ai.get("hollowAdvPer100"),
                    "metronomeFlag": ai.get("metronomeFlag"),
                },
                "cliches": ai.get("cliches") or [],
                "reasons": ai.get("reasons") or [],
            })

        paragraphs[bid] = {
            "blockId": bid,
            "anchor": bid,
            "blockIndex": p["blockIndex"],
            "bodyIndex": p["bodyIndex"],
            "isTable": is_tbl,
            "plag": pl,
            "aigc": ai,
        }

    total_hits = sum(v["hits"] for v in cache_stats.values())
    total_misses = sum(v["misses"] for v in cache_stats.values())
    total_lookups = total_hits + total_misses
    summary_cache = {
        **cache_stats,
        "totalHits": total_hits,
        "totalMisses": total_misses,
        "hitRate": round(total_hits / total_lookups, 4) if total_lookups > 0 else 0.0,
    }
    overall_ratio = round(total_cov / total_chars, 4) if total_chars > 0 else 0.0
    excl_ratio = round(total_excl_cov / total_chars, 4) if total_chars > 0 else 0.0
    l2_tier = next((t for t in tiers_executed if t.startswith("aigc_L2:")), "")
    return {
        "paragraphs": paragraphs,
        "plagiarism": {
            "summary": {
                "flaggedParagraphs": plag_flagged,
                "totalParagraphs": len(plag_list),
                "estimatedRatio": overall_ratio,
                "exclCitationRatio": excl_ratio,
                "citationParagraphs": cited_paras,
                "exactCount": exact_cnt,
                "fuzzyCount": fuzzy_cnt,
                "semanticCount": sem_cnt,
                "corpusDocCount": int((corpus_stats or {}).get("indexedFiles") or (corpus_stats or {}).get("totalFiles") or 0),
            },
            "paragraphs": plag_list,
        },
        "aigc": {
            "tier": "l2" if l2_tier else "l0",
            "modelName": l2_tier.split(":", 1)[1] if l2_tier else "",
            "summary": {
                "highCount": aigc_high,
                "midCount": aigc_mid,
                "lowCount": aigc_low,
                "cacheHits": cache_stats["aigcL2"]["hits"] if l2_tier else cache_stats["aigcL0"]["hits"],
                "skippedShort": aigc_skipped,
            },
            "paragraphs": aigc_list,
        },
        "summary": {
            "totalParagraphs": len(para_items),
            "proseParagraphs": prose_count,
            "tableBlocks": table_count,
            "plagOverallRatio": overall_ratio,
            "plagExclCitationRatio": excl_ratio,
            "plagFlaggedCount": plag_flagged,
            "aigcHighCount": aigc_high,
            "aigcMidCount": aigc_mid,
            "aigcMeanScore": round(sum(aigc_scores) / len(aigc_scores), 1) if aigc_scores else 0.0,
            "tiersExecuted": list(tiers_executed),
            "corpusStats": corpus_stats,
            "cacheStats": summary_cache,
            "elapsedMs": int((time.perf_counter() - t0) * 1000),
        },
        "cacheStats": summary_cache,
    }


def _para_cache_sha(p: dict) -> str:
    cite_bits = "".join("1" if s.get("hasCitation") else "0" for s in p.get("sentences") or [])
    return _sha256_text(f"{p['visibleText']}\n#tbl={int(bool(p.get('isTable')))}#c={cite_bits}")


def _run_l0_stage(payload: dict, para_items: list, cache: ParaCache, cache_stats: dict, emit_progress):
    from integrity_aigc import _compile_cliche_patterns, compute_metronome_flags, score_single_para_l0
    from integrity_plag import index_corpus, load_corpus_data, scan_plag_l0

    cache_root = payload.get("cacheRoot") or payload.get("cacheRootDir")
    plag_sens = str(payload.get("plagSensitivity") or payload.get("sensitivity") or "standard").lower()
    ai_sens = str(payload.get("aiSensitivity") or payload.get("sensitivity") or "standard").lower()
    enable_plag = bool(payload.get("runPlag", payload.get("enablePlag", True)))
    enable_aigc = bool(payload.get("runAigc", payload.get("enableAigc", True)))
    ignore_terms = payload.get("ignoreTerms")
    if ignore_terms is None:
        ignore_terms = payload.get("whitelistTerms") or []
    custom_cliches = payload.get("customCliches") or []
    exclude_file = payload.get("excludeFile") or payload.get("docPath") or payload.get("filePath")

    plag_map = {}
    aigc_map = {}
    tiers = []
    corpus_data = {"fingerprint": "", "docs": {}, "sentences": [], "stats": {"totalFiles": 0, "totalSentences": 0}}

    if enable_plag:
        tiers.append("plag_L0")
        corpus_data = load_corpus_data(cache_root)
        if not corpus_data.get("fingerprint") and payload.get("corpusDirs") and payload.get("reindexIfStale", True):
            index_corpus(
                corpus_dirs=payload.get("corpusDirs") or [],
                cache_root=cache_root,
                exclude_file=exclude_file,
                build_bge=False,
                emit_progress=emit_progress,
            )
            corpus_data = load_corpus_data(cache_root)

        corpus_fp = corpus_data.get("fingerprint") or "empty"
        plag_sig = f"{corpus_fp}|sens={plag_sens}|ign={_stable_list_hash(ignore_terms)}"
        missed = []
        for p in para_items:
            sha = _para_cache_sha(p)
            cached = cache.get(sha, "plag_l0", plag_sig)
            if cached is not None:
                rec = dict(cached)
                rec["blockId"] = p["blockId"]
                rec["blockIndex"] = p["blockIndex"]
                rec["bodyIndex"] = p["bodyIndex"]
                plag_map[p["blockId"]] = rec
                cache_stats["plagL0"]["hits"] += 1
            else:
                missed.append((p, sha))
                cache_stats["plagL0"]["misses"] += 1
        if missed:
            computed = scan_plag_l0([p for p, _ in missed], corpus_data, ignore_terms=ignore_terms, sensitivity=plag_sens)
            to_put = []
            for p, sha in missed:
                res = computed[p["blockId"]]
                plag_map[p["blockId"]] = res
                to_put.append((sha, "plag_l0", plag_sig, res))
            cache.put_many(to_put)

    if enable_aigc:
        tiers.append("aigc_L0")
        prose_only = [p for p in para_items if not p.get("isTable")]
        metro_flags = compute_metronome_flags(prose_only)
        patterns = _compile_cliche_patterns(custom_cliches)
        cl_hash = _stable_list_hash(custom_cliches)
        to_put = []
        for p in prose_only:
            bid = p["blockId"]
            sha = _para_cache_sha(p)
            mflag = bool(metro_flags.get(bid, False))
            aigc_sig = f"l0|sens={ai_sens}|cl={cl_hash}|m={int(mflag)}"
            cached = cache.get(sha, "aigc_l0", aigc_sig)
            if cached is not None:
                rec = dict(cached)
                rec["blockId"] = bid
                rec["_cached"] = True
                aigc_map[bid] = rec
                cache_stats["aigcL0"]["hits"] += 1
            else:
                res = score_single_para_l0(p, patterns, metronome_flag=mflag, sensitivity=ai_sens)
                aigc_map[bid] = res
                cache_stats["aigcL0"]["misses"] += 1
                to_put.append((sha, "aigc_l0", aigc_sig, res))
        cache.put_many(to_put)

    return plag_map, aigc_map, tiers, corpus_data


def cmd_scan(payload: dict, emit, emit_progress) -> None:
    from integrity_models import (
        enforce_offline_env,
        get_model_dir,
        get_model_revision_sig,
        verify_local_model_dir,
    )

    t0 = time.perf_counter()
    cache_root = payload.get("cacheRoot") or payload.get("cacheRootDir")
    if not cache_root:
        raise ValueError("cacheRoot is required")
    enforce_offline_env(cache_root)

    from integrity_aigc import compute_aigc_l2_raw, merge_l2_raw_with_l0
    from integrity_plag import (
        aggregate_plag_hits,
        ensure_l1_embeddings,
        get_l1_embeddings_path,
        get_plag_thresholds,
        resolve_l1_model_id,
        scan_plag_l1,
    )
    from integrity_text import extract_prose_blocks, load_blocks_from_file

    blocks = payload.get("blocks") or []
    doc_path = payload.get("docPath") or payload.get("filePath") or ""
    if not blocks and doc_path:
        blocks = load_blocks_from_file(doc_path)

    include_tables = bool(payload.get("includeTables", True))
    para_items = extract_prose_blocks(blocks, include_tables=include_tables)
    plag_sens = str(payload.get("plagSensitivity") or payload.get("sensitivity") or "standard").lower()
    ai_sens = str(payload.get("aiSensitivity") or payload.get("sensitivity") or "standard").lower()
    enable_plag = bool(payload.get("runPlag", payload.get("enablePlag", True)))
    enable_aigc = bool(payload.get("runAigc", payload.get("enableAigc", True)))
    l1_flag = bool(payload.get("enablePlagL1", payload.get("enableL1", False)))
    l1_model_id = resolve_l1_model_id(payload.get("plagL1Model") or (payload.get("l1ModelId") if l1_flag else None), l1_flag)
    raw_aigc_l2 = str(payload.get("aigcL2Model") or "").strip()
    if raw_aigc_l2.lower() == "none":
        enable_l2 = False
        l2_model_id = str(payload.get("l2ModelId") or "qwen2.5-0.5b")
    else:
        l2_model_id = raw_aigc_l2 or str(payload.get("l2ModelId") or "qwen2.5-0.5b")
        default_l2_on = bool(raw_aigc_l2)
        enable_l2 = bool(payload.get("enableAigcL2", payload.get("enableL2", default_l2_on)))

    cache_stats = {
        "plagL0": {"hits": 0, "misses": 0},
        "plagL1": {"hits": 0, "misses": 0},
        "aigcL0": {"hits": 0, "misses": 0},
        "aigcL2": {"hits": 0, "misses": 0},
    }
    cache = ParaCache(cache_root)
    try:
        plag_map, aigc_map, tiers, corpus_data = _run_l0_stage(payload, para_items, cache, cache_stats, emit_progress)
        l0_snap = _assemble_scan_output(para_items, plag_map, aigc_map, tiers, corpus_data["stats"], cache_stats, t0)
        emit({"type": "partial", "stage": "l0", **l0_snap})

        # L1 Semantic Plagiarism (BGE or Multilingual-E5) with stale-.npz auto-rebuild
        if enable_plag and l1_model_id != "none" and para_items:
            m_dir = get_model_dir(cache_root, l1_model_id)
            m_ok, _ = verify_local_model_dir(l1_model_id, m_dir)
            total_corpus_sents = int((corpus_data.get("stats") or {}).get("totalSentences") or len(corpus_data.get("sentences") or []))
            if m_ok and total_corpus_sents > 0:
                ensure_l1_embeddings(cache_root, corpus_data, l1_model_id, emit_progress=emit_progress)
            npz_path = get_l1_embeddings_path(cache_root, l1_model_id)
            if m_ok and os.path.isfile(npz_path):
                tiers.append(f"plag_L1:{l1_model_id}")
                corpus_fp = corpus_data.get("fingerprint") or "empty"
                l1_rev = get_model_revision_sig(cache_root, l1_model_id)
                l1_sig = f"{corpus_fp}|m={l1_rev}|sens={plag_sens}"
                cfg = get_plag_thresholds(plag_sens)
                l1_missed = []
                l1_hits_by_bid = {}
                for p in para_items:
                    sha = _para_cache_sha(p)
                    cached = cache.get(sha, "plag_l1", l1_sig)
                    if cached is not None:
                        l1_hits_by_bid[p["blockId"]] = cached
                        cache_stats["plagL1"]["hits"] += 1
                    else:
                        l1_missed.append((p, sha))
                        cache_stats["plagL1"]["misses"] += 1
                if l1_missed:
                    computed_l1 = scan_plag_l1(
                        [p for p, _ in l1_missed],
                        cache_root=cache_root,
                        model_dir=m_dir,
                        sensitivity=plag_sens,
                        emit_progress=emit_progress,
                        l0_results=plag_map,
                        model_id=l1_model_id,
                        expected_fingerprint=corpus_fp,
                    )
                    to_put = []
                    for p, sha in l1_missed:
                        sem_hits = computed_l1.get(p["blockId"], [])
                        l1_hits_by_bid[p["blockId"]] = sem_hits
                        to_put.append((sha, "plag_l1", l1_sig, sem_hits))
                    cache.put_many(to_put)
                for p in para_items:
                    bid = p["blockId"]
                    sem_hits = l1_hits_by_bid.get(bid) or []
                    if sem_hits and bid in plag_map:
                        merged = list(plag_map[bid].get("hits") or []) + list(sem_hits)
                        plag_map[bid] = aggregate_plag_hits(p, merged, cfg["para_thresh"])

        # L2 Deep AIGC (Binoculars + Fast-DetectGPT): cache raw model stats only, re-fuse with fresh L0 in 0ms
        if enable_aigc and enable_l2 and para_items:
            m_dir = get_model_dir(cache_root, l2_model_id)
            m_ok, _ = verify_local_model_dir(l2_model_id, m_dir)
            if m_ok:
                tiers.append(f"aigc_L2:{l2_model_id}")
                l2_rev = get_model_revision_sig(cache_root, l2_model_id)
                l2_missed = []
                for p in para_items:
                    bid = p["blockId"]
                    if p.get("isTable") or bid not in aigc_map or aigc_map[bid].get("shortSkipped"):
                        continue
                    raw_sha = _sha256_text(p["visibleText"])
                    cached_raw = cache.get(raw_sha, "aigc_l2_raw", l2_rev)
                    if cached_raw is not None:
                        rec = merge_l2_raw_with_l0(aigc_map[bid], cached_raw, l2_model_id, ai_sens)
                        rec["blockId"] = bid
                        rec["_cached"] = True
                        aigc_map[bid] = rec
                        cache_stats["aigcL2"]["hits"] += 1
                    else:
                        l2_missed.append((p, raw_sha))
                        cache_stats["aigcL2"]["misses"] += 1
                if l2_missed:
                    computed_raw = compute_aigc_l2_raw(
                        [p for p, _ in l2_missed],
                        model_id=l2_model_id,
                        model_dir=m_dir,
                        l0_map=aigc_map,
                        emit_progress=emit_progress,
                    )
                    to_put = []
                    for p, raw_sha in l2_missed:
                        bid = p["blockId"]
                        if bid in computed_raw:
                            raw_stats = computed_raw[bid]
                            aigc_map[bid] = merge_l2_raw_with_l0(aigc_map[bid], raw_stats, l2_model_id, ai_sens)
                            to_put.append((raw_sha, "aigc_l2_raw", l2_rev, raw_stats))
                    cache.put_many(to_put)

        final_snap = _assemble_scan_output(para_items, plag_map, aigc_map, tiers, corpus_data["stats"], cache_stats, t0)
        emit({"type": "result", "ok": True, "command": "scan", **final_snap})
    finally:
        cache.close()


_COMMANDS = {
    "probe": cmd_probe,
    "download_model": cmd_download_model,
    "index_corpus": cmd_index_corpus,
    "scan": cmd_scan,
    "import_report": cmd_import_report,
}


def main() -> None:
    proto_out = _setup_proto_stream()
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    emit, emit_progress = _make_emitter(proto_out)
    try:
        if len(sys.argv) < 2 or sys.argv[1] not in _COMMANDS:
            raise ValueError(f"Unknown command; expected one of {sorted(_COMMANDS.keys())}")
        cmd = sys.argv[1]
        raw_bytes = sys.stdin.buffer.read()
        raw_in = raw_bytes.decode("utf-8-sig").strip()
        payload = json.loads(raw_in) if raw_in else {}
        if not isinstance(payload, dict):
            raise ValueError("Stdin payload must be a JSON object")
        _COMMANDS[cmd](payload, emit, emit_progress)
        proto_out.flush()
        sys.exit(0)
    except SystemExit:
        raise
    except Exception as exc:
        emit({
            "type": "error",
            "ok": False,
            "error": str(exc),
            "message": str(exc),
            "errorType": type(exc).__name__,
        })
        proto_out.flush()
        sys.exit(1)


if __name__ == "__main__":
    main()
