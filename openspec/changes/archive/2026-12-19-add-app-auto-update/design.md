# Design

## Context

- 目前架構：Electron 主程序（`src/main`）負責原生選單、IPC 與網路；preload 以凍結白名單橋接 `window.mia`；React 渲染端（`src/renderer`）僅透過 IPC 操作。既有 `menu-template.ts` 的「說明」子選單僅有「關於 MIA」，`MenuContext` 由主程序注入回呼。
- 既有 `electron-builder.yml` 已定義 mac（dmg、zip）、win（nsis）、linux（AppImage、deb）目標，但未設定 publish，也未安裝 `electron-updater`；目前無自動更新能力。
- 需求與行為契約見 `proposal.md` 與 `specs/app-update/spec.md`。使用者選擇：自架靜態更新來源（electron-builder generic provider）、未簽章 macOS 先手動引導、以 `electron-updater` 為自動更新引擎。
- 開發與驗證環境為 Linux（x570）且無 macOS／Windows；實際 NSIS、AppImage、簽章 macOS 的自動替換需於各平台封裝版本實機驗證，但手動模式與整體流程可在 Linux headless Electron 中完整 E2E。

## Goals / Non-Goals

**Goals:**
- 「說明 → 檢查更新…」在已設定更新來源時檢查版本並顯示是否最新；有新版提供「立即更新」，下載顯示進度，完成顯示重新啟動提示。
- 跨平台自動辨識主機（darwin/win32/linux 與 arch），選用正確 update 中繼資料與安裝檔；封裝且可自動安裝的平台走 `electron-updater`，其餘走可測試的手動下載引導模式（含未簽章 macOS）。
- 更新來源可設定（環境變數 `MIA_UPDATE_FEED_URL` 優先，其次 `mia-update.json`，再次封裝內 `app-update.yml`），對話框可檢視／編輯；所有網路與檔案操作在主程序，CSP 不變。
- Release 設定與腳本可產生三平台安裝檔與 `latest*.yml`，文件說明自架靜態伺服器目錄結構與上傳方式。

**Non-Goals:**
- 不實作背景定期自動檢查、Beta／Dev 頻道、差異下載、增量更新、回滾版本管理或更新伺服器本身。
- 不在此變更實作 Apple Developer ID 簽章／公證或 Windows 程式碼簽章（只保留簽章 macOS 走 `electron-updater` 的判斷與流程）。
- 不支援未封裝環境的真正自動替換安裝檔（僅下載與引導）。

## Decisions

### 1. 更新引擎抽象與平台選擇

- 新增 `src/main/update/`：
  - `update-service.ts`：`UpdateService` 狀態機與事件廣播（`onStateChange`）。
  - `engine.ts`：`UpdateEngine` 介面與 `selectUpdateEngine()`。
  - `electron-engine.ts`：`electron-updater` 實作。
  - `manual-engine.ts`：generic feed 手動下載實作（HTTP + YAML）。
  - `config-store.ts`：`mia-update.json` 與來源解析；`semver.ts`：版本比較。
- `UpdateEngine` 介面（全部可注入測試）：
  ```ts
  interface UpdateEngine {
    check(opts: { feedUrl: string | null }): Promise<CheckResult> // up-to-date | available(version, notes, date, files)
    download(info: AvailableInfo): Promise<DownloadedResult>     // path, manualInstall flag/reason
    install(manual: boolean): void                               // quitAndInstall 或 relaunch+exit
    openDownloaded(path: string): void
    onProgress(cb: (p: { percent: number; transferred: number; total: number }) => void): () => void
  }
  ```
- 引擎選擇 `selectUpdateEngine({ platform, arch, isPackaged, env, isMacDeveloperIdSigned })`：
  - `win32 && isPackaged` → electron-updater（NSIS）。
  - `linux && isPackaged && env.APPIMAGE` → electron-updater（AppImageUpdater）。
  - `darwin && isPackaged && isMacDeveloperIdSigned` → electron-updater（Squirrel.Mac）。
  - 其他（未封裝開發模式、Linux 非 AppImage／deb 手動替換、**未簽章 macOS**）→ 手動引擎，`manualReason` 分別為 `not-packaged`、`not-appimage`、`unsigned-macos`。
- macOS 簽章判斷：`isMacDeveloperIdSigned` 僅在 `darwin && isPackaged` 時以 `execFileSync('codesign', ['-dv', '--verbose=2', appBundlePath])`（stderr 含 `Authority=Developer ID Application`、逾時 3 秒）判定；ad-hoc／未簽章一律走手動引擎，避免 Squirrel 的 code signature 錯誤。
- 替代方案：只用 `electron-updater`（未簽章 macOS 與非 AppImage 開發／Linux 環境會直接失敗且無法 E2E）；只寫自訂更新器（Windows NSIS／macOS 簽章替換細節與風險高）。分層可兩者兼得並可完整測試。

### 2. 手動下載引擎（generic 靜態來源）

- 來源目錄格式同 electron-builder generic provider：`latest-mac.yml`、`latest.yml`、`latest-linux.yml` 與安裝檔（zip/dmg、exe、AppImage）。
- `check({ feedUrl })`：
  - 依平台取檔名：darwin → `latest-mac.yml`、win32 → `latest.yml`、linux → `latest-linux.yml`；以 `GET {feedUrl}/{meta}`（HTTP(S)、最多 3 次重導向、15 秒逾時、回應上限 1 MB）取得 YAML，使用 `yaml` 套件解析。
  - 讀取 `version`、`releaseDate`、`releaseNotes`（字串或陣列）、`path`、`files[{url, sha512, size}]`。以 `compareVersions(current, latest)` 比較；語意版本解析支援 `v` 前綴、`major.minor.patch` 與 prerelease（prerelease 低於同版號正式版）；格式無效回報可讀錯誤。
  - 選擇安裝檔：優先 `files` 中 URL 含目前架構別名（`arm64`／`aarch64` 與 `x64`／`x86_64`／`amd64`）的項目，否則用 `path`，再否則 `files[0].url`；解析為絕對 URL（拒絕非 http/https）。回傳 `available` 時附版本、檔名、下載 URL、大小與 sha512。
- `download(info)`：
  - 目標目錄 `<userData>/updates/<version>/`；若同名檔案已存在且（有 sha512 時）驗證通過則直接重用（支援重新檢查时不重複下載）。
  - 以 `node:http(s)` 串流下載（支援重導向）至 `.part` 檔，回報節流後的進度（百分比由 Content-Length 或 metadata size 計算；未知總量時百分比為 0、transferred 仍更新）；完成後驗證 sha512（若 metadata 提供），不符則刪檔並回報錯誤；原子更名為最終檔名。
  - 回傳 `{ version, downloadedPath, manualInstall: true, manualReason }`。
- `install(manual)`：
  - manual 模式：`app.relaunch(); app.exit(0)`（先讓使用者依引導替換檔案再重啟）。
  - `openDownloaded(path)`：`shell.showItemInFolder(path)`。
- 替代方案：自訂 JSON manifest（非 electron-builder 產物）無法與 electron-updater 自動引擎共用同一靜態來源，因此採用 `latest*.yml`。

### 3. electron-updater 引擎

- 延遲載入 `electron-updater`（主程序執行期相依，electron-vite 既有 `externalizeDepsPlugin` 會 externalize，electron-builder 納入 production 相依）。
- 設定 `autoDownload = false`、`autoInstallOnAppQuit = false`、`allowPrerelease = false`；若 `feedUrl` 有值則 `setFeedURL({ provider: 'generic', url: feedUrl })`，否則使用封裝內 `app-update.yml`。
- `check()`：呼叫 `autoUpdater.checkForUpdates()`，以事件 `update-available`／`update-not-available`／`error` 決定結果；`releaseNotes` 陣列串接為純文字、`releaseDate` 保留字串。
- `download()`：呼叫 `autoUpdater.downloadUpdate()`，監聽 `download-progress`（percent、transferred、total）與 `update-downloaded`；回傳 `manualInstall: false`。
- `install()`：`autoUpdater.quitAndInstall(false, true)`。
- 錯誤統一轉為 `UpdateError(code, message)`，不把 Token（無）或堆疊外洩；electron-updater 事件監聽器僅註冊一次並在 service dispose 時移除。
- 測試以注入的假 `autoUpdater`（EventEmitter）驗證事件映射與呼叫參數，不實際下載。

### 4. 更新來源設定與狀態機

- 設定檔 `<userData>/mia-update.json`（原子寫入）：`{ version: 1, feedUrl: string | null }`。
- 來源解析順序：`process.env.MIA_UPDATE_FEED_URL`（非空、去除尾端斜線）→ `mia-update.json` → 封裝的 `resources/app-update.yml`（解析 generic provider `url`，若存在）→ 無。回傳 `UpdateFeedConfig { feedUrl: string | null; source: 'env' | 'settings' | 'bundled' | 'none' }`。
- URL 驗證：空字串可儲存為 null（清除）；否則必須為 `http://` 或 `https://`、長度 ≤ 2048、不含帳密（避免憑證洩漏）、去除尾端斜線；無效回傳 `FieldError`。環境變數存在時 `update:setFeedUrl` 回傳驗證錯誤（唯讀）。
- `UpdateState`（完整狀態，事件 `update:stateChanged` 推送）：
  ```ts
  type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error'
  interface UpdateState {
    status: UpdateStatus
    currentVersion: string
    platform: 'darwin' | 'win32' | 'linux' | string
    arch: string
    latestVersion?: string
    releaseNotes?: string
    releaseDate?: string
    progress?: { percent: number; transferred: number; total: number }
    downloadedPath?: string
    manualInstall?: boolean
    manualReason?: 'unsigned-macos' | 'not-appimage' | 'not-packaged'
    error?: { stage: 'check' | 'download'; message: string }
    feed: UpdateFeedConfig
  }
  ```
- 狀態轉換：
  - `check()`：若 `status` 為 `checking`／`downloading` 或已有 `downloaded` 狀態，直接回傳目前狀態（不重新下載／不覆蓋重啟提示）；否則 `checking` → `up-to-date` 或 `available`；錯誤 → `error(stage:'check')`。
  - `download()`：僅在 `available`（或 `error(stage:'download')` 且有 `latestVersion`）可執行；`downloading`（含 progress 更新）→ `downloaded`；錯誤 → `error(stage:'download')`。
  - `install()`：`downloaded` 時呼叫 engine `install(manualInstall)`；狀態非 `downloaded` 時忽略。
  - `openDownloaded()`：`downloaded && downloadedPath` 時呼叫 `shell.showItemInFolder`。
  - `setFeedUrl(url)`：驗證與儲存（若非 env 來源），成功後 emits 目前 state（feed 更新、若先前為 `error` 重置為 `idle`）；不自動觸發網路請求，由呼叫端（renderer）接著呼叫 `check()`。
- IPC（皆列入 `INVOKE_CHANNELS` 白名單；事件列入 `EVENT_CHANNELS`）：`update:getState`、`update:check`、`update:download`、`update:install`、`update:setFeedUrl`、`update:openDownloaded`、`update:stateChanged`。`update:check`／`download` 回傳 `Result<UpdateState>`（網路錯誤是 state.error，不是 Result error；只有驗證錯誤回 `VALIDATION_ERROR`）。`IpcHandlerDeps` 新增 `updateService`；主程序建立 `UpdateConfigStore`、`UpdateService` 並將 `onStateChange(s => sendToRenderer(IPC.updateStateChanged, s))` 接上，選單「檢查更新…」回呼呼叫 `updateService.check()`。
- 替代方案：把更新設定放進 `mia-settings.json`（可行但會與其他設定變更／歸檔衝突且更新設定非一般偏好）；獨立 `mia-update.json` 與 `app-update.yml` 相容性佳。

### 5. 選單與 Renderer 更新對話框

- `menu-template.ts`：`MenuContext` 新增 `checkForUpdates: () => void`；「說明」子選單改為「檢查更新…」（click 呼叫 `checkForUpdates`）與「關於 MIA」（維持 send navigate settings）。`menu.ts` 與 `src/main/index.ts` 傳入回呼；更新 `tests/unit/menu-template.test.ts` 與 `menu.test.ts`。
- Preload `MiaApi.update`：`getState()`, `check()`, `download()`, `install()`, `setFeedUrl(url)`, `openDownloaded()`, `onStateChanged(cb)`；橋接維持凍結與白名單。
- Renderer：
  - `useUpdateStore`：`state: UpdateState | null`、`dialogOpen`、`feedDraft`、`feedError`、`savingFeed`、`acting`；`init()` 呼叫 `getState()` 並訂閱 `onStateChanged`；事件更新 `state`，若狀態為 `checking`／`up-to-date`／`available`／`downloaded`／`error` 則 `dialogOpen = true`（`downloading` 僅更新進度，不強制重開已關閉的對話框）；`openCheck()` 先確保 dialog 開啟再呼叫 `update.check()`；`download()`、`install()`、`openDownloaded()`、`setFeedDraft()`、`saveFeedUrl()`（本地先驗證格式，再 `setFeedUrl`，成功後更新 feed、清空錯誤並呼叫 `check()`）、`closeDialog()`。
  - `UpdateDialog` 元件（App 常駐掛載）：`role="dialog" aria-modal="true" aria-labelledby="update-dialog-title"`，Esc 與關閉按鈕可關；顯示目前版本、主機平台（darwin→macOS、win32→Windows、linux→Linux；arch 原樣，例如 `macOS (arm64)`）、更新來源區塊與各狀態內容／按鈕（見 spec）。進度使用 `role="progressbar"` 與 `aria-valuenow/min/max`。錯誤與載入中訊息使用 `role="status"`／`role="alert"`。未設定來源時輸入欄位與「儲存並檢查」按鈕；來源為 `env` 時顯示唯讀提示；來源為 `bundled` 時顯示「封裝內建設定」與目前 URL，可被自訂設定覆蓋。
  - `App.tsx` 於 mount 呼叫 `useUpdateStore.getState().init()`（cleanup 取消訂閱）並渲染 `<UpdateDialog />`。
- 錯誤與狀態持久性：下載檔案保存在 `<userData>/updates/<version>/`；手動引擎再次檢查時若版本相同且檔案已驗證存在，下載步驟直接重用並進入 `downloaded`（避免重複下載）。

### 6. 封裝與自架靜態來源

- `package.json` 新增相依 `electron-updater` 與 `yaml`；新增腳本：
  - `release:mac` = `npm run build && electron-builder --config electron-builder.release.yml --mac --publish never`
  - `release:win` = `... --win --publish never`
  - `release:linux` = `... --linux --publish never`
- 新增 `electron-builder.release.yml`：`extends: ./electron-builder.yml`，加入
  ```yaml
  publish:
    - provider: generic
      url: ${env.MIA_UPDATE_FEED_URL}
  ```
  保留既有 mac（dmg、zip）、win（nsis）、linux（AppImage、deb）與 artifactName；一般 `npm run package` 與 `npx electron-builder --dir` 不使用此設定檔，未設定環境變數也能建置。
- `MIA_UPDATE_FEED_URL` 於 release 建置時提供：electron-builder 會將 generic URL 寫入 `resources/app-update.yml`、在輸出目錄產生 `latest-mac.yml`／`latest.yml`／`latest-linux.yml`；將所有安裝檔與 yml 上傳到同一靜態目錄（網址不帶子路徑亦可）。`latest*.yml` 由 electron-updater 格式決定，手動引擎共用同一組檔案。
- 三平台建置需在各自作業系統（或 CI runner）執行（mac 需 macOS 產 dmg/zip、Windows 產 NSIS、Linux 產 AppImage）；文件說明如何把 `dist` 內容上傳至 nginx/Caddy/GitHub Pages 等靜態伺服器。
- 注意：mac 未簽章時 `electron-builder` 可能產生未簽章 zip/dmg，手動引擎下載 zip 後由使用者解壓並替換 Applications 內的 App；簽章路徑（`CSC_LINK` 等）日後啟用時自動改用 electron-updater 原生流程。

### 7. 測試策略

- 單元：`tests/unit/update-semver.test.ts`（版本比較）、`tests/unit/update-config.test.ts`（`mia-update.json` 原子寫入、URL 驗證、來源優先順序 env/settings/bundled/none、env 唯讀）、`tests/unit/update-service.test.ts`（以假引擎與假時鐘測狀態機、busy 行為、已下載不重下載、進度節流、錯誤、平台選擇邏輯與 mac 簽章判斷注入）、`tests/unit/update-manual-engine.test.ts`（以本機 HTTP 伺服器提供 `latest*.yml` 與假安裝檔：新版本／相同版本／arch 選擇／進度／sha512 不符／版本格式錯誤）、`tests/unit/update-electron-engine.test.ts`（以 EventEmitter 假 `autoUpdater` 驗事件映射、feed URL 設定與 `quitAndInstall` 呼叫）、Docker/menu/IPC 既有測試更新。
- IPC：`tests/unit/ipc-handlers.test.ts` 新增 update handlers 驗證、非法輸入拒絕與事件廣播；`preload-bridge.test.ts` 更新白名單與 API 測試。
- Renderer：`tests/renderer/update.test.tsx`（mock bridge 事件與 API）：開啟／關閉、各狀態顯示、立即更新→進度→下載完成提示與重新啟動呼叫、手動引導按鈕（開啟下載位置／重新啟動）、錯誤與重試、feed URL 驗證／儲存並檢查、env 唯讀、平台標籤。
- E2E：擴充 `tests/e2e/run-e2e.mjs`，啟動本機 HTTP 靜態更新伺服器（提供 `latest-linux.yml` 與假 AppImage，版本高於目前版本）；透過真實選單「說明 → 檢查更新…」觸發，驗證 `available` → 點擊「立即更新」→ `downloaded` 手動引導與「重新啟動」按鈕出現，並檢查下載檔案存在；另驗證相同版本時顯示「已是最新版本」。不實際點擊重新啟動（避免中斷測試）。
- 平台限制：Windows NSIS、Linux AppImage 封裝與簽章 macOS 的實際自動安裝無法在目前 Linux 開發機驗證；以單元測試（engine 選擇與假 autoUpdater）＋文件記錄實機驗證步驟。

## Risks / Trade-offs

- [未簽章 macOS 無法自動安裝] → 自動切換到手動引擎：下載 zip 至 `userData/updates/`，對話框顯示 Finder 開啟位置與替換 Applications 指引；未來有 Developer ID 簽章時自動走 electron-updater 流程。
- [手動引擎與 electron-updater 中繼資料格式耦合] → 直接使用 electron-builder 產生的 `latest*.yml` 並以 `yaml` 解析必要欄位；解析失敗回報可讀錯誤；以豐富單元測試覆蓋多平台檔名與格式變體。
- [多架構發佈] → 手動引擎以 URL 中的 arch 別名挑選檔案；建議每個架構使用獨立 feed URL（`MIA_UPDATE_FEED_URL` 指向該架構目錄）；文件說明。
- [下載安全] → 只允許 http/https 來源、拒絕含帳密的 URL、手動引擎驗證 sha512（若存在）、下載先寫 `.part` 再原子更名、限制中繼資料大小；electron-updater 自身亦驗證 sha512／簽章。
- [程序重啟中斷下載或更新] → 下載完成才提示重新啟動；重啟前暫不自動安裝（`autoInstallOnAppQuit=false`），使用者按「稍後」可先繼續工作。
- [E2E 與開發環境] → Linux 開發／非 AppImage 與未封裝模式使用手動引擎，因此可用本機 HTTP 更新來源完成完整 E2E；實際自動替換仍需各平台封裝實測並列於文件。
- [Electron 版本與 electron-updater 相容性] → 安裝最新版 `electron-updater` 並以單元測試 mocked autoUpdater 與實際 `npx electron-builder --dir` 驗證封裝；若 API 有差異，調整 `ElectronUpdaterEngine` 介面即可不影響狀態機與 UI。

## Migration Plan

1. 安裝相依（`npm install electron-updater yaml`）並確認 `npm run typecheck && npm test && npm run build` 通過。
2. 建立主程序更新模組、IPC、選單與 renderer 對話框；以單元與元件測試及 E2E 驗證手動流程。
3. Release 時於各平台設定 `MIA_UPDATE_FEED_URL` 執行 `npm run release:mac|win|linux`（macOS 需 macOS、Windows 需 Windows／wine 環境），將 `dist/` 的安裝檔與 `latest*.yml` 上傳至自架靜態伺服器，於 App 的檢查更新對話框或建置環境變數確認來源 URL。
4. 回復：若更新流程異常，使用者可於對話框關閉（不影響現有版本），或自靜態伺服器移除新版中繼資料；因無背景自動更新，App 不會在未同意下變更版本。
