# -*- coding: utf-8 -*-
"""Offline model catalog, strict mirror allowlist, and zero-C-drive download manager."""

import json
import os
import shutil
import time
from datetime import datetime, timezone

SENTINEL_NAME = ".paperpane-integrity-model.json"

MODEL_CATALOG = {
    "bge-small-zh-v1.5": {
        "id": "bge-small-zh-v1.5",
        "tier": "L1",
        "repos": [
            {"subdir": ".", "repo_id": "BAAI/bge-small-zh-v1.5"},
        ],
        "approxSizeMb": 95,
        "requiresGpu": False,
        "crossLingual": False,
    },
    "multilingual-e5-small": {
        "id": "multilingual-e5-small",
        "tier": "L1",
        "repos": [
            {"subdir": ".", "repo_id": "intfloat/multilingual-e5-small"},
        ],
        "approxSizeMb": 470,
        "requiresGpu": False,
        "crossLingual": True,
    },
    "aigc-bilingual-mmbert": {
        "id": "aigc-bilingual-mmbert",
        "tier": "L2",
        "archType": "classifier",
        "repos": [
            {"subdir": "bilingual", "repo_id": "EEU/EEU-AIGC-Detector-mmBERT-v1"},
        ],
        "approxSizeMb": 587,
        "requiresGpu": False,
        "bilingual": True,
        "legacyZeroShot": False,
    },
    "aigc-zh-en-pro": {
        "id": "aigc-zh-en-pro",
        "tier": "L2",
        "archType": "classifier_ensemble",
        "repos": [
            {"subdir": "zh", "repo_id": "AnxForever/chinese-ai-detector-bert"},
            {"subdir": "bilingual", "repo_id": "EEU/EEU-AIGC-Detector-mmBERT-v1"},
        ],
        "approxSizeMb": 977,
        "requiresGpu": False,
        "bilingual": True,
        "legacyZeroShot": False,
    },
    "qwen2.5-0.5b": {
        "id": "qwen2.5-0.5b",
        "tier": "L2",
        "archType": "causal_pair",
        "repos": [
            {"subdir": "base", "repo_id": "Qwen/Qwen2.5-0.5B"},
            {"subdir": "instruct", "repo_id": "Qwen/Qwen2.5-0.5B-Instruct"},
        ],
        "approxSizeMb": 2000,
        "requiresGpu": True,
        "bilingual": True,
        "legacyZeroShot": True,
    },
    "qwen2.5-1.5b": {
        "id": "qwen2.5-1.5b",
        "tier": "L2",
        "archType": "causal_pair",
        "repos": [
            {"subdir": "base", "repo_id": "Qwen/Qwen2.5-1.5B"},
            {"subdir": "instruct", "repo_id": "Qwen/Qwen2.5-1.5B-Instruct"},
        ],
        "approxSizeMb": 6000,
        "requiresGpu": True,
        "bilingual": True,
        "legacyZeroShot": True,
    },
}

HF_MIRRORS = {
    "hf-mirror": "https://hf-mirror.com",
    "official": "https://huggingface.co",
}

ALLOWED_PATTERNS = [
    "*.safetensors",
    "config.json",
    "calibration.json",
    "generation_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "vocab.txt",
    "vocab.json",
    "merges.txt",
    "special_tokens_map.json",
    "sentencepiece.bpe.model",
    "spm.model",
    "added_tokens.json",
]

IGNORED_PATTERNS = [
    "*.bin",
    "*.pt",
    "*.pth",
    "*.ckpt",
    "*.py",
    "*.msgpack",
    "*.h5",
]

FORBIDDEN_SUFFIXES = (".bin", ".pt", ".pth", ".ckpt", ".py", ".msgpack", ".h5")


def validate_model_id(model_id: str) -> dict:
    if not isinstance(model_id, str) or model_id not in MODEL_CATALOG:
        raise ValueError(f"Unsupported model_id (not in allowlist): {model_id!r}")
    return MODEL_CATALOG[model_id]


def resolve_mirror_endpoint(mirror_key: str) -> str:
    if not isinstance(mirror_key, str) or mirror_key not in HF_MIRRORS:
        raise ValueError(
            f"Unsupported mirror_key (arbitrary URLs forbidden): {mirror_key!r}"
        )
    return HF_MIRRORS[mirror_key]


def _prepare_tmp_dirs(cache_root: str) -> dict:
    root = os.path.abspath(cache_root)
    tmp_dir = os.path.join(root, "_tmp")
    hf_home = os.path.join(tmp_dir, "hf_home")
    hf_hub = os.path.join(tmp_dir, "hf_hub")
    hf_xet = os.path.join(tmp_dir, "hf_xet")
    torch_home = os.path.join(tmp_dir, "torch_home")
    torch_inductor = os.path.join(tmp_dir, "torch_inductor")
    for d in (root, tmp_dir, hf_home, hf_hub, hf_xet, torch_home, torch_inductor):
        os.makedirs(d, exist_ok=True)
    return {
        "root": root,
        "tmp_dir": tmp_dir,
        "hf_home": hf_home,
        "hf_hub": hf_hub,
        "hf_xet": hf_xet,
        "torch_home": torch_home,
        "torch_inductor": torch_inductor,
    }


def enforce_offline_env(cache_root: str) -> dict:
    """Force 100% offline execution and redirect all HF/Torch/temp caches inside cache_root/_tmp."""
    dirs = _prepare_tmp_dirs(cache_root)
    updates = {
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "HF_DATASETS_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1",
        "HF_HUB_DISABLE_SYMLINKS_WARNING": "1",
        "DO_NOT_TRACK": "1",
        "HTTP_PROXY": "",
        "HTTPS_PROXY": "",
        "http_proxy": "",
        "https_proxy": "",
        "NO_PROXY": "*",
        "no_proxy": "*",
        "HF_HOME": dirs["hf_home"],
        "HF_HUB_CACHE": dirs["hf_hub"],
        "HF_XET_CACHE": dirs["hf_xet"],
        "TORCH_HOME": dirs["torch_home"],
        "TORCHINDUCTOR_CACHE_DIR": dirs["torch_inductor"],
        "XDG_CACHE_HOME": dirs["tmp_dir"],
        "TMP": dirs["tmp_dir"],
        "TEMP": dirs["tmp_dir"],
        "TMPDIR": dirs["tmp_dir"],
    }
    os.environ.update(updates)
    try:
        import sys
        if "huggingface_hub.constants" in sys.modules:
            sys.modules["huggingface_hub.constants"].HF_HUB_OFFLINE = True
    except Exception:
        pass
    return updates


def get_model_dir(cache_root: str, model_id: str) -> str:
    validate_model_id(model_id)
    return os.path.join(os.path.abspath(cache_root), "models", model_id)


def _dir_bytes(path: str) -> int:
    total = 0
    if not os.path.isdir(path):
        return 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for fn in files:
            fp = os.path.join(root, fn)
            try:
                if not os.path.islink(fp):
                    total += os.path.getsize(fp)
            except OSError:
                pass
    return total


def verify_local_model_dir(model_id: str, model_dir: str) -> tuple:
    """Return (is_valid, reason_or_sentinel_dict). Rejects symlinks and pickle/code weights."""
    entry = validate_model_id(model_id)
    if os.path.islink(model_dir):
        return False, "symlink_rejected:model_dir"
    if not os.path.isdir(model_dir):
        return False, "model_dir_missing"
    sentinel_path = os.path.join(model_dir, SENTINEL_NAME)
    if os.path.islink(sentinel_path):
        return False, f"symlink_rejected:{SENTINEL_NAME}"
    if not os.path.isfile(sentinel_path):
        return False, "sentinel_missing"
    try:
        with open(sentinel_path, "r", encoding="utf-8") as fh:
            sentinel = json.load(fh)
        if sentinel.get("modelId") != model_id:
            return False, "sentinel_model_mismatch"
    except Exception:
        return False, "sentinel_corrupt"

    for repo in entry["repos"]:
        sub = model_dir if repo["subdir"] == "." else os.path.join(model_dir, repo["subdir"])
        if os.path.islink(sub):
            return False, f"symlink_rejected:{repo['subdir']}"
        if not os.path.isdir(sub):
            return False, f"missing_subdir:{repo['subdir']}"
        has_config = False
        has_safetensors = False
        for r, ds, fs in os.walk(sub, followlinks=False):
            for dn in ds:
                if os.path.islink(os.path.join(r, dn)):
                    return False, f"symlink_rejected:{dn}"
            for fn in fs:
                if os.path.islink(os.path.join(r, fn)):
                    return False, f"symlink_rejected:{fn}"
                low = fn.lower()
                if low.endswith(FORBIDDEN_SUFFIXES):
                    return False, f"forbidden_file:{fn}"
                if low == "config.json" and os.path.abspath(r) == os.path.abspath(sub):
                    has_config = True
                if low.endswith(".safetensors"):
                    has_safetensors = True
        if not has_config:
            return False, f"missing_config:{repo['subdir']}"
        if not has_safetensors:
            return False, f"missing_safetensors:{repo['subdir']}"
    return True, sentinel


def get_model_revision_sig(cache_root: str, model_id: str) -> str:
    model_dir = get_model_dir(cache_root, model_id)
    ok, info = verify_local_model_dir(model_id, model_dir)
    if not ok or not isinstance(info, dict):
        return f"{model_id}@missing"
    dl_at = str(info.get("downloadedAt") or "unknown")
    total_b = int(info.get("totalBytes") or 0)
    return f"{model_id}@{dl_at}:{total_b}"


def get_model_status(cache_root: str) -> dict:
    statuses = {}
    for model_id, entry in MODEL_CATALOG.items():
        model_dir = get_model_dir(cache_root, model_id)
        ok, info = verify_local_model_dir(model_id, model_dir)
        size_bytes = _dir_bytes(model_dir) if os.path.isdir(model_dir) else 0
        statuses[model_id] = {
            "id": model_id,
            "tier": entry["tier"],
            "archType": entry.get("archType", "embedding"),
            "approxSizeMb": entry["approxSizeMb"],
            "requiresGpu": entry["requiresGpu"],
            "crossLingual": bool(entry.get("crossLingual", False)),
            "bilingual": bool(entry.get("bilingual", entry.get("crossLingual", False))),
            "legacyZeroShot": bool(entry.get("legacyZeroShot", False)),
            "installed": ok,
            "reason": None if ok else str(info),
            "path": model_dir,
            "bytes": size_bytes,
            "downloadedAt": info.get("downloadedAt") if ok and isinstance(info, dict) else None,
            "mirror": info.get("mirror") if ok and isinstance(info, dict) else None,
            "repos": [r["repo_id"] for r in entry["repos"]],
        }
    return statuses


def _atomic_replace_dir(staging_dir: str, final_dir: str) -> None:
    parent = os.path.dirname(final_dir)
    base = os.path.basename(final_dir)
    backup_dir = os.path.join(parent, f".backup_{base}_{os.getpid()}_{int(time.time())}")
    had_existing = os.path.exists(final_dir)
    try:
        if had_existing:
            os.replace(final_dir, backup_dir)
        os.replace(staging_dir, final_dir)
    except Exception:
        if had_existing and os.path.exists(backup_dir) and not os.path.exists(final_dir):
            try:
                os.replace(backup_dir, final_dir)
            except OSError:
                pass
        raise
    else:
        if had_existing and os.path.exists(backup_dir):
            shutil.rmtree(backup_dir, ignore_errors=True)


def _patch_httpx_brotli_compat() -> None:
    """In-process fallback when httpx2 BrotliDecoder passes output_buffer_limit to brotlicffi."""
    try:
        import httpx2._decoders as _hd
    except Exception:
        return
    cls = getattr(_hd, "BrotliDecoder", None)
    if cls is None or getattr(cls, "_paperpane_brotli_patched", False):
        return
    orig_decode = cls.decode

    def _safe_decode(self, data: bytes):
        if not data:
            return
        try:
            yield from orig_decode(self, data)
        except TypeError as exc:
            if "output_buffer_limit" not in str(exc):
                raise
            self.seen_data = True
            out = self._decompress(data)
            if out:
                yield out

    cls.decode = _safe_decode
    cls._paperpane_brotli_patched = True


def download_model(
    model_id: str,
    cache_root: str,
    mirror_key: str = "hf-mirror",
    emit_progress=None,
) -> dict:
    _patch_httpx_brotli_compat()
    entry = validate_model_id(model_id)
    endpoint = resolve_mirror_endpoint(mirror_key)
    dirs = _prepare_tmp_dirs(cache_root)
    models_root = os.path.join(dirs["root"], "models")
    os.makedirs(models_root, exist_ok=True)

    # Strictly keep every HF/Torch/temp artifact inside <cache_root>/_tmp (zero C-drive writes)
    os.environ["HF_HOME"] = dirs["hf_home"]
    os.environ["HF_HUB_CACHE"] = dirs["hf_hub"]
    os.environ["HF_XET_CACHE"] = dirs["hf_xet"]
    os.environ["TORCH_HOME"] = dirs["torch_home"]
    os.environ["TORCHINDUCTOR_CACHE_DIR"] = dirs["torch_inductor"]
    os.environ["XDG_CACHE_HOME"] = dirs["tmp_dir"]
    os.environ["TMP"] = dirs["tmp_dir"]
    os.environ["TEMP"] = dirs["tmp_dir"]
    os.environ["TMPDIR"] = dirs["tmp_dir"]
    os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["DO_NOT_TRACK"] = "1"
    os.environ["HF_ENDPOINT"] = endpoint
    for off_key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE"):
        os.environ.pop(off_key, None)

    import inspect
    from huggingface_hub import snapshot_download

    dl_extra_kw = {}
    try:
        if "local_dir_use_symlinks" in inspect.signature(snapshot_download).parameters:
            dl_extra_kw["local_dir_use_symlinks"] = False
    except Exception:
        pass

    staging_dir = os.path.join(models_root, f".staging_{model_id}")
    if os.path.exists(staging_dir):
        shutil.rmtree(staging_dir, ignore_errors=True)
    os.makedirs(staging_dir, exist_ok=True)

    repos = entry["repos"]
    total_repos = len(repos)
    try:
        for idx, repo in enumerate(repos):
            repo_id = repo["repo_id"]
            subdir = repo["subdir"]
            target_dir = staging_dir if subdir == "." else os.path.join(staging_dir, subdir)
            os.makedirs(target_dir, exist_ok=True)
            if emit_progress:
                emit_progress("download", idx, total_repos, f"Downloading {repo_id} ({mirror_key})")
            repo_kw = dict(dl_extra_kw)
            if repo.get("revision"):
                repo_kw["revision"] = str(repo["revision"])
            snapshot_download(
                repo_id=repo_id,
                local_dir=target_dir,
                cache_dir=dirs["hf_hub"],
                endpoint=endpoint,
                allow_patterns=ALLOWED_PATTERNS,
                ignore_patterns=IGNORED_PATTERNS,
                local_files_only=False,
                **repo_kw,
            )
            hf_meta = os.path.join(target_dir, ".cache")
            if os.path.isdir(hf_meta):
                shutil.rmtree(hf_meta, ignore_errors=True)

        total_bytes = _dir_bytes(staging_dir)
        sentinel = {
            "modelId": model_id,
            "downloadedAt": datetime.now(timezone.utc).isoformat(),
            "mirror": mirror_key,
            "repos": repos,
            "totalBytes": total_bytes,
        }
        with open(os.path.join(staging_dir, SENTINEL_NAME), "w", encoding="utf-8") as fh:
            json.dump(sentinel, fh, ensure_ascii=False, indent=2)

        ok, reason = verify_local_model_dir(model_id, staging_dir)
        if not ok:
            raise RuntimeError(f"Downloaded model failed integrity check: {reason}")

        final_dir = get_model_dir(cache_root, model_id)
        _atomic_replace_dir(staging_dir, final_dir)
        if emit_progress:
            emit_progress("download", total_repos, total_repos, f"Installed {model_id}")
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise
    finally:
        for sub in (dirs["hf_hub"], dirs["hf_xet"]):
            shutil.rmtree(sub, ignore_errors=True)
            os.makedirs(sub, exist_ok=True)

    return get_model_status(cache_root)[model_id]
