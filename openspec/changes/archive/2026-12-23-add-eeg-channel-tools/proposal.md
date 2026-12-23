# Proposal

## Why

EEG 分析工作台已具備 Recipe v2 的 Filter／Average Reference／Resample／Bipolar Reference／壞通道內插等 operator，以及 B1/B2 唯讀研究工具；但缺少 montage 電極座標檢視、品質警示壞通道的人工確認流程與 Channel Reference 設定，使用者無法在 UI 中追溯電極位置或安全地把品質建議轉為正式步驟。

## What Changes

- 新增 `backend/interpretability/geometry.py::resolve_montage_positions_partial`，回報缺少座標的通道與部分 positions_2d；`backend/eeg_analysis/{tools,worker}.py` 與 shared `analysis.ts` 新增 `montage` foundation operation。
- `EegAnalysisWorkbench.tsx` 新增 Montage 電極座標按鈕與 2D SVG 摘要；品質工具警示壞通道需使用者勾選確認後才呼叫 `addInterpolateBadsStep(channels)`。
- `EegAnalysisWorkbench.tsx`／`eeg-analysis-store.ts` 新增 Channel Reference 設定與 Recipe builder 支援。
- 補充 `tests/renderer/eeg-analysis.test.tsx` 人工確認流程測試、`backend/tests/test_foundation_tools.py` montage partial missing 測試；更新 README 與 `openspec/specs/eeg-analysis-workbench/spec.md`。
- 不改寫原始檔；montage 僅座標摘要，不自動重參考；品質警示僅建議，不自動加入步驟。

## Capabilities

### New Capabilities
- 無新增 capability。

### Modified Capabilities
- 主規格已直接更新 `openspec/specs/eeg-analysis-workbench/spec.md`；本 change 設 `skip_specs: true`。

## Impact

- 後端：`backend/interpretability/geometry.py`、`backend/eeg_analysis/{tools,worker}.py`、`backend/tests/test_foundation_tools.py`。
- 前端：`src/shared/analysis.ts`、`src/renderer/src/modules/EegAnalysisWorkbench.tsx`、`src/renderer/src/store/eeg-analysis-store.ts`、`tests/renderer/eeg-analysis.test.tsx`。
- 研究用途、非臨床診斷；不影響既有 Recipe v1/v2 行為。
