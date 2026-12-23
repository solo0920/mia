# Proposal

## Why

主規格 `eeg-model-trust-evaluation` 與 `pytorch-model-workbench` 已定義 A1 Model Trust Gate 的四態判定、統計一致性、raw 重做壓力測試、channel ablation、S011+ final holdout 治理與報表／UI 邊界，但目前只有 A0 preprocessing contract 核心，尚無可執行的 A1 實作。本 change 只做 A1，不實作 A2／B1／C／D，也不下載或改寫 S011+ 正式資料。

## What Changes

- 新增 `backend/model_trust/` 套件：
  - `policy.py`：程序與 provisional／confirmed 門檻政策、canonical hash、baseline 證據確認；禁止事後改門檻或手動覆寫。
  - `statistics.py`：受試者層級多 seed 聚合、seed 變異另報、固定 seed subject-level bootstrap 95% CI、CI 有效性；主要效能、channel ablation、頻段壓力測試四態邊界判定。
  - `gate.py`：四態聚合優先序、正式 Gate threshold_status 前置檢查、legacy／契約不符拒絕、pilot observations 與正式結果分離、不可變 A1 報告建立／查詢／雜湊驗證。
  - `stress.py`：由 raw 重做 >40 Hz（固定保留 60 Hz notch）與 <4 Hz 壓力分支，跳過原契約常規 bandpass，記錄 raw hash／被跳過步驟／濾波參數，再套用契約其餘步驟。
  - `holdout.py`：pilot S001–S008／保留 S009–S010 邊界、S011+ 預先註冊遞增選取（目標 20、最低 10）、QC 與排除紀錄、治理 readiness、`同資料集 subject-independent final holdout` 命名、使用鎖定與揭露後重用拒絕。
  - `validation.py`：模型 bundle 契約／stats／checkpoint／source hash 與 shape／channel 檢核，legacy 唯讀不回填。
- 更新 PyTorch 工作台後端訓練／驗收路徑：新訓練工作建立並綁定 `PreprocessingContract`、`contract_sha256`、`stats_sha256`；驗收檢查契約、統計與輸入形狀／通道順序，不符以結構化錯誤拒絕；既有無契約模型維持 legacy 可讀、唯讀、無遷移工具。
- 新增受認證保護的 Model Trust API 與 PyTorch 工作台 Gate 報告查詢；UI 呈現整體與各檢查四態、metric／CI／threshold／threshold status、pilot／正式標示、S011+ holdout 隔離、研究用途非臨床診斷聲明，不隱藏 failed／inconclusive／not_executed／provisional。
- 先寫測試再實作，涵蓋主規格與 `acceptance-and-risks.md` §2.8 全部四態邊界、CI 無效、seed 聚合不膨脹 N、raw 壓力測試與 60 Hz notch、channel ablation、S011+ 選取／QC／治理／鎖定／命名、legacy 不可 passed、報告不可變與 API／UI。

## Capabilities

### New Capabilities

- 無新增 capability；實作主規格 `eeg-model-trust-evaluation` 與 `pytorch-model-workbench` 已定義行為。

### Modified Capabilities

- 無規格 delta；本 change 設 `skip_specs: true`，以 `openspec/specs/eeg-model-trust-evaluation/spec.md`、`eeg-preprocessing-contract/spec.md`、`pytorch-model-workbench/spec.md`、`eeg-analysis-contracts/spec.md` 為唯一規範來源。

## Impact

- 新增 `backend/model_trust/`、Model Trust API router、測試與 A1 報告 UI；additive 調整 `backend/pytorch_workbench/`、`backend/server/`、`src/shared/`、`src/main/pytorch/`、renderer PyTorch 驗收畫面與測試。
- 不新增 pip／npm 相依、不變更既有 `EegAnalysisRecipe`／`recipe_sha256`／分析 Run Manifest、不下載外部資料、不實作遷移工具、不 commit。
- 未完成 S011+ 實際資料上架與人工門檻凍結前，正式 A1 Gate 維持 `not_executed`；pilot 只呈現 observations。
