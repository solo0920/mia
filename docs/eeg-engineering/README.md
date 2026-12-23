# EEG 工程技術文件索引

本目錄整理 MIA EEG 相關的神經工程方法論、參考實作與 App 強化評估。內容供研究與教學參考，**不是臨床診斷、治療或腦死判定指引**；任何臨床用途必須由合格醫療人員依完整病史、檢查條件、montage 與正式程序判讀。

> 重要區分：本目錄的「參考設計」與程式碼片段來自方法論整理，**不代表目前 App 已具備**。App 的現況、缺口與既有功能強化建議以 [`05-app-gap-analysis.md`](05-app-gap-analysis.md) 為準；下一步方案比較見 [`06-app-enhancement-options.md`](06-app-enhancement-options.md)。所有新功能都應以獨立 OpenSpec change 規劃，沿用既有治理、安全與稽核邊界。


> 2026-12-23 現況補充：App 已整合 PyTorch 進階訓練／續訓、單一超參數 sweep paired 統計、ONNX／TorchScript 匯出與量測校準、服務角色分離／Artifact Registry、loopback 本機 LLM 導讀、即時串流 ONNX 推論看板；EEG 分析工作台已含 Montage 互動編輯、ERP／TFR／地形圖、ICA 元件管理、Source Localization 研究預覽、Causal 預覽、SNIRF／fNIRS 與報告匯出，封裝版新增 bundled Python runtime（`resources/python`）。詳細實作與限制見 [`../pytorch-workbench-runtime.md`](../pytorch-workbench-runtime.md)、[`../eeg-analysis-foundation.md`](../eeg-analysis-foundation.md) 與 [`../eeg-streaming-foundation.md`](../eeg-streaming-foundation.md)；本目錄方法論與未實作 backlog 仍需依各 OpenSpec change 驗收，不宣稱臨床或外部準確度。

## 文件分類

> 2026-12-22 審閱修正：EA 正則化的尺度問題、MNE 視窗端點造成 641 vs 640 樣本、LSL 跨主機時鐘校正、Average Reference 後 EA 降秩、頻段壓力測試需由 raw 重新開始、校準與線上前處理一致性等，已同步補入文件；完整 A0/A1 方案見 [`07-a0-a1-next-step-plan.md`](07-a0-a1-next-step-plan.md)。

| 文件 | 主題 | 主要內容 |
| --- | --- | --- |
| [`01-signal-noise-and-processing.md`](01-signal-noise-and-processing.md) | 訊號、偽影與前處理 | 常見 EEG 波形特徵與代表意義、雜訊／偽影分類、六類去噪方法比較、離線與線上處理流程、資料處理規劃 |
| [`02-model-training-augmentation-and-interpretability.md`](02-model-training-augmentation-and-interpretability.md) | 模型訓練與可信度 | MNE + PyTorch EEGNet 流程、前處理與切分、資料增強、防捷徑驗證、EEGNet 空間濾波器地形圖、Haufe 活化模式、Captum Integrated Gradients |
| [`03-realtime-inference-and-recording.md`](03-realtime-inference-and-recording.md) | 即時推論與錄製 | 有狀態因果 IIR、環形緩衝區、ONNX Runtime、LSL、FastAPI/WebSocket 二進位封包、Parquet 錄製與事件標記對齊、事後切 Epochs |
| [`04-cross-subject-adaptation-and-hot-reload.md`](04-cross-subject-adaptation-and-hot-reload.md) | 跨受試者校準與熱重載 | AdaBN、凍結層 vs 差異學習率微調、歐幾里得對齊（離線／線上）、模型與前處理契約、零中斷熱重載、狀態重置矩陣 |
| [`05-app-gap-analysis.md`](05-app-gap-analysis.md) | App 現況與缺口評估 | 能力盤點（附程式碼／文件依據）、缺口矩陣、既有功能強化、資料與雜訊處理規劃、風險與整合約束 |
| [`06-app-enhancement-options.md`](06-app-enhancement-options.md) | 強化方案選項 | 多個可選方案、範圍／依賴／風險／驗收、比較矩陣、建議順序與待決策問題 |
| [`07-a0-a1-next-step-plan.md`](07-a0-a1-next-step-plan.md) | 下一步執行方案（A0 → A1） | 審閱意見修正、PreprocessingContract 必要欄位、A0 parity 測試矩陣、A1 Model Trust Gate、模組責任邊界與待確認事項 |

## 與既有 App 文件的關係

本目錄不取代既有功能契約與實作文件，兩者對照閱讀：

- EEG 離線分析工作台：[`../eeg-analysis-foundation.md`](../eeg-analysis-foundation.md)
- EEG 本機即時串流：[`../eeg-streaming-foundation.md`](../eeg-streaming-foundation.md)
- EEG 異常波形候選搜尋：[`../eeg-pattern-search.md`](../eeg-pattern-search.md)
- 候選搜尋研究驗證 backlog：[`../eeg-pattern-research-validation-backlog.md`](../eeg-pattern-research-validation-backlog.md)
- PyTorch 模型工作台：[`../pytorch-model-workbench.md`](../pytorch-model-workbench.md)、[`../pytorch-workbench-runtime.md`](../pytorch-workbench-runtime.md)
- 治理與評估：[`../eeg-dicom-governance.md`](../eeg-dicom-governance.md)、[`../ai-platform-evaluation.md`](../ai-platform-evaluation.md)

## 文件中使用的標記

- **參考設計**：方法論或尚未在 App 實作的建議架構。
- **現況**：依目前 repo 程式碼與文件可確認的能力。
- **缺口**：現有 App 尚未具備或需要修正的不一致。
- **可強化**：既有功能可擴充或補強，但不改變原有契約語意。
- **研究參考**：輸出僅供候選、實驗或教學，不宣稱臨床敏感度／特異度／準確度。
- 範例訊號以 `µV`、時間以秒、頻率以 Hz 表示；`C` 為通道數、`T` 為時間樣本數、`N` 為 trial 數。

## 邊界提醒

- 所有參考程式碼皆為概念示例，未在本專案測試；實際落地必須依賴套件可用性、型別契約、錯誤處理、單元／整合測試與安全審查重新設計。
- 現有 App 的 renderer 不可直接連網、直接存取檔案系統或啟動 Python；所有網路、LSL、檔案與模型執行必須經主程序或受控 Python 後端，並經 allowlist IPC。
- 任何外部 EEG 資料集、模型 checkpoint 與衍生輸出都受既有治理閘門、隱私分類與稽核約束；研究候選與模型分數不得寫成臨床結論。
- 本目錄不新增任何執行期相依套件；若後續方案需要 `onnxruntime`、`pylsl`、`pyarrow` 等套件，必須在對應 change 明確列出封裝與缺環境時的行為。
