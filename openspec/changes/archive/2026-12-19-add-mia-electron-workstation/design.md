# Design

## Context

- 專案目前只有 `.venv`（Python 3.12、MNE 1.13.2、numpy、scipy、scikit-learn、h5py 等，無 pyedflib／edfio／pydicom），沒有任何應用程式程式碼，亦非既有程式碼庫。需求與行為契約見 `proposal.md` 與 `specs/`。
- 執行環境已安裝 Node.js 26.15.1（LTS）與 npm 11.21.3 於 `~/.local/share/node/v26.15.1`，OpenSpec CLI 2.4.1。npm registry 可用版本：`electron@45.8.2`、`electron-vite@6.0.0`、`vite@8.4.4`、`react@19.3.1`、`typescript@7.1.2`、`vitest@5.1.2`、`electron-builder@26.18.0`、`dicom-parser@1.8.21`、`dcmjs-imaging@0.2.6`、`dcmjs-dimse@0.4.0`（相依 `dcmjs@^0.50.1`，與最新 `dcmjs@1.1.1` 不同）、`zustand@5.1.0`、`lucide-react@1.94.0`。
- 開發環境目前沒有 X display 或 Xvfb；Electron E2E 需要虛擬顯示器或僅以 Playwright Chromium 驗證渲染端。

## Goals / Non-Goals

**Goals:**

- 單一 Electron 應用程式涵蓋 7 個 capability，主程序負責所有特權操作，渲染端僅透過具型別 preload 橋接互動。
- 以純 JS/Node 套件處理 DICOM 與 PACS（含 DIMSE），以既有 Python + MNE 子程序處理 EEG，避免原生編譯相依，維持 Windows/macOS/Linux 可移植性。
- 核心邏輯（設定儲存、DICOM 解析/渲染、DICOMweb 請求與 multipart 解析、DIMSE 查詢/擷取、EEG sidecar 協定）可獨立於 UI 進行自動化測試。

**Non-Goals:**

- 不做 DIMSE TLS、C-MOVE（目的地 AE 設定）、STOW-RS 上傳、DICOM 波形（ECG/EEG SOP Class）渲染。
- 不內嵌 Python 直譯器或打包 PyInstaller；打包版 EEG 功能依賴使用者提供含 MNE 的 Python（可於設定頁指定）。
- 不做臨床診斷級認證、使用者帳號或雲端同步；`dcmjs-dimse` 官方標示不建議臨床生產使用，本應用僅供工作站檢視與開發用途。
- 不導入前端框架之外的 UI 套件（如 Tailwind、MUI）；樣式以原生 CSS 變數與模組類別維護。

## Decisions

### 1. 技術棧與建置：Electron + electron-vite + React + TypeScript + Zustand

- `electron-vite` 6 產出 `out/main`、`out/preload`、`out/renderer` 三個建置目標，與 Vite 8 及 Electron 45 相容；`npm run dev` 提供 HMR，`npm run build` 產生可打包輸出。
- 渲染端以 React 19 + TypeScript 嚴格模式開發，狀態使用 Zustand 5（多個小 store：app/layout/dicom/pacs/eeg），避免 prop drilling；圖示使用 `lucide-react`。
- 樣式使用原生 CSS（`src/renderer/src/styles/`），以 CSS 變數定義深色臨床工作站主題（背景、面板、邊框、強調色、字型）。
- 套件管理：`package.json` 不使用 `"type": "module"` 以簡化 Electron preload/main 的 CJS 外部化；TypeScript 以 `tsc --noEmit` 做型別檢查（main、preload、renderer 各自 tsconfig）。
- 替代方案：Next.js/Tauri 不採用（Tauri 需要 Rust 工具鏈且無既有環境；Next.js 不適合桌面檔案/子程序需求）。

### 2. 程序架構與安全邊界

- 單一主視窗（`BrowserWindow`）：`webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false, webSecurity: true }`。`sandbox: false` 係因 preload 以 CJS bundle 形式輸出；安全由 contextIsolation、最小化 preload API、主程序參數驗證與 CSP 保障。
- 渲染端 HTML 加入 CSP meta：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'`（DevTools/HMR 於 dev 模式由 Vite 另行處理）。
- `will-navigate` 與 `setWindowOpenHandler` 阻擋非本地 URL（只允許 dev server origin 與 `file://` app 路徑），外部 http(s) 連結交給 `shell.openExternal`（僅限明確允許的使用者動作，或直接拒絕導航）。
- Preload 以 `contextBridge.exposeInMainWorld('mia', api)` 暴露單一凍結物件；每個方法對應固定 IPC channel，主程序 handler 以共享的驗證函式檢查參數型別與範圍（`src/shared/validation.ts`），格式錯誤回傳 `{ ok:false, error }` 而非丟出未捕捉例外。
- 型別定義集中於 `src/shared/types.ts`（DICOM、PACS、EEG、設定、事件），main/preload/renderer 三方共用。

### 3. 單一設定儲存（userData JSON）與狀態持久化

- `SettingsStore`（`src/main/store/settings-store.ts`）管理 `app.getPath('userData')/mia-settings.json`，內容：
  ```jsonc
  {
    "version": 1,
    "pythonPath": null,
    "pacsTimeoutMs": 10000,
    "eegDefaultWindowSec": 10,
    "layout": { "asideWidth": 280, "sidePaneWidth": 340, "sidePaneCollapsed": false },
    "windowBounds": { "x": 0, "y": 0, "width": 1440, "height": 900, "maximized": false },
    "recentItems": [],
    "pacs": { "profiles": [], "activeProfileId": null },
    "ui": { "lastModule": "home" }
  }
  ```
- 寫入：序列化 → 寫 `mia-settings.json.tmp` → `fs.renameSync` 原子替換。讀取：JSON 解析或 schema 驗證失敗時，將原檔改名為 `mia-settings.json.bak`，以預設值啟動並記錄警示（`settings.warning` 供設定頁顯示）。
- 型別驗證以手寫 validator 實作（不引入 zod）：`pythonPath: string|null`、`pacsTimeoutMs` 整數 1000–120000、`eegDefaultWindowSec` 1–60、寬度夾限至規格範圍；partial update API（`settings:update`）只接受白名單鍵。
- 版面狀態（aside/sidePane 寬度、收合）透過同一個 store 的 `layout` 區塊存取；渲染端在拖曳結束（debounce 150ms）及收合切換時呼叫 IPC，啟動時一次載入。
- 最近項目（最多 10 筆）：`{ id, kind: 'dicom'|'eeg'|'pacs', label, path?, profileId?, studyUid?, openedAt }`，重複以 `kind + path`（或 PACS 參照）去重並移到最前；首頁載入時以 `fs.existsSync` 標記 `available`。

### 4. 視窗、選單與 DevTools

- `src/main/window.ts`：建立主視窗、還原/夾限 bounds（使用 `screen.getAllDisplays()` 判斷可見工作區）、debounce 儲存 bounds；`app.requestSingleInstanceLock()` 處理第二實例聚焦。
- `src/main/menu.ts`：繁體中文選單（檔案／檢視／視窗／說明，macOS 加應用程式選單）。選單動作以 `win.webContents.send('menu:action', { type, payload })` 通知渲染端（開啟 DICOM/EEG 對話框由渲染端呼叫 bridge 或由主程序直接開對話框後回傳結果；採主程序開對話框、完成後送 `menu:action` 附帶路徑）。「切換右側面板」送 `toggle-side-pane`。
- `src/main/devtools.ts`：`DevToolsController` 封裝 `toggle()`（`openDevTools({ mode: 'right' })` / `closeDevTools()`）、`inspect(x, y)`（`inspectElement`）、`getState()`，監聽 `devtools-opened`/`devtools-closed` 並廣播 `devtools:state-changed`。沒有按鈕時也可用 `webContents.isDevToolsOpened()` 初始化狀態。
- 內容選單：`webContents.on('context-menu', (_, params) => ...)` 建構原生 Menu，項目「Inspect Element」呼叫 `inspectElement(params.x, params.y)`、「Reload」呼叫 `webContents.reload()`；在輸入框另加編輯操作（複製/貼上）提升可用性。
- 快速鍵：放在應用程式選單 accelerator（`F12`、`CommandOrControl+Shift+I`、macOS `Command+Option+I`、`CommandOrControl+R`）；`before-input-event` 攔截 `F12` 與 `CommandOrControl+Shift+I` 以確保 DevTools 聚焦時仍可切換（避免重複觸發，以 flag 去重）。
- 開發模式自動開啟：`!app.isPackaged && process.env.MIA_OPEN_DEVTOOLS !== '0'` → `did-finish-load` 後開啟。測試可透過環境變數控制。
- 替代方案：使用 `@electron-toolkit/utils` 等輔助套件非必要，直接使用 Electron API 以減少相依。

### 5. 四區版面與渲染端元件結構

- `App` 結構：
  ```tsx
  <div className="app-shell">
    <TitleBar />            {/* 標題、模組名稱、Inspect 按鈕、side pane 切換按鈕 */}
    <div className="workbench">
      <NavRail />           {/* <nav aria-label="模組導覽"> 56px 寬 */}
      <ModuleAside />       {/* <aside aria-label="..."> 寬度 = layout.asideWidth */}
      <Resizer target="aside" />
      <MainWorkspace />     {/* <main> 五個模組以 hidden 切換，保留狀態 */}
      <Resizer target="sidePane" />
      <SidePane />          {/* <aside aria-label="資訊面板">，收合時為 0 寬（以 CSS class 控制） */}
    </div>
    <StatusBar />
    <Toasts />
  </div>
  ```
- `workbench` 使用 flex 版面：`nav` 固定 56px、`aside` 與 `sidePane` 依狀態寬度（`flex: 0 0 auto`）、`main` `flex: 1 1 auto; min-width: 400px; overflow: hidden`。當 `1024px` 視窗且 aside 280 + sidePane 340 + nav 56 + separators 12 = 688，main 仍有 336px < 400px；因此實作在 `Resizer` 夾限與初始寬度採 `asideWidth=240, sidePaneWidth=280`（總和 56+240+280+12=588，main 436px），CSS 以 `min-width: 0` 搭配各面板 `min-width` 並在窄視窗自動縮減 side pane 至 240px。測試以 1024px 寬驗證 main ≥ 400px。（實際初始值：aside 260、sidePane 300，main 在 1024 寬為 400px；可調整但須通過測試。）
- 收合：side pane 收合時寬度設為 0、顯示 `display:none`（或 `width:0; overflow:hidden`），切換按鈕留在 TitleBar（`aria-expanded`），並提供小型邊緣展開按鈕（在 main 右側）也可操作；鍵盤快速鍵 `Ctrl/Cmd+B` 在渲染端 `keydown` 監聽（避開輸入框與 DevTools）。
- Resizer：`role="separator"`、`aria-orientation="vertical"`、`aria-valuenow/min/max`、`tabIndex=0`；Pointer events（`setPointerCapture`）拖曳、鍵盤方向鍵 ±16px、`Home/End` 到極值；更新走 layout store → 寫回設定。
- 空狀態與載入狀態以共用元件（`EmptyState`、`Spinner`、`ErrorBanner`、`Toast`）呈現。

### 6. 本機 DICOM：`dicom-parser` + `dcmjs-imaging`

- 檔案選擇：主程序 `dialog.showOpenDialog`（多檔或資料夾）；資料夾以遞迴走訪（`fs.readdir` withFileTypes，限制深度/檔案數避免失控，預設最多 5000 檔）收集檔案。渲染端拖放透過 preload 取得 `webUtils.getPathForFile(file)`（Electron 32+ 取代 `file.path`）後傳路徑給 main。
- 解析（`src/main/dicom/`）：
  - `dicom-parser` 的 `parseDicom(byteArray)` 取得 dataSet；metadata 正規化為 `DicomMetadata`（病人/檢查/序列欄位 + 窗值陣列 + 影像像素屬性）與 `DicomTag[]`（攤平 sequences，含 `tag`、`vr`、`name`、`value`、`level`）。
  - 渲染：`dcmjs-imaging` 的 `DicomImage(arrayBuffer).render({ frame, windowLevel, renderOverlays: true, calculateHistograms: false })` 取得 `{ width, height, pixels(RGBA), windowLevel }`。啟動時嘗試 `NativePixelDecoder.initializeAsync()` 註冊 WASM 解碼器（壓縮語法用）；失敗或未註冊時僅支援未壓縮語法，其他語法回傳 `UNSUPPORTED_TRANSFER_SYNTAX` 錯誤。若 `dcmjs-imaging` 載入失敗，退回以 `dicom-parser` 手動解未壓縮像素的最小渲染器（僅作為風險緩解，測試涵蓋主要路徑）。
  - 快取：`DicomStore` 以 instanceId 保留原始 `Buffer`（供重複以不同窗值渲染）與已解析 summary；PACS 擷取的檔案寫入 `userData/pacs-cache/` 後同樣載入此 store。離線／匯入 instance 的快取以記憶體為主（工作階段內有效），不寫入磁碟（PACS 除外）。
  - IPC：`dicom:importPaths`（回傳 `{ imported, errors, studies }`）、`dicom:render`（`{ instanceId, frame, windowCenter?, windowWidth? }` → `{ width, height, pixels: Uint8Array, windowCenter, windowWidth, isColor, frames, error? }`）。像素資料以 `Uint8Array` 傳輸，渲染端 `new ImageData(new Uint8ClampedArray(pixels), w, h)` 畫到離屏 canvas 再依容器尺寸等比繪製，套用 `devicePixelRatio`。
- 渲染端 `DicomViewer`（DICOM 與 PACS 模組共用）：props 為 instanceId 或來源；canvas + HUD overlay、W/L 控制（數值輸入 + 滑桿）、窗值預設下拉、重設、幀導覽（按鈕/滑桿/方向鍵）、拖曳影像調整 W/L（水平窗寬、垂直窗位）。快速連續變更以 requestAnimationFrame/debounce 呼叫 render 並以遞增 request id 丟棄過期回應。
- 分组：渲染端 `useDicomStore` 將扁平 instance summaries 依 studyUid → seriesUid 分組、instanceNumber 排序；aside 以 `<details>`/自製樹狀元件顯示。

### 7. PACS：DICOMweb（fetch）與 DIMSE（dcmjs-dimse）

- 共用：`PacsProfile` 型別：
  ```ts
  type PacsProfile = {
    id: string; name: string;
    protocol: 'dicomweb' | 'dimse';
    // dicomweb
    baseUrl?: string; authType?: 'none' | 'basic' | 'bearer'; username?: string;
    hasSecret?: boolean; // 不回傳秘密內容
    verifyTls?: boolean;
    // dimse
    host?: string; port?: number; calledAeTitle?: string; callingAeTitle?: string;
  }
  ```
  秘密（Basic 密碼、Bearer token）以 Electron `safeStorage.encryptString` 加密後以 base64 存入 profile 的 `secretCipher` 欄位（`safeStorage.isEncryptionAvailable()` 為 false 時退回 base64 編碼並在 profile 標記 `secretWeakStorage: true`），IPC 回傳 DTO 永不帶秘密，編輯時留空代表保留原秘密。
- 逾時：所有 PACS 操作使用 `pacsTimeoutMs` 搭配 `AbortSignal.timeout` / DIMSE 連線選項；錯誤正規化為 `{ code: 'AUTH'|'TIMEOUT'|'NETWORK'|'HTTP'|'TLS'|'ASSOCIATION_REJECTED'|'DIMSE_STATUS'|'PARSE'|'UNKNOWN', message, status? }`。
- DICOMweb（`src/main/pacs/dicomweb.ts`，pure functions 便於測試）：
  - QIDO 查詢參數：`PatientName`（模糊比對加 `*` 若無萬用字元）、`PatientID`、`StudyDate=from-to`、`ModalitiesInStudy`、`AccessionNumber`、`StudyDescription`、`limit`/`includefield`；Studies 解析 DICOM JSON（`0020000D`、`00100010`、`00100020`、`00080020`、`00081030`、`00080061`、`00201206`、`00201208`）；Series（`0020000E`、`00080060`、`0008103E`、`00200011`、`00201209`）；Instances（`00080018`、`00200013`、`00080016`、`00280010`、`00280011`、`00280100`）。`PersonName` 以 `Alphabetic` 取值，多值以 `\` 連接或取第一個。
  - WADO-RS：`Accept: multipart/related; type="application/dicom"; transfer-syntax=*` 與 `application/dicom`；`parseMultipartRelated(contentType, buffer)` 依 boundary 切割、解析 part header（`Content-Type` 含 `application/dicom`）取出 DICOM bytes（多 part 取第一個，或全數回傳供少數情況使用）；若 content-type 為 `application/dicom` 直接回傳整段 buffer。WADO 若伺服器回傳 `multipart/related; type="application/octet-stream"` 或其他型式亦比照 part 切割。
  - 認證：Basic 以 `Authorization: Basic base64(user:pass)`、Bearer 以 `Authorization: Bearer <token>`；TLS `verifyTls=false` 時透過 `https`/undici Agent？Node fetch 無直接 per-request TLS 跳過選項，改用 `node:https`/`node:http` 自訂 request helper（`requestBuffer`）處理 buffer 回應與 TLS `rejectUnauthorized`；JSON 則用相同 helper 解析。為避免相依 undici dispatcher  API，統一用 `node:http(s).request` 封裝。
  - 查詢結果統一為 `PacsStudy`、`PacsSeries`、`PacsInstance` 型別（與 DICOM 檢視器欄位對齊，另附 `source: { profileId, kind: 'dicomweb'|'dimse' }` 與 instance 的遠端參照）。
- DIMSE（`src/main/pacs/dimse.ts`，使用 `dcmjs-dimse` 0.4.0，透過 externalized require）：
  - Profile 驗證成功後建立 `Client`；C-ECHO：`CEchoRequest`，監聽 `response` 狀態（`Status.Success` 等）與 `networkError`，以 Promise + timer 包裝並在結束時清理 client。回應時間以 `performance.now()` 量測。
  - C-FIND：`CFindRequest.createStudyFindRequest({ PatientName, PatientID, StudyDate, ModalitiesInStudy, AccessionNumber, StudyInstanceUID: '' ... })`；以 `response.getStatus()` 判斷 Pending 並以 `response.getDataset().getElements()` 轉為 DICOM JSON/平面欄位（tag key 如 `x00100010` 或 natural keys 視套件版本，實作時以 `getElements()` 實際輸出測試確認）；最終狀態 Success 結束、失敗狀態拒絕。Series/Instance 展開以 `createSeriesFindRequest(studyUid, {...})` 與 `createInstanceFindRequest(seriesUid, {...})`（或 Study Root 搭配 StudyInstanceUID/SeriesInstanceUID 查詢鍵）實作，並以本地模擬 SCP 整合測試。
  - C-GET：在 `127.0.0.1` 的臨時 port（以 `net.createServer().listen(0)` 取得可使用 port 後關閉）啟動 `Server(LocalStoreScp)`；`LocalStoreScp extends Scp` 在 `associationRequested` 接受 Storage SOP Class 與 Implicit/Explicit VR Little Endian（及 dcmjs-dimse 支援的傳輸語法），`cStoreRequest` 將 `request.getDataset()` 以 dcmjs `DicomMessage.write`/`getDenaturalizedDataset` 寫成 Part-10 位元組存檔至 `userData/pacs-cache/<transferId>/<sopUid>.dcm`，回 `CStoreResponse` Success；`CGetRequest.createStudyGetRequest`/`createSeriesGetRequest` 綁定 `response` 更新進度（`getCompleted()`, `getRemaining()`, `getFailed()`，Pending 事件送往渲染端 `pacs:transfer-progress`），`client.on('cStoreRequest', ...)` 依函式庫範例處理 SCU 端收到的 store 請求，或視函式庫實作由 SCP 接收（實作時以套件型別與範例確認）。完成或逾時後一律關閉 server 與 client。擷取到的檔案清單回傳渲染端，再以 `dicom:loadPath`/內部 API 進入 DicomStore 與共享檢視器。
- 渲染端 PACS 模組：aside = 伺服器下拉 + 新增/編輯按鈕 + 查詢表單；main = 結果清單（Study 可展開 Series/Instance，含「檢視」/「C-GET 下載」按鈕）與影像檢視（`view: 'results' | 'viewer'`）；side pane = 伺服器狀態（未測試/測試中/成功/失敗 + 時間）與所選項目摘要/中繼資料。設定檔表單以 modal 或 aside 內表單呈現。

### 8. EEG sidecar：Python + MNE，stdio JSON Lines

- 協定：主程序 `spawn(python, ['-u', scriptPath])`，`stdio: ['pipe','pipe','pipe']`；每行一個 JSON。請求 `{ "id": n, "method": "...", "params": {...} }`；回應 `{ "id": n, "ok": true, "result": ... }` 或 `{ "id": n, "ok": false, "error": { "code": "...", "message": "..." } }`。Python 將 protocol 寫到 `sys.stdout`（`ensure_ascii=False`、單行），日誌/警告寫到 `sys.stderr`；`mne.set_log_level('ERROR')`。
- 方法：
  - `ping` → `{ pythonVersion, mneVersion, numpyVersion }`。
  - `load { path }` → `{ fileId, format, name, sfreq, nChannels, durationSec, startTime, highpass, lowpass, channels: [{ name, type, unit }], annotations: [{ onset, duration, description }], nAnnotations }`。使用 `mne.io.read_raw(path, preload=False, verbose='ERROR')`（副檔名分派），失敗回傳 `UNSUPPORTED_FORMAT`/`READ_ERROR`。快取 `Raw` 物件於 dict，依 fileId（uuid4），最多保留 4 個（LRU 淘汰呼叫 `raw.close()`）。注意：`read_raw` 對某些格式（如 BrainVision）需要同目錄的伴隨檔，傳入原始路徑即可。
  - `signal { fileId, channels: [names or indices], t0, t1, widthPx }` → 對每通道以 `raw.get_data(picks=[ch], start=, stop=)`（lazy 讀取）取樣後，將 `[t0,t1)` 區間分成 `widthPx` 欄，每欄輸出 `[min, max]`（µV 轉換依 channel unit；MNE 的 `get_data` 回傳單位為 V，乘 1e6 轉 µV），四捨五入至小數 3 位；回傳 `{ sfreq, t0, t1, columns: [{ ch, minMax: number[] }] }`。資料不足時該欄重複最後樣本；t1 超過長度時夾限。
  - `psd { fileId, channel }` → 以 `scipy.signal.welch(x, fs=sfreq, nperseg=min(1024, n))` 對該通道全長（lazy 讀取單通道）計算，轉 dB（`10*log10(psd + eps)`），回傳 `{ freqs, psdDb, peakFrequency }`（頻率全部至 Nyquist；渲染端決定 x 軸範圍至 Nyquist 或至少 45Hz）。
  - `unload { fileId }`、`shutdown`。
- Node 端 `EegEngine`（`src/main/eeg/engine.ts`）：
  - 解譯器解析順序：設定 `pythonPath` → `process.env.MIA_PYTHON` → `path.join(appRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')` → `python3`、`python`（以 `which`/`where` 或嘗試 spawn 驗證）。候選須存在且可執行。`appRoot`：dev 為 `app.getAppPath()`；packaged 為 `process.resourcesPath`（`extraResources` 含 `backend/eeg_service.py`）。
  - 狀態機：`not-started` → `starting` → `ready`；`restarting`（退避 500ms/1500ms/4000ms，60 秒內最多 3 次）→ `ready` 或 `unavailable`。狀態廣播 `eeg:status-changed`。啟動失敗（找不到解譯器、spawn error、程序提前退出、`ping` 失敗）→ `unavailable` + 可讀原因；`ping` 需在 20 秒內完成。
  - `request(method, params)` 佇列化：未啟動時自動確保啟動；`load/signal/psd` 等使用 30 秒逾時（可由設定調整? 保持固定）。程序退出時拒絕所有 pending 請求。
  - 結束清理：`app.on('before-quit')` 呼叫 `engine.shutdown()`：送 `shutdown`、等待 1 秒、必要時 `child.kill('SIGTERM')`，2 秒後 `SIGKILL`（Windows 用 `taskkill /pid /T /F` fallback）。`uncaughtException`/`unhandledRejection` 於 Python 端輸出 JSON 錯誤並持續服務（個別請求 try/except）。
- 替代方案：FastAPI/uvicorn HTTP 服務（venv 已含）可提供標準 API，但需要埠管理、token 驗證與 CORS 設定；stdio JSON Lines 無網路暴露面、啟動更輕，故採用。
- 替代方案：純 JS EDF 解析器，僅覆蓋 EDF/BDF 且事件/其他格式支援有限，不採用。

### 9. 渲染端 EEG 檢視器

- `useEegStore`：`files: EegFile[]`（id、metadata、visibleChannelNames、selectedChannel、timeStart、windowSec、amplitudeScaleUv、activeFileId）、`viewData`（signal 回應）、`psd`、`engineStatus`。開啟檔案流程：`window.mia.eeg.load(path)` → 取得 metadata → 加入清單、設為 active、載入 signal 與所選通道 PSD。
- `EegViewer` canvas 繪製流程：
  1. 取得 canvas CSS 尺寸與 `devicePixelRatio`，設定 backing store `canvas.width = cssW * dpr`，`ctx.setTransform(dpr,0,0,dpr,0,0)`。
  2. 左側固定 120px 通道標籤區，波形區寬度 `waveW = cssW - 120`；每通道列高 `rowH = plotH / visibleChannels.length`。
  3. 請求 `signal({channels, t0, t1, widthPx: ceil(waveW)})`；回應後以每通道 min/max 畫垂直線段（x = 欄位中心），中線為 0，`yScale = rowH * 0.4 / amplitudeScaleUv`。以裝置像素將振幅映射為 `µV → px`（`amplitudeScaleUv` 代表每列半高對應的 µV 數，例如 20 µV 刻度使 ±20 µV 占列高 80%）。
  4. 事件線：對 `annotations` 中 `onset ∈ [t0,t1)` 畫垂直線與標籤（標籤避開重疊可截斷）。
  5. 無可見通道時顯示提示文字。
- 控制列：時間視窗（1/2/5/10/20/30/60 秒按鈕或下拉）、上一段/下一段/開頭/結尾、目前範圍標籤 `t0 – t1 / 總長`、振幅刻度（10/20/50/100/200 µV 或數字輸入）、全部顯示/全部隱藏。鍵盤事件綁在 focusable 的 viewer 容器（`tabIndex=0`、`aria-label`）。滾輪搭配 Ctrl? 不必，基本控制已足；時間軸可用水平拖曳? 以按鈕與鍵盤為主，另加底部 time scrubber（range input 或自製 bar）拖曳平移。
- side pane：tabs 或分區（所選通道資訊、PSD 圖表以 `<canvas>` 或 SVG 折線圖、事件清單、錄製資訊、引擎狀態）。點擊事件列呼叫 store 將 `timeStart` 移至 `max(0, min(onset - windowSec/2, duration - windowSec))`。
- 切換模組時 EEG canvas 保持掛載（`hidden`），`ResizeObserver` 監看容器尺寸變化時重繪。

### 10. 測試與驗證策略

- 單元測試（Vitest，node 環境）：`tests/unit/` — settings store（暫存目錄）、validator、DICOM metadata/分組、multipart parser、DICOMweb URL builder 與 JSON 映射、interpreter 解析、layout 計算等。
- 整合測試：
  - `tests/integration/dicom.test.ts`：以 `scripts/generate_fixtures.py`（或 Node 腳本）產生測試 DICOM 檔（CT 灰階 64×64 16-bit 含窗值、多幀 3 幀、RGB、缺病人欄位、無 PixelData、損毀檔），驗證匯入/中繼資料/渲染 RGBA 輸出。
  - `tests/integration/eeg.test.ts`：產生 EDF/BDF（以 Python 腳本寫最小 EDF/BDF 檔，含 annotations），實際 spawn `.venv` Python sidecar 驗證 `ping/load/signal/psd/unload/shutdown`，以及 sidecar 被 kill 後重啟狀態。
  - `tests/integration/pacs.test.ts`：以 `dcmjs-dimse` 在本地啟動模擬 PACS SCP（接受 C-ECHO、回應 C-FIND、處理 C-GET 並送 C-STORE 至本機 SCP）測試 DIMSE 流程；以 Node `http.createServer` 模擬 DICOMweb（QIDO-RS JSON、WADO-RS multipart、401/500/逾時）測試 DICOMweb 流程。若 dcmjs-dimse 模擬 SCP 的 C-GET 行為受限，至少完整測試 C-ECHO/C-FIND 並以單元測試涵蓋 C-GET 封包處理與逾時清理。
- 渲染端元件測試（Vitest + jsdom + `@testing-library/react`，mock `window.mia`）：`tests/renderer/` — 四區 landmark 與順序、模組切換、aside/sidePane 拖曳與鍵盤、收合/展開與 `aria-expanded`、Inspect 按鈕狀態同步與 IPC 呼叫、DICOM 空狀態/中繼資料/控制項、EEG 通道切換與事件跳轉、設定驗證與草稿。
- E2E（Playwright）：優先嘗試以 `xvfb` 或 Electron headless 啟動打包前的 app；若環境無法提供顯示器，改以 Playwright Chromium 針對 renderer（注入 mock bridge）執行版面截圖與互動測試，真實 Electron 啟動則於 `npm run test:e2e` 文件化供有顯示器環境執行。
- 品質閘門：`npm run typecheck`、`npm run test`、`npm run build`、`openspec validate --strict`。

### 11. 套件與跨平台打包

- `electron-builder.yml`：`appId: com.mia.workstation`、`productName: MIA Workstation`、`files: ["out/**/*", "package.json"]`、`extraResources: [{ from: "backend", to: "backend", filter: ["eeg_service.py"] }]`、`asarUnpack` 含 `node_modules/dcmjs-codecs/**`（若 WASM 解碼器需要從 asar 外載入）、目標：Windows NSIS、macOS DMG/ZIP（category `public.app-category.medical`）、Linux AppImage/DEB（category `Science`）。腳本：`build`（compile）、`package`（`electron-builder --dir` 本平台）、`dist:win`/`dist:mac`/`dist:linux`（交叉打包需對應平台工具鏈，README 註明）。
- 版本需求：`engines.node >= 22`；README 記錄 Node 安裝與 `npm install`、`.venv` 建立方式（uv 或 python venv + requirements）。

## Risks / Trade-offs

- [dcmjs-dimse 為 WIP 且 API 細節（dataset 欄位鍵、C-GET 接收流程）可能與預期不同] → 先撰寫針對本地模擬 SCP 的整合測試確認 API；所有 DIMSE 呼叫集中於 `dimse.ts` 並以 timeout/cleanup 包裹，問題時可降級為 C-ECHO/C-FIND 並在 UI 標示 C-GET 不支援（但仍以完成規格為目標）。
- [dcmjs-imaging / dcmjs-codecs 的 WASM 解碼器在 Electron 打包後路徑解析失敗] → 未註冊 WASM 時仍支援未壓縮語法的 pure JS 路徑；`asarUnpack` 與測試涵蓋；失敗時顯示明確錯誤。
- [MNE 匯入耗時與大型 EEG 記憶體用量] → sidecar 延遲啟動、`preload=False` lazy 讀取、LRU 快取上限 4 檔、單通道 PSD 讀取、signal 僅傳 min/max 包封。
- [Linux 無 keyring 時 safeStorage 僅提供基本混淆] → profile 標記 `secretWeakStorage`，設定頁顯示提示；IPC/日誌遮蔽秘密。
- [Electron 在無顯示器的 CI 環境無法啟動] → 拆分主程序純邏輯測試與渲染端 jsdom 測試；E2E 以 Playwright Chromium 或以 Xvfb 執行，文件中標明。
- [DICOMweb 伺服器差異（multipart 無 transfer-syntax、欄位缺漏、PersonName 空值）] → 解析器容忍缺漏欄位、multipart 解析放寬 header 空白、以單元測試覆蓋多種變體。
- [`sandbox: false` 的 preload] → 僅暴露最小 API、contextIsolation 啟用、主程序端白名單驗證，不暴露任意 IPC channel 或檔案讀取。

## Migration Plan

1. 建立 Node/Electron 專案骨架與 OpenSpec 檔案（已完成規劃）。
2. 依 `tasks.md` 實作主程序、preload、渲染端、Python sidecar 與測試。
3. 以 `npm run typecheck && npm run test && npm run build` 驗證，必要時嘗試 Electron E2E。
4. 完成后歸檔 OpenSpec change，將 spec 合併至 `openspec/specs/`。
5. 回復方式：此為全新程式碼，移除新增檔案即可；`.venv` 目錄不修改。
