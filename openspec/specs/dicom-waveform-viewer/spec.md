# dicom-waveform-viewer Specification

## Purpose

定義 MIA 原生 DICOM Waveform 檢視器的路由、繪製、時間軸互動、通道控制、annotation 導覽與查詢狀態。

## Requirements

### Requirement: 原生 Waveform 檢視路由與降級

共用 DICOM Viewer SHALL 將 `hasWaveformData` 或含 `waveform` 摘要的 instance 路由至原生多通道波形檢視器，而非影像 renderer 或僅中繼資料提示；SC 預覽 MUST 維持既有影像檢視器。若 Waveform instance 缺少可解析的 `waveform` 摘要，MUST 顯示明確降級訊息且不呼叫 envelope API 或影像 renderer。

#### Scenario: 開啟 Routine Scalp EEG Waveform
- **WHEN** 使用者在 DICOM 或 PACS 模組開啟已匯入的 Routine Scalp EEG Waveform instance
- **THEN** 畫面顯示 `role="region"` 的「DICOM 波形檢視器」、series description、病人／模態／取樣率／時間長度摘要與波形 canvas，且不呼叫 `mia.dicom.render`

#### Scenario: Waveform 摘要缺失
- **WHEN** instance 標記 `hasWaveformData` 但沒有 `waveform` 摘要
- **THEN** 顯示無法解析 Waveform Sequence 的狀態訊息，仍可於側欄檢視 DICOM 標籤，且不呼叫 `waveformEnvelope`

#### Scenario: SC 預覽不受影響
- **WHEN** 使用者開啟同 Study 的 SC Preview instance
- **THEN** 仍由既有影像檢視器顯示多幀影像與幀導覽控制，不切換為波形檢視器

### Requirement: 多通道可調列高繪製與高 DPI

波形檢視器 SHALL 以 canvas 為每個可見通道繪製等高且互不重疊的波形列（預設列高 56px，可於 28–180px 間透過「通道列高」滑桿或拖曳任兩列之間的邊界統一調整；調整任一列高時所有可見通道同步變更，列高變更 MUST 限制在範圍內），包含左側通道標籤、每列基線、時間網格、selected row 高亮與 envelope min/max 波形；MUST 依 `devicePixelRatio` 調整 canvas backing size 並保持 CSS 尺寸與繪製比例一致。通道數超過可視高度時 SHALL 提供垂直捲動；沒有可見通道時 SHALL 顯示空狀態提示。

#### Scenario: 多通道列與標籤
- **WHEN** 載入含 3 個 channel 的 Waveform 摘要（預設列高）
- **THEN** 畫布高度依 3 列 56px 與上下 padding 計算，每列顯示 channel label（無 label 時顯示 `Channel <index>`）且列與列不重疊

#### Scenario: 拖曳列邊界或調整列高滑桿
- **WHEN** 使用者在畫布上拖曳任兩列之間的邊界，或調整「通道列高」滑桿
- **THEN** 所有可見通道列高同步更新並限制在 28–180px，canvas CSS 高度、backing store 與波形立即重繪，目前列高數值更新，時間位置與 envelope 查詢範圍不變

#### Scenario: 高 DPI 顯示
- **WHEN** `window.devicePixelRatio` 為 2
- **THEN** canvas CSS 尺寸維持 800×150px（2 通道）而 backing store 為 1600×300，並以 DPR transform 繪製

#### Scenario: 無可見通道
- **WHEN** 使用者隱藏所有通道
- **THEN** 畫布顯示「沒有可見的通道」提示與空狀態 overlay，且不送出 channel 清單為空的 envelope 查詢

### Requirement: 時間軸縮放、平移與振幅刻度

波形檢視器 SHALL 提供 0.25–60 秒（不超過錄製長度）的視窗長度控制、時間位置滑桿、開頭／結尾跳轉、放大／縮小、左右平移按鈕、canvas 水平拖曳平移與鍵盤快捷鍵；時間範圍 MUST 限制於錄製長度內並顯示目前範圍。SHALL 提供振幅刻度滑桿（10–1000 µV，步進 10 µV），預設 200 µV，旁邊 MUST 顯示目前刻度數值，變更時立即重繪。

#### Scenario: 調整時間視窗
- **WHEN** 使用者在 125 秒錄製中將視窗長度改為 20 秒、按放大再按縮小
- **THEN** envelope 查詢依序為 0–20 秒、0–16 秒、0–20 秒，時間位置滑桿最大值更新為 105，目前範圍文字顯示 0.00–20.00 秒

#### Scenario: 跳轉與平移
- **WHEN** 使用者按「結尾」、「開頭」、左右平移、拖曳 canvas 或使用 ←/→/+/−/Home/End 鍵
- **THEN** 目前時間範圍與 envelope 查詢參數同步更新並 clamp 在 0–125 秒內，放大／縮小變更視窗長度

#### Scenario: 振幅刻度預設與重繪
- **WHEN** 開啟真實 Routine Scalp EEG Waveform 且未調整振幅
- **THEN** 振幅刻度滑桿為 200 µV 並顯示目前數值；拖曳或改為其他數值後 canvas 立即以新刻度重繪且 envelope 查詢範圍不變

### Requirement: 通道控制與詳細資訊

波形檢視器 SHALL 提供可折疊的通道面板，列出所有 channel 的顯示 checkbox、channel 標籤與單位，支援單一 channel 顯示／隱藏、全部顯示、全部隱藏與選取 channel；選取時 SHALL 顯示該 channel 的 index、unit、sensitivity、baseline 並將對應波形列捲入視圖。查詢 MUST 只包含可見 channel。

#### Scenario: 切換通道顯示
- **WHEN** 使用者取消勾選 Fc5
- **THEN** 查詢 channels 只剩其餘可見通道，通道計數更新為 1/2；重新勾選或按全部顯示後查詢恢復包含 Fc5；按全部隱藏後不呼叫 envelope API

#### Scenario: 選取通道
- **WHEN** 使用者點擊通道面板中的 Cz
- **THEN** Cz 按鈕 `aria-pressed` 為 true，明細顯示 index 1、unit 與 sensitivity/baseline

### Requirement: Annotations 標記與跳轉

波形檢視器 SHALL 在波形畫布上標示與目前時間視窗重疊的 annotations，持續時間大於 0 的事件 SHALL 繪製垂直線與持續區塊，零持續時間事件繪製垂直線；標籤依序採用 text、code、`Annotation`。SHALL 提供依 onset 排序的事件跳轉選單，選擇後將視窗中心移至事件 onset 並 clamp 邊界。

#### Scenario: 重疊事件標記
- **WHEN** 目前視窗為 40–60 秒且 annotation 位於 50 秒、另有一筆位於 0 秒
- **THEN** 畫布繪製並標示 50 秒事件標籤，不繪製 0 秒事件

#### Scenario: 事件跳轉
- **WHEN** 使用者在事件跳轉選單選擇 50 秒事件（視窗 20 秒）
- **THEN** 目前範圍變為 40–60 秒並重新查詢 envelope

### Requirement: Envelope 查詢、載入與錯誤狀態

波形檢視器 SHALL 透過既有的 `mia.dicom.waveformEnvelope` API 取得目前可見通道與時間範圍的 min/max envelope，查詢寬度 MUST 等於 plot 區域像素寬度且對快速連續操作去抖動；MUST 忽略較晚送達的過期回應。載入中 SHALL 顯示狀態文字；查詢失敗 SHALL 顯示 `role="alert"` 錯誤與「重試」動作；主程序橋接缺失 MUST 顯示可讀錯誤而非崩潰。

#### Scenario: 初始查詢與過期回應
- **WHEN** viewer 以 2 個通道、10 秒視窗開啟後立即平移，第一個查詢較晚才回傳
- **THEN** 送出的 envelope 參數包含 instanceId、可見 channels、t0/t1 與 plot widthPx，過期回應不覆蓋最新結果、不觸發錯誤，畫面顯示最新時間範圍

#### Scenario: 查詢失敗與重試
- **WHEN** envelope API 回傳 `WAVEFORM_DECODE_FAILED`
- **THEN** 顯示含錯誤訊息的 alert 與「重試」按鈕；點擊後重新查詢並在成功後清除錯誤
