# Tasks

## 1. 實作與測試

- [x] 1.1 新增 `resolve_montage_positions_partial`、`montage` foundation operation 與 shared validator/types。
- [x] 1.2 EegAnalysisWorkbench 新增 Montage 電極座標 2D SVG 摘要、品質壞通道人工確認勾選後建立 `interpolate_bads` step、Channel Reference 設定與 store builder 支援。
- [x] 1.3 新增 montage partial missing 測試與人工確認壞通道流程測試；更新 README 與 `openspec/specs/eeg-analysis-workbench/spec.md`。
- [x] 1.4 執行 backend／frontend 測試、typecheck 與 strict validation；`npm run test:e2e` 修正過期 selector 後通過。

## 2. 人工驗收

- [x] 2.1 [使用者驗收] 使用者人工審閱 channel tools 改動、測試結果與邊界行為後自行勾選；AI 不代勾。
