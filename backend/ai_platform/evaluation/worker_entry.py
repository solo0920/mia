"""Container entry point for Evaluation Center inference.

The entry validates the evaluation input, approved template, model package
hashes and frozen preprocessing state, then runs inference on the materialized
test-only input and writes a structured result JSON to the controlled output
directory. It never imports or executes code from the model package.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..canonical import canonical_hash, sha256_file
from .errors import EvaluationError
from .inference import run_worker_inference
from .input_materialization import load_evaluation_input
from .loader import (
    MODEL_PACKAGE_MANIFEST_FILENAME,
    compute_source_bundle_hash,
    load_model_package,
)


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _driver_version() -> str:
    override = os.environ.get("MIA_NVIDIA_DRIVER_VERSION", "").strip()
    if override:
        return override
    try:
        text = Path("/proc/driver/nvidia/version").read_text(encoding="utf-8")
        match = re.search(r"Kernel Module\s+([0-9.]+)", text)
        if match:
            return match.group(1)
    except OSError:
        pass
    return "unknown"


def probe_environment(*, seed: int = 42) -> dict[str, Any]:
    import mne
    import torch

    cuda_available = bool(torch.cuda.is_available())
    gpu_model = torch.cuda.get_device_name(0) if cuda_available else "none"
    capability = ".".join(str(part) for part in torch.cuda.get_device_capability(0)) if cuda_available else "none"
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "gpu_model": gpu_model,
        "gpu_compute_capability": capability,
        "nvidia_driver_version": _driver_version(),
        "cuda_runtime_version": str(torch.version.cuda) if torch.version.cuda else "none",
        "cudnn_version": str(torch.backends.cudnn.version()) if torch.backends.cudnn.is_available() else "none",
        "pytorch_version": str(torch.__version__),
        "mne_version": str(mne.__version__),
        "deterministic_algorithms": bool(torch.are_deterministic_algorithms_enabled()),
        "cudnn_deterministic": bool(torch.backends.cudnn.deterministic),
        "cudnn_benchmark": bool(torch.backends.cudnn.benchmark),
        "random_seed": int(seed),
        "cuda_available": cuda_available,
    }


def _apply_determinism(seed: int) -> None:
    import random

    import numpy as np
    import torch

    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)
    try:
        torch.use_deterministic_algorithms(True)
    except Exception:
        pass
    torch.backends.cudnn.deterministic = True
    torch.backends.cudnn.benchmark = False


def _limit_gpu_memory() -> None:
    import torch

    raw = os.environ.get("MIA_EVALUATION_GPU_MEMORY_GB", "").strip()
    if not raw or not torch.cuda.is_available():
        return
    try:
        limit_gb = float(raw)
        total = torch.cuda.get_device_properties(0).total_memory / (1024**3)
        if limit_gb > 0 and total > 0:
            torch.cuda.set_per_process_memory_fraction(min(1.0, limit_gb / total), device=0)
    except Exception:
        # Resource hint failure must not be silently treated as a sandbox
        # failure; the host also enforces container-level limits.
        pass


def run_worker(
    *,
    input_dir: Path,
    model_package_dir: Path,
    output_dir: Path,
    mode: str = "evaluation",
) -> dict[str, Any]:
    payload = load_evaluation_input(input_dir)
    manifest = payload.get("evaluation_manifest")
    template_approval = payload.get("template_approval")
    label_spec = payload.get("label_spec")
    preprocessing_spec = payload.get("preprocessing_spec")
    if not isinstance(label_spec, dict) or not isinstance(preprocessing_spec, dict):
        raise EvaluationError("EVALUATION_INPUT_INVALID", "evaluation input 缺少 label/preprocessing spec")

    kwargs: dict[str, Any] = {
        "template_approval": template_approval,
        "verify_repo_sources": True,
    }
    if manifest is not None:
        if template_approval is None:
            raise EvaluationError("TEMPLATE_NOT_APPROVED", "正式評鑑缺少核准模板紀錄")
        if manifest.get("template_id") != template_approval.get("template_id"):
            raise EvaluationError("TEMPLATE_NOT_APPROVED", "manifest 與核准模板不一致")
        if manifest.get("template_hash") != template_approval.get("template_sha256"):
            raise EvaluationError("TEMPLATE_NOT_APPROVED", "manifest 與核准模板 hash 不一致")
        if payload.get("dataset_snapshot_id") != manifest.get("dataset_snapshot_id"):
            raise EvaluationError("EVALUATION_MANIFEST_MISMATCH", "input snapshot id 與 manifest 不一致")
        if payload.get("test_split_hash") != manifest.get("test_split_hash"):
            raise EvaluationError("TEST_SPLIT_HASH_MISMATCH", "input test_split_hash 與 manifest 不一致")
        kwargs.update(
            template_id=manifest.get("template_id"),
            environment=manifest.get("environment"),
            expected_preprocessing_state_sha256=manifest.get("preprocessing_state_sha256"),
            expected_model_spec_hash=manifest.get("model_spec_hash"),
        )
    loaded = load_model_package(model_package_dir, **kwargs)
    # Evaluate model-artifact hash binding when a manifest is present.
    if manifest is not None:
        package_manifest_sha = sha256_file(Path(model_package_dir) / MODEL_PACKAGE_MANIFEST_FILENAME)
        # The manifest binds the model artifact SHA-256; by convention this is
        # the canonical model package manifest file SHA-256.
        if package_manifest_sha != manifest.get("model_artifact_sha256"):
            raise EvaluationError("ARTIFACT_HASH_MISMATCH", "model package manifest hash 與 EvaluationManifest 不符")
        current_source_bundle = compute_source_bundle_hash()
        if loaded.manifest.get("source_bundle_hash") != current_source_bundle:
            raise EvaluationError("ARTIFACT_HASH_MISMATCH", "source_bundle_hash 與目前核准程式碼不一致")

    seed = int((manifest or {}).get("environment", {}).get("random_seed", 42))
    _apply_determinism(seed)
    _limit_gpu_memory()
    import torch

    requested_device = os.environ.get("MIA_EVALUATION_DEVICE", "cpu").strip().lower()
    if requested_device == "auto":
        requested_device = "cuda" if torch.cuda.is_available() else "cpu"
    if requested_device == "cuda":
        if not torch.cuda.is_available():
            raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "要求 CUDA 但容器內 CUDA 不可用")
        loaded.model.to(torch.device("cuda"))
    elif requested_device != "cpu":
        raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", f"未知 device：{requested_device}")
    result = run_worker_inference(
        loaded=loaded,
        file_records=payload["files"],
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        selected_subjects=payload.get("selected_subjects"),
    )
    environment = probe_environment(seed=seed)
    container_digest = os.environ.get("MIA_EVALUATION_CONTAINER_DIGEST", "").strip() or "sha256:" + "0" * 64
    environment["container_digest"] = container_digest
    environment["container_platform"] = "linux/amd64" if environment["machine"] in {"x86_64", "amd64"} else "linux/arm64"
    environment["environment_lock_hash"] = os.environ.get("MIA_EVALUATION_ENVIRONMENT_LOCK_HASH", "").strip() or "0" * 64
    result.update(
        {
            "schema_version": 1,
            "mode": mode,
            "evaluation_manifest_id": (manifest or {}).get("evaluation_manifest_id"),
            "dataset_snapshot_id": payload.get("dataset_snapshot_id"),
            "test_split_hash": payload.get("test_split_hash"),
            "model_spec_id": loaded.model_spec["model_spec_id"],
            "template_id": loaded.template_id,
            "template_hash": loaded.template_hash,
            "source_bundle_hash": loaded.manifest.get("source_bundle_hash"),
            "model_card_stub_path": loaded.manifest.get("model_card_stub_path"),
            "model_package_manifest_sha256": loaded.manifest_sha256,
            "environment": environment,
            "completed_at": _now(),
        }
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    temp_path = output_dir / ".result.json.tmp"
    final_path = output_dir / "result.json"
    temp_path.write_text(json.dumps(result, ensure_ascii=False, sort_keys=True), encoding="utf-8")
    os.replace(temp_path, final_path)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MIA Evaluation Center container worker entry")
    parser.add_argument("--input-dir", required=True, help="唯讀掛載的 test snapshot/evaluation input 目錄")
    parser.add_argument("--model-package", required=True, help="唯讀掛載的 model package 目錄")
    parser.add_argument("--output", required=True, help="可寫入的受控輸出目錄")
    parser.add_argument("--mode", default="evaluation", choices=["evaluation", "probe", "training_probe"])
    args = parser.parse_args(argv)
    try:
        result = run_worker(
            input_dir=Path(args.input_dir),
            model_package_dir=Path(args.model_package),
            output_dir=Path(args.output),
            mode=args.mode,
        )
    except EvaluationError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    except Exception as exc:  # pragma: no cover - defensive boundary
        error = EvaluationError("EVALUATION_WORKER_FAILED", f"worker 執行失敗：{type(exc).__name__}")
        print(json.dumps(error.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 3
    print(
        json.dumps(
            {
                "ok": True,
                "n_epochs": result["n_epochs"],
                "model_spec_id": result["model_spec_id"],
                "template_id": result["template_id"],
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
