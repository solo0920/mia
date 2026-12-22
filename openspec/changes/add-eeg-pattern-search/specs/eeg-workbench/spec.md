# Spec Delta

## ADDED Requirements

### Requirement: Pattern 搜尋共用狀態與跨模組一致性

Library 預覽、Picker 與 EEG 工作台 SHALL 共用同一份 EEG pattern 搜尋狀態與快取，且 MUST NOT 新增工作台根層頁籤或重複分析入口。兩處行為 MUST 一致：六個按鈕皆顯示候選數量與實驗性標記；Library 搜尋後進入 EEG 工作台 MUST 沿用已完成的同內容快取。搜尋狀態 MUST 以 `searchId`、`fileId`、`dataFingerprint`、均一參數 key 與競爭保護避免舊結果覆蓋新檔案。

#### Scenario: Library 與 EEG 工作台狀態一致
- **WHEN** 使用者在 Library 預覽對目前 EEG 檔案啟動搜尋，之後切換至 EEG 工作台
- **THEN** 兩處顯示相同的六個按鈕、候選數量、實驗性標記與目前選取候選，且不重複啟動搜尋

#### Scenario: Picker 等待載入時停用搜尋
- **WHEN** Picker 選取的 EEG 檔案尚未完成載入或 active EEG 與檔案不符
- **THEN** pattern 搜尋按鈕停用或顯示等待狀態，不送出搜尋請求

#### Scenario: 切換檔案取消或丟棄舊搜尋
- **WHEN** 搜尋進行中使用者切換 Library 預覽或 EEG 工作台的檔案
- **THEN** 舊搜尋被取消或結果被丟棄，不更新新檔案的按鈕計數與選取狀態

#### Scenario: 切換檔案後立即搜尋新檔
- **WHEN** 搜尋進行中使用者切換檔案並在新檔按 pattern 按鈕
- **THEN** 舊搜尋取消／丟棄且新搜尋立即排入或啟動，不等待舊搜尋完成或套用舊結果

#### Scenario: Library 內嵌預覽維持基本 Viewer
- **WHEN** 使用者在 Library 預覽使用 pattern 搜尋
- **THEN** 仍維持既有基本 EEG 預覽，不出現工作台根層頁籤、即時串流面板或分析控制，也不切離 Library 模組

#### Scenario: 不新增重複分析入口
- **WHEN** 搜尋按鈕顯示於 EEG 工作台
- **THEN** 工作台根層仍僅有檔案檢視與即時串流，分析入口仍只位於檔案檢視內，不新增第三個根層頁籤或重複按鈕
