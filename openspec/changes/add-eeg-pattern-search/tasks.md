# Tasks

> 本 change 目前僅完成規劃；以下 Phase 0–3 實作任務全部未勾選。Phase 1B／1C 必須等 `add-dicom-waveform-viewer` 收斂或穩定後才開始；Phase 1A 可在 Phase 0 完成後獨立進行。所有任務的驗證須在實作時執行並記錄，`[使用者驗收]` 由使用者人工審閱後自行勾選。

## 1. Phase 0：盤點、協調與資料治理

- [ ] 1.1 盤點目前 active changes（`add-dicom-waveform-viewer`、`add-pytorch-model-workbench`、`add-pytorch-workbench-runtime`）與檔案重疊，記錄 `add-dicom-waveform-viewer` 對 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 的實際修改範圍及 Phase 1B／1C 解鎖條件；不得修改其他 active changes。驗證：決策紀錄列出實際 changes、重疊檔案與解鎖條件，且 `git status --short openspec/changes` 不顯示本項改動其他 change 的檔案。
- [ ] 1.2 盤點並記錄既有 `EegMetadata`、sidecar `cmd_load()` 路徑快取、`EegEngine` pending request、`EegStore`、`EegViewer`、`LibraryFilePreview`、`LibraryModule`、`LibraryPickerDialog` 的實際流程，確認 fingerprint 來源、非同步 worker 邊界、共用 UI 掛載點與 SciPy 是否需明列。驗證：決策紀錄逐項對照實際檔案與符號，列出待新增欄位／API／檔案與 Phase 1A 可獨立範圍。
- [ ] 1.3 啟動公開標註資料（CHB-MIT、TUH EEG Events 等）的授權、使用條款、標註定義與治理流程評估，指定資料申請負責人與追蹤狀態；未完成授權審查前不得下載或納入實作與驗證資料。驗證：治理紀錄列出資料來源、授權／申請狀態、負責人、下一步與是否可供 Phase 1D 使用，且未引用未核准資料。
- [ ] 1.4 彙整 Phase 0 決策紀錄：確認 thread 優先／signal p95 200 ms 退路與量測協定、取消停止 p95 1000 ms 退路、256 MiB snapshot 上限與釋放、背景 SHA-256 升級／loadGeneration 守衛與卸載清理、NMS 預設、Top-N 50、單一 sidecar running detection 範圍（非全應用單一搜尋）、Library／Picker／EEG 工作台 UI 位置與 Phase 1D 資料閘門；確認無需修改規格或任務拆分後才進入 Phase 1A。驗證：決策紀錄與 `design.md` 決策一致，無影響範圍、契約或任務清單的未決問題。

## 2. Phase 1A：非同步架構、Detector、契約與 Fingerprint（可在 `add-dicom-waveform-viewer` 收斂前獨立進行；不得修改 renderer UI 檔案）

- [ ] 2.1 先完成 sidecar 非同步架構 spike 與基準測試：主迴圈可同時處理 `signal`／`psd`／`ping`／`cancel_search`／其他請求；以 `searchId` 管理背景 worker、同一 sidecar 最多一個 running detection、`PATTERN_SEARCH_BUSY`、合作式 cancel（ACK 不等於停止、檢查點、cancelling → cancelled）、float32 µV snapshot 上限 256 MiB／`PATTERN_INPUT_TOO_LARGE` 不配置且完成／取消／錯誤釋放、長搜尋 timeout；以代表性 CPU 工作負載及 `design.md` 的 closed-loop N≥50 nearest-rank p95 協定量測搜尋中 signal 延遲、取消停止延遲與峰值記憶體；thread 的 signal p95 >200 ms 或取消停止 p95 >1000 ms 時直接採 worker process（含 terminate／reap）並重測。驗證：pytest 覆蓋搜尋中 signal、cancel、stale、busy、超限不配置、資源釋放／子程序回收，報告記錄環境、樣本數、p50／p95／max、idle baseline 與最終 thread／process 選擇；未通過退路門檻不得進入後續 detector 驗收。
- [ ] 2.2 擴充 shared types／validation／main `eeg` service／IPC／preload 的搜尋請求和結果契約、`dataFingerprint` 型別、`status`（含 `cancelling`）、cancel API 與錯誤碼；若使用 `scipy.signal`，於 `backend/requirements.txt` 明列 `scipy`。驗證：`npm run typecheck` 與相關 unit tests 通過，且 Phase 1A 不修改 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 或 renderer UI。
- [ ] 2.3 建立 `backend/eeg_patterns/` 的 Channel Quality 與特徵抽取，回傳 good／warning／bad 通道狀態、原因、單位／增益／濾波／參考／取樣率資訊，以及候選層級 Artifact Evidence（眼動、肌電、電極突波、線路雜訊樣態）；低電位判定包含嚴格多通道與技術條件。驗證：pytest 覆蓋 lead-off、飽和、warning 通道、artifact 只作證據不作硬分類、無 good 通道與低電位多通道條件。
- [ ] 2.4 實作六個 pattern detector（棘波／尖波、局部 Delta、廣泛慢波、低電位／平坦為 priority；3 Hz 棘-慢波、爆發-抑制為 experimental），不得加入三相波；每個 detector 輸出必要候選欄位、成熟度與參數。驗證：pytest 對六種 kind 的合成正例定位、必要欄位與 maturity，及無 pattern／不滿足結構的負例。
- [ ] 2.5 實作 Candidate Ranking & Dedupe：同 kind NMS 預設（point-like 0.10 s／channel overlap 0.5；interval-like time overlap 0.5／channel overlap 0.5）、不同 kind 不合併、score 同 kind 排序、穩定排序、Top-N 50、`totalCount`／`returnedCount`／`truncated`、`parameters`／`parametersHash`／`detectorVersions`。驗證：pytest 覆蓋合併、不合併、Top-N 截斷、tie-break 與重複執行穩定順序。
- [ ] 2.6 實作 `dataFingerprint`：`stat` 快速起始、背景 streaming SHA-256 升級、stat-fallback 明確標記；以 `loadGeneration` 與 start／end stat 守衛確保只有同載入世代且 stat 未變時才 cache re-key（不重跑偵測、不合併不同內容）；卸載／關閉／切檔時取消或丟棄 pending hash 且不留孤立快取；sidecar `cmd_load()` 重用前驗 fingerprint、變更時重新載入與清除搜尋快取並發出檔案變更通知。驗證：pytest 覆蓋 hash 升級後快取沿用、fallback、升級途中卸載不留快取、stat 變更不 re-key、外部檔案變更重新載入／清快取與同內容不重算。
- [ ] 2.7 完成 Phase 1A 合成測試、float32 精度比較與效能基準報告：以 float64 參考驗證候選定位／數量／通道／排序容差；覆蓋六種 detector、NMS、Top-N、低電位品質、fingerprint、async/cancel、資源釋放；報告記錄機器型號／Apple Silicon、RAM、OS、Python／MNE／NumPy／SciPy 版本、fixture 名稱與 fingerprint、每 kind 搜尋時間、峰值記憶體、搜尋中 signal 樣本數／p50／p95／max、取消 ACK 與實際停止延遲、最終 thread／process 選擇；更新相關技術文件。驗證：報告可重現且包含所有欄位，合成測試與後端／型別測試全部通過。
- [ ] 2.8 Phase 1D 資料閘門決策：Phase 1A 結束時檢視標註資料授權／取得狀態，若已核准且可排程則保留 Phase 1D；若仍未取得或無法在可預期時間核准，則將 Phase 1D 拆分為獨立研究驗證 change／backlog，記錄本 change 可在 Phase 1B／1C 與合成驗收後歸檔且結果維持候選／實驗性；決策交由使用者確認並記錄。驗證：決策紀錄含資料狀態、拆分與否、負責人與後續 change／歸檔路徑，無模糊未決狀態。

## 3. Phase 1B：搜尋 API、快取、Store 與共用搜尋 UI（等 `add-dicom-waveform-viewer` 收斂）

- [ ] 3.1 開始 Phase 1B 前確認 `add-dicom-waveform-viewer` 已歸檔或穩定且 worktree 可安全接手；記錄基線與檔案修改交界。驗證：決策紀錄與 `openspec list` 顯示解鎖狀態，無覆蓋其他 change 的修改。
- [ ] 3.2 實作 renderer 搜尋 API 與 `eeg-store` 狀態：`searchId`、`fileId`、fingerprint、版本、`parametersHash`、狀態（含 `cancelling`）與時間、同一 sidecar 最多一個 running detection（非全應用單一搜尋）、同 key 重用與 pendingKind、切檔 cancel／drop、新檔主動搜尋立即排入或啟動而不等待舊搜尋、回應核對、fingerprint 變更清除與提示；Library→EEG 工作台快取沿用。驗證：store 測試覆蓋並發回應、切檔後立即搜尋新檔、切檔不自動搜尋、重複點擊、快取重用、fingerprint 變更與 UI 通知。
- [ ] 3.3 新增共用 `EegPatternSearchBar` 並掛載於 `LibraryModule.tsx`、`LibraryPickerDialog.tsx` 與 EEG 工作台 `EegViewer` meta 區：六個按鈕含 SVG 圖示、名稱、實驗性 badge、全部顯示數量，窄版只改 responsive 精簡呈現；載入／搜尋中／錯誤重試／0 筆狀態；Picker 等待載入或 active EEG 不符時停用。驗證：renderer 測試覆蓋三個位置的一致行為、實驗性數量、窄版呈現、停用與狀態切換。
- [ ] 3.4 實作結果摘要與候選清單：顯示 `kind · n/N`、時間、通道、持續時間、候選分數（非機率）、品質警告、上一個／下一個、`truncated`「顯示前 N／共 M 筆」、0 筆訊息與清單點選同步；不新增工作台根層頁籤或分析入口。驗證：renderer 測試覆蓋摘要、清單選取、截斷說明、0 筆、品質警告與工作台頁籤／入口不變。
- [ ] 3.5 更新 Phase 1B 文件與回歸測試（操作說明、共用狀態與快取、錯誤狀態），確認搜尋結果不寫入原始 annotations／檔案。驗證：相關 renderer tests、`npm run typecheck` 與文件檢查通過，且無自動修改 amplitude 或 annotation 的測試失敗。

## 4. Phase 1C：箭頭、定位與視覺導覽（等 `add-dicom-waveform-viewer` 收斂）

- [ ] 4.1 實作波形上方 sticky 箭頭軌與 canvas 圖層：箭頭標示候選位置、半透明區塊標示持續時間、垂直定位線標示目前選取；與 plot x 軸、DPR、時間視窗同步，密集事件分層排列，點擊箭頭可選取；預設不改動振幅刻度。驗證：draw/renderer 測試覆蓋箭頭位置、區塊、定位線、DPR、密集分層與點擊選取。
- [ ] 4.2 實作導覽互動：按鈕第一次搜尋跳到第一筆、後續循環下一筆（僅限 Top-N）、上一個／下一個、清單與箭頭同步；自動顯示 peak channel、設為 selected、捲入視窗；事件在窗外時自動平移 `t0` 並保留 `windowSec`、限制邊界；隱藏中的工作台 panel 不繪圖。驗證：renderer 測試覆蓋首次／循環／上下筆、隱藏通道自動顯示、窗外平移與邊界限制、保留振幅與隱藏 panel 行為。
- [ ] 4.3 驗證搜尋圖層與原始 `meta.annotations` 完全分離、搜尋圖層可獨立顯示／隱藏、切換檔案清除選取且不寫回檔案；更新 README 操作說明與已知限制。驗證：renderer 測試覆蓋 annotation 不變與圖層切換，文件指令與操作步驟可重現。

## 5. Phase 1D、Phase 2 與 Phase 3

### Phase 1D：公開標註資料 baseline（獨立研究驗證）

- [ ] 5.1 完成 Phase 1D 資料授權、使用條款、標註定義與治理審查，記錄資料版本、SHA-256、申請負責人與核准狀態；未核准前不得下載或納入驗證。驗證：治理紀錄與核准憑證完整，未核准資料不出現在測試 fixture 或報告。
- [ ] 5.2 建立 Phase 1D 評估流程與腳本：event-level sensitivity、precision、每小時誤報數、interval overlap／duration error、subject／record 分割、按 kind／品質分組，記錄環境與參數版本；S001R04 僅列 UI／效能／偽影觀察。驗證：以小型核准 fixture 執行 smoke test 並產生可重現報告，S001R04 未被用於準確度結論。
- [ ] 5.3 產出 Phase 1D baseline 報告與門檻修正提案，評估兩個 experimental pattern 是否維持 experimental；若依 2.8 決策拆分為獨立 change，本項移轉至該 change 並記錄連結；無可用資料時明確記錄 blocker 與不得宣稱的指標。驗證：報告含所有指標與版本／參數，審閱紀錄確認無臨床準確度或診斷宣稱。

### Phase 2：準確度、操作與功能擴充

- [ ] 5.4 加入敏感度設定與參數 profile，依 Phase 1D baseline 調整門檻與 NMS；所有設定寫入 parameters／parametersHash。驗證：pytest/renderer 測試覆蓋設定切換、快取失效／重建與參數可追溯。
- [ ] 5.5 強化偽影排除與品質檢查，加入 Montage／參考電極與空間分組支援；在具備必要空間與背景特徵後加入三相波 detector（backlog）。驗證：合成與核准資料測試覆蓋 montage／三相波情境，文件記錄限制。
- [ ] 5.6 擴充 Top-N 操作：提高上限、分頁或「載入更多」，並維持 totalCount／returnedCount／truncated 與循環範圍語意。驗證：renderer/store 測試覆蓋分頁、載入更多、截斷提示與循環範圍。
- [ ] 5.7 提供經使用者明確確認的「轉為 Annotation」與搜尋結果 JSON 匯出（含 fingerprint、版本、參數與特徵）；不得自動寫回原始 annotations／EDF。驗證：renderer/main 測試覆蓋取消確認不寫入、確認後寫入獨立位置與匯出內容可重現。
- [ ] 5.8 針對超過 snapshot 上限的大檔實作重疊分段／串流偵測或調整上限，並重新量測記憶體與搜尋中 signal 延遲。驗證：大檔合成／核准 fixture 測試與效能報告，不超過新上限且不阻塞 signal。

### Phase 3：PyTorch detector／ranker 與外部驗證

- [ ] 5.9 以既有 `EegPatternCandidate` 契約整合 PyTorch detector／ranker（含模型與版本 metadata），保留 heuristic baseline 並可切換／對照；不得重寫搜尋 UI。驗證：契約測試、模型／heuristic 對照報告與無 UI 重寫的程式審閱紀錄。
- [ ] 5.10 完成 Phase 3 外部驗證、治理審查與回歸測試（含模型失敗 fallback 至 heuristic、版本可追溯與無診斷宣稱），更新 README 與技術文件。驗證：外部驗證與治理紀錄、相關測試與 `npm run typecheck` 通過。

## 6. 人工驗收

- [ ] 6.1 [使用者驗收] 審閱 proposal、design、delta specs 與 tasks，確認 Phase 1B／1C 的 `add-dicom-waveform-viewer` 解鎖條件、Phase 1D 資料治理與非診斷邊界；實作完成後人工檢視六種搜尋按鈕、數量、實驗性標示、箭頭定位、候選清單及 Annotation 分離，確認後才自行勾選本項。

## Workflow follow-up

- 只有完成專案審核、Phase 1A 資料閘門決策與人工驗收後才可 archive 本 change；Phase 1B／1C 不得在 `add-dicom-waveform-viewer` 收斂前開始實作。若 2.8 決議將 Phase 1D 拆分為獨立 change，Phase 1D 任務移轉後才可歸檔本 change。
