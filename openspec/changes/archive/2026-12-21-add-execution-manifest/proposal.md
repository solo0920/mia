# Proposal

## Why

Foundation 已提供不可變 DatasetSnapshot／ExecutionManifest／TrainingJob／TrainingRun／Worker lease／fencing／ArtifactRecord 的 contracts 與紙上演練，`add-tracker-and-event-spool` 也將提供可落盤的 LocalTracker 與 artifact staging；但目前 MIA 仍只有 `backend/training/train.py` 的單機 gate＋lineage 流程，沒有真正的 Snapshot 物化、ExecutionManifest 控制平面、可重試 Job／Run 狀態、單一 x570 Worker 執行與受 fencing 保護的 artifact 登錄。這個 change 建立第一個可由 Worker 實際執行的 EEGMMIDB 訓練垂直切片，同時以 container 掛載隔離確保 Training Worker 結構上取不到 test data。

## What Changes

- **Snapshot 物化 runtime**：新增 Snapshot builder／materializer（CLI 與 FastAPI API），以既有核准的 `eegmmidb@1.0.0` governance dataset、宣告式 label／preprocessing spec 與 subject-level split 定義建立 immutable `DatasetSnapshot` 與獨立 `datasetSnapshotStatus`；建立時全量重算 SHA-256，物化到 MIA 控制之唯讀目錄（快檢查 manifest/path/size/mtime，正式確認性使用全量 hash），並產生 quality report；不修改原始 raw data。
- **Training projection 與角色隔離**：產生只含 train／validation subjects、檔案清單與唯讀 mounts 的 `trainingWorkerProjection`；projection 不含 test／external_test 的 subject、檔名、hash、`source_path` 或來源路徑；Access contract 拒絕任何繞道；實作環境（x570 Docker NVIDIA runtime）中 training container 只掛載 train／validation，並以自動測試證明嘗試讀取 test 路徑、`../`、symlink／掛載探測皆失敗。
- **ExecutionManifest 與控制平面**：新增 manifest builder／validator 與不可變 manifest 儲存；於本機 SQLite 控制平面（MIA data root 內，不引入 PostgreSQL）保存 Snapshot status、ExecutionManifest、TrainingJob、TrainingRun、lease、artifact upload 與 audit hash-chain entries；FastAPI 新增受既有 Bearer token 保護的 `/api/v1/ai/...` 端點。
- **TrainingJob／TrainingRun 與 Worker  lease／fencing**：實作 atomic job claim、attempt_count／run_ids、lease／fencing_token 單調遞增、server-time heartbeat、lease 過期回收、舊世代提交拒絕、失敗／aborted Run 永久保留與重試成新 Run；提供 single x570 Worker CLI，透過 API 領取 Job、執行 manifest 指定之訓練、回報 heartbeat／狀態／artifact，並以 kill-worker 測試驗證 aborted Run 與 retry。
- **Manifest-driven EEGNet 訓練**：Worker 依 approved training projection 執行 EEGMMIDB EEGNet baseline（宣告式 label 依 run 條件映射、MNE preprocessing spec、train-only frozen normalization state、固定 seed、CPU/GPU 可重現性環境記錄），輸出 checkpoint、metrics、log、model package（`weights.pt`、`model_spec.json`、`preprocessing_state.json`、`model_card_stub.json`、environment／template metadata）；不執行正式 test 評鑑。
- **Artifact upload 與登錄 runtime**：Worker 以 LocalTracker／Artifact staging 產生候選 artifact；控制平面實作 upload authorization → staging → 第二次 fencing token 檢查 → 正式 `ArtifactRecord` available／orphaned 狀態；強制隱私分類（checkpoint／model artifact restricted）、大小／類型／來源 workspace 白名單與 hash 驗證；所有關鍵操作寫入 hash-chained audit log。
- **不在本 change 範圍**：Evaluation Center、正式 test 評鑑、MLflow／Model Registry／Research Knowledge、Optuna、PostgreSQL／MinIO／Redis、跨機分散式訓練（DDP／Ray／K8s）、UI 新頁面、既有 `backend/training/train.py` 行為變更（以新 manifest-driven runner 封裝並保留既有測試）。

## Capabilities

### New Capabilities

- `snapshot-materialization`: 以治理閘門建立 immutable DatasetSnapshot、獨立 status、唯讀物化與驗證分級、training projection 與 test 隔離 access contract。
- `training-job-control-plane`: ExecutionManifest 建立與重驗、TrainingJob／TrainingRun 狀態機、Worker lease／fencing／heartbeat、SQLite 控制平面狀態與 hash-chained audit 記錄。
- `artifact-registry-runtime`: 受控 artifact upload authorization、staging／finalize 雙重 fencing、ArtifactRecord 狀態與 privacy／access／type 政策執行。
- `training-worker-runtime`: 單一 x570 Worker 執行入口、manifest-driven EEGMMIDB EEGNet 訓練、container 只掛載 train／validation 的隔離、artifact／model package 產出與 kill-worker 復原行為。

### Modified Capabilities

（無；本 change 實作新 runtime capabilities，不變更既有 Foundation contract 或 EEG／DICOM／PACS／Electron capability 行為。）

## Impact

- 新增 `backend/ai_platform/snapshots.py`（或模組目錄）、`control_plane.py`（SQLite schema／state transitions／audit）、`training_runner.py`、`worker.py`、`server/ai_platform.py`（FastAPI router）與 `scripts/datasets/run_training_worker.py`；擴充 `backend/server/app.py` 掛載 router（維持既有 API 相容）。
- 新增 `backend/tests/test_ai_platform_snapshots.py`、`test_ai_platform_control_plane.py`、`test_ai_platform_worker.py`、`test_ai_platform_api.py`、container 隔離整合測試；新增 `docs/ai-platform-execution.md`。
- 新增本機 runtime 資料目錄（snapshot、spool、staging、control-plane SQLite、audit）於 MIA data root；不新增第三方 Python 套件（沿用 stdlib sqlite3、MNE、PyTorch、FastAPI）；不啟動 PostgreSQL／MinIO／Redis。
- 衍生文件：FastAPI OpenAPI 自動新增 `/api/v1/ai/...`；既有 `/api/v1/datasets`、`/api/v1/eeg/analyze`、`/health`、`/updates/*` 行為不得退化。
- 對後續 change 的提供：`add-evaluation-center` 需要本 change 的 snapshot test split、ArtifactRegistry、ModelPackage、control-plane SQLite 與 audit stores。
