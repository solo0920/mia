# Design

## Context

見 `proposal.md` 與 delta specs。既有 `eeg-viewer` 已提供 canvas 多通道波形、channel 顯示控制、時間軸縮放平移、PSD 與 annotations；`eeg-workbench` 已定義 Library 基本預覽與工作台頁籤邊界。目前程式盤點如下（Phase 0 仍需以當時工作樹重新確認）：

- `LibraryFilePreview` 與 `EegModule` 共用 `useEegStore`；Library 預覽透過低階 `loadPath()` 載入 EEG，Picker「開啟所選資料」沿用相同 `fileId` 進入 EEG 模組，具備跨區共用快取的基礎。
- `backend/eeg_service.py` 目前是單執行緒同步 JSON Lines 迴圈，處理完一個 command 才讀下一行；偵測若直接同步執行會阻塞 `signal`／`psd`／`cancel_search`。Node 端 `EegEngine` 已有以 request `id` 對應的 pending map，可同時等待多個請求。
- sidecar `cmd_load()` 對同路徑會重用已載入的 `LoadedFile`，目前未依檔案內容變更重驗；`fileId` 為 `f1`、`f2`… 執行期遞增識別，不能作為內容識別。
- `EegMetadata` 目前只有 optional `sha256`；Library catalog 雖有 SHA-256 與大小，但 direct EEG 載入不保證有。`backend/requirements.txt` 目前明列 `mne`、`numpy`，SciPy 是 MNE 相依但未明列。
- 目前 active changes 為 `add-dicom-waveform-viewer`、`add-pytorch-model-workbench`、`add-pytorch-workbench-runtime`；`add-eeg-analysis-foundation` 與 `add-eeg-workbench-navigation` 已歸檔。`add-dicom-waveform-viewer` 會改 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 且尚未歸檔，因此 Phase 1B／1C 需等其收斂；Phase 1A 不碰 renderer UI，可先獨立進行。
- Phase 1A 2.1 experimental spike 已完成並選擇性 commit（`cc25e33`；報告 `backend/eeg_patterns/PHASE_1A_2_1_SPIKE_REPORT.md`）。Apple M1 Max 實測 thread 通過 signal p95（7.97 ms）與取消停止 p95（483.94 ms）但受 GIL／不可分割 SVD 限制；per-job process signal p95 7.86 ms、取消停止 p95 36.85 ms、spawn 約 127–222 ms。正式架構改採 per-job process（persistent 僅在基準證明有必要才升級，thread 不採用），並以 2.2 前置 Gate G1–G13 驗證 lifecycle、封裝與資源上限。
- Phase 1A 2.2 前置補測（實驗性 spike 層級，報告 `backend/eeg_patterns/PHASE_1A_2_2_PREREQ_VALIDATION.md`）已實測：恰好 256 MiB snapshot（64ch × 1,048,576 samples）建立 927.597 ms、spawn+IPC 134.565 ms、blockChannels=2、temporary buffer 估算 40 MiB、worker peak RSS 388.1 MiB、parent peak RSS 60.9 MiB；worst-case 6×50 candidates JSON payload 146,004 bytes／1.429 ms（<4 MiB）；SIGKILL sidecar 後 worker 3.9 ms 內退出；process crash 回 `PATTERN_WORKER_CRASHED` 並可恢復；cancel/restart、snapshot failure、packaged macOS App spawn smoke 皆通過，pytest 13 passed。上述為 spike 證據，formal 2.2 worker 與 G1–G13 仍須正式實作後重新驗收。
- 2026-12-22 使用者決策：接受 256 MiB snapshot 對應約 449 MiB 程序總量的說明、2.2 pre-spawn 記憶體 admission check、G14 第一個 detector 後近上限峰值量測（初始 worker peak RSS 預算 512 MiB）、G8 移到 fingerprint 任務、G12 提升為 `npm run install:mac` 完整安裝版驗證。1.3 無專責資料負責人，目前僅開發者；Phase 1D 於 Phase 1A 結束時拆分為獨立研究驗證 change／backlog。Shared contract baseline 需在 shared contract 任務前協調完成。

## Goals / Non-Goals

**Goals:**

- 建立可解釋、可測試、可重現的六種 pattern 候選搜尋與視覺定位流程，讓使用者在 Library、Picker 與 EEG 工作台快速找到並逐筆檢視候選。
- 把 fingerprint、快取失效、非同步 worker、取消與搜尋競爭保護列為架構必要條件，不當成後期優化。
- 讓 heuristic baseline 與未來 PyTorch detector／ranker 共用同一份候選契約與 UI。
- 清楚區分「功能完成（合成測試與 UI）」與「真實標註資料驗證（Phase 1D 獨立研究）」，避免第一版承擔不合理的醫療準確度要求。

**Non-Goals:**

- 不做疾病診斷、失神性癲癇分類、腦死判定、麻醉深度或預後預測。
- 第一版不做三相波、Montage／參考電極重算、EDF／Annotation 寫回、跨 pattern 分數比較、Top-N 分頁或模型推論。
- 不由本 change 修改 `add-dicom-waveform-viewer` 或其他 active changes；現在只建立規劃文件。

## Decisions

### 1. 定位、pattern 範圍與分級

- 功能名稱為 EEG Pattern Search（異常波形搜尋與視覺定位）；所有結果稱「候選」，`score` 只作同一 pattern 內排序，不是機率或統計信心。
- 第一版六種 `kind` 固定如下：
  - `priority`：`spike_sharp`（棘波／尖波）、`focal_delta`（局部 Delta 慢波）、`generalized_slow`（廣泛慢波）、`low_voltage_flat`（低電位／平坦）。
  - `experimental`：`spike_wave_3hz`（3 Hz 棘-慢波）、`burst_suppression`（爆發-抑制）。
- 三相波列 Phase 2 backlog，第一版不出現在按鈕、契約 kind 或結果；未來以獨立 detector 新增，不改 UI 與既有欄位語意。
- 疾病關聯只在 tooltip／教學說明標示「僅供研究／教學參考」；低電位相關文案一律使用「低電位／平坦候選區段」。

### 2. 三層偵測管線與分數

- 新增 `backend/eeg_patterns/` package（實際檔名實作階段決定），職責分層：
  1. **Channel Quality / Signal Feature Extraction**：每通道品質、振幅統計、斜率／陡峭度、持續時間、0.5–4 Hz／10–40 Hz 等頻帶功率、背景基準、通道間同步性、候選特徵。
  2. **Pattern Candidate Detection**：各 detector 以共用特徵與自己的參數門檻產生 event-level 候選；棘波／尖波 detector 先整合跨通道事件，再交給 NMS。
  3. **Candidate Ranking & Dedupe**：同 kind 內視窗去重、`score` 排序、Top-N 截斷與 `totalCount` 統計。
- 初始參數（例如棘波 20–70 ms、尖波 70–200 ms、3 Hz 棘-慢波重複 2.5–4 Hz、低電位門檻、burst／suppression 門檻）MUST 寫入結果 `parameters` 並納入 `parametersHash`；Phase 1A 先以合成波形定義可重現預設值，Phase 1D 才依標註資料校正。
- 分數只存在同一 pattern 的候選間比較；UI 不顯示跨 pattern 排名，也不把分數轉成百分比。

### 3. Channel Quality 與 Artifact Evidence 分離

- **Channel Quality** 是搜尋前／搜尋時的通道層級判定，結果 `quality.channels` 每筆為 `{ channel, status: 'good' | 'warning' | 'bad', reasons: string[] }`：
  - `bad`：非 EEG／stim 通道不參與、導聯脫落（零變異或極低雜訊）、飽和／削波、嚴重技術異常等；**所有 detector 一律排除**。
  - `warning`：品質可疑但仍可讀（例如高雜訊、取樣率偏低、單位／增益待確認）；非低電位 detector 可參與但候選降分並附 `qualityWarnings`；低電位／平坦不把 warning 通道當作支持證據。
  - `good`：可作為偵測與低電位支持通道。
- **Artifact Evidence** 是候選層級資訊，例如 `eye_movement_like`、`muscle_like`、`electrode_pop_like`、`line_noise_like`，可附特徵值；只作排序懲罰與人工判讀，不能直接宣稱為確定偽影，也不靜默刪除候選。例如前額慢波只記眼動樣態證據，不直接分類為眼動。
- **低電位／平坦** 採更嚴格條件：僅使用 good 通道；檢查單位、增益與 µV 校正、至少多通道或空間一致的持續低電位、持續時間、濾波與參考設定；lead-off／零變異通道不得觸發；沒有 good 通道時不產生候選並回報品質警告。結果記錄 thresholds、持續時間、參與通道與 filter／reference 參數。
- 品質檢查與 artifact 判斷都要在 Phase 1A 實作初步版本，不能全部延到 Phase 2。

### 4. 搜尋結果契約、Top-N 與 NMS

- 契約（shared types）：
  - Request：`{ searchId, fileId, kinds?, topN? }`；`searchId` 由 renderer 產生並傳入，`kinds` 預設全部六種，`topN` 預設 50。
  - Result：`{ searchId, fileId, dataFingerprint, algorithmVersion, detectorVersions, parametersHash, parameters, searchedAt, status, quality, results, timingMs }`。
  - Group：`{ kind, maturity, totalCount, returnedCount, truncated, candidates }`。
  - Candidate：`{ id, kind, maturity, onsetSec, durationSec, channels, peakChannel, peakTimeSec, peakAmplitudeUv, score, features, qualityWarnings, artifactEvidence }`。
- `totalCount` = 完成門檻過濾與去重後的全部候選數；`returnedCount = min(totalCount, topN)`；`truncated = totalCount > returnedCount`。排序固定為 `score` 降冪 → `onsetSec` 升冪 → 穩定識別（例如 kind＋peakChannel＋原始候選序），確保同輸入重現相同順序。
- 上一個／下一個只在 `candidates`（Top-N）內循環；truncated 時 UI 必須顯示「顯示前 N／共 M 筆」。Phase 2 backlog 明列提高 N、分頁或「載入更多」。
- **NMS 預設規則**（只作用於同 kind，不同 kind 絕不合併；所有參數寫入 `parameters` 與 hash）：

| Pattern 家族 | 時間合併條件 | 通道合併條件 | 合併代表值 |
|---|---|---|---|
| `spike_sharp`（point-like） | `|onset1 - onset2| <= 0.10 s` | channel overlap ratio `|C1∩C2| / min(|C1|,|C2|) >= 0.5` 或 `peakChannel` 相同 | `onset=min`、`end=max`、channels 聯集、score=max；peak 欄位取自最高分候選；證據與警告聯集 |
| `focal_delta`、`generalized_slow`、`low_voltage_flat`、`burst_suppression`、`spike_wave_3hz`（interval-like） | time overlap ratio `|I1∩I2| / min(dur1,dur2) >= 0.5` | channel overlap ratio `>= 0.5` | 同上；`duration = end - onset` |

- 0.10 s 點事件容忍度用於吸收同一棘波在不同通道／相鄰取樣窗的重複偵測；0.5 重疊比與 0.5 通道重疊比是保守的「同一事件」起點，避免把僅輕微重疊的不同事件合併。這些預設值列為 Phase 1A 合成測試預期值，Phase 2 再依資料調整。
- 合併後分數維持最高分候選的 score（不重新標準化）；`features` 取最高分候選、`artifactEvidence` 與 `qualityWarnings` 取聯集；如實作需要可新增 count 欄位，但不得改變既有欄位語意。

### 5. Fingerprint、載入快取與背景 SHA-256

- `EegFileFingerprint = { sha256: string | null, sizeBytes: number, mtimeMs: number, source: 'sha256' | 'stat-fallback' }`。
- 載入流程：
  1. 立即以 `stat` 取得 `sizeBytes`、`mtimeMs`，提供 `stat-fallback` fingerprint，不阻塞波形顯示。
  2. 背景以 streaming 方式計算檔案 SHA-256；成功後更新該檔 fingerprint 為 `sha256`、`source: 'sha256'`。若檔案在計算期間變更，丟棄結果並走 fingerprint 變更流程。
  3. 背景雜湊失敗或無法讀取時保留 stat fallback，且 `source` 明確標記，不假裝有 SHA-256。
- 搜尋快取 key：`fileId | fingerprintKey | algorithmVersion | canonical(detectorVersions) | parametersHash`，其中 `fingerprintKey = sha256 ? "sha256:"+sha256 : "stat:"+sizeBytes+":"+mtimeMs`。`parametersHash` 以 canonical JSON（key 排序）計算。
- **升級不失效且不得錯誤合併**：背景 SHA-256 完成時，必須同時比對 `{ path, fileId, loadGeneration, sizeBytes, mtimeMs }` 與 hash 開始／結束時的 stat：只有檔案仍處於同一載入世代、stat 未變、且快取 entry 仍以原 stat key 存在時，才可原子地 re-key 為 sha256 key、更新 `dataFingerprint`，不重新偵測、不清除選取狀態。若檔案在計算期間或完成前已被卸載、切檔、關閉、重新載入或 stat 改變，MUST 丟棄該 hash 結果並移除暫存項目，不得寫入或留下孤立快取；若目前 stat 與已載入 raw 不同，則走 fingerprint 變更流程（重新載入、清除結果與通知）。
- **載入快取失效**：sidecar `cmd_load()` 重用同路徑前 MUST 比對 stat fingerprint；不同時 evict 舊 `LoadedFile`、重新載入 raw，並通知 renderer `{ fileId, path, reason: 'fingerprint-changed' }`。搜尋啟動前也檢查 stat；renderer 清除該檔搜尋結果／快取與選取狀態，畫面顯示「檔案已變更，已重新載入，原搜尋結果已清除」，不靜默替換。舊 `fileId` 若已換新，結果不得對應到新檔。hash 工作以 `loadGeneration` 綁定；卸載或關閉檔案時取消／丟棄進行中的 hash 工作並清除 pending 記錄。
- **實作落點（2026-12-22 更新）**：Phase 1A 2.5 先在 backend sidecar 實作 fingerprint／搜尋快取（`backend/eeg_patterns/fingerprint.py` + `EegService`），提供 `dataFingerprint`（附於 `load` meta）、`loadGeneration`、背景 hash 執行緒與 `eeg_pattern_event` 事件（`fingerprint_upgraded`、`fingerprint_hash_failed`、`file_changed`）、`get_file_fingerprint` 後端查詢、搜尋結果快取與 re-key。Main／renderer 的 shared 型別、IPC 事件傳播與 UI 提示留待 2.6 shared contract 接入（現有 Node `EegEngine` 會忽略 sidecar 無 id 事件，不影響舊流程）。Phase 0 原先「main 計算 hash」方案改由 backend 先做，較符合後端可獨立驗證順序。

### 6. 非同步 sidecar、worker process、取消與生命週期

- **正式架構決策（Phase 1A 2.2）**：預設採 **per-job worker process**：每次搜尋啟動獨立子程序，完成、取消或失敗後終止並 reap；**thread 不採用**。Persistent worker 僅在後續基準證明 spawn 成本（spike 實測約 127–222 ms）顯著影響體驗，且通過生命週期與 crash recovery 驗證後才升級；fallback 順序為 **per-job process（預設）→ persistent（有基準證據才升級）→ thread（不採用）**。Worker controller 的內部 JSON 協定必須讓 per-job 與 persistent 共用，日後升級不改外部契約。
- **Phase 1A 2.1 spike 依據**：報告見 `backend/eeg_patterns/PHASE_1A_2_1_SPIKE_REPORT.md`（commit `cc25e33`，實驗性程式碼可丟棄）。實測 Apple M1 Max：per-job process 搜尋中 signal p95 7.86 ms、取消停止 p95 36.85 ms（thread 為 7.97 ms／483.94 ms）；process spawn 額外成本約 127–222 ms；closed-loop signal 壓力下 process 搜尋 646 ms、thread 3,661 ms；process 已驗證可作為正式架構基礎。
- **Worker 資料所有權與快照**：sidecar 主迴圈 MUST NOT 直接讀取共享 lazy `LoadedFile.raw` 準備搜尋快照；worker process 以獨立 MNE raw handle 開啟檔案、分 channel blocks 讀取並轉成 float32 µV 快照，主迴圈繼續服務 `signal`、`psd`、`ping`、`cancel_search`、`load` 等請求。快照大小超過 256 MiB 時不配置並回傳 `PATTERN_INPUT_TOO_LARGE`。
- **記憶體上限含暫存 buffer 與程序總量說明**：上限必須管理「snapshot + 讀取／轉換暫存」總量，不是只看 snapshot。規格參數：`SNAPSHOT_MAX_BYTES = 256 MiB`、`SNAPSHOT_BLOCK_CHANNELS = 2`（預設，可調但需維持 `SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB` 內；實作須明列公式與實際 block bytes）、`SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB`。**256 MiB 只是 snapshot 上限，不是程序總量**：近上限實測約 worker peak RSS 388.1 MiB + parent 60.9 MiB ≈ 449 MiB。Formal 2.2 MUST 記錄此估算並在 spawn 前檢查可用記憶體：估算需求包含 snapshot、transient budget、worker/parent 基底安全餘量與已載入 preload cache（`LoadedFile` 最多 4 筆；EDF/BDF/BrainVision/FIF 目前 `preload=False`，EEGLAB `.set` 為 `preload=True`，必須估算其記憶體或清理非使用中 preloaded entry）；不足時回傳結構化 `PATTERN_MEMORY_INSUFFICIENT`（含 estimatedRequiredBytes／availableBytes／snapshotBytes／transientBudgetBytes），不得 spawn 讓系統開始 swap。跨平台可用記憶體查詢方式與查詢不可用時的 fallback 須在 2.2 明列；Phase 1B UI 必須有專屬錯誤文案。Phase 1A 2.2 需以接近 256 MiB 的合成檔實測並**分別報告** parent RSS、worker RSS、snapshot bytes、temporary buffer bytes 與 peak RSS；超限不配置且完成／取消／錯誤釋放快照。
- **浮點精度**：僅偵測快照使用 float32 µV，不改變 renderer 波形查詢與顯示的 float64；以 float64 參考測試候選定位與排序容差。
- **Worker 程序生命週期與 crash**：per-job 模式每次搜尋啟動新 worker；完成後釋放快照並結束子程序；取消或 crash 時 terminate／kill → wait／reap，舊 worker 確認停止並回收後才允許下一個搜尋。Worker 非正常退出時目前搜尋 MUST 回傳 `PATTERN_WORKER_CRASHED` 結構化錯誤並清除 active job；下一次搜尋才重建新 worker，MUST NOT 自動重跑失敗工作以免重複候選。
- **孤兒程序防護**：worker 須以 parent-death watcher（控制 pipe EOF／父程序連線失效；不以 PID 存活檢查為主）在 sidecar 被 SIGKILL 或異常結束時自行退出；sidecar 正常關閉時 terminate／join／kill；需有 `kill -9` sidecar 測試確認無 orphan worker 殘留。
- **取消語意**：`cancel_search { searchId }` 立即回 ACK `{ searchId, accepted }`，但 ACK MUST NOT 被視為 worker 已停止或強制終止；renderer 立即停止採用該結果並可進入 `cancelling`。Per-job process 以 terminate → wait → kill → reap 真正停止 worker，停止並 reap 後 `detect_patterns` 回應 `status: 'cancelled'`，之後才啟動下一個搜尋。已取消或 response 的 `searchId`／`fileId`／fingerprint 不符者丟棄。
- **若未來升級 Persistent Worker（需基準證明）之狀態機**：`STOPPED → STARTING → IDLE → RUNNING → IDLE`；`RUNNING → CANCELLING → IDLE`（停止＋reap）；`RUNNING → FAILED → STOPPED`（清理）；只有 `IDLE` 可接受新 job，`STARTING`／`CANCELLING`／`FAILED` 不得接受；每個 job 結束須釋放 snapshot、不殘留前次狀態；保留閒置逾時回收與 parent-death watcher。此為升級前置，不要求 2.2 第一版實作。
- **JSON 通訊與 payload 上限**：worker→sidecar 僅使用 JSON（**不得使用 pickle** 傳遞結果），只回傳 Top-N 候選與總數（不得傳送 Top-N 前全部候選或 raw 快照／min-max 陣列）；`PATTERN_RESPONSE_MAX_BYTES = 4 MiB`（4,194,304 bytes），序列化後超過上限 MUST 回傳結構化 `PATTERN_RESPONSE_TOO_LARGE`，不得靜默截斷必要欄位。Phase 1A 2.2 需以最壞 6 kinds × 50 candidates 加 features 的 payload 實測大小與時間。
- **搜尋中 signal p95 量測協定**：以代表性 fixture（至少 64 channels × 125 秒；不足則明列）啟動全部六種 pattern 搜尋，同時以另一個 client 對同一 sidecar 採 closed-loop 連續送出固定 `signal` 請求（同一檔案、4 channels、t0=0–10 秒或目前窗、widthPx 800），收到回應後立即送下一筆直到搜尋完成；latency 由主程序送出請求起算至收到回應，含 IPC 排隊，取搜尋期間全部樣本（不丟棄暖機樣本），N≥50；不足時清除快取重跑同搜尋至累積至少 50 筆並分次記錄。p95 使用 nearest-rank（排序後 index `ceil(0.95*N)-1`），報告需含 N、搜尋耗時、p50／p95／max、idle baseline 與環境資訊。Process 模式搜尋中 `signal` p95 MUST ≤200 ms；不接受以 thread 取代 process 來規避此門檻。
- **封裝與打包驗證**：正式 `backend/eeg_patterns/` 必須列入 `electron-builder.yml` 的 `extraResources`（排除 `__pycache__`／`.pyc`）；新增自動化資源清單檢查（非只靠人工）。G12 必須在 2.2 完成時以 `npm run install:mac` 走完整安裝流程（簽章、quarantine 去除、實際 `/Applications` App），再驗證 packaged sidecar 能啟動 per-job process worker、完成搜尋、取消與清理；`--dir` 資源 smoke 只作開發期輔助，不取代完整安裝驗證。Phase 1A 2.1 spike 目前以 lazy import 避免打包版 sidecar 在尚未加入 extraResources 時 import 失敗。
- Node `EegEngine` 已支援多個 pending id；`detect_patterns` 需使用比一般 request 更長或可取消的 timeout（不可用 30 秒默認 timeout 誤殺長搜尋），取消流程不依賴 timeout。
- 效能基準必須記錄：機器型號／Apple Silicon、RAM、macOS、電源模式（若可）、Python／MNE／NumPy／SciPy 版本、fixture 名稱／SIZE／SHA-256、通道數／取樣率／時長、每 kind 搜尋時間、parent／worker peak RSS、snapshot／transient bytes、搜尋中 signal 樣本數／p50／p95／max、取消 ACK 與 worker 停止延遲、worker 模式與是否採用 persistent（含基準理由）。

### 7. Renderer 搜尋狀態與競爭保護

- `eeg-store` 集中管理：
  - `activeSearch`: `{ searchId, fileId, dataFingerprint, algorithmVersion, detectorVersions, parametersHash, status: 'queued' | 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed', startedAt, completedAt, error }`。同一時間只顯示一個目前搜尋狀態，但已完成結果以 key 保留供多檔案重用；sidecar 上限是單一 running detection，不是應用程式只能有一個搜尋 record。
  - `completedByKey`: 以 §5 cache key 儲存的結果，供切檔返回與 Library→EEG 工作台沿用。
  - `selectedPattern`: `{ kind, candidateId }`；`pendingKind`：搜尋進行中最後點選的 kind。
- 每次觸發：先算 key；同 key 進行中重用並更新 `pendingKind`，完成後跳至該 kind 第一筆；同 key 已完成直接使用快取。不同 key 時先 cancel 舊搜尋、遞增 local epoch 並丟棄舊結果；若新 key 是使用者切檔後主動觸發的新搜尋，**必須立刻開始新搜尋流程，不把舊搜尋排隊完成**。舊 worker 尚未停止時可將新搜尋標為 `queued`，先送 `cancel_search`，待 sidecar 空出或 busy 重試成功後送出新請求；切檔只取消／丟棄，不自動啟動其他搜尋。任何舊回應不得更新新狀態。
- Library、Picker、EEG 工作台共用同一元件與 store；Picker 僅在 active EEG 與目前檔案相符且已載入時啟用；Library 預覽不嵌入工作台頁籤。使用者取消後狀態可先顯示 `cancelling`，待 worker 確認停止才轉 `cancelled`；UI 不必等待確認即可切換到新檔／新搜尋。

### 8. UI／UX 與圖表導覽

- 共用 `EegPatternSearchBar` 放在 `.library-file-meta` 右側（`LibraryModule.tsx`、`LibraryPickerDialog.tsx`）與 EEG 工作台 `EegViewer` meta 區；檔案資訊列顯示「已載入」狀態。
- 六個按鈕皆含 waveform SVG 圖示、名稱、實驗性 badge（若有）與數量；所有畫面（含 Library 精簡列）都顯示數量，窄版用換行／compact chip，不隱藏數量。狀態：未搜尋、搜尋中（disabled／progress）、有結果、0 筆（明確訊息）、失敗（可重試）、品質警告。
- 結果摘要與候選清單：顯示 `kind · n/N`、時間、通道、持續時間、候選分數、qualityWarnings；上一個／下一個；truncated 顯示「顯示前 N／共 M 筆」；候選清單可展開（Library 預覽）或側欄（EEG 工作台），點擊選取並同步定位。
- 圖表導覽：
  - sticky DOM 箭頭軌對齊波形 plot x 軸；每個候選顯示箭頭，近距離多事件分層排列；點擊箭頭選取。
  - 候選持續時間以半透明區塊表示，短事件以窄帶或垂直線表示；目前選取顯示垂直定位線與高亮。
  - 按按鈕第一次觸發搜尋並選第一筆，後續循環下一筆（只在 Top-N 內）；上一個／下一個同步。
  - 選取候選時：若 peak channel 被隱藏自動顯示、設為 selected 並捲入視窗；若事件在目前時間窗外自動平移 `t0`；保留目前 `windowSec` 並 clamp；**不改 `amplitudeUv`**。
- 圖層分離：search overlay state 與 `meta.annotations` 分開；不寫入 EDF；Phase 2 才增加「轉為 Annotation」明確確認動作與匯出。圖層可切換顯示／隱藏，切換檔案清除選取。
- Arrow rail 與 canvas overlay 都以時間 → plot x 同一換算，DPR 與視窗縮放時重新繪製；隱藏中的 EEG 工作台 panel 不繪圖。

### 9. 驗證與效能基準

- Phase 1 必要驗收是合成訊號測試：
  - 正例：六種 pattern 各自可定位、duration／channel／peak 欄位合理；NMS 合併與不合併案例；Top-N／truncated 統計；fingerprint 背景升級與失效；async 搜尋中 signal 可回應；cancel 與 stale response；低電位壞通道排除；artifact evidence 不直接分類。
  - 負例：純噪音、眨眼樣態、肌電樣態、電極突波、線路雜訊、lead-off 零變異、飽和、無交替結構、無 good 通道。
  - 每項預期值由 `parameters` 記錄，避免測試與門檻漂移。
- Phase 1D 獨立研究驗證：公開標註資料（CHB-MIT、TUH EEG Events 等）需先完成授權／使用條款／標註定義／治理審查（Phase 0 指定負責人並追蹤）；不得只因可下載就假設可任意使用。驗證指標：event-level sensitivity、precision、每小時誤報數（FP/hour）、interval overlap（IoU 或 overlap ratio）與 duration error；記錄 subject／record 切割避免洩漏。S001R04 只用於 UI／效能／偽影觀察，不列入準確度結論。無資料時 Phase 1D 明確記錄 blocker，功能維持「候選／實驗性」，不宣稱臨床可靠度。
- **Phase 1D 資料閘門**：2026-12-22 使用者決策：1.3 無專責資料負責人，目前僅開發者，未取得公開標註資料授權。Phase 1A 結束時若仍無負責人或授權，將 Phase 1D 拆分為獨立研究驗證 change／backlog，本 change 可在 Phase 1B／1C 與合成驗收完成後歸檔，所有結果維持候選與實驗性、不宣稱真實敏感度或誤報率。此決策寫入 Phase 1A 完成紀錄。

### 9.1 Phase 1A 2.2 Worker 架構前置 Gate（2.2 = G1–G7、G9–G13；G8 隨 fingerprint、G14 隨第一個 detector）

- Phase 1A 2.2 的正式 worker controller／協定實作完成後，**必須由自動化測試、benchmark 報告與打包資源檢查證明下列 Gate 通過**；G8 併入正式 fingerprint 任務驗收，G14 併入第一個 detector 後量測。**2.2 完成條件 = G1–G7、G9–G13（不含 G8/G14）全數通過**；**正式 detector 開始條件 = G1–G13（含 G8 與 G13）全數通過**；G14 於第一個 detector 完成時執行，未通過不得繼續擴充其餘 detector。任何一項未通過不得標記完成或悄悄略過。

- **G1 Worker 模式**：正式採 per-job process（每次搜尋獨立子程序、完成後結束）；persistent worker 僅在後續基準證明 spawn 成本影響體驗且通過生命週期狀態機驗證後才可升級；worker controller 的 JSON 協定需兩者通用；thread 不採用。
- **G2 Worker crash recovery**：worker 被外部終止時目前搜尋回傳結構化 `PATTERN_WORKER_CRASHED` 並清除 active job，下一次搜尋才建立新 worker，不自動重跑。
- **G3 Cancel／restart**：`cancel_search` ACK 只表示取消請求已接受；舊 worker 經 terminate／kill → join／wait → reap 確認停止後才允許下一個搜尋；取消後可再次搜尋且不重疊執行。
- **G4 Main responsiveness**：per-job process 搜尋進行中 `signal` p95 ≤200 ms（closed-loop 固定請求、N≥50、nearest-rank p95，報告需含樣本數與環境）。
- **G5 Snapshot lifecycle**：完成、取消、錯誤、超限都必須釋放 snapshot 與暫存資源；persistent 若啟用，連續 job 間不得殘留前次快照或資料。
- **G6 Memory limit 與 near-256 MiB**：float32 snapshot 上限 256 MiB；`SNAPSHOT_BLOCK_CHANNELS = 2`、`SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB`；超限不配置並回 `PATTERN_INPUT_TOO_LARGE`；spawn 前執行可用記憶體 admission check，不足回 `PATTERN_MEMORY_INSUFFICIENT`；以接近 256 MiB 的合成檔實測並分別報告 parent RSS、worker RSS、snapshot、temporary buffer、peak RSS 與 loaded cache 記憶體。
- **G7 Protocol 與 JSON 序列化**：searchId、status（含 `cancelling`）、錯誤、取消、結果契約明確；worker→sidecar 只用 JSON，不用 pickle；只回傳 Top-N 50 與 `totalCount` 等必要 metadata，不傳 Top-N 前全部候選或 raw 陣列；`PATTERN_RESPONSE_MAX_BYTES = 4 MiB`，超限回 `PATTERN_RESPONSE_TOO_LARGE` 且不靜默截斷；以最壞 6×50 candidate payload 實測。
- **G8 檔案搜尋期間外部修改（與正式 fingerprint 任務一起驗收，排除於 2.2 完成條件；detector 開始前仍必須通過）**：main/sidecar 偵測 fingerprint／stat 變更、取消或標記搜尋失效，不把舊世代結果套入新內容；UI 顯示檔案已變更提示；需有搜尋進行中檔案被修改的測試。
- **G9 Snapshot 建立失敗**：worker 回結構化錯誤 `SNAPSHOT_FAILED`、清理 active job 與資源，sidecar 仍可服務下一次搜尋。
- **G10 Sidecar 關閉／SIGKILL 孤兒清理**：worker 以控制 pipe EOF／父程序連線失效 watcher 自行退出；`kill -9` sidecar 後在限定時間（≤1 秒目標，正式測試重複 N≥5 並用寬鬆上限避免 flaky）確認 worker 消失；正常關閉 terminate／reap。
- **G11 既有 EEG integration regression**：既有 `tests/integration/eeg-engine.test.ts`、`eeg-ipc.test.ts` 等 sidecar/EegEngine 測試通過。
- **G12 Packaged macOS spawn（完整安裝版）**：`electron-builder.yml` 的 `extraResources` 包含正式 `backend/eeg_patterns`（排除 `__pycache__`／`.pyc`）；自動化資源清單檢查通過；2.2 完成時以 **`npm run install:mac`** 走完整安裝流程後驗證 packaged sidecar 啟動 per-job process worker、搜尋、取消、清理與無 orphan（`--dir` 僅輔助）。
- **G13 Spike 退場**：Phase 1A 2.2 完成時刪除 `backend/eeg_patterns/spike.py`、`spike_benchmark.py`、`spike_validate.py`、spike commands／hook 與對應 spike tests（或移入明確封存位置），僅保留 `PHASE_1A_2_1_SPIKE_REPORT.md` 與 `PHASE_1A_2_2_PREREQ_VALIDATION.md`；確認正式 worker 與測試不依賴 spike 程式碼。
- **G14 偵測期間峰值記憶體（第一個 detector 後執行）**：第一個 priority detector 完成後，以接近 256 MiB 的合成檔重跑完整 snapshot＋detector 量測，分別報告 parent RSS、worker RSS、snapshot、detector intermediate buffers 與 peak RSS；初始 worker peak RSS 預算為 **512 MiB**（parent 另計）。超過時必須改為分通道／時間窗串流處理降低中間副本，或調降 snapshot 上限（需使用者確認）；G14 通過前不得繼續擴充其餘 detector。

### 10. 階段邊界與 OpenSpec 協調

- 單一 change `add-eeg-pattern-search`；Phase 0 先盤點與資料治理，Phase 1A 只做 backend／shared contract／main／test，不修改 `EegViewer.tsx`／`eeg-store.ts` UI 狀態，可在 Phase 0 後獨立進行；Phase 1B／1C 等 `add-dicom-waveform-viewer` 歸檔或穩定後再開始。
- 若 Phase 1A 需要 `scipy.signal`，於 `backend/requirements.txt` 明列 `scipy`；不新增其他第三方套件。
- 本規劃不修改任何 active changes，也不建立分支、commit、apply、reset、stash 或 clean。

## Risks / Trade-offs

- **[Thread 的 GIL 競爭與不可中斷運算]** → Phase 1A 2.1 spike 已否決 thread 作正式架構：closed-loop signal 壓力下搜尋耗時 3.66 秒（process 646 ms）、取消停止 p95 483.94 ms 受不可分割運算限制。正式架構採 per-job process；thread 不採用。
- **[Per-job process spawn 成本]** → spike 實測每次 spawn 約 127–222 ms，整體可接受；不預先實作 persistent worker。若後續基準證明成本影響體驗，才升級 persistent，且必須通過 lifecycle／crash／狀態機驗證；worker controller JSON 協定需兩者通用。
- **[Worker crash／孤兒程序]** → worker 異常退出回 `PATTERN_WORKER_CRASHED`，不自動重跑，下一次搜尋重建；控制 pipe EOF watcher + terminate／reap；`kill -9` sidecar 測試確認無 orphan。
- **[大檔案快照與暫存 buffer 記憶體／多檔快取]** → float32 snapshot 上限 256 MiB；另以 `SNAPSHOT_BLOCK_CHANNELS = 2`、`SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB` 管控讀取／轉換暫存；超限不配置並回 `PATTERN_INPUT_TOO_LARGE`；完成／取消／錯誤 finally 釋放，process 終止回收；near-256 MiB 測試報告 parent RSS、worker RSS、snapshot、temporary buffer、peak RSS。256 MiB snapshot 近上限實測約 worker 388.1 MiB + parent 60.9 MiB ≈ 449 MiB；正式 2.2 spawn 前須做可用記憶體 admission check 並計入 loaded cache（最多 4 筆，EEGLAB preload=True），不足回 `PATTERN_MEMORY_INSUFFICIENT`，Phase 1B 顯示專屬文案。Phase 2 再實作長檔重疊分段／串流。
- **[Detector 中間陣列超出記憶體預算]** → 第一個 detector 完成後執行 G14 近上限實測；worker peak RSS 預算 512 MiB（parent 另計），超過須分通道／時間窗串流或調降 snapshot 上限（需使用者確認）；G14 通過前不得擴充其餘 detector。
- **[JSON payload 過大]** → worker→sidecar 僅 JSON、只回傳 Top-N 50 + totalCount，不傳全部候選或 raw 陣列；`PATTERN_RESPONSE_MAX_BYTES = 4 MiB`，超限回 `PATTERN_RESPONSE_TOO_LARGE`，不靜默截斷必要欄位；以最壞 6×50 payload 實測。
- **[SHA-256 背景計算成本與升級 race]** → 先 stat 顯示、背景 hash；以 loadGeneration 與 start/end stat 守衛，只有在同一載入世代且 stat 未變才 re-key，否則丟棄 hash 並依情況重新載入；卸載／關閉時取消或丟棄 pending hash，不留孤立快取。
- **[載入快取沿用舊內容]** → `cmd_load` 重用前驗 fingerprint；搜尋前再驗一次；外部變更顯示明確提示並清舊結果。
- **[偽影造成大量誤報]** → 品質與 artifact evidence 分離、同 kind 排序、Top-N 與保守預設；Phase 1D 以 FP/hour 評估，不用單一準確率掩蓋誤報。
- **[無 montage／標註資料導致 experimental 準確度未知]** → 3 Hz 棘-慢波與爆發-抑制固定標實驗性；無 montage 只做名稱分組近似；三相波與 montage 留 Phase 2；Phase 1D 無資料時不宣稱敏感度。
- **[多載面狀態不同步]** → 單一 `eeg-store`、fingerprint key、searchId／epoch 核對、單 active search、切檔 cancel／drop、Library→EEG 快取沿用；Picker 等待載入停用。
- **[UI 空間不足]** → 保留六按鈕與數量，Library 用 responsive 精簡 chip與 tooltip，不刪除實驗性數量。
- **[與 `add-dicom-waveform-viewer` 檔案重疊]** → Phase 1A 避開 renderer UI 檔案；Phase 1B／1C 等待其收斂後再開工。

## Migration Plan

1. Phase 0 完成盤點、決策紀錄與資料授權／負責人確認；不修改其他 active changes。
2. Phase 1A 先完成 per-job process worker controller／JSON 協定與 G1–G13 架構 Gate 驗證（2.2）；通過後才擴充 shared contract、fingerprint、detector、合成測試與效能基準。Spike 程式碼於 2.2 完成時退場，僅保留報告。
3. `add-dicom-waveform-viewer` 收斂後，Phase 1B 接上 renderer API／store／共用搜尋 UI 與候選清單，Phase 1C 接上箭頭與導覽。
4. Phase 1D 在授權資料核准後執行 baseline 報告與門檻修正；未完成前維持候選／實驗性定位。目前無資料負責人（僅開發者），依 Phase 1D 資料閘門於 Phase 1A 結束時拆分為獨立 change，本 change 仍可於 1B／1C 與合成驗收後歸檔。Phase 2／3 依 backlog 執行，不重寫既有契約與 UI。
5. Rollback：所有新增能力在獨立模組與 search overlay state，不改原始 EDF／annotations；若停用可由 UI 隱藏搜尋圖層與停用 feature flag／回復對應 phase 的程式變更，既有波形與 annotation 功能不受影響。

## Open Questions

- 公開標註資料（CHB-MIT、TUH EEG Events 等）目前無專責負責人（僅開發者）且未取得授權；依 2026-12-22 決策，Phase 1D 於 Phase 1A 結束時拆分為獨立研究驗證 change／backlog，不阻塞 1A–1C。此問題不影響 Phase 1A 的 worker／detector 合成驗證流程。
