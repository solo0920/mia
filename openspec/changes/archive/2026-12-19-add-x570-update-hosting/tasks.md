# Tasks

## 1. x570 更新檔託管

- [x] 1.1 在 `backend/server/app.py` 新增 `GET /updates/{filename}`（`MIA_BACKEND_UPDATES_DIR` 預設 `/data/updates`、檔名白名單、路徑穿越防護、404、`.yml` 與二進位 media type、`Cache-Control: no-cache`），並於 `backend/tests/test_server.py` 新增公開下載、Token 下仍可讀、非法／不存在檔名 404 測試；`npm run backend:test` 通過
- [x] 1.2 更新 `docker-compose.yml` 與 `docker-compose.dev.yml` 掛載 `./updates:/data/updates:ro`、建立 `updates/README.md` 與 `.gitignore`（忽略 `updates/*` 但保留 README），更新 `tests/unit/docker-config.test.ts` 驗證掛載；`npx vitest run tests/unit/docker-config.test.ts` 通過

## 2. App 自動推導後端更新來源

- [x] 2.1 `src/shared/types.ts` 的 `UpdateFeedSource` 新增 `'backend'`；`src/main/update/config-store.ts` 新增可選 `getBackendUrl` 參數並在 bundled 後回傳 `{feedUrl: '<backend>/updates', source:'backend'}`；`src/main/index.ts` 傳入 `() => backendConfig.getConnection().url`；在 `tests/unit/update-config.test.ts` 補充後端後備、優先順序與尾端斜線正規化測試
- [x] 2.2 `UpdateDialog.tsx` 與 `update-store.ts` 支援 `backend` 來源文案與草稿同步；`tests/renderer/update.test.tsx` 驗證後端來源顯示與手動覆蓋
- [x] 2.3 更新 `README.md`（x570 `/updates` 託管、上傳 MBP `latest-mac.yml`＋zip 到 `updates/`、舊版 App 手動輸入 `http://100.67.216.108:8787/updates`、重建後自動推導）；執行 `npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e`

## Workflow follow-up

- 驗證後歸檔 `add-x570-update-hosting`，將 `app-update` 修改與 `remote-gpu-backend` 新需求合併至 `openspec/specs/`。
- 部署：x570 執行 `sudo docker compose up -d --build`；將 MBP 建置的 `latest-mac.yml` 與 zip 上傳到 x570 `updates/`；舊版 App 先手動填 `http://100.67.216.108:8787/updates`，下次重建自動推導。
