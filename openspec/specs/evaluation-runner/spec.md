# evaluation-runner Specification

## Purpose

定義 MIA Evaluation Center 的獨立評鑑執行：受限容器中載入核准模型、在凍結 test split 重算正式指標與 baseline、檢查環境重現性與事前固定 tolerance policy。

## Requirements

### Requirement: 受限容器與 test-only 資料存取

Evaluation Center SHALL 只透過受限 Docker container（固定 container digest、`network=deny_all`、CPU／RAM／GPU／磁碟上限）執行正式評鑑；容器 MUST 只唯讀掛載核准 model package 與凍結 test snapshot，不掛載 train／validation 資料或原始病患 Library，輸出僅寫入受控目錄。缺少安全容器能力時 MUST 拒絕正式評鑑，不得降級在無隔離程序中執行後標為正式通過。

#### Scenario: 安全容器執行
- **WHEN** 啟動一次正式確認性評鑑
- **THEN** container 僅有 model package 與 test snapshot 唯讀挂載、無網路、資源受限，執行後僅將結果寫入受控 output 目錄

#### Scenario: Sandbox 不可用
- **WHEN** 執行環境缺少必要 Docker／限制能力
- **THEN** 評鑑回傳 `EVALUATION_SANDBOX_UNAVAILABLE`，不產生正式 Report 或 candidate ModelVersion

### Requirement: 核准模板與安全模型載入

正式評鑑 SHALL 只接受具版本、SHA-256、核准者與 approval_record_id 且與 EvaluationManifest hash 相符的核准模板。容器內 MUST 驗證 model package manifest、所有安全相對路徑與 hash，使用核准模板建立模型架構，並以 `torch.load(weights_only=True)` 載入 `weights.pt`；必須驗證 model spec、input／output shape 與 preprocessing state hash。未核准模板、任意程式碼、路徑穿越或 hash 不符 MUST 被拒絕。

#### Scenario: 核准模板載入成功
- **WHEN** EvaluationManifest 綁定有效核准模板與完整 model package
- **THEN** container 驗證所有 hash、安全路徑與 model package manifest 後成功載入模型與 frozen preprocessing state

#### Scenario: 竄改或不安全 Model Package
- **WHEN** weights hash 不符、包含 `..` 路徑或模板未核准
- **THEN** 回傳對應 `ARTIFACT_HASH_MISMATCH`、`UNSAFE_PATH` 或 `TEMPLATE_NOT_APPROVED`，不執行推論

### Requirement: 獨立重算正式指標與 Baseline 對照

Evaluation Center MUST 在凍結 test split 上獨立推論並重算 balanced accuracy、macro F1、Cohen's kappa、confusion matrix 與 per-subject metrics；`metric_authority` MUST 為 `independent_evaluation_center`。同時 MUST 計算 majority-class 與簡單 logistic regression baseline（使用既有 numpy／torch，不新增 sklearn），並以 additive EvaluationReport 欄位保存 baseline comparison。訓練程式自報數字 MUST NOT 成為正式指標，只能影響 `training_self_report_status` 的 `match`／`reproducibility_warning`／`not_available` 狀態。

#### Scenario: 重算正式指標
- **WHEN** 以有效 model package 在 freeze 的 EEGMMIDB test split 執行評鑑
- **THEN** 產生含 balanced accuracy、macro F1、kappa、confusion matrix、per-subject metrics 與 baseline comparison 的 EvaluationReport，metric_authority 為 independent_evaluation_center

#### Scenario: 訓練自報與獨立結果不一致
- **WHEN** 訓練端自報的 test 指標與獨立重算差異超出 task policy 容忍範圍
- **THEN** 報告的 training_self_report_status 為 reproducibility_warning，但正式 metrics 仍以獨立重算結果為準

### Requirement: 環境重現分級與容錯政策固定

Evaluation Center MUST 記錄 container digest、platform、GPU／driver／CUDA／cuDNN／PyTorch／MNE 版本、deterministic flags 與 seed。正式評鑑的 environment 必須與 training manifest 一致，不一致 MUST 標記 `environment_mismatch` 且不得正式通過；第一版不承諾 `bitwise`。Tolerance policy MUST 在評鑑前固定並以 canonical hash 鎖定；分類標籤必須完全一致，數值超限或標籤不符 MUST 標記 `reproducibility_warning`。

#### Scenario: 環境不一致
- **WHEN** evaluation container digest 或環境欄位與 training manifest 不同
- **THEN** 報告 environment_match=false、status=environment_mismatch，不被當作正式通過

#### Scenario: 超限或標籤不一致
- **WHEN** 重算結果與訓練自報標籤不一致或數值差異超過固定 tolerance policy
- **THEN** status=reproducibility_warning；tolerance policy 在評鑑前已固定且 hash 驗證通過

### Requirement: Checkpoint 重算實驗與正式 Policy 來源

系統 SHALL 提供可重播的環境重現實驗工具（同一 checkpoint 在訓練端與評鑑端重算），將實際量測差異與所選正式 tolerance 數值記錄於 `docs/ai-platform-evaluation.md`。正式 task policy MUST 由該量測結果固定並通過 `fixed_before_evaluation`／canonical hash 檢查；紙上演練的 0.0 佔位值 MUST NOT 被當成正式 task policy。

#### Scenario: 執行重算實驗
- **WHEN** 在 x570／目標環境以同一 checkpoint 執行訓練端與評估端重算實驗
- **THEN** 記錄各指標差異、環境資訊與判定依據於文件，並據此建立固定 task policy fixture／設定

#### Scenario: 未固定或過期 Policy 被拒絕
- **WHEN** 提交 fixed_before_evaluation=false 或 policy hash 不符的 tolerance policy
- **THEN** 回傳 `TOLERANCE_POLICY_NOT_FIXED` 或 `TOLERANCE_POLICY_HASH_MISMATCH`，不啟動正式評鑑
