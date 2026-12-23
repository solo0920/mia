# Tasks

## 1. 主程序驗收備份快照與查詢 API

- [x] 1.1 擴充 `src/main/openspec/service.ts` 的驗收持久化結構（version 3、`acceptanceBackups`），相容載入 version 1／2 的 `workspaces`、`itemNotes`、`history`，並以單元測試驗證舊檔可載入且新快照可原子保存。
- [x] 1.2 在 `OpenspecService` 實作單一 change 快照重建：保存 change 資訊、進度、驗收項目狀態／時間／註記、文件狀態、事件歷史，並透過既有安全讀取流程捕捉已通過項目檔案內容與快取；以單元測試驗證註記／狀態變更後快照更新且註記不影響通過指紋。
- [x] 1.3 調整 `archive` 流程：歸檔前補齊並保存最終快照、成功後標記 `archivedPath`／`archivedAt`，再清除該 change 的有效指紋、工作註記與工作歷史，保留 `acceptanceBackups`；以單元測試驗證歸檔成功與失敗時的行為。
- [x] 1.4 新增 `acceptanceRecords()` 與 `readAcceptanceRecord({ change })`：回傳含 active／已歸檔 change 的摘要清單與完整唯讀快照，拒絕不存在或無效 change；以單元測試驗證重新載入後查詢、排序與錯誤碼。
- [x] 1.5 新增 shared 型別（摘要、快照項目、詳細快照、查詢輸入）與 IPC 通道 `openspec:acceptance-records`、`openspec:read-acceptance-record`，串接 `ipc-handlers.ts`、`preload/bridge.ts`、`channels.ts` allowlist 與 renderer mock；以 handler／bridge 單元測試驗證輸入驗證與通道轉送。

## 2. Renderer「驗收記錄」導覽與唯讀模組

- [x] 2.1 將 `acceptance-records` 加入 `ModuleId`、`DEFAULT_NAV_ORDER`（排在 `acceptance` 之後）、`NAV_MODULES` 與圖示、`app-store` 模組 whitelist、選單導覽清單與 `App.tsx` 的 aside／main／side pane 對應；以 nav／shell 測試驗證新按鈕、預設順序與模組切換。
- [x] 2.2 新增 `src/renderer/src/store/acceptance-records-store.ts`：管理備份清單、所選 change、詳細快照、loading／error，開啟模組時載入並監聽 `openspec:changed` 重新整理；以 renderer 測試驗證清單選取與重新載入。
- [x] 2.3 新增 `AcceptanceRecordsAside.tsx`、`AcceptanceRecordsModule.tsx`、`AcceptanceRecordsSidePane.tsx`：aside 顯示含已歸檔標記的 change 與項目清單，main 唯讀顯示備份項目內容、狀態與事件歷史，side pane 顯示完整資訊、目前註記與同項目先前註記，無備份時顯示空狀態且不提供修改／驗收／歸檔操作；以 renderer 測試驗證主要操作與空狀態。
- [x] 2.4 補充「驗收記錄」樣式與響應式配置，沿用 `AcceptanceItemCode`／`MarkdownView` 顯示備份內容與唯讀提示；以 renderer 測試驗證程式碼／Markdown 內容、註記與先前註記顯示。

## 3. 「驗收」模組整合調整

- [x] 3.1 調整 `AcceptanceModule.tsx` 與 `AcceptanceSidePane.tsx`：保留右側「註記」輸入與儲存，移除主要內容區重複的「驗收紀錄」卡片與右側先前註記區塊，避免與「驗收記錄」重複；更新 `tests/renderer/acceptance.test.tsx` 並確認既有逐項驗收、快捷鍵 Y、自動勾選與歸檔流程測試通過。
- [x] 3.2 更新 `tests/renderer/helpers/mock-mia.ts` 與測試 fixture，提供新 API 預設 mock、備份快照狀態與驗收記錄測試資料；以相關 renderer 測試驗證 mock 與型別一致。

## 4. 文件、規格與整合驗證

- [x] 4.1 更新 `openspec/specs/openspec-review/spec.md` 與 `openspec/specs/workbench-layout/spec.md` 的現況或由本 change delta specs 保持一致，並確認 `openspec validate add-acceptance-records-backup --strict` 通過。
- [x] 4.2 執行 `npx vitest run tests/unit/openspec-acceptance.test.ts tests/unit/ipc-handlers.test.ts tests/unit/preload-bridge.test.ts tests/unit/security.test.ts tests/unit/validation.test.ts tests/renderer/acceptance.test.tsx` 與新增驗收記錄測試，修正所有失敗。
- [x] 4.3 執行 `npm run typecheck` 與相關完整前端測試，確認未改動使用者既有未提交功能且不代勾人工驗收任務。

## 6. 人工驗收

- [ ] 6.1 [使用者驗收] 使用者人工審閱「驗收記錄」備份快照、歸檔後保留、註記顯示與既有驗收流程後自行勾選；AI 不代勾、不代取消。
