# eeg-research-demo Specification

## Purpose

TBD - created by archiving change add-eeg-research-demo. Update Purpose after archive.

## Requirements

### Requirement: 單一 orchestrator 完成 raw EEG 到雙分支預測

系統 SHALL 提供獨立於 Electron 的協調層，接受單一 EEGMMIDB EDF 上傳或內建範例，依序完成 MNE 讀檔、固定通道檢查、1–40 Hz 零相位 FIR、平均參考、重採樣 128 Hz、MIA FastICA 元件分解與規則式偽跡候選標記、可切換的偽跡元件移除、T1／T2 事件 epoching（0.5–3.5 s）、PSD+ML 與 EEGNet 推論，並以單一結果物件回傳。流程 MUST NOT 修改原始檔；MUST 僅支援 EEGMMIDB EDF 與 run 4／8／12 的 T1（左手）／T2（右手）標籤，遇到不支援格式、缺少必要通道、缺少 T1／T2 事件或無有效 epochs 時 MUST 回傳可讀的結構化錯誤。

#### Scenario: 有效 EDF 完成端到端分析
- **WHEN** 使用者上傳一份具備固定 16 通道且含 T1／T2 annotations 的 EEGMMIDB run 4／8／12 EDF
- **THEN** pipeline 完成讀檔、濾波、ICA、epoching、PSD 特徵、PSD+ML 與 EEGNet 推論，回傳 raw／filtered／ICA cleaned 波形、PSD 資料、兩分支機率與 report，且輸入檔 SHA-256 不變

#### Scenario: 不支援的輸入有明確錯誤
- **WHEN** 上傳非 EDF 檔、缺少必要通道或缺少 T1／T2 事件
- **THEN** 系統回傳結構化錯誤碼與訊息，不產生部分結果，也不回傳 500 未處理例外

#### Scenario: ICA 模式可切換且保留比較
- **WHEN** 分別以 `ica_mode=flagged` 與 `ica_mode=none` 分析同一檔案
- **THEN** 兩次結果都回傳 ICA 成分與規則式標記；`flagged` 會排除被標記候選並回報 excluded components 與 before／after RMS，`none` 不排除任何元件；兩者波形與 PSD／預測欄位皆存在

### Requirement: PSD 特徵與模型推論可重現且受版本控管

系統 SHALL 以 MIA `compute_band_features` 計算 delta／theta／alpha／beta／gamma 頻帶功率，並以 PSD 特徵分類器與 EEGNet 各自輸出 T1／T2 機率分布、逐 trial 預測與彙總預測。模型 MUST 從版本化 artifacts 載入，載入前 MUST 驗證 artifact SHA-256；每一次報告 MUST 記錄輸入 SHA-256、參數、模型 id／version／artifact SHA-256、環境版本、預測結果與研究用途聲明。相同輸入與參數重跑 MUST 產生相同的參數、模型版本、預測機率與核心結果（時間戳與耗時除外）。

#### Scenario: 模型 artifact 完整性
- **WHEN** pipeline 載入 model manifest 與模型檔
- **THEN** 驗證每個 artifact 的 SHA-256；不符時回傳 `MODEL_ARTIFACT_HASH_MISMATCH` 並拒絕推論

#### Scenario: 相同輸入可重現
- **WHEN** 以相同檔案與相同參數執行兩次分析
- **THEN** 兩次 report 的 input SHA-256、parameters、模型版本／SHA-256、excluded components、epoch 數與兩模型預測機率完全相同

#### Scenario: 兩分支皆輸出合法機率
- **WHEN** 分析成功
- **THEN** PSD+ML 與 EEGNet 各自回傳每類別機率（非負且和為 1）、predicted class、confidence 與 per-trial 預測清單；班級名稱明確為 T1（Left fist）與 T2（Right fist）

### Requirement: 訓練與評估流程避免資料洩漏並具可追溯性

訓練 CLI SHALL 只讀取治理 manifest 中 run 4／8／12 的 EEGMMIDB EDF，逐一重驗 manifest SHA-256；MUST 以受試者為單位切割評估（同一受試者不得同時進 training 與 validation），MUST 評估 CSP+LDA baseline、PSD+ML 與 EEGNet，並輸出 artifacts、model manifest、模型卡、資料授權 attribution 與環境版本。最終交付模型 MUST 排除示範受試者 S030 的訓練資料，並以 S030 作為 held-out 範例評估；report MUST 誠實列出 CV 與 holdout 指標。

#### Scenario: 只使用 run 4／8／12
- **WHEN** 執行訓練 CLI 於完整 EEGMMIDB manifest
- **THEN** 僅載入 run 04／08／12 的檔案（排除 06／10／14），標籤固定 T1=0、T2=1，且記錄使用檔案的 SHA-256 與 manifest SHA-256

#### Scenario: 受試者切分無洩漏
- **WHEN** 執行 5-fold subject-wise 評估
- **THEN** 每 fold 的 train subjects 與 validation subjects 交集為空，且所有折的 validation 覆蓋 S001–S029 且不重複

#### Scenario: 示範受試者未參與最終訓練
- **WHEN** 產生最終 PSD+ML 與 EEGNet artifacts
- **THEN** model manifest 的 training subjects 不含 S030，holdout 指標由 S030 的三個 run 計算，且模型卡／報告標明非臨床用途

### Requirement: Web UI 與 Job API 呈現完整 pipeline 結果

系統 SHALL 提供不需建置工具、無外部 CDN 依賴的瀏覽器介面與非同步 Job API：建立 job 回傳 job_id，查詢 job 顯示 queued／running／completed／failed、進度與階段，完成後回傳視覺化與報告；並提供 report JSON 下載端點。UI MUST 顯示上傳與內建 held-out 範例操作、進度、Raw／Filtered／ICA cleaned 波形比較、ICA 偽跡成分表與 before／after RMS、PSD 曲線與五頻段、PSD+ML／EEGNet 預測與信心、Pipeline Report 下載及研究用途聲明。

#### Scenario: 上傳後以 job 流程取得結果
- **WHEN** 使用者透過 `POST /api/v1/demo/jobs` 上傳範例 EDF 並輪詢 `GET /api/v1/demo/jobs/{job_id}`
- **THEN** job 經 running 進入 completed，回傳含 visuals 與 report 的結果；`GET /api/v1/demo/jobs/{job_id}/report` 回傳可下載 JSON，內含 SHA-256、參數、模型版本與指標

#### Scenario: 內建 held-out 範例可一鍵執行
- **WHEN** 呼叫 `POST /api/v1/demo/jobs/sample`
- **THEN** 系統以內建 `S030R04.edf` 建立 job 並完成 pipeline，無需使用者上傳檔案

#### Scenario: 靜態 UI 包含必要區塊
- **WHEN** 請求 `/`
- **THEN** 回傳的 HTML／JS 包含上傳區、進度、波形、ICA、PSD、雙模型預測與報告區塊，且不引用外部 CDN

### Requirement: CPU Docker Compose 一鍵啟動

系統 SHALL 提供獨立 CPU Dockerfile 與 Compose 設定，不要求 NVIDIA GPU；容器內 MUST 安裝 CPU PyTorch、MNE、FastAPI 與必要依賴，提供健康檢查，並包含模型 artifacts 與 held-out 範例；啟動後 MUST 可完成 `/health` 與範例 pipeline。

#### Scenario: CPU compose 設定有效
- **WHEN** 驗證 `eeg_demo/docker-compose.yml` 與 `eeg_demo/Dockerfile`
- **THEN** compose 僅有單一 CPU service（無 GPU reservation）、設定 port 與 healthcheck、掛載資料 volume，Dockerfile 以 CPU PyTorch wheel 安裝並複製 `eeg_demo/` 與重用之 `backend` 模組

#### Scenario: 容器內端到端
- **WHEN** 容器啟動後呼叫 `/health` 與 `POST /api/v1/demo/jobs/sample`
- **THEN** health 回傳 ok 與模型版本資訊，sample job 完成並回傳雙分支預測與 report

### Requirement: 測試覆蓋 orchestrator、錯誤邊界與模型完整性

專案 SHALL 提供自動化 pytest 測試覆蓋：直接 pipeline 與 CLI、ICA 模式差異、輸入錯誤處理、相同輸入可重現性、Job API 與 report 下載、靜態 UI 區塊、artifact hash 驗證、model manifest 的 holdout 排除與 subject-wise 切分無洩漏，以及 Docker 設定靜態檢查。

#### Scenario: 全套測試通過
- **WHEN** 執行 `pytest eeg_demo/tests`
- **THEN** 所有測試通過，且不需網路、不需 GPU、不修改受測 EDF 原始檔
