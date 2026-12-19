# Proposal

## Why

v0.2.1 DMG 已將視窗由 540×380 縮為 540×300、圖示上移至 y=143，但實際在 macOS 開啟時上方空白仍偏大、圖示仍偏低。使用者要求上方空白再縮小一半，讓拖曳圖示明顯上移並維持視覺平衡。

## What Changes

- 將 `build/background.png` 改為 540×220：以原背景均勻底色重新配置，將中央拖曳箭頭中心移至 y=92（原 540×300 背景下箭頭中心 y=143），並補上 72 DPI 中繼資料。
- `electron-builder.yml` 的 `dmg.contents` 兩個圖示座標由 `(130,143)`／`(410,143)` 改為 `(130,92)`／`(410,92)`；圖示上緣距視窗頂端由 103px 縮為 52px（約一半）。
- 版本提昇為 `0.2.2` 並透過既有 GitHub Actions 發佈，同時更新 x570 `/updates` 後備來源至 0.2.2，讓尚未替換的舊版 App 也能取得最新檔。
- 更新 `tests/unit/dmg-layout.test.ts` 與 README；OpenSpec 主規格同步新的 DMG 版面尺寸與座標。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities

- `app-update`: 修改 macOS DMG 安裝視窗版面需求為 540×220、圖示與 Applications 連結位於 `(130,92)`／`(410,92)`。

## Impact

- 影響檔案：`build/background.png`、`electron-builder.yml`、`package.json`、`package-lock.json`、`tests/unit/dmg-layout.test.ts`、`README.md`。
- 發佈：新標籤 `v0.2.2`；x570 `updates/` 覆蓋為 0.2.2 的 `latest-mac.yml` 與 zip。
