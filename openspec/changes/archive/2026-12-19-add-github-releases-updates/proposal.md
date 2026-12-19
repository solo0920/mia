# Proposal

## Why

目前 MIA 的更新來源預設依賴自架靜態目錄（x570 後端 `/updates` 或 `MIA_UPDATE_FEED_URL`）。每次發佈 macOS 新版本都必須在 MBP 本機建置、再把 `latest-mac.yml` 與安裝檔上傳到 x570；x570 是 Linux 主機，無法自行產出 macOS App。使用者已選擇以 **GitHub Releases** 作為主要更新來源：由 GitHub Actions 的 macOS runner 自動建置 macOS 安裝檔並發佈到 GitHub Releases，App 直接向 GitHub Releases 檢查與下載更新，不再需要 Tailscale／SSH 上傳到 x570。

## What Changes

- `electron-builder.release.yml` 的 publish provider 由 generic 改為 **GitHub**（`provider: github`、`releaseType: release`），套件封裝時產生含 `provider: github`、`owner`、`repo` 的 `resources/app-update.yml`；`npm run release:*` 仍可本機產生產物，新增 `npm run publish:mac` 供本機或 CI 直接發佈 GitHub Release。
- 新增 `.github/workflows/release-macos.yml`：推送 `v*` 標籤或手動觸發時，在 GitHub macOS runner 上以 Node 22 建置 macOS arm64，透過 `GITHUB_TOKEN` 自動建立 GitHub Release 並上傳 `latest-mac.yml`、zip、dmg；支援選用 Developer ID 簽章與公證 Secrets。
- `UpdateConfigStore` 解析封裝內 `app-update.yml` 新增 `provider: github`（`owner`/`repo`）支援，轉換為標準更新來源 URL `https://github.com/<owner>/<repo>/releases/latest/download`（`source: "github"`）；既有 generic、環境變數與手動 URL 設定維持相容。
- 若封裝為 GitHub 來源，舊版儲存在 `mia-update.json` 的 `<已設定後端 URL>/updates`（x570 舊自動來源）SHALL 被視為舊設定而讓封裝 GitHub 來源生效，避免升級後仍指向 x570；其他自訂 URL 仍可覆蓋。
- `ManualFeedEngine` 取得 `latest*.yml` 中繼資料時支援 HTTP 重新導向（最多 5 次），讓 `releases/latest/download/latest-mac.yml`（GitHub 302 導向 release asset）可正常檢查；安裝檔下載維持既有重新導向與 sha512 驗證。
- 更新對話框顯示 GitHub Releases 封裝來源說明與新的來源 URL 範例；README、`updates/README.md` 改以 GitHub Releases 為主要發佈流程，保留 x570 `/updates` 作為選用自架 generic 後備來源說明。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities

- `app-update`: 更新來源解析新增封裝 `app-update.yml` 的 GitHub provider、舊 x570 儲存設定遷移、中繼資料重新導向、GitHub provider release 設定、GitHub Actions 自動發佈 workflow 與文件。

## Impact

- 影響檔案：`electron-builder.release.yml`、`package.json`、`.github/workflows/release-macos.yml`、`src/shared/types.ts`、`src/main/update/config-store.ts`、`src/main/update/manual-engine.ts`、`src/main/update/update-service.ts`、`src/renderer/src/components/UpdateDialog.tsx`、`tests/unit/update-config.test.ts`、`tests/unit/update-manual-engine.test.ts`、`tests/unit/update-release-config.test.ts`、`tests/renderer/update.test.tsx`、`README.md`、`updates/README.md`。
- 網路：App 更新檢查與下載改連 `https://github.com/<owner>/<repo>/releases/latest/download`（公開 repository）；不需 x570 8787 或 Tailscale 即可更新。既有 FastAPI `/updates/{filename}` 與 x570 掛載維持不變，作為選用 generic 來源。
- 部署：GitHub repository 需為公開（未認證下載）並設定遠端 `origin`（或 `package.json` `repository`）供 electron-builder 解析 `owner`/`repo`；舊版 0.1.0／未含 GitHub 來源的 App 需先從 GitHub Releases 手動下載安裝一次 0.2.0，之後版本即可自動檢查提示。
