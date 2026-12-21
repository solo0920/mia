# MIA AI Platform Tracker 與 Event Spool 使用說明

本文件說明 `backend/ai_platform/tracker/` 的 runtime 邊界：`LocalTracker`（SQLite WAL
event spool）、`TelemetrySanitizer`（PHI Gate adapter）與 `LocalArtifactStager`（受控本機
artifact staging）。本 change 只提供事件緩衝、同步書籤與暫存 artifact；**不安裝 MLflow**、
不新增任何 pip／npm 依賴（僅使用 Python stdlib），也不建立 Experiment Registry、TrainingJob
控制平面、Worker API、UI 或正式 ArtifactRecord。

## 1. 資料目錄約定

- 資料根目錄優先順序：建構參數 `data_root` → 環境變數 `MIA_DATA_ROOT` → 預設
  `<workspace>/var/mia-data`（`var/` 已被 `.gitignore` 忽略）。
- Spool：`<data_root>/ai-platform/tracker/<spool-name>/events.sqlite3`。也可直接傳入
  `spool_path` 指向測試或既有 SQLite 檔案。
- Staging：`<data_root>/ai-platform/staging/<staging-id>/`，內含 staged 檔案、
  `metadata.json`，失敗時可能留有 `error.json`。
- 目錄建立時套用 `0700` 權限；staged 檔案與 metadata 為 `0600`。Stager 僅接受位於呼叫端
  核准 `workspace_root` 內的相對來源路徑。

## 2. Tracker API

`backend.ai_platform.tracker` 匯出：

- `Tracker`：可替換的 Protocol（`start_run`、`log_params`、`log_metrics`、`set_tags`、
  `log_artifact`、`end_run`）。
- `TrackerError`：結構化錯誤，含 `.code`、`.message`、`.to_dict()`；訊息不得包含原始
  telemetry 值。
- `TelemetrySanitizer`／`sanitize_telemetry`：Foundation 白名單的 runtime adapter。
- `LocalTracker`：SQLite WAL event spool。
- `LocalArtifactStager`：受控本機 staging。
- `next_tracking_status`／`validate_tracking_status_transition`：`tracking_status` 狀態轉移
  helper（`local_only → pending → synced | failed`、`failed → pending`；`synced` 不可倒退）。

`LocalTracker` 方法皆回傳剛寫入的 tracker event（包含 UUID v5 `event_id`、`run_id`、每 Run
從 1 開始連續遞增的 `sequence_number`、`event_type`、`timestamp`、sanitized `payload` 與
canonical SHA-256 `payload_hash`）：

```python
tracker = LocalTracker(spool_name="demo", data_root=Path("/tmp/mia-data-demo"))
tracker.start_run("RUN-0001", attempt=1, execution_manifest_id="EM-0001")
tracker.log_params("RUN-0001", {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42})
tracker.log_metrics("RUN-0001", {"epoch": 12, "train_loss": 0.6931, "validation_accuracy": 0.5})
tracker.set_tags("RUN-0001", {"model_name": "EEGNet", "execution_manifest_id": "EM-0001"})
tracker.log_artifact("RUN-0001", artifact_id="ART-0002", artifact_type="metrics", size_bytes=128)
tracker.end_run("RUN-0001", status="completed")
events = tracker.get_events("RUN-0001")
tracker.close()
```

同步與狀態查詢：

- `get_pending_events(run_id=None)`：只回傳尚未出現在 `sync_bookmarks` 的事件，依
  `run_id`、`sequence_number` 排序。
- `mark_synced(event_ids, synced_at=None)`：以交易 upsert 書籤；重複標記同一 `event_id`
  為冪等，不刪除事件、不重複寫入事件。
- `get_synced_event_ids()`、`list_errors()`、`validate_integrity()`。
- `next_tracking_status(current, next_status)`：非法轉移拋出 `TrackerError`
  （`TRACKING_STATUS_TRANSITION_INVALID`）。

`LocalTracker` 只提供事件寫入、讀取、同步書籤與狀態 helper，不提供 Experiment／Model
Registry 或 UI 查詢功能。

### 建立／重開 spool 範例（可執行）

```bash
.venv/bin/python - <<'PY'
import tempfile
from pathlib import Path
from backend.ai_platform.tracker import LocalTracker

with tempfile.TemporaryDirectory(prefix="mia-tracker-doc-") as tmp:
    spool = Path(tmp) / "ai-platform" / "tracker" / "demo" / "events.sqlite3"
    tracker = LocalTracker(spool)
    tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
    tracker.log_params("RUN-0001", {"batch_size": 16, "seed": 7})
    tracker.log_metrics("RUN-0001", {"epoch": 1, "train_loss": 0.5})
    tracker.close()

    reopened = LocalTracker(spool)
    events = reopened.get_events("RUN-0001")
    assert [e["sequence_number"] for e in events] == [1, 2, 3]
    next_event = reopened.end_run("RUN-0001", timestamp="2026-12-20T01:03:00Z")
    assert next_event["sequence_number"] == 4
    print("reopened events:", [e["event_type"] for e in reopened.get_events("RUN-0001")])
    reopened.close()
PY
```

## 3. SQLite WAL、耐久性、備份與損壞處理

- 連線初始化設定 `PRAGMA journal_mode=WAL`、`PRAGMA synchronous=FULL`、
  `PRAGMA foreign_keys=ON`；schema 版本記錄在 `spool_meta(schema_version=1)`。
- 每次事件寫入都在 `BEGIN IMMEDIATE` 交易中完成；交易提交成功才回報成功。交易失敗會
  rollback，不留下半寫入事件。已提交事件在關閉／重開或 WAL 恢復後保留，下一個
  `sequence_number` 接續。
- 開啟既有 spool 與讀取事件時驗證：`schema_version`、每 Run sequence 連續性、`event_id`
  唯一、payload 可解析且 `payload_hash == canonical_hash(payload)`、event schema 與
  sanitizer 白名單。
- 偵測到 SQLite 檔案損壞回傳 `SPOOL_CORRUPTED`；資料列被竄改而 hash 不符回傳
  `EVENT_PAYLOAD_HASH_MISMATCH`；sequence 跳號回傳 `EVENT_SEQUENCE_GAP`。系統**不會自動修補
  或刪除**損壞資料。
- 錯誤紀錄：可用時寫入 `spool_errors(timestamp, code, detail)`，僅含錯誤碼與非 PHI 技術
  說明；SQLite 檔案本身無法寫入時退回同目錄 `errors.jsonl`。詳見 `tracker.list_errors()`
  或 SQLite 查詢。
- 備份：建議先 `tracker.close()`（或讓 WAL checkpoint 完成）再複製整個 spool 目錄
  （包含可能存在的 `events.sqlite3-wal` 與 `events.sqlite3-shm`），或使用 Python
  `sqlite3` 的 `Connection.backup()`；不要在運行中直接只複製主檔而忽略 WAL。
- 損壞處理 runbook：停止寫入 → 保留原始 `events.sqlite3*`、`errors.jsonl` 與錯誤紀錄供
  調查 → 由最近備份還原或建立新的 spool 名稱 → 不要手動刪除單筆事件或改寫 hash 假裝正常。

## 4. 容量與寫入失敗

- 寫入前可注入 `capacity_probe`（預設 `shutil.disk_usage`）並可加上 `reserve_bytes`；
  Foundation `check_spool_capacity` 不足時回傳 `SPOOL_CAPACITY_EXCEEDED`。
- SQLite 回報 `database or disk is full` 類錯誤時轉譯為 `SPOOL_CAPACITY_EXCEEDED`；其他
  fsync／交易／SQLite 寫入錯誤轉譯為 `SPOOL_WRITE_FAILED`。
- 所有失敗都明確回報並嘗試記錄於 `spool_errors`，不得靜默丟棄事件或誤報成功；先前已提交
  事件保持完整，失敗交易不留半寫入列。
- 此為本機容量保護，不承諾跨檔案系統的原子配額。

## 5. Artifact Staging 行為

`LocalArtifactStager(staging_root, tracker=None, capacity_probe=None, max_size_bytes=...)`
提供受控本機 staging，**不是正式 ArtifactRecord 登錄**：

1. 來源必須是相對於呼叫端核准 `workspace_root`（建構子或 `stage(..., workspace_root=...)`）
   的安全路徑；拒絕絕對路徑、`~`、反斜線、`.`／`..`、未核准 workspace，以及 resolve 後
   逃逸 workspace 的 symlink（`UNSAFE_PATH`／`ARTIFACT_PATH_DENIED`）。
2. 先檢查 artifact type（`domain.ARTIFACT_ALLOWED_EXTENSIONS`）、副檔名白名單、大小上限、
   原始 EDF／DICOM 禁止與 Foundation privacy Gate；checkpoint／model artifact 必須為
   `restricted` 且 `restricted_governance`（否則 `ARTIFACT_PRIVACY_POLICY_VIOLATION` 或
   `ARTIFACT_ACCESS_POLICY_VIOLATION`）。
3. 以 `.tmp-<uuid>` 逐塊寫入、串流計算 SHA-256 與大小並 fsync，再以
   `os.replace` 原子 rename 成 `<staging-id>/<filename>`，最後寫入 `metadata.json`。
4. 成功 metadata 只標示 `status="staged"`／`staging_status="staged"`／
   `record_kind="staged_artifact"`，包含 `artifact_id`、`artifact_type`、`filename`、
   `sha256`、`size_bytes`、`relative_path`、`created_at`；**不標示 `available`，也不建立
   正式 MIA `ArtifactRecord`**。正式登錄與 fencing 留待 `add-execution-manifest`。
5. 若提供 `tracker` 與 `run_id`，成功後透過 LocalTracker 記錄 `artifact_staged` 事件，payload
   僅含白名單欄位 `artifact_id`、`artifact_type`、`size_bytes`。事件寫入失敗會移除已 staged
   檔案與 metadata。
6. 任何寫入、容量、hash、政策、rename、metadata 或事件失敗都清理暫存檔與最終檔（若已
   rename），並在 staging 目錄寫入 `error.json`（僅錯誤碼、型別、檔名與時間，非 PHI）；既有
   staged artifacts 不受影響。

### Staging 範例（可執行）

```bash
.venv/bin/python - <<'PY'
import hashlib
import tempfile
from pathlib import Path
from backend.ai_platform.tracker import LocalArtifactStager, LocalTracker, TrackerError

with tempfile.TemporaryDirectory(prefix="mia-staging-doc-") as tmp:
    root = Path(tmp)
    workspace = root / "workspace"
    workspace.mkdir()
    content = b'{"balanced_accuracy": 0.8}'
    (workspace / "metrics.json").write_bytes(content)
    (workspace / "raw.edf").write_bytes(b"EDF")

    tracker = LocalTracker(root / "spool.sqlite3")
    tracker.start_run("RUN-0001", timestamp="2026-12-20T01:00:00Z")
    stager = LocalArtifactStager(root / "staging", tracker=tracker)
    staged = stager.stage(
        "metrics.json",
        artifact_type="metrics",
        workspace_root=workspace,
        run_id="RUN-0001",
    )
    assert staged["sha256"] == hashlib.sha256(content).hexdigest()
    assert staged["status"] == "staged"
    assert tracker.get_events("RUN-0001")[-1]["event_type"] == "artifact_staged"
    try:
        stager.stage("raw.edf", artifact_type="metrics", workspace_root=workspace)
    except TrackerError as exc:
        assert exc.code == "ARTIFACT_EXTENSION_NOT_ALLOWED"
    print("staged:", staged["artifact_id"], staged["sha256"])
    tracker.close()
PY
```

## 6. PHI Gate 能力上限

- `TelemetrySanitizer` 採白名單優先：只允許 Foundation `TRACKER_PAYLOAD_ALLOWLIST`
  定義的結構化欄位（含 additive `tags_logged` 的 `dataset_snapshot_id`、
  `execution_manifest_id`、`model_name`、`code_bundle_hash`、`template_id`），並限制型別、
  長度，拒絕自由文字 notes 類 key、PHI 類 key 與未允許 key，錯誤一律為
  `PHI_GATE_REJECTED` 且不回印原值。
- Pattern scan（email、URL、SSN、標記式 ID／姓名／DOB、長數字）僅為**輔助**防線，存在
  假陽性與假陰性；**不宣稱也無法保證清除所有 PHI**。任何新欄位都應先更新白名單與契約測試，
  不得把自由文字或未知來源內容塞入 payload。
- `set_tags` 僅接受結構化白名單；`{"notes": "..."}` 或含 patient ID 的 tag 會拒絕且不寫入
  事件。
- Artifact 的隱私風險仍依賴來源限制、privacy／access policy 與人工審核；模型權重、圖表與
  報告不得因通過 pattern scan 就被視為去識別化或可公開。原始 EDF／DICOM 永遠不得透過
  stager 上傳。

## 7. 邊界與不做的事

- 不安裝、不匯入、不呼叫 MLflow；未來 MLflow adapter 為另一個 change。
- 不新增 pip／npm 依賴、不新增資料庫套件（僅 stdlib `sqlite3`、`hashlib`、`pathlib`）。
- 不修改既有 `backend/training/`、`backend/governance/`、`backend/server/`、Electron 與
  baseline 流程。
- 不建立 TrainingJob／TrainingRun 控制平面、Worker API、lease／fencing、正式
  ArtifactRecord、Snapshot 物化、Evaluation Center 或 UI。

## 8. 完整整合範例與執行結果

以下命令在獨立暫存資料夾 (`mktemp -d`) 執行完整 LocalTracker + TelemetrySanitizer +
LocalArtifactStager 流程：多事件、同步重試、staging 成功與失敗。

```bash
DEMO_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mia-tracker-integration.XXXXXX")" .venv/bin/python - <<'PY'
import hashlib
import json
import os
from pathlib import Path

from backend.ai_platform import domain
from backend.ai_platform.canonical import canonical_hash
from backend.ai_platform.tracker import LocalArtifactStager, LocalTracker, TrackerError

root = Path(os.environ["DEMO_DIR"])
spool = root / "ai-platform" / "tracker" / "demo" / "events.sqlite3"
workspace = root / "workspace"
workspace.mkdir()
content = b'{"balanced_accuracy": 0.83, "macro_f1": 0.82}\n'
(workspace / "metrics.json").write_bytes(content)
(workspace / "raw.edf").write_bytes(b"EDF")

tracker = LocalTracker(spool)
tracker.start_run("RUN-0001", attempt=1, execution_manifest_id="EM-0001", timestamp="2026-12-20T01:00:00Z")
tracker.log_params("RUN-0001", {"batch_size": 32, "learning_rate": 0.001, "epochs": 12, "seed": 42}, timestamp="2026-12-20T01:01:00Z")
tracker.log_metrics("RUN-0001", {"epoch": 12, "balanced_accuracy": 0.83, "macro_f1": 0.82}, timestamp="2026-12-20T01:02:00Z")
tracker.set_tags("RUN-0001", {"model_name": "EEGNet", "execution_manifest_id": "EM-0001"}, timestamp="2026-12-20T01:03:00Z")

stager = LocalArtifactStager(
    root / "staging",
    tracker=tracker,
    artifact_id_factory=lambda: "ART-0420",
    clock=lambda: "2026-12-20T01:04:00Z",
)
staged = stager.stage("metrics.json", artifact_type="metrics", workspace_root=workspace, run_id="RUN-0001")
tracker.end_run("RUN-0001", status="completed", timestamp="2026-12-20T01:05:00Z")

events = tracker.get_events("RUN-0001")
for event in events:
    domain.validate_tracker_event(event)
    assert event["payload_hash"] == canonical_hash(event["payload"])
assert [event["sequence_number"] for event in events] == [1, 2, 3, 4, 5, 6]
assert [event["event_type"] for event in events] == [
    "run_started", "params_logged", "metrics_logged", "tags_logged", "artifact_staged", "run_finished"
]
assert events[4]["payload"] == {
    "artifact_id": "ART-0420", "artifact_type": "metrics", "size_bytes": len(content)
}

pending_counts = [len(tracker.get_pending_events())]
first_two = tracker.get_pending_events()[:2]
tracker.mark_synced([event["event_id"] for event in first_two])
pending_counts.append(len(tracker.get_pending_events()))
tracker.mark_synced([first_two[0]["event_id"]])  # 冪等重試
pending_counts.append(len(tracker.get_pending_events()))
tracker.mark_synced([event["event_id"] for event in tracker.get_pending_events()])
pending_counts.append(len(tracker.get_pending_events()))
assert pending_counts == [6, 4, 4, 0]

error_codes = []
for bad_source in ("raw.edf", "../evil.json"):
    try:
        stager.stage(bad_source, artifact_type="metrics", workspace_root=workspace, run_id="RUN-0001")
    except TrackerError as exc:
        error_codes.append(exc.code)
assert error_codes == ["ARTIFACT_EXTENSION_NOT_ALLOWED", "UNSAFE_PATH"]

staged_path = Path(staged["staged_path"])
staged_hash = hashlib.sha256(staged_path.read_bytes()).hexdigest()
metadata = json.loads(Path(staged["metadata_path"]).read_text(encoding="utf-8"))
assert staged_hash == staged["sha256"] == hashlib.sha256(content).hexdigest()
assert metadata["status"] == "staged" and "available" not in json.dumps(metadata).lower()

print("events:", [event["event_type"] for event in events])
print("sequences:", [event["sequence_number"] for event in events])
print("pending_counts:", pending_counts)
print("artifact_staged_payload:", events[4]["payload"])
print("staged_hash:", staged_hash)
print("staged_size:", staged["size_bytes"])
print("metadata_status:", metadata["status"])
print("error_codes:", error_codes)
tracker.close()
PY
```

實際執行結果（2026-12-20）：

```text
events: ['run_started', 'params_logged', 'metrics_logged', 'tags_logged', 'artifact_staged', 'run_finished']
sequences: [1, 2, 3, 4, 5, 6]
pending_counts: [6, 4, 4, 0]
artifact_staged_payload: {'artifact_id': 'ART-0420', 'artifact_type': 'metrics', 'size_bytes': 46}
staged_hash: 407795cd63ea7c72058e7929971372a09979fff9158b7be1f9f12cb632d335ef
staged_size: 46
metadata_status: staged
error_codes: ['ARTIFACT_EXTENSION_NOT_ALLOWED', 'UNSAFE_PATH']
```
