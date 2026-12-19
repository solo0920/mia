# Spec Delta

## MODIFIED Requirements

### Requirement: 設定頁面
設定模組 SHALL 在 aside 顯示設定分類（一般、EEG 引擎、遠端後端、關於），main 顯示對應表單與即時驗證訊息，side pane 顯示目前生效設定摘要（含遠端後端 URL 與 Token 狀態）與環境資訊。「一般」表單 SHALL 包含 PACS 逾時（毫秒）與 EEG 預設時間視窗（秒）欄位，以及「儲存」、「還原」與「重設為預設值」控制。儲存成功或失敗 SHALL 顯示明確回饋。

#### Scenario: 分類切換
- **WHEN** 使用者在 aside 點選「EEG 引擎」分類
- **THEN** main 顯示 Python 解譯器路徑欄位、引擎狀態與「測試引擎」按鈕

#### Scenario: 遠端後端分類
- **WHEN** 使用者在 aside 點選「遠端後端」分類
- **THEN** main 顯示 Backend URL、API Token、「儲存」、「還原」與「測試連線」控制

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
