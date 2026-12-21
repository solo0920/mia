# Design

## Context

- 動機與範圍見 `proposal.md`；行為契約見 `specs/evaluation-runner/spec.md` 與 `specs/evaluation-governance/spec.md`。
- 前置依賴：`add-tracker-and-event-spool` 的 LocalTracker／staging runtime、`add-execution-manifest` 的 snapshot 唯讀物化、ExecutionManifest／TrainingRun、control-plane SQLite、Artifact Registry、model package 與 audit store；Foundation 的 Evaluation schema／validators 與 ADR-0001/0002/0003。
- 既有環境：`.venv` Python 3.11、PyTorch 2.4.1、MNE 1.13.2；x570 使用 NVIDIA container；沒有 MLflow／PostgreSQL／MinIO／Redis，也沒有 sklearn 依賴（baseline 以既有 numpy／torch 實作）。

## Goals / Non-Goals

**Goals:**

- 讓正式評鑑只能由獨立的受限容器在凍結 test split 上獨立重算指標，並以固定 tolerance policy 與環境一致性判定重現性。
- 實作 confirmatory approval、TestEvaluationUsage ledger、核准模板 registry、baseline 對照與 candidate ModelVersion 建立，形成 EEGMMIDB 第一個完整研究閉環的評鑑端。
- 所有操作可追溯（hash-chained audit）、無 PHI／secret 外洩、以既有 FastAPI／stdlib 擴充，不新增第三方依賴。

**Non-Goals:**

- 不實作 Training／Worker 控制平面或 LocalTracker（由前置 changes 提供）；不修改既有訓練程式、不產生 training artifacts。
- 不實作完整 MIA Model Registry UI、validated／released 人工審核流程、Model Card、MLflow／MLflow Model Registry、Optuna、Research Knowledge Base、AI Research Assistant。
- 不部署 PostgreSQL／MinIO／Redis，不新增 UI 畫面；不將 CPU 重算結果當作 GPU 部署正確性的替代。

## Decisions

### 1. 控制平面擴充與持久化

- 在 `add-execution-manifest` 的 control-plane SQLite 上執行 additive migration（schema version 2），新增：
  - `evaluation_manifests(manifest_id, manifest_json, manifest_hash, created_at)`
  - `evaluation_reports(evaluation_id, report_json, report_hash, status, created_at)`
  - `test_evaluation_usages(evaluation_id, usage_json, test_split_hash, purpose, approval_id, created_at)`
  - `model_template_approvals(template_id, version, template_sha256, approved_by, approved_at, approval_record_id, revoked_at, revoke_reason, created_at)`
  - `model_versions_candidate(model_version_id, record_json, created_at)`（僅 candidate；完整 registry 留待後續 change）
  - `evaluation_approvals(approval_id, scope, created_at, note)`? 第一版 approval ID 為外部提供並記錄於 usage；提供 CLI／API 查詢使用紀錄；不建立大型核准流程 UI。
- Report／manifest 沿用 Foundation immutable hash 驗證；baseline comparison 以 additive-only 擴充 EvaluationReport `metrics` schema（欄位 `baseline_comparison` 可選新增），validator 在新評鑑要求其存在並驗證；同步更新 Foundation paper exercise fixture 與欄位覆蓋測試使既有測試全數通過。

### 2. EvaluationManifest 與執行邊界

- EvaluationManifest 由 Evaluation service 建立：輸入 snapshot id（須為 active/approved）、test split（唯讀投影只給 Evaluation）、受評 model package artifact（須 available、restricted）、核准 template id、task tolerance policy、evaluation purpose（exploratory／confirmatory）、approval ID（confirmatory 必填）、evaluator version 與環境設定。
- 建立前重驗：snapshot `verify_for_confirmatory()` 全量 SHA-256、artifact／model package manifest 與所有 hash、template approval 仍有效且 hash 相符、training manifest 環境與目前 evaluation environment 比對、tolerance policy 固定與 hash、confirmatory approval 非空；資料庫與 audit 原子寫入（或失敗不留下 manifest）。
- 正式評鑑只可使用 test snapshot；Evaluation service 不將 training projection 或 train／validation 掛載給 evaluation container。Exploratory 評鑑明確標記 purpose=exploratory，不建立 candidate，不視為正式確認。

### 3. 受限 Docker 評鑑 sandbox

- Evaluation runner 以 host Docker（與 change 2 相同的 x570 執行模式）啟動 per-evaluation container：
  - 固定 image digest（與 training 共用 pinned PyTorch runtime 或專用 evaluation image；實際 digest 記錄於 environment）；
  - `--network none`、`--read-only`、non-root user、CPU／RAM／GPU／disk 上限（依 EvaluationManifest resource_limits/timeout policy）；輸出以受控 bind mount 可寫，其餘唯讀；
  - 只唯讀掛載 model package 目錄（`weights.pt`、`model_spec.json`、`preprocessing_state.json`、`model_card_stub.json`）與 test snapshot 物化目錄；
  - 不掛載原始 Library、train／validation snapshot、control-plane DB、Docker socket 或其他 run artifacts；無網路。
- Sandbox 不可用（Docker 缺失／無法設定限制／image digest 不符）時回傳 `EVALUATION_SANDBOX_UNAVAILABLE`，不降級在 host 執行正式評鑑；測試以實際 Docker 整合測試驗證掛載、`--network none`、資源限制與 test-only 資料視野（無 Docker 環境以 skip 標記，x570 執行驗收）。
- Container 入口 `backend/ai_platform/evaluation/worker_entry.py`：驗證 manifest／model package hash、template hash、source bundle hash、環境；依 template id 映射到 repo 內建核准 loader（不用動態執行任意 package 程式碼）；以 `torch.load(weights_only=True)` 載入 `weights.pt`，重建 model spec 架構（EEGNet）並驗證 input／output shape；載入 frozen preprocessing state，不得重新 fit；執行推論，輸出 structured result JSON 與 artifact hashes。

### 4. 獨立指標、Baseline 與報告狀態

- Metrics：balanced accuracy、macro F1、Cohen's kappa、confusion matrix（labels 順序 = label spec task_labels）、per-subject metrics（只允許 test split subjects）。數值以 numpy／torch 計算，輸出 deterministic JSON。
- Baselines：majority-class（以 train split 標籤分佈決定多數類，套用到 test split）與簡單 logistic regression（以既有 numpy／torch 實作，對 EEG epoch 特徵做線性分類；不使用 sklearn／新依賴）。Baseline 結果寫入 EvaluationReport additive `metrics.baseline_comparison`，並明確標記 baseline 只作研究對照，不是可部署模型。
- 訓練自報指標僅作比較：Evaluation service 取得 TrainingRun lineage／training metrics（若有）與獨立結果按固定 tolerance policy 比對 `training_self_report_status`（match／reproducibility_warning／not_available）；正式 metrics 權威固定 `independent_evaluation_center`，絕不採用自報數字。
- 狀態由 Foundation `derive_evaluation_status` 決定：環境不一致 → `environment_mismatch`；標籤不一致或自報差異超限 → `reproducibility_warning`；都通過 → `complete`；否則 failed。第一版只承諾 environment／computational reproducibility，拒絕 bitwise 宣稱。

### 5. Tolerance 校準與 Policy

- 新增 `scripts/datasets/calibrate_evaluation_tolerance.py`：以同一 model package checkpoint 在 training／evaluation 容器環境各做一次推論（可用驗證/研究子集，不污染正式 test 使用紀錄），量測 balanced accuracy、macro F1、kappa 的差異與 label 一致性；輸出報告 JSON 與摘要。
- 任務文件 `docs/ai-platform-evaluation.md` 記錄實際量測環境、命令、數值與所選正式 tolerance policy；正式 policy JSON 預先建立（含 `policy_hash`、`fixed_before_evaluation: true`）並以設定或 API 載入。Foundation 紙上演練 0.0 只作 placeholder，不得當正式 policy；validator 對 policy hash／fixed flag 嚴格檢查。

### 6. TestEvaluationUsage、核准與 Contamination

- 每次評鑑（含 exploratory）寫入 TestEvaluationUsage ledger；confirmatory 需非空 approval_id；同 test_split_hash 的第二次 confirmatory 必須使用不同 approval_id，重用回傳 `REPEAT_APPROVAL_REUSED`；有先前 confirmatory 時新報告 `test_contamination_risk` 必須是 `possible`（首次 `none`）。History 查詢依 test_split_hash／evaluation_id 提供；標記 contamination 不阻止研究進行但讓審核者知道 test set 已被重複使用；不允許默默重複確認性測試。
- Evaluation API／CLI 提供 usage 歷史查詢；正式 report、usage 與 manifest 以交易／關聯 ID 綁定。

### 7. 核准模板 Registry 與 Candidate ModelVersion

- Template registry 只保存 repo 內核准模板的 metadata 與 hash（不從 model package 動態 import 任意程式碼）；核准操作需明確 `approved_by`／`approval_record_id`，server 端依指定 template source files 重算 SHA-256 並核對；可標記撤銷（保留原始 immutable approval 紀錄與撤銷 metadata），撤銷或 hash 不符時正式評鑑拒絕。
- Candidate ModelVersion 只在 evaluation report `complete` 且 TestEvaluationUsage 成功建立後產生：綁定 source_run_id、artifact_id/sha256、snapshot、model spec、evaluation_report_id，status=candidate、human_review_status=pending；environment_mismatch／reproducibility_warning／failed 或缺少 usage 時拒絕（`EVALUATION_NOT_COMPLETE`）。validated／released 與人工審核流程留待後續 `add-model-registry`。

### 8. API／CLI、Audit 與相容性

- FastAPI router 擴充 `/api/v1/ai/evaluations...`、`/api/v1/ai/templates...`、`/api/v1/ai/evaluations/{id}/usage`，沿用既有 Bearer token 與結構化錯誤；CLI `scripts/datasets/run_evaluation.py` 提供建立、執行、查詢與模板核准／撤銷操作。錯誤與 log 不包含 secrets／PHI 原值。
- 所有重要事件（manifest 建立、sandbox 啟動／結束、report 完成／失敗、usage、模板核准／撤銷、candidate 建立）寫入既有 hash-chained audit store（Foundation `build_audit_entry`／`append_audit_entry` 語意），提供 audit verify 查詢。
- Additive schema／validator 更新：只新增 baseline comparison 欄位與其驗證，不改變既有欄位語意；更新 `backend/ai_platform/paper_exercise.py` 與 `backend/tests/test_ai_platform_foundation.py` 以維持欄位覆蓋與既有測試通過。不修改既有 training／governance／server 其他路由與依賴。

## Risks / Trade-offs

- **[Docker sandbox 邊界與 host 權限]** → 容器不掛 Docker socket、只讀取核准 model／test、`--network none` 與資源限制；sandbox 不可用時拒絕正式評鑑而不降級；x570 執行實際整合測試。
- **[GPU 非決定性導致容忍值不穩定]** → 以實際 checkpoint 重算實驗量測並固定 task policy；第一版只承諾 environment／computational；CPU 只作數值比較基準，不取代 GPU 驗證。
- **[Baseline logistic regression 實作簡單]** → 明確標示為研究 baseline 對照，使用固定特徵與 deterministic seed；不新增 sklearn 依賴；文件描述限制。
- **[Baseline 欄位 additive schema 影響 Foundation 測試]** → 只新增 optional 欄位並同步更新 paper exercise fixture／validator／覆蓋測試；執行完整既有測試確認不退化。
- **[Template code hash 需可驗證]** → registry 由 server 端重算 repo template source hash，不信任 package 內任意程式碼；撤銷與 hash 不符拒絕正式評鑑。
- **[Test set 重複使用風險]** → confirmatory approval／usage ledger／contamination risk 強制記錄；still 允許研究用途但不能無紀錄重複確認性評鑑。

## Migration Plan

1. 前置：`add-tracker-and-event-spool` 與 `add-execution-manifest` 已套用並通過測試；x570 具備 Docker 與既有 backend／worker 設定。
2. 先執行 checkpoint 重算實驗（`scripts/datasets/calibrate_evaluation_tolerance.py`）並記錄於 `docs/ai-platform-evaluation.md`，固定 task tolerance policy；再套用 evaluation schema migration（control-plane schema version 2）與 FastAPI router／CLI。
3. 在測試 fixture／synthetic model package 驗證 manifest、sandbox、metrics、baseline、usage、template、candidate 與 audit；再於 x570 以 `eegmmidb@1.0.0` 第一個 manifest-driven 訓練產出之 model package 跑 exploratory／並經核准跑 confirmatory 垂直切片。
4. 回滾：移除 evaluation 模組／router／CLI／migration schema additions，保留已存在 training artifacts 與 audit；可由 migration downgrade script 或備份 SQLite 還原，既有 backend／training 行為不受影響。

## Open Questions

- 無阻擋設計的未知項。各任務實際 metric tolerance 數值依 x570 上 checkpoint 重算實驗結果固定並記錄於文件；baseline logistic regression 特徵細節在實作任務中以簡單可重現方案實作並測試。
