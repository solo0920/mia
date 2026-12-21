# evaluation-authority-contracts Specification

## Purpose

定義正式評鑑的權威來源、環境重現與 tolerance policy、Test Set 使用管制、核准模型模板與 model package 載入契約，以及 MIA Model Registry 狀態機；第一版不使用 MLflow Model Registry。

## Requirements

### Requirement: Evaluation Center 獨立重算正式指標

正式評鑑 SHALL 由獨立的 Evaluation 入口／Manifest 在凍結 test split 上載入核准 model artifact 並重新推論計算指標；EvaluationReport 的 `metric_authority` MUST 為 `independent_evaluation_center`。訓練程式自報的 test 指標 MUST NOT 作為正式結論，只能用於與獨立重算結果比對 `training_self_report_status`；不一致時 MUST 標記 `reproducibility_warning`，不得覆蓋獨立結果。

#### Scenario: 訓練自報與獨立結果不一致
- **WHEN** EvaluationReport 的 training_self_report_status 為 `reproducibility_warning` 但 status 仍為 `complete`
- **THEN** validator 回傳 `EVALUATION_STATUS_INCONSISTENT`，要求狀態改為 `reproducibility_warning`

#### Scenario: Per-subject 結果只含 test subjects
- **WHEN** EvaluationReport 的 per_subject 結果包含 train 或 validation 的 subject
- **THEN** validator 回傳 `PER_SUBJECT_SPLIT_LEAKAGE`

### Requirement: 重現性等級、環境一致性與事前固定 tolerance policy

EvaluationReport SHALL 記錄環境欄位與重現性等級；第一版 MUST 只承諾 `environment` 與 `computational`，MUST NOT 宣稱 `bitwise`。Training 與 evaluation environment 不一致時 MUST 標記 `environment_mismatch` 且 `environment_match: false`，不得作為正式通過。Task 的 `tolerance_policy` MUST 在正式評鑑前固定，包含 `policy_hash`、`fixed_before_evaluation: true` 與 `labels_must_match_exactly: true`；分類標籤不一致或數值超出 policy 容許範圍時 MUST 標記 `reproducibility_warning`。具體容忍數值 MUST 由先前的 checkpoint 重算實驗決定，不得事後調整。

#### Scenario: 環境不一致
- **WHEN** evaluation manifest 與 training manifest 的 environment 不同但 report 仍宣稱 environment_match 為 true
- **THEN** validator 回傳 `ENVIRONMENT_MISMATCH`；正確狀態必須是 `environment_mismatch`

#### Scenario: Tolerance policy 事後被修改
- **WHEN** 修改 tolerance_policy 的容忍值或 `fixed_before_evaluation` 而未重新驗證且欄位為 false
- **THEN** validator 回傳 `TOLERANCE_POLICY_HASH_MISMATCH` 或 `TOLERANCE_POLICY_NOT_FIXED`

#### Scenario: 不承諾 bitwise
- **WHEN** EvaluationReport 宣稱 reproducibility_level 為 `bitwise`
- **THEN** validator 回傳 `BITWISE_REPRODUCIBILITY_NOT_CLAIMED`

#### Scenario: 標籤不一致
- **WHEN** label_exact_match 為 false 但 status 仍為 `complete`
- **THEN** validator 要求 status 為 `reproducibility_warning`

### Requirement: Test Set 使用紀錄與確認性評鑑管制

每次使用 test split 評鑑 SHALL 建立 TestEvaluationUsage，記錄 evaluation_id、snapshot、test_split_hash、model version 與 artifact hash、evaluator／container、purpose（exploratory／confirmatory）、operator、executed_at 與 approval_id。Confirmatory evaluation MUST 有非空 approval_id；對同一 test_split_hash 的重複 confirmatory evaluation MUST 使用新的 approval_id，且系統 MUST 在報告標記 contamination risk；重用同一 approval_id MUST 被拒絕。Exploratory 與 confirmatory 不得混為一談。

#### Scenario: 未核准 confirmatory 評鑑
- **WHEN** purpose 為 confirmatory 但 approval_id 為空或 null
- **THEN** validator 回傳 `CONFIRMATORY_APPROVAL_REQUIRED`

#### Scenario: 重複確認性評鑑重用 approval
- **WHEN** 對同一 test_split_hash 的第二次 confirmatory evaluation 重用第一次的 approval_id
- **THEN** validator 回傳 `REPEAT_APPROVAL_REUSED`

#### Scenario: 重複使用被標記污染風險
- **WHEN** 同一 test_split_hash 已有 prior confirmatory usage，新的 confirmatory report 將 test_contamination_risk 寫為 none
- **THEN** validator 回傳 `TEST_CONTAMINATION_RISK_MISMATCH`，要求 `possible`

### Requirement: 核准模型模板與 Model Package 契約

正式評鑑 SHALL 只接受具版本、hash、核准者與核准紀錄的模板；EvaluationManifest／Report MUST 綁定相同 template id 與 hash。Model package MUST 宣告 model spec／template／weights／凍結 preprocessing state 的 hash、source bundle、environment lock、container digest 與安全相對路徑。Evaluation 必須在受限、無網路容器中只讀取核准 artifact 與 test snapshot（runtime 實作留待 `add-evaluation-center`）。

#### Scenario: 模板未核准或 hash 不符
- **WHEN** model package 或 evaluation manifest 的 template_id／template_hash 與核准紀錄不符
- **THEN** validator 回傳 `TEMPLATE_MISMATCH` 或 `TEMPLATE_NOT_APPROVED`

#### Scenario: Model package 路徑不安全
- **WHEN** model package 的 weights／preprocessing state／model card 路徑包含 `..` 或絕對路徑
- **THEN** validator 回傳 `UNSAFE_PATH`

#### Scenario: Container digest 不一致
- **WHEN** model package 的 container_digest 與環境記錄不同
- **THEN** validator 回傳 `ENVIRONMENT_MISMATCH`

#### Scenario: 凍結 preprocessing state 被替換
- **WHEN** EvaluationReport 的 preprocessing_state_sha256 與 model package 不同
- **THEN** validator 回傳 `PREPROCESSING_STATE_MISMATCH`

### Requirement: MIA Model Registry 狀態與人工審核

MIA SHALL 自行管理 ModelVersion 狀態：`candidate → evaluating → validated → released / rejected / deprecated`。`candidate` MUST NOT 直接跳到 `released`；`evaluating → validated` MUST 需要 `human_review_status: approved` 與 evaluation status `complete`；`validated → released` MUST 需要人工審核 approved。第一版 MUST NOT 使用 MLflow Model Registry 或把 MLflow stage／alias 當作臨床發布 gate。

#### Scenario: 狀態跳級被拒絕
- **WHEN** ModelVersion 由 candidate 直接要求轉為 validated 或 released
- **THEN** validator 回傳 `MODEL_STATUS_TRANSITION_INVALID`

#### Scenario: 無人工審核不能 validated
- **WHEN** evaluating → validated 但 human_review_status 為 pending
- **THEN** validator 回傳 `HUMAN_REVIEW_REQUIRED`

#### Scenario: Evaluation 未完成不能 validated
- **WHEN** evaluating → validated 且 human review 為 approved，但 evaluation status 為 reproducibility_warning
- **THEN** validator 回傳 `EVALUATION_NOT_COMPLETE`

#### Scenario: 紙上演練停在 candidate
- **WHEN** EEGMMIDB 紙上演練完成 EvaluationReport 後建立 ModelVersion
- **THEN** ModelVersion 狀態為 `candidate` 且 human_review_status 為 `pending`；紙上演練不宣告已 validated／released，也不呼叫 MLflow Model Registry
