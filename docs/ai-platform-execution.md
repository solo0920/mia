# MIA AI Platform 執行控制平面與 Worker 使用說明

本文件說明 `add-execution-manifest` 的實際 runtime：Snapshot 建立／物化／驗證／training projection、SQLite 控制平面與 ExecutionManifest、Job／Run／lease／fencing、Artifact Registry、FastAPI `/api/v1/ai/...` endpoints、manifest-driven EEGNet 訓練、單一 x570 Worker 與 Docker 隔離。既有 `/health`、`/updates/*`、`/api/v1/datasets`、`/api/v1/eeg/analyze` 與 `backend/training/train.py` 行為不變。

## 1. 資料目錄與本機控制平面

所有 runtime 狀態位於 MIA data root（`MIA_DATA_ROOT`，預設 `<workspace>/var/mia-data`）下的 `ai-platform/`：

| 路徑 | 用途 |
| --- | --- |
| `ai-platform/control-plane.sqlite3` | SQLite 控制平面（WAL、`synchronous=FULL`、`BEGIN IMMEDIATE`） |
| `ai-platform/snapshots/<SNAP-ID>/files/` | Snapshot 唯讀物化檔案（檔案 `0444`、目錄 `0555`） |
| `ai-platform/snapshots/<SNAP-ID>/manifest.json` | Immutable canonical `DatasetSnapshot` |
| `ai-platform/snapshots/<SNAP-ID>/status.json` | 獨立 governance eligibility／lifecycle status record |
| `ai-platform/snapshots/<SNAP-ID>/quality-report.json` | MNE header 產生的 quality report（canonical JSON） |
| `ai-platform/snapshots/<SNAP-ID>/label-spec.json`／`preprocessing-spec.json` | 建立 Snapshot 時綁定的宣告式 spec |
| `ai-platform/snapshots/<SNAP-ID>/materialization.json` | 物化紀錄（manifest hash、每檔 size／mtime_ns） |
| `ai-platform/staging/` | 物化 staging 與失敗清理區（atomic rename 前） |
| `ai-platform/model-specs/`、`ai-platform/projections/` | 唯讀 model spec 文件與 training projection 文件 |
| `ai-platform/artifacts/` | 正式 `ArtifactRecord` 內容（僅經受控流程寫入） |
| `ai-platform/tracker/` | LocalTracker SQLite event spool（每個 run 一個 spool） |
| `ai-platform/workers/` | Worker 執行 workspace／暫存 lock |

控制平面不引入 PostgreSQL、MinIO、Redis 或 MLflow。SQLite schema 使用 `schema_meta`（`schema_version`）與 `PRAGMA user_version`；v1 為執行控制平面基準，Evaluation Center 的 v2 為 additive migration，開啟時會冪等地補齊缺少的控制平面 tables，不降級已存在的 v2。交易全部使用 `BEGIN IMMEDIATE`，例外 rollback；重開 SQLite 後 snapshots、status、manifests、jobs、runs、leases、fencing token 與 audit chain 均保留。

## 2. Snapshot 建立、Pseudonym 邊界與品質報告

Snapshot 只能由已核准的治理資料集建立。建立流程重用 `GovernanceService.verify_and_gate()` 與 `read_for_use()` 重新驗證 approval／license／privacy 與來源檔 size／SHA-256，再以 Foundation `validate_dataset_snapshot` 驗證 split 洩漏、external overlap status、spec canonical hash 與 `snapshot_manifest_hash`。未核准（`GATE_DENIED`）、來源缺失（`SNAPSHOT_SOURCE_MISSING`）、hash 不符（`SNAPSHOT_FILE_HASH_MISMATCH`）或 split 洩漏（`SUBJECT_SPLIT_LEAKAGE`）都不會寫入正式 snapshot 或目錄。

### 2.1 Pseudonym 邊界

- 來源 subject（例如 `S001`）依 deterministic 排序映射為 `dataset_id:SUBJ-NNNN`（可用 `--pseudonym-namespace` 指定 namespace）。Snapshot 對外 `file_manifest.path` 只使用 `SUBJ-NNNN/<recording>.edf`。
- `source_path` 只存在 immutable Snapshot 的治理紀錄與控制平面內部，不得出現在 `trainingWorkerProjection`、Worker API 回應或 Training container 掛載。
- Paper exercise 的 `eegmmidb@1.0.0` 對照：`S001..S006` → train、`S007..S008` → validation、`S009..S010` → test（`eegmmidb:SUBJ-0001..0010`）。對照表留在 MIA Governance，不進 Worker projection。

### 2.2 建立 Snapshot（CLI）

準備 `label-spec.json`、`preprocessing-spec.json` 與 `split.json`（`train`／`validation`／`test`／`external_test` subject 清單）：

```json
{
  "train": ["S001", "S002", "S003", "S004", "S005", "S006"],
  "validation": ["S007", "S008"],
  "test": ["S009", "S010"],
  "external_test": []
}
```

```bash
.venv/bin/python -m backend.ai_platform.snapshots \
  --data-root var/mia-data \
  create \
  --dataset-id eegmmidb --version 1.0.0 \
  --label-spec-file label-spec.json \
  --preprocessing-spec-file preprocessing-spec.json \
  --split-file split.json \
  --timestamp 2026-12-21T00:00:00Z
```

建立後會產生 `SNAP-NNNN`、canonical `snapshot_manifest_hash`、`quality-report.json`（channels、sfreq、samples、duration、annotation totals；MNE 讀 header）與獨立 `active`／`approved` status，並寫入 `snapshot_created` audit。狀態分離：`update-status --governance-eligibility revoked` 只修改 status 檔與 DB，不變更 immutable snapshot 內容或 hash；後續建立 manifest 或 projection 會以 `GOVERNANCE_ELIGIBILITY_DENIED` 拒絕。

```bash
.venv/bin/python -m backend.ai_platform.snapshots --data-root var/mia-data \
  get --snapshot-id SNAP-0001
.venv/bin/python -m backend.ai_platform.snapshots --data-root var/mia-data \
  update-status --snapshot-id SNAP-0001 \
  --governance-eligibility revoked --reason "reviewer revoked"
```

## 3. 唯讀物化、快速檢查與全量驗證

```bash
.venv/bin/python -m backend.ai_platform.snapshots --data-root var/mia-data \
  materialize --snapshot-id SNAP-0001
.venv/bin/python -m backend.ai_platform.snapshots --data-root var/mia-data \
  verify --snapshot-id SNAP-0001 --mode quick
.venv/bin/python -m backend.ai_platform.snapshots --data-root var/mia-data \
  verify --snapshot-id SNAP-0001 --mode full
```

- 物化先逐檔複製到 `ai-platform/staging/`，重新計算 SHA-256 與 size，再以 atomic rename 放入 `snapshots/<SNAP-ID>/files/`；檔案設為 `0444`、子目錄與 `files/` 根設為 `0555`。原始 raw data 不被修改。
- **快速檢查（quick）**：驗證 manifest hash、安全相對路徑（拒絕絕對路徑／`..`／symlink）、檔案存在、size 與 `materialization.json` 記錄的 `mtime_ns`。Quick check 只是變更偵測，**不是**密碼學完整性證明。
- Quick check 發現異常時會拒絕使用（`SNAPSHOT_MATERIALIZATION_ANOMALY` 或全量 hash 失敗 `SNAPSHOT_FILE_HASH_MISMATCH`），並自動執行全量 SHA-256；audit 會記錄 `snapshot_full_verify_triggered` 與 `snapshot_verify_failed`。修正或重建需 `materialize --force`。
- **全量確認性驗證（full）**：`verify --mode full` 或 `SnapshotService.verify_for_confirmatory(snapshot_id)` 對所有使用檔案重算完整 SHA-256 並比對 manifest 與 size；正式評鑑前必須使用此入口。即使攻擊者保留 size／mtime，full verify 仍會偵測內容替換。
- Snapshot 建立、物化、驗證成功／失敗與 status 更新都會寫入 hash-chained audit；訊息與 audit 不含 PHI 原值或秘密。

## 4. Training Worker Projection 與 Access Guard

```bash
.venv/bin/python -m backend.ai_platform.snapshots --data-root var/mia-data \
  projection --manifest-id EM-0001
```

`trainingWorkerProjection` 只含 train／validation subject keys、這些 subject 的檔案清單（path／subject_id／size／sha256）與唯讀 mounts（`/data/snapshot/train`、`/data/snapshot/validation`）。序列化結果不含 test／external_test subject、檔名、hash、`source_path` 或來源路徑，也不含 snapshot root。

Access guard（`SnapshotService.authorize_training_access`，CLI `access-check`）每次查詢目前 snapshot status，並拒絕 direct test path、`source_path`、`..`、絕對路徑、空字串、symlink／解析後越界與內容 hash 不符，統一回傳 `TRAINING_ACCESS_DENIED` 並寫入 `training_access_granted`／`training_access_denied` audit（只記路徑 hash，不記被拒路徑原文）。

## 5. 驗證命令（Snapshot 章節）

```bash
.venv/bin/python -m pytest backend/tests/test_ai_platform_snapshots.py -q -k "create or status"
.venv/bin/python -m pytest backend/tests/test_ai_platform_snapshots.py -q -k "materialize or verify or read_only"
.venv/bin/python -m pytest backend/tests/test_ai_platform_snapshots.py -q -k "projection or access"
```

## 6. ExecutionManifest 與控制平面 API

ExecutionManifest 建立時重驗 snapshot 為 `active`／`approved`、label／preprocessing spec hash、model spec 文件與 hash，以及 preprocessing MNE 版本與 manifest `environment.mne_version` 一致；不合規輸入回傳 `GOVERNANCE_ELIGIBILITY_DENIED`、`ENVIRONMENT_SPEC_MISMATCH`、`MANIFEST_HASH_MISMATCH` 等結構化錯誤，不建立 manifest。Model spec 文件存於 `ai-platform/model-specs/<model_spec_id>.json`，Worker 只能經 API 取得唯讀文件。

控制平面（`backend/ai_platform/control_plane.py`）schema v1 包含 `snapshots`、`snapshot_status`、`snapshot_specs`、`execution_manifests`、`model_specs`、`training_projections`、`jobs`、`runs`、`leases`、`workers`、`artifact_uploads`、`artifact_records`、`audit_entries`。Job claim 在單一 `BEGIN IMMEDIATE` 交易內選取 queued Job、建立 lease／遞增 per-job `fencing_token`、建立新 Run（保留 `attempt_count`／`run_ids`）並轉為 leased；舊世代 token 的 heartbeat／Run update／artifact authorize／finalize 均拒絕。Lease 到期由 lazy sweep 回收，Run 保留為 `aborted`（`exit_reason=WORKER_LOST`）、Job 轉 `expired`，可經 retry API／CLI 重新排入佇列（受 manifest `retry_policy.max_attempts` 限制）。

Retry CLI：

```bash
.venv/bin/python -m backend.ai_platform.control_plane --store var/mia-data/ai-platform/control-plane.sqlite3 \
  retry-job --job-id JOB-0001 --actor operator --reason worker_lost_recovery
.venv/bin/python -m backend.ai_platform.control_plane --store var/mia-data/ai-platform/control-plane.sqlite3 \
  audit-verify
```

### 6.1 API 認證與第一版 Worker 憑證

- 所有 `/api/v1/ai/...` endpoints（含既有 Evaluation endpoints）沿用 `MIA_BACKEND_API_TOKEN` Bearer token 驗證；未帶或錯誤 token 回傳 HTTP 401，不執行任何狀態變更，也不洩漏 token 或內部路徑。未設定 token 時維持與既有後端相同的開發模式。
- **第一版 Worker 憑證**：沿用既有 Bearer token 加上已註冊的 `worker_id` 與 `credential_fingerprint`（由 Worker 自行計算並在 `POST /api/v1/ai/workers/register` 登錄；不得傳送或儲存 token 原值）。`credential_fingerprint` 為 64 位 hex SHA-256。尚未實作 per-worker 憑證發放／輪替，留待 Foundation P1；此文件不宣稱已完成獨立憑證輪替。
- 錯誤回應統一為結構化 JSON：`{"ok": false, "code": "<CODE>", "message": "...", "detail": {"ok": false, "code": "<CODE>", "message": "..."}}`，訊息不含 secrets 或 PHI 原值。HTTP 對應：認證 401、權限／治理拒絕 403、找不到 404、衝突／hash／fencing 409、過大內容 413、其餘驗證 400。

### 6.2 Endpoint 一覽

| Method | Path | 用途 |
| --- | --- | --- |
| POST | `/api/v1/ai/workers/register` | Worker 註冊與 fingerprint |
| POST／GET | `/api/v1/ai/snapshots` | 建立／列出 Snapshot |
| GET | `/api/v1/ai/snapshots/{snapshot_id}` | Snapshot 與 status |
| GET／POST | `/api/v1/ai/snapshots/{snapshot_id}/status` | 查詢／更新治理資格（不改 snapshot hash） |
| POST | `/api/v1/ai/snapshots/{snapshot_id}/materialize` | 唯讀物化（`?force=true` 重建） |
| POST | `/api/v1/ai/snapshots/{snapshot_id}/verify?mode=quick\|full` | 快速／全量 SHA-256 驗證 |
| POST／GET | `/api/v1/ai/manifests` | 建立／列出 ExecutionManifest |
| GET | `/api/v1/ai/manifests/{manifest_id}` | 取得 manifest |
| POST | `/api/v1/ai/manifests/{manifest_id}/validate` | 重驗 manifest／snapshot status／spec |
| GET | `/api/v1/ai/manifests/{manifest_id}/model-spec` | 取得唯讀 model spec 文件 |
| POST | `/api/v1/ai/manifests/{manifest_id}/projection` | 產生 trainingWorkerProjection |
| GET | `/api/v1/ai/projections/{projection_id}` | 取得 projection |
| POST／GET | `/api/v1/ai/jobs` | 建立／列出 TrainingJob |
| POST | `/api/v1/ai/jobs/claim` | 原子 claim 並取得 lease／token／manifest／projection |
| GET | `/api/v1/ai/jobs/{job_id}` | 查詢 Job |
| POST | `/api/v1/ai/jobs/{job_id}/retry` | 重試 failed／expired Job |
| POST | `/api/v1/ai/leases/{lease_id}/heartbeat` | server-time heartbeat（延長 lease） |
| POST／GET | `/api/v1/ai/runs/{run_id}` | 更新／查詢 TrainingRun |
| POST | `/api/v1/ai/artifacts/authorize` | Artifact upload authorization |
| POST | `/api/v1/ai/artifacts/{upload_id}/upload` | multipart HTTP 上傳暫存 |
| POST | `/api/v1/ai/artifacts/{upload_id}/finalize` | 二次 fencing、atomic rename 與正式登錄 |
| GET | `/api/v1/ai/artifacts`／`/{artifact_id}` | 受控 metadata 查詢（restricted 回傳 403） |
| GET | `/api/v1/ai/audit/verify`、`/api/v1/ai/control-plane/audit/verify` | hash-chained audit 驗證 |

### 6.3 curl 範例（與 `test_ai_platform_api.py` 一致）

```bash
BASE=http://127.0.0.1:8787
AUTH="Authorization: Bearer ${MIA_BACKEND_API_TOKEN}"

curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/workers/register" \
  -d '{"worker_id":"x570-worker","display_name":"x570 GPU worker","device":"cuda","gpu_model":"RTX 5070 Ti","cpu_cores":8,"ram_gb":32,"credential_fingerprint":"<64-hex-sha256>"}'

curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/snapshots" \
  -d @snapshot-request.json
curl -sf -H "$AUTH" -X POST "$BASE/api/v1/ai/snapshots/SNAP-0001/materialize"
curl -sf -H "$AUTH" -X POST "$BASE/api/v1/ai/snapshots/SNAP-0001/verify?mode=full"

curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/manifests" -d @manifest-request.json
curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/jobs" -d '{"execution_manifest_id":"EM-0001"}'
curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/jobs/claim" -d '{"worker_id":"x570-worker","lease_seconds":60}'
curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/leases/LEASE-0001-0001/heartbeat" \
  -d '{"worker_id":"x570-worker","fencing_token":1,"lease_seconds":60}'
curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/runs/RUN-0001" \
  -d '{"worker_id":"x570-worker","lease_id":"LEASE-0001-0001","fencing_token":1,"status":"running"}'

curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/artifacts/authorize" \
  -d '{"worker_id":"x570-worker","run_id":"RUN-0001","lease_id":"LEASE-0001-0001","fencing_token":1,"artifact_type":"metrics","filename":"metrics.json","size_bytes":128}'
curl -sf -H "$AUTH" \
  -F worker_id=x570-worker -F lease_id=LEASE-0001-0001 -F fencing_token=1 \
  -F file=@metrics.json \
  "$BASE/api/v1/ai/artifacts/UPL-0001/upload"
curl -sf -H "$AUTH" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/artifacts/UPL-0001/finalize" \
  -d '{"schema_version":1,"upload_id":"UPL-0001","job_id":"JOB-0001","run_id":"RUN-0001","worker_id":"x570-worker","lease_id":"LEASE-0001-0001","fencing_token":1,"sha256":"<sha256>","size_bytes":128}'
curl -sf -H "$AUTH" "$BASE/api/v1/ai/audit/verify"
```

## 7. Artifact Registry、隱私政策與失敗清理

- **Authorization**：驗 active lease／目前 fencing token／worker_id／running Run／manifest `allowed_artifact_types`／安全檔名（拒絕 `/`、`\`、`..`、`.` 開頭）／副檔名白名單／大小上限／來源 workspace；授權具有 `expires_at`，回傳 `upload_id`、`lease_id`、`fencing_token`、`artifact_type`、`filename`、`max_size_bytes`、`expires_at`。
- **HTTP 上傳暫存**：`POST /artifacts/{upload_id}/upload` 以 multipart 串流寫入 `ai-platform/staging/artifacts/<UPL-ID>/`（邊收邊限制大小，超限即中止並清理），計算 SHA-256／size，建立 `pending_staging` 的 pending ArtifactRecord 與 audit `artifact_upload_pending_staging`。
- **Finalize 與二次 fencing**：`finalize` 驗請求的 job／run／worker／lease／token、staging 內容 hash／size（`ARTIFACT_HASH_MISMATCH`／`ARTIFACT_SIZE_MISMATCH`），在正式登錄前**再次**檢查 active lease／目前 token，通過後 atomic rename 到 `ai-platform/artifacts/<RUN-ID>/<ART-ID>/<filename>` 並將 ArtifactRecord 標記 `available`（`artifact_finalized` audit）。重複 finalize 相同內容為 idempotent，不新增紀錄；不同內容回 `ARTIFACT_ALREADY_FINALIZED`。
- **Privacy／Access policy**：Foundation `ARTIFACT_TYPE_PRIVACY_DEFAULTS` 強制 `checkpoint`／`model_artifact` 為 `privacy_class=restricted`、`access_policy=restricted_governance`；直接構造 relaxed 值會被 `ARTIFACT_PRIVACY_POLICY_VIOLATION`／`ARTIFACT_ACCESS_POLICY_VIOLATION` 拒絕。`GET /artifacts/{artifact_id}` 對 restricted artifact 回傳 HTTP 403／`ARTIFACT_ACCESS_DENIED`，不洩漏內容；API 只回傳 metadata，不提供一般 reviewer 內容下載。
- **Orphan／失敗清理**：lease 被接手、token 舊、hash 不符、授權過期或上傳中斷時，不會留下看似 available 的紀錄；pending ArtifactRecord 轉 `orphaned` 並可由 `cleanup_orphaned_uploads()` 清理暫存，已 available 的其他 artifacts 不受影響。所有 authorization／pending／finalize／拒絕／orphan 事件寫入 hash-chained audit（僅識別碼、hash、狀態與錯誤碼，不記內容或 PHI）。

### 7.1 主要錯誤碼

| 錯誤碼 | 意義 |
| --- | --- |
| `GATE_DENIED`／`GOVERNANCE_ELIGIBILITY_DENIED` | 治理閘門或 snapshot 資格拒絕 |
| `SUBJECT_SPLIT_LEAKAGE` | subject 跨 split 洩漏 |
| `SNAPSHOT_SOURCE_MISSING`／`SNAPSHOT_FILE_HASH_MISMATCH` | 來源缺失或建立／物化時 hash 不符 |
| `SNAPSHOT_MATERIALIZATION_ANOMALY`／`IMMUTABLE_RECORD_MODIFIED` | 快速檢查異常（已觸發全量驗證）／不可變紀錄被改 |
| `MANIFEST_HASH_MISMATCH`／`ENVIRONMENT_SPEC_MISMATCH` | manifest hash 不符／preprocessing 版本與環境不符 |
| `FENCING_TOKEN_REJECTED`／`LEASE_INACTIVE`／`LEASE_EXPIRED` | 舊世代或失效 lease 提交 |
| `RUN_STATE_TRANSITION_INVALID`／`JOB_STATE_TRANSITION_INVALID`／`JOB_RETRY_LIMIT_REACHED` | 狀態機或 retry 上限拒絕 |
| `TRAINING_ACCESS_DENIED` | projection 繞道存取（test／source／`..`／絕對路徑／symlink） |
| `INVALID_ARTIFACT_FILENAME`／`ARTIFACT_EXTENSION_NOT_ALLOWED`／`ARTIFACT_TOO_LARGE`／`ARTIFACT_TYPE_NOT_ALLOWED` | 上傳授權政策拒絕 |
| `ARTIFACT_HASH_MISMATCH`／`ARTIFACT_SIZE_MISMATCH`／`ARTIFACT_ORPHANED`／`ARTIFACT_ALREADY_FINALIZED` | finalize／orphan 狀態拒絕 |
| `ARTIFACT_PRIVACY_POLICY_VIOLATION`／`ARTIFACT_ACCESS_POLICY_VIOLATION`／`ARTIFACT_ACCESS_DENIED` | 隱私／存取政策拒絕 |
| `AUDIT_HASH_MISMATCH`／`AUDIT_PREV_HASH_MISMATCH`／`AUDIT_SEQUENCE_INVALID` | audit chain 竄改偵測 |

## 8. 驗證命令（API 與 Artifact 章節）

```bash
.venv/bin/python -m pytest backend/tests/test_ai_platform_artifacts.py -q
.venv/bin/python -m pytest backend/tests/test_ai_platform_control_plane.py -q
.venv/bin/python -m pytest backend/tests/test_ai_platform_api.py backend/tests/test_server.py -q
```

## 9. Worker Runtime、Container 隔離、Kill-worker 與模型輸出

### 9.1 Worker CLI 與流程

```bash
.venv/bin/python scripts/datasets/run_training_worker.py \
  --api-url http://127.0.0.1:8787 \
  --worker-id x570-worker \
  --device cpu --gpu-model "NVIDIA GeForce RTX 5070 Ti" \
  --data-root var/mia-data \
  --runtime docker \
  --image-digest "$(docker image inspect mia-worker:local --format '{{.Id}}')" \
  --training-device cpu \
  --heartbeat-interval 5 --lease-seconds 60 --once

# 或使用 x570 host 設定腳本
MIA_WORKER_API_URL=http://127.0.0.1:8787 scripts/run-training-worker-x570.sh
```

Worker 流程：以 `POST /workers/register` 註冊（fingerprint 由 `worker_id` 與既有 Bearer token 計算，不傳送 token 原值）→ 週期性 `jobs/claim` → 取得 manifest、projection 與 spec → 只從 materialized snapshot `files/` 複製 projection 列出的 train／validation 檔案到 per-job projection workspace（逐檔驗 size／SHA-256、拒絕 symlink 與 test／source path）→ `runs/{id}` 轉 running → 啟動 heartbeat thread 與 per-job training process／container → 成功後以 LocalTracker 寫 `run_started`／`params_logged`／`tags_logged`／`metrics_logged`，以 LocalArtifactStager 先 staging 每個輸出（`artifact_staged`），依序呼叫 artifact authorize、multipart HTTP upload、finalize（`artifact_registered`）→ Run completed → `run_finished`。API 不可用或 heartbeat 失效時 Worker 停止 training process、不寫 completed，回傳結構化錯誤。

### 9.2 Container 規格與 Dockerfile.worker

- `backend/Dockerfile.worker` 基於 pinned `pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime`、安裝既有 `requirements-server.txt`、建立非 root `mia`（UID 10001）、只包含必要 backend 模組，不新增 pip 依賴。
- Worker host 每個 Job 以獨立 `docker run` 啟動（`backend/ai_platform/container.py`）：
  - 只 bind mount projection 的 `train` → `/data/snapshot/train:ro`、`validation` → `/data/snapshot/validation:ro` 與 run output → `/work/output`（可寫）；**不**掛載 snapshot root、test／external_test、原始 Library、control-plane DB 或 Docker socket。
  - `--network none`、`--read-only`、`--user 10001:10001`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--pids-limit`、`--cpus`、`--memory`／`--memory-swap`、tmpfs `/tmp`；manifest `worker_requirements.device=cuda` 時加 `--gpus device=0` 並傳 GPU memory 上限；CPU 模式不要求 GPU。
  - `docker info` 失敗、image digest 不符或 `docker run` 無法建立時回傳 `WORKER_RUNTIME_UNAVAILABLE` 並拒絕執行，**不降級在 host 直接訓練**。
- 模型輸出（Worker 依 manifest policy 上傳為 ArtifactRecord）：
  - `fold-0.pt`／`weights.pt` → `checkpoint`（restricted／restricted_governance；`weights.pt` 為純 state_dict，Evaluation loader 可用 `torch.load(weights_only=True)` 載入）
  - `model_package_manifest.json`、`model_spec.json`、`preprocessing_state.json`、`model_card_stub.json` → `model_artifact`（restricted）
  - `metrics.json` → `metrics`（internal／project_reviewers）；只含 train／validation 自報與 `formal_test_metrics_included=false`、`test_metrics=null`，不含正式 test 指標
  - `training.log` → `log`；`environment.json` 記錄 manifest environment、實測環境與 deterministic flags（存於 run workspace）。
- Kill-worker／中斷行為：
  - SIGTERM／SIGINT：Worker handler 終止 training child／`docker rm -f` 容器、將 Run 標記 `aborted`（`exit_reason=WORKER_TERMINATED`）、移除 lock 檔，不留下有效 lease 心跳。
  - SIGKILL／process group kill：training child 與 Worker 同 process group 一併終止；control plane 於 lease 到期 lazy sweep 將 Run 保留為 `aborted`（`WORKER_LOST`）、Job `expired`；Worker 下次註冊清理 stale lock 與殘留 container；retry 建立新 Run／新 fencing token，不重用舊 Run artifacts。LocalArtifactStager 已 staged 的檔案與 metadata 保留在 `ai-platform/staging/worker/<RUN-ID>/` 供診斷，不靜默刪除。

### 9.3 x570 部署設定與隔離測試證據

```bash
# x570（repo root）
docker build -f backend/Dockerfile.worker -t mia-worker:local .
docker image inspect mia-worker:local --format '{{.Id}}'
.venv/bin/python -m pytest backend/tests/test_ai_platform_worker_isolation.py -q
```

實際 x570 執行環境與結果（2026-12-21）：
- Host：`x570`，`Linux x570 7.0.0-48-generic #48-Ubuntu SMP ... x86_64`，Docker `29.10.2`，GPU `NVIDIA GeForce RTX 5070 Ti`。
- Worker image：`mia-worker:local`，image digest `sha256:6946f0c08ef74ef82691821aa5bd190a2d4478f9d6745b56bb89fd0de2a8c637`。
- 隔離測試命令：`.venv/bin/python -m pytest backend/tests/test_ai_platform_worker_isolation.py -q` → `4 passed`。
- 測試容器內以 UID `10001` 執行、`--network none`；列出 `/data/snapshot` 只有 `train`／`validation`，讀取 train／validation 成功，讀取 test path、`../`、snapshot root、對外 host test 的 symlink、相對 symlink 皆失敗；train／validation 寫入失敗（唯讀）；`/proc/mounts` 無 test／snapshot root／docker.sock／control-plane 掛載；對外網路連線失敗。
- x570 上 PyTorch 2.4.1+cu121 image 對 RTX 5070 Ti（sm_120）不支援 GPU kernel，本垂直切片以 `--training-device cpu` 執行；manifest environment 必須記錄實測值（CPU fallback、實際 torch/mne 版本），不宣稱 GPU 訓練成功。

## 10. 驗證命令（Worker 章節）

```bash
.venv/bin/python -m pytest backend/tests/test_ai_platform_training_runner.py -q
.venv/bin/python -m pytest backend/tests/test_ai_platform_worker.py -q
.venv/bin/python -m pytest backend/tests/test_ai_platform_worker_isolation.py -q
```

## 11. x570 `eegmmidb@1.0.0` 垂直切片實跑紀錄

以下為 2026-12-21 於 x570 實際執行的 Snapshot → ExecutionManifest → projection → 單一 Worker Docker 訓練 → ArtifactRecord → audit verify 結果。最終 image digest：`sha256:6946f0c08ef74ef82691821aa5bd190a2d4478f9d6745b56bb89fd0de2a8c637`（`backend/Dockerfile.worker`，pinned `pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime`、非 root UID 10001）。

### 11.1 實際命令

```bash
# x570：建置 Worker image（含 backend/ai_platform、training、governance、eeg_dicom）
cd ~/projects/mia
docker build -f backend/Dockerfile.worker -t mia-worker:local .
IMG=$(docker image inspect mia-worker:local --format '{{.Id}}')

# 啟動 x570 本機控制平面 API（實際部署可用 docker compose／service）
MIA_DATA_ROOT=$PWD/var/mia-data MIA_BACKEND_API_TOKEN="$TOKEN" \
  .venv/bin/python -m uvicorn backend.server.app:app --host 127.0.0.1 --port 8799

BASE=http://127.0.0.1:8799
EV=var/mia-data/eegmmidb-execution
curl -sf -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/snapshots" -d @$EV/snapshot-request.json
curl -sf -H "Authorization: Bearer $TOKEN" -X POST "$BASE/api/v1/ai/snapshots/SNAP-0001/materialize"
curl -sf -H "Authorization: Bearer $TOKEN" -X POST "$BASE/api/v1/ai/snapshots/SNAP-0001/verify?mode=full"
curl -sf -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/manifests" -d @$EV/manifest-request.json
curl -sf -H "Authorization: Bearer $TOKEN" -X POST "$BASE/api/v1/ai/manifests/EM-0001/projection"
curl -sf -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -X POST "$BASE/api/v1/ai/jobs" -d '{"execution_manifest_id":"EM-0001","actor":"x570-e2e"}'

# 單一 Worker（host 端 CLI；每個 Job 由 host Docker 以 per-job container 執行）
.venv/bin/python scripts/datasets/run_training_worker.py \
  --api-url "$BASE" --token "$TOKEN" \
  --worker-id x570-worker --display-name "x570 training worker" \
  --device cpu --gpu-model "NVIDIA GeForce RTX 5070 Ti" \
  --data-root var/mia-data --runtime docker --image-digest "$IMG" \
  --training-device cpu --heartbeat-interval 5 --lease-seconds 60 --once

curl -sf -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/ai/audit/verify"
.venv/bin/python -m pytest backend/tests/test_ai_platform_worker_isolation.py -q
```

輸入：`label-spec.json`／`preprocessing-spec.json` 為 EEGMMIDB motor imagery run-conditioned 4 類（T0 rest skip、T1/T2 依 R04/R08/R12 與 R06/R10/R14 映射）、bandpass 1–40 Hz、resample 128 Hz、epoch 0.5–3.5 s（385 samples）、`fit_scope=train_only` normalization；`split` 為 train S001–S006、validation S007–S008、test S009–S010；model spec 為 EEGNet 64 channels／385 samples／4 classes、`training.epochs=1`、`batch_size=32`、`max_epochs_per_recording=2`。manifest environment 記錄容器實測 `pytorch_version=2.4.1+cu121`、`mne_version=1.13.2`、`cuda_runtime_version=12.1`、`cudnn_version=90100`、`container_digest` 與 `environment_lock_hash`；容器內 `cuda_available=false`，以 CPU 執行（不宣稱 GPU 訓練）。

### 11.2 實際結果

| 項目 | 結果 |
| --- | --- |
| Snapshot | `SNAP-0001`，status `active`／`approved`，60 個 EDF、10 位受試者；manifest hash `94f41dbc8f580411c8edc8953d760de5fabd43ee12753fe32c66c74d3bbcb36f`；quality report 60 recordings、annotation totals `T0=900, T1=454, T2=446`；materialize 60 files、`verify --mode full` 通過 |
| ExecutionManifest | `EM-0001`，hash `3f6c7260bd23efeb6d3417dfebe3fc1fed6d68874d563c6999063c26cbcdec47`；snapshot status／label／preprocessing／model spec／environment／MNE 版本重驗通過 |
| Training projection | `TP-0001` hash `6b37788ae30e902b8f3fca0925f68bbf8afec6dbca90248064aae12dbb2b311c`（claim 另建 `TP-0002`）；只含 6 train＋2 validation subjects、48 files、只讀 mounts；序列化不含 `SUBJ-0009`／`SUBJ-0010`／test path 或 `source_path` |
| Job／Run | `JOB-0001` `succeeded`、attempt_count=1、run_ids=`["RUN-0001"]`；`RUN-0001` `completed`、exit_reason `COMPLETED`、lease `LEASE-0001-0001`、fencing_token=1 |
| Artifacts | 8 筆 `ArtifactRecord` 全部 `available` 且 storage／run output SHA-256 相符：checkpoint `ART-0001 fold-0.pt`（`d3b5a9d4a0a17275c5d88834260c9514887e8965ba5a791c43fc48dfa84b76ff`）、`ART-0002 weights.pt`（`eeb659e955ed249edc7ffb53dbf5af1fba705f9c5e3ceda4dabb9ff0964584ec`）；model_artifact `ART-0005 model_package_manifest.json`（`0736385cb9ce1ec78e743f1e12fe03629f55af0488e0f65d5e368dde7aa6be88`）、`ART-0006 model_spec.json`、`ART-0007 preprocessing_state.json`、`ART-0008 model_card_stub.json`；metrics `ART-0003`、log `ART-0004`；checkpoint／model_artifact 皆 restricted／restricted_governance |
| 訓練輸出 | `metrics.json`：scope=`train_validation_self_report`、`formal_test_metrics_included=false`、`test_metrics=null`、train 72 epochs（四類各 18）、validation 24 epochs（四類各 6）、validation accuracy `0.291666...`、train_loss `1.46688...`；`preprocessing_state.json`：`fit_scope=train_only`、`frozen=true`、channel_count=64、trained on 72 epochs／36 files；`model_package_manifest.json` 與 Evaluation loader 相容欄位完整 |
| Container 測試隔離 | 實際掛載 `RUN-0001/input/train` 與 `validation` 的 probe container（UID 10001）：`/data/snapshot` 只有 `train`／`validation`，train／validation 可讀且 mount 為 `ro`；讀 test direct path、`../`、snapshot root host test path 全部 `FileNotFoundError`；`/proc/mounts` 無 test／snapshot root／docker.sock／control-plane 掛載 |
| 自動化隔離測試 | `.venv/bin/python -m pytest backend/tests/test_ai_platform_worker_isolation.py -q` → `4 passed` |
| Audit chain | `audit_verify`（API `/api/v1/ai/audit/verify` 與 control-plane CLI）`valid=true`、39 entries、head `bfb381698ec39084c457f2a9bcd8361ad3da80e38b69bc748b2c80101500b954` |

證據檔案留存於 x570 `var/mia-data/eegmmidb-execution/`：`snapshot-create.json`、`snapshot-materialize.json`、`snapshot-verify.json`、`manifest-create.json`、`projection-create.json`、`job-create.json`、`worker-run.json`、`vertical-slice-evidence.json`、`actual-container-isolation.json`、`isolation-test.txt`、`audit-verify.json`。
