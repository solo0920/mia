# Tasks

> A1 實作範圍：四態 Gate、統計、ablation、raw 壓力測試、S011+ 選取／QC／治理、不可變報告、legacy／契約綁定與 API／UI；先寫測試再實作；不下載外部資料、不做遷移工具、不 commit。

## 1. 核心與測試

- [x] 1.1 新增 `backend/tests/test_model_trust_gate.py`（先寫測試，red）：四態邊界全部案例、聚合順序、threshold provisional 前置、CI 有效性、seed 聚合不膨脹 N、channel ablation 邊界／缺電極、壓力測試邊界、報告欄位／不可變／legacy 不 passed、門檻確認不可覆寫。
- [x] 1.2 新增 `backend/tests/test_model_trust_holdout.py`（先寫測試，red）：pilot S001–S008 邊界、S011+ 選取／QC／排除紀錄、最少 10 位／目標 20、治理 readiness、鎖定順序與重用違規、命名限制、外部資料未核准。
- [x] 1.3 新增 `backend/tests/test_model_trust_stress.py`（先寫測試，red）：由 raw 重做、跳過常規 bandpass、>40 Hz 保留 60 Hz notch、<4 Hz 分支、raw hash／metadata、剩餘契約步驟。
- [x] 1.4 新增 `backend/model_trust/`（errors、policy、statistics、gate、stress、holdout、validation、__init__），實作上述行為。
- [x] 1.5 擴充工作台契約綁定與拒絕測試，並更新既有工作台測試之新契約預期；確認 legacy 385 唯讀可評估、無遷移工具。

## 2. 整合與回歸

- [x] 2.1 將新訓練／驗收 worker 綁定 `PreprocessingContract`、`contract_sha256`、`stats_sha256`，驗收不符契約／stats／shape 以結構化錯誤拒絕；既有不可變驗收與比較行為保留。
- [x] 2.2 新增 Model Trust API router、工作台 context 的 `gateReports` 與 UI 四態／pilot／provisional／非臨床聲明顯示，新增 API 與 renderer 測試。
- [x] 2.3 跑新增測試與既有 `backend/tests`、相關 renderer 測試、`npm run typecheck`、`openspec validate add-eeg-model-trust-evaluation --strict`；確認無新增 skipped、回報改動檔案與結果。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 使用者人工審閱 A1 改動檔案、測試結果與邊界行為後自行勾選；AI 不代勾。
