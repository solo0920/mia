# Proposal

## Why

目前 MIA 的 EEG 分析只依賴 MBP 本機的 Python/MNE sidecar，無法使用 x570 上的 PyTorch 與 GPU；而團隊的推論工作負載（PyTorch）與 GPU 伺服器都集中在 x570。需要一個可在 x570 以 Docker 開發與部署的 GPU 後端，並讓 MBP 上的原生 macOS App 透過 Tailscale 或區網安全地連線使用，同時保留離線可用的本機 DICOM／EEG 檢視能力。

## What Changes

- 新增遠端後端服務（FastAPI + MNE + PyTorch）：
  - `GET /health`：不需驗證，回傳服務版本、Python/MNE/PyTorch 版本、CUDA 是否可用與裝置名稱。
  - `POST /api/v1/eeg/analyze`：上傳 EEG 檔（EDF/BDF/FIF/EEGLAB；BrainVision 可附 `.eeg`/`.vmrk` 夥伴檔），以 MNE 讀取、PyTorch（優先 CUDA，否則 CPU）計算 Welch PSD 與各頻帶功率、主頻率，回傳每位受分析通道的頻帶數值與使用的運算裝置。
  - 可選 Bearer API Token（環境變數 `MIA_BACKEND_API_TOKEN`）、上傳大小上限（`MIA_BACKEND_MAX_UPLOAD_MB`，預設 200 MB）、可讀錯誤（401/413/422/500）且不回傳堆疊或 Token。
- 新增 Docker 開發與 x570 GPU 部署設定：CUDA PyTorch runtime 基底映像的 `backend/Dockerfile`、`docker-compose.yml`（NVIDIA GPU reservation、healthcheck、volume、port 8787）、`docker-compose.dev.yml`（原始碼掛載與 `--reload`）、`.dockerignore` 與 npm 腳本（`backend:dev`、`backend:test`、`docker:up`、`docker:dev`、`docker:down`、`docker:logs`）。
- 應用程式新增「遠端後端」設定分類：Backend URL、選填 API Token（`safeStorage` 加密儲存於 `mia-backend.json`，介面與 IPC 僅顯示 `hasToken`）、儲存／還原／測試連線；測試成功顯示延遲與後端版本／PyTorch/CUDA 裝置資訊，失敗顯示可讀原因。
- 主程序新增後端客戶端與 allowlisted IPC：`backend:saveConfig`、`backend:testConnection`、`backend:analyzeEeg`；由主程序直接連線後端（渲染端不直接網路請求、CSP 不變），Token 不進入 IPC 回應或錯誤訊息。
- EEG 模組 side pane 新增「遠端 GPU 分析」：對目前載入檔案執行遠端分析，顯示裝置、耗時與各通道主頻率／頻帶比例；失敗不影響本機波形與時間軸操作。
- macOS（MBP）部署文件：`npm run dist:mac` 產出 dmg/zip、未簽章與 Developer ID 簽章／公證差異、x570 Docker GPU 啟動步驟、Tailscale／區網／SSH tunnel 連線範例、防火牆與環境變數說明。
- 測試：Python 後端 pytest（健康檢查、Token、上傳限制、EDF 分析、BrainVision 夥伴檔、損毀檔）、Electron 主程序整合測試（真實啟動 FastAPI 後端）、renderer 元件測試（設定表單與 EEG 遠端分析）、Docker 設定靜態檢查，以及真實 Electron E2E 擴充（啟動後端、儲存設定、測試連線、執行遠端分析）。

## Capabilities

### New Capabilities
- `remote-gpu-backend`: 遠端 FastAPI + PyTorch GPU 後端服務、Docker 化開發與 x570 部署設定、MBP 應用程式之後端設定／連線測試、EEG 遠端分析整合與 macOS 部署連線需求。

### Modified Capabilities
- `app-settings`: 「設定頁面」要求的設定分類由（一般、EEG 引擎、關於）擴充為（一般、EEG 引擎、遠端後端、關於），並於側邊摘要顯示遠端後端設定狀態。

## Impact

- 影響程式碼：
  - 新增 `backend/server/`（FastAPI 應用與 PyTorch 分析）、`backend/tests/`、`backend/Dockerfile`、`backend/requirements-server.txt`、`docker-compose.yml`、`docker-compose.dev.yml`、`.dockerignore`。
  - 修改 `src/shared/{types,channels,validation}.ts`、`src/main/{index,ipc-handlers}.ts`、新增 `src/main/backend/{config-store,service}.ts`、`src/main/pacs/http.ts` 重用或新增 HTTP 客戶端。
  - 修改 `src/renderer/src/store/{app-store,settings-form-store,eeg-store}.ts`、`SettingsAside/SettingsModule/SettingsSidePane`、`EegSidePane`、新增後端表單 store 與測試。
  - 修改 `package.json` 腳本、`README.md`、既有 renderer/ipc 測試之 mock 與 snapshot 形狀。
- 相依性：Python 後端新增 FastAPI／Uvicorn／python-multipart（MNE、NumPy、PyTorch 已於 `.venv` 與 CUDA 映像）；Electron 不新增 npm 相依套件。
- 網路與資料：x570 需允許 MBP 連到 8787/TCP（建議僅 Tailscale 網段或 SSH tunnel）；上傳的 EEG 檔案僅暫存於後端暫存目錄並於分析後刪除；未實作模型上傳、DICOM 影像 AI 推論與多使用者帳號管理。
- 驗證限制：目前開發主機（x570）未安裝 Docker CLI，容器映像無法在本機實際 build/run；Docker 設定以靜態測試與文件驗證，FastAPI 後端與 PyTorch 分析則以本機 `.venv`（含 CUDA PyTorch）實際啟動測試。MBP 的 macOS 打包與簽章需在 macOS 上以 `npm run dist:mac` 執行。
