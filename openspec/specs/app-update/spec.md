# app-update Specification

## Purpose

讓 MIA 前端 App 能從 GitHub Releases 或自訂／自架更新來源檢查是否有新版本、依目前主機平台下載對應安裝檔、提示重新啟動，並在 Windows、Linux 與 macOS（未簽章時提供手動引導）上完成更新流程。

## Requirements

### Requirement: 說明選單檢查更新
應用程式 SHALL 在原生選單「說明」中提供「檢查更新…」項目；點擊後由主程序啟動版本檢查，渲染端 SHALL 自動開啟更新對話框並顯示目前版本與檢查狀態。更新對話框 SHALL 以 `role="dialog"` 呈現，具可存取名稱與關閉控制。

#### Scenario: 選單項目存在
- **WHEN** 開啟應用程式選單
- **THEN** 「說明」子選單包含「檢查更新…」項目

#### Scenario: 點擊檢查更新
- **WHEN** 使用者點擊「檢查更新…」
- **THEN** 更新對話框開啟並顯示「檢查更新中…」與目前版本

#### Scenario: 關閉對話框
- **WHEN** 使用者點擊關閉按鈕或按下 Esc
- **THEN** 更新對話框關閉；背景下載（若正在進行）可繼續

#### Scenario: 未設定更新來源
- **WHEN** 尚未設定更新來源 URL 時點擊「檢查更新…」
- **THEN** 對話框顯示設定引導與 URL 輸入欄位，且不發出網路請求

### Requirement: 版本比較與最新版判定
主程序 SHALL 向設定的更新來源取得目前平台的中繼資料（`latest-mac.yml`、`latest.yml` 或 `latest-linux.yml`），以語意版本比較目前 App 版本與最新版本；相同或較舊時 SHALL 回報已是最新版本並顯示目前版本，較新時 SHALL 顯示可用版本與「立即更新」選項。

#### Scenario: 已是最新版
- **WHEN** 目前版本為 0.1.0 且來源版本為 0.1.0 或較舊
- **THEN** 對話框顯示「已是最新版本」與目前版本，且不出現「立即更新」按鈕

#### Scenario: 有新版本
- **WHEN** 來源版本 0.2.0 大於目前版本 0.1.0
- **THEN** 對話框顯示新版本號、版本重點（若有）與「立即更新」按鈕

#### Scenario: 語意版本比較
- **WHEN** 比較 0.10.0 與 0.9.9、1.0.0 與 1.0.0、v0.2.0 與 0.1.9
- **THEN** 分別判定為較新、相同、較新

#### Scenario: 檢查失敗
- **WHEN** 更新來源無法連線、逾時或中繼資料格式無效
- **THEN** 對話框顯示可讀錯誤與重試動作，App 不崩潰

### Requirement: 下載更新與重新啟動提示
使用者點擊「立即更新」後，主程序 SHALL 下載目前平台最新版本的安裝檔並透過事件回報進度（百分比、已下載與總位元組）；下載完成後對話框 SHALL 提示重新啟動，並提供重新啟動與「稍後」選項。

#### Scenario: 開始下載
- **WHEN** 在可用更新狀態點擊「立即更新」
- **THEN** 狀態變為下載中，按鈕停用並顯示進度列

#### Scenario: 下載進度
- **WHEN** 主程序回報下載進度
- **THEN** 對話框更新百分比文字與進度列的 `aria-valuenow`

#### Scenario: 下載完成提示重新啟動
- **WHEN** 下載完成
- **THEN** 對話框顯示下載完成與重新啟動提示，並出現重新啟動按鈕

#### Scenario: 稍後重新啟動
- **WHEN** 使用者在已下載狀態點擊「稍後」
- **THEN** 對話框關閉且已下載狀態保留；再次檢查更新時直接顯示重新啟動提示而不重新下載

#### Scenario: 下載失敗
- **WHEN** 下載中斷或安裝檔無法取得
- **THEN** 顯示可讀錯誤與重試選項，不自動重新啟動

### Requirement: 跨平台主機辨識與安裝策略
主程序 SHALL 依執行主機的 `process.platform` 與架構自動選擇平台更新中繼資料與安裝檔，並在對話框顯示目前主機平台。Windows NSIS、Linux AppImage 與具 Developer ID 簽章的 macOS SHALL 使用 electron-updater 自動安裝與重啟；未簽章 macOS 與非 AppImage／未封裝環境 SHALL 使用手動引導下載。

#### Scenario: 平台與架構辨識
- **WHEN** 在 macOS arm64、Windows x64 或 Linux x64 執行檢查更新
- **THEN** 取得對應平台中繼資料並在對話框顯示對應主機平台（如 macOS (arm64)）

#### Scenario: 自動更新平台
- **WHEN** Windows NSIS、Linux AppImage 或簽章 macOS 下載完成後點擊重新啟動
- **THEN** 呼叫 electron-updater 的 `quitAndInstall` 結束並啟動新版本

#### Scenario: 未簽章 macOS 手動引導
- **WHEN** 未簽章 macOS 下載完成
- **THEN** 對話框顯示需手動安裝的說明與「開啟下載位置」按鈕（`shell.showItemInFolder`），不自動替換 App

#### Scenario: 非 AppImage 或開發模式
- **WHEN** 未封裝或 Linux 非 AppImage 環境下載完成
- **THEN** 顯示手動引導與重新啟動按鈕，重新啟動時以 `app.relaunch()` 重新啟動

#### Scenario: 架構選擇
- **WHEN** 更新來源同時提供 x64 與 arm64 安裝檔
- **THEN** 依目前執行架構選擇對應的安裝檔

### Requirement: 更新來源設定
更新來源 URL SHALL 依序解析：環境變數 `MIA_UPDATE_FEED_URL` → `<userData>/mia-update.json` → 封裝內 `app-update.yml`（generic `url` 或 GitHub provider 的 `owner`／`repo`，後者正規化為 `https://github.com/<owner>/<repo>/releases/latest/download`，來源 `github`）→ 已設定的遠端後端 URL 加上 `/updates`（來源 `backend`）→ 未設定。封裝來源為 GitHub 時 SHALL 忽略等於目前後端 `/updates` 的舊儲存 URL。URL SHALL 僅接受 `http://` 或 `https://`，無效輸入 SHALL 顯示欄位錯誤且不儲存；對話框 SHALL 顯示來源並允許編輯儲存（環境變數設定時為唯讀）。

#### Scenario: 儲存有效 URL
- **WHEN** 使用者在對話框輸入 `https://updates.example.com/mia` 並儲存
- **THEN** 設定寫入 `mia-update.json`，來源顯示為設定值，可重新檢查更新

#### Scenario: 拒絕無效 URL
- **WHEN** 輸入 `ftp://...` 或缺少協定的網址
- **THEN** 顯示欄位錯誤、不儲存、不發出網路請求

#### Scenario: 環境變數優先
- **WHEN** 設定 `MIA_UPDATE_FEED_URL` 且存在已儲存的 `mia-update.json`
- **THEN** 使用環境變數的值並在對話框顯示唯讀提示

#### Scenario: 來源優先順序
- **WHEN** 同時存在封裝 `app-update.yml`、已設定的遠端後端 URL 與 `mia-update.json`
- **THEN** 依序採用 `mia-update.json`、封裝設定、後端 `/updates` 推導 URL

#### Scenario: 解析封裝 GitHub Releases 來源
- **WHEN** 封裝內 `resources/app-update.yml` 為 `provider: github`、`owner: example-org`、`repo: mia-workstation`，且沒有環境變數或已儲存設定
- **THEN** 更新來源解析為 `https://github.com/example-org/mia-workstation/releases/latest/download`（來源 `github`），對話框顯示封裝內建 GitHub Releases 說明

#### Scenario: 忽略封裝 GitHub 的無效欄位
- **WHEN** `app-update.yml` 的 provider 為 `github` 但缺少 `owner`／`repo` 或含非法字元
- **THEN** 忽略該封裝設定，改以下一個優先順序來源或未設定處理，不發出無效 URL 請求

#### Scenario: 舊版 x570 儲存設定遷移
- **WHEN** 封裝來源為 GitHub，且 `mia-update.json` 儲存的 URL 等於目前後端 URL 加上 `/updates`（例如 `http://100.67.216.108:8787/updates`）
- **THEN** 採用封裝 GitHub Releases 來源而不是舊 x570 URL

#### Scenario: 自訂設定仍可覆蓋 GitHub 封裝來源
- **WHEN** 封裝來源為 GitHub，且 `mia-update.json` 儲存的是其他自訂 URL（非目前後端 `/updates`）
- **THEN** 使用已儲存的自訂 URL（來源 `settings`）

#### Scenario: 由 x570 後端自動推導更新來源
- **WHEN** 未設定 `MIA_UPDATE_FEED_URL`、未儲存 `mia-update.json`、無有效封裝更新來源，且遠端後端 URL 為 `http://100.67.216.108:8787`
- **THEN** 更新來源解析為 `http://100.67.216.108:8787/updates`（來源 `backend`），對話框顯示 x570 `/updates` 說明並可檢查更新

#### Scenario: 手動覆蓋後端來源
- **WHEN** 使用者在來源為 `backend` 時輸入自訂 URL 並儲存
- **THEN** 改以 `mia-update.json` 的設定為來源

#### Scenario: 未設定來源引導
- **WHEN** 後端 URL 與其他更新來源皆未設定
- **THEN** 對話框顯示設定引導與 GitHub Releases URL 範例，使用者儲存 URL 後即可開始檢查

#### Scenario: 設定持久化
- **WHEN** 儲存更新來源後重新啟動應用程式
- **THEN** 設定仍保留並可使用

### Requirement: 更新封裝產物與自架更新來源
專案 SHALL 提供各平台 release 封裝設定與腳本：`electron-builder.release.yml` SHALL 使用 GitHub publish provider（`releaseType: release`）產生安裝檔、`latest*.yml` 與含 GitHub 設定的 `app-update.yml`；`release:*` 與 `release:mac:arm64` SHALL 僅本機建置（`--publish never`），不直接透過 electron-builder 發佈。系統 SHALL 仍支援 `MIA_UPDATE_FEED_URL` 或對話框設定 generic 靜態來源。README SHALL 說明 GitHub Releases 發佈、簽章與未簽章 macOS 限制。

#### Scenario: Release 設定
- **WHEN** 檢視 `electron-builder.release.yml` 與 npm 腳本
- **THEN** release 設定使用 GitHub provider 且 `releaseType: release`，三平台建置腳本與 `release:mac:arm64` 使用 `--config electron-builder.release.yml` 與 `--publish never`，且不存在直接 `--publish always` 的 `publish:mac` 腳本

#### Scenario: 封裝寫入 GitHub 更新設定
- **WHEN** 在具有 GitHub `origin` 或 `package.json` `repository` 的專案執行 release 建置
- **THEN** `resources/app-update.yml` 包含 `provider: github` 與正確的 `owner`／`repo`，可被 App 解析為 GitHub Releases 更新來源

#### Scenario: 自架靜態來源
- **WHEN** 將建置產生的中繼資料與安裝檔放至同一靜態目錄，並以 `MIA_UPDATE_FEED_URL` 或在更新對話框輸入該目錄 URL（例如 `http://x570:8787/updates`）
- **THEN** App 可向該 generic 靜態來源取得中繼資料與下載安裝檔

#### Scenario: 文件完整性
- **WHEN** 閱讀 README
- **THEN** 可找到 GitHub Releases 發佈步驟、Actions workflow、簽章 Secrets、`MIA_UPDATE_FEED_URL` 自架替代方案與未簽章 macOS 手動安裝說明

#### Scenario: 一般建置不受影響
- **WHEN** 未設定 `GH_TOKEN` 或 `MIA_UPDATE_FEED_URL` 執行 `npm run build` 或 `npx electron-builder --dir`
- **THEN** 建置仍成功，release 設定不影響一般開發建置

### Requirement: 啟動時自動檢查更新提示
應用程式每次啟動並完成 hydration 後 SHALL 靜默檢查更新；僅當有較新版本時 SHALL 自動開啟更新對話框顯示新版本與「立即更新／稍後」，已是最新版本、未設定來源或檢查錯誤 SHALL NOT 開啟對話框。手動「檢查更新…」維持顯示檢查中、已是最新版本與錯誤。

#### Scenario: 啟動發現新版本
- **WHEN** 應用程式啟動且已設定後端／更新來源，來源版本較目前版本新
- **THEN** 不需點擊選單即自動開啟更新對話框，顯示「發現新版本」與「立即更新／稍後」

#### Scenario: 啟動已是最新版本
- **WHEN** 啟動時更新來源版本與目前版本相同或較舊
- **THEN** 不開啟更新對話框，狀態更新為已是最新版本且不干擾使用

#### Scenario: 啟動無來源或檢查失敗
- **WHEN** 啟動時未設定任何更新來源，或後端／更新來源無法連線
- **THEN** 不開啟對話框、不顯示錯誤提示，其他功能正常；使用者手動點「檢查更新…」時仍顯示可讀結果與重試

#### Scenario: 靜默檢查期間手動檢查
- **WHEN** 啟動靜默檢查尚在進行時，使用者點擊「說明 → 檢查更新…」
- **THEN** 更新對話框立即開啟並顯示「檢查更新中…」，待檢查完成後在同一個對話框顯示結果

#### Scenario: 每次啟動僅一次
- **WHEN** 應用程式重新啟動且狀態未變
- **THEN** 每次啟動僅執行一次靜默檢查，不重複開啟多個提示

### Requirement: GitHub Actions 自動發佈 macOS 版本
專案 SHALL 提供 `.github/workflows/release-macos.yml`：於推送 `v*` 標籤或 `workflow_dispatch` 時在 macOS runner 以 Node.js 22 執行 `npm ci`、`npm run release:mac:arm64`（`--publish never`），再以 `gh` CLI 與 `GITHUB_TOKEN`（`contents: write`）發佈唯一 GitHub Release 並上傳 `latest-mac.yml`、macOS arm64 dmg 與 zip；同標籤重複 Release SHALL 保留附件最多者並刪除其餘。標籤事件 SHALL 先驗證標籤等於 `v${package.json.version}`。Workflow SHALL 支援選用簽章／公證 Secrets。

#### Scenario: 推送版本標籤觸發自動發佈
- **WHEN** `package.json` 版本為 `0.2.0` 且推送 `v0.2.0` 標籤
- **THEN** workflow 在 macOS runner 建置並發佈唯一 GitHub Release，Release 附件包含 `latest-mac.yml`、`MIA-Workstation-0.2.0-arm64.dmg` 與 zip

#### Scenario: 版本標籤不一致
- **WHEN** `package.json` 版本為 `0.2.0` 但推送 `v0.3.0` 標籤
- **THEN** workflow 版本檢查步驟失敗，不執行發佈

#### Scenario: 手動觸發
- **WHEN** 在 GitHub Actions 手動執行 `release-macos` workflow
- **THEN** 以目前 `package.json` 版本建置 macOS arm64 並發佈對應 GitHub Release

#### Scenario: 可選簽章與公證
- **WHEN** Repository 設定了 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` Secrets
- **THEN** workflow 將 Secrets 傳入 electron-builder 進行簽章與公證；未設定時仍可建置發佈未簽章版本

#### Scenario: 清理重複 Release
- **WHEN** 同一版本標籤已存在多個 GitHub Release（例如僅有 blockmap 與完整附件各一個）
- **THEN** workflow 保留附件數最多者並刪除其餘重複 Release，再以 `gh release upload --clobber` 更新完整附件

#### Scenario: 新版本啟動自動提示
- **WHEN** 已安裝 0.2.0 且 GitHub Releases 最新版本為 0.3.0
- **THEN** App 啟動靜默檢查 GitHub Releases 後自動開啟更新對話框顯示新版本，使用者可下載並依簽章狀態重新啟動或手動替換

#### Scenario: 舊版升級過渡
- **WHEN** 使用者目前安裝尚未含 GitHub 來源解析的舊版 App
- **THEN** 可由 GitHub Releases 頁面手動下載並安裝 0.2.0 一次，後續版本改由 App 自動向 GitHub Releases 檢查

### Requirement: GitHub Releases 中繼資料重新導向
手動下載引擎 SHALL 在取得 `latest*.yml` 中繼資料與下載安裝檔時跟隨 HTTP 3xx 重新導向（解析相對 `Location`、僅允許 http/https、最多 5 次，超過 SHALL 回報可讀錯誤），以支援 GitHub Releases 的 `releases/latest/download`。

#### Scenario: GitHub 中繼資料重新導向
- **WHEN** 更新來源為 `https://github.com/<owner>/<repo>/releases/latest/download` 且 `latest-mac.yml` 回應 302 導向實際 Release asset
- **THEN** 手動下載引擎跟隨重新導向取得中繼資料，解析相對檔名為同一個 `latest/download` 下的安裝檔 URL，並在下載安裝檔時跟隨 302 至 CDN 完成下載與 sha512 驗證

#### Scenario: 重新導向過多
- **WHEN** 中繼資料端點持續回應 3xx 迴圈超過 5 次
- **THEN** 更新檢查失敗並顯示可讀的重新導向次數過多錯誤，不無限重試

### Requirement: macOS DMG 安裝視窗版面
macOS DMG 安裝視窗 SHALL 使用 `build/background.png` 作為 540×220 背景，應用程式圖示與 `/Applications` 連結 SHALL 位於 `(130, 92)` 與 `(410, 92)`，水平對稱、上方留白約為 52px（約前版一半），並保留拖曳箭頭與圖示文字不被裁切。

#### Scenario: 視窗尺寸與置中
- **WHEN** 在 macOS 開啟 `MIA-Workstation-<version>-arm64.dmg`
- **THEN** Finder 視窗內容為 540×220，App 圖示與 Applications 連結水平對稱、圖示上緣距視窗頂端約 52px，且文字完整顯示不被裁切

#### Scenario: 設定與背景資產
- **WHEN** 檢視 `electron-builder.yml`、`build/background.png` 與單元測試
- **THEN** `dmg.contents` 為 `(130,92)` file 與 `(410,92)` link `/Applications`，PNG 尺寸為 540×220，且測試驗證座標對稱與上方空白約 52px

### Requirement: macOS 未簽章建置 Ad-hoc 簽章
未設定 Developer ID 憑證時，macOS 封裝 SHALL 以 `mac.identity: "-"` 執行 ad-hoc 簽章，使用含 `allow-jit`、`allow-unsigned-executable-memory` 與 `disable-library-validation` 的 entitlements，不得跳過簽章而使 Electron 巢狀簽章失效。Workflow SHALL 以 `codesign --verify --deep --strict` 驗證簽章，並在提供 `CSC_LINK` 時以 `--config.mac.identity=` 改用 Developer ID 簽章。

#### Scenario: 無 Developer ID 的建置
- **WHEN** 在 GitHub Actions 未設定 `CSC_LINK` 等 Developer ID Secrets 執行 macOS release 建置
- **THEN** electron-builder 以 `identity: "-"` ad-hoc 簽署整個 App 與巢狀 framework/helper，不再跳過簽章

#### Scenario: 簽章驗證通過
- **WHEN** workflow 完成 macOS 建置
- **THEN** `codesign --verify --deep --strict` 對 `dist/mac-arm64/MIA Workstation.app` 驗證成功，簽章無效時 workflow 失敗且不發佈

#### Scenario: 提供 Developer ID Secrets
- **WHEN** Repository 設定了 `CSC_LINK`、`CSC_KEY_PASSWORD` 等 Secrets
- **THEN** workflow 以 `--config.mac.identity=` 覆蓋預設 ad-hoc，改用匯入的 Developer ID Application 憑證簽章，並依設定公證

#### Scenario: 首次開啟未公證 App
- **WHEN** 使用者下載 ad-hoc 簽章的 DMG 並首次開啟 App
- **THEN** App 不再顯示 modified/damaged 錯誤；受 Gatekeeper 隔離時可右鍵「打開」或執行 `xattr -dr com.apple.quarantine` 後正常啟動

#### Scenario: 更新引擎維持手動安裝
- **WHEN** 已安裝的 App 為 ad-hoc 簽章（非 Developer ID）
- **THEN** 更新下載完成後仍顯示手動替換引導，不呼叫 electron-updater 自動安裝
