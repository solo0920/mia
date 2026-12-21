# Design

## Context

- 動機與範圍見 `proposal.md`；行為契約見 `specs/` 的四個 capability specs。
- 依賴：Foundation 已歸檔的 contracts／validators（`backend/ai_platform/domain.py`、schema bundle）與 `add-tracker-and-event-spool` 的 LocalTracker／LocalArtifactStager。
- 既有架構：`backend/governance` 以檔案型 manifest／approval／license／lockfile／JSONL audit 運作，無 PostgreSQL；FastAPI 後端只有 datasets／analyze／updates／health；`backend/training/train.py` 為既有 baseline（`GovernanceService` gate + MNE + EEGNet + lineage），不改其既有行為；x570 以單一 backend Docker（PyTorch 2.4.1 CUDA 12.1 cuDNN 9 runtime base）運行。

## Goals / Non-Goals

**Goals:**

- 完成第一個可實際執行的 x570 單 Worker 訓練垂直切片：核准資料 → 不可變 Snapshot + 唯讀物化 → training projection（排除 test）→ ExecutionManifest → Job／Run／lease／fencing → manifest-driven EEGNet 訓練 → artifact staging／upload／ArtifactRecord → hash-chained audit。
- 以 SQLite 提供本機控制平面交易與狀態機，不引入 PostgreSQL／Redis／MinIO／MLflow 或新第三方依賴。
- 以 Docker 容器實際掛載隔離證明 training worker 讀不到 test；保留既有訓練程式與所有既有測試不退化。

**Non-Goals:**

- 不執行正式 test 評鑑或產生 EvaluationReport（留給 `add-evaluation-center`）；不建立 ModelVersion、Model Registry UI、Research Knowledge Base。
- 不支援多機分散式訓練、DDP、Ray、Kubernetes、多 Worker 競爭排程；第一版僅單一 x570 Worker 的 fencing／lease 契約與可重試流程。
- 不修改既有 `backend/training/train.py`、`preprocess.py`、`eegnet.py` 的既有 CLI 行為；新 runner 以獨立模組封裝；不更動既有 `/api/v1/datasets`、`/api/v1/eeg/analyze`、`/updates/*`、`/health` API 契約。

## Decisions

### 1. 本機資料佈局與控制平面 SQLite

- 資料根目錄：`MIA_DATA_ROOT`（預設 `<workspace>/var/mia-data`）；AI Platform 目錄 `ai-platform/`：
  - `control-plane.sqlite3`：控制平面（SQLite WAL、`synchronous=FULL`、交易使用 `BEGIN IMMEDIATE`，schema version table `schema_meta`）。
  - `snapshots/<SNAP-ID>/files/`：唯讀物化檔案（建立後設為唯讀權限，避免 Worker 修改）。
  - `snapshots/<SNAP-ID>/manifest.json`、`status.json`、`quality-report.json`（canonical JSON）。
  - `staging/`、`artifacts/`、`tracker/`（tracker 由 change 1 管理）、`audit`（亦可存 control-plane SQLite audit entries）。
- 控制平面 SQLite 表格（第一版 schema）：
  - `snapshots(snapshot_id, manifest_json, manifest_hash, created_at)`
  - `snapshot_status(snapshot_id, lifecycle_status, governance_eligibility, reason, updated_at)`
  - `execution_manifests(execution_manifest_id, manifest_json, manifest_hash, created_at)`
  - `jobs(job_id, manifest_id, snapshot_id, state, attempt_count, run_ids_json, timestamps)`
  - `runs(run_id, job_id, attempt, worker_id, lease_id, fencing_token, status, exit_reason, tracking_status, timestamps)`
  - `leases(lease_id, job_id, worker_id, fencing_token, state, expires_at, timestamps)`
  - `workers(worker_id, display_name, capabilities_json, credential_fingerprint, timestamps)`
  - `artifact_uploads(upload_id, job_id, run_id, worker_id, lease_id, fencing_token, artifact_type, filename, max_size, state, expires_at, staged_path, sha256, size_bytes)`
  - `artifact_records(artifact_id, run_id, record_json, created_at)`
  - `audit_entries(sequence, entry_json, entry_hash)`（append-only；使用 Foundation `build_audit_entry`／`validate_audit_chain` 邏輯）。
- 所有狀態轉移在同一個 SQLite 交易中更新對應列；不接受以檔案鎖模擬交易。此為第一版本機控制平面，不引入 PostgreSQL；未來多使用者／多主機再遷移。

### 2. Snapshot 建立、物化與 projection

- Snapshot 建立輸入（CLI／FastAPI）：來源治理 `dataset_id`／`version`、cohort 條件、label spec、preprocessing spec、model spec（僅引用 hash 或上傳文件存檔）、subject-level split 定義、pseudonym namespace。
- 流程重用 `GovernanceService.verify_and_gate()`／`read_for_use()` 驗證 approval／license／privacy 與來源 manifest，逐一重算來源檔 size/SHA-256；依 Foundation `domain.validate_dataset_snapshot` 驗證 split 洩漏、external overlap status、spec canonical hash 與 snapshot hash；以 MNE 讀 header 產生 quality report（channels、sfreq、samples、annotation 統計）並以 `quality_report_hash` 綁定。
- Pseudonymous subject map 由 governance 內部保存（不存進 snapshot file_manifest 以外的公開 projection）；pseudonym path 使用 `SUBJ-NNNN/<recording>.edf`，`source_path` 只留在 snapshot governance 記錄。
- 物化：先寫入 `staging` 再 atomic rename 到 snapshots 目錄，寫入 manifest／status JSON，設唯讀；`materialize` 每次檢查 manifest hash、安全路徑、size、mtime（可選全量 hash）；檢查異常立即拒絕並全量重驗或重新建立。`verify_for_confirmatory(snapshot_id)` 全量重算 SHA-256 供 change 3 使用。
- 狀態分離：`snapshot_status` 獨立於 immutable manifest；revoke／suspend／supersede 只改 status 並寫 audit；建立 manifest／evaluation 前重新查詢 status。
- `trainingWorkerProjection` 由 snapshot 的 train/validation 子集建立（僅 subject keys、files、read-only mounts）；提供 `validate_training_access()`；任何 test／external_test／source_path 不出現於 projection 或 API 回應。

### 3. ExecutionManifest 與模型／環境資料

- `ExecutionManifest` 輸入：snapshot id、project／experiment IDs、model spec（文件＋hash）、label／preprocessing hash、code bundle hash、git commit、environment、worker requirements、resource limits、timeout／retry／cancellation policy、network policy、artifact policy、approval ids、tracker config。
- Environment 由 worker／backend 實測填入（x570 讀 nvidia-smi／CUDA／torch 版本與 container digest；測試用 fixture 標記），不可用欄位保留處理政策（例如 CPU 模式），不偽造實測值；manifest validator 檢查 MNE spec 版本一致。
- Manifest 不可變，存於 SQLite + canonical JSON；建立時重驗 snapshot status。`model_spec.json` 以內容存於 snapshot／manifest metadata 的受控檔案（its hash 必須等於 manifest.model_spec_hash），worker 透過 API 取得唯讀文件；不把任意程式碼當 model spec。
- ExecutionManifest 只供 training；Evaluation Manifest 在 change 3 另行建立。

### 4. Job／Run／Lease／Fencing 控制平面

- Job 建立：`queued`，`attempt_count=0`，`run_ids=[]`；請求 claim 時在同一個 `BEGIN IMMEDIATE` 交易選取最舊 queued Job（或指定 job_id），建立 `LEASE-*`／遞增 `fencing_token`（per job，從 1 開始）、`TrainingRun` attempt=`attempt_count+1`、`state=leased`、append run_id，再回傳 lease、token、manifest、projection metadata。
- Worker heartbeat 只接受目前 active lease 且 token／worker 相符，並以 MIA server UTC 延長 `expires_at`；不信任 Worker 時鐘。控制平面在所有請求前 lazy sweep 過期 lease，將 leased／running Run 標記 `aborted`（exit_reason `WORKER_LOST`）與 Job `expired`（不覆蓋先前 Run）；可由 retry API／CLI 將 failed／expired Job 轉回 queued（attempt_count 不減，下次 claim 遞增 token）。
- Run 狀態更新（`running`／`completed`／`failed`／`aborted`）必須帶 lease_id／token／worker_id 並驗證；舊 token 回 `FENCING_TOKEN_REJECTED`；completed Run 不可再轉回。
- HTTP API 置於 `backend/server/ai_platform.py` 並在 `backend/server/app.py` include router，前綴 `/api/v1/ai`，沿用 `require_token`；錯誤以 `{"code","message"}` 格式，不回傳 secrets／PHI。第一版 Worker 認證以既有 `MIA_BACKEND_API_TOKEN` + `worker_id` 註冊與 credential_fingerprint 紀錄；per-worker 憑證發放／輪替留待 Foundation P1，不假稱已完成。
- Worker API endpoints（第一版）：worker register、jobs create/list/get/retry、jobs claim、leases heartbeat、runs update、artifacts authorize/upload/finalize/get、snapshots create/get/materialize、manifests create/get、audit verify；request/response JSON 符合 Foundation schema ID pattern，server_time 由控制平面提供。

### 5. Artifact Registry runtime

- Upload 流程（對應 Foundation `authorize_artifact_upload` → staging → second fencing → ArtifactRecord）：
  1. Worker 呼叫 authorize，傳 job／run／worker／lease／token／artifact_type／filename／size；控制平面驗 active lease、token、running Run、manifest policy、檔名／副檔名／大小／privacy defaults，建立 `artifact_uploads` pending authorization（含 expires_at）。
  2. Worker 以 multipart／chunk 上傳內容到控制平面暫存區（不假設共享檔案系統路徑；第一版單機 x570 仍是 HTTP 上傳到 backend 容器受控目錄），backend 邊收邊寫 temp 並限制大小。
  3. 控制平面計算 SHA-256／size、驗證內容與授權；建立 `pending_staging` 紀錄（狀態可追蹤）；**再次**在同交易（或立即前）驗 lease／token；atomic rename 到 artifacts 目錄並建立 `ArtifactRecord` status=`available`，記錄 privacy/access policy。任何失敗保留 pending／標記 `orphaned`，可清理 temp，不留下 available 假象。
  4. Worker 端亦先經 LocalArtifactStager 驗證與 staging（change 1）再上傳；正式記錄只存在控制平面。
- Checkpoint／model_artifact 只允許 restricted／restricted_governance；一般 reviewer API 拒絕內容讀取；audit 記錄 authorization、pending、available、failure／orphan（不記內容）。

### 6. Manifest-driven EEGNet training runner 與 Worker runtime

- 新增 `backend/ai_platform/training_runner.py`（呼叫端在 training container 內執行）：
  - 輸入：已驗證的 ExecutionManifest JSON、training projection 路徑（掛載在 `/data/snapshot/train`、`/data/snapshot/validation`）、label spec、preprocessing spec、model spec 文件再驗證 hash；不使用 snapshot test 資料。
  - 依 label spec 的 run-conditioned mapping 將 annotation 轉為 `task_labels`；依 preprocessing spec operators（bandpass／resample／epoch／normalization）以 MNE 實作；統計 normalization 參數僅由 train split fit 並寫入 `preprocessing_state.json`（凍結供 change 3 Evaluation 使用）；以固定 seed／deterministic flags 訓練既有 `backend/training/eegnet.py` 架構（不修改既有 baseline CLI）。
  - 輸出至受控 run workspace：`fold-*.pt`（state_dict + safe metadata）、`metrics.json`（訓練／validation 自報，僅供變更 3 的 self-report 比對，非正式 test）、`training.log`、`preprocessing_state.json`、`model_spec.json`、`model_card_stub.json`、`weights.pt`（state_dict）與 `model-package-manifest.json`（Foundation schema 欄位、template/source/environment hash）；不得輸出正式 test metrics。
- Worker CLI／entrypoint：`backend/ai_platform/worker.py` + `scripts/datasets/run_training_worker.py`。Worker 以 API 註冊、claim、heartbeat、取得 projection；每次 Job 啟動前在 host 上以 Docker 啟動 training container：
  - image：新增 `backend/Dockerfile.worker`（基於同一 PyTorch CUDA runtime、非 root、只含必要 backend 模組與 code bundle）；實際 image digest 記錄於 manifest／run；
  - container 只 bind mount projection 的 train／validation 物化目錄至唯讀路徑與 run output workspace 可寫，`--network none`、CPU／RAM／GPU 限制（依 manifest policy）；**不**掛載 snapshot root、test／external_test、原始 Library、control-plane DB 或 Docker socket；
  - Worker host 需要 Docker 權限（x570 既有 Docker 部署）；若 Docker unavailable 或容器隔離無法建立，Worker 拒絕執行 job 並回報 `WORKER_RUNTIME_UNAVAILABLE`，不降級在 host 直接訓練。
  - 隔離整合測試以實際 Docker 啟動 training container，嘗試讀取 test path、`../`、symlink、掛載探測皆失敗；測試在無 Docker 環境以 skip／明確環境需求呈現，x570 驗收以實際執行證據為準。
- Kill-worker：測試終止 worker process group 與 container，控制平面 lease 回收後保留 aborted Run；retry 建立新 Run／新 token；staged artifacts 不自動刪除且不會被當成新 Run 結果。

### 7. 相容性與既有訓練

- 新 runner 不修改既有 `backend/training/train.py`／`preprocess.py`／`eegnet.py` 的對外行為；既有 `test_training.py`、governance、EEG-DICOM、PACS、server 測試維持通過。
- 新增 FastAPI router 只在 app 中 include，不改既有路由；`MIA_BACKEND_API_TOKEN` 未設定時與既有開發模式一致，但 API 回應不得含 secrets。Docker compose 新增 worker service 或 worker CLI 文件；不改既有 backend service 的 volumes 與 healthcheck。

## Risks / Trade-offs

- **[Docker 掛載隔離依賴 host Docker 權限]** → Worker 以 host CLI 呼叫 per-job `docker run`，容器不掛 Docker socket；若無 Docker 則明確拒絕執行而非降級；隔離測試列為 x570 Gate。
- **[單一 SQLite 控制平面併發]** → WAL + `BEGIN IMMEDIATE` + 短交易；第一版只有單一 Worker，claim／fencing／lease 狀態均在交易中檢查；未來多 Worker 遷移 PostgreSQL 時保留相同 domain validators。
- **[HTTP artifact 上傳佔用後端空間]** → 串流寫入 temp 並在大小上限即中止、失敗清理；Artifact 內容保存於控制目錄，DB 只存 metadata／hash。
- **[Manifest-driven runner 與既有 preprocess 差異]** → 新 runner 以宣告式 spec 控制操作並以測試鎖定 label／normalization 行為；既有 baseline 不受影響；兩者行為差異寫入文件。
- **[x570 GPU 環境與編譯]** → 使用既有 PyTorch runtime base；environment 欄位實測記錄，不偽稱未量測值；確定性 flag 失敗時明確記錄並讓後續 Evaluation 判定。
- **[第一版 Worker 憑證較簡單]** → 沿用既有 API token + registered worker_id／credential fingerprint；per-worker 憑證輪替留待 Foundation P1，列入文件與 P1 待辦。

## Migration Plan

1. 前置：先套用 `add-tracker-and-event-spool`；本 change 新增 `ai-platform/` runtime 目錄與 control-plane SQLite schema version 1，既有資料不受影響。
2. 先在測試 workspace 以小型 synthetic EEG／governance fixture 驗證 snapshot、manifest、job、lease、artifact、container isolation、kill-worker；再於 x570 以 `eegmmidb@1.0.0` 跑第一個垂直切片。
3. 回滾：移除新模組／router mount／worker 設定並停用新 endpoints；既有 `backend/training`、governance、`var/mia-data/raw` 與既有請求不受影響；runtime 新目錄可保留供稽核或依 runbook 清理。

## Open Questions

- Per-worker credential 發放與輪替依 Foundation P1 留待後續，不阻擋本 change；第一版明確以既有 backend Bearer token + worker registration fingerprint 運作。
- Spool／snapshot／artifact 的長期 retention 與清理策略可在部署文件以設定值決定；不改變本 change 的狀態機或 API 契約。
