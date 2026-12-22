# Proposal

## Why

目前 EEG 模組把離線檔案檢視與即時串流面板直接堆疊在同一個主畫面：使用者進入 EEG 後會同時看到串流控制與離線檢視，兩者的操作目的與資料來源不同，畫面與心智模型都不夠清楚。資料庫已提供基本 EEG 預覽，但那是資料管理層的淺層預覽；EEG 模組仍需要保留完整離線檢視能力，因此不應以「避免功能重複」為由刪除離線檢視。

同時，現有 `EegStreamPanel` 在元件卸載時會停止串流並重設 store，若直接把 EEG 模組改成條件式頁籤，切換頁籤會意外中斷進行中的串流。另一方面，應用程式正進行中的 `add-eeg-analysis-foundation` 已修改 `EegModule` 並加入分析工作台入口，需要明確劃分修改交界，避免互相覆蓋。

本 change 因此在維持導覽名稱「EEG」的前提下，先把 EEG 模組整理成「EEG 工作台」的兩個主頁籤（檔案檢視／即時串流），統一開檔完成後的頁籤路由，並修正隱藏頁籤的可及性與繪圖副作用；不重構 `EegViewer`、不改後端串流協定，也不更動分析工作台。

## What Changes

- **EEG 工作台頁籤**：`EegModule` 根層改為兩個主頁籤：`file-viewer`（顯示名稱「檔案檢視」，預設）與 `live-stream`（顯示名稱「即時串流」）。不記憶上次頁籤、不寫入 settings／layout；重新掛載一律回到 `file-viewer`。
- **導覽名稱維持不變**：nav rail 維持 `id: 'eeg'` 與顯示名稱「EEG」，不更動 `ModuleId`／`navOrder`；只更新 EEG 工具提示描述以反映工作台包含檔案檢視、即時串流（模擬資料）與分析功能。
- **保留離線與即時功能**：離線檔案檢視保留既有開檔、資料庫選檔、T0 範例、拖放、多檔切換、波形、通道、PSD、事件與遠端分析；即時串流保留既有 fixture 重播、控制與監控，並新增持久的「模擬資料」標示，明確區分尚非真實裝置擷取。
- **頁籤保活與可及性**：兩個頁籤內容保持 mounted；非作用中 panel 以 `hidden` 與 `inert` 或等效機制隔離，不可聚焦、不可互動、不出現在輔助技術樹中。切頁不得呼叫串流 `stop`、`reset` 或重新初始化，也不得重建 listener 或 session。
- **隱藏時停止繪圖、顯示時重繪**：隱藏頁籤的 canvas 不量測／不繪圖；切回可見時重新量測實際寬度並以最新資料重繪。隱藏中的離線 Viewer 不回應鍵盤快捷鍵。
- **統一開檔完成流程**：在 EEG 工作台層級新增單一使用者開檔 action（`openEegForViewing` 概念），呼叫既有低階載入 API，僅在載入成功後切至 `file-viewer`、必要時導向 EEG 模組；若檔案檢視內層原停在分析工作台，同時切回波形檢視。既有 `loadPath`／`loadPaths`／`registerFile`／`selectFile` 維持純資料操作，不碰頁籤；資料庫內嵌預覽與分析結果載入繞過此高階 action。
- **多檔部分成功與取消**：多重開檔時至少一個檔案成功即切頁；全部失敗或檔案對話框取消則維持目前頁籤／檢視。
- **串流狀態點**：頁籤狀態點直接由 `useStreamStore` 的實際狀態推導，由上而下第一個符合者生效：失敗 → 重連中 → 暫停 → 播放中 → 連線中 → 停止；以文字／`aria-label` 輔助，不只靠顏色，不新增狀態機或從按鈕推斷。
- **分析工作台邊界**：不新增、不修改、不移除分析工作台入口；入口仍由 `add-eeg-analysis-foundation` 在檔案檢視範圍內提供。本 change 只記錄修改交界與整合位置。
- **明確不做**：不重構 `EegViewer`／`eeg-draw` 為共用 Viewer 抽象（Change 2 僅列 backlog，不建立 change）；不改串流後端／WebSocket／IPC／session 協定；不改資料庫預覽深度；不接入真實 EEG 裝置；不改分析 UI 或 analysis store 行為。

## Capabilities

### New Capabilities

- `eeg-workbench`: 定義 EEG 工作台根層頁籤（`file-viewer`／`live-stream`）、預設與非持久化頁籤狀態、頁籤 ARIA／焦點／隱藏內容隔離、串流保活與 canvas 重繪、模擬資料標示、串流狀態點、統一使用者開檔路由與部分失敗語意，以及與資料庫預覽／分析工作台的共存邊界。

### Modified Capabilities

- `workbench-layout`: 更新 EEG 導覽按鈕工具提示文字與對應 scenario，維持導覽按鈕名稱「EEG」不變。

## Impact

- Renderer：`src/renderer/src/modules/EegModule.tsx`、`EegStreamPanel.tsx`、`EegViewer.tsx`（僅可見性／焦點與重繪 guard）、`src/renderer/src/components/NavRail.tsx`（僅 description）、`App.tsx`／`HomeModule.tsx`／`GlobalSearch.tsx`／`LibraryPickerDialog.tsx`／`EegAside.tsx`（改用統一開檔 action），新增 EEG 工作台頁籤狀態與開檔 action 模組，以及相關 CSS。實際檔案路徑與介面以 design 為準。
- 既有低階載入 API（`src/renderer/src/store/eeg-store.ts` 的 `loadPath`、`loadPaths`、`registerFile`、`selectFile`）維持不碰頁籤；`LibraryFilePreview.tsx` 與 `eeg-analysis-store.ts` 不經過高階開檔 action。
- 測試：更新 `tests/renderer/eeg.test.tsx`、`eeg-stream.test.tsx`、`shell.test.tsx`、`library.test.tsx`、相關 E2E（`tests/e2e/run-e2e.mjs`），新增頁籤切換保活、隱藏內容副作用、狀態點、統一開檔 route 與部分失敗測試。
- **不變**：Electron main／preload／IPC、Python sidecar、串流 FastAPI／WebSocket／session/store 協定、資料庫 catalog／預覽 API、分析 foundation 的後端／IPC／store／UI。
- **協作前提**：`add-eeg-analysis-foundation` 目前正在進行且已修改 `EegModule.tsx`、`eeg-store.ts`、`eeg-analysis-store.ts`、`EegAnalysisWorkbench.tsx` 等檔案。實作本 change 前應先提交或合併該 change，並以當時工作樹為基礎，不覆蓋、不還原、不重新整理分析工作台相關程式碼；規劃階段不執行 Apply、commit、reset、stash 或 clean。
- 後續 backlog（本 change 不建立）：`add-eeg-shared-viewer-architecture`，待真實裝置介面明確或分析工作台確實需要統一資料模型時再評估。
