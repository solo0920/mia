# Tasks

## 1. Snapshot Builder、唯讀物化與 Training Projection

- [x] 1.1 新增 `backend/ai_platform/snapshots.py`（或模組目錄），重用 `GovernanceService` gate／manifest／approval／license 驗證與 Foundation snapshot validators，實作由核准資料集 + label／preprocessing spec + subject-level split 建立 immutable Snapshot、quality report、status record 與 canonical hash 儲存；撰寫未核准／hash 不符／subject 洩漏拒絕與成功建立測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_snapshots.py -q -k "create or status"`
- [x] 1.2 實作受控唯讀物化（staging → atomic rename、唯讀權限、manifest／status 持久化）、快速檢查（manifest／path／size／mtime）、異常觸發全量 SHA-256 與 confirmatory 全量驗證入口；撰寫檔案替換、mtime／size 異常、權限與唯讀測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_snapshots.py -q -k "materialize or verify or read_only"`
- [x] 1.3 實作 `trainingWorkerProjection` 產生器與 access guard（只含 train／validation、拒絕 test／source path／`..`／絕對路徑／symlink 越界），串接 snapshot status 查詢與 audit 寫入；撰寫 projection 洩漏與繞道存取測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_snapshots.py -q -k "projection or access"`
- [x] 1.4 撰寫 snapshot 操作文件段落（`docs/ai-platform-execution.md` 的 snapshot／materialization／projection 章節，含資料目錄、pseudonym 邊界與完整／快速驗證說明）；驗證：文件命令與測試入口一致

## 2. Control Plane SQLite、ExecutionManifest 與 Job／Run／Lease

- [x] 2.1 新增 `backend/ai_platform/control_plane.py`（SQLite WAL、schema version、migrations、snapshots／status／manifests／jobs／runs／leases／workers／artifacts／audit tables）與 MIA data root 目錄初始化；撰寫 schema migration、交易 rollback 與重開復原測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_control_plane.py -q -k "store or migration"`
- [x] 2.2 實作 ExecutionManifest builder／validator／不可變儲存（含 model spec 文件與 hash、environment 實測／fixture 擷取、snapshot status／spec version 重驗），撰寫有效建立與 revoked／hash／環境不符拒絕測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_control_plane.py -q -k "manifest"`
- [x] 2.3 實作 TrainingJob／TrainingRun 建立、原子 claim、lease／fencing token、server-time heartbeat、狀態轉移、lazy expiry sweep、retry API／CLI 與 attempt_count／run_ids 保留；撰寫狀態機、舊 token 拒絕、lease 到期與重試測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_control_plane.py -q -k "job or lease or fencing or retry"`
- [x] 2.4 實作 hash-chained audit store 與 audit verify 查詢，於 snapshot／manifest／lease／run／artifact 事件寫入並偵測竄改；撰寫 audit chain 測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_control_plane.py -q -k "audit"`

## 3. Artifact Registry 與 FastAPI Worker API

- [x] 3.1 實作 artifact upload authorization、HTTP 上傳暫存、hash／size 驗證、`pending_staging` 建立、二次 fencing 檢查、atomic artifact store 登錄為 `available` 與 orphan／失敗清理，串接 privacy／access policy 與 audit；撰寫 lease 接手、重複 finalize、hash 不符、checkpoint 限制與 orphan 測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_artifacts.py -q`
- [x] 3.2 新增 `backend/server/ai_platform.py` router 並在 `backend/server/app.py` include（prefix `/api/v1/ai`），沿用既有 `require_token`，實作 snapshot／manifest／job／claim／lease heartbeat／run update／artifact authorize／upload／finalize／get／audit verify endpoints 與結構化錯誤；撰寫 TestClient 認證／schema／錯誤碼測試與既有 API 回歸；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_api.py backend/tests/test_server.py -q`
- [x] 3.3 更新 `docs/ai-platform-execution.md` 的 API／artifact registry／錯誤碼／權限與第一版 Worker 憑證（既有 Bearer token + registered worker fingerprint）說明；驗證：文件中的 curl／CLI 範例與測試一致

## 4. Worker Runtime、Manifest-driven EEGNet 訓練與 Container 隔離

- [x] 4.1 新增 `backend/ai_platform/training_runner.py`，依 manifest／projection 執行宣告式 label run-conditioned mapping、preprocessing operators、train-only normalization 凍結、既有 EEGNet 訓練與 environment deterministic 記錄，輸出 checkpoint／metrics／log／preprocessing state／model package manifest 到受控 workspace；撰寫 label／normalization／hash／model package 與拒絕 test 存取測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_training_runner.py -q`
- [x] 4.2 新增 `backend/ai_platform/worker.py` 與 `scripts/datasets/run_training_worker.py`，實作註冊、claim、heartbeat、projection 取得、呼叫 LocalTracker／ArtifactStager、upload authorization／finalize、lease 失效中止與 SIGTERM／SIGKILL 清理；撰寫 Worker polling、staging／finalize、lease 失效與 process cleanup 測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_worker.py -q`
- [x] 4.3 新增 `backend/Dockerfile.worker`（pinned runtime、非 root）與 x570 worker 執行設定，Worker host 以 per-job `docker run` 僅掛載 train／validation 唯讀、`--network none`、CPU／RAM／GPU 限制，Docker 不可用時拒絕執行；撰寫 container spec 單元測試與實際 Docker 隔離整合測試（嘗試讀 test path／`../`／symlink／掛載探測皆失敗）；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_worker_isolation.py -q`（x570 需實際執行並記錄環境）
- [x] 4.4 撰寫 Worker／container／kill-worker／模型輸出格式與 x570 部署文件段落（`docs/ai-platform-execution.md`）；驗證：文件命令與實際 Docker 設定一致

## 5. 整合、x570 垂直切片與回歸

- [x] 5.1 以小型 fixture workspace 完成 Snapshot → Manifest → Job claim → lease token 1 中斷（aborted Run）→ retry token 2 completed → artifact upload／finalize → audit verify 的端到端整合測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_integration.py -q`
- [x] 5.2 於 x570 以 `eegmmidb@1.0.0` 建立實際 Snapshot／manifest／projection，執行單一 Worker 訓練並驗證 container 無法讀取 test、checkpoint／model package ArtifactRecord available 且 hash 相符、audit chain 有效；將實際命令與結果記錄於 `docs/ai-platform-execution.md`；驗證：實際 x570 指令成功且測試證據留存
- [x] 5.3 執行完整回歸：`.venv/bin/python -m pytest backend/tests -q`、既有前端測試（無前端變更仍需確認未退化）、`openspec validate add-execution-manifest --strict`，確認未新增 MLflow／PostgreSQL／MinIO／Redis 或第三方依賴且既有 training／governance／FastAPI 行為不變；驗證：上述命令全數通過

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 Snapshot 物化與 test 隔離證據、ExecutionManifest／Job／Run／lease／fencing 實作、artifact 雙重 fencing、x570 Worker 訓練與 container 隔離測試、audit chain 與文件，確認可進入 `add-evaluation-center`
