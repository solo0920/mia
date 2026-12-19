# Spec Delta

## MODIFIED Requirements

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
專案 SHALL 提供各平台 release 封裝設定與腳本：`electron-builder.release.yml` SHALL 使用 GitHub publish provider（`releaseType: release`）產生安裝檔、`latest*.yml` 與含 GitHub 設定的 `app-update.yml`；`release:*` SHALL 僅本機建置，`publish:mac` SHALL 建置 macOS arm64 並發佈 GitHub Release。系統 SHALL 仍支援以 `MIA_UPDATE_FEED_URL` 或對話框設定 generic 靜態來源（如 x570 `/updates`）。README SHALL 說明 GitHub Releases 發佈、簽章與未簽章 macOS 限制。

#### Scenario: Release 設定
- **WHEN** 檢視 `electron-builder.release.yml` 與 npm 腳本
- **THEN** release 設定使用 GitHub provider 且 `releaseType: release`，三平台建置腳本使用 `--config electron-builder.release.yml` 與 `--publish never`，`publish:mac` 使用 `--mac --arm64 --publish always`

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

## ADDED Requirements

### Requirement: GitHub Actions 自動發佈 macOS 版本
專案 SHALL 提供 `.github/workflows/release-macos.yml`：於推送 `v*` 標籤或 `workflow_dispatch` 時在 macOS runner 以 Node.js 22 執行 `npm ci` 與 `npm run publish:mac`，以 `GITHUB_TOKEN`（`contents: write`）發佈 GitHub Release 並上傳 `latest-mac.yml`、macOS arm64 zip 與 dmg。標籤事件 SHALL 先驗證標籤等於 `v${package.json.version}`，不符 SHALL 失敗不發佈。Workflow SHALL 支援選用 Developer ID 簽章／公證 Secrets。

#### Scenario: 推送版本標籤觸發自動發佈
- **WHEN** `package.json` 版本為 `0.2.0` 且推送 `v0.2.0` 標籤
- **THEN** workflow 在 macOS runner 建置並發佈 GitHub Release，Release 附件包含 `latest-mac.yml` 與 `MIA-Workstation-0.2.0-arm64-*` 安裝檔

#### Scenario: 版本標籤不一致
- **WHEN** `package.json` 版本為 `0.2.0` 但推送 `v0.3.0` 標籤
- **THEN** workflow 版本檢查步驟失敗，不執行發佈

#### Scenario: 手動觸發
- **WHEN** 在 GitHub Actions 手動執行 `release-macos` workflow
- **THEN** 以目前 `package.json` 版本建置 macOS arm64 並發佈對應 GitHub Release

#### Scenario: 可選簽章與公證
- **WHEN** Repository 設定了 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` Secrets
- **THEN** workflow 將 Secrets 傳入 electron-builder 進行簽章與公證；未設定時仍可建置發佈未簽章版本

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
