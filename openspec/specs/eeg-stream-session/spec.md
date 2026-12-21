# eeg-stream-session Specification

## Purpose

定義即時 EEG 串流工作階段的狀態機、來源／版本／request-id 綁定、命令冪等與 Pause→Resume 樣本連續性，以及斷線續傳、逾時清理與 FastAPI 重啟後的舊工作階段失效行為。

## Requirements

### Requirement: 工作階段狀態與合法轉移
每個工作階段 MUST 且僅能處於 `CREATED`、`READY`、`RUNNING`、`PAUSED`、`STOPPED`、`FAILED` 之一。合法轉移為 `CREATED→READY|FAILED`、`READY→RUNNING|STOPPED|FAILED`、`RUNNING→PAUSED|STOPPED|FAILED`、`PAUSED→RUNNING|STOPPED|FAILED`；`STOPPED` 與 `FAILED` MUST 為終止狀態，不得再進入 `RUNNING` 或其他狀態。

#### Scenario: 正常生命週期
- **WHEN** 建立有效 fixture 工作階段、連線後執行 start、pause、resume、stop
- **THEN** 狀態依序經過 `CREATED`→`READY`→`RUNNING`→`PAUSED`→`RUNNING`→`STOPPED`，每次均由伺服器回報對應狀態事件

#### Scenario: 重播到達結尾
- **WHEN** RUNNING 工作階段送出最後一個 chunk
- **THEN** 狀態轉為 `STOPPED`、reason 為 `end_of_file`，終止 status 包含 `total_chunks`（80）、`total_samples`（2560）與 `last_emitted_sequence`（79），不再產生 chunk

#### Scenario: 終止狀態不可重啟
- **WHEN** 工作階段已為 `STOPPED` 或 `FAILED` 後收到 `start`、`resume` 或 `pause`
- **THEN** 命令被拒絕且狀態與最後序列不變，只能建立新的工作階段

#### Scenario: 執行期錯誤
- **WHEN** RUNNING 或 PAUSED 期間來源讀取或串流不變量發生錯誤
- **THEN** 狀態轉為 `FAILED`、停止發送、記錄結構化錯誤碼並執行清理

### Requirement: 來源、版本與 request-id 綁定
建立工作階段 MUST 提供 UUID 格式 `request_id`、`source_kind: "fixture"`、內建綁定 `dataset_id: "mia-eeg-fixture"`、`dataset_version: "1.0.0"` 與本機 destination；伺服器 MUST 拒絕任意檔案路徑、未知欄位、版本不符或非本機 destination。相同 `request_id` 與相同綁定重送 MUST 回傳既有工作階段，不建立第二個工作階段或緩衝區；相同 `request_id` 搭配不同綁定 MUST 回傳衝突錯誤。

#### Scenario: 建立 fixture 工作階段
- **WHEN** 傳送有效request_id、內建 fixture 綁定與 local destination
- **THEN** 回傳唯一 `session_id`、`stream_id`、`server_instance_id`、`request_id`、`dataset_id`、`dataset_version`、`source_sha256`、來源中繼資料（含 `total_chunks` 80 與 `total_samples` 2560）與狀態 `READY`

### Requirement: 工作階段摘要與尾段對帳中繼資料
`GET /api/v1/eeg/stream/sessions/{session_id}` MUST 在 tombstone 期間回傳目前狀態摘要，至少包含 `session_id`、`stream_id`、`state`、`reason`、`total_chunks`、`total_samples`、`next_sequence` 與 `last_emitted_sequence`（未曾發送時為 null），MUST NOT 回傳原始樣本；所有 server→main 的 `status` 訊框 MUST 帶 `total_chunks` 與 `total_samples`，終止 status MUST 帶 `last_emitted_sequence`。主程序因此能在 WebSocket 關閉或 terminal status 遺失時，仍由摘要核對是否已收到全部 `total_chunks`。

#### Scenario: 終止後的摘要可供對帳
- **WHEN** 工作階段送出最後一塊（sequence 79）並轉為 `STOPPED`／`end_of_file`，之後主程序於 tombstone 期間查詢摘要
- **THEN** 摘要回傳 `state=STOPPED`、`reason=end_of_file`、`total_chunks=80`、`total_samples=2560`、`last_emitted_sequence=79`，且不含 `samples` 欄位或任何樣本值

#### Scenario: 未播畢即停止的摘要
- **WHEN** 工作階段因 `disconnect_timeout` 或使用者 `stop` 而停止且 `last_emitted_sequence` 小於 `total_chunks-1`
- **THEN** 摘要仍回傳 `total_chunks` 與實際 `last_emitted_sequence`，主程序可判定尾段不完整，不會將停止視為完整播畢

#### Scenario: 相同 request-id 冪等重送
- **WHEN** 以相同 `request_id` 與相同綁定再次呼叫建立工作階段
- **THEN** 回傳相同 `session_id` 與 `stream_id`，不新增工作階段，也不重新配置緩衝區

#### Scenario: request-id 與內容衝突
- **WHEN** 使用已存在的 `request_id` 但變更 `dataset_version`、`dataset_id` 或來源種類
- **THEN** 回傳 HTTP 409 與 binding 衝突錯誤，原工作階段不受影響

#### Scenario: 拒絕路徑與遠端 destination
- **WHEN** 請求包含檔案路徑、未知欄位或 destination 為 `remote`／`x570` 等非 local 值
- **THEN** 回傳驗證錯誤且不建立工作階段、不讀取任何外部檔案

### Requirement: 命令驗證與重複命令冪等
控制命令 MUST 帶唯一 `command_id` 且只能作用於目前連線所屬工作階段；伺服器 MUST 快取近期命令結果，同一 `command_id` 重送時回傳相同結果且不得再次推進樣本或狀態。重複的合法狀態命令（RUNNING 的 start、PAUSED 的 pause、RUNNING 的 resume、終止狀態的 stop）MUST 冪等成功；非法轉移命令 MUST 被拒絕且狀態不變。

#### Scenario: 重複 pause 不推進序列
- **WHEN** 已在 `PAUSED` 時再次送出 pause（即使使用不同 command_id）
- **THEN** 回傳成功但狀態維持 `PAUSED`、不新增 chunk、不改變下一個 sequence 或樣本索引

#### Scenario: 同一 command-id 重送
- **WHEN** 同一 `command_id` 的 pause 或 set_speed 因故重送兩次
- **THEN** 第二次回傳第一次的命令結果，不重複套用狀態轉移或速度變更

#### Scenario: 拒絕非法轉移
- **WHEN** 在 READY 送 pause／resume、在 PAUSED 送 start、或在終止狀態送 start／resume
- **THEN** 回傳 `COMMAND_REJECTED` 與目前狀態，狀態、序列與緩衝區不變

#### Scenario: 終止狀態重複 stop
- **WHEN** 工作階段已為 STOPPED 或 FAILED 且在 tombstone 存在期間再送 stop
- **THEN** 回傳冪等的終止狀態，不重複執行清理或建立新資源

### Requirement: Pause 與 Resume 的樣本連續性
收到 pause 時伺服器 MUST 在最後一個完整已送出 chunk 後停止發送，MUST NOT 送出部分 chunk 或推進來源游標；pause 回應 MUST 包含最後已送出 sequence 與下一個 sequence，且回應後不得再送出新 chunk。pause 前已產生但尚未送出的 chunk MUST 保留在緩衝區，不得因 pause 丟棄、重排或改寫 sequence；resume 後 MUST 先依序續送這些 chunk，再恢復來源生產節奏，並從下一個未送 sequence 與接續的 `first_sample_index` 繼續，不得重播已送 sequence、跳號或因暫停時間補送 catch-up chunk。只有緩衝區溢位可丟棄最舊未送出 chunk 並計入 dropped 統計。

#### Scenario: 暫停後恢復保持索引連續
- **WHEN** 送出 sequence 10（涵蓋樣本 320–351）後 pause，等待數秒再 resume
- **THEN** 暫停期間沒有新 chunk；resume 後首個 chunk 為 sequence 11、`first_sample_index` 為 352，`signal_timestamp` 接續來源時間，沒有重複或缺口

#### Scenario: 發送中收到 pause
- **WHEN** sequence 10 的完整 chunk 正在發送時收到 pause
- **THEN** pause 回應的 `lastEmittedSequence` 為 10（若該 chunk 已完成送出）、`nextSequence` 為 11，回應後不得再出現 sequence 11 直到 resume

#### Scenario: 暫停保留未送出緩衝 chunk
- **WHEN** 送出 sequence 9 後，緩衝區尚有 sequence 10、11 尚未送出時收到 pause，稍後 resume
- **THEN** pause 回應的 `lastEmittedSequence` 為 9、`nextSequence` 為 10，pause 後不送出新 chunk；resume 後先依序送出 sequence 10、11（`first_sample_index` 分別為 320、352），不重播 sequence 9 以前資料，之後才恢復來源生產

#### Scenario: 暫停不產生補播
- **WHEN** 工作階段 pause 10 秒後才 resume
- **THEN** 恢復後仍依原 125 ms 訊號窗逐塊發送，不因牆鐘經過 10 秒而一次補送 80 個 chunk，訊號時間仍由樣本索引決定

### Requirement: 斷線自動暫停與同工作階段續傳
WebSocket 非預期中斷時，若工作階段為 RUNNING MUST 自動轉為 `PAUSED`、reason 為 `disconnected` 並停止發送；若已為 PAUSED 則維持 PAUSED。伺服器 MUST 保留同一 `session_id`、`stream_id`、游標、未送出緩衝區與已配發 sequence 於重連寬限期（預設 30 秒）內；重連 MUST 使用新單次 ticket，成功後仍為 PAUSED，直到收到明確 resume 才繼續。已交給傳送層的 in-flight chunk MUST 視為已發出（at-most-once），不得於重連後重送或要求重播；未送出緩衝 chunk MUST 於明確 resume 後依序續送，不得靜默丟棄。續傳 MUST 從下一個未送 sequence 繼續，不從頭重播或重送已送 sequence。

#### Scenario: 重連不重播也不重複
- **WHEN** 已送出 sequence 0–9 後連線中斷，於寬限期內重新連線並 resume
- **THEN** 使用相同 `session_id` 與 `stream_id`，下一個送出的 chunk 為 sequence 10 或接續其後的 sequence，先前已送 sequence 不會再次出現

#### Scenario: 中斷時使用者已暫停
- **WHEN** 使用者已 pause，之後連線中斷並於寬限期內重連
- **THEN** 重連成功後仍為 `PAUSED`，在收到明確 resume 前不送出任何 chunk

#### Scenario: 在途 chunk 遺失形成缺口且未送出資料保留
- **WHEN** 已送出 sequence 0–9，sequence 10 已交給傳送層（in-flight）但用戶端未套用即斷線，sequence 11、12 仍在緩衝區，之後於寬限期內重連並 resume
- **THEN** sequence 10 不重播且不計入 dropped；主程序看到下一個 sequence 11 大於已套用 sequence 9，將缺口 1 筆計入 `missedChunks` 並讓 UI 波形於缺口處斷開；sequence 11、12 依序續送且樣本索引接續

#### Scenario: 寬限期屆滿清理
- **WHEN** 斷線後超過 30 秒（或測試覆寫的寬限值）仍未重連
- **THEN** 狀態轉為 `STOPPED`、reason 為 `disconnect_timeout`，取消所有排程與逾時計時器、清空並釋放緩衝區與 ticket、關閉並移除 WebSocket 參考，保留 tombstone 30 秒後移除，且不得自動重連或自動 resume

### Requirement: 逾時、Tombstone 與資源清理
READY 工作階段在 30 秒內未建立 WebSocket 連線 MUST 轉為 `STOPPED`（reason `ready_timeout`）；PAUSED 且連線閒置超過 10 分鐘（可設定）MUST 轉為 `STOPPED`（reason `paused_timeout`）；STOPPED／FAILED 保留 tombstone 30 秒後移除。停止或失敗 MUST 取消重播與計時器、清空並釋放環形緩衝區、關閉 WebSocket（若存在）並使清理可重複執行而不遺留工作。

#### Scenario: READY 逾時
- **WHEN** 建立工作階段後未連線且超過設定的 ready timeout
- **THEN** 狀態為 `STOPPED`、reason 為 `ready_timeout`，票券不可再使用且無背景計時器殘留

#### Scenario: Stop 後資源釋放
- **WHEN** RUNNING 或 PAUSED 工作階段收到 stop
- **THEN** 先送出終止狀態、關閉連線，取消所有任務與計時器，緩衝區計數為 0，之後不再送出任何資料 chunk

#### Scenario: Tombstone 到期移除
- **WHEN** STOPPED 或 FAILED 超過 30 秒（或測試覆寫值）
- **THEN** 工作階段自 registry 移除，後續以舊 session_id 查詢或送出命令回傳不存在／已過期錯誤

### Requirement: FastAPI 重啟後舊工作階段失效
每次本機 FastAPI 串流服務啟動 MUST 產生新的隨機 `server_instance_id` 與新的 API Token；工作階段、串流、游標與 ticket MUST 僅存在記憶體。服務重啟後，任何舊 `session_id`、`stream_id` 或 ticket MUST 被拒絕且不得回傳資料 chunk；主程序 MUST 將進行中的舊工作階段標為 stale／failed，要求使用者明確重新開始，MUST NOT 自動以舊 ID 重播或靜默建立新工作階段。

#### Scenario: 重啟後舊工作階段查詢失效
- **WHEN** FastAPI 重啟後以舊 `session_id` 查詢狀態或申請 ticket
- **THEN** 回傳 `STALE_SESSION`／不存在錯誤，不建立新串流，且 `server_instance_id` 與重啟前不同

#### Scenario: 重啟後舊 ticket 被拒絕
- **WHEN** FastAPI 重啟後以重啟前取得的 ticket 嘗試 WebSocket 握手
- **THEN** 握手被拒絕且不送出任何 chunk

#### Scenario: 主程序不自動重播
- **WHEN** 主程序偵測到本機 FastAPI 已重啟或工作階段被判定 stale
- **THEN** 目前串流進入失敗／停止狀態並顯示需重新開始的訊息，不自動建立新工作階段或從 sample index 0 重播，直到使用者再次按下開始

#### Scenario: 新伺服器可建立新工作階段
- **WHEN** 重啟後使用者明確開始新的工作階段
- **THEN** 新工作階段取得新的 `session_id`、`stream_id` 與 `server_instance_id`，並可正常從 sequence 0 重播 fixture
