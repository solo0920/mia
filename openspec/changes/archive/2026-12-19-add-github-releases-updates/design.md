# Design

## Context

- 見 `proposal.md`。`electron-builder.release.yml` 目前以 generic provider 產出 `latest*.yml`，`MIA_UPDATE_FEED_URL` 指向 x570 `/updates`；macOS 產物必須在 MBP 或 CI 的 macOS 主機建置。
- `UpdateConfigStore`（`src/main/update/config-store.ts`）目前解析封裝 `app-update.yml` 只接受 generic provider 的 `url`，再依序退回後端 `/updates`。`ManualFeedEngine` 取得中繼資料使用 `httpRequest`，目前不跟隨 3xx 重新導向。
- electron-builder 26 的 GitHubPublisher 以 `provider: github`、`releaseType: release` 可建立已發佈 Release 並上傳安裝檔與 `latest*.yml`；`app-update.yml` 會寫入 `provider`、`owner`、`repo`。`owner`/`repo` 可由 `package.json` 的 `repository` 或 `.git/config` 的 `origin` 自動解析。

## Goals / Non-Goals

**Goals**：以 GitHub Releases 作為封裝 App 的預設更新來源；GitHub Actions 推送版本標籤即自動建置 macOS arm64 並發佈 Release；手動下載引擎支援 GitHub 302 中繼資料；既有 generic／x570／手動 URL 仍向後相容。

**Non-Goals**：不自動提昇版本號（由發佈者修改 `package.json` 後建立 tag）；不建置 Windows／Linux 的 GitHub Actions job（release 設定與 provider 已相容各平台，可日後擴充 matrix）；不支援私有 repository 的未認證下載；不改 Developer ID 簽章流程；不移除 x570 `/updates` 端點。

## Decisions

- **Release 設定**：`electron-builder.release.yml` 改為：
  ```yaml
  extends: ./electron-builder.yml
  publish:
    - provider: github
      releaseType: release
  ```
  `releaseType: release` 確保 GitHub Release 建立即發佈，`releases/latest/download` 才會指向它。owner/repo 不硬編碼，由 electron-builder 從 `package.json` `repository` 或 git `origin` 解析；GitHub Actions checkout 的 origin 即為目前 repository。一般 `release:mac/win/linux` 仍加 `--publish never` 只在本機產生產物；新增 `publish:mac` 執行 `electron-builder --config electron-builder.release.yml --mac --arm64 --publish always` 供 CI／本機發佈。
- **GitHub Actions workflow**：`.github/workflows/release-macos.yml` 觸發條件為 `push.tags: v*` 與 `workflow_dispatch`，`permissions: contents: write`，`runs-on: macos-latest`。步驟：checkout（`persist-credentials: false` 保留乾淨 origin URL）、setup-node 22 + npm cache、`npm ci`、標籤事件檢查 `v${package.json.version}` 與 tag 一致、`npm run publish:mac`。環境變數 `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`，並傳入選用 Secrets `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`（未設定時建置未簽章 App，設定的話 electron-builder 自動簽章與公證）。electron-builder 自動上傳 zip、dmg 與 `latest-mac.yml` 至 Release。
- **設定解析**：`UpdateConfigStore.readBundledFeed()` 解析 `app-update.yml`：
  - `provider: generic`（或未指定）沿用 `url` → `source: 'bundled'`。
  - `provider: github` 驗證 `owner`／`repo`（非空、長度 ≤100、符合 `^[A-Za-z0-9][A-Za-z0-9._-]*$`），組成 `https://github.com/<owner>/<repo>/releases/latest/download` → `source: 'github'`。
  - 其他 provider 或欄位無效時忽略此封裝設定。`UpdateFeedSource` 新增 `'github'`。
- **來源優先順序與遷移**：維持 env → `mia-update.json` → 封裝 → 後端 `/updates` → none。例外：若封裝來源為 GitHub 且已儲存的 `mia-update.json` URL 等於目前後端 URL + `/updates`（舊版自動推導/手動填入的 x570 URL），視為舊設定而改用封裝 GitHub 來源；其他已儲存 URL 仍覆蓋封裝來源。此判斷同時避免舊 MBP 使用者升級後仍持續檢查 x570 而錯過 GitHub Release。
- **重新導向**：`ManualFeedEngine.check` 新增 `requestMetadataWithRedirects`，最多 5 次 3xx 重新導向（解析相對 `Location`，僅允許 http/https，超過次數回 `TOO_MANY_REDIRECTS`）；下載端的 `downloadUpdateFile` 既有重新導向上限由 3 提高至 5。electron-updater 內建 HttpExecutor 已支援重新導向，ElectronUpdaterEngine 不需修改。
- **UI 與文件**：`UpdateDialog` 對 `source: 'github'` 顯示封裝內建 GitHub Releases 說明；未設定來源引導與 placeholder 改為 GitHub Releases URL 範例。README 主要章節改為 GitHub Releases 發佈流程（建立公開 repo、推送、修改版本、建立 tag、Actions 自動發佈、舊 0.1.0 先手動下載 0.2.0 一次、簽章 Secrets）；x570 `/updates` 保留為選用手動覆蓋／舊版後備說明。

## Risks / Trade-offs

- [GitHub repo 為私有時 `releases/latest/download` 需認證] → 文件明確要求公開 repo；私有需自行提供可匿名讀取的更新來源或之後擴充 token 機制。
- [舊版 App 尚無 GitHub 重新導向與解析] → 舊 0.1.0 需手動從 GitHub Releases 下載一次；已安裝 0.2.0 後啟動提示與 GitHub 更新才生效（可先發佈 0.3.0 測試提示）。
- [Actions 無簽章憑證時 macOS 更新仍需手動替換 App] → 與目前相同；文件列出加入 Developer ID Secrets 後即可自動替換。
- [tag 與 package.json 版本不一致會產生錯誤 Release] → workflow 在 tag 事件先驗證 `v${version}` 等於 tag，否則失敗不發佈。
- [Actions 建置架構] → workflow 明確傳 `--arm64`；即使 runner 為 x64 macOS，electron-builder 可交叉封裝 arm64 Electron App（無原生編譯相依）。
- [Actions workflow 無法在目前 Linux x570 實際執行] → 以單元測試靜態驗證 workflow 關鍵內容、release 設定與 config 解析；實際首次發佈需在 GitHub 執行並確認 Release assets。
