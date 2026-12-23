# Spec Delta

## ADDED Requirements

### Requirement: A0／A1 尚未實作狀態

與 `PreprocessingContract`、Model Trust Gate、A1 信任驗收及模型生命週期相關的新增行為在本 capability 中 SHALL 標示為 **A0／A1 尚未實作**。在後續 `add-eeg-preprocessing-contract`／`add-eeg-model-trust-evaluation` 完成並歸檔前，文件、UI 與報告 MUST NOT 宣稱新契約、EA、A1 Gate 或模型信任驗收已實作或已通過；既有 legacy 行為維持原狀。

#### Scenario: 主規格與介面標示未實作
- **WHEN** 讀者查閱主規格、UI 或報告中的相關功能狀態
- **THEN** 明確顯示「A0／A1 尚未實作」，不得把目標行為描述為已完成或已通過

### Requirement: PreprocessingContract 綁定與拒絕條件

PyTorch 工作台的訓練工作與模型驗收 MUST 綁定有效的 `PreprocessingContract` 與統計 artifact hash（`contract_sha256`、`stats_sha256`）；訓練完成後產生的 metadata／模型 bundle MUST 記錄契約版本、單位、有序通道、濾波器 family／phase、視窗 `n_times`、標準化 profile 與類別順序。以新契約訓練或驗收時，若模型契約與資料／前處理契約不一致、缺必要欄位、形狀或通道順序不符，MUST 以結構化錯誤拒絕（例如 `CONTRACT_MISMATCH`、`STATS_HASH_MISMATCH`、`MODEL_INPUT_MISMATCH`），不得靜默重採樣、轉單位或沿用舊統計。

#### Scenario: 新訓練保存契約與統計身分
- **WHEN** 使用新契約訓練一個 EEGNet 模型並完成
- **THEN** job metadata 與模型 bundle 同時包含 `contract_sha256`、`stats_sha256`、完整契約版本與切分資訊；重新開啟或驗收時可驗證一致

#### Scenario: 驗收契約不符
- **WHEN** 以新契約資料或不同標準化統計對不符契約的模型執行新驗收流程
- **THEN** 後端回傳 `CONTRACT_MISMATCH`／`STATS_HASH_MISMATCH`，不執行推論、不產生新契約驗收報告

### Requirement: Legacy 模型唯讀邊界

既有未含契約的 PyTorch 工作台 job／模型（例如固定 1–40 Hz、128 Hz、0.5–3.5 s、385 samples、train-only z-score 的 legacy 紀錄）MUST 標記為 `legacy_unversioned` 並保留原語意、唯讀。系統 MUST NOT 自動補造其契約／統計 hash、approval、audit、CI 或 Gate metadata，也不得將其用於新契約線上部署或 A1 PASS 宣告；新欄位只由新流程產生，legacy 紀錄不因欄位新增而自動取得新版 A1 資格或可部署性。可查詢歷史與依原 legacy 語意評估；本階段不提供遷移工具，未來另開 change 並要求重新前處理／訓練／評估。

#### Scenario: Legacy 紀錄不回填且無遷移工具
- **WHEN** 讀取既有 385 samples 模型、舊訓練工作或歷史驗收紀錄
- **THEN** 系統顯示 `legacy_unversioned` 與原始狀態，不提供自動轉新契約工具，不補造 contract／stats hash、approval、audit、CI 或 Gate metadata，不因新增欄位取得新版 A1 資格或部署資格

### Requirement: A1 Model Trust Gate 呈現與既有驗收邊界

PyTorch 工作台的後端與 UI SHALL 提供 A1 Model Trust Gate 結果的查詢與顯示，包含整體與各檢查狀態（`passed`／`failed`／`inconclusive`／`not_executed`）、原因、metric／CI／threshold／threshold status、契約與模型 hash、development 與 S011+ final holdout 切分、pilot／正式標示、seeds 與環境版本。既有不可變驗收與保留 test 邊界 MUST 沿用；A1 使用 development subjects，最終驗收使用獨立 final holdout（≥10 位未參與開發），且 A1 調參後不得把同一 test 結果宣稱獨立驗收。既有驗收指標與歷史排名行為 SHALL 維持並新增契約與 Gate 狀態欄位；`failed`／`inconclusive`／`not_executed`／`provisional` 不得被 UI 隱藏或改寫為通過；報表 MUST 標示研究用途、非臨床診斷。

#### Scenario: 查詢 Gate 結果
- **WHEN** 使用者開啟已完成 A1 評估模型的 Gate 報表
- **THEN** API 回傳整體與各檢查四態狀態、metric、CI、threshold、原因與 `contract_sha256`；UI 分別顯示通過／失敗／未定／未執行與「研究用途、非臨床診斷」聲明

#### Scenario: Pilot 與正式 Final Holdout 隔離
- **WHEN** 執行 A1 pilot 與正式評估
- **THEN** pilot 只使用 development subjects（`eegmmidb` 為 S001–S008）；正式 A1 的 final holdout 須自 S011+ 依預先註冊規則選取至少 10 位未參與開發且取樣率一致者，與 pilot／development 分開記錄；S009–S010 不可作為唯一正式 final holdout；報告顯示 pilot／正式標示與各自 split hash

#### Scenario: Legacy 模型 Gate 狀態
- **WHEN** 對 legacy 模型查詢或嘗試建立新 A1 模型 Gate 報告
- **THEN** 顯示缺少有效契約／`legacy_unversioned`，整體不得為 `passed`，且不回填 legacy 缺失的 metadata
