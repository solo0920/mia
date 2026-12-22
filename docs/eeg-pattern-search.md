# EEG 異常波形候選搜尋（add-eeg-pattern-search Phase 1B）

本文件說明 MIA EEG 工作台的「異常波形候選搜尋」Phase 1B：候選搜尋、共用狀態與快取、錯誤狀態、結果摘要與操作方式。此功能僅供研究／教學參考，輸出為候選事件與候選分數，不是疾病診斷或臨床警示；所有候選仍需人工判讀確認。

## 1. 能力範圍與非診斷邊界

- 搜尋結果一律以「候選」「候選分數」「候選區段」呈現，畫面標示「僅供研究／教學參考」。
- 低電位／平坦項目一律使用「低電位／平坦候選區段」，不使用診斷性字眼。
- 候選分數只用於同一 pattern 內排序，不是機率，也不能跨 pattern 比較。
- 搜尋結果是獨立於 `meta.annotations` 的搜尋圖層狀態；不寫入 EDF／原始檔案、不自動新增或修改 annotations、不改動振幅刻度，也不新增工作台根層頁籤或分析入口。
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
- **點選按鈕**：先搜尋六種 pattern（要求 `kinds` 預設全部六種、`topN` 預設 50），完成後選取該按鈕對應 kind 的第一筆候選；同一搜尋進行中再點其他按鈕不啟動第二個搜尋，只更新最後點選的 `pendingKind` 並在完成後跳到該 kind 第一筆。完成後再次點選其他 kind 直接沿用相同 key 的快取，不重新搜尋。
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
- **檔案變更通知**：指紋升級不影響已完成快取；指紋／檔案內容變更時清除該檔搜尋結果與選取，並顯示提示（可由「關閉提示」關閉）。
- **導覽定位**：Phase 1B 僅提供摘要、清單與上一個／下一個選取同步；波形箭頭軌、持續時間區塊、自動平移與自動顯示 peak channel 等視覺導覽屬於 Phase 1C。

## 3. 共用狀態與快取（`eeg-store`）

- **狀態**：
  - `activeSearch`：`searchId`、`fileId`、`dataFingerprint`、`algorithmVersion`、`detectorVersions`、`parametersHash`、`status`（`queued`／`running`／`cancelling`／`completed`／`cancelled`／`failed`）、`startedAt`、`completedAt`、`error`、`errorCode`、`kinds`、`topN`、`cacheKey`。同一時間只顯示一個目前搜尋狀態；sidecar 限制為單一 running detection，並非整個應用程式只能有一份搜尋或快取。
  - `completedByKey`：依 cache key 保留各檔案已完成結果，供切檔返回與 Library → EEG 工作台沿用。
  - `selectedPattern`：`{ kind, candidateId }`。
  - `pendingKind`：搜尋進行中最後點選的 kind。
  - `patternNotice`：fingerprint／檔案變更提示文字。
- **Cache key**：`fileId | fingerprintKey | algorithmVersion | canonical(detectorVersions) | parametersHash`，其中 `fingerprintKey` 為 `sha256:<sha>`、`stat:<sizeBytes>:<mtimeMs>` 或 `missing`；`canonical(detectorVersions)` 依 key 排序序列化。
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
| `PATTERN_INPUT_TOO_LARGE` | 「檔案超過搜尋上限（256 MiB），目前版本無法搜尋；長檔分段搜尋將於後續版本提供。」並顯示後端錯誤細節（如所需／可用大小）與重試 |
| `PATTERN_MEMORY_INSUFFICIENT` | 「可用記憶體不足，無法啟動搜尋；請關閉其他檔案或釋放記憶體後重試。」並顯示後端估算細節與重試 |
| `PATTERN_WORKER_CRASHED` | 「搜尋程序意外結束，請重試。」與重試 |
| `TIMEOUT` | 「搜尋逾時，請重試。」與重試 |
| `PATTERN_FILE_CHANGED` | 顯示檔案變更提示、清除該檔結果並提供重試／重新載入引導 |
| `PATTERN_SEARCH_BUSY` | 不直接顯示為失敗；新搜尋保持 `queued` 並重試直到可啟動；超過重試上限才失敗 |
| 其他／`VALIDATION_ERROR`、`ENGINE_SHUTDOWN` 等 | 顯示後端錯誤訊息或通用搜尋失敗文案與重試 |

0 筆結果不是錯誤，顯示明確「目前沒有符合條件的候選（0 筆）」訊息。

## 5. 資料安全與回歸邊界

- 搜尋只呼叫 `load`／`signal`／`psd`／`detectPatterns`／`cancelPatternSearch`／`getFileFingerprint` 等唯讀或記憶體內搜尋 API；不寫入原始 EDF／BDF／BrainVision／EEGLAB／FIF，也不修改 `meta.annotations`、`nAnnotations`、通道清單、檔案路徑或 `amplitudeUv`。
- 搜尋結果不在畫面重繪時自動轉為 annotations；Phase 2 才會提供經使用者明確確認的「轉為 Annotation」與搜尋結果 JSON 匯出。
- 不新增工作台根層頁籤或分析入口：EEG 工作台根層頁籤維持「檔案檢視」與「即時串流」，檢視模式維持「波形檢視」與「分析工作台」。
- `PATTERN_INPUT_TOO_LARGE` 與 `PATTERN_MEMORY_INSUFFICIENT` 專屬文案、`truncated` 顯示「顯示前 N／共 M 筆」、品質警告、0 筆訊息與非機率候選分數均有 renderer 測試覆蓋。

## 6. 已知限制與後續

- Phase 1B 不繪製波形上的候選箭頭／持續時間區塊，也不在使用者選取候選時自動捲動時間窗或改選 peak channel；這些視覺導覽與互動屬於 Phase 1C。
- 參數 profile／敏感度設定、提高 Top-N／分頁、Annotation 轉換與 JSON 匯出、長檔重疊分段搜尋屬於 Phase 2 backlog。
- 公開標註資料驗證已拆分至 [`docs/eeg-pattern-research-validation-backlog.md`](eeg-pattern-research-validation-backlog.md)；在取得授權前不下載或納入未授權資料，結果維持候選／實驗性定位。

## 7. 驗證

- `tests/renderer/eeg-pattern-store.test.ts`：store 狀態、快取重用、切檔競爭、busy 重試、cancelling、fingerprint 升級 re-key、`file_changed` 清除與提示、Library → EEG 快取沿用等。
- `tests/renderer/eeg-pattern-search-bar.test.tsx`：三處掛載一致行為（Library／Picker／EEG 工作台）、六按鈕／SVG／實驗性 badge／數量、窄版 responsive、Picker 載入／不符停用、搜尋中 pending kind／取消、錯誤文案與重試、品質警告、fingerprint 通知、結果摘要／清單選取／上一個下一個／truncated／0 筆、工作台頁籤與分析入口不變，以及搜尋不改 amplitude／annotations 的回歸測試。
- 相關後端與整合測試：`backend/tests/test_eeg_pattern_*.py`、`tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts`、`npm run typecheck`、`npm test`。
