# Proposal

## Why

macOS 的 `MIA-Workstation-<version>-arm64.dmg` 目前使用 electron-builder 預設背景（540×380）與預設圖示座標（y=220），開啟後視窗上半部留白過多、拖曳圖示偏下，未在視窗中垂直置中。使用者希望縮小上方空間，讓 App 圖示與「Applications」連結上下置中。

## What Changes

- 新增 `build/background.png`（540×300）：由 electron-builder 預設 540×380 背景裁切上方 80px，保留原有淺灰底色與中央拖曳箭頭，箭頭恰好位於新視窗垂直中心附近。
- `electron-builder.yml` 新增 `dmg.contents`：App 圖示位於 `(130, 143)`、`/Applications` 連結位於 `(410, 143)`，水平對稱並與箭頭、視窗垂直置中對齊；`dmg` 視窗尺寸由 540×300 背景圖決定。
- 版本號提昇為 `0.2.1`（`package.json`、`package-lock.json`），發佈新 GitHub Release，讓已安裝 0.2.0 的 App 可透過啟動更新提示取得新版 DMG。
- 新增 `tests/unit/dmg-layout.test.ts` 驗證背景 PNG 尺寸（540×300）、`dmg.contents` 座標與置中對稱；README 補充 DMG 版面說明。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities

- `app-update`: 新增 macOS DMG 安裝視窗版面需求（540×300、圖示與 Applications 連結垂直置中、水平對稱）。

## Impact

- 影響檔案：`build/background.png`、`electron-builder.yml`、`package.json`、`package-lock.json`、`tests/unit/dmg-layout.test.ts`、`README.md`。
- 不影響既有更新來源解析、GitHub Actions workflow、App 執行期程式或 x570 後端。
- 發佈：建立 `v0.2.1` 標籤觸發 GitHub Actions 重新建置並發佈新的 macOS dmg／zip，不需在 MBP 手動建置。
