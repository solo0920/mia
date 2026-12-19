# eeg-viewer Specification

## Purpose

定義 MIA 的 EEG 資料讀取與檢視能力：由 Python/MNE sidecar 支援常見 EEG 格式，並提供波形畫布、時間軸導覽、通道控制、事件標記、頻譜與中繼資料的互動檢視。

## Requirements

### Requirement: EEG 引擎生命週期

應用程式 SHALL 以本機子程序啟動 EEG 引擎（Python + MNE），僅透過本機行程間通訊提供服務，不對外開放網路監聽。引擎 SHALL 延遲至第一次需要 EEG 功能或設定頁測試時才啟動，應用程式結束時 SHALL 關閉子程序且不遺留孤兒行程；子程序異常結束時主程序 SHALL 自動重啟（具重試上限與退避）並在介面反映狀態。

#### Scenario: 延遲啟動與就緒
- **WHEN** 應用程式啟動後尚未使用任何 EEG 功能
- **THEN** 不會啟動 Python 子程序；當使用者首次開啟 EEG 模組或於設定頁測試引擎時，主程序啟動 sidecar 並在就緒後回報 MNE 版本

#### Scenario: 缺少 Python 或 MNE
- **WHEN** 找不到可用的 Python 解譯器，或解譯器未安裝 MNE
- **THEN** 引擎狀態為不可用並顯示原因與安裝建議，應用程式其他功能不受影響

#### Scenario: 子程序異常結束後重啟
- **WHEN** 已就緒的 sidecar 子程序被外部終止
- **THEN** 主程序偵測到結束、依退避策略重新啟動 sidecar，介面狀態由重新連線中更新為就緒

#### Scenario: 結束應用程式時清理
- **WHEN** 使用者結束應用程式而 sidecar 正在執行
- **THEN** sidecar 子程序被終止，系統不遺留該 Python 行程

### Requirement: Python 解譯器解析

主程序 SHALL 依下列優先順序解析 EEG 引擎的 Python 解譯器：應用程式設定中的 `pythonPath`、環境變數 `MIA_PYTHON`、專案根目錄的 `.venv`（依平台選用 `bin/python` 或 `Scripts/python.exe`）、系統 PATH 中的 `python3` 或 `python`。不存在的候選 SHALL 被略過，全部失敗時 SHALL 回報明確錯誤。

#### Scenario: 使用設定中的解譯器
- **WHEN** 應用程式設定 `pythonPath` 指向存在的 Python 執行檔
- **THEN** sidecar 使用該執行檔啟動，即使 `.venv` 存在也不覆蓋

#### Scenario: 退回專案 .venv
- **WHEN** 未設定 `pythonPath` 與 `MIA_PYTHON`，且專案 `.venv` 存在
- **THEN** sidecar 使用 `.venv` 內的 Python 啟動

#### Scenario: 候選不存在時略過
- **WHEN** `pythonPath` 指向不存在的路徑
- **THEN** 該候選被略過，改用下一個可用的候選並在狀態中註明

### Requirement: EEG 檔案格式讀取

引擎 SHALL 能讀取至少 EDF（`.edf`）、BDF（`.bdf`）、BrainVision（`.vhdr`）、EEGLAB（`.set`）、FIF（`.fif`）與其他 MNE 支援的常見格式，並回傳標準化中繼資料：取樣率、通道名稱、通道類型、通道單位、訊號長度（秒）、記錄起始時間，以及事件/註記清單（onset、duration、description）。無法讀取的檔案 SHALL 回傳可讀的錯誤訊息。

#### Scenario: 讀取 EDF 檔案
- **WHEN** 使用者開啟有效的 EDF 檔案
- **THEN** 回傳的中繼資料包含取樣率、通道名稱/類型/單位、訊號長度秒數與記錄起始時間

#### Scenario: 讀取 BDF 與 BrainVision 檔案
- **WHEN** 使用者開啟有效的 `.bdf` 或 `.vhdr` 檔案
- **THEN** 引擎正確讀取並回傳標準化中繼資料

#### Scenario: 含事件註記的檔案
- **WHEN** 開啟含 annotations 的 EEG 檔案
- **THEN** 註記清單以秒為單位回傳 onset、duration 與 description，並依 onset 排序

#### Scenario: 損毀或不支援的檔案
- **WHEN** 使用者開啟損毀或格式不支援的檔案
- **THEN** 引擎回傳明確錯誤訊息，應用程式保持可用且不影響已載入的檔案

### Requirement: EEG 檔案匯入與切換

使用者 SHALL 能從 EEG 模組按鈕、首頁捷徑、應用程式選單或拖放開啟 EEG 檔案。成功開啟的檔案 SHALL 列於 aside 的檔案清單並成為目前檔案；aside SHALL 同時顯示目前檔案的可見通道清單，main SHALL 顯示波形。應用程式 SHALL 支援同時載入多個檔案並切換，開啟失敗 SHALL 顯示原因並保留原檔案。

#### Scenario: 開啟 EEG 檔案
- **WHEN** 使用者選取有效的 `.edf` 檔案
- **THEN** 檔案加入 aside 清單並成為目前檔案，main 顯示其波形，side pane 顯示其中繼資料

#### Scenario: 多檔案切換
- **WHEN** 已載入兩個 EEG 檔案且使用者點選另一個檔案
- **THEN** main 波形、aside 通道清單與 side pane 中繼資料更新為該檔案的內容

#### Scenario: 開啟失敗保留原畫面
- **WHEN** 已有載入的檔案時使用者嘗試開啟損毀檔案
- **THEN** 顯示包含原因的錯誤訊息，原檔案仍為目前檔案且波形不變

#### Scenario: 拖放 EEG 檔案
- **WHEN** 使用者將 EEG 檔案拖放至 EEG 模組的 main 區域
- **THEN** 應用程式執行與對話框開啟相同的載入流程

### Requirement: 波形畫布渲染

main SHALL 以 canvas 繪製目前時間視窗內所有可見通道的波形，每個通道佔固定高度的一列，左側顯示通道名稱，波形依振幅刻度縮放且相鄰通道不重疊。長時間範圍 SHALL 以每像素欄位的 min/max 包封值繪製以維持效能；縮放或平移後 SHALL 重新取得對應區間的資料。高解析度顯示器上 canvas SHALL 依裝置像素比調整 backing store 尺寸。

#### Scenario: 多通道繪製
- **WHEN** 載入含 19 個通道的檔案且時間視窗為 10 秒
- **THEN** canvas 繪製 19 列波形與通道名稱，各列不重疊且皆落在畫布範圍內

#### Scenario: 調整振幅刻度
- **WHEN** 使用者將振幅刻度由 20 µV 調整為 50 µV
- **THEN** 波形振幅依新刻度縮放，控制項顯示目前刻度值

#### Scenario: 長時間範圍使用包封抽樣
- **WHEN** 在寬度 1200px 的畫布檢視 600 秒的記錄
- **THEN** 引擎對每個可見通道回傳每像素欄位至多 2 個極值點（min/max），畫布據此繪製且不傳輸完整原始樣本

#### Scenario: 高解析度螢幕
- **WHEN** 裝置像素比為 2 時繪製波形
- **THEN** canvas backing store 尺寸為 CSS 尺寸的 2 倍，波形邊緣清晰不模糊

### Requirement: 時間軸導覽與縮放

使用者 SHALL 能調整顯示時間視窗長度（1–60 秒）、向左或向右平移時間位置、跳至記錄開頭或結尾，並看到目前時間範圍（起始與結束秒數及總長度）。時間視窗 SHALL 限制在錄製長度內。波形檢視器取得焦點時 SHALL 支援鍵盤操作：左右方向鍵平移 10% 視窗長度，`+`/`-` 縮放時間視窗。

#### Scenario: 縮放時間視窗
- **WHEN** 使用者將時間視窗由 10 秒改為 5 秒
- **THEN** 波形重新繪製為目前位置起 5 秒的區間，時間範圍標籤更新

#### Scenario: 平移時間軸
- **WHEN** 使用者將時間位置向前移動 5 秒
- **THEN** 波形與時間軸標籤更新，應用程式向引擎請求新區間的資料

#### Scenario: 邊界限制
- **WHEN** 時間視窗位於記錄結尾且使用者縮小視窗或嘗試繼續向右平移
- **THEN** 時間視窗被限制在錄製長度內，不顯示超出範圍的空白資料

#### Scenario: 鍵盤導覽與縮放
- **WHEN** 波形檢視器取得焦點且按下右方向鍵或 `+` 鍵
- **THEN** 分別向右平移 10% 視窗長度或縮小時間視窗長度（不小於 1 秒）

### Requirement: 通道顯示控制

aside SHALL 列出目前檔案的所有通道（名稱、類型、單位），每個通道提供可見性切換；並提供「全部顯示」與「全部隱藏」控制。被隱藏的通道 SHALL NOT 出現在波形畫布，且引擎請求 SHALL 不包含被隱藏通道的資料。點選通道 SHALL 將其設為所選通道，並在 side pane 顯示該通道的詳細資訊與頻譜。

#### Scenario: 隱藏單一通道
- **WHEN** 使用者將通道 `Fz` 切換為隱藏
- **THEN** 波形畫布不再繪製 `Fz` 列，其餘可見通道重新排列填滿畫布

#### Scenario: 全部隱藏與全部顯示
- **WHEN** 使用者點擊「全部隱藏」
- **THEN** 畫布不繪製任何波形並顯示沒有可見通道的提示；點擊「全部顯示」後恢復所有通道

#### Scenario: 選取通道
- **WHEN** 使用者點選通道 `Cz`
- **THEN** `Cz` 成為所選通道，side pane 顯示其詳細資訊與 PSD 圖表

### Requirement: 事件與註記標記

波形畫布 SHALL 以垂直線與文字標籤標示落在目前時間視窗內的 annotations；side pane（或 aside）SHALL 依 onset 排序列出全部 annotations（onset、duration、description）。點擊 annotation SHALL 將時間視窗移至包含該事件的位置。無 annotations 時 SHALL 顯示無事件狀態。

#### Scenario: 繪製事件標記
- **WHEN** 目前時間視窗內有兩個 annotations
- **THEN** 畫布在對應時間的 x 位置繪製兩條垂直線，並在線旁顯示其 description 標籤

#### Scenario: 點擊事件跳轉
- **WHEN** 使用者點擊列表位於 125.0 秒的 annotation
- **THEN** 目前時間視窗移動至包含 125.0 秒的範圍，該事件標記隨之可見

#### Scenario: 無事件
- **WHEN** 目前檔案沒有任何 annotations
- **THEN** 畫布不繪製事件線，清單區域顯示無事件提示

### Requirement: 頻譜分析

對所選通道，side pane SHALL 顯示功率譜密度（PSD）圖表，頻率範圍自 0 Hz 至 Nyquist 頻率（至少顯示至 45 Hz，若 Nyquist 較低則至 Nyquist），y 軸以 dB 表示，並顯示峰值頻率（Hz）。切換所選通道或檔案時 SHALL 重新計算；計算失敗時 SHALL 顯示錯誤而不影響波形檢視。

#### Scenario: 顯示 PSD 圖表
- **WHEN** 使用者選取通道 `Cz`
- **THEN** side pane 以所選通道資料繪製 PSD 曲線（x 軸 Hz、y 軸 dB）並顯示峰值頻率數值

#### Scenario: 切換通道更新頻譜
- **WHEN** 所選通道由 `Cz` 改為 `Pz`
- **THEN** side pane 重新載入並顯示 `Pz` 的 PSD 與峰值頻率

#### Scenario: 頻譜計算失敗
- **WHEN** 引擎回傳頻譜計算錯誤
- **THEN** side pane 顯示錯誤訊息，波形畫布與其他控制仍可正常操作

### Requirement: EEG 中繼資料面板

side pane SHALL 顯示目前 EEG 檔案的錄製資訊：檔名、格式、取樣率、通道數、訊號長度（秒）、記錄起始時間（若存在）、高/低通濾波設定（若存在）與註記數量，並顯示 EEG 引擎狀態（就緒或不可用）。

#### Scenario: 顯示錄製資訊
- **WHEN** 開啟有效的 EDF 檔案
- **THEN** side pane 顯示檔名、格式 EDF、取樣率、通道數、訊號長度與記錄起始時間

#### Scenario: 切換檔案更新中繼資料
- **WHEN** 目前檔案切換至另一個 EEG 檔案
- **THEN** side pane 的錄製資訊更新為新檔案的內容
