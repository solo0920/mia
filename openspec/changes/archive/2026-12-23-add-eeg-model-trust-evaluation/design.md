# Design

> 規範來源：`openspec/specs/eeg-model-trust-evaluation/spec.md`、`eeg-preprocessing-contract/spec.md`、`pytorch-model-workbench/spec.md`、`eeg-analysis-contracts/spec.md`。本 change 不複製規格，只記錄實作決策與邊界。

## Goals / Non-Goals

**Goals**

- 建立可獨立測試的 A1 Model Trust 核心`backend/model_trust/`：四態 Gate、統計一致性、ablation、raw 壓力測試、S011+ 治理與不可變報告。
- 新 PyTorch 訓練／驗收工作綁定有效 `PreprocessingContract` 與 `stats_sha256`；legacy 385 samples 流程保留唯讀可測試且 Agents 不回填 metadata。
- 受認證 API 與 PyTorch 工作台 UI 顯示 A1 Gate 四態、pilot／正式、threshold status 與非臨床聲明。

**Non-Goals**

- 不實作 A2、B1、B2、C、D；不新增完整治理系統、不重用或改寫 AI Platform Evaluation Center schema。
- 不下載 S011+ 或任何外部資料；只實作選取／QC／治理 readiness 與可測試 fixture。
- 不做 legacy 遷移工具；不 commit。

## Decisions

### 1. 門檻政策與凍結

- `build_threshold_policy()` 預設 `threshold_status="provisional"`，程序版本 `a1-procedure-1`，包含 5 位 development subjects、每位 2 recordings、每類 10 有效 trials、5 固定 seeds（42–46）、1000 次固定 seed subject-level bootstrap。
- 預設 provisional 數值（K 類 chance `c=1/K`）：主要效能 `balanced accuracy mean ≥ c+0.15`、`macro F1 mean ≥ c+0.10`、`BA 95% CI lower > c+0.05`；ablation PASS `mean ≤ 0.10 且 U ≤ 0.15`／FAILED `mean ≥ 0.20 或 L > 0.15`；stress PASS `p ≤ c+0.10 且 U ≤ c+0.15`／FAILED `p ≥ c+0.20 或 L > c+0.10`。
- `confirm_threshold_policy()` 需要 baseline model／evidence hash／confirmed_by／confirmed_at 與未改動的 provisional 門檻；回傳新 hash 的 confirmed policy，拒絕直接覆寫 provisional 或事後改動門檻。正式 Gate 先檢查 confirmed，未 confirmed 一律 `not_executed`（`thresholds_not_confirmed`），原始計算只存 `pilot_observations`。

### 2. 統計一致性

- 輸入以 subject→seed→metric 表示；每位受試者先平均 seeds 得 `metric_i`，樣本單位固定為 subject，seed min/max/SD 另列。
- 固定 seed 的 subject-level bootstrap 以受試者重抽；CI 必須有限、`L ≤ point ≤ U`，否則檢查為 `not_executed`（`invalid_statistics`／`insufficient_subjects`）。
- Gate 判定只由共用 Python 函式執行；UI／API 只讀取報告結果。

### 3. 四態與報告不可變

- 聚合優先序：`failed` → `not_executed` → `inconclusive` → `passed`；`inconclusive` 不視為 passed。
- 報告以 canonical JSON（沿用 A0 `canonical_dumps`／`sha256_canonical`）建立 `report_sha256`，存於 `<data_root>/model-trust/reports/<id>.json`，write-exclusive＋唯讀權限；查詢時重算驗證，不接受修改／覆寫，重跑建立新 id 並保留舊報告。
- pilot scope 不產生正式 passed；pilot observations 與正式 checks 分列。報告含 `contract_sha256`／`stats_sha256`／source／checkpoint hash、dataset／split/hash、seeds、CI 方法、threshold status/version/hash、EA metadata、環境、時間、四態與非臨床聲明；legacy 模型一律 not_executed `legacy_unversioned`，不回填。

### 4. Raw 壓力測試

- `stress.py` 從 raw 數值或檔案開始，跳過契約常規 bandpass，記錄 skipped steps；高頻分支固定加入 60 Hz notch 與 >40 Hz highpass，低頻分支 <4 Hz lowpass；再套契約 reference／resample／epoch／normalization 剩餘步驟。metadata 記錄 raw sha256、分支濾波、notch、輸出長度與跳過步驟。

### 5. S011+ Holdout

- 選取規則固定為 S011 起受試者編號升冪、取前 20 位通過 QC 者，最低 10 位；S001–S008 僅 pilot，S009–S010 保留且 pilot 使用即違規。
- QC 逐檔驗 160 Hz／64 通道／通道順序／單位可對應契約／T1-T2 事件可解析／完整性 hash／受試者不重複；排除須記錄原因、證據、qc rule version、日期與前後數量；不允許依模型表現排除、不內建永久黑名單（S088/S092/S100 只會依規則檢核）。
- 治理 readiness 需 manifest／approval／lockfile／raw hash 齊備且核准 download；完成前正式 Gate `not_executed`（`insufficient_final_holdout`）。
- 使用鎖定順序：選取/QC → 治理上線 → 凍結 model/contract/protocol → 評估 → 揭露後鎖定該 split hash；揭露後任何重用／調參／換 model 重用同一 holdout 拒絕。報告命名固定「同資料集 subject-independent final holdout」，拒絕 external validation 稱呼。

### 6. PyTorch Workbench 契約綁定

- 新訓練 worker 以 half-open 視窗自 MNE epochs 丟除尾點（0.5–3.5 s @128 Hz → 384 samples）、1–40 Hz zero-phase FIR、train-only frozen z-score，建立並寫入完整 `preprocessing_contract`、`contract_sha256`、`stats_sha256`、凍結統計 artifact，不使用 legacy `preprocessing` 混用；舊 385 samples metadata 仍讀取可 legacy 評估但不自動回填。
- 驗收時重新擷取 test EEG，依契約檢查 stats hash、contract hash、channel 順序與 shape；不符以 `CONTRACT_MISMATCH`／`STATS_HASH_MISMATCH`／`MODEL_INPUT_MISMATCH` 拒絕。Legacy metadata 走 legacy 評估並標 `legacy_unversioned`、`a1_eligible=false`。

### 7. API／UI 整合

- 新 router `/api/v1/model-trust/*` 使用既有 Bearer token；提供 policy 查詢／確認、不可變報告 list/get/evaluate（evaluate 只從 payload 建報告並寫入 store，不接受修改既有報告）。
- `/api/v1/pytorch/workbench/context` additive 回傳 `gateReports`；renderer `PyTorchAcceptanceView` 顯示 A1 Gate 卡片四態、原因、metric/CI/threshold、pilot/正式、threshold status 與「研究用途、非臨床診斷」，不隱藏 failed/inconclusive/not_executed/provisional。

## Risks / Trade-offs

- 未改動 S011+ 實際資料與門檻確認流程，正式 Gate 在未確認門檻／holdout 上線前必為 `not_executed`；測試以合成 fixture 覆蓋所有邊界與治理檢查。
- Legacy 訓練結果不再由新 job 產生 385 samples；既有 legacy 385 驗收仍保留讀取路徑與測試，新流程改為 384 samples half-open 契約並在測試更新預期。
- 既有未提交工作樹變更（pattern search、UI 等）保留；本 change 只做 additive 編輯與新檔案。
