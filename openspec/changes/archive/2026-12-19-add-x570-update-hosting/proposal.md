# Proposal

## Why

MBP 上檢查更新時顯示「尚未設定更新來源 URL」：Tailscale 只提供網路位址，而 x570 的 FastAPI 後端目前只提供健康檢查與 EEG 分析，並未託管 electron-builder 的 `latest*.yml` 與安裝檔。使用者已將後端設定為 x570（Tailscale／區網），應能直接以同一個 x570 主機提供更新來源，不必另外架站或手動記住另一個 URL。

## What Changes

- FastAPI 後端新增唯讀靜態下載路由 `GET /updates/{filename}`，由環境變數 `MIA_BACKEND_UPDATES_DIR`（預設 `/data/updates`）提供 `.yml` 中繼資料與安裝檔；限制檔名格式、防止路徑穿越，不需 API Token（與 `/health` 同為公開讀取），找不到回 404。
- `docker-compose.yml` 與 `docker-compose.dev.yml` 將專案 `./updates` 目錄唯讀掛載至 `/data/updates:ro`，並新增 `updates/README.md` 說明上傳 mac/win/linux release 產物的目錄結構。
- App 更新來源解析新增後備順序：`MIA_UPDATE_FEED_URL` → `mia-update.json` → 封裝 `app-update.yml` → **已設定的遠端後端 URL + `/updates`**（`source: "backend"`）→ 未設定。已在 MBP 設定 x570 後端的使用者（重新建置 App 後）不必再另外填更新來源；舊版 App 也可在更新對話框手動輸入 `http://<x570>:8787/updates`。
- 更新對話框顯示 `backend` 來源說明，仍允許以自訂 URL 覆蓋；設定頁不變。
- README 補充 x570 託管更新檔的發布流程（在 MBP 以 `MIA_UPDATE_FEED_URL=http://100.67.216.108:8787/updates npm run release:mac` 產生 `latest-mac.yml` 與 zip 後上傳到 x570 `updates/`，以及 Linux/Windows 相同流程）。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities
- `app-update`: 更新來源設定新增「後端 `/updates` 自動推導」來源與優先順序、對話框來源說明。
- `remote-gpu-backend`: 新增 x570 後端託管更新檔的 `/updates/{filename}` 靜態下載端點與 Compose 掛載設定。

## Impact

- 影響檔案：`backend/server/app.py`、`backend/tests/test_server.py`、`docker-compose.yml`、`docker-compose.dev.yml`、`tests/unit/docker-config.test.ts`、`updates/README.md`、`.gitignore`、`src/shared/types.ts`、`src/main/update/config-store.ts`、`src/main/index.ts`、`src/renderer/src/components/UpdateDialog.tsx`、`tests/unit/update-config.test.ts`、`tests/renderer/update.test.tsx`、`README.md`。
- 網路：x570 8787 新增唯讀 `/updates/*` 路徑；不新增 port 或容器。更新檔不含秘密；不應放憑證或敏感資料。
- 部署：x570 需 `sudo docker compose up -d --build` 重建後端容器；MBP 需重建 App 才享有自動推導來源（或先於對話框手動填 `http://100.67.216.108:8787/updates`）。
