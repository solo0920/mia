# tracker-phi-artifact-gate Specification

## Purpose

定義 Tracker runtime 的強制 PHI Gate：TelemetrySanitizer 的白名單與 pattern 輔助掃描、受控 artifact staging 目錄與隱私／路徑／類型政策，確保事件與暫存 artifact 不會在未過濾情況下落盤或外流。

## Requirements

### Requirement: TelemetrySanitizer 白名單優先

TelemetrySanitizer SHALL 在事件寫入前依 `event_type` 執行 payload key 白名單、型別限制與值掃描；自由文字備註、PHI 類 key（patient/name/dob/notes/subject 等）與未允許 key MUST 以 `PHI_GATE_REJECTED` 拒絕。Pattern scan（email、URL、SSN、labeled ID/name/DOB、長數字）僅作輔助；拒絕錯誤 MUST NOT 回印原值，亦不得將未過濾 payload 寫入 spool 或 log。

#### Scenario: 白名單外 key 被拒絕
- **WHEN** 呼叫端嘗試記錄 `params_logged` 的 `notes` 或 `patient_id` 欄位
- **THEN** 回傳 `PHI_GATE_REJECTED`，spool 新增事件數為 0，錯誤訊息與錯誤紀錄不含該 key 的值

#### Scenario: 白名單值的 PHI pattern
- **WHEN** `run_finished.status` 的值為 `alice@example.com` 或其他 PHI 樣式字串
- **THEN** 回傳 `PHI_GATE_REJECTED` 且錯誤訊息不包含該字串

#### Scenario: 合法結構化 telemetry 可通過
- **WHEN** 記錄 `params_logged` 的 `batch_size`、`learning_rate`、`epochs`、`seed` 數值
- **THEN** sanitizer 回傳經過驗證的 payload 並允許寫入 event

### Requirement: LocalArtifactStager 路徑與類型 Gate

系統 SHALL 提供受控本機 artifact staging（`LocalArtifactStager`），僅寫入 MIA 控制的 staging root；絕對路徑、`..`、反斜線、symlink／解析後越界路徑與未核准來源 workspace MUST 被拒絕。Stager MUST 以白名單檢查 artifact type、副檔名、大小與 privacy 分類，禁止原始 EDF／DICOM，並要求 checkpoint／model artifact 為 restricted 與 restricted governance 存取。

#### Scenario: 路徑穿越被拒絕
- **WHEN** 嘗試以 `../evil.json`、`/tmp/evil.json` 或指向 staging root 外的 symlink 作為 staging 目標
- **THEN** 回傳 `UNSAFE_PATH` 或 `ARTIFACT_PATH_DENIED`，staging root 外不產生任何檔案

#### Scenario: 原始 EDF 或 DICOM 被拒絕
- **WHEN** 嘗試以 `artifact_type=metrics` 上傳 `raw.edf`，或以未允許類型／副檔名 staging
- **THEN** 回傳 `ARTIFACT_EXTENSION_NOT_ALLOWED` 或 `ARTIFACT_TYPE_NOT_ALLOWED`，不建立 staged artifact

#### Scenario: Checkpoint 權限不足被拒絕
- **WHEN** 嘗試以 `privacy_class=internal` 或 `access_policy=project_reviewers` staging checkpoint／model artifact
- **THEN** 回傳 `ARTIFACT_PRIVACY_POLICY_VIOLATION` 或 `ARTIFACT_ACCESS_POLICY_VIOLATION`

### Requirement: Artifact Staging 原子性與失敗清理

LocalArtifactStager MUST 先將內容寫入受控暫存檔、計算並驗證 SHA-256／大小與政策，再以 atomic rename 轉為 staged artifact；任何寫入、容量、hash、政策或 rename 失敗 MUST 清理未完成暫存檔或標記可追蹤 orphan，不得留下看似成功的部分檔案，且不得影響既有 staged artifacts。

#### Scenario: 成功 staging 與 hash 驗證
- **WHEN** staging 一個符合 manifest 政策的 metrics JSON 檔案
- **THEN** 回傳含 artifact_id、類型、sha256、size、staged 路徑與建立時間的 metadata，檔案內容 hash 與回傳值一致，暫存檔已不存在

#### Scenario: 寫入中途失敗
- **WHEN** 模擬寫入或 rename 在完成前失敗
- **THEN** staging 回傳結構化錯誤，最終 staged 路徑不存在，殘留 temp 檔被清理或標記 orphan，既有 staged artifacts 不變

### Requirement: Staging 與事件關聯且不冒充正式 ArtifactRecord

Stager 成功 staging 後 SHALL 透過 LocalTracker 寫入 `artifact_staged` 事件，payload 僅含白名單欄位（artifact_id、artifact_type、size_bytes）；staging metadata MUST NOT 被標示為正式 MIA `ArtifactRecord` 或 `available` 狀態，正式登錄仍須由 `add-execution-manifest` 的受 fencing 保護流程完成。系統文件與 UI 文案 MUST NOT 宣稱 pattern scan 能保證清除所有 PHI。

#### Scenario: Staging 發出事件
- **WHEN** LocalArtifactStager 完成一次合法 staging
- **THEN** LocalTracker spool 新增對應 `artifact_staged` 事件，且沒有建立正式 ArtifactRecord

#### Scenario: 文件不誇大 PHI 保證
- **WHEN** 檢視 tracker／artifact gate 文件
- **THEN** 明確說明 pattern scan 僅為輔助、無法保證清除所有 PHI，模型權重與圖表依賴來源限制、存取政策與人工審核
