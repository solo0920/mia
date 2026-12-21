# Design

## Context

動機與變更範圍見 `proposal.md`；可驗證行為契約見四個 delta specs。以下只記錄影響實作的現況、已驗證限制與技術決策。

### 已驗證的現有基礎

- **Electron／IPC／安全**：`src/main/eeg/interpreter.ts` 已提供 Python 解析優先序（設定 `pythonPath` → `MIA_PYTHON` → 專案 `.venv` → PATH），`src/main/eeg/engine.ts` 已示範主程序啟動、監督、逾時與清理 Python 子程序；`src/main/ipc.ts`、`src/shared/channels.ts`、`src/preload/bridge.ts` 已提供 invoke／event 雙允許清單與受信任 sender 包裝；`src/shared/csp.ts` 的正式建置 CSP 為 `connect-src 'self'`。Electron 45.8.2 內建 Node v24.24.0，已確認 `typeof WebSocket === 'function'`，並以實際 Electron runtime（`ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron`）驗證 `new WebSocket(url, { protocols, headers: { Origin } })` 可同時送出指定 `Origin` 與 `Sec-WebSocket-Protocol`；仍須以實際 Electron main process／E2E 測試鎖定，不能只依賴系統 Node。
- **本機 FastAPI 與 Python 套件**：`.venv` 為 Python 3.11.18，已有 FastAPI 0.168.3、Starlette 1.11.2、uvicorn 0.58.0、websockets 17.4、NumPy 2.4.6、SciPy 1.17.1、MNE 1.13.2、PyTorch 2.16.0、pydantic 2.14.4、pytest 9.2.0；`fastapi.testclient.TestClient` 可用。缺少 sklearn、onnx、onnxruntime、mne_lsl，但本 change 不需要它們。既有 `backend/server/app.py` 已提供 Bearer Token 認證、治理 gate 與遠端分析，不修改其行為。
- **Fixture**：`tests/fixtures/eeg/fixture.edf` 為 EDF+C，SHA-256 `8536b48dcb7c5d2c5131b2e42a175a90f5760458d495f7db00e33306f124ceee`；MNE 讀取結果為 4 通道 `Fz`、`Cz`、`Pz`、`Oz`、256 Hz、2560 samples、10 秒、錄製起始時間 `2026-01-15T08:30:00+00:00`。既有 `backend/eeg_service.py` 慣例是將 EEG 樣本換算為 µV，本 change 沿用同一單位慣例。
- **既有離線 EEG 介面**：`src/renderer/src/modules/EegModule.tsx`、`EegViewer.tsx`、`EegAside.tsx`、`src/renderer/src/lib/eeg-draw.ts`、`src/renderer/src/store/eeg-store.ts` 已具備多通道 canvas 列配置、通道標籤、µV 振幅縮放、高 DPI backing store 與 min/max envelope 繪圖，可重用列配置與繪圖邏輯，不改變既有離線流程。
- **Library／Downloads／Sources 完整性驗證**：既有模組已存在而非缺漏，包括主程序 `src/main/library/service.ts`、`src/main/downloads/service.ts`、`src/main/catalog/service.ts`、`src/main/sources/service.ts`，renderer `LibraryModule.tsx`、`LibraryAside.tsx`、`LibrarySidePane.tsx`、`DownloadsModule.tsx`、`DownloadsAside.tsx`、`DownloadsSidePane.tsx`，以及單元／renderer 測試 `tests/unit/library-service.test.ts`、`data-catalog.test.ts`、`download-manager.test.ts`、`lineage-service.test.ts`、`quality-service.test.ts`、`source-registry.test.ts`、`tests/renderer/library.test.tsx`、`downloads.test.tsx`、`sources.test.tsx`。以 `npx vitest run` 執行上述 9 個檔案結果為 **9 files／24 tests 全數通過**（2026-12-21）。因此後續 Sleep-EDF／CHB-MIT onboarding 應擴充既有 Library／Downloads／Source／Governance，不另建下載中心。
- **本機資料現況**：`var/mia-data` 已 materialize 的資料集為 `ds003805@1.0.0`、`eegmmidb@1.0.0`、`eegmmidb-s001r04-dicom@1.0.0`、`t0-pacs-demo@1.0.0`、`t0-synthetic-demo@1.0.0`；尚無 Sleep-EDF 或 CHB-MIT。此現況支持先把本機串流基礎做好，再以獨立 change 處理資料集 onboarding 與治理。

### 可行性結論

在本機 `.venv` 開發模式下，所需 FastAPI／WebSocket／NumPy／MNE 與 Electron 主程序 WebSocket 均已具備；不需新套件即可完成 fixture 重播、有限緩衝、狀態機、安全代理與即時波形。主要缺口是新增本機串流服務模組、主程序子程序監督與代理、IPC/UI 及打包清單（目前 `electron-builder.yml` 只帶 `backend/eeg_service.py` 與 `backend/requirements.txt`），不是架構性障礙。第一版不承諾打包 Python，也不承諾遠端／推論能力。

## Pre-Apply Baseline（實作前基準）

- **HEAD**：`68670d6a06a35fec2997769bff25a02917ec1680`（branch `main`，2026-12-19 23:13:35 +0800，「Add MBP local install and x570 backend deploy scripts」）。
- **工作樹狀態**：開始本 change 前已有大量未提交／未追蹤的先前工作；`git status --porcelain` 共 278 筆（含本規劃目錄 `openspec/changes/add-eeg-streaming-foundation/`）。此基準量測的是目前工作樹，不是乾淨 HEAD；以下失敗不屬於本 change 的程式修改，如要全綠需由對應現有工作處理。
- **`npm run typecheck`**：PASS。
- **`npx vitest run`**：FAIL；`2 failed | 69 passed | 2 skipped` 測試檔（73），`2 failed | 497 passed | 3 skipped` 測試（502）。既有失敗：
  1. `tests/integration/dicom-import.test.ts` → `recursively imports folders, ignoring non-DICOM files silently`：預期 `imported` 長度 10，實際 12（現有 fixture 目錄內容造成）。
  2. `tests/integration/pacs-dicomweb.test.ts` → `retrieves a single-part application/dicom WADO-RS response`：下載的 SOP Instance UID `1.2.826.0.1.3680043.8.498.100.1.1` 與請求不符（`PacsServiceError`）。
- **`.venv/bin/python -m pytest backend/tests -q`**：PASS；**223 passed, 2 skipped, 1 warning**（Starlette `TestClient` 使用 `httpx` 的 deprecation warning），35.13s。
- **`npm run build`**：PASS（`typecheck`＋`electron-vite build`，main/preload/renderer 均輸出）。
- **`npm run test:e2e`**：FAIL；FastAPI 後端與 `/updates` 就緒後，Playwright 啟動 Electron headless 時應用程式提前關閉（`Target page, context or browser has been closed`，`tests/e2e/run-e2e.mjs:267`），退出碼 1；尚未進到任何測試案例。實作階段需先確認此既有 E2E 啟動問題，再以通過的 E2E 作為本 change 驗收基準。

## Goals / Non-Goals

**Goals:**

- 在既有 MIA 內完成單機垂直切片：fixture EDF → 重播來源 → 有界 NumPy 環形緩衝區 → 本機 FastAPI WebSocket → Electron 主程序代理 → 允許清單 IPC → React 即時多通道波形與控制。
- 以明確協定固定 chunk schema、樣本索引、來源時間、播放速度語意、狀態機、冪等命令、背壓丟棄策略、斷線續傳與安全性，讓後續因果處理與模型推論只消費此契約。
- 保持既有離線 EEG、遠端分析、治理與 CSP 不退化；憑證只存在主程序，renderer 無直接網路能力。

**Non-Goals:**

- 不實作模型、訓練、推論、DSP、濾波、重取樣、epoch／睡眠分期或癲癇偵測。
- 不下載或 onboarding Sleep-EDF／CHB-MIT，不改既有 Dataset Manifest／Approval／Lockfile 或治理規則。
- 不部署 x570、不建立遠端串流、不支援裝置 adapter、MNE-LSL、Redis、Kafka、ONNX。
- 不打包 Python／`.venv`，不新增 npm／Python runtime 套件；第一版以本機 `.venv` 開發模式與既有 workspace `.venv` fallback 為前提。
- 不放寬正式 CSP，不讓 renderer 直接連 FastAPI／WebSocket 或取得 Token／ticket。

## Decisions

### 1. 執行拓撲與節點邊界

本 change 只有一台主機、本機 `.venv`、單一 FastAPI worker。節點定義如下：

| 名稱 | 位置／程序 | 責任 |
| --- | --- | --- |
| EDF 位置 | 開發：`tests/fixtures/eeg/fixture.edf`；打包：`resources/backend/fixtures/fixture.edf`（由 `extraResources` 複製） | 唯讀內建 fixture；SHA-256 與中繼資料在建 session 時驗證 |
| 重播來源節點 `local-replay` | 本機 FastAPI 子程序內的邏輯元件 | MNE 載入 fixture → µV NumPy 陣列；持有樣本游標、切塊、訊號時間與速度節奏；`source_node_id = "local-replay"` |
| FastAPI 節點 `local-fastapi` | Electron 主程序啟動的獨立 Python 子程序；`127.0.0.1:<動態埠>`，單 worker | 本機串流 HTTP／WebSocket API、工作階段、Token／ticket 驗證、環形緩衝區與傳送 |
| 後端節點 | 第一版即 `local-fastapi`；**遠端 x570 後端不參與、不啟動** | 無 GPU／模型推論；未來才由遠端 FastAPI 擔任遠端後端節點 |
| Renderer 節點 | 同機 Electron renderer（Chromium）內的 React 即時面板 | 只透過 preload IPC 接收 chunk／status 與送出命令；無網路、無 Token／ticket／URL |
| 目的節點 | Electron 主程序（WebSocket 接收端）→ renderer（最終顯示端），皆同機 | 驗證、去重、監控、重新連線與有界前端顯示；無外部目的地 |

資料路徑固定為：

`EDF 檔 → local-replay → 有界 NumPy 環形緩衝區 → local-fastapi WebSocket（127.0.0.1） → Electron 主程序代理 → 允許清單 IPC → preload bridge → React 即時 Viewer`。

選擇理由：沿用 MIA 既有主程序擁有子程序與 IPC 的模式；把串流 FastAPI 做成獨立小 app（`backend/streaming/`）而非擴充遠端 `backend/server/app.py`，可避免在 loopback 暴露遠端管理／AI 路由或意外載入治理副作用，也不改遠端後端。替代方案「另開新專案」違反整合目標；「renderer 直連 FastAPI」違反 CSP 與憑證隔離；「合併進 `eeg_service.py`」會把 JSON-lines 離線 sidecar 與 HTTP/WS 生命週期綁死，增加離線 EEG 回歸風險。

### 2. 本機 FastAPI 生命週期、Token 與打包

- 主程序新增 stream 服務協調器，**延遲至首次即時串流操作**才啟動本機 FastAPI。Python 解析沿用 `resolvePython()` 優先序與 workspace `.venv` fallback，與離線 EEG 引擎共用解析規則但**各自獨立子程序**，避免一邊重啟影響另一邊。
- 子程序以 `python -u -m backend.streaming.server --host 127.0.0.1 --port <port>` 形式啟動（實作可等價）。主程序先以 `net` 在 `127.0.0.1` 取得空閒埠再交給子程序；子程序拒絕任何非 `127.0.0.1` host。埠由主程序持有、只在主程序記憶體使用，不傳給 renderer。
- 主程序每次啟動子程序以 CSPRNG 產生 32 bytes（base64url）API Token，**只透過 stdin 第一行**寫給子程序，不放在命令列、環境變數或檔案；子程序讀取後只存記憶體，所有 `/api/v1/eeg/stream/*` 以常數時間比對 Bearer Token。測試可以注入 app factory／假時鐘，不改變正式通道。`/health` 僅回傳 `{status, service, version, server_instance_id}`，不需 Token 且不含秘密。
- 啟動等待 `/health` 每 100 ms 輪詢、上限 10 秒，並核對 `server_instance_id`。找不到 Python、MNE／FastAPI 匯入失敗、埠綁定失敗或健康檢查逾時，主程序回報不可用與可讀原因，不建立半套 session。
- **父程序生命線**：Token 讀取後主程序保持 stdin pipe 開啟，子程序以背景 watcher 監控 stdin EOF；若 Electron 當機或被強制終止使 pipe 關閉，子程序 MUST 停止新工作、關閉 WebSocket、取消計時器、釋放埠並於 1 秒內自行退出（必要時強制退出），不得成為孤兒行程。啟動時 stdin 立即 EOF、Token 格式錯誤或父程序已消失時以非 0 結束。
- 關閉流程：應用程式結束時主程序先對所有 session 送出 stop／關閉 WebSocket（等待上限 2 秒），再送 SIGTERM 給子程序（等待上限 3 秒），逾時 SIGKILL，確保不遺留孤兒。子程序非預期結束時，主程序把所有進行中 session 標為 stale／failed、停止代理／重連並通知 renderer，**不自動重播**；下一次使用者明確 start 才啟動新的子程序（新 Token、新 `server_instance_id`）。
- 打包：`electron-builder.yml` 的 `extraResources` 新增 `backend/streaming/`（含所有需要的 Python 模組）與 `backend/fixtures/fixture.edf`；不打包 Python 或 `.venv`。打包版沿用既有 workspace `.venv` fallback（例如 `venvRoots`）；找不到可用解譯器或套件時，主程序 MUST 以封裝模式回報清楚的「缺少 Python 執行環境／必要套件」原因與安裝指引，不啟動部分子程序或埠，renderer 顯示不可用且既有離線 EEG 仍可操作。
- 不重用遠端伺服器 app 的認證／治理端點，也不修改 `backend/server/app.py`。

### 3. 認證、ticket 與 WebSocket client

主程序是唯一 HTTP／WebSocket 用戶端；renderer 永不接觸下列端點或憑證。

**HTTP 端點（皆在 loopback，除 `/health` 外皆需 Bearer Token）：**

| 方法與路徑 | 用途 |
| --- | --- |
| `GET /health` | 啟動探測與 `server_instance_id` |
| `POST /api/v1/eeg/stream/sessions` | 建立工作階段；嚴格驗證 body，重複 `request_id` 冪等 |
| `GET /api/v1/eeg/stream/sessions/{session_id}` | 查詢工作階段摘要（state、reason、total_chunks、total_samples、next_sequence、last_emitted_sequence），不回傳原始樣本 |
| `POST /api/v1/eeg/stream/sessions/{session_id}/ticket` | 簽發短效單次 WebSocket ticket（TTL 15 秒） |
| `DELETE /api/v1/eeg/stream/sessions/{session_id}` | 停止／清理（應用程式關閉的後備路徑，冪等） |
| `WS /api/v1/eeg/stream/sessions/{session_id}/ws` | 命令與資料雙向串流 |

**WebSocket 認證：**

- Electron 45 的 Node 內建 WebSocket 不支援自訂 `Authorization` header；為避免新增 `ws` 套件與把 Token 放 URL，主程序先用已認證 HTTP 申請 ticket，再以 `new WebSocket(url, { protocols: ['mia.v1', 'mia-ticket.<ticket>'], headers: { Origin: 'mia-electron-main://eeg-stream' } })` 握手。此 WebSocket init 物件已於實際 Electron 45.8.2／Node 24.24.0 runtime 驗證會送出精確 `Origin` 與 `Sec-WebSocket-Protocol`；TypeScript 需以本地窄化封裝處理非標準 DOM 型別。URL 僅含非秘密的 `session_id`，無 query token。
- Ticket 以 CSPRNG 產生、TTL 15 秒、單次原子消耗，綁定 `session_id`、`server_instance_id`、用途與目前 Token 世代；伺服器只存在記憶體，最好只存 ticket 雜湊，回傳明文一次。伺服器 MUST 要求 `Origin` 精確等於非秘密固定值 `mia-electron-main://eeg-stream`；缺失或任何其他值（例如瀏覽器網頁 origin）一律在升級前拒絕。伺服器讀取 WebSocket `scope.subprotocols` 驗證 ticket 後，成功時只 `accept(subprotocol="mia.v1")`，MUST NOT 回傳 `mia-ticket.*`；缺失／錯誤 Origin／過期／重用／跨 session 一律拒絕且不送資料。Ticket 與完整 header 值不得進日誌。Ticket 自動失效於 FastAPI 重啟。
- 主程序啟動時 MUST 在實際 Electron main runtime 驗證內建 WebSocket 支援上述 init 選項（可送 Origin 與 protocols）；若不可用 MUST fail closed 回報服務不可用，不得退回系統 Node、無 Origin 握手或 `ws` 套件。替代方案中 `ws` 套件雖可設 header 但新增相依與打包體積，不採用；把 Token 放 query 會進 URL／存取日誌，不採用；原生 `http` upgrade 自製客戶端成本高，不採用。
- WebSocket 每個 session 同時間最多一條已認證連線；新連線在舊連線仍活躍時拒絕，避免兩個消費者造成重複 chunk。所有命令帶 `command_id` 與 `session_id`，由連線所屬 session 驗證。

### 4. 串流協定與事件 schema

**Chunk（server → main，JSON text frame）：**

```json
{
  "type": "chunk",
  "session_id": "uuid",
  "stream_id": "uuid",
  "request_id": "uuid",
  "dataset_id": "mia-eeg-fixture",
  "dataset_version": "1.0.0",
  "sequence": 0,
  "first_sample_index": 0,
  "signal_timestamp": "2026-01-15T08:30:00.000000Z",
  "received_timestamp": "2026-12-21T04:00:00.123456Z",
  "sampling_rate": 256.0,
  "sample_period_ns": 3906250,
  "channels": ["Fz", "Cz", "Pz", "Oz"],
  "sample_count": 32,
  "unit": "µV",
  "source_node_id": "local-replay",
  "quality_flags": ["ok"],
  "processing_version": "mia-eeg-stream-foundation-1.0.0",
  "samples": [[...32], [...32], [...32], [...32]]
}
```

- `samples` 軸順序與 `channels` 相同，值為 µV 浮點數；JSON text 便於測試與診斷，4 通道 × 32 樣本每塊約數 KB，在 fixture 頻率下足夠。未來高通道／高頻可另案評估二進位格式，不在本 change 改契約。
- `signal_timestamp` 是來源時間：EDF `meas_date` + `first_sample_index / sampling_rate`，UTC ISO 8601 微秒精度；`received_timestamp` 是伺服器把 chunk 寫入緩衝區時的牆鐘 UTC 時間。`sample_period_ns = round(1e9 / sampling_rate)`（256 Hz 為 3,906,250 ns）；訊號時間以取樣索引與 rate 計算，不用 `received_timestamp` 累加，避免漂移與速度影響。
- `quality_flags`：正常為 `["ok"]`；最後不足名目窗加 `partial_chunk`；最後一塊加 `end_of_stream`。
- 控制與狀態訊框另外定義：server→main `status`（state、reason、speed、total_chunks、total_samples、last_emitted_sequence、next_sequence、dropped_chunks、dropped_samples、最後丟棄序號範圍、server_instance_id；終止 status 必含 `last_emitted_sequence`）、`ack`（command_id、action、結果狀態與相關 sequence／speed）、`error`（code、message、state）、`heartbeat_ack`；main→server `command`（`command_id`、`session_id`、`action`: `start`／`pause`／`resume`／`stop`／`set_speed`，速度命令附 `speed`）、`heartbeat`。所有輸入嚴格驗證（未知欄位拒絕、控制訊框大小上限例如 16 KiB、`command_id` 長度上限與必填）。

### 5. 重播來源、切塊與速度語意

- `local-replay` 只讀取主程序設定路徑的內建 fixture（`MIA_STREAM_FIXTURE_PATH`，由主程序指定開發或打包路徑；API 不接受使用者路徑）。載入時驗證檔案可讀、EDF 中繼資料（4 通道名稱、256 Hz、2560 samples、10 秒）與內建 SHA-256；MNE `read_raw_edf(preload=True)` 後依既有 EEG 慣例轉 µV（`× 1e6`）成唯讀 NumPy 陣列。MNE 不濾波、不重取樣；小數精度以既有 MNE 讀取行為為準。若檔案缺失／損毀／SHA 不符，建立 session 失敗（不進 READY、不送 chunk），服務繼續可用。
- Chunk 大小：`max(1, round(sampling_rate × 0.125))`。Fixture 為 32 samples；sequence 從 0 起算，`first_sample_index = 0, 32, 64, ...`；共有 80 塊。尾端不足時只放實際樣本，padding 不進 `samples` 且 `sample_count` 為實際值。`stream_id` 在 session 建立時產生一次，pause／resume／reconnect 不變；sequence 與 sample index 單調前進，不因 pause／reconnect 重置。
- 速度：預設 1.0；API 接受 0.25–8.0 有限值（拒絕 NaN/Infinity/≤0/>8），UI 提供 0.5×／1×／2×／4×。速度只控制來源產生節奏：名目牆鐘間隔 = `0.125 s / speed`（最後一塊後不再排程）。`sampling_rate`、`sample_period_ns`、`signal_timestamp`、`first_sample_index`、`sequence`、`samples` 全由來源樣本與索引決定，不因速度改變。速度命令於下一塊生效；RUNNING 與 PAUSED 皆可設定，PAUSED 時只儲存新速度，resume 後套用。
- 停止終點：最後一塊送出後進入 `STOPPED`（`reason="end_of_file"`），送出含 `total_chunks=80`、`total_samples=2560`、`last_emitted_sequence=79` 的 status 後以正常關閉碼關閉 WebSocket，保留 tombstone 30 秒；tombstone 期間摘要仍可查詢供主程序尾段對帳。

### 6. 有界環形緩衝區、生產者／消費者與丟棄策略

- 每 session 預先配置固定容量的 NumPy 環形緩衝區：預設 `capacity = 32` 個 chunk（125 ms × 32 = 4 秒訊號；fixture 4 通道 × 32 樣本 × float64 約 32 KiB），測試可覆寫。配置包含固定 shape 的樣本陣列與固定長度 metadata 陣列，不隨串流時間增長。
- 生產者任務只在 RUNNING 時依目前速度節奏，讀取下一個來源 chunk、填入 `received_timestamp`、配發 sequence、寫入緩衝區並推進來源游標；**不等待消費者**。消費者／WebSocket sender 在 RUNNING 時清空緩衝區依序送出；pause 時停止生產與送出，**保留**已排隊但未送出的 chunk，resume 後先依序續送排隊資料再依節奏繼續。Pause 回應在 in-flight 完整 chunk 完成後才送出，確認後不再有新 chunk。
- **溢位策略：drop-oldest（丟掉最舊、保留最新）**。當生產者要寫入而緩衝區已滿，覆寫並丟棄最舊且尚未開始傳送、非 in-flight 的 chunk，保留新 chunk；sequence 已於配發時決定，因此消費者看到序號缺口。記錄 `droppedChunks`、`droppedSamples`、最後丟棄的連續 sequence 範圍；不重排、不重用序號、不覆寫已送出或 in-flight chunk。理由：即時監看以低延遲與最新訊號優先；若改 drop-newest 雖可保留連續性，但慢消費者會造成無界延遲與舊資料堆積，若阻塞生產者則可能拖累來源。測試可注入慢速／暫停消費者或縮小容量，在 10 秒 fixture 內確定性觸發溢位（不靠實際長等待）。
- **分層有界佇列**：伺服器不得在 ring buffer 外另建無界 chunk outbound queue；sender 同時最多持有 **1 個 in-flight chunk**，必須等目前 frame 的 `send` 完成才取下一個，傳送停滯超過 5 秒視為斷線。非 chunk 控制訊框有固定上限（例如 16 幀／64 KiB），`status` 僅保留最新合併快照，不逐筆堆積。主程序→renderer 另設固定上限（預設 32 chunks）的待遞送佇列；滿載時 drop-oldest、保留最新，更新 `proxyDroppedChunks`／`proxyDroppedSamples`，後續送達 renderer 的 sequence 缺口計入 missed 並使波形斷開。Stop／FAILED／逾時清理／新 session MUST 清空並釋放所有 ring buffer、outbound 與代理佇列。慢速 renderer 或網路不得讓任一層記憶體無界成長。
- **Pause 與斷線的資料處置**：Pause 不丟棄已排隊資料、不停留無界時間；非預期斷線同樣保留未送出 buffer 與游標，僅已交給 WebSocket 傳送層的 in-flight chunk 視為已發出（at-most-once），重連後不重送；若 main 未收到而 sequence 跨越，主程序把差額計入 `missedChunks`，UI 於缺口處斷開波形。若 buffer 本身溢位，已丟棄 chunk 只計入伺服器 `droppedChunks`／`droppedSamples` 並形成 gap；兩類統計分開呈現。READY／PAUSED timeout 與停止清理會取消任務、清空／釋放緩衝區。若逾時或關閉時仍有 in-flight 發送，先停止接收新寫入、等待有限時間，再清理。

### 7. 工作階段狀態機、命令冪等、逾時與重連

**狀態與轉移：**

| 目前狀態 | 事件 | 新狀態／行為 |
| --- | --- | --- |
| `CREATED` | 來源準備成功 | `READY`（配置緩衝區、產生 stream_id、回傳描述） |
| `CREATED` | 來源／準備失敗 | `FAILED`（清理，回傳錯誤） |
| `READY` | `start`（WebSocket 已認證） | `RUNNING`（啟動節奏與消費者） |
| `READY` | `stop`、`ready_timeout`（預設 30 秒未連線） | `STOPPED`／清理 |
| `RUNNING` | `pause`、WebSocket 非預期中斷 | `PAUSED`（reason `user` 或 `disconnected`） |
| `RUNNING` | `stop`、最後 chunk 送出（EOF） | `STOPPED`（reason `user` 或 `end_of_file`） |
| `RUNNING` | 來源／協定錯誤 | `FAILED` |
| `PAUSED` | `resume`（僅明確命令，重連後不自動由伺服器恢復） | `RUNNING` |
| `PAUSED` | `stop`、disconnect 寬限期滿（30 秒）、paused idle timeout（預設 10 分鐘） | `STOPPED`（對應 reason） |
| `PAUSED` | 錯誤 | `FAILED` |
| `STOPPED`／`FAILED` | 任何非 stop 命令 | 拒絕，狀態不變；tombstone 30 秒後移除 |

- **Binding**：create body 嚴格三欄位綁定（`request_id`、`source_kind="fixture"`、`dataset_id="mia-eeg-fixture"`、`dataset_version="1.0.0"`、`destination="local"`；未知欄位拒絕）。`request_id` 在 server instance 內對應唯一 session；相同 request_id＋相同綁定回傳同一 session（不重建緩衝區），不同綁定回傳 409。內建 fixture 是 T0 內部測試資產，不宣稱有 `datasets/manifests` 的 manifest／approval，也不可用於遠端傳輸；`source_sha256` 與 metadata 寫入 session 描述與所有 chunk 的 binding 欄位。
- **命令冪等**：命令必有 `command_id`；伺服器快取最近結果（例如每 session 最近 128 個或 5 分鐘 TTL，固定上限），同一 command_id 重送回傳原結果，不再移動游標或狀態。狀態型重複命令另外冪等：RUNNING 的 start、PAUSED 的 pause、RUNNING 的 resume 回傳目前狀態不改動；READY 的 pause/resume、PAUSED 的 start、終止狀態的 start/resume/pause 回 `COMMAND_REJECTED` 且狀態不變；stop 在 STOPPED/FAILED 回目前終止狀態（tombstone 內）。`set_speed` 只允許 RUNNING／PAUSED，無效值拒絕且不改狀態。
- **Pause 語意**：pause 命令先停止接受新排程，再等待 sender 完成目前完整 chunk（不可切半），設定 PAUSED 後發出 ack，ack 包含 `last_emitted_sequence` 與 `next_sequence`（佇列中下一個未送 sequence；若 buffer 已有 pause 前產生但未送的 chunks，ack MUST 保留它們且 `next_sequence` 指向其中最舊者，無缺口時為 last+1）。ack 之後不得再送 chunk，直到 resume。Resume 先續送未送緩衝 chunks 再恢復來源生產，不補送因牆鐘暫停而「應產生」的 chunk；樣本索引／訊號時間保持連續，只有已丟棄 chunk 形成缺口。
- **斷線與重連**：WebSocket 非預期關閉時 RUNNING→PAUSED(disconnected)，停止生產與發送，保留 session、游標、未送出環形緩衝與 sequence 於 30 秒重連寬限期（可設定）。重連必須取得**新 ticket**，且只接受同一 active session；重連後仍 PAUSED，由主程序顯式送一次 resume（只有斷線前為 RUNNING、使用者未手動／重連途中 pause，且送出前重驗意圖與 generation 仍允許時才自動送）。伺服器**不從頭重播、不重送已送出 sequence**；未送出緩衝 chunks 於明確 resume 後續送，不得靜默丟棄。已交給傳送層的 in-flight chunk 視為已發出（at-most-once），若主程序未收到，下一個 sequence 大於已套用 sequence，差額計入 `missedChunks`，UI 於缺口處斷開波形；主程序與 renderer 都忽略 sequence ≤ 已套用值的 chunk，確保不重複顯示。重連寬限期屆滿 30 秒→ `STOPPED` reason `disconnect_timeout`，取消所有 producer／sender／heartbeat／idle 計時器、清空並釋放環形緩衝與代理佇列、作廢 ticket、關閉並移除 WebSocket 參考、保留 tombstone 30 秒後移除，不自動重連或 resume。
- **尾段總數對帳**：session 描述、摘要與所有 status 均帶 `total_chunks`／`total_samples`，終止 status 帶 `last_emitted_sequence`。主程序收到 `STOPPED`（含 `end_of_file`）、任何終止 status，或重連時由摘要得知 session 已終止，MUST 以 `total_chunks` 對帳已接收／已套用的唯一有效 chunk；缺少的尾段 sequence（`lastAppliedSequence+1..total_chunks-1`；尚無 chunk 則 `0..total_chunks-1`）計入 `missedChunks` 但不得與先前內部 gap 重複計數，並在 status 設定 `totalChunks`、`missingTailChunks`、`incomplete`；完整收到 0..79 為 `missingTailChunks=0`、`incomplete=false`。即使終止 status 遺失、連線乾淨關閉或尾段在 in-flight／代理清理中遺失，也必須透過重連摘要或既有 stale 流程完成對帳，不得重播、偽造尾段或顯示完整播畢；renderer 以已套用唯一 chunk 數與 `totalChunks` 對帳並顯示尾段遺失警示。
- **使用者暫停意圖與重連競態**：主程序維護 `userPauseIntent` 與單調 `operationGeneration`。只有使用者明確 pause（含重連途中）設為 true，只有使用者明確 resume／start／新 session 清除；transport 斷線自動 PAUSED 不代表使用者暫停。重連途中使用者按 pause MUST 立即遞增 generation、取消待執行／已排程的 auto-resume，即使尚無 WebSocket 也先記錄意圖；重連後必要時以冪等 pause 取得權威 ack，且維持 PAUSED、不送 auto-resume。任何 auto-resume 在送出前最後一刻 MUST 重驗 `userPauseIntent === false`、generation 未變、session／server_instance 相同且斷線前為 RUNNING；任一不符即不得送出，直到使用者之後明確 resume。
- **逾時與心跳**：預設值集中於常數並可在測試用假時鐘覆寫：啟動健康檢查 10 秒、ticket TTL 15 秒／單次、command ack timeout 5 秒、READY 無連線 30 秒、斷線寬限 30 秒、paused idle 10 分鐘、STOPPED/FAILED tombstone 30 秒、WS 發送 timeout 5 秒（避免慢消費者卡死 sender，逾時視為斷線）、main heartbeat 5 秒／15 秒未 ack 視為斷線。App 關閉時 stop/session 清理不等逾時。
- **FastAPI 重啟失效**：session、stream、ticket、command cache 全部只在記憶體；新行程有新的 `server_instance_id`、Token，並以新埠或同埠重新啟動由主程序記錄。舊 session 查詢／申請 ticket 回 404／410（`STALE_SESSION`），舊 ticket WebSocket 握手被拒絕。主程序以 `server_instance_id` 與連線結果偵測 stale，標記目前 session 為 failed／stale 並要求使用者重新開始，不自動建立新 session 或從 index 0 重播。

### 8. Electron 主程序代理、IPC 與 React Viewer

- **主程序新模組（規劃）**：`src/main/streaming/service.ts`（公開操作、session 狀態鏡像、所有事件與 metrics）、`src/main/streaming/process.ts`（Python 解析、子程序啟動／健康檢查／終止／stale 偵測）、`src/main/streaming/client.ts`（Bearer HTTP 呼叫、ticket、Node 內建 WebSocket、命令／ack／重連）、共享型別與驗證。與 `src/main/eeg/` 分開，重用其 Python 解析器概念即可，不改變離線 EEG 引擎。
- **主程序代理責任**：以實際 Electron main runtime 驗證可用的內建 Node WebSocket init（`protocols` 與 `headers.Origin: mia-electron-main://eeg-stream`；不可用 fail closed）。驗證 HTTP／WS 來的每個 frame 欄位、型別、session/stream 與單調 sequence；丟棄畸形或重複 frame 並記錄結構化錯誤，不把原始未驗證 JSON 直接轉送 renderer；接受 sequence > lastApplied+1 並計入 gap，拒絕 sequence 不在 `0..total_chunks-1` 的 chunk。儲存 `totalChunks`／`totalSamples`；於終止 status 或重連摘要對帳尾段，更新 `missingTailChunks`／`incomplete` 並將缺少尾段計入 `missedChunks`（不與內部 gap 重複）。追蹤 `lastAppliedSequence`、`missedChunks`（gap 累計）、`duplicateChunks`、`proxyDroppedChunks`／`proxyDroppedSamples`；以 `received_timestamp` 與主程序收到時間差計算延遲（同機牆鐘，負值夾為 0 並記錄異常）；將伺服器 dropped 計數、代理丟棄與 connection 狀態合併為 status 事件，狀態變更即送、持續計數更新節流（例如 ≤4 Hz），chunk 事件則每塊即時送。送往 renderer 的待遞送 queue 固定上限 32 chunks，滿載 drop-oldest、保留最新並更新 proxy drop／missed，Stop／session 重置清空。
- **重連**：主程序偵測非預期斷線後進入 `reconnecting`，在 30 秒內以 backoff（例如 250 ms、1000 ms、2000 ms）重新取得新 ticket 並連線，最多至寬限期。成功後僅在斷線前為 RUNNING、`userPauseIntent === false`、operationGeneration 未變且送出前最後一刻重驗仍成立時送一次明確 resume；若使用者已 pause 或重連途中按下 pause，則不送 resume（重連後維持 PAUSED，必要時先送冪等 pause 取得 ack）。重連途中 pause IPC 必須立即可用、設定意圖並取消所有待執行 auto-resume。若 FastAPI `server_instance_id` 不同、session 404/410、重連逾時或使用者 stop，停止重連並進入 failed／stale／stopped（依原因）。主程序 never 自動 create 新 session。
- **IPC 白名單與 preload**：`src/shared/channels.ts` 新增 invoke 頻道（例如 `eegStreamGetStatus`、`eegStreamStart`、`eegStreamPause`、`eegStreamResume`、`eegStreamStop`、`eegStreamSetSpeed`）與 event 頻道（`eegStreamChunk`、`eegStreamStatus`），全部加入既有 `INVOKE_CHANNELS`／`EVENT_CHANNELS` 凍結清單；`src/shared/validation.ts` 驗證 `setSpeed` 等輸入；`src/preload/bridge.ts` 只暴露固定 `window.mia.eegStream` 方法與事件訂閱；`src/main/ipc.ts`／`ipc-handlers.ts` 沿用受信任 sender 與 `Result` 包裝。Event payload 不得含 URL、Token、ticket、Authorization header 或服務埠。
- **Renderer**：新增 `src/renderer/src/store/stream-store.ts`（Zustand）與即時面板元件整合進既有 `EegModule`，不新增獨立應用／視窗。Store 保存工作階段狀態、連線／metrics、最多 60 秒（依目前時間窗）的滾動樣本；以 `session_id`／`stream_id` 過濾事件與去重 sequence（≤ 已套用值忽略、> 已套用值+1 接受並記缺口）；停止／失敗／新 session／卸載時清空並取消訂閱。Canvas 重用 `eeg-draw.ts` 的列配置／通道標籤／配色與 µV 振幅縮放，先由滾動原始樣本計算每像素 min/max envelope 再繪製，時間軸依樣本索引／sampling_rate，不依牆鐘或速度；遇到 sequence 缺口／dropped／missed 必須在缺口邊界中斷波形、不得連接前後樣本或插值，並顯示缺口標記。控制項：開始、暫停／繼續、停止、速度（0.5×／1×／2×／4×）；重連中 Pause／Stop 仍可用，按 Pause 立即送主程序記錄 `userPauseIntent`、阻止 auto-resume（確認前不捏造已暫停）。監控列顯示連線狀態、工作階段、速度、延遲 ms、最後序列、接收計數、`totalChunks`、`missingTailChunks`、`incomplete`、dropped／proxyDropped／missed／重複計數與警示；終止時已套用唯一 chunk 少於 `totalChunks` 或 `missingTailChunks>0`／`incomplete=true` 必須顯示「串流不完整／尾段遺失」警示，不得顯示為正常完整播畢。狀態與錯誤使用繁體中文並以合適的 live region／按鈕 accessible name 呈現。
- **非回歸**：即時面板是 EEG 模組附加區塊／模式，進入／離開或停止串流不卸載既有離線開啟檔案與其 store 狀態；不修改 `eeg-store.ts` 既有離線操作語意、不改 `eeg-draw` 已離線使用的輸出、不改 `EegViewer` 離線流程。正式 CSP 維持 `connect-src 'self'`，不新增 renderer 網路權限。

### 9. 治理、本地與遠端邊界

- 本 change 的 destination 固定為 `local`，串流 server 只監聽 loopback，主程序不提供遠端串流開關。任何 `remote`／`x570`／URL destination 建立 session 或命令一律拒絕；不建立 WSS client，不把 fixture 上傳雲端或遠端。
- 內建 fixture 是 T0 合成測試資產，使用固定 `dataset_id="mia-eeg-fixture"`／`dataset_version="1.0.0"` 作 request binding 與版本追蹤，但不建立／修改 `datasets/manifests`、`approvals`、`lockfiles`，也不宣稱它的 `remote_transfer` 已核准。它不能用於遠端傳輸；若未來要新增資料集來源，必須以獨立 change 接入既有 governance `verify_and_gate`／`read_for_use`，檢查 manifest／approval／license／lockfile 後才可讀取，不得繞過。
- 既有 `POST /api/v1/eeg/analyze` 與 `_enforce_remote_transfer_gate` 保持不變；測試需覆蓋 `MIA_REQUIRE_REMOTE_TRANSFER_GATE=1` 下缺少 headers／未核准 remote_transfer 仍 403、已核准資料集流程仍成功，確保新增本機串流不削弱遠端治理。
- 未來 `add-remote-streaming-x570` 才處理跨機：需 WSS/TLS、主程序憑證管理、destination allowlist、在建立 session／傳出任何樣本前通過 `remote_transfer` gate、遠端後端只接受加密通道且 token 不入 URL，renderer 仍只透過主程序代理；本 change 先把 ticket/subprotocol 與 schema 設計成可延伸，但不預先開放遠端。

### 10. 日誌、隱私與可觀測性

- Python 與 Electron 主程序使用結構化欄位記錄生命週期：`event`、`session_id`、`stream_id`、`request_id`、`state`、`reason`、`sequence_range`、`dropped_chunks`、`proxy_dropped_chunks`、`missed_chunks`、`latency_ms`、`error_code`、時間；不記錄 `samples`、raw EDF bytes、檔案內容、token、ticket、Authorization、Origin 或 `Sec-WebSocket-Protocol` 完整 header 值。FastAPI／uvicorn access log 需停用或只保留不含 header／query secret 的摘要；WebSocket 成功回應只協商 `mia.v1`，MUST NOT 回傳 ticket；錯誤回應僅含穩定錯誤碼與可讀訊息，不回印秘密或樣本。
- 測試以 log capture 檢查正常串流、認證失敗、錯誤 Origin、ticket 重用、溢位、代理丟棄與斷線流程，斷言日誌含 session/request/sequence 追蹤資訊且不含 Token／ticket／原始樣本陣列／完整 header 值（Authorization／Origin／Sec-WebSocket-Protocol）。主程序狀態 DTO 與 IPC payload 同樣不含 URL／埠／Token／ticket。
- 監控欄位由伺服器 status 與主程序量測合併：connectionState、sessionState、speed、lastSequence、totalChunks、receivedChunks、receivedSamples、missingTailChunks、incomplete、droppedChunks、droppedSamples、proxyDroppedChunks、proxyDroppedSamples、missedChunks、duplicateChunks、lastLatencyMs。伺服器 drop counters 為 buffer overflow 主來源；proxyDropped 為主程序待遞送佇列滿載丟棄；missed 為主程序／renderer 觀察到的 sequence gap（含 in-flight 遺失、代理丟棄與尾段缺失）；分開呈現避免混淆。

### 11. 後續演進路線（非本 change 範圍）

以下為「模擬重播 → 因果處理 → 模型推論 → 即時 UI」的分階段規劃；每個後續 change 都必須包含可操作的 UI 與人工驗收，不以純後端 API 作為完成。本 change 不建立這些 change 目錄，也不先實作其功能。

1. **`add-causal-eeg-preprocessing`（共用因果前處理）**：建立**唯一一份** causal／stateful 前處理模組，供訓練資料以串流順序重播與即時推論共同使用；包含 filter／resample（若需要）、state 跨 chunk 延續、視窗／epoch 緩衝與 artifact 處理介面。禁止把既有離線 MNE 零相位 `raw.filter` 當成 streaming 前處理；以 parity 測試驗證同一來源經訓練用的重播切塊與 streaming 模式輸出在容許誤差內一致。版本寫入 `processing_version` 與模型／評估紀錄；UI 顯示目前前處理版本、暖機狀態與 epoch 緩衝進度。
2. **`add-sleep-edf-governance-and-splits`（Sleep-EDF onboarding 與切分）**：沿用既有 Library／Downloads／Catalog／Sources 與 Governance 新增 Sleep-EDF（Sleep-EDF Expanded sleep-cassette 優先）manifest／approval／license snapshot／lockfile／lineage 與 hypnogram 匯入；不重建下載中心。**Wake-trimming 規則**：以 hypnogram 為準，只裁除每個 recording 睡眠區段前、後（第一個至最後一個非 Wake 分期之外）的 Wake，睡眠區段內的短暫覺醒仍保留為 Wake 類別；裁切邊界、規則版本與產生的衍生紀錄寫入 provenance，所有通道／下游切分套用同一邊界，不得以固定猜測時長或隨機丟 epoch。**Subject-wise split**：以受試者為不可分割單位，同一受試者的所有 recording 必須落在同一 split（train／validation／test），不得跨 split 洩漏；split 清單與版本存於受控 metadata／評估紀錄。UI 在既有 Library／Downloads／Evaluation 顯示資料集、睡眠區段裁切與 split 資訊。
3. **`add-sleep-staging-streaming`（睡眠分期推論）**：以第 1 項共用前處理訓練與評估 Sleep-EDF 分期模型（先用 PyTorch；是否匯出 ONNX／runtime 由該 change 決定，不在此假設）。串流推論必須把 **30 秒 epoch 累積時間**與模型推論時間分開量測與呈現：至少分開 `epoch_accumulation_ms`、`preprocess_ms`、`inference_ms`、`transport_ms` 與 `end_to_end_ms`；UI 明確區分「等待 30 秒 epoch 期滿」與「模型推論中／推論延遲」，不得把累積時間誤標為模型延遲。評估沿用既有 evaluation／model registry 概念，但擴充其目前假設 EDF annotations 的資料模型以支援 hypnogram。UI 顯示即時分期、epoch 進度、信心值與延遲分解。
4. **`add-chb-mit-seizure-detection`（癲癇偵測）**：以既有 Governance 與 Library／Downloads onboarding CHB-MIT，採 same-subject/person-wise 切分（同一病患的 recordings 不跨 split），建立事件級評估（sensitivity、false alarm rate、延遲、受試者外表現）與即時警示 UI；重用本 change 的傳輸、session、丟棄監控與 UI 模式，不重寫傳輸層。
5. **`add-remote-streaming-x570`（遠端部署）**：在 x570 提供遠端 FastAPI/PyTorch（或選定 runtime）串流與推論，WSS/TLS、主程序憑證設定、destination allowlist、`remote_transfer` 治理 gate、遠端資源與日誌清理；renderer 仍不得直接連線、Token 不入 URL、正式 CSP 維持不變。未通過治理與加密要求的資料不得離開本機。

### 12. 測試與驗證策略

- **Python 單元／整合**：`backend/tests/test_eeg_stream_replay.py`（fixture 中繼資料與 SHA、切塊與索引、事件欄位與時間戳、速度不變量、環形緩衝容量／溢位 drop-oldest／drop range／注入慢速消費者確定性觸發溢位／清理）；`backend/tests/test_eeg_stream_session.py`（狀態機合法／非法轉移、重複 command_id、Pause 保留未送緩衝並續送、Pause→Resume 樣本連續、斷線時 in-flight 缺口與未送資料保留、重連不重播、READY／disconnect／paused timeout、寬限期屆滿 STOPPED(disconnect_timeout) 清理、EOF、terminal status 的 total_chunks／total_samples／last_emitted_sequence、摘要查詢不含 samples、tombstone、重啟 stale）；`backend/tests/test_eeg_stream_api.py`（Bearer Token、ticket 單次／TTL／跨 session、Origin 必須精確符合、回應子協定只 `mia.v1` 不含 ticket、日誌 capture 不含 header/ticket、單一消費者、WS 命令、畸形 frame、慢速消費端與 outbound 有界／send timeout、Stop 清空佇列、子程序 stdin EOF 自行退出、loopback／remote destination 拒絕、既有 remote gate 回歸）。使用 pytest、FastAPI TestClient／anyio 與假時鐘，不實際等待 30 秒。
- **Electron 主程序／共享契約**：新增 `tests/unit/eeg-stream-service.test.ts`（子程序生命週期、健康逾時、Token stdin、父程序關閉／stdin pipe 行為、關閉清理不遺留子程序、封裝模式 resources 僅含模組/fixture 且缺 Python 的明確錯誤、stale 偵測）、`tests/unit/eeg-stream-client.test.ts`（以實際 Electron runtime 驗證 WebSocket init 可送 Origin/protocols、ticket subprotocol、代理 schema 驗證、dedupe、gap missed、`proxyDropped` 有界佇列注入、reconnect、`userPauseIntent` 與重連途中 pause 競態、metrics、無秘密日誌；尾段對帳：最後 chunk in-flight 遺失、多個尾段 chunk／代理清理截斷、完整 80 chunks 不誤報、terminal status 遺失後由摘要確認完整或不完整，欄位 totalChunks／missingTailChunks／incomplete 與 missedChunks 不重複計數）、`tests/unit/eeg-stream-ipc.test.ts` 或擴充 `preload-bridge`／`ipc-handlers`／`security` 測試（allowlist、trusted sender、CSP 仍 `connect-src 'self'`、型別驗證）。以注入假的子程序／WebSocket／時鐘避免一般測試真的 spawn，另以實際 Electron main runtime 測試 Node WebSocket 能力（不可只跑系統 Node）。
- **Renderer**：新增 `tests/renderer/eeg-stream.test.tsx`（面板狀態、canvas 繪製與多通道列、序列缺口處中斷不連線不插值、Pause／Resume／Stop／Speed 控制對應、重連途中 Pause 可用且優先於 auto-resume、監控 dropped／proxyDropped／missed 數值與警示、終止 status 的 totalChunks 與已套用 chunk 數不符／missingTailChunks>0／incomplete 顯示「串流不完整／尾段遺失」且不宣稱完整、重複／舊 session 事件忽略、跳號事件接受並記缺口、bounded buffer、卸載取消訂閱、離線 EEG 狀態保留）並執行既有 `tests/renderer/eeg.test.tsx` 不回歸。
- **整合與真實 E2E**：先建立第一個檢查點整合測試：真實 Python 本機 FastAPI subprocess＋實際 Electron main runtime client（非系統 Node）經 loopback WebSocket 接收 fixture 完整 80 個 chunk，核對 sequence 0–79、first_sample_index、sample_count、signal_timestamp、channel/sample 值與無重複後才進 UI。再擴充整合測試覆蓋完整生命週期、注入慢速消費者溢位、ticket Origin/子協定與日誌、尾段 in-flight／代理清理遺失後終止 status 或摘要對帳、停止後無子程序／計時器殘留、遠端 gate 回歸；`tests/e2e/run-e2e.mjs` 在既有 built app 啟動本機串流、確認 canvas 繪出多通道與缺口斷開、操作 Pause／Resume／Speed／Stop、確認 renderer 無直接網路／CSP 未變。若第一版只在開發 `.venv` 驗證，E2E 文件需明載 workspace `.venv` 前提；實作前基準的 E2E 啟動失敗需先記錄／排除。
- **整體回歸**：`npm run typecheck`、`npx vitest run`（既有與新增）、`.venv/bin/python -m pytest backend/tests -q`、`npm run test:e2e`（具 `.venv` 環境）；確認無新增 npm／requirements 套件，`datasets/manifests`、`datasets/approvals`、lockfile 與既有離線 EEG 測試未變更其行為。

## Risks / Trade-offs

- **僅本機與 `.venv` 前提** → v1 明確只支援單機 loopback 與 workspace `.venv`；打包版若無 `.venv` 顯示不可用；未來 `add-remote-streaming-x570`／部署 change 才解決 runtime 佈署。不在 v1 偷渡 Python bundle。
- **Ticket 放在 WebSocket subprotocol header 與原生 Node WebSocket init** → 不進 URL 且不需新套件；已在實際 Electron 45.8.2 runtime 驗證 init 可送 `Origin` 與 protocols，但此為非標準 DOM 擴充，必須以實際 Electron main runtime 測試鎖定並在不可用時 fail closed；伺服器只回 `mia.v1`、日誌不記 header。若未來 runtime 行為變動，才評估引入經過審查的 WS 套件或替代 client。
- **Drop-oldest 會犧牲舊樣本** → 對即時監看可維持低延遲與最新波形；代價是序列缺口與可能漏掉短暫事件。Specs 明確要求顯示 dropped／missed，未來事件偵測需另外設計持久化或更大緩衝，不假設本緩衝無損。
- **重連不重播可能遺失 in-flight chunk（含尾段）** → 保證不重複、不從頭重播與 bounded 行為；未送出的緩衝 chunk 保留並於 resume 後續送，已交傳送層的 in-flight 遺失以 sequence gap／missed 呈現且 UI 斷開波形。最後一個或多個尾段 chunk 若在 in-flight、代理佇列或 terminal cleanup 遺失，主程序仍以 `total_chunks` 對帳並設定 `missingTailChunks`／`incomplete` 與「串流不完整／尾段遺失」警示，不偽造完整播畢；若未來模型需要完整連續訊號，再以 ACK／可重播窗口擴充，不在 foundation 先複雜化。
- **慢速 consumer／renderer 的分層佇列** → ring buffer、最多 1 個 in-flight chunk、主程序 32-chunk 待遞送佇列與前端 60 秒窗皆有界；任何丟棄以 dropped／proxyDropped／missed 呈現且波形斷開，不讓慢速端造成延遲無界或記憶體成長。代價是可能遺漏短暫訊號，臨床連續性需求需另案設計。
- **FastAPI 重啟／App 結束會丟失記憶體工作階段** → 這是明確 stale 語意，避免以舊 ID 靜默接續；使用者需重新開始，UI 顯示明確訊息。
- **JSON 樣本負載** → 對 4 通道／256 Hz 足夠且易除錯；未來多通道高頻可能需二進位格式，但協定版本與欄位可分離，避免現在先最佳化未驗證瓶頸。
- **不打包 Python 與既有 `electron-builder.yml` 缺口** → 以 `extraResources` 加入串流模組與 fixture 並提供不可用提示；若要求完全免 `.venv` 的安裝包，属後續部署 change。
- **兩個 Python 子程序（離線 EEG 與本機串流）** → 資源用量增加但隔離故障；生命週期各自清理，維持離線 EEG 穩定。測試關閉 App 時確認兩者皆終止。
- **Fixture 綁定命名可能被誤認為治理資料集** → 文件與 UI 明示其為內建 T0 測試來源、無 manifest／approval、不得遠端傳輸；未來外部資料集必須走 governance gate，不沿用 fixture 路徑繞過。
- **CSP 不變與 IPC 體積** → 所有資料經 IPC 可能在高頻時成為瓶頸；v1 以 fixture 頻率與 4 通道驗證，必要時以節流、批次或未來 binary IPC 優化，但不改 `connect-src 'self'`。

## Migration Plan

1. 先新增 Python 串流核心、本機 FastAPI 與單元／整合測試；此階段不改既有遠端後端與離線 EEG。
2. 新增 Electron 主程序本機子程序監督／代理、共享型別／驗證與 IPC／preload；更新 `electron-builder.yml` extraResources；跑型別檢查與主程序測試。**第一個檢查點**：以實際 Electron main runtime 經 loopback WebSocket 接收 fixture 完整 80 個 chunk 並核對 sequence／索引／樣本，通過才進 UI。
3. 新增 renderer 即時面板／store／canvas 整合與監控 UI；跑 renderer 測試與既有離線 EEG 回歸。
4. 完成真實 loopback 整合與 E2E、文件（本機啟動、認證、狀態機、限制）與全量回歸，再交付人工驗收。
5. 回滾：移除新增的 `backend/streaming/`、主程序 streaming 模組、IPC/preload/shared 新增項、renderer 串流面板／store、`electron-builder.yml` 的串流 extraResources 與文件；不涉及資料遷移或既有 manifest／approval／lockfile，既有離線 EEG、遠端後端與其他模組可獨立運作。

## Open Questions

無阻擋本 change 的未決問題；未來路線圖中的模型格式、Sleep-EDF 其他 cassette 子集與 CHB-MIT 納入範圍，由各自 change 在提案與設計階段決定，不影響本 change 的契約與實作。
