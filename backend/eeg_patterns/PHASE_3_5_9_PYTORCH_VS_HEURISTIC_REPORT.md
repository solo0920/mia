# Phase 3 5.9 PyTorch Ranker 整合與 heuristic 對照報告

日期：2026-12-22

## 摘要

- 以既有 `EegPatternCandidate` 契約完成 PyTorch ranker 整合：heuristic detectors 仍產生候選，PyTorch 1D-CNN ranker 依候選特徵重新計分（`0.5 × heuristic + 0.5 × ranker`），之後仍由同一套 NMS／排序／Top-N 流程輸出，不變更候選契約欄位。
- 搜尋請求新增 `engine: "heuristic" | "pytorch"`（預設 `heuristic`），兩者可切換／對照；`parameters.engine` 與 `parameters.ranker` 納入 `parametersHash`，快取分離且可追溯。
- 每次結果包含 `engine` 與 `modelMetadata`（engineVersion、modelId、modelVersion、weightsVersion、weightSource、featureSchemaVersion、torchVersion、device、fallbackToHeuristic／fallbackReason）。
- PyTorch 載入／推論失敗時自動回退 heuristic 分數，不丟棄候選、不使搜尋失敗；`MIA_PATTERN_RANKER_FORCE_FAILURE=1` 測試已驗證。
- 支援選用 checkpoint：`MIA_PATTERN_RANKER_CHECKPOINT=<state_dict.pt>`；未設定時使用 deterministic seeded weights（`seeded-20261222`），部署訓練模型後可替換。
- **定位說明**：此 ranker 為 Phase 3 契約／整合示範，尚未以核准標註資料訓練或驗證，不宣稱臨床準確度；候選分數僅供同一 pattern 排序。

## 模型與版本 metadata

| 欄位 | Heuristic | PyTorch |
|---|---|---|
| engine | `heuristic` | `pytorch` |
| engineVersion | `heuristic-baseline-1.0.0` | `pattern-ranker-1.0.0` |
| modelId | `null` | `eeg-pattern-ranker` |
| modelVersion | `null` | `0.1.0` |
| weightsVersion | `null` | `seeded-20261222`（或 checkpoint sha256 前 12 碼） |
| weightSource | `null` | `deterministic-seed:20261222`（或 `checkpoint:<path>`） |
| featureSchemaVersion | `null` | `pattern-ranker-features-1` |
| torchVersion | `null` | `2.16.0`（量測環境） |
| device | `null` | `cpu` |

## 對照結果（合成 fixture）

Fixture：4 channels × 20 秒 @ 160 Hz，3 個注入棘波 + 低電位區段（`sizeBytes = 52,316`）。重現指令：

```bash
.venv/bin/python backend/eeg_patterns/phase3_pytorch_comparison.py \
  --json-out /tmp/phase3-pytorch-comparison.json
```

| 指標 | Heuristic | PyTorch |
|---|---:|---:|
| 總候選數 | 5 | 5 |
| spike_sharp | 3 | 3 |
| focal_delta | 1 | 1 |
| low_voltage_flat | 1 | 1 |
| 其餘種類 | 0 | 0 |
| parametersHash | `ad4b738b…b223` | `d9443f6a…63a6` |

- 候選數量一致（`candidateCountEqual = true`），代表 ranker 僅重新評分，不改變 heuristic baseline 的偵測範圍。
- 同 ID 分數差：n = 5、mean = 0.20064、max = 0.2719（seed 初始化 ranker 使分數向中間值收斂；僅作對照，不作準確度結論）。
- 範例（score／heuristicScore／rankerScore）：
  - `spike_sharp-1`：heuristic 1.0 → pytorch 0.7281（1.0／0.4563）
  - `focal_delta-1`：heuristic 0.5785 → pytorch 0.5176（0.5785／0.4568）
  - `low_voltage_flat-1`：heuristic 0.7115 → pytorch 0.5849（0.7115／0.4583）

## 契約與回退驗證

- `backend/tests/test_eeg_pattern_pytorch.py`：
  - `test_pytorch_ranker_preserves_candidate_contract_and_metadata`：候選欄位、`heuristicScore`／`rankerScore`、模型 metadata 與分數合成公式。
  - `test_sidecar_engine_switch_comparison_and_fallback`：正式 sidecar 分別以 heuristic／pytorch 搜尋同一合成棘波 FIF，檢查 `engine`、`parameters.engine`、`modelMetadata`、`parametersHash` 分離、候選契約與分數欄位；另以 `MIA_PATTERN_RANKER_FORCE_FAILURE=1` 驗證回退 heuristic（`fallbackToHeuristic=true`、保留候選、無 `rankerScore`）。
- `backend/tests/test_eeg_pattern_worker.py` 既有 heuristic 契約／快取／安全性測試全部保持通過。
- Renderer 測試（`tests/renderer/eeg-pattern-profiles.test.tsx` 新增 engine 案例）驗證引擎選單、request `engine` 欄位、結果 `data-engine`／metadata、快取切換與重用。

## 程式審閱紀錄：無搜尋 UI 重寫

- 新增後端 `backend/eeg_patterns/pytorch_ranker.py`（模型定義、特徵向量、推論、metadata、fallback）與 `phase3_pytorch_comparison.py`。
- 修改 `backend/eeg_patterns/{contracts,controller,worker}.py` 僅擴充 engine 參數流、parameters/parametersHash、結果 metadata 與 ranker 呼叫點；原有 heuristic detectors、NMS、Top-N、snapshot 契約與分段流程不重寫。
- 修改 `src/shared/types.ts`、`src/shared/validation.ts`、`src/main/eeg/service.ts`、`src/renderer/src/lib/eeg-pattern.ts`、`src/renderer/src/store/eeg-store.ts`：新增 `EegPatternEngine`／`EegPatternModelMetadata`、request 驗證與 store 狀態，快取 key 走既有 `parametersHash`。
- `src/renderer/src/components/EegPatternSearchBar.tsx` **僅新增**「候選引擎」單一 `<select>` 與結果 metadata 文字（`data-testid="eeg-pattern-engine-meta"`）；既有六按鈕、實驗性 badge、結果摘要、候選清單、上一個／下一個、載入更多、Annotation／JSON 儲存與箭頭軌／搜尋圖層皆未重寫或改版，工作台根層頁籤與分析入口維持不變。
