# evaluation-governance Specification

## Purpose

定義 Evaluation Center 的治理與介面：不可變 EvaluationManifest／Report、TestEvaluationUsage 使用紀錄與確認性核准、核准模板 registry、candidate ModelVersion 建立、API／CLI 與 audit。

## Requirements

### Requirement: EvaluationManifest 與 EvaluationReport 持久化

系統 SHALL 建立不可變 `EvaluationManifest`，綁定 snapshot／test_split_hash、label／preprocessing spec、model spec、model artifact、frozen preprocessing state、核准模板、任務 tolerance policy、執行環境與 approval ID。評鑑完成後 MUST 儲存 hash 驗證的 `EvaluationReport`（含 additive baseline comparison 欄位）並保持 manifest／report 不可原地修改；失敗、環境不一致或重現性警告的報告狀態 MUST 與 validator 規則一致。

#### Scenario: 建立正式評鑑 manifest 與 report
- **WHEN** 使用有效核准模板、model artifact、snapshot 與 approval ID 建立評估並完成執行
- **THEN** EM 與 EVAL 報告通過 schema／hash／semantic 驗證並持久化，report 綁定 manifest、model artifact 與 environment

#### Scenario: 不可變報告遭修改
- **WHEN** 直接修改已儲存 EvaluationReport 的 metrics 或 baseline comparison 而沒有重新建立版本
- **THEN** 驗證回傳 `IMMUTABLE_RECORD_MODIFIED` 或 `EVALUATION_REPORT_HASH_MISMATCH`

### Requirement: TestEvaluationUsage 帳本與確認性核准

每次使用 test split 評鑑 MUST 建立 TestEvaluationUsage，記錄 evaluation_id、snapshot、test_split_hash、model version／artifact、evaluator／container、purpose（exploratory／confirmatory）、operator、executed_at 與 approval_id。Confirmatory MUST 有非空 approval_id；同一 test_split_hash 的重複 confirmatory MUST 使用新 approval_id，重用 MUST 被拒絕，且 report MUST 標記 contamination risk 為 `possible`（首次為 `none`）。Exploratory 與 confirmatory 不得混淆。

#### Scenario: Confirmatory 未核准
- **WHEN** purpose=confirmatory 但 approval_id 為空或 null
- **THEN** 回傳 `CONFIRMATORY_APPROVAL_REQUIRED`，不完成正式報告

#### Scenario: 重複確認性使用
- **WHEN** 同一 test_split_hash 已有一次 confirmatory，第二次提交新 approval_id
- **THEN** 建立新的 usage，report.test_contamination_risk 必須為 possible；重用舊 approval_id 回傳 `REPEAT_APPROVAL_REUSED`

### Requirement: 核准模型模板 Registry

系統 SHALL 提供 Model Template Approval registry，保存 `template_id`、`template_version`、`template_sha256`、`approved_by`、`approved_at` 與 `approval_record_id`；操作需透過具權限的 CLI／API 並寫入 audit。正式評鑑與 model package 驗證 MUST 使用 registry 中核准且 hash 相符的模板；未登錄、已撤銷或 hash 不符 MUST 被拒絕。

#### Scenario: 核准模板登錄與查詢
- **WHEN** 授權操作者登錄具完整 metadata 與 SHA-256 的模型模板
- **THEN** registry 保存不可變核准紀錄並可由 evaluation manifest 查詢驗證，audit chain 新增事件

#### Scenario: 未核准模板被拒絕
- **WHEN** 使用不在 registry、已撤銷或 hash 不符的 template id 建立 evaluation manifest
- **THEN** 回傳 `TEMPLATE_NOT_APPROVED` 或 `TEMPLATE_MISMATCH`，不啟動評鑑

### Requirement: Candidate ModelVersion 建立

當正式 EvaluationReport 狀態為 `complete` 且對應 TestEvaluationUsage 已建立時，系統 SHALL 建立 `ModelVersion` candidate，綁定 source_run_id、model artifact id／SHA-256、dataset snapshot、model spec 與 evaluation report id，並設 `status=candidate`、`human_review_status=pending`。環境不一致、重現性警告或失敗報告 MUST NOT 自動建立 candidate；本 change MUST NOT 實作 validated／released 狀態推進或完整 Model Registry UI。

#### Scenario: 完整評鑑後建立 Candidate
- **WHEN** 正式報告完成且 usage 已成功記錄
- **THEN** 建立 MVER 紀錄並通過 `validate_model_version`，狀態為 candidate、human_review_status 為 pending

#### Scenario: 警告或失敗報告不建立 Candidate
- **WHEN** EvaluationReport 狀態為 environment_mismatch、reproducibility_warning 或 failed
- **THEN** candidate 建立被拒絕並回傳 `EVALUATION_NOT_COMPLETE`，不產生可用 candidate

### Requirement: Evaluation API／CLI 與 Audit

系統 SHALL 提供 FastAPI `/api/v1/ai/evaluations...` 與 CLI（例如 `scripts/datasets/run_evaluation.py`）以建立、查詢與重跑受控評鑑；API MUST 沿用既有 Bearer token 驗證，回傳結構化錯誤碼且不洩漏 secrets／PHI。評鑑 manifest 建立、sandbox 啟動、report 完成／失敗、usage 建立、模板核准與 candidate 建立 MUST 寫入 hash-chained audit。

#### Scenario: 經 CLI／API 完成評鑑
- **WHEN** 以有效 token 與核准輸入呼叫 evaluation API／CLI
- **THEN** 回傳 evaluation_id、report 狀態、metrics 摘要與 candidate model_version_id（若適用），audit chain 可驗證

#### Scenario: 未授權或非法輸入
- **WHEN** 未帶有效 token 或提交不完整／被竄改輸入
- **THEN** 回傳 401 或結構化驗證錯誤，不啟動容器、不建立 report／usage／candidate
