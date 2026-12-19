# Proposal

## Why

1. MBP 上的 App 目前只有在使用者主動點「說明 → 檢查更新…」時才會檢查更新；使用者希望每次啟動 App 若有新版本能主動提示。
2. 使用者先前要求移除畫面上的頂部 `header`（標題列／工具列），但該需求尚未實作；目前 `<header class="title-bar">` 仍佔用垂直空間。
3. 先前僅發佈了佔位用的 `0.1.0` 中繼資料，尚未提昇版本並重新建置／上傳真正的 mac 更新檔，因此 x570 更新來源仍顯示「已是最新版本」。

## What Changes

- 移除 `<header class="title-bar">`（`TitleBar` 元件與品牌列），將 `Inspect` 按鈕與「切換右側面板」按鈕移至底部狀態列內的 `role="toolbar"` 群組（保留可存取名稱、`aria-pressed`／`aria-expanded` 同步與焦點樣式）。
- 啟動時靜默檢查更新：App 完成 hydration 後自動呼叫更新檢查；僅在發現較新版本時自動開啟更新對話框顯示「發現新版本」與「立即更新／稍後」。已是最新版本、未設定來源、或網路錯誤時不開啟對話框；手動選單檢查行為不變。若靜默檢查進行中使用者手動檢查，對話框立即顯示檢查中並接續結果。
- App 版本提昇為 `0.2.0`，更新 E2E 測試以動態版本驗證啟動提示與更新下載。
- README／OpenSpec 文件更新；x570 上 `updates/` 的 `0.2.0` `latest-mac.yml` 與 zip 需在 MBP 重新建置後上傳（Linux 無法產出 macOS App）。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities
- `app-update`: 新增「啟動時自動檢查更新提示」需求。
- `workbench-layout`: 新增「無頂部標題列與底部工具列」需求。

## Impact

- 影響檔案：`src/renderer/src/App.tsx`、`src/renderer/src/components/StatusBar.tsx`、刪除 `TitleBar.tsx`、`src/renderer/src/styles.css`、`src/main/update/update-service.ts`、`src/main/ipc-handlers.ts`、`src/shared/{channels,types}.ts`、`src/preload/bridge.ts`、`src/renderer/src/store/update-store.ts`、`package.json`／`package-lock.json`（版本 0.2.0）、README、相關單元／元件／E2E 測試。
- 網路：App 啟動時若已設定後端／更新來源會發出一次靜默版本檢查請求；無來源或失敗不提示、不阻塞 UI。
- 版本發佈：原始碼版本成為 0.2.0；實際 mac 更新檔仍需在 MBP 執行 `release:mac` 後上傳至 x570 `updates/`。
