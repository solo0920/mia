# Spec Delta

## ADDED Requirements

### Requirement: 無頂部標題列與底部工具列
應用程式視窗 SHALL NOT 顯示獨立頂部標題列（`<header>`）；`Inspect` 按鈕與「切換右側面板」按鈕 SHALL 位於底部狀態列內的 `role="toolbar"` 群組，保留可存取名稱、`aria-pressed`／`aria-expanded` 狀態同步與鍵盤操作；四區 landmark 與 main 空間計算維持不變。

#### Scenario: 無頂部 header
- **WHEN** 開啟應用程式
- **THEN** DOM 中沒有 `<header>`／`.title-bar` 元素，頁面最上方直接進入工作台版面

#### Scenario: 底部工具列控制
- **WHEN** 檢視底部狀態列
- **THEN** 存在 `role="toolbar"` 的「工作台工具列」，內含 `Inspect` 與「切換右側面板」按鈕且具可存取名稱

#### Scenario: 狀態同步與操作
- **WHEN** 使用者點擊 Inspect、由 DevTools 外部開關，或點擊／以 Ctrl/Cmd+B 切換右側面板
- **THEN** 工具列按鈕的 `aria-pressed`／`aria-expanded` 同步更新且收合時仍可操作

#### Scenario: 鍵盤與焦點
- **WHEN** 使用 Tab 聚焦底部工具列按鈕
- **THEN** 顯示可見焦點樣式並可以 Enter／Space 操作
