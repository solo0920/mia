# Spec Delta

## MODIFIED Requirements

### Requirement: macOS DMG 安裝視窗版面
macOS DMG 安裝視窗 SHALL 使用 `build/background.png` 作為 540×220 背景，應用程式圖示與 `/Applications` 連結 SHALL 位於 `(130, 92)` 與 `(410, 92)`，水平對稱、上方留白約為 52px（約前版一半），並保留拖曳箭頭與圖示文字不被裁切。

#### Scenario: 視窗尺寸與置中
- **WHEN** 在 macOS 開啟 `MIA-Workstation-<version>-arm64.dmg`
- **THEN** Finder 視窗內容為 540×220，App 圖示與 Applications 連結水平對稱、圖示上緣距視窗頂端約 52px，且文字完整顯示不被裁切

#### Scenario: 設定與背景資產
- **WHEN** 檢視 `electron-builder.yml`、`build/background.png` 與單元測試
- **THEN** `dmg.contents` 為 `(130,92)` file 與 `(410,92)` link `/Applications`，PNG 尺寸為 540×220，且測試驗證座標對稱與上方空白約 52px
