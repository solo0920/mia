"""Append-only JSONL audit log."""

from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


class AuditLogger:
    def __init__(self, audit_dir: Path) -> None:
        self.audit_dir = audit_dir
        self._lock = threading.Lock()

    def log_path(self, when: datetime) -> Path:
        return self.audit_dir / f"audit-{when.strftime('%Y-%m')}.jsonl"

    def record(self, event: str, payload: dict[str, Any]) -> dict[str, Any]:
        when = datetime.now(timezone.utc)
        entry: dict[str, Any] = {
            "timestamp": when.isoformat(),
            "event": event,
            **payload,
        }
        line = json.dumps(entry, ensure_ascii=False, sort_keys=True)
        with self._lock:
            self.audit_dir.mkdir(parents=True, exist_ok=True)
            with self.log_path(when).open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        return entry

    def recent_for_dataset(self, dataset_id: str, version: str, limit: int = 20) -> list[dict[str, Any]]:
        if not self.audit_dir.is_dir():
            return []
        entries: list[dict[str, Any]] = []
        for path in sorted(self.audit_dir.glob("audit-*.jsonl")):
            try:
                lines = path.read_text(encoding="utf-8").splitlines()
            except OSError:
                continue
            for line in lines:
                if not line.strip():
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if item.get("dataset_id") == dataset_id and item.get("version") == version:
                    entries.append(
                        {
                            "timestamp": item.get("timestamp"),
                            "event": item.get("event"),
                            "action": item.get("action"),
                            "allowed": item.get("allowed"),
                            "reason_codes": item.get("reason_codes", []),
                            "manifest_sha256": item.get("manifest_sha256"),
                        }
                    )
        return entries[-limit:]
