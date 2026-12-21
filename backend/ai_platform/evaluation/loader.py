"""Safe model package verification and loading for the Evaluation Center.

The loader never imports or executes code from the model package. It verifies
the model package manifest, safe relative paths, file hashes, approved template
id/version/hash against the repository template sources, the frozen
preprocessing state and the model spec before building the built-in EEGNet
architecture and loading weights with ``torch.load(weights_only=True)``.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

from ..canonical import canonical_hash, sha256_file
from ..domain import is_safe_relative_path, validate_model_package_manifest, validate_model_template_approval
from .errors import EvaluationError

ROOT = Path(__file__).resolve().parents[3]

# Approved repo-internal template sources. Template IDs map to fixed source
# files inside the repository; packages cannot supply arbitrary Python code.
TEMPLATE_SOURCES: dict[str, list[str]] = {
    "TPL-0001": ["backend/training/eegnet.py", "backend/training/preprocess.py"],
}
TEMPLATE_SOURCE_BUNDLES: dict[str, list[str]] = {
    "TPL-0001": [
        "backend/training/eegnet.py",
        "backend/training/preprocess.py",
        "backend/training/train.py",
    ],
}
DEFAULT_TEMPLATE_VERSIONS: dict[str, str] = {"TPL-0001": "1.0.0"}
MODEL_SPEC_FILENAME = "model_spec.json"
MODEL_PACKAGE_MANIFEST_FILENAME = "model_package_manifest.json"


def _contract_error(exc: Exception) -> EvaluationError:
    if isinstance(exc, EvaluationError):
        return exc
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None)
    if code:
        return EvaluationError(str(code), str(message or exc))
    return EvaluationError("MODEL_PACKAGE_INVALID", str(exc))


def compute_template_sha256(root: Path | str = ROOT, template_id: str = "TPL-0001") -> str:
    files = TEMPLATE_SOURCES.get(template_id)
    if not files:
        raise EvaluationError("TEMPLATE_NOT_APPROVED", f"未知模板：{template_id}")
    root_path = Path(root)
    hashes: dict[str, str] = {}
    for relative in files:
        path = root_path / relative
        if not path.is_file():
            raise EvaluationError("TEMPLATE_NOT_APPROVED", f"找不到模板來源檔案：{relative}")
        hashes[relative] = sha256_file(path)
    return canonical_hash(hashes)


def compute_source_bundle_hash(root: Path | str = ROOT, template_id: str = "TPL-0001") -> str:
    files = TEMPLATE_SOURCE_BUNDLES.get(template_id)
    if not files:
        raise EvaluationError("TEMPLATE_NOT_APPROVED", f"未知模板：{template_id}")
    root_path = Path(root)
    hashes: dict[str, str] = {}
    for relative in files:
        path = root_path / relative
        if not path.is_file():
            raise EvaluationError("TEMPLATE_NOT_APPROVED", f"找不到來源 bundle 檔案：{relative}")
        hashes[relative] = sha256_file(path)
    return canonical_hash(hashes)


def resolve_safe_relative(base_dir: Path, relative_path: str) -> Path:
    if not is_safe_relative_path(relative_path):
        raise EvaluationError("UNSAFE_PATH", f"不安全的路徑：{relative_path!r}")
    base = Path(base_dir).resolve()
    candidate = (base / relative_path).resolve()
    try:
        candidate.relative_to(base)
    except ValueError as exc:
        raise EvaluationError("UNSAFE_PATH", f"路徑越界：{relative_path!r}") from exc
    return candidate


def _read_json_file(path: Path, *, code: str = "MODEL_PACKAGE_INVALID") -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise EvaluationError(code, f"無法讀取 JSON 檔案：{path.name}") from exc


def validate_frozen_preprocessing_state(state: Mapping[str, Any], model_spec: Mapping[str, Any]) -> None:
    if not isinstance(state, Mapping):
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state 必須為物件")
    if state.get("schema_version") != 1:
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state schema_version 必須為 1")
    if state.get("frozen") is not True:
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state 必須標記 frozen=true")
    if state.get("fit_scope") != "train_only":
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state fit_scope 必須為 train_only")
    if state.get("method") != "zscore_per_channel_train_fit":
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state method 必須為 zscore_per_channel_train_fit")
    channels = int(model_spec["input"]["channels"])
    if state.get("channel_count") != channels:
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state channel_count 與 model spec 不一致")
    means = state.get("channel_means")
    stds = state.get("channel_stds")
    if not isinstance(means, list) or not isinstance(stds, list) or len(means) != channels or len(stds) != channels:
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "preprocessing state 缺少完整 channel_means/channel_stds")
    for value in means:
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "channel_means 必須為數值")
    for value in stds:
        if not isinstance(value, (int, float)) or isinstance(value, bool) or float(value) <= 0:
            raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "channel_stds 必須為正數")
    # The package must not contain embedded re-fit instructions.
    if state.get("fit") is True or state.get("refit") is True or state.get("refit_allowed") is True:
        raise EvaluationError("PREPROCESSING_STATE_MISMATCH", "evaluation 不得重新 fit preprocessing state")


def verify_model_package_files(
    package_dir: Path | str,
    *,
    template_approval: Mapping[str, Any] | None = None,
    template_id: str | None = None,
    template_version: str | None = None,
    environment: Mapping[str, Any] | None = None,
    root: Path | str = ROOT,
    expected_weights_sha256: str | None = None,
    expected_preprocessing_state_sha256: str | None = None,
    expected_model_spec_hash: str | None = None,
    expected_source_bundle_hash: str | None = None,
    verify_repo_sources: bool = True,
) -> dict[str, Any]:
    base = Path(package_dir)
    if not base.is_dir():
        raise EvaluationError("MODEL_PACKAGE_INVALID", "model package 目錄不存在")
    manifest_path = resolve_safe_relative(base, MODEL_PACKAGE_MANIFEST_FILENAME)
    if not manifest_path.is_file():
        raise EvaluationError("MODEL_PACKAGE_INVALID", "缺少 model_package_manifest.json")
    package = _read_json_file(manifest_path)
    if not isinstance(package, dict):
        raise EvaluationError("MODEL_PACKAGE_INVALID", "model package manifest 必須為物件")

    if template_approval is not None:
        try:
            validate_model_template_approval(template_approval)
        except Exception as exc:
            raise _contract_error(exc) from exc
        if package.get("template_id") != template_approval.get("template_id"):
            raise EvaluationError("TEMPLATE_NOT_APPROVED", "model package template_id 與核准模板不一致")
        if package.get("template_hash") != template_approval.get("template_sha256"):
            raise EvaluationError("TEMPLATE_MISMATCH", "model package template_hash 與核准模板不一致")
        if template_id is not None and template_id != template_approval.get("template_id"):
            raise EvaluationError("TEMPLATE_MISMATCH", "指定 template_id 與核准模板不一致")
        if template_version is not None and template_version != template_approval.get("template_version"):
            raise EvaluationError("TEMPLATE_MISMATCH", "指定 template_version 與核准模板不一致")
    if template_id is not None and package.get("template_id") != template_id:
        raise EvaluationError("TEMPLATE_NOT_APPROVED", "model package 未對應指定核准模板")
    try:
        validate_model_package_manifest(package, template_approval=template_approval, environment=environment)
    except Exception as exc:
        raise _contract_error(exc) from exc

    resolved_template_id = str(package["template_id"])
    if resolved_template_id not in TEMPLATE_SOURCES:
        raise EvaluationError("TEMPLATE_NOT_APPROVED", f"模板未在核准清單：{resolved_template_id}")
    if verify_repo_sources:
        current_template_hash = compute_template_sha256(root, resolved_template_id)
        if current_template_hash != package["template_hash"]:
            raise EvaluationError("ARTIFACT_HASH_MISMATCH", "model package template_hash 與 repo 模板來源不一致")

    weights_path = resolve_safe_relative(base, package["weights_path"])
    if not weights_path.is_file():
        raise EvaluationError("MODEL_PACKAGE_INVALID", "缺少 weights 檔案")
    actual_weights_sha = sha256_file(weights_path)
    if actual_weights_sha != package["weights_sha256"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "weights hash 與 model package manifest 不符")
    if expected_weights_sha256 is not None and expected_weights_sha256 != actual_weights_sha:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "weights hash 與 EvaluationManifest 不符")

    preprocessing_path = resolve_safe_relative(base, package["preprocessing_state_path"])
    if not preprocessing_path.is_file():
        raise EvaluationError("MODEL_PACKAGE_INVALID", "缺少 preprocessing state 檔案")
    actual_preprocessing_sha = sha256_file(preprocessing_path)
    if actual_preprocessing_sha != package["preprocessing_state_sha256"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "preprocessing state hash 不符")
    if expected_preprocessing_state_sha256 is not None and expected_preprocessing_state_sha256 != actual_preprocessing_sha:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "preprocessing state hash 與 EvaluationManifest 不符")
    preprocessing_state = _read_json_file(preprocessing_path, code="PREPROCESSING_STATE_MISMATCH")

    model_card_path = resolve_safe_relative(base, package["model_card_stub_path"])
    if not model_card_path.is_file():
        raise EvaluationError("MODEL_PACKAGE_INVALID", "缺少 model_card_stub")
    _read_json_file(model_card_path)

    model_spec_path = resolve_safe_relative(base, MODEL_SPEC_FILENAME)
    if not model_spec_path.is_file():
        raise EvaluationError("MODEL_PACKAGE_INVALID", "缺少 model_spec.json")
    model_spec = _read_json_file(model_spec_path, code="MODEL_SPEC_MISMATCH")
    if not isinstance(model_spec, dict) or model_spec.get("schema_version") != 1:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "model spec schema_version 必須為 1")
    if canonical_hash(model_spec) != package["model_spec_hash"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "model spec hash 不符")
    if expected_model_spec_hash is not None and expected_model_spec_hash != package["model_spec_hash"]:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "model spec hash 與 EvaluationManifest 不符")
    if model_spec.get("model_spec_id") != package["model_spec_id"]:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "model_spec_id 不一致")
    if model_spec.get("architecture") != "EEGNet":
        raise EvaluationError("MODEL_SPEC_MISMATCH", "只接受核准的 EEGNet 架構")
    source_file = model_spec.get("source_file")
    if source_file is not None and source_file not in TEMPLATE_SOURCES[resolved_template_id]:
        raise EvaluationError("TEMPLATE_MISMATCH", "model spec source_file 不在核准模板來源內")
    try:
        input_spec = model_spec["input"]
        channels = int(input_spec["channels"])
        samples = int(input_spec["samples"])
        n_classes = int(model_spec["n_classes"])
    except (KeyError, TypeError, ValueError) as exc:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "model spec 缺少 input 或 n_classes") from exc
    if channels <= 0 or samples <= 0 or n_classes < 2:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "model spec input/n_classes 無效")
    validate_frozen_preprocessing_state(preprocessing_state, model_spec)

    expected_bundle = expected_source_bundle_hash
    if expected_bundle is None and verify_repo_sources:
        try:
            expected_bundle = compute_source_bundle_hash(root, resolved_template_id)
        except EvaluationError:
            expected_bundle = None
    if expected_bundle is not None and package["source_bundle_hash"] != expected_bundle:
        raise EvaluationError("ARTIFACT_HASH_MISMATCH", "source_bundle_hash 不符")

    return {
        "manifest_path": manifest_path,
        "package": package,
        "manifest_sha256": sha256_file(manifest_path),
        "weights_path": weights_path,
        "weights_sha256": actual_weights_sha,
        "preprocessing_state_path": preprocessing_path,
        "preprocessing_state_sha256": actual_preprocessing_sha,
        "preprocessing_state": preprocessing_state,
        "model_spec_path": model_spec_path,
        "model_spec": model_spec,
        "model_card_path": model_card_path,
    }


@dataclass
class LoadedModelPackage:
    model: Any
    model_spec: dict[str, Any]
    preprocessing_state: dict[str, Any]
    manifest: dict[str, Any]
    weights_path: Path
    preprocessing_state_path: Path
    manifest_sha256: str
    weights_sha256: str
    preprocessing_state_sha256: str
    template_id: str
    template_hash: str

    @property
    def input_shape(self) -> tuple[int, int]:
        return (int(self.model_spec["input"]["channels"]), int(self.model_spec["input"]["samples"]))

    @property
    def n_classes(self) -> int:
        return int(self.model_spec["n_classes"])


def load_model_package(
    package_dir: Path | str,
    *,
    template_approval: Mapping[str, Any] | None = None,
    template_id: str | None = None,
    template_version: str | None = None,
    environment: Mapping[str, Any] | None = None,
    root: Path | str = ROOT,
    expected_weights_sha256: str | None = None,
    expected_preprocessing_state_sha256: str | None = None,
    expected_model_spec_hash: str | None = None,
    expected_source_bundle_hash: str | None = None,
    verify_repo_sources: bool = True,
) -> LoadedModelPackage:
    verified = verify_model_package_files(
        package_dir,
        template_approval=template_approval,
        template_id=template_id,
        template_version=template_version,
        environment=environment,
        root=root,
        expected_weights_sha256=expected_weights_sha256,
        expected_preprocessing_state_sha256=expected_preprocessing_state_sha256,
        expected_model_spec_hash=expected_model_spec_hash,
        expected_source_bundle_hash=expected_source_bundle_hash,
        verify_repo_sources=verify_repo_sources,
    )
    import torch

    from backend.training.eegnet import build_eegnet

    try:
        state = torch.load(verified["weights_path"], map_location="cpu", weights_only=True)
    except Exception as exc:
        raise EvaluationError("MODEL_PACKAGE_INVALID", "weights.pt 無法以 weights_only=True 安全載入") from exc
    if not isinstance(state, Mapping) or not all(isinstance(key, str) for key in state.keys()):
        raise EvaluationError("MODEL_PACKAGE_INVALID", "weights.pt 必須為 state_dict mapping")
    if "state_dict" in state and isinstance(state["state_dict"], Mapping):
        # Optional wrapper produced by some training scripts; unwrap only when
        # it is a plain tensor mapping.
        candidate = state["state_dict"]
        if all(isinstance(key, str) for key in candidate.keys()):
            state = candidate
    if not state or not all(isinstance(value, torch.Tensor) for value in state.values()):
        raise EvaluationError("MODEL_PACKAGE_INVALID", "weights.pt 必須只包含 tensor state_dict")

    spec = verified["model_spec"]
    config = spec.get("params") or {}
    try:
        model = build_eegnet(
            n_classes=int(spec["n_classes"]),
            channels=int(spec["input"]["channels"]),
            samples=int(spec["input"]["samples"]),
            config=dict(config),
        )
    except Exception as exc:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "無法依 model spec 建立 EEGNet") from exc
    try:
        model.load_state_dict(state, strict=True)
    except Exception as exc:
        raise EvaluationError("MODEL_SPEC_MISMATCH", "weights state_dict 與 EEGNet 架構不一致") from exc
    model.eval()
    with torch.no_grad():
        sample = torch.zeros(1, 1, int(spec["input"]["channels"]), int(spec["input"]["samples"]), dtype=torch.float32)
        try:
            output = model(sample)
        except Exception as exc:
            raise EvaluationError("MODEL_SPEC_MISMATCH", "EEGNet forward 失敗") from exc
    if tuple(output.shape) != (1, int(spec["n_classes"])):
        raise EvaluationError("MODEL_SPEC_MISMATCH", f"EEGNet 輸出 shape 不符：{tuple(output.shape)}")

    return LoadedModelPackage(
        model=model,
        model_spec=verified["model_spec"],
        preprocessing_state=verified["preprocessing_state"],
        manifest=verified["package"],
        weights_path=verified["weights_path"],
        preprocessing_state_path=verified["preprocessing_state_path"],
        manifest_sha256=verified["manifest_sha256"],
        weights_sha256=verified["weights_sha256"],
        preprocessing_state_sha256=verified["preprocessing_state_sha256"],
        template_id=str(verified["package"]["template_id"]),
        template_hash=str(verified["package"]["template_hash"]),
    )


__all__ = [
    "DEFAULT_TEMPLATE_VERSIONS",
    "MODEL_PACKAGE_MANIFEST_FILENAME",
    "MODEL_SPEC_FILENAME",
    "LoadedModelPackage",
    "ROOT",
    "TEMPLATE_SOURCES",
    "TEMPLATE_SOURCE_BUNDLES",
    "compute_source_bundle_hash",
    "compute_template_sha256",
    "load_model_package",
    "resolve_safe_relative",
    "validate_frozen_preprocessing_state",
    "verify_model_package_files",
]
