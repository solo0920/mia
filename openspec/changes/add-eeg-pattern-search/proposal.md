# Proposal

## Why

MIA 的 EEG Viewer 已能顯示多通道波形、時間軸導覽、PSD 與原始 annotations，但使用者面對 64 通道、數分鐘長的錄製時，仍需逐段肉眼尋找棘波、局部慢波、低電位等特殊波形，難以快速定位與反覆檢視。MIA 需要一套「EEG 異常波形搜尋與視覺定位」能力：以可解釋的特徵抽取與候選排序，在波形圖上標示候選事件並一鍵跳轉，協助使用者進行研究與教學檢視；此能力不是自動診斷工具，也不是六類波形的臨床分類器。

本 change 先建立完整規格與分階段計畫，不立即實作。Phase 1A 可在 Phase 0 完成後獨立進行；Phase 1B／1C 需等 `add-dicom-waveform-viewer` 收斂或穩定後再開始，避免與其對 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 的修改衝突。

## What Changes

- **新增 EEG Pattern Search 能力**：在 Library、Picker 與 EEG 工作台共用搜尋按鈕與結果狀態，提供六個 pattern 搜尋按鈕（4 種優先、2 種實驗性），全部顯示候選數量，窄版僅調整呈現方式。
- **六種 pattern 與分級**：
  - 優先：棘波／尖波、局部 Delta 慢波、廣泛慢波、低電位／平坦。
  - 實驗性：3 Hz 棘-慢波、爆發-抑制。
  - 三相波不納入第一版，列為 Phase 2 backlog。
- **三層偵測管線**：Signal Feature Extraction → Pattern Candidate Detection → Candidate Ranking & Dedupe。所有 detector 共用可解釋特徵與去重規則，保留未來以 PyTorch detector／ranker 並存擴充的空間。
- **Channel Quality 與 Artifact Evidence 分離**：品質檢查決定通道是否可靠與是否參與偵測；偽影證據只用於候選排序與人工判讀，不直接宣稱偽影分類。低電位／平坦採嚴格的多通道品質與技術條件。
- **搜尋契約與快取識別**：結果契約包含 `dataFingerprint`（優先 SHA-256，另有明確標記的 stat fallback）、`algorithmVersion`、`detectorVersions`、`parametersHash`、`parameters`、`totalCount`、`returnedCount`、`truncated`、`candidates`、品質摘要與候選特徵；Top-N 預設每種 pattern 50 筆，總數另計。
- **非同步 sidecar 與取消**：偵測由背景 worker 執行，sidecar 主迴圈持續服務 `signal`／`psd`／`ping`／`cancel_search`；搜尋有 `searchId`、合作式取消、過期回應丟棄與切檔保護。若搜尋中 waveform 查詢延遲超過基準門檻，Phase 1A 必須改用 worker process。
- **Fingerprint 與載入快取失效**：載入先提供快速 stat fingerprint，背景補算 SHA-256 並在不重算／不失效快取的前提下升級 key；檔案內容變更時重新載入、清除搜尋結果並在 UI 顯示提示，不靜默沿用舊資料。
- **圖表導覽**：波形上方 sticky 箭頭軌、事件持續區半透明區塊、目前選取垂直定位線；點箭頭、按鈕循環、上一個／下一個、自動顯示並選取對應通道、事件在畫面外時自動平移時間軸。保留使用者目前的振幅刻度，不自動改變波形顯示比例。
- **結果與 Annotation 分離**：搜尋結果是獨立圖層，不寫入 EDF 或原始 annotations；Phase 2 才提供經使用者明確確認的「轉為 Annotation」與結果匯出。
- **搜尋可追溯性**：每次搜尋記錄 `searchId`、檔案識別與 fingerprint、演算法與 detector 版本、參數與 parameters hash、搜尋時間、品質摘要、候選特徵與時間統計。
- **驗證邊界**：Phase 1 以合成訊號測試為必要驗收；`S001R04.edf` 只用於 UI／效能／偽影觀察，不作為準確度驗證。公開標註資料（如 CHB-MIT、TUH EEG Events）需在 Phase 0 確認授權、標註定義與治理流程，Phase 1D 以獨立研究驗證方式建立 baseline，不宣稱臨床準確度。
- **不在本 change 範圍**：不改動 `add-dicom-waveform-viewer` 或其他 active changes；第一版不提供診斷結論、臨床警示、腦死判定、Montage／參考電極重算、EDF 寫入或模型推論。

## Capabilities

### New Capabilities

- `eeg-pattern-search`: 定義 EEG 異常波形搜尋的六種 pattern、三層偵測管線、搜尋契約與 Top-N／NMS 語意、Channel Quality 與 Artifact Evidence 分離、fingerprint 與快取識別、非同步 sidecar／取消／競爭保護、可追溯性，以及 Library／Picker／EEG 工作台共用的搜尋 UI 狀態。

### Modified Capabilities

- `eeg-viewer`: 新增 pattern 搜尋圖層與視覺定位需求：箭頭軌、持續區塊、目前定位線、點擊與循環跳轉、自動顯示通道與平移時間軸、保留振幅刻度，以及搜尋結果與原始 annotations 分離。
- `eeg-workbench`: 新增 pattern 搜尋跨模組共用狀態需求：Library 預覽、Picker 與 EEG 工作台共用搜尋狀態與快取，切換檔案與搜尋競爭處理一致，且不改變既有工作台頁籤與分析入口。

## Impact

- 文件與 OpenSpec：新增 `openspec/changes/add-eeg-pattern-search/`（proposal、design、delta specs、tasks）；本階段只建立規劃文件，不修改程式碼、不修改其他 active changes。
- Backend（Phase 1A）：新增 `backend/eeg_patterns/` 品質檢查、特徵抽取、detector、排序／去重模組；修改 `backend/eeg_service.py` 加入非同步偵測、cancel、fingerprint 與載入快取失效；若使用 SciPy，於 `backend/requirements.txt` 明列 `scipy`。
- Shared／Main／Preload（Phase 1A）：`src/shared/types.ts`、`validation.ts`、`src/main/eeg/`、`ipc-handlers.ts`、`preload/bridge.ts` 新增搜尋契約、fingerprint、取消與狀態事件。
- Renderer（Phase 1B／1C，需等 DICOM change 收斂）：`src/renderer/src/store/eeg-store.ts`、`EegViewer.tsx`、`eeg-draw.ts`、`EegModule.tsx`、`LibraryModule.tsx`、`LibraryPickerDialog.tsx`、`LibraryFilePreview.tsx`、共用 `EegPatternSearchBar` 與樣式。
- 測試與驗證：Python 合成訊號與非同步／fingerprint 測試、renderer 搜尋狀態／UI／導覽測試、效能基準報告；Phase 1D 才視授權與治理核准情形進行公開標註資料 baseline。
- 相依套件：第一版不新增第三方套件，優先用既有 NumPy／MNE；若使用 `scipy.signal` 則明列 SciPy。
