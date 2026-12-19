# Proposal

## Why

目前前端 App 安裝後沒有版本檢查與更新機制，使用者必須手動重新下載安裝檔。需要在上方「說明」選單提供「檢查更新…」，讓 macOS、Windows、Linux 上的 App 能向自架靜態更新來源查詢版本、下載對應主機平台的安裝檔，並在完成後提示重新啟動。macOS 目前先支援未簽章版本，因此需提供下載後的手動安裝引導；Windows（NSIS）、Linux（AppImage）與未來簽章的 macOS 則使用 electron-updater 自動安裝並重啟。

## What Changes

- 在原生選單「說明」加入「檢查更新…」，點擊後由主程序啟動版本檢查，渲染端顯示更新對話框（`role="dialog"`）：檢查中、已是最新版本（顯示目前版本）、有新版本（顯示版本／重點並提供「立即更新」）、下載中（進度 % 與位元組）、下載完成（提示重新啟動）、錯誤（可讀原因與重試）。
- 新增 `electron-updater` 相依與更新服務（主程序）：
  - 自動辨識主機平台／架構（macOS darwin、Windows win32、Linux，以及 x64／arm64），取得對應的 `latest.yml`／`latest-mac.yml`／`latest-linux.yml` 與安裝檔；對話框顯示目前主機平台。
  - 已封裝且可自動安裝的環境（Windows NSIS、Linux AppImage、具 Developer ID 簽章的 macOS）使用 electron-updater 的檢查、下載與 `quitAndInstall` 流程。
  - 未簽章 macOS 與非 AppImage／開發環境使用「手動引導模式」：由主程序讀取對應平台中繼資料、以語意版本比較判斷是否較新、串流下載安裝檔到使用者資料目錄並回報進度；下載完成後顯示重新啟動提示與「開啟下載位置」按鈕（macOS 引導拖曳替換 App、Linux 引導替換 AppImage）。
- 更新來源設定：支援自架靜態 HTTP(S) 更新來源 URL；由環境變數 `MIA_UPDATE_FEED_URL` 或使用者資料目錄的 `mia-update.json` 設定，可在更新對話框中輸入／修改（http/https 驗證），未設定時顯示設定引導。
- 新增 allowlisted IPC 與事件：`update:check`、`update:download`、`update:install`、`update:getState`、`update:setFeedUrl`、`update:openDownloaded` 與 `update:stateChanged`；所有網路與檔案操作只在主程序進行，CSP 不變。
- 封裝與發佈設定：新增 release 用 electron-builder 設定（generic provider，網址由 `MIA_UPDATE_FEED_URL` 提供）以產生各平台 `latest*.yml` 與安裝檔（mac dmg+zip、win NSIS、linux AppImage），新增對應 release npm 腳本；README 說明靜態更新來源目錄結構、建置與上傳步驟、平台行為差異與未簽章 macOS 限制。
- 測試：版本比較／設定儲存單元測試、以本機 HTTP 伺服器測試手動更新引擎（中繼資料解析、較新／相同版本、下載進度、錯誤）、UpdateService 狀態機（mock electron-updater 引擎）、選單與 IPC 測試、renderer 更新對話框元件測試，以及真實 Electron E2E（本機靜態更新伺服器、實際選單點擊、下載完成提示與重新啟動按鈕）。

## Capabilities

### New Capabilities
- `app-update`: 應用程式版本檢查、跨平台更新下載與重新啟動提示、自架靜態更新來源設定、選單與更新對話框行為，以及各平台自動／手動安裝策略。

### Modified Capabilities

（無：既有 `desktop-shell` 的說明選單需求未列舉子項目，新增「檢查更新…」由新 capability 定義；不變更既有設定檔格式與設定頁分類。）

## Impact

- 相依性：新增 npm `electron-updater`（執行期）與 YAML 解析套件（供手動模式讀取 `latest*.yml`，例如 `yaml` 或使用 electron-updater 既有相依 `js-yaml` 並顯式宣告）；不新增系統套件。Python 後端無變更。
- 影響檔案：`src/shared/{types,channels,errors}.ts`、`src/main/menu.ts`／`menu-template.ts`、`src/main/ipc-handlers.ts`、`src/main/index.ts`、新增 `src/main/update/*`、`src/preload/bridge.ts`、`src/renderer/src/store/update-store.ts`、新增 `UpdateDialog` 元件、`App.tsx`、`electron-builder.yml`／release 設定、`package.json`、`README.md` 與相關測試。
- 網路與檔案：App 僅由主程序向設定的更新來源發出 GET 下載（http/https）；下載檔案寫入 `<userData>/updates/`，重新啟動流程會關閉目前 App 並啟動新版本；不新增任何對外監聽。
- 限制：未簽章 macOS 無法由 Squirrel 自動替換 App，僅下載並手動引導；實際 Windows NSIS／Linux AppImage 自動安裝與簽章 macOS 需在各平台封裝版本上驗證；開發模式（未封裝）僅支援手動引導流程。
