# EEG 即時串流基礎（add-eeg-streaming-foundation）

本文件記錄 MIA 第一個可執行的本機即時 EEG 串流垂直切片：內建 fixture EDF 重播 → 有界 NumPy 環形緩衝區 → 僅 loopback 的本機 FastAPI WebSocket → Electron 主程序代理 → 允許清單 IPC → React 即時多通道波形。介面與文件使用繁體中文；結構與規格關鍵字沿用 OpenSpec 的英文 capability／欄位名稱。

## 1. 範圍與非目標

**包含：**

- 唯讀內建 `fixture.edf` 重播來源（不經 API 接受任意檔案路徑）。
- 固定 125 ms 名目切塊、sequence／sample index、來源訊號時間與接收時間、必要 chunk schema。
- 每工作階段固定容量 NumPy 環形緩衝區與 drop-oldest 溢位策略。
- 本機工作階段狀態機、命令冪等、暫停／續傳、斷線自動暫停與同工作階段重連、逾時清理、FastAPI 重啟 stale。
- 僅綁定 `127.0.0.1` 的本機 FastAPI 串流服務、stdin 隨機 Token、單次 ticket、固定 `Origin` 與 `mia.v1` subprotocol。
- Electron 主程序有界代理、固定 IPC 允許清單與 React 即時面板。
- 既有離線 EEG／遠端分析治理／CSP 非回歸。

**明確不包含（最初 foundation change 範圍）：** ML 模型、訓練、推論、DSP／濾波／重取樣、epoch／睡眠分期、癲癇偵測、Sleep-EDF／CHB-MIT onboarding、x570／遠端部署、裝置 adapter、MNE-LSL／Redis／Kafka／ONNX、打包 Python／`.venv`、放寬正式 CSP 或讓 renderer 直接網路連線。後續已擴充研究性 ONNX 串流推論與 bundled Python runtime（見 §12）；其他項目仍維持後續範圍。

## 2. 重播來源與 fixture

- 檔案：開發模式 `tests/fixtures/eeg/fixture.edf`（並同步一份於 `backend/fixtures/fixture.edf` 供 `extraResources` 打包）；打包版 `resources/backend/fixtures/fixture.edf`。
- 格式：EDF+C，4 通道 `Fz`、`Cz`、`Pz`、`Oz`，取樣率 256 Hz，2560 samples，長度 10 秒，錄製起始時間 `2026-01-15T08:30:00+00:00`。
- SHA-256：`8536b48dcb7c5d2c5131b2e42a175a90f5760458d495f7db00e33306f124ceee`。
- 載入：主程序透過 `MIA_STREAM_FIXTURE_PATH` 指定內建 fixture 路徑；本機 FastAPI 以 MNE `read_raw_edf(preload=True)` 讀取後依既有 EEG 慣例 `× 1e6` 轉為 µV 唯讀 NumPy float64 陣列；不濾波、不重取樣、不量化、不改寫來源檔。
- fail closed：檔案缺失、無法讀取、空檔、SHA-256 不符、MNE 讀取失敗或中繼資料（4 通道順序、256 Hz、2560 samples、10 秒、起始時間）不符時，建立工作階段失敗並回傳可讀錯誤碼／訊息，不建立部分工作階段、不產生任何 chunk，服務維持可用。
- 內建 fixture 是 T0 合成測試資產，標示 `internal_fixture: true`、`has_external_manifest: false`、`remote_transfer_approved: false`；不建立或宣稱任何 `datasets/manifests`、approval 或 lockfile 核准。

### 切塊與索引

- 名目窗 125 ms：`chunk_size = max(1, round(sampling_rate × 0.125))`；fixture 為 32 samples。
- `total_chunks = ceil(sample_count / chunk_size)`＝80；`total_samples`＝2560。
- `sequence` 自 0 單調遞增；`first_sample_index = sequence × chunk_size`；`sample_count` 為實際樣本數（尾段不足時只放實際樣本，不補值、不拉伸）。
- 尾段不足名目窗時 `quality_flags` 含 `partial_chunk`；最後一塊（含剛好滿塊）含 `end_of_stream`；正常旗標為 `["ok"]`。
- `stream_id` 於工作階段建立時產生一次，pause／resume／重連不變；sequence 與 sample index 不因 pause／resume／重連重置。

### Chunk 必要欄位與單位

每個 server→main `chunk` 為 JSON text frame，包含：

| 欄位 | 說明／單位 |
| --- | --- |
| `type` | `"chunk"` |
| `session_id`、`stream_id`、`request_id`、`dataset_id`、`dataset_version` | 工作階段綁定字串；fixture 為 `mia-eeg-fixture`／`1.0.0` |
| `sequence` | 整數，`0..total_chunks-1` |
| `first_sample_index` | 整數，此 chunk 首樣本在錄音中的 0 起算索引 |
| `signal_timestamp` | 來源訊號 UTC ISO 8601 微秒字串 |
| `received_timestamp` | 伺服器寫入環形緩衝區時的牆鐘 UTC ISO 8601 微秒字串 |
| `sampling_rate` | 256.0 Hz（有限數值） |
| `sample_period_ns` | `round(1e9 / sampling_rate)`＝3,906,250 ns |
| `channels` | 非空字串陣列，順序 `Fz`、`Cz`、`Pz`、`Oz` |
| `sample_count` | 整數，`samples` 每列長度 |
| `unit` | `µV` |
| `source_node_id` | `local-replay` |
| `quality_flags` | 字串陣列，如 `["ok"]`、`["ok","partial_chunk","end_of_stream"]` |
| `processing_version` | `mia-eeg-stream-foundation-1.0.0` |
| `samples` | 二維數值陣列 `channels.length × sample_count`，µV 浮點數，軸順序與 `channels` 一致 |

### 時間語意

- `signal_timestamp` 是來源訊號時間：EDF `meas_date` 加上 `first_sample_index / sampling_rate`，以樣本索引與 256 Hz 計算，不使用 `received_timestamp` 累加，因此不會漂移，也不受播放速度、暫停或重連影響。fixture `first_sample_index=32` 對應 `2026-01-15T08:30:00.125000Z`，`first_sample_index=2528`（sequence 79）對應 `2026-01-15T08:30:09.875000Z`。
- `received_timestamp` 是伺服器把 chunk 寫入緩衝區時的 UTC 牆鐘時間，僅用於傳輸延遲與接收觀測；重播速度或暫停只改變此欄位。
- 主程序以 `received_timestamp` 與本機收到時間差計算延遲（同機牆鐘，負值夾為 0 並記錄異常）。

### 速度規則

- 預設速度 1.0；API 僅接受 0.25–8.0 的有限數值；拒絕 `0`、負數、NaN、Infinity、大於 8、字串、布林與缺值，且不改變目前速度或狀態。
- 速度只改變相鄰 chunk 的牆鐘節奏：名目間隔 `0.125 s / speed`；最後一塊後不再排程。
- `sampling_rate`、`sample_period_ns`、`signal_timestamp`、`first_sample_index`、`sequence`、`samples` 全由來源樣本與索引決定，不因速度改變。速度命令於下一塊生效；RUNNING 與 PAUSED 皆可設定，PAUSED 時只儲存新速度，resume 後套用。
- UI 提供 0.5×、1×、2×、4×；波形時間軸仍依樣本索引／256 Hz 定位，不以牆鐘壓縮或拉伸。

## 3. 有界 NumPy 環形緩衝區與 drop-oldest

- 每個工作階段配置固定容量的 NumPy 環形緩衝區（預設 32 個未發送 chunk；測試可覆寫容量）。內部預配置固定 shape 的 `float64` 樣本陣列與固定長度 metadata 陣列（sequence、first_sample_index、sample_count、時間字串、品質旗標），不隨串流長度擴張或重新配置。
- 消費者開始傳送前先自環形緩衝區 `pop_front` 取得 chunk，該 chunk 成為單一 in-flight chunk，不在環形緩衝區內；因此溢位不可能覆寫已送出或 in-flight 的 chunk。
- 環形緩衝區已滿而寫入新 chunk 時採 **drop-oldest**：丟棄最舊且尚未開始傳送的 chunk，保留最新 chunk，不阻塞來源；sequence 在寫入前配發，消費者因此看到序號缺口。
- 統計欄位：`dropped_chunks`、`dropped_samples`（被丟棄 chunk 樣本數總和）、`last_dropped_first_sequence`／`last_dropped_last_sequence`（最後一段連續丟棄範圍；連續丟棄會延伸同一範圍，非連續則重新起算）。
- 不重排、不重用序號、不混入被丟棄樣本；未溢位時 `dropped_chunks=0`、`dropped_samples=0` 且序列連續。
- 停止、失敗或清理時清空緩衝區、將儲存樣本歸零並釋放 NumPy 陣列參考；釋放後再寫入被拒絕（`RingBufferReleased`）。清理可重複執行。

### 慢速消費者注入測試

- 測試可直接以 `replay_into_ring` 在 10 秒 fixture 上不等待地推入全部 80 個 chunk，或不提供消費者／以縮小容量模擬暫停的慢速消費端，確定性觸發溢位：容量 4 時 dropped 76 chunks／2432 samples、保留 sequence 76–79。
- API 測試以相同的可注入慢速消費者（透過 app registry 的工作階段與假時鐘）在 fixture 上觸發溢位，再以新 ticket 重連與 resume，觀察 sequence 缺口 76–79、`dropped_chunks`／`dropped_samples` 與終止 status；不需真實等待 10 秒。
- 伺服器另有每工作階段有界控制 outbox（16 幀上限；`status` 僅保留最新合併快照）與單一 in-flight chunk；發送停滯 5 秒（可設定）視為斷線，Stop／FAILED 清空發送佇列。

## 4. 工作階段狀態機、命令與重連

### 狀態

`CREATED → READY|FAILED`、`READY → RUNNING|STOPPED|FAILED`、`RUNNING → PAUSED|STOPPED|FAILED`、`PAUSED → RUNNING|STOPPED|FAILED`；`STOPPED`、`FAILED` 為終止狀態，不得再轉移。建立成功後描述回傳 `READY`，`total_chunks=80`、`total_samples=2560`；最後一塊送出後轉 `STOPPED`（reason `end_of_file`），送出含 totals 與 `last_emitted_sequence=79` 的終止 status 後正常關閉 WebSocket。

### 綁定與建立請求

`POST /api/v1/eeg/stream/sessions` body 嚴格只接受：

```json
{
  "request_id": "<uuid>",
  "source_kind": "fixture",
  "dataset_id": "mia-eeg-fixture",
  "dataset_version": "1.0.0",
  "destination": "local"
}
```

未知欄位、檔案路徑、非 UUID `request_id`、未知 source／dataset／version、任何非 `local` destination（含 `remote`、`x570`、URL）皆拒絕且不建立部分資源。相同 `request_id` 與相同綁定重送回傳同一工作階段（同一 `session_id`／`stream_id`，不重建緩衝區）；相同 `request_id` 不同綁定回 HTTP 409 `BINDING_CONFLICT`。

### 命令與冪等

所有命令帶 `command_id`（1–128 字元）與目前連線所屬 `session_id`；伺服器快取近期結果（每工作階段上限 128 筆、TTL 5 分鐘），同一 `command_id` 重送回傳原結果，不再推進游標或套用狀態。狀態型重複命令亦冪等：RUNNING 的 `start`、PAUSED 的 `pause`、RUNNING 的 `resume`、終止狀態的 `stop` 回傳成功目前狀態；READY 的 `pause`／`resume`、PAUSED 的 `start`、終止狀態的 `start`／`resume`／`pause` 回 `COMMAND_REJECTED` 且狀態不變。`set_speed` 僅允許 RUNNING／PAUSED；無效值回 `INVALID_SPEED`，不改狀態或速度。

### Pause／Resume

- Pause 先停止接受新排程；若目前有 in-flight chunk，待該完整 chunk 送出完成後才轉 `PAUSED`（reason `user`）並送出 ack，ack 帶 `last_emitted_sequence` 與 `next_sequence`（佇列中最舊未送序列）。ack 後不再送出新 chunk，直到 resume。
- Pause 前已產生但未送出的 chunk 保留在環形緩衝區，不丟棄、不重排、不改寫 sequence。
- Resume 先依序續送未送緩衝 chunk，再恢復來源生產；不因牆鐘暫停而補播「應產生」的 chunk，樣本索引／訊號時間保持連續。只有環形緩衝區溢位導致的 sequence 缺口會計入 dropped。

### 斷線與重連

- WebSocket 非預期關閉時 RUNNING 自動轉 `PAUSED`（reason `disconnected`），停止生產與發送，保留工作階段、來源游標、未送緩衝與 sequence；已交給傳送層的 in-flight chunk 視為已發出（at-most-once），不重送，主程序由 sequence 缺口計入 `missedChunks`。
- 30 秒寬限期內以新單次 ticket 重連同一工作階段，重連成功後仍為 `PAUSED`，只有明確 `resume` 才續傳，不從頭重播、不重送已送 sequence。
- 寬限期屆滿轉 `STOPPED`（reason `disconnect_timeout`）：取消計時器、清空並釋放緩衝區與 ticket、移除 WebSocket 參考，保留 tombstone 30 秒後自 registry 移除。
- READY 30 秒內未連線轉 `STOPPED`（`ready_timeout`）；PAUSED 且連線閒置 10 分鐘轉 `STOPPED`（`paused_timeout`）；STOPPED／FAILED tombstone 30 秒後移除。所有 status 與 tombstone 摘要都帶 `total_chunks`／`total_samples`；終止 status 與摘要帶 `last_emitted_sequence` 與 `next_sequence`；摘要與 status 永不包含樣本矩陣。
- 每次 FastAPI 啟動產生新的 `server_instance_id` 與新 Token；工作階段、sequence、ticket、命令快取僅存在記憶體。重啟後舊 `session_id` 查詢／申請 ticket 回 404 `STALE_SESSION`，舊 ticket 握手被拒絕，不產生任何 chunk；主程序將舊工作階段標為 stale／failed 並要求使用者明確重新開始，不自動建立新工作階段或從 index 0 重播。

## 5. 本機 FastAPI 端點、Token、ticket 與安全邊界

### 生命週期與 Token

- 獨立本機 FastAPI app factory：`backend/streaming/app.py`；入口：`backend/streaming/server.py`（`python -u -m backend.streaming.server --host 127.0.0.1 --port <動態埠>`）。
- 僅接受 `127.0.0.1` 綁定；任何其他 host（`0.0.0.0`、IPv6 任意位址、遠端介面）啟動前即以非 0 結束，不開放非 loopback 監聽，也不列印任何秘密。
- API Token：主程序每次啟動子程序以 CSPRNG 產生 32 bytes（base64url），只透過 stdin 第一行傳入；子程序只存記憶體，所有 `/api/v1/eeg/stream/*` HTTP 端點要求 `Authorization: Bearer <token>` 並以常數時間 `hmac.compare_digest` 比對。Token 不寫入命令列、環境變數、設定檔、URL、query、renderer、IPC、錯誤訊息或日誌。
- stdin 生命線：Token 讀取後主程序保持 stdin pipe 開啟；子程序背景執行緒監控 EOF。父程序消失（pipe 關閉）時子程序停止接受新工作、清理所有工作階段、關閉 WebSocket、釋放埠並於 1 秒內退出（必要時強制退出）；啟動時 stdin 立即 EOF 或 Token 格式錯誤以非 0 結束。

### HTTP 端點

| 方法與路徑 | 認證 | 用途 |
| --- | --- | --- |
| `GET /health` | 不需 Token | 回傳 `{status, service, version, server_instance_id}`；不含秘密 |
| `POST /api/v1/eeg/stream/sessions` | Bearer Token | 建立工作階段（嚴格驗證、request_id 冪等／409 衝突、來源錯誤 422） |
| `GET /api/v1/eeg/stream/sessions/{session_id}` | Bearer Token | 摘要：`state`、`reason`、`total_chunks`、`total_samples`、`next_sequence`、`last_emitted_sequence`、dropped／in_flight 等；不含樣本 |
| `POST /api/v1/eeg/stream/sessions/{session_id}/ticket` | Bearer Token | 簽發 15 秒 TTL 單次 WebSocket ticket（只回傳一次明文，伺服器只存 SHA-256 摘要） |
| `DELETE /api/v1/eeg/stream/sessions/{session_id}` | Bearer Token | 停止／清理（冪等備援路徑） |
| `WS /api/v1/eeg/stream/sessions/{session_id}/ws` | Origin＋subprotocol ticket | 命令與資料雙向串流 |

### Ticket、Origin 與 WebSocket 握手

- 每次跑 `POST .../ticket` 取得短效（TTL 15 秒）單次 ticket，綁定 `session_id`、`server_instance_id` 與用途；消耗為原子操作，重複／過期／跨工作階段／伺服器重啟前的 ticket 皆被拒絕。
- URL 僅含非秘密 `session_id`，不得含 Token 或 ticket；ticket 經 `Sec-WebSocket-Protocol` 的 `mia-ticket.<ticket>` 與 `mia.v1` 傳遞（例如協議清單 `mia.v1, mia-ticket.<ticket>`）。
- 伺服器要求 `Origin` 精確等於固定非秘密值 `mia-electron-main://eeg-stream`；缺失或任何其他值（含瀏覽器網頁 origin）在升級前拒絕。
- 成功握手只接受並回覆 subprotocol `mia.v1`；MUST NOT 回傳 `mia-ticket.*` 或 ticket；拒絕握手不送任何資料。
- 同一工作階段同一時間最多一條已認證 WebSocket 消費者連線；第二條並行連線即使持有效 ticket 也被拒絕，不影響第一條連線。
- WebSocket 訊息：
  - server→main：`chunk`、`status`、`ack`、`error`、`heartbeat_ack`。
  - main→server：`command`（`type:"command"`、`command_id`、`session_id`、`action`: `start`／`pause`／`resume`／`stop`／`set_speed`，`set_speed` 附 `speed`）、`heartbeat`（`type:"heartbeat"`、`session_id`）。
  - 嚴格 schema：未知欄位、未知型別、缺 `command_id`、超過 16 KiB 控制訊框、`session_id` 不符皆拒絕；畸形 JSON 回傳結構化 `error`（`MALFORMED_FRAME`、`UNSUPPORTED_FRAME`、`INVALID_COMMAND`、`SESSION_MISMATCH`、`INVALID_SPEED`、`FRAME_TOO_LARGE` 等），非法命令不轉移狀態或改速度。

### 錯誤碼與 HTTP 狀態

- `401 UNAUTHORIZED`：缺少／格式錯誤／錯誤 Bearer Token；不建立或修改任何資源。
- `422 VALIDATION_ERROR`／`UNSUPPORTED_DESTINATION`／`UNSUPPORTED_SOURCE`／`UNSUPPORTED_DATASET`／`UNSUPPORTED_VERSION`／`INVALID_REQUEST_ID`：建立請求驗證失敗。
- `422 FIXTURE_MISSING`／`FIXTURE_UNREADABLE`／`FIXTURE_CHECKSUM_MISMATCH`／`FIXTURE_INVALID`：來源不可用；工作階段不建立。
- `409 BINDING_CONFLICT`：相同 `request_id` 不同綁定；`409 SESSION_TERMINATED`：已終止工作階段申請 ticket。
- `404 STALE_SESSION`：未知、已移除或伺服器重啟前的工作階段。
- WebSocket 命令錯誤：`COMMAND_REJECTED`、`INVALID_COMMAND`、`SESSION_MISMATCH`、`INVALID_SPEED`、`MALFORMED_FRAME`、`UNSUPPORTED_FRAME`、`FRAME_TOO_LARGE`。

### 有界佇列

- 伺服器每工作階段 chunk 佇列只有固定容量環形緩衝區（預設 32 chunks）加上至多 1 個 in-flight chunk，沒有無界應用層 outbound queue。
- 控制訊框有固定上限（16 幀）；`status` 僅保留最新合併快照，不逐筆堆積。
- 發送停滯超過 5 秒（可設定）視為斷線，轉 PAUSED／清理；Stop／FAILED 清空發送佇列與緩衝區。
- 主程序送往 renderer 另有固定 32-chunk 待遞送佇列，滿載 drop-oldest 並更新 `proxyDroppedChunks`／`proxyDroppedSamples`，後續送達 renderer 的 sequence 缺口計入 missed 並使波形斷開。

### 日誌、隱私與治理邊界

- FastAPI／uvicorn access log 停用；應用日誌僅記錄結構化非秘密欄位（`session_id`、`stream_id`、`request_id`、狀態、reason、sequence 範圍、計數、延遲、錯誤碼事件）。
- 日誌與錯誤回應不含 API Token、ticket、完整 `Authorization`／`Origin`／`Sec-WebSocket-Protocol` header 值、樣本矩陣或 EDF 內容。
- 串流僅允許 `local` destination 與 loopback；拒絕 `remote`、`x570`、URL 或其他非本機 destination，主程序不提供遠端串流開關。
- 既有遠端 `/api/v1/eeg/analyze` 與 `_enforce_remote_transfer_gate` 不變：`MIA_REQUIRE_REMOTE_TRANSFER_GATE=1` 下缺 `X-MIA-Dataset-Id`／`X-MIA-Dataset-Version`／`X-MIA-Request-Id` 或 `remote_transfer` 未核准仍回 403，已核准資料集流程維持運作。
- 正式 CSP 維持 `connect-src 'self'`；renderer 不直接建立 WebSocket／fetch 本機 FastAPI／spawn Python，不取得 URL、埠、Token 或 ticket。

## 6. 開發與測試

### 開發環境

- 需要專案 `.venv`（Python 3.11、FastAPI、Starlette、uvicorn、websockets、NumPy、MNE、pytest）。本 change 不新增 npm 或 Python runtime 套件。
- 開發模式主程序以 `resolvePython` 優先序（設定 `pythonPath` → `MIA_PYTHON` → 專案 `.venv` → PATH）解析解譯器；未進行首次即時串流操作前不啟動子程序。
- 手動啟動本機串流服務僅供診斷（正式由主程序管理）：

```bash
TOKEN=$(python3 -c "import base64,os;print(base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip('='))")
MIA_STREAM_FIXTURE_PATH="$PWD/backend/fixtures/fixture.edf" \
  .venv/bin/python -u -m backend.streaming.server --host 127.0.0.1 --port 8765 <<<"$TOKEN"
```

（實際主程序會保持 stdin pipe 開啟並在關閉時先停 session 再 SIGTERM／SIGKILL；stdin 關閉會使子程序自行清理退出。）

### 驗證命令

```bash
.venv/bin/python -m pytest backend/tests/test_eeg_stream_replay.py -q
.venv/bin/python -m pytest backend/tests/test_eeg_stream_session.py -q
.venv/bin/python -m pytest backend/tests/test_eeg_stream_api.py backend/tests/test_remote_transfer.py -q
npm run typecheck
npx vitest run tests/unit/preload-bridge.test.ts tests/unit/security.test.ts
npx vitest run tests/unit/eeg-stream-service.test.ts
npx vitest run tests/unit/eeg-stream-client.test.ts
npx vitest run tests/integration/eeg-stream.test.ts
npx vitest run tests/unit/ipc-handlers.test.ts tests/unit/eeg-stream-service.test.ts tests/integration/eeg-stream.test.ts
npx vitest run tests/renderer/eeg-stream.test.tsx
npx vitest run tests/unit/security.test.ts tests/renderer/eeg-stream.test.tsx \
  tests/renderer/eeg.test.tsx tests/renderer/eeg-draw.test.ts tests/renderer/eeg-store.test.ts \
  tests/integration/eeg-ipc.test.ts
npm run build && npm run test:e2e
```

### 已知限制

- 僅支援本機單機、單一 FastAPI worker 與 loopback `127.0.0.1`；不支援遠端／x570 streaming、TLS/WSS、裝置 adapter、Sleep-EDF／CHB-MIT 或雲端上傳。研究性 ONNX 推論見 §12。
- 封裝版優先使用 `resources/python` bundled runtime（見 §12.3）；找不到 bundled 或本機 Python／必要套件時，只顯示清楚的不可用原因，不啟動子程序或埠，既有離線 EEG 仍可用。
- 傳輸格式為 JSON text chunk（4 通道 × 32 樣本），以 fixture 頻率驗證；高通道／高頻未來需另案評估二進位格式。
- drop-oldest 以低延遲與最新資料優先，可能造成 sequence 缺口並漏掉短暫事件；in-flight chunk 遺失以 at-most-once 呈現為 missed，不重播。
- 重啟／逾時會遺失記憶體工作階段，需使用者明確重新開始。

## 7. 操作步驟

### 7.1 本機開發模式（需 `.venv`）

1. 確認專案 `.venv` 存在且包含 FastAPI、uvicorn、NumPy、MNE、pytest：
   `.venv/bin/python -c "import fastapi, uvicorn, numpy, mne, pytest"`。
2. 啟動開發版應用程式：`npm run dev`（或先 `npm run build` 後 `npm start`）。主程序在尚未操作即時串流前不會啟動本機 FastAPI 子程序。
3. 在導覽列選擇「EEG」（導覽維持「EEG」，主區域為 EEG 工作台），預設顯示「檔案檢視」頁籤；切至「即時串流」頁籤操作串流面板（面板與頁籤持續標示「模擬資料」、內建 fixture 重播而非裝置擷取）。既有離線 EEG 檔案開啟、波形、通道、時間軸與 PSD 於檔案檢視照常使用，切換頁籤不中斷或重置進行中的串流。
4. 按「開始」：主程序延遲啟動本機 `.venv` FastAPI 子程序（`127.0.0.1` 動態埠、stdin 隨機 Token）、建立 fixture 工作階段、申請單次 ticket，並以實際 Electron runtime 內建 WebSocket（`Origin: mia-electron-main://eeg-stream`、subprotocol `mia.v1`＋`mia-ticket.<ticket>`）連線後送出 `start`。面板顯示連線中→就緒→播放中。
5. 播放中可選速度 0.5×／1×／2×／4×（僅改變發送節奏，不改變波形時間軸或訊號時間）。按「暫停」後伺服器等待目前 in-flight 完整 chunk 完成才回 ack，未送出緩衝保留；按「繼續」先續送緩衝再恢復生產，不補播。按「停止」進入 `STOPPED`（reason `user`）並清空佇列/緩衝；可再次按「開始」建立新工作階段。
6. 監控列顯示連線、工作階段、速度、延遲（ms）、最後 sequence、已接收 chunks／樣本、`totalChunks`／`totalSamples`、`missingTailChunks`、`incomplete`、伺服器 `droppedChunks`／`droppedSamples`、代理 `proxyDroppedChunks`／`proxyDroppedSamples`、`missedChunks`／`duplicateChunks` 與暫停意圖。任何缺口／丟棄會顯示警示，canvas 於缺口邊界中斷波形並標示「缺口」。
7. 關閉應用程式時，主程序先停止工作階段／關閉 WebSocket，再送 SIGTERM（逾時 SIGKILL）終止本機 FastAPI 子程序；不遺留孤兒行程。若父程序消失使 stdin EOF，子程序自行清理並於 1 秒內退出。

### 7.2 封裝模式（資源與環境前提）

- `electron-builder.yml` 的 `extraResources` 帶入完整 `backend/streaming/`（排除 `__pycache__`／`.pyc`）與 `backend/fixtures/fixture.edf`，以及 `build/bundled-python` → `resources/python`（排除 `__pycache__`／`.pyc`／`.DS_Store`）；`files` 仍只有 `out/**/*` 與 `package.json`，不打包 `.venv`。
- 打包版只從 `resources/backend/...` 讀取串流模組與內建 fixture；Python 解譯器優先序為設定 `pythonPath` → `MIA_PYTHON` → bundled（`MIA_BUNDLED_PYTHON` 或 `resources/python/bin/python3`／Windows `python.exe`）→ 工作區 `.venv` → PATH。若找不到 bundled 或本機可用 Python／必要套件，主程序在配置埠與啟動子程序前即回報清楚的「缺少 Python 執行環境／必要套件」錯誤，面板顯示不可用原因與安裝指引，不建立工作階段，既有離線 EEG 仍可使用。
- 打包指令（`package`／`dist:mac*`）會先執行 `npm run python:bundle`（`scripts/prepare-bundled-python.sh`），以 `backend/requirements-bundled.txt` 準備 standalone runtime（FastAPI／uvicorn／MNE／NumPy／SciPy／h5py／onnxruntime／pyarrow 等）。

### 7.3 本機串流 E2E（`.venv` 前提）

- `tests/e2e/run-e2e.mjs` 以 built app（Playwright `_electron` headless ozone）搭配真實 `.venv` FastAPI 子程序，覆蓋：完整 80 chunks 四通道波形、Pause／Resume／Stop／Speed、經主程序 IPC 注入 sequence 缺口時 canvas 缺口標記與波形斷開、提前停止的「串流不完整／尾段遺失」警示、監控欄位、停止後無新 chunks、既有離線 EEG 保留，以及關閉應用程式後串流 FastAPI 與 EEG sidecar 子程序皆退出無殘留。
- 前提：專案存在 `.venv/bin/python`（含 FastAPI／MNE 等必要套件）與 `tests/fixtures/eeg/fixture.edf`。執行：`npm run build && npm run test:e2e`。

## 8. 尾段總數對帳規則

- 伺服器工作階段描述、摘要與所有 `status` 均帶 `total_chunks`（fixture 80）與 `total_samples`（2560）；終止 `status` 與摘要另帶 `last_emitted_sequence` 與 `next_sequence`。
- 主程序維護已送出給 renderer 的唯一有效 chunk sequence 集合；重複或過期（sequence ≤ 已收最大值）frames 不會套用第二次並計入 `duplicateChunks`；sequence 大於已收最大值+1 時視為內部缺口，差額加入 `missedChunks`（以 sequence 集合去重，不上限堆積）。
- 收到終止 `status`（任何 `STOPPED`／`FAILED`，含 `end_of_file`）、或因 `server_instance_id` 變更／連線中斷而重連時由 session summary 得知已終止，主程序以 `total_chunks` 對帳：
  - 缺少尾段 sequence 為 `最後已套用 sequence+1 .. total_chunks-1`；若尚無已套用 chunk 則為 `0 .. total_chunks-1`。
  - 缺少尾段計入 `missedChunks`，但使用 sequence 集合去重，不與先前內部 gap 重複計數。
  - 設定 `missingTailChunks` 與 `incomplete`；完整收到 0–79 時 `missingTailChunks=0`、`incomplete=false`。
- 即使終止 `status` 遺失或 WebSocket 僅乾淨關閉，主程序仍會進入重連流程先查 session summary；summary 為終止狀態時完成上述對帳，不建立新 WebSocket、不重播、不偽造尾段。
- Renderer 亦獨立以自身已套用唯一 chunk 數與 `totalChunks` 對帳：終止時若已套用數少於 `totalChunks`，或 `missingTailChunks>0`／`incomplete=true`，面板顯示「串流不完整／尾段遺失」警示與缺少筆數，不顯示完整播畢；缺少尾段不會補畫或插值。

典型情境（皆由測試覆蓋）：

| 情境 | 結果 |
| --- | --- |
| 最後一個 chunk 79 在 in-flight 遺失，重連摘要顯示 `STOPPED`／`end_of_file`、`total_chunks=80` | 已套用 0–78；`missingTailChunks=1`、`missedChunks` 僅加 79 一次、`incomplete=true` |
| 只套用 0–75 後收到終止 status 或摘要終止 | 缺少 76–79：`missingTailChunks=4`、`missedChunks` 加 4、`incomplete=true` |
| 完整收到 0–79 並收到終止 status | `missingTailChunks=0`、`incomplete=false`、`missedChunks` 不因對帳增加 |
| 完整收到 0–79 但終止 status 遺失，重連摘要確認終止 | 對帳確認完整，不重播、不重複套用 |

## 9. 缺口、丢棄與重連競態

- **伺服器端 drop-oldest**：環形緩衝區（預設 32 chunks）滿載時丟最舊未送出 chunk，保留最新；主程序觀察到 sequence 缺口計入 `missedChunks`，伺服器 `droppedChunks`／`droppedSamples` 與最後丟棄範圍由 status／摘要回報，兩類統計分開呈現。
- **主程序代理佇列**：送往 renderer 的待遞送 queue 固定 32 chunks；renderer 遞送緩慢時 drop-oldest，更新 `proxyDroppedChunks`／`proxyDroppedSamples` 並把被丟 sequence 計入 missed（與其他 gap 去重）；終止清理會清空剩餘佇列，尾段缺少仍由總數對帳反映。Stop／FAILED／新 session 會清空並重置兩端佇列與計數。
- **In-flight at-most-once**：伺服器交出 WebSocket 傳送層的 in-flight chunk 於斷線時視為已發出，不於重連後重送；若主程序未收到，下一個 sequence 缺口由主程序計入 `missedChunks` 並於 waveform 斷開，不補播。
- **重連流程**：非預期斷線後主程序進入 `reconnecting`，於 30 秒寬限期內以 backoff（250 ms／1000 ms／2000 ms）先查 session summary（偵測 stale／終止／`server_instance_id` 變更），再申請**新 ticket** 重連同一工作階段；成功的重連仍為 `PAUSED`，只有在斷線前為 `RUNNING`、使用者未按暫停、`operationGeneration` 未變且送出前最後一刻重驗仍成立時，才自動送一次明確 `resume`。
- **使用者暫停意圖優先**：使用者按 Pause（含重連途中、尚無 WebSocket 時）立即設定 `userPauseIntent=true`、遞增 `operationGeneration`、取消待執行 auto-resume 並在 UI 顯示暫停等待確認，不捏造已暫停；重連成功後以冪等 `pause` 取得權威 ack，維持 `PAUSED` 直到使用者之後明確按「繼續」。重連中 Pause／Stop 控制仍可用，Resume／Speed 在重連完成前停用。
- **Stale**：`server_instance_id` 變更、session 404／`STALE_SESSION`、重連逾時或 FastAPI 重啟，主程序停止重連、標記 stale／failed 並顯示需重新開始訊息；不自動建立新工作階段或從頭重播，直到使用者明確再按「開始」。
- **正常生命週期**：`STOPPED`（`end_of_file` 或 `user`）、`FAILED`、逾時（`ready_timeout`／`disconnect_timeout`／`paused_timeout`）皆清理所有排程、計時器、緩衝、ticket 與 WebSocket 參考，保留 30 秒 tombstone 供摘要對帳。

## 10. 測試策略、涵蓋與基準結果

- **Python**：`backend/tests/test_eeg_stream_replay.py`（fixture 驗證、切塊、時間、速度、環形緩衝溢位、慢消費端注入與清理）、`backend/tests/test_eeg_stream_session.py`（狀態機、命令冪等、Pause/Resume 佇列、斷線重連、逾時、tombstone、摘要、重啟 stale）、`backend/tests/test_eeg_stream_api.py`（Loopback、Token、健康檢查、stdin EOF、ticket、Origin、subprotocol、所有權與單一消費者、protocol schema、畸形訊框、完整 80 串流、有界 outbound、慢消費端溢位、發送逾時、無秘密日誌、遠端治理回歸）。
- **主程序／共享契約**：`tests/unit/eeg-stream-service.test.ts`（子程序 lazy 啟動、Token 僅 stdin、缺 Python／缺套件、健康逾時、崩潰 stale、SIGTERM→SIGKILL 清理、stdin pipe、封裝 extraResources 與缺執行環境、無新增依賴）、`tests/unit/eeg-stream-client.test.ts`（Origin/protocol init、fail closed、frame schema、session/stream/sequence 過濾去重、latency、server drop 合併、proxy queue 有界 drop-oldest、重連 backoff、pause 意圖競態、stale、terminal status 遺失摘要對帳、尾段 in-flight 遺失／多尾段／完整 80、無秘密日誌）、`tests/unit/ipc-handlers.test.ts`（IPC handlers、受信任 sender、參數驗證、Result、payload 無網路位址或憑證）。
- **真實整合與 E2E**：`tests/integration/eeg-stream.test.ts` 以實際 Electron main runtime＋真實 `.venv` FastAPI subprocess 驗證完整 80 chunks（sequence、索引、時間、四通道樣本值與 MNE 來源一致、Origin／`mia.v1`、無重複），並覆蓋真實伺服器生命週期、Pause/Resume、慢 renderer 代理丟棄、重連競態與 terminal status／尾段遺失摘要對帳；`tests/e2e/run-e2e.mjs` 以 built app 驗證 UI、缺口注入與子程序清理。
- **Renderer**：`tests/renderer/eeg-stream.test.tsx`（store dedupe/gap/60 秒滾動有界緩衝/尾段對帳/清理、面板狀態、canvas 多通道標籤高 DPI、缺口斷開與標記、尾段缺失警示、Pause/Resume/Stop/Speed、重連中按 Pause、stale 指引、命令失敗權威回復、StrictMode 無重複或洩漏、既有離線 EEG 非回歸）；既有 `eeg.test.tsx`／`eeg-draw.test.ts`／`eeg-store.test.ts`／`eeg-ipc.test.ts` 與 `security.test.ts` 皆無需修改預期行為即通過。

### 實作後全量結果（對照 design Pre-Apply Baseline）

| 驗證 | Pre-Apply Baseline | 本 change 完成後 |
| --- | --- | --- |
| `npm run typecheck` | PASS | PASS |
| `npx vitest run` | FAIL：2 failed files／69 passed／2 skipped（497 passed／3 skipped tests；dicom-import 與 pacs-dicomweb 既有失敗） | **PASS**：75 passed files／2 skipped（0 failed；555 passed／3 skipped tests；既有 2 項失敗已不再出現，無新增失敗） |
| `.venv/bin/python -m pytest backend/tests -q` | PASS：223 passed／2 skipped | **PASS**：274 passed／2 skipped（+51 新增串流測試，0 failed） |
| `npm run build` | PASS | PASS |
| `npm run test:e2e` | FAIL（既有 headless Electron 啟動提前關閉） | **PASS**：完整 E2E（含既有離線 EEG、遠端分析、更新流程與新增本機串流章節）全數通過；串流 FastAPI 與 EEG sidecar 子程序於關閉後無殘留 |

（E2E 與後端測試需本機 `.venv`；`npx vitest run` 的整合測試亦使用專案 `.venv/bin/python` 啟動真實 FastAPI 子程序。）

## 11. 已知限制與後續路線圖

### 已知限制

- 僅本機單機、單一 FastAPI worker、loopback `127.0.0.1`；不支援遠端／x570 串流、TLS/WSS、多機部署、裝置 adapter、Sleep-EDF／CHB-MIT onboarding 或外部資料集治理變更。研究性 ONNX 串流推論與 bundled Python runtime 見 §12；模型訓練仍由遠端後端負責。
- 封裝版缺 bundled 與可用本機執行環境時僅顯示清楚錯誤與指引，不啟動子程序或埠，既有離線 EEG 仍可用。
- Chunk 傳輸為 JSON text；以 4 通道 × 256 Hz fixture 驗證，高通道／高頻需未來另案評估二進位格式。
- drop-oldest 與代理 drop-oldest 以低延遲、最新資料優先，可能造成 sequence 缺口與漏掉短暫事件；資料不會重播或補齊，缺口感測與尾段不完整會明確呈現。
- In-flight at-most-once 語意下，已交給傳送層但主程序未收到的 chunk 會以 missed 呈現；若模型需要完整連續訊號，需後續 change 設計可重播窗口或 ACK 機制。
- 工作階段、ticket、命令快取僅存在記憶體；FastAPI 重啟即失效，需使用者明確重新開始。
- 本機 Jupyter/視窗多重實例或系統休眠可能造成計時邊界差異；測試以假時鐘與可注入時鐘覆蓋逾時邏輯。

### 後續 change 路線圖（本 change 不實作、不建立目錄）

1. `add-causal-eeg-preprocessing`：共用 causal／stateful 前處理模組（filter／resample、state 跨 chunk、視窗緩衝），與重播模式 parity 測試及 UI 版本／暖機狀態。
2. `add-sleep-edf-governance-and-splits`：沿用既有 Library／Downloads／Catalog／Sources 與 Governance onboarding Sleep-EDF（manifest／approval／license snapshot／lockfile／hypnogram），Wake-trimming 規則與 subject-wise split。
3. `add-sleep-staging-streaming`：Sleep-EDF 睡眠分期推論，分離 epoch 累積時間與 preprocess／inference／transport／end-to-end 延遲，UI 顯示 epoch 進度、信心值與延遲分解。
4. `add-chb-mit-seizure-detection`：CHB-MIT 癲癇偵測，病患層級切分、事件級評估與即時警示，重用本 change 的傳輸、session、丟棄監控與 UI 模式。
5. `add-remote-streaming-x570`：x570 遠端串流與推論，WSS/TLS、主程序憑證管理、destination allowlist、`remote_transfer` 治理 gate 與遠端清理；renderer 仍不得直接連線、Token 不入 URL、正式 CSP 維持 `connect-src 'self'`。


## 12. 後續擴充：即時串流 ONNX 推論與 bundled Python（2026-12-23）

### 12.1 串流推論 API（本機服務）

- `POST /api/v1/eeg/stream/inference/sessions`：以 `modelBase64`（上限 64 MiB）、`contract`、可選 `normalizationStats`／`eaMatrix`／`classNames`／`labelSource`（`simulated`｜`manual`｜`none`，預設 `simulated`）、`historySize` 建立 session，回傳 `inferenceSessionId`、`modelSha256`、`contractSha256`、`modelInputShape`、`classNames`、`labelSource`、`processingMode`、`preprocessingWarning`、`windowCount`、`researchOnly`。
- `POST /api/v1/eeg/stream/inference/sessions/{id}/chunks`：送出 `samples`（`channels × T` 有限數值）、`timestamp`、`samplingRate`、可選 `truth`；回傳 `ready`、`prediction`／`predictedLabel`／`probs`、`label`／`labelSimulated`／`correct`、`windowCount`／`labeledWindowCount`、`recentPredictions`、`slidingBalancedAccuracy`／`slidingAccuracy`／`perClassRecall`、`insufficientMetrics`、`resetForGap`／`resetCount` 與研究免責。
- `DELETE /api/v1/eeg/stream/inference/sessions/{id}`：清理 session 與 ONNX Runtime 物件；session 具上限與 TTL，重複清理 idempotent。
- **前處理模式**：contract 濾波為 `family=iir`／`phase=causal` 時標示 `causal_iir` 並以 stateful causal pipeline 執行；濾波為 zero-phase FIR 或需 resample 時採 `offline_window_emulation`（對滑動視窗做 zero-phase bandpass＋多相重取樣與 normalization／EA），回傳 `preprocessingWarning` 明示為視窗模擬，不宣稱與離線 MNE pipeline parity，也不作為臨床推論。
- **輸入驗證與錯誤**：`INVALID_MODEL_BUNDLE`（base64／ONNX 無效）、`INVALID_CLASS_NAMES`（非 2+ 類或與 contract 不符）、`STATS_REQUIRED`／`INVALID_NORMALIZATION_STATS`／`INVALID_EA_MATRIX`、`INVALID_SIGNAL_SHAPE`、`INVALID_TRUTH_LABEL`、session 不存在回 404；錯誤以結構化 JSON 回傳且不崩潰服務。
- **標註語意**：`simulated` 由視窗內容 hash 決定標籤，僅展示滑動窗計算、不是真值；`manual` 的待標註 truth 只套用下一個 `ready` 視窗，套用後清除；`none` 不標註。滑動窗 balanced accuracy 需要兩類都有已標註視窗，不足時回 `null`／`insufficientMetrics`。

### 12.2 主程序與前端整合

- 主程序新增 IPC：`eegStream:inference-create-from-job`（由已完成 PyTorch job id 呼叫後端 `/inference-bundle` 取得 ONNX bundle，再呼叫本機串流服務 create）、`eegStream:inference-chunk`、`eegStream:inference-delete`；`StreamClient` 與 `EegStreamService` 封裝 HTTP 呼叫與 token／ticket 邊界，renderer 仍不直接連網或取得 URL。
- `EegInferencePanel` 嵌入 `EegStreamPanel`（即時串流頁籤）：載入 workbench context 的已完成訓練工作、選擇 job 與標註來源（模擬／人工／不標註）、建立／清除推論工作階段；隨 `useStreamStore.chunks` 批次送出 chunks 並顯示模型 SHA-256、輸入 shape、前處理模式與 warning、滑動窗 balanced accuracy／accuracy／per-class recall、最新預測、最近預測歷史與模擬標註提醒；資訊不足時明示，不捏造數值。
- 所有推論顯示「研究用途、非臨床診斷；模擬資料／標註不代表臨床準確度」聲明；推論工作階段與 UI 狀態不影響既有離線 EEG 檔案、波形、PSD 或串流控制。

### 12.3 封裝版 bundled Python runtime

- `backend/requirements-bundled.txt`：`fastapi`、`uvicorn`、`python-multipart`、`mne`、`numpy`、`scipy`、`h5py`、`onnxruntime`、`pyarrow` 等最小本機分析／串流執行期；`backend/requirements-server.txt` 另含 `h5py` 供 SNIRF。
- `scripts/prepare-bundled-python.sh`：從 uv standalone Python 3.11（或 `MIA_BUNDLED_PYTHON_SOURCE`）複製到 `build/bundled-python`，移除 `EXTERNALLY-MANAGED` 後以 `uv pip install --python <runtime> -r backend/requirements-bundled.txt` 安裝，寫入 `.mia-bundled-runtime` marker 與需求 SHA-256；已存在且未設 `MIA_FORCE_BUNDLE_PYTHON=1` 時可重用。
- `electron-builder.yml` 將 `build/bundled-python` 複製到 `resources/python`（排除 `__pycache__`／`.pyc`／`.DS_Store`）；`package.json` 的 `python:bundle`、`package`、`dist:mac*` 已串接。`resolvePython` 新增 `bundled` 來源（設定 `pythonPath`／`MIA_PYTHON` 優先，其次 bundled，再 fallback `.venv`／PATH），`engine-store` 解析來源標籤同步顯示「封裝內建 Python runtime」。
- 測試：`tests/unit/eeg-interpreter-bundled.test.ts`（bundled 優先序、顯式路徑／環境變數）、`tests/unit/eeg-stream-service.test.ts`（封裝 extraResources 與 bundled 缺省錯誤）、`backend/tests/test_streaming_inference.py`（causal 與視窗模擬、錯誤邊界）、`tests/renderer/eeg-inference.test.tsx`（工作階段、看板、人工標註僅作用下一視窗、清除）；`backend/tests/test_service_isolation_registry.py` 與 `tests/renderer/pytorch-advanced.test.tsx` 覆蓋服務分離與 registry UI。
