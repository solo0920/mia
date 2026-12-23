# Proposal

## Why

規劃 change `add-eeg-preprocessing-contract-and-model-trust` 已定義 `PreprocessingContract`、EA 數值政策、legacy 相容與統計規則，但尚未有可執行實作。A0 需先建立可重現的契約與前處理核心模組，讓後續訓練、評估與線上推論能共用同一契約與 EA 校準矩陣。本 change **只做 A0**，不實作 A1 Gate、A2、B1、C、D。

## What Changes

- 新增 Python `backend/preprocessing_contract/` 套件：`PreprocessingContract` schema 驗證、canonical JSON／`contract_sha256`、外部統計 hash、半開視窗與 MNE 端點轉換、單位換算、契約相容性檢查、causal stateful SOS 濾波 parity helper。
- 實作 EA 契約 v1：校準段 float64 估計並凍結 \(\bar{R}\)、記錄來源／`calibration_sha256`／`rbar_sha256`／`rbar_dtype`／`rbar_frozen`、評估資料不得參與、離線與線上共用同一矩陣；`reference → EA` 預設、rank-deficient 預設 `truncate`、`relative_eigen_floor` v1 預設 `1e-6`、`relative_psd_tolerance` 預設 `1e-9`、`effective_rank`、truncated／floored／negative counts、raw／effective condition number、`ea_metadata_version`／`ea_metadata_sha256`。
- 實作 legacy 相容 helper：legacy 無 contract hash 可讀取並標 `legacy_unversioned`、須唯讀、不得進入嚴格管線／A1 PASS；新模型缺 contract hash 拒絕；新舊 preprocessing metadata 不自動混用、不回填 metadata。
- 先寫測試（red），再實作（green）；包含 641／640 點、單位與 EA 尺度、Average Reference 降秩與 truncate／floor、整段與分塊 causal 濾波一致、契約不符拒絕、legacy 唯讀。
- 不修改既有 App UI、不變更既有 EEG Viewer／分析工作台／PyTorch 工作台既有行為；規格以 `openspec/changes/add-eeg-preprocessing-contract-and-model-trust/` 的已審閱規劃規格為規範來源（該 change 歸檔後為 `openspec/specs/` 主規格）；本 change 設 `skip_specs: true`，不複製規格。

## Capabilities

### New Capabilities

- 無新增 capability 定義；實作規劃 change 已定義的 `eeg-preprocessing-contract` 行為。

### Modified Capabilities

- 無；不複製或修改主規格。

## Impact

- 新增 `backend/preprocessing_contract/` 與 `backend/tests/test_preprocessing_contract.py`；不改動既有 `backend/eeg_analysis/`、`backend/pytorch_workbench/`、`backend/streaming/` 與 Electron 程式碼。
- 不新增 pip／npm 相依（使用既有 NumPy／SciPy）。
- 不 commit；實作完成後回報測試結果、跳過項目數與改動檔案。
