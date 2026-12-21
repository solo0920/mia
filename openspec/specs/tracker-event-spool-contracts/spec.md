# tracker-event-spool-contracts Specification

## Purpose

定義可替換的 Tracker interface、LocalTracker append-only event spool 契約、同步冪等與 crash recovery 規則，以及 Source／Telemetry／Artifact 三層 PHI Gate；Foundation 不安裝 MLflow、不實作 LocalTracker runtime。

## Requirements

### Requirement: 可替換 Tracker interface 與 LocalTracker 定位

MIA 訓練程式 SHALL 透過統一 Tracker interface 的語意（start_run、log_params、log_metrics、set_tags、log_artifact、end_run）記錄執行事件，不得直接依賴 MLflow SDK。LocalTracker SHALL 只是 append-only event spool 與 artifact staging，不是第二套完整 registry 或 MLflow UI；正式 Job／Run／Artifact 關係與追蹤狀態 MUST 保存在 MIA domain records。第一版 Foundation MUST NOT 安裝或啟用 MLflow，MLflow adapter 留待有實際比較需求時另開 change。

#### Scenario: 離線訓練仍可記錄
- **WHEN** 在沒有 MLflow 的環境完成一次 paper exercise RUN-0002
- **THEN** Run 的 tracking_status 為 `local_only`，Tracker event spool 仍保存 run_started、params_logged、metrics_logged、artifact_registered、run_finished 事件

#### Scenario: MLflow 非核心依賴
- **WHEN** 檢查 Foundation 的模組與環境
- **THEN** 未匯入 MLflow、未新增 MLflow 套件、Event schema 不依賴 MLflow 內部資料表

### Requirement: Append-only event spool 與 crash recovery 約束

每個 tracker event MUST 包含 `event_id`（UUID）、`run_id`（MIA 產生）、每 Run 單調遞增且連續的 `sequence_number`、`event_type`、`timestamp`、`payload` 與 canonical SHA-256 `payload_hash`。同步 MUST 以 `event_id` 冪等處理，只傳送尚未同步事件；重複 event_id 不得重複寫入。LocalTracker 實作 MUST 使用原子寫入與落盤確認、重啟後恢復 sequence 與未完成事件；磁碟不足、寫入失敗或檔案損壞 MUST 明確停止／降級並保留錯誤紀錄，MUST NOT 靜默丟棄事件。Foundation SHALL 以 pure contract 測試驗證序列、冪等、損壞偵測與容量不足行為；SQLite WAL runtime 留待 `add-tracker-and-event-spool`。

#### Scenario: 重複事件冪等
- **WHEN** 對已存在的同一 `event_id` 再次呼叫 append contract
- **THEN** spool 保持不變且不新增重複事件

#### Scenario: Sequence gap 或 payload 竄改
- **WHEN** event sequence_number 跳號或 payload 被修改但 payload_hash 未更新
- **THEN** validator 回傳 `EVENT_SEQUENCE_GAP` 或 `EVENT_PAYLOAD_HASH_MISMATCH`

#### Scenario: 磁碟空間不足
- **WHEN** 可用空間小於 append 所需空間
- **THEN** contract 回傳 `SPOOL_CAPACITY_EXCEEDED`，不得靜默丟棄事件

#### Scenario: 同步只送未同步事件
- **WHEN** 同步計畫收到已同步的 event_id 集合
- **THEN** `plan_event_sync()` 只回傳尚未同步事件，重跑同步不產生重複寫入

### Requirement: 三層 PHI Gate 與 TelemetrySanitizer 白名單

比較高風險的 telemetry 與 artifact 輸出 SHALL 經過強制 PHI Gate：Source Gate 只允許核准 snapshot；Telemetry Gate MUST 以 event_type 的 payload key 白名單與型別限制為主，MUST 拒絕自由文字 notes、病患識別 key 與違反白名單的值，pattern scan（email、URL、SSN、labeled ID/name/DOB、長數字）只作為輔助並 MUST NOT 回印可疑值；Artifact Gate MUST 限制來源為核准 run workspace、artifact type／副檔名／大小白名單、禁止原始 EDF／DICOM，並將 checkpoint／model artifact 列為受限存取。文件與 UI MUST 只宣稱已套用強制過濾與稽核，MUST NOT 宣稱保證清除所有 PHI。

#### Scenario: 白名單外欄位被拒絕
- **WHEN** TelemetrySanitizer 收到 `notes`、`patient_id` 或未允許的 params key
- **THEN** 回傳 `PHI_GATE_REJECTED`，不寫入 event，且錯誤訊息不含原值

#### Scenario: Pattern 掃描輔助阻擋
- **WHEN** 白名單內字串值包含 email、長數字或其他 PHI pattern
- **THEN** 回傳 `PHI_GATE_REJECTED` 且錯誤訊息不回印該值

#### Scenario: Artifact 路徑與類型限制
- **WHEN** 嘗試上傳 `../metrics.json`、`raw.edf`、未允許的 artifact 類型或超大小檔案
- **THEN** Artifact Gate 拒絕並回傳對應錯誤（`INVALID_ARTIFACT_FILENAME`、`ARTIFACT_EXTENSION_NOT_ALLOWED`、`ARTIFACT_TYPE_NOT_ALLOWED` 或 `ARTIFACT_TOO_LARGE`）

#### Scenario: 不宣稱 PHI 保證
- **WHEN** 文件描述 Artifact Gate 對模型權重或圖表的處理
- **THEN** 明確說明無法可靠內容級掃描所有 PHI，主要依賴來源限制、存取政策與人工審核，不宣稱自動去識別化保證
