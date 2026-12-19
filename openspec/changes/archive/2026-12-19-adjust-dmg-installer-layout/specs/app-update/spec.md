# Spec Delta

## ADDED Requirements

### Requirement: macOS DMG 安裝視窗版面
macOS DMG 安裝視窗 SHALL 使用 `build/background.png` 作為 540×300 背景，應用程式圖示與 `/Applications` 連結 SHALL 位於 `(130, 143)` 與 `(410, 143)`，水平對稱且垂直置中，並保留拖曳箭頭與圖示文字不被裁切。

#### Scenario: 視窗尺寸與置中
- **WHEN** 在 macOS 開啟 `MIA-Workstation-<version>-arm64.dmg`
- **THEN** Finder 視窗內容為 540×300，上方留白較預設 540×380 減少，App 圖示與 Applications 連結垂直置中且水平對稱

#### Scenario: 設定與背景資產
- **WHEN** 檢視 `electron-builder.yml`、`build/background.png` 與單元測試
- **THEN** `dmg.contents` 為 `(130,143)` file 與 `(410,143)` link `/Applications`，PNG 尺寸為 540×300，且測試驗證座標對稱與垂直置中
