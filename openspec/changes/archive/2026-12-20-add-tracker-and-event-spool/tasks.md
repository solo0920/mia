# Tasks

## 1. Tracker Interface、Additive Schema 與 TelemetrySanitizer

- [x] 1.1 新增 `backend/ai_platform/tracker/` 套件骨架、`Tracker` protocol／interface 與結構化 `TrackerError`；以 additive-only 方式在 schema bundle 與 `domain.py` 加入 `tags_logged` 事件與結構化 tags 白名單，更新 schema／domain 測試並確認既有 Foundation paper exercise 測試仍通過；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_foundation.py backend/tests/test_ai_platform_tracker.py -q`
- [x] 1.2 實作 TelemetrySanitizer runtime adapter，將 Foundation 白名單、型別限制、PHI 類 key／自由文字拒絕與 pattern 輔助掃描套用到所有 event／tags 寫入，錯誤只回傳代碼且不回印原值；撰寫拒絕與合法案例測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "sanitizer or tags"`

## 2. LocalTracker SQLite WAL Event Spool

- [x] 2.1 以 stdlib `sqlite3` 實作 LocalTracker spool（WAL、`synchronous=FULL`、`BEGIN IMMEDIATE`、schema version、events／sync_bookmarks tables），實作 `start_run`／`log_params`／`log_metrics`／`set_tags`／`log_artifact`／`end_run` 與原子 append；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "spool or append or sequence or duplicate"`
- [x] 2.2 實作 event payload 驗證、canonical payload_hash、重複 `event_id` 拒絕、容量探針／SQLite 磁碟滿轉譯（`SPOOL_CAPACITY_EXCEEDED`／`SPOOL_WRITE_FAILED`）、spool 損壞偵測與非 PHI 錯誤紀錄；撰寫注入故障測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "capacity or corruption or hash"`
- [x] 2.3 實作關閉／重開與 crash recovery 行為（已提交事件保留、sequence 接續、未提交交易不產生半寫入事件），撰寫重開與 WAL 恢復測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "recovery or reopen"`

## 3. 同步計畫、Tracking Status 與 Artifact Staging

- [x] 3.1 實作 `get_pending_events()`／`mark_synced()` 冪等書籤與 `tracking_status` 狀態轉移 helper（`local_only → pending → synced | failed`、`failed → pending`），提供事件查詢與非法轉移拒絕測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "sync or tracking"`
- [x] 3.2 實作 `LocalArtifactStager`：核准 workspace 路徑驗證（拒絕絕對路徑／`..`／symlink 越界）、temp 寫入、串流 SHA-256／大小、artifact type／副檔名／大小／privacy Gate、atomic rename、temp 清理與 error metadata；撰寫路徑穿越、原始 EDF／DICOM、checkpoint 權限、寫入失敗清理測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "stager or artifact"`
- [x] 3.3 將成功 staging 透過 LocalTracker 記錄 `artifact_staged` 事件（payload 僅白名單欄位），確認 metadata 只標示 staged 且不建立正式 ArtifactRecord；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_tracker.py -q -k "artifact_staged or staging event"`

## 4. 文件與能力邊界

- [x] 4.1 新增 `docs/ai-platform-tracker.md`，說明 tracker API、資料目錄、SQLite WAL／備份／損壞處理、容量錯誤、staging 行為、PHI Gate 能力上限（不宣稱保證清除 PHI）與不安裝 MLflow 的邊界；驗證：依文件命令建立／重開 spool 與 staging 範例可執行
- [x] 4.2 檢查新模組不依賴 MLflow 或其他新套件、未修改既有 `backend/training/`、`backend/server/`、`src/`、requirements 與 package.json；驗證：`git status --short` 與 `.venv/bin/python -c "import backend.ai_platform.tracker"` 檢查，無新依賴

## 5. 整合與回歸驗證

- [x] 5.1 執行完整後端測試與新增 tracker tests，確認既有 Foundation、Governance、EEG-DICOM、PACS、training、server 測試不退化；驗證：`.venv/bin/python -m pytest backend/tests -q`
- [x] 5.2 以獨立暫存資料夾跑一次完整 LocalTracker + Sanitizer + LocalArtifactStager 範例（多事件、同步重試、staging 成功／失敗）並記錄結果於文件；驗證：範例命令成功且 spool 事件驗證、staged hash 與 error code 符合文件

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 LocalTracker／TelemetrySanitizer／Artifact Gate 的契約實作、SQLite WAL crash recovery 與容量／損壞測試、staging 安全測試、文件與完整回歸結果，確認可進入 `add-execution-manifest`
