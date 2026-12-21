# global-search Specification

## Purpose

定義 MIA 工作台頂部的全域 fuzzy 搜尋（參考 VS Code 標題列搜尋框）：可搜尋頁面、功能動作、設定項目與專案相關文件檔名，並以鍵盤或滑鼠快速執行或開啟結果。

## Requirements

### Requirement: 頂部全域 fuzzy 搜尋輸入框

應用程式最上方 SHALL 提供全域搜尋輸入框（`role="combobox"`、可存取名稱「全域搜尋」、`aria-controls` 指向結果清單、`aria-expanded` 與 `aria-activedescendant` 同步），位於高度 36px 的非語意頂部列（`window-drag-region`）中央。搜尋 SHALL 採用不分大小寫、支援中文與英數的 fuzzy 子序列比對（完全子字串優先、其次依字元邊界與連續程度排序），並支援以空白分隔的多關鍵字查詢；空白查詢 SHALL 顯示可用項目清單，無結果時 SHALL 顯示「找不到符合的結果」。

#### Scenario: 聚焦顯示結果清單
- **WHEN** 使用者聚焦頂部搜尋輸入框且尚未輸入文字
- **THEN** 顯示 `role="listbox"` 的「搜尋結果」清單，包含頁面、設定、功能與專案文件項目

#### Scenario: Fuzzy 子序列比對
- **WHEN** 使用者輸入「dcm」
- **THEN** 結果包含「DICOM 影像檢視」頁面，且完全符合或較高分的項目排序在前

#### Scenario: 無符合結果
- **WHEN** 使用者輸入無法比對任何頁面、設定、功能或專案文件的文字
- **THEN** 結果清單顯示「找不到符合的結果」

### Requirement: 可搜尋頁面、功能、設定與專案文件

搜尋索引 SHALL 包含：五個模組頁面（首頁、DICOM、PACS、EEG、設定）、設定分類與設定欄位（一般設定／PACS 逾時／EEG 預設時間視窗、EEG 引擎設定／Python 解譯器路徑、遠端後端設定／Backend URL／API Token、關於與診斷、更新來源）、功能動作（開啟 DICOM 檔案／資料夾、開啟 EEG 檔案、切換右側面板、切換開發者工具、重新載入、檢查更新、關於 MIA Workstation）以及專案相關文件（`README.md`、`updates/README.md`、`openspec/specs/**/*.md` 等）。每筆結果 SHALL 顯示類型標籤（頁面／設定／功能／文件）、標題與說明或檔案路徑。

#### Scenario: 搜尋設定
- **WHEN** 使用者輸入「遠端後端」
- **THEN** 結果顯示「遠端後端設定」等設定項目，點擊後切換至設定模組的遠端後端分類

#### Scenario: 搜尋功能動作
- **WHEN** 使用者輸入「右側面板」並點擊「切換右側面板」
- **THEN** 右側面板收合或展開，搜尋框清空並關閉結果清單

#### Scenario: 顯示專案文件檔名
- **WHEN** 使用者輸入「workbench」或「readme」
- **THEN** 結果清單顯示符合的專案文件標題（檔名）與相對路徑，例如 `spec.md`／`openspec/specs/workbench-layout/spec.md`、`README.md`

#### Scenario: 開啟專案文件
- **WHEN** 使用者點擊某筆專案文件結果
- **THEN** 主程序以系統預設應用程式開啟該文件，成功後顯示「已開啟〈檔名〉」通知；找不到或開啟失敗時顯示錯誤通知

### Requirement: 搜尋結果操作與鍵盤導覽

搜尋結果清單 SHALL 支援滑鼠點擊、`ArrowDown`／`ArrowUp` 迴圈移動選取項目、`Enter` 執行目前選取項目、`Escape` 關閉結果清單（再次按 `Escape` 清除並失焦）；點擊清單外部使輸入框失焦時 SHALL 關閉結果清單。執行任何結果後 SHALL 清空查詢、關閉清單並讓輸入框失焦。

#### Scenario: 鍵盤選取與執行
- **WHEN** 結果清單開啟且輸入框聚焦時按下 ArrowDown、ArrowUp 或 Enter
- **THEN** `aria-selected` 與 `aria-activedescendant` 同步更新目前選取項目，按 Enter 執行該項目

#### Scenario: Escape 關閉
- **WHEN** 結果清單開啟時按下 Escape
- **THEN** 結果清單關閉且查詢文字保留；再按一次 Escape 則清空查詢並讓輸入框失焦

### Requirement: 專案文件清單 IPC 與封裝

主程序 SHALL 透過 allowlist IPC（`app:list-project-docs`、`app:open-project-doc`）提供專案文件清單與開啟功能，僅回傳相對於文件根目錄的 POSIX 路徑與檔名，並 SHALL 拒絕路徑穿越（`..`）、絕對路徑或不在清單中的檔案。開發模式文件根目錄為專案目錄；封裝版本 SHALL 將 `README.md`、`updates/README.md` 與 `openspec/specs` 複製到 `resources/docs/` 作為文件根目錄。

#### Scenario: 列出專案文件
- **WHEN** 渲染端呼叫 `app.listProjectDocs()`
- **THEN** 回傳 `README.md`、`updates/README.md` 與 `openspec/specs/**` 下的文件相對於文件根目錄的路徑與檔名，並忽略非文件副檔名與其他目錄

#### Scenario: 拒絕不安全路徑
- **WHEN** 渲染端以 `../outside.md`、`/etc/passwd` 或不在清單中的檔案路徑呼叫開啟文件
- **THEN** 主程序拒絕開啟並回傳錯誤，不存取文件根目錄以外的檔案

#### Scenario: 封裝版本文件可用
- **WHEN** 封裝後的應用程式啟動並執行全域搜尋
- **THEN** `resources/docs/` 內的文件可被列出並由搜尋結果開啟
