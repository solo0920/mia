# Proposal

## Why

目前「驗收」模組只反映當下的驗收狀態：change 歸檔或內容更新後，原本的驗收項目、註記與驗收通過內容就無法再從介面查閱。需要把每次驗收的內容完整備份到獨立的「驗收記錄」功能，讓使用者日後仍能唯讀檢視過去的驗收結果與註記。

## What Changes

- 在左側 nav 新增「驗收記錄」模組（預設位於「驗收」之後），專門顯示已備份的驗收快照。
- 每次驗收項目或文件狀態變更、儲存註記、以及歸檔前，自動將該 change 的當下驗收內容備份為快照；包含項目清單、通過狀態／時間、註記、檢查內容、文件狀態與驗收事件歷史。
- 歸檔後保留驗收備份，只清除目前有效的驗收指紋與工作註記；已歸檔 change 的備份仍可在「驗收記錄」查看。
- 「驗收」模組保留右側「註記」輸入框，移除主要內容區的重複驗收紀錄卡片，改由「驗收記錄」模組統一呈現備份與先前註記。
- 新增「驗收記錄」的 IPC 與 preload API，提供備份清單與指定 change 的完整唯讀快照。
- 更新既有「驗收」相關規格與工作台導覽列規格。

## Capabilities

### New Capabilities

- `acceptance-records`: 驗收內容快照備份、歸檔後保留，以及「驗收記錄」唯讀模組的檢視行為。

### Modified Capabilities

- `openspec-review`: 驗收模組右側註記改為寫入驗收備份，主要內容區不再重複顯示歷史紀錄。
- `workbench-layout`: 左側導覽列新增「驗收記錄」模組按鈕與對應的 aside／main／side pane 內容。

## Impact

- 主程序：`src/main/openspec/service.ts`（驗收快照保存、歸檔保留、清單／詳細查詢）、`src/main/ipc-handlers.ts`。
- Preload／shared：`src/shared/types.ts`、`src/shared/channels.ts`、`src/preload/bridge.ts`。
- Renderer：新增「驗收記錄」模組、aside、side pane 與 store；調整 `App.tsx`、`NavRail.tsx`、`app-store.ts`、`nav-order.ts`、`AcceptanceModule.tsx`、`AcceptanceSidePane.tsx` 及樣式。
- 測試：OpenSpec 驗收服務單元測試、renderer 驗收與新模組測試、preload bridge 與 nav 相關測試。
- 資料：沿用 `mia-openspec-acceptance.json`，新增獨立備份快照區塊；舊版狀態可相容載入。
