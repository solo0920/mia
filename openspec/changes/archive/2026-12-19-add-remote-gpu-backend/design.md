# Design

## Context

- 目前 App 由 Electron 主程序、preload 白名單橋接（`window.mia`）與 React 渲染端組成；所有檔案、程序與網路操作都由主程序執行。本機 EEG 引擎是 `.venv` 的 Python/MNE sidecar（`backend/eeg_service.py`），以 JSON Lines over stdio 通訊，不對外開網路。
- PACS 已建立可重用的模式：設定檔與秘密分開儲存、秘密以 Electron `safeStorage` 加密、透過 `hasSecret`/`secretWeakStorage` 遮蔽呈現、主程序以 `node:http(s)` 發請求、IPC 統一回傳 `Result<T>`。
- x570 是 GPU 主機（PyTorch CUDA 與 MNE 已安裝在 `.venv`），但目前開發環境沒有 Docker CLI，因此容器設定需以靜態測試驗證，FastAPI/PyTorch 服務以 `.venv` 實際啟動測試；MBP 打包需在 macOS 執行。
- 需求見 `proposal.md` 與 `specs/remote-gpu-backend/spec.md`、`specs/app-settings/spec.md`。

## Goals / Non-Goals

**Goals:**
- 在 x570 提供可 Docker 化的 FastAPI + PyTorch（CUDA 優先、CPU 退回）EEG 分析後端，具健康檢查、可選 Bearer Token、上傳上限與可讀錯誤。
- 由 Electron 主程序代理所有後端連線與 Token，提供 allowlisted IPC；設定頁新增「遠端後端」分類與連線測試；EEG side pane 可執行遠端分析並顯示裝置與頻帶結果。
- Docker Compose 開發／部署設定（GPU reservation、volume、healthcheck、dev override）與 npm 腳本；完整的 MBP 打包與 Tailscale／區網連線文件。
- 保持既有離線 DICOM／EEG 功能不受後端可用性影響。

**Non-Goals:**
- 不提供臨床診斷模型、模型訓練／上傳、模型版本倉庫或 DICOM 影像 AI 推論（列為後續變更）。
- 不取代本機 MNE sidecar；EEG 檢視、波形、本機 PSD 與事件仍在本機運作。
- 不實作多使用者帳號、RBAC、TLS 終止或 WebSocket 串流；TLS 由 Tailscale／SSH tunnel／反向代理負責。
- 不在 macOS 上以 Docker 執行 Electron GUI；Docker 僅用於 Python 後端與測試。

## Decisions

### 1. FastAPI + Uvicorn 後端與端點設計

- 新增 `backend/server/` 套件：`app.py`（FastAPI 應用與路由）、`analysis.py`（MNE 讀取 + PyTorch 頻帶分析）、`__main__.py`（本機啟動）、版本常數。
- 端點：
  - `GET /health`：公開、快速、無檔案例入；回傳 `status`、`service`、`version`、`pythonVersion`、`mneVersion`、`torchVersion`、`cudaAvailable`、`deviceName`、`device`。
  - `POST /api/v1/eeg/analyze`：`multipart/form-data`，`file` 為主檔、`companions`（可多個）供 BrainVision `.eeg`/`.vmrk`；以環境變數 `MIA_BACKEND_API_TOKEN` 啟用 Bearer 驗證（`hmac.compare_digest`），錯誤以 FastAPI `HTTPException(detail=...)` 回傳，不含堆疊。
- 選擇 FastAPI 而非 Flask／gRPC：原生型別／OpenAPI、async 上傳處理、TestClient 易測試；Electron 主程序用一般 HTTP 即可，無需 gRPC 相依。
- 環境變數一律在請求時讀取（非 import 時固定），讓測試可 `monkeypatch`：
  - `MIA_BACKEND_API_TOKEN`（空白＝不驗證）
  - `MIA_BACKEND_MAX_UPLOAD_MB`（預設 200）
  - `MIA_BACKEND_DEVICE`（`auto`／`cpu`／`cuda`，預設 `auto`）
  - `MIA_BACKEND_MAX_ANALYZE_SECONDS`（預設 600）、`MIA_BACKEND_MAX_CHANNELS`（預設 64）
- 上傳以串流分塊寫入 `tempfile.TemporaryDirectory`，邊寫邊累計大小，超過上限即 413 並清理；檔名僅取 basename 並保留副檔名；BrainVision 所有檔案寫入同一暫存目錄後以 `.vhdr` 路徑讀取。分析在 threadpool 執行避免阻塞事件迴圈（PyTorch 為同步計算）。

### 2. PyTorch Welch PSD 與頻帶分析

- 以 MNE `mne.io.read_raw(path, preload=False)` 自動依副檔名讀取 EDF/BDF/FIF/EEGLAB/BrainVision；以 `mne.pick_types(..., eeg/seeg/ecog/dbs)` 選資料通道，無符合者退回全部通道；最多取前 `MIA_BACKEND_MAX_CHANNELS` 個通道，時間最長 `MIA_BACKEND_MAX_ANALYZE_SECONDS` 秒（`raw.crop`），並在回應標示 `analyzedSeconds` 與 `analyzedChannels`。
- 資料轉為 `torch.float32` 張量並移至 `cuda:0`（若可用且裝置設定允許）或 `cpu`：去除每通道平均值 → 以 2 秒 Hann 窗（必要時縮短為訊號長度）與 50% overlap 以 `unfold` 切段 → `torch.fft.rfft` → 單邊功率譜平均，換算 µV²/Hz（MNE 資料為 V，乘 `1e12`）。
- 頻帶：delta 0.5–4、theta 4–8、alpha 8–13、beta 13–30、gamma 30–45 Hz（上限依 Nyquist 自動裁切）。每通道輸出五個頻帶的絕對功率（µV²）、相對比例（0–1）與主頻率（0.5–45 Hz 或 Nyquist 內最大功率頻率）。相對比例以頻帶總和正規化，避免單位換算影響。
- 引擎資訊命名為 `engine: { name: "torch-welch-bandpower", version, device, torchVersion, cudaAvailable, deviceName, mneVersion, pythonVersion }`，不宣稱醫療診斷；未來訓練模型可新增獨立端點。
- 替代方案：使用 SciPy/MNE CPU Welch（無法利用 GPU，且多一個重量相依）不採用；只回傳 CPU 結果無法驗證 PyTorch GPU 管線。
- 邊界：訊號長度不足以計算 FFT（< 16 取樣點或 0 長度）回傳 422；無資料通道回傳 422；轉檔／解碼錯誤回傳 422 可讀訊息。

### 3. 遠端設定儲存與秘密保護

- 新增 `BackendConfigStore`（`src/main/backend/config-store.ts`）持久化 `<userData>/mia-backend.json`：`{ version: 1, url: string | null, token?: { scheme: 'enc' | 'plain', data: string } }`。沿用 PACS 的 `SecretCipher` 抽象（`safeStorage` 包裝），無安全儲存時以 `plain` 儲存並標記 `tokenWeakStorage`。
- DTO：`BackendConfigState { url: string | null; hasToken: boolean; tokenWeakStorage?: boolean }` 放入 `SettingsSnapshot.backend`；Token 永不進入 IPC 回應、快照或錯誤訊息。主程序內部 `getConnection()` 才解密取得 Token。
- 共用驗證 `validateBackendConfigInput(raw, { hasExistingToken })`：URL 可為空（清除設定）或必須為 `http://`/`https://`，去除尾端斜線，長度上限 2048；Token 可留空（保留既有）、提供新字串（上限 4096）或 `clearToken: true`（清除）。錯誤以 `FieldError[]` 回傳。
- 替代方案：把 URL 放進 `mia-settings.json`、Token 混入 PACS 設定檔：會讓秘密與設定耦合且難以清除，不採用。獨立檔案也可獨立備份／刪除。

### 4. 主程序 BackendService、IPC 與安全邊界

- `src/main/backend/service.ts`：
  - `testConnection()`：無設定時直接回傳 `{ state: 'error', message: '尚未設定遠端後端 URL' }`；否則 `GET {url}/health`，timeout 5000 ms，成功時量測延遲並轉換為 `BackendInfo`；任何 HTTP／網路／解析錯誤都正規化為 `{ state: 'error', message }`（不 throw，讓 UI 穩定顯示）。若設定了 Token，健康檢查仍可不帶 Token（`/health` 公開）。
  - `analyzeEeg(path)`：未設定 URL 或檔案不存在／超過 200 MB → 丟出 `BackendServiceError`；讀取檔案、建立 multipart（欄位 `file`；`.vhdr` 時自動附上同目錄同名 `.eeg` 與 `.vmrk` 為 `companions`）；`POST {url}/api/v1/eeg/analyze`，timeout 120000 ms，附加 `Authorization: Bearer <token>`（若有）；非 2xx 解析 `detail` 轉為可讀錯誤（例如 401 → 驗證失敗、413 → 檔案過大、422 → 分析失敗原因）；回傳強型別 `BackendAnalysisResult`。
  - HTTP 以 `node:http`/`node:https` 實作（重用或參考 `src/main/pacs/http.ts`），無新增 npm 相依。
- 新增 IPC（皆列入 `INVOKE_CHANNELS` 白名單）：`backend:saveConfig`（驗證成功回傳新 `SettingsSnapshot`）、`backend:testConnection`（回傳 `Result<BackendConnectionStatus>`）、`backend:analyzeEeg`（驗證路徑非空最長 4096，回傳 `Result<BackendAnalysisResult>`）。所有 handler 以既有 `safe()` 包裝、永不跨 IPC throw。
- 渲染端不直接 fetch 後端，維持現有 CSP `connect-src 'self'`；只有主程序持有 Token 並發起連線。
- 測試注入：`BackendService` 接受可替換的 `httpRequest` 與 `now`，方便單元測試；整合測試以真實 uvicorn 子程序跑完整鏈路。

### 5. 渲染端設定與 EEG 遠端分析

- `SettingsCategory` 擴充為 `'general' | 'eeg' | 'backend' | 'about'`；`SettingsAside` 新增「遠端後端」分類；`SettingsSidePane` 顯示後端 URL、Token 狀態與目前生效設定。
- 新增 `useBackendFormStore`（草稿：`url`、`token`、`clearToken`、`saved`；方法 `loadFromConfig`、`setField`、`reset`），與 `settings-form-store` 相同模式，確保切換分類後草稿保留；`SettingsModule` 新增 `BackendSettings`：
  - 欄位：Backend URL（即時驗證 http/https 或留空）、API Token（password 欄位；有既有 Token 時顯示「已儲存 Token（已遮蔽）」與「清除已儲存的 Token」核取方塊）。
  - 動作：儲存（驗證通過且 dirty 才啟用；成功後顯示回饋、更新 snapshot 與草稿）、還原、測試連線（呼叫已儲存設定；顯示測試中／成功延遲與版本／失敗原因）。
  - 提示文字：顯示範例 `http://x570:8787` 與 Tailscale／SSH tunnel 建議。
- `useEegStore` 新增 `analysis: BackendAnalysisResult | null`、`analysisLoading`、`analysisError` 與 `runRemoteAnalysis()`；`initialViewFor()` 與檔案切換／重新載入時清除分析狀態，`runRemoteAnalysis` 以 `getMia().backend.analyzeEeg(meta.path)` 呼叫主程序。
- `EegSidePane` 新增「遠端 GPU 分析」區塊：
  - 於 side pane 的直方圖／事件之外；未設定後端（`snapshot.backend.url == null`）時顯示提示與「前往設定」按鈕（設定 `settingsCategory = 'backend'` 並切換模組）。
  - 已設定時顯示「執行遠端分析」按鈕（載入中顯示「分析中…」並停用）；成功顯示引擎裝置（`cuda`／`cpu`、裝置名稱、PyTorch/MNE 版本）、耗時、分析長度與每通道表格（通道、主頻率 Hz、δ/θ/α/β/γ 相對比例）；失敗以 `role="alert"` 顯示可讀錯誤，其他波形控制不受影響。
- 測試：`tests/renderer/helpers/mock-mia.ts` 擴充 backend API 與 snapshot 預設值；既有 settings 測試分類數量更新；新增 `tests/renderer/backend.test.tsx` 覆蓋表單驗證、Token 遮蔽、草稿保留、測試連線與 EEG 遠端分析各情境。

### 6. Docker 映像與 Compose 開發設定

- `backend/Dockerfile`（context 為 repo 根目錄）：
  - `FROM pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime`（官方映像已含 CUDA 12.1 與 PyTorch）。
  - `ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1`
  - 複製 `backend/requirements-server.txt` 並 `pip install`；複製 `backend/server`。
  - 建立非 root 使用者 `mia`（uid 10001）、`/data` volume 目錄；`USER mia`；`EXPOSE 8787`。
  - `HEALTHCHECK` 以 Python `urllib.request` 呼叫 `http://127.0.0.1:8787/health`（映像無 curl）。
  - `CMD ["python","-m","uvicorn","backend.server.app:app","--host","0.0.0.0","--port","8787"]`。
- `backend/requirements-server.txt`：`fastapi`、`uvicorn[standard]`、`python-multipart`、`mne`、`numpy`、`torch`（Docker 映像已滿足 torch；本機 `.venv` 可直接安裝）。版本以可重現的下限鎖定（如 `fastapi>=0.115`、`uvicorn>=0.30`、`python-multipart>=0.0.9`、`mne>=1.6`、`numpy>=1.24`、`torch>=2.4`）。
- `docker-compose.yml`（Compose v2、無 version key）：
  - `backend` 服務：`build: { context: ., dockerfile: backend/Dockerfile }`、`image: mia-backend:local`、`ports: ["${MIA_BACKEND_BIND:-0.0.0.0}:${MIA_BACKEND_PORT:-8787}:8787"]`、環境變數（Token、上傳上限、裝置、`NVIDIA_VISIBLE_DEVICES`、`NVIDIA_DRIVER_CAPABILITIES`）、`volumes: [mia-data:/data]`、`deploy.resources.reservations.devices` nvidia GPU all、`healthcheck`、`restart: unless-stopped`。
- `docker-compose.dev.yml`：`backend` override，bind mount `./backend:/app/backend:ro`，command 加上 `--reload --reload-dir /app/backend`，仍沿用 GPU 設定與 volume。
- `.dockerignore` 排除 `node_modules`、`out`、`dist`、`.venv`、`.git`、`openspec`、測試與快取，縮小 build context。
- npm 腳本：`backend:dev`（`.venv/bin/python -m uvicorn backend.server.app:app --host 0.0.0.0 --port 8787 --reload`）、`backend:test`（`.venv/bin/python -m pytest backend/tests -q`）、`docker:up`、`docker:dev`、`docker:down`、`docker:logs`。
- 替代方案：在 MBP 用 Docker 跑前端（GUI 不可行）、Conda／系統 Python（重現性差）、Podman（compose 相容性不一）皆不採用。
- 目前開發主機沒有 Docker CLI，無法 build 映像；以「Docker 設定靜態測試」（讀取檔案確認基底映像、GPU、healthcheck、volume、指令）與本機 `.venv` 啟動相同 FastAPI app 驗證行為。

### 7. macOS（MBP）部署與連線

- 套件已具 `npm run dist:mac`（`electron-builder --mac`）與 `electron-builder.yml` 的 mac `dmg` + `zip` target；必要時新增 `dist:mac:x64`／`dist:mac:arm64` 腳本。在 macOS 上執行 `npm ci && npm run dist:mac` 產出 `dist/MIA-Workstation-<version>-<arch>.dmg|zip`。
- 未簽章版本需右鍵「打開」或 `xattr -dr com.apple.quarantine /Applications/MIA\ Workstation.app`；若提供 Apple Developer ID 憑證與公證金鑰（`CSC_LINK`／`CSC_KEY_PASSWORD`、`APPLE_ID`／`APPLE_APP_SPECIFIC_PASSWORD`／`APPLE_TEAM_ID`），electron-builder 可簽章與公證。
- 部署文件內容：x570 安裝 NVIDIA 驅動與 Container Toolkit、Docker Engine + Compose v2；設定 `.env`（`MIA_BACKEND_API_TOKEN`、`MIA_BACKEND_PORT`）後 `docker compose up -d --build`、`curl http://127.0.0.1:8787/health`；以 `docker compose logs -f backend` 檢查。MBP 安裝 App 後於「設定 → 遠端後端」填入 `http://<x570-ip>:8787`（Tailscale IP／MagicDNS 或區網 IP）與 Token，按「測試連線」再於 EEG side pane 執行遠端分析。
- 安全：不要把 8787 直接映射到公網；建議 Tailscale ACL 限制、`ufw allow in on tailscale0 to any port 8787`、或 `ssh -L 8787:127.0.0.1:8787 x570`；Token 以 `MIA_BACKEND_API_TOKEN` 設定。

### 8. 測試策略

- 後端 pytest（`backend/tests/test_server.py`，FastAPI `TestClient`）：health、無 Token／錯誤 Token／正確 Token、未設定 Token、上傳上限、EDF 分析（Pz 主頻率約 10 Hz、四通道、torch/mne/device 欄位）、BrainVision 夥伴檔、損毀檔 422、缺少欄位 422。以 `monkeypatch` 控制環境變數。
- Electron 單元／元件：`tests/unit/backend-config.test.ts`（URL 驗證、Token 加密不外洩、保留／清除、弱儲存標記、重啟載入）、`tests/renderer/backend.test.tsx`（設定分類、表單驗證、草稿、測試連線、EEG 遠端分析成功／失敗／未設定／切換檔案）、Docker 設定靜態測試 `tests/unit/docker-config.test.ts`。
- 整合測試 `tests/integration/remote-backend.test.ts`：以 `.venv/bin/python -m uvicorn backend.server.app:app --host 127.0.0.1 --port <ephemeral>` 啟動真實後端（設 `MIA_BACKEND_API_TOKEN`），驗證 `BackendService.testConnection`、`analyzeEeg`（EDF 與 BrainVision、401 錯誤）與 IPC handlers（snapshot 僅含 `hasToken`、Token 不外洩）。
- 真實 Electron E2E：`tests/e2e/run-e2e.mjs` 同時啟動 uvicorn 後端（隨機 port + Token），於設定頁輸入 URL／Token、儲存、測試連線（驗證延遲與 PyTorch/CUDA 資訊），再於 EEG 匯入 fixture 後執行遠端分析（驗證 Pz 主頻率約 10 Hz 與裝置欄位），最後關閉 uvicorn。
- 因無 Docker CLI 與 macOS，`docker build`／`dist:mac` 不在本機自動化；文件与任務中明確記錄需在 x570（有 Docker）與 MBP 驗證的步驟。

## Risks / Trade-offs

- [Docker 無法在目前開發機驗證] → 以靜態設定測試與本機 `.venv` 啟動同一 FastAPI app 驗證行為；文件列出 x570 上 `docker compose config`／`up --build` 與 MBP `dist:mac` 的實機驗證步驟。
- [CUDA 映像與本機 PyTorch 版本差異] → Docker 映像 tag 固定為官方 PyTorch CUDA runtime；程式只使用穩定的 `torch.fft`、張量運算與 `torch.cuda` API並在無 CUDA 時退回 CPU；pytest 與整合測試在 CPU 與 CUDA 皆可通過（不硬性斷言 `cudaAvailable: true`）。
- [大檔上傳佔用記憶體] → 主程序端先檢查檔案大小、後端串流計數上限（預設 200 MB）並限制分析長度（600 秒）與通道數（64）；超過回傳 413 可讀訊息；未來可改為串流上傳。
- [首次啟動 PyTorch import 較慢] → Compose healthcheck `start_period` 放寬、`restart: unless-stopped`；App 端連線測試失敗時顯示可讀原因並可重試；文件提醒等待容器健康。
- [明文 HTTP 傳輸 Token] → 預設僅建議 Tailscale／SSH tunnel／反向代理；Token 走 `Authorization` 標頭、不進 URL 查詢字串或日誌；文件強調勿暴露 8787 到公網。
- [BrainVision 單檔上傳缺夥伴檔] → 主程序自動附帶同名 `.eeg`/`.vmrk`；缺少時後端回傳 422 並在 UI 顯示原因。
- [分析非臨床診斷] → 回應與 UI 標示為頻帶分析引擎（`torch-welch-bandpower`），不提供醫療診斷宣稱；未來模型以新端點擴充。
- [macOS 簽章與公證無法在 Linux 驗證] → 提供未簽章與簽章兩份流程；`electron-builder.yml` 沿用現有 mac dmg/zip target；文件說明 Gatekeeper 處理。

## Migration Plan

1. x570：安裝／確認 NVIDIA 驅動、NVIDIA Container Toolkit、Docker Engine 與 Compose v2；設定 `.env`（至少 `MIA_BACKEND_API_TOKEN`，可選 `MIA_BACKEND_PORT`、`MIA_BACKEND_MAX_UPLOAD_MB`）；執行 `docker compose up -d --build`，以 `curl http://127.0.0.1:8787/health` 與 `docker compose ps` 確認 healthy。
2. MBP：安裝 Node 22 與 npm；`npm ci`；需要本機離線 EEG 時建立 `.venv`；執行 `npm run dist:mac`；將 dmg/zip 安裝或複製到 MBP。
3. MBP App：「設定 → 遠端後端」填入 x570 的 Tailscale／區網 URL 與 API Token，儲存並按「測試連線」；於 EEG 模組載入檔案後執行「遠端 GPU 分析」。
4. 回復策略：App 端清除 Backend URL 即可停用遠端功能，本機 DICOM／EEG 功能不受影響；後端可 `docker compose down` 或切回前一個 image tag；`mia-backend.json` 可安全刪除（僅遺失後端設定與 Token）。
