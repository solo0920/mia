# ADR-0001：環境與運算重現性（Environment and Reproducibility）

- 狀態：Accepted（Foundation 設計定案；runtime 實作留待後續 change）
- 日期：2026-12-20
- 相關文件：`openspec/changes/add-ai-platform-foundation/design.md`、`backend/ai_platform/schemas/ai-platform-foundation.schema.json`、`openspec/changes/add-ai-platform-foundation/paper-exercise.md`

## Context

MIA 要成為醫療 AI 研究的 system of record。同一份模型 checkpoint 在不同主機、驅動、CUDA／cuDNN 或 PyTorch 版本下，即使 container digest 相同，也可能因 GPU kernel 非決定性、浮點加總順序、cuDNN 演算法選擇或硬體差異而得到不同結果。若把「同容器 digest」或「accuracy 看起來差不錯」當成重現性證明，正式評鑑會產生不可驗證的結論。

同時，Foundation 階段不執行 training／inference、不建立 MLflow、不新增 runtime 服務；本 ADR 先把可重現性的分級、必錄欄位、容忍值權威與後續實作 Gate 定清楚。

## Decision

### 1. 重現性分三級，Foundation 只承諾前兩級

| 等級 | 定義 | Foundation 立場 |
| --- | --- | --- |
| Environment Reproducibility | 容器 digest、套件 lock、程式碼、MNE/PyTorch/CUDA/cuDNN 版本一致 | 承諾；記錄於 manifest／report 並可驗證 |
| Computational Reproducibility | 相同輸入、設定與 seed，輸出落在事先固定 task policy 的容忍範圍 | 承諾；正式評鑑需通過 tolerance 檢查 |
| Bitwise Reproducibility | 每一次輸出逐 bit 相同 | **不承諾**；validator 拒絕第一版宣稱 `bitwise`（`BITWISE_REPRODUCIBILITY_NOT_CLAIMED`） |

容器 digest 相等不代表 bitwise identical；主機 NVIDIA driver、GPU 型號／compute capability、CUDA runtime、cuDNN、PyTorch deterministic 設定與 kernel 行為都必須記錄。

### 2. 環境紀錄欄位（ExecutionManifest、EvaluationManifest、EvaluationReport 共用）

每份正式 ExecutionManifest、EvaluationManifest 與 EvaluationReport 的 `environment` 物件 MUST 記錄：

- `container_digest`（`sha256:<64 hex>`）、`container_platform`
- `environment_lock_hash`
- `gpu_model`、`gpu_compute_capability`、`nvidia_driver_version`
- `cuda_runtime_version`、`cudnn_version`、`pytorch_version`、`mne_version`
- `deterministic_algorithms`、`cudnn_deterministic`、`cudnn_benchmark`
- `random_seed`

`mne_version` MUST 與 preprocessing spec 中 MNE operator 的 `implementation_version` 一致（見 ADR-0003；`ENVIRONMENT_SPEC_MISMATCH`）。無法量測的欄位不得偽造；紙上演練以明確的 `unmeasured_paper_exercise` 或目標機標示，正式執行時必須填入實測值。

### 3. 正式評鑑環境必須一致；不一致就是 `environment_mismatch`

- EvaluationReport 的 `environment` MUST 等於其 EvaluationManifest 的 `environment`。
- 正式評鑑 MUST 與 training manifest 的環境一致；若不一致，EvaluationReport MUST 設 `environment_match: false` 且 `status: "environment_mismatch"`，不得列為正式通過，也不得用來把 ModelVersion 推進到 `validated`／`released`。
- 正式評鑑只信任 Evaluation Center 在凍結 test split 獨立重算的結果；訓練程式自報數字只用於比對（`training_self_report_status`），不是正式指標。

### 4. Deterministic 設定與 CPU 基準

- 執行時 SHOULD 優先設定 `torch.use_deterministic_algorithms(True)`、固定 seed、`cudnn_deterministic=True`、`cudnn_benchmark=False`，並把實際是否成功與 flag 值寫入 environment。若無法啟用，不得偽稱已啟用。
- CPU 重算可作為**數值重現性比較基準**，但不能取代 GPU 部署環境驗證；若 task policy 指定 CPU 為數值權威，GPU 結果仍須另行記錄為 deployment validation，不能把 CPU 結果當成 GPU 正確性的證明。

### 5. Tolerance policy 必須在正式評鑑前固定

- 每個 task／研究 MUST 在正式 confirmatory evaluation 前固定 `tolerance_policy`，包含 `policy_id`、`policy_hash`、`labels_must_match_exactly`、`metric_abs_tolerance`、`metric_rel_tolerance`、`fixed_before_evaluation: true`。
- `policy_hash` 對不含 `policy_hash` 的 canonical JSON（sorted keys、UTF-8、無多餘空白）計算 SHA-256；validator 重算，任何事後修改會觸發 `TOLERANCE_POLICY_HASH_MISMATCH`；`fixed_before_evaluation` 非 true 會觸發 `TOLERANCE_POLICY_NOT_FIXED`。
- 分類預測標籤 MUST 完全一致；機率／指標數值才使用 task policy 的絕對／相對容忍值。超出容忍值或標籤不一致時，EvaluationReport MUST 標記 `reproducibility_warning`，不得以 `complete` 掩蓋。
- 具體數值（例如 balanced accuracy 容忍多少）**不在 Foundation 憑空決定**：必須先做「同一 checkpoint 在訓練端與評估端重算」實驗，量測實際差異後再訂定。紙上演練中的 `0.0` 僅是合約示範佔位，不代表正式 task policy。

## Consequences

- 優點：正式評鑑無法拿訓練程式自報數字或不同環境的結果充當可重現結論；容忍政策可追溯且防事後調整。
- 成本：後續實作需保存 container digest、driver/CUDA/cuDNN 與 deterministic 實測值，且正式評鑑前要跑一次環境重現實驗。
- 待解（P1）：各 task 的實際 metric tolerance 數值與環境重現實驗結果，列於 Foundation design 的 Open Questions；不阻擋 Foundation 契約定案。
