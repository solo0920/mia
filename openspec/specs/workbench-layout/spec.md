# workbench-layout Specification

## Purpose

定義 MIA 工作台的視覺結構與互動：左側導覽列（nav）、模組面板（aside）、主工作區（main）與右側可收合的資訊面板（side pane），以及尺寸調整、收合、狀態保存與鍵盤無障礙行為。

## Requirements

### Requirement: 四區版面結構

工作台 SHALL 以單一視窗由左至右呈現四個語意區域：`nav`（模組圖示列）、`aside`（目前模組的次要面板）、`main`（主要工作區）與 `side pane`（互補資訊面板）。四個區域 SHALL 分別使用 `<nav>`、`<aside>`、`<main>` 與具可存取名稱的 `<aside>`（或等效 landmark）元素，且不得互相重疊。

#### Scenario: 桌面寬度版面順序
- **WHEN** 主視窗寬度為 1440px 時載入工作台
- **THEN** 畫面由左至右依序為 nav、aside、main、side pane 四個可見區域，且沒有水平溢出捲軸

#### Scenario: 最小視窗寬度仍可用
- **WHEN** 主視窗縮放至 1024×640
- **THEN** 四個區域仍不重疊，main 寬度至少 400px，aside 與 side pane 不小於各自最小寬度

### Requirement: 左側導覽列

`nav` SHALL 顯示五個模組按鈕：首頁、DICOM、PACS、EEG、設定，每個按鈕具備可存取名稱與圖示，並以 `aria-current` 標示目前模組。啟動時首頁 SHALL 為目前模組；點擊或鍵盤啟用按鈕 SHALL 切換模組。

#### Scenario: 點擊切換模組
- **WHEN** 使用者點擊 nav 中的「EEG」按鈕
- **THEN** EEG 成為目前模組，該按鈕標示 `aria-current`，aside 與 main 更新為 EEG 內容

#### Scenario: 鍵盤啟用模組按鈕
- **WHEN** 焦點位於 nav 的「PACS」按鈕且按下 Enter 或 Space
- **THEN** 目前模組切換為 PACS

### Requirement: 模組面板

`aside` SHALL 依目前模組顯示對應的次要內容與可辨識標題（首頁：無或捷徑摘要；DICOM：Study/Series 樹狀清單；PACS：伺服器選擇與查詢表單；EEG：檔案與通道清單；設定：設定分類）。沒有內容時 SHALL 顯示空狀態提示。`aside` 寬度 SHALL 可拖曳調整（200–420px）並在重新載入後保留。

#### Scenario: 模組面板內容連動
- **WHEN** 使用者依序切換 DICOM、EEG、設定模組
- **THEN** aside 標題與內容依序變為 Study/Series 清單、檔案與通道清單、設定分類清單

#### Scenario: 拖曳調整 aside 寬度
- **WHEN** 使用者拖曳 aside 右側分隔線至 320px 後重新載入應用程式
- **THEN** aside 寬度為 320px；若拖曳超出範圍則限制在 200–420px

#### Scenario: 空狀態提示
- **WHEN** DICOM 模組尚無任何已匯入資料
- **THEN** aside 與 main 顯示匯入 DICOM 的操作引導

### Requirement: 主工作區

`main` SHALL 佔據其餘可用寬度並顯示目前模組的主要內容（首頁、DICOM 檢視器、PACS 查詢/檢視、EEG 波形檢視器、設定表單）。模組切換時各模組 SHALL 保留其既有工作狀態（例如已載入的影像、窗寬窗位、EEG 檔案與時間範圍），切回時無須重新載入。當 side pane 收合時 main SHALL 自動擴展填滿釋放的空間。

#### Scenario: 切換模組後保留狀態
- **WHEN** 使用者在 DICOM 模組載入影像並調整窗寬後切換至 EEG，再切回 DICOM
- **THEN** main 仍顯示同一張影像與相同的窗寬窗位設定

#### Scenario: side pane 收合後 main 擴展
- **WHEN** 使用者收合 side pane
- **THEN** main 寬度增加，填滿 side pane 原本佔用的空間

### Requirement: 右側可收合面板

`side pane` SHALL 顯示與 main 內容相關的互補資訊（例如 DICOM 中繼資料、EEG 錄製資訊與頻譜、PACS 狀態）。使用者 SHALL 能透過工具列切換按鈕或快速鍵（Windows/Linux `Ctrl+B`、macOS `Cmd+B`）收合與展開；切換按鈕 SHALL 以 `aria-expanded` 反映狀態且在收合時仍可操作。展開寬度 SHALL 可拖曳調整（240–480px）並記憶；收合狀態與寬度 SHALL 在重新載入後保留。

#### Scenario: 以切換按鈕收合
- **WHEN** 使用者點擊工具列的 side pane 切換按鈕且面板目前展開
- **THEN** side pane 收合，按鈕 `aria-expanded` 變為 false，main 擴展填滿空間

#### Scenario: 快速鍵切換 side pane
- **WHEN** 使用者在工作台按下 Ctrl+B（macOS 為 Cmd+B）
- **THEN** side pane 在收合與展開之間切換

#### Scenario: 狀態跨重新載入保留
- **WHEN** 使用者收合 side pane 並重新載入應用程式
- **THEN** side pane 維持收合；再次展開時恢復先前記住的寬度

#### Scenario: 拖曳寬度限制
- **WHEN** 使用者拖曳 side pane 左側分隔線超出允許範圍
- **THEN** 寬度被限制在 240–480px 之間

### Requirement: 分隔線與鍵盤無障礙

aside 與 side pane 的分隔線 SHALL 具備 `role="separator"`、`aria-orientation="vertical"`、可存取名稱與 `tabindex="0"`，支援方向鍵調整寬度（每次 16px）。所有互動控制 SHALL 可由鍵盤聚焦並顯示可見焦點樣式。

#### Scenario: 鍵盤調整 aside 寬度
- **WHEN** 焦點位於 aside 分隔線且按下 ArrowLeft
- **THEN** aside 寬度減少 16px 但不小於 200px

#### Scenario: 鍵盤調整 side pane 寬度
- **WHEN** 焦點位於 side pane 分隔線且按下 ArrowRight
- **THEN** side pane 寬度增加 16px 但不超過 480px

#### Scenario: 可見焦點樣式
- **WHEN** 使用者以 Tab 鍵在工作台移動焦點
- **THEN** 目前聚焦的控制項顯示與背景對比明顯的外框樣式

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
