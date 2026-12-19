# Design

## Context

- 見 `proposal.md`。x570 後端為 `backend/server/app.py`（FastAPI），以 Docker Compose 執行並由 `docker-compose.yml` 管理；目前 volume 僅 `mia-data:/data`。
- App 更新來源解析位於 `src/main/update/config-store.ts`（既有順序 env → `mia-update.json` → 封裝 `app-update.yml` → none），`UpdateService` 於每次 check 前呼叫 `getConfig()`；主程序已持有 `BackendConfigStore`（`getConnection().url`）。

## Goals / Non-Goals

**Goals**：用既有 8787 後端託管更新檔，免新增服務；App 自動把已設定的後端 URL 對應到 `${backendUrl}/updates`；保持可手動覆蓋與既有優先順序。

**Non-Goals**：不提供上傳 API／管理介面（更新檔由管理員以 scp/rsync 放入 `updates/`）；不改更新安裝策略；不自動建置或簽章 macOS 套件；不對 `/updates` 加認證（靜態安裝檔需可被更新引擎下載）。

## Decisions

- **後端端點**：`GET /updates/{filename}` 每次讀取 `MIA_BACKEND_UPDATES_DIR`（預設 `/data/updates`）。檔名以正規表示式 `^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$` 驗證且不得含 `..`，解析後確認仍位於 updates 目錄內；找不到或非法回 404。`.yml` 以 `text/yaml`、其餘 `application/octet-stream` 回傳並附 `Cache-Control: no-cache`，使用 FastAPI `FileResponse`（串流、支援大檔）。不需 Token（下載引擎不會帶後端 API Token，與 `/health` 一致）。
- **Compose**：`backend.volumes` 增加 `./updates:/data/updates:ro`；dev override 同步加入避免 merge 遺漏。映像內 `/data` 已存在且權限可讀（bind mount 取代）。`updates/` 目錄隨 repo 存在 `README.md`，實際產物由 `.gitignore` 排除（`updates/*`、`!updates/README.md`）。
- **App 後備來源**：`UpdateConfigStore` 新增可選第四參數 `getBackendUrl?: () => string | null`。`getConfig()` 在 bundled 之後嘗試：取得後端 URL，去除尾端斜線，驗證為 http/https，回傳 `{ feedUrl: `${base}/updates`, source: 'backend' }`。`UpdateFeedSource` 聯集新增 `'backend'`。順序維持 env > settings > bundled > backend > none，因此手動設定與環境變數仍可覆蓋。
- **主程序接線**：`src/main/index.ts` 建構 `UpdateConfigStore` 時傳入 `() => backendConfig.getConnection().url`。`UpdateService` 狀態的 `feed` 仍由 `config.getConfig()` 動態產生；後端 URL 儲存後下一次 check 取得新來源。
- **對話框**：`UpdateDialog` 對 `source === 'backend'` 顯示「目前自動使用遠端後端（x570）的 /updates 目錄，可在此以自訂 URL 覆蓋」，輸入框預填推導出的 URL；`update-store` 在 feed URL 變動時同步 `feedDraft`。
- **替代方案**：另起 nginx 靜態容器／port 8788（需新映像與 port，較重）；把更新檔放 GitHub Releases（使用者已選自架來源）；把 URL 硬編碼進 App（無法跨環境移植）。

## Risks / Trade-offs

- [更新檔上傳前 404] → 對話框顯示「更新來源找不到 latest-mac.yml（HTTP 404）」，文件說明需先上傳 release 產物。
- [/updates 為公開讀取] → 只存放安裝檔與版本中繼資料，不含秘密；若需限制可改用 Tailscale ACL／防火牆（8787 本來僅供 Tailscale／區網）。
- [舊版 MBP App 無自動推導] → 先在更新對話框輸入 `http://100.67.216.108:8787/updates`（立即有效），下次重建即自動使用。
- [volume mount 需重建容器] → x570 需 `sudo docker compose up -d --build`；因不可變 bind mount，新增檔案不需重啟，只需重啟一次掛載。
