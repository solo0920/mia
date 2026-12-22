# Spec Delta

## MODIFIED Requirements

### Requirement: 左側導覽列

`nav` SHALL 顯示各模組按鈕（OpenSpec、驗收、首頁、DICOM、PACS、資料下載、資料庫、EEG、PyTorch、設定；帳號與設定固定於底部），每個按鈕具備可存取名稱與圖示，並以 `aria-current` 標示目前模組。啟動時 OpenSpec SHALL 為目前模組；點擊或鍵盤啟用按鈕 SHALL 切換模組。

#### Scenario: 點擊切換模組
- **WHEN** 使用者點擊 nav 中的「EEG」或「PyTorch」按鈕
- **THEN** 該模組成為目前模組，該按鈕標示 `aria-current`，aside、main 與 side pane 更新為對應內容

#### Scenario: 鍵盤啟用模組按鈕
- **WHEN** 焦點位於 nav 的「PACS」按鈕且按下 Enter 或 Space
- **THEN** 目前模組切換為 PACS

### Requirement: 左側導覽按鈕工具提示

`nav` 的模組按鈕 SHALL 各自具備自訂工具提示（`role="tooltip"`），於滑鼠移入或鍵盤聚焦後延遲 100ms 顯示，並以 `aria-describedby` 關聯；內容 SHALL 說明各按鈕頁面功能（含「PyTorch：檢視各模型製作記錄、模型原始碼與模型概要」）。工具提示 SHALL 於未滿 100ms 前保持隱藏，滑鼠移出、失焦或按 Escape 時立即隱藏並移除 `aria-describedby`。同一時間最多顯示一個，MUST NOT 攔截滑鼠事件或改變按鈕可存取名稱；按鈕 MUST NOT 以原生 `title` 作為提示來源。

#### Scenario: 滑鼠移入 100ms 後顯示
- **WHEN** 使用者將滑鼠移入 nav 的「EEG」按鈕並等待 100ms
- **THEN** 未滿 100ms 時不顯示工具提示；滿 100ms 後顯示「EEG：檔案檢視、即時串流（模擬資料）與分析功能」，且按鈕的 `aria-describedby` 指向該工具提示

#### Scenario: PyTorch 工具提示
- **WHEN** 使用者將滑鼠移入或鍵盤聚焦 nav 的「PyTorch」按鈕並等待 100ms
- **THEN** 顯示「PyTorch：檢視各模型製作記錄、模型原始碼與模型概要」工具提示

#### Scenario: 鍵盤聚焦與 Escape 關閉
- **WHEN** 使用者以鍵盤聚焦 nav 的「設定」按鈕並等待 100ms，接著按下 Escape
- **THEN** 100ms 後顯示設定頁面說明工具提示；按下 Escape 後工具提示立即隱藏、`aria-describedby` 移除且目前模組不變

#### Scenario: 移出或失焦立即隱藏
- **WHEN** 工具提示顯示中（包含點擊按鈕後按鈕仍保有焦點的情況），滑鼠移出按鈕或按鈕失焦
- **THEN** 工具提示立即隱藏且 `aria-describedby` 移除，不因按鈕仍保有焦點而持續顯示

#### Scenario: 延遲期間離開取消顯示
- **WHEN** 按鈕觸發後未滿 100ms 即移出或失焦
- **THEN** 工具提示不會顯示

### Requirement: 模組面板

`aside` SHALL 依目前模組顯示對應的次要內容與可辨識標題（首頁：無或捷徑摘要；DICOM：Study/Series 樹狀清單；PACS：伺服器選擇與查詢表單；EEG：檔案與通道清單；PyTorch：各模型製作記錄；設定：設定分類）。沒有內容時 SHALL 顯示空狀態提示。`aside` 寬度 SHALL 可拖曳調整（200–420px）並在重新載入後保留。

#### Scenario: 模組面板內容連動
- **WHEN** 使用者依序切換 DICOM、EEG、PyTorch、設定模組
- **THEN** aside 標題與內容依序變為 Study/Series 清單、檔案與通道清單、模型製作記錄、設定分類清單

#### Scenario: 拖曳調整 aside 寬度
- **WHEN** 使用者拖曳 aside 右側分隔線至 320px 後重新載入應用程式
- **THEN** aside 寬度為 320px；若拖曳超出範圍則限制在 200–420px

#### Scenario: 空狀態提示
- **WHEN** DICOM 模組尚無任何已匯入資料
- **THEN** aside 與 main 顯示匯入 DICOM 的操作引導

### Requirement: 主工作區

`main` SHALL 佔據其餘可用寬度並顯示目前模組的主要內容（首頁、DICOM 檢視器、PACS 查詢/檢視、EEG 波形檢視器、PyTorch 模型原始碼、設定表單）。模組切換時各模組 SHALL 保留其既有工作狀態（例如已載入的影像、窗寬窗位、EEG 檔案與時間範圍、PyTorch 所選模型／記錄／主題），切回時無須重新載入。當 side pane 收合時 main SHALL 自動擴展填滿釋放的空間。

#### Scenario: 切換模組後保留狀態
- **WHEN** 使用者在 DICOM 模組載入影像並調整窗寬後切換至 EEG，再切回 DICOM
- **THEN** main 仍顯示同一張影像與相同的窗寬窗位設定

#### Scenario: side pane 收合後 main 擴展
- **WHEN** 使用者收合 side pane
- **THEN** main 寬度增加，填滿 side pane 原本佔用的空間

### Requirement: 右側可收合面板

`side pane` SHALL 顯示與 main 內容相關的互補資訊（例如 DICOM 中繼資料、EEG 錄製資訊與頻譜、PACS 狀態、PyTorch 模型概要）。使用者 SHALL 能透過位於視窗最上方右側（參考 VS Code 標題列版面配置）的小型圖示切換按鈕或快速鍵（Windows/Linux `Ctrl+B`、macOS `Cmd+B`）收合與展開；切換按鈕 SHALL 為圖示按鈕、具可存取名稱與 `aria-controls` 指向 side pane，並以 `aria-expanded` 反映狀態，且在面板收合時仍保持可見可操作。展開寬度 SHALL 可拖曳調整（240–480px）並記憶；收合狀態與寬度 SHALL 在重新載入後保留。

#### Scenario: 以右上角切換按鈕收合
- **WHEN** 使用者點擊視窗右上角的 side pane 切換按鈕且面板目前展開
- **THEN** side pane 收合，按鈕 `aria-expanded` 變為 false，main 擴展填滿空間

#### Scenario: 收合時切換按鈕仍可使用
- **WHEN** side pane 處於收合狀態
- **THEN** 視窗最上方右側的切換按鈕仍保持可見且可操作，`aria-expanded` 為 false，點擊後可重新展開 side pane

#### Scenario: 快速鍵切換 side pane
- **WHEN** 使用者在工作台按下 Ctrl+B（macOS 為 Cmd+B）
- **THEN** side pane 在收合與展開之間切換

#### Scenario: 狀態跨重新載入保留
- **WHEN** 使用者收合 side pane 並重新載入應用程式
- **THEN** side pane 維持收合；再次展開時恢復先前記住的寬度

#### Scenario: 拖曳寬度限制
- **WHEN** 使用者拖曳 side pane 左側分隔線超出允許範圍
- **THEN** 寬度被限制在 240–480px 之間
