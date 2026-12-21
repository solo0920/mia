#!/usr/bin/env python3
"""Manifest-driven HTTP/QIDO/audit/PHI verification for the local MIA Demo Orthanc."""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DATASETS = ROOT / "scripts" / "datasets"
for entry in (ROOT, SCRIPTS_DATASETS):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

from backend.governance import GovernanceError, GovernanceService, load_manifest  # noqa: E402
from backend.governance.t0 import (  # noqa: E402
    PACS_DEMO_BASELINE,
    PACS_DEMO_DATASET_ID,
    PACS_DEMO_INSTANCE_COUNT,
    PACS_DEMO_PATHS,
    PACS_DEMO_SERIES_COUNT,
    PACS_DEMO_SERIES_INSTANCE_UIDS,
    PACS_DEMO_SOP_INSTANCE_UIDS,
    PACS_DEMO_STUDY_COUNT,
    PACS_DEMO_STUDY_INSTANCE_UIDS,
    PACS_DEMO_VERSION,
)
from orthanc_support import dataset_identity, list_manifest_datasets  # noqa: E402

FAKE_PHI_FIXTURE = ROOT / "tests" / "fixtures" / "dicom-privacy" / "privacy_patient_tags.dcm"
REQUIRED_IMPORT_FIELDS = (
    "dataset_id",
    "version",
    "relative_path",
    "file_sha256",
    "sop_instance_uid",
    "orthanc_instance_id",
    "http_status",
    "timestamp",
)


class VerifyError(Exception):
    pass


def _basic_auth(username: str, password: str) -> str:
    token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {token}"


def _request(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    timeout: int = 15,
) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(url, method="GET", headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            header_map = {key.lower(): value for key, value in response.headers.items()}
            return int(response.status), header_map, response.read()
    except urllib.error.HTTPError as exc:
        header_map = {key.lower(): value for key, value in exc.headers.items()} if exc.headers else {}
        return int(exc.code), header_map, exc.read()
    except urllib.error.URLError as exc:
        raise VerifyError(f"無法連線至 Orthanc：{exc.reason}") from exc


def _json_response(url: str, *, headers: dict[str, str] | None = None) -> Any:
    status, _headers, body = _request(url, headers=headers)
    if status != 200:
        raise VerifyError(f"HTTP {status}：{urllib.parse.urlparse(url).path}")
    try:
        return json.loads(body.decode("utf-8")) if body.strip() else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VerifyError(f"回應不是有效 JSON：{urllib.parse.urlparse(url).path}") from exc


def _dicom_json_uid(entry: Any, tag: str) -> str:
    if not isinstance(entry, dict):
        return ""
    field = entry.get(tag)
    if not isinstance(field, dict):
        return ""
    values = field.get("Value")
    if not isinstance(values, list) or not values:
        return ""
    return str(values[0])


def _dicom_json_text(entry: Any, tag: str) -> str:
    return _dicom_json_uid(entry, tag)


def _qido(base_url: str, path: str, params: dict[str, str], auth: str) -> list[dict[str, Any]]:
    query = urllib.parse.urlencode(params)
    url = f"{base_url}{path}" + (f"?{query}" if query else "")
    payload = _json_response(
        url,
        headers={"Authorization": auth, "Accept": "application/dicom+json"},
    )
    if not isinstance(payload, list):
        raise VerifyError(f"QIDO 回應不是陣列：{path}")
    return payload


def check_http_security(base_url: str, auth: str) -> None:
    status, _headers, _body = _request(f"{base_url}/system")
    if status != 401:
        raise VerifyError(f"匿名 /system 應回傳 401，實際 {status}")
    status, _headers, _body = _request(
        f"{base_url}/dicom-web/studies",
        headers={"Accept": "application/dicom+json"},
    )
    if status != 401:
        raise VerifyError(f"匿名 DICOMweb 應回傳 401，實際 {status}")
    status, _headers, _body = _request(f"{base_url}/system", headers={"Authorization": auth})
    if status != 200:
        raise VerifyError(f"認證後 /system 應回傳 200，實際 {status}")


def check_qido(
    base_url: str,
    auth: str,
    *,
    dataset_id: str = PACS_DEMO_DATASET_ID,
    version: str = PACS_DEMO_VERSION,
    identity: dict[str, Any] | None = None,
) -> dict[str, int]:
    if identity is None:
        service = GovernanceService(ROOT)
        identity = dataset_identity(service, dataset_id, version)
    files = identity["files"]
    expected_studies = sorted(identity["study_uids"])
    expected_descriptions = {}
    if dataset_id == PACS_DEMO_DATASET_ID and version == PACS_DEMO_VERSION:
        expected_descriptions = {
            spec.study_instance_uid: spec.study_description for spec in PACS_DEMO_BASELINE
        }
        patient_id_expected = "ANONYMOUS"
    else:
        patient_id_expected = "ANONYMOUS"

    series_expected_by_study: dict[str, set[str]] = {}
    sops_expected_by_study: dict[str, set[str]] = {}
    for item in files:
        series_expected_by_study.setdefault(item["study_instance_uid"], set()).add(
            item["series_instance_uid"]
        )
        sops_expected_by_study.setdefault(item["study_instance_uid"], set()).add(
            item["sop_instance_uid"]
        )

    studies_found: list[str] = []
    series_found: list[str] = []
    sops_found: list[str] = []
    for study_uid in expected_studies:
        entries = _qido(
            base_url,
            "/dicom-web/studies",
            {"StudyInstanceUID": study_uid, "includefield": "00081030"},
            auth,
        )
        matches = [entry for entry in entries if _dicom_json_uid(entry, "0020000D") == study_uid]
        if len(matches) != 1:
            raise VerifyError(
                f"QIDO Study 缺失或不唯一：{study_uid}（找到 {len(matches)} 筆）"
            )
        entry = matches[0]
        patient_id = _dicom_json_text(entry, "00100020")
        if patient_id != patient_id_expected:
            raise VerifyError("QIDO Study 的 PatientID 不是 ANONYMOUS")
        if study_uid in expected_descriptions:
            if _dicom_json_text(entry, "00081030") != expected_descriptions[study_uid]:
                raise VerifyError("QIDO Study 的 StudyDescription 與 baseline 不符")
        studies_found.append(study_uid)

        series_entries = _qido(
            base_url,
            "/dicom-web/series",
            {"StudyInstanceUID": study_uid},
            auth,
        )
        actual_series = {
            _dicom_json_uid(item, "0020000E")
            for item in series_entries
            if _dicom_json_uid(item, "0020000D") in ("", study_uid)
        }
        expected_series = series_expected_by_study.get(study_uid, set())
        missing_series = sorted(expected_series - actual_series)
        unexpected_series = sorted(actual_series - expected_series)
        if missing_series or unexpected_series:
            raise VerifyError(
                "QIDO Series 不完整或含非預期 Series："
                f"缺少 {len(missing_series)} 筆、非預期 {len(unexpected_series)} 筆"
            )
        series_found.extend(sorted(actual_series))

        instance_entries = _qido(
            base_url,
            "/dicom-web/instances",
            {"StudyInstanceUID": study_uid},
            auth,
        )
        actual_sops = {
            _dicom_json_uid(item, "00080018")
            for item in instance_entries
            if _dicom_json_uid(item, "0020000D") in ("", study_uid)
        }
        expected_sops = sops_expected_by_study.get(study_uid, set())
        missing_sops = sorted(expected_sops - actual_sops)
        unexpected_sops = sorted(actual_sops - expected_sops)
        if missing_sops or unexpected_sops:
            raise VerifyError(
                "QIDO Instances 不完整或含非預期 Instance："
                f"缺少 {len(missing_sops)} 筆、非預期 {len(unexpected_sops)} 筆"
            )
        sops_found.extend(sorted(actual_sops))

    return {
        "dataset_id": dataset_id,
        "version": version,
        "studies": len(studies_found),
        "series": len(series_found),
        "instances": len(sops_found),
    }


def check_audit(
    data_root: Path,
    *,
    dataset_id: str = PACS_DEMO_DATASET_ID,
    version: str = PACS_DEMO_VERSION,
    expected_sops: set[str] | None = None,
    expected_paths: set[str] | None = None,
    require_provenance: bool = False,
) -> dict[str, int]:
    if expected_sops is None:
        expected_sops = set(PACS_DEMO_SOP_INSTANCE_UIDS)
    if expected_paths is None:
        expected_paths = set(PACS_DEMO_PATHS)
    entries: list[dict[str, Any]] = []
    for audit_file in sorted((data_root / "audit").glob("audit-*.jsonl")):
        for line in audit_file.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue
            if (
                isinstance(item, dict)
                and item.get("dataset_id") == dataset_id
                and item.get("version") == version
            ):
                entries.append(item)
    if not entries:
        raise VerifyError(f"audit 找不到 {dataset_id}@{version} 的治理或匯入紀錄")
    privacy_events = [
        entry
        for entry in entries
        if str(entry.get("event", "")).startswith("privacy_")
    ]
    if not privacy_events:
        raise VerifyError("audit 缺少治理／隱私審查事件")
    completed = [entry for entry in entries if entry.get("event") == "orthanc_import_completed"]
    if not completed:
        raise VerifyError("audit 缺少 orthanc_import_completed")
    for entry in completed:
        for field in REQUIRED_IMPORT_FIELDS:
            value = entry.get(field)
            if value is None or (isinstance(value, str) and value.strip() == ""):
                raise VerifyError(f"orthanc_import_completed 缺少欄位：{field}")
        if require_provenance:
            provenance = entry.get("provenance")
            if not isinstance(provenance, dict):
                raise VerifyError("orthanc_import_completed 缺少 provenance")
            for field in (
                "source_dataset_id",
                "source_version",
                "source_path",
                "source_sha256",
                "converter_name",
                "converter_version",
                "output_role",
                "output_sop_instance_uid",
            ):
                value = provenance.get(field)
                if value is None or (isinstance(value, str) and value.strip() == ""):
                    raise VerifyError(f"orthanc_import_completed provenance 缺少欄位：{field}")
    completed_sops = {str(entry.get("sop_instance_uid")) for entry in completed}
    missing = sorted(expected_sops - completed_sops)
    if missing:
        raise VerifyError(f"audit 的 orthanc_import_completed 未涵蓋全部預期 UID，缺 {len(missing)} 筆")
    for entry in completed:
        relative = str(entry.get("relative_path", ""))
        if relative not in expected_paths:
            raise VerifyError(f"orthanc_import_completed 的 relative_path 不在 manifest：{relative}")
    return {
        "privacy_events": len(privacy_events),
        "orthanc_import_completed": len(completed),
    }


def check_fake_phi_rejection() -> None:
    if not FAKE_PHI_FIXTURE.is_file():
        raise VerifyError("找不到 tests/fixtures/dicom-privacy/privacy_patient_tags.dcm")
    completed = subprocess.run(
        [sys.executable, "-m", "backend.governance", "privacy-check", str(FAKE_PHI_FIXTURE)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode == 0:
        raise VerifyError("假 PHI fixture 的 privacy-check 應以非 0 結束")
    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError as exc:
        raise VerifyError("privacy-check 輸出不是有效 JSON") from exc
    if payload.get("status") != "fail":
        raise VerifyError(f"假 PHI fixture 的 privacy-check 應為 fail，實際 {payload.get('status')}")
    codes = [finding.get("code") for finding in payload.get("findings", []) if isinstance(finding, dict)]
    if "PATIENT_IDENTIFYING_TAGS" not in codes:
        raise VerifyError("假 PHI fixture 缺少 PATIENT_IDENTIFYING_TAGS")


def baseline_payload() -> dict[str, Any]:
    studies: list[dict[str, Any]] = []
    for study_uid in PACS_DEMO_STUDY_INSTANCE_UIDS:
        study_specs = [spec for spec in PACS_DEMO_BASELINE if spec.study_instance_uid == study_uid]
        if not study_specs:
            continue
        first = study_specs[0]
        series_payload: list[dict[str, Any]] = []
        series_uids = sorted({spec.series_instance_uid for spec in study_specs})
        for series_uid in series_uids:
            series_specs = [spec for spec in study_specs if spec.series_instance_uid == series_uid]
            series_payload.append(
                {
                    "series_instance_uid": series_uid,
                    "series_description": series_specs[0].series_description,
                    "sop_instance_uids": [spec.sop_instance_uid for spec in series_specs],
                }
            )
        studies.append(
            {
                "study_instance_uid": study_uid,
                "study_description": first.study_description,
                "study_date": first.study_date,
                "modality": first.modality,
                "series": series_payload,
            }
        )
    return {
        "dataset_id": PACS_DEMO_DATASET_ID,
        "version": PACS_DEMO_VERSION,
        "study_instance_uids": list(PACS_DEMO_STUDY_INSTANCE_UIDS),
        "series_instance_uids": list(PACS_DEMO_SERIES_INSTANCE_UIDS),
        "sop_instance_uids": list(PACS_DEMO_SOP_INSTANCE_UIDS),
        "studies": studies,
    }


def _verify_one_dataset(
    service: GovernanceService,
    base_url: str,
    auth: str,
    data_root: Path,
    dataset_id: str,
    version: str,
) -> dict[str, Any]:
    loaded = load_manifest(service.workspace_root, dataset_id, version)
    manifest = loaded.manifest
    identity = dataset_identity(service, dataset_id, version)
    qido = check_qido(base_url, auth, dataset_id=dataset_id, version=version, identity=identity)
    expected_sops = {item["sop_instance_uid"] for item in identity["files"]}
    expected_paths = {item["path"] for item in identity["files"]}
    require_provenance = isinstance(manifest.get("derivation"), dict)
    audit = check_audit(
        data_root,
        dataset_id=dataset_id,
        version=version,
        expected_sops=expected_sops,
        expected_paths=expected_paths,
        require_provenance=require_provenance,
    )
    return {
        "dataset_id": dataset_id,
        "version": version,
        "qido": qido,
        "audit": audit,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify local Demo Orthanc HTTP/QIDO/audit state")
    parser.add_argument("--baseline-out", default=None, help="optional path to write live-test baseline JSON")
    parser.add_argument("--dataset-id", default=PACS_DEMO_DATASET_ID)
    parser.add_argument("--version", default=None)
    parser.add_argument("--all-datasets", action="store_true", help="驗證所有已 materialize 且核准的 manifest 資料集")
    parser.add_argument("--cleanup", action="store_true", help="只清除指定資料集 manifest 所列 instances")
    parser.add_argument("--workspace-root", default=str(ROOT))
    parser.add_argument("--data-root", default=None)
    args = parser.parse_args(argv)
    try:
        password = os.environ.get("ORTHANC_PASSWORD", "")
        if not password:
            raise VerifyError("缺少 ORTHANC_PASSWORD（請先設定 .env）")
        username = os.environ.get("ORTHANC_USERNAME", "orthanc")
        http_port = os.environ.get("ORTHANC_HTTP_PORT", "8042")
        base_url = os.environ.get("MIA_DEMO_ORTHANC_URL", f"http://127.0.0.1:{http_port}").rstrip("/")
        if not base_url:
            raise VerifyError("缺少 Orthanc URL")
        data_root = Path(
            args.data_root
            or os.environ.get("MIA_DATA_ROOT")
            or (ROOT / "var" / "mia-data")
        ).resolve()
        workspace_root = Path(args.workspace_root).resolve()
        auth = _basic_auth(username, password)
        service = GovernanceService(workspace_root, data_root)

        if args.cleanup:
            from seed_orthanc import cleanup_orthanc

            version = args.version or (
                PACS_DEMO_VERSION if args.dataset_id == PACS_DEMO_DATASET_ID else "1.0.0"
            )
            result = cleanup_orthanc(
                service,
                args.dataset_id,
                version,
                orthanc_url=base_url,
                username=username,
                password=password,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
            return 0

        check_http_security(base_url, auth)
        check_fake_phi_rejection()

        if args.all_datasets:
            targets: list[tuple[str, str]] = []
            for dataset_id, version in list_manifest_datasets(workspace_root):
                if not (data_root / "lockfiles" / dataset_id / f"{version}.json").is_file():
                    continue
                try:
                    manifest = load_manifest(workspace_root, dataset_id, version).manifest
                except GovernanceError:
                    continue
                if manifest.get("modality") in {"dicom", "mixed"} or isinstance(
                    manifest.get("derivation"), dict
                ):
                    targets.append((dataset_id, version))
            if not targets:
                raise VerifyError("找不到任何已 materialize 的 DICOM 資料集可供驗證")
        else:
            version = args.version or (
                PACS_DEMO_VERSION if args.dataset_id == PACS_DEMO_DATASET_ID else "1.0.0"
            )
            targets = [(args.dataset_id, version)]

        results = [
            _verify_one_dataset(service, base_url, auth, data_root, dataset_id, version)
            for dataset_id, version in targets
        ]
        if args.baseline_out:
            baseline_path = Path(args.baseline_out)
            baseline_path.parent.mkdir(parents=True, exist_ok=True)
            baseline_path.write_text(
                json.dumps(baseline_payload(), ensure_ascii=False, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
            )
        if len(results) == 1 and not args.all_datasets:
            first = results[0]
            print(
                json.dumps(
                    {
                        "ok": True,
                        "dataset_id": first["dataset_id"],
                        "version": first["version"],
                        "qido": first["qido"],
                        "audit": first["audit"],
                        "fake_phi_rejected": True,
                    },
                    ensure_ascii=False,
                    indent=2,
                    sort_keys=True,
                )
            )
        else:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "datasets": results,
                        "fake_phi_rejected": True,
                    },
                    ensure_ascii=False,
                    indent=2,
                    sort_keys=True,
                )
            )
        return 0
    except (VerifyError, GovernanceError) as exc:
        message = exc.message if isinstance(exc, GovernanceError) else str(exc)
        print(f"VERIFY_FAILED: {message}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
