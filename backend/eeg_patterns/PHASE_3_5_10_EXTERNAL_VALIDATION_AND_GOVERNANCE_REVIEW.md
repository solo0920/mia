# Phase 3 5.10 外部驗證與治理審查紀錄

日期：2026-12-22
範圍：`add-eeg-pattern-search` Phase 3 5.9–5.10 完成後之治理與回歸檢視

## 1. 外部驗證狀態（明確 blocker）

- 目前**無另指派專責資料負責人**（由開發者本人負責），且**未取得** CHB-MIT、TUH EEG Events 或其他公開標註異常 EEG 資料的授權／使用條款／標註定義核准。
- 依 `docs/eeg-pattern-research-validation-backlog.md` 與 `openspec/changes/add-eeg-pattern-search/phase-0-decision-record.md`，Phase 1D 外部驗證已拆分為未來獨立 change `add-eeg-pattern-research-validation`；本 change 不宣稱外部驗證完成。
- **未引用任何未授權資料**，未產生也未宣稱 sensitivity、precision、FP/hour、準確度、臨床診斷或療效結論。
- 本階段所有驗證皆為合成波形／人工 fixture 之契約、功能、記憶體、延遲與回退測試；`S001R04.edf` 僅用於既有 UI／效能／偽影觀察，不作為準確度驗證。
- 5.9 PyTorch ranker 為 seeded weights／可選 checkpoint 的整合示範，未以核准標註資料訓練；所有介面與文件維持「候選」「實驗性」「僅供研究／教學參考」定位。

## 2. 治理檢核項目

| 檢核 | 結果 | 依據 |
|---|---|---|
| 無診斷宣稱／低電位中性文案 | 通過 | `EegPatternSearchBar` 與文件使用「候選」「低電位／平坦候選區段」「僅供研究／教學參考」，無腦死／腦波平坦／疾病結論 |
| 模型失敗回退 heuristic | 通過 | `backend/tests/test_eeg_pattern_pytorch.py::test_sidecar_engine_switch_comparison_and_fallback`：`MIA_PATTERN_RANKER_FORCE_FAILURE=1` 時 `fallbackToHeuristic=true`、保留候選、無 `rankerScore` |
| 版本可追溯 | 通過 | 結果 `engine`／`modelMetadata`（modelId、modelVersion、weightsVersion、featureSchemaVersion、torchVersion、fallback）＋`parameters.engine`／`parameters.ranker`／`parameters.segmentation` 納入 `parametersHash`；detectorVersions／algorithmVersion 不變 |
| 不寫回原始檔／原始 annotations | 通過 | 5.7 僅於明確確認後寫入 `<dataRoot>/derived/pattern-annotations`／`pattern-exports` canonical JSON，`notWrittenToSource: true`；renderer 測試取消不呼叫 API、確認不改 `meta.annotations`；`eeg-pattern-artifacts.test.ts` 驗證原檔位元組不變 |
| 大型檔案記憶體上限與 responsiveness | 通過 | `PHASE_2_5_8_SEGMENTED_BENCHMARK_REPORT.md`：281.6 MB full snapshot 分 2 段 × ≤256 MiB，worker peak 435.94 MiB ≤512 MiB、parent 67.25 MiB；搜尋中 signal N=850 p95 9.454 ms ≤200 ms |
| 搜尋 UI 無重寫 | 通過 | `PHASE_3_5_9_PYTORCH_VS_HEURISTIC_REPORT.md` 程式審閱紀錄：僅新增「候選引擎」select 與結果 metadata 文字；既有六按鈕／清單／導覽／圖層／頁籤維持不變 |
| 公開標註資料隔離 | 通過 | 未加入外部資料至 fixtures／程式／報告；backlog 保留三項未完成外部驗證任務與授權前提 |

## 3. 回歸驗證（本階段）

| 指令 | 結果 |
|---|---|
| `npm run typecheck` | 通過 |
| `npm test` | **774 passed／3 skipped**（99 test files passed、2 skipped） |
| `.venv/bin/python -m pytest backend/tests -q` | **379 passed／2 skipped** |
| `openspec validate add-eeg-pattern-search --strict` | 通過 |

## 4. 文件更新

- `README.md`：功能摘要與 EEG 候選搜尋章節更新至 Phase 2 5.4–5.8／Phase 3 5.9（載入更多、衍生 Annotation／JSON 匯出、大型檔案分段、PyTorch ranker 引擎與回退、模型版本 metadata）。
- `docs/eeg-pattern-search.md`：更新操作方式、共用狀態／快取、錯誤文案、資料安全、已知限制與驗證清單。
- `docs/eeg-pattern-research-validation-backlog.md`：保留 Phase 1D 未完成授權／外部驗證 blocker 與未來 change 入口。
- `backend/eeg_patterns/PHASE_2_5_8_SEGMENTED_BENCHMARK_REPORT.md`、`backend/eeg_patterns/PHASE_3_5_9_PYTORCH_VS_HEURISTIC_REPORT.md`：效能與模型／heuristic 對照及審閱紀錄。

## 5. 結論

Phase 3 5.9–5.10 之工程整合、回退、版本追溯、文件與合成回歸均完成並通過；**外部標註資料驗證維持未啟動／blocked**，待 `docs/eeg-pattern-research-validation-backlog.md` 所列授權與獨立 change 完成後另行執行。在此之前所有搜尋結果與 PyTorch ranker 維持候選／實驗性定位，不宣稱臨床準確度。
