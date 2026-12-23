# eeg-pattern-search Specification

## Purpose

定義 MIA EEG 異常波形搜尋與視覺定位能力：以可解釋特徵找出候選事件、呈現數量與品質資訊、在波形圖上快速定位，並支援跨 Library 與 EEG 工作台的一致操作；本能力不提供自動診斷。

## Requirements

### Requirement: 定位與非診斷邊界

系統 SHALL 將搜尋定位為研究與教學用的候選搜尋，MUST NOT 輸出疾病診斷、腦死判定或臨床警示。疾病關聯只能出現在標示「僅供研究／教學參考」的說明；低電位／平坦一律稱為「低電位／平坦候選區段」，不得使用「腦死」或「腦波平坦」等診斷文字。所有候選 MUST 經人工判讀確認，系統 MUST NOT 自動修改原始檔案或 annotations。

#### Scenario: 顯示候選與非診斷說明
- **WHEN** 使用者查看搜尋結果或 pattern 說明
- **THEN** 畫面使用「候選」「候選分數」等用語，並標示僅供研究／教學參考，不出現疾病診斷結論

#### Scenario: 低電位／平坦使用中性文案
- **WHEN** 使用者搜尋低電位／平坦 pattern
- **THEN** 按鈕與結果皆使用「低電位／平坦候選區段」，不顯示腦死或腦波平坦等字樣

### Requirement: 六種搜尋項目與成熟度

第一版 SHALL 提供六種 pattern：棘波／尖波、局部 Delta 慢波、廣泛慢波、低電位／平坦為優先；3 Hz 棘-慢波、爆發-抑制為實驗性。每種結果 MUST 標示 `kind` 與 `maturity`，實驗性候選 MUST 顯示「實驗性」標記。三相波 MUST NOT 出現在第一版按鈕或搜尋結果。

#### Scenario: 六個按鈕與分級
- **WHEN** 使用者開啟任何支援搜尋的 EEG 介面
- **THEN** 顯示六個 pattern 按鈕，其中四個標為優先、兩個標為實驗性

#### Scenario: 實驗性標示
- **WHEN** 搜尋結果包含 3 Hz 棘-慢波或爆發-抑制候選
- **THEN** 按鈕與候選結果皆顯示明顯的「實驗性」標記

#### Scenario: 三相波不列入第一版
- **WHEN** 使用者檢視第一版搜尋按鈕與結果
- **THEN** 不出現三相波按鈕、kind 或候選

### Requirement: 搜尋結果契約與可追溯性

每次搜尋結果 MUST 包含 `searchId`、`fileId`、`dataFingerprint`、`algorithmVersion`、`detectorVersions`、`parametersHash`、`parameters`、`searchedAt`、`status`、`quality` 與 `results`。每個 group MUST 包含 `kind`、`maturity`、`totalCount`、`returnedCount`、`truncated`、`candidates`；候選 MUST 包含 `id`、`onsetSec`、`durationSec`、`channels`、`peakChannel`、`peakTimeSec`、`peakAmplitudeUv`、`score`、`features`、`qualityWarnings`、`artifactEvidence`。`score` 僅供同一 pattern 排序，MUST NOT 表示機率或跨 pattern 比較。

#### Scenario: 完整結果與溯源欄位
- **WHEN** 搜尋完成並回傳結果
- **THEN** 結果包含 searchId、檔案 fingerprint、演算法與各 detector 版本、parameters hash、參數、搜尋時間、品質摘要與六個 pattern group

#### Scenario: 候選欄位與分數語意
- **WHEN** 使用者查看某個候選事件
- **THEN** 顯示時間、持續時間、通道、候選分數、特徵、品質警告與 artifact evidence，且分數標示為候選分數而非機率

#### Scenario: 不同 pattern 分數不互相比較
- **WHEN** 使用者同時看到棘波／尖波與局部 Delta 候選
- **THEN** 介面不在兩個 pattern 之間以 score 排序或宣稱其中一個更重要

### Requirement: Top-N 與候選總數

每種 pattern 預設回傳排序前 50 筆候選；`totalCount` MUST 為通過門檻並完成去重後的全部候選數，`returnedCount` 為實際回傳數，`truncated` 表示 `totalCount` 大於 `returnedCount`。候選 MUST 先依 `score` 降冪排序，平手依 `onsetSec` 升冪再依穩定識別排序。上一個／下一個循環 MUST 僅限於回傳候選；`truncated` 時 UI MUST 顯示「顯示前 N／共 M 筆」。

#### Scenario: 超過 Top-N 上限
- **WHEN** 某 pattern 去重後有 143 筆候選且 Top-N 為 50
- **THEN** totalCount 為 143、returnedCount 為 50、truncated 為 true，按鈕顯示 143，結果列顯示「顯示前 50／共 143 筆」

#### Scenario: 排序穩定
- **WHEN** 兩個候選 score 與 onsetSec 相同
- **THEN** 以穩定識別決定順序，重複執行搜尋得到相同排序

#### Scenario: 循環僅限回傳候選
- **WHEN** truncated 結果中使用者連續按「下一個」
- **THEN** 僅在回傳的 Top-N 候選內循環，不嘗試跳到未回傳候選

### Requirement: 去重（NMS）規則

同一 pattern 的候選 MUST 經過去重，不同 pattern MUST NOT 合併。棘波／尖波候選若起始時間差距不超過 0.10 秒且通道重疊比不低於 0.5 或 peakChannel 相同，視為同一事件；其餘 pattern 若時間重疊比（交集÷較短持續時間）不低於 0.5 且通道重疊比不低於 0.5，視為同一事件。合併後 MUST 取 channels 聯集、最早 onset、最晚結束時間、最高 score 與其 peak 資訊，並保留所有證據與警告。

#### Scenario: 重疊候選合併
- **WHEN** 同 pattern 兩個候選時間重疊比 0.7 且通道重疊比 0.8
- **THEN** 合併為單一候選，channels 取聯集、onset 取較早者、結束時間取較晚者、score 取較高者，totalCount 減少 1

#### Scenario: 不同 pattern 不合併
- **WHEN** 棘波／尖波與局部 Delta 候選在相同時間與通道出現
- **THEN** 兩者維持各自 group 與候選，不合併

#### Scenario: 通道不重疊不合併
- **WHEN** 同 pattern 兩個候選時間重疊但通道重疊比低於 0.5
- **THEN** 保留為兩個獨立候選

### Requirement: Channel Quality 與 Artifact Evidence 分離

搜尋前 MUST 分別產出 Channel Quality 與候選層級 Artifact Evidence。Channel Quality 將通道標為 good、warning 或 bad 並記錄原因；bad 通道 MUST 從所有 detector 排除，warning 通道參與非低電位 detector 時 MUST 降分並附警示。Artifact Evidence MUST 只列為排序懲罰與人工判讀資訊，例如眼動樣態、肌電樣態、電極突波樣態、線路雜訊樣態，MUST NOT 直接宣稱為確定偽影分類。

#### Scenario: 壞通道排除
- **WHEN** 某通道被判定為導聯脫落或飽和
- **THEN** 該通道標為 bad 並排除於所有 detector，不出現在候選的參與通道中

#### Scenario: 前額慢波只記錄證據
- **WHEN** 前額通道出現大振幅慢波並符合眼動樣態
- **THEN** 候選仍會產出但 score 降低並附上眼動樣態的 artifactEvidence，不直接宣稱確定為眼動偽影

#### Scenario: 品質摘要與候選警告
- **WHEN** 搜尋結果包含 warning 或 bad 通道
- **THEN** 結果 quality 區塊列出通道狀態與原因，受影響候選帶有 qualityWarnings

### Requirement: Fingerprint 與載入／搜尋快取失效

檔案 MUST 具備 `dataFingerprint`，包含 `sha256`（可為 null）、`sizeBytes`、`mtimeMs`、`source`。載入時 MUST 先提供不阻塞的 stat fingerprint，背景計算 SHA-256 後升級 fingerprint，且 MUST NOT 因此使相同內容的已完成搜尋快取失效或重新偵測。搜尋快取鍵 MUST 包含 `fileId`、fingerprint 識別、`algorithmVersion`、`detectorVersions`、`parametersHash`。fingerprint 變更時 MUST 重新載入、清除該檔搜尋結果與快取，並顯示「檔案已變更，已重新載入，原搜尋結果已清除」。

#### Scenario: 背景升級 SHA-256
- **WHEN** 使用者開啟大檔案後 background hash 完成
- **THEN** 檔案 fingerprint 由 stat fallback 升級為 sha256，相同內容的搜尋快取仍可沿用且不重新偵測

#### Scenario: 無法取得 SHA-256 時使用 stat fallback
- **WHEN** 背景雜湊失敗或不可用
- **THEN** fingerprint 保留 sizeBytes 與 mtimeMs，且 source 明確標示為 stat fallback

#### Scenario: 檔案內容於外部變更
- **WHEN** 已載入檔案在磁碟上的 fingerprint 與目前快取不同
- **THEN** 系統重新載入該檔、清除原搜尋結果與快取，並顯示「檔案已變更，已重新載入，原搜尋結果已清除」

#### Scenario: 搜尋期間檔案被外部修改（G8）
- **WHEN** 搜尋進行中檔案 fingerprint 或 stat 改變
- **THEN** 系統取消或標記該搜尋失效，不把舊世代結果當成目前檔案有效結果；此驗收與正式 fingerprint 任務一起完成，detector 開始前必須通過

### Requirement: Fingerprint 升級安全與卸載清理

背景 SHA-256 升級 MUST 綁定載入世代並比對 hash 開始與結束時的 stat；僅在檔案仍載入、fileId 與 stat 未變且原 stat key 快取存在時才可 re-key。卸載、關閉、切檔、重新載入或 stat 變更時 MUST 丟棄 hash 結果與暫存記錄，不得留下孤立快取或合併不同內容。

#### Scenario: 升級途中檔案已卸載或關閉
- **WHEN** 背景 SHA-256 尚未完成時檔案被卸載、關閉或切換
- **THEN** hash 結果被丟棄且 pending 記錄被清除，不建立任何孤立快取項目

#### Scenario: 升級期間 stat 改變
- **WHEN** hash 計算期間檔案 size 或 mtime 改變
- **THEN** 不從 stat key re-key 至 sha256 key，改走 fingerprint 變更流程，重新載入並清除舊結果

#### Scenario: 同內容安全 re-key
- **WHEN** hash 完成時 loadGeneration、fileId、size、mtime 與 stat key 均未變
- **THEN** 既有快取原子地 re-key 為 sha256，不重新偵測，且新舊 key 不會同時對應不同內容

### Requirement: 非同步 sidecar 與 Worker 模式

偵測 MUST 在 sidecar 的背景 worker process 執行，主迴圈 MUST 持續服務 `signal`、`psd`、`ping` 與 `cancel_search`。正式預設為 per-job process（每次搜尋獨立子程序，完成後結束）；thread 不採用，persistent worker 僅在基準證明 spawn 成本有必要且通過生命週期驗證後才可升級。`searchId` 由請求帶入；已取消或 `searchId`、`fileId`、fingerprint 不符的回應 MUST 被忽略。

#### Scenario: 搜尋中仍可讀取波形
- **WHEN** 搜尋進行中使用者平移或縮放波形
- **THEN** sidecar 在主迴圈處理 signal 請求並回傳資料，不等待偵測完成

#### Scenario: 預設 per-job process
- **WHEN** 啟動一次 pattern 搜尋
- **THEN** sidecar 為該搜尋啟動獨立 worker process，完成或失敗後子程序結束並被回收，不重複使用狀態

#### Scenario: 取消進行中搜尋
- **WHEN** 使用者按下取消或切換檔案
- **THEN** 系統送出帶有 searchId 的 cancel_search，renderer 立即停止採用該搜尋結果，worker 停止並回收後結果狀態為 cancelled

#### Scenario: 過期回應被忽略
- **WHEN** 舊 searchId 或舊 fileId 的搜尋結果較晚送達
- **THEN** renderer 不更新目前檔案或目前搜尋狀態

### Requirement: 取消語意與資源回收

`cancel_search` ACK MUST 只表示取消請求已接受，MUST NOT 被視為 worker 已停止。Process 模式 MUST 以 terminate／kill → wait → reap 真正停止舊 worker，確認停止並回收後才可回應 `cancelled` 並啟動下一個搜尋。Renderer 狀態可先為 `cancelling`，待確認停止後才轉 `cancelled`；完成、取消、錯誤或超限後 MUST 釋放快照與工作資源。

#### Scenario: 取消 ACK 不等於停止
- **WHEN** cancel_search 已回 ACK accepted 但 worker 尚未停止
- **THEN** renderer 顯示 cancelling 或不採用其結果，不宣稱搜尋已停止，也不以舊結果更新畫面

#### Scenario: 舊 worker 停止回收後才啟動下一個搜尋
- **WHEN** 使用者取消搜尋後立即觸發新搜尋
- **THEN** sidecar 先 terminate／reap 舊 worker 並確認停止，才啟動新搜尋，不重疊執行兩份偵測

#### Scenario: 資源釋放與可再次搜尋
- **WHEN** 搜尋完成、取消、發生錯誤或超限後
- **THEN** 快照與 job 記錄被釋放、worker 子程序被回收，下一次搜尋可立即啟動且不遺留舊工作

### Requirement: Worker 生命週期與崩潰恢復

Worker 非正常退出時目前搜尋 MUST 回傳結構化 `PATTERN_WORKER_CRASHED` 並清除 active job，下一次搜尋才建立新 worker，MUST NOT 自動重跑。Sidecar 關閉或被 SIGKILL 時 worker MUST 透過控制 pipe EOF／父程序連線失效 watcher 自行退出，不以 PID 存活作主要判斷，不得留下孤兒程序。若未來升級 persistent worker，僅 `IDLE` 可接受新 job，`STARTING`／`CANCELLING`／`FAILED` 不得接受，且每個 job 結束釋放 snapshot。

#### Scenario: Worker 被終止後下一次搜尋恢復
- **WHEN** 搜尋期間 worker process 被外部終止
- **THEN** 目前搜尋回傳 PATTERN_WORKER_CRASHED 且清除 active job，下一次搜尋建立新 worker 並成功完成

#### Scenario: Sidecar SIGKILL 後無孤兒
- **WHEN** 搜尋期間 sidecar 被 SIGKILL
- **THEN** worker 偵測控制 pipe EOF 後在限定時間內自行退出，系統不留下 worker 子程序

#### Scenario: Persistent 狀態機（升級時）
- **WHEN** 未來升級 persistent worker 且處於 STARTING／CANCELLING／FAILED
- **THEN** 不接受新搜尋；只有 IDLE 可接受新 job，且 job 間不殘留前次 snapshot

### Requirement: 偵測快照精度與資源上限

偵測快照 MUST 使用 float32 µV；`SNAPSHOT_MAX_BYTES = 256 MiB`。另以 `SNAPSHOT_BLOCK_CHANNELS = 2` 與 `SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB` 控管讀取／轉換暫存，記憶體上限 MUST 同時涵蓋 snapshot 與暫存 buffer。超過上限 MUST 不配置並回傳 `PATTERN_INPUT_TOO_LARGE`；float32 精度 MUST 以 float64 參考測試驗證。

#### Scenario: 超過快照記憶體上限
- **WHEN** 目標檔案所需 float32 快照超過 256 MiB
- **THEN** 搜尋回傳 PATTERN_INPUT_TOO_LARGE 與可讀訊息，不配置超過上限的快照且可立即再次搜尋

#### Scenario: 總工作記憶體含暫存 buffer
- **WHEN** 快照大小未超過上限但 channel block 暫存超過 64 MiB
- **THEN** 實作降低 block 或拒絕執行，不得僅以 snapshot 大小判斷而讓暫存 buffer 無上限膨脹

#### Scenario: float32 精度比較
- **WHEN** 以合成或代表性 fixture 比較 float32 快照與 float64 參考結果
- **THEN** 候選時間、數量、通道與排序在定義容差內一致，顯示波形不受影響

### Requirement: 搜尋前記憶體准入與多檔快取

正式 2.2 MUST 於 spawn worker 前檢查可用記憶體：估算需求包含 snapshot、transient buffer、worker／parent 基底安全餘量與已載入 preloaded cache（最多 4 筆；EEGLAB `.set` 為 preload=True，須估算或清理非使用中項目）。不足時 MUST 不 spawn 並回傳結構化 `PATTERN_MEMORY_INSUFFICIENT`（含 estimatedRequiredBytes、availableBytes、snapshotBytes、transientBudgetBytes）；UI（Phase 1B）MUST 有專屬文案。設計與報告 MUST 明列「256 MiB snapshot 近上限實測約對應 worker 388 MiB + parent 61 MiB ≈ 449 MiB 程序總量」。

#### Scenario: 可用記憶體不足
- **WHEN** spawn 前估算需求超過可用記憶體或安全餘量
- **THEN** 回傳 PATTERN_MEMORY_INSUFFICIENT 與估算欄位，不啟動 worker、不讓系統開始 swap

#### Scenario: 多個大檔載入時計入 cache
- **WHEN** loaded cache 已有多個 preloaded EEG 檔案且準備搜尋
- **THEN** 記憶體准入估算包含 preload cache 或先清理非使用中 entry，避免 worker 與 cache 同時超量

#### Scenario: 256 MiB 非程序總量說明
- **WHEN** 使用者或開發者檢視設計與記憶體報告
- **THEN** 明確區分 snapshot 上限與程序總量，分開列出 parent RSS、worker RSS、snapshot、temporary buffer、peak RSS 與 loaded cache

### Requirement: 近上限快照量測

Phase 1A 2.2 MUST 以接近 256 MiB 的合成檔實測快照建立與搜尋，並分別報告 parent RSS、worker RSS、snapshot bytes、temporary buffer bytes 與 peak RSS；量測須涵蓋 process 搜尋中 signal 延遲與取消停止。Phase 2 backlog MUST 保留長檔重疊分段／串流處理。

#### Scenario: 近上限量測報告
- **WHEN** Phase 1A 2.2 執行接近 256 MiB 的合成檔驗證
- **THEN** 報告列出 parent RSS、worker RSS、snapshot、temporary buffer、peak RSS、snapshot 建立時間、signal p95 與取消停止時間

#### Scenario: 長檔後續方案已追蹤
- **WHEN** 後續要支援超過 256 MiB 的過夜或長時錄音
- **THEN** Phase 2 backlog 已包含重疊分段／串流偵測及重新量測記憶體與 signal 延遲

### Requirement: 搜尋中 signal 延遲門檻

搜尋進行中，per-job process worker 模式下 sidecar 服務 `signal` 查詢的延遲 p95 MUST 不超過 200 ms（門檻可調但須明列報告）。正式架構不採 thread；未來 persistent 升級亦 MUST 維持同一門檻與量測協定。

#### Scenario: Process 搜尋中 signal 達標
- **WHEN** 以 closed-loop 固定 signal 請求在 per-job process 搜尋期間量測 N≥50 筆
- **THEN** signal p95 ≤200 ms，報告記錄樣本數、p50／p95／max 與 idle baseline

#### Scenario: 超標不得以 thread 取代
- **WHEN** 搜尋中 signal p95 超過 200 ms
- **THEN** 必須修正 process worker／IPC／工作負載設計並重測，不得改採 thread 作為正式架構

### Requirement: 效能基準量測協定

Phase 1A 效能報告 MUST 以至少 64 channels × 125 秒 fixture、closed-loop 固定 signal 請求（4 channels、10 秒窗、widthPx 800）於搜尋期間量測，N≥50，使用 nearest-rank p95，載明 N、搜尋耗時、p50／p95／max、idle baseline、parent／worker peak RSS、snapshot／temporary buffer、取消 ACK 與停止延遲。報告 MUST 記錄硬體、Apple Silicon、RAM、OS、Python／MNE／NumPy／SciPy 版本、fixture fingerprint 與 worker 模式。

#### Scenario: 效能報告欄位齊全
- **WHEN** Phase 1A 產出效能報告
- **THEN** 報告包含量測協定所有欄位、環境版本、fixture fingerprint、樣本數、p50／p95／max、RSS／buffer 與取消延遲

#### Scenario: 樣本不足時重複累積
- **WHEN** 單次搜尋期間收集的 signal 樣本少於 50 筆
- **THEN** 清除快取後重跑同搜尋至累積至少 50 筆，分次記錄搜尋耗時與樣本數，不以不足樣本下結論

### Requirement: JSON 通訊與 Response Payload 上限

Worker→sidecar 通訊 MUST 使用 JSON，MUST NOT 使用 pickle 傳遞結果。Worker 只回傳 Top-N 50 與 `totalCount` 等必要 metadata，MUST NOT 回傳 Top-N 前全部候選或 raw 陣列。回應超過 `PATTERN_RESPONSE_MAX_BYTES = 4 MiB` 時 MUST 回傳結構化 `PATTERN_RESPONSE_TOO_LARGE`，不得靜默截斷必要欄位；需以最壞 6 kinds × 50 candidates payload 實測。

#### Scenario: 僅回傳 Top-N 與總數
- **WHEN** 某 pattern 去重後有超過 50 筆候選
- **THEN** worker 回傳的 payload 只包含 Top-N 50 候選與 totalCount／returnedCount／truncated 等 metadata，不包含未入選候選或 raw 陣列

#### Scenario: Response 超過上限
- **WHEN** 序列化後結果超過 4 MiB
- **THEN** sidecar 回傳 PATTERN_RESPONSE_TOO_LARGE 結構化錯誤，不靜默截斷候選或必要欄位

#### Scenario: JSON 而非 pickle
- **WHEN** worker 傳回進度、結果或錯誤
- **THEN** 訊息以 JSON 編碼傳輸，解碼後欄位符合契約，不依賴 pickle 反序列化

### Requirement: 封裝資源與 Packaged Spawn 驗證

`electron-builder.yml` 的 `extraResources` MUST 包含正式 `backend/eeg_patterns`（排除 `__pycache__`／`.pyc`）。自動化資源清單檢查 MUST 通過；2.2 完成時 MUST 以 `npm run install:mac` 走完整安裝流程後驗證 packaged sidecar 能啟動 per-job process worker、完成搜尋、取消與清理；`--dir` smoke 只作輔助。

#### Scenario: 資源清單自動檢查
- **WHEN** 執行打包資源自動化檢查
- **THEN** 確認 extraResources 包含 backend/eeg_patterns 且排除快取檔，缺漏時測試失敗

#### Scenario: 完整安裝版 Packaged App spawn 驗證
- **WHEN** 以 npm run install:mac 安裝後的 macOS App 啟動 packaged sidecar 並觸發 pattern 搜尋
- **THEN** per-job process worker 正常啟動、完成搜尋與取消，sidecar 關閉後無殘留子程序

### Requirement: Detector 期間峰值記憶體（G14）

第一個 priority detector 完成後 MUST 以接近 256 MiB 的合成檔重跑完整 snapshot＋detector 量測，分別報告 parent RSS、worker RSS、snapshot、detector intermediate buffers 與 peak RSS。初始 worker peak RSS 預算 MUST ≤512 MiB（parent 另計）；超過時 MUST 改為分通道／時間窗串流處理降低中間副本，或經使用者確認調降 snapshot 上限。G14 通過前 MUST NOT 繼續擴充其餘 detector。

#### Scenario: 第一個 detector 近上限峰值量測
- **WHEN** 第一個 priority detector 實作完成
- **THEN** 以近 256 MiB 快照執行 detector 並記錄各記憶體欄位，worker peak RSS ≤512 MiB 才算通過

#### Scenario: 超過 G14 預算
- **WHEN** worker peak RSS 超過 512 MiB
- **THEN** 先改為分通道／時間窗串流處理並重測；仍超過時提出調降 snapshot 上限方案，取得使用者確認前不得繼續其餘 detector

### Requirement: 搜尋狀態與單一執行限制

Renderer 搜尋狀態 MUST 包含 `searchId`、`fileId`、`dataFingerprint`、`algorithmVersion`、`detectorVersions`、`parametersHash`、`status`、`startedAt`、`completedAt`；`status` MUST 區分 `queued`、`running`、`cancelling`、`completed`、`cancelled`、`failed`。同一 EEG sidecar 同時最多一個 running detection，此限制 MUST NOT 解釋為整個應用程式只能有一份搜尋狀態或快取；同一檔案與參數 key 進行中 MUST 重用並記錄最後點選 kind，已完成 MUST 重用快取。

#### Scenario: 同一 key 重複觸發
- **WHEN** 搜尋進行中使用者再點另一個 pattern 按鈕
- **THEN** 不啟動第二個搜尋，記錄最後點選 kind，原搜尋完成後直接跳到該 kind 的第一筆候選

#### Scenario: 單一 sidecar 限制非應用全域
- **WHEN** 應用程式保留不同檔案各自已完成的搜尋快取
- **THEN** 各檔快取並存且可重用，只有同一個 EEG sidecar 的 running detection 數量受限為 1

#### Scenario: 狀態包含 cancelling
- **WHEN** 使用者取消進行中搜尋
- **THEN** renderer 狀態可先進入 cancelling，待 worker 確認停止後轉為 cancelled

### Requirement: 切檔競爭與跨模組快取

切換檔案時舊搜尋 MUST 取消或丟棄，回應 MUST 核對 `searchId`、`fileId` 與 fingerprint；使用者在新檔案主動觸發搜尋時 MUST 取消舊搜尋並啟動新搜尋流程，MUST NOT 等舊搜尋完成後才執行或把舊結果套到新檔。Library 搜尋結果進入 EEG 工作台 MUST 沿用相同 fingerprint 與參數的已完成快取。

#### Scenario: 切換檔案後立即搜尋新檔
- **WHEN** 搜尋進行中使用者切換到另一檔案並按下 pattern 按鈕
- **THEN** 舊搜尋被取消／丟棄，新搜尋立即排入或啟動，不等待舊搜尋完成，舊結果不會套用至新檔

#### Scenario: 切換檔案不自動搜尋
- **WHEN** 搜尋進行中使用者只切換檔案而未按下搜尋
- **THEN** 舊搜尋被取消或丟棄，新檔案保持未搜尋或既有快取狀態

#### Scenario: 跨模組沿用快取
- **WHEN** 使用者在 Library 預覽完成搜尋後開啟同檔案至 EEG 工作台
- **THEN** EEG 工作台直接使用相同 fingerprint 與參數的已完成快取，不重新搜尋

### Requirement: 搜尋按鈕與跨區一致顯示

Library、Picker 與 EEG 工作台 SHALL 共用搜尋元件與狀態。六個 pattern 按鈕 MUST 全部顯示名稱、狀態與候選數量，包含實驗性按鈕；實驗性 MUST 有明顯 badge。窄版只可調整為精簡呈現，MUST NOT 隱藏數量或改變行為。第一次點擊 MUST 觸發搜尋並跳到第一筆候選，後續點擊循環下一筆；0 筆 MUST 顯示明確訊息；載入、錯誤與重試狀態 MUST 清楚可辨。

#### Scenario: 兩處一致與數量顯示
- **WHEN** 使用者在 Library 與 EEG 工作台檢視同一檔案的搜尋按鈕
- **THEN** 兩處皆顯示六個按鈕、完整數量與實驗性 badge，狀態一致

#### Scenario: 窄版精簡顯示
- **WHEN** Library 預覽寬度不足以容納完整按鈕列
- **THEN** 按鈕改為 responsive 精簡呈現，仍可取得名稱、數量與實驗性資訊，不隱藏數量

#### Scenario: 第一次搜尋與循環
- **WHEN** 使用者第一次點擊某 pattern 按鈕，完成後再點一次
- **THEN** 第一次觸發搜尋並跳到第一筆候選，第二次跳到下一筆候選

#### Scenario: 0 筆結果
- **WHEN** 搜尋完成但某 pattern 無候選
- **THEN** 按鈕顯示 0，結果區顯示明確的無候選訊息，不顯示空白畫面

### Requirement: 候選清單與結果摘要

搜尋結果 SHALL 顯示目前 pattern、第幾筆／總數、選取候選的時間、通道、持續時間與候選分數、品質警告，以及上一個／下一個按鈕。系統 SHALL 提供可逐筆檢視的候選清單，點擊清單項目 MUST 選取並定位該候選。`truncated` 時 MUST 顯示總數與僅顯示前 N 筆的說明。

#### Scenario: 摘要與上一個／下一個
- **WHEN** 使用者選取棘波／尖波第 2 筆候選
- **THEN** 結果摘要顯示「棘波／尖波 · 2／N」、該候選的時間、通道、持續時間與候選分數，並可用上一個／下一個切換

#### Scenario: 從候選清單選取
- **WHEN** 使用者點擊候選清單中的另一筆事件
- **THEN** 該候選成為目前選取並定位到對應波形位置

#### Scenario: 截斷說明
- **WHEN** 結果被 Top-N 截斷
- **THEN** 結果摘要與清單明確顯示「顯示前 N／共 M 筆」

### Requirement: 棘波／尖波偵測

優先 detector SHALL 找出突發的棘波（約 20–70 毫秒）與尖波（約 70–200 毫秒）候選，考量相對背景振幅、波形陡峭度、持續時間與跨通道支持度，並輸出候選時間、通道與特徵。單通道獨立陡峭波 MUST 降低分數並註記；結果 MUST 以候選呈現，MUST NOT 宣稱已確診棘波或癲癇。

#### Scenario: 合成棘波定位
- **WHEN** 在背景噪音中注入已知時間的棘波
- **THEN** detector 產出涵蓋該時間的候選並附上持續時間、peak channel 與特徵

#### Scenario: 單通道陡峭波降分
- **WHEN** 只有單一通道出現陡峭波且缺乏相鄰通道支持
- **THEN** 候選分數低於具跨通道支持的候選，並附上品質或通道支持警告

### Requirement: 局部 Delta 慢波偵測

優先 detector SHALL 以 0.5–4 Hz 相對功率、持續時間及與其他通道和背景的比較，找出局部持續 Delta 慢波候選區段，輸出 `onsetSec`、`durationSec` 與參與通道。結果 MUST 以候選區段呈現，MUST NOT 宣稱病灶定位或病因診斷。

#### Scenario: 合成局部慢波
- **WHEN** 在單一通道注入持續高功率 Delta 波形
- **THEN** detector 產出對應時間區段與通道的候選

#### Scenario: 背景均勻時不產生局部候選
- **WHEN** 所有通道背景頻譜相近且無局部持續 Delta
- **THEN** 不產出高於門檻的局部 Delta 候選

### Requirement: 廣泛慢波偵測

優先 detector SHALL 以全導聯頻帶功率比例、背景主頻或持續時間找出廣泛慢波候選，並 MUST 以獨立的 `generalized_slow` kind 回傳。結果 MUST NOT 用作病因或意識狀態診斷，也不得與局部 Delta 合併。

#### Scenario: 合成廣泛慢波
- **WHEN** 注入跨多數通道同步的持續慢波
- **THEN** detector 產出 generalized_slow 候選區段，channels 包含多數參與通道

#### Scenario: 與局部 Delta 分開
- **WHEN** 同一檔案同時有局部與廣泛慢波候選
- **THEN** 兩者分別列在 focal_delta 與 generalized_slow group，不互相合併

### Requirement: 低電位／平坦候選偵測

優先 detector MUST 僅使用 good 通道判斷低電位／平坦候選區段，必須通過單位／增益校正、多通道空間一致性、持續時間與濾波／參考設定檢查，並排除 lead-off、飽和或零變異壞通道。無 good 通道或僅單一通道低電位時 MUST NOT 產生候選，需回報品質警告；UI 一律顯示「低電位／平坦候選區段」。

#### Scenario: 多通道低電位候選
- **WHEN** 多個 good 通道持續低於門檻且通過空間一致性與技術檢查
- **THEN** detector 產出 low_voltage_flat 候選區段並記錄門檻、持續時間與參與通道

#### Scenario: 壞通道不觸發低電位候選
- **WHEN** 只有一條被標為 bad 的 lead-off 通道呈現零變異
- **THEN** 不產生低電位／平坦候選，quality 區塊標示該通道為 bad

#### Scenario: 缺少 good 通道
- **WHEN** 所有通道皆被判定為 bad 或無有效 EEG 通道
- **THEN** 不產生候選並回報品質警告，UI 不顯示腦死或腦波平坦等文字

### Requirement: 3 Hz 棘-慢波實驗性偵測

實驗性 detector SHALL 以棘波後接慢波組合、約 2.5–4 Hz 重複性與跨通道同步性產生候選區段；無 montage 時 MUST 以可用 channel 名稱的粗略分組與同步性近似。結果 MUST 標示 experimental，MUST NOT 宣稱典型失神或癲癇診斷。

#### Scenario: 合成 3 Hz 棘-慢波
- **WHEN** 注入重複 3 Hz 棘波＋慢波且跨多通道同步的合成波形
- **THEN** detector 產出 spike_wave_3hz 實驗性候選區段，並記錄重複頻率與參與通道

#### Scenario: 無 montage 時仍標示實驗性
- **WHEN** 檔案沒有 montage 且 detector 以 channel 名稱近似雙側同步
- **THEN** 候選仍標示 experimental，UI 顯示實驗性提示，不作失神性癲癇結論

### Requirement: 爆發-抑制實驗性偵測

實驗性 detector SHALL 偵測高振幅 burst 與低振幅 suppression 交替的候選區段，記錄 burst／suppression 門檻、抑制比例與持續時間。結果 MUST 標示 experimental，MUST NOT 作麻醉深度、預後或病因判定。

#### Scenario: 合成爆發-抑制
- **WHEN** 注入 burst 與 suppression 交替的合成波形
- **THEN** detector 產出 burst_suppression 實驗性候選區段，記錄抑制比例、門檻與持續時間

#### Scenario: 無交替結構不觸發
- **WHEN** 訊號僅有持續低振幅或持續高振幅，沒有交替結構
- **THEN** 不產出爆發-抑制候選
