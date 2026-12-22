# Design

## Context

見 `proposal.md` 與 delta specs。既有 `eeg-viewer` 已提供 canvas 多通道波形、channel 顯示控制、時間軸縮放平移、PSD 與 annotations；`eeg-workbench` 已定義 Library 基本預覽與工作台頁籤邊界。目前程式盤點如下（Phase 0 仍需以當時工作樹重新確認）：

- `LibraryFilePreview` 與 `EegModule` 共用 `useEegStore`；Library 預覽透過低階 `loadPath()` 載入 EEG，Picker「開啟所選資料」沿用相同 `fileId` 進入 EEG 模組，具備跨區共用快取的基礎。
- `backend/eeg_service.py` 目前是單執行緒同步 JSON Lines 迴圈，處理完一個 command 才讀下一行；偵測若直接同步執行會阻塞 `signal`／`psd`／`cancel_search`。Node 端 `EegEngine` 已有以 request `id` 對應的 pending map，可同時等待多個請求。
- sidecar `cmd_load()` 對同路徑會重用已載入的 `LoadedFile`，目前未依檔案內容變更重驗；`fileId` 為 `f1`、`f2`… 執行期遞增識別，不能作為內容識別。
- `EegMetadata` 目前只有 optional `sha256`；Library catalog 雖有 SHA-256 與大小，但 direct EEG 載入不保證有。`backend/requirements.txt` 目前明列 `mne`、`numpy`，SciPy 是 MNE 相依但未明列。
- 目前 active changes 為 `add-dicom-waveform-viewer`、`add-pytorch-model-workbench`、`add-pytorch-workbench-runtime`；`add-eeg-analysis-foundation` 與 `add-eeg-workbench-navigation` 已歸檔。`add-dicom-waveform-viewer` 會改 `EegViewer.tsx`、`eeg-store.ts`、`styles.css` 且尚未歸檔，因此 Phase 1B／1C 需等其收斂；Phase 1A 不碰 renderer UI，可先獨立進行。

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
- 主程序或 sidecar 實作背景雜湊皆可，Phase 0 依現有 `src/main/eeg/service.ts` 與 sidecar 邊界定案；注意現有 `EegMetadata.sha256` optional，需擴充共用型別並確保 IPC 序列化。

### 6. 非同步 sidecar、取消與 worker 退路

- sidecar 現為同步 loop；Phase 1A 必須改成可非同步處理偵測：
  - 主迴圈收到 `detect_patterns` 後，先檢查 float32 快照所需位元組數是否超過 256 MiB；未超過才從已載入 raw 轉換為 `float32 µV` 快照並建立以 `searchId` 為 key 的工作交給背景 worker，主迴圈繼續處理 `signal`、`psd`、`ping`、`cancel_search`、`load` 等請求。超過上限不配置快照，回傳 `PATTERN_INPUT_TOO_LARGE`（附所需／允許位元組與可搜尋長度估算）。Phase 2 再處理長檔重疊分段或串流。
  - **float32 精度**：僅偵測快照使用 float32 µV，不改變 renderer 波形查詢與顯示所用的 float64 計算；Phase 1A 合成／fixture 測試需以 float64 參考結果比對候選時間、數量、通道與分數容差，確認 float32 在 µV 級訊號與 ≥1000 µV 範圍仍保有足夠精度。
  - **資源生命週期**：worker 完成、取消、例外或超限時 MUST 在 `finally` 釋放快照與暫時陣列、清除 active job 記錄；process 模式下取消或逾時需 terminate／kill 並 wait／reap，不遺留孤兒子程序；測試需確認取消或超限後可立即再執行下一次搜尋且峰值記憶體回落。
  - **單一 active search 的範圍**：限制僅為「同一個 EEG sidecar 同時最多一個 running detection」，不是全應用程式只能有一份搜尋狀態或快取。renderer 可保留多檔案的已完成結果；若 worker 仍忙於結束中的舊搜尋，新的 `detect_patterns` 可先進入 `queued`，sidecar 回傳 `PATTERN_SEARCH_BUSY` 時由 main 以短退避重試，舊搜尋不得排隊完成後再覆蓋新檔。未來多 sidecar 情境不在本限制內。
- **取消語意**：`cancel_search { searchId }` 立即設合作式 cancellation flag 並回 ACK `{ searchId, accepted }`，但 ACK MUST NOT 被視為 worker 已停止或強制終止。renderer 收到取消意圖後立即停止採用該搜尋結果並可進入 `cancelling` 狀態；worker 必須在有限檢查點（至少每個通道與長時間窗迴圈邊界）檢查 flag，實際停止後 `detect_patterns` 回應 `status: 'cancelled'`。thread 模式只保證合作式取消，不宣稱能中斷單一不可分割的 NumPy 運算；若取消停止延遲 p95 超過 1000 ms（預設可調）或需要強制停止，必須採 worker process 並終止回收。已取消或 response 的 `searchId`／`fileId`／fingerprint 不符者丟棄。
- **搜尋中 signal p95 量測協定**：以代表性 fixture（至少 64 channels × 125 秒；不足則明列）啟動全部六種 pattern 搜尋，同時以另一個 client 對同一 sidecar 採 closed-loop 連續送出固定 `signal` 請求（同一檔案、4 channels、t0=0–10 秒或目前窗、widthPx 800），收到回應後立即送下一筆直到搜尋完成；latency 由主程序送出請求起算至收到回應，含 IPC 排隊，取搜尋期間全部樣本（不丟棄暖機樣本），樣本數至少 50 筆；不足時清除快取重跑同搜尋至累積至少 50 筆並分次記錄。p95 使用 nearest-rank（排序後 index `ceil(0.95*N)-1`），報告需含 N、搜尋耗時、p50／p95／max、idle baseline 與環境資訊。若搜尋中 `signal` p95 超過 200 ms（門檻可調但報告須明列），Phase 1A MUST 改用獨立 worker process 並以相同協定重測通過。
- Node `EegEngine` 已支援多個 pending id；`detect_patterns` 需使用比一般 request 更長或可取消的 timeout（不可用 30 秒默認 timeout 誤殺長搜尋），取消流程不依賴 timeout。
- 效能基準必須記錄：機器型號／Apple Silicon 型號、RAM、macOS 版本、電源模式（若可）、Python／MNE／NumPy／SciPy 版本、fixture 名稱／SIZE／SHA-256、通道數／取樣率／時長、每 kind 搜尋時間、峰值記憶體、搜尋中 signal 的樣本數／p50／p95／max、取消 ACK 與 worker 實際停止延遲、以及 thread／process 最終選擇。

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
- **Phase 1D 資料閘門**：Phase 1A 結束時檢視標註資料授權／取得狀態並做明確決策：若已核准且可排程，保留 Phase 1D 於本 change；若尚未取得或無法在可預期時間核准，將 Phase 1D 拆分為獨立研究驗證 change／backlog，本 change 可在 Phase 1B／1C 與合成驗收完成後歸檔，所有結果維持候選與實驗性、不宣稱真實敏感度或誤報率。此決策點寫入 Phase 1A 完成紀錄並由使用者確認，避免 change 因等待資料無法歸檔。

### 10. 階段邊界與 OpenSpec 協調

- 單一 change `add-eeg-pattern-search`；Phase 0 先盤點與資料治理，Phase 1A 只做 backend／shared contract／main／test，不修改 `EegViewer.tsx`／`eeg-store.ts` UI 狀態，可在 Phase 0 後獨立進行；Phase 1B／1C 等 `add-dicom-waveform-viewer` 歸檔或穩定後再開始。
- 若 Phase 1A 需要 `scipy.signal`，於 `backend/requirements.txt` 明列 `scipy`；不新增其他第三方套件。
- 本規劃不修改任何 active changes，也不建立分支、commit、apply、reset、stash 或 clean。

## Risks / Trade-offs

- **[背景 thread 的 GIL 競爭導致 waveform 卡頓]** → Phase 1A 以明確量測協定（closed-loop signal、N≥50、nearest-rank p95）驗收；搜尋中 signal p95 >200 ms 或取消停止 p95 >1000 ms 時改用 worker process，不接受以 UI 進度條掩蓋卡頓或把合作式取消當強制終止。
- **[大檔案快照記憶體與精度]** → float32 µV 快照上限 256 MiB，超限不配置並回 `PATTERN_INPUT_TOO_LARGE`；完成／取消／錯誤時 finally 釋放快照，process 模式終止回收；float32 精度以 float64 參考測試驗證。Phase 2 再實作長檔重疊分段／串流。
- **[SHA-256 背景計算成本與升級 race]** → 先 stat 顯示、背景 hash；以 loadGeneration 與 start/end stat 守衛，只有在同一載入世代且 stat 未變才 re-key，否則丟棄 hash 並依情況重新載入；卸載／關閉時取消或丟棄 pending hash，不留孤立快取。
- **[載入快取沿用舊內容]** → `cmd_load` 重用前驗 fingerprint；搜尋前再驗一次；外部變更顯示明確提示並清舊結果。
- **[偽影造成大量誤報]** → 品質與 artifact evidence 分離、同 kind 排序、Top-N 與保守預設；Phase 1D 以 FP/hour 評估，不用單一準確率掩蓋誤報。
- **[無 montage／標註資料導致 experimental 準確度未知]** → 3 Hz 棘-慢波與爆發-抑制固定標實驗性；無 montage 只做名稱分組近似；三相波與 montage 留 Phase 2；Phase 1D 無資料時不宣稱敏感度。
- **[多載面狀態不同步]** → 單一 `eeg-store`、fingerprint key、searchId／epoch 核對、單 active search、切檔 cancel／drop、Library→EEG 快取沿用；Picker 等待載入停用。
- **[UI 空間不足]** → 保留六按鈕與數量，Library 用 responsive 精簡 chip與 tooltip，不刪除實驗性數量。
- **[與 `add-dicom-waveform-viewer` 檔案重疊]** → Phase 1A 避開 renderer UI 檔案；Phase 1B／1C 等待其收斂後再開工。

## Migration Plan

1. Phase 0 完成盤點、決策紀錄與資料授權／負責人確認；不修改其他 active changes。
2. Phase 1A 在 backend 與 shared contract 建立偵測、fingerprint、async worker、cancel、合成測試與效能基準；通過後才進入 renderer。
3. `add-dicom-waveform-viewer` 收斂後，Phase 1B 接上 renderer API／store／共用搜尋 UI 與候選清單，Phase 1C 接上箭頭與導覽。
4. Phase 1D 在授權資料核准後執行 baseline 報告與門檻修正；未完成前維持候選／實驗性定位。若 Phase 1A 完成時資料尚未核准，依 Phase 1D 資料閘門拆分為獨立 change，本 change 仍可於 1B／1C 與合成驗收後歸檔。Phase 2／3 依 backlog 執行，不重寫既有契約與 UI。
5. Rollback：所有新增能力在獨立模組與 search overlay state，不改原始 EDF／annotations；若停用可由 UI 隱藏搜尋圖層與停用 feature flag／回復對應 phase 的程式變更，既有波形與 annotation 功能不受影響。

## Open Questions

- 公開標註資料（CHB-MIT、TUH EEG Events 等）的可用來源、授權條件與實際申請負責人，需在 Phase 0 確認；不確定前不納入實作或驗證資料。此問題不影響 Phase 1A／1B／1C 的規格與開發順序。
