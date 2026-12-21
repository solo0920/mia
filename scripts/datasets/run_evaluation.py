#!/usr/bin/env python3
"""MIA Evaluation Center CLI.

Examples:
  scripts/datasets/run_evaluation.py templates approve --template-id TPL-0001 ...
  scripts/datasets/run_evaluation.py manifest create --request-file request.json
  scripts/datasets/run_evaluation.py run --manifest-id EM-0001 --policy-file policy.json
  scripts/datasets/run_evaluation.py show --id EVAL-0001
  scripts/datasets/run_evaluation.py usage history --test-split-hash <hash>
  scripts/datasets/run_evaluation.py candidate create --evaluation-id EVAL-0001 ...
  scripts/datasets/run_evaluation.py audit verify
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.ai_platform.evaluation.errors import EvaluationError
from backend.ai_platform.evaluation.service import EvaluationService


def _read_json(path: str) -> Any:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _print(payload: Any) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True))


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="MIA Evaluation Center CLI")
    parser.add_argument("--store", help="control-plane SQLite 路徑（預設 MIA data root 下 ai-platform/control-plane.sqlite3）")
    parser.add_argument("--data-root", help="MIA data root")
    parser.add_argument("--root", default=str(ROOT), help="專案根目錄（模板 source hash 重算）")
    subparsers = parser.add_subparsers(dest="command", required=True)

    templates = subparsers.add_parser("templates", help="Model Template Approval registry")
    templates_sub = templates.add_subparsers(dest="action", required=True)
    approve = templates_sub.add_parser("approve")
    approve.add_argument("--template-id", required=True)
    approve.add_argument("--template-version")
    approve.add_argument("--approved-by", required=True)
    approve.add_argument("--approval-record-id", required=True)
    approve.add_argument("--expected-sha256")
    approve.add_argument("--timestamp")
    list_cmd = templates_sub.add_parser("list")
    list_cmd.add_argument("--include-revoked", action="store_true", default=False)
    get_cmd = templates_sub.add_parser("get")
    get_cmd.add_argument("--template-id", required=True)
    get_cmd.add_argument("--template-version")
    revoke = templates_sub.add_parser("revoke")
    revoke.add_argument("--approval-record-id", required=True)
    revoke.add_argument("--reason", required=True)
    revoke.add_argument("--timestamp")

    manifest = subparsers.add_parser("manifest", help="EvaluationManifest 操作")
    manifest_sub = manifest.add_subparsers(dest="action", required=True)
    create = manifest_sub.add_parser("create")
    create.add_argument("--request-file", required=True)
    get_manifest = manifest_sub.add_parser("get")
    get_manifest.add_argument("--manifest-id", required=True)

    run = subparsers.add_parser("run", help="執行受限容器評鑑並建立 report/usage")
    run.add_argument("--manifest-id", required=True)
    run.add_argument("--policy-file", required=True)
    run.add_argument("--source-data-root")
    run.add_argument("--model-package-dir")
    run.add_argument("--test-snapshot-dir")
    run.add_argument("--training-manifest-file")
    run.add_argument("--training-self-report-file")
    run.add_argument("--baseline-reference-file")
    run.add_argument("--operator", default="evaluation-cli")
    run.add_argument("--evaluation-id")
    run.add_argument("--timestamp")
    run.add_argument("--device")

    show = subparsers.add_parser("show", help="查詢 manifest/report/usage/candidate")
    show.add_argument("--id", required=True)

    report = subparsers.add_parser("report", help="查詢 EvaluationReport")
    report_sub = report.add_subparsers(dest="action", required=True)
    report_get = report_sub.add_parser("get")
    report_get.add_argument("--evaluation-id", required=True)
    report_sub.add_parser("list")

    usage = subparsers.add_parser("usage", help="TestEvaluationUsage 歷史查詢")
    usage_sub = usage.add_subparsers(dest="action", required=True)
    usage_history = usage_sub.add_parser("history")
    usage_history.add_argument("--test-split-hash")
    usage_history.add_argument("--evaluation-id")

    candidate = subparsers.add_parser("candidate", help="candidate ModelVersion 操作")
    candidate_sub = candidate.add_subparsers(dest="action", required=True)
    candidate_create = candidate_sub.add_parser("create")
    candidate_create.add_argument("--evaluation-id", required=True)
    candidate_create.add_argument("--source-run-id", required=True)
    candidate_create.add_argument("--artifact-id", required=True)
    candidate_create.add_argument("--artifact-record-file")
    candidate_create.add_argument("--model-id", default="MODEL-0001")
    candidate_create.add_argument("--version", default="v1")
    candidate_create.add_argument("--timestamp")
    candidate_get = candidate_sub.add_parser("get")
    candidate_get.add_argument("--model-version-id", required=True)

    audit = subparsers.add_parser("audit", help="audit chain 查詢")
    audit_sub = audit.add_subparsers(dest="action", required=True)
    audit_sub.add_parser("verify")
    audit_sub.add_parser("list")
    return parser


def _service(args: argparse.Namespace) -> EvaluationService:
    if args.store:
        return EvaluationService(store_path=args.store, root=args.root)
    if args.data_root:
        return EvaluationService(data_root=args.data_root, root=args.root)
    return EvaluationService(root=args.root)


def main(argv: list[str] | None = None, *, service: EvaluationService | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    owns_service = service is None
    svc = service or _service(args)
    try:
        if args.command == "templates":
            if args.action == "approve":
                record = svc.approve_template(
                    template_id=args.template_id,
                    template_version=args.template_version,
                    approved_by=args.approved_by,
                    approval_record_id=args.approval_record_id,
                    expected_sha256=args.expected_sha256,
                    timestamp=args.timestamp,
                    actor="evaluation-cli",
                )
                _print({"ok": True, "template": record})
            elif args.action == "list":
                _print({"ok": True, "templates": svc.list_templates(include_revoked=args.include_revoked)})
            elif args.action == "get":
                _print({"ok": True, "template": svc.get_template(args.template_id, args.template_version)})
            elif args.action == "revoke":
                record = svc.revoke_template(
                    approval_record_id=args.approval_record_id,
                    reason=args.reason,
                    timestamp=args.timestamp,
                    actor="evaluation-cli",
                )
                _print({"ok": True, "template": record})
        elif args.command == "manifest":
            if args.action == "create":
                payload = _read_json(args.request_file)
                if not isinstance(payload, dict):
                    raise EvaluationError("EVALUATION_INPUT_INVALID", "request file 必須為 JSON 物件")
                manifest = svc.create_manifest(**payload)
                _print({"ok": True, "evaluation_manifest_id": manifest["evaluation_manifest_id"], "manifest": manifest})
            elif args.action == "get":
                _print({"ok": True, "manifest": svc.get_manifest(args.manifest_id)})
        elif args.command == "run":
            result = svc.run_manifest(
                args.manifest_id,
                tolerance_policy=args.policy_file,
                source_data_root=args.source_data_root,
                model_package_dir=args.model_package_dir,
                test_snapshot_dir=args.test_snapshot_dir,
                training_manifest=_read_json(args.training_manifest_file) if args.training_manifest_file else None,
                training_self_report=_read_json(args.training_self_report_file) if args.training_self_report_file else None,
                baseline_reference=_read_json(args.baseline_reference_file) if args.baseline_reference_file else None,
                operator=args.operator,
                evaluation_id=args.evaluation_id,
                timestamp=args.timestamp,
                device=args.device,
                actor="evaluation-cli",
            )
            _print({"ok": True, **result})
        elif args.command == "show":
            _print({"ok": True, **svc.get_evaluation(args.id)})
        elif args.command == "report":
            if args.action == "get":
                _print({"ok": True, "report": svc.get_report(args.evaluation_id)})
            elif args.action == "list":
                _print({"ok": True, "reports": svc.store.list_reports()})
        elif args.command == "usage":
            _print({"ok": True, **svc.usage_history(test_split_hash=args.test_split_hash, evaluation_id=args.evaluation_id)})
        elif args.command == "candidate":
            if args.action == "create":
                record = svc.create_candidate(
                    args.evaluation_id,
                    source_run_id=args.source_run_id,
                    artifact_id=args.artifact_id,
                    artifact_record=_read_json(args.artifact_record_file) if args.artifact_record_file else None,
                    model_id=args.model_id,
                    version=args.version,
                    timestamp=args.timestamp,
                    actor="evaluation-cli",
                )
                _print({"ok": True, "model_version": record, "model_version_id": record["model_version_id"]})
            elif args.action == "get":
                _print({"ok": True, "model_version": svc.candidates.get_candidate(args.model_version_id)})
        elif args.command == "audit":
            if args.action == "verify":
                _print(svc.verify_audit())
            elif args.action == "list":
                _print({"ok": True, "entries": svc.store.list_audit_entries()})
        return 0
    except EvaluationError as exc:
        print(json.dumps(exc.to_dict(), ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        if owns_service:
            svc.close()


if __name__ == "__main__":
    raise SystemExit(main())
