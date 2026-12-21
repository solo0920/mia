"""Dataset governance service: gate decisions, catalog and T0 vertical slice."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

from .audit import AuditLogger
from .checksum import sha256_file
from .downloader import download_url
from .errors import GovernanceError
from .licenses import evaluate_licenses, get_license_rule
from .manifest import (
    is_safe_relative_path,
    load_approval,
    load_manifest,
    manifest_path,
    approval_path,
)
from .privacy import OcrEngine, PRIVACY_NOTICE, inspect_dicom
from .storage import StorageLayout
from .t0 import generate_t0_dataset

ACTIONS = ("download", "training", "demo", "redistribution", "remote_transfer")

_REASON_TEXT = {
    "INVALID_ACTION": "無效的 action",
    "MANIFEST_MISSING": "找不到 manifest",
    "APPROVAL_MISSING": "找不到 approval（尚未人工核准）",
    "INVALID_MANIFEST": "manifest 格式無效",
    "INVALID_APPROVAL": "approval 格式無效",
    "MANIFEST_HASH_MISMATCH": "manifest 在核准後已被修改（manifest_sha256 不符）",
    "LICENSE_SNAPSHOT_MISSING": "找不到 license snapshot",
    "LICENSE_SNAPSHOT_MISMATCH": "license snapshot hash 與 manifest／approval 不符",
    "LICENSE_NOT_VERIFIED": "授權尚未完成人工查核（license_verified=false）",
    "REMOTE_DESTINATION_NOT_ALLOWED": "遠端傳輸目的地不在核准 allowlist",
    "REMOTE_DESTINATION_REQUIRED": "遠端傳輸需要指定目的地",
    "DUA_RESTRICTED_NO_REMOTE_TRANSFER": "DUA 限制資料不可遠端傳輸",
    "PRIVACY_INSPECTION_FAILED": "DICOM Privacy Inspection 結果為 fail",
    "PRIVACY_MANUAL_REVIEW_REQUIRED": "DICOM Privacy Inspection 結果為 manual_review，需要人工審查紀錄",
    "DERIVATION_SOURCE_GATE_DENIED": "衍生資料集來源資料集未通過治理閘門",
    "DERIVATION_SOURCE_NOT_MATERIALIZED": "衍生資料集來源資料尚未 materialize 或缺少 lockfile",
    "PROVENANCE_MISMATCH": "衍生 provenance 與來源／輸出不一致",
    "OUTPUT_HASH_MISMATCH": "衍生輸出檔案 hash 或 UID 與 manifest 不一致",
    "DERIVED_OUTPUT_INVALID": "衍生輸出檔案缺少必要 DICOM 欄位或無法解析",
}


def _reason_text(code: str, detail: str | None = None) -> str:
    if detail:
        return f"{code}: {detail}"
    if code in _REASON_TEXT:
        return f"{code}: {_REASON_TEXT[code]}"
    if code.startswith("NOT_APPROVED:"):
        return f"{code}: 未核准此用途"
    if code.startswith("LICENSE_CONFLICT:") or code.startswith("UNKNOWN_LICENSE:"):
        return f"{code}: 授權不明或與核准衝突"
    if code.startswith("COMMERCIAL_USE_NOT_ALLOWED:"):
        return f"{code}: 此授權不允許商業使用"
    if code.startswith("REDISTRIBUTION_"):
        return f"{code}: 此授權不允許或需審查再散布"
    if code.startswith("REMOTE_TRANSFER_NOT_ALLOWED:"):
        return f"{code}: 此授權不允許遠端傳輸"
    if code.startswith("TIER_NOT_ALLOWED_"):
        return f"{code}: 此分級不允許此用途"
    return code


@dataclass
class GateDecision:
    dataset_id: str
    version: str
    action: str
    allowed: bool
    reason_codes: list[str] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)
    obligations: list[str] = field(default_factory=list)
    manifest_sha256: str | None = None
    approval_sha256: str | None = None
    license_id: str | None = None
    tier: str | None = None
    context: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "dataset_id": self.dataset_id,
            "version": self.version,
            "action": self.action,
            "allowed": self.allowed,
            "reason_codes": self.reason_codes,
            "reasons": self.reasons,
            "obligations": self.obligations,
            "manifest_sha256": self.manifest_sha256,
            "approval_sha256": self.approval_sha256,
            "license_id": self.license_id,
            "tier": self.tier,
            "context": self.context,
        }


class GovernanceService:
    def __init__(
        self,
        workspace_root: Path | str,
        data_root: Path | str | None = None,
        *,
        downloader: Callable[..., dict[str, Any]] | None = None,
    ) -> None:
        self.downloader = downloader or download_url
        self.workspace_root = Path(workspace_root).resolve()
        env_data = os.environ.get("MIA_DATA_ROOT", "").strip()
        if data_root is not None:
            resolved_data = Path(data_root)
        elif env_data:
            resolved_data = Path(env_data)
        else:
            resolved_data = self.workspace_root / "var" / "mia-data"
        self.data_root = resolved_data.resolve()
        self.storage = StorageLayout(self.data_root)
        self.audit = AuditLogger(self.storage.audit_dir())
        raw_allow = os.environ.get("MIA_REMOTE_TRANSFER_ALLOWLIST", "")
        self.remote_transfer_allowlist = {item.strip() for item in raw_allow.split(",") if item.strip()}

    def _snapshot_status(self, manifest: dict[str, Any], approval: dict[str, Any]) -> tuple[bool, str | None]:
        license_info = manifest.get("license", {})
        snapshot_rel = license_info.get("snapshot_path")
        if not is_safe_relative_path(snapshot_rel):
            return False, "LICENSE_SNAPSHOT_MISSING"
        snapshot_path = self.storage.safe_under(self.workspace_root, snapshot_rel)
        if not snapshot_path.is_file() or snapshot_path.is_symlink():
            return False, "LICENSE_SNAPSHOT_MISSING"
        actual = sha256_file(snapshot_path)
        if actual != license_info.get("snapshot_sha256"):
            return False, "LICENSE_SNAPSHOT_MISMATCH"
        if actual != approval.get("license_snapshot_sha256"):
            return False, "LICENSE_SNAPSHOT_MISMATCH"
        return True, None

    def _check_derivation_source(
        self,
        manifest: dict[str, Any],
        dataset_id: str,
        version: str,
        add: Callable[[str, str | None], None],
        stack: tuple[tuple[str, str], ...] = (),
    ) -> None:
        derivation = manifest.get("derivation")
        if not isinstance(derivation, dict):
            return
        source = derivation.get("source")
        if not isinstance(source, dict):
            add("PROVENANCE_MISMATCH", "derivation.source 缺少")
            return
        src_id = source.get("dataset_id")
        src_ver = source.get("version")
        src_path = source.get("path", source.get("relative_path"))
        src_sha = source.get("sha256")
        if not (isinstance(src_id, str) and isinstance(src_ver, str) and isinstance(src_path, str) and isinstance(src_sha, str)):
            add("PROVENANCE_MISMATCH", "derivation.source 欄位不完整")
            return
        current = f"{dataset_id}@{version}"
        if (src_id, src_ver) == (dataset_id, version) or (src_id, src_ver) in stack:
            add("PROVENANCE_MISMATCH", "derivation source 形成循環")
            return
        source_decision = self.verify_and_gate(
            src_id,
            src_ver,
            "download",
            audit=False,
            _derivation_stack=stack + ((dataset_id, version),),
        )
        if not source_decision.allowed:
            add(
                "DERIVATION_SOURCE_GATE_DENIED",
                f"{src_id}@{src_ver}：" + "、".join(source_decision.reason_codes),
            )
        raw = self.storage.raw_dir(src_id, src_ver)
        lockfile = self.storage.lockfile_path(src_id, src_ver)
        if not raw.is_dir() or not lockfile.is_file():
            add("DERIVATION_SOURCE_NOT_MATERIALIZED", f"{src_id}@{src_ver}")
            return
        try:
            lock = self.storage.read_json(lockfile)
        except Exception:
            add("PROVENANCE_MISMATCH", "來源 lockfile 無法讀取")
            return
        if not isinstance(lock, dict):
            add("PROVENANCE_MISMATCH", "來源 lockfile 格式無效")
            return
        if lock.get("dataset_id") != src_id or lock.get("version") != src_ver:
            add("PROVENANCE_MISMATCH", "來源 lockfile dataset／version 不符")
            return
        try:
            source_manifest = load_manifest(self.workspace_root, src_id, src_ver).manifest
        except GovernanceError:
            source_manifest = None
        if source_manifest is not None:
            source_entries = {
                entry.get("path"): entry
                for entry in source_manifest.get("entries", [])
                if isinstance(entry, dict)
            }
            source_entry = source_entries.get(src_path)
            if source_entry is None:
                add("PROVENANCE_MISMATCH", "來源 manifest 找不到指定來源路徑")
                return
            declared = source_entry.get("source_sha256")
            if declared is not None and declared != src_sha:
                add("PROVENANCE_MISMATCH", "來源 manifest source_sha256 與 derivation.source.sha256 不符")
                return
        locked_files = {
            item.get("path"): item
            for item in lock.get("files", [])
            if isinstance(item, dict) and isinstance(item.get("path"), str)
        }
        locked = locked_files.get(src_path)
        if locked is None:
            add("PROVENANCE_MISMATCH", "來源 lockfile 缺少指定來源檔案")
            return
        if locked.get("actual_sha256") != src_sha:
            add("PROVENANCE_MISMATCH", "來源 lockfile actual_sha256 與 derivation.source.sha256 不符")
            return
        try:
            source_file = self.storage.safe_under(raw, src_path)
        except GovernanceError:
            add("PROVENANCE_MISMATCH", "來源路徑無效")
            return
        if not source_file.is_file() or source_file.is_symlink():
            add("DERIVATION_SOURCE_NOT_MATERIALIZED", "來源 raw 檔案不存在")
            return
        actual_sha = sha256_file(source_file)
        if actual_sha != src_sha:
            add("PROVENANCE_MISMATCH", "來源 raw 檔案 SHA-256 與 manifest provenance 不符")
            return

    def verify_and_gate(
        self,
        dataset_id: str,
        version: str,
        action: str,
        *,
        context: dict[str, Any] | None = None,
        audit: bool = True,
        _derivation_stack: tuple[tuple[str, str], ...] = (),
    ) -> GateDecision:
        ctx = dict(context or {})
        reason_codes: list[str] = []
        reasons: list[str] = []
        obligations: list[str] = []
        manifest_sha = None
        approval_sha = None
        license_id = None
        tier = None

        def add(code: str, detail: str | None = None) -> None:
            if code not in reason_codes:
                reason_codes.append(code)
                reasons.append(_reason_text(code, detail))

        if action not in ACTIONS:
            add("INVALID_ACTION", action)
        else:
            try:
                loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
            except GovernanceError as exc:
                add(exc.code, exc.message)
            else:
                manifest = loaded_manifest.manifest
                manifest_sha = loaded_manifest.manifest_sha256
                license_id = manifest["license"]["id"]
                tier = manifest["tier"]
                self._check_derivation_source(manifest, dataset_id, version, add, _derivation_stack)
                try:
                    loaded_approval = load_approval(self.workspace_root, dataset_id, version)
                except GovernanceError as exc:
                    add(exc.code, exc.message)
                else:
                    approval = loaded_approval.approval
                    approval_sha = loaded_approval.raw_sha256
                    if approval["manifest_sha256"] != manifest_sha:
                        add("MANIFEST_HASH_MISMATCH")
                    snapshot_ok, snapshot_error = self._snapshot_status(manifest, approval)
                    if not snapshot_ok and snapshot_error:
                        add(snapshot_error)
                    if manifest.get("license_verified") is not True:
                        add("LICENSE_NOT_VERIFIED")
                    if action in approval["approved_for"] and approval["approved_for"][action] is not True:
                        add(f"NOT_APPROVED:{action}")
                    license_ids = [license_id] + [
                        str(entry.get("license_id", ""))
                        for entry in manifest.get("entries", [])
                        if isinstance(entry, dict)
                    ]
                    commercial = bool(ctx.get("commercial", False))
                    lic_issues, obligations = evaluate_licenses(
                        license_ids, action, commercial=commercial
                    )
                    for issue in lic_issues:
                        add(issue)
                    if action == "redistribution" and approval["approved_for"].get("redistribution") is True:
                        for lid in sorted(set(license_ids)):
                            rule = get_license_rule(lid)
                            if rule is None:
                                continue
                            if rule.redistribution == "prohibited":
                                add(f"LICENSE_CONFLICT_REDISTRIBUTION:{lid}")
                    if ctx.get("ci") and manifest["tier"] in ("T2", "T3"):
                        add(f"TIER_NOT_ALLOWED_FOR_CI:{manifest['tier']}")
                    if action == "remote_transfer":
                        if manifest["tier"] in ("T2", "T3"):
                            add(f"TIER_NOT_ALLOWED_FOR_REMOTE_TRANSFER:{manifest['tier']}")
                        dua = manifest.get("dua")
                        if isinstance(dua, dict) and dua.get("required") is True:
                            add("DUA_RESTRICTED_NO_REMOTE_TRANSFER")
                        destination = ctx.get("destination")
                        if not isinstance(destination, str) or destination.strip() == "":
                            add("REMOTE_DESTINATION_REQUIRED")
                        elif destination.strip() not in self.remote_transfer_allowlist:
                            add("REMOTE_DESTINATION_NOT_ALLOWED")

        allowed = action in ACTIONS and len(reason_codes) == 0
        decision = GateDecision(
            dataset_id=dataset_id,
            version=version,
            action=action,
            allowed=allowed,
            reason_codes=reason_codes,
            reasons=reasons,
            obligations=obligations,
            manifest_sha256=manifest_sha,
            approval_sha256=approval_sha,
            license_id=license_id,
            tier=tier,
            context=ctx,
        )
        if audit:
            self.audit.record(
                "gate_decision",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "action": action,
                    "allowed": allowed,
                    "reason_codes": reason_codes,
                    "manifest_sha256": manifest_sha,
                    "approval_sha256": approval_sha,
                    "obligations": obligations,
                    "context": ctx,
                },
            )
        return decision

    def _verify_quarantine_files(self, manifest: dict[str, Any], quarantine_dir: Path) -> list[dict[str, Any]]:
        files: list[dict[str, Any]] = []
        for entry in manifest["entries"]:
            if "path" not in entry:
                raise GovernanceError("UNSUPPORTED_MATERIALIZE_SOURCE", "T0 生成器僅支援 path entries")
            relative = entry["path"]
            path = self.storage.safe_under(quarantine_dir, relative)
            if not path.is_file() or path.is_symlink():
                raise GovernanceError("MATERIALIZE_MISSING_FILE", f"生成後找不到檔案：{relative}")
            size = path.stat().st_size
            if size != entry["size_bytes"]:
                raise GovernanceError(
                    "CHECKSUM_MISMATCH",
                    f"檔案大小不符：{relative}（預期 {entry['size_bytes']}，實際 {size}）",
                )
            actual_sha = sha256_file(path)
            source_sha = entry.get("source_sha256")
            if source_sha is not None and actual_sha != source_sha:
                raise GovernanceError(
                    "CHECKSUM_MISMATCH",
                    f"source_sha256 不符：{relative}（預期 {source_sha}，實際 {actual_sha}）",
                )
            files.append(
                {
                    "path": relative,
                    "size_bytes": size,
                    "source_sha256": source_sha,
                    "source_hash_provided": source_sha is not None,
                    "actual_sha256": actual_sha,
                }
            )
        return files

    def _verify_derived_outputs(
        self,
        derivation: dict[str, Any],
        output_dir: Path,
        conversion_provenance: dict[str, Any] | None = None,
    ) -> None:
        import pydicom

        converted_by_role: dict[str, dict[str, Any]] = {}
        if conversion_provenance is not None:
            converted_by_role = {
                item["role"]: item
                for item in conversion_provenance.get("outputs", [])
                if isinstance(item, dict) and "role" in item
            }
        for output in derivation["outputs"]:
            role = output["role"]
            relative = output.get("path", output.get("relative_path"))
            path = self.storage.safe_under(output_dir, relative)
            if not path.is_file() or path.is_symlink():
                raise GovernanceError("DERIVATION_OUTPUT_MISSING", f"找不到衍生輸出：{relative}")
            if conversion_provenance is not None:
                converted = converted_by_role.get(role)
                if converted is None:
                    raise GovernanceError("PROVENANCE_MISMATCH", f"轉換器未產生角色 {role}")
                for key in (
                    "sop_class_uid",
                    "study_instance_uid",
                    "series_instance_uid",
                    "sop_instance_uid",
                ):
                    if converted.get(key) != output.get(key):
                        raise GovernanceError(
                            "PROVENANCE_MISMATCH",
                            f"轉換輸出 {role} 的 {key} 與 manifest derivation 不符",
                        )
            try:
                ds = pydicom.dcmread(str(path), stop_before_pixels=True, force=False)
            except Exception as exc:
                raise GovernanceError("DERIVED_OUTPUT_INVALID", f"無法解析衍生 DICOM：{relative}") from exc
            checks = {
                "sop_class_uid": str(getattr(ds, "SOPClassUID", "") or ""),
                "sop_instance_uid": str(getattr(ds, "SOPInstanceUID", "") or ""),
                "study_instance_uid": str(getattr(ds, "StudyInstanceUID", "") or ""),
                "series_instance_uid": str(getattr(ds, "SeriesInstanceUID", "") or ""),
            }
            for key, actual in checks.items():
                if actual != output.get(key):
                    raise GovernanceError(
                        "PROVENANCE_MISMATCH",
                        f"衍生輸出 {role} 的 {key} 與 manifest 不符",
                    )

    def _derived_lock_derivation(
        self,
        derivation: dict[str, Any],
        files: list[dict[str, Any]],
    ) -> dict[str, Any]:
        files_by_path = {item["path"]: item for item in files}
        source = derivation["source"]
        outputs: list[dict[str, Any]] = []
        for output in derivation["outputs"]:
            relative = output.get("path", output.get("relative_path"))
            file_item = files_by_path.get(relative, {})
            outputs.append(
                {
                    "role": output["role"],
                    "path": relative,
                    "sha256": file_item.get("actual_sha256"),
                    "size_bytes": file_item.get("size_bytes"),
                    "sop_class_uid": output["sop_class_uid"],
                    "study_instance_uid": output["study_instance_uid"],
                    "series_instance_uid": output["series_instance_uid"],
                    "sop_instance_uid": output["sop_instance_uid"],
                }
            )
        return {
            "source": dict(source),
            "source_sha256": source["sha256"],
            "converter": dict(derivation["converter"]),
            "converter_version": derivation["converter"]["version"],
            "uid_derivation": dict(derivation["uid_derivation"]),
            "outputs": outputs,
        }

    def _verify_existing_derived(
        self,
        manifest: dict[str, Any],
        loaded_manifest: Any,
        loaded_approval: Any,
        raw: Path,
        lockfile: Path,
    ) -> list[dict[str, Any]]:
        derivation = manifest["derivation"]
        try:
            lock = self.storage.read_json(lockfile)
        except Exception as exc:
            raise GovernanceError("LOCKFILE_MISMATCH", "衍生 lockfile 無法讀取") from exc
        if not isinstance(lock, dict):
            raise GovernanceError("LOCKFILE_MISMATCH", "衍生 lockfile 格式無效")
        if (
            lock.get("manifest_sha256") != loaded_manifest.manifest_sha256
            or lock.get("approval_sha256") != loaded_approval.raw_sha256
        ):
            raise GovernanceError("LOCKFILE_MISMATCH", "lockfile 與目前 manifest／approval 不一致")
        lock_derivation = lock.get("derivation")
        source = derivation["source"]
        if not isinstance(lock_derivation, dict):
            raise GovernanceError("PROVENANCE_MISMATCH", "衍生 lockfile 缺少 derivation provenance")
        if lock_derivation.get("source_sha256") != source["sha256"]:
            raise GovernanceError("PROVENANCE_MISMATCH", "衍生 lockfile 來源 SHA-256 與 manifest 不符")
        if lock_derivation.get("converter_version") != derivation["converter"]["version"]:
            raise GovernanceError("PROVENANCE_MISMATCH", "衍生 lockfile converter version 與 manifest 不符")
        locked_files = {
            item.get("path"): item
            for item in lock.get("files", [])
            if isinstance(item, dict) and isinstance(item.get("path"), str)
        }
        files: list[dict[str, Any]] = []
        for entry in manifest["entries"]:
            relative = entry["path"]
            path = self.storage.safe_under(raw, relative)
            if not path.is_file() or path.is_symlink():
                raise GovernanceError("OUTPUT_HASH_MISMATCH", f"找不到衍生輸出檔案：{relative}")
            actual_size = path.stat().st_size
            actual_sha = sha256_file(path)
            locked = locked_files.get(relative)
            if locked is None:
                raise GovernanceError("LOCKFILE_MISMATCH", f"衍生 lockfile 缺少檔案：{relative}")
            if (
                actual_size != entry["size_bytes"]
                or actual_size != locked.get("size_bytes")
                or actual_sha != entry.get("source_sha256")
                or actual_sha != locked.get("actual_sha256")
            ):
                raise GovernanceError("OUTPUT_HASH_MISMATCH", f"衍生輸出 hash／大小與 manifest 不符：{relative}")
            files.append(
                {
                    "path": relative,
                    "size_bytes": actual_size,
                    "source_sha256": entry.get("source_sha256"),
                    "source_hash_provided": entry.get("source_sha256") is not None,
                    "actual_sha256": actual_sha,
                }
            )
        self._verify_derived_outputs(derivation, raw)
        return files

    def _materialize_derived(
        self,
        dataset_id: str,
        version: str,
        *,
        decision: GateDecision,
        loaded_manifest: Any,
        loaded_approval: Any,
    ) -> dict[str, Any]:
        from ..eeg_dicom import EegDicomError, convert_edf_to_dicom

        manifest = loaded_manifest.manifest
        derivation = manifest["derivation"]
        source = derivation["source"]
        raw = self.storage.raw_dir(dataset_id, version)
        lockfile = self.storage.lockfile_path(dataset_id, version)
        quarantine = self.storage.quarantine_dir(dataset_id, version)
        if raw.exists() or lockfile.exists():
            if raw.is_dir() and lockfile.is_file():
                try:
                    existing_files = self._verify_existing_derived(
                        manifest, loaded_manifest, loaded_approval, raw, lockfile
                    )
                except GovernanceError as exc:
                    self.audit.record(
                        "materialize_failed",
                        {
                            "dataset_id": dataset_id,
                            "version": version,
                            "manifest_sha256": loaded_manifest.manifest_sha256,
                            "error_code": exc.code,
                            "message": exc.message,
                            "already_materialized": True,
                        },
                    )
                    raise
                self.audit.record(
                    "derivation_materialize_verified",
                    {
                        "dataset_id": dataset_id,
                        "version": version,
                        "manifest_sha256": loaded_manifest.manifest_sha256,
                        "approval_sha256": loaded_approval.raw_sha256,
                        "source_sha256": source["sha256"],
                        "converter_version": derivation["converter"]["version"],
                        "output_count": len(existing_files),
                    },
                )
                return {
                    "ok": True,
                    "dataset_id": dataset_id,
                    "version": version,
                    "raw_dir": str(raw),
                    "lockfile_path": str(lockfile),
                    "files": existing_files,
                    "obligations": decision.obligations,
                    "already_materialized": True,
                    "derivation": {
                        "source_sha256": source["sha256"],
                        "converter_version": derivation["converter"]["version"],
                        "outputs": derivation["outputs"],
                    },
                }
            raise GovernanceError(
                "PARTIAL_MATERIALIZATION",
                "衍生資料集 raw 與 lockfile 狀態不一致；不覆寫既有輸出",
            )
        self.storage.remove_dir(quarantine)
        self.audit.record(
            "download_started",
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "derivation_source_dataset_id": source["dataset_id"],
                "derivation_source_version": source["version"],
                "derivation_source_sha256": source["sha256"],
                "converter_version": derivation["converter"]["version"],
            },
        )
        try:
            src_raw_dir = self.storage.raw_dir(source["dataset_id"], source["version"])
            src_path = source.get("path", source.get("relative_path"))
            src_file = self.storage.safe_under(src_raw_dir, src_path)
            if not src_file.is_file() or src_file.is_symlink() or sha256_file(src_file) != source["sha256"]:
                raise GovernanceError("PROVENANCE_MISMATCH", "衍生來源 raw SHA-256 與 manifest provenance 不符")
            paths = {
                output["role"]: output.get("path", output.get("relative_path"))
                for output in derivation["outputs"]
            }
            try:
                conversion = convert_edf_to_dicom(
                    src_file,
                    staging_dir=quarantine,
                    output_paths={
                        "waveform": paths["waveform"],
                        "preview": paths["preview"],
                    },
                    converter_version=derivation["converter"]["version"],
                )
            except EegDicomError as exc:
                raise GovernanceError(exc.code, exc.message, exc.details) from exc
            try:
                files = self._verify_quarantine_files(manifest, quarantine)
            except GovernanceError as exc:
                if exc.code == "CHECKSUM_MISMATCH":
                    raise GovernanceError("OUTPUT_HASH_MISMATCH", exc.message) from exc
                raise
            self._verify_derived_outputs(derivation, quarantine, conversion)
            lock_payload = {
                "schema_version": 1,
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "files": files,
                "derivation": self._derived_lock_derivation(derivation, files),
            }
            self.storage.move_dir_atomic(quarantine, raw)
            try:
                self.storage.write_json_atomic(lockfile, lock_payload)
            except Exception:
                self.storage.remove_dir(raw)
                raise
        except Exception as exc:
            self.storage.remove_dir(quarantine)
            code = exc.code if isinstance(exc, GovernanceError) else "MATERIALIZE_FAILED"
            self.audit.record(
                "materialize_failed",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "manifest_sha256": loaded_manifest.manifest_sha256,
                    "error_code": code,
                    "message": str(exc),
                    "derivation_source_sha256": source["sha256"],
                },
            )
            if isinstance(exc, GovernanceError):
                raise
            raise GovernanceError("MATERIALIZE_FAILED", str(exc)) from exc
        self.audit.record(
            "download_completed",
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "derivation_source_sha256": source["sha256"],
                "converter_version": derivation["converter"]["version"],
                "files": [
                    {
                        "path": item["path"],
                        "size_bytes": item["size_bytes"],
                        "actual_sha256": item["actual_sha256"],
                        "source_sha256": item["source_sha256"],
                    }
                    for item in files
                ],
            },
        )
        return {
            "ok": True,
            "dataset_id": dataset_id,
            "version": version,
            "raw_dir": str(raw),
            "lockfile_path": str(lockfile),
            "files": files,
            "obligations": decision.obligations,
            "already_materialized": False,
            "derivation": {
                "source_sha256": source["sha256"],
                "converter_version": derivation["converter"]["version"],
                "outputs": derivation["outputs"],
            },
        }

    def materialize(self, dataset_id: str, version: str, *, context: dict[str, Any] | None = None) -> dict[str, Any]:
        decision = self.verify_and_gate(dataset_id, version, "download", context=context)
        if not decision.allowed:
            error_code = (
                "PROVENANCE_MISMATCH"
                if "PROVENANCE_MISMATCH" in decision.reason_codes
                else "GATE_DENIED"
            )
            raise GovernanceError(
                error_code,
                "下載未通過授權閘門：" + "；".join(decision.reasons),
                {"reasonCodes": decision.reason_codes, "decision": decision.to_dict()},
            )
        loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
        loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        manifest = loaded_manifest.manifest
        if isinstance(manifest.get("derivation"), dict):
            return self._materialize_derived(
                dataset_id,
                version,
                decision=decision,
                loaded_manifest=loaded_manifest,
                loaded_approval=loaded_approval,
            )
        is_generator = isinstance(manifest.get("generator"), dict)
        if not is_generator:
            if any("path" not in entry for entry in manifest["entries"]):
                raise GovernanceError(
                    "UNSUPPORTED_MATERIALIZE_SOURCE",
                    "generic materialize 僅支援 path entries；series 層級下載請使用專用腳本",
                )
        quarantine = self.storage.quarantine_dir(dataset_id, version)
        raw = self.storage.raw_dir(dataset_id, version)
        lockfile = self.storage.lockfile_path(dataset_id, version)
        if raw.exists():
            raise GovernanceError("ALREADY_MATERIALIZED", f"資料已存在於正式目錄：{raw}")
        self.storage.remove_dir(quarantine)
        quarantine.mkdir(parents=True, exist_ok=True)
        self.audit.record(
            "download_started",
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
            },
        )
        try:
            if is_generator:
                generate_t0_dataset(manifest, quarantine)
            else:
                base_url = str(manifest["source"].get("url", "")).rstrip("/") + "/"
                if not base_url.startswith(("https://", "http://")):
                    raise GovernanceError("INVALID_SOURCE_URL", "T1 下載需要 http(s) source.url")
                staging = self.storage.downloads_dir(dataset_id, version)
                for entry in manifest["entries"]:
                    relative = entry["path"]
                    url = base_url + quote(relative, safe="/")
                    staged = self.storage.safe_under(staging, relative)
                    if staged.is_file() and staged.stat().st_size == entry["size_bytes"]:
                        continue
                    self.downloader(
                        url,
                        staged,
                        expected_size=entry["size_bytes"],
                        resume=True,
                    )
                for entry in manifest["entries"]:
                    relative = entry["path"]
                    staged = self.storage.safe_under(staging, relative)
                    destination = self.storage.safe_under(quarantine, relative)
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(staged), str(destination))
            files = self._verify_quarantine_files(manifest, quarantine)
            lock_payload = {
                "schema_version": 1,
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "files": files,
            }
            self.storage.move_dir_atomic(quarantine, raw)
            try:
                self.storage.write_json_atomic(lockfile, lock_payload)
            except Exception:
                self.storage.remove_dir(raw)
                raise
        except Exception as exc:
            self.storage.remove_dir(quarantine)
            code = exc.code if isinstance(exc, GovernanceError) else "MATERIALIZE_FAILED"
            self.audit.record(
                "materialize_failed",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "manifest_sha256": loaded_manifest.manifest_sha256,
                    "error_code": code,
                    "message": str(exc),
                },
            )
            if isinstance(exc, GovernanceError):
                raise
            raise GovernanceError("MATERIALIZE_FAILED", str(exc)) from exc
        self.audit.record(
            "download_completed",
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "files": [
                    {
                        "path": item["path"],
                        "size_bytes": item["size_bytes"],
                        "actual_sha256": item["actual_sha256"],
                        "source_sha256": item["source_sha256"],
                    }
                    for item in files
                ],
            },
        )
        return {
            "ok": True,
            "dataset_id": dataset_id,
            "version": version,
            "raw_dir": str(raw),
            "lockfile_path": str(lockfile),
            "files": files,
            "obligations": decision.obligations,
        }

    def materialize_series_collection(
        self,
        dataset_id: str,
        version: str,
        *,
        download_series: Callable[[list[str], Path], None],
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Gate + quarantine download for series-level manifests (e.g. IDC)."""
        decision = self.verify_and_gate(dataset_id, version, "download", context=context)
        if not decision.allowed:
            raise GovernanceError(
                "GATE_DENIED",
                "下載未通過授權閘門：" + "；".join(decision.reasons),
                {"reasonCodes": decision.reason_codes, "decision": decision.to_dict()},
            )
        loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
        loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        manifest = loaded_manifest.manifest
        entries = manifest["entries"]
        if not entries or any("series_instance_uid" not in entry for entry in entries):
            raise GovernanceError("UNSUPPORTED_MATERIALIZE_SOURCE", "series collection manifest 需要 series entries")
        quarantine = self.storage.quarantine_dir(dataset_id, version)
        raw = self.storage.raw_dir(dataset_id, version)
        lockfile = self.storage.lockfile_path(dataset_id, version)
        if raw.exists():
            raise GovernanceError("ALREADY_MATERIALIZED", f"資料已存在於正式目錄：{raw}")
        self.storage.remove_dir(quarantine)
        quarantine.mkdir(parents=True, exist_ok=True)
        series_uids = [entry["series_instance_uid"] for entry in entries]
        self.audit.record(
            "download_started",
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "series_count": len(series_uids),
            },
        )
        try:
            download_series(series_uids, quarantine)
            allowed = set(series_uids)
            by_series: dict[str, list[dict[str, Any]]] = {uid: [] for uid in series_uids}
            for path in sorted(quarantine.rglob("*")):
                if not path.is_file() or path.is_symlink():
                    continue
                relative = path.relative_to(quarantine).as_posix()
                series_uid = relative.split("/", 1)[0]
                if series_uid not in allowed:
                    raise GovernanceError(
                        "UNEXPECTED_SERIES_FILE",
                        f"下載檔案不屬於 manifest 系列：{relative}",
                    )
                by_series[series_uid].append(
                    {
                        "path": relative,
                        "size_bytes": path.stat().st_size,
                        "actual_sha256": sha256_file(path),
                        "source_sha256": None,
                        "source_hash_provided": False,
                    }
                )
            series_lock: list[dict[str, Any]] = []
            for entry in entries:
                uid = entry["series_instance_uid"]
                item_files = by_series[uid]
                if len(item_files) != int(entry["instance_count"]):
                    raise GovernanceError(
                        "CHECKSUM_MISMATCH",
                        f"系列 {uid} 檔案數量不符：預期 {entry['instance_count']}，實際 {len(item_files)}",
                    )
                series_lock.append(
                    {
                        "series_instance_uid": uid,
                        "instance_count": int(entry["instance_count"]),
                        "license_id": entry["license_id"],
                        "idc_index_version": entry.get("idc_index_version"),
                        "files": item_files,
                    }
                )
            lock_payload = {
                "schema_version": 1,
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "series": series_lock,
            }
            self.storage.move_dir_atomic(quarantine, raw)
            try:
                self.storage.write_json_atomic(lockfile, lock_payload)
            except Exception:
                self.storage.remove_dir(raw)
                raise
        except Exception as exc:
            self.storage.remove_dir(quarantine)
            code = exc.code if isinstance(exc, GovernanceError) else "MATERIALIZE_FAILED"
            self.audit.record(
                "materialize_failed",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "manifest_sha256": loaded_manifest.manifest_sha256,
                    "error_code": code,
                    "message": str(exc),
                },
            )
            if isinstance(exc, GovernanceError):
                raise
            raise GovernanceError("MATERIALIZE_FAILED", str(exc)) from exc
        file_count = sum(item["instance_count"] for item in series_lock)
        self.audit.record(
            "download_completed",
            {
                "dataset_id": dataset_id,
                "version": version,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "series_count": len(series_lock),
                "file_count": file_count,
                "files": [
                    {
                        "path": item["path"],
                        "size_bytes": item["size_bytes"],
                        "actual_sha256": item["actual_sha256"],
                        "series_instance_uid": series["series_instance_uid"],
                    }
                    for series in series_lock
                    for item in series["files"]
                ],
            },
        )
        return {
            "ok": True,
            "dataset_id": dataset_id,
            "version": version,
            "raw_dir": str(raw),
            "lockfile_path": str(lockfile),
            "series_count": len(series_lock),
            "file_count": file_count,
            "obligations": decision.obligations,
        }

    def read_for_use(
        self,
        dataset_id: str,
        version: str,
        *,
        action: str = "training",
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        decision = self.verify_and_gate(dataset_id, version, action, context=context)
        if not decision.allowed:
            raise GovernanceError(
                "GATE_DENIED",
                f"{action} 未通過授權閘門：" + "；".join(decision.reasons),
                {"reasonCodes": decision.reason_codes, "decision": decision.to_dict()},
            )
        loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
        loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        manifest = loaded_manifest.manifest
        raw = self.storage.raw_dir(dataset_id, version)
        lockfile = self.storage.lockfile_path(dataset_id, version)
        if not raw.is_dir() or not lockfile.is_file():
            raise GovernanceError("NOT_MATERIALIZED", f"資料尚未 materialize：{dataset_id}@{version}")
        try:
            lock = self.storage.read_json(lockfile)
        except Exception as exc:
            raise GovernanceError("INVALID_LOCKFILE", f"無法讀取 lockfile：{exc}") from exc
        if (
            lock.get("manifest_sha256") != loaded_manifest.manifest_sha256
            or lock.get("approval_sha256") != loaded_approval.raw_sha256
        ):
            raise GovernanceError("LOCKFILE_MISMATCH", "lockfile 與目前 manifest／approval 不一致")
        if isinstance(manifest.get("derivation"), dict):
            derivation = manifest["derivation"]
            lock_derivation = lock.get("derivation")
            if not isinstance(lock_derivation, dict):
                raise GovernanceError("LOCKFILE_MISMATCH", "衍生 lockfile 缺少 derivation provenance")
            if lock_derivation.get("source_sha256") != derivation["source"]["sha256"]:
                raise GovernanceError("PROVENANCE_MISMATCH", "lockfile 來源 SHA-256 與 manifest 不符")
            if lock_derivation.get("converter_version") != derivation["converter"]["version"]:
                raise GovernanceError("PROVENANCE_MISMATCH", "lockfile converter version 與 manifest 不符")
            lock_outputs = {
                item.get("role"): item
                for item in lock_derivation.get("outputs", [])
                if isinstance(item, dict) and "role" in item
            }
            for output in derivation["outputs"]:
                locked_output = lock_outputs.get(output["role"])
                if locked_output is None:
                    raise GovernanceError("LOCKFILE_MISMATCH", f"lockfile 缺少衍生輸出角色：{output['role']}")
                for key in ("sop_class_uid", "study_instance_uid", "series_instance_uid", "sop_instance_uid"):
                    if locked_output.get(key) != output.get(key):
                        raise GovernanceError("PROVENANCE_MISMATCH", f"lockfile 衍生輸出 {output['role']} 的 {key} 不符")
        lock_by_path = {
            item["path"]: item for item in lock.get("files", []) if isinstance(item, dict) and "path" in item
        }
        locked_series = {
            item["series_instance_uid"]: item
            for item in lock.get("series", [])
            if isinstance(item, dict) and "series_instance_uid" in item
        }
        verified_files: list[dict[str, Any]] = []
        try:
            for entry in manifest["entries"]:
                if "path" not in entry:
                    series_uid = entry.get("series_instance_uid")
                    locked = locked_series.get(series_uid)
                    if locked is None:
                        raise GovernanceError("LOCKFILE_MISMATCH", f"lockfile 缺少系列：{series_uid}")
                    locked_files = locked.get("files") or []
                    if len(locked_files) != int(entry["instance_count"]):
                        raise GovernanceError("CHECKSUM_MISMATCH", f"系列檔案數量與 manifest 不符：{series_uid}")
                    for item in locked_files:
                        relative = item.get("path")
                        if not is_safe_relative_path(relative):
                            raise GovernanceError("LOCKFILE_MISMATCH", f"lockfile 路徑無效：{relative}")
                        path = self.storage.safe_under(raw, relative)
                        if not path.is_file() or path.is_symlink():
                            raise GovernanceError("MATERIALIZE_MISSING_FILE", f"找不到已 materialize 檔案：{relative}")
                        actual_size = path.stat().st_size
                        actual_sha = sha256_file(path)
                        if actual_size != item.get("size_bytes") or actual_sha != item.get("actual_sha256"):
                            raise GovernanceError("CHECKSUM_MISMATCH", f"actual_sha256 與 lockfile 不符：{relative}")
                        verified_files.append(
                            {
                                "path": relative,
                                "absolute_path": str(path),
                                "size_bytes": actual_size,
                                "sha256": actual_sha,
                                "series_instance_uid": series_uid,
                            }
                        )
                    continue
                relative = entry["path"]
                path = self.storage.safe_under(raw, relative)
                if not path.is_file() or path.is_symlink():
                    raise GovernanceError("MATERIALIZE_MISSING_FILE", f"找不到已 materialize 檔案：{relative}")
                actual_size = path.stat().st_size
                actual_sha = sha256_file(path)
                locked = lock_by_path.get(relative)
                if locked is None:
                    raise GovernanceError("LOCKFILE_MISMATCH", f"lockfile 缺少檔案：{relative}")
                if actual_size != entry["size_bytes"] or actual_size != locked.get("size_bytes"):
                    raise GovernanceError("CHECKSUM_MISMATCH", f"檔案大小與 manifest／lockfile 不符：{relative}")
                if actual_sha != locked.get("actual_sha256"):
                    raise GovernanceError("CHECKSUM_MISMATCH", f"actual_sha256 與 lockfile 不符：{relative}")
                if entry.get("source_sha256") is not None and actual_sha != entry["source_sha256"]:
                    raise GovernanceError("CHECKSUM_MISMATCH", f"source_sha256 不符：{relative}")
                verified_files.append(
                    {
                        "path": relative,
                        "absolute_path": str(path),
                        "size_bytes": actual_size,
                        "sha256": actual_sha,
                    }
                )
        except GovernanceError as exc:
            self.audit.record(
                "read_checksum_failed",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "action": action,
                    "error_code": exc.code,
                    "message": exc.message,
                    "manifest_sha256": loaded_manifest.manifest_sha256,
                },
            )
            raise
        self.audit.record(
            "usage_read",
            {
                "dataset_id": dataset_id,
                "version": version,
                "action": action,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256": loaded_approval.raw_sha256,
                "obligations": decision.obligations,
                "files": [
                    {"path": item["path"], "sha256": item["sha256"], "size_bytes": item["size_bytes"]}
                    for item in verified_files
                ],
            },
        )
        return {
            "ok": True,
            "dataset_id": dataset_id,
            "version": version,
            "root": str(raw),
            "files": verified_files,
            "obligations": decision.obligations,
            "manifest_sha256": loaded_manifest.manifest_sha256,
            "approval_sha256": loaded_approval.raw_sha256,
        }

    def remote_transfer(
        self,
        dataset_id: str,
        version: str,
        destination: str,
        *,
        request_id: str | None = None,
        upload_fn: Callable[..., dict[str, Any]] | None = None,
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Gate + hash revalidation + sanitized temp staging + cleanup for x570 egress."""
        if not isinstance(destination, str) or destination.strip() == "":
            raise GovernanceError("REMOTE_DESTINATION_REQUIRED", "遠端傳輸需要指定目的地")
        destination = destination.strip()
        ctx = dict(context or {})
        ctx["destination"] = destination
        decision = self.verify_and_gate(dataset_id, version, "remote_transfer", context=ctx)
        if not decision.allowed:
            raise GovernanceError(
                "GATE_DENIED",
                "遠端傳輸未通過授權閘門：" + "；".join(decision.reasons),
                {"reasonCodes": decision.reason_codes, "decision": decision.to_dict()},
            )
        if upload_fn is None:
            raise GovernanceError("REMOTE_TRANSFER_NOT_CONFIGURED", "需要設定遠端傳輸 upload_fn／endpoint")
        read = self.read_for_use(dataset_id, version, action="remote_transfer", context=ctx)
        resolved_request_id = request_id or uuid.uuid4().hex
        temp_root = Path(tempfile.mkdtemp(prefix="mia-remote-transfer-"))
        temp_files: list[dict[str, Any]] = []
        audit_base = {
            "dataset_id": dataset_id,
            "version": version,
            "destination": destination,
            "request_id": resolved_request_id,
            "manifest_sha256": read["manifest_sha256"],
            "approval_sha256": read["approval_sha256"],
            "obligations": decision.obligations,
        }
        try:
            for index, item in enumerate(read["files"]):
                source = Path(item["absolute_path"])
                suffix = "".join(ch for ch in source.suffix.lower() if ch.isalnum() or ch == ".")[:16] or ".bin"
                if not suffix.startswith("."):
                    suffix = "." + suffix
                temp_name = f"{index:04d}-{item['sha256'][:16]}{suffix}"
                temp_path = temp_root / temp_name
                shutil.copyfile(source, temp_path)
                copied_sha = sha256_file(temp_path)
                if copied_sha != item["sha256"]:
                    raise GovernanceError("CHECKSUM_MISMATCH", "暫存複本雜湊不符")
                temp_files.append(
                    {
                        "temp_path": str(temp_path),
                        "sha256": item["sha256"],
                        "size_bytes": item["size_bytes"],
                    }
                )
            self.audit.record(
                "remote_transfer_started",
                {
                    **audit_base,
                    "files": [
                        {"sha256": item["sha256"], "size_bytes": item["size_bytes"]} for item in temp_files
                    ],
                },
            )
            response = upload_fn(
                destination=destination,
                dataset_id=dataset_id,
                version=version,
                request_id=resolved_request_id,
                files=temp_files,
                manifest_sha256=read["manifest_sha256"],
            )
        except Exception as exc:
            self.audit.record(
                "remote_transfer_failed",
                {
                    **audit_base,
                    "error_code": exc.code if isinstance(exc, GovernanceError) else type(exc).__name__,
                },
            )
            shutil.rmtree(temp_root, ignore_errors=True)
            if isinstance(exc, GovernanceError):
                raise
            raise GovernanceError("REMOTE_TRANSFER_FAILED", f"遠端傳輸失敗：{type(exc).__name__}") from exc
        finally:
            shutil.rmtree(temp_root, ignore_errors=True)
        self.audit.record(
            "remote_transfer_completed",
            {
                **audit_base,
                "files": [
                    {"sha256": item["sha256"], "size_bytes": item["size_bytes"]} for item in temp_files
                ],
                "temp_deleted": not temp_root.exists(),
                "response_received": True,
            },
        )
        return {
            "ok": True,
            "dataset_id": dataset_id,
            "version": version,
            "destination": destination,
            "request_id": resolved_request_id,
            "manifest_sha256": read["manifest_sha256"],
            "approval_sha256": read["approval_sha256"],
            "files": [{"sha256": item["sha256"], "size_bytes": item["size_bytes"]} for item in temp_files],
            "temp_deleted": not temp_root.exists(),
            "response": response,
            "obligations": decision.obligations,
        }

    def _write_approval(self, path: Path, approval: dict[str, Any]) -> str:
        payload = {key: value for key, value in approval.items() if key in {
            "schema_version",
            "manifest_sha256",
            "license_snapshot_sha256",
            "approved_for",
            "reviewed_at",
            "review_note",
            "privacy_reviews",
        }}
        text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        path.write_text(text, encoding="utf-8")
        from .checksum import sha256_text

        return sha256_text(text)

    def verify_dicom_import(
        self,
        dataset_id: str,
        version: str,
        relative_path: str,
        *,
        action: str = "demo",
        context: dict[str, Any] | None = None,
        ocr_engine: OcrEngine | None = None,
    ) -> dict[str, Any]:
        """Gate + Privacy Inspection for importing one manifest DICOM file.

        ``fail`` is always rejected. ``manual_review`` is rejected until a
        matching manual review record exists in approval (and audit).
        """
        try:
            read_result = self.read_for_use(dataset_id, version, action=action, context=context)
        except GovernanceError as exc:
            self.audit.record(
                "privacy_import_denied",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "relative_path": relative_path,
                    "action": action,
                    "error_code": exc.code,
                },
            )
            raise
        loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
        loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        raw = self.storage.raw_dir(dataset_id, version)
        path = self.storage.safe_under(raw, relative_path)
        verified = {item["path"]: item for item in read_result["files"]}
        if relative_path not in verified:
            self.audit.record(
                "privacy_import_denied",
                {
                    "dataset_id": dataset_id,
                    "version": version,
                    "relative_path": relative_path,
                    "action": action,
                    "error_code": "FILE_NOT_IN_MANIFEST",
                    "manifest_sha256": loaded_manifest.manifest_sha256,
                    "approval_sha256": loaded_approval.raw_sha256,
                },
            )
            raise GovernanceError("FILE_NOT_IN_MANIFEST", f"檔案不在 manifest 或 lockfile：{relative_path}")
        inspection = inspect_dicom(path, ocr_engine=ocr_engine)
        base_audit = {
            "dataset_id": dataset_id,
            "version": version,
            "relative_path": relative_path,
            "action": action,
            "manifest_sha256": loaded_manifest.manifest_sha256,
            "approval_sha256": loaded_approval.raw_sha256,
            "file_sha256": inspection.file_sha256,
            "privacy_status": inspection.status,
            "finding_codes": inspection.finding_codes,
            "ocr_executed": inspection.ocr_executed,
        }
        if inspection.status == "fail":
            self.audit.record("privacy_inspection_failed", base_audit)
            raise GovernanceError(
                "PRIVACY_INSPECTION_FAILED",
                "DICOM Privacy Inspection 結果為 fail：" + "、".join(inspection.finding_codes),
                {"inspection": inspection.to_dict()},
            )
        if inspection.status == "manual_review":
            reviews = loaded_approval.approval.get("privacy_reviews") or []
            matched = any(
                isinstance(review, dict)
                and review.get("file_sha256") == inspection.file_sha256
                and review.get("result") == "manual_review_accepted"
                for review in reviews
            )
            if not matched:
                self.audit.record("privacy_inspection_manual_review_required", base_audit)
                raise GovernanceError(
                    "PRIVACY_MANUAL_REVIEW_REQUIRED",
                    "DICOM Privacy Inspection 結果為 manual_review，需要人工審查紀錄："
                    + "、".join(inspection.finding_codes),
                    {"inspection": inspection.to_dict()},
                )
            self.audit.record("privacy_inspection_manual_review_accepted", base_audit)
        else:
            self.audit.record("privacy_inspection_passed", base_audit)
        return {
            "ok": True,
            "status": inspection.status,
            "inspection": inspection.to_dict(),
            "dataset_id": dataset_id,
            "version": version,
            "relative_path": relative_path,
            "file_sha256": inspection.file_sha256,
            "manifest_sha256": loaded_manifest.manifest_sha256,
            "approval_sha256": loaded_approval.raw_sha256,
            "privacy_notice": PRIVACY_NOTICE,
        }

    def record_privacy_review(
        self,
        dataset_id: str,
        version: str,
        relative_path: str,
        *,
        review_note: str,
        reviewed_at: str | None = None,
        ocr_engine: OcrEngine | None = None,
    ) -> dict[str, Any]:
        """Record a human manual-review decision for a manual_review DICOM file."""
        loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
        loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        manifest = loaded_manifest.manifest
        if not any(isinstance(entry, dict) and entry.get("path") == relative_path for entry in manifest["entries"]):
            raise GovernanceError("FILE_NOT_IN_MANIFEST", f"檔案不在 manifest：{relative_path}")
        raw = self.storage.raw_dir(dataset_id, version)
        path = self.storage.safe_under(raw, relative_path)
        if not path.is_file() or path.is_symlink():
            raise GovernanceError("NOT_MATERIALIZED", f"找不到已 materialize 檔案：{relative_path}")
        inspection = inspect_dicom(path, ocr_engine=ocr_engine)
        if inspection.status == "fail":
            raise GovernanceError(
                "PRIVACY_INSPECTION_FAILED",
                "Privacy Inspection 為 fail 的檔案不得以人工審查放行：" + "、".join(inspection.finding_codes),
                {"inspection": inspection.to_dict()},
            )
        if inspection.status == "pass":
            raise GovernanceError("PRIVACY_REVIEW_NOT_NEEDED", "Privacy Inspection 已 pass，不需人工審查紀錄")
        if not isinstance(review_note, str) or review_note.strip() == "":
            raise GovernanceError("REVIEW_NOTE_REQUIRED", "人工審查紀錄必須填寫備註")
        timestamp = reviewed_at or datetime.now(timezone.utc).isoformat()
        approval = dict(loaded_approval.approval)
        reviews = list(approval.get("privacy_reviews") or [])
        review = {
            "file_sha256": inspection.file_sha256,
            "reviewed_at": timestamp,
            "review_note": review_note.strip(),
            "result": "manual_review_accepted",
        }
        reviews = [item for item in reviews if item.get("file_sha256") != inspection.file_sha256]
        reviews.append(review)
        approval["privacy_reviews"] = reviews
        new_approval_sha = self._write_approval(loaded_approval.path, approval)
        lockfile = self.storage.lockfile_path(dataset_id, version)
        if lockfile.is_file():
            try:
                lock = self.storage.read_json(lockfile)
                if lock.get("approval_sha256") == loaded_approval.raw_sha256:
                    lock["approval_sha256"] = new_approval_sha
                    self.storage.write_json_atomic(lockfile, lock)
            except Exception:
                pass
        self.audit.record(
            "privacy_manual_review_recorded",
            {
                "dataset_id": dataset_id,
                "version": version,
                "relative_path": relative_path,
                "file_sha256": inspection.file_sha256,
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "approval_sha256_before": loaded_approval.raw_sha256,
                "approval_sha256_after": new_approval_sha,
                "reviewed_at": timestamp,
                "review_note": review_note.strip(),
                "finding_codes": inspection.finding_codes,
            },
        )
        return {
            "ok": True,
            "dataset_id": dataset_id,
            "version": version,
            "relative_path": relative_path,
            "file_sha256": inspection.file_sha256,
            "reviewed_at": timestamp,
            "review_note": review_note.strip(),
            "approval_sha256": new_approval_sha,
            "privacy_notice": PRIVACY_NOTICE,
        }

    def _summarize_dataset(self, dataset_id: str, version: str) -> dict[str, Any]:
        summary: dict[str, Any] = {
            "dataset_id": dataset_id,
            "version": version,
            "title": dataset_id,
            "modality": None,
            "tier": None,
            "license_id": None,
            "license_url": None,
            "license_snapshot_path": None,
            "license_snapshot_sha256": None,
            "license_verified": False,
            "source_name": None,
            "source_url": None,
            "source_doi": None,
            "citation": None,
            "attribution": None,
            "non_clinical_notice": "僅供研究與工程示範，非臨床診斷用途；不宣稱情緒辨識能力。",
            "usage_records": [],
            "approval_present": False,
            "approved_for": {action: False for action in ACTIONS},
            "commercial_use": "requires_review",
            "redistribution": "requires_review",
            "obligations": [],
            "license_ids": [],
            "manifest_sha256": None,
            "manifest_hash_matches": False,
            "snapshot_hash_matches": False,
            "entries_count": 0,
            "materialized": False,
            "issues": [],
            "privacy_notice": PRIVACY_NOTICE,
            "privacy_reviews_count": 0,
        }
        try:
            loaded_manifest = load_manifest(self.workspace_root, dataset_id, version)
        except GovernanceError as exc:
            summary["issues"].append(f"{exc.code}: {exc.message}")
            return summary
        manifest = loaded_manifest.manifest
        summary.update(
            {
                "title": manifest["title"],
                "modality": manifest["modality"],
                "tier": manifest["tier"],
                "license_id": manifest["license"]["id"],
                "license_url": manifest["license"].get("url"),
                "license_snapshot_path": manifest["license"].get("snapshot_path"),
                "license_snapshot_sha256": manifest["license"].get("snapshot_sha256"),
                "license_verified": manifest["license_verified"] is True,
                "source_name": manifest["source"].get("name"),
                "source_url": manifest["source"].get("url"),
                "source_doi": manifest["source"].get("doi"),
                "citation": manifest.get("citation"),
                "attribution": manifest.get("attribution"),
                "manifest_sha256": loaded_manifest.manifest_sha256,
                "entries_count": len(manifest["entries"]),
                "materialized": self.storage.lockfile_path(dataset_id, version).is_file(),
                "usage_records": self.audit.recent_for_dataset(dataset_id, version),
            }
        )
        license_ids = sorted(
            {manifest["license"]["id"]}
            | {
                str(entry.get("license_id", ""))
                for entry in manifest["entries"]
                if isinstance(entry, dict) and entry.get("license_id")
            }
        )
        summary["license_ids"] = license_ids
        main_rule = get_license_rule(manifest["license"]["id"])
        if main_rule is not None:
            summary["commercial_use"] = main_rule.commercial_use
            summary["redistribution"] = main_rule.redistribution
        if len(license_ids) > 1:
            rules = [get_license_rule(lid) for lid in license_ids]
            if any(rule is None for rule in rules):
                summary["commercial_use"] = "requires_review"
                summary["redistribution"] = "requires_review"
            else:
                if any(rule.commercial_use == "prohibited" for rule in rules if rule):
                    summary["commercial_use"] = "prohibited"
                elif any(rule.commercial_use == "requires_review" for rule in rules if rule):
                    summary["commercial_use"] = "requires_review"
                if any(rule.redistribution == "prohibited" for rule in rules if rule):
                    summary["redistribution"] = "prohibited"
                elif any(rule.redistribution == "share_alike" for rule in rules if rule):
                    summary["redistribution"] = "share_alike"
                elif any(rule.redistribution == "requires_review" for rule in rules if rule):
                    summary["redistribution"] = "requires_review"
        _, obligations = evaluate_licenses(license_ids, "demo", commercial=False)
        summary["obligations"] = obligations
        try:
            loaded_approval = load_approval(self.workspace_root, dataset_id, version)
        except GovernanceError as exc:
            summary["issues"].append(f"{exc.code}: {exc.message}")
            return summary
        approval = loaded_approval.approval
        summary["approval_present"] = True
        summary["privacy_reviews_count"] = len(approval.get("privacy_reviews") or [])
        summary["approved_for"] = {action: approval["approved_for"].get(action) is True for action in ACTIONS}
        summary["manifest_hash_matches"] = approval["manifest_sha256"] == loaded_manifest.manifest_sha256
        snapshot_ok, snapshot_err = self._snapshot_status(manifest, approval)
        summary["snapshot_hash_matches"] = snapshot_ok
        if not summary["manifest_hash_matches"]:
            summary["issues"].append("MANIFEST_HASH_MISMATCH")
        if not snapshot_ok and snapshot_err:
            summary["issues"].append(snapshot_err)
        return summary

    def catalog(self) -> list[dict[str, Any]]:
        manifests_root = self.workspace_root / "datasets" / "manifests"
        if not manifests_root.is_dir():
            return []
        items: list[dict[str, Any]] = []
        for dataset_dir in sorted(manifests_root.iterdir()):
            if not dataset_dir.is_dir() or dataset_dir.is_symlink():
                continue
            for manifest_file in sorted(dataset_dir.glob("*.json")):
                if manifest_file.is_symlink() or not manifest_file.is_file():
                    continue
                version = manifest_file.stem
                try:
                    summary = self._summarize_dataset(dataset_dir.name, version)
                except Exception:
                    continue
                items.append(summary)
        return items

    def dataset_detail(self, dataset_id: str, version: str) -> dict[str, Any]:
        if not (self.workspace_root / "datasets" / "manifests").exists():
            raise GovernanceError("MANIFEST_MISSING", f"找不到 manifest：{dataset_id}@{version}")
        summary = self._summarize_dataset(dataset_id, version)
        if summary["manifest_sha256"] is None:
            raise GovernanceError("MANIFEST_MISSING", f"找不到 manifest：{dataset_id}@{version}")
        try:
            manifest = load_manifest(self.workspace_root, dataset_id, version).manifest
        except GovernanceError as exc:
            raise GovernanceError(exc.code, exc.message) from exc
        return {
            **summary,
            "source": manifest["source"],
            "license": manifest["license"],
            "entries": manifest["entries"],
        }
