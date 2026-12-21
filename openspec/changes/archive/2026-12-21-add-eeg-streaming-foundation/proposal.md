# Proposal

## Why

MIA 已能以 Python/MNE sidecar 離線讀取 EDF/BDF/BrainVision／EEGLAB/FIF 並在 React 顯示多通道波形與 PSD，也有具 Bearer Token、治理 gate 與測試的 FastAPI 遠端分析後端；但目前沒有任何即時 EEG 資料路徑，無法在取樣持續產生時驗證串流、背壓、工作階段控制與即時介面。若直接跳到模型推論，將無法分辨問題來自訊號傳輸、時間對齊、重連、前端效能或模型本身。

本 change 直接在既有 MIA 建立第一個可執行的垂直切片：本機 fixture EDF 重播 → 有界環形緩衝區 → 本機 FastAPI WebSocket → Electron 主程序代理 → 允許清單 IPC → React 即時多通道波形，支援 Pause／Resume／Stop／Speed 與連線／延遲／丟棄監控。此切片同時固定事件契約、狀態機、安全邊界與未來因果處理／模型推論可沿用的接口，不另起專案。

## What Changes

- **本機重播來源與串流契約**：以內建 `fixture.edf`（4 通道、256 Hz、10 秒）建立可重現的固定 125 ms 切塊、序列、樣本索引、來源訊號時間戳、必要事件欄位與播放速度節奏；速度只改發送節奏，不改 `sampling_rate`、`signal_timestamp` 或樣本索引。
- **有界緩衝與傳輸**：使用預配置的有限容量 NumPy 環形緩衝區；溢位時丟棄最舊尚未發送的區塊並保留最新資料，回報序列缺口與丟棄計數，不無界成長或阻塞來源。
- **工作階段生命週期**：實作 CREATED／READY／RUNNING／PAUSED／STOPPED／FAILED 狀態機、Pause→Resume 樣本連續、重複命令冪等、逾時清理、斷線自動暫停與同工作階段續傳（不重播、不重複 chunk）、FastAPI 重啟後舊工作階段失效。
- **主程序 FastAPI 與安全代理**：Electron 主程序延遲啟動／監督僅監聽 loopback 的本機 FastAPI、持有每行程隨機 API Token，父程序 stdin 關閉時子程序自行清理退出；以短效單次 ticket 與固定非秘密 `Origin`（經 WebSocket subprotocol 傳遞，不放 URL）認證，回應只協商 `mia.v1` 且不回傳 ticket、不記錄 header；主程序以實際 Electron runtime 驗證的內建 WebSocket 代理事件，renderer 不直接連線、不持有 Token／ticket／URL，正式 CSP `connect-src 'self'` 不變。伺服器與主程序所有 chunk 佇列有界，慢速消費端／renderer 不得造成無界記憶體。
- **IPC 與即時 Viewer**：新增允許清單主程序→renderer 事件與 preload API；EEG 模組提供本機串流面板、即時多通道波形（依樣本時間軸而非牆鐘，序列缺口／丟棄處斷開不連接）、Pause／Resume／Stop／Speed 控制（重連途中仍可按 Pause 且優先於 auto-resume），以及連線狀態、延遲、序列、丟棄、代理丟棄、缺口與錯誤監控。
- **不影響既有功能**：既有離線 EEG 波形／PSD／中繼資料、遠端 GPU 分析、資料集 Manifest／Approval／Lockfile、治理／隱私規則、Library／Downloads／Sources 模組維持不變；不新增 npm 或 Python runtime 套件。

## Capabilities

### New Capabilities

- `eeg-stream-replay`: 定義 fixture EDF 重播來源的固定樣本切塊、串流事件必要欄位、訊號時間戳／樣本索引與播放速度節奏，以及有限容量環形緩衝區的溢位丟棄策略。
- `eeg-stream-session`: 定義串流工作階段狀態機、命令冪等與時序邊界、來源／版本／request-id 綁定、斷線續傳、逾時清理、重啟後失效與終止狀態的首尾行為。
- `eeg-stream-transport`: 定義僅 loopback 的本機 FastAPI 串流服務生命週期、主程序專用 Bearer Token／單次 ticket 認證、Electron 主程序 WebSocket 代理與允許清單 IPC、CSP／憑證隔離、遠端傳輸治理邊界及不洩漏樣本或憑證的監控日誌。
- `eeg-stream-viewer`: 定義 React 即時多通道波形顯示、Pause／Resume／Stop／Speed 控制、有界前端緩衝、重複事件防護、連線／延遲／丟棄監控，以及既有離線 EEG 檢視器不退化。

### Modified Capabilities

（無；既有 `eeg-viewer`、`desktop-shell`、`app-settings`、`remote-gpu-backend`、`dataset-governance` 的行為要求不變。）

## Impact

- 新增 Python 本機串流服務模組與測試（`backend/streaming/`、`backend/tests/`），重用既有 `.venv` 的 FastAPI、uvicorn/websockets、NumPy、MNE；不改動遠端 `backend/server/app.py` 行為或既有治理資料。
- 新增 Electron 主程序串流服務管理、WebSocket 代理、IPC handlers／preload／共享型別與驗證（`src/main/`、`src/preload/`、`src/shared/`、`src/main/index.ts`）；`electron-builder.yml` 需將本機串流模組與 fixture 納入 `extraResources`，仍不打包 Python 或 `.venv`。
- 新增 React 即時串流 store／面板／canvas 繪製整合（`src/renderer/`）與對應 renderer 測試；不改動既有離線 EEG 操作流程。
- 文件記錄本機啟動方式、認證與生命週期、已知限制（不支援遠端／DSP／ML／其他資料集）與後續變更路線圖。
- 明確不在本 change 範圍：ML 模型、DSP／濾波演算法、Sleep-EDF／CHB-MIT 下載或治理變更、x570／遠端部署、裝置 adapter、MNE-LSL／Redis／Kafka／ONNX、修改既有 Manifest／Approval／Lockfile 或既有離線 EEG 分析。
