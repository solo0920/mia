"""CLI for dataset governance: verify / materialize / read / catalog."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

from .errors import GovernanceError
from .privacy import inspect_dicom
from .remote_transfer import http_upload
from .service import ACTIONS, GovernanceService


def _default_workspace_root() -> Path:
    configured = os.environ.get("MIA_GOVERNANCE_ROOT", "").strip()
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parents[2]


def _print(payload: Any) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m backend.governance", description="MIA dataset governance")
    parser.add_argument("--workspace-root", default=None, help="專案根目錄（含 datasets/ 與 openspec/）")
    parser.add_argument("--data-root", default=None, help="runtime 資料根目錄（預設 MIA_DATA_ROOT 或 <root>/var/mia-data）")
    sub = parser.add_subparsers(dest="command", required=True)

    verify = sub.add_parser("verify", help="執行 verify_and_gate")
    verify.add_argument("dataset_id")
    verify.add_argument("--version", required=True)
    verify.add_argument("--action", required=True, choices=ACTIONS)
    verify.add_argument("--commercial", action="store_true")
    verify.add_argument("--ci", action="store_true")
    verify.add_argument("--destination", default=None)

    materialize = sub.add_parser("materialize", help="T0 垂直切片：gate -> quarantine -> checksum -> raw")
    materialize.add_argument("dataset_id")
    materialize.add_argument("--version", required=True)
    materialize.add_argument("--commercial", action="store_true")
    materialize.add_argument("--ci", action="store_true")

    read = sub.add_parser("read", help="重驗 gate 與 checksum 後回傳可讀檔案")
    read.add_argument("dataset_id")
    read.add_argument("--version", required=True)
    read.add_argument("--action", default="training", choices=ACTIONS)
    read.add_argument("--commercial", action="store_true")
    read.add_argument("--ci", action="store_true")

    sub.add_parser("catalog", help="列出資料集治理狀態")

    privacy = sub.add_parser("privacy-check", help="執行 DICOM Privacy Inspection（不寫入正式目錄）")
    privacy.add_argument("file")

    record_review = sub.add_parser("record-privacy-review", help="記錄 manual_review 的人工審查")
    record_review.add_argument("dataset_id")
    record_review.add_argument("--version", required=True)
    record_review.add_argument("--path", required=True, help="manifest 內的相對路徑")
    record_review.add_argument("--note", required=True)

    import_dicom = sub.add_parser("verify-dicom-import", help="匯入前 gate＋Privacy Inspection")
    import_dicom.add_argument("dataset_id")
    import_dicom.add_argument("--version", required=True)
    import_dicom.add_argument("--path", required=True, help="manifest 內的相對路徑")
    import_dicom.add_argument("--action", default="demo", choices=ACTIONS)

    transfer = sub.add_parser("transfer", help="remote_transfer：gate→hash 重驗→暫存清理→上傳 x570")
    transfer.add_argument("dataset_id")
    transfer.add_argument("--version", required=True)
    transfer.add_argument("--destination", required=True)
    transfer.add_argument("--endpoint", default=os.environ.get("MIA_REMOTE_TRANSFER_ENDPOINT", ""))
    transfer.add_argument("--token", default=os.environ.get("MIA_BACKEND_API_TOKEN", ""))
    transfer.add_argument("--request-id", default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    workspace_root = Path(args.workspace_root).resolve() if args.workspace_root else _default_workspace_root()
    service = GovernanceService(workspace_root, args.data_root)
    try:
        if args.command == "verify":
            context = {
                "commercial": bool(args.commercial),
                "ci": bool(args.ci),
                **({"destination": args.destination} if args.destination else {}),
            }
            decision = service.verify_and_gate(args.dataset_id, args.version, args.action, context=context)
            _print(decision.to_dict())
            return 0 if decision.allowed else 1
        if args.command == "materialize":
            _print(service.materialize(args.dataset_id, args.version, context={"commercial": bool(args.commercial), "ci": bool(args.ci)}))
            return 0
        if args.command == "read":
            _print(
                service.read_for_use(
                    args.dataset_id,
                    args.version,
                    action=args.action,
                    context={"commercial": bool(args.commercial), "ci": bool(args.ci)},
                )
            )
            return 0
        if args.command == "catalog":
            _print({"datasets": service.catalog()})
            return 0
        if args.command == "privacy-check":
            result = inspect_dicom(args.file)
            _print(result.to_dict())
            return 0 if result.status != "fail" else 1
        if args.command == "record-privacy-review":
            _print(
                service.record_privacy_review(
                    args.dataset_id,
                    args.version,
                    args.path,
                    review_note=args.note,
                )
            )
            return 0
        if args.command == "verify-dicom-import":
            _print(
                service.verify_dicom_import(
                    args.dataset_id,
                    args.version,
                    args.path,
                    action=args.action,
                )
            )
            return 0
        if args.command == "transfer":
            endpoint = args.endpoint.strip()
            if not endpoint:
                raise GovernanceError("REMOTE_TRANSFER_NOT_CONFIGURED", "需要設定 --endpoint 或 MIA_REMOTE_TRANSFER_ENDPOINT")
            token = args.token

            def upload_fn(**kwargs: Any) -> dict[str, Any]:
                return http_upload(endpoint=endpoint, token=token, **kwargs)

            _print(
                service.remote_transfer(
                    args.dataset_id,
                    args.version,
                    args.destination,
                    request_id=args.request_id,
                    upload_fn=upload_fn,
                )
            )
            return 0
    except GovernanceError as exc:
        _print(exc.to_dict())
        return 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
