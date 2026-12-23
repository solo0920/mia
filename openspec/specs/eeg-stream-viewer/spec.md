# eeg-stream-viewer Specification

## Purpose

定義 MIA React 介面的本機即時 EEG 串流面板、即時多通道波形、Pause／Resume／Stop／Speed 控制、前端有界緩衝與連線／延遲／丟棄監控，並確保既有離線 EEG 檢視器不退化。

## Requirements

### Requirement: 即時串流面板與狀態入口
EEG 模組 SHALL 提供整合於既有模組內的即時串流面板，讓使用者以「開始」啟動內建 fixture 本機重播，並以繁體中文顯示閒置、連線中、就緒、播放中、已暫停、重連中、已停止、失敗等狀態與可讀錯誤。面板同時僅允許一個作用中工作階段；作用中時 MUST 停用再次「開始」，直到停止、失敗或完成後才可重新開始。

#### Scenario: 啟動本機串流
- **WHEN** 使用者在即時串流面板按下開始
- **THEN** 介面顯示連線中／就緒，主程序完成工作階段與 WebSocket 建立並送出 start 後，介面顯示播放中、4 個通道名稱與即時波形區域

#### Scenario: 作用中不可重複啟動
- **WHEN** 工作階段正在連線、播放、暫停或重連
- **THEN** 「開始」按鈕停用，不會建立第二個工作階段或第二組事件訂閱

#### Scenario: 本機服務不可用
- **WHEN** 主程序回報 Python、套件或本機 FastAPI 不可用
- **THEN** 面板顯示具體可讀原因與可採取動作，不崩潰且既有離線 EEG 功能仍可使用

### Requirement: 即時多通道波形顯示
即時串流面板 SHALL 以 canvas 繪製所有可見通道的多通道波形，每個通道固定一列、顯示通道名稱且列間不重疊，依 µV 振幅比例縮放。波形 MUST 僅由主程序推送的 chunk 樣本繪製，時間軸 MUST 依 `first_sample_index`、`sample_count` 與 `sampling_rate` 的訊號時間定位，顯示跟隨最新樣本的有限長度尾端時間窗；舊於視窗外樣本 MUST 被丟棄，高解析度顯示器 MUST 依裝置像素比調整 canvas backing store 尺寸。遇到 sequence 缺口、dropped 或 missed chunk 時 MUST 於缺口邊界中斷波形（不得以直線連接前後有效樣本、插值或重排），缺口後樣本依其 `first_sample_index`／`signal_timestamp` 定位並顯示缺口標記。

#### Scenario: 繪製 fixture 四通道波形
- **WHEN** 收到 fixture 的前數個 chunk，通道為 `Fz`、`Cz`、`Pz`、`Oz`、取樣率 256 Hz、單位 µV
- **THEN** canvas 畫出 4 列不重疊波形與對應通道名稱，波形隨每次新 chunk 更新，沒有直接呼叫本機服務或 WebSocket

#### Scenario: 尾段 chunk 遺失時標示不完整
- **WHEN** renderer 只套用 sequence 0–76，主程序 terminal status 回報 `totalChunks=80`、`missingTailChunks=3`、`incomplete=true`
- **THEN** 面板顯示串流不完整／尾段遺失 3 筆的警示，波形不宣稱完整播畢且不補畫、不插值缺少的尾段樣本

#### Scenario: 時間軸依訊號而非牆鐘
- **WHEN** 播放速度由 1× 改為 4× 或以 0.5× 重播相同樣本
- **THEN** 波形時間軸與波形水平比例仍由樣本索引與 256 Hz 決定，不因牆鐘速度而被壓縮或拉伸

#### Scenario: 高解析度與無資料狀態
- **WHEN** 裝置像素比為 2，或在尚未收到第一個 chunk 前檢視面板
- **THEN** canvas backing store 尺寸為 CSS 尺寸的 2 倍；尚未收到資料時顯示等待資料提示而不繪製假波形

#### Scenario: 前端只保留有限時間窗
- **WHEN** 串流持續超過目前尾端時間窗長度（最多 60 秒）
- **THEN** renderer 僅保留時間窗內所需樣本與最後序列資訊，較舊樣本被丟棄且記憶體不隨串流長度無限成長

#### Scenario: 序列缺口處波形斷開
- **WHEN** 已顯示 sequence 9（樣本 288–319），下一個套用的事件為 sequence 12（`first_sample_index` 384），sequence 10、11 因丟棄或斷線遺失
- **THEN** canvas 不在樣本索引 319 與 384 之間畫連接線或插值，於缺口處中斷並顯示缺口標記，sequence 12 樣本依 384／256 Hz 時間位置繪製，監控顯示 missed／dropped 警示

### Requirement: Pause、Resume、Stop 與 Speed 控制
面板 SHALL 依工作階段狀態提供可用的暫停、繼續、停止與速度控制；Pause MUST 呼叫主程序命令並在伺服器確認後顯示已暫停，確認後不再推進波形；重連中 MUST 仍允許使用者按 Pause／Stop，Pause 立即表達暫停意圖並阻止任何 auto-resume 覆蓋，直到使用者明確 Resume；Resume MUST 延續同一訊號時間軸且不重複或跳過已顯示樣本；Stop MUST 終止工作階段並允許重新開始；速度選項 MUST 至少包含 0.5×、1×、2×、4×，且只改變播放節奏、不改變波形時間軸或取樣率。

#### Scenario: 暫停與繼續
- **WHEN** 播放中按下暫停，等待後按下繼續
- **THEN** 暫停確認後波形不再更新，繼續後從下一個樣本接續繪製，沒有重複樣本或時間跳躍

#### Scenario: 重連途中按暫停優先
- **WHEN** 主程序回報重連中（斷線前為播放中），使用者按下暫停
- **THEN** 面板呼叫主程序 pause 以記錄暫停意圖並顯示等待確認／已暫停（不捏造伺服器確認）；重連成功後維持暫停、不自動恢復播放或推進波形，直到使用者明確按繼續才從下一個樣本接續（有缺口則斷開）

#### Scenario: 停止與重新開始
- **WHEN** 使用者按下停止
- **THEN** 面板顯示已停止、清除作用中狀態並重新啟用開始按鈕；再次開始會建立新工作階段並從頭顯示新波形

#### Scenario: 速度控制僅改變節奏
- **WHEN** 使用者在播放中選擇 4× 或 0.5×
- **THEN** 控制項與狀態顯示目前速度，主程序以新節奏發送，波形時間軸、取樣率標示與樣本索引仍維持 256 Hz 來源定義

#### Scenario: 非法狀態控制停用
- **WHEN** 工作階段為閒置、就緒（尚不可 pause／resume）、已停止或失敗，或某控制項在目前狀態不適用
- **THEN** 不適用的控制按鈕停用或不出現可執行操作，不送出無效命令；重連中仍保持 Pause／Stop 可用

#### Scenario: 命令失敗可回復
- **WHEN** pause、resume、stop 或 speed 命令回傳錯誤或逾時
- **THEN** 面板顯示可讀錯誤並以主程序回報的最新權威狀態更新控制項，不自行捏造已暫停或已停止狀態

### Requirement: 連線、延遲、丟棄與序列監控
即時串流面板 MUST 顯示連線狀態、工作階段狀態、目前速度、傳輸延遲（毫秒）、最後 sequence、已接收 chunk／樣本數、`totalChunks`、`missingTailChunks`、`incomplete`、伺服器回報的 dropped chunk／樣本數、主程序 proxyDropped chunk／樣本數與主程序偵測的 missed／重複計數。發生丟棄、序號缺口、尾段缺失或工作階段終止時已套用唯一 chunk 數少於 `totalChunks` 時 MUST 顯示明確警示；重連中 MUST 顯示重連狀態；因逾時、重啟或 stale 而失敗時 MUST 顯示需重新開始的訊息且不得自動重播。

#### Scenario: 緩衝溢位或序列缺口警示
- **WHEN** 狀態事件回報 droppedChunks／proxyDroppedChunks 大於 0，或 missed 計數增加
- **THEN** 面板顯示對應丟棄／缺口數量與警示，波形於缺口處斷開不連接，後續可用序列仍依訊號時間顯示

#### Scenario: 終止時總數對帳警示
- **WHEN** 狀態事件顯示工作階段已終止且 `totalChunks=80`，但 renderer 已套用的唯一 chunk 數少於 80，或 `missingTailChunks>0`／`incomplete=true`
- **THEN** 監控列顯示尾段遺失／串流不完整與缺少數量，保持警示直到新工作階段重置，不以正常完成顯示

#### Scenario: 斷線重連狀態
- **WHEN** 主程序因連線中斷進入重連流程
- **THEN** 面板顯示重連中；成功後顯示已恢復並反映是否需要使用者繼續或已自動接續播放，若使用者重連途中已按暫停則顯示維持暫停

#### Scenario: 重啟或逾時失敗
- **WHEN** 主程序因 FastAPI 重啟、工作階段 stale 或重連逾時而停止
- **THEN** 面板顯示失敗原因與重新開始指引，保持停止控制可用且不自動建立新工作階段

#### Scenario: 延遲與計數呈現
- **WHEN** 主程序推送狀態事件包含延遲與計數
- **THEN** 面板以可讀單位（ms、chunk、樣本）更新數值，狀態文字可供輔助技術讀取

### Requirement: 前端事件去重、工作階段隔離與清理
Renderer MUST 只套用目前 `session_id` 與 `stream_id` 的事件，丟棄 sequence 小於等於已套用值的重複或過期 chunk；sequence 大於已套用值加 1 時 MUST 視為缺口套用並通知繪圖中斷，不得丟棄或補齊缺失 sequence。並在停止、失敗、新工作階段或元件卸載時重設本機串流狀態、取消 IPC 事件訂閱與任何計時／繪製工作。MUST NOT 因重複訂閱、重連或 StrictMode 重掛載而重複加入樣本或洩漏監聽器。

#### Scenario: 忽略重複或舊工作階段事件
- **WHEN** renderer 收到目前已套用 sequence 的重複 chunk，或來自舊 session_id／stream_id 的事件
- **THEN** 該事件不加入波形、不推進計數，僅記錄可忽略的重複／過期事件

#### Scenario: 跳號 chunk 形成缺口
- **WHEN** renderer 已套用 sequence 9，下一個收到目前工作階段的 sequence 12
- **THEN** renderer 接受 sequence 12、記錄缺口 2 筆為 missed，並通知波形在 sequence 9 與 12 間斷開，不等待或重播 sequence 10、11

#### Scenario: 卸載清理訂閱
- **WHEN** 使用者切換模組或關閉應用程式而使即時面板卸載
- **THEN** 所有 IPC chunk／status 訂閱被取消，後續事件不再觸發狀態更新或繪圖

#### Scenario: 新工作階段重置緩衝
- **WHEN** 停止後再次開始建立新工作階段
- **THEN** 舊工作階段的波形與計數已清除，新工作階段從 sequence 0 與新 session_id／stream_id 建立新的有界緩衝

### Requirement: DSP 因果預覽與 Parquet 摘要
即時串流面板 SHALL 在有 chunks 時提供 DSP 因果預覽，由主程序對最近緩衝執行 stateful pipeline 並顯示 ready、shape、probs、total samples 與缺口 reset；並可將最近視窗寫入後端 Parquet 顯示 recording id、樣本數與 SHA-256。操作 MUST 標示研究用途／模擬資料、錯誤以可讀訊息顯示，且不得改寫原始檔或影響既有串流波形。

#### Scenario: 對最近緩衝執行 DSP 與 Parquet
- **WHEN** 已收到串流 chunks 後使用者點擊 DSP 預覽或寫入 Parquet
- **THEN** 面板顯示 DSP 封包摘要與 Parquet 結果，無 chunks 時控制停用，失敗時顯示錯誤且保留既有波形

### Requirement: 既有離線 EEG 檢視器不退化
即時串流面板 MUST 為既有 EEG 模組的附加功能，不得改變既有離線 EEG 檔案開啟、檔案切換、波形畫布、時間軸、通道顯示控制、事件標記、PSD、中繼資料面板或 EEG 引擎狀態的行為。進出即時面板或停止串流 MUST NOT 卸載、覆寫或清空已載入的離線 EEG 檔案；既有 `eeg-viewer` 驗收案例 MUST 全數維持通過。

#### Scenario: 離線檔案狀態保留
- **WHEN** 已載入離線 EEG 檔案後開啟即時串流面板，之後停止並返回離線檢視
- **THEN** 原離線檔案、選取通道、時間範圍與波形資料仍存在且可繼續操作

#### Scenario: 既有離線功能回歸
- **WHEN** 執行既有離線 EEG renderer、單元與整合測試
- **THEN** 所有既有開啟、繪製、導覽、通道、PSD 與中繼資料測試維持通過，無需修改其預期行為

#### Scenario: 介面語言一致
- **WHEN** 檢視即時串流面板的控制、狀態、錯誤與監控標籤
- **THEN** 均使用繁體中文（單位與技術代號除外），且不顯示原始 Token、ticket、URL 或樣本秘密資訊

### Requirement: 即時串流 ONNX 推論與滑動窗看板

即時串流面板 SHALL 提供研究用 ONNX 推論 UI：由已完成 PyTorch 訓練工作取得 bundle、建立推論工作階段、送出 chunks 並顯示滑動窗 balanced accuracy／per-class recall／預測歷史。後端 SHALL 驗證 bundle、contract 與 chunks；causal contract 標示 `causal_iir`，zero-phase FIR／resample 視窗模擬 MUST 標示 `offline_window_emulation` 與 `preprocessingWarning`，不得宣稱 parity。標註支援 simulated／manual／none；UI MUST 顯示模擬與非臨床聲明並可清除工作階段。

#### Scenario: 模擬標註的即時推論看板
- **WHEN** 使用者選擇已完成 job、以模擬標註建立推論工作階段並收到 ready chunk
- **THEN** 主程序呼叫 create／chunk API，UI 顯示模型 SHA-256、前處理模式與 warning、滑動窗 balanced accuracy、每類 recall、最新預測與模擬標註提醒

#### Scenario: 人工標註只作用於下一個視窗
- **WHEN** 使用者選擇人工標註 T2 並等待下一個 ready 視窗
- **THEN** 該 chunk 帶 `truth=1`，處理後清除待標註狀態，後續 chunk 不再附帶 truth

#### Scenario: 視窗模擬與錯誤邊界
- **WHEN** bundle 為 zero-phase FIR／resample contract 或輸入 chunk 形狀錯誤／truth 非法
- **THEN** 前者回傳 `offline_window_emulation` 與 `preprocessingWarning`；後者回傳 `INVALID_SIGNAL_SHAPE`／`INVALID_TRUTH_LABEL`，不捏造推論結果
