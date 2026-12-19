# Tasks

## 1. 後端 FastAPI 與 PyTorch 分析服務

- [x] 1.1 建立 `backend/requirements-server.txt`、`backend/server/` 套件與 `backend/tests/test_server.py`，實作不需驗證的 `GET /health`（`status`、`service`、`version`、Python/MNE/PyTorch 版本、`cudaAvailable`、`deviceName`、`device`）；以 `.venv/bin/python -m pytest backend/tests -q` 驗證 health 欄位與無 CUDA 時仍回 200、`MIA_BACKEND_DEVICE=cpu` 生效
- [x] 1.2 實作 `backend/server/analysis.py`：以 MNE 讀取原始檔、選取資料通道、限制分析長度與通道數，將資料轉為 PyTorch 張量（優先 CUDA、否則 CPU）計算 Welch PSD、delta/theta/alpha/beta/gamma 絕對與相對功率及主頻率；以 pytest 驗證 `fixture.edf` 四通道、Pz 主頻率約 10 Hz、頻帶值非負且相對比例總和約 1、回應含 `engine` 版本與裝置
- [x] 1.3 實作 `POST /api/v1/eeg/analyze` multipart 上傳（主檔 `file`、可選 `companions`、暫存目錄與串流大小限制、threadpool 分析、錯誤對應 413/422）；以 pytest 驗證 EDF、BrainVision `.vhdr` 加 `.eeg`/`.vmrk` 夥伴檔、損毀檔與不支援副檔名回 422、超過 `MIA_BACKEND_MAX_UPLOAD_MB` 回 413 且後端續存
- [x] 1.4 實作可選 Bearer Token 保護（`MIA_BACKEND_API_TOKEN` 非空時 `/api/v1/*` 缺少或錯誤 Token 回 401 且不執行分析、`/health` 維持公開、Token 不出現在回應或錯誤）與環境變數設定（`MIA_BACKEND_DEVICE`、`MIA_BACKEND_MAX_UPLOAD_MB`、`MIA_BACKEND_MAX_ANALYZE_SECONDS`、`MIA_BACKEND_MAX_CHANNELS`）；以 pytest 驗證各 Token 與設定情境

## 2. Docker 開發與 x570 GPU 部署設定

- [x] 2.1 新增 `backend/Dockerfile`（官方 CUDA PyTorch runtime 基底、非 root 使用者、安裝 `requirements-server.txt`、healthcheck、EXPOSE 8787、uvicorn 啟動）與 `.dockerignore`；以 `tests/unit/docker-config.test.ts` 靜態驗證 Dockerfile 關鍵指令與排除清單
- [x] 2.2 新增 `docker-compose.yml`（NVIDIA GPU reservation、可設定 host/port 8787、Token/上傳上限/裝置環境變數、資料 volume、healthcheck、重啟策略）與 `docker-compose.dev.yml`（`backend/` 原始碼掛載與 `--reload`）；以 `tests/unit/docker-config.test.ts` 驗證 Compose 設定與 `npm run typecheck` 通過
- [x] 2.3 在 `package.json` 新增 `backend:dev`、`backend:test`、`docker:up`、`docker:dev`、`docker:down`、`docker:logs`、`dist:mac:x64`、`dist:mac:arm64` 腳本；以 `node -e` 讀取 `package.json` 驗證腳本存在且指令與 Dockerfile／設計一致
- [x] 2.4 在 `README.md` 加入 x570 Docker 開發與部署章節（NVIDIA 驅動／Container Toolkit、`.env` 環境變數、`docker compose up -d --build`、healthcheck 與 logs、`docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build` 開發模式）與 `curl /health` 驗證指令；核對文件中指令與 npm 腳本一致

## 3. 主程序後端設定與服務

- [x] 3.1 擴充 `src/shared/types.ts`（`BackendConfigState`、`BackendInfo`、`BackendConnectionStatus`、`BackendAnalysisResult`、`SettingsSnapshot.backend`、`MiaApi.backend`）、`src/shared/channels.ts`（`backend:saveConfig`、`backend:testConnection`、`backend:analyzeEeg` 納入 invoke 白名單）與 `src/shared/validation.ts`（`validateBackendConfigInput`：http/https URL、可留空清除、Token 規則、長度上限）；新增 `tests/unit/backend-config.test.ts` 驗證合法／非法 URL 與 Token 輸入，並更新既有 `tests/unit/validation.test.ts`／`preload-bridge.test.ts`；`npm run typecheck` 通過
- [x] 3.2 實作 `src/main/backend/config-store.ts`（`<userData>/mia-backend.json`、Token 以 `SecretCipher` 加密、無安全儲存時標記 `tokenWeakStorage`、保留／更新／清除 Token、重啟載入、損毀檔安全退回預設）；於 `tests/unit/backend-config.test.ts` 驗證持久化、檔案不含明文、DTO 僅 `hasToken`／`tokenWeakStorage`、保留與清除 Token、重啟載入
- [x] 3.3 實作 `src/main/backend/service.ts`：`testConnection()` 呼叫 `GET /health`（延遲 ms、版本／CUDA 資訊、逾時與錯誤正規化、未設定不發請求）與 `analyzeEeg(path)`（multipart 上傳、BrainVision 同目錄 `.eeg`/`.vmrk` 夥伴檔、Bearer Token 標頭、檔案大小檢查、HTTP 錯誤解析、逾時）；以 `tests/integration/remote-backend.test.ts` 啟動真實 uvicorn 後端驗證成功分析、401、無效位址與未設定錯誤，且任何錯誤訊息不含 Token
- [x] 3.4 接上 IPC 與主程序組裝：更新 `src/main/ipc-handlers.ts`（`backend:saveConfig` 回傳完整 snapshot、`backend:testConnection`、`backend:analyzeEeg` 路徑驗證）、`src/main/index.ts`（建立 `BackendConfigStore` 與 `BackendService`）、`src/main/ipc.ts` 白名單；以 `tests/unit/ipc-handlers.test.ts` 驗證非法參數被拒絕且程序不崩潰、snapshot 只含 `hasToken`、呼叫 `backend:analyzeEeg` 失敗回傳錯誤 Result；`npm run typecheck` 通過

## 4. 渲染端設定與 EEG 遠端分析

- [x] 4.1 擴充 `src/renderer/src/store/app-store.ts`（`SettingsCategory` 加入 `backend`）、新增 `useBackendFormStore`（URL／Token／清除 Token／已儲存值、草稿保留與還原）、更新 `SettingsAside`／`SettingsModule`／`SettingsSidePane` 顯示「遠端後端」分類與摘要；以 `tests/renderer/settings.test.tsx` 更新分類數量並驗證切換至遠端後端表單與草稿保留
- [x] 4.2 實作 `BackendSettings` 表單：URL 即時驗證、Token 密碼欄位與 `hasToken` 遮蔽提示、清除 Token 核取方塊、儲存／還原、「測試連線」測試中／成功（延遲與版本、PyTorch/CUDA/MNE 資訊）／失敗（可讀原因）／未設定不呼叫；以 `tests/renderer/backend.test.tsx` 驗證各情境與 `mia.backend.saveConfig` 呼叫參數
- [x] 4.3 擴充 `useEegStore`（`analysis`、`analysisLoading`、`analysisError`、`runRemoteAnalysis`，載入或切換檔案時清除）與 `EegSidePane`「遠端 GPU 分析」區塊（未設定引導與前往設定按鈕、執行按鈕、引擎裝置／耗時／分析長度、每通道主頻率與頻帶比例表格、錯誤不影響本機波形）；以 `tests/renderer/backend.test.tsx` 驗證成功、失敗保留波形、未設定引導與切換檔案清除
- [x] 4.4 更新 `tests/renderer/helpers/mock-mia.ts`（backend API mock 與 snapshot 預設 `backend`）及既有 renderer 測試對 snapshot／settings 分類的假設，使 `npx vitest run tests/renderer` 全部通過

## 5. 文件、E2E 與整合驗證

- [x] 5.1 更新 `README.md`：新增 MBP 部署章節（`npm run dist:mac` dmg/zip、未簽章 Gatekeeper 處理、Developer ID 簽章／公證、x570 Tailscale／區網／SSH tunnel 連線、防火牆與 API Token 安全提醒）、遠端後端 API 與環境變數、專案結構與測試指令；核對文件指令與實際腳本一致
- [x] 5.2 擴充 `tests/e2e/run-e2e.mjs`：以 `.venv/bin/python -m uvicorn` 啟動真實 FastAPI 後端（隨機 port + `MIA_BACKEND_API_TOKEN`），在設定頁輸入 URL／Token、儲存、測試連線並驗證延遲與 PyTorch/MNE 資訊，EEG 載入後執行遠端分析並驗證 Pz 主頻率約 10 Hz 與裝置欄位，結束時關閉後端；執行 `npm run build && npm run test:e2e` 通過
- [x] 5.3 執行完整品質閘門 `npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e` 並修正所有失敗；確認 `npx electron-builder --dir` 仍可產生封裝目錄
- [x] 5.4 執行 OpenSpec 驗證：`openspec validate add-remote-gpu-backend --strict` 與 `openspec status --change add-remote-gpu-backend`，確認所有 artifacts 與 tasks 完成且可進入歸檔

## Workflow follow-up

- 完成實作與驗證後，使用 OpenSpec archive 流程歸檔 `add-remote-gpu-backend`，將 `remote-gpu-backend` 新 capability 與 `app-settings` 的修改合併至 `openspec/specs/`。
- 於實機（x570 安裝 Docker 後）執行 `docker compose up -d --build` 與 `/health` 檢查、於 MBP 執行 `npm run dist:mac` 與 Tailscale 連線測試，並將結果補充至 README（若開發環境無 Docker／macOS 則標記為待實機驗證）。
