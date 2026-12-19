# Tasks

## 1. 更新核心、共用型別與來源設定

- [x] 1.1 安裝 `electron-updater` 與 `yaml` 相依，擴充 `src/shared/types.ts`（`UpdateStatus`、`UpdateProgress`、`UpdateFeedConfig`、`UpdateState`、`MiaApi.update`）、`src/shared/channels.ts`（`update:getState`、`update:check`、`update:download`、`update:install`、`update:setFeedUrl`、`update:openDownloaded` 與事件 `update:stateChanged` 白名單）與 URL 驗證函式；更新 `tests/unit/preload-bridge.test.ts` 與新增 `tests/unit/update-config.test.ts` 驗證 URL 驗證與白名單，`npm run typecheck` 通過
- [x] 1.2 實作 `src/main/update/semver.ts`（`v` 前綴、major/minor/patch、prerelease 比較與格式錯誤處理）並以 `tests/unit/update-semver.test.ts` 驗證 0.10.0 > 0.9.9、1.0.0 = 1.0.0、v0.2.0 > 0.1.9、prerelease 低於正式版與無效版本
- [x] 1.3 實作 `src/main/update/config-store.ts`（`<userData>/mia-update.json` 原子寫入、來源優先順序 env `MIA_UPDATE_FEED_URL` > 設定檔 > 封裝 `app-update.yml` > none、無效 URL 拒絕且不儲存、環境變數存在時唯讀拒絕修改、清除 URL）；以 `tests/unit/update-config.test.ts` 驗證持久化、來源解析、唯讀與損毀檔退回預設

## 2. 更新引擎與主程序服務

- [x] 2.1 定義 `UpdateEngine` 介面與 `selectUpdateEngine()` 平台／簽章／封裝判斷（Windows NSIS、Linux AppImage、Developer ID 簽章 macOS 走 electron-updater，其餘走手動引擎），並實作 `src/main/update/manual-engine.ts`（抓取 `latest-mac.yml`／`latest.yml`／`latest-linux.yml`、依架構選檔、串流下載與節流進度、sha512 驗證、重用已下載檔案、原子更名、可讀錯誤）；以 `tests/unit/update-manual-engine.test.ts` 使用本機 HTTP 伺服器驗證各平台中繼資料、較新／相同版本、arch 選擇、進度、sha512 失敗與版本格式錯誤
- [x] 2.2 實作 `src/main/update/electron-engine.ts`（包裝 electron-updater：generic feed URL、`autoDownload=false`、`autoInstallOnAppQuit=false`、事件轉換、下載進度、`quitAndInstall`）與 `src/main/update/update-service.ts` 狀態機（`check`／`download`／`install`／`openDownloaded`／`setFeedUrl`、忙碌與已下載不重新下載、事件廣播、注入引擎）；以 `tests/unit/update-service.test.ts`（假引擎）與 `tests/unit/update-electron-engine.test.ts`（EventEmitter 假 autoUpdater）驗證狀態轉換、進度、錯誤與呼叫參數
- [x] 2.3 接上 `src/main/ipc-handlers.ts`（`update:getState`／`check`／`download`／`install`／`setFeedUrl`／`openDownloaded`）、`src/main/index.ts`（建立 `UpdateConfigStore`、`UpdateService`、狀態事件送至 `update:stateChanged`、選單回呼）與 `src/main/menu-template.ts`／`menu.ts`（「說明」新增「檢查更新…」回呼 `checkForUpdates`）；更新 `tests/unit/menu-template.test.ts`、`tests/unit/menu.test.ts`、`tests/unit/ipc-handlers.test.ts` 驗證選單項目點擊、IPC 驗證與事件，`npm run typecheck` 通過

## 3. Renderer 更新對話框

- [x] 3.1 實作 `src/renderer/src/store/update-store.ts`（狀態、dialogOpen、feedDraft／feedError、`init` 取得初始狀態並訂閱 `onStateChanged`、事件自動開啟規則、`openCheck`、`download`、`install`、`openDownloaded`、`saveFeedUrl`、`closeDialog`）與 `src/renderer/src/components/UpdateDialog.tsx`（`role="dialog"`、檢查中／最新版／可用更新／下載進度 `role="progressbar"`／下載完成提示重啟／手動引導（開啟下載位置、重新啟動）／錯誤與重試／更新來源欄位與唯讀提示／主機平台與目前版本、Esc 與關閉按鈕），並在 `App.tsx` 掛載與初始化；以 `tests/renderer/update.test.tsx` 驗證各狀態、按鈕呼叫、feed URL 驗證、env 唯讀、平台標籤、關閉後背景下載完成重新開啟
- [x] 3.2 擴充 `tests/renderer/helpers/mock-mia.ts`（`update` API 與狀態事件、可設定 check／download 回應與 feed 設定）並修正既有 renderer 測試對新 API 的 mock 假設；`npx vitest run tests/renderer` 全部通過

## 4. Release 封裝、文件與 E2E

- [x] 4.1 新增 `electron-builder.release.yml`（`extends: ./electron-builder.yml`、generic publish 使用 `${env.MIA_UPDATE_FEED_URL}`）與 npm scripts `release:mac`、`release:win`、`release:linux`；以 `tests/unit/update-release-config.test.ts` 靜態驗證設定與腳本，並確認未設定 `MIA_UPDATE_FEED_URL` 時 `npm run build` 與 `npx electron-builder --dir` 仍成功
- [x] 4.2 更新 `README.md`：說明「說明 → 檢查更新…」操作、自架靜態更新來源目錄結構（`latest*.yml` 與安裝檔）、`MIA_UPDATE_FEED_URL`／`mia-update.json`／封裝 `app-update.yml` 優先順序、三平台 release 建置指令與上傳步驟、Windows NSIS／Linux AppImage 自動更新、未簽章 macOS 手動引導與簽章 macOS 自動更新差異、平台限制與實機驗證清單；核對文件指令與 `package.json` 腳本一致
- [x] 4.3 擴充 `tests/e2e/run-e2e.mjs`：啟動本機靜態 HTTP 更新伺服器（提供 `latest-linux.yml` 與假 AppImage，版本高於目前版本）；透過真實選單「說明 → 檢查更新…」觸發，驗證發現新版本、點擊「立即更新」、下載完成手動引導與重新啟動／開啟下載位置按鈕出現、下載檔案存在；再以相同版本 feed 驗證「已是最新版本」；清理伺服器與檔案；`npm run build && npm run test:e2e` 通過
- [x] 4.4 執行最終品質閘門 `npm run typecheck && npm test && npm run build && npm run test:e2e` 並修正所有失敗；執行 `openspec validate add-app-auto-update --strict` 與 `openspec status --change add-app-auto-update` 確認可進入歸檔

## Workflow follow-up

- 完成實作與驗證後，使用 OpenSpec archive 流程歸檔 `add-app-auto-update`，將 `app-update` 新 capability 合併至 `openspec/specs/`。
- 在各平台封裝實機（Windows NSIS、Linux AppImage、macOS 未簽章與 Developer ID 簽章版本）驗證 release 建置、`latest*.yml` 產生、自動下載與重新啟動流程，並將結果補充至 README。
