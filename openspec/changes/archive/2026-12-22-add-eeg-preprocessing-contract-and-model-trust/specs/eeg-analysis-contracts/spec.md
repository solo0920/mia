# Spec Delta

## ADDED Requirements

### Requirement: A0／A1 尚未實作狀態

與 `PreprocessingContract`、Model Trust Gate、A1 信任驗收及模型生命週期相關的新增行為在本 capability 中 SHALL 標示為 **A0／A1 尚未實作**。在後續 `add-eeg-preprocessing-contract`／`add-eeg-model-trust-evaluation` 完成並歸檔前，文件、UI 與報告 MUST NOT 宣稱新契約、EA、A1 Gate 或模型信任驗收已實作或已通過；既有 legacy 行為維持原狀。

#### Scenario: 主規格與介面標示未實作
- **WHEN** 讀者查閱主規格、UI 或報告中的相關功能狀態
- **THEN** 明確顯示「A0／A1 尚未實作」，不得把目標行為描述為已完成或已通過

### Requirement: PreprocessingContract 與既有離線 Recipe 邊界

新增 `PreprocessingContract` MUST 作為獨立、版本化的共同前處理契約，MUST NOT 默默替換、重新詮釋或改變既有 `EegAnalysisRecipe` 的 `filter`（MNE offline zero-phase FIR）與 `average_reference` 語意、operator catalog 版本、`recipe_sha256` 或既有 Run Manifest／容差。既有分析 Run 即使沒有新契約欄位，MUST 維持可讀取且不被改寫；新契約若日後被分析工作台引用，MUST 以明確欄位與版本寫入新 Manifest，且不得捏造舊 Run 的 `contract_sha256`。Legacy 模型／資料（包含 0.5–3.5 s、128 Hz、385 samples 的 PyTorch 前處理紀錄）保留原語意、唯讀；轉換為新契約 MUST 經明確 adapter 或重新處理並生成新紀錄，不得默默升級。

#### Scenario: 既有 Recipe 與 Run 不變
- **WHEN** 對同一輸入執行既有 `filter`＋`average_reference` Recipe 或讀取既有 Run Manifest
- **THEN** operator 語意、`recipe_sha256`、Manifest 欄位與數值容差與原本一致，不被新契約欄位或新版本號覆寫

#### Scenario: 新契約與舊輸出並存
- **WHEN** 新流程引用新 `PreprocessingContract` 處理資料，而同目錄仍有既有 Run Manifest
- **THEN** 新舊紀錄分開保存，新 Run 才帶 `contract_sha256`；舊 Run 不被補寫或重新標記為新契約

#### Scenario: Legacy 資料遷移
- **WHEN** 嘗試把 legacy 385 samples 模型或無契約資料直接當新契約輸入
- **THEN** 系統標記 `legacy_unversioned` 並拒絕無 adapter 的隱性升級，要求明確重新處理／重新訓練與新紀錄
