# -*- coding: utf-8 -*-
"""Incremental corpus indexer, L0 dual-channel CNKI-5.3 matcher, and L1 BGE semantic matcher."""

import gc
import hashlib
import json
import os
from collections import defaultdict
from datetime import datetime, timezone

import numpy as np

from integrity_models import get_model_dir, verify_local_model_dir
from integrity_text import clean_for_match, parse_corpus_file, strip_stopwords

INDEX_SCHEMA_VERSION = "1.1"
SKIP_DIR_NAMES = frozenset({
    ".git", "node_modules", "_envs", ".venv", "__pycache__", ".hg", ".svn", ".idea", ".vscode",
})
SUPPORTED_EXTS = frozenset({".pdf", ".docx", ".md", ".txt", ".tex"})
MAX_DEPTH = 8
MAX_FILES = 2000
MAX_FILE_BYTES = 50 * 1024 * 1024

PLAG_SENSITIVITY = {
    "relaxed": {"exact_min": 16, "fuzzy_min": 0.58, "para_thresh": 0.08, "sem_min": 0.88},
    "standard": {"exact_min": 13, "fuzzy_min": 0.50, "para_thresh": 0.05, "sem_min": 0.85},
    "strict": {"exact_min": 11, "fuzzy_min": 0.42, "para_thresh": 0.03, "sem_min": 0.82},
}


def get_plag_thresholds(sensitivity: str) -> dict:
    return PLAG_SENSITIVITY.get(str(sensitivity or "standard").lower(), PLAG_SENSITIVITY["standard"])


def _write_json_atomic(path: str, data: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    os.replace(tmp, path)


def _normalize_corpus_dirs(corpus_dirs: list) -> list:
    """Accept plain path strings or {'path': '...', 'enabled': True} dicts, skipping disabled entries."""
    out = []
    for raw_item in (corpus_dirs or []):
        if not raw_item:
            continue
        if isinstance(raw_item, dict):
            if raw_item.get("enabled") is False:
                continue
            raw_path = raw_item.get("path") or raw_item.get("dir") or ""
        elif isinstance(raw_item, str):
            raw_path = raw_item
        else:
            continue
        p = str(raw_path).strip()
        if p:
            out.append(os.path.abspath(p))
    return out


def _walk_corpus_files(corpus_dirs: list, exclude_file: str = None) -> list:
    exclude_norm = None
    if exclude_file:
        try:
            exclude_norm = os.path.normcase(os.path.realpath(exclude_file))
        except OSError:
            exclude_norm = os.path.normcase(os.path.abspath(exclude_file))

    seen = set()
    found = []

    def _scan(root_label: str, root_abs: str, cur_dir: str, depth: int):
        if depth > MAX_DEPTH or len(found) >= MAX_FILES:
            return
        try:
            entries = sorted(os.scandir(cur_dir), key=lambda e: e.name.lower())
        except OSError:
            return
        for ent in entries:
            if len(found) >= MAX_FILES:
                return
            try:
                if ent.is_symlink():
                    continue
                if ent.is_dir(follow_symlinks=False):
                    if ent.name in SKIP_DIR_NAMES or ent.name.startswith("."):
                        continue
                    _scan(root_label, root_abs, ent.path, depth + 1)
                    continue
                if not ent.is_file(follow_symlinks=False):
                    continue
                ext = os.path.splitext(ent.name)[1].lower()
                if ext not in SUPPORTED_EXTS:
                    continue
                st = ent.stat(follow_symlinks=False)
                if st.st_size <= 0 or st.st_size > MAX_FILE_BYTES:
                    continue
                abs_p = os.path.abspath(ent.path)
                norm_p = os.path.normcase(abs_p)
                if exclude_norm and norm_p == exclude_norm:
                    continue
                if norm_p in seen:
                    continue
                seen.add(norm_p)
                rel = os.path.relpath(abs_p, root_abs).replace("\\", "/")
                rel_label = f"{root_label}/{rel}" if rel != "." else ent.name
                found.append({
                    "absPath": abs_p,
                    "normPath": norm_p,
                    "relLabel": rel_label,
                    "mtimeNs": int(st.st_mtime_ns),
                    "size": int(st.st_size),
                })
            except OSError:
                continue

    for d_abs in _normalize_corpus_dirs(corpus_dirs):
        if not os.path.isdir(d_abs) or os.path.islink(d_abs):
            continue
        label = os.path.basename(d_abs.rstrip("\\/")) or "corpus"
        _scan(label, d_abs, d_abs, 0)
    return found


def _corpus_paths(cache_root: str) -> dict:
    root = os.path.join(os.path.abspath(cache_root), "corpus")
    docs_dir = os.path.join(root, "docs")
    os.makedirs(docs_dir, exist_ok=True)
    return {
        "root": root,
        "docsDir": docs_dir,
        "manifest": os.path.join(root, "corpus_manifest.json"),
    }


def get_l1_embeddings_path(cache_root: str, model_id: str) -> str:
    root = os.path.join(os.path.abspath(cache_root), "corpus")
    os.makedirs(root, exist_ok=True)
    return os.path.join(root, f"embeddings_{model_id}.npz")


def _compute_corpus_fingerprint(files_map: dict) -> str:
    h = hashlib.sha256()
    h.update(f"schema:{INDEX_SCHEMA_VERSION}\n".encode("utf-8"))
    for norm_p in sorted(files_map.keys()):
        rec = files_map[norm_p]
        line = f"{norm_p}|{rec.get('mtimeNs')}|{rec.get('size')}|{rec.get('docId')}|{rec.get('sentCount')}\n"
        h.update(line.encode("utf-8"))
    return h.hexdigest()


def resolve_l1_model_id(plag_l1_model: str = None, enable_plag_l1: bool = False) -> str:
    val = str(plag_l1_model or "").strip()
    if val.lower() == "none":
        return "none"
    if val in ("bge-small-zh-v1.5", "multilingual-e5-small"):
        return val
    if enable_plag_l1:
        return "bge-small-zh-v1.5"
    return "none"


def index_corpus(
    corpus_dirs: list,
    cache_root: str,
    exclude_file: str = None,
    build_bge: bool = False,
    emit_progress=None,
    l1_model_id: str = None,
) -> dict:
    """Incrementally parse & index local corpus files and optionally build L1 embeddings."""
    paths = _corpus_paths(cache_root)
    old_files = {}
    if os.path.isfile(paths["manifest"]):
        try:
            with open(paths["manifest"], "r", encoding="utf-8") as fh:
                old_manifest = json.load(fh)
            if old_manifest.get("schemaVersion") == INDEX_SCHEMA_VERSION:
                old_files = old_manifest.get("files") or {}
        except Exception:
            old_files = {}

    discovered = _walk_corpus_files(corpus_dirs, exclude_file=exclude_file)
    total = len(discovered)
    new_files = {}
    reused = 0
    parsed = 0
    skipped = 0
    total_sents = 0

    for idx, item in enumerate(discovered):
        norm_p = item["normPath"]
        doc_id = hashlib.sha256(norm_p.encode("utf-8")).hexdigest()[:16]
        doc_path = os.path.join(paths["docsDir"], f"{doc_id}.json")
        prev = old_files.get(norm_p)

        if (
            isinstance(prev, dict)
            and prev.get("mtimeNs") == item["mtimeNs"]
            and prev.get("size") == item["size"]
            and prev.get("docId") == doc_id
            and (prev.get("skipped") or os.path.isfile(doc_path))
        ):
            rec = dict(prev)
            rec["relLabel"] = item["relLabel"]
            new_files[norm_p] = rec
            reused += 1
            if rec.get("skipped"):
                skipped += 1
            else:
                total_sents += int(rec.get("sentCount") or 0)
        else:
            if emit_progress:
                emit_progress("index", idx, max(1, total), f"Parsing {item['relLabel']}")
            res = parse_corpus_file(item["absPath"])
            sents = res.get("sentences") or []
            is_skip = bool(res.get("skipped"))
            if not is_skip:
                _write_json_atomic(doc_path, {
                    "docId": doc_id,
                    "title": res.get("title") or os.path.basename(item["absPath"]),
                    "relLabel": item["relLabel"],
                    "sentences": sents,
                })
                parsed += 1
                total_sents += len(sents)
            else:
                skipped += 1
            new_files[norm_p] = {
                "mtimeNs": item["mtimeNs"],
                "size": item["size"],
                "docId": doc_id,
                "title": res.get("title") or os.path.basename(item["absPath"]),
                "relLabel": item["relLabel"],
                "sentCount": len(sents),
                "skipped": is_skip,
                "reason": res.get("reason"),
            }

    active_ids = {rec["docId"] for rec in new_files.values() if not rec.get("skipped")}
    try:
        for fn in os.listdir(paths["docsDir"]):
            if fn.endswith(".json") and fn[:-5] not in active_ids:
                try:
                    os.remove(os.path.join(paths["docsDir"], fn))
                except OSError:
                    pass
    except OSError:
        pass

    fingerprint = _compute_corpus_fingerprint(new_files)
    manifest = {
        "schemaVersion": INDEX_SCHEMA_VERSION,
        "fingerprint": fingerprint,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "corpusDirs": _normalize_corpus_dirs(corpus_dirs),
        "files": new_files,
        "stats": {
            "totalFiles": total,
            "indexedFiles": total - skipped,
            "reusedFiles": reused,
            "parsedFiles": parsed,
            "skippedFiles": skipped,
            "totalSentences": total_sents,
        },
    }
    _write_json_atomic(paths["manifest"], manifest)
    if emit_progress:
        emit_progress("index", total, max(1, total), f"Indexed {total - skipped} files ({total_sents} sents)")

    target_l1 = resolve_l1_model_id(l1_model_id, enable_plag_l1=build_bge)
    l1_built = None
    if target_l1 != "none":
        l1_built = _build_corpus_l1_embeddings(cache_root, manifest, target_l1, emit_progress=emit_progress)
    manifest["l1Embeddings"] = l1_built
    return manifest


def _encode_l1_texts(
    texts: list,
    model_id: str,
    model_dir: str,
    role: str = "passage",
    batch_size: int = 64,
    emit_progress=None,
) -> np.ndarray:
    """Strictly offline embedding encoder: BGE (CLS) or Multilingual-E5 (prefix + mean pool)."""
    import torch
    from transformers import AutoModel, AutoTokenizer

    is_e5 = "e5" in model_id.lower()
    if is_e5:
        prefix = "query: " if role == "query" else "passage: "
        proc_texts = [prefix + t for t in texts]
    else:
        proc_texts = list(texts)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    tokenizer = None
    model = None
    try:
        tokenizer = AutoTokenizer.from_pretrained(
            model_dir,
            local_files_only=True,
            trust_remote_code=False,
        )
        model = AutoModel.from_pretrained(
            model_dir,
            local_files_only=True,
            trust_remote_code=False,
            use_safetensors=True,
        )
        model.to(device)
        model.eval()

        chunks = []
        total = len(proc_texts)
        with torch.inference_mode():
            for start in range(0, total, batch_size):
                batch = proc_texts[start: start + batch_size]
                enc = tokenizer(
                    batch,
                    padding=True,
                    truncation=True,
                    max_length=256,
                    return_tensors="pt",
                )
                enc = {k: v.to(device) for k, v in enc.items()}
                out = model(**enc)
                hidden = out.last_hidden_state
                if is_e5:
                    mask = enc["attention_mask"].unsqueeze(-1).float()
                    summed = (hidden.float() * mask).sum(dim=1)
                    denom = mask.sum(dim=1).clamp_min(1e-6)
                    emb = summed / denom
                else:
                    emb = hidden[:, 0].float()
                emb = torch.nn.functional.normalize(emb, p=2, dim=-1)
                chunks.append(emb.cpu().numpy())
                if emit_progress and total > batch_size:
                    emit_progress("l1_encode", min(start + batch_size, total), total, f"Encoding {model_id}")
        if not chunks:
            return np.zeros((0, 384), dtype=np.float32)
        return np.concatenate(chunks, axis=0).astype(np.float32, copy=False)
    finally:
        del model
        del tokenizer
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


def _build_corpus_l1_embeddings(
    cache_root: str,
    manifest: dict,
    model_id: str,
    emit_progress=None,
) -> dict:
    model_dir = get_model_dir(cache_root, model_id)
    ok, reason = verify_local_model_dir(model_id, model_dir)
    if not ok:
        return {"built": False, "modelId": model_id, "reason": f"model_unavailable:{reason}"}

    npz_path = get_l1_embeddings_path(cache_root, model_id)
    fp = manifest.get("fingerprint") or ""
    if os.path.isfile(npz_path):
        try:
            with np.load(npz_path, allow_pickle=False) as existing:
                old_fp = str(existing["fingerprint"].item()) if "fingerprint" in existing else ""
                if old_fp == fp:
                    return {
                        "built": True,
                        "reused": True,
                        "modelId": model_id,
                        "count": int(existing["embeddings"].shape[0]),
                        "path": npz_path,
                    }
        except Exception:
            pass

    corpus_data = load_corpus_data(cache_root)
    sents = corpus_data.get("sentences") or []
    if not sents:
        return {"built": False, "modelId": model_id, "reason": "empty_corpus"}

    texts = [s["text"] for s in sents]
    embs = _encode_l1_texts(texts, model_id, model_dir, role="passage", emit_progress=emit_progress)
    doc_ids = np.array([s["docId"] for s in sents], dtype="<U32")
    sent_indices = np.array([s["sentIdx"] for s in sents], dtype=np.int32)
    tmp_npz = f"{npz_path}.tmp.{os.getpid()}.npz"
    np.savez(
        tmp_npz,
        embeddings=embs.astype(np.float16),
        doc_ids=doc_ids,
        sent_indices=sent_indices,
        fingerprint=np.array(fp),
        model_id=np.array(model_id),
    )
    os.replace(tmp_npz, npz_path)
    return {"built": True, "reused": False, "modelId": model_id, "count": len(sents), "path": npz_path}


def load_corpus_data(cache_root: str) -> dict:
    paths = _corpus_paths(cache_root)
    empty = {"fingerprint": "", "docs": {}, "sentences": [], "stats": {"totalFiles": 0, "totalSentences": 0}}
    if not os.path.isfile(paths["manifest"]):
        return empty
    try:
        with open(paths["manifest"], "r", encoding="utf-8") as fh:
            manifest = json.load(fh)
    except Exception:
        return empty
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != INDEX_SCHEMA_VERSION:
        return empty
    docs = {}
    sentences = []
    files_map = manifest.get("files") or {}
    for norm_p in sorted(files_map.keys()):
        rec = files_map[norm_p]
        if rec.get("skipped"):
            continue
        doc_id = rec.get("docId")
        doc_path = os.path.join(paths["docsDir"], f"{doc_id}.json")
        if not os.path.isfile(doc_path):
            continue
        try:
            with open(doc_path, "r", encoding="utf-8") as dfh:
                dobj = json.load(dfh)
        except Exception:
            continue
        doc_meta = {
            "docId": doc_id,
            "title": dobj.get("title") or rec.get("title") or doc_id,
            "relLabel": dobj.get("relLabel") or rec.get("relLabel") or doc_id,
            "sentences": dobj.get("sentences") or [],
        }
        docs[doc_id] = doc_meta
        for s_idx, s in enumerate(doc_meta["sentences"]):
            sentences.append({
                "globalIdx": len(sentences),
                "docId": doc_id,
                "sentIdx": s_idx,
                "title": doc_meta["title"],
                "relLabel": doc_meta["relLabel"],
                "text": s.get("text") or "",
                "clean": s.get("clean") or "",
                "nostop": s.get("nostop") or "",
            })
    return {
        "fingerprint": manifest.get("fingerprint") or "",
        "docs": docs,
        "sentences": sentences,
        "stats": manifest.get("stats") or {"totalFiles": len(docs), "totalSentences": len(sentences)},
    }


_EXACT_SEED_LEN = 7
_EXACT_SEED_STEP = 3
_FUZZY_GRAM_LEN = 5


def _build_ignore_mask(clean_text: str, clean_ignore_terms: list) -> list:
    n = len(clean_text)
    mask = [False] * n
    if not clean_ignore_terms or n == 0:
        return mask
    for term in clean_ignore_terms:
        tlen = len(term)
        if tlen < 2 or tlen > n:
            continue
        start = 0
        while True:
            pos = clean_text.find(term, start)
            if pos < 0:
                break
            for k in range(pos, pos + tlen):
                mask[k] = True
            start = pos + 1
    return mask


def _build_l0_indices(corpus_sents: list) -> dict:
    exact_idx = defaultdict(list)
    fuzzy_idx = defaultdict(list)
    total_sents = len(corpus_sents)

    for sid, sent in enumerate(corpus_sents):
        c = sent["clean"]
        clen = len(c)
        if clen >= _EXACT_SEED_LEN:
            last_start = clen - _EXACT_SEED_LEN
            pos = 0
            while pos <= last_start:
                exact_idx[c[pos: pos + _EXACT_SEED_LEN]].append((sid, pos))
                pos += _EXACT_SEED_STEP
            if last_start % _EXACT_SEED_STEP != 0:
                exact_idx[c[last_start: last_start + _EXACT_SEED_LEN]].append((sid, last_start))

        ns = sent["nostop"]
        nslen = len(ns)
        if nslen >= 10:
            seen_grams = set()
            for gpos in range(0, nslen - _FUZZY_GRAM_LEN + 1):
                gram = ns[gpos: gpos + _FUZZY_GRAM_LEN]
                if gram not in seen_grams:
                    seen_grams.add(gram)
                    fuzzy_idx[gram].append(sid)

    # Cap ubiquitous boilerplate 5-grams (DF cap)
    df_cap = max(25, int(0.05 * max(1, total_sents)))
    if total_sents > df_cap:
        for gram in [g for g, lst in fuzzy_idx.items() if len(lst) > df_cap]:
            del fuzzy_idx[gram]

    return {"exact": exact_idx, "fuzzy": fuzzy_idx, "totalSents": total_sents}


def _find_exact_hits(
    clean_text: str,
    mask: list,
    corpus_sents: list,
    exact_idx: dict,
    exact_min: int,
) -> list:
    n = len(clean_text)
    if n < exact_min:
        return []
    seen_diags = set()
    raw_hits = []
    pos = 0
    limit = n - _EXACT_SEED_LEN + 1
    while pos < limit:
        if any(mask[pos: pos + _EXACT_SEED_LEN]):
            pos += 1
            continue
        seed = clean_text[pos: pos + _EXACT_SEED_LEN]
        postings = exact_idx.get(seed)
        if not postings:
            pos += 1
            continue
        for sid, c_pos in postings:
            diag = (sid, c_pos - pos)
            if diag in seen_diags:
                continue
            c_txt = corpus_sents[sid]["clean"]
            c_len = len(c_txt)
            ts, cs = pos, c_pos
            while ts > 0 and cs > 0 and not mask[ts - 1] and clean_text[ts - 1] == c_txt[cs - 1]:
                ts -= 1
                cs -= 1
            te, ce = pos + _EXACT_SEED_LEN, c_pos + _EXACT_SEED_LEN
            while te < n and ce < c_len and not mask[te] and clean_text[te] == c_txt[ce]:
                te += 1
                ce += 1
            seen_diags.add(diag)
            if te - ts >= exact_min:
                raw_hits.append((ts, te, sid, cs, ce))
        pos += 1

    # Deduplicate heavily overlapping exact hits (keep longest first)
    raw_hits.sort(key=lambda h: (-(h[1] - h[0]), h[0]))
    kept = []
    for cand in raw_hits:
        ts, te = cand[0], cand[1]
        dup = False
        for k in kept:
            ov = min(te, k[1]) - max(ts, k[0])
            if ov > 0 and ov >= 0.85 * (te - ts):
                dup = True
                break
        if not dup:
            kept.append(cand)
    kept.sort(key=lambda h: h[0])
    return kept


def _merge_intervals(spans: list) -> list:
    valid = [(int(a), int(b)) for a, b in spans if b > a]
    if not valid:
        return []
    valid.sort()
    merged = [valid[0]]
    for a, b in valid[1:]:
        pa, pb = merged[-1]
        if a <= pb:
            merged[-1] = (pa, max(pb, b))
        else:
            merged.append((a, b))
    return merged


def _union_len(spans: list) -> int:
    return sum(b - a for a, b in _merge_intervals(spans))


def _subtract_intervals(base_spans: list, cut_spans: list) -> list:
    merged_base = _merge_intervals(base_spans)
    merged_cut = _merge_intervals(cut_spans)
    if not merged_base or not merged_cut:
        return merged_base
    out = []
    for a, b in merged_base:
        cur = a
        for ca, cb in merged_cut:
            if cb <= cur:
                continue
            if ca >= b:
                break
            if ca > cur:
                out.append((cur, ca))
            cur = max(cur, cb)
            if cur >= b:
                break
        if cur < b:
            out.append((cur, b))
    return out


def _window_trigram_matched(t_grams: list, tlen: int, c_sub: str) -> int:
    c_grams = {c_sub[i: i + 3] for i in range(len(c_sub) - 2)}
    covered = [False] * tlen
    for i, g in enumerate(t_grams):
        if g in c_grams:
            covered[i] = True
            covered[i + 1] = True
            covered[i + 2] = True
    return sum(1 for x in covered if x)


def _dispersed_trigram_coverage(t_nostop: str, c_nostop: str) -> tuple:
    tlen = len(t_nostop)
    clen = len(c_nostop)
    if tlen < 3 or clen < 3:
        return 0, 0.0
    t_grams = [t_nostop[i: i + 3] for i in range(tlen - 2)]
    win_w = max(int(tlen * 2.4), 48)
    if clen <= win_w:
        matched = _window_trigram_matched(t_grams, tlen, c_nostop)
        return matched, matched / tlen

    step = max(8, win_w // 4)
    best_matched = 0
    last_start = clen - win_w
    for start in range(0, last_start + 1, step):
        m = _window_trigram_matched(t_grams, tlen, c_nostop[start: start + win_w])
        if m > best_matched:
            best_matched = m
    if last_start % step != 0:
        m = _window_trigram_matched(t_grams, tlen, c_nostop[last_start: clen])
        if m > best_matched:
            best_matched = m
    return best_matched, best_matched / tlen


def _find_fuzzy_hits(
    para_item: dict,
    mask: list,
    exact_raw: list,
    corpus_sents: list,
    fuzzy_idx: dict,
    fuzzy_min: float,
) -> list:
    vis = para_item["visibleText"]
    omap = para_item["offsetMap"]
    exact_merged = _merge_intervals([(ts, te) for ts, te, _sid, _cs, _ce in exact_raw])
    hits = []

    for sent in para_item["sentences"]:
        cs, ce = sent["cleanStart"], sent["cleanEnd"]
        slen = ce - cs
        if slen < 10:
            continue
        # Skip sentence if already >= 80% covered by exact matches
        ov = sum(max(0, min(ce, eb) - max(cs, ea)) for ea, eb in exact_merged)
        if ov >= 0.80 * slen:
            continue
        exact_sids = {sid for ts, te, sid, _c0, _c1 in exact_raw if ts < ce and cs < te}

        masked_vis_idx = {omap[k] for k in range(cs, ce) if mask[k]}
        vs, ve = sent["visStart"], sent["visEnd"]
        if masked_vis_idx:
            s_vis = "".join(" " if (vs + i) in masked_vis_idx else ch for i, ch in enumerate(vis[vs:ve]))
        else:
            s_vis = vis[vs:ve]
        t_nostop = strip_stopwords(s_vis)
        if len(t_nostop) < 10:
            continue

        cand_counts = defaultdict(int)
        seen_t_grams = set()
        for pos in range(0, len(t_nostop) - _FUZZY_GRAM_LEN + 1):
            gram = t_nostop[pos: pos + _FUZZY_GRAM_LEN]
            if gram in seen_t_grams:
                continue
            seen_t_grams.add(gram)
            for sid in fuzzy_idx.get(gram, ()):
                cand_counts[sid] += 1
        if not cand_counts:
            continue

        min_shared = 1 if len(t_nostop) <= 16 else 2
        top_cands = sorted(
            ((cnt, sid) for sid, cnt in cand_counts.items() if cnt >= min_shared),
            reverse=True,
        )[:12]
        best = None
        for _cnt, sid in top_cands:
            if sid in exact_sids:
                continue
            c_ns = corpus_sents[sid]["nostop"]
            matched_chars, cov = _dispersed_trigram_coverage(t_nostop, c_ns)
            if matched_chars >= 10 and cov >= fuzzy_min:
                if best is None or cov > best[0]:
                    best = (cov, sid)
        if best is not None:
            cov, sid = best
            hits.append((cs, ce, sid, round(cov, 4)))
    return hits


def aggregate_plag_hits(para_item: dict, raw_hits: list, para_thresh: float) -> dict:
    """Compute overall ratio, single-source ratios (CNKI 5% rule), and citation-excluded ratio."""
    vis = para_item["visibleText"]
    omap = para_item["offsetMap"]
    total_chars = len(para_item["cleanText"])
    sents = para_item["sentences"]
    cited_spans = [(s["cleanStart"], s["cleanEnd"]) for s in sents if s.get("hasCitation")]

    hits = []
    source_spans = defaultdict(list)
    for h in raw_hits:
        cs = max(0, min(total_chars, int(h["cleanStart"])))
        ce = max(cs, min(total_chars, int(h["cleanEnd"])))
        if ce <= cs or not omap:
            continue
        vs = omap[cs]
        ve = omap[ce - 1] + 1
        matched_text = vis[vs:ve]
        src_file = str(h.get("sourceFile") or h.get("sourceLabel") or h.get("sourceTitle") or "unknown")
        has_cite = any(
            s.get("hasCitation") and s["cleanStart"] < ce and cs < s["cleanEnd"]
            for s in sents
        )
        sim = round(float(h.get("similarity", h.get("score", 1.0))), 4)
        rec = {
            "kind": h["kind"],
            "matchedText": matched_text,
            "visStart": vs,
            "visEnd": ve,
            "cleanStart": cs,
            "cleanEnd": ce,
            "similarity": sim,
            "score": sim,
            "sourceTitle": str(h.get("sourceTitle") or src_file),
            "sourceLabel": src_file,
            "sourceFile": src_file,
            "sourceDocId": str(h.get("sourceDocId") or ""),
            "sourceText": str(h.get("sourceText") or ""),
            "hasCitation": has_cite,
        }
        hits.append(rec)
        source_spans[src_file].append((cs, ce))

    all_spans = [(h["cleanStart"], h["cleanEnd"]) for h in hits]
    covered = _union_len(all_spans)
    overall_ratio = round(covered / total_chars, 4) if total_chars > 0 else 0.0

    excl_spans = _subtract_intervals(all_spans, cited_spans)
    excl_covered = _union_len(excl_spans)
    excl_ratio = round(excl_covered / total_chars, 4) if total_chars > 0 else 0.0

    source_ratios = {
        src: (round(_union_len(sp) / total_chars, 4) if total_chars > 0 else 0.0)
        for src, sp in source_spans.items()
    }
    for h in hits:
        sr = source_ratios.get(h["sourceFile"], 0.0)
        h["sourceRatio"] = sr
        h["singleSourceFlagged"] = bool(sr >= para_thresh)

    flagged_sources = sorted(
        (src for src, r in source_ratios.items() if r >= para_thresh),
        key=lambda s: -source_ratios[s],
    )
    max_single = max(source_ratios.values()) if source_ratios else 0.0
    flagged = bool(max_single >= para_thresh and len(hits) > 0)

    return {
        "blockId": para_item["blockId"],
        "blockIndex": para_item["blockIndex"],
        "bodyIndex": para_item["bodyIndex"],
        "isTable": bool(para_item.get("isTable")),
        "ratio": overall_ratio,
        "overallRatio": overall_ratio,
        "exclCitationRatio": excl_ratio,
        "maxSingleSourceRatio": max_single,
        "sourceRatios": source_ratios,
        "flaggedSources": flagged_sources,
        "coveredChars": covered,
        "exclCitationCoveredChars": excl_covered,
        "totalChars": total_chars,
        "flagged": flagged,
        "hits": hits,
    }


def scan_plag_l0(
    para_items: list,
    corpus_data: dict,
    ignore_terms: list = None,
    sensitivity: str = "standard",
) -> dict:
    """Run L0 dual-channel (exact + stopword-stripped fuzzy) matching on para_items."""
    cfg = get_plag_thresholds(sensitivity)
    corpus_sents = corpus_data.get("sentences") or []
    clean_ignores = []
    for t in (ignore_terms or []):
        c_t, _ = clean_for_match(str(t))
        if len(c_t) >= 2:
            clean_ignores.append(c_t)

    if not corpus_sents:
        return {p["blockId"]: aggregate_plag_hits(p, [], cfg["para_thresh"]) for p in para_items}

    indices = _build_l0_indices(corpus_sents)
    results = {}
    for p in para_items:
        mask = _build_ignore_mask(p["cleanText"], clean_ignores)
        exact_raw = _find_exact_hits(p["cleanText"], mask, corpus_sents, indices["exact"], cfg["exact_min"])
        fuzzy_raw = _find_fuzzy_hits(p, mask, exact_raw, corpus_sents, indices["fuzzy"], cfg["fuzzy_min"])

        combined = []
        for ts, te, sid, _cs, _ce in exact_raw:
            csent = corpus_sents[sid]
            combined.append({
                "kind": "exact",
                "cleanStart": ts,
                "cleanEnd": te,
                "similarity": 1.0,
                "sourceTitle": csent["title"],
                "sourceLabel": csent["relLabel"],
                "sourceFile": csent["relLabel"],
                "sourceDocId": csent["docId"],
                "sourceText": csent["text"],
            })
        for cs, ce, sid, cov in fuzzy_raw:
            csent = corpus_sents[sid]
            combined.append({
                "kind": "fuzzy",
                "cleanStart": cs,
                "cleanEnd": ce,
                "similarity": cov,
                "sourceTitle": csent["title"],
                "sourceLabel": csent["relLabel"],
                "sourceFile": csent["relLabel"],
                "sourceDocId": csent["docId"],
                "sourceText": csent["text"],
            })
        results[p["blockId"]] = aggregate_plag_hits(p, combined, cfg["para_thresh"])
    return results


def check_l1_embeddings_fresh(cache_root: str, model_id: str, expected_fp: str) -> tuple:
    """Return (is_fresh, stored_fingerprint) for per-model L1 corpus embeddings."""
    npz_path = get_l1_embeddings_path(cache_root, model_id)
    if not expected_fp or not os.path.isfile(npz_path):
        return False, ""
    try:
        with np.load(npz_path, allow_pickle=False) as data:
            stored_fp = str(data["fingerprint"].item()) if "fingerprint" in data else ""
        return (stored_fp == expected_fp), stored_fp
    except Exception:
        return False, ""


def ensure_l1_embeddings(cache_root: str, corpus_data: dict, model_id: str, emit_progress=None) -> dict:
    """Auto-build or refresh per-model L1 .npz if missing or fingerprint-stale."""
    fp = str((corpus_data or {}).get("fingerprint") or "")
    total_sents = int(((corpus_data or {}).get("stats") or {}).get("totalSentences") or len((corpus_data or {}).get("sentences") or []))
    if not fp or total_sents <= 0:
        return {"built": False, "modelId": model_id, "reason": "empty_corpus"}
    fresh, _stored = check_l1_embeddings_fresh(cache_root, model_id, fp)
    if fresh:
        return {"built": True, "reused": True, "modelId": model_id, "path": get_l1_embeddings_path(cache_root, model_id)}
    return _build_corpus_l1_embeddings(cache_root, {"fingerprint": fp}, model_id, emit_progress=emit_progress)


def scan_plag_l1(
    para_items: list,
    cache_root: str,
    model_dir: str,
    sensitivity: str = "standard",
    emit_progress=None,
    l0_results: dict = None,
    model_id: str = "bge-small-zh-v1.5",
    expected_fingerprint: str = None,
) -> dict:
    """Run L1 offline semantic matching (BGE or Multilingual-E5) against per-model corpus .npz."""
    cfg = get_plag_thresholds(sensitivity)
    sem_min = cfg["sem_min"]
    ok, _reason = verify_local_model_dir(model_id, model_dir)
    npz_path = get_l1_embeddings_path(cache_root, model_id)
    if not ok or not os.path.isfile(npz_path):
        return {}

    if expected_fingerprint is None:
        manifest_path = _corpus_paths(cache_root)["manifest"]
        if os.path.isfile(manifest_path):
            try:
                with open(manifest_path, "r", encoding="utf-8") as mfh:
                    expected_fingerprint = str((json.load(mfh) or {}).get("fingerprint") or "")
            except Exception:
                expected_fingerprint = ""

    with np.load(npz_path, allow_pickle=False) as data:
        stored_fp = str(data["fingerprint"].item()) if "fingerprint" in data else ""
        if expected_fingerprint and stored_fp != expected_fingerprint:
            return {}
        corpus_embs = data["embeddings"].astype(np.float32)
        doc_ids = data["doc_ids"]
        sent_indices = data["sent_indices"]

    if corpus_embs.shape[0] == 0:
        return {}

    # Collect target sentences not already exact-matched
    queries = []
    for p in para_items:
        bid = p["blockId"]
        exact_spans = []
        if l0_results and bid in l0_results:
            exact_spans = [
                (h["cleanStart"], h["cleanEnd"])
                for h in l0_results[bid].get("hits", [])
                if h.get("kind") == "exact"
            ]
        exact_merged = _merge_intervals(exact_spans)
        for s in p["sentences"]:
            cs, ce = s["cleanStart"], s["cleanEnd"]
            if ce - cs < 12:
                continue
            ov = sum(max(0, min(ce, eb) - max(cs, ea)) for ea, eb in exact_merged)
            if ov >= 0.70 * (ce - cs):
                continue
            queries.append((p, s))

    if not queries:
        return {}

    q_texts = [s["text"] for _p, s in queries]
    q_embs = _encode_l1_texts(q_texts, model_id, model_dir, role="query", emit_progress=emit_progress)
    docs_dir = _corpus_paths(cache_root)["docsDir"]
    doc_cache = {}
    hits_by_bid = defaultdict(list)

    # Chunked matrix cosine similarity (embeddings are L2-normalized)
    chunk_sz = 128
    for start in range(0, len(queries), chunk_sz):
        q_blk = q_embs[start: start + chunk_sz]
        sims = q_blk @ corpus_embs.T
        best_idx = np.argmax(sims, axis=1)
        best_sim = sims[np.arange(sims.shape[0]), best_idx]
        for j in range(sims.shape[0]):
            sim_val = float(best_sim[j])
            if sim_val < sem_min:
                continue
            c_idx = int(best_idx[j])
            doc_id = str(doc_ids[c_idx])
            s_idx = int(sent_indices[c_idx])
            if doc_id not in doc_cache:
                dp = os.path.join(docs_dir, f"{doc_id}.json")
                if os.path.isfile(dp):
                    with open(dp, "r", encoding="utf-8") as fh:
                        doc_cache[doc_id] = json.load(fh)
                else:
                    doc_cache[doc_id] = None
            dobj = doc_cache.get(doc_id)
            if not dobj:
                continue
            csents = dobj.get("sentences") or []
            if not (0 <= s_idx < len(csents)):
                continue
            p, s = queries[start + j]
            hits_by_bid[p["blockId"]].append({
                "kind": "semantic",
                "cleanStart": s["cleanStart"],
                "cleanEnd": s["cleanEnd"],
                "similarity": round(sim_val, 4),
                "sourceTitle": dobj.get("title") or doc_id,
                "sourceLabel": dobj.get("relLabel") or doc_id,
                "sourceFile": dobj.get("relLabel") or doc_id,
                "sourceDocId": doc_id,
                "sourceText": csents[s_idx].get("text") or "",
            })
    return dict(hits_by_bid)
