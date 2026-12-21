# Proposal

## Why

`add-execution-manifest` 會讓 Training Worker 依 immutable manifest 在隔離環境產生 model package 與 artifacts，但訓練端自報的 validation 數字不能作為正式研究結論。Foundation 已定案正式指標只能由獨立 Evaluation Center 在凍結 test split 上重算，並要求 `environment_match`、事前固定 tolerance policy、確認性 `TestEvaluationUsage` 核准與核准模板；目前這些規則仍只有 contracts 與紙上演練，沒有可實際載入模型、重算指標、記錄 test 使用與產生 candidate ModelVersion 的 runtime。這個 change 實作第一個完整 Evaluation Center 垂直切片（EEGMMIDB EEGNet），補齊研究閉環的評鑑權威。

## What Changes

- **Evaluation runtime 與 CLI／API**：新增 Evaluation Center 服務（CLI 與 FastAPI `/api/v1/ai/evaluations...`），接受已登錄 snapshot／test split、model package artifact、核准 template、task tolerance policy 與 confirmatory approval ID，建立獨立 `EvaluationManifest`；執行前驗證所有 hash、環境、模板與核准紀錄，拒絕 Training Worker 或未核准 artifact 直接評鑑。
- **受限容器獨立推論**：以固定 container digest 的受限 Docker 容器執行評鑑（延續 x570 NVIDIA runtime 或 CPU fallback），預設 `network=deny_all`、CPU／RAM／GPU／磁碟資源上限、唯讀掛載核准 model package 與 test snapshot，僅寫入受控輸出目錄；容器內以核准模板載入 `weights.pt`（`torch.load(weights_only=True)`）、驗證 model spec／input shape，並重新推論；訓練端自報數字僅用於 `training_self_report_status` 比對。
- **獨立指標重算與 baseline 對照**：在凍結 test split 上重算 balanced accuracy、macro F1、Cohen's kappa、confusion matrix 與 per-subject metrics，並計算 majority-class 與簡單 logistic regression baseline（以既有 numpy／torch 實作，不新增 sklearn 依賴）；additive 擴充 EvaluationReport schema 以保存 baseline comparison 並更新 Foundation 紙上演練／validator 測試。
- **重現性與 tolerance policy**：記錄實際 container digest、GPU／driver／CUDA／cuDNN／PyTorch 版本、deterministic flags 與 seed；training／evaluation 環境不一致時強制 `environment_mismatch`，不得為正式通過；tolerance policy 必須在正式評鑑前固定並以 canonical hash 鎖定；提供 checkpoint 重算實驗腳本與 `docs/ai-platform-evaluation.md` 記錄實際量測與正式 policy 參數，不把紙上演練 0.0 佔位當正式值。
- **Test Set 使用治理**：持久化 `TestEvaluationUsage` ledger；confirmatory 評鑑必須有非空 approval ID，重複確認性評鑑重用同一 approval ID 必須被拒絕，同一 test split 重複確認性使用時報告必須標記 contamination risk；支援 exploratory／confirmatory 用途區分與查詢。
- **核准模板與 model package 驗證**：實作 model template approval registry（具 template id/version/hash/approved_by/approval_record_id），正式評鑑只接受核准且 hash 相符的模板；驗證 model package manifest、安全相對路徑、weights／preprocessing state／source bundle／environment／container digest，拒絕未核准模板或竄改 artifact。
- **candidate ModelVersion**：正式 EvaluationReport 完成且使用紀錄建立後，建立 `ModelVersion` candidate（human_review_status=pending）並綁定 source run／artifact／snapshot／evaluation report；不實作完整 MIA Model Registry UI、人工審核狀態推進、MLflow Model Registry 或 Research Knowledge Base。
- **不在本 change 範圍**：TrainingJob／Worker 控制平面（依賴 `add-execution-manifest`）、LocalTracker（依賴 `add-tracker-and-event-spool`）、MLflow／Optuna／PostgreSQL／MinIO、UI、模型部署或臨床認證；不修改訓練端正式指標邏輯。

## Capabilities

### New Capabilities

- `evaluation-runner`: 受限容器中的獨立模型載入、test split 推論、正式指標／baseline 重算、環境重現與事前固定 tolerance policy 的評鑑執行行為。
- `evaluation-governance`: EvaluationManifest／EvaluationReport／TestEvaluationUsage ledger、確認性核准與 contamination risk、核准模板 registry、candidate ModelVersion 建立與 FastAPI／CLI 契約。

### Modified Capabilities

（無；本 change 新增 runtime capabilities，並以 additive-only schema 擴充保存 baseline comparison，不變更既有 Foundation contract 的已定案行為。）

## Impact

- 新增 `backend/ai_platform/evaluation/` runtime 模組（manifest／runner／sandbox／template registry／usage ledger／baseline metrics）、worker container 入口、`scripts/datasets/run_evaluation.py` 或等價 CLI、FastAPI `/api/v1/ai/evaluations...` 路由與 `backend/tests/test_ai_platform_evaluation*.py`、受限容器整合測試。
- Additive 更新 `backend/ai_platform/schemas/ai-platform-foundation.schema.json`（baseline comparison）、`backend/ai_platform/domain.py`（新 validator 規則）、`backend/ai_platform/paper_exercise.py` 與 `backend/tests/test_ai_platform_foundation.py`，確保紙上演練與欄位覆蓋仍通過。
- 新增 `docs/ai-platform-evaluation.md`（tolerance 重算實驗結果、模型載入契約、sandbox 邊界、已知限制）。
- 依賴：需要已完成並驗證的 `add-tracker-and-event-spool` 與 `add-execution-manifest`；使用既有 FastAPI／PyTorch／MNE／pydicom 與 stdlib，不新增第三方套件、不安裝 MLflow、不引入 PostgreSQL／MinIO／Redis 或 UI。
