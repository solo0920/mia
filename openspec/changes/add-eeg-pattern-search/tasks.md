# Tasks

> Phase 0 與 Phase 1A 2.1 已完成；其餘 Phase 1A–3 實作任務未勾選。Phase 1A 2.2 完成條件為 2.2／2.3（G1–G7、G9–G12）／2.4（G13）通過；G8 隨 2.5 fingerprint 驗收、G14 隨 2.8 第一個 detector 量測。正式 detector 開始條件為 G1–G13 全數通過（含 G8、G13），G14 未通過不得進入 2.9 其餘 detector。Phase 1B／1C 必須等 `add-dicom-waveform-viewer` 收斂或穩定後才開始。所有任務的驗證須在實作時執行並記錄，`[使用者驗收]` 由使用者人工審閱後自行勾選。

## 1. Phase 0：盤點、協調與資料治理

- [x] 1.1 盤點目前 active changes（`add-dicom-waveform-viewer`、`add-pytorch-model-workbench`、`add-pytorch-workbench-runtime`）與檔案重疊，記錄 `add-dicom-waveform-viewer` 對 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 的實際修改範圍及 Phase 1B／1C 解鎖條件；不得修改其他 active changes。驗證：決策紀錄列出實際 changes、重疊檔案與解鎖條件，且 `git status --short openspec/changes` 不顯示本項改動其他 change 的檔案。
- [x] 1.2 盤點並記錄既有 `EegMetadata`、sidecar `cmd_load()` 路徑快取、`EegEngine` pending request、`EegStore`、`EegViewer`、`LibraryFilePreview`、`LibraryModule`、`LibraryPickerDialog` 的實際流程，確認 fingerprint 來源、非同步 worker 邊界、共用 UI 掛載點與 SciPy 是否需明列。驗證：決策紀錄逐項對照實際檔案與符號，列出待新增欄位／API／檔案與 Phase 1A 可獨立範圍。
- [x] 1.3 公開標註資料（CHB-MIT、TUH EEG Events 等）授權／治理：**2026-12-22 使用者決策：無專責資料負責人，目前僅開發者，未取得授權；Phase 1D 於 Phase 1A 結束時拆分為獨立研究驗證 change／backlog**。在取得授權前不下載或納入實作與驗證資料。驗證：治理紀錄記錄「無專責負責人（僅開發者）」、未授權狀態與 Phase 1D 拆分決策，未引用未核准資料。
- [x] 1.4 彙整 Phase 0 決策紀錄：確認 thread 優先／signal p95 200 ms 退路與量測協定、取消停止 p95 1000 ms 退路、256 MiB snapshot 上限與釋放、背景 SHA-256 升級／loadGeneration 守衛與卸載清理、NMS 預設、Top-N 50、單一 sidecar running detection 範圍（非全應用單一搜尋）、Library／Picker／EEG 工作台 UI 位置與 Phase 1D 資料閘門；確認無需修改規格或任務拆分後才進入 Phase 1A。驗證：決策紀錄與 `design.md` 決策一致，無影響範圍、契約或任務清單的未決問題。（註：2.1 spike 後正式 worker 架構已依 `design.md` 更新為 per-job process、persistent 僅基準證明後升級、thread 不採用。）

## 2. Phase 1A：Worker 架構 Gate、Detector、契約與 Fingerprint（可在 `add-dicom-waveform-viewer` 收斂前獨立進行；2.2 前不得修改 renderer UI 檔案）

- [x] 2.1 先完成 sidecar 非同步架構 spike 與基準測試（實驗性程式碼，commit `cc25e33`）：主迴圈可同時處理 `signal`／`psd`／`ping`／`spike_cancel`；同一 sidecar 最多一個 running job；`PATTERN_SEARCH_BUSY`、cancel ACK 不等於停止、`PATTERN_INPUT_TOO_LARGE` 不配置、float32 µV snapshot、256 MiB 上限與釋放、長搜尋 timeout；以代表性 CPU 工作負載及 closed-loop N≥50 nearest-rank p95 量測搜尋中 signal、取消停止延遲與峰值記憶體；比較 thread 與 process。驗證：`backend/tests/test_eeg_pattern_spike.py` 7 tests、既有 `eeg-engine`／`eeg-ipc` 15 tests、`py_compile` 通過；`backend/eeg_patterns/PHASE_1A_2_1_SPIKE_REPORT.md` 記錄 Apple M1 Max 環境與數據（thread signal p95 7.97 ms／取消停止 483.94 ms；process signal p95 7.86 ms／取消停止 36.85 ms／spawn 127–222 ms），正式架構決策為 per-job process（persistent 僅基準證明後升級、thread 不採用）。
- [x] 2.2 實作正式 backend-only worker controller 與 JSON 協定（per-job process 預設，不含 shared contract／IPC／preload／renderer）：sidecar 正式 `detect_patterns`／`cancel_search` 指令、每個搜尋 spawn 獨立 worker process、worker 以獨立 MNE raw handle 建立 float32 µV snapshot、JSON-only（禁止 pickle）結果與 progress 訊息、Top-N 50 + totalCount metadata、`PATTERN_RESPONSE_MAX_BYTES = 4 MiB`／`PATTERN_RESPONSE_TOO_LARGE`、`PATTERN_WORKER_CRASHED`、`PATTERN_SEARCH_BUSY`、`PATTERN_MEMORY_INSUFFICIENT`、`SNAPSHOT_FAILED`、cancel ACK 與停止分離、terminate／kill→wait→reap、控制 pipe EOF parent-death watcher、完成／取消／錯誤釋放 snapshot、`SNAPSHOT_BLOCK_CHANNELS = 2` 與 `SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB`（上限涵蓋 snapshot＋暫存）。實作 spawn 前可用記憶體 admission check（估算 snapshot＋transient＋worker／parent 基底安全餘量＋loaded cache；loaded cache 最多 4 筆、EEGLAB `.set` preload=True 需計入或清理非使用中 entry；查詢不可用時明列 fallback）。Controller 協定需可直接擴充 persistent worker，但本項不實作 persistent；不將 spike.py 當正式實作。驗證：pytest 覆蓋 process 搜尋中 signal、cancel ACK/stop、busy、worker crash、輸入／payload 超限、記憶體准入不足、多檔 cache 估算、snapshot 生命週期與 stale 回應；既有 EEG integration tests 通過。
- [x] 2.3 Phase 1A 2.2 Worker 架構 Gate G1–G7、G9–G12 全數通過與報告（G8 移至 2.5 fingerprint、G14 移至 2.8 第一個 detector，不阻塞 2.2 完成但 detector 開始前 G1–G13 仍須全通過）：G1 正式 per-job process 模式且 controller 協定可擴充 persistent（thread 不採用、persistent 未經基準證明不啟用）；G2 worker crash 回 `PATTERN_WORKER_CRASHED`、active job 清除、下一次搜尋成功重建且不自動重跑；G3 cancel/restart 舊 worker terminate/reap 後才允許下一個搜尋且不重疊；G4 process 搜尋中 signal p95 ≤200 ms（正式 near-cap N=130 p95 9.182 ms）；G5 完成／取消／錯誤／超限皆釋放 snapshot／資源；G6 memory limit 與 near-256 MiB 實測（blockChannels=2、transient 64 MiB、spawn 前可用記憶體 admission check、loaded cache 記憶體；worker RSS 388.1 MiB、parent RSS 62.2 MiB、estimatedRequired 520 MiB），超限不配置、記憶體不足回 `PATTERN_MEMORY_INSUFFICIENT`；G7 JSON-only 無 pickle、Top-N+totalCount only、最壞 6×50 candidate payload 實測（146,004 bytes）與 4 MiB 超限結構化錯誤；G9 snapshot 建立失敗可恢復；G10 `kill -9` sidecar 後控制 pipe EOF watcher 使 worker 自行退出、無 orphan（正式測試重複 5 次通過、容忍值 5 秒）；G11 既有 EEG integration regression 15 passed；G12 `electron-builder.yml` extraResources 含正式 `backend/eeg_patterns`、自動化資源清單檢查通過、**已以 `npm run install:mac` 完整安裝流程驗證 `/Applications/MIA Workstation.app` Resources 的 packaged sidecar search／cancel／restart**。驗證：`backend/tests/test_eeg_pattern_worker.py` 11 passed、既有 integration 15 passed、G4/G6 正式 benchmark 報告與 installed packaged smoke 已記錄於 `backend/eeg_patterns/PHASE_1A_2_2_PREREQ_VALIDATION.md`。
- [x] 2.4 Spike 退場（G13，與 2.2 完成綁定）：已刪除 `backend/eeg_patterns/spike.py`、`spike_benchmark.py`、`spike_validate.py`、`backend/tests/test_eeg_pattern_spike.py` 與 `backend/eeg_service.py` 的 spike hook／commands，保留 `backend/eeg_patterns/PHASE_1A_2_1_SPIKE_REPORT.md` 與 `backend/eeg_patterns/PHASE_1A_2_2_PREREQ_VALIDATION.md`；確認正式 worker／測試／打包不依賴 spike 程式碼。驗證：原始碼／測試／打包搜尋無 spike 正式引用，正式測試與 packaged resource 檢查通過。
- [x] 2.5 正式 backend fingerprint／cache 與 G8：實作 `dataFingerprint`（stat 快速起始、背景 streaming SHA-256 升級、stat-fallback 明確標記、`loadGeneration` 與 start／end stat 守衛 re-key、不誤合併不同內容、卸載／關閉／切檔取消 pending hash 不留孤立快取、`cmd_load()` 重用前驗 fingerprint、變更時重新載入與清除搜尋快取並通知）；**在搜尋期間檔案被外部修改（G8）時取消或標記搜尋失效，舊世代結果不得當成有效結果**；此步驟只用 backend 內部介面，shared 型別／IPC 傳播留 2.6。驗證：`backend/tests/test_eeg_pattern_worker.py` 16 passed（含 hash 升級後快取 re-key 不重跑、unload mid-hash 無孤立快取、stat 變更 reload 清快取、搜尋期間外部修改回 `PATTERN_FILE_CHANGED` 且舊結果失效、fallback、同內容 cacheHit），G8 通過。
- [ ] 2.6 擴充 shared types／validation／main `eeg` service／IPC／preload 的搜尋請求和結果契約、`dataFingerprint` 型別、`status`（含 `cancelling`）、cancel API、`PATTERN_MEMORY_INSUFFICIENT`／G8 檔案變更通知與錯誤碼；若使用 `scipy.signal`，於 `backend/requirements.txt` 明列 `scipy`；**前提：shared contract baseline 與 PyTorch active changes 的協調已完成（shared types.ts／validation.ts／channels.ts／ipc-handlers.ts／bridge.ts／main/index.ts／styles.css 先有乾淨 baseline 或明確 additive 分工）**。驗證：`npm run typecheck` 與相關 unit tests 通過，且 Phase 1A 不修改 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 或 renderer UI。
- [x] 2.7 建立 `backend/eeg_patterns/` 的 Channel Quality 與特徵抽取，回傳 good／warning／bad 通道狀態、原因、單位／增益／濾波／參考／取樣率資訊，以及候選層級 Artifact Evidence（眼動、肌電、電極突波、線路雜訊樣態）；低電位判定包含嚴格多通道與技術條件。驗證：`backend/tests/test_eeg_pattern_quality.py` 3 passed、`test_eeg_pattern_worker.py` 16 passed（合計 19 passed）涵蓋 lead-off、飽和、warning 通道、non-eeg／gain-invalid／unit-unverified、low-sampling-rate、artifact 只作證據不作硬分類、candidate-window、無 good 通道與低電位多通道／duration 條件，以及 worker 回傳 quality/settings/artifactEvidence。
- [x] 2.8 實作第一個 priority detector（棘波／尖波）並執行 G14 近上限偵測期峰值記憶體量測：detector 以共用特徵抽取、避免整份大型中間副本（優先分通道／時間窗串流）；完成後以接近 256 MiB 合成檔重跑完整 snapshot＋detector，報告 parent RSS、worker RSS、snapshot、detector intermediate buffers、peak RSS；初始預算 **worker peak RSS ≤512 MiB**（parent 另計）；超過時先改串流處理，仍超過則提出調降 snapshot 上限方案並取得使用者確認。**G14 通過前不得進入 2.9 其餘 detector。**驗證：`backend/tests/test_eeg_pattern_spike_sharp.py` 3 passed（多通道／單通道 spike、sharp_wave、negative noise、bad channel exclude、warning candidate、artifact evidence）；正式 near-cap 64ch × 1,048,576 samples 全通道 good 執行 snapshot+quality+detector：worker peak RSS **434.1 MiB ≤512 MiB**、parent RSS 65.8 MiB、snapshot 256 MiB、transient 估算 40 MiB、total 3,732 ms、spike_sharp totalCount 0（未誤報純 8/12 Hz 正弦），G14 通過。
- [x] 2.9 完成其餘五個 pattern detector（局部 Delta、廣泛慢波、低電位／平坦為 priority；3 Hz 棘-慢波、爆發-抑制為 experimental），不得加入三相波；所有 detector 遵循 G14 後續可串流／分塊設計，輸出必要候選欄位、成熟度與參數。驗證：新增 `backend/tests/test_eeg_pattern_detectors.py` 6 passed（五種 kind 合成正例定位／必要欄位／maturity 與無 pattern／無慢波／單側／頻率不符／單一 burst／壞通道／warning 通道／低電位多通道條件負例）；`test_eeg_pattern_quality.py` 3 + `test_eeg_pattern_spike_sharp.py` 3 + `test_eeg_pattern_worker.py` 16 + detectors 6 合計 **28 passed**；`tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts` 15 passed；`openspec validate add-eeg-pattern-search --strict` 通過；`DETECTOR_VERSIONS` 六種皆為 `<kind>-1.0.0`，`parameters` 納入 quality/detectors 門檻；G14 追加全 detector near-cap 量測 worker peak RSS **435.1 MiB ≤512 MiB**、parent 65.5 MiB、六組 totalCount 0（無誤報），G14 紀錄已存在。
- [x] 2.10 實作 Candidate Ranking & Dedupe：同 kind NMS 預設（point-like 0.10 s／channel overlap 0.5；interval-like time overlap 0.5／channel overlap 0.5）、不同 kind 不合併、score 同 kind 排序、穩定排序、Top-N 50、`totalCount`／`returnedCount`／`truncated`、`parameters`／`parametersHash`／`detectorVersions`。驗證：新增 `backend/tests/test_eeg_pattern_ranking.py` **6 passed**（合併欄位／邊界／transitive merge、不合併、Top-N 截斷、tie-break、重複執行穩定與輸入不變、NMS 參數曝光）；`nms` 參數納入 `parameters`／`parametersHash`；連同 pattern tests 合計 **34 passed**、既有 EEG integration **15 passed**、`openspec validate add-eeg-pattern-search --strict` 通過；worker 六組候選排序、IDs 與契約檢查通過。
- [ ] 2.11 完成 Phase 1A 合成測試、float32 精度比較與效能基準報告：以 float64 參考驗證候選定位／數量／通道／排序容差；覆蓋六種 detector、NMS、Top-N、低電位品質、fingerprint、async/cancel、資源釋放；報告記錄機器型號／Apple Silicon、RAM、OS、Python／MNE／NumPy／SciPy 版本、fixture 名稱與 fingerprint、每 kind 搜尋時間、parent／worker peak RSS、snapshot／暫存 bytes、搜尋中 signal 樣本數／p50／p95／max、取消 ACK 與實際停止延遲、正式 worker 模式（per-job process）；更新相關技術文件。驗證：報告可重現且包含所有欄位，合成測試與後端／型別測試全部通過。
- [ ] 2.12 Phase 1D 資料閘門決策：依 1.3 決策（目前無專責負責人、僅開發者、未取得授權），Phase 1A 結束時正式將 Phase 1D 拆分為獨立研究驗證 change／backlog，記錄本 change 可在 Phase 1B／1C 與合成驗收完成後歸檔且結果維持候選／實驗性。驗證：決策紀錄含無負責人／未授權狀態、Phase 1D 拆分結果與後續 change 連結，無模糊未決狀態。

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
- [ ] 5.3 產出 Phase 1D baseline 報告與門檻修正提案，評估兩個 experimental pattern 是否維持 experimental；若依 2.12 決策拆分為獨立 change，本項移轉至該 change 並記錄連結；無可用資料時明確記錄 blocker 與不得宣稱的指標。驗證：報告含所有指標與版本／參數，審閱紀錄確認無臨床準確度或診斷宣稱。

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

- 只有完成專案審核、Phase 1A 資料閘門決策與人工驗收後才可 archive 本 change；Phase 1B／1C 不得在 `add-dicom-waveform-viewer` 收斂前開始實作。若 2.12 決議將 Phase 1D 拆分為獨立 change，Phase 1D 任務移轉後才可歸檔本 change。2.2 完成條件（G1–G7、G9–G13）與 detector 開始條件（G1–G13 全部通過）不同，不得混用；G14 未通過不得進入 2.9。
