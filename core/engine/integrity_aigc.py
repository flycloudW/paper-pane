# -*- coding: utf-8 -*-
"""L0 academic style fingerprint and L2 offline Binoculars + Fast-DetectGPT detector."""

import gc
import math
import os
import re

from integrity_models import MODEL_CATALOG, verify_local_model_dir
from integrity_text import count_text_units

AIGC_LEVEL_THRESHOLDS = {
    "relaxed": {"mid": 48.0, "high": 72.0},
    "standard": {"mid": 38.0, "high": 62.0},
    "strict": {"mid": 28.0, "high": 52.0},
}

BUILTIN_ZH_CLICHES = (
    "综上所述", "总而言之", "由此可见", "值得注意的是", "需要指出的是",
    "不难发现", "显而易见", "至关重要", "不可或缺", "具有重要的理论意义",
    "具有重要的实际意义", "奠定了坚实基础", "提供了有力支撑", "提供了新的思路",
    "展现出显著优势", "表现出卓越的", "取得了显著成效", "发挥着关键作用",
    "在很大程度上", "从本质上讲", "换言之", "简而言之", "具体而言",
    "与此同时", "不仅如此", "进一步而言", "在此基础上", "毋庸置疑",
    "毫无疑问", "全面提升", "深度融合", "协同优化", "范式转变",
)

BUILTIN_EN_CLICHES = (
    "delve into", "it is worth noting", "it is important to note",
    "in conclusion", "in summary", "plays a crucial role", "plays a pivotal role",
    "paramount importance", "underscores the importance", "sheds light on",
    "paves the way for", "a tapestry of", "testament to", "notably",
    "furthermore", "moreover", "additionally", "comprehensive overview",
    "multifaceted", "nuanced understanding", "leveraging", "realm of",
    "landscape of", "bridging the gap",
)

HOLLOW_ZH_ADVS = (
    "显著", "极大", "充分", "有效", "全面", "深度", "高度", "广泛", "深刻",
    "卓越", "优异", "切实", "有力", "明显", "大幅", "持续", "稳步", "精准",
)
HOLLOW_EN_ADVS = (
    "significantly", "substantially", "effectively", "comprehensively",
    "remarkably", "notably", "crucially", "profoundly", "seamlessly",
    "robustly", "dramatically", "considerably",
)

_HOLLOW_ZH_RE = re.compile("|".join(re.escape(w) for w in HOLLOW_ZH_ADVS))
_HOLLOW_EN_RE = re.compile(r"\b(?:" + "|".join(re.escape(w) for w in HOLLOW_EN_ADVS) + r")\b", re.IGNORECASE)


def map_aigc_level(score: float, sensitivity: str = "standard") -> str:
    cfg = AIGC_LEVEL_THRESHOLDS.get(str(sensitivity or "standard").lower(), AIGC_LEVEL_THRESHOLDS["standard"])
    if score >= cfg["high"]:
        return "high"
    if score >= cfg["mid"]:
        return "mid"
    return "low"


def is_short_para(visible_text: str) -> tuple:
    """Return (is_short, cjk_count, en_word_count, total_units)."""
    cjk, en = count_text_units(visible_text)
    return (cjk < 60 and en < 40), cjk, en, (cjk + en)


def compute_metronome_flags(para_items: list) -> dict:
    """Detect 3+ adjacent eligible prose paragraphs whose length CV < 0.14."""
    flags = {p["blockId"]: False for p in para_items}
    eligible = []
    for p in para_items:
        if p.get("isTable"):
            continue
        short_skip, _cjk, _en, units = is_short_para(p["visibleText"])
        if short_skip:
            continue
        eligible.append((p["blockId"], units))

    n = len(eligible)
    for i in range(0, n - 2):
        win = [eligible[i][1], eligible[i + 1][1], eligible[i + 2][1]]
        mean = sum(win) / 3.0
        if mean <= 0:
            continue
        var = sum((x - mean) ** 2 for x in win) / 3.0
        cv = math.sqrt(var) / mean
        if cv < 0.14:
            flags[eligible[i][0]] = True
            flags[eligible[i + 1][0]] = True
            flags[eligible[i + 2][0]] = True
    return flags


def _compile_cliche_patterns(custom_cliches: list = None) -> tuple:
    zh_terms = list(BUILTIN_ZH_CLICHES)
    en_terms = list(BUILTIN_EN_CLICHES)
    seen = {t.lower() for t in zh_terms + en_terms}
    for raw in (custom_cliches or []):
        t = str(raw or "").strip()
        if len(t) < 2 or t.lower() in seen:
            continue
        seen.add(t.lower())
        if any(0x4E00 <= ord(ch) <= 0x9FFF for ch in t):
            zh_terms.append(t)
        else:
            en_terms.append(t)
    zh_re = re.compile("|".join(re.escape(t) for t in sorted(zh_terms, key=len, reverse=True)))
    en_re = re.compile(
        r"\b(?:" + "|".join(re.escape(t) for t in sorted(en_terms, key=len, reverse=True)) + r")\b",
        re.IGNORECASE,
    )
    return zh_re, en_re


def score_single_para_l0(
    para_item: dict,
    cliche_patterns: tuple,
    metronome_flag: bool = False,
    sensitivity: str = "standard",
) -> dict:
    vis = para_item["visibleText"]
    short_skip, cjk, en, units = is_short_para(vis)
    if para_item.get("isTable") or short_skip:
        return {
            "blockId": para_item["blockId"],
            "tier": "L0",
            "styleScore": 0.0,
            "score": 0.0,
            "level": "low",
            "shortSkipped": True,
            "metronomeFlag": False,
            "sentLenCv": None,
            "shortSentRatio": None,
            "hollowAdvPer100": 0.0,
            "cliches": [],
            "reasons": ["表格内容跳过 AI 风格检测"] if para_item.get("isTable") else ["段落过短，跳过深度风格判定"],
        }

    zh_re, en_re = cliche_patterns
    cliche_hits = []
    for m in zh_re.finditer(vis):
        cliche_hits.append(m.group(0))
    for m in en_re.finditer(vis):
        cliche_hits.append(m.group(0))
    uniq_cliches = list(dict.fromkeys(cliche_hits))

    hollow_count = len(_HOLLOW_ZH_RE.findall(vis)) + len(_HOLLOW_EN_RE.findall(vis))
    hollow_per_100 = round(hollow_count * 100.0 / max(1, units), 2)

    sents = para_item.get("sentences") or []
    sent_lens = []
    for s in sents:
        sc, se = count_text_units(s["text"])
        if sc + se > 0:
            sent_lens.append(sc + se)

    sent_len_cv = None
    short_sent_ratio = None
    if len(sent_lens) >= 2:
        short_sent_ratio = round(sum(1 for l in sent_lens if l < 12) / len(sent_lens), 3)
    if len(sent_lens) >= 3:
        mean_l = sum(sent_lens) / len(sent_lens)
        if mean_l > 0:
            std_l = math.sqrt(sum((x - mean_l) ** 2 for x in sent_lens) / len(sent_lens))
            sent_len_cv = round(std_l / mean_l, 3)

    cliche_pts = min(45.0, len(cliche_hits) * 14.0 + len(uniq_cliches) * 4.0)
    hollow_pts = min(25.0, max(0.0, (hollow_per_100 - 1.5) * 7.5))
    cv_pts = 0.0
    if sent_len_cv is not None and sent_len_cv < 0.26:
        cv_pts = min(18.0, (0.26 - sent_len_cv) / 0.26 * 22.0)
    short_pts = 5.0 if (len(sent_lens) >= 4 and short_sent_ratio == 0.0) else 0.0
    metro_pts = 15.0 if metronome_flag else 0.0

    style_score = round(min(100.0, cliche_pts + hollow_pts + cv_pts + short_pts + metro_pts), 1)
    level = map_aigc_level(style_score, sensitivity)

    reasons = []
    if cliche_hits:
        sample = "、".join(uniq_cliches[:3])
        reasons.append(f"命中 {len(cliche_hits)} 处高频 AI 套话（{sample}）")
    if hollow_per_100 >= 2.5:
        reasons.append(f"空洞修饰词密度偏高（{hollow_per_100}/百词）")
    if sent_len_cv is not None and sent_len_cv < 0.22:
        reasons.append(f"句长分布过于均匀（CV={sent_len_cv}）")
    if len(sent_lens) >= 4 and short_sent_ratio == 0.0:
        reasons.append("缺少短句停顿，句式节奏偏平")
    if metronome_flag:
        reasons.append("连续 3 段篇幅高度等长（节拍器特征）")

    return {
        "blockId": para_item["blockId"],
        "tier": "L0",
        "styleScore": style_score,
        "score": style_score,
        "level": level,
        "shortSkipped": False,
        "metronomeFlag": bool(metronome_flag),
        "sentLenCv": sent_len_cv,
        "shortSentRatio": short_sent_ratio,
        "hollowAdvPer100": hollow_per_100,
        "cliches": uniq_cliches,
        "reasons": reasons,
    }


def score_aigc_l0(
    para_items: list,
    custom_cliches: list = None,
    sensitivity: str = "standard",
) -> dict:
    """Compute L0 style fingerprint for all prose paragraphs (skipping tables)."""
    patterns = _compile_cliche_patterns(custom_cliches)
    metro_flags = compute_metronome_flags(para_items)
    out = {}
    for p in para_items:
        if p.get("isTable"):
            continue
        bid = p["blockId"]
        out[bid] = score_single_para_l0(
            p,
            cliche_patterns=patterns,
            metronome_flag=metro_flags.get(bid, False),
            sensitivity=sensitivity,
        )
    return out


_L2_MAX_TOKENS = 512
_L2_STRIDE = 384
_L2_LOGIT_CHUNK = 64


def _pick_l2_strategy(model_id: str) -> dict:
    import torch

    if not torch.cuda.is_available():
        return {"mode": "cpu", "device": "cpu", "dtype": torch.float32, "freeVramGb": 0.0}

    free_bytes, total_bytes = torch.cuda.mem_get_info()
    free_gb = free_bytes / (1024 ** 3)
    bf16_ok = bool(torch.cuda.is_bf16_supported())
    gpu_dtype = torch.bfloat16 if bf16_ok else torch.float16

    if model_id == "qwen2.5-1.5b":
        if free_gb >= 8.5:
            mode = "dual_gpu"
        elif free_gb >= 4.2:
            mode = "sequential_gpu"
        else:
            return {"mode": "cpu", "device": "cpu", "dtype": torch.float32, "freeVramGb": round(free_gb, 2)}
    else:
        if free_gb >= 3.5:
            mode = "dual_gpu"
        elif free_gb >= 1.8:
            mode = "sequential_gpu"
        else:
            return {"mode": "cpu", "device": "cpu", "dtype": torch.float32, "freeVramGb": round(free_gb, 2)}

    return {
        "mode": mode,
        "device": "cuda",
        "dtype": gpu_dtype,
        "freeVramGb": round(free_gb, 2),
        "totalVramGb": round(total_bytes / (1024 ** 3), 2),
    }


def _load_causal_lm_offline(subdir: str, dtype):
    from transformers import AutoModelForCausalLM

    base_kw = {
        "local_files_only": True,
        "trust_remote_code": False,
        "use_safetensors": True,
        "low_cpu_mem_usage": True,
    }
    try:
        model = AutoModelForCausalLM.from_pretrained(subdir, dtype=dtype, **base_kw)
    except TypeError:
        model = AutoModelForCausalLM.from_pretrained(subdir, torch_dtype=dtype, **base_kw)
    model.eval()
    return model


def _build_token_windows(token_ids: list) -> list:
    """Slice token sequence into overlapping windows (max_tokens=512, stride=384) with score_start."""
    n = len(token_ids)
    if n < 16:
        return []
    windows = []
    start = 0
    prev_end = 0
    while start < n:
        end = min(start + _L2_MAX_TOKENS, n)
        # Next-token labels occupy indices [1 .. end-start-1] inside the window
        # Only score positions whose global token index >= prev_end (avoid double counting overlap)
        score_start_tok = max(1, prev_end - start)
        if end - start >= 2 and score_start_tok < (end - start):
            windows.append((token_ids[start:end], score_start_tok))
        if end >= n:
            break
        prev_end = end
        start += _L2_STRIDE
    return windows


def _accumulate_chunked_stats(obs_logits, perf_logits, target_ids, score_start_pos: int) -> tuple:
    """Compute chunked exact Binoculars + Fast-DetectGPT sums keeping peak logits < 300 MB."""
    import torch

    # obs_logits / perf_logits: [T, V] aligned to target_ids [T] (already shifted by 1)
    # score_start_pos is index inside [0..T-1] corresponding to score_start_tok - 1
    t_total = int(target_ids.shape[0])
    v_dim = min(int(obs_logits.shape[-1]), int(perf_logits.shape[-1]))
    sum_nll = 0.0
    sum_xent = 0.0
    sum_diff = 0.0
    sum_var = 0.0
    n_scored = 0

    for s in range(score_start_pos, t_total, _L2_LOGIT_CHUNK):
        e = min(s + _L2_LOGIT_CHUNK, t_total)
        lo = obs_logits[s:e, :v_dim].float()
        lp = perf_logits[s:e, :v_dim].float()
        yt = target_ids[s:e].to(lo.device)

        log_p = torch.log_softmax(lo, dim=-1)
        q = torch.softmax(lp, dim=-1)
        tok_log_p = log_p.gather(-1, yt.unsqueeze(-1)).squeeze(-1)
        mu_t = (q * log_p).sum(dim=-1)
        second_t = (q * (log_p * log_p)).sum(dim=-1)
        var_t = (second_t - mu_t * mu_t).clamp_min(0.0)

        sum_nll += float((-tok_log_p).sum().item())
        sum_xent += float((-mu_t).sum().item())
        sum_diff += float((tok_log_p - mu_t).sum().item())
        sum_var += float(var_t.sum().item())
        n_scored += (e - s)

    return sum_nll, sum_xent, sum_diff, sum_var, n_scored


def _apply_l0_floor(blend: float, style_score: float, sensitivity: str = "standard") -> float:
    """Protect valid L0 style alerts from being diluted below mid threshold by L2 signals."""
    cfg = AIGC_LEVEL_THRESHOLDS.get(str(sensitivity or "standard").lower(), AIGC_LEVEL_THRESHOLDS["standard"])
    mid_thr = float(cfg["mid"])
    floor = 0.85 * style_score
    if style_score >= mid_thr:
        floor = max(floor, mid_thr, 0.90 * style_score)
    return round(max(0.0, min(100.0, max(blend, floor))), 1)


def calibrate_l2_fusion(
    binoculars: float,
    fast_z: float,
    style_score: float,
    sensitivity: str = "standard",
) -> dict:
    """Calibrate legacy zero-shot Binoculars & Fast-DetectGPT Z with anti-dilution L0 floor."""
    bino_x = max(-20.0, min(20.0, (binoculars - 1.02) / 0.08))
    bino_risk = round(100.0 / (1.0 + math.exp(bino_x)), 1)

    fast_x = max(-20.0, min(20.0, -(fast_z - 0.5) / 1.1))
    fast_risk = round(100.0 / (1.0 + math.exp(fast_x)), 1)

    blend = 0.45 * bino_risk + 0.35 * fast_risk + 0.20 * style_score
    fused = _apply_l0_floor(blend, style_score, sensitivity)
    level = map_aigc_level(fused, sensitivity)
    return {
        "l2Kind": "causal_pair",
        "binoculars": round(binoculars, 4),
        "fastDetectZ": round(fast_z, 3),
        "binocularsRisk": bino_risk,
        "fastDetectRisk": fast_risk,
        "score": fused,
        "level": level,
    }


def calibrate_classifier_fusion(
    raw_stats: dict,
    style_score: float,
    sensitivity: str = "standard",
) -> dict:
    """Fuse supervised classifier probability with L0 style while enforcing anti-dilution floor."""
    clf_prob = max(0.0, min(1.0, float(raw_stats.get("clfProb", 0.0))))
    clf_score = 100.0 * clf_prob
    blend = 0.78 * clf_score + 0.22 * style_score
    fused = _apply_l0_floor(blend, style_score, sensitivity)
    level = map_aigc_level(fused, sensitivity)

    raw_gen = raw_stats.get("pAiGen")
    raw_rev = raw_stats.get("pAiRev")
    ai_gen_pct = round(100.0 * max(0.0, min(1.0, float(raw_gen))), 1) if raw_gen is not None else None
    ai_rev_pct = round(100.0 * max(0.0, min(1.0, float(raw_rev))), 1) if raw_rev is not None else None
    return {
        "score": fused,
        "level": level,
        "classifierProb": round(clf_score, 1),
        "aiGeneratedProb": ai_gen_pct,
        "aiRevisedProb": ai_rev_pct,
        "l2Kind": "classifier",
    }


def merge_l2_raw_with_l0(l0_rec: dict, raw_stats, model_id: str, sensitivity: str) -> dict:
    style_score = float(l0_rec.get("styleScore", 0.0))
    if isinstance(raw_stats, dict) and raw_stats.get("kind") == "classifier":
        fused = calibrate_classifier_fusion(raw_stats, style_score, sensitivity)
        reasons = list(l0_rec.get("reasons") or [])
        clf_pct = fused["classifierProb"]
        gen_pct = fused["aiGeneratedProb"]
        rev_pct = fused["aiRevisedProb"]
        if clf_pct >= 55.0:
            if rev_pct is not None and rev_pct >= 25.0 and (gen_pct is None or rev_pct >= gen_pct):
                reasons.insert(0, f"分类器检出较高 AI 概率（{clf_pct}%，其中 AI 润色信号 {rev_pct}%）")
            elif gen_pct is not None and gen_pct >= 25.0:
                reasons.insert(0, f"分类器检出较高 AI 概率（{clf_pct}%，其中 AI 生成信号 {gen_pct}%）")
            else:
                reasons.insert(0, f"分类器检出较高 AI 概率（{clf_pct}%）")
        elif clf_pct >= 35.0:
            reasons.insert(0, f"分类器检出中等 AI 倾向信号（{clf_pct}%）")

        out = dict(l0_rec)
        out.update({
            "tier": "L2",
            "l2Kind": "classifier",
            "modelId": model_id,
            "scoredTokens": int(raw_stats.get("scoredTokens") or 0),
            "classifierProb": clf_pct,
            "aiGeneratedProb": gen_pct,
            "aiRevisedProb": rev_pct,
            "binoculars": None,
            "fastDetectZ": None,
            "score": fused["score"],
            "level": fused["level"],
            "reasons": reasons[:6],
        })
        return out

    if isinstance(raw_stats, dict):
        sum_nll = float(raw_stats.get("sumNll", 0.0))
        sum_xent = float(raw_stats.get("sumXent", 0.0))
        sum_diff = float(raw_stats.get("sumDiff", 0.0))
        sum_var = float(raw_stats.get("sumVar", 0.0))
        n_scored = int(raw_stats.get("nScored", 0))
    else:
        sum_nll, sum_xent, sum_diff, sum_var, n_scored = raw_stats
    if n_scored <= 0:
        return dict(l0_rec)
    log_ppl = sum_nll / n_scored
    log_xppl = sum_xent / n_scored
    binoculars = log_ppl / max(log_xppl, 1e-6)
    fast_z = sum_diff / math.sqrt(max(sum_var, 0.0) + 1e-6)

    fused = calibrate_l2_fusion(binoculars, fast_z, style_score, sensitivity)
    reasons = list(l0_rec.get("reasons") or [])
    if fused["binocularsRisk"] >= 55.0:
        reasons.insert(0, f"双模型交叉困惑度比偏低（Binoculars={fused['binoculars']}）")
    if fused["fastDetectRisk"] >= 55.0:
        reasons.insert(0, f"条件概率曲率显著偏高（Fast-DetectGPT Z={fused['fastDetectZ']}）")

    out = dict(l0_rec)
    out.update({
        "tier": "L2",
        "l2Kind": "causal_pair",
        "modelId": model_id,
        "scoredTokens": int(n_scored),
        "classifierProb": None,
        "aiGeneratedProb": None,
        "aiRevisedProb": None,
        "binoculars": fused["binoculars"],
        "fastDetectZ": fused["fastDetectZ"],
        "binocularsRisk": fused["binocularsRisk"],
        "fastDetectRisk": fused["fastDetectRisk"],
        "score": fused["score"],
        "level": fused["level"],
        "reasons": reasons[:6],
    })
    return out


_merge_l2_with_l0 = merge_l2_raw_with_l0


def _is_zh_dominant(text: str) -> bool:
    """Return True when CJK chars >= 25 or CJK/(CJK+Latin) >= 0.20."""
    cjk = 0
    latin = 0
    for ch in str(text or ""):
        code = ord(ch)
        if 0x4E00 <= code <= 0x9FFF or 0x3400 <= code <= 0x4DBF:
            cjk += 1
        elif 0x41 <= code <= 0x5A or 0x61 <= code <= 0x7A:
            latin += 1
    if cjk >= 25:
        return True
    total = cjk + latin
    return total > 0 and (cjk / total) >= 0.20


def _pick_classifier_device() -> tuple:
    import torch

    if torch.cuda.is_available():
        try:
            free_b, _total_b = torch.cuda.mem_get_info()
            if (free_b / (1024 ** 3)) >= 1.8:
                dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
                return "cuda", dtype
        except Exception:
            pass
    return "cpu", torch.float32


def _read_calibration_temp(sub_dir: str, default_temp: float) -> float:
    import json

    cal_path = os.path.join(sub_dir, "calibration.json")
    if not os.path.isfile(cal_path):
        return default_temp
    try:
        with open(cal_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        t = (data.get("calibration") or {}).get("temperature")
        if t is not None and float(t) > 0:
            return float(t)
    except Exception:
        pass
    return default_temp


def _load_classifier_offline(sub_dir: str, dtype):
    from transformers import AutoModelForSequenceClassification

    base_kw = {
        "local_files_only": True,
        "trust_remote_code": False,
        "use_safetensors": True,
        "low_cpu_mem_usage": True,
    }
    try:
        model = AutoModelForSequenceClassification.from_pretrained(sub_dir, dtype=dtype, **base_kw)
    except TypeError:
        model = AutoModelForSequenceClassification.from_pretrained(sub_dir, torch_dtype=dtype, **base_kw)
    model.eval()
    return model


def _build_clf_windows(raw_ids: list, max_len: int) -> list:
    win_toks = max(32, max_len - 2)
    n = len(raw_ids)
    if n <= win_toks:
        return [raw_ids]
    step = max(16, (max_len * 3) // 4)
    wins = []
    last_start = n - win_toks
    for start in range(0, last_start + 1, step):
        wins.append(raw_ids[start: start + win_toks])
    if last_start % step != 0:
        wins.append(raw_ids[last_start: n])
    return wins


def _agg_mean_max(vals: list) -> float:
    if not vals:
        return 0.0
    return 0.5 * (sum(vals) / len(vals)) + 0.5 * max(vals)


def _detect_special_affixes(tokenizer) -> tuple:
    """Discover exact leading/trailing special token IDs across transformers 4.x and 5.x."""
    try:
        probe_raw = tokenizer.encode("a", add_special_tokens=False)
        probe_full = tokenizer.encode("a", add_special_tokens=True)
        if probe_raw and len(probe_full) >= len(probe_raw):
            for i in range(0, len(probe_full) - len(probe_raw) + 1):
                if probe_full[i: i + len(probe_raw)] == probe_raw:
                    return list(probe_full[:i]), list(probe_full[i + len(probe_raw):])
    except Exception:
        pass
    cls_id = getattr(tokenizer, "cls_token_id", None)
    if cls_id is None:
        cls_id = getattr(tokenizer, "bos_token_id", None)
    sep_id = getattr(tokenizer, "sep_token_id", None)
    if sep_id is None:
        sep_id = getattr(tokenizer, "eos_token_id", None)
    return ([int(cls_id)] if cls_id is not None else []), ([int(sep_id)] if sep_id is not None else [])


def _score_single_classifier_pass(
    targets: list,
    sub_dir: str,
    max_len: int,
    temperature: float,
    is_ternary: bool,
    emit_progress=None,
    stage_label: str = "classifier",
) -> dict:
    """Score targets with one offline sequence classifier using overlapping windows."""
    import torch
    from transformers import AutoTokenizer

    device, dtype = _pick_classifier_device()
    temp = max(float(temperature), 1e-4)
    tokenizer = None
    model = None
    out = {}
    try:
        tokenizer = AutoTokenizer.from_pretrained(sub_dir, local_files_only=True, trust_remote_code=False)
        prefix_ids, suffix_ids = _detect_special_affixes(tokenizer)
        eff_max_content = max(32, max_len - len(prefix_ids) - len(suffix_ids))
        model = _load_classifier_offline(sub_dir, dtype).to(device)
        with torch.inference_mode():
            for idx, p in enumerate(targets):
                raw_ids = tokenizer.encode(p["visibleText"], add_special_tokens=False)
                n_tok = len(raw_ids)
                wins = _build_clf_windows(raw_ids, eff_max_content + 2)
                p_non_list = []
                p_gen_list = []
                p_rev_list = []
                for w in wins:
                    full_ids = (prefix_ids + w[:eff_max_content] + suffix_ids)[:max_len]
                    inp = torch.tensor([full_ids], dtype=torch.long, device=device)
                    mask = torch.ones_like(inp)
                    logits = model(input_ids=inp, attention_mask=mask).logits[0].float()
                    probs = torch.softmax(logits / temp, dim=-1)
                    if is_ternary and probs.numel() >= 3:
                        p0 = float(probs[0].item())
                        p1 = float(probs[1].item())
                        p2 = float(probs[2].item())
                        p_non_list.append(max(0.0, min(1.0, 1.0 - p0)))
                        p_gen_list.append(p1)
                        p_rev_list.append(p2)
                    else:
                        p1 = float(probs[-1].item()) if probs.numel() >= 2 else float(probs[0].item())
                        p_non_list.append(max(0.0, min(1.0, p1)))
                    del inp, mask, logits, probs

                p_non = max(0.0, min(1.0, _agg_mean_max(p_non_list)))
                if is_ternary and p_gen_list:
                    g_raw = _agg_mean_max(p_gen_list)
                    r_raw = _agg_mean_max(p_rev_list)
                    gr_sum = g_raw + r_raw
                    if gr_sum > 1e-6:
                        p_gen = p_non * (g_raw / gr_sum)
                        p_rev = p_non * (r_raw / gr_sum)
                    else:
                        p_gen, p_rev = 0.0, 0.0
                    out[p["blockId"]] = {
                        "pNonHuman": p_non,
                        "pHuman": max(0.0, 1.0 - p_non),
                        "pAiGen": p_gen,
                        "pAiRev": p_rev,
                        "scoredTokens": n_tok,
                    }
                else:
                    out[p["blockId"]] = {
                        "pNonHuman": p_non,
                        "pHuman": max(0.0, 1.0 - p_non),
                        "scoredTokens": n_tok,
                    }
                if emit_progress:
                    emit_progress("aigc_l2", idx + 1, len(targets), f"{stage_label} {idx + 1}/{len(targets)}")
    finally:
        del model
        del tokenizer
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    return out


def compute_aigc_l2_classifier_raw(
    para_items: list,
    model_id: str,
    model_dir: str,
    l0_map: dict,
    emit_progress=None,
) -> dict:
    """Run strictly offline supervised classifier (mmBERT or Zh+En ensemble) and return raw stats."""
    ok, reason = verify_local_model_dir(model_id, model_dir)
    if not ok:
        raise RuntimeError(f"L2 classifier unavailable ({model_id}): {reason}")

    targets = []
    for p in para_items:
        bid = p["blockId"]
        if p.get("isTable"):
            continue
        l0_rec = l0_map.get(bid)
        if not l0_rec or l0_rec.get("shortSkipped"):
            continue
        targets.append(p)
    if not targets:
        return {}

    entry = MODEL_CATALOG[model_id]
    is_ensemble = entry.get("archType") == "classifier_ensemble"
    bi_dir = os.path.join(model_dir, "bilingual")
    bi_temp = _read_calibration_temp(bi_dir, 0.6231)

    if emit_progress:
        emit_progress("aigc_l2", 0, len(targets), f"{model_id}: 加载双语分类器（T={bi_temp:.4f}）")
    bi_scores = _score_single_classifier_pass(
        targets,
        sub_dir=bi_dir,
        max_len=1024,
        temperature=bi_temp,
        is_ternary=True,
        emit_progress=emit_progress,
        stage_label="bilingual",
    )

    zh_scores = {}
    if is_ensemble:
        zh_targets = [p for p in targets if _is_zh_dominant(p["visibleText"])]
        if zh_targets:
            zh_dir = os.path.join(model_dir, "zh")
            if emit_progress:
                emit_progress("aigc_l2", 0, len(zh_targets), f"{model_id}: 加载中文增强分类器（{len(zh_targets)} 段）")
            zh_scores = _score_single_classifier_pass(
                zh_targets,
                sub_dir=zh_dir,
                max_len=512,
                temperature=0.8165,
                is_ternary=False,
                emit_progress=emit_progress,
                stage_label="zh_pro",
            )

    results = {}
    for p in targets:
        bid = p["blockId"]
        bi = bi_scores.get(bid)
        if not bi:
            continue
        is_zh = _is_zh_dominant(p["visibleText"])
        lang = "zh" if is_zh else "en"
        bi_prob = float(bi["pNonHuman"])
        zh_prob = None
        if is_ensemble and is_zh and bid in zh_scores:
            zh_prob = float(zh_scores[bid]["pNonHuman"])
            clf_prob = max(0.0, min(1.0, 0.65 * zh_prob + 0.35 * bi_prob))
        else:
            clf_prob = bi_prob
        results[bid] = {
            "kind": "classifier",
            "mode": "zh_en_pro" if is_ensemble else "bilingual_mmbert",
            "clfProb": round(clf_prob, 4),
            "pHuman": round(max(0.0, 1.0 - clf_prob), 4),
            "pAiGen": round(float(bi.get("pAiGen", 0.0)), 4),
            "pAiRev": round(float(bi.get("pAiRev", 0.0)), 4),
            "zhProb": round(zh_prob, 4) if zh_prob is not None else None,
            "bilingualProb": round(bi_prob, 4),
            "lang": lang,
            "scoredTokens": int(bi.get("scoredTokens", 0)),
        }
    return results


def compute_aigc_l2_raw(
    para_items: list,
    model_id: str,
    model_dir: str,
    l0_map: dict,
    emit_progress=None,
) -> dict:
    """Run strictly offline L2 forward passes (classifier or causal_pair) and return raw stats."""
    entry = MODEL_CATALOG.get(model_id)
    if entry and entry.get("archType") in ("classifier", "classifier_ensemble"):
        return compute_aigc_l2_classifier_raw(
            para_items,
            model_id=model_id,
            model_dir=model_dir,
            l0_map=l0_map,
            emit_progress=emit_progress,
        )

    ok, reason = verify_local_model_dir(model_id, model_dir)
    if not ok:
        raise RuntimeError(f"L2 model unavailable ({model_id}): {reason}")

    targets = []
    for p in para_items:
        bid = p["blockId"]
        if p.get("isTable"):
            continue
        l0_rec = l0_map.get(bid)
        if not l0_rec or l0_rec.get("shortSkipped"):
            continue
        targets.append(p)
    if not targets:
        return {}

    import torch
    from transformers import AutoTokenizer

    strat = _pick_l2_strategy(model_id)
    mode = strat["mode"]
    device = strat["device"]
    dtype = strat["dtype"]
    base_dir = os.path.join(model_dir, "base")
    inst_dir = os.path.join(model_dir, "instruct")

    if emit_progress:
        mode_zh = {
            "dual_gpu": f"双模型 GPU 并行加载（空闲显存 {strat['freeVramGb']} GB）",
            "sequential_gpu": f"显存余量偏紧（{strat['freeVramGb']} GB），启用分阶段 GPU 卸载模式",
            "cpu": "显存不足或无 CUDA，启用 CPU 安全推理模式",
        }[mode]
        emit_progress("aigc_l2", 0, len(targets), f"{model_id}: {mode_zh}")

    tokenizer = None
    observer = None
    performer = None
    results = {}

    try:
        tokenizer = AutoTokenizer.from_pretrained(base_dir, local_files_only=True, trust_remote_code=False)
        para_windows = []
        for p in targets:
            toks = tokenizer.encode(p["visibleText"], add_special_tokens=False)
            wins = _build_token_windows(toks)
            para_windows.append((p, wins))

        if mode in ("dual_gpu", "cpu"):
            observer = _load_causal_lm_offline(base_dir, dtype).to(device)
            performer = _load_causal_lm_offline(inst_dir, dtype).to(device)
            with torch.inference_mode():
                for idx, (p, wins) in enumerate(para_windows):
                    acc = [0.0, 0.0, 0.0, 0.0, 0]
                    for w_ids, s_tok in wins:
                        inp = torch.tensor([w_ids], dtype=torch.long, device=device)
                        o_log = observer(inp).logits[0, :-1, :]
                        p_log = performer(inp).logits[0, :-1, :]
                        st = _accumulate_chunked_stats(o_log, p_log, inp[0, 1:], s_tok - 1)
                        for k in range(5):
                            acc[k] += st[k]
                        del inp, o_log, p_log
                    bid = p["blockId"]
                    results[bid] = {
                        "sumNll": acc[0],
                        "sumXent": acc[1],
                        "sumDiff": acc[2],
                        "sumVar": acc[3],
                        "nScored": int(acc[4]),
                    }
                    if emit_progress:
                        emit_progress("aigc_l2", idx + 1, len(para_windows), f"L2 {idx + 1}/{len(para_windows)}")
        else:
            # sequential_gpu: load 1 model at a time on GPU in small 3-paragraph micro-batches
            batch_sz = 3
            for b_start in range(0, len(para_windows), batch_sz):
                batch = para_windows[b_start: b_start + batch_sz]
                obs_cache = []
                observer = _load_causal_lm_offline(base_dir, dtype).to(device)
                with torch.inference_mode():
                    for _p, wins in batch:
                        p_obs = []
                        for w_ids, s_tok in wins:
                            inp = torch.tensor([w_ids], dtype=torch.long, device=device)
                            o_log = observer(inp).logits[0, :-1, :].to(dtype=torch.float16, device="cpu")
                            p_obs.append((w_ids, s_tok, o_log))
                            del inp
                        obs_cache.append(p_obs)
                del observer
                observer = None
                gc.collect()
                torch.cuda.empty_cache()

                performer = _load_causal_lm_offline(inst_dir, dtype).to(device)
                with torch.inference_mode():
                    for offset, ((p, _wins), p_obs) in enumerate(zip(batch, obs_cache)):
                        acc = [0.0, 0.0, 0.0, 0.0, 0]
                        for w_ids, s_tok, o_log_cpu in p_obs:
                            inp = torch.tensor([w_ids], dtype=torch.long, device=device)
                            p_log = performer(inp).logits[0, :-1, :]
                            st = _accumulate_chunked_stats(o_log_cpu.to(device), p_log, inp[0, 1:], s_tok - 1)
                            for k in range(5):
                                acc[k] += st[k]
                            del inp, p_log
                        bid = p["blockId"]
                        results[bid] = {
                            "sumNll": acc[0],
                            "sumXent": acc[1],
                            "sumDiff": acc[2],
                            "sumVar": acc[3],
                            "nScored": int(acc[4]),
                        }
                        if emit_progress:
                            emit_progress("aigc_l2", b_start + offset + 1, len(para_windows), f"L2 offload {b_start + offset + 1}/{len(para_windows)}")
                del performer, obs_cache
                performer = None
                gc.collect()
                torch.cuda.empty_cache()
    finally:
        del observer
        del performer
        del tokenizer
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    return results


def score_aigc_l2(
    para_items: list,
    model_id: str,
    model_dir: str,
    l0_map: dict,
    sensitivity: str = "standard",
    emit_progress=None,
) -> dict:
    """Compute raw L2 stats and fuse transparently with L0 style scores."""
    raw_map = compute_aigc_l2_raw(para_items, model_id, model_dir, l0_map, emit_progress=emit_progress)
    return {
        bid: merge_l2_raw_with_l0(l0_map[bid], raw_stats, model_id, sensitivity)
        for bid, raw_stats in raw_map.items()
        if bid in l0_map
    }
