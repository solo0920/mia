# demo-pacs-dataset Specification

## Purpose

定義 MIA 本機 PACS Demo 所需的 T0 合成 DICOM 資料集、治理中繼資料與隱私審查展示，確保資料可重現、可追溯且不引入真實病患資料或繞過既有治理閘門。

## Requirements

### Requirement: T0 PACS Demo 資料集組成

`t0-pacs-demo` 版本 `1.0.0` SHALL 由離線 deterministic generator 產生，包含同一病人 placeholder 的 3 個 Study、5 個 Series、53 個 Instance：CT 40 張（單一 Series）、MR 3 個 Series 各 4 張、CR 1 張。所有 Study SHALL 具有可區分的 StudyDescription 與固定 StudyDate，以支援同一病人的多 Study 查詢展示。Study／Series／Instance 數量、UID 清單與路徑 SHALL 由單一 canonical baseline 定義或 manifest 推導，generator、manifest、approval、seed、verify 與 golden tests MUST NOT 各自維護可獨立漂移的重複計數。

#### Scenario: Materialize 產生基準筆數
- **WHEN** 對 `t0-pacs-demo@1.0.0` 執行 materialize
- **THEN** 產生 53 個 DICOM 檔案，包含 3 個固定 StudyInstanceUID、5 個 SeriesInstanceUID、CT 40 張、MR 12 張與 CR 1 張

#### Scenario: 基準數字單一來源一致
- **WHEN** 比對 generator 輸出、manifest entries、approval `privacy_reviews`、seed 預期計數與 verify 檢查清單
- **THEN** 全部由同一份 baseline 定義／manifest 推導出相同的 3 個 Study、5 個 Series、53 個 Instance 與相同 UID 清單，且 golden 測試交叉驗證彼此一致

#### Scenario: 同一病人多 Study
- **WHEN** 查詢 `PatientID=ANONYMOUS` 的 Studies
- **THEN** 回傳 3 個 Study，且可依 StudyDescription 與 StudyDate 區分 CT、MR、CR 檢查

### Requirement: 固定 UID、時間與位元內容

Generator SHALL 以固定版本、固定 seed、manifest 相對路徑與固定演算法決定所有位元組；Study／Series／SOP Instance UID、StudyDate、StudyDescription、SeriesDescription、InstanceNumber、像素內容與檔案大小 SHALL 固定，MUST NOT 依賴系統時間、隨機數、網路或執行環境。Manifest entry 順序 SHALL 固定，使 manifest SHA-256、approval SHA-256 與逐檔 SHA-256 可重現。

#### Scenario: 重複產生結果一致
- **WHEN** 在兩個不同 data root 分別 materialize 同一版本
- **THEN** 兩個目錄中相同相對路徑檔案的位元組與 SHA-256 完全相同，且 manifest 與 lockfile 紀錄一致

#### Scenario: Generator 漂移被偵測
- **WHEN** generator 演算法或 seed 產生與固定基準不同的位元組
- **THEN** golden SHA-256 測試失敗，且既有 approval 的 privacy review 無法匹配新檔案

### Requirement: ANONYMOUS placeholder、空 PatientName 與隱私檢查

所有新合成 DICOM SHALL 使用 `PatientID=ANONYMOUS`、`PatientName` 空值（保留標準 Type 2 欄位但不填識別值）、`PatientSex=O`，不填入其他 identifying tags、private tags、Structured Report、附加物件或 `BurnedInAnnotation=YES`。既有隱私規則 SHALL NOT 被修改；在未安裝 Tesseract 的環境中，每張影像的 Privacy Inspection 結果 SHALL 為 `manual_review` 並包含 `OCR_UNAVAILABLE`，MUST NOT 為 `fail` 或 `pass`。OCR unavailable 不得被偽裝成 `privacy_inspection_passed`／`pass`；baseline approval 的預載 `manual_review_accepted` review 僅表示已人工審查並記錄，未經審查前檢查結果 SHALL 維持 `manual_review`。

#### Scenario: Privacy Inspection 結果為 manual_review
- **WHEN** 對任一產生的 DICOM 執行 `privacy-check`
- **THEN** 結果為 `manual_review`、finding 包含 `OCR_UNAVAILABLE`，且沒有 `PATIENT_IDENTIFYING_TAGS`、`PRIVATE_TAGS` 或 `BURNED_IN_ANNOTATION_MARKED`

#### Scenario: OCR unavailable 不被標示為 pass
- **WHEN** 檢查 baseline 的 approval 與 audit 事件
- **THEN** approval 使用 `manual_review_accepted` 紀錄人工審查，audit 不出現把 OCR unavailable 檔案描述為 `privacy_inspection_passed` 的結果，且移除 review 後仍回到 `PRIVACY_MANUAL_REVIEW_REQUIRED`

#### Scenario: 不更改既有治理規則
- **WHEN** 以既有 `ANONYMOUS`、`O` placeholder 規則檢查新 DICOM
- **THEN** `PatientID=ANONYMOUS`、`PatientSex=O` 與空 `PatientName` 被視為未填寫，`backend/governance/privacy.py` 無需變更

#### Scenario: PatientName 不含識別值
- **WHEN** 以 pydicom 讀取任一產生的 DICOM
- **THEN** `PatientName` 為空值、`PatientID` 為 `ANONYMOUS`、`PatientSex` 為 `O`，且 `privacy-check` 不含 `PATIENT_IDENTIFYING_TAGS`

### Requirement: 固定 Manifest、Approval 與 License Snapshot

版本控管的 `datasets/manifests/t0-pacs-demo/1.0.0.json`、`datasets/approvals/t0-pacs-demo/1.0.0.json` 與 license snapshot SHALL 為固定內容且彼此 hash 相符。Approval SHALL 預載全部 53 個檔案的 `privacy_reviews`，每筆對應實際 `file_sha256` 並使用固定 `reviewed_at` 與 `review_note`；baseline materialize／seed MUST NOT 改寫 approval。Approval reviews SHALL 在 deterministic 檔案位元組與 golden SHA-256 凍結後才產生；任何刻意更新 baseline 的程序都 MUST 同步更新 generator、manifest、approval、license snapshot 與 golden tests，不得由 runtime 自動重寫。

#### Scenario: Governance 閘門與 Lockfile 一致
- **WHEN** 執行 `verify --action demo` 與 materialize
- **THEN** gate 允許且 raw 檔案大小、actual SHA-256、manifest SHA-256、approval SHA-256 與 lockfile 全部一致

#### Scenario: 預載 Review 對應固定檔案
- **WHEN** 比對 approval 的 53 筆 privacy_reviews 與 lockfile／實際檔案 SHA-256
- **THEN** 每個 DICOM 檔案恰有一筆 `manual_review_accepted` review，且 seed 完成後 tracked approval 位元組未改變

#### Scenario: Baseline 更新順序與明確性
- **WHEN** 開發者刻意變更 generator 或 metadata 的固定基準
- **THEN** 必須先更新並通過 deterministic bytes／golden SHA-256 測試，再同步更新 manifest、approval reviews、license snapshot 與 golden metadata 測試，diff 中可清楚看到所有 baseline 變更；未完成前匯入與 golden 測試失敗

### Requirement: Manual Review 展示隔離

Manual review 展示流程 SHALL 只在暫存 workspace 與暫存 data root 操作，不得修改版本控管的 manifest／approval、正式 raw／lockfile／audit 或既有 Orthanc 資料。展示 SHALL 先重現 `PRIVACY_MANUAL_REVIEW_REQUIRED`，再於暫存 approval 記錄人工審查，最後使匯入前檢核與隔離的匯入測試成功。

#### Scenario: 阻擋到放行的完整展示
- **WHEN** 在暫存環境移除單一檔案 review 後執行匯入前檢核
- **THEN** 回傳 `PRIVACY_MANUAL_REVIEW_REQUIRED`；執行 `record-privacy-review` 後同一檔案通過檢核並可完成隔離匯入呼叫

#### Scenario: 展示不污染 Baseline
- **WHEN** Manual Review 展示完成
- **THEN** tracked approval 的 SHA-256、正式 lockfile、正式 audit 與正式 Orthanc instance 數量均與展示前相同

### Requirement: 假 PHI 拒絕案例隔離

既有 `tests/fixtures/dicom-privacy/privacy_patient_tags.dcm` SHALL 僅用於拒絕案例展示，MUST NOT 列入 `t0-pacs-demo` 或其他 approved dataset，也不得 materialize 至正式 raw。`privacy-check` 對該檔 SHALL 回報 `fail` 與 `PATIENT_IDENTIFYING_TAGS`；暫存 workspace 的匯入前檢核 SHALL 在任何 HTTP 請求前拒絕，且 `fail` MUST NOT 可被人工審查放行。

#### Scenario: Privacy Check 拒絕假 PHI
- **WHEN** 對 `privacy_patient_tags.dcm` 執行 `privacy-check`
- **THEN** 結束碼非 0，結果 `status=fail` 且 finding 包含 `PATIENT_IDENTIFYING_TAGS`

#### Scenario: 閘門在 HTTP 前拒絕
- **WHEN** 在暫存 workspace 以包含假 PHI 檔的測試 metadata 呼叫匯入前檢核
- **THEN** 回傳 `PRIVACY_INSPECTION_FAILED`、未送出任何 HTTP 請求，且嘗試 `record-privacy-review` 仍被拒絕
