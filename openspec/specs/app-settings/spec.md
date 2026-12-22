# app-settings Specification

## Purpose

定義 MIA 的設定管理與設定頁面：集中管理影響應用程式行為的選項、驗證規則、持久化與預設值，並提供 EEG 引擎測試與版本環境資訊。

## Requirements

### Requirement: 應用程式設定儲存與預設值

應用程式 SHALL 將設定以 JSON 儲存於平台慣用的使用者資料目錄（Windows `%APPDATA%`、macOS Application Support、Linux `~/.config` 下的應用程式目錄）。設定 SHALL 包含 `pythonPath`（可為 null）、`pacsTimeoutMs`（1000–120000，預設 10000）與 `eegDefaultWindowSec`（1–60，預設 10）。寫入 SHALL 先寫入暫存檔再原子替換；設定檔損毀時 SHALL 備份原檔、以預設值啟動並顯示警示。

#### Scenario: 首次啟動套用預設值
- **WHEN** 應用程式啟動且使用者資料目錄沒有設定檔
- **THEN** 生效設定為 `pythonPath=null`、`pacsTimeoutMs=10000`、`eegDefaultWindowSec=10`

#### Scenario: 修改設定後持久化
- **WHEN** 使用者儲存合法的 `pacsTimeoutMs=20000`
- **THEN** 設定檔被原子更新，重新啟動後仍為 20000，且新值套用至後續 PACS 請求逾時

#### Scenario: 設定檔損毀時復原
- **WHEN** 設定檔內容不是合法 JSON
- **THEN** 原檔被備份為 `.bak`、應用程式以預設值啟動，並在設定頁顯示警示訊息

#### Scenario: 拒絕超出範圍的值
- **WHEN** 儲存 `pacsTimeoutMs=50` 或 `eegDefaultWindowSec=120`
- **THEN** 儲存被拒絕並回傳欄位驗證錯誤，已持久化的設定值不變

### Requirement: 設定頁面

設定模組 SHALL 在 aside 顯示設定分類（一般、EEG 引擎、遠端後端、PyTorch 主題、資料集、資料來源、關於），main 顯示對應表單與即時驗證訊息，side pane 顯示目前生效設定摘要（含遠端後端 URL、Token 狀態與目前 PyTorch 語法主題）與環境資訊。「一般」表單 SHALL 包含 PACS 逾時（毫秒）與 EEG 預設時間視窗（秒）欄位，以及「儲存」、「還原」與「重設為預設值」控制，儲存成功或失敗 SHALL 顯示明確回饋。「資料集」分類 SHALL 顯示後端 gate 狀態、預設資料位置（workspace、runtime 資料根目錄、manifest／approval 目錄與 T0 範例 EEG 路徑），並提供開啟 runtime 資料根目錄的控制；預設為 `<workspace>/var/mia-data`，可用 `MIA_DATA_ROOT` 覆寫。

#### Scenario: 分類切換
- **WHEN** 使用者在 aside 點選「EEG 引擎」分類
- **THEN** main 顯示 Python 解譯器路徑欄位、引擎狀態與「測試引擎」按鈕

#### Scenario: 遠端後端分類
- **WHEN** 使用者在 aside 點選「遠端後端」分類
- **THEN** main 顯示 Backend URL、API Token、「儲存」、「還原」與「測試連線」控制

#### Scenario: 資料集分類顯示預設資料位置
- **WHEN** 使用者在 aside 點選「資料集」分類
- **THEN** main 顯示目前 workspace、runtime 資料根目錄、manifest／approval 目錄與 T0 範例 EEG 路徑，並提供「在 Finder 顯示」開啟 runtime 資料根目錄

#### Scenario: 儲存成功
- **WHEN** 使用者輸入合法的 `pacsTimeoutMs` 並點擊「儲存」
- **THEN** 顯示儲存成功回饋，設定被持久化且未儲存變更標記清除

#### Scenario: 欄位驗證錯誤
- **WHEN** 使用者在 `pacsTimeoutMs` 輸入 50
- **THEN** 欄位旁顯示允許範圍的錯誤訊息，「儲存」被停用或拒絕，已儲存值不變

#### Scenario: 未儲存草稿
- **WHEN** 使用者修改欄位後尚未儲存並切換至其他分類再切回
- **THEN** 草稿內容仍保留，且介面標示有未儲存變更；點擊「還原」可回到已儲存值

#### Scenario: 重設為預設值
- **WHEN** 使用者點擊「重設為預設值」並確認
- **THEN** 一般設定回復為預設值並立即持久化，表單同步更新

### Requirement: EEG 引擎設定與測試

設定頁 SHALL 顯示目前解析到的 Python 解譯器路徑、引擎狀態（未啟動、就緒、重新連線中、不可用）與 MNE 版本（就緒時），並提供「測試引擎」按鈕驗證已儲存的 Python 路徑設定。儲存新的 `pythonPath` 且目前引擎正在執行時，應用程式 SHALL 以新解譯器重新啟動引擎並反映結果。

#### Scenario: 顯示引擎狀態
- **WHEN** 開啟「EEG 引擎」分類且引擎尚未啟動
- **THEN** 顯示狀態「未啟動」與目前解析到的解譯器候選路徑

#### Scenario: 測試引擎成功
- **WHEN** 使用者點擊「測試引擎」且解析到的 Python 具備 MNE
- **THEN** 顯示測試成功與 Python、MNE 版本

#### Scenario: 測試引擎失敗
- **WHEN** 使用者將 `pythonPath` 設為無效執行檔並儲存後測試
- **THEN** 顯示測試失敗與可讀原因，其他設定仍可操作

#### Scenario: 儲存新路徑重啟引擎
- **WHEN** 引擎執行中且使用者儲存指向另一個有效 Python 的 `pythonPath`
- **THEN** 主程序關閉舊 sidecar、以新解譯器啟動新 sidecar，狀態更新為就緒

### Requirement: 關於與環境資訊

「關於」分類 SHALL 顯示應用程式名稱與版本、Electron、Chromium、Node.js 版本、作業系統平台與架構、使用者資料目錄路徑，並提供「複製診斷資訊」按鈕將上述資訊以文字複製到系統剪貼簿且顯示複製成功回饋。

#### Scenario: 顯示版本資訊
- **WHEN** 使用者開啟「關於」分類
- **THEN** 介面顯示 app 版本、Electron、Chromium、Node 版本、平台/架構與使用者資料目錄路徑

#### Scenario: 複製診斷資訊
- **WHEN** 使用者點擊「複製診斷資訊」
- **THEN** 系統剪貼簿內容包含應用程式與 Electron/Chromium/Node 版本及平台資訊，介面顯示已複製回饋

### Requirement: 關於對話框與選單入口
原生選單「說明 → 關於 MIA Workstation」與 macOS 應用程式選單「關於 MIA Workstation」SHALL 直接開啟 `role="dialog"` 且 `aria-modal="true"` 的關於對話框，不切換目前模組或設定分類。對話框 SHALL 顯示應用程式名稱、版本、Electron、Chromium、Node.js、平台、架構與使用者資料目錄，提供「複製診斷資訊」按鈕與關閉控制，並支援 Escape 關閉。

#### Scenario: 選單直接開啟關於對話框
- **WHEN** 使用者在首頁或其他模組點選「說明 → 關於 MIA Workstation」
- **THEN** 直接開啟「關於 MIA Workstation」模態對話框，目前模組保持不變

#### Scenario: 關於資訊與複製診斷資訊
- **WHEN** 關於對話框開啟
- **THEN** 顯示應用程式版本、Electron、Chromium、Node.js、平台、架構與使用者資料目錄；點擊「複製診斷資訊」後剪貼簿包含上述文字並顯示已複製回饋

#### Scenario: 關閉對話框
- **WHEN** 使用者點擊關閉按鈕或按下 Escape
- **THEN** 關於對話框關閉，原先模組與設定分類維持不變

#### Scenario: macOS 應用程式選單
- **WHEN** 使用者在 macOS 應用程式選單點選「關於 MIA Workstation」
- **THEN** 開啟同一個關於模態對話框

#### Scenario: 設定頁關於分類保留
- **WHEN** 使用者進入「設定 → 關於」
- **THEN** 仍顯示與對話框一致的版本／環境資訊與複製診斷資訊功能

### Requirement: PyTorch 主題設定分類

設定模組的 aside SHALL 提供「PyTorch 主題」分類，main SHALL 顯示 PyTorch 語法高亮主題選擇（內建 Dark+／Light+ 與匯入的 VS Code 主題）、「匯入 VS Code 主題…」按鈕、目前主題摘要與語法高亮預覽；主題狀態 SHALL 與 PyTorch 模組共用並即時套用，side pane 的目前生效設定摘要 SHALL 顯示目前主題名稱。PyTorch 模組 main MUST NOT 再顯示主題選擇器或匯入按鈕，僅提示主題設定已移至設定。

#### Scenario: 切換與匯入主題
- **WHEN** 使用者在「設定 → PyTorch 主題」將主題改為 Light+ 或匯入合法的 VS Code 主題 JSON／JSONC
- **THEN** 設定頁即時顯示主題名稱與預覽，side pane 的「PyTorch 語法主題」同步更新，回到 PyTorch 模組時原始碼區套用相同主題

#### Scenario: 主題匯入錯誤
- **WHEN** 使用者在 PyTorch 主題分類匯入格式無效的 VS Code 主題檔
- **THEN** main 顯示可讀錯誤訊息並維持原本選取的主題

#### Scenario: PyTorch main 不含主題控制
- **WHEN** 使用者開啟 PyTorch 模組的模型原始碼模式
- **THEN** main 不顯示語法主題下拉或 VS Code 主題匯入按鈕，僅提示主題設定已移至「設定 → PyTorch 主題」
