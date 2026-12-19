# Tasks

## 1. 移除頂部 Header 與底部工具列

- [x] 1.1 移除 `TitleBar`（刪除元件與 `App.tsx` 引用），將 Inspect 與「切換右側面板」按鈕（含狀態同步與 tooltip）移至 `StatusBar.tsx` 的 `role="toolbar" aria-label="工作台工具列"` 群組，調整 `styles.css`；更新 `tests/renderer/shell.test.tsx` 驗證無 `<header>`、工具列按鈕存在與狀態同步，`npx vitest run tests/renderer/shell.test.tsx` 通過
- [x] 1.2 更新 E2E 開頭版面檢查（無 `<header>`、工具列在狀態列）與 README 專案結構／操作說明；`npm run build` 通過

## 2. 啟動時靜默檢查更新

- [x] 2.1 `UpdateService.check` 支援 `{ silent?: boolean }`（靜默只於 available 發送事件，up-to-date／error／無來源不發送；進行中手動檢查升級為非靜默並立即 emit checking）；新增 IPC `update:check-startup`、handler、`MiaApi.update.checkOnStartup`、preload bridge 與 mock；於 `tests/unit/update-service.test.ts`、`tests/unit/ipc-handlers.test.ts`、`tests/unit/preload-bridge.test.ts` 驗證各情境
- [x] 2.2 `update-store.ts` 新增 `checkOnStartup()` 並於 `initUpdateStore()` 載入初始狀態後呼叫一次；只有 available 會自動開啟對話框，up-to-date／error／無來源保持關閉且不干擾 UI；於 `tests/renderer/update.test.tsx` 驗證啟動發現新版本自動開啟、已是最新不開啟、靜默失敗不開啟
- [x] 2.3 擴充 E2E：在 x570 `/updates` 發佈新版本中繼資料後重新載入頁面模擬下次啟動，驗證不點選單即自動出現「發現新版本」提示並可下載；執行 `npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e`

## 3. 版本提昇與發佈文件

- [x] 3.1 將 `package.json` 與 `package-lock.json` 版本提昇為 `0.2.0`，更新 E2E 以動態版本比對 `/updates` 中繼資料；更新 README（啟動時更新提示、無 header、0.2.0 發佈到 x570 的 MBP 指令）；執行完整測試通過
- [x] 3.2 確認 x570 後端 `/updates` 與 MBP 舊版 0.1.0 可檢查到 0.2.0 的發佈步驟（MBP `MIA_UPDATE_FEED_URL=... npm run release:mac` 後上傳 `latest-mac.yml` 與 zip 至 `updates/`），並保留 `updates/` 佔位中繼資料直到實際上傳

## Workflow follow-up

- 完成後歸檔 `add-startup-update-remove-header`，合併 `app-update` 與 `workbench-layout` 的新需求。
- 在 MBP 重建 0.2.0 並上傳更新檔至 x570，驗證舊版 0.1.0 可更新至新版本。
