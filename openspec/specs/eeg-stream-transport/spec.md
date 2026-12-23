# eeg-stream-transport Specification

## Purpose

定義僅限 loopback 的本機 FastAPI 串流服務生命週期、主程序專用認證與單次 ticket、Electron 主程序 WebSocket 代理、允許清單 IPC、CSP 與憑證隔離、遠端治理邊界，以及不洩漏樣本或憑證的監控與日誌。

## Requirements

### Requirement: 本機 FastAPI 子程序所有權與啟動
Electron 主程序 SHALL 延遲至首次使用即時串流功能時，以既有 Python 解譯器優先順序啟動獨立的本機串流 FastAPI 子程序；子程序 MUST 僅綁定 `127.0.0.1` 的動態 loopback 埠、單一 worker，且 MUST 與遠端 `backend/server/app.py` 分離。找不到 Python、缺少必要套件或健康檢查逾時時 MUST 回報可讀的不可用原因，且不得建立部分工作階段。

#### Scenario: 首次使用才啟動
- **WHEN** 應用程式啟動後尚未操作即時串流功能
- **THEN** 不會啟動串流 FastAPI 子程序；首次 start 或查詢串流狀態需要服務時才由主程序啟動並等待健康檢查就緒

#### Scenario: 僅監聽 loopback
- **WHEN** 子程序以主程序提供的埠啟動
- **THEN** 監聽位址為 `127.0.0.1` 且埠為動態配置，未開放 `0.0.0.0`、IPv6 任意位址或遠端網路介面

#### Scenario: 缺少執行環境時明確失敗
- **WHEN** 找不到可用的 Python、FastAPI／uvicorn／NumPy 匯入失敗，或健康檢查逾時
- **THEN** 主程序回報不可用狀態與可讀原因，renderer 顯示錯誤，既有離線 EEG 與其他模組仍可操作

#### Scenario: 非 loopback 設定被拒絕
- **WHEN** 啟動參數或環境試圖指定非 `127.0.0.1` 的監聽位址
- **THEN** 子程序拒絕啟動並以非 0 結束，不開放任何非 loopback 監聽

#### Scenario: 封裝版缺少 Python 執行環境
- **WHEN** 封裝版 App 的 resources 僅含 `extraResources` 複製的串流模組與 fixture，且找不到可用 Python／`.venv` 或必要套件
- **THEN** 主程序明確回報缺少 Python 執行環境與安裝指引，不啟動部分子程序、不建立工作階段或監聽埠，renderer 顯示可讀錯誤且既有離線 EEG 與其他模組仍可操作

### Requirement: 串流子程序關閉與異常處理
主程序 MUST 在應用程式結束時先停止所有工作階段、關閉 WebSocket，再以終止訊號關閉本機 FastAPI 子程序，逾時才強制終止，且 MUST NOT 遺留孤兒行程。子程序 MUST 持續監控 stdin；父程序因當機或關閉使 stdin pipe 關閉（EOF）時，子程序 MUST 停止接受新工作、清理工作階段並在 1 秒內自行結束（必要時強制退出）。子程序非預期結束時，主程序 MUST 將所有進行中的工作階段標為 stale／failed、關閉代理連線且不自動重播；下一次使用者明確開始時才啟動新的子程序、Token 與 `server_instance_id`。

#### Scenario: 應用程式關閉不遺留行程
- **WHEN** 使用者結束應用程式而本機 FastAPI 與串流工作階段仍在執行
- **THEN** 主程序送出 stop／關閉 WebSocket、終止子程序（必要時強制終止），程序結束後不殘留該子程序

#### Scenario: 父程序消失時子程序自行結束
- **WHEN** Electron 主程序在背景被強制終止或關閉，使其寫入子程序的 stdin pipe 關閉
- **THEN** 子程序偵測 stdin EOF，停止接受新工作、清理所有工作階段與 WebSocket、於 1 秒內自行結束（必要時強制退出），釋放監聽埠且程序表不殘留該 Python 行程

#### Scenario: 子程序崩潰
- **WHEN** 本機 FastAPI 子程序在 RUNNING 期間非預期結束
- **THEN** 主程序將目前工作階段標為 failed/stale、停止重連嘗試、通知 renderer，不自動重播或重建工作階段

### Requirement: 主程序專用 API Token
主程序 MUST 為每次啟動的本機 FastAPI 產生高熵隨機 API Token，並僅透過不可被其他程序列舉的啟動通道傳給子程序；Token MUST NOT 寫入設定檔、命令列參數、URL、query、renderer、IPC 事件或日誌。所有 `/api/v1/eeg/stream/*` HTTP 端點 MUST 要求 `Authorization: Bearer <token>` 並以常數時間比較；只有極簡 `/health` 可不需 Token 且不得回傳秘密。

#### Scenario: 缺少或錯誤 Token
- **WHEN** 對本機串流 API 送出缺少、格式錯誤或錯誤 Bearer Token 的請求
- **THEN** 回傳 HTTP 401，不建立／修改工作階段、不簽發 ticket、不回傳任何樣本或內部設定

#### Scenario: Token 不離開主程序
- **WHEN** 檢查設定檔、renderer 全域 API、IPC payload、URL、錯誤訊息與日誌
- **THEN** 均不包含本機 API Token，且 renderer 無任何 API 可取得 Token

#### Scenario: 重啟後 Token 更新
- **WHEN** 本機 FastAPI 重新啟動
- **THEN** 新子程序使用新的隨機 Token，舊 Token 的所有請求被拒絕

### Requirement: 單次 ticket 與 WebSocket subprotocol 認證
WebSocket 連線 MUST 使用主程序透過已認證 HTTP 申請的短效單次 ticket（TTL 15 秒），綁定 `session_id`、`server_instance_id` 與用途，僅回傳一次並原子消耗。Ticket MUST 經 `Sec-WebSocket-Protocol` 的 `mia-ticket.<ticket>` 與 `mia.v1` 傳遞；URL 僅含非秘密 `session_id`，不得含 Token 或 ticket。伺服器 MUST 要求 `Origin` 等於固定非秘密值 `mia-electron-main://eeg-stream`，只選定回覆 `mia.v1`，MUST NOT 回傳 ticket；缺失、錯誤 Origin、過期、重複、跨工作階段 ticket 均拒絕且不送資料或記錄 ticket 值。

#### Scenario: 合法握手
- **WHEN** 主程序以 `Origin: mia-electron-main://eeg-stream`、新 ticket 與 `mia.v1` 連線至 `/api/v1/eeg/stream/sessions/{session_id}/ws`
- **THEN** 伺服器驗證 Origin、ticket 與工作階段相符後完成握手，回應子協定僅為 `mia.v1` 且不包含 ticket，並開始接受命令

#### Scenario: 缺少或錯誤 Origin 被拒絕
- **WHEN** 握手未帶 `Origin` 或攜帶 `https://evil.example` 等其他值
- **THEN** 握手被拒絕且不升級為 WebSocket、不送出任何 chunk，工作階段狀態與資料不變

#### Scenario: 重複或過期 ticket
- **WHEN** 同一 ticket 被使用第二次，或超過 TTL 後才使用
- **THEN** 握手被拒絕且連線不送出任何 chunk，原 ticket 不可恢復

#### Scenario: 跨工作階段 ticket
- **WHEN** 以工作階段 A 的 ticket 嘗試連線至工作階段 B 的 WebSocket URL
- **THEN** 認證失敗，工作階段 A 與 B 的狀態及資料均不受影響

#### Scenario: 秘密不在 URL、回應或日誌
- **WHEN** 檢查 WebSocket 握手 URL、回應子協定、HTTP access log、應用日誌與錯誤訊息
- **THEN** URL 只含 `session_id`、回應只協商 `mia.v1`，均不含 API Token 或 ticket 值，日誌亦不記錄 `Sec-WebSocket-Protocol`、`Authorization` 或 `Origin` 的完整 header 值

### Requirement: 工作階段所有權與單一消費者
Ticket、WebSocket 連線與控制命令 MUST 綁定至同一 `session_id`；伺服器 MUST 拒絕攜帶其他工作階段 ID 的命令、無法通過 schema 驗證的訊框與超過限制的控制訊息。同一工作階段同一時間 MUST 最多只有一個已認證的 WebSocket 消費者，第二個並行連線 MUST 被拒絕，避免重複發送相同 chunk。

#### Scenario: 跨工作階段命令被拒絕
- **WHEN** 已認證於工作階段 A 的連線送出 `session_id` 為 B 的命令
- **THEN** 伺服器回傳拒絕錯誤，A 與 B 的狀態、序列與資料不變

#### Scenario: 拒絕第二個並行消費者
- **WHEN** 工作階段已有作用中的 WebSocket 連線時，另一個有效 ticket 嘗試建立第二條連線
- **THEN** 第二條連線被拒絕，第一條連線繼續運作且不產生重複 chunk

#### Scenario: 非法控制訊框
- **WHEN** 用戶端送出未知命令、型別錯誤、缺漏 `command_id` 或超長控制訊息
- **THEN** 伺服器回傳結構化錯誤或關閉該連線，不轉移狀態、不執行該命令

### Requirement: 主程序 WebSocket 代理與訊框驗證
主程序 MUST 僅以在實際 Electron main runtime（非系統 Node）驗證可設定 `protocols` 與 `Origin` 的內建 Node WebSocket 作為唯一用戶端，握手使用 `mia-electron-main://eeg-stream`，不可用時 fail closed。主程序 MUST 驗證所有收到訊框的 schema、目前工作階段、stream、sequence 與索引，過濾重複／過期並將序列缺口計入 `missedChunks`；並 MUST 儲存工作階段的 `total_chunks` 與 `total_samples`，拒絕 `sequence` 不在 `0..total_chunks-1` 的 chunk。

#### Scenario: 正常代理串流
- **WHEN** 使用者按下開始且伺服器處於 READY，主程序以實際 Electron main runtime 的內建 WebSocket（帶 `Origin` 與 `mia.v1`/`mia-ticket.<ticket>` protocols）完成建立工作階段、取得 ticket、連線與送出 start
- **THEN** 主程序驗證並將 chunk 與狀態事件推送至 renderer，renderer 未直接連線本機服務

#### Scenario: Electron main runtime 不支援 Origin 或 protocol init 時 fail closed
- **WHEN** 實際 Electron main runtime 的 WebSocket 初始選項無法送出 `Origin` header 或無法指定 subprotocol
- **THEN** 主程序回報串流服務不可用且不退回系統 Node、不改成無 Origin 握手、不建立工作階段或 WebSocket 連線

#### Scenario: 拒絕畸形或重複訊框
- **WHEN** WebSocket 收到缺欄位、型別錯誤、非目前工作階段、sequence 小於等於已套用值或 sequence 不在 `0..total_chunks-1` 的 chunk
- **THEN** 主程序丟棄該訊框並記錄結構化錯誤／重複計數，不推送給 renderer、不中斷有效序列

### Requirement: 主程序重連與暫停意圖
非預期斷線時，主程序 MUST 於寬限期內以新 ticket 重連，MUST NOT 自動建立新工作階段或從頭重播。主程序 MUST 區分 `userPauseIntent` 與傳輸中斷，僅在斷線前為 RUNNING、`userPauseIntent` 為 false 且操作世代未變時，於送出前再次確認後送一次 resume。重連途中使用者按 pause MUST 立即取消／阻止 auto-resume 並保留暫停意圖，直到使用者明確 resume。

#### Scenario: 暫時斷線後續傳
- **WHEN** RUNNING 期間 WebSocket 非預期中斷，本機 FastAPI 仍在同一 `server_instance_id` 且於寬限期內恢復
- **THEN** 主程序取得新 ticket 重連、送出一次 resume，下一個套用的 chunk sequence 不重複，缺口計入 missed 而非重播

#### Scenario: 使用者已暫停時斷線重連
- **WHEN** 使用者已 pause 後連線中斷並於寬限期內恢復
- **THEN** 主程序只重連並維持 PAUSED，不自動送出 resume

#### Scenario: 重連途中按暫停優先
- **WHEN** RUNNING 期間斷線進入重連，自動 resume 尚未送出時使用者按下 pause
- **THEN** 主程序立即設定 `userPauseIntent` 為 true 並取消所有待執行或已排程的 auto-resume；重連成功後維持 PAUSED 且不送 resume，待使用者之後明確按下 resume 才清除意圖並續傳

#### Scenario: 重啟或逾時導致 stale
- **WHEN** 本機 FastAPI 的 `server_instance_id` 改變、工作階段不存在或重連寬限期屆滿
- **THEN** 主程序停止重連、將狀態標為 stale／failed 並通知 renderer 明確重新開始，不自動建立新工作階段

### Requirement: 主程序尾段總數對帳
收到 `STOPPED`（reason `end_of_file`）、任何終止 status，或於重連時由 session summary 得知工作階段已終止時，主程序 MUST 以 `total_chunks` 對帳已接收／已套用的唯一有效 chunk：缺少的尾段 sequence 範圍（最後已套用 sequence+1 至 `total_chunks-1`；尚無 chunk 時為 0 至 `total_chunks-1`）MUST 計入 `missedChunks` 且不得與先前回報的內部 gap 重複計數。主程序 MUST 在 status 設定 `totalChunks`、`missingTailChunks` 與 `incomplete`（完整收到時為 0 與 false）。即使終止 status 遺失或連線乾淨關閉，也 MUST 透過重連與 session summary 或既有 stale 流程判定，MUST NOT 將未收齊尾段的工作階段顯示為完整播畢。

#### Scenario: 最後一個 chunk 在 in-flight 遺失
- **WHEN** 主程序已套用 sequence 0–78，sequence 79 已交給傳送層但未收到即斷線，於寬限期內以新 ticket 重連並由 session summary 得知 `STOPPED`／`end_of_file` 且 `total_chunks=80`
- **THEN** 主程序將缺少的 sequence 79 計入 `missedChunks`、`missingTailChunks=1`、`incomplete=true`，不重播或偽造 sequence 79，波形與監控顯示尾段不完整

#### Scenario: 多個尾段 chunk 或代理清理造成截斷
- **WHEN** 主程序只套用 sequence 0–75，`total_chunks=80`，之後收到終止 status（或由摘要確認已終止）而 sequence 76–79 未送達
- **THEN** 缺少的 4 筆尾段計入 `missedChunks`、`missingTailChunks=4`、`incomplete=true`，不將工作階段顯示為完整播畢

#### Scenario: 完整 80 chunks 不誤報
- **WHEN** 主程序依序收到 sequence 0–79 且 `total_chunks=80` 後收到 `STOPPED`／`end_of_file`
- **THEN** `missingTailChunks=0`、`incomplete=false`，`missedChunks` 不因終止對帳增加

#### Scenario: 終止 status 遺失但尾段完整
- **WHEN** 主程序已收到 sequence 0–79，但 `STOPPED` status 未送達即斷線，重連查詢 summary 得 `STOPPED`／`end_of_file` 與 `total_chunks=80`
- **THEN** 對帳確認完整、`missingTailChunks=0`、`incomplete=false`，且不重新播放或重複套用任何 chunk

### Requirement: WebSocket 與代理佇列容量有界
伺服器每工作階段 chunk 佇列 MUST 僅含固定容量環形緩衝（預設 32 chunks）與至多 1 個 in-flight chunk，MUST NOT 建立無界應用層 WebSocket outbound queue；控制訊框固定上限，status 僅保留最新合併快照。主程序送往 renderer 的待遞送 chunk 佇列 MUST 有固定上限（預設 32 chunks），滿載時丟棄最舊未遞送 chunk、更新 `proxyDroppedChunks`／`proxyDroppedSamples` 並使後續 sequence 形成缺口計入 missed，不得無限累積。Stop／FAILED／終止清理／新 session MUST 清空並釋放所有發送與代理佇列。

#### Scenario: 慢速消費者使伺服器發送有界
- **WHEN** 測試注入停滯或慢速消費端，使生產者寫入超過容量且發送停滯
- **THEN** 伺服器僅有環形緩衝與至多 1 個 in-flight chunk，緩衝以 drop-oldest 溢位並更新 dropped 統計／sequence 缺口，不建立無界 outbound queue；傳送超過 5 秒逾時則視為斷線轉 PAUSED 並清理，記憶體與佇列固定有界

#### Scenario: 慢速 renderer 代理佇列有界
- **WHEN** 注入停滯的 renderer 遞送，使主程序待遞送 chunk 超過 32 個上限
- **THEN** 主程序丟棄最舊未遞送 chunk、保留最新有效序列、更新 `proxyDroppedChunks`／`proxyDroppedSamples`，之後送達 renderer 的 sequence 缺口計入 missed 並觸發 UI 斷開警示，佇列與記憶體不超過上限

#### Scenario: Stop 清空發送與代理佇列
- **WHEN** 環形緩衝與主程序待遞送佇列仍有 chunk 時收到 stop
- **THEN** 終止狀態送出後兩端佇列皆清空為 0、相關樣本參考釋放、不再遞送任何 chunk 或延遲事件

### Requirement: DSP 工作階段與二進位封包
本機串流服務 SHALL 提供需 Bearer token 的 `/api/v1/eeg/stream/dsp/sessions`、`/{id}/chunks` 與刪除端點，對 causal IIR 契約維持 stateful 濾波並回傳二進位封包（timestamp、ready、probs、wave）及 `X-DSP-*` headers。Electron 主程序 SHALL 代理建立／chunk／刪除、解碼並驗證封包與 headers；renderer MUST 僅透過 allowlist IPC 呼叫，不得接觸 URL、Token 或網路。

#### Scenario: DSP chunk 二進位代理
- **WHEN** renderer 透過 allowlist IPC 建立 DSP 工作階段並送出 chunk
- **THEN** 主程序送 authenticated 請求、解碼 binary packet，回傳 ready／shape／probs／totalSamples／resetForGap，且 renderer 原始碼無 fetch 或服務 URL

#### Scenario: DSP 請求認證與參數驗證
- **WHEN** 未帶有效 Bearer token、session id 或 samples 形狀／數值無效
- **THEN** 服務或 IPC 以結構化錯誤拒絕，不建立或變更 DSP 狀態

### Requirement: IPC 允許清單與主程序信任邊界
Renderer MUST 僅透過 preload contextBridge 暴露的固定 `window.mia.eegStream` API 呼叫 start／pause／resume／stop／setSpeed／getStatus 與訂閱 chunk／status；新 invoke 與 event 頻道 MUST 加入 `src/shared/channels.ts` 的凍結允許清單，preload MUST 拒絕非允許清單頻道、IPC handler MUST 只接受受信任應用程式內容並驗證參數。MUST NOT 暴露動態頻道、任意 URL、檔案路徑、本機服務埠或設定 Token 的方法。

#### Scenario: 允許的串流操作
- **WHEN** renderer 透過 `window.mia.eegStream` 呼叫 start、pause、resume、stop、setSpeed
- **THEN** 主程序驗證參數與受信任 sender 後代理至本機服務，回傳 typed `Result`，訂閱事件僅來自允許清單頻道

#### Scenario: 未信任 sender 被拒絕
- **WHEN** 非應用程式受信任內容嘗試呼叫串流 IPC 頻道
- **THEN** 主程序回傳 `UNTRUSTED_SENDER` 錯誤，不呼叫本機服務、不改變工作階段

#### Scenario: 動態或未允許頻道被拒絕
- **WHEN** renderer 嘗試透過 bridge 使用不在允許清單的頻道或請求任意路徑／URL
- **THEN** bridge 不轉送該呼叫，主程序不執行任何網路或檔案操作

### Requirement: CSP、renderer 無直接網路與憑證隔離
正式建置的 Content-Security-Policy MUST 維持包含 `connect-src 'self'`，MUST NOT 為本機串流放寬為 `ws:`、`http://127.0.0.1` 或任意來源。Renderer MUST NOT 直接建立 WebSocket、fetch 本機 FastAPI、取得服務 URL／埠／API Token／ticket，亦不得啟動 Python 子程序；所有網路與子程序操作 MUST 留在主程序。

#### Scenario: 正式 CSP 不變
- **WHEN** 建置並啟動正式 Electron App 或執行 CSP 單元測試
- **THEN** 回應標頭與 meta CSP 仍只允許 `connect-src 'self'`，沒有 loopback 或 WebSocket 來源例外

#### Scenario: renderer 無憑證與直接連線能力
- **WHEN** 檢查 preload 暴露的 API、renderer 全域物件與 IPC payload
- **THEN** 不存在本機 FastAPI URL、埠、Token、ticket、WebSocket 建構子呼叫或 Python spawn 能力

#### Scenario: renderer 直連被阻擋
- **WHEN** renderer 嘗試直接 fetch 或 WebSocket 連線至本機 FastAPI 位址
- **THEN** 連線被 CSP 或缺乏位址與憑證阻止，不影響主程序代理的合法串流

### Requirement: 本機隔離與遠端傳輸治理邊界
本 change 的串流服務與主程序代理 MUST 僅允許本機 destination 與 loopback 連線，MUST 拒絕非 `local` 的串流 destination、遠端 URL 或外部網路傳輸。內建 fixture MUST 標示為本機內建 T0 資源而非已核准外部資料集，且不得接受呼叫端指定任意檔案路徑。既有遠端 `/api/v1/eeg/analyze` 的 `MIA_REQUIRE_REMOTE_TRANSFER_GATE` 與 `remote_transfer` gate MUST 維持不變，未核准或缺少綁定標頭時仍拒絕。

#### Scenario: 串流拒絕遠端 destination
- **WHEN** 建立工作階段或設定要求 destination 為 `remote`、`x570`、URL 或其他非本機值
- **THEN** 請求被拒絕且不建立 WebSocket、不傳送任何樣本

#### Scenario: 既有遠端分析 gate 不退化
- **WHEN** 設定 `MIA_REQUIRE_REMOTE_TRANSFER_GATE=1` 後呼叫遠端 `/api/v1/eeg/analyze`，未帶資料集／版本／request-id 標頭或 `remote_transfer` 未核准
- **THEN** 仍回傳 HTTP 403 且不執行分析；具備核准資料集與必要標頭時維持原有允許流程

#### Scenario: fixture 不冒充已核准資料集
- **WHEN** 檢查 fixture 工作階段描述與 chunk
- **THEN** 明確標示來源種類為內建 fixture 並綁定固定版本與 SHA-256，不宣稱具有外部資料集 manifest 或 remote_transfer 核准，也不接受外部檔案路徑

### Requirement: 監控資料與不洩漏的結構化日誌
主程序 MUST 維護並透過狀態事件提供連線狀態、工作階段狀態、速度、最後 sequence、已接收 chunk／樣本數、伺服器 droppedChunks／droppedSamples、主程序 proxyDroppedChunks／proxyDroppedSamples、missed／duplicate 計數與依 `received_timestamp` 計算的延遲。日誌僅含結構化中繼資料（session_id、stream_id、request_id、state、sequence 範圍、計數、延遲、錯誤碼）；MUST NOT 記錄原始 EEG 樣本值、檔案內容、API Token、ticket、Authorization、Origin 或 WebSocket subprotocol 完整 header 值。

#### Scenario: 狀態與監控更新
- **WHEN** 串流進行、發生序列缺口、緩衝溢位、代理丟棄、重連或停止
- **THEN** 主程序狀態事件反映最新連線／工作階段狀態、sequence、dropped／proxyDropped／missed／duplicate 計數與延遲毫秒值，且不包含樣本矩陣或憑證

#### Scenario: 認證失敗日誌不洩漏秘密
- **WHEN** 以錯誤 Token、錯誤 Origin 或 ticket 嘗試認證並啟用日誌擷取
- **THEN** 日誌僅記錄失敗事件、錯誤碼與非秘密識別資訊，輸出中不出現送出的 Token、ticket、Authorization、Origin 或 Sec-WebSocket-Protocol 完整 header 值

#### Scenario: 串流期間日誌不含 EEG 原始內容
- **WHEN** 完成一次 fixture 串流並檢查主程序與 FastAPI 日誌
- **THEN** 日誌不含任何樣本數值陣列或原始 EDF 內容，且包含足以追蹤 session／request／sequence 的結構化欄位
