# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
