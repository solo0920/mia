# Tasks

## 1. 專案骨架與共用模組

- [x] 1.1 建立 `package.json`（electron、electron-vite、vite、react、typescript、vitest、electron-builder 等相依與 dev/build/typecheck/test 腳本）、`electron.vite.config.ts`、`tsconfig.json`/`tsconfig.node.json`/`tsconfig.web.json`、`vitest.config.ts`、`.gitignore`，以及最小 `src/main/index.ts`、`src/preload/index.ts`、`src/renderer/index.html` 與 React 入口；以 `npm install` 與 `npm run typecheck` 驗證可通過
- [x] 1.2 定義 `src/shared/types.ts`（模組、DICOM、PACS、EEG、設定、最近項目、IPC 回傳/事件型別）與 `src/shared/validation.ts`（設定、PACS 設定檔、路徑、數值範圍驗證），並撰寫 `tests/unit/validation.test.ts` 驗證合法與非法輸入
- [x] 1.3 實作 `src/shared/layout.ts`（寬度夾限、初始寬度計算、確保 1024px 視窗下 main ≥ 400px 的純函式）與單元測試確認邊界值

## 2. 主程序外殼、設定儲存與安全邊界

- [x] 2.1 實作 `src/main/store/settings-store.ts`（預設值、JSON 讀寫、暫存檔原子替換、損毀備份 `.bak`、白名單 partial update、預設值復原）；以 `tests/unit/settings-store.test.ts` 驗證首次啟動預設值、持久化、損毀復原與拒絕超範圍值
- [x] 2.2 實作 `src/main/window.ts`（主視窗建立、標題/尺寸/最小尺寸、bounds 還原與可見工作區夾限、關閉前儲存、單一實例鎖）並以單元測試驗證 bounds 夾限純函式與第二實例聚焦邏輯
- [x] 2.3 實作 `src/preload/index.ts` 與 `src/main/ipc.ts`（`window.mia` 凍結 API、固定 channel 白名單、參數驗證、統一 `{ ok, data, error }` 回傳）；以測試驗證非法參數被拒絕且程序不崩潰、渲染端無 `require`/`process` 暴露
- [x] 2.4 實作 CSP、`will-navigate`/`setWindowOpenHandler` 導航封鎖與外部連結處理，並以單元測試驗證外部 URL 被拒、dev server 與 app 路徑被允許
- [x] 2.5 實作最近開啟項目管理（最多 10 筆、去重、排序、可用性檢查、移除/清除）與 IPC，以單元測試驗證去重、上限、失效路徑標記與移除
- [x] 2.6 實作 `src/main/menu.ts`（繁體中文「檔案/檢視/視窗/說明」選單、macOS 應用程式選單、快速鍵 accelerator 與 `menu:action` 事件）並以單元測試驗證各平台選單結構與動作送出

## 3. 工作台版面與前端骨架

- [x] 3.1 建立渲染端外殼：`App.tsx`、`TitleBar`、`NavRail`、`ModuleAside`、`MainWorkspace`、`SidePane`、`StatusBar`、`Toasts` 與深色主題 CSS（含可見焦點樣式），以元件測試驗證四個語意 landmark 的存在與由左至右順序
- [x] 3.2 實作 layout store 與可拖曳/鍵盤操作的 `Resizer`（`role="separator"`、方向鍵 ±16px、`aria-valuenow/min/max`、pointer capture、雙擊重設），透過 bridge 持久化寬度與收合狀態；以元件測試驗證 aside 200–420px 與 side pane 240–480px 夾限、鍵盤調整與重新載入後保留
- [x] 3.3 實作 `nav` 模組切換（aria-current、Enter/Space 操作、各模組保持掛載以保留狀態）與 `main` 自動填滿剩餘空間；以元件測試驗證切換模組、aria-current 更新與收合 side pane 後 main 擴展
- [x] 3.4 實作 side pane 收合/展開（工具列切換按鈕與邊緣展開控制、`aria-expanded`、`Ctrl/Cmd+B` 快速鍵、`hidden` 模組狀態保留）；以元件測試驗證按鈕與快速鍵切換、狀態持久化與 DICOM 狀態跨模組保留
- [x] 3.5 實作首頁工作台（匯入 DICOM/開啟 EEG/PACS/設定捷徑、EEG 引擎狀態警示、最近項目清單與空狀態/重新開啟/移除）並以元件測試驗證捷徑導向、引擎警示與最近項目操作

## 4. Chrome DevTools 檢視

- [x] 4.1 實作 `src/main/devtools.ts`（`openDevTools({ mode:'right' })`、toggle、`inspectElement(x,y)`、`isDevToolsOpened`、`devtools-opened/closed` 事件廣播、開發模式依 `MIA_OPEN_DEVTOOLS` 自動開啟）與 IPC，以單元測試（mock `webContents`）驗證狀態同步、inspect 座標傳遞與自動開啟條件
- [x] 4.2 在渲染端工具列加入 Inspect 按鈕（`aria-pressed` 同步）並接上 bridge；以元件測試驗證點擊切換、DevTools 自身關閉造成的事件同步與按鈕可存取名稱
- [x] 4.3 實作內容區域原生右鍵選單（Inspect Element 以 `params.x/y` 呼叫、Reload，以及輸入框編輯項目）與快速鍵（F12、Ctrl+Shift+I、macOS Cmd+Option+I、Reload）；以單元測試驗證選單項目與點擊動作

## 5. 本機 DICOM 引擎（主程序）

- [x] 5.1 建立 `scripts/generate_dicom_fixtures.py`（或 `.mjs`）產生測試檔案：64×64 16-bit 灰階 CT（含窗值/Rescale）、3 幀多幀影像、RGB 彩色影像、缺病人欄位檔、無 PixelData 檔、損毀檔，輸出至 `tests/fixtures/dicom/` 並以指令驗證檔案產生
- [x] 5.2 實作 `src/main/dicom/parse.ts`（`dicom-parser` 解析、`DicomMetadata` 正規化、完整標籤攤平含 Sequence 階層、缺漏欄位預設值）並以 `tests/unit/dicom-parse.test.ts` 對測試檔驗證所有中繼資料欄位與標籤清單
- [x] 5.3 實作 `src/main/dicom/render.ts`（`dcmjs-imaging` 渲染 RGBA、WASM 解碼器初始化、未壓縮語法 fallback、窗值預設/重設計算、多幀索引、無 PixelData 與不支援語法的錯誤碼）並以 `tests/unit/dicom-render.test.ts` 驗證灰階/彩色/多幀/缺像素/錯誤情境的像素與尺寸
- [x] 5.4 實作 `src/main/dicom/import.ts`（檔案與遞迴資料夾掃描、深度/數量上限、成功與錯誤摘要、快取 Buffer 與 instance metadata）並以 `tests/integration/dicom-import.test.ts` 驗證單檔、巢狀資料夾（忽略非 DICOM）、混合損毀檔與上限行為
- [x] 5.5 接上 DICOM IPC handlers（`dicom:importPaths`、`dicom:render`、`dicom:dialog` 多檔/資料夾）與拖放路徑解析（`webUtils.getPathForFile`），以整合測試（呼叫 handler 函式）驗證回傳結構與錯誤處理

## 6. DICOM 檢視器（渲染端）

- [x] 6.1 實作 `useDicomStore`（Study/Series/Instance 分組排序、選取邏輯、窗值/幀狀態、匯入錯誤摘要）並以單元測試驗證跨 Study 分組、Instance Number 排序與選取 Series 載入首張
- [x] 6.2 實作 DICOM 模組 aside 樹狀清單（可展開 Study/Series、顯示病人/日期/描述/模態/數量、匯入按鈕、空狀態）與 main 拖放匯入，以元件測試驗證樹狀互動、空狀態引導與拖放呼叫匯入
- [x] 6.3 實作共用 `DicomViewer`（canvas 等比置中渲染、HUD 病人/模態/序列/instance/窗值、載入與錯誤狀態、無像素資料說明）並以元件測試（mock canvas 與 bridge）驗證 HUD 內容與錯誤狀態呈現
- [x] 6.4 實作窗寬窗位控制（數值/滑桿、窗值預設切換、重設、拖曳影像調整）、多幀導覽（按鈕/滑桿/方向鍵）與請求序號過期丟棄，以元件測試驗證窗值更新、重設、幀切換、首幀邊界與彩色影像停用窗值控制
- [x] 6.5 實作 `MetadataPanel`（side pane 的標籤表格：group-element、VR、名稱、值、序列階層展開）並以元件測試驗證完整與缺漏中繼資料的呈現

## 7. PACS 設定與 DICOMweb

- [x] 7.1 實作 PACS 設定檔儲存（CRUD、驗證、`safeStorage` 秘密加密與 weak-storage 標記、DTO 遮蔽秘密、刪除後切換選擇）並以單元測試驗證新增/驗證失敗/刪除/重啟保留/秘密不外洩
- [x] 7.2 實作 `src/main/pacs/http.ts`（`node:http(s)` 請求封裝、逾時、TLS 驗證選項、Basic/Bearer 認證、錯誤正規化）並以本地 mock HTTP 伺服器測試 200/401/500/逾時/TLS 選項
- [x] 7.3 實作 DICOMweb 純函式（QIDO 查詢 URL 與參數、DICOM JSON 映射為 `PacsStudy`/`PacsSeries`/`PacsInstance`、XSS 安全字串處理）與 `parseMultipartRelated`（多 part、單段 `application/dicom`、無 transfer-syntax 變體），以單元測試驗證各情境
- [x] 7.4 實作 DICOMweb 操作（測試連線 `GET /studies?limit=1`、查詢 Studies/Series/Instances、WADO-RS 擷取回傳 bytes 並寫入 PACS 快取）與 IPC，以本地 mock DICOMweb 整合測試驗證成功、空結果、錯誤與 multipart 擷取
- [x] 7.5 實作 PACS 模組 UI：伺服器設定檔管理表單/列表、查詢表單、結果樹（展開 Series/Instances、重試、無結果）、DICOMweb 影像擷取後於共用檢視器顯示、side pane 伺服器狀態與中繼資料、無設定檔引導；以元件測試驗證表單驗證、查詢載入/錯誤/重試、展開與檢視切換

## 8. PACS DIMSE

- [x] 8.1 實作 `src/main/pacs/dimse.ts` 的 C-ECHO（`Client`、`CEchoRequest`、狀態/networkError/逾時/清理、耗時量測）並以本地 `dcmjs-dimse` 模擬 SCP 整合測試驗證成功、拒絕關聯與連線失敗
- [x] 8.2 實作 DIMSE C-FIND（Studies/Series/Instances 階層查詢、Pending 收集、最終狀態判定、逾時與清理）並以上述模擬 PACS 整合測試驗證查詢、展開、無匹配與失敗情境
- [x] 8.3 實作 DIMSE C-GET（暫用 port、本機 C-STORE SCP 接收並寫入 Part-10 快取、進度事件、部分失敗摘要、逾時中止與 server/client 清理）並以整合測試驗證成功擷取、部分失敗或拒絕、逾時後 port 已釋放
- [x] 8.4 整合 PACS UI 的 DIMSE 流程（DIMSE 表單、C-GET 按鈕與進度顯示、擷取結果開啟檢視、錯誤/逾時呈現）並以元件測試（mock bridge 事件）驗證進度更新與完成後可開啟影像

## 9. EEG 引擎（Python sidecar 與主程序管理）

- [x] 9.1 實作 `backend/eeg_service.py`（stdio JSON Lines 協定、`ping/load/signal/psd/unload/shutdown`、MNE lazy 讀取、LRU 快取、min/max 包封、Welch PSD、錯誤碼與單行 JSON 輸出）與 `backend/requirements.txt`
- [x] 9.2 建立 `scripts/generate_eeg_fixtures.py`（以標準庫輸出含 annotations 的 EDF、BDF 與 BrainVision 檔，並以 MNE 輸出 FIF 檔）至 `tests/fixtures/eeg/`，驗證 MNE 可讀取
- [x] 9.3 實作 `src/main/eeg/interpreter.ts`（設定 → `MIA_PYTHON` → `.venv` → PATH 候選解析與存在性檢查）並以單元測試驗證優先順序、Windows 路徑與全部失敗錯誤
- [x] 9.4 實作 `src/main/eeg/engine.ts`（spawn `-u`、行緩衝協定、pending 請求逾時、狀態機與事件廣播、退避自動重啟上限、關閉清理）並以 `tests/integration/eeg-engine.test.ts` 使用真實 `.venv` sidecar 驗證延遲啟動、就緒、kill 後重啟、缺少 MNE/解譯器錯誤與結束無殘留程序
- [x] 9.5 接上 EEG IPC handlers（`eeg:status`、`eeg:load`、`eeg:signal`、`eeg:psd`、`eeg:unload`、`eeg:restart`、`eeg:test`）並以整合測試驗證 EDF/BDF/BrainVision/FIF 載入、signal 包封（每像素 ≤2 點）、PSD 與損毀檔錯誤

## 10. EEG 檢視器與設定頁面

- [x] 10.1 實作 `useEegStore` 與開啟/拖放/多檔切換流程（失敗保留原檔、通道狀態、時間視窗與振幅刻度、預設時間視窗讀取設定），以元件測試驗證成功載入、切換、失敗保留與拖放
- [x] 10.2 實作 EEG aside（檔案清單、通道清單含類型/單位、可見性切換、全部顯示/全部隱藏、所選通道）與元件測試驗證隱藏通道重新排列、全部隱藏提示與選取通道
- [x] 10.3 實作波形 canvas 繪製純函式與 `EegViewer`（高 DPI backing store、通道列與標籤、min/max 包封、振幅刻度、事件垂直線與標籤、無可見通道訊息），以單元/元件測試驗證列數、不重疊、dpr 縮放、刻度縮放與事件位置
- [x] 10.4 實作時間軸控制（視窗長度 1–60 秒、平移、開頭/結尾、目前範圍標籤、scrubber、鍵盤左右/+/-、邊界夾限）與元件測試驗證縮放/平移/夾限/鍵盤操作
- [x] 10.5 實作 EEG side pane（錄製資訊、引擎狀態、所選通道資訊、PSD 折線圖與峰值頻率、事件清單點擊跳轉、無事件/錯誤狀態）與元件測試驗證顯示、切換通道更新 PSD、事件跳轉與錯誤不影響波形
- [x] 10.6 實作設定頁面（aside 分類、一般表單欄位驗證/儲存/還原/草稿保留/重設預設、EEG 引擎狀態/測試/儲存新路徑重啟、關於資訊清單與複製診斷資訊）及 IPC，以元件與整合測試驗證各情境

## 11. 整合、打包與文件

- [x] 11.1 建立 `electron-builder.yml`（appId、productName、files、extraResources 含 `backend/eeg_service.py`、asarUnpack、win/mac/linux 目標）與 package 腳本，執行 `npm run build` 與 `npx electron-builder --dir` 驗證可產生目錄打包輸出
- [x] 11.2 執行完整品質閘門 `npm run typecheck && npm run test && npm run build` 並修正所有失敗
- [x] 11.3 嘗試 E2E 驗證（Playwright Electron 搭配 Xvfb 或 Playwright Chromium 對渲染端注入 mock bridge）：驗證啟動、四區版面、DevTools 按鈕、匯入 DICOM 顯示影像與開啟 EEG 顯示波形的端對端流程，並記錄實際可用的執行方式
- [x] 11.4 撰寫 `README.md`（繁體中文：功能總覽、系統需求、Node 與 `.venv` 安裝、開發/測試/打包指令、快速鍵、EEG 格式與 Python 設定、PACS 設定與限制、專案結構與 OpenSpec 位置）並確認文件中指令與實際腳本一致
- [x] 11.5 執行 `openspec validate add-mia-electron-workstation --strict` 與 `openspec status --change add-mia-electron-workstation`，確認所有 task 勾選並可進入歸檔

## Workflow follow-up

- 完成實作與驗證後，使用 OpenSpec archive 流程歸檔 `add-mia-electron-workstation`，將 7 個 capability 合併至 `openspec/specs/`。
