# Proposal

## Why

`add-ai-platform-foundation` 已歸檔並提供 Tracker／LocalTracker event spool、TelemetrySanitizer 與 Artifact Gate 的 pure contracts，但目前 `backend/ai_platform` 只有 validator 與紙上演練，沒有任何可實際落盤的執行追蹤 runtime。若直接進行 Training Job 控制平面或 MLflow 整合，事件與 artifact 將沒有可靠的離線緩衝、崩潰復原與 PHI 強制閘門；因此下一個 change 先實作本地 append-only event spool、artifact staging 與 telemetry 白名單強制機制，全程不依賴 MLflow。

## What Changes

- **Tracker interface 與 LocalTracker**：新增可替換的 `Tracker` interface 及以 SQLite WAL 實作的 `LocalTracker`，提供 `start_run`、`log_params`、`log_metrics`、`set_tags`、`log_artifact`、`end_run` 語意；事件包含 UUID `event_id`、MIA `run_id`、每 Run 連續 `sequence_number`、`event_type`、`timestamp`、canonical `payload_hash` 與 sanitized payload；磁碟不足、寫入失敗、檔案損壞或 sequence gap 必須明確失敗並保留錯誤紀錄，不得靜默丟棄。
- **Crash recovery 與同步語意**：實作原子交易與落盤確認、重啟後 sequence 復原、未完成事件保留、以 `event_id` 冪等的同步計畫（只回傳尚未同步事件）與 `tracking_status` 狀態轉移檢查；LocalTracker 只作為 event spool／artifact staging，不建立第二套 Experiment Registry，也不啟動 MLflow。
- **TelemetrySanitizer runtime**：以 Foundation 的白名單優先政策實作強制 telemetry 閘門（payload key 白名單、型別限制、PHI 類 key／自由文字拒絕、pattern scan 輔助且不回印原值）；新增 `tags_logged` 事件類型的 additive schema 擴充與結構化 tags 白名單。
- **Artifact staging 與 Artifact Gate**：新增受控本機 staging 目錄，將候選 artifact 先寫入暫存名稱、計算 SHA-256／大小、通過 artifact 類型／副檔名／大小／來源 workspace／privacy 分類檢查後，以原子 rename 進入 staging；拒絕任意路徑、原始 EDF／DICOM 與未核准 checkpoint 權限，並發出 `artifact_staged` 事件；正式 ArtifactRecord 登錄與 fencing 留待 `add-execution-manifest`。
- **文件與測試**：新增 LocalTracker／PHI Gate 使用與限制文件，以及涵蓋 SQLite WAL 復原、磁碟滿、損壞偵測、冪等同步、telemetry 拒絕與 artifact staging 的單元／整合測試；不修改既有 `backend/training/`、`backend/governance/`、`backend/server/`、Electron 或依賴檔。
- **不在本 change 範圍**：MLflow adapter／UI、TrainingJob／TrainingRun 控制平面、Worker API、Snapshot 物化、Evaluation Center、PostgreSQL／MinIO／Redis、任何前端 UI 或既有 baseline 訓練流程改造。

## Capabilities

### New Capabilities

- `local-tracker-spool`: 可替換 Tracker interface 與 LocalTracker append-only SQLite WAL event spool、crash recovery、事件順序／payload hash 驗證、冪等同步計畫與 `tracking_status` 狀態契約。
- `tracker-phi-artifact-gate`: TelemetrySanitizer 白名單強制閘門、PHI 拒絕與不回印政策，以及受控本機 artifact staging 與 privacy／路徑／類型 Gate。

### Modified Capabilities

（無；Foundation 的 contract capabilities 不變，`tags_logged` 僅為 additive schema 擴充。）

## Impact

- 新增 `backend/ai_platform/tracker/` runtime 模組（Tracker interface、LocalTracker、event spool、artifact staging、sanitizer adapter）與 `backend/tests/test_ai_platform_tracker.py`；additive 更新 schema bundle 與 `backend/ai_platform/domain.py` 的 event／allowlist 定義。
- 新增 `docs/ai-platform-tracker.md`；新增 `.gitignore` 或 runtime 資料目錄約定以隔離 spool／staging 檔案（以 MIA data root 為準）。
- 僅使用 Python stdlib（`sqlite3`、`hashlib`、`pathlib`）；不新增 pip／npm 依賴，不安裝 MLflow，不建立新服務或 UI。
- 後續 `add-execution-manifest` 會消費本 change 的 LocalTracker／staging API，實作 Job／Run、Worker lease／fencing 與正式 ArtifactRecord 登錄。
