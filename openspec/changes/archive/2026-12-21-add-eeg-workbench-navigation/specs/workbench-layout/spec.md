# Spec Delta

## MODIFIED Requirements

### Requirement: 左側導覽按鈕工具提示

`nav` 的六個模組按鈕 SHALL 各自具備自訂工具提示（`role="tooltip"`），於滑鼠移入或鍵盤聚焦後延遲 100ms 顯示，並以 `aria-describedby` 關聯；內容 SHALL 說明各按鈕頁面功能（首頁、DICOM、PACS、EEG、OpenSpec、設定）。工具提示 SHALL 於未滿 100ms 前保持隱藏，滑鼠移出、失焦或按 Escape 時立即隱藏並移除 `aria-describedby`。同一時間最多顯示一個，MUST NOT 攔截滑鼠事件或改變按鈕可存取名稱；按鈕 MUST NOT 以原生 `title` 作為提示來源。

#### Scenario: 滑鼠移入 100ms 後顯示
- **WHEN** 使用者將滑鼠移入 nav 的「EEG」按鈕並等待 100ms
- **THEN** 未滿 100ms 時不顯示工具提示；滿 100ms 後顯示「EEG：檔案檢視、即時串流（模擬資料）與分析功能」，且按鈕的 `aria-describedby` 指向該工具提示

#### Scenario: 鍵盤聚焦與 Escape 關閉
- **WHEN** 使用者以鍵盤聚焦 nav 的「設定」按鈕並等待 100ms，接著按下 Escape
- **THEN** 100ms 後顯示設定頁面說明工具提示；按下 Escape 後工具提示立即隱藏、`aria-describedby` 移除且目前模組不變

#### Scenario: 移出或失焦立即隱藏
- **WHEN** 工具提示顯示中（包含點擊按鈕後按鈕仍保有焦點的情況），滑鼠移出按鈕或按鈕失焦
- **THEN** 工具提示立即隱藏且 `aria-describedby` 移除，不因按鈕仍保有焦點而持續顯示

#### Scenario: 延遲期間離開取消顯示
- **WHEN** 按鈕觸發後未滿 100ms 即移出或失焦
- **THEN** 工具提示不會顯示
