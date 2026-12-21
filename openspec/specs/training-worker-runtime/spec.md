# training-worker-runtime Specification

## Purpose

定義 MIA 單一 x570 GPU Worker runtime：Worker 註冊／claim／heartbeat、只使用 train／validation projection 的容器隔離、宣告式 EEGMMIDB EEGNet 訓練、artifact staging 與中斷處理。

## Requirements

### Requirement: Worker 註冊、Claim 與 Heartbeat

系統 SHALL 提供 Worker CLI（或等價 Python entrypoint），向控制平面註冊 worker_id、裝置能力與 credential_fingerprint，週期性取得 queued Job、發送 server-time heartbeat 與回報狀態。Worker MUST 在 lease 期間執行 Job、遵守 manifest 的 timeout／retry／resource limits 與 `network_access_policy: deny_all`；API 不可用或 lease 失效時 MUST 停止執行並回報可讀錯誤。

#### Scenario: Worker 領取並執行 Job
- **WHEN** 控制平面有 queued JOB-0001 且已註冊 Worker 啟動
- **THEN** Worker 取得 lease／fencing token 與 training projection，開始執行並定期 heartbeat，完成後回報 Run completed

#### Scenario: 控制平面不可用
- **WHEN** Worker 啟動或執行中控制平面 API 連線失敗
- **THEN** Worker 不假裝完成，回傳結構化錯誤並在可重試時依 lease 規則處理，不寫入 completed 狀態

### Requirement: Training Container 只掛載 train／validation

Worker MUST 從 `trainingWorkerProjection` 取得資料，只允許存取 train／validation 的唯讀 mount；MUST NOT 取得或嘗試存取 test／external_test 資料、`source_path` 或原始病患 Library。執行容器 MUST 停用網路（實際 Docker 執行以 `--network none` 或等效政策）並限制 CPU／RAM／GPU／磁碟。自動化隔離測試 MUST 證明在 training container 內直接讀取 test 路徑、`../` 遍歷、symlink 與掛載探測皆失敗，且 projection 不含任何 test 資訊。

#### Scenario: Training 容器讀不到 test
- **WHEN** 隔離整合測試在 training container 中嘗試讀取 test snapshot 檔案、`../` 路徑或探測未掛載的 test 目錄
- **THEN** 全部失敗，容器只看到 train／validation 唯讀資料

#### Scenario: Worker 不讀原始 Library
- **WHEN** Worker 檢查 execution manifest 與 projection
- **THEN** 不存在原始病患 Library 路徑或 test 檔案路徑，Worker 只讀取物化 projection 的 train／validation 路徑

### Requirement: Manifest-driven EEGMMIDB EEGNet 訓練

Worker SHALL 依 ExecutionManifest 的 label／preprocessing／model spec 執行訓練，使用 run-conditioned label mapping、宣告式 MNE preprocessing、`fit_scope: train_only` 凍結 normalization state、固定 seed 與環境 deterministic flags。訓練 MUST 使用既有 EEGNet 模型能力（不新增第三方套件），並在受控 run workspace 輸出 checkpoint、metrics、training log、preprocessing state 與 model package（`weights.pt`、`model_spec.json`、`preprocessing_state.json`、`model_card_stub.json` 與必要 metadata）。Worker MUST NOT 自行重切 split、改 label 規則或取用 test。

#### Scenario: 完成一次訓練並產出 Artifacts
- **WHEN** Worker 以有效 EM-0001 與 training projection 執行 EEGNet 訓練
- **THEN** 產生 checkpoint、metrics、log、preprocessing state 與 model package manifest，所有檔案 hash 與大小可驗證，labels 依 run 條件映射且 normalization 僅由 train 計算

#### Scenario: 不合法或環境不符的 Manifest
- **WHEN** Manifest 缺少必要欄位、hash 不符或環境與 spec 不一致
- **THEN** Worker 拒絕啟動訓練並回報結構化錯誤，不產生可用 artifacts

### Requirement: Staging、Upload 與 Lease 遺失處理

Worker SHALL 使用 LocalTracker／LocalArtifactStager 將 outputs 先 staging，通過政策後向控制平面請求 upload authorization，上傳並以 fencing token finalize；每個階段寫入對應 tracker event。Lease 失效或 fencing token 被取代時 Worker MUST 中止上傳與執行，MUST NOT 把結果標為 completed 或 available；已 staged 的檔案 MUST 保留供診斷／復原，不得被靜默刪除。

#### Scenario: 正常 staging 與 finalize
- **WHEN** 訓練完成且 lease 仍有效
- **THEN** artifacts 先進入受控 staging，通過類型／大小／privacy Gate 後完成 upload authorization 與 finalize，ArtifactRecord 狀態 available

#### Scenario: Lease 在完成前失效
- **WHEN** 訓練執行或 artifact finalize 期間 fencing token 被新 lease 取代
- **THEN** Worker 中止提交，Run 保留 aborted／failed 狀態且不被覆蓋，舊 token 的 finalize 被拒絕

### Requirement: Kill-worker 與重試行為

Worker 被 SIGTERM／SIGKILL 或 process group 終止時，控制平面 MUST 在 lease 回收後將該次 Run 保留為 aborted（或 failed）並允許 Job 重試；新嘗試 MUST 產生新 Run 與新 fencing token，MUST NOT 重用或覆寫先前 Run。Worker runtime MUST 在程序中斷後清理子程序與暫存 lock，且不得留下仍聲稱有效執行的 lease。

#### Scenario: Kill Worker 後重試
- **WHEN** 測試啟動完整 Worker 執行訓練後終止其 process group
- **THEN** 第一次 Run 被保留為 aborted，Job 可重新取得 lease 並以新 Run 重試，舊 Run 的 artifacts 不會被當成新 Run 結果

#### Scenario: Process group 清理
- **WHEN** Worker 收到終止訊號
- **THEN** 其子程序（MNE／PyTorch 訓練程序）被終止，不殘留執行中的子程序或有效 lease 心跳

### Requirement: 既有訓練與後端回歸

本 change 新增 manifest-driven runner，MUST NOT 破壞既有 `backend/training/train.py`、`scripts/datasets/train_eeg_baseline.py` 與既有 governance／FastAPI／Docker 測試。Worker container 映像與 Compose 設定 MUST 可在 x570 以既有 NVIDIA runtime 啟動，且不引入 MLflow、PostgreSQL、MinIO、Redis 或新 pip／npm 依賴。

#### Scenario: 既有測試維持通過
- **WHEN** 執行既有 `backend/tests` 全部測試與新增 Worker 測試
- **THEN** 既有 baseline、governance、EEG-DICOM、PACS 與 server 測試不退化，新 Worker 測試亦通過

#### Scenario: x570 部署設定
- **WHEN** 在 x570 以更新後 Docker／Compose 設定啟動 backend／worker
- **THEN** Worker 可註冊、claim Job、在只掛載 train／validation 的環境完成訓練與 artifact finalize，且容器網路依 manifest 設為 deny-all
