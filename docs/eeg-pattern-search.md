# EEG 異常波形候選搜尋（add-eeg-pattern-search Phase 1B–1C／Phase 2 5.4–5.8／Phase 3 5.9）

本文件說明 MIA EEG 工作台的「異常波形候選搜尋」Phase 1B–1C、Phase 2 5.4–5.8 與 Phase 3 5.9：候選搜尋、共用狀態與快取、錯誤狀態、結果摘要與操作方式、波形箭頭軌／Canvas 搜尋圖層／視覺導覽、敏感度參數 profile 與可追溯的 `parameters`／`parametersHash`、Top-N「載入更多」、經確認的衍生 Annotation／JSON 匯出、大型檔案重疊分段搜尋，以及可切換的 PyTorch ranker（含模型版本 metadata 與 heuristic 回退）。此功能僅供研究／教學參考，輸出為候選事件與候選分數，不是疾病診斷或臨床警示；所有候選仍需人工判讀確認。

## 1. 能力範圍與非診斷邊界

- 搜尋結果一律以「候選」「候選分數」「候選區段」呈現，畫面標示「僅供研究／教學參考」。
- 低電位／平坦項目一律使用「低電位／平坦候選區段」，不使用診斷性字眼。
- 候選分數只用於同一 pattern 內排序，不是機率，也不能跨 pattern 比較。
- 搜尋結果是獨立於 `meta.annotations` 的搜尋圖層狀態；不寫入 EDF／原始檔案、不自動新增或修改 annotations、不改動振幅刻度，也不新增工作台根層頁籤或分析入口。
- **Montage／參考電極與空間分組**（Phase 2 5.5）：`backend/eeg_patterns/spatial.py` 由 channel 名稱與 context metadata 解析電極位置、左右半球、前後區域與 space group，支援 bipolar pair 名稱與 montage／reference（raw／average／bipolar／referential／linked-reference／custom）描述；僅供品質檢查、artifact evidence、detector 空間支持與溯源資訊使用，**不重算 montage／參考電極、不重新參考或改寫原始訊號**。解析結果記錄於 quality `settings`／每通道 `spatial` 與 detector `features`；`parameters.spatial` 記錄 `spatial-1.0.0` 規則版本與 `reReferenceApplied: false`。
- **偽影排除強化**：Channel Quality 與 Artifact Evidence 保持分離；Artifact Evidence（眼動樣態、肌電樣態、電極突波樣態、線路雜訊樣態）只作為候選分數的 bounded ranking penalty（每種證據 0.06–0.12、總上限 0.30，寫入 `features.artifactPenalty`），不刪除候選、不直接把通道宣稱為確定偽影；眼動樣態證據優先要求 frontal／anterior 空間位置或未知名稱，避免把枕區高振幅慢波誤列為眼動證據。
- **三相波 detector（backlog）**：第一版與目前 Phase 2 5.5 仍未加入 `triphasic_wave` kind／按鈕／worker 結果；`parameters.spatial.triphasicWaveDetector` 標記為 `"backlog"`，待 montage／空間分組、背景特徵與經授權標註資料驗證完成後另行實作，限制記錄於 [`docs/eeg-pattern-research-validation-backlog.md`](eeg-pattern-research-validation-backlog.md)。
- 六種搜尋項目（相同順序顯示於所有入口）：
  - 優先：棘波／尖波、局部 Delta 慢波、廣泛慢波、低電位／平坦候選區段
  - 實驗性：3 Hz 棘-慢波、爆發-抑制（按鈕與結果皆有「實驗性」標示）
  - 第一版不提供三相波項目。

## 2. 操作入口與操作方式

共用元件 `EegPatternSearchBar` 使用同一組 `eeg-store` 狀態與事件訂閱，掛載於：

1. **資料庫（Library）**：選取 EEG 檔案並完成預覽載入後，搜尋列位於 `.library-file-meta-row` 右側；預覽內嵌的 `EegViewer` 不重複顯示搜尋列。
2. **資料庫選擇對話框（Library picker）**：預覽資訊列顯示搜尋列；等待 EEG 預覽載入或目前 active EEG 路徑不符時全部按鈕停用，載入且符合目前檔案後啟用。
3. **EEG 工作台**：`EegViewer` meta 區顯示同一搜尋列；與 Library 預覽共享同一 store 與已完成快取。

### 搜尋列狀態與操作

- **六個按鈕**：皆有 waveform SVG、名稱、實驗性 badge（若有）與候選數量。數量使用去重後 `totalCount`（truncated 時仍顯示總數）；未搜尋顯示 `—`，0 筆顯示 `0`。窄版（容器寬度 < 560px）切換為雙欄精簡 layout，仍保留全部名稱、數量與實驗性資訊，不隱藏數量。
- **參數 profile 與敏感度設定**：搜尋列提供「參數 profile」選單（高特異度 `high_specificity`／平衡 `balanced`／高敏感度 `high_sensitivity`）與「敏感度」滑桿（0.5–1.5，預設 1.0；步進 0.05），三處入口共用同一 `eeg-store` 設定。Profile 決定偵測門檻基準與 NMS 合併策略，敏感度再調整有效門檻與 NMS：高特異度使用較嚴格門檻與較積極同類合併，高敏感度使用較寬鬆門檻與較保守合併；有效門檻、NMS 數值、profile id、sensitivity、profileVersion、thresholdScale 全部寫入結果 `parameters`，並由 canonical JSON 計算 `parametersHash`。切換設定會取消／丟棄目前搜尋並清除選取，下一次搜尋以新設定送出請求；不同設定對應不同 `parametersHash` 快取 key（新設定快取失效並重建，切回舊設定可重用其 keyed 快取）。
- **候選引擎（Phase 3 5.9）**：搜尋列提供「候選引擎」選單（`heuristic` 啟發式基準／`pytorch` PyTorch ranker，實驗性）。`pytorch` 先以既有 heuristic detectors 產生候選，再以輕量 PyTorch 1D-CNN ranker 依候選特徵重新計分（`0.5 × heuristic + 0.5 × ranker`），之後仍走同一套 NMS／排序／Top-N 與 `EegPatternCandidate` 契約；模型失敗時自動回退 heuristic。`parameters.engine`／`parameters.ranker` 納入 `parametersHash` 與快取分離；結果附 `engine` 與 `modelMetadata`（modelId、modelVersion、weightsVersion、featureSchemaVersion、torchVersion、fallbackToHeuristic 等）。可用環境變數 `MIA_PATTERN_RANKER_CHECKPOINT` 指定 checkpoint，未指定時使用 deterministic seeded weights；此 ranker 尚未以核准標註資料訓練驗證，不宣稱準確度。
- **點選按鈕與載入更多**：第一次點擊搜尋六種 pattern（要求 `kinds` 預設全部六種、`topN` 預設 50），完成後選取該按鈕對應 kind 的第一筆候選；同一搜尋進行中再點其他按鈕不啟動第二個搜尋，只更新最後點選的 `pendingKind` 並在完成後跳到該 kind 第一筆。完成後再次點擊同一 kind 時，在回傳的 Top-N 候選內循環下一筆（尾端回繞），不重新搜尋；點選其他 kind 直接沿用相同 key 的快取或重新搜尋，並選取該 kind 第一筆。`truncated` 且仍有未載入候選時顯示「載入更多候選」按鈕，每次將 `topN` 提高 50（上限 500），完成後 `returnedCount` 增加、`totalCount` 與 `truncated` 依實際結果更新，且保留目前選取候選與只在實際回傳候選內循環的語意。
- **載入中**：active EEG 尚未載入或 `expectedPath` 與 active EEG 不符時，狀態顯示載入／等待文字、所有按鈕 disabled；檔案資訊列顯示「已載入」或「等待載入」。
- **搜尋中**：狀態顯示「搜尋中…（最後點選項目）」與「取消搜尋」；目前 pending kind 按鈕 disabled／`aria-busy`，其他按鈕可點選以更新 `pendingKind`。按「取消搜尋」先進入 `cancelling`，待後端 worker 確認停止的回應到達才轉 `cancelled`；取消結果不快取、不選取。
- **錯誤與重試**：顯示錯誤專屬文案與錯誤細節，提供「重試」按鈕重試最後點選的項目；見下方錯誤狀態段落。
- **結果摘要與候選清單**：
  - 摘要標題顯示「`kind 名稱` · `n/N`」（`n` 為目前選取候選在回傳清單的序號，`N` 為該 kind 的 `returnedCount`）。
  - `truncated` 時另行顯示「顯示前 `returnedCount`／共 `totalCount` 筆」。
  - 所選候選顯示時間與峰值時間、通道與峰值通道、持續時間、候選分數（並標示非機率、僅供同一 pattern 排序）與候選 `qualityWarnings`；結果層級 `quality.warnings`／非 good 通道也有品質警告。
  - 上一個／下一個按鈕在回傳的 Top-N 候選內循環，不存取未回傳候選；無候選時停用。
  - 候選清單預設展開，可「收合候選清單」／「展開候選清單」；清單點選會同步 `selectedPattern`、摘要與選取樣式。
  - 0 筆時顯示「`{kind 名稱}`：目前沒有符合條件的候選（0 筆）。」，導覽停用且不顯示空清單。
- **衍生 Annotation／JSON 匯出（Phase 2 5.7）**：結果區提供「轉為 Annotation」與「匯出 JSON」按鈕，兩者都先開啟明確確認視窗，按「取消」不呼叫後端也不寫入；按確認後才將目前結果寫入獨立衍生檔案（`<dataRoot>/derived/pattern-annotations/` 或 `<dataRoot>/derived/pattern-exports/`）。內容以 canonical JSON 序列化並回傳 sha256，包含 `dataFingerprint`、`algorithmVersion`、`detectorVersions`、`parametersHash`、`parameters`、品質資訊、候選 features 與 `notWrittenToSource: true`；Annotation 檔另含衍生 `annotations` 清單。**不修改原始 EDF／BDF／BrainVision／EEGLAB／FIF，也不寫回 `meta.annotations`**；同輸入重複匯出得到相同位元與 sha256。
- **大型檔案重疊分段（Phase 2 5.8）**：完整 float32 snapshot 超過 256 MiB 時，後端自動以重疊時間分段處理（每段 snapshot ≤ 256 MiB、預設 2.0 秒 overlap；`parameters.segmentation` 記錄 mode／segmentSamples／overlapSamples／overlapSeconds／segmentCount）。每段獨立建立品質／特徵與六種 detector，候選時間平移後跨段合併、NMS 去重與 Top-N 排名；任一段記憶體 admission 不足仍回 `PATTERN_MEMORY_INSUFFICIENT`，無法再分段時回 `PATTERN_INPUT_TOO_LARGE`；搜尋期間 sidecar 持續回應 `signal` 查詢。
- **檔案變更通知**：指紋升級不影響已完成快取；指紋／檔案內容變更時清除該檔搜尋結果與選取，並顯示提示（可由「關閉提示」關閉）。
- **導覽定位與搜尋圖層（Phase 1C）**：
  - 波形上方 sticky DOM 箭頭軌與 canvas overlay 使用同一時間→plot x 換算，與時間軸、DPR 與目前時間窗同步；每個候選顯示箭頭，近距離密集事件自動分層排列避免重疊。
  - 候選持續時間以 plot 內半透明區塊表示（短事件為窄帶），目前選取候選顯示垂直定位線；預設不改動振幅刻度。
  - 點擊箭頭、候選清單、上一個／下一個或重複點選 pattern 按鈕（Top-N 循環）皆同步 `selectedPattern`、摘要 `n/N`、清單與箭頭選取樣式。
  - 選取候選時若 `peakChannel` 被隱藏會自動顯示，設為 `selectedChannel` 並更新 PSD；事件未完整位於目前時間窗內時自動平移 `t0` 將事件納入視窗，保留 `windowSec` 並依錄製長度限制邊界。
  - `EegViewer` meta 區提供「隱藏搜尋圖層／顯示搜尋圖層」切換：只顯示或隱藏箭頭軌、持續時間區塊與定位線，不影響原始 `meta.annotations`、波形與搜尋結果摘要／清單。
  - 切換檔案時取消／丟棄 old 搜尋、清除 `selectedPattern` 與搜尋圖層；不自動搜尋新檔，不把搜尋結果寫回任何檔案的 annotations 或原始檔案。
  - 隱藏中的 EEG 工作台檔案 panel 不量測、不要求 signal、不重繪 canvas；顯示後以目前選取與時間窗重繪。

## 3. 共用狀態與快取（`eeg-store`）

- **狀態**：
  - `activeSearch`：`searchId`、`fileId`、`dataFingerprint`、`algorithmVersion`、`detectorVersions`、`parametersHash`、`profile`、`sensitivity`、`engine`、`status`（`queued`／`running`／`cancelling`／`completed`／`cancelled`／`failed`）、`startedAt`、`completedAt`、`error`、`errorCode`、`kinds`、`topN`、`cacheKey`。同一時間只顯示一個目前搜尋狀態；sidecar 限制為單一 running detection，並非整個應用程式只能有一份搜尋或快取。
  - `completedByKey`：依 cache key 保留各檔案已完成結果，供切檔返回與 Library → EEG 工作台沿用。
  - `selectedPattern`：`{ kind, candidateId }`。
  - `pendingKind`：搜尋進行中最後點選的 kind。
  - `patternNotice`：fingerprint／檔案變更提示文字。
  - `patternOverlayVisible`：搜尋圖層（箭頭軌／持續時間區塊／定位線）顯示狀態，預設顯示；與 `meta.annotations` 獨立。
  - `patternProfile`／`patternSensitivity`／`patternEngine`：目前參數 profile（預設 `balanced`）、敏感度（預設 `1.0`）與候選引擎（預設 `heuristic`，可選 `pytorch`）；變更時取消 active search、清除 `selectedPattern`／`pendingKind`，保留各 `parametersHash` 的已完成快取。
- **Cache key**：`fileId | fingerprintKey | algorithmVersion | canonical(detectorVersions) | parametersHash`，其中 `fingerprintKey` 為 `sha256:<sha>`、`stat:<sizeBytes>:<mtimeMs>` 或 `missing`；`canonical(detectorVersions)` 依 key 排序序列化。`parametersHash` 包含 `topN`、`profile`、`sensitivity`、`engine`、`ranker` 靜態 metadata、`profileVersion`、`thresholdScale`、`segmentation`、完整品質／detector 有效門檻與 NMS 有效值，因此切換 profile／敏感度／引擎或 topN 會使快取 key 失效並重建，切回相同設定可重用既有 key 的快取。
- **重用語意**：
  - 同檔案、fingerprint、kinds、Top-N 且進行中：重用原搜尋並更新 `pendingKind`。
  - 已完成且 key 相符：直接使用快取結果，更新 `activeSearch`／`selectedPattern`，不呼叫後端。
  - 同檔案不同 Top-N／參數：cache key 不同，各自保留快取並可切回重用。
  - 多檔案：各檔已完成快取並存；切檔只取消／丟棄 old active search 並清除選取，不自動搜尋新檔，保留已完成快取。
  - Library 預覽完成搜尋後開啟到 EEG 工作台：沿用同 fileId／fingerprint／參數的已完成快取，不重新搜尋。
- **競爭與取消保護**：
  - 切檔或觸發不同 key 搜尋時先送 `cancelPatternSearch`、遞增 local epoch 並丟棄舊回應；任何舊 `searchId`／`fileId`／fingerprint 不符的回應不得更新目前狀態。
  - 在新檔主動觸發搜尋時立即啟動新搜尋流程，不等待舊搜尋完成；若後端回 `PATTERN_SEARCH_BUSY`，新搜尋維持 `queued` 並短間隔重試直到舊 worker 停止後送出新請求。
  - `cancel_search` ACK 只表示取消請求已接受，不等於 worker 已停止；renderer 先進入 `cancelling`，收到後端停止後的回應才轉 `cancelled`，且不採用取消後回應的候選結果。
- **Fingerprint 升級與失效**：
  - `fingerprint_upgraded`：同內容由 stat-fallback 升級為 SHA-256 時，原子更新檔案 metadata 與既有快取 key、active search metadata 與 `cacheKey`，不清除選取、不重新偵測。
  - `fingerprint_hash_failed`：保留 stat-fallback 並更新來源標示。
  - `file_changed`／`PATTERN_FILE_CHANGED`／搜尋回應 fingerprint 不符：清除受影響檔案的快取／選取／active search 並提示；若舊 fileId 已換新，不把舊結果對應到新檔。`loadPath`／`registerFile` 察覺同路徑 fingerprint 或 fileId 變更時也清除舊快取並提示。
- **事件訂閱**：`attachPatternEvents`／`detachPatternEvents` 以 ref-count 管理，`loadPath`／`registerFile`／搜尋亦會確保訂閱存在；觸發事件來源固定為 allowlist 的 `eeg:pattern-event`。

## 4. 錯誤狀態與文案

| 狀態／錯誤碼 | 呈現 |
| --- | --- |
| `PATTERN_INPUT_TOO_LARGE` | 「檔案超過可分段搜尋的記憶體上限，請確認檔案格式或通道數後重試。」並顯示後端錯誤細節（如所需／可用大小）與重試；一般超限大檔會先自動重疊分段，不再直接拒絕 |
| `PATTERN_MEMORY_INSUFFICIENT` | 「可用記憶體不足，無法啟動搜尋；請關閉其他檔案或釋放記憶體後重試。」並顯示後端估算細節與重試 |
| `PATTERN_WORKER_CRASHED` | 「搜尋程序意外結束，請重試。」與重試 |
| `TIMEOUT` | 「搜尋逾時，請重試。」與重試 |
| `PATTERN_FILE_CHANGED` | 顯示檔案變更提示、清除該檔結果並提供重試／重新載入引導 |
| `PATTERN_SEARCH_BUSY` | 不直接顯示為失敗；新搜尋保持 `queued` 並重試直到可啟動；超過重試上限才失敗 |
| 其他／`VALIDATION_ERROR`、`ENGINE_SHUTDOWN` 等 | 顯示後端錯誤訊息或通用搜尋失敗文案與重試 |

0 筆結果不是錯誤，顯示明確「目前沒有符合條件的候選（0 筆）」訊息。

## 5. 資料安全與回歸邊界

- 搜尋只呼叫 `load`／`signal`／`psd`／`detectPatterns`／`cancelPatternSearch`／`getFileFingerprint` 等唯讀或記憶體內搜尋 API；不寫入原始 EDF／BDF／BrainVision／EEGLAB／FIF，也不修改 `meta.annotations`、`nAnnotations`、通道清單、檔案路徑或 `amplitudeUv`。搜尋圖層顯示／隱藏、候選選取、清單／箭頭同步與切換檔案均不改變原始 annotations；renderer 沒有 `saveAnnotations`／`writeFile` 類 API。
- Montage／參考電極支援僅解析 metadata、channel pair 名稱與空間分組供分析與溯源使用，不產生新的 re-reference／montage 訊號、不寫回檔案；detector 的 artifact evidence 仍只作排序懲罰與人工判讀資訊。
- 搜尋結果不會自動轉為 annotations；5.7 的「轉為 Annotation」與「匯出 JSON」須經使用者明確確認，只寫入 `<dataRoot>/derived/` 下的獨立衍生檔案（canonical JSON + sha256），不寫入原始 EDF／BDF／BrainVision／EEGLAB／FIF、不修改 `meta.annotations`，並以 `notWrittenToSource: true` 標示。主程序 IPC `eeg:save-pattern-artifact` 驗證 action／fileId／result 契約後才寫檔，取消確認不呼叫 API。
- 不新增工作台根層頁籤或分析入口：EEG 工作台根層頁籤維持「檔案檢視」與「即時串流」，檢視模式維持「波形檢視」與「分析工作台」；5.9 僅在既有搜尋列設定列新增「候選引擎」select 與結果 metadata 文字，不重寫搜尋 UI。
- `PATTERN_INPUT_TOO_LARGE` 與 `PATTERN_MEMORY_INSUFFICIENT` 專屬文案、`truncated` 顯示「顯示前 N／共 M 筆」與「載入更多候選」、品質警告、0 筆訊息與非機率候選分數均有 renderer 測試覆蓋。

## 6. 已知限制與後續

- Phase 1C 的箭頭軌、持續時間區塊、定位線、候選循環與自動平移已完成；Phase 2 5.4 已提供參數 profile／敏感度設定與 `parameters`／`parametersHash` 可追溯性；5.5 已提供 Montage／參考電極 metadata 與空間分組解析、artifact evidence 排序懲罰強化與品質檢查；5.6 已提供 Top-N「載入更多」（50→500）；5.7 已提供經確認的衍生 Annotation／JSON 匯出；5.8 已提供超限大檔重疊分段與效能報告；5.9 已提供可切換的 PyTorch ranker（實驗性，失敗回退 heuristic）與 heuristic 對照報告。搜尋結果仍只是候選圖層，不自動轉為 annotations；仍不提供跨 pattern 同時疊加所有候選（目前以目前選取的 pattern group 顯示）。
- Montage／參考電極支援目前僅限於 metadata 解析、bipolar／標準 10-20 名稱推導與空間分組，不執行 montage 重算或 re-reference；缺乏 montage／參考資訊時以 channel 名稱分組近似並記錄為 unknown/name-inferred。
- 三相波 detector 仍列 backlog：第一版六種 `PATTERN_KINDS`、搜尋按鈕與 worker results 不包含 `triphasic_wave`，需在具備 montage／空間分組、背景特徵與經授權標註資料後另案加入，不改既有欄位語意。
- Phase 1D 公開標註資料 baseline 尚未取得授權，因此 5.4 的 profile 門檻與 NMS 係依 Phase 1A／1B 合成精度與效能 fixture 校準，5.5 的 montage／artifact／三相波邊界、5.8 大型檔案分段與 5.9 PyTorch ranker 亦僅有合成測試與對照，尚無核准資料測試；待 [`docs/eeg-pattern-research-validation-backlog.md`](eeg-pattern-research-validation-backlog.md) 的獨立研究驗證取得授權資料後再校準；在此之前不宣稱臨床敏感度／特異度或準確度。
- 5.8 分段以每段 ≤256 MiB snapshot（預設 2 秒 overlap）控制記憶體，跨段事件靠 overlap 與 NMS 合併；若單一取樣點或區段仍無法容納於上限，才回 `PATTERN_INPUT_TOO_LARGE`。5.9 PyTorch ranker 目前為 seeded weights／未訓練整合示範，可選 checkpoint，非臨床模型。
- 公開標註資料驗證與未授權資料隔離持續有效；結果維持候選／實驗性定位，不宣稱臨床診斷。5.10 外部驗證與治理審查紀錄見 [`backend/eeg_patterns/PHASE_3_5_10_EXTERNAL_VALIDATION_AND_GOVERNANCE_REVIEW.md`](../backend/eeg_patterns/PHASE_3_5_10_EXTERNAL_VALIDATION_AND_GOVERNANCE_REVIEW.md)。

## 7. 驗證

- `tests/renderer/eeg-pattern-store.test.ts`：store 狀態、快取重用、切檔競爭、busy 重試、cancelling、fingerprint 升級 re-key、`file_changed` 清除與提示、Library → EEG 快取沿用等。
- `tests/renderer/eeg-pattern-search-bar.test.tsx`：三處掛載一致行為（Library／Picker／EEG 工作台）、六按鈕／SVG／實驗性 badge／數量、窄版 responsive、Picker 載入／不符停用、搜尋中 pending kind／取消、錯誤文案與重試、品質警告、fingerprint 通知、結果摘要／清單選取／上一個下一個／truncated／0 筆、工作台頁籤與分析入口不變，以及搜尋不改 amplitude／annotations 的回歸測試。
- `tests/renderer/eeg-draw.test.ts` 與 `tests/renderer/eeg-pattern-overlay.test.tsx`：箭頭軌／duration 區塊／定位線位置、窗邊界裁切、密集分層、DPR 與時間窗同步、點擊箭頭選取。
- `tests/renderer/eeg-pattern-navigation.test.tsx`：首次／循環下一筆、Top-N 限制、上下筆／清單／箭頭同步、隱藏 peak channel 自動顯示、窗外平移與邊界限制、保留振幅與隱藏 panel 不繪圖。
- `tests/renderer/eeg-pattern-layer.test.tsx`：搜尋圖層獨立顯示／隱藏、原始 `meta.annotations` 不變且 overlay 隱藏時仍繪製、切換檔案清除選取與 overlay、不寫回 annotations／檔案。
- `tests/renderer/eeg-pattern-profiles.test.tsx`：參數 profile／敏感度控制、request 攜帶設定、`parametersHash` 與快取 key 切換失效／重建、切回舊設定重用快取、結果區溯源資料屬性。
- `backend/tests/test_eeg_pattern_profiles.py` 與 `test_eeg_pattern_worker.py`：profile／敏感度正規化、有效門檻與 NMS 寫入 `parameters`／`parametersHash`、profiles 改變 detector 候選數與 NMS 合併行為、sidecar 快取以 `parametersHash` 分離與重建（含 cacheHit／cachedSearchId 與非法設定錯誤）。
- `backend/tests/test_eeg_pattern_spatial.py`：Montage／reference 解析（provided／bipolar-inferred／unknown／raw／average／bipolar／referential／linked-reference）、空間分組與 bilateral 支持、quality/detector features 溯源、artifact evidence 空間偏好與 bounded penalty 不刪除候選、spike-wave bipolar montage，以及三相波情境仍不輸出於第一版契約／backlog 邊界。
- `tests/renderer/eeg-pattern-search-bar.test.tsx` 另含 5.6「載入更多候選」分頁／截斷提示／循環範圍與 5.7 取消確認不寫入／確認呼叫衍生檔 API／原 annotations 不變測試；`eeg-pattern-store.test.ts` 含載入更多保留選取與 topN 上限；`tests/unit/eeg-pattern-artifacts.test.ts` 驗證主程序寫入獨立衍生路徑、原檔位元組不變與輸出可重現。
- `backend/tests/test_eeg_pattern_worker.py` 另含 5.8 大型檔案分段 spec 與合成 FIF 邊界事件測試；`backend/tests/test_eeg_pattern_pytorch.py` 含 5.9 ranker 契約、metadata、sidecar 兩引擎對照與強制失敗回退 heuristic；`tests/renderer/eeg-pattern-profiles.test.tsx` 含候選引擎切換、metadata 顯示與引擎專屬快取重用。
- 效能與對照報告：`backend/eeg_patterns/PHASE_2_5_8_SEGMENTED_BENCHMARK_REPORT.md`（大型檔案分段記憶體與搜尋中 signal 延遲）、`backend/eeg_patterns/PHASE_3_5_9_PYTORCH_VS_HEURISTIC_REPORT.md`（模型／heuristic 對照與無 UI 重寫審閱）、`backend/eeg_patterns/PHASE_3_5_10_EXTERNAL_VALIDATION_AND_GOVERNANCE_REVIEW.md`（外部驗證與治理審查）。
- 相關後端與整合測試：`backend/tests/test_eeg_pattern_*.py`、`tests/unit/eeg-pattern-artifacts.test.ts`、`tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts`、`npm run typecheck`、`npm test`。
