"""Local append-only experiment ledger (SQLite WAL, hash-chained).

This is a local equivalent for experiment tracking (params, metrics, study
events) without requiring MLflow. Every event stores ``prev_hash`` and
``event_hash = sha256(prev_hash + canonical_json(event))``; tampering is
detected by :meth:`ExperimentsLedger.verify`.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from typing import Any, Mapping

from ..errors import WorkbenchError
from .provenance import canonical_json, now_iso, sha256_text

_GENESIS = "0" * 64


class ExperimentsLedger:
    def __init__(self, data_root: Path | str) -> None:
        self.data_root = Path(data_root).expanduser().resolve()
        self.db_path = self.data_root / "pytorch-workbench" / "automation" / "ledger" / "events.sqlite3"
        self._lock = threading.RLock()
        self._ensure_schema()

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            self.db_path.parent.chmod(0o700)
        except OSError:
            pass
        connection = sqlite3.connect(str(self.db_path), timeout=30.0, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA busy_timeout=5000")
        return connection

    def _ensure_schema(self) -> None:
        with self._lock:
            connection = self._connect()
            try:
                connection.execute(
                    """
                    CREATE TABLE IF NOT EXISTS events (
                        seq INTEGER PRIMARY KEY AUTOINCREMENT,
                        timestamp TEXT NOT NULL,
                        run_id TEXT NOT NULL,
                        kind TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        prev_hash TEXT NOT NULL,
                        event_hash TEXT NOT NULL
                    )
                    """
                )
            except sqlite3.DatabaseError as exc:
                raise WorkbenchError("LEDGER_INTEGRITY_FAILED", f"實驗帳本初始化失敗：{exc}", 409) from exc
            finally:
                connection.close()

    def append(self, run_id: str, kind: str, payload: Mapping[str, Any] | None = None) -> dict[str, Any]:
        if not isinstance(run_id, str) or not run_id.strip() or len(run_id) > 128:
            raise WorkbenchError("VALIDATION_ERROR", "ledger runId 無效", 400)
        if not isinstance(kind, str) or not kind.strip() or len(kind) > 64:
            raise WorkbenchError("VALIDATION_ERROR", "ledger event kind 無效", 400)
        data = dict(payload or {})
        try:
            payload_json = canonical_json(data)
        except (TypeError, ValueError) as exc:
            raise WorkbenchError("VALIDATION_ERROR", f"ledger payload 無法序列化：{exc}", 400) from exc
        with self._lock:
            connection = self._connect()
            try:
                connection.execute("BEGIN IMMEDIATE")
                last = connection.execute(
                    "SELECT seq, event_hash FROM events ORDER BY seq DESC LIMIT 1"
                ).fetchone()
                seq = (int(last["seq"]) + 1) if last is not None else 1
                prev_hash = str(last["event_hash"]) if last is not None else _GENESIS
                timestamp = now_iso()
                body = {
                    "seq": seq,
                    "timestamp": timestamp,
                    "run_id": run_id.strip(),
                    "kind": kind.strip(),
                    "payload": data,
                }
                event_hash = sha256_text(prev_hash + canonical_json(body))
                connection.execute(
                    "INSERT INTO events (seq, timestamp, run_id, kind, payload_json, prev_hash, event_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (seq, timestamp, body["run_id"], body["kind"], payload_json, prev_hash, event_hash),
                )
                connection.execute("COMMIT")
                return {**body, "prevHash": prev_hash, "eventHash": event_hash}
            except sqlite3.DatabaseError as exc:
                try:
                    connection.execute("ROLLBACK")
                except sqlite3.DatabaseError:
                    pass
                raise WorkbenchError("LEDGER_WRITE_FAILED", f"無法寫入實驗帳本：{exc}", 409) from exc
            finally:
                connection.close()

    def _rows(self, run_id: str | None = None, kind: str | None = None) -> list[sqlite3.Row]:
        connection = self._connect()
        try:
            clauses: list[str] = []
            params: list[Any] = []
            if run_id is not None:
                clauses.append("run_id = ?")
                params.append(run_id)
            if kind is not None:
                clauses.append("kind = ?")
                params.append(kind)
            where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
            return list(
                connection.execute(
                    f"SELECT seq, timestamp, run_id, kind, payload_json, prev_hash, event_hash FROM events{where} ORDER BY seq ASC",
                    tuple(params),
                ).fetchall()
            )
        except sqlite3.DatabaseError as exc:
            raise WorkbenchError("LEDGER_INTEGRITY_FAILED", f"實驗帳本無法讀取：{exc}", 409) from exc
        finally:
            connection.close()

    def list_events(
        self,
        *,
        run_id: str | None = None,
        kind: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        if isinstance(limit, bool) or not isinstance(limit, int) or not (1 <= limit <= 5000):
            raise WorkbenchError("VALIDATION_ERROR", "limit 必須介於 1–5000", 400)
        rows = self._rows(run_id=run_id, kind=kind)
        events: list[dict[str, Any]] = []
        for row in rows[-limit:]:
            try:
                payload = json.loads(row["payload_json"])
            except json.JSONDecodeError as exc:
                raise WorkbenchError("LEDGER_INTEGRITY_FAILED", "實驗帳本 payload JSON 損壞", 409) from exc
            events.append(
                {
                    "seq": int(row["seq"]),
                    "timestamp": row["timestamp"],
                    "runId": row["run_id"],
                    "kind": row["kind"],
                    "payload": payload,
                    "prevHash": row["prev_hash"],
                    "eventHash": row["event_hash"],
                }
            )
        return events

    def verify(self) -> dict[str, Any]:
        rows = self._rows()
        previous = _GENESIS
        for index, row in enumerate(rows, start=1):
            try:
                payload = json.loads(row["payload_json"])
            except json.JSONDecodeError as exc:
                raise WorkbenchError("LEDGER_INTEGRITY_FAILED", "實驗帳本 payload JSON 損壞", 409) from exc
            body = {
                "seq": int(row["seq"]),
                "timestamp": row["timestamp"],
                "run_id": row["run_id"],
                "kind": row["kind"],
                "payload": payload,
            }
            expected = sha256_text(previous + canonical_json(body))
            if row["prev_hash"] != previous or row["event_hash"] != expected:
                raise WorkbenchError(
                    "LEDGER_INTEGRITY_FAILED",
                    f"實驗帳本 hash chain 驗證失敗（seq={row['seq']}）",
                    409,
                )
            if int(row["seq"]) != index:
                raise WorkbenchError("LEDGER_INTEGRITY_FAILED", "實驗帳本 seq 不連續", 409)
            previous = row["event_hash"]
        return {
            "valid": True,
            "eventCount": len(rows),
            "headHash": previous if rows else _GENESIS,
            "dbPath": str(self.db_path),
        }

    def summary(self) -> dict[str, Any]:
        rows = self._rows()
        counts: dict[str, int] = {}
        for row in rows:
            counts[str(row["kind"])] = counts.get(str(row["kind"]), 0) + 1
        head = str(rows[-1]["event_hash"]) if rows else _GENESIS
        return {
            "eventCount": len(rows),
            "countsByKind": counts,
            "headHash": head,
            "dbPath": str(self.db_path),
        }


__all__ = ["ExperimentsLedger"]
