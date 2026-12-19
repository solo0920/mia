# Design

## Context

- 見 `proposal.md`。目前 `App.tsx` 最上方渲染 `TitleBar`（`<header class="title-bar">`），其中包含 `Inspect` 按鈕與 side pane 切換按鈕；`StatusBar` 位於最下方。
- 更新由主程序 `UpdateService` 狀態機與 IPC 事件驅動；`initUpdateStore()` 訂閱事件、`UpdateDialog` 於狀態事件自動開啟（checking／up-to-date／available／downloaded／error）。手動選單呼叫 `updateService.check()`（非靜默）。

## Goals / Non-Goals

**Goals**：移除頂部 header 且保留所有控制；啟動時僅在「有新版本」時自動提示；不影響手動選單檢查；版本號提昇為 0.2.0 並可透過既有發佈流程發佈。

**Non-Goals**：不新增背景定期輪詢或下載；不自動下載／安裝；不自動任意略過版本；不在此環境（Linux）產出 macOS 安裝檔（需 MBP 執行 `release:mac`）；不加入設定開關（若未來需要可用環境變數停用）。

## Decisions

- **靜默啟動檢查**：IPC 新增 `update:check-startup`（handler 呼叫 `updateService.check({ silent: true })`）。`UpdateService.check` 新增可選 `{ silent?: boolean }`：
  - 狀態為 `checking` 時若收到非靜默呼叫，將待處理結果升級為非靜默並立即 `emit` 目前 `checking` 狀態（讓手動選單立刻打開對話框）；靜默呼叫則直接回傳目前狀態。
  - 無更新來源時，靜默檢查不 emit、維持 idle；非靜默維持既有錯誤事件。
  - 靜默檢查只於結果為 `available` 時 emit 狀態（renderer 既有規則會自動開啟對話框）；`up-to-date`／`error` 只更新服務內部狀態不 emit；手動檢查則全部 emit。
  - 以 `pendingCheckSilent` 旗標追蹤進行中的檢查，完成時依旗標與 seq 決定是否 emit。
- **Renderer**：`initUpdateStore()` 在載入初始狀態後呼叫 `checkOnStartup()`（一次）；`checkOnStartup()` 呼叫 `mia.update.checkOnStartup()`，成功且狀態為 `available` 時確保 dialogOpen=true 並寫入狀態；其他結果只安靜更新 store，不開啟對話框。若主程序已先送出 `available` 事件，setState 會自動開啟，重複設定無害。
- **頂部 header 移除**：`TitleBar.tsx` 刪除，`App.tsx` 不再渲染 `<header>`；把 devtools 狀態訂閱與兩個按鈕移至 `StatusBar.tsx`，包在 `<div role="toolbar" aria-label="工作台工具列" className="status-bar-toolbar">`，保留 `aria-label="Inspect"`、`aria-pressed`、`aria-label="切換右側面板"`、`aria-expanded`；移除狀態列中重複的「右側面板：展開/已收合」文字。CSS 新增 toolbar 按鈕樣式（沿用 `.inspect-btn.active`）。
- **版本**：`package.json` 與 `package-lock.json` 根版本提昇 `0.2.0`（不改 npm 套件相依）。E2E 從 `package.json` 動態讀取目前版本作為 x570 `/updates` 的「相同版本」中繼資料；新的 `9.9.9` 仍為更新版本。`updates/latest-mac.yml` 佔位維持 0.1.0 或待 MBP 上傳 `release:mac` 產物覆蓋（不提前放 0.2.0 中繼資料以免下載 404）。
- **測試**：UpdateService 單元測試涵蓋靜默各結果不 emit／available emit／進行中升級為手動；IPC handler 測試 `update:check-startup`；preload bridge 白名單；renderer 測試啟動時 available 自動開啟、up-to-date 不開；shell 測試無 `<header>` 且工具列按鈕可用；E2E 驗證啟動時自動提示新版本（reload 模擬下次啟動）與無 header。

## Risks / Trade-offs

- [啟動時沒有來源或 x570 離線] → 靜默失敗不顯示對話框，不阻塞 App；使用者仍可手動檢查看到錯誤與重試。
- [啟動時自動檢查的網路成本] → 每次啟動僅一次、最多等待 15 秒且不卡 UI；找不到來源時零網路請求。
- [macOS 新版本尚未上傳] → `0.2.0` 需在 MBP 以 `MIA_UPDATE_FEED_URL=http://100.67.216.108:8787/updates npm run release:mac` 建置後上傳 `latest-mac.yml` 與 zip 才會提供下載；未上傳前 x570 回 404，靜默啟動不提示。
- [Header 移除後的可用性] → 兩個控制移到狀態列 toolbar 並保有相同 accessible name、快捷鍵與焦點樣式，符合既有 spec 行為與測試。
