# Tasks

> 本 change 目前僅完成 OpenSpec 規劃，以下實作任務全部未勾選，尚未開始實作；6.1 `[使用者驗收]` 保留給使用者人工審閱後自行勾選，AI 不得代勾或取消。實作前先確認 `add-eeg-analysis-foundation` 已提交或合併；規劃階段不執行 Apply、commit、reset、stash 或 clean。

## 1. 前置條件與現況確認

- [x] 1.1 確認 `add-eeg-analysis-foundation` 已提交或合併後，再以當時工作樹盤點 `src/renderer/src/modules/EegModule.tsx`、`EegAnalysisWorkbench.tsx`、`src/renderer/src/store/eeg-store.ts`、`eeg-analysis-store.ts`、`stream-store.ts` 與 `NavRail.tsx` 的實際內容；保留分析工作台入口與程式碼，不覆蓋、不還原、不重新整理其變更。驗證：記錄目前 git 狀態與修改交界，且工作樹沒有對分析 foundation 檔案的非預期刪除或還原。
- [x] 1.2 盤點所有 `loadPath`、`loadPaths`、`selectFile`、`registerFile`、`openViaDialog` 呼叫者，分類為「使用者主動開檔」與「資料庫預覽／分析結果載入／低階操作」；確認清單涵蓋 `App.tsx`、`HomeModule.tsx`、`GlobalSearch.tsx`、`LibraryPickerDialog.tsx`、`LibraryFilePreview.tsx`、`EegAside.tsx`、`EegModule.tsx` 與 `eeg-analysis-store.ts`。驗證：清單與實作時的呼叫者一致，無遺漏或誤改。
- [x] 1.3 建立實作前測試基準：執行 `npx vitest run tests/renderer/eeg.test.tsx tests/renderer/eeg-stream.test.tsx tests/renderer/shell.test.tsx tests/renderer/library.test.tsx`（以及 `tests/renderer/eeg-analysis.test.tsx` 若已存在）並記錄結果，作為後續非回歸對照。驗證：基準結果已記錄且無新增失敗被誤判為既有失敗。

## 2. 工作台頁籤殼層與導覽

- [x] 2.1 新增獨立的工作台 UI 狀態（建議 `src/renderer/src/store/eeg-workbench-store.ts`）：定義 `tab: 'file-viewer' | 'live-stream'`、初始值 `'file-viewer'`、設定頁籤 action、內層分析檢視重設所需欄位（如 `openCompletionSeq` 或等效）與測試重置函式；不得寫入 settings／layout／localStorage。驗證：單元／renderer 測試覆蓋初始值、切換、重置與重新建立 store 後回到 `file-viewer`。
- [x] 2.2 重構 `EegModule.tsx` 根層為兩個 `role="tablist"` 頁籤與 `role="tabpanel"`：「檔案檢視」對應 `file-viewer`、「即時串流」對應 `live-stream`；預設檔案檢視；實作 `aria-selected`、`aria-controls`、`aria-labelledby`、roving `tabIndex`、左右方向鍵與 Home／End 切換。保留分析 foundation 的內層入口與 `EegAnalysisWorkbench` 於檔案檢視容器內，不新增第三個根層頁籤或重複按鈕。驗證：renderer 測試預設頁籤、點擊與鍵盤切換、ARIA 關聯、分析內層入口仍位於檔案檢視。
- [x] 2.3 更新 `NavRail.tsx` 的 EEG description 為「EEG：檔案檢視、即時串流（模擬資料）與分析功能」，維持 `id: 'eeg'`、`label: 'EEG'`、可存取名稱「EEG」與既有 navOrder／模組數量；更新 `tests/renderer/shell.test.tsx` 與相關 tooltip 測試。驗證：`npx vitest run tests/renderer/shell.test.tsx` 通過且既有導覽按鈕定位 `nav button[aria-label="EEG"]` 不變。
- [x] 2.4 更新 README／相關文件中 EEG 模組為 EEG 工作台（兩個頁籤、預設檔案檢視、導覽維持 EEG）之說明，並於 `workbench-layout` 相關文件或測試註明工具提示新文字；驗證：文件內容與實作一致且 `git diff --check` 無空白錯誤。

## 3. 保活、隱藏頁籤副作用與狀態呈現

- [x] 3.1 實作頁籤保活與隱藏隔離：兩個 panel 保持 mounted，以 `hidden`、`inert`（或等效）與 `aria-hidden` 隔離非作用中 panel；切頁前若焦點在即將隱藏的 panel 內，將焦點移至作用中頁籤或可見內容；`EegStreamPanel` 不得在切頁時卸載、呼叫 stop／reset／重新 attach 或建立新 session。驗證：renderer 測試覆蓋 hidden／inert、焦點移轉、輔助技術可見性與無 stop／start／reset 呼叫。
- [x] 3.2 為 `EegStreamPanel`／`EegStreamCanvas` 加入 active／visible 控制：隱藏時不量測、不調整 backing store、不執行繪圖，背景仍持續接收 chunk 並更新 `useStreamStore`（含序列、缺口與計數）；切回可見時重新量測實際寬度與 DPR，並以最新 chunks／gaps 重繪，不沿用 0 尺寸或 fallback 800。驗證：renderer 測試注入隱藏期間 chunks 與尺寸變更，切回後 canvas 尺寸、最新 window 與 gap 標記正確。
- [x] 3.3 為 `EegViewer` 加入隱藏可見性 guard：隱藏時不量測、不繪圖、不因 fallback 尺寸發送新 `requestSignal`、不回應方向鍵或 `+`／`-` 快捷鍵；切回檔案檢視時重新量測並以目前 `t0`、`windowSec`、可見通道重繪。驗證：renderer 測試按下快捷鍵不改變隱藏 Viewer 時間範圍，切回後寬度與波形重繪。
- [x] 3.4 新增頁籤保活與序列持續測試：串流在 `connected` 且 `RUNNING` 時記錄 `sessionId` 與 `lastSequence`，多次切換頁籤後 `sessionId` 不變、`lastSequence` 持續遞增（以 mock status／chunk 事件控制）、`receivedChunks` 累積、無新增 start／stop 且 store 未重置；`PAUSED`／`STOPPED` 切頁維持原 session 與狀態，不自動恢復或重啟（不要求 sequence 增加）；離線檔案、通道、時間窗與 PSD 狀態保留。驗證：`npx vitest run tests/renderer/eeg-stream.test.tsx tests/renderer/eeg.test.tsx` 通過。
- [x] 3.5 實作純函式串流狀態 selector 與 UI 狀態點：僅以 `useStreamStore` 的 `connectionState`、`sessionState`、`pendingStart` 依序判定 `failed → reconnecting → paused → playing → connecting → stopped`（第一個符合者生效），不從按鈕或 `pendingAction` 推斷、不新增 store 狀態欄位；頁籤與面板顯示狀態點及可讀文字／`aria-label`，不得只靠顏色。驗證：renderer／單元測試覆蓋六種狀態、重連優先於 RUNNING／PAUSED、失敗優先、`pendingStart`／`CREATED`／`READY` 為連線中、其餘為停止。
- [x] 3.6 在即時串流頁籤與 `EegStreamPanel` 加入持續的「模擬資料」標示（內建 fixture 重播、非裝置擷取），在開始前、播放中、暫停、重連、停止與失敗狀態皆不消失；更新既有 `tests/renderer/eeg-stream.test.tsx` 以配合即時串流頁籤操作並新增標示與狀態測試。驗證：`npx vitest run tests/renderer/eeg-stream.test.tsx` 與相關測試通過，既有串流控制／監控行為不退化。

## 4. 統一開檔路由與入口整合

- [x] 4.1 實作 EEG 工作台層級 `openEegForViewing` action（建議放於 `eeg-workbench-store.ts`）：支援對話框、路徑清單與已載入檔案三種請求；呼叫既有低階載入 API／`mia.eeg.pickFile()`，僅在成功後設定 `tab = 'file-viewer'`、重設檔案檢視內層為波形檢視，必要時 `setActiveModule('eeg')`；對話框取消或全部失敗維持原頁籤／內層且不導向；多檔至少一個成功即切頁。低階 `loadPath`／`loadPaths`／`registerFile`／`selectFile` 維持不碰頁籤。驗證：renderer 測試覆蓋成功、失敗、取消、部分成功、已載入檔案、內層分析回到波形與呼叫次數。
- [x] 4.2 將使用者開檔入口改接統一 action：`App.tsx` 選單動作、`HomeModule.tsx` 捷徑與最近項目、`GlobalSearch.tsx`、`EegAside.tsx`、`EegModule.tsx` 空狀態按鈕／拖放／T0 範例、`LibraryPickerDialog.tsx` EEG 分支（含已載入檔案分支）；各入口不得自行複製切頁邏輯，並處理 `eeg-store.openViaDialog` 的相容／移除策略。驗證：renderer 測試各入口載入成功後都切至檔案檢視並顯示波形，取消／失敗不切頁。
- [x] 4.3 確認資料庫預覽與分析結果載入不觸發工作台路由：`LibraryFilePreview.tsx` 的 EEG 預覽以低階 `loadPath` 載入且不改變頁籤、不切離資料庫；`eeg-analysis-store.ts` 的 `registerFile`／`loadPath` 不改變頁籤；測試 `tests/renderer/library.test.tsx` 與新增 renderer 測試。驗證：`npx vitest run tests/renderer/library.test.tsx` 與新增測試通過，且以 grep／測試確認無低階呼叫誤觸發 action。
- [x] 4.4 驗證分析 foundation 相容性：分析入口仍只在檔案檢視內，根層無第三個分析頁籤或重複按鈕；成功開檔時可重設內層分析檢視回波形且不修改 `EegAnalysisWorkbench` 行為；更新或新增必要測試。驗證：`npx vitest run tests/renderer/eeg-analysis.test.tsx tests/renderer/eeg.test.tsx` 通過，分析 foundation 測試無退化。

## 5. 整合回歸與 E2E

- [x] 5.1 更新 `tests/e2e/run-e2e.mjs`：維持以 `nav button[aria-label="EEG"]` 進入 EEG 模組；既有串流章節先切至即時串流頁籤再操作，新增頁籤切換保活、狀態點／模擬資料標示、各入口成功開檔切回檔案檢視、部分失敗／取消維持原頁與資料庫預覽不切頁的 E2E 驗證。驗證：`npm run build && npm run test:e2e` 通過。
- [x] 5.2 執行整合回歸：`npm run typecheck`、`npx vitest run tests/renderer/eeg.test.tsx tests/renderer/eeg-stream.test.tsx tests/renderer/shell.test.tsx tests/renderer/library.test.tsx tests/renderer/eeg-analysis.test.tsx`、必要的全量 `npx vitest run`，以及 `openspec validate add-eeg-workbench-navigation --strict`；比對 1.3 基準確認無新失敗。驗證：上述命令全部通過或僅有與基準相同的既有失敗，且無後端／IPC／串流協定非預期差異。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 proposal、design、兩個 delta specs 與 tasks，實際操作 EEG 工作台：確認導覽維持「EEG」與新工具提示、預設檔案檢視、檔案檢視／即時串流切換不中斷且不重置串流、播放中序列持續遞增、隱藏頁籤的焦點／ARIA／鍵盤／canvas 重繪正常、狀態點六種狀態與模擬資料標示正確、各開檔入口成功／取消／全部失敗／部分成功與分析內層切回波形行為正確、資料庫預覽與既有離線功能無退化；確認後才自行勾選本項並核准後續實作。
