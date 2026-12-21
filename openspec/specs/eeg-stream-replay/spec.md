# eeg-stream-replay Specification

## Purpose

定義 MIA 本機 fixture EDF 重播來源的固定取樣切塊、串流事件欄位、來源時間與播放速度節奏，以及有限容量 NumPy 環形緩衝區的背壓與溢位丟棄行為。

## Requirements

### Requirement: 內建 fixture 重播來源
系統 SHALL 以內建 `fixture.edf` 作為本 change 唯一重播來源，以 MNE 讀取並轉為 µV，保留通道順序 `Fz`、`Cz`、`Pz`、`Oz`、256 Hz 取樣率與 2560 個樣本的原始樣本值；MUST NOT 濾波、重取樣、量化或修改來源檔，並 MUST 在建立工作階段時驗證來源 SHA-256 與中繼資料。

#### Scenario: 讀取 fixture 中繼資料與樣本
- **WHEN** 以內建 fixture 建立重播工作階段
- **THEN** 來源中繼資料為 4 通道 `Fz`/`Cz`/`Pz`/`Oz`、`sampling_rate` 256 Hz、`sample_count` 2560、長度 10 秒、`unit` 為 `µV`，且樣本值與 MNE 讀取後換算 µV 的來源陣列一致

#### Scenario: 重播具可重現性
- **WHEN** 對同一 fixture 建立兩個工作階段並比較相同 `first_sample_index` 的樣本與訊號時間
- **THEN** 兩個工作階段的樣本值、通道順序與 `signal_timestamp` 完全相同

#### Scenario: 來源無效時 fail closed
- **WHEN** fixture 不存在、損毀或 SHA-256 與內建版本不符
- **THEN** 工作階段建立失敗並回傳可讀的來源錯誤，不進入 READY、不輸出任何 chunk，且服務保持可用

### Requirement: 固定訊號切塊與樣本索引
重播來源 SHALL 以名目 125 ms 的訊號窗切塊；每塊樣本數 MUST 為 `max(1, round(sampling_rate × 0.125))`，`sequence` 自 0 單調遞增，`first_sample_index` 為錄音內 0 起算首樣本索引，`sample_count` 為實際樣本數。最後不足一塊時 MUST 只包含實際樣本，不得補值或拉伸。工作階段描述、摘要與狀態事件 MUST 回報 `total_chunks = ceil(sample_count / chunk_size)`（fixture 為 80）與 `total_samples`；任何資料 chunk 的 `sequence` MUST 位於 `0..total_chunks-1`，且最後一塊的 `sequence` MUST 為 `total_chunks-1`。

#### Scenario: fixture 完整重播的切塊
- **WHEN** 重播完整 256 Hz、2560 樣本的 fixture
- **THEN** 工作階段描述與狀態事件的 `total_chunks` 為 80、`total_samples` 為 2560，產生 80 個 chunk，`sequence` 為 0 至 79，每個 chunk 的 `first_sample_index` 為 `sequence × 32`、`sample_count` 為 32

#### Scenario: 尾段不足一個 chunk
- **WHEN** 來源剩餘樣本少於一個名目 chunk
- **THEN** 最後 chunk 的 `sample_count` 等於剩餘樣本數，`samples` 長度等於實際樣本數，且品質旗標包含 `partial_chunk` 與 `end_of_stream`

#### Scenario: 完整 chunk 結尾標記
- **WHEN** 送出最後一個剛好滿 chunk 的資料塊
- **THEN** 該 chunk 的品質旗標包含 `end_of_stream`，且後續不再有同工作階段的資料 chunk

### Requirement: 串流 chunk 事件必要欄位
每個串流 chunk 事件 MUST 為 JSON 物件，包含 `type`、`session_id`、`stream_id`、`sequence`、`first_sample_index`、`signal_timestamp`、`received_timestamp`、`sampling_rate`、`sample_period_ns`、`channels`、`sample_count`、`unit`、`source_node_id`、`quality_flags`、`processing_version`、`request_id`、`dataset_id`、`dataset_version` 與二維 `samples`，且 `samples` 的軸順序 MUST 與 `channels` 一致。

#### Scenario: 驗證必要欄位與型別
- **WHEN** 主程序收到任一資料 chunk
- **THEN** 事件含上述全部欄位；`sequence`、`first_sample_index`、`sample_count`、`sample_period_ns` 為整數，`sampling_rate` 為有限數值，`channels` 為非空字串陣列，`samples` 為 `channels.length × sample_count` 的二維數值陣列

#### Scenario: 來源與契約版本標記
- **WHEN** 檢查 fixture 重播 chunk
- **THEN** `source_node_id` 為 `local-replay`、`unit` 為 `µV`、`quality_flags` 為字串陣列、`processing_version` 為非空版本字串，且 `session_id`、`stream_id`、`request_id`、`dataset_id`、`dataset_version` 與工作階段描述一致

### Requirement: 訊號時間與接收時間分離
`signal_timestamp` MUST 為 chunk 首樣本的來源時間（EDF 錄製起始時間加 `first_sample_index / sampling_rate`，UTC ISO 8601）；`received_timestamp` MUST 為伺服器將 chunk 寫入緩衝區時的 UTC ISO 8601 牆鐘時間；`sample_period_ns` MUST 為整數奈秒。訊號時間與取樣週期 MUST NOT 因播放速度、暫停或重連而改變。

#### Scenario: fixture 訊號時間計算
- **WHEN** 送出 `first_sample_index` 為 32 的 chunk
- **THEN** `signal_timestamp` 表示 `2026-01-15T08:30:00.125000Z`（EDF 錄製起始時間加 0.125 秒），`sample_period_ns` 為 `3906250`

#### Scenario: 速度與暫停不改變訊號時間
- **WHEN** 以 4× 速度重播或在 chunk 之間暫停 5 秒後恢復
- **THEN** 相同 `first_sample_index` 的 `signal_timestamp`、`sample_period_ns` 與樣本值保持不變，只有 `received_timestamp` 反映新的牆鐘接收時間

### Requirement: 播放速度僅影響發送節奏
播放速度 SHALL 預設為 1.0，API MUST 只接受 0.25 至 8.0 的有限數值；速度僅改變相鄰 chunk 的牆鐘節奏（名目訊號窗長度除以速度），MUST NOT 改變 `sampling_rate`、`sample_period_ns`、`signal_timestamp`、`first_sample_index`、`sequence` 或樣本值。無效速度 MUST 被拒絕且不改變目前狀態。

#### Scenario: 高速重播不改變訊號定義
- **WHEN** 將播放速度設為 4.0 後重播 fixture
- **THEN** chunk 的 `sampling_rate`、`sample_period_ns`、`signal_timestamp`、索引與樣本值和 1.0 速度時相同，僅相鄰 `received_timestamp` 的牆鐘間隔縮短

#### Scenario: 執行中變更速度保持連續
- **WHEN** RUNNING 時將速度由 1.0 改為 2.0 再改為 0.5
- **THEN** 後續 chunk 的 `sequence` 與 `first_sample_index` 保持連續且無重複，狀態回報新速度

#### Scenario: 拒絕無效速度
- **WHEN** 送出 0、負數、NaN、Infinity 或大於 8.0 的速度
- **THEN** 命令被拒絕並回傳驗證錯誤，速度與工作階段狀態維持不變

### Requirement: 有界 NumPy 環形緩衝區
每個工作階段 MUST 配置有限容量的 NumPy 環形緩衝區，預設容量為 32 個未發送 chunk（測試可覆寫）；容量 MUST 與串流總長度無關，樣本、中繼資料與索引不得超出配置上限。工作階段停止、失敗或清理後 MUST 釋放緩衝區內容與參考。

#### Scenario: 容量固定且不隨串流成長
- **WHEN** 重播 80 個 chunk 且消費者正常發送或刻意變慢
- **THEN** 任一時間緩衝區佔用的 chunk 數不超過配置容量，配置的儲存與型別在建立後不因資料量增加而擴張

#### Scenario: 清理釋放緩衝區
- **WHEN** 工作階段進入 STOPPED 或 FAILED 並完成清理
- **THEN** 緩衝區計數為 0、樣本參考已釋放，且任何後續寫入都不被接受

#### Scenario: 測試覆寫容量
- **WHEN** 以容量 4 建立測試工作階段
- **THEN** 緩衝區最多保存 4 個未發送 chunk 並依相同溢位規則運作

### Requirement: 溢位時丟棄最舊未發送區塊
當環形緩衝區已滿而來源要寫入新 chunk 時，系統 MUST NOT 無界阻塞或成長；MUST 丟棄最舊且尚未發送、非傳送中的 chunk 以容納最新 chunk。序號 MUST 在寫入前配發，消費者 MUST 能觀察到遞增序號的缺口，以及 `droppedChunks`、`droppedSamples` 與最後丟棄序號範圍；不得重排、覆寫已發送 chunk 或發出重複序號。測試 MUST 能注入慢速或暫停的消費端（或等效可覆寫容量／節奏機制），在 10 秒 fixture 內可重現地觸發溢位，不得依賴實際長時間等待或正常播放自然發生。

#### Scenario: 滿載時覆寫最舊資料
- **WHEN** 容量 4 的緩衝區持有 sequence 0、1、2、3 且來源寫入 sequence 4
- **THEN** sequence 0 被丟棄、sequence 4 被保留，`droppedChunks` 增為 1、`droppedSamples` 增加 sequence 0 的樣本數，丟棄範圍回報 sequence 0

#### Scenario: 慢消費者造成連續缺口
- **WHEN** WebSocket 消費者停滯導致多次溢位後恢復接收
- **THEN** 下一筆送出的 chunk 為緩衝區中最新的可用 sequence，序號缺口連續且與丟棄計數一致，樣本矩陣未混入被丟棄 chunk 的資料

#### Scenario: 注入慢速消費者觸發溢位
- **WHEN** 測試以可注入的慢速或暫停消費端搭配縮小容量重播 10 秒 fixture，使來源在消費者恢復前寫入超過容量
- **THEN** 不需實際等待即可確定性觸發溢位，`droppedChunks` 大於 0、`droppedSamples` 等於被丟棄 chunk 樣本數總和、最舊 sequence 被丟棄而最新 chunk 保留，且序列缺口與 dropped 統計可由 API／監控觀察

#### Scenario: 未溢位時序列連續
- **WHEN** 消費者即時接收且緩衝區從未滿載
- **THEN** `droppedChunks` 與 `droppedSamples` 維持 0，sequence 無缺口
