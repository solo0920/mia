# eeg-workbench Specification

## Purpose

定義 MIA EEG 工作台（導覽名稱維持「EEG」）的根層頁籤、頁籤切換之串流保活與隱藏內容隔離、統一使用者開檔路由、串流狀態呈現，以及與資料庫預覽和分析工作台的共存邊界。

## Requirements

### Requirement: 導覽入口與工作台定位
導覽列 SHALL 維持模組按鈕顯示名稱「EEG」與既有模組識別，MUST NOT 改名為「即時EEG」或「EEG 工作台」，亦 MUST NOT 變更既有導覽順序或設定遷移。工作台主工作區內可標示「EEG 工作台」定位，但不得改變導覽按鈕的可存取名稱。

#### Scenario: 導覽名稱維持
- **WHEN** 使用者開啟工作台並檢視左側導覽列
- **THEN** EEG 按鈕顯示名稱與可存取名稱皆為「EEG」，模組識別維持 `eeg`，既有 `navOrder` 設定仍有效

#### Scenario: 工作台頁籤入口
- **WHEN** 使用者進入 EEG 模組的 main 區域
- **THEN** 顯示檔案檢視與即時串流兩個根層頁籤，而非只顯示單一檢視或改名後的導覽入口

### Requirement: 工作台主頁籤與預設狀態
EEG 模組主工作區 SHALL 提供兩個根層頁籤：`file-viewer`（標籤「檔案檢視」）與 `live-stream`（標籤「即時串流」）。初始與重新掛載 SHALL 預設選取 `file-viewer`；頁籤狀態 MUST NOT 寫入 settings／layout，且 MUST NOT 記憶上次頁籤。

#### Scenario: 初次進入預設檔案檢視
- **WHEN** 使用者首次進入 EEG 模組
- **THEN** 檔案檢視頁籤為選取狀態，即時串流 panel 為隱藏，main 顯示離線空狀態或目前檔案波形

#### Scenario: 重新掛載回到預設
- **WHEN** 使用者切至即時串流頁籤後使 EEG 模組重新掛載或重新啟動應用程式
- **THEN** 再次進入時選取檔案檢視頁籤，不還原上次頁籤

#### Scenario: 切換頁籤
- **WHEN** 使用者點擊即時串流頁籤
- **THEN** 即時串流 panel 變為可見、檔案檢視 panel 變為隱藏，兩個頁籤的 `aria-selected` 同步更新

### Requirement: 頁籤可及性與隱藏內容隔離
頁籤 SHALL 具備 `tablist`／`tab`／`tabpanel` 語意、可存取名稱與 `aria-controls`／`aria-labelledby` 關聯，並支援方向鍵與 Home／End 或等效鍵盤操作。非作用中 panel SHALL 保持 mounted 但以 `hidden` 與 `inert` 或等效機制隔離，MUST NOT 可被聚焦、點擊或由輔助技術讀取；切頁後焦點 MUST NOT 留在隱藏 panel。

#### Scenario: 鍵盤操作頁籤
- **WHEN** 焦點位於頁籤且使用者按下左右方向鍵或 Home／End
- **THEN** 焦點與選取頁籤同步切換，且對應 panel 變為可見

#### Scenario: 隱藏 panel 不可互動與讀取
- **WHEN** 目前選取即時串流頁籤
- **THEN** 檔案檢視 panel 具備 `hidden` 且為不可聚焦／不可互動狀態，輔助技術查詢僅能找到作用中的 panel

#### Scenario: 焦點不留在隱藏內容
- **WHEN** 焦點位於即將被隱藏的 panel 內控制項時使用者切換頁籤
- **THEN** 焦點移至作用中頁籤或可見內容，`activeElement` 不在隱藏 panel 內

#### Scenario: 隱藏 Viewer 不回應快捷鍵
- **WHEN** 目前選取即時串流頁籤且使用者按下方向鍵或 `+`／`-` 縮放鍵
- **THEN** 隱藏中的離線波形檢視器時間位置與視窗長度維持不變

### Requirement: 串流保活與切頁不重置
兩個頁籤內容 SHALL 保持 mounted；切換頁籤 MUST NOT 呼叫串流 stop、start、reset、重新初始化 listener 或建立新 session，亦 MUST NOT 清除已載入離線檔案、時間窗、通道或 PSD 狀態。

#### Scenario: 播放中切頁序列持續
- **WHEN** 串流處於 `connected` 且 `RUNNING`，記錄 `sessionId` 與 `lastSequence` 後切至檔案檢視再切回即時串流
- **THEN** `sessionId` 不變、`lastSequence` 持續遞增、`receivedChunks` 持續累積，未新增 start／stop 呼叫且未 reset store

#### Scenario: 暫停或停止切頁不重啟
- **WHEN** 串流處於 `PAUSED` 或 `STOPPED` 時使用者切換頁籤
- **THEN** 維持原 session 與暫停／停止狀態，不自動恢復、不重新開始、不重置緩衝；不要求暫停或停止狀態下 `lastSequence` 增加

#### Scenario: 切頁不新增 session
- **WHEN** 作用中串流期間使用者多次切換頁籤
- **THEN** 仍為同一 `sessionId`／`streamId`，未建立第二個工作階段或重複 listener

#### Scenario: 離線狀態保留
- **WHEN** 已載入離線 EEG 檔案、選取通道與時間範圍後切至即時串流再切回檔案檢視
- **THEN** 同一檔案、通道、時間範圍、波形與 PSD 仍存在且可操作，無需重新載入

### Requirement: 隱藏頁籤的繪圖與尺寸量測
隱藏頁籤中的 canvas MUST NOT 執行繪圖或尺寸量測；即時串流在背景仍 SHALL 持續接收 chunk 並更新既有有界 store。頁籤變為可見時 SHALL 重新量測實際寬度，並以最新資料重繪，MUST NOT 以隱藏期間的 0 尺寸或 fallback 尺寸作為最終尺寸。

#### Scenario: 隱藏時接收但不繪圖
- **WHEN** 檔案檢視頁籤可見而串流處於播放中並持續收到 chunk
- **THEN** 串流計數、序列與缺口紀錄持續更新，但隱藏的即時串流 canvas 不執行繪圖

#### Scenario: 顯示時依實際寬度重繪
- **WHEN** 使用者由檔案檢視切回即時串流且 wrapper 實際寬度已變更
- **THEN** canvas backing store 與 CSS 尺寸依實際寬度及裝置像素比重算，並繪製最新尾端時間窗與缺口標記

#### Scenario: 離線 Viewer 顯示時恢復重繪
- **WHEN** 檔案檢視曾隱藏且期間容器尺寸改變，之後切回檔案檢視
- **THEN** 離線波形畫布重新量測寬度並以目前時間範圍重繪，不沿用 fallback 寬度

### Requirement: 統一使用者開檔路由
使用者主動開啟 EEG 檔案 SHALL 經由單一工作台開檔流程呼叫既有低階載入操作，僅在載入成功後切至 `file-viewer`、必要時導向 EEG 模組；若檔案檢視內層原為分析工作台，MUST 同時切回波形檢視。低階載入操作 MUST NOT 變更頁籤；資料庫內嵌預覽與分析結果載入 MUST NOT 觸發此路由。

#### Scenario: 各入口成功後切回檔案檢視
- **WHEN** 使用者從應用程式選單、首頁捷徑或最近項目、全域搜尋、EEG aside 或空狀態按鈕、T0 範例、拖放或資料庫選擇對話框開啟有效 EEG 檔案，且目前位於即時串流頁籤
- **THEN** 載入成功後選取檔案檢視頁籤，main 顯示該檔案波形，必要時切換至 EEG 模組

#### Scenario: 取消或全部失敗維持原頁
- **WHEN** 目前位於即時串流頁籤而檔案對話框被取消，或所有選取檔案皆載入失敗
- **THEN** 維持即時串流頁籤與既有狀態不變，失敗時顯示錯誤訊息

#### Scenario: 多檔部分成功仍切頁
- **WHEN** 多重開檔中至少一個檔案載入成功、部分檔案載入失敗
- **THEN** 切至檔案檢視頁籤並載入成功檔案，失敗項目顯示錯誤，不因部分失敗而留在原頁籤

#### Scenario: 分析工作台內層回到波形
- **WHEN** 檔案檢視內層目前為分析工作台且使用者主動開啟有效 EEG 檔案
- **THEN** 根層選取檔案檢視，且內層切回波形檢視並顯示新載入檔案波形

#### Scenario: 資料庫內嵌預覽不切頁
- **WHEN** 資料庫模組預覽 EEG 檔案而 EEG 工作台先前位於即時串流頁籤
- **THEN** 僅以低階操作載入該檔案，工作台頁籤維持即時串流，應用程式維持於資料庫模組

#### Scenario: 分析結果載入不觸發路由
- **WHEN** 分析流程以低階載入或註冊操作載入衍生檔案
- **THEN** 工作台頁籤不因低階操作改變

### Requirement: 模擬資料標示
即時串流頁籤與面板 SHALL 在開始前、播放中、暫停、重連、停止或失敗等所有狀態持續標示其資料來源為模擬資料（內建 fixture 重播），MUST NOT 讓使用者誤認為已連接真實 EEG 裝置擷取。

#### Scenario: 播放前後皆顯示模擬資料
- **WHEN** 使用者進入即時串流頁籤且尚未開始，及開始播放或停止後
- **THEN** 面板或頁籤區域持續可見「模擬資料」或等義文字，說明為內建 fixture 重播、非裝置擷取

#### Scenario: 模擬標示不因狀態消失
- **WHEN** 串流發生重連或失敗
- **THEN** 模擬資料標示仍持續可見，不與連線狀態混淆

### Requirement: 串流狀態點與判定順序
EEG 工作台 SHALL 顯示串流狀態點與可讀狀態文字，且 MUST 僅由串流 store 實際狀態推導，不得從按鈕或待處理命令推斷，也不得只以顏色區分。狀態 MUST 依序由上而下判定，第一個符合者生效：失敗（`failed`／`unavailable`／`stale` 或工作階段 `FAILED`）→ 重連中（`reconnecting`）→ 暫停（`connected` 且 `PAUSED`）→ 播放中（`connected` 且 `RUNNING`）→ 連線中（`connecting`、`pendingStart`，或 `connected` 且 `CREATED`／`READY`）→ 停止（其餘狀態）。

#### Scenario: 播放中狀態
- **WHEN** 串流 store 的 `connectionState` 為 `connected` 且 `sessionState` 為 `RUNNING`
- **THEN** 狀態點與文字顯示「播放中」

#### Scenario: 暫停狀態
- **WHEN** 串流 store 的 `connectionState` 為 `connected` 且 `sessionState` 為 `PAUSED`
- **THEN** 狀態點與文字顯示「暫停」

#### Scenario: 重連中優先於播放或暫停
- **WHEN** 串流 store 的 `connectionState` 為 `reconnecting`，不論 `sessionState` 為 `RUNNING` 或 `PAUSED`
- **THEN** 依判定順序顯示「重連中」

#### Scenario: 失敗狀態優先
- **WHEN** `connectionState` 為 `failed`／`unavailable`／`stale`，或 `sessionState` 為 `FAILED`
- **THEN** 顯示「失敗」，即使同時符合其他狀態亦以失敗優先

#### Scenario: 連線中狀態
- **WHEN** `connectionState` 為 `connecting`、`pendingStart` 為真，或 `connectionState` 為 `connected` 且 `sessionState` 為 `CREATED`／`READY`
- **THEN** 狀態點與文字顯示「連線中」

#### Scenario: 停止狀態
- **WHEN** 尚無 session（`idle`）或狀態為 `stopped`／`STOPPED` 且未符合前述狀態
- **THEN** 狀態點與文字顯示「停止」

#### Scenario: 狀態文字可供輔助技術讀取
- **WHEN** 狀態點顯示任一狀態
- **THEN** 具可讀的 `aria-label`、`title` 或伴隨文字，不只靠顏色區分

### Requirement: 與資料庫預覽及分析工作台共存
資料庫 SHALL 維持既有基本 EEG 預覽，不嵌入工作台根層頁籤、即時串流面板或分析控制；分析工作台入口 SHALL 維持由 `add-eeg-analysis-foundation` 在檔案檢視範圍內提供，本能力 MUST NOT 新增重複分析入口或修改分析功能。

#### Scenario: 資料庫預覽維持基本預覽
- **WHEN** 使用者在資料庫模組選取 EEG 檔案
- **THEN** 預覽僅顯示既有基本波形檢視，不出現檔案檢視／即時串流頁籤或即時串流面板，應用程式不切離資料庫模組

#### Scenario: 不新增重複分析入口
- **WHEN** 檔案檢視顯示且分析 foundation 已提供分析工作台入口
- **THEN** 工作台根層僅有檔案檢視與即時串流兩個頁籤，分析入口只位於檔案檢視內，不新增第三個根層分析頁籤或重複按鈕

#### Scenario: 既有離線與串流功能非回歸
- **WHEN** 執行既有 EEG 離線開檔、波形、通道、PSD、事件、遠端分析與串流控制流程
- **THEN** 除本 change 指定之頁籤、狀態點與開檔路由外，行為維持與既有 `eeg-viewer`／`eeg-stream-viewer` 規格一致且不退化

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
