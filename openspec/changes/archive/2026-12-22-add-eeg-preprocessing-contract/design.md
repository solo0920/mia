# Design

## Context

本 change 是 A0 實作，規範來源為 `openspec/changes/add-eeg-preprocessing-contract-and-model-trust/` 的 `design.md`、`acceptance-and-risks.md` 與 delta specs（該 change 歸檔後成為主規格 `openspec/specs/eeg-preprocessing-contract/spec.md` 等）。本 change 不複製規格（`.openspec.yaml` 設 `skip_specs: true`），只加入實作與測試。

## Goals / Non-Goals

**Goals**

- 建立可 import、可獨立測試的 `backend.preprocessing_contract` 套件。
- 契約 schema、canonical hash、視窗／單位／濾波 parity、EA 校準與數值 policy、legacy 唯讀 helper 全部符合規劃規格。
- 先寫測試再實作；既有工作台測試不回歸。

**Non-Goals**

- 不實作 A1 Gate／pilot／S011+ 下載／四態報告。
- 不整合既有分析工作台或 PyTorch 工作台 UI／worker 流程（A0 先提供核心契約與 helper；整合由後續 change 或經同意再擴充）。
- 不新增 UI、不新增第三方依賴、不 commit。

## Decisions

### 1. 套件與模組

- `backend/preprocessing_contract/errors.py`：`PreprocessingContractError(code, message, details)`。
- `backend/preprocessing_contract/contract.py`：schema 驗證、預設值、canonical JSON、`contract_sha256`、`stats_sha256`、單位與視窗 helper、契約相容性檢查。
- `backend/preprocessing_contract/filters.py`：`design_causal_sos`、`StatefulCausalFilter` 與整段對照 helper。
- `backend/preprocessing_contract/ea.py`：`apply_reference`、`estimate_calibration_covariance`、`freeze_ea_calibration`、`build_ea_transform_from_covariance`、`apply_frozen_ea`、metadata hash。
- `backend/preprocessing_contract/legacy.py`：`classify_model_metadata`、`resolve_preprocessing_metadata`、`require_contract_for_strict_pipeline`、`gate_eligibility`、`ensure_legacy_readonly`。
- `backend/preprocessing_contract/__init__.py`：公開 API。

### 2. PreprocessingContract v1

- 標準單位 `uV`；`source_unit` 僅 `V`（conversion_factor `1e6`）或 `uV`（`1.0`）；不符回 `UNIT_MISMATCH`。
- 必要欄位：`schema_version=1`、`contract_version`、`unit`、`source_unit`、`conversion_factor`、`sampling_rate_hz`、有序 `channel_names`、`channel_count`、`channel_types`、`reference`、`filters`、`resample`、`epoch`、`pipeline_steps`、`normalization`、`spatial_alignment`、`events`、`model_input`；未知欄位拒絕。
- 視窗採半開區間 `endpoint_inclusive=false`；`n_times = round((tmax_sec - tmin_sec) * sampling_rate_hz)` 且乘積需在 1e-6 內為整數；MNE 含端點 641 點轉換丟除尾點為 640；不符拒絕。
- `pipeline_steps` 為有序清單（step 物件 `id`／`op`／`op_version`）：filter 在 resample 前、epoch 在 normalization 前；reference/EA 順序與 `spatial_alignment.order` 一致，預設 `reference_before_ea`；`ea_before_reference_experimental` 僅明示時允許。
- canonicalization：單一 Python `canonical_dumps`，NFC、key 排序、UTF-8、無多餘空白、拒絕非有限數、`-0.0→0.0`、schema 精度量化（Hz／sec 6 位、Q 3 位、EA 相對門檻 12 位）。`contract_sha256` 由此計算；`stats_sha256` 對外部統計物件以同一 canonical 規則計算。

### 3. Causal filter parity

- 使用 SciPy `butter`／`iirnotch` 產生 SOS；`StatefulCausalFilter` 跨 chunk 保留 `zi`（形狀 `(n_sections, C, 2)`），用第一筆樣本縮放 `sosfilt_zi`。
- 同一 causal SOS 契約下，整段 `sosfilt` 與任意 chunk 大小的 stateful 濾波結果需在 `1e-9` 以內一致；chunk 大小不足或形狀錯誤拒絕。

### 4. EA 契約 v1

- \(R̄\) 只由指定校準段估計；`calibration_source` 需含 `dataset_id`、`version`、`split`、`subject_ids`、`file_sha256s`；split 不得為 evaluation／test／holdout；若提供 `evaluation_subject_ids` 與校準受試者重疊 → `EA_CALIBRATION_LEAKAGE`。
- `covariance_estimator=center_sample`：每 trial／channel 去時間均值，`R = X_c X_cᵀ/(T−1)`（T≥2；3D 時平均 trials），全程 float64；`calibration_sha256` 與 `rbar_sha256`（canonical matrix hash）記錄；矩陣凍結，`apply_frozen_ea` 驗證 hash，不依評估資料重估。
- EA 輸出順序：預設 reference → EA；`apply_reference` 支援 `none`／`raw`（原樣）與 `average_reference`（減通道平均）；`ea_before_reference_experimental` 做 EA 後再 reference；其他 reference 拒絕。
- 特徵分解：`np.linalg.eigh` float64；`threshold = relative_eigen_floor × λ_max`（預設 `1e-6`）、`psd_tolerance = relative_psd_tolerance × λ_max`（預設 `1e-9`）；`effective_rank = count(λ > threshold)` 在 policy 前計算；負值在 `[-psd_tolerance, 0)` 計入 `negative_eigenvalue_count` 並記錄 `minimum_eigenvalue_before_policy`，低於則 `EA_NON_PSD_COVARIANCE`；`λ_max ≤ 0` → `EA_ZERO_COVARIANCE`。
- `eigenvalue_policy=truncate`（rank-deficient 預設）：保留 `λ > threshold` 方向，`truncated_eigenvalue_count = C − effective_rank`，`floored=0`；`effective_condition_number = λ_max / min(λ_retained)`。`floor`：低於 threshold 的 eigenvalue 提升到 threshold（`floored = C − effective_rank`、`truncated=0`），不改變 `effective_rank`。Average Reference 降秩標記 `structural_rank_deficiency=true`。
- `raw_condition_number`：處理前 `λ_max/λ_min`；`λ_min ≤ 0` 時 `null` 且 `column_rank_deficient=true`。metadata 以 canonical JSON 序列化並計算 `ea_metadata_sha256`；metadata 欄位、version、hash 全回傳。

### 5. Legacy helper

- 沒有明確 `contract_sha256`（含空值）者一律視為 `legacy_unversioned`、`read_only=true`、`strict_eligible=false`；即使有舊 `preprocessing` 或無新欄位也不自動升級。
- 有 `contract_sha256` 者：格式需為 64 hex；`preprocessing_contract` 必填且 canonical hash 需等於 `contract_sha256`；若同時有舊 `preprocessing` 與新 `preprocessing_contract`，`resolve_preprocessing_metadata` 拒絕混用（`LEGACY_METADATA_MIXED`）。
- `require_contract_for_strict_pipeline` 對 legacy 回 `CONTRACT_MISSING`；`gate_eligibility` 對 legacy eligible=false、reason=`legacy_unversioned`；不回填／不修改輸入 dict。

## Risks / Trade-offs

- 此版本只新增核心模組與測試，尚未接入既有工作台 worker；整合與 UI 呈現留待下一階段，但既有工作台功能不受影響。
- A0 helper 的 reference 支援僅 `none`/`raw`/`average_reference`；其他 reference 類型會在 transform 階段以結構化錯誤拒絕。
- 校準來源 metadata schema 為 A0 草案，後續 A1 可 additive 擴充，不改變既有 hash 欄位語意。

## Migration Plan

- 新增套件與測試，不改既有檔案；完成後跑新增測試與既有 `backend/tests` 回歸，確認無 skip 並回報結果；不 commit。後續 A1 再整合至 PyTorch 工作台／Gate。
