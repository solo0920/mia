# local-tracker-spool Specification

## Purpose

定義 MIA AI Platform 的第一個可落盤追蹤 runtime：可替換 Tracker interface 與以 SQLite WAL 實作的 LocalTracker append-only event spool，涵蓋事件信封、耐久寫入、崩潰復原、冪等同步與 `tracking_status` 契約。

## Requirements

### Requirement: Tracker interface 與 LocalTracker 邊界

系統 SHALL 提供可替換的 `Tracker` interface（`start_run`、`log_params`、`log_metrics`、`set_tags`、`log_artifact`、`end_run` 語意），並由 LocalTracker 將事件持久化到 append-only SQLite WAL event spool。LocalTracker SHALL 只負責事件緩衝與同步書籤，MUST NOT 建立第二套 Experiment Registry，也 MUST NOT 匯入或呼叫 MLflow。

#### Scenario: 一次 Run 的完整事件序列
- **WHEN** 呼叫端以 MIA 產生的 `RUN-0001` 開啟 LocalTracker run，記錄 params、metrics、tags，關閉 run
- **THEN** spool 依序保存 run_started、params_logged、metrics_logged、tags_logged、run_finished 事件，且沒有任何網路或 MLflow 呼叫

#### Scenario: 不以 LocalTracker 取代正式 Registry
- **WHEN** 查詢 LocalTracker 的公開能力
- **THEN** 它只提供事件寫入、讀取、同步書籤與狀態查詢，不提供 Experiment／Model Registry 或 UI 查詢功能

### Requirement: 事件信封與連續序列

每個 tracker event SHALL 包含 UUID `event_id`、MIA `run_id`、每 Run 從 1 開始連續遞增的 `sequence_number`、`event_type`、MIA 控制平面 `timestamp`、已通過 sanitizer 的 `payload` 與 canonical SHA-256 `payload_hash`。重複 `event_id`、sequence gap、payload hash 不符或 schema 無效 MUST 被拒絕且不得覆寫既有事件。

#### Scenario: Sequence gap 被偵測
- **WHEN** spool 或匯入資料中 sequence_number 從 1 跳到 3
- **THEN** 驗證失敗並回傳 `EVENT_SEQUENCE_GAP`

#### Scenario: Payload 被竄改
- **WHEN** 事件 payload 內容被修改但 `payload_hash` 未同步更新
- **THEN** 驗證失敗並回傳 `EVENT_PAYLOAD_HASH_MISMATCH`

#### Scenario: 重複 event_id
- **WHEN** 呼叫端嘗試以已存在的 `event_id` 再寫入一筆事件
- **THEN** 寫入被拒絕或回傳原本事件，spool 中不得出現重複事件

### Requirement: SQLite WAL 耐久性與崩潰復原

LocalTracker MUST 以 SQLite WAL 與交易原子寫入事件，僅在交易成功落盤後回報成功；程序重啟後 SHALL 復原最後已提交的 sequence 與未同步事件。磁碟空間不足、fsync／交易失敗或 SQLite 損壞 MUST 明確回報錯誤並保留錯誤紀錄，MUST NOT 靜默丟棄事件或誤報成功。

#### Scenario: 交易成功後重開可復原
- **WHEN** LocalTracker 寫入 3 筆事件並關閉，再以同一 spool 路徑重新開啟
- **THEN** 3 筆事件仍存在且下一筆事件 sequence_number 為 4

#### Scenario: 磁碟空間不足
- **WHEN** 寫入事件或 staged artifact 時可寫入容量不足（可注入的容量檢查失敗）
- **THEN** 操作回傳 `SPOOL_CAPACITY_EXCEEDED` 或 `SPOOL_WRITE_FAILED`，不新增半寫入事件，先前已提交事件保持完整

#### Scenario: Spool 損壞被偵測
- **WHEN** SQLite 資料列中的 payload 或 hash 被外部竄改
- **THEN** 讀取驗證回報 `EVENT_PAYLOAD_HASH_MISMATCH` 或 `SPOOL_CORRUPTED`，並保留可讀的錯誤紀錄，不靜默略過該筆事件

### Requirement: 冪等同步計畫與 tracking status

LocalTracker SHALL 提供以 `event_id` 為冪等鍵的同步計畫，只回傳尚未標記同步成功的事件；呼叫端確認成功後 MUST 以交易標記 `synced`，重複標記 MUST 冪等。`tracking_status` 僅允許 `local_only → pending → synced | failed` 與 `failed → pending`；非法轉移 MUST 被拒絕，`synced` 不可倒退。

#### Scenario: 同步重試不重送已同步事件
- **WHEN** 同步計畫先回傳事件 A、B，之後 A 被標記 synced，再次要求同步計畫
- **THEN** 第二次只回傳 B，重複標記 A 為 synced 不會產生錯誤或重複事件

#### Scenario: 同步失敗保留待同步事件
- **WHEN** 同步失敗且 tracking_status 標記為 failed，之後改回 pending 重試
- **THEN** 事件仍保留於 spool 且可再次進入同步計畫，`failed → pending` 合法而 `synced → pending` 被拒絕

### Requirement: 結構化 set_tags 白名單

`set_tags` SHALL 只接受結構化白名單 key（例如 `dataset_snapshot_id`、`execution_manifest_id`、`model_name`、`code_bundle_hash`、`template_id`）與安全型別值，並寫入 additive 新增的 `tags_logged` 事件；其他 key、自由文字或疑似 PHI 值 MUST 被拒絕。 schema 與 validator 的更新 MUST 為 additive-only，維持既有 paper exercise 與契約測試通過。

#### Scenario: 白名單 tags 可記錄
- **WHEN** 呼叫 `set_tags({"model_name": "EEGNet", "execution_manifest_id": "EM-0001"})`
- **THEN** spool 寫入 `tags_logged` 事件且 payload 僅含這兩個結構化欄位與有效 payload_hash

#### Scenario: 非白名單 tag 被拒絕
- **WHEN** 呼叫 `set_tags({"notes": "free text"})` 或包含 patient ID 的 tag
- **THEN** 回傳 `PHI_GATE_REJECTED`，不寫入事件且錯誤訊息不回印原值
