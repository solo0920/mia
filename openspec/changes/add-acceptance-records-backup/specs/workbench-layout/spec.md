# Spec Delta

## MODIFIED Requirements

### Requirement: 左側導覽列

`nav` SHALL 顯示各模組按鈕（OpenSpec、驗收、驗收記錄、首頁、DICOM、PACS、資料下載、資料庫、EEG、PyTorch、設定；帳號與設定固定於底部），每個按鈕具備可存取名稱與圖示，並以 `aria-current` 標示目前模組。啟動時 OpenSpec SHALL 為目前模組；點擊或鍵盤啟用按鈕 SHALL 切換模組。

#### Scenario: 點擊切換模組
- **WHEN** 使用者點擊 nav 中的「EEG」或「PyTorch」按鈕
- **THEN** 該模組成為目前模組，該按鈕標示 `aria-current`，aside、main 與 side pane 更新為對應內容

#### Scenario: 鍵盤啟用模組按鈕
- **WHEN** 焦點位於 nav 的「PACS」按鈕且按下 Enter 或 Space
- **THEN** 目前模組切換為 PACS

### Requirement: 模組面板

`aside` SHALL 依目前模組顯示對應的次要內容與可辨識標題（首頁：無或捷徑摘要；DICOM：Study/Series 樹狀清單；PACS：伺服器選擇與查詢表單；EEG：檔案與通道清單；PyTorch：各模型製作記錄；驗收：change 選擇器與驗收項目清單；驗收記錄：已備份 change 與驗收項目清單；設定：設定分類）。沒有內容時 SHALL 顯示空狀態提示。`aside` 寬度 SHALL 可拖曳調整（200–420px）並在重新載入後保留。

#### Scenario: 模組面板內容連動
- **WHEN** 使用者依序切換 DICOM、EEG、PyTorch、設定模組
- **THEN** aside 標題與內容依序變為 Study/Series 清單、檔案與通道清單、模型製作記錄、設定分類清單

#### Scenario: 拖曳調整 aside 寬度
- **WHEN** 使用者拖曳 aside 右側分隔線至 320px 後重新載入應用程式
- **THEN** aside 寬度為 320px；若拖曳超出範圍則限制在 200–420px

#### Scenario: 空狀態提示
- **WHEN** DICOM 模組尚無任何已匯入資料
- **THEN** aside 與 main 顯示匯入 DICOM 的操作引導
