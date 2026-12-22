# Design

## Context

動機與變更範圍見 `proposal.md`；可驗證行為見 `specs/eeg-workbench/spec.md` 與 `specs/workbench-layout/spec.md`。以下記錄影響實作的現況盤點、技術決策、邊界與風險。

### 現況盤點（唯讀）

- **主工作區保留模組狀態**：`src/renderer/src/App.tsx` 以 `<section hidden={activeModule !== ...}>` 同時保留所有模組；`EegModule` 不會在切換導覽模組時卸載。本 change 的頁籤保活應沿用相同的 mounted + hidden 模式。
- **目前 EEG 模組同時顯示串流與離線檢視**：`EegModule.tsx` 目前無條件渲染 `<EegStreamPanel />`，下方才顯示離線空狀態／`EegViewer`。工作樹中另有 `add-eeg-analysis-foundation` 的進行中變更，已在 `EegModule.tsx` 加入內層 `view: 'viewer' | 'workbench'` 切換與 `EegAnalysisWorkbench`。
- **串流元件卸載會停止串流**：`EegStreamPanel.tsx` 的 mount effect 會註冊 IPC listener；cleanup 會 `detachStreamListeners()`、在作用中 session 時呼叫 `mia.eegStream.stop()`，並 `useStreamStore.getState().reset()`。因此若以條件渲染切頁，切頁會中斷串流並清除 session，違反需求。`pendingAction` 與振幅設定也是元件 local state，需保留 mounted。
- **`EegStreamPanel` 隱藏時量測問題**：`measureWidth` 在寬度為 0 時退回 `FALLBACK_WIDTH = 800`；`EegStreamCanvas` 以 `ResizeObserver` 更新寬度並在 chunks 變更時繪圖。若頁籤一開始隱藏，可能先以 fallback 尺寸繪製，且不可見時仍會隨 chunk 重繪。
- **`EegViewer` 鍵盤與尺寸**：`EegViewer.tsx` 的檢視區有 `tabIndex={0}` 與 `onKeyDown`（方向鍵平移、`+`／`-` 縮放）；寬度量測同樣有 fallback；以 `requestSignal(widthPx)` 取得 envelope。隱藏頁籤需避免焦點停留、快捷鍵誤觸與以 fallback 尺寸重複請求。
- **串流 store 狀態**：`src/renderer/src/store/stream-store.ts` 的 `useStreamStore` 已有 `connectionState`（`idle`／`connecting`／`connected`／`reconnecting`／`stopped`／`stale`／`unavailable`／`failed`）、`sessionState`（`CREATED`／`READY`／`RUNNING`／`PAUSED`／`STOPPED`／`FAILED`）、`pendingStart`、`lastSequence`、`sessionId`、`receivedChunks`、`chunks`、`gaps`。`applyStatus` 只在 terminal 時 detach listeners，重新開始由 `EegStreamPanel` 的 `handleStart` 再 attach；不需新增狀態機。
- **低階載入 API 與呼叫者**：
  - `eeg-store.loadPath` 被 `LibraryFilePreview.tsx`（資料庫內嵌預覽）、`HomeModule` 最近項目、`LibraryPickerDialog`、`openViaDialog`、`loadPaths` 等呼叫。
  - `eeg-store.registerFile` 也被 `eeg-analysis-store.ts`（載入分析結果）使用。
  - `eeg-store.selectFile` 被 `LibraryPickerDialog` 已載入檔案分支等使用。
  - `eeg-store.loadPath` 回傳 `Promise<boolean>`，可在成功後才觸發頁籤切換；其餘低階操作目前多為 `void`。
- **導覽列與測試**：`NavRail.tsx` 的 `NAV_MODULES` 目前 `id: 'eeg'`、`label: 'EEG'`、description 為「EEG：開啟 EEG 檔案，檢視波形與頻譜並執行遠端 GPU 分析」；E2E 以 `nav button[aria-label="EEG"]` 定位。`tests/renderer/eeg-stream.test.tsx` 目前假設串流面板直接可見，需因頁籤化更新操作步驟，但離線 `eeg.test.tsx` 多數預設在檔案檢視頁籤下可維持。
- **尚未完成的相關 change**：`add-eeg-analysis-foundation` 仍在工作樹中（部分檔案未提交），且 `EegModule.tsx` 已被其修改；本規劃不讀寫／還原其程式碼，也不將其視為已驗收。

## Goals / Non-Goals

**Goals:**

- 將 EEG 模組主畫面重組為「檔案檢視」與「即時串流」兩個根層頁籤，同時保留所有既有離線與串流功能。
- 保證切頁不中斷、不重置串流，並正確處理隱藏 panel 的焦點、ARIA、鍵盤、canvas 量測與繪圖。
- 以單一工作台層級 action 統一使用者開檔完成後的路由，避免低階 `loadPath` 被預覽或背景流程誤觸發。
- 以既有 `useStreamStore` 狀態提供六種有序且可及的串流狀態呈現，以及持續的模擬資料標示。
- 明確隔離 `add-eeg-analysis-foundation` 的修改交界，並把共用 Viewer 抽象留作 backlog。

**Non-Goals:**

- 不重構 `EegViewer`／`eeg-draw`／`EegStreamCanvas` 為共用 Viewer 或 Data Source 介面（`add-eeg-shared-viewer-architecture` 僅列 backlog，不建立 change）。
- 不修改 stream store 的狀態機、session／sequence 協定、WebSocket／FastAPI／IPC／sidecar。
- 不新增分析工作台入口、不修改 `EegAnalysisWorkbench` 或 `eeg-analysis-store` 行為。
- 不改資料庫 catalog／預覽深度、不新增 third-party 套件、不接入真實裝置。

## Decisions

### 1. 根層頁籤與保活結構

- `EegModule` 根層只負責兩個頁籤的標籤列與兩個 panel 容器：
  - `file-viewer`：標籤「檔案檢視」，內容包含既有離線空狀態／`EegViewer`；若分析 foundation 已提供內層入口，保留其於此容器內。
  - `live-stream`：標籤「即時串流」，內容為既有 `EegStreamPanel`。
- 兩個 panel **同時 mounted**，以 `hidden` 屬性控制可見性；非作用中 panel 加上 `inert`（React 屬性/ref 設定，必要時以 effect 設定 `element.inert = true`）及 `aria-hidden` 等隔離。`EegModule` 本身已被 `App.tsx` 保留 mounted，因此模組切換亦不應卸載工作台內容。
- 不採用「條件渲染 + 把串流生命週期提升到 store」的做法，避免改動 `eeg-store`／`stream-store` 既有的 cleanup 契約與測試；保留 `EegStreamPanel` 既有 mount/unmount 生命週期，僅讓它不在切頁時卸載。
- 選擇 `hidden` + `inert` 而非只加 CSS class：可同時從 tab order、pointer events、輔助技術與焦點移除隱藏內容，並保留 DOM 與 React state。

### 2. 頁籤狀態管理

- 新增工作台 UI 狀態（建議獨立 `src/renderer/src/store/eeg-workbench-store.ts`，與 `eeg-store` 分離，避免低階資料 store 承擔導覽職責）：
  - `tab: 'file-viewer' | 'live-stream'`，初始值 `'file-viewer'`。
  - `setTab(tab)` / `showFileViewer()` / `showLiveStream()` 等最小操作。
  - 若分析 foundation 的內層切換狀態仍留在 `EegModule`，以 `openCompletionSeq` 或提升的 `fileViewerMode: 'waveform' | 'analysis'` 讓成功開檔同步重設內層為波形；不修改分析工作台元件內部。
- **不持久化**：不寫入 settings、layout 或 localStorage；`resetEegWorkbenchStoreForTests` 供測試重置；重新掛載或重啟一律回 `file-viewer`。

### 3. 隱藏 panel 的副作用處理

- **焦點與 ARIA**：
  - 根層以 `role="tablist"`、`role="tab"`、`role="tabpanel"` 與 `aria-selected`、`aria-controls`、`aria-labelledby` 關聯；使用 roving `tabIndex`（選取頁籤 `0`，另一個 `-1`），支援左右方向鍵與 Home／End 切換，並在切換後將焦點置於新選取頁籤。
  - 切頁前若 `document.activeElement` 位於即將隱藏的 panel 內，主動將焦點移到作用中頁籤／可見容器，避免焦點留在 hidden 元素。
  - 非作用中 panel 使用 `hidden` + `inert` + `aria-hidden`；React 測試環境若無原生 `inert` 行為，仍以 hidden 與可見性 prop 做行為保證。
- **Canvas 量測與繪圖**：
  - `EegStreamPanel`／`EegStreamCanvas` 新增 `active`（或 `visible`）prop；`active === false` 時不呼叫 `getBoundingClientRect`、不調整 backing store、不執行 `drawEegStreamWaveforms`，但 listeners 與 `useStreamStore` 更新照常進行。
  - 由 `active === false → true` 時重新量測實際 wrapper 寬度（避免沿用 fallback 800 或 0），更新 `widthPx`，並以 store 最新 `chunks`、`gaps`、`samplingRate` 重繪，保留 DPR 與 60 秒滾動視窗語意。
  - `ResizeObserver` 在隱藏期間忽略 0 寬度通知；可見時收到 resize 才更新。必要時在切回 visible 的 layout effect／RAF 後補一次量測，確保實際寬度已就位。
  - `EegViewer` 同樣接收 active/visible 資訊：隱藏時不發起新的 `requestSignal`、不繪圖、不量測 fallback；可見時重新量測並以目前 `t0`／`windowSec`／`visibleChannels` 重繪與請求訊號。`onKeyDown` 僅在可見且焦點在檢視器時處理，並以 visible guard 防止程式化事件。
- **串流保活**：`EegStreamPanel` 的 mount effect 保持不變（僅在實際 unmount 才 stop/reset）；頁籤切換只改父層 panel 的 `hidden`/`inert`/`active` prop。`EegStreamCanvas` 與 store 的訂閱不重建。

### 4. 統一使用者開檔 action（`openEegForViewing`）

- 在工作台層級新增單一 action（建議由 `eeg-workbench-store.ts` 匯出，例如 `openEegForViewing(request)`），責任：
  1. 接收使用者主動開檔請求：對話框選檔（`dialog`）、路徑清單（`paths`，供拖放／T0 範例等）、已載入檔案（`fileId`，供檔案清單／資料庫對話框已載入分支）。
  2. 呼叫既有低階載入 API：`mia.eeg.pickFile()` + `loadPath`、逐一路徑呼叫 `loadPath`（掌握個別成功／失敗以支援部分成功）、或確認檔案存在後呼叫 `selectFile`。
  3. 判定成功：路徑清單至少一個 `loadPath` 回傳 `true`；對話框取消或回傳空值、全部載入失敗、`fileId` 不存在皆視為未成功。
  4. 成功後才設定 `tab = 'file-viewer'`、重設檔案檢視內層為波形檢視（若有分析內層），並在必要時 `useAppStore.getState().setActiveModule('eeg')`。
  5. 失敗／取消時不更動目前頁籤、不重設內層、不導向模組；錯誤訊息沿用既有 `openError`／picker 的 `actionError` 顯示。
- **低階 API 不變**：`loadPath`、`loadPaths`、`registerFile`、`selectFile` 維持純資料操作，不讀寫 workbench tab，也不觸發導向。
- **入口統一**：應用程式選單（`App.tsx`）、首頁捷徑與最近項目（`HomeModule.tsx`）、全域搜尋（`GlobalSearch.tsx`）、EEG aside／空狀態按鈕（`EegAside.tsx`、`EegModule.tsx`）、拖放（`EegModule.tsx`）、T0 範例、資料庫選擇對話框（`LibraryPickerDialog.tsx` 的 EEG 分支含已載入檔案分支）改為呼叫 `openEegForViewing`。各入口不自行複製切頁邏輯。
  - 對話框流程集中於 action 內呼叫 `mia.eeg.pickFile()`，既有 `eeg-store.openViaDialog` 可移除或保留為薄相容包裝（不再由入口各自實作頁籤切換）。
  - EEG aside 的已載入檔案切換（`selectFile`）由工作台 action 包裝為使用者檢視動作，確保在即時串流頁籤點選檔案也能回到檔案檢視；純低階 `selectFile` 本身不切頁。
- **不得觸發路由者**：`LibraryFilePreview.tsx` 的 EEG 預覽載入、`eeg-analysis-store.ts` 的分析結果載入（`registerFile`/`loadPath`）維持直接呼叫低階 API，不切頁、不導向模組。實作前需再次以 grep 盤點 `loadPath`／`loadPaths`／`selectFile`／`registerFile` 所有呼叫者，避免漏網或誤改。

### 5. 串流狀態點推導

- 以純函式 selector（例如 `deriveStreamIndicator(status: Pick<StreamStoreState, 'connectionState' | 'sessionState' | 'pendingStart'>)`）回傳 `failed | reconnecting | paused | playing | connecting | stopped`，由頁籤與面板顯示 label／`data-state`／`aria-label`；不新增 store 欄位或狀態機。
- **判定順序（由上而下，第一個符合者生效）**：
  1. `failed`：`connectionState ∈ {failed, unavailable, stale}` 或 `sessionState === 'FAILED'`。
  2. `reconnecting`：`connectionState === 'reconnecting'`。
  3. `paused`：`connectionState === 'connected'` 且 `sessionState === 'PAUSED'`。
  4. `playing`：`connectionState === 'connected'` 且 `sessionState === 'RUNNING'`。
  5. `connecting`：`connectionState === 'connecting'` 或 `pendingStart === true`，或 `connected` 且 `sessionState ∈ {CREATED, READY}`。
  6. `stopped`：其餘（`idle`／`stopped`／`STOPPED` 等）。
- 對應繁體中文標籤：失敗、重連中、暫停、播放中、連線中、停止。狀態點不以 `pendingAction` 或控制按鈕 disabled 狀態推斷；`aria-label`／`title` 或伴隨文字至少包含狀態文字。

### 6. 模擬資料標示與分析工作台交界

- 在即時串流頁籤附近與 `EegStreamPanel` header 加入持續可見的「模擬資料」徽章／文字，文案需說明內建 fixture 重播、非裝置擷取；不因播放狀態改變而消失，也不取代既有連線／session 狀態。
- **分析工作台**：不建立任何新的分析按鈕或 placeholder；`add-eeg-analysis-foundation` 目前工作樹中已存在的 `EegModule` 內層 `view` 切換與 `EegAnalysisWorkbench` 保持在其檔案檢視容器內。Change 1 實作時把根層頁籤包在其外層，並確保 `openEegForViewing` 成功載入時若內層為分析工作台可切回波形；不新增第三個根層頁籤，不改分析 UI 內部。
- **與 `workbench-layout` 的整合**：更新 `NavRail.tsx` 的 EEG description 為「EEG：檔案檢視、即時串流（模擬資料）與分析功能」，保留 `id`、`label` 與可存取名稱 `EEG`；同步更新 `workbench-layout` delta spec 與 shell 測試。

### 7. Change 2 backlog

- 不建立 `add-eeg-shared-viewer-architecture`。在 Change 1 實作完成後，僅於後續工作註記「等真實 EEG 裝置介面明確或分析工作台需要統一資料模型時，再評估 `EegViewDataSource` 與共用 Viewer」。目前 `EegViewer` 與 `EegStreamPanel` 各自沿用既有繪製路徑，不動 `eeg-draw.ts` 公開介面。

## Risks / Trade-offs

- **[隱藏頁籤仍持有 DOM／listener]** → 保持 mounted 是串流保活必要條件；以 `active` guard 停止隱藏時繪圖與量測，串流 store 維持既有 60 秒有界視窗，記憶體不無限成長。
- **[`inert` 在 jsdom／舊環境的支援差異]** → 實作時同時使用 `hidden`、`aria-hidden`、focus 移轉與可見性 guard；測試以 DOM 屬性與鍵盤事件行為驗證，不依賴單一瀏覽器特性。
- **[切回頁籤時寬度仍為 0 或 ResizeObserver 尚未觸發]** → 在 `active` 變為 true 的 effect／RAF 重新量測，並在測試注入可見尺寸，驗證不沿用 fallback。
- **[`openEegForViewing` 改動多個入口造成遺漏]** → 以呼叫者盤點與共用 helper 集中流程；對 `LibraryFilePreview`、`eeg-analysis-store` 寫回歸測試確認不觸發切頁。多檔部分成功以逐一 `loadPath` 回傳值判定。
- **[測試相容性]** → 既有 `eeg-stream.test.tsx`、E2E 假設串流面板直接可見，需新增「切換至即時串流頁籤」步驟；既有離線測試預設在檔案檢視頁籤，預期行為不變，但需確認 hidden 查詢與 ARIA 名稱。
- **[與 `add-eeg-analysis-foundation` 衝突]** → 實作前先提交或合併該 change，保留其 `EegAnalysisWorkbench` 與內層入口；本規劃階段不執行 Apply、commit、reset、stash、clean，也不修改既有程式碼。
- **[未來 Change 2 抽象時機]** → 先不固定 Data Source 介面，避免無真實裝置需求時過度設計；待裝置或分析需求明確再開新 change。

## Migration Plan

1. 由使用者提交或合併 `add-eeg-analysis-foundation`（含目前工作樹變更）後，再開始本 change 實作。
2. 實作順序：工作台 store 與頁籤殼層 → 保活／隱藏隔離與 active guard → 狀態點與模擬資料標示 → 統一 `openEegForViewing` 與入口改接 → 更新測試與 E2E → 文件若有需要同步。
3. 無資料庫、設定或資料格式遷移；不寫入任何持久化頁籤狀態。若需回退，只回退 renderer UI／store 變更即可，不動後端與資料。
