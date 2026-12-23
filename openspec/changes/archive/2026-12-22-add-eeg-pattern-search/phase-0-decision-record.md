# Phase 0 盤點與決策紀錄：`add-eeg-pattern-search`

- 日期：2026-12-22
- 狀態：Phase 0 只讀盤點完成；未修改任何程式碼或核心規格；Phase 1A 尚未開始。
- 授權範圍：Phase 0 只讀盤點、新增本紀錄檔、Phase 0 任務更新、選擇性 commit `openspec/changes/add-eeg-pattern-search/`。
- 基準 commit：`2063016 docs(openspec): plan EEG pattern search`（僅提交本 change 原有規劃文件）。

## 1. Active Changes 與檔案重疊

### 1.1 目前 active changes

| Change | 目前進度 | 剩餘未完成 | 與本 change 的直接重疊 |
|---|---|---|---|
| `add-dicom-waveform-viewer` | 11/12 | `4.1 [使用者驗收]` | `src/renderer/src/modules/EegViewer.tsx`、`src/renderer/src/store/eeg-store.ts`、`src/renderer/src/styles.css`、`tests/renderer/eeg.test.tsx`、`tests/renderer/eeg-store.test.ts`（EEG 振幅滑桿與通道列高） |
| `add-pytorch-model-workbench` | 14/15 | `6.1 [使用者驗收]` | `src/shared/types.ts`、`src/shared/validation.ts`、`src/shared/channels.ts`、`src/main/ipc-handlers.ts`、`src/main/index.ts`、`src/preload/bridge.ts`、`src/renderer/src/styles.css` |
| `add-pytorch-workbench-runtime` | 23/24 | `6.1 [使用者驗收]` | `src/shared/types.ts`、`src/shared/channels.ts`、`src/main/ipc-handlers.ts`、`src/main/index.ts`、`src/preload/bridge.ts`、`src/renderer/src/styles.css` |

- `add-dicom-waveform-viewer` 的 proposal／tasks 未宣告修改 `src/shared/types.ts`、`src/shared/validation.ts`、`src/main/ipc-handlers.ts` 或 `src/preload/bridge.ts`；其 conflict 集中在 Phase 1B／1C 的 renderer EEG 檔案。
- `add-pytorch-model-workbench` 與 `add-pytorch-workbench-runtime` 的 shared／main／preload／styles 範圍與本 change Phase 1A（契約、IPC、preload）及 Phase 1B／1C（styles）直接重疊。這是 Phase 0 發現的主要協調風險。
- `add-eeg-analysis-foundation`、`add-eeg-workbench-navigation` 已歸檔，不再是 active change，不列為衝突。

### 1.2 目前工作樹狀態

- `git status --porcelain` 有 140 筆變更／未追蹤項目，包含既有 EEG/DICOM/PyTorch 工作，不能整體 `git add -A`。
- 本 change 原有規劃文件已選擇性提交為 `2063016`；其他 active changes 仍為未提交工作，不得由本 change 修改或提交。
- 目前 worktree 中被多個 active changes 共用的檔案包括 `src/shared/types.ts`、`src/shared/validation.ts`、`src/main/ipc-handlers.ts`、`src/preload/bridge.ts`、`src/renderer/src/styles.css`。

### 1.3 Phase 1A 檔案重疊矩陣與決策

| 目標檔案 | 重疊狀況 | 決策 |
|---|---|---|
| `backend/eeg_service.py`、新 `backend/eeg_patterns/`、`backend/requirements.txt` | 未見 active changes 宣告修改 | 可作為 Phase 1A 2.1 獨立後端 spike 起點 |
| `src/main/eeg/service.ts`、`src/main/eeg/engine.ts` | 未見 active changes 宣告修改 | 可在 shared contract 決策後修改 |
| `src/shared/types.ts`、`src/shared/validation.ts`、`src/shared/channels.ts`、`src/main/ipc-handlers.ts`、`src/preload/bridge.ts`、`src/main/index.ts` | 與兩個 PyTorch active changes 重疊，且工作樹已有未提交修改 | **2.2 共享契約前必須先確認凍結 baseline 或協調 additive 修改**；不可直接覆蓋或混入其他 change 的改動；2.1 後端 spike 不受此限 |
| `src/renderer/src/modules/EegViewer.tsx`、`src/renderer/src/store/eeg-store.ts` | 與 `add-dicom-waveform-viewer` 重疊 | Phase 1B／1C 等 `4.1` 人工驗收通過／歸檔或明確穩定後才修改 |
| `src/renderer/src/styles.css` | 與 DICOM 及兩個 PyTorch changes 重疊 | Phase 1B／1C 開始前先確認三方 baseline |

**決策**：Phase 1A 先做只碰後端與 Python 測試的 2.1 sidecar 非同步 spike／benchmark；2.2 shared contract 需等使用者在 Phase 0 後確認 shared files baseline（或指定 additive 分工）再進行。Phase 1A 任何任務皆不得修改 `EegViewer.tsx`、`eeg-store.ts`、`styles.css`。

## 2. Sidecar、Node EegEngine、IPC 與 LoadedFile 生命週期

### 2.1 Backend sidecar（`backend/eeg_service.py`）

- 協定：stdin/stdout 每行一個 JSON；`request: {id, command, params}`，回應 `{id, ok, result/error}`；`send()` 經 `_json_safe()` 處理 NumPy／非有限數值；stdout 保留給協定，mutation 輸出到 stderr。
- 主迴圈 `main()` 現為**單執行緒同步**：`for line in sys.stdin` → `handle_request()` → `send(response)`；`handle_request()` 使用固定 `handlers` map（`ping`、`load`、`signal`、`psd`、`unload`、`shutdown`）。沒有背景工作、cancel 或事件推送。
- `EegService.cache` 是 `OrderedDict[str, LoadedFile]`，最多 4 筆；`_new_file_id()` 產生 `f1`、`f2`…（執行期遞增，重啟後重來）。
- `cmd_load()`：
  - 以絕對路徑重用既有 `LoadedFile`，**目前不檢查檔案 stat／是否被外部修改**。
  - 新檔以 `_open_raw()` 開啟：EDF/BDF/BrainVision/FIF 使用 `preload=False`；EEGLAB `.set` 使用 `preload=True`（epoched 轉 continuous raw）。
  - `_build_metadata()` 將非 stim 通道的 `unit` 一律標為 `µV`，`LoadedFile.scales` 亦一律使用 `MICROVOLT_SCALE = 1e6`（stim 為 1.0），沒有檢查原始通道 unit／gain metadata。Phase 1A 品質檢查需要另外從 raw channel info 驗證，不能只信 metadata 的 unit 欄位。
- `cmd_signal()`：驗證 channels/t0/t1/widthPx，`raw.get_data(picks, start, stop)`（因 `preload=False` 會讀檔）轉 float64、`nan_to_num`、乘 `scales`，以 Python 迴圈逐 pixel 求 min/max（widthPx 上限 8192、channels 上限 512）。沒有 cancel。
- `cmd_psd()`：`raw.get_data(picks=[idx])` 載入整通道、乘 scale 後跑 Welch。
- `cmd_unload()` 與 `shutdown_all()` 會 `raw.close()`；eviction 也關閉 raw。renderer 目前沒有呼叫 `unload` 的位置，主要靠 4 筆 LRU 與應用程式結束時 `shutdown_all()`。
- `LoadedFile` 尚無 `stat`、`dataFingerprint`、`loadGeneration` 或 `searchId` 狀態。

**推論與決策**：

1. `preload=False` 表示偵測 worker 不能假設 `raw` 已在記憶體，也不能讓 worker 與主迴圈同時對同一個 MNE `Raw` lazy 讀檔。Phase 1A 2.1 需比較並選定快照取得方式（worker thread 以獨立 raw handle 讀檔建立快照、主迴圈準備快照、或 worker process 自行讀檔），並量測快照準備時間與搜尋中 signal 延遲；若影響 signal p95 或 MNE 併發安全，直接改 process。
2. Phase 1A 2.1 spike 先做後端 Python 模組與測試，不依賴 shared contract；shared contract 於 2.2 依 §1.3 baseline 決策進行。
3. `cmd_load()` 重用前必須新增 stat 比對與 `loadGeneration`／重新載入通知；LoadedFile metadata 需回傳 stat 以讓 main 判斷檔案變更。

### 2.2 Node `EegEngine`（`src/main/eeg/engine.ts`）與 `EegService`（`src/main/eeg/service.ts`）

- `EegEngine`：
  - 以子程序啟動 Python sidecar；以 `generation`、`pending = Map<number, PendingEntry>` 管理多個同時等待的 request id；`request()` 使用遞增 `id`、`writeLine()` 寫 JSON line。
  - 預設 `requestTimeoutMs = 30000`；`EegService.load`／`signal`／`psd` 各自傳 60000 ms、`unload` 傳 10000 ms。`detect_patterns` 需要專用 timeout 或取消驅動，不能受 30 秒預設殺死。
  - `handleLine()` 只處理有數字 `id` 的 pending response 與少數 unsolicited `ok:false` 錯誤；若未來要由 sidecar 推送 fingerprint 事件，需擴充通用事件處理或改由 main 計算（見下）。
  - 子程序結束時 `failPending`／`rejectPending` 會拒絕 pending requests；`scheduleRestart()` 以退避重啟（300ms／1s／3s，60 秒內最多 3 次），`terminateChild()` 會 terminate → kill。搜尋進行中 sidecar 重啟需視為失敗／取消，不能留下懸空 search。
- `EegService`：
  - `onStatusChanged`／`emitStatus` 事件可供 `src/main/index.ts` 的 `eeg.onStatusChanged(...)` 轉發至 `sendToRenderer(IPC.eegStatusChanged)`；`src/preload/bridge.ts` 用 `subscribe` 暴露 `onStatusChanged`。
  - `load()` 目前只驗回傳形狀 `fileId`；`signal()` 使用 `validateEegSignalRequest()`；`psd()` 與 `unload()` 直接轉送 sidecar。`dispose()` 永久關閉 sidecar。
  - `EegService` 尚無 fingerprint／loadGeneration／search state。

**決策**：

1. **Fingerprint 所有權放 main `EegService`**：以 Node `fs.stat` 立即產生 stat fingerprint，以 `crypto.createHash('sha256')` streaming 背景計算 SHA-256；避免更動 sidecar JSON Lines 推送事件與 EegEngine line parser 的複雜度。main 以 `loadGeneration` 綁定每個 `fileId`，`EegMetadata` 新增 `dataFingerprint`（必要時保留 optional `sha256` 相容）。
2. Main `EegService` 新增對 renderer 的事件（沿用 `eegStatusChanged` 模式）：例如 `eeg:fingerprint-updated`（stat → sha256 升級）與 `eeg:file-changed`（fingerprint 變更、重新載入、清快取）；preload 暴露 `onFingerprintUpdated`／`onFileChanged` 或整合單一事件，`src/main/index.ts` 以 `sendToRenderer` 轉發。
3. Sidecar `cmd_load()` 仍需自行 stat 驗證並回傳 loaded stat 資訊；main 在呼叫 sidecar load 前後比對 stat／generation，若 sidecar 重新載入則 main bump `loadGeneration`、清 main 端搜尋快取並通知 renderer；renderer 依 `searchId`／`fileId`／fingerprint 驗證丟棄舊回應並顯示檔案變更訊息。
4. Search result 的 `dataFingerprint` 由 main 在回傳 renderer 前以目前 generation 裝飾（或由 sidecar 回傳後 main 驗 generation）；任何 generation 不符即丟棄，不寫入快取。搜尋快取 key 依 `design.md` §5。
5. 新增 IPC 契約與相關檔案（Phase 1A 2.2／1B，受 shared baseline 協調）：`src/shared/types.ts`、`src/shared/validation.ts`、`src/shared/channels.ts`、`src/main/eeg/service.ts`、`src/main/ipc-handlers.ts`、`src/preload/bridge.ts`、`src/main/index.ts`、`src/main/eeg/engine.ts`（如需事件／timeout）、`tests/renderer/helpers/mock-mia.ts`、相關 unit／renderer tests。

### 2.3 Renderer 現狀（Phase 1B 對照）

- `src/renderer/src/store/eeg-store.ts`：
  - `loadPath()` 呼叫 `mia.eeg.load(path)`、存 `files`、設 `activeFileId`、`requestPsd()`；`registerFile()`、`selectFile()` 類似；`signalSeq`／`psdSeq` 僅用於 signal／psd stale guard；沒有搜尋狀態、cancel、fingerprint 欄位或 `unload` 呼叫。
  - `LibraryFilePreview` 以 `useEegStore.getState().loadPath(file.localPath)` 載入 EEG preview；`LibraryPickerDialog` 開啟已載入的檔案時重用 `useEegStore.files.find(path)` 與 `openEegForViewing({ kind: 'file', fileId })`；`EegModule` 取同一 `useEegStore`。因此 Library→EEG 共用 store 與快取設計在現有架構可行。
  - `EegViewer` / `EegModule` / `LibraryFilePreview` 尚無 pattern search overlay 或按鈕；`EegMetadata.sha256` 目前只是 optional 且 sidecar 不產生。
- Phase 1B／1C 不得在 Phase 1A 修改 `EegViewer.tsx`、`eeg-store.ts`、`styles.css`；等 `add-dicom-waveform-viewer` 4.1 收斂且確認 PyTorch changes 的 styles baseline 後才進行。

## 3. Phase 1A Spike／Benchmark 測試條件

### 3.1 主要 fixture

- 真實本機 fixture（已確認存在、唯讀檢查）：
  - 路徑：`var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf`
  - 大小：2,596,896 bytes（約 2.5 MiB）
  - SHA-256：`3d161f88e1c00632585287d2ce584c2bc0f08862438eb255ea8723e00fac693d`
  - MNE info：64 channels、160 Hz、20,000 samples、125.0 秒；`preload=False`
  - 用途：UI／效能／偽影觀察與 async benchmark；**不可作為癲癇波形準確度驗證**。
- 小型測試 fixtures：`tests/fixtures/eeg/fixture.edf`、`fixture.bdf`、`fixture_brainvision.vhdr`、`fixture.fif`、`fixture_epoched.set`；合成訊號測試在 Python 測試內以 NumPy 產生，不需網路或外部資料。
- 效能報告必須記錄實際使用 fixtue 的名稱、SIZE、SHA-256、通道數、取樣率、時長；benchmark 需同時涵蓋 `preload=False` 的 EDF 與（若可行）一個 `preload=True` 格式，以確認 worker 快照取得方式。

### 3.2 量測協定與門檻

1. **搜尋中 signal p95（thread／process 退路）**
   - 啟動全部六種 pattern 搜尋（topN 50），對同一 sidecar 以 closed-loop 方式連續送出固定 `signal` 請求：同檔、4 channels、t0=0、t1=10 秒、widthPx 800。
   - latency 由請求送出到收到回應（含 IPC 排隊）；收集搜尋期間全部樣本，N≥50；不足時清除搜尋快取重跑至累積至少 50 筆，分次記錄。
   - p95 使用 nearest-rank（排序後 `ceil(0.95*N)-1`）；報告需含 N、搜尋耗時、p50／p95／max、idle baseline、樣本期間與環境版本。
   - 門檻：搜尋中 signal p95 ≤ 200 ms；thread 超標即採 worker process 重測；不接受放寬門檻或只在搜尋完成後量測。
2. **取消停止 p95（與 signal p95 分開呈現）**
   - 在 detector 最重、最不可分割的 NumPy 運算進行中送出 `cancel_search`；記錄：
     - cancel ACK latency（main 送出到收到 `{searchId, accepted}`）
     - worker 實際停止 latency（ACK 後到 worker 回報 `cancelled` 或確認停止）
     - 停止後是否仍處理後續 channel／window block（應為 0）。
   - 門檻：thread 模式取消停止 p95 ≤ 1000 ms；超標改 worker process（可 terminate／kill + wait／reap）。
   - 測試需覆蓋 thread 模式「合作式取消不是強制終止」：ACK 後 renderer 可顯示 `cancelling`，不得宣稱已停止；取消後再啟動新搜尋不得與舊 worker 重疊執行。
3. **資源與精度**
   - float32 snapshot 256 MiB 上限於配置前檢查；`PATTERN_INPUT_TOO_LARGE` 不配置，完成／取消／錯誤後在 `finally` 釋放快照，process 模式終止回收且可立即再次搜尋。
   - float32 對 float64 參考的容差：對具明確 SNR 的合成 fixture，候選 onset／duration 誤差 ≤ 1 個取樣點（`1 / sfreq`）、channels 集合一致、排序前 N 筆集合一致；邊界門檻案例若出現合理差異須記錄原因並調整 fixture／門檻，不任意放寬。
4. **環境紀錄**：機器型號／Apple Silicon、RAM、macOS、電源模式（若可）、Python／MNE／NumPy／SciPy 版本、fixture fingerprint、最終 thread／process 選擇。
5. **Snapshot 取得方式特別量測**：因 EDF 為 `preload=False`，2.1 spike 需單獨量「快照讀取／轉換時間」及期間的 signal 延遲。若在 thread 中透過共享 `raw` 讀取會造成 MNE 併發風險或 signal p95 超標，需改用 worker process／獨立 raw handle；此決策在 2.1 報告中關閉。

### 3.3 `PATTERN_INPUT_TOO_LARGE` 使用者呈現（Phase 1B 實作要求）

- Phase 1B 的錯誤狀態需有專屬文案（不可只顯示通用搜尋失敗），例如：**「檔案超過搜尋上限（256 MiB），目前版本無法搜尋；長檔分段搜尋將於後續版本提供。」** 並顯示所需／可用大小或可搜尋長度估算（若後端提供）。
- 此項已納入本紀錄作為 1B 實作要求；不另改本輪規劃文件。

## 4. Phase 1D 資料治理狀態與閘門

> **歷史紀錄（2026-12-22 初版盤點）**：以下為 Phase 0 初版狀態；最終決策見 §7（無另指派專責資料負責人，由開發者本人負責；目前僅開發者、未取得公開標註資料授權；Phase 1D 於 Phase 1A 結束時拆分為獨立研究驗證 change／backlog）。

- 目前本機已 materialize 的 EEG 資料以 `eegmmidb@1.0.0`、`t0-synthetic-demo@1.0.0` 等正常／合成資料為主；尚未取得 CHB-MIT、TUH EEG Events 等已標註異常 EEG 資料，且未完成授權審查。
- **（歷史紀錄，最終決策見 §7）資料申請負責人尚未指派**（Phase 0 task 1.3 當時保持未完成）；需由使用者指定負責人與追蹤管道。未核准前不得下載、納入 fixture 或引用於 Phase 1D 報告。
- CHB-MIT、TUH EEG Events 等需分別確認授權、使用條款、標註定義與治理流程（TUH 需申請）；不假設公開下載即可任意使用。
- Phase 1A 結束時依 tasks 2.8 執行資料閘門決策：已核准且可排程則保留 Phase 1D；若未取得或無法在可預期時間核准，將 Phase 1D 拆分為獨立研究驗證 change／backlog，本 change 在 1B／1C 與合成驗收完成後仍可歸檔；所有結果維持候選／實驗性，不宣稱真實敏感度、誤報率或臨床準確度。

## 5. 已確認保留的設計決策

- 六種按鈕：4 priority（棘波／尖波、局部 Delta、廣泛慢波、低電位／平坦）+ 2 experimental（3 Hz 棘-慢波、爆發-抑制）；三相波列 Phase 2 backlog。
- Library／Picker／EEG 工作台共用元件與 `eeg-store`；所有位置包含 Library 精簡列皆顯示實驗性數量（窄版 responsive 呈現）。
- Top-N 預設 50；`totalCount` 為門檻過濾＋去重後全部數量；`totalCount`／`returnedCount`／`truncated` 與同 pattern 內排序；NMS 預設依 `design.md` §4。
- Channel Quality 與 Artifact Evidence 分離；低電位／平坦僅使用 good 通道、需多通道與技術條件。
- 單一 active search 限制為單一 EEG sidecar 同時最多一個 running detection；renderer 可保留多檔已完成快取；切檔後新搜尋立即排入／啟動，不等待舊搜尋完成；舊搜尋取消／丟棄。
- 取消 ACK≠worker 停止；`cancelling` 狀態、thread 合作式檢查點、process fallback 1000 ms p95。
- Annotation 分離、不自動改振幅、非診斷文案與 Phase 1D 獨立研究性質均不變。

## 6. 尚未關閉的項目（不阻塞 Phase 1A 2.1 後端 spike）

1. **Shared contract baseline（阻塞 Phase 1A 2.2）**：`src/shared/types.ts`、`validation.ts`、`channels.ts`、`ipc-handlers.ts`、`preload/bridge.ts`、`main/index.ts` 目前與兩個 PyTorch active changes 共用且工作樹有未提交修改；2.2 前需由使用者確認是否先提交／凍結這些檔案，或允許 additive 分工。2.1 只碰 backend Python 模組，可先開始。
2. **`add-dicom-waveform-viewer` 4.1 人工驗收**：完成／歸檔前不得開始 Phase 1B／1C。
3. **資料申請負責人**：任務 1.3 保持未完成；需使用者指派後才可追蹤授權申請（不阻塞 1A／1B／1C，只影響 1D）。
4. **Worker 快照取得方式**：Phase 1A 2.1 spike 需實測 preload=False 的 EDF 快照讀取與 signal p95，再決定 thread／process 實作細節；目前計畫維持 thread 優先、超標 process 的決策。
5. **`PATTERN_INPUT_TOO_LARGE` UI 文案、cancel p95 量測細節、float32 容差**：已記錄於本文件，於 Phase 1B／1A 實作時納入任務與測試；本輪不改規劃文件。

## 7. 2026-12-22 後續決策更新（取代上列部分歷史項目）

- 正式 worker 架構改為 **per-job process 預設 → persistent 僅基準證明後升級 → thread 不採用**；上列第 4 點 thread 優先已由 `design.md` 更新取代。
- Shared contract baseline 不阻塞 backend 2.2–2.5；但在 shared contract 任務（2.6）前必須先整理 PyTorch active changes 的未提交重疊。
- 1.3 決策：**無另指派專責資料負責人，由開發者本人負責；目前僅開發者、未取得公開標註資料授權**；Phase 1D 於 Phase 1A 結束時拆分為獨立研究驗證 change／backlog。
- 記憶體：接受 256 MiB snapshot 近上限對應約 449 MiB 程序總量的說明；正式 2.2 加入 spawn 前可用記憶體 admission check（`PATTERN_MEMORY_INSUFFICIENT`）、多檔 loaded cache 估算與 Phase 1B UI 文案；G14 第一個 detector 後重測偵測期峰值記憶體（初始 worker peak RSS 512 MiB 預算）。
- G8 移到正式 fingerprint 任務驗收；2.2 完成不需 G8，但 detector 開始前 G1–G13 仍須全通過。G12 升級為 `npm run install:mac` 完整安裝版驗證。
- 2026-12-22 2.5 實作補充：fingerprint／搜尋結果快取實際落在 backend sidecar（`backend/eeg_patterns/fingerprint.py` 與 `EegService`）；`load` meta 附 `dataFingerprint`／`loadGeneration`，背景 hash 升級以 `eeg_pattern_event` 通知並 re-key 快取，G8 由 backend 在搜尋前後與進行中 stat 檢查驗證；shared 型別／IPC 傳播留 2.6。

## 8. 2026-12-22 Shared baseline coordination（A2 基礎提交）

- 備份 tag：`backup/pre-baseline-2026-12-22`（指向 `2e358b8`；annotated tag object `5f74bed`）。
- Commit 分組與 hash（依 B → A1 → A2 → D1 → D2 → D3 → C 順序）：
  - `403660c` `feat(eeg): establish EEG analysis foundation baseline`（B；含 `add-eeg-analysis-foundation` active→archive move，8 檔 byte-identical、tasks.md 僅勾選差異）
  - `bc27898` `feat(pytorch): establish PyTorch model workbench baseline`（A1；含 model registry、model service、model workbench shell、`models/` 含 `models/eegnet/records.json`、archive 與 specs）
  - `c16a216` `feat(pytorch): establish PyTorch workbench runtime baseline`（A2；含 backend runtime、source analysis/edit/training/acceptance UI、theme settings migration、archive 與 specs）
  - `7ffc891` `feat(dicom): establish DICOM waveform viewer baseline`（D1；含 DICOM waveform service/viewer、EEG viewer row-height/amplitude、tests/specs/archive）
  - `32516f5` `feat(eeg): establish EEG workbench navigation baseline`（D2；含 file/stream tabs、navigation routing、stream indicator、tests/docs/specs/archive）
  - `fc83ad2` `feat(openspec): refine change review UI`（D3；無對應 OpenSpec change，內容為 tooltip／waterfall 收合精簡）
  - `f65fa82` `chore: establish shared integration baseline`（C；23 個 shared／mixed 檔案整檔納入，不做 hunk split；feature commits 均標註 intermediate，需依賴本 commit 才可獨立 build/typecheck）
  - `fd08af5` `test(eeg): align packaged resources simulation with extraResources`（測試模擬修正：packaged resources 複製清單改由 `electron-builder.yml` extraResources 推導並補入 `backend/eeg_patterns/`、排除 `__pycache__`／`.pyc`；只改 test 檔）
- 排除項目：`scripts/install-local-mac.sh`（移除 `killall Dock`）依裁決**不納入 baseline、不還原**，維持 working tree modified，待日後單獨處理。
- 歷史順序：現有 `add-eeg-pattern-search` 2.2–2.11 commits 已在 baseline 之前；依決策不改寫歷史，baseline commit 訊息已註明其為共同 baseline 整合點。`add-eeg-pattern-search` 未提交新功能為 0 項、未重複納入。
- Gate（於 shared integration baseline `f65fa82` 後執行）：
  - `npm run typecheck`：通過。
  - `npm run build`：通過（僅 Vite `INEFFECTIVE_DYNAMIC_IMPORT` 警告：`eeg-workbench-store.ts` 同時動態與靜態匯入）。
  - PyTorch backend：`.venv/bin/python -m pytest -q backend/tests/test_pytorch_models.py backend/tests/test_pytorch_workbench.py backend/tests/test_server.py` → **25 passed**（1 warning）。註：直接使用 `.venv/bin/pytest` 會因 repo root 不在 sys.path 出現 `ModuleNotFoundError: No module named 'backend'`；需用 `python -m pytest`。
  - EEG Analysis backend：`.venv/bin/python -m pytest -q backend/tests/test_eeg_analysis_integration.py ...` → **44 passed**。
  - EEG Pattern regression：`test_eeg_pattern_*.py` → **36 passed**；`npx vitest run tests/integration/eeg-engine.test.ts tests/integration/eeg-ipc.test.ts` → **15 passed**。
  - Dockerfile：`docker build --check -f backend/Dockerfile .` 完成，僅有既有 base image platform 警告（amd64 vs arm64）；所有 COPY 來源目錄均存在（`backend/eeg_dicom`、`backend/ai_platform`、`backend/pytorch_models`、`backend/pytorch_workbench`、`backend/training`、`models`）；未拉取完整 base image layers 執行完整 Docker build。
  - `openspec validate add-eeg-pattern-search --strict`：通過。
  - `npm test`：baseline `f65fa82` 時 **1 failed / 713 passed / 3 skipped tests**（90 files passed、1 failed、2 skipped；93 files total）。
    - 失敗：`tests/unit/eeg-stream-service.test.ts` > `packaged resources without Python/.venv fail clearly without spawning or opening a port, while offline EEG still works` → `EegServiceError: EEG 引擎無法啟動：ModuleNotFoundError: No module named 'backend'`。
    - 原因研判：該測試模擬 packaged resources 時只複製 `backend/eeg_service.py`、`requirements.txt`、`streaming/`、fixtures，未複製 `backend/eeg_patterns/`；`backend/eeg_service.py` 自 `fef3cdc`／`a5d3a78` 起在頂層匯入 `eeg_patterns.contracts`／`fingerprint`，在模擬資源缺少時 fallback 至 `backend.eeg_patterns` 仍失敗。`electron-builder.yml` 實際已納入 `backend/eeg_patterns`；`backup/pre-baseline-2026-12-22..f65fa82` 未修改 `backend/eeg_service.py` 或 `tests/unit/eeg-stream-service.test.ts`，屬 baseline 前已存在的測試模擬落差，非本次 baseline commits 引入。
    - 修正與最終 gate：`fd08af5` 更新測試模擬（由 `electron-builder.yml` 推導複製清單、納入 `backend/eeg_patterns/`、排除 `__pycache__`／`.pyc`），未修改 `backend/eeg_service.py` 或任何產品程式碼。修正後：
      - `npx vitest run tests/unit/eeg-stream-service.test.ts` → **11 passed**
      - `npm test` → **714 passed / 3 skipped tests**（91 files passed、2 skipped；93 files total，全綠）
      - EEG Pattern tests **36 passed**；既有 EEG integration tests **15 passed**（重跑通過）
  - 最終 baseline gate：通過（`fd08af5`）。`scripts/install-local-mac.sh` 已於 2.6 開工前還原；2.6 開工基準為 `769e18d`（最新驗證 HEAD；整合基準 `f65fa82`、測試修正 `fd08af5`）。

## 9. 2026-12-22 2.6 Shared Contract 與 IPC／Preload（完成）

- Commit：`118f0a1` `feat(eeg): add pattern search shared contract and IPC`（單獨 commit）。
- 範圍（additive；未修改 renderer UI 或 pattern backend）：
  - `src/shared/types.ts`：`EegFileFingerprint`、`EegFileFingerprintResult`、`EegPatternKind`／`Maturity`／`Status`（含 `cancelling`）、`EegPatternSearchRequest`、`EegPatternCancelResult`、quality／detector candidate／group／result／snapshot／memory／timing／cancel 型別、`EegPatternEvent` 聯集、`EegPatternErrorCode`；`EegMetadata` additive 加入 `dataFingerprint?`／`loadGeneration?`；`MiaApi.eeg` 新增 `detectPatterns`、`cancelPatternSearch`、`getFileFingerprint`、`onPatternEvent`。
  - `src/shared/validation.ts`：`validateEegPatternSearchId`、`validateEegFileId`、`validateEegPatternSearchRequest`、`validateEegFileFingerprint`、`validateEegPatternEvent`（僅允許 `fingerprint_upgraded`／`fingerprint_hash_failed`／`file_changed`，驗證欄位並重建輸出，不原樣轉發）。
  - `src/shared/channels.ts`：新增 `eegPatternDetect` (`eeg:detect-patterns`)、`eegPatternCancel` (`eeg:cancel-search`)、`eegPatternFingerprint` (`eeg:get-file-fingerprint`) 與 event `eegPatternEvent` (`eeg:pattern-event`) 至 allowlist。
  - `src/main/eeg/engine.ts`：解析並驗證 sidecar `{"type":"eeg_pattern_event",...}`，只轉發通過 validation 的 typed event；新增 `onPatternEvent` callback 機制。
  - `src/main/eeg/service.ts`：`onPatternEvent`、`detectPatterns`（專用 timeout `EEG_PATTERN_SEARCH_TIMEOUT_MS = 120000`；timeout 會送 `cancel_search` 後回 `TIMEOUT`；active search guard 回 `PATTERN_SEARCH_BUSY` 並避免重複/並行 id 干擾；sidecar 退出映射 `PATTERN_WORKER_CRASHED`）、`cancelPatternSearch`、`getFileFingerprint`；validation 錯誤回 `VALIDATION_ERROR`。
  - `src/main/ipc-handlers.ts`：三個 pattern IPC handlers（參數驗證與 service delegation；結構化錯誤碼保留）。
  - `src/main/index.ts`：`eeg.onPatternEvent` 第二段 validation 後才 `sendToRenderer(IPC.eegPatternEvent, validated)`。
  - `src/preload/bridge.ts`：固定 `eeg` pattern methods 與 validated `onPatternEvent` subscription（allowlist channel）。
  - `tests/renderer/helpers/mock-mia.ts`：補齊新 `MiaApi.eeg` methods 與事件 emitter。
- 測試新增／更新：`validation.test.ts`（搜尋 id/request、fingerprint、event allowlist/欄位）、`preload-bridge.test.ts`（pattern methods/event validation/unsubscribe）、`security.test.ts`（pattern 安全邊界）、`ipc-handlers.test.ts`（validation/delegation/error code 傳遞）、`tests/integration/eeg-engine.test.ts`（search/fingerprint/busy/cancel/timeout 送 cancel_search/sidecar crash 映射/event validation）、`tests/integration/eeg-ipc.test.ts`（fingerprint/detect/cancel IPC 整合）。
- Gate：`npm run typecheck` 通過；`npm test` **724 passed / 3 skipped**（91 files passed、2 skipped；93 files total）；既有 EEG integration tests **20 passed**（原 15 + 新 5）；`test_eeg_pattern_worker.py` **16 passed**；全部 pattern tests **36 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。工作樹於 commit 後 clean（`scripts/install-local-mac.sh` 已還原）。
- 後續為 2.12 Phase 1D 拆分決策（2.7–2.11 已於先前完成並驗收）。

## 10. 2026-12-22 2.12 Phase 1D 資料閘門正式拆分決策

- 依據：1.3 決策（無另指派專責資料負責人，由開發者本人負責；目前僅開發者、未取得公開標註異常 EEG 資料授權）與 §7。
- Phase 1A 狀態：2.1–2.11（含 worker、fingerprint、quality、六種 detector、ranking、benchmark、shared contract 2.6）已完成；Phase 1D 拆分於 Phase 1A 結束時正式生效。
- 拆分結果：原 `add-eeg-pattern-search` 的 Phase 1D tasks 5.1–5.3 移轉至獨立研究驗證 backlog：
  - 文件：`docs/eeg-pattern-research-validation-backlog.md`
  - 未來 change 名稱：`add-eeg-pattern-research-validation`（尚未建立 OpenSpec change 目錄；取得授權資料並決定執行時再建立）
  - 治理前提：未取得 CHB-MIT／TUH EEG Events 等授權前不得下載、納入 fixture 或產生準確度結論；S001R04 僅效能／偽影觀察。
- 原 change 可於 Phase 1B／1C 與人工驗收完成後歸檔；Phase 1D 不再阻擋原 change 歸檔。結果維持「候選／實驗性」，不宣稱臨床診斷、敏感度、特異度或真實誤報率。
- 後續 change 連結與驗證：`docs/eeg-pattern-research-validation-backlog.md` 已列出來源 change、移轉三項任務、資料治理前提與啟動條件；無模糊未決狀態。

## 11. 2026-12-22 3.1 Phase 1B 解鎖確認與檔案修改交界

- 解鎖檢查：
  - `openspec list` 僅顯示 `add-eeg-pattern-search`；`add-dicom-waveform-viewer` 已歸檔於 `openspec/changes/archive/2026-12-22-add-dicom-waveform-viewer`，12/12 tasks 已勾選（含 4.1 人工驗收），無 active change 重疊。
  - PyTorch 兩個 change（model workbench 15/15、runtime 24/24）同已歸檔；baseline 整合已於 `f65fa82` 完成、shared contract 2.6 已於 `118f0a1` 完成。
  - Worktree clean；Phase 1B 開工基線：`7aa1dbe`（`docs(openspec): split Phase 1D research validation backlog`）。
- Phase 1B（3.2–3.5）檔案修改交界：
  - 主要修改：`src/renderer/src/store/eeg-store.ts`（搜尋狀態／API 呼叫／fingerprint 快取與切檔競爭保護）、新增共用搜尋 UI 元件（`EegPatternSearchBar` 與其必要型別／draw helper）、`src/renderer/src/modules/LibraryModule.tsx`、`src/renderer/src/components/LibraryPickerDialog.tsx`、`src/renderer/src/modules/EegViewer.tsx`（meta 區掛載搜尋列）、必要之共用 store／lib 檔案，以及對應 renderer／unit／integration 測試與 `tests/renderer/helpers/mock-mia.ts`（已有 2.6 pattern mock）。
  - 參考但不主動修改：`src/renderer/src/components/LibraryFilePreview.tsx`、`src/renderer/src/modules/EegModule.tsx`、`src/renderer/src/modules/EegAnalysisWorkbench.tsx`、`src/renderer/src/store/eeg-analysis-store.ts`；僅在共用狀態／入口確有需要時才變更，且不得改變既有分析工作台與 Library 預覽行為。
  - 文件：Phase 1B 操作／狀態說明更新於 README 或 `docs/`；需維持「不新增工作台根層頁籤或分析入口」。
  - 禁止：修改 backend/eeg_patterns 或 2.6 shared contract 語意（除非發現明確 bug 並另行取得授權）；改動原始 EDF／annotations；其他 active changes（目前無）。
  - Phase 1B 開工前關鍵檔 blob 基線：`eeg-store.ts` `676cf6c`、`EegViewer.tsx` `7bf349a`、`LibraryPickerDialog.tsx` `58cd056`、`LibraryModule.tsx` `7014bc0`、`LibraryFilePreview.tsx` `3df22b1`、`styles.css` `fe6c225`、`eeg-draw.ts` `54041b0`、`eeg-analysis-store.ts` `8e406e9`。
- Phase 1C（4.1–4.3）後續交界：箭頭軌／canvas overlay、導覽互動、選取與 annotation 圖層分離，主要修改 `EegViewer.tsx`、`eeg-draw.ts`、`eeg-store.ts`、新增 overlay 元件／lib、`styles.css`、renderer tests 與 README；保留使用者振幅刻度、維持既有時間軸語意與不改寫原始 annotations。
- 目前 gate 基線維持全綠：`npm run typecheck` 通過、`npm test` 724 passed／3 skipped、EEG integration 20 passed、pattern tests 36 passed；Phase 1B 實作開始於 `7aa1dbe`。

## 12. 2026-12-22 3.2 Renderer 搜尋 Store 狀態與快取（完成）

- Commit：`0eb5060` `feat(eeg): add pattern search renderer store and cache state`（程式碼與測試，單獨 commit）。
- 範圍：
  - 新增 `src/renderer/src/lib/eeg-pattern.ts`：`EEG_PATTERN_KINDS`、`EEG_PATTERN_DEFAULT_TOP_N`、`eegPatternFingerprintKey`（`sha256:`／`stat:`／`missing`）、`canonicalDetectorVersions`、`eegPatternCacheKey`（`fileId|fingerprintKey|algorithmVersion|canonical(detectorVersions)|parametersHash`）與 result key helper。
  - `src/renderer/src/store/eeg-store.ts`（additive）：`activeSearch`（searchId／fileId／dataFingerprint／algorithmVersion／detectorVersions／parametersHash／status／startedAt／completedAt／error／errorCode／kinds／topN／cacheKey）、`completedByKey`、`selectedPattern`、`pendingKind`、`patternNotice`、`patternEventsAttached`；`searchPatterns(kind, { kinds, topN })`、`cancelPatternSearch(searchId?)`、`selectPattern`、`patternResultForFile`、`dismissPatternNotice`、`attachPatternEvents`／`detachPatternEvents`（自動確保事件訂閱）。
  - 行為：同 key 進行中重用並記錄最後 `pendingKind`，完成後選取該 kind 第一筆；同 key 已完成由 cache key 重用；不同 key 先 cancel 舊搜尋、遞增 local epoch 丟棄舊回應，新檔主動搜尋立即啟動（側車 `PATTERN_SEARCH_BUSY` 時保持 `queued` 重試，不等待舊搜尋完成）；切檔 cancel／drop 且不自動搜尋，保留已完成快取供他檔／Library→EEG 沿用；回應核對 `searchId`／`fileId`／fingerprint；取消先進 `cancelling`，回應後才轉 `cancelled`，取消結果不快取；fingerprint 升級事件原子 re-key 快取與 active metadata、不清除選取、不重跑；`file_changed` 與 `PATTERN_FILE_CHANGED`／fingerprint mismatch 清除受影響檔案快取與選取並提供提示文案；重載舊 fileId 對應失效不套新檔；`loadPath`／`registerFile` 偵測同路徑 fingerprint／fileId 變更時清除舊快取並提示。
  - `tests/renderer/helpers/mock-mia.ts`：新增 `sampleEegFingerprint`、`samplePatternCandidate`、`samplePatternGroup`、`samplePatternResult` helper；事件 mock 沿用 2.6。
  - `tests/renderer/eeg-pattern-store.test.ts`：19 tests，覆蓋搜尋 metadata／cache、重複點擊與 pendingKind、Top-N 快取分離、各檔快取並存與切回沿用、切檔取消丟棄與不自動搜尋、切檔後立即搜尋新檔、busy queued 重試、cancelling／cancelled、搜尋識別與 fingerprint 不符丟棄、PATTERN_FILE_CHANGED 清除提示、結構化錯誤重試、fingerprint 升級 re-key、hash fallback、事件 attach／detach、file_changed（含 old／new fileId remap 與他檔保留）、進行中搜尋 file_changed 丟棄晚到回應、Library→EEG 工作台快取沿用、notice dismiss。
- Gate：`npm run typecheck` 通過；`npm test` **743 passed／3 skipped**（92 files passed、2 skipped；原 724＋新增 19）；EEG integration `tests/integration/eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過；worktree clean。Tasks 進度：18/32。
- 後續：3.3 共用 `EegPatternSearchBar` 與三處掛載（沿用本 store 狀態與事件訂閱）。

## 13. 2026-12-22 3.3 共用 EegPatternSearchBar 與三處掛載（完成）

- Commit：`1d095cc` `feat(eeg): add shared pattern search bar UI`（單獨 commit）。
- 範圍：
  - 新增 `src/renderer/src/components/EegPatternSearchBar.tsx`：共用搜尋列，六個按鈕（`spike_sharp`、`focal_delta`、`generalized_slow`、`low_voltage_flat`、`spike_wave_3hz`、`burst_suppression`）各含依 kind 變化的 waveform SVG、名稱、實驗性 badge（`spike_wave_3hz`／`burst_suppression`）與數量（`totalCount`；未搜尋 `—`、0 筆顯示 `0`），全部畫面（含窄版）皆顯示數量；非診斷文案「異常波形候選搜尋」「僅供研究／教學參考」，低電位按鈕使用規定文案「低電位／平坦候選區段」。狀態涵蓋未搜尋、等待／載入中（`expectedPath` 與 active EEG 不符或 `opening` 時所有按鈕 disabled）、搜尋中／queued（pending 按鈕 disabled／`aria-busy`、可點選其他選項更新 `pendingKind`、顯示取消搜尋）、`cancelling`、失敗（`PATTERN_INPUT_TOO_LARGE` 與 `PATTERN_MEMORY_INSUFFICIENT` 專屬文案、錯誤細節、重試）、0 筆（明確「目前沒有符合條件的候選（0 筆）」訊息）、品質警告與可關閉 `patternNotice`。容器以 `ResizeObserver`／resize 量測 <560px 加 `is-narrow`／`data-compact` 雙欄精簡 layout，保留全部名稱、數量與實驗性資訊。
  - `src/renderer/src/lib/eeg-pattern.ts`：新增 `EegPatternOption`／`EEG_PATTERN_OPTIONS`（label、maturity、experimental、description），`EEG_PATTERN_KINDS` 由其衍生維持既有順序。
  - `src/renderer/src/modules/LibraryModule.tsx`、`src/renderer/src/components/LibraryPickerDialog.tsx`：搜尋列置於 `.library-file-meta-row` 右側，僅 EEG preview 檔案顯示；Picker 等待載入或 active EEG 路徑不符時停用；Library preview header 與 Picker 預覽共享同一 store 狀態。
  - `src/renderer/src/modules/EegViewer.tsx`：meta 區掛載搜尋列；新增 `showPatternSearch` prop（預設 true）。`src/renderer/src/components/LibraryFilePreview.tsx` 僅在嵌入 EegViewer 時傳 `showPatternSearch={false}`，避免 Library 預覽與外層 header 重複同一搜尋列，不改既有預覽行為。
  - `src/renderer/src/styles.css`：搜尋列、按鈕、實驗性 badge、count、狀態／錯誤／品質警告／notice、窄版 grid、library meta row 樣式；未新增工作台根層頁籤或分析入口。
  - `tests/renderer/eeg-pattern-search-bar.test.tsx`：8 tests，覆蓋搜尋中 pending kind／取消確認、錯誤專屬文案與重試、記憶體錯誤文案、fingerprint notice 關閉、窄版／寬版 responsive、LibraryModule 掛載與 Library→EEG 快取沿用、LibraryPicker 等待／mismatch 停用與載入後啟用、EegViewer meta 區掛載與 0 筆訊息；三處皆以同一 helper 驗證六按鈕、SVG、名稱、實驗性 badge 數量 2、全部 count 顯示與中性文案；確認搜尋不改 amplitude／annotations。
- Gate：`npm run typecheck` 通過；`npm test` **751 passed／3 skipped**（93 files passed、2 skipped；原 743＋新增 8）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過；worktree clean。Tasks 進度：19/32。
- 後續：3.4 結果摘要與候選清單（沿用本元件與 store 狀態），3.5 文件與回歸。

## 14. 2026-12-22 3.4 結果摘要與候選清單（完成）

- Commit：`fde552f` `feat(eeg): add pattern result summary and candidate list`（單獨 commit；未納入其他不相關檔案）。
- 範圍：
  - `src/renderer/src/components/EegPatternSearchBar.tsx`：共用搜尋列加入結果區（`eeg-pattern-results`）：
    - 摘要標題 `${label} · ${被選取序號}/${returnedCount}`（如「棘波／尖波 · 1/2」）；`truncated` 時另顯示「顯示前 {returnedCount}／共 {totalCount} 筆」。
    - 所選候選摘要：時間與峰值時間、通道與峰值通道、持續時間、候選分數「非機率，僅供同一 pattern 排序」、候選 `qualityWarnings`。
    - 結果層級品質警告（`quality.warnings` 或非 good 通道數）。
    - `上一個`／`下一個` 在回傳候選（Top-N）內循環，無候選時停用；不存取未回傳候選。
    - 候選清單（`ol aria-label="候選清單"`）預設展開並可「收合／展開候選清單」，列顯示序號、時間、peak channel、持續時間、候選分數；點選列更新 store `selectPattern(kind, candidateId)`，摘要與 `aria-pressed` 同步；切換 pattern 按鈕沿用快取並同步選取。
    - 0 筆顯示明確訊息「{label}：目前沒有符合條件的候選（0 筆）。」、停用導覽、不顯示清單／候選摘要。
    - 僅修改搜尋圖層狀態與 UI，未新增工作台根層頁籤或分析入口；不修改 `meta.annotations`／amplitude。
  - `src/renderer/src/styles.css`：結果摘要、截斷說明、導覽按鈕、候選摘要卡片、可滾動候選清單與選取列樣式。
  - `tests/renderer/eeg-pattern-search-bar.test.tsx`：新增 3 tests（該檔共 11 tests），覆蓋摘要欄位與非機率文案、清單點選與 store 選取同步、上一個／下一個循環與清單收合／展開、截斷說明與切換 kind 快取、0 筆訊息與停用導覽、結果品質警告、以及 EEG 工作台 root tabs／view switch／analysis entry 不變。
- Gate：`npm run typecheck` 通過；`npm test` **754 passed／3 skipped**（93 files passed、2 skipped；原 751＋新增 3）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：20/32。
- 後續：3.5 Phase 1B 文件、操作說明與回歸測試。

## 15. 2026-12-22 3.5 Phase 1B 文件與回歸測試（完成）

- Commit：`91f2983` `docs(eeg): document Phase 1B pattern search and add safety regression`（單獨 commit；未納入其他不相關檔案修改）。
- 範圍：
  - 新增 `docs/eeg-pattern-search.md`：記錄非診斷邊界（僅供研究／教學參考、低電位一律「低電位／平坦候選區段」、候選分數非機率）、六種 pattern 與成熟度、三處入口（Library／Picker／EEG 工作台 `EegViewer`）與操作方式（六按鈕／數量／實驗性 badge／窄版、載入／搜尋中／取消／錯誤重試／0 筆／品質警告／可見摘要與候選清單／truncated／上一個下一個／fingerprint 通知）、共用 `eeg-store` 狀態與 cache key／重用／競爭與取消／fingerprint 升級事件、錯誤狀態專屬文案、資料安全與回歸邊界、已知限制（Phase 1C 視覺導覽、Phase 2 backlog、Phase 1D 拆分）與測試入口。
  - `README.md`：新增「EEG 異常波形候選搜尋（Phase 1B）」功能摘要與操作章節，連結至 `docs/eeg-pattern-search.md`；重申不寫入原始檔案／`meta.annotations`、不改振幅刻度、不新增頁籤或分析入口。
  - `tests/renderer/eeg-pattern-search-bar.test.tsx`：新增回歸測試（該檔共 12 tests）：搜尋完成、上一個／下一個與清單點選後 `amplitudeUv` 不變、`meta.annotations` 與 store 內 `files[].annotations`／`nAnnotations`／channels／path／name 不變、`analysis` 維持 null、搜尋結果不出現在 annotations 或 file metadata、未新增 `saveAnnotations`／`writeFile` API 且搜尋流程未觸發 signal。
- Gate：`npm run typecheck` 通過；`npm test` **755 passed／3 skipped**（93 files passed、2 skipped；原 754＋新增 1）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；文件檢查（`docs/eeg-pattern-search.md` 必要章節、README 連結、低電位規定文案）通過；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：21/32；Phase 1B（3.2–3.5）完成。
- 後續：Phase 1C（4.1–4.3）箭頭軌／canvas overlay、導覽互動、搜尋圖層與 annotation 分離文件；Phase 1B/1C 維持不新增工作台根層頁籤或分析入口。

## 16. 2026-12-22 4.1 Sticky 箭頭軌與 Canvas 搜尋圖層（完成）

- Commit：`561eef6` `feat(eeg): add pattern arrow rail and canvas overlay`（僅納入本任務檔案；`styles.css` 以單一 hunk 選擇性 stage，未納入其他工作樹修改）。
- 範圍：
  - `src/renderer/src/lib/eeg-draw.ts`：新增 `computeEegPlotMetrics`、`eegTimeToX`（plot x 軸共用時間換算與 clamp）、`EegPatternOverlayCandidate`／`Input`／`Mark`／`Layout`、`computeEegPatternOverlayLayout`、常數 `EEG_PATTERN_ARROW_WIDTH`／`EEG_PATTERN_ARROW_GAP`／`EEG_PATTERN_LANE_HEIGHT`／`EEG_PATTERN_RAIL_PADDING`；`EegDrawLayout` 新增 `patternOverlay`（無 overlay 時為 null，drawEegStream 亦補 null）；`drawEegWaveforms` 支援 `patternOverlay`：候選依時間窗過濾並映射 x、duration 區塊裁切到 plot 邊界（零持續時間窄帶 `drawWidth ≥ 2`）、密集事件貪婪分層、選取候選繪製 `#ffb454` 垂直定位線，半透明區塊（選取為暖色、其他為冷色）繪於 plot 內；DPR 沿用 `setTransform`，座標維持 CSS 邏輯像素；不修改 `amplitudeUv`。
  - 新增 `src/renderer/src/components/EegPatternArrowRail.tsx`：sticky DOM 箭頭軌（`position: sticky` 樣式在 `styles.css`），與 canvas 共用 overlay layout；每候選為可鍵盤／點擊按鈕，含 `data-candidate-id`／`data-lane`／`data-x`／`data-onset`、`aria-pressed`／`aria-label`，點擊呼叫 `onSelect(candidateId)`。
  - `src/renderer/src/modules/EegViewer.tsx`：依 `selectedPattern` 的 kind 從 `patternResultForFile(meta.fileId)` 取得候選清單，掛載 `EegPatternArrowRail` 並傳 `patternOverlay` 給 `drawEegWaveforms`；點擊箭頭呼叫 `selectPattern(kind, candidateId)`；隱藏（`active=false`）時沿用既有 effect guard 不繪圖。
  - `src/renderer/src/styles.css`：新增 `.eeg-pattern-arrow-rail`（sticky top／z-index）與 `.eeg-pattern-arrow`（選取／hover 樣式）。
  - 測試：`tests/renderer/eeg-draw.test.ts` 新增 3 tests，覆蓋 duration 區塊與窗邊界裁切、選取定位線、密集分層（lane 0/1/2 與遠端事件重用 lane 0）、窗位移與 DPR 座標；`tests/renderer/eeg-pattern-overlay.test.tsx` 新增 renderer test，覆蓋 EegViewer 箭頭 rail 位置對齊 plot、lane、點擊箭頭選取與定位線移動、DPR backing store、時間窗／t0 改變後箭頭重算及 amplitude／annotations 不變。
- Gate：`npm run typecheck` 通過；`eeg-draw.test.ts` **10 passed**；`eeg-pattern-overlay.test.tsx` **1 passed**；`npm test` **760 passed／3 skipped**（94 files passed、2 skipped）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：22/32。
- 備註：工作樹另存在非本 change 的 PyTorch 檔案修改尚未納入本 commit。

## 17. 2026-12-22 4.2 導覽互動與候選聚焦（完成）

- Commit：`43fbf67` `feat(eeg): add pattern navigation and candidate focus behavior`（僅納入本任務檔案，未納入其他工作樹修改）。
- 範圍：
  - `src/renderer/src/components/EegPatternSearchBar.tsx`：按鈕第一次觸發搜尋由 store 完成後選第一筆；同一 kind 已有選取且結果群組有回傳候選時，再次點擊在 `group.candidates`（Top-N）內循環下一筆並回繞，不重新 detect；其他 kind 仍走快取重用或搜尋並選第一筆。摘要、上一個／下一個、候選清單與箭頭 rail 都以 `selectedPattern` 為同步來源。
  - `src/renderer/src/store/eeg-store.ts`：新增 `focusPatternCandidateSelection`，於搜尋首次完成／快取重用及 `selectPattern`（清單、箭頭、上下筆、按鈕循環）後執行：若 `peakChannel` 存在且目前隱藏則自動顯示；設為 `selectedChannel`（沿用既有 `selectChannel`／PSD 行為）；事件不完全落在 `[t0, t0 + windowSec]` 時以事件可見中心計算目標 `t0`（`visibleSpan = min(duration, windowSec)`）、以 `clampT0` 限制 `[0, duration - windowSec]`、保留 `windowSec` 且不改 `amplitudeUv`；已完整可見的事件不移動時間窗。
  - 隱藏工作台 panel：沿用 `EegViewer` `active` guard，隱藏時不量測、不申請 signal、不重繪 canvas；顯示後以目前 `selectedPattern`／`t0`／`windowSec` 重繪箭頭與定位線。
  - 測試：新增 `tests/renderer/eeg-pattern-navigation.test.tsx` 3 tests，覆蓋首次搜尋選第一筆、重複按鈕循環 Top-N 且只呼叫一次 detect、上一個／下一個／清單／箭頭同步、隱藏 peak channel 自動顯示與 selectedChannel／PSD 更新、窗外左右邊界平移與 clamp、已可見事件不平移、保留 `windowSec` 與 `amplitudeUv`，以及隱藏 panel 不繪圖與顯示後重繪定位線。
- Gate：`npm run typecheck` 通過；`eeg-pattern-navigation.test.tsx` **3 passed**；`npm test` **763 passed／3 skipped**（95 files passed、2 skipped；原 760＋新增 3）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：23/32。
- 備註：工作樹另存在非本 change 的 PyTorch 檔案與 `styles.css` 對應 hunk 修改尚未納入本 commit。

## 18. 2026-12-22 4.3 搜尋圖層分離、圖層切換與文件更新（完成）

- Commit：`6f093eb` `feat(eeg): add search layer visibility and separation checks`（僅選擇性納入本任務檔案與 `styles.css` 的 `.eeg-meta-actions` hunk；未納入其他工作樹修改）。
- 範圍：
  - `src/renderer/src/store/eeg-store.ts`：新增 `patternOverlayVisible: boolean`（預設 true）與 `setPatternOverlayVisible(visible)`，reset 清空；切換檔案沿用既有 `cancelPatternForFileSwitch` 清除 `selectedPattern`／`pendingKind`／active search 並保留已完成快取，不寫回 annotations。
  - `src/renderer/src/modules/EegViewer.tsx`：meta 區新增「隱藏搜尋圖層／顯示搜尋圖層」按鈕（`aria-pressed`，只於有候選 overlay 時顯示）；`visiblePatternOverlay = patternOverlayVisible ? patternOverlay : null`，關閉時不渲染 `EegPatternArrowRail`、不傳 `patternOverlay` 給 `drawEegWaveforms`，但選取／摘要／清單維持且 annotations 照常繪製；開啟時恢復箭頭、區塊與定位線；`styles.css` 新增 `.eeg-meta-actions` 及 meta line 垂直置中樣式。
  - 文件：`README.md` 更新 Phase 1B–1C 功能摘要、快速鍵／操作表新增「EEG 候選搜尋圖層」列，並重寫「EEG 異常波形候選搜尋（Phase 1B–1C）」操作說明（按鈕首次／循環、導覽同步、auto peak channel／平移、圖層切換與分離、cache／取消／錯誤、已知限制）；`docs/eeg-pattern-search.md` 更新 Phase 1B–1C 標題與操作步驟（按鈕循環、sticky 箭頭軌、canvas 區塊／定位線、圖層切換、切檔清除選取）、`patternOverlayVisible` 狀態、資料安全與已知限制／測試清單。
  - 測試：新增 `tests/renderer/eeg-pattern-layer.test.tsx` 2 tests：切換搜尋圖層顯示／隱藏（箭頭軌、duration 區塊、定位線消失與恢復；annotations 標籤／標記線持續繪製；`meta.annotations` 與 store annotations 不變；選取／amplitude 不變）；切換檔案（f1→f2）清除 `selectedPattern`／`activeSearch`／`pendingKind`、移除 overlay 與圖層切換按鈕、保留 f1 快取且不自動搜尋 f2、兩檔 annotations 不變、無搜尋結果寫入 annotations、無 `saveAnnotations`／`writeFile` API。
- Gate：`npm run typecheck` 通過；`npm test` **765 passed／3 skipped**（96 files passed、2 skipped；原 763＋新增 2）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；文件檢查（README／docs 操作步驟、圖層切換與分離文案）通過；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：24/32；Phase 1C（4.1–4.3）完成。
- 備註：工作樹另存在非本 change 的 PyTorch 修改尚未納入本 commit；Phase 1D 已拆分 backlog，Phase 2／3 任務與 6.1 人工驗收尚未完成。

## 19. 2026-12-22 5.4 敏感度設定與參數 Profile（完成）

- Commit：`c2088d1` `feat(eeg): add pattern sensitivity profiles and traceable parameters`（僅選擇性納入本任務檔案與 `styles.css` 的 settings hunk；未納入其他工作樹修改）。
- 範圍：
  - 後端新增 `backend/eeg_patterns/profiles.py`：`PROFILE_VERSION="pattern-profiles-1"`、`high_specificity`（thresholdScale 1.25；NMS point diff 0.12／time 0.45／channel 0.45）、`balanced`（1.0；0.10／0.50／0.50）、`high_sensitivity`（0.8；0.08／0.55／0.55）；`sensitivity` 0.5–1.5 預設 1.0，thresholdScale = profile scale / sensitivity、NMS 依 sensitivity 調整並 clamp；`normalize_profile`／`normalize_sensitivity` 拒絕非法設定。
  - `contracts.py`：`detector_parameters(profile, sensitivity)` 計算 spike_sharp（minAmplitudeUv／kSigma／minSlopeSigmaFactor）、focal_delta／generalized_slow（deltaRatioThreshold／peerAsymmetryMargin）、low_voltage_flat（rmsThresholdUv）、spike_wave_3hz（slowWaveMinUv）、burst_suppression（burstMinRmsUv／suppressionMaxRmsUv）有效門檻；`nms_parameters` 使用有效 NMS；`pattern_parameters(spec)` 寫入 `profile`／`sensitivity`／`profileVersion`／`thresholdScale`／完整 quality／detectors／nms，`parametersHash` 由 canonical JSON 計算；balanced/1.0 預設值與舊 Phase 1A 測試完全相容。
  - `controller.py` 驗證並帶入 spec；`worker.py` 以 `pattern_parameters(spec)` 取得有效門檻／NMS 傳給六個 detector 與 `rank_and_dedupe_groups(nms_params=...)`；`spike_sharp.py`／`detectors.py`／`quality.py`／`ranking.py` 新增 optional thresholds／nms params（保留舊呼叫預設）。Phase 1D 授權資料 baseline 尚未到位，profile 依 Phase 1A／1B 合成精度與 benchmark fixture 校準，文件中明列。
  - 共享契約：`EegPatternProfileId`、`EegPatternSearchRequest.profile?/sensitivity?`、validation 允許並驗證 profile 枚舉與 sensitivity 0.5–1.5。
  - Renderer：`eeg-store` 新增 `patternProfile`／`patternSensitivity` 與 setter（設定變更時取消 active search、清除 pending／selected，保留 `completedByKey` 各 parametersHash 快取）；`searchPatterns` 將 profile／sensitivity 送入 `detectPatterns` 並以 result parameters 比對快取，`patternResultForFile` 只回傳符合目前設定的結果；`EegPatternSearchBar` 共用「參數 profile」選單與「敏感度」滑桿（disabled while not ready），結果區加 `data-profile`／`data-sensitivity`／`data-parameters-hash`；README／`docs/eeg-pattern-search.md` 更新操作、狀態與已知限制。
  - 測試：新增 `backend/tests/test_eeg_pattern_profiles.py` 4 tests（正規化、parameters／hash 可追溯與 effective thresholds、profile 門檻改變 spike 候選數、profile/sensitivity 改變 NMS 合併結果）；`backend/tests/test_eeg_pattern_worker.py` 新增 sidecar test（balanced vs high_sensitivity vs sensitivity1.25 parametersHash 不同、cacheHit／cachedSearchId、非法 profile／sensitivity BAD_REQUEST）；新增 `tests/renderer/eeg-pattern-profiles.test.tsx`（UI 切換 profile／敏感度、request 欄位、hash 與快取失效／重建、切回舊設定重用快取、溯源 data attributes）；`tests/unit/validation.test.ts` 新增 profile／sensitivity 正反例。
- Gate：`npm run typecheck` 通過；backend pattern tests **41 passed**；`npm test` **766 passed／3 skipped**（97 files passed、2 skipped；原 765＋新增 1）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：25/32。
- 備註：工作樹另存在非本 change 的 PyTorch 修改（含 `styles.css` 對應 hunk）尚未納入本 commit。

## 20. 2026-12-22 5.5 空間分組／Montage／參考電極、偽影強化與三相波 Backlog（完成）

- Commit：`485a6df` `feat(eeg): add spatial montage context and artifact penalties`（僅納入本任務檔案；未納入其他工作樹修改）。
- 範圍：
  - 新增 `backend/eeg_patterns/spatial.py`：`SPATIAL_RULES_VERSION="spatial-1.0.0"`；解析標準 10-20/10-10 與 bipolar pair 名稱的 electrode／hemisphere／region／anteriorPosterior／group；montage inference（provided／bipolar-inferred／standard-10-20-labels／unknown）；reference 解析（raw／average／bipolar／referential／linked-reference／custom）；groups／bilateralPairs／`has_bilateral_support`；`spatial_parameters()` 記錄 `reReferenceApplied=false`、supported reference types、`triphasicWaveDetector="backlog"`；不重算 montage／不 re-reference／不改 raw。
  - `snapshot.py` context 加入 custom reference 與 montage metadata；`quality.py` 於 quality settings／每通道 spatial 記錄 montage／reference／region／hemisphere／group；artifact evidence 加入 spatial summary，眼動樣態優先 frontal/anterior 或未知名稱（枕區高振幅慢波不再列眼動證據）；新增 `ARTIFACT_SCORE_PENALTIES`（eye 0.10／muscle 0.08／electrode pop 0.12／line noise 0.06，總上限 0.30）與 `artifact_score_penalty`，僅 ranking penalty、不刪除候選、不直接改通道硬分類。
  - `spike_sharp.py`／`detectors.py`：所有 detector 候選於 base score clamp 後套用 artifact penalty（強候選亦確實降分、寫入 `features.artifactPenalty`）；features 記錄 `spatialGroups`／`montage`／`reference`；spike_wave_3hz 的 bilateral 判斷改用空間分組（支援 bipolar montage）；low_voltage_flat reference metadata 改由 spatial context 提供（raw 相容）。
  - `contracts.py`：`quality_parameters` 納入 artifact penalties，`pattern_parameters` 新增 `spatial` subtree，皆納入 canonical `parameters`／`parametersHash`。
  - 三相波：維持 backlog，未加入 `PATTERN_KINDS`、`EegPatternKind`、UI 按鈕或 worker results；`parameters.spatial.triphasicWaveDetector="backlog"`；`docs/eeg-pattern-research-validation-backlog.md` 新增 5.5 限制與三相波條件（montage／空間分組、背景特徵、授權標註資料與未來 detector change），`docs/eeg-pattern-search.md`／`README.md` 更新 montage／reference 僅 metadata／空間分組、artifact penalty、三相波 backlog 與 Phase 1D 無核准資料限制。
  - 測試：新增 `backend/tests/test_eeg_pattern_spatial.py` 5 tests（spatial／montage／reference 解析與 fallback、quality／detector features 溯源、artifact spatial 偏好與 penalty 降分不刪除候選、bipolar montage spike-wave 空間 bilateral、合成 triphasic-like 情境不輸出 `triphasic_wave` 且 backlog 文件含限制）；`eeg-pattern-search-bar.test.tsx` 增加 UI 無三相波按鈕斷言。
- Gate：`npm run typecheck` 通過；backend pattern tests **46 passed**（原 41＋新增 5）；`npm test` **766 passed／3 skipped**（97 files passed、2 skipped）；EEG integration `eeg-engine.test.ts`／`eeg-ipc.test.ts` **20 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。Tasks 進度：26/32。
- 備註：Phase 1D 授權資料仍未取得，無核准資料測試；僅合成測試並於 backlog／文件記錄限制。工作樹另存在非本 change 的 PyTorch 修改尚未納入本 commit。
