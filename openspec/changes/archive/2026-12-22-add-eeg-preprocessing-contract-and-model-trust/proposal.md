# Proposal

> 狀態：本 change 為規劃文件；**A0／A1 尚未實作**。後續實作另開 `add-eeg-preprocessing-contract`／`add-eeg-model-trust-evaluation` 並引用歸檔後主規格，不複製第二份規格。

## Why

MIA 已具備 EEG Viewer、離線分析工作台（Filter＋Average Reference）、異常波形候選搜尋、PyTorch 模型工作台（訓練／驗收）與本機 fixture 串流，但這些功能目前沒有一份共同、版本化且有 hash 的前處理契約。實際狀況是：

- 離線分析工作台使用 MNE 零相位 FIR 與 `average_reference`（`backend/eeg_analysis/`）。
- PyTorch 工作台固定使用 1–40 Hz bandpass、128 Hz resample、0.5–3.5 s epochs（385 samples，MNE 端點含入）與 train-only frozen z-score（`backend/pytorch_workbench/`）。
- 方法論文件中的參考即時管線使用因果 IIR、4 s ring buffer（160 Hz 為 640 samples）以及不同的標準化／EA 配置；區段範例又有 per-trial Z-score 與固定 `eps` 的寫法。
- MNE `tmin=0, tmax=4` 會切出 641 samples，與線上 640 samples 不一致；EA 在伏特單位下使用絕對 `eps` 會被正則項蓋過；Average Reference 後再做 EA 會使協方差缺秩；頻段壓力測試若在已帶通資料上執行會失效；跨主機 marker 時鐘與 late marker 處置也尚未定義。

若直接開始實作模型、去噪、ONNX 或即時串流，這些不一致會造成 train–serve skew、錯誤的模型可信度結論、無法重現的資料處理，以及後續功能各自重造契約。因此先以 planning-only change 固定契約與 Model Trust Gate 的規格、現況盤點、相容性矩陣、A0／A1 驗收條件與風險清單，再另開實作 change。

## What Changes

- **新增 `eeg-preprocessing-contract` 規格**：定義 `PreprocessingContract` 的必要欄位、單位、通道順序、`reference → EA` 預設順序與 rank-deficient 預設 `truncate`／明示 `floor` 的 eigenvalue policy、EA 演算法細節（`covariance_estimator=center_sample`、`relative_eigen_floor` v1 預設 `1e-6`、`relative_psd_tolerance` 預設 `1e-9`、負特徵值與 condition number 定義、metadata canonical hash）、**EA 契約 v1 的 \(\bar{R}\) 只由指定校準段以 float64 估計後凍結，記錄校準來源資料與 `calibration_sha256`／`rbar_sha256`，評估資料不得參與，離線與線上共用同一矩陣**、濾波器類型／相位、視窗端點語意、標準化 profile、事件時間基準、canonicalization 與單一 Python `contract_sha256`、外部統計 artifact hash、舊資料唯讀相容與拒絕條件。
- **新增 `eeg-model-trust-evaluation` 規格**：定義 A1 Model Trust Gate 的可凍結實驗程序與 `provisional` 數值門檻、四態 `passed／failed／inconclusive／not_executed` 與「門檻未 confirmed 一律 not_executed」前置檢查、受試者層級多 seed 聚合與 CI 有效性規則、pilot（S001–S008；上游 `eegmmidb` 共 109 位、repo 目前僅 S001–S010）與 S011+ 同資料集 subject-independent final holdout（預先註冊固定選取規則與 QC、使用鎖定順序與結果揭露後不可重用，目標 20 位、最低 10 位）、由 raw 重新開始且保留 60 Hz notch 的頻段壓力測試、受試者平均＋CI 的 channel ablation、subject-wise LOSO／多 seed／subject-level bootstrap 信賴區間、最低資料需求、聚合規則、報表必要欄位與非臨床邊界。
- **修改 `pytorch-model-workbench` 與 `eeg-analysis-contracts` 的規格邊界**：既有離線 zero-phase FIR 與 385 samples 舊模型保留 legacy 語意、顯示與唯讀，本階段不做遷移工具、不回填 legacy metadata；新訓練／驗收／部署必須綁定契約與統計 hash；無契約或 legacy 未綁定者不得進入新的契約推論路徑。
- **交付規劃與評估文件**：`proposal.md`、`design.md`、delta specs、`tasks.md`、`inventory-and-compatibility.md`（現況盤點、相容性矩陣與 E 欄位對應表）、`acceptance-and-risks.md`（A0／A1 驗收條件、EA 演算法與凍結校準矩陣測試案例、四態邊界案例、門檻上界理由、legacy 必要測試與風險清單）。
- **固定關鍵決策**：新契約視窗採半開區間 `[tmin, tmax)`；parity 只比較相同契約的離線與線上路徑，零相位 FIR 與因果 IIR 不要求數值一致，線上部署必須使用因果契約訓練或拒絕載入；EA／reference 預設固定 `reference → EA`，rank-deficient covariance 預設 truncate（floor 僅明示數值穩定且不恢復秩），\(\bar{R}\) 只由指定校準段以 float64 估計後凍結並供離線／線上共用；A1 採四態、正式 Gate 先檢查 threshold_status，未 confirmed 一律 `not_executed`；數值門檻於 baseline／pilot 與人工確認前維持 `provisional`，不得事後調整或手動覆寫；legacy 紀錄不回填，後續 A0／A1 change 只引用主規格。

## Capabilities

### New Capabilities

- `eeg-preprocessing-contract`: 定義跨訓練、校準、驗收、推論與錄製共用的版本化前處理契約、canonical hash、視窗／單位／參考／EA（truncate／floor、秩與 condition number）／標準化語意、時間與 marker 基準、舊資料相容與拒絕條件。
- `eeg-model-trust-evaluation`: 定義由 raw 出發的偽影捷徑稽核（頻段壓力測試、channel ablation）、subject-wise 泛化評估（LOSO、多 seed、信賴區間）、四態 Gate 與門檻前置檢查、pilot／S011+ final holdout 預先註冊選取與 QC、資料充足性門檻、可追溯報告。

### Modified Capabilities

- `pytorch-model-workbench`: 訓練與驗收需保存契約與統計 artifact hash、對不符或 legacy 未綁定模型拒絕新語意使用；驗收 UI／API 需呈現 A1 Gate 結果。
- `eeg-analysis-contracts`: 既有離線 zero-phase FIR 與平均參考的 Recipe 行為不變；新契約不得默默改變舊 Run 語意，legacy 資料唯讀且不得捏造 hash。

## Impact

- 僅新增 `openspec/changes/add-eeg-preprocessing-contract-and-model-trust/` 下的規劃文件與 delta specs；不修改 App 程式碼、不新增套件、不執行 Apply、不 commit、不改動既有 OpenSpec changes。
- 參考既有文件與程式碼：`backend/eeg_analysis/`、`backend/pytorch_workbench/`、`backend/streaming/`、`docs/eeg-engineering/01`–`07`、`docs/eeg-analysis-foundation.md`、`docs/pytorch-workbench-runtime.md`、`docs/eeg-streaming-foundation.md`。
- 後續實作不在本 change：A0 契約實作（另開 `add-eeg-preprocessing-contract`）、A1 信任驗證、A2 可解釋性、B1 離線分析基礎、C 即時串流最小切片；E 僅定義邊界與必要欄位，不實作完整治理系統。
- 本 change 完成 strict validation 後提交規劃審閱；`[使用者驗收]` 由使用者人工檢閱後自行勾選。
