# MIA — Medical Imaging & Analytics Workstation

MIA 是一套以 **Electron + React + TypeScript** 打造的跨平台（Windows / macOS / Linux）桌面工作站，提供：

- **本機 DICOM 檢視**：匯入單一檔案或遞迴資料夾、Study/Series/Instance 分組、灰階／彩色／多幀影像、窗寬窗位（含 DICOM 預設切換、重設、拖曳調整）、完整標籤與序列階層中繼資料。
- **PACS 連線**：DICOMweb（QIDO-RS 查詢、WADO-RS 擷取）與 DIMSE（C-ECHO、C-FIND、C-GET 經暫用本機 C-STORE SCP）設定檔管理、連線測試、查詢、漸進式擷取與共用檢視器。
- **EEG 檢視**：透過 Python + MNE 子程序（JSON Lines over stdio，無網路監聽）讀取 EDF / BDF / BrainVision / EEGLAB / FIF，繪製波形（min/max 包封、高 DPI）、時間軸縮放平移、事件註記、通道可見性與 Welch PSD 頻譜。
- **遠端 GPU 後端（x570）**：FastAPI + MNE + PyTorch（CUDA 優先、CPU 退回）EEG 頻帶分析服務，Docker Compose GPU 部署；MBP 上的 App 可設定後端 URL 與 API Token、測試連線並於 EEG side pane 執行遠端分析。
- **自動更新**：每次 App 啟動時自動靜默檢查更新，有新版本才開啟提示；也可由原生選單「說明 → 檢查更新…」手動檢查。封裝版本預設向 GitHub Releases（`provider: github` 的 `app-update.yml`，正規化為 `https://github.com/<owner>/<repo>/releases/latest/download`）檢查版本、下載目前平台安裝檔、顯示進度與重新啟動提示；仍支援 `MIA_UPDATE_FEED_URL`／對話框自訂 URL 與 x570 `/updates` 自架後備來源；未簽章 macOS 以手動安裝引導處理。
- **工作台版面**：左側 `nav` 圖示列 → 模組 `aside` → `main` → 右側可收合 `side pane`，具可拖曳／鍵盤操作的無障礙分隔線與寬度記憶。
- **Chrome DevTools 檢視**：工具列 `Inspect` 按鈕（與實際 DevTools 狀態同步）、右鍵選單 `Inspect Element` / `Reload`、F12 / Ctrl+Shift+I / macOS Cmd+Option+I。
- **關於對話框**：原生選單「說明 → 關於 MIA Workstation」（macOS 應用程式選單「關於」亦同）直接開啟模態對話框顯示版本、Electron/Chromium/Node.js、平台/架構與使用者資料目錄，可複製診斷資訊，不切換目前模組。
- **設定與最近項目**：JSON 設定（原子寫入、損毀 `.bak` 復原）、遠端後端設定、EEG 引擎解譯器設定與測試、關於／診斷資訊複製、最近 10 筆開啟來源。
- **安全邊界**：`contextIsolation` 啟用、`nodeIntegration` 停用、凍結的 `window.mia` 白名單橋接、嚴格 CSP、外部導航封鎖；所有後端／更新網路請求僅由主程序發起。
- **無頂部標題列**：不顯示獨立 `<header>`；`Inspect` 與「切換右側面板」位於底部狀態列的「工作台工具列」。

本專案以 OpenSpec 規劃與追蹤規格：主規格位於 `openspec/specs/`，變更規劃與歸檔位於 `openspec/changes/`。

## 系統需求

- **Node.js ≥ 22**、npm。
- **Python 3.10+（含 `venv`）**：供本機 EEG 引擎與 FastAPI 後端本機開發使用，需安裝 `mne`、`numpy`（`backend/requirements.txt`）與 `backend/requirements-server.txt`（FastAPI、Uvicorn、PyTorch 等）。未安裝時 App 仍可操作，EEG 引擎顯示「不可用」與安裝指引。
- **x570 GPU 後端（選用）**：NVIDIA 驅動、NVIDIA Container Toolkit、Docker Engine 與 Compose v2（用於 `docker compose up`）；或直接在 `.venv` 以 uvicorn 執行。
- **作業系統**：Linux / macOS / Windows（x64 或 arm64）。
- 開發／測試不需要 X 伺服器：E2E 以 Electron 的 `--ozone-platform=headless` 執行，無需 Xvfb。

## 安裝

```bash
npm install

# 建立專案虛擬環境並安裝 EEG 相依套件（Linux / macOS）
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt

# 本機執行遠端後端（FastAPI + MNE + PyTorch）或 pytest 時另安裝：
.venv/bin/pip install -r backend/requirements-server.txt

# Windows（PowerShell）
# py -3 -m venv .venv
# .venv\Scripts\pip install -r backend\requirements.txt
# .venv\Scripts\pip install -r backend\requirements-server.txt
```

> EEG 引擎會依序解析 Python 解譯器：設定頁的 Python 路徑 → 環境變數 `MIA_PYTHON` → 專案 `.venv` → 系統 `PATH` 的 `python3` / `python`。不存在的候選會自動略過；全部失敗時顯示明確原因與 `pip install mne` 指引。

## 常用指令

| 指令 | 說明 |
| --- | --- |
| `npm run dev` | 以 electron-vite 啟動開發模式（HMR；非封裝模式預設自動開啟 DevTools，設 `MIA_OPEN_DEVTOOLS=0` 可停用）。 |
| `npm run build` | 執行型別檢查並建置主程序、preload、渲染端至 `out/`。 |
| `npm start` | 以建置輸出預覽啟動（`electron-vite preview`）。 |
| `npm run typecheck` | 檢查 `tsconfig.node.json` 與 `tsconfig.web.json`。 |
| `npm test` | 以 Vitest 執行全部單元、元件與整合測試（含真實 `.venv` EEG sidecar、FastAPI 後端整合、DICOM 解析/渲染、本機 mock PACS 伺服器）。 |
| `npm run backend:test` | 以 `.venv/bin/python -m pytest backend/tests -q` 執行 FastAPI 後端與 PyTorch 分析測試（需 `requirements-server.txt`）。 |
| `npm run backend:dev` | 以 `.venv` 在本機啟動 FastAPI 後端（`0.0.0.0:8787`，`--reload`）。 |
| `npm run test:e2e` | 對 `out/` 建置輸出執行真實 Electron 端對端測試（需先 `npm run build`；需 `.venv` 與 backend pytest 相依）。 |
| `npm run docker:up` | 在 x570 以 Docker Compose 建置並啟動 GPU 後端（背景）。 |
| `npm run docker:dev` | 以開發 override（原始碼掛載、`--reload`）啟動後端容器（前景）。 |
| `npm run docker:down` / `docker:logs` | 停止並移除容器／查看後端日誌。 |
| `npm run fixtures:dicom` | 產生 DICOM 測試檔至 `tests/fixtures/dicom/`。 |
| `npm run fixtures:eeg` | 以 `.venv` + MNE 產生 EEG 測試檔至 `tests/fixtures/eeg/`。 |
| `npm run package` | 建置並使用 electron-builder 產生目前平台未封裝目錄（`dist/<platform>-unpacked/`）。 |
| `npm run dist:mac` / `dist:win` / `dist:linux` | 建置並產生各平台安裝檔（dmg/zip、NSIS、AppImage/deb）。 |
| `npm run dist:mac:x64` / `dist:mac:arm64` | 指定 macOS 架構產出 dmg/zip。 |
| `npm run release:mac` / `release:mac:arm64` / `release:win` / `release:linux` | 以 `electron-builder.release.yml`（GitHub publish provider）產出安裝檔與 `latest*.yml` 更新中繼資料；只建置不發佈（`--publish never`），GitHub Release 由 workflow 以 `gh` CLI 發佈。 |

## 遠端 GPU 後端（x570）與 Docker 開發

架構：MBP 上的 Electron App 由**主程序**呼叫 x570 的 FastAPI 後端；渲染端不直接連網，CSP 維持 `connect-src 'self'`。API Token 以 Electron `safeStorage` 加密儲存在 `<userData>/mia-backend.json`，僅主程序解密使用。

### 後端服務（`backend/server/`）

- `GET /health`（公開）：回傳 `status`、`service`、`version`、`pythonVersion`、`mneVersion`、`torchVersion`、`cudaAvailable`、`deviceName`、`device`。
- `POST /api/v1/eeg/analyze`（multipart：`file` 主檔；BrainVision 可附 `companions` 的 `.eeg`/`.vmrk`）：以 MNE 讀取、PyTorch 張量計算 Welch PSD 與 delta/theta/alpha/beta/gamma 絕對（µV²）／相對頻帶功率及主頻率；回傳 `file`、`engine`（`torch-welch-bandpower`、裝置、PyTorch/MNE 版本）、`channels`、`elapsedMs`。
- 環境變數（皆於請求時讀取）：

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `MIA_BACKEND_API_TOKEN` | 空（不驗證） | 非空時 `/api/v1/*` 需 `Authorization: Bearer <token>`；`/health` 維持公開。 |
| `MIA_BACKEND_PORT` / `MIA_BACKEND_HOST` | `8787` / `0.0.0.0` | 本機／容器監聽位址。 |
| `MIA_BACKEND_MAX_UPLOAD_MB` | `200` | 單次上傳總大小上限（超過回 413）。 |
| `MIA_BACKEND_DEVICE` | `auto` | `auto`（有 CUDA 用 `cuda:0`，否則 CPU）、`cpu`、`cuda`（無 CUDA 時仍退回 CPU）。 |
| `MIA_BACKEND_MAX_ANALYZE_SECONDS` | `600` | 最長分析秒數（支援的錄製可更長）。 |
| `MIA_BACKEND_MAX_CHANNELS` | `64` | 最多分析通道數。 |

### x570 以 Docker Compose 部署（GPU）

若尚未安裝 Docker，可先執行安裝腳本（Docker CE 官方 apt 來源、Compose plugin、Buildx、NVIDIA Container Toolkit，並設定 NVIDIA Docker runtime 與驗證 GPU 容器）：

```bash
sudo bash scripts/install-docker-x570.sh
```

```bash
# x570：先確認 NVIDIA Container Toolkit 可用（docker run --rm --gpus all ... 可通過）
cat > .env <<'EOF'
MIA_BACKEND_API_TOKEN=replace-with-a-long-random-token
MIA_BACKEND_PORT=8787
MIA_BACKEND_MAX_UPLOAD_MB=200
MIA_BACKEND_DEVICE=auto
# 建議只綁 Tailscale 介面或 127.0.0.1（透過 SSH tunnel）：
# MIA_BACKEND_BIND=127.0.0.1
EOF

docker compose up -d --build
docker compose ps                        # 等待 healthy（PyTorch 首次 import 較慢，start_period 40s）
curl http://127.0.0.1:8787/health
docker compose logs -f backend
```

- 容器映像：`backend/Dockerfile` 以 `pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime` 為基底、安裝 `backend/requirements-server.txt`、非 root 使用者 `mia`、內建 Python urllib healthcheck。`docker-compose.yml` 保留 NVIDIA GPU（`deploy.resources.reservations.devices`）、資料 volume `mia-data:/data`、`restart: unless-stopped` 與可設定的綁定位址／port。
-  Docker 開發模式（x570 上直接改 `backend/server` 原始碼，容器以 `uvicorn --reload` 重新載入）：

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

- 本機（不經 Docker）開發：`npm run backend:dev`（使用 `.venv/bin/uvicorn`）。
- 注意：目前開發主機若尚未安裝 Docker CLI，`docker compose` 指令需在安裝 Docker 的 x570 上執行；本專案已以 `tests/unit/docker-config.test.ts` 靜態驗證 Dockerfile／Compose 設定，並以 `.venv` 實際啟動同一個 FastAPI app 進行整合與 E2E 測試。

### App 端設定與 EEG 遠端分析

1. **設定 → 遠端後端**：填入 Backend URL（例如 `http://x570:8787` 或 Tailscale IP `http://100.x.y.z:8787`）與 API Token，選「儲存」；「測試連線」會呼叫 `/health` 並顯示延遲、PyTorch/MNE/Python 版本、CUDA 是否可用與裝置名稱。Token 欄位留空可保留既有 Token，亦可勾選「清除已儲存的 Token」。
2. **EEG 模組**：載入檔案後於 side pane 的「遠端 GPU 分析」按「執行遠端分析」。主程序會上傳檔案（BrainVision 自動附帶同目錄 `.eeg`/`.vmrk`；EEGLAB `.set` 附帶 `.fdt`）並顯示引擎裝置、耗時、分析長度與每通道主頻率及 δ/θ/α/β/γ 相對比例。未設定後端時提供「前往設定」引導；分析失敗（401、網路、422）不影響本機波形、PSD 與時間軸操作。
3. 後端 v1 為頻譜分析（非臨床診斷模型）；模型上傳、DICOM 影像 AI 推論與模型版本管理列為後續擴充。

### 建議的 x570 網路安全設定

- **Tailscale（建議）**：x570 與 MBP 加入同一 tailnet，於 App 設定 `http://<x570-tailscale-ip>:8787`。可限制只允許 MBP 連線 8787：`sudo ufw allow in on tailscale0 to any port 8787 proto tcp`。
- **SSH tunnel**：`ssh -N -L 8787:127.0.0.1:8787 user@x570`，App URL 設 `http://127.0.0.1:8787`。
- **不要**把 8787 直接映射到公網；若需外部存取，請設定 `MIA_BACKEND_API_TOKEN` 並在 x570 前加 HTTPS 反向代理（Caddy／Nginx）或僅限 Tailscale ACL。

## MBP 本地開發流程（主要開發環境）

專案原始碼以 GitHub `solo0920/mia` 與 MBP 的 `~/projects/mia` 為準；x570 僅保留為 GPU 後端執行環境（`.env`、`updates/` 與部屬用 backend/compose）。在 MBP 第一次建立或更新環境：

```bash
cd ~/projects
# 若是舊的工作目錄，先備份（保留 .venv 與 .env 後可刪除備份）
mv mia "mia.backup-$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
git clone https://github.com/solo0920/mia.git mia
cd mia
npm ci
```

- 本地建置並安裝 macOS App（ad-hoc 簽章、無瀏覽器 quarantine，完整替換 `/Applications/MIA Workstation.app`，同時移除 `dist/mac-arm64` 舊副本避免 LaunchServices 重複）：`npm run install:mac`（等同 `bash scripts/install-local-mac.sh`）
- 部署後端到 x570（rsync `backend/` 與 compose 檔後以 SSH 執行 `docker compose up -d --build`；需 MBP 能以 SSH 連線 `solo@100.67.216.108`）：`npm run deploy:backend:x570`（可用 `X570_HOST`、`X570_USER`、`X570_REMOTE_DIR` 覆寫）
- x570 上的 `.env` 與 `updates/` 不會被同步覆蓋；舊版 App 更新來源仍由 `updates/` 提供。

## 在 MBP（macOS）上部署 App

1. 在 MBP 安裝 Node.js 22 與 npm（建議透過 nvm／Homebrew）；於專案目錄執行：

   ```bash
   npm ci
   # 若要在 MBP 離線使用本機 EEG 檢視（非必須，若只用遠端後端分析仍建議）：
   python3 -m venv .venv
   .venv/bin/pip install -r backend/requirements.txt
   ```

2. 打包 macOS App（需在 macOS 主機上執行）：

   ```bash
   npm run dist:mac           # 依目前架構（Apple Silicon 或 Intel）
   npm run dist:mac:arm64     # 指定 Apple Silicon
   npm run dist:mac:x64       # 指定 Intel
   ```

   產出位於 `dist/`：`MIA-Workstation-<version>-<arch>.dmg` 與 `.zip`（electron-builder mac target 為 dmg + zip）。DMG 安裝視窗使用 `build/background.png`（540×220），App 圖示與 Applications 連結位於 y=92、水平對稱，上方留白約 52px。由於這是未簽章（ad-hoc，`mac.identity: "-"`）版本，未提供 Developer ID 憑證時 electron-builder 會以 ad-hoc 簽署整個 App 與巢狀 framework（含 allow-jit、allow-unsigned-executable-memory、disable-library-validation entitlements），避免 Apple Silicon 出現「app has been modified or damaged」：
   - 安裝／開啟 dmg 後將 App 拖到「應用程式」，出現提示選「替換」；首次開啟若被 Gatekeeper 阻擋，於 Finder 對 App 按右鍵「打開」，或執行 `xattr -dr com.apple.quarantine "/Applications/MIA Workstation.app"`。
   - .zip 可用於解壓縮替換（亦為自動更新 feed 的 mac 產物）。

3. **Developer ID 簽章與公證（選用，未來啟用 macOS 自動更新時需要）**：準備 Apple Developer ID Application 憑證與公證金鑰，於環境設定 `CSC_LINK`、`CSC_KEY_PASSWORD`，以及 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 後再執行 `npm run dist:mac`。electron-builder 會簽章並公證；簽章後的 App 才會在更新流程中被判斷為可使用 electron-updater 自動安裝。

4. 在 MBP 開啟 App：
   - 「設定 → 遠端後端」填入 x570 的 URL（Tailscale IP 或區網 IP）與 `MIA_BACKEND_API_TOKEN`，儲存並「測試連線」。
   - 切到 EEG 載入檔案後執行「遠端分析」。
   - 更新：封裝版本（`resources/app-update.yml` 為 `provider: github`）預設向 GitHub Releases 檢查，不需另外設定更新 URL。舊版 App（0.1.0 或未含 GitHub 來源解析）請先從 GitHub Releases 頁面手動下載新版安裝一次；若當時在更新對話框填過 `http://100.67.216.108:8787/updates`，升級後封裝 GitHub 來源會自動忽略這個舊 `<後端>/updates` 設定（見下節）。

## 自動更新（GitHub Releases）

- **啟動時自動提示**：App 每次啟動完成 hydration 後會靜默檢查一次更新；**只有發現較新版本**才會自動開啟更新對話框顯示「發現新版本」與「立即更新／稍後」。已是最新版本、未設定來源或網路失敗時不開啟任何對話框、不干擾操作；若靜默檢查進行中手動點選單，對話框會立即開啟並顯示結果。
- **操作**：原生選單 **說明 → 檢查更新…**（macOS／Windows／Linux 皆有）。主程序向更新來源檢查版本，App 開啟「檢查更新」對話框：
  - 已是最新版本：顯示「已是最新版本」與目前版本。
  - 有新版本：顯示版本、更新重點與「立即更新」。
  - 下載中：顯示進度列與已下載／總位元組；可關閉對話框背景下載。
  - 下載完成：提示重新啟動；未簽章 macOS／非 AppImage／未封裝環境顯示手動引導與「開啟下載位置（Finder）」、「重新啟動」。
  - 錯誤：顯示可讀原因與重試；未設定更新來源時可直接在對話框輸入更新來源 URL 後「儲存並檢查」。
- **更新來源設定優先順序**：環境變數 `MIA_UPDATE_FEED_URL`（唯讀）→ `<userData>/mia-update.json`（可由對話框編輯，支援清除）→ 封裝內 `resources/app-update.yml`（release 建置時帶入）→ 已設定的遠端後端 URL + `/updates`（舊版相容後備）→ 未設定。封裝設定支援：
  - `provider: github`（`owner`／`repo`）：正規化為 `https://github.com/<owner>/<repo>/releases/latest/download`，來源 `github`；
  - `provider: generic`（`url`）：直接作為更新來源目錄，來源 `bundled`。
  URL 僅接受 `http://` 或 `https://`，不可含帳密。若封裝來源為 GitHub 且 `mia-update.json` 儲存的是目前後端 URL 加上 `/updates`（舊版 x570 自動／手動設定），App 會忽略該舊值並改用封裝 GitHub 來源；其他自訂 URL 仍覆蓋封裝來源。
- **平台行為**：

| 執行環境 | 引擎 | 下載後行為 |
| --- | --- | --- |
| Windows（封裝 NSIS） | electron-updater | 下載完成提示「立即重新啟動」，`quitAndInstall` 自動安裝並重啟。 |
| Linux（封裝 AppImage） | electron-updater | 同上，替換 AppImage 並重啟。 |
| Linux 非 AppImage／未封裝／開發模式 | 手動下載引擎 | 下載 `latest-linux.yml` 指向的檔案至 `<userData>/updates/<version>/`，顯示「開啟下載位置」與「重新啟動」。 |
| macOS（未簽章／ad-hoc） | 手動下載引擎 | 下載 `latest-mac.yml` 的 zip 至 `<userData>/updates/<version>/`，引導解壓縮並替換「應用程式」內的 App 後重新啟動。 |
| macOS（Developer ID 簽章、封裝） | electron-updater | 自動下載、提示重新啟動並由 Squirrel 安裝重啟。 |

- **GitHub Releases 更新來源（封裝預設）**
  - `electron-builder.release.yml` 使用 `provider: github`、`releaseType: release`；封裝時 electron-builder 會從 `package.json` 的 `repository` 或 git `origin` 解析 `owner`／`repo`，寫入 `resources/app-update.yml`（含 `provider: github`）。發佈前請確認 repo 的 `origin` 為 `https://github.com/<owner>/<repo>.git`（或於 `package.json` 設定 `repository`）。
  - App 讀取封裝設定後向 `https://github.com/<owner>/<repo>/releases/latest/download` 取得 `latest-mac.yml`／`latest.yml`／`latest-linux.yml` 與安裝檔；手動下載引擎會跟隨 GitHub 的 302 重新導向（中繼資料與安裝檔皆支援，上限 5 次）。**GitHub repository 必須是公開的**（未認證下載）；私有 repo 的更新下載尚未支援。
  - 舊版 MBP App（0.1.0 或尚未含 GitHub 來源解析與中繼資料重新導向的建置）：請先從 GitHub Releases 頁面手動下載 `MIA-Workstation-<version>-arm64.dmg`（或 zip）並替換 `/Applications/MIA Workstation.app` 一次；安裝含 GitHub 來源的新版（0.2.0 起）後，後續啟動／手動檢查即可直接向 GitHub Releases 更新。
  - 若新封裝為 GitHub 來源但 `<userData>/mia-update.json` 仍留有舊的 `<已設定後端 URL>/updates`（x570），App 會忽略該舊值並使用 GitHub Releases；其他自訂 URL 或 `MIA_UPDATE_FEED_URL` 仍可覆蓋。
- **由 GitHub Actions 自動建置與發佈 macOS 版本**
  - `.github/workflows/release-macos.yml`：推送 `v*` 標籤或手動 `workflow_dispatch` 時，在 GitHub-hosted macOS runner 以 Node.js 22 執行 `npm ci`、`npm run build` 與 `npx electron-builder --config electron-builder.release.yml --mac --arm64 --publish never`；未設定 `CSC_LINK` 時使用 `electron-builder.yml` 的 `mac.identity: "-"` 做 ad-hoc 簽章，設定 `CSC_LINK` 時改加 `--config.mac.identity=` 使用 Developer ID 憑證。
  - 建置後執行 `Verify macOS code signature`（`codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/MIA Workstation.app"`），簽章無效即失敗不發佈。
  - 接著 workflow 以 `GITHUB_TOKEN`（`contents: write`）執行 `Clean duplicate GitHub Releases`（同一 tag 若有多個 Release，只保留附件數最多者並刪除其餘）與 `gh release create/upload --clobber`，建立唯一已發佈的 GitHub Release 並上傳 `latest-mac.yml`、`MIA-Workstation-<version>-arm64.dmg`、`MIA-Workstation-<version>-arm64.zip` 與 zip blockmap；推送標籤時會先驗證 `v<package.json version>` 與標籤完全相同，不一致時失敗且不發佈。
  - 發佈新版本流程（不需在 MBP 本機建置，也不需上傳 x570）：

    ```bash
    # 1. 提昇版本（或直接修改 package.json 的 version）
    npm version patch --no-git-tag-version

    # 2. 提交並推送版本標籤
    version="$(node -p "require('./package.json').version")"
    git commit -am "chore: release v${version}"
    git tag "v${version}"
    git push origin HEAD --tags
    ```

    Workflow 完成後，GitHub Releases 頁面會出現對應版本與附件；已安裝 0.2.0 以上的 App 下次啟動（或手動「說明 → 檢查更新…」）會看到新版本提示。也可在 GitHub Actions 頁面手動執行 `Release macOS`（使用目前 `package.json` 版本）。
  - 本機建置備援：`npm run release:mac` 或 `npm run release:mac:arm64` 只在 `dist/` 產生產物（`--publish never`）；直接由 electron-builder 發佈的 `publish:mac` 已移除（會競爭建立重複 Release），本機發佈請使用 `gh release create/upload --clobber`。
  - **Developer ID 簽章與公證（選用）**：在 GitHub repo 的 **Settings → Secrets and variables → Actions** 加入 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`；workflow 會自動傳入 electron-builder 簽章與公證（需 Apple Developer Program 的 Developer ID Application 憑證）。未設定時仍會建置並發佈 ad-hoc 簽章 App（有效簽章但未公證，首次開啟需右鍵「打開」或移除 quarantine），更新下載完成後顯示手動引導（「開啟下載位置」替換 App）。
- **選用自架 generic 靜態來源（x570 `/updates` 後備）**
  - 仍可在更新對話框輸入任何放有 `latest*.yml` 的目錄 URL（例如 `http://x570:8787/updates`），或以 `MIA_UPDATE_FEED_URL=http://x570:8787/updates` 啟動 App 覆蓋；x570 FastAPI 的 `GET /updates/{filename}` 與 `./updates:/data/updates:ro` 掛載維持不變，作為不依賴 GitHub 的自架替代方案。
  - 目錄結構：

    ```text
    updates/
      latest.yml             # Windows 中繼資料（NSIS exe）
      latest-mac.yml         # macOS 中繼資料（zip）
      latest-linux.yml       # Linux 中繼資料（AppImage）
      MIA-Workstation-0.2.0-setup.exe
      MIA-Workstation-0.2.0-arm64.zip
      MIA-Workstation-0.2.0-x86_64.AppImage
    ```

    `/updates/*` 為公開唯讀端點（不需 API Token），請勿放入 `.env` 或任何憑證。需要自架產物時仍可用 `npm run release:mac` 產生 `dist/` 檔案並上傳至自架目錄，再以 `MIA_UPDATE_FEED_URL` 或對話框 URL 指向該目錄。
- **限制**：未簽章 macOS 無法自動替換 App（需手動引導，見上表）；GitHub repository 需公開；多架構（x64 + arm64）建議各自分開 feed（手動引擎會依檔名中的 `x64`/`arm64` 等選擇，但 electron-updater 以單一中繼資料為準）；每次啟動僅靜默檢查一次（僅有新版本才提示）；目前無背景定期輪詢、Beta 頻道或差異下載。再次檢查更新時若已下載完成，會直接顯示重啟提示而不重新下載；`<userData>/updates/` 可手動清除舊版本。

## 品質驗證與 E2E 實際執行方式

```bash
npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e
npx electron-builder --dir
```

- **測試**：45 個 Vitest 測試檔、366 個測試（`tests/unit`、`tests/integration`、`tests/renderer`）與 13 個 Python pytest 測試（`backend/tests/test_server.py`）。涵蓋真實 `.venv` EEG sidecar、真實 FastAPI/PyTorch 後端（含 Token 驗證、BrainVision 夥伴檔、401/413/422）、更新狀態機／semver／electron-updater 事件映射／手動下載引擎（本機 HTTP 伺服器中繼資料、進度、sha512、重新導向與 GitHub Releases 302 模擬）、封裝 `app-update.yml` 的 GitHub provider 解析與舊 x570 URL 遷移、release 設定與 GitHub Actions workflow 靜態驗證、Docker 設定靜態檢查與 Docker 映像產生器測試。
- **E2E（`tests/e2e/run-e2e.mjs`）**：使用 Playwright 的 `_electron` 驅動**實際建置後的 Electron 應用程式**，啟動參數為 `--no-sandbox --ozone-platform=headless --disable-gpu`，不需要 X display 或 Xvfb。E2E 會先啟動：
  - 真實 FastAPI/PyTorch 後端（`uvicorn backend.server.app:app`，隨機 port、`MIA_BACKEND_API_TOKEN`、`MIA_BACKEND_UPDATES_DIR` 指向測試用 updates 目錄）；
  - 透過後端 `/updates` 託管 `latest-linux.yml` 與假 AppImage（版本與目前 App 相同／9.9.9）；
  - 真實 `.venv` Python/MNE EEG sidecar。

  並驗證：視窗標題與最小尺寸 1024×640、`window.mia` 凍結且無 `require`/`process`/`module`、四區版面順序與無重疊、Inspect 按鈕與 DevTools 狀態同步、side pane 收合／Ctrl+B／重載保存、DICOM 匯入（摘要、canvas 像素、HUD、窗寬重設、多幀按鈕與方向鍵、缺漏欄位「未知」、無像素 SR、RGB 彩色）、EEG 本機波形與 PSD／時間軸／事件／通道可見性、**遠端後端設定與 EEG 遠端分析（Pz 主頻率約 10 Hz）**、**無頂部 `<header>`、底部狀態列工具列含 Inspect 與側欄切換**、**說明選單檢查更新（自動由後端 URL 推導 x570 `/updates`，未手動設定來源）→ 已是最新版本 → 上傳新版本中繼資料後重新載入模擬下次啟動 → 啟動靜默檢查自動提示發現新版本 → 從 x570 `/updates` 下載 → 下載完成重新啟動提示**、首頁最近項目、關閉後 EEG sidecar 清理，以及 `mia-settings.json`／`mia-backend.json`（Token 非明文）／`updates/` 下載檔持久化（未手動覆蓋時不產生 `mia-update.json`）。E2E 以本機 FastAPI 後端 `/updates` 模擬更新來源；GitHub `app-update.yml` 解析與 `releases/latest/download` 302 中繼資料重新導向由單元測試涵蓋。
- 若環境沒有 `.venv` 或 backend 相依套件，E2E 的 EEG 與遠端後端區段會失敗；請先依「安裝」章節建立 `.venv` 並安裝 `requirements.txt` 與 `requirements-server.txt`。在無頭環境下本專案實測可直接以 headless ozone 執行 Electron，無需替代方案。
- **打包驗證**：`npx electron-builder --dir` 產生 `dist/linux-unpacked/`（包含 `resources/app.asar`、`resources/backend/eeg_service.py`、`resources/backend/requirements.txt` 與 `app.asar.unpacked/node_modules/dcmjs-imaging/build/dcmjs-native-codecs.wasm`）；封裝後的執行檔亦可於 headless ozone 啟動並完成首頁 hydration（`app.isPackaged === true`）。

## 快速鍵與操作

| 操作 | 快速鍵／方式 |
| --- | --- |
| 切換模組 | 左側 nav 按鈕（Tab 聚焦後 Enter / Space）。 |
| 切換右側 side pane | 工具列「右側面板」按鈕，或 `Ctrl+B`（macOS `Cmd+B`）。 |
| 切換開發者工具 | 工具列 `Inspect` 按鈕、`F12`、`Ctrl+Shift+I`（macOS `Cmd+Option+I`）。 |
| 重新載入 | `Ctrl+R` / `Cmd+R` 或「檢視 > 重新載入」。 |
| Inspect Element | 內容區右鍵選單（座標傳入 `inspectElement(x, y)`）。 |
| 檢查更新 | 「說明 → 檢查更新…」。 |
| 關於 MIA Workstation | 「說明 → 關於 MIA Workstation」（macOS 應用程式選單「關於」亦同）。 |
| 調整 aside／side pane 寬度 | 拖曳分隔線、聚焦分隔線後 `←`/`→`（每次 16px，`Home`/`End` 至最小/最大）、雙擊重設預設寬度（aside 260px、side pane 296px）。 |
| DICOM 多幀切換 | 檢視器聚焦時 `←`/`→`，或工具列上一幀／下一幀／幀滑桿。 |
| EEG 時間軸 | 檢視器聚焦時 `←`/`→` 平移 10% 視窗、`+`/`-` 縮放；工具列可調視窗長度（1–60 秒）、振幅刻度與時間位置。 |
| 開啟檔案 | 「檔案」選單（開啟 DICOM 檔案…／開啟 DICOM 資料夾…／開啟 EEG 檔案…）、空狀態按鈕、aside 按鈕或拖放。 |

## EEG 格式與引擎

- 支援格式：EDF（`.edf`）、BDF（`.bdf`）、BrainVision（`.vhdr`）、EEGLAB（`.set`）、FIF（`.fif`）及其他 MNE 可讀格式。
- 引擎 `backend/eeg_service.py` 以 Python `-u` 啟動，透過 stdin/stdout 的 JSON Lines 協定提供 `ping`、`load`、`signal`、`psd`、`unload`、`shutdown`，不開啟任何網路連線。
- 延遲啟動：應用程式啟動時不啟動 Python；首次開啟 EEG 檔案或於設定頁「測試引擎」時才啟動。
- 訊號傳輸：每個可見通道每像素欄位僅回傳 min/max 兩個極值（µV），長時間範圍不傳完整樣本。
- 異常結束：主程序自動重啟（退避 300ms / 1s / 3s，60 秒內最多 3 次），介面狀態依序反映「重新連線中 → 就緒」或「不可用」。
- 關閉應用程式時會送出 `shutdown` 並確保終止子程序，不遺留孤兒行程。
- 設定（設定頁 →「EEG 引擎」）：Python 解譯器路徑（留空自動解析）、目前引擎狀態與解析來源、MNE/Python 版本、「測試引擎」以已儲存的設定做一次性探測、儲存新路徑時若引擎執行中會自動重啟。

## PACS 設定與限制

- **DICOMweb 設定檔**：名稱、Base URL（`http://` 或 `https://`）、驗證方式（無／Basic／Bearer）、TLS 憑證驗證選項。
  - 測試連線：`GET {base}/studies?limit=1`，回報延遲（ms）或 HTTP/驗證/逾時/TLS/網路錯誤。
  - 查詢：QIDO-RS Studies（Patient Name、Patient ID、Study Date 起訖 `YYYYMMDD`、Modality、Accession Number、Study Description）、展開 Study 查詢 Series、展開 Series 查詢 Instances，錯誤可重試且不破壞既有結果。
  - 擷取：WADO-RS（Accept 含 `multipart/related; type="application/dicom"` 與 `application/dicom`），支援 multipart 與單段 `application/dicom` 回應；成功後寫入快取並以共用檢視器顯示，失敗保留先前影像與結果。
- **DIMSE 設定檔**：Host、Port（1–65535）、Called AE Title、Calling AE Title。
  - 測試連線：C-ECHO（逾時內完成並釋放關聯）。
  - 查詢：Study Root C-FIND（Studies / Series / Instances），收集 Pending 回應並檢查最終狀態；錯誤／逾時可重試。
  - 擷取：對 Study 或 Series 啟動 C-GET，於短暫本機 port 啟動 C-STORE SCP 接收影像並寫入 Part-10 快取，介面顯示已完成／剩餘／失敗與部分失敗摘要；已接收影像可開啟檢視，逾時或失敗會關閉 SCP 與暫存檔。
- **秘密保護**：密碼／Token 以 Electron `safeStorage` 加密儲存於 `mia-pacs.json`（系統僅提供弱儲存時標記 `secretWeakStorage`），IPC 與介面僅回傳 `hasSecret`，不顯示原始秘密；錯誤訊息與日誌亦不包含秘密。
- **逾時**：PACS 逾時可於設定頁調整（1000–120000 ms，預設 10000 ms），後續請求即時套用。
- 快取位置：`<userData>/pacs-cache/<profile>/…`。
- 限制：目前未實作 C-MOVE、C-FIND 模糊比對以外的查詢條件對應、DICOM TLS（TLS 僅用於 DICOMweb HTTPS）與 WADO-RS 整 Study 大量平行下載；DICOMweb 每次擷取單一 Instance。

## 設定與資料儲存

使用者資料目錄由平台決定（Linux `~/.config/MIA Workstation`、Windows `%APPDATA%\MIA Workstation`、macOS `~/Library/Application Support/MIA Workstation`）：

- `mia-settings.json`：`version`、`pythonPath`、`pacsTimeoutMs`、`eegDefaultWindowSec`、`layout`（aside/side pane 寬度與收合）、`windowBounds`、`recentItems`（最多 10 筆、去重、含可用性標記）、`ui.lastModule`。寫入採暫存檔原子替換；檔案損毀時備份為 `mia-settings.json.bak`、以預設值啟動並在設定頁顯示警示。
- `mia-pacs.json`：PACS 設定檔與目前選取（秘密加密儲存）。
- `mia-backend.json`：遠端後端 URL 與 API Token（Token 以 `safeStorage` 加密；弱儲存時標記 `tokenWeakStorage`）。
- `mia-update.json`：自訂更新來源 URL（封裝 GitHub Releases 為預設；`MIA_UPDATE_FEED_URL` 優先；與目前後端 `/updates` 相同的舊值會被封裝 GitHub 來源忽略）。
- `updates/<version>/`：手動下載引擎儲存的更新檔（含 `.part` 暫存檔，完成後原子更名並驗證 sha512）。
- `pacs-cache/`：PACS 擷取快取。

## 專案結構

```text
backend/                 Python 後端與 EEG sidecar
  eeg_service.py         本機 MNE sidecar（stdio JSON Lines）
  server/                遠端 FastAPI + PyTorch 後端（app.py 含 /updates 託管、analysis.py、__main__.py）
  tests/test_server.py   後端 pytest
  Dockerfile              CUDA PyTorch runtime 映像
  requirements.txt       sidecar 相依（mne、numpy）
  requirements-server.txt 遠端後端相依（fastapi、uvicorn、python-multipart、mne、numpy、torch）
updates/                 x570 選用自架更新檔目錄（README.md；安裝檔上傳於此，容器唯讀掛載；正式來源為 GitHub Releases）
.github/workflows/release-macos.yml  GitHub Actions：v* 標籤／手動觸發建置並發佈 macOS arm64 GitHub Release
docker-compose.yml       x570 GPU 後端（NVIDIA reservation、healthcheck、volume、updates 掛載）
docker-compose.dev.yml   開發 override（backend 原始碼掛載、--reload）
.dockerignore            Docker build context 排除清單
scripts/                 DICOM / EEG 測試 fixtures 產生器、install-docker-x570.sh（Docker CE + NVIDIA runtime 安裝）
src/shared/              共用型別、IPC channel 白名單、驗證、版面計算、CSP、錯誤 Result
src/main/                Electron 主程序
  index.ts               視窗生命週期、單一實例、CSP、導航守衛、選單、服務組裝
  window.ts / devtools.ts / context-menu.ts / menu-template.ts / menu.ts / security.ts
  store/settings-store.ts 設定與最近項目（原子寫入、.bak 復原）
  dicom/                  parse / render / import / service（dcmjs-imaging、dicom-parser）
  pacs/                   profiles / http / dicomweb / dimse / service
  eeg/                    interpreter / engine（子程序與重啟退避）/ service
  backend/                config-store（mia-backend.json）/ service（FastAPI client、multipart）
  update/                 config-store（mia-update.json）/ semver / manual-engine / electron-engine / update-service
  ipc-handlers.ts / ipc.ts IPC 處理器與白名單註冊
src/preload/             contextBridge 凍結橋接（bridge.ts 可單獨測試）
src/renderer/            React 工作台
  src/App.tsx            nav / aside / main / side pane 外殼
  src/components/        NavRail、Resizer、DicomViewer、MetadataPanel、UpdateDialog、StatusBar（底部工具列）、Toasts…
  src/modules/           Home、DICOM、PACS、EEG、Settings（含 BackendSettings）及其 aside / side pane
  src/store/             zustand stores（app、layout、dicom、pacs、eeg、engine、settings form、backend form、update）
  src/lib/               DICOM/eeg 繪製、格式化工具
  src/styles.css         深色主題與 :focus-visible 高對比焦點樣式
tests/
  unit/                  純函式與主程序單元測試（含 update-*、docker-config、backend-config、remote service）
  integration/           DICOM 匯入、PACS mock 伺服器、EEG sidecar／IPC、真實 FastAPI 後端整合
  renderer/              渲染端 store 與元件測試（jsdom + Testing Library；含 backend、update）
  e2e/run-e2e.mjs        Playwright Electron headless E2E（含真實後端與靜態更新伺服器）
  fixtures/              DICOM 與 EEG 測試檔
openspec/                OpenSpec 主規格、變更規劃與歸檔
electron-builder.yml     一般打包設定（extraResources 包含 backend/eeg_service.py）
electron-builder.release.yml release 設定（GitHub publish provider、releaseType: release）
```

## 打包注意事項

- `electron-builder.yml` 會將 `out/**` 與 production dependencies 打入 `app.asar`，將 `backend/eeg_service.py`、`backend/requirements.txt` 以 `extraResources` 複製到 `resources/backend/`，並將 `dcmjs-imaging` 的 WASM 解碼器列入 `asarUnpack`。
- 封裝後的應用程式**不內嵌 Python、MNE 或 PyTorch**：本機 EEG 引擎仍需使用者安裝 Python 3 與 `mne`（可於設定頁指定 Python 路徑，或讓應用程式自動解析 `.venv`／`MIA_PYTHON`／`PATH`）；遠端 GPU 分析則由 x570 容器提供。封裝模式下 EEG 引擎腳本路徑為 `process.resourcesPath/backend/eeg_service.py`，可用 `MIA_EEG_SCRIPT` 覆寫（開發用）。
- 更新發佈使用 `electron-builder.release.yml`（`provider: github`、`releaseType: release`；由 `package.json` `repository` 或 git `origin` 解析 owner/repo 並寫入 `resources/app-update.yml`，同時產生 `latest*.yml`）；GitHub Actions `.github/workflows/release-macos.yml` 於版本標籤自動建置並上傳 GitHub Release。可選用 `MIA_UPDATE_FEED_URL` 或對話框 URL 指向自架 generic 靜態來源（例如 x570 `/updates`）。未簽章 macOS 僅支援手動引導下載，簽章／公證需 Apple Developer 憑證。
- 密鑰儲存依賴各平台 Electron `safeStorage`（Linux 若無 Keyring 後端會退回明文並於介面提示弱儲存）。
