# Spec Delta

## MODIFIED Requirements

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
