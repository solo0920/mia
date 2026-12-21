#!/usr/bin/env python3
"""Reproducible tolerance calibration for the MIA Evaluation Center.

Runs the same model package checkpoint through a training-style runtime and
through the restricted evaluation sandbox, then compares predicted labels and
balanced accuracy / macro F1 / Cohen's kappa. The experiment uses a research
subset (snapshot validation split by default) and never records a
TestEvaluationUsage entry, so it cannot pollute the formal test split history.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.input_materialization import load_evaluation_input, materialize_evaluation_input
from backend.ai_platform.evaluation.metrics import metrics_from_confusion
from backend.ai_platform.evaluation.policy import METRIC_NAMES, build_tolerance_policy
from backend.ai_platform.evaluation.sandbox import EvaluationSandboxSpec, run_sandbox


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _run_local_worker(
    *,
    input_dir: Path,
    model_package_dir: Path,
    output_dir: Path,
    mode: str,
) -> dict[str, Any]:
    output_dir.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env.setdefault("MIA_EVALUATION_DEVICE", "cpu")
    command = [
        sys.executable,
        "-m",
        "backend.ai_platform.evaluation.worker_entry",
        "--input-dir",
        str(input_dir),
        "--model-package",
        str(model_package_dir),
        "--output",
        str(output_dir),
        "--mode",
        mode,
    ]
    completed = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=False, env=env)
    if completed.returncode != 0:
        message = (completed.stderr or completed.stdout or "").strip().splitlines()[-1:]
        raise EvaluationError(
            "CALIBRATION_RUNTIME_FAILED",
            f"local {mode} runtime 失敗：{message[0] if message else 'unknown error'}",
        )
    return json.loads((output_dir / "result.json").read_text(encoding="utf-8"))


def _run_docker_worker(
    *,
    input_dir: Path,
    model_package_dir: Path,
    output_dir: Path,
    mode: str,
    image_digest: str,
    resource_limits: Mapping[str, Any],
    timeout_seconds: int = 600,
    disk_limit_mb: int = 1024,
    device: str = "cuda",
    restricted: bool = True,
) -> tuple[dict[str, Any], dict[str, Any]]:
    output_dir.mkdir(parents=True, exist_ok=True)
    if restricted:
        spec = EvaluationSandboxSpec(
            image_digest=image_digest,
            model_package_dir=model_package_dir,
            test_snapshot_dir=input_dir,
            output_dir=output_dir,
            resource_limits=resource_limits,
            timeout_seconds=timeout_seconds,
            disk_limit_mb=disk_limit_mb,
            mode=mode,
            device=device,
            gpu_enabled=device == "cuda",
        )
        return run_sandbox(spec)
    # Training-style runtime: same pinned image and checkpoint but not the
    # restricted evaluation sandbox flags. Still no network and read-only
    # package/input to avoid mutating calibration data.
    command = [
        "docker",
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "10001:10001",
        "--read-only",
        "--tmpfs",
        f"/tmp:rw,noexec,nosuid,nodev,size={disk_limit_mb}m,mode=1777",
    ]
    if device == "cuda":
        command.extend(["--gpus", "device=0"])
    command.extend(
        [
            "--mount",
            f"type=bind,src={Path(model_package_dir).resolve()},dst=/evaluation/model_package,readonly",
            "--mount",
            f"type=bind,src={Path(input_dir).resolve()},dst=/evaluation/test_snapshot,readonly",
            "--mount",
            f"type=bind,src={output_dir.resolve()},dst=/evaluation/output",
            "--env",
            f"MIA_EVALUATION_CONTAINER_DIGEST={image_digest}",
            "--env",
            f"MIA_EVALUATION_DEVICE={device}",
            "--workdir",
            "/app",
            image_digest,
            "python",
            "-m",
            "backend.ai_platform.evaluation.worker_entry",
            "--input-dir",
            "/evaluation/test_snapshot",
            "--model-package",
            "/evaluation/model_package",
            "--output",
            "/evaluation/output",
            "--mode",
            mode,
        ]
    )
    try:
        os.chmod(output_dir, 0o777)
    except OSError:
        pass
    completed = subprocess.run(command, capture_output=True, text=True, check=False, timeout=timeout_seconds)
    if completed.returncode != 0:
        raise EvaluationError("CALIBRATION_RUNTIME_FAILED", "docker training-style runtime 失敗")
    result = json.loads((output_dir / "result.json").read_text(encoding="utf-8"))
    metadata = {
        "image_digest": image_digest,
        "network_policy": "deny_all",
        "read_only_rootfs": True,
        "user": "10001:10001",
        "resource_limits": dict(resource_limits),
        "restricted": False,
    }
    return result, metadata


def _prepare_calibration_input(
    *,
    snapshot_path: Path,
    label_spec_path: Path,
    preprocessing_spec_path: Path,
    source_data_root: Path,
    input_dir: Path,
    split: str,
    max_files: int,
) -> dict[str, Any]:
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    label_spec = json.loads(label_spec_path.read_text(encoding="utf-8"))
    preprocessing_spec = json.loads(preprocessing_spec_path.read_text(encoding="utf-8"))
    selected_subjects = list(snapshot["split_manifest"][split])[: max(1, min(2, len(snapshot["split_manifest"][split])))]
    allowed = set(selected_subjects)
    files = [
        item
        for item in sorted(snapshot["file_manifest"], key=lambda row: row["path"])
        if item["subject_id"] in allowed
    ]
    if max_files > 0:
        # Pick at most one recording per selected subject for quick calibration,
        # deterministic by sorted path.
        chosen = []
        seen: set[str] = set()
        for item in files:
            if item["subject_id"] in seen:
                continue
            chosen.append(item)
            seen.add(item["subject_id"])
            if len(chosen) >= max_files:
                break
        files = chosen
    filtered_snapshot = dict(snapshot)
    filtered_snapshot["file_manifest"] = files
    return materialize_evaluation_input(
        snapshot=filtered_snapshot,
        label_spec=label_spec,
        preprocessing_spec=preprocessing_spec,
        source_data_root=source_data_root,
        output_dir=input_dir,
        selected_subjects=selected_subjects,
        split=split,
    )


def run_calibration(
    *,
    input_dir: Path,
    model_package_dir: Path,
    work_dir: Path,
    training_runtime: str = "local",
    evaluation_runtime: str = "local",
    image_digest: str | None = None,
    resource_limits: Mapping[str, Any] | None = None,
    timeout_seconds: int = 600,
    device: str = "cuda",
    policy_id: str = "POLICY-EEGMMIDB-MI-CALIBRATED-1",
    safety_margin: float = 0.000001,
    abs_tolerance: float | None = None,
    rel_tolerance: float | None = None,
    command_argv: list[str] | None = None,
) -> dict[str, Any]:
    limits = dict(resource_limits or {"cpu_cores": 8, "ram_gb": 32, "gpu_memory_gb": 12})
    work_dir.mkdir(parents=True, exist_ok=True)
    training_output = work_dir / "training_output"
    evaluation_output = work_dir / "evaluation_output"
    if training_runtime == "local":
        training_result = _run_local_worker(
            input_dir=input_dir,
            model_package_dir=model_package_dir,
            output_dir=training_output,
            mode="training_probe",
        )
        training_meta: dict[str, Any] = {"runtime": "local", "command": [sys.executable, "-m", "backend.ai_platform.evaluation.worker_entry"]}
    elif training_runtime == "docker":
        if not image_digest:
            raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "docker runtime 需要 --image-digest")
        training_result, training_meta = _run_docker_worker(
            input_dir=input_dir,
            model_package_dir=model_package_dir,
            output_dir=training_output,
            mode="training_probe",
            image_digest=image_digest,
            resource_limits=limits,
            timeout_seconds=timeout_seconds,
            device=device,
            restricted=False,
        )
        training_meta["runtime"] = "docker"
    else:
        raise EvaluationError("CALIBRATION_INPUT_INVALID", f"未知 training runtime：{training_runtime}")

    if evaluation_runtime == "local":
        evaluation_result = _run_local_worker(
            input_dir=input_dir,
            model_package_dir=model_package_dir,
            output_dir=evaluation_output,
            mode="evaluation",
        )
        evaluation_meta: dict[str, Any] = {"runtime": "local", "command": [sys.executable, "-m", "backend.ai_platform.evaluation.worker_entry"]}
    elif evaluation_runtime == "docker":
        if not image_digest:
            raise EvaluationError("EVALUATION_SANDBOX_UNAVAILABLE", "docker runtime 需要 --image-digest")
        evaluation_result, evaluation_meta = _run_docker_worker(
            input_dir=input_dir,
            model_package_dir=model_package_dir,
            output_dir=evaluation_output,
            mode="evaluation",
            image_digest=image_digest,
            resource_limits=limits,
            timeout_seconds=timeout_seconds,
            device=device,
            restricted=True,
        )
        evaluation_meta["runtime"] = "docker_sandbox"
    else:
        raise EvaluationError("CALIBRATION_INPUT_INVALID", f"未知 evaluation runtime：{evaluation_runtime}")

    labels = list(evaluation_result["labels"])
    if list(training_result["labels"]) != labels:
        labels_exact_match = False
    else:
        labels_exact_match = (
            training_result["true_labels"] == evaluation_result["true_labels"]
            and training_result["predictions"] == evaluation_result["predictions"]
        )
    train_metrics = metrics_from_confusion(
        _confusion(training_result["true_labels"], training_result["predictions"], len(labels)),
        labels,
    )
    eval_metrics = metrics_from_confusion(
        _confusion(evaluation_result["true_labels"], evaluation_result["predictions"], len(labels)),
        labels,
    )
    diffs = {
        name: round(abs(float(train_metrics[name]) - float(eval_metrics[name])), 9)
        for name in METRIC_NAMES
    }
    max_diff = max(diffs.values()) if diffs else 0.0
    suggested = max(float(safety_margin), round(max_diff + float(safety_margin), 9))
    abs_value = float(abs_tolerance) if abs_tolerance is not None else suggested
    rel_value = float(rel_tolerance) if rel_tolerance is not None else suggested
    policy = build_tolerance_policy(
        policy_id=policy_id,
        metric_abs_tolerance={name: abs_value for name in METRIC_NAMES},
        metric_rel_tolerance={name: rel_value for name in METRIC_NAMES},
        labels_must_match_exactly=True,
        fixed_before_evaluation=True,
    )
    payload = load_evaluation_input(input_dir)
    report: dict[str, Any] = {
        "schema_version": 1,
        "generated_at": _now(),
        "command": {
            "argv": command_argv or sys.argv,
            "training_runtime": training_runtime,
            "evaluation_runtime": evaluation_runtime,
            "image_digest": image_digest,
        },
        "dataset": {
            "dataset_snapshot_id": payload.get("dataset_snapshot_id"),
            "selected_subjects": payload.get("selected_subjects"),
            "n_files": len(payload.get("files", [])),
            "n_epochs": evaluation_result["n_epochs"],
        },
        "labels": labels,
        "label_exact_match": labels_exact_match,
        "metrics": {
            "training_environment": train_metrics,
            "evaluation_environment": eval_metrics,
            "absolute_differences": diffs,
            "max_absolute_difference": max_diff,
        },
        "environment": {
            "training": training_result.get("environment"),
            "evaluation": evaluation_result.get("environment"),
            "training_runtime": training_meta,
            "evaluation_runtime": evaluation_meta,
        },
        "policy": policy,
        "policy_hash": policy["policy_hash"],
        "formal_policy_note": "正式 policy 必須在正式評鑑前固定；校準量測與安全邊際共同決定容忍值，紙上演練 0.0 不是正式 policy。",
    }
    return report


def _confusion(y_true: list[int], y_pred: list[int], n_classes: int) -> list[list[int]]:
    matrix = [[0 for _ in range(n_classes)] for _ in range(n_classes)]
    for truth, prediction in zip(y_true, y_pred):
        matrix[int(truth)][int(prediction)] += 1
    return matrix


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MIA Evaluation Center tolerance 校準（同一 checkpoint 雙環境推論比較）")
    parser.add_argument("--input-dir", help="已備妥的 calibration input 目錄")
    parser.add_argument("--snapshot", help="snapshot JSON（未提供 --input-dir 時使用）")
    parser.add_argument("--label-spec", help="label spec JSON")
    parser.add_argument("--preprocessing-spec", help="preprocessing spec JSON")
    parser.add_argument("--source-data-root", help="materialize snapshot 檔案的來源資料根目錄")
    parser.add_argument("--split", default="validation")
    parser.add_argument("--max-files", type=int, default=2)
    parser.add_argument("--model-package", required=True)
    parser.add_argument("--work-dir", help="工作目錄（預設暫存目錄）")
    parser.add_argument("--training-runtime", choices=["local", "docker"], default="local")
    parser.add_argument("--evaluation-runtime", choices=["local", "docker"], default="local")
    parser.add_argument("--image-digest")
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--policy-id", default="POLICY-EEGMMIDB-MI-CALIBRATED-1")
    parser.add_argument("--safety-margin", type=float, default=0.000001)
    parser.add_argument("--abs-tolerance", type=float)
    parser.add_argument("--rel-tolerance", type=float)
    parser.add_argument("--output-report", help="輸出 JSON 報告路徑")
    parser.add_argument("--write-policy", help="寫出固定 tolerance policy JSON 的路徑")
    args = parser.parse_args(argv)

    created_temp = False
    temp_root: Path | None = None
    try:
        if args.input_dir:
            input_dir = Path(args.input_dir)
        else:
            missing = [name for name in ("snapshot", "label_spec", "preprocessing_spec", "source_data_root") if not getattr(args, name)]
            if missing:
                raise EvaluationError("CALIBRATION_INPUT_INVALID", f"缺少參數：{', '.join('--' + item.replace('_', '-') for item in missing)}")
            if args.work_dir:
                work_dir = Path(args.work_dir)
                work_dir.mkdir(parents=True, exist_ok=True)
            else:
                temp_root = Path(tempfile.mkdtemp(prefix="mia-eval-calibration-"))
                work_dir = temp_root
                created_temp = True
            input_dir = work_dir / "calibration_input"
            _prepare_calibration_input(
                snapshot_path=Path(args.snapshot),
                label_spec_path=Path(args.label_spec),
                preprocessing_spec_path=Path(args.preprocessing_spec),
                source_data_root=Path(args.source_data_root),
                input_dir=input_dir,
                split=args.split,
                max_files=args.max_files,
            )
        if args.work_dir:
            work_dir = Path(args.work_dir)
        elif args.input_dir:
            work_dir = Path(tempfile.mkdtemp(prefix="mia-eval-calibration-"))
            temp_root = work_dir
            created_temp = True
        else:
            work_dir = input_dir.parent
        report = run_calibration(
            input_dir=input_dir,
            model_package_dir=Path(args.model_package),
            work_dir=work_dir,
            training_runtime=args.training_runtime,
            evaluation_runtime=args.evaluation_runtime,
            image_digest=args.image_digest,
            device=args.device,
            policy_id=args.policy_id,
            safety_margin=args.safety_margin,
            abs_tolerance=args.abs_tolerance,
            rel_tolerance=args.rel_tolerance,
            command_argv=[Path(sys.argv[0]).name, *(argv if argv is not None else sys.argv[1:])],
        )
        if args.output_report:
            report_path = Path(args.output_report)
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        if args.write_policy:
            policy_path = Path(args.write_policy)
            policy_path.parent.mkdir(parents=True, exist_ok=True)
            policy_path.write_text(json.dumps(report["policy"], ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except EvaluationError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        if created_temp and temp_root is not None and temp_root.exists():
            # Keep work_dir if explicitly passed; remove only our private temp.
            if not args.work_dir:
                shutil.rmtree(temp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
