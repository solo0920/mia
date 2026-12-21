# Design

## Context

- 動機與範圍見 `proposal.md`；行為契約見 `specs/local-tracker-spool/spec.md` 與 `specs/tracker-phi-artifact-gate/spec.md`。
- Foundation 已歸檔並提供 `backend/ai_platform/canonical.py`、`schema_validator.py`、`domain.py` 與 schema bundle；其中已有純契約函式 `sanitize_telemetry`、`validate_tracker_event`、`validate_event_sequence`、`plan_event_sync`、`check_spool_capacity`、`validate_artifact_privacy_gate`，但沒有任何可落盤的 tracker／spool／staging runtime。
- 既有 `backend/training/`、`backend/governance/`、FastAPI 與 Electron 均不依賴此 runtime；MLflow 延後且第一版不安裝；本 change 不引入 Worker／Job 控制平面或 Evaluation Center。

## Goals / Non-Goals

**Goals:**

- 實作可實際使用的 `Tracker` interface 與 LocalTracker SQLite WAL append-only event spool，具原子寫入、crash recovery、損壞偵測、容量不足明確失敗與冪等同步書籤。
- 實作 TelemetrySanitizer 強制白名單閘門與受控本機 artifact staging，確保 PHI／路徑／未核准類型不會被持久化或外流。
- 保持 Foundation schema 與 validator 的 additive-only 相容性，所有 runtime 行為以 stdlib 實作並以測試驗證；不更動既有訓練與服務行為。

**Non-Goals:**

- 不實作 TrainingJob／TrainingRun 控制平面、Worker API、lease／fencing 或正式 ArtifactRecord；這些留给 `add-execution-manifest`。
- 不安裝 MLflow、不新增 SQLite 之外資料庫、不建立 FastAPI router、不新增 UI、不修改既有 `backend/training/preprocess.py` 或 baseline 行為。
- LocalTracker 不維護 Experiment Registry／Run 狀態機的正式真相來源，只記錄事件與同步書籤。

## Decisions

### 1. Runtime 模組與資料目錄

- 新增 `backend/ai_platform/tracker/` 套件：
  - `interface.py`：`Tracker` Protocol／ABC 與 `TrackerError`（結構化錯誤碼）。
  - `sanitizer.py`：runtime TelemetrySanitizer adapter，呼叫 Foundation `domain.sanitize_telemetry` 並支援 additive `tags_logged` 白名單。
  - `spool.py`：SQLite WAL event spool（LocalTracker）。
  - `staging.py`：`LocalArtifactStager`。
- 資料根目錄沿用 `MIA_DATA_ROOT`／預設 `<workspace>/var/mia-data`，存放於 `ai-platform/tracker/<spool-name>/events.sqlite3`、`ai-platform/staging/<staging-id>/`；路徑可由建構參數注入以便測試。所有目錄建立時套用安全權限（不跟隨 symlink 到 root 外）。
- 不新增資料庫套件：直接使用 Python stdlib `sqlite3`；不引入 alembic／SQLAlchemy。

### 2. SQLite WAL schema 與原子寫入

- 初始化 `PRAGMA journal_mode=WAL`、`PRAGMA synchronous=FULL`、`PRAGMA foreign_keys=ON`；每次事件寫入在 `BEGIN IMMEDIATE` 交易中完成，建立 schema 版本表 `spool_meta(schema_version, created_at)`。
- 主要資料表：
  - `events(run_id, sequence_number, event_id UNIQUE, event_type, timestamp, payload_json, payload_hash, created_at, PRIMARY KEY(run_id, sequence_number))`
  - `sync_bookmarks(event_id PRIMARY KEY, synced_at)`（不刪除事件；只記錄同步成功，保持 append-only）
  - `spool_errors(id INTEGER PRIMARY KEY, timestamp, code, detail)`（僅錯誤碼與非 PHI 說明）
- 寫入前先以 Foundation canonical JSON 計算 `payload_hash`，並用 `domain.validate_tracker_event` + sanitizer 驗證；寫入時在同交易檢查 sequence 接續與 event_id 唯一。交易失敗 rollback，不留下半寫入列。
- 磁碟容量：每次寫入前可注入 `capacity_probe`（預設 `shutil.disk_usage` 加上 configurable reserve bytes）；不足或 SQLite 丟出 `database or disk is full` 類錯誤時回傳 `SPOOL_CAPACITY_EXCEEDED`／`SPOOL_WRITE_FAILED`，並寫入 `spool_errors`（不覆蓋既有 events）。此為本機容量保護，不承諾跨檔案系統原子配額。

### 3. Crash recovery、損壞偵測與同步計畫

- 開啟既有 spool 時驗證 schema_version、走訪 events 檢查 sequence 連續性、event_id 唯一與 payload_hash；若發現 SQLite 損壞或資料列 hash 不符，回傳 `SPOOL_CORRUPTED`／`EVENT_PAYLOAD_HASH_MISMATCH` 且不自動刪除或修補資料，保留錯誤紀錄。
- 交易提交成功才算寫入成功；程序崩潰在提交前不會留下事件，提交後事件與 sequence 可由 SQLite WAL 復原。測試以關閉／重開連線、刻意在交易前模擬中斷，以及注入容量錯誤驗證。
- `get_pending_events(run_id=None)` 回傳 events 中尚未出现在 `sync_bookmarks` 的事件（依 run_id、sequence_number 排序）；`mark_synced(event_ids)` 在交易中 upsert bookmarks，重複標記為 idempotent。`tracking_status` 以 Foundation `validate_tracking_status_transition` 驗證；本 change 只提供 helper 與事件／書籤狀態，正式 TrainingRun 欄位由 change 2 的 control plane 持有。
- 新增 additive schema 擴充：`trackerEvent.event_type` 加入 `tags_logged`，`TRACKER_PAYLOAD_ALLOWLIST` 加入結構化 tags 白名單（`dataset_snapshot_id`、`execution_manifest_id`、`model_name`、`code_bundle_hash`、`template_id`）；更新 Foundation 測試維持 paper exercise 通過。

### 4. TelemetrySanitizer runtime

- LocalTracker 的每次寫入都先經過 `sanitize_telemetry`；任何 `PHI_GATE_REJECTED` 轉為 `TrackerError`，錯誤只含 event_type／key 名稱／finding code，不包含值。Sanitizer 拒絕自由文字 notes 類 key 與 PHI 類 key，pattern scan 僅為輔助；文件明確說明不保證清除所有 PHI。
- `set_tags` 只接受上述白名單 key 與簡單型別；不合法立即拒絕，不寫入 spool。為避免重複邏輯，LocalTracker 與 stager 皆透過同一 sanitizer／validator。

### 5. LocalArtifactStager

- 建構子接收 staging root、可選 `capacity_probe`、max artifact size 與 policy（artifact types／extensions／privacy defaults 使用 Foundation `domain` 常數）。
- Staging 流程：
  1. 驗證來源檔案位於呼叫端提供的 approved run workspace root（resolve 後不得逃逸、不得 symlink 到外部），拒絕絕對路徑、`..` 與反斜線。
  2. 以 `.tmp-<uuid>` 在 staging 目錄建立暫存檔，逐塊複製同時計算 SHA-256／size；超過上限或容量不足立即失敗。
  3. 檢查 Foundation `validate_artifact_privacy_gate`（類型、白名單副檔名、大小、checkpoint 必須 restricted）；通過後 fsync 暫存檔、atomic `os.replace` 成 `<staging_id>/<filename>`，並寫入 stager metadata JSON（artifact_id、artifact_type、filename、sha256、size_bytes、relative path、created_at）。
  4. 成功後由 LocalTracker 寫入 `artifact_staged` 事件（payload 只放 artifact_id、artifact_type、size_bytes）；metadata 標示 `staged`，不建立正式 ArtifactRecord 或 available 狀態。
- 任何失敗清理 `.tmp` 檔並回傳結構化錯誤；若 rename 後 metadata 寫入失敗，移除 final staged 檔並記錄錯誤，不留下看似成功 artifact。

### 6. 測試與文件

- 單元測試使用 `tmp_path` 建立 spool／staging，注入時間與容量探針；測試 WAL reopen、sequence／hash 損壞偵測、磁碟滿、重複 event_id、同步冪等、tracking_status 非法轉移、tags 白名單、PHI 拒絕不echo值、artifact 路徑／symlink／類型／大小／privacy／中斷清理。
- 新增 `docs/ai-platform-tracker.md` 說明 API、資料目錄、備份、損壞處理與 PHI Gate 能力邊界；更新 schema／domain 測試（Foundation paper exercise 不需重寫資料）。
- 不修改既有 `backend/requirements*.txt`、`package.json`、`backend/training/`、`backend/server/`、Electron 或既有 OpenSpec changes。

## Risks / Trade-offs

- **[SQLite 單寫入者競爭]** → 以 `BEGIN IMMEDIATE`、短交易與 process-level lock 序列化；第一版單機／單 Worker 足夠，未來多 Worker 再評估伺服器資料庫。
- **[磁碟滿偵測非完美]** → 寫入前容量探針加上 SQLite 錯誤轉譯雙重防護；任何錯誤都回報失敗並保留已提交事件。
- **[PHI pattern scan 有假陽性／假陰性]** → 白名單優先且拒絕任何未知 key；pattern 僅輔助；文件不宣稱保證清除 PHI。
- **[Staging 不是正式 registry]** → metadata 明確標示 staged；正式 ArtifactRecord 由 change 2 雙重 fencing 流程產生，避免雙重真相。
- **[Additive schema 擴充需維持舊契約]** → 只新增 `tags_logged` enum 與白名單 key，不改既有欄位語意；執行既有 Foundation 測試與新測試確認 paper exercise／schema coverage 通過。

## Migration Plan

1. 先確認 Foundation tests 通過；新增 tracker 套件與 schema／domain additive 擴充，不動既有資料。
2. 建立 spool／staging 目錄於 MIA data root；首次開啟自動建立 schema（spool_meta schema_version=1）。舊資料無需 migrate。
3. 回滾：移除新增 `backend/ai_platform/tracker/`、測試與文件，還原 additive schema／domain 變更；已建立的 runtime spool／staging 目錄可保留或依 runbook 清除，不影響既有治理資料。

## Open Questions

- 無阻擋設計的未知項。Spool 保留期限、staging 配額與壓縮策略可在後續運維文件中以設定預設值處理，不改變本 change 的介面或行為契約。
