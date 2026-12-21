"""Evaluation Center service orchestration: manifest, sandbox, report, usage, candidate."""

from __future__ import annotations

import dataclasses
import json
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from ..canonical import sha256_file
from ..domain import (
    compute_test_split_hash,
    validate_evaluation_manifest,
)
from ..schema_validator import validate_definition
from . import EVALUATOR_VERSION
from .candidate import CandidateModelVersionService
from .errors import EvaluationError
from .input_materialization import materialize_evaluation_input
from .loader import ROOT, compute_source_bundle_hash, verify_model_package_files
from .policy import load_tolerance_policy
from .runner import build_evaluation_report, strip_internal_fields
from .sandbox import build_sandbox_spec_from_manifest, run_sandbox
from .store import EvaluationStore
from .templates import TemplateRegistry
from .usage import TestEvaluationUsageLedger

_ID_RE = re.compile(r"^(EM|EVAL|MVER)-(\d{4})$")
SandboxRunner = Callable[..., tuple[dict[str, Any], dict[str, Any]]]


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _contract_error(exc: Exception) -> EvaluationError:
    if isinstance(exc, EvaluationError):
        return exc
    code = getattr(exc, "code", None)
    if code:
        return EvaluationError(str(code), str(getattr(exc, "message", str(exc))))
    return EvaluationError("EVALUATION_INPUT_INVALID", str(exc))


def _write_json_atomic(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(payload, ensure_ascii=False, sort_keys=True), encoding="utf-8")
    os.replace(temp, path)


def _resolve_input_path(value: Path | str, root: Path) -> Path:
    path = Path(value)
    if path.is_absolute():
        return path
    if path.exists():
        return path.resolve()
    return (root / path).resolve()


class EvaluationService:
    def __init__(
        self,
        *,
        store: EvaluationStore | None = None,
        store_path: Path | str | None = None,
        data_root: Path | str | None = None,
        root: Path | str = ROOT,
        sandbox_runner: SandboxRunner | None = None,
    ) -> None:
        if store is None:
            if store_path is None:
                base = Path(data_root or os.environ.get("MIA_DATA_ROOT") or (Path(root) / "var" / "mia-data"))
                store_path = base / "ai-platform" / "control-plane.sqlite3"
            store = EvaluationStore(store_path)
        self.store = store
        self.root = Path(root)
        self.sandbox_runner = sandbox_runner
        self.templates = TemplateRegistry(store, root=self.root)
        self.ledger = TestEvaluationUsageLedger(store)
        self.candidates = CandidateModelVersionService(store)
        self.work_root = self.store.path.parent / "evaluations"
        self.context_dir = self.store.path.parent / "evaluation-contexts"

    def close(self) -> None:
        self.store.close()

    # -- context persistence --------------------------------------------------
    def _context_path(self, manifest_id: str) -> Path:
        return self.context_dir / f"{manifest_id}.json"

    def _save_context(self, manifest_id: str, context: Mapping[str, Any]) -> None:
        _write_json_atomic(self._context_path(manifest_id), context)

    def _load_context(self, manifest_id: str) -> dict[str, Any]:
        path = self._context_path(manifest_id)
        if not path.is_file():
            raise EvaluationError("EVALUATION_MANIFEST_INVALID", f"找不到 manifest context：{manifest_id}")
        try:
            context = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise EvaluationError("EVALUATION_MANIFEST_INVALID", "manifest context JSON 損壞") from exc
        if not isinstance(context, dict):
            raise EvaluationError("EVALUATION_MANIFEST_INVALID", "manifest context 格式無效")
        return context

    def _next_id(self, prefix: str, existing: list[str]) -> str:
        highest = 0
        for item in existing:
            match = _ID_RE.match(item)
            if match and match.group(1) == prefix:
                highest = max(highest, int(match.group(2)))
        return f"{prefix}-{highest + 1:04d}"

    # -- template wrappers ----------------------------------------------------
    def approve_template(self, **kwargs: Any) -> dict[str, Any]:
        return self.templates.approve(**kwargs)

    def list_templates(self, *, include_revoked: bool = True) -> list[dict[str, Any]]:
        return self.templates.list_templates(include_revoked=include_revoked)

    def get_template(self, template_id: str, template_version: str | None = None) -> dict[str, Any]:
        return self.templates.get_active(template_id, template_version)

    def revoke_template(self, **kwargs: Any) -> dict[str, Any]:
        return self.templates.revoke(**kwargs)

    # -- manifest creation ----------------------------------------------------
    def create_manifest(
        self,
        *,
        snapshot: Mapping[str, Any],
        snapshot_status: Mapping[str, Any],
        label_spec: Mapping[str, Any],
        preprocessing_spec: Mapping[str, Any],
        template_id: str,
        model_package_dir: Path | str,
        environment: Mapping[str, Any],
        model_version_id: str,
        purpose: str = "confirmatory",
        approval_id: str | None = None,
        template_version: str | None = None,
        project_id: str = "PRJ-0001",
        experiment_id: str = "EXP-0001",
        evaluation_manifest_id: str | None = None,
        resource_limits: Mapping[str, Any] | None = None,
        timeout_seconds: int = 300,
        evaluator_version: str = EVALUATOR_VERSION,
        tolerance_policy: Mapping[str, Any] | Path | str | None = None,
        training_manifest: Mapping[str, Any] | None = None,
        source_data_root: Path | str | None = None,
        timestamp: str | None = None,
        actor: str = "evaluation-cli",
    ) -> dict[str, Any]:
        if purpose not in {"exploratory", "confirmatory"}:
            raise EvaluationError("EVALUATION_PURPOSE_INVALID", "purpose 必須為 exploratory 或 confirmatory")
        if purpose == "confirmatory":
            if not isinstance(approval_id, str) or not approval_id.strip():
                raise EvaluationError("CONFIRMATORY_APPROVAL_REQUIRED", "confirmatory evaluation 必須有非空 approval_id")
            resolved_approval = approval_id.strip()
        else:
            resolved_approval = ""
        if tolerance_policy is not None:
            self._resolve_policy(tolerance_policy)
        try:
            validate_definition("environment", environment)
        except Exception as exc:
            raise _contract_error(exc) from exc
        approval = self.templates.get_active(template_id, template_version)
        package_dir = _resolve_input_path(model_package_dir, self.root)
        verified = verify_model_package_files(
            package_dir,
            template_approval=approval,
            template_id=template_id,
            template_version=template_version,
            environment=environment,
            root=self.root,
            verify_repo_sources=True,
        )
        approval = self.templates.verify_for_evaluation(
            template_id=template_id,
            template_hash=verified["package"]["template_hash"],
            template_version=template_version,
        )
        package = verified["package"]
        test_split_hash = compute_test_split_hash(snapshot)
        now = timestamp or _now()
        manifest_id = evaluation_manifest_id or self._next_id(
            "EM", [item["evaluation_manifest_id"] for item in self.store.list_manifests()]
        )
        manifest: dict[str, Any] = {
            "schema_version": 1,
            "evaluation_manifest_id": manifest_id,
            "project_id": project_id,
            "experiment_id": experiment_id,
            "dataset_snapshot_id": snapshot["snapshot_id"],
            "snapshot_manifest_hash": snapshot["snapshot_manifest_hash"],
            "split_manifest_hash": snapshot["split_manifest_hash"],
            "test_split_hash": test_split_hash,
            "label_spec_hash": snapshot["label_spec_hash"],
            "preprocessing_spec_hash": snapshot["preprocessing_spec_hash"],
            "model_spec_id": package["model_spec_id"],
            "model_spec_hash": package["model_spec_hash"],
            "model_version_id": model_version_id,
            "model_artifact_sha256": verified["manifest_sha256"],
            "preprocessing_state_sha256": package["preprocessing_state_sha256"],
            "template_id": approval["template_id"],
            "template_hash": approval["template_sha256"],
            "evaluator_version": evaluator_version,
            "environment": dict(environment),
            "resource_limits": dict(resource_limits or {"cpu_cores": 8, "ram_gb": 32, "gpu_memory_gb": 12}),
            "timeout_policy": {"timeout_seconds": int(timeout_seconds), "on_timeout": "fail_evaluation"},
            "network_access_policy": "deny_all",
            "approval_id": resolved_approval,
            "created_at": now,
            "updated_at": now,
        }
        from ..canonical import record_hash

        manifest["evaluation_manifest_hash"] = record_hash(manifest, "evaluation_manifest_hash")
        try:
            validate_evaluation_manifest(
                manifest,
                snapshot,
                snapshot_status,
                label_spec,
                preprocessing_spec,
                approval,
            )
            validate_definition("evaluationManifest", manifest)
        except Exception as exc:
            raise _contract_error(exc) from exc
        context: dict[str, Any] = {
            "schema_version": 1,
            "purpose": purpose,
            "snapshot": dict(snapshot),
            "snapshot_status": dict(snapshot_status),
            "label_spec": dict(label_spec),
            "preprocessing_spec": dict(preprocessing_spec),
            "template_approval": approval,
            "model_package": package,
            "model_package_dir": str(package_dir),
            "training_manifest": dict(training_manifest) if training_manifest is not None else None,
            "source_data_root": str(_resolve_input_path(source_data_root, self.root)) if source_data_root else None,
        }
        context_path = self._context_path(manifest_id)
        _write_json_atomic(context_path, context)
        try:
            with self.store.transaction() as conn:
                self.store.store_manifest(manifest, connection=conn)
                self.store.append_audit_entry(
                    timestamp=now,
                    actor=actor,
                    event_type="evaluation_manifest_created",
                    subject_ref=manifest_id,
                    payload={
                        "evaluation_manifest_hash": manifest["evaluation_manifest_hash"],
                        "template_id": manifest["template_id"],
                        "template_hash": manifest["template_hash"],
                        "model_artifact_sha256": manifest["model_artifact_sha256"],
                        "test_split_hash": test_split_hash,
                        "purpose": purpose,
                        "approval_id": resolved_approval or None,
                    },
                    connection=conn,
                )
        except Exception:
            try:
                context_path.unlink(missing_ok=True)
            finally:
                raise
        return manifest

    def _resolve_policy(self, policy: Mapping[str, Any] | Path | str) -> dict[str, Any]:
        from ..domain import validate_tolerance_policy

        try:
            if isinstance(policy, (str, Path)):
                return load_tolerance_policy(policy)
            return validate_tolerance_policy(policy)
        except Exception as exc:
            raise _contract_error(exc) from exc

    def _allocation_evaluation_id(self, evaluation_id: str | None) -> str:
        if evaluation_id is not None:
            if not re.match(r"^EVAL-[0-9]{4}$", evaluation_id):
                raise EvaluationError("EVALUATION_INPUT_INVALID", "evaluation_id 格式無效")
            try:
                self.store.get_report(evaluation_id)
            except EvaluationError as exc:
                if exc.code == "EVALUATION_REPORT_NOT_FOUND":
                    return evaluation_id
            raise EvaluationError("IMMUTABLE_RECORD_MODIFIED", "evaluation_id 已存在")
        return self._next_id("EVAL", [item["evaluation_id"] for item in self.store.list_reports()])

    def _default_sandbox_runner(
        self,
        *,
        manifest: Mapping[str, Any],
        model_package_dir: Path,
        test_snapshot_dir: Path,
        output_dir: Path,
        context: Mapping[str, Any],
        device: str | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        env_device = device or os.environ.get("MIA_EVALUATION_DEVICE") or None
        if env_device is None:
            gpu_model = str((manifest.get("environment") or {}).get("gpu_model", "")).strip().lower()
            if gpu_model in {"", "none", "unknown", "cpu", "cpu-only"}:
                env_device = "cpu"
        spec = build_sandbox_spec_from_manifest(
            manifest,
            model_package_dir=model_package_dir,
            test_snapshot_dir=test_snapshot_dir,
            output_dir=output_dir,
            mode="evaluation",
            device=env_device,
            gpu_enabled=env_device != "cpu",
        )
        extra_env = dict(spec.extra_env)
        extra_env["MIA_EVALUATION_ENVIRONMENT_LOCK_HASH"] = str(
            (manifest.get("environment") or {}).get("environment_lock_hash", "0" * 64)
        )
        driver = str((manifest.get("environment") or {}).get("nvidia_driver_version", ""))
        if driver and driver not in {"unknown", "unmeasured", "unmeasured_paper_exercise"}:
            extra_env["MIA_NVIDIA_DRIVER_VERSION"] = driver
        spec = dataclasses.replace(spec, extra_env=extra_env)
        return run_sandbox(spec)

    def run_manifest(
        self,
        manifest_id: str,
        *,
        tolerance_policy: Mapping[str, Any] | Path | str,
        source_data_root: Path | str | None = None,
        model_package_dir: Path | str | None = None,
        test_snapshot_dir: Path | str | None = None,
        training_manifest: Mapping[str, Any] | None = None,
        training_self_report: Mapping[str, Any] | None = None,
        baseline_reference: Mapping[str, Any] | None = None,
        operator: str = "evaluation-cli",
        evaluation_id: str | None = None,
        timestamp: str | None = None,
        device: str | None = None,
        actor: str | None = None,
        sandbox_runner: SandboxRunner | None = None,
    ) -> dict[str, Any]:
        manifest = self.store.get_manifest(manifest_id)
        context = self._load_context(manifest_id)
        policy = self._resolve_policy(tolerance_policy)
        approval = self.templates.verify_for_evaluation(
            template_id=manifest["template_id"],
            template_hash=manifest["template_hash"],
            template_version=context["template_approval"]["template_version"],
        )
        package_dir = _resolve_input_path(model_package_dir or context["model_package_dir"], self.root)
        try:
            verified = verify_model_package_files(
                package_dir,
                template_approval=approval,
                template_id=manifest["template_id"],
                template_version=approval["template_version"],
                environment=manifest["environment"],
                root=self.root,
                expected_preprocessing_state_sha256=manifest["preprocessing_state_sha256"],
                expected_model_spec_hash=manifest["model_spec_hash"],
                verify_repo_sources=True,
            )
        except Exception as exc:
            raise _contract_error(exc) from exc
        if verified["manifest_sha256"] != manifest["model_artifact_sha256"]:
            raise EvaluationError("ARTIFACT_HASH_MISMATCH", "model package manifest hash 與 EvaluationManifest 不符")
        if verified["package"].get("source_bundle_hash") != compute_source_bundle_hash(self.root, manifest["template_id"]):
            raise EvaluationError("ARTIFACT_HASH_MISMATCH", "source_bundle_hash 與核准程式碼不符")
        purpose = "confirmatory" if str(manifest.get("approval_id", "")).strip() else "exploratory"
        approval_id = manifest["approval_id"] if purpose == "confirmatory" else None
        test_split_hash = manifest["test_split_hash"]
        risk = self.ledger.risk_for(test_split_hash)
        if purpose == "confirmatory":
            self.ledger.precheck(purpose=purpose, test_split_hash=test_split_hash, approval_id=approval_id)
        now = timestamp or _now()
        resolved_evaluation_id = self._allocation_evaluation_id(evaluation_id)
        work_dir = self.work_root / resolved_evaluation_id
        if work_dir.exists():
            shutil.rmtree(work_dir)
        work_dir.mkdir(parents=True, exist_ok=True)
        output_dir = work_dir / "sandbox_output"
        output_dir.mkdir(parents=True, exist_ok=True)
        if test_snapshot_dir is None:
            raw_source = source_data_root or context.get("source_data_root")
            if not raw_source:
                raise EvaluationError("EVALUATION_INPUT_INVALID", "需要 source_data_root 或 test_snapshot_dir")
            raw_source_path = _resolve_input_path(raw_source, self.root)
            input_dir = work_dir / "test_snapshot"
            materialize_evaluation_input(
                snapshot=context["snapshot"],
                label_spec=context["label_spec"],
                preprocessing_spec=context["preprocessing_spec"],
                source_data_root=raw_source_path,
                output_dir=input_dir,
                evaluation_manifest=manifest,
                template_approval=approval,
                baseline_reference=baseline_reference,
                split="test",
            )
        else:
            input_dir = _resolve_input_path(test_snapshot_dir, self.root)
            if not input_dir.is_dir():
                raise EvaluationError("EVALUATION_INPUT_INVALID", "test snapshot 目錄不存在")
        effective_training_manifest = training_manifest if training_manifest is not None else context.get("training_manifest")
        self.store.append_audit_entry(
            timestamp=now,
            actor=actor or operator,
            event_type="sandbox_started",
            subject_ref=resolved_evaluation_id,
            payload={
                "evaluation_manifest_id": manifest_id,
                "image_digest": manifest["environment"]["container_digest"],
                "network_policy": manifest["network_access_policy"],
                "read_only_rootfs": True,
                "resource_limits": manifest["resource_limits"],
                "test_split_hash": test_split_hash,
            },
        )
        runner = sandbox_runner or self.sandbox_runner or self._default_sandbox_runner
        try:
            result, sandbox_metadata = runner(
                manifest=manifest,
                model_package_dir=package_dir,
                test_snapshot_dir=input_dir,
                output_dir=output_dir,
                context=context,
                device=device,
            )
        except Exception as exc:
            error = _contract_error(exc)
            self.store.append_audit_entry(
                timestamp=_now(),
                actor=actor or operator,
                event_type="sandbox_failed",
                subject_ref=resolved_evaluation_id,
                payload={"evaluation_manifest_id": manifest_id, "error_code": error.code},
            )
            self.store.append_audit_entry(
                timestamp=_now(),
                actor=actor or operator,
                event_type="evaluation_report_failed",
                subject_ref=resolved_evaluation_id,
                payload={"evaluation_manifest_id": manifest_id, "error_code": error.code},
            )
            raise error
        self.store.append_audit_entry(
            timestamp=_now(),
            actor=actor or operator,
            event_type="sandbox_finished",
            subject_ref=resolved_evaluation_id,
            payload={
                "evaluation_manifest_id": manifest_id,
                "image_digest": manifest["environment"]["container_digest"],
                "network_policy": "deny_all",
                "mounts": sandbox_metadata.get("mounts", []),
                "resource_limits": sandbox_metadata.get("resource_limits", manifest["resource_limits"]),
                "exit_code": sandbox_metadata.get("exit_code", 0),
            },
        )
        try:
            report = build_evaluation_report(
                evaluation_id=resolved_evaluation_id,
                evaluation_manifest=manifest,
                snapshot=context["snapshot"],
                snapshot_status=context["snapshot_status"],
                label_spec=context["label_spec"],
                preprocessing_spec=context["preprocessing_spec"],
                template_approval=approval,
                tolerance_policy=policy,
                worker_result=result,
                purpose=purpose,
                test_contamination_risk=risk,
                created_at=now,
                training_manifest=effective_training_manifest,
                training_self_report=training_self_report,
                baseline_reference=baseline_reference,
                model_package=context.get("model_package"),
                evaluator_version=manifest.get("evaluator_version", EVALUATOR_VERSION),
                operator=operator,
            )
            report = strip_internal_fields(report)
        except Exception as exc:
            error = _contract_error(exc)
            self.store.append_audit_entry(
                timestamp=_now(),
                actor=actor or operator,
                event_type="evaluation_report_failed",
                subject_ref=resolved_evaluation_id,
                payload={"evaluation_manifest_id": manifest_id, "error_code": error.code},
            )
            raise error
        with self.store.transaction() as conn:
            self.store.store_report(report, connection=conn)
            self.store.append_audit_entry(
                timestamp=now,
                actor=actor or operator,
                event_type="evaluation_report_completed",
                subject_ref=resolved_evaluation_id,
                payload={
                    "evaluation_manifest_id": manifest_id,
                    "status": report["status"],
                    "environment_match": report["environment_match"],
                    "training_self_report_status": report["training_self_report_status"],
                    "label_exact_match": report["label_exact_match"],
                    "test_contamination_risk": report["test_contamination_risk"],
                    "metric_authority": report["metric_authority"],
                    "evaluation_report_hash": report["evaluation_report_hash"],
                },
                connection=conn,
            )
            usage = self.ledger.record_for_report(
                report,
                operator=operator,
                approval_id=approval_id,
                executed_at=now,
                evaluator_version=manifest.get("evaluator_version", EVALUATOR_VERSION),
                actor=actor or operator,
                connection=conn,
            )
        return {
            "evaluation_id": resolved_evaluation_id,
            "evaluation_manifest_id": manifest_id,
            "status": report["status"],
            "metrics_summary": {
                "balanced_accuracy": report["metrics"]["balanced_accuracy"],
                "macro_f1": report["metrics"]["macro_f1"],
                "cohen_kappa": report["metrics"]["cohen_kappa"],
                "majority_class_balanced_accuracy": report["metrics"]["baseline_comparison"]["majority_class"]["balanced_accuracy"],
                "logistic_regression_balanced_accuracy": report["metrics"]["baseline_comparison"]["logistic_regression"]["balanced_accuracy"],
            },
            "environment_match": report["environment_match"],
            "training_self_report_status": report["training_self_report_status"],
            "label_exact_match": report["label_exact_match"],
            "test_contamination_risk": report["test_contamination_risk"],
            "report": report,
            "usage": usage,
            "sandbox": sandbox_metadata,
        }

    # -- queries --------------------------------------------------------------
    def get_manifest(self, manifest_id: str) -> dict[str, Any]:
        return self.store.get_manifest(manifest_id)

    def get_report(self, evaluation_id: str) -> dict[str, Any]:
        return self.store.get_report(evaluation_id)

    def get_usage(self, evaluation_id: str) -> dict[str, Any]:
        return self.store.get_usage(evaluation_id)

    def usage_history(
        self,
        *,
        test_split_hash: str | None = None,
        evaluation_id: str | None = None,
    ) -> dict[str, Any]:
        if evaluation_id is not None and test_split_hash is None:
            usages = self.ledger.history(evaluation_id=evaluation_id)
            return {
                "test_split_hash": None,
                "usages": usages,
                "count": len(usages),
                "confirmatory_count": sum(1 for item in usages if item["purpose"] == "confirmatory"),
                "next_contamination_risk": "none",
            }
        return self.ledger.history_summary(test_split_hash=test_split_hash)

    def list_evaluations(self) -> list[dict[str, Any]]:
        results = []
        for report in self.store.list_reports():
            try:
                usage = self.store.get_usage(report["evaluation_id"])
            except EvaluationError:
                usage = None
            results.append(
                {
                    "evaluation_id": report["evaluation_id"],
                    "evaluation_manifest_id": report["evaluation_manifest_id"],
                    "model_version_id": report["model_version_id"],
                    "status": report["status"],
                    "purpose": report["purpose"],
                    "test_contamination_risk": report["test_contamination_risk"],
                    "metrics": {
                        "balanced_accuracy": report["metrics"]["balanced_accuracy"],
                        "macro_f1": report["metrics"]["macro_f1"],
                        "cohen_kappa": report["metrics"]["cohen_kappa"],
                    },
                    "usage": usage is not None,
                }
            )
        return results

    def get_evaluation(self, identifier: str) -> dict[str, Any]:
        if identifier.startswith("EM-"):
            manifest = self.store.get_manifest(identifier)
            reports = [r for r in self.store.list_reports() if r["evaluation_manifest_id"] == identifier]
            return {"manifest": manifest, "reports": reports}
        report = self.store.get_report(identifier)
        manifest = self.store.get_manifest(report["evaluation_manifest_id"])
        usage = self.get_usage(identifier)
        candidates = [
            item for item in self.store.list_candidates() if item["evaluation_report_id"] == identifier
        ]
        return {
            "manifest": manifest,
            "report": report,
            "usage": usage,
            "candidate": candidates[-1] if candidates else None,
        }

    def verify_audit(self) -> dict[str, Any]:
        entries = self.store.verify_audit_chain()
        return {"ok": True, "valid": True, "entries": len(entries), "head": entries[-1]["entry_hash"] if entries else None}

    # -- candidate ------------------------------------------------------------
    def create_candidate(
        self,
        evaluation_id_or_manifest_id: str,
        *,
        source_run_id: str,
        artifact_id: str,
        artifact_record: Mapping[str, Any] | None = None,
        model_id: str = "MODEL-0001",
        version: str = "v1",
        timestamp: str | None = None,
        actor: str = "evaluation-cli",
    ) -> dict[str, Any]:
        if evaluation_id_or_manifest_id.startswith("EM-"):
            reports = [
                r
                for r in self.store.list_reports()
                if r["evaluation_manifest_id"] == evaluation_id_or_manifest_id
            ]
            if not reports:
                raise EvaluationError("EVALUATION_REPORT_NOT_FOUND", "此 manifest 尚無 EvaluationReport")
            report = reports[-1]
        else:
            report = self.store.get_report(evaluation_id_or_manifest_id)
        manifest = self.store.get_manifest(report["evaluation_manifest_id"])
        context = self._load_context(report["evaluation_manifest_id"])
        try:
            usage = self.store.get_usage(report["evaluation_id"])
        except EvaluationError:
            usage = None
        return self.candidates.create_candidate(
            report=report,
            manifest=manifest,
            usage=usage,
            source_run_id=source_run_id,
            artifact_id=artifact_id,
            model_id=model_id,
            version=version,
            artifact_record=artifact_record,
            model_package=context.get("model_package"),
            template_approval=context.get("template_approval"),
            timestamp=timestamp,
            actor=actor,
        )


__all__ = ["EvaluationService", "SandboxRunner"]
