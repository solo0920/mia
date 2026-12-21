# MIA AI Platform Evaluation Center 使用說明

本文件說明 `add-evaluation-center` 的實際評鑑 runtime、tolerance 校準結果、受限容器邊界、治理與 API／CLI 行為。正式指標只認 Evaluation Center 在凍結 test split 上的獨立重算；訓練程式自報數字只影響 `training_self_report_status`，不會成為正式 metric。

## 1. Tolerance 校準實驗與正式固定 Policy

### 1.1 校準命令（x570 實跑）

校準使用同一個 model package checkpoint，分別在 training-style 容器與受限 evaluation sandbox 容器中執行可重播推論；使用 snapshot 的 validation split 作研究子集（不寫入 `TestEvaluationUsage`，不污染正式 test split）。

```bash
# 於 x570（100.67.216.108）執行
cd ~/projects/mia
.venv/bin/python scripts/datasets/calibrate_evaluation_tolerance.py \
  --input-dir var/mia-data/evaluation/calibration-input \
  --model-package var/mia-data/evaluation/fixture-package \
  --work-dir var/mia-data/evaluation/calibration-work \
  --training-runtime docker --evaluation-runtime docker \
  --image-digest sha256:92e78b3fdf80f44d42bc767a112b3631ede7df984b4acb46da72f386c3c5b26b \
  --device cpu --max-files 2 \
  --policy-id POLICY-EEGMMIDB-MI-CALIBRATED-1 \
  --output-report var/mia-data/evaluation/calibration-report.json \
  --write-policy var/mia-data/evaluation/policy.json
```

- 校準用 model package 為 seeded EEGNet checkpoint fixture（4 類、64 channels、385 samples，`weights.pt`、`model_spec.json`、`preprocessing_state.json`、`model_card_stub.json`、`model_package_manifest.json`）；僅用於重現性量測，不宣稱模型效能。
- 子集：`SNAP-0001` validation split 的兩位受試者 `eegmmidb:SUBJ-0007`、`eegmmidb:SUBJ-0008` 各一個 recording，共 2 檔、30 epochs。
- x570 上既有固定 image `mia-evaluation:local` 的 PyTorch 2.4.1+cu121 不支援 RTX 5070 Ti（sm_120），因此本次正式量測使用同一固定 image 的 **CPU fallback**；容器內 `cuda_available=false`，CPU deterministic flags 全部固定。此處為環境／計算重現性量測，不宣稱 bitwise 或 GPU 部署正確性。

### 1.2 實際量測環境

| 欄位 | Training-style runtime | Evaluation sandbox runtime |
| --- | --- | --- |
| Image digest | `sha256:92e78b3fdf80f44d42bc767a112b3631ede7df984b4acb46da72f386c3c5b26b` | `sha256:92e78b3fdf80f44d42bc767a112b3631ede7df984b4acb46da72f386c3c5b26b` |
| Platform | `Linux-7.0.0-48-generic-x86_64-with-glibc2.35` / `linux/amd64` | 同左 |
| GPU / CUDA | `none` / CUDA runtime `12.1`（CPU fallback） | 同左 |
| PyTorch | `2.4.1+cu121` | 同左 |
| MNE | `1.13.2` | 同左 |
| cuDNN | `90100` | 同左 |
| Determinism | `deterministic_algorithms=true`、`cudnn_deterministic=true`、`cudnn_benchmark=false`、`seed=42` | 同左 |
| Sandbox | training-style Docker（no network、read-only rootfs、non-root 10001、resource limits） | `--network none`、`--read-only`、`user 10001:10001`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--pids-limit 256`、`--cpus 8`、`--memory 32g`、`--memory-swap 32g`、tmpfs disk 1024m、唯讀掛載 model package／test input、僅 output 可寫 |

### 1.3 量測數值

| Metric | Training-style | Evaluation sandbox | Absolute difference |
| --- | ---: | ---: | ---: |
| balanced_accuracy | 0.25 | 0.25 | 0.0 |
| macro_f1 | 0.166667 | 0.166667 | 0.0 |
| cohen_kappa | 0.0 | 0.0 | 0.0 |

- 分類預測標籤：完全一致（`label_exact_match=true`，30/30 epochs predictions 相同，labels 順序為 `imagine_left_fist, imagine_right_fist, imagine_both_fists, imagine_both_feet`）。
- 量測最大絕對差 `0.0`；正式 policy 不以紙上演練 `0.0` 佔位作為 tolerance，而是採量測值加上 `1e-6` 安全邊際，固定為非零容忍值，避免浮點與未來環境微差被誤判。

### 1.4 正式固定 Tolerance Policy

Policy 檔案：`backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json`

```json
{
  "fixed_before_evaluation": true,
  "labels_must_match_exactly": true,
  "metric_abs_tolerance": {
    "balanced_accuracy": 1e-06,
    "cohen_kappa": 1e-06,
    "macro_f1": 1e-06
  },
  "metric_rel_tolerance": {
    "balanced_accuracy": 1e-06,
    "cohen_kappa": 1e-06,
    "macro_f1": 1e-06
  },
  "policy_hash": "c80836cf3ccd775823b8e22512f4687d22669f6d76f0d7523ee8e19e1ab8322e",
  "policy_id": "POLICY-EEGMMIDB-MI-CALIBRATED-1"
}
```

- Policy hash：`c80836cf3ccd775823b8e22512f4687d22669f6d76f0d7523ee8e19e1ab8322e`（canonical SHA-256，排除 `policy_hash` 欄位本身）。
- 正式評鑑前必須驗證 `fixed_before_evaluation=true` 與 `policy_hash`；`fixed_before_evaluation=false` 回傳 `TOLERANCE_POLICY_NOT_FIXED`，hash 不符回傳 `TOLERANCE_POLICY_HASH_MISMATCH`。
- 分類標籤必須完全一致；數值差異超出 tolerance 或標籤不一致時報告狀態為 `reproducibility_warning`。第一版不承諾 `bitwise`，宣稱 bitwise 會被 `BITWISE_REPRODUCIBILITY_NOT_CLAIMED` 拒絕。

## 2. Evaluation 治理、持久化與不可變紀錄

- Control-plane SQLite 使用 WAL（`PRAGMA journal_mode=WAL`、`PRAGMA synchronous=FULL`、`PRAGMA foreign_keys=ON`），**schema version 2**（`PRAGMA user_version=2` 與 `schema_meta.schema_version=2`）。v1 基準為 `schema_meta` 與 `audit_entries`；v2 additive migration 新增：
  - `evaluation_manifests(manifest_id, manifest_json, manifest_hash, created_at)`
  - `evaluation_reports(evaluation_id, report_json, report_hash, status, created_at)`
  - `test_evaluation_usages(evaluation_id, usage_json, test_split_hash, purpose, approval_id, created_at)`
  - `model_template_approvals(approval_record_id, template_id, version, template_sha256, approved_by, approved_at, approval_json, revoked_at, revoke_reason, created_at)`
  - `model_versions_candidate(model_version_id, record_json, created_at)`
- 交易使用 `BEGIN IMMEDIATE`；manifest／report／usage／audit 寫入在同一交易中完成，例外時 rollback，不留下半寫入紀錄。`EvaluationStore.rollback_migration()` 只移除 additive v2 表格並把 schema version 降回 1，保留 v1 `audit_entries`。
- Immutable record 驗證：
  - Manifest／Report 必須 `updated_at == created_at`，不得原地修改；重複提交相同內容為冪等，不同內容回傳 `IMMUTABLE_RECORD_MODIFIED`。
  - Report 儲存後若直接修改 SQLite 內 `metrics` 或 `baseline_comparison`，重新開啟驗證會以 `EVALUATION_REPORT_HASH_MISMATCH` 拒絕；manifest hash 不符回傳 `EVALUATION_MANIFEST_HASH_MISMATCH`。
  - Audit hash chain 由 Foundation `build_audit_entry`／`validate_audit_entry` 語意串接；修改任一筆 payload 或 prev_hash 會以 `AUDIT_HASH_MISMATCH`／`AUDIT_PREV_HASH_MISMATCH` 拒絕。

## 3. Model Template Approval Registry

- Registry 只登錄 repo 內建核准模板（`TPL-0001` → `backend/training/eegnet.py`、`backend/training/preprocess.py`）；**不從 model package 動態 import 或執行任意程式碼**。
- `approve` 操作使用具權限的 CLI／API／service，要求 `approved_by` 與 `approval_record_id` 非空；server 端重新讀取 repo source files 並計算 canonical SHA-256（目前 `TPL-0001@1.0.0` 為 `66c97a63bc8e8bffdf3fad64e7eb3be0cbf171cd6462fb9c87e025ba09072b92`），與提供值不符回傳 `TEMPLATE_MISMATCH`，並寫入 `template_approved` audit。
- 重複核准同一 `template_id`／`template_version` 且仍有有效紀錄時回傳 `TEMPLATE_ALREADY_APPROVED`。
- `revoke` 只更新撤銷 metadata（`revoked_at`、`revoke_reason`），原始 immutable approval record（`approved_by`、`approved_at`、`template_sha256`、`approval_record_id`）保持不變，並寫入 `template_revoked` audit。
- 正式評鑑前驗證：模板必須存在且未撤銷、`template_id`／`template_version`／`template_sha256` 與 EvaluationManifest／model package 一致，且 repo 內模板 source 重算 hash 仍等於核准值。未核准／已撤銷為 `TEMPLATE_NOT_APPROVED`；hash 或版本不符為 `TEMPLATE_MISMATCH`。

## 4. TestEvaluationUsage Ledger 與 Contamination Risk

- 每次評鑑（含 exploratory）完成報告前都必須寫入一筆 `testEvaluationUsage`；usage 綁定 `evaluation_id`、snapshot、`test_split_hash`、model version／artifact、evaluator version、container digest、purpose、operator、executed_at 與 approval_id，並寫入 `test_usage_recorded` audit。
- `purpose=confirmatory` 的 `approval_id` 必須為非空字串，否則回傳 `CONFIRMATORY_APPROVAL_REQUIRED`，不建立 usage／report。
- 同一 `test_split_hash` 的第二次 confirmatory 必須使用新的 `approval_id`；重用舊 approval ID 回傳 `REPEAT_APPROVAL_REUSED`。
- 污染風險：首次 confirmatory 前 `next_contamination_risk=none`；已有任一 confirmatory 後為 `possible`。報告的 `test_contamination_risk` 必須等於 ledger 判定值，否則回傳 `TEST_CONTAMINATION_RISK_MISMATCH`。Exploratory usage 不改變 confirmatory 風險。
- History 查詢可依 `test_split_hash` 或 `evaluation_id` 取得歷史，並回傳 `confirmatory_count` 與 `next_contamination_risk`；usage 不可原地修改。

## 5. 結構化錯誤碼表

所有 runtime／API 錯誤皆為結構化 JSON：`{"ok": false, "code": "<CODE>", "message": "..."}`（API 會包在 HTTP 回應的 `detail` 中），訊息不含 secrets 或 PHI 原值。HTTP 對應：認證 401、權限／政策拒絕 403、找不到 404、衝突／不可變 409、其餘驗證錯誤 400。

| 錯誤碼 | 意義 | 常見觸發 |
| --- | --- | --- |
| `EVALUATION_SANDBOX_UNAVAILABLE` | 受限容器能力不足或 image digest 不符 | Docker 不可用、digest 不符、非 deny_all／非固定 digest |
| `EVALUATION_SANDBOX_FAILED` | 容器執行失敗或未產生結構化結果 | worker 非零結束、result.json 缺失／損壞 |
| `EVALUATION_TIMEOUT` | 容器超過 timeout | 推論逾時 |
| `TEMPLATE_NOT_APPROVED` | 模板未登錄、已撤銷或不信任紀錄 | 未核准模板、已撤銷 template |
| `TEMPLATE_MISMATCH` | 模板 id／version／hash 與核准值不符 | package/manifest/repo source hash 不一致 |
| `TEMPLATE_ALREADY_APPROVED` | 同一版本已有有效核准 | 重複核准同 template_id/version |
| `APPROVAL_REQUIRED` | 必要核准欄位為空 | `approved_by`／`approval_record_id`／撤銷理由空白 |
| `CONFIRMATORY_APPROVAL_REQUIRED` | Confirmatory 缺少 approval ID | purpose=confirmatory 且 approval_id 空／null |
| `REPEAT_APPROVAL_REUSED` | 重複 confirmatory 重用 approval ID | 同 test_split_hash 已用過相同 approval_id |
| `TEST_CONTAMINATION_RISK_MISMATCH` | 報告污染風險與 ledger 不一致 | 第二次 confirmatory 仍標 `none` |
| `TOLERANCE_POLICY_NOT_FIXED` | Tolerance policy 未事前固定 | `fixed_before_evaluation=false` |
| `TOLERANCE_POLICY_HASH_MISMATCH` | Policy canonical hash 不符 | 修改容忍值未重算 hash |
| `TOLERANCE_POLICY_INVALID` | Policy 欄位不完整或語意非法 | 缺少容忍值、labels_must_match_exactly=false |
| `BITWISE_REPRODUCIBILITY_NOT_CLAIMED` | 宣稱 bitwise 重現性 | `reproducibility_level=bitwise` |
| `ENVIRONMENT_MISMATCH` | 訓練與評鑑環境不一致 | training manifest 環境與 evaluation 不同 |
| `ARTIFACT_HASH_MISMATCH` | Model package／weights／state hash 不符 | 竄改 weights、preprocessing state、model spec、source bundle |
| `UNSAFE_PATH` | 不安全或越界相對路徑 | `..`、絕對路徑、symlink 逃出 package |
| `MODEL_PACKAGE_INVALID` | Model package manifest／weights 格式無效 | 缺少檔案、`torch.load(weights_only=True)` 非 tensor state_dict |
| `MODEL_SPEC_MISMATCH` | Model spec／EEGNet/shape 不符 | n_classes／channels／samples 或 state_dict 欄位不符 |
| `PREPROCESSING_STATE_MISMATCH` | Frozen preprocessing state 驗證失敗 | `frozen=false`、非 train_only、shape 不符、要求 refit |
| `EVALUATION_MANIFEST_HASH_MISMATCH` | EvaluationManifest hash 不符 | 修改 manifest 內容或直接改 DB |
| `EVALUATION_REPORT_HASH_MISMATCH` | EvaluationReport hash 不符 | 修改 report metrics／baseline 或直接改 DB |
| `IMMUTABLE_RECORD_MODIFIED` | 不可變紀錄遭原地修改 | 嘗試覆寫已存在 manifest／report／usage／approval |
| `BASELINE_COMPARISON_REQUIRED` | 新報告缺少 baseline comparison | metrics 無 majority_class／logistic_regression |
| `BASELINE_COMPARISON_INVALID` | Baseline 標籤順序或 shape 無效 | baseline confusion matrix 非 N×N／labels 不等於 task_labels |
| `EVALUATION_AUTHORITY_INVALID` | 正式指標來源非 Evaluation Center | metric_authority 不是 independent_evaluation_center |
| `EVALUATION_STATUS_INCONSISTENT` | 報告 status 與規則不一致 | environment_mismatch／reproducibility_warning 錯標 complete |
| `EVALUATION_NOT_COMPLETE` | Candidate 建立被拒 | report 非 complete 或缺成功 usage |
| `PER_SUBJECT_SPLIT_LEAKAGE` | Per-subject 含非 test subject | 報告含 train／validation subject |
| `MODEL_VERSION_INVALID` | ModelVersion 欄位或狀態不合法 | 非 candidate 或 human_review_status 非 pending |
| `EVALUATION_FAILED` | 推論或 worker 回報失敗 | worker result `failed=true`、缺 predictions |
| `EVALUATION_INPUT_INVALID` | Evaluation input 目錄或參數無效 | 缺 evaluation_input.json、subject 不在 split |
| `EVALUATION_NO_EPOCHS` | 無可用評鑑 epochs | 篩選後無 task epochs |
| `LABEL_ORDER_MISMATCH` | Worker labels 與 task_labels 不一致 | 標籤順序錯置 |
| `CONFUSION_MATRIX_LABELS_MISMATCH` | Confusion matrix labels 非 task_labels | 指標標籤順序不符 |
| `TEST_USAGE_NOT_FOUND` | 查無 usage | evaluation_id 無 usage |
| `EVALUATION_REPORT_NOT_FOUND` | 查無 report | 尚未完成評鑑 |
| `EVALUATION_MANIFEST_NOT_FOUND` | 查無 manifest | 無效 manifest id |
| `MODEL_VERSION_NOT_FOUND` | 查無 candidate ModelVersion | 尚未建立 candidate |
| `EVALUATION_STORE_SCHEMA_UNSUPPORTED` | SQLite schema version 高於支援版本 | 未來版本資料庫 |
| `EVALUATION_STORE_CORRUPTED` | SQLite 檔案損壞或無法讀取 | DB 損壞 |
| `EVALUATION_STORE_CLOSED` | Store 已關閉 | 關閉後呼叫 |

## 6. FastAPI、CLI、Candidate ModelVersion 與 Audit

### 6.1 FastAPI endpoints

Router 掛載於 `/api/v1/ai`，沿用既有 `require_token`（設定 `MIA_BACKEND_API_TOKEN` 時所有 `/api/v1/ai/*` 需 `Authorization: Bearer <token>`；未帶或錯誤回 401）；錯誤回應包含結構化 `code` 與 `detail`，不包含 token 或 PHI。Store 路徑由 `MIA_AI_PLATFORM_STORE` 或 `MIA_AI_PLATFORM_DATA_ROOT`／`MIA_DATA_ROOT` 決定。

| Method | Path | 用途 |
| --- | --- | --- |
| `POST` | `/api/v1/ai/templates` | 核准 repo 內模板；body `template_id`、`template_version`、`approved_by`、`approval_record_id`、可選 `expected_sha256`、`timestamp` |
| `GET` | `/api/v1/ai/templates` | 列出核准／撤銷紀錄（`?include_revoked=true`） |
| `GET` | `/api/v1/ai/templates/{template_id}` | 查詢目前有效核准（可選 `?version=`） |
| `POST` | `/api/v1/ai/templates/{approval_record_id}/revoke` | 撤銷核准（保留原始紀錄）；body `reason`、可選 `timestamp` |
| `POST` | `/api/v1/ai/evaluations` | 建立 EvaluationManifest；body 含 `snapshot`、`snapshot_status`、`label_spec`、`preprocessing_spec`、`template_id`、`model_package_dir`、`environment`、`model_version_id`、`purpose`、`approval_id`、可選 `tolerance_policy`、`training_manifest`、`source_data_root` |
| `GET` | `/api/v1/ai/evaluations` | 列出已建立 report 摘要 |
| `POST` | `/api/v1/ai/evaluations/{manifest_id}/run` | 啟動受限容器評鑑；body `tolerance_policy` 必填，另有 `source_data_root`／`test_snapshot_dir`、`training_self_report`、`baseline_reference`、`operator`、`device` 等 |
| `GET` | `/api/v1/ai/evaluations/{identifier}` | `identifier` 為 `EM-####` 時查 manifest 與 reports；為 `EVAL-####` 時查 manifest／report／usage／candidate |
| `GET` | `/api/v1/ai/evaluations/{identifier}/report` | 查 EvaluationReport（`EM-####` 可取最新 report） |
| `GET` | `/api/v1/ai/evaluations/{identifier}/usage` | 查該 evaluation 的 TestEvaluationUsage |
| `GET` | `/api/v1/ai/usage`、`/api/v1/ai/usage/history`、`/api/v1/ai/evaluations/usage` | 依 `test_split_hash` 或 `evaluation_id` 查詢 usage 歷史與 `next_contamination_risk` |
| `POST` | `/api/v1/ai/evaluations/{identifier}/candidate` | 由 `complete` report + 成功 usage 建立 candidate ModelVersion；body `source_run_id`、`artifact_id`、可選 `artifact_record`、`model_id`、`version` |
| `GET` | `/api/v1/ai/audit/verify` | 驗證 hash-chained audit，回傳 `valid`、`entries`、`head` |

範例（token 以環境變數提供，不寫死在指令或 log）：

```bash
curl -sS -X POST http://127.0.0.1:8787/api/v1/ai/templates \
  -H "Authorization: Bearer $MIA_BACKEND_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"template_id":"TPL-0001","template_version":"1.0.0","approved_by":"reviewer","approval_record_id":"APR-TPL-0001"}'

curl -sS -X POST http://127.0.0.1:8787/api/v1/ai/evaluations/EM-0001/run \
  -H "Authorization: Bearer $MIA_BACKEND_API_TOKEN" -H 'Content-Type: application/json' \
  -d @run-body.json   # run-body.json 為固定 policy 與路徑設定

curl -sS http://127.0.0.1:8787/api/v1/ai/evaluations/EVAL-0001/report \
  -H "Authorization: Bearer $MIA_BACKEND_API_TOKEN"
curl -sS http://127.0.0.1:8787/api/v1/ai/audit/verify \
  -H "Authorization: Bearer $MIA_BACKEND_API_TOKEN"
```

### 6.2 CLI 操作

`scripts/datasets/run_evaluation.py` 直接操作本機 control-plane（可用 `--store <sqlite>` 或 `--data-root <dir>` 指定位置）：

```bash
# 模板核准／查詢／撤銷
.venv/bin/python scripts/datasets/run_evaluation.py templates approve \
  --template-id TPL-0001 --template-version 1.0.0 \
  --approved-by reviewer --approval-record-id APR-TPL-0001
.venv/bin/python scripts/datasets/run_evaluation.py templates list
.venv/bin/python scripts/datasets/run_evaluation.py templates get --template-id TPL-0001
.venv/bin/python scripts/datasets/run_evaluation.py templates revoke \
  --approval-record-id APR-TPL-0001 --reason "withdrawn"

# 建立 manifest、執行、查詢
.venv/bin/python scripts/datasets/run_evaluation.py manifest create --request-file manifest-request.json
.venv/bin/python scripts/datasets/run_evaluation.py manifest get --manifest-id EM-0001
.venv/bin/python scripts/datasets/run_evaluation.py run \
  --manifest-id EM-0001 --policy-file backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json \
  --source-data-root var/mia-data/raw/eegmmidb/1.0.0 --device cpu
.venv/bin/python scripts/datasets/run_evaluation.py show --id EVAL-0001
.venv/bin/python scripts/datasets/run_evaluation.py report get --evaluation-id EVAL-0001
.venv/bin/python scripts/datasets/run_evaluation.py usage history --test-split-hash <test_split_hash>

# Candidate ModelVersion 與 audit
.venv/bin/python scripts/datasets/run_evaluation.py candidate create \
  --evaluation-id EVAL-0001 --source-run-id RUN-0002 --artifact-id ART-0004
.venv/bin/python scripts/datasets/run_evaluation.py candidate get --model-version-id MVER-0001
.venv/bin/python scripts/datasets/run_evaluation.py audit verify
```

CLI 成功輸出 JSON（含 `"ok": true`）；失敗輸出結構化錯誤 JSON 到 stderr 並以非零 exit code 結束，不輸出 secrets／PHI。`run` 只透過受限 Docker sandbox 執行；Docker 不可用時回傳 `EVALUATION_SANDBOX_UNAVAILABLE`，不會降級在 host 執行正式評鑑。

### 6.3 Candidate ModelVersion gating 與 Audit

- `candidate create` 只在對應 EvaluationReport `status=complete` 且 `TestEvaluationUsage` 已成功寫入時建立紀錄；若報告為 `reproducibility_warning`／`environment_mismatch`／`failed` 或缺少 usage，回傳 `EVALUATION_NOT_COMPLETE`，不產生 candidate 也不寫入 `model_version_candidate_created` audit。
- 建立時綁定 `source_run_id`、`artifact_id`／`artifact_sha256`、`dataset_snapshot_id`、`model_spec_id`／`model_spec_hash`、`evaluation_report_id`，設 `status=candidate`、`human_review_status=pending`；本 change 不推進 `validated`／`released`，也不提供人工審核 UI。
- Audit hash-chain 事件包含：`template_approved`、`template_revoked`、`evaluation_manifest_created`、`sandbox_started`、`sandbox_finished`（或 `sandbox_failed`）、`evaluation_report_completed`（或 `evaluation_report_failed`）、`test_usage_recorded`、`model_version_candidate_created`。`audit verify` 會重算每筆 entry hash 與前後鏈結，任一竄改回傳 `AUDIT_HASH_MISMATCH`／`AUDIT_PREV_HASH_MISMATCH`。

## 7. x570 端到端評鑑紀錄（Exploratory + 核准 Confirmatory）

### 7.1 範圍與環境

- 前置狀態說明：本段 x570 實跑當時 `add-execution-manifest` 尚未完成（其 tasks 仍為未勾選，無正式 change 2 model package 或 snapshot runtime）；後續該 change 已補齊實作與後端測試，其完整回歸與人工驗收狀態以 `openspec/changes/add-execution-manifest/tasks.md` 為準。為完成本 change 的 Evaluation Center 垂直切片驗證，以下 x570 實跑使用**本 change 測試與校準共用的 deterministic seeded EEGNet model package fixture**（`EEGNet` seeded state_dict，非模型效能證據；檔案：`x570-package`，manifest SHA-256 `e492fa75b1c7d77b16001565244c345eb467e12be0b88117da890e1e50e267f7`），搭配來自 `eegmmidb@1.0.0` 治理 manifest 的 `SNAP-0001`（`validate_committed_exercise` 產生的 frozen test split：`eegmmidb:SUBJ-0009`、`eegmmidb:SUBJ-0010`）。待 `add-execution-manifest` 完成人工驗收後，正式 model package 可直接走同一 CLI／Manifest／sandbox 流程。
- Image digest：`sha256:ee2cb7a48010444ae29b49b76af16c3e49a2b2c99cbe6f76f61bfb28d922a196`（`backend/Dockerfile.evaluation` 以 x570 既有 `mia-backend:local` 為 base build；固定 digest，`--network none`、`--read-only`、non-root `10001:10001`、CPU 8／RAM 16GB／GPU memory 0／disk tmpfs 1024MB）。
- Runtime：x570 上該固定 image 的 PyTorch 2.4.1+cu121 不支援 RTX 5070 Ti sm_120，依 design 允許的 **CPU fallback** 執行（`--device cpu`，manifest environment `gpu_model=none`、`pytorch_version=2.4.1+cu121`、`mne_version=1.13.2`、deterministic flags true/true/false、seed 42）。Training manifest environment 與 evaluation manifest environment 完全一致，`environment_match=true`。
- 評鑑前固定 policy：`backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json`（hash `c80836cf3ccd775823b8e22512f4687d22669f6d76f0d7523ee8e19e1ab8322e`）。Baseline reference 來自訓練 split 兩個 recording 的 numeric features/labels（`x570-baseline-reference.json`），不掛載 train 檔案進 evaluation container。

### 7.2 實際 x570 命令

```bash
cd ~/projects/mia
STORE=var/mia-data/evaluation/x570-store/control-plane.sqlite3
POLICY=backend/ai_platform/evaluation/policies/policy-eegmmidb-mi-calibrated-1.json

.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE templates approve \
  --template-id TPL-0001 --template-version 1.0.0 \
  --approved-by x570-reviewer --approval-record-id APR-TPL-0001 --timestamp 2026-12-21T04:00:00Z

# Exploratory manifest + 執行
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE manifest create \
  --request-file var/mia-data/evaluation/x570-request-exploratory.json
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE run \
  --manifest-id EM-0001 --policy-file $POLICY \
  --baseline-reference-file var/mia-data/evaluation/x570-baseline-reference.json \
  --operator x570-evaluator --device cpu --evaluation-id EVAL-0001

# 經核准 confirmatory manifest + 執行
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE manifest create \
  --request-file var/mia-data/evaluation/x570-request-confirmatory.json
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE run \
  --manifest-id EM-0002 --policy-file $POLICY \
  --baseline-reference-file var/mia-data/evaluation/x570-baseline-reference.json \
  --operator x570-evaluator --device cpu --evaluation-id EVAL-0002

# Candidate ModelVersion
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE candidate create \
  --evaluation-id EVAL-0002 --source-run-id RUN-0002 --artifact-id ART-0004 \
  --model-id MODEL-0001 --version v1

# 查詢與 audit verify
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE templates list
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE usage history --test-split-hash <test_split_hash>
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE show --id EVAL-0002
.venv/bin/python scripts/datasets/run_evaluation.py --store $STORE audit verify
```

### 7.3 實際結果

| 項目 | Exploratory `EVAL-0001` | Confirmatory `EVAL-0002` |
| --- | --- | --- |
| Manifest | `EM-0001`（approval_id 空） | `EM-0002`（approval `APR-EVAL-0001`） |
| Report status | `complete` | `complete` |
| environment_match | `true` | `true` |
| training_self_report_status | `not_available` | `not_available` |
| test_contamination_risk | `none` | `none`（首次 confirmatory；exploratory 不計入） |
| balanced_accuracy | 0.257396 | 0.257396 |
| macro_f1 | 0.145820 | 0.145820 |
| cohen_kappa | 0.009244 | 0.009244 |
| per-subject | `SUBJ-0009`: 90 epochs / BA 0.26087；`SUBJ-0010`: 90 epochs / BA 0.253923 | 同左 |
| baseline_comparison | majority class `imagine_left_fist` BA 0.25；logistic regression BA 0.264137（僅研究對照） | 同左 |
| Report hash | `0b459f27d6dd9b638e288e3eb6c5566e0f347b83e3cebde2174a937189fac8b3` | `55db86c2af15c2872a0fae0f890247953ad23bad0af52d20e3916346cde221a8` |
| Policy hash | `c80836cf3ccd775823b8e22512f4687d22669f6d76f0d7523ee8e19e1ab8322e` | 同左 |
| Usage | purpose `exploratory`、approval_id `null`（寫入 ledger） | purpose `confirmatory`、approval_id `APR-EVAL-0001` |

- Template registry：`TPL-0001@1.0.0` `active`，`approval_record_id=APR-TPL-0001`，server 端重算 hash 與 model package/manifest 相符。
- Candidate ModelVersion：`MVER-0001`、`MODEL-0001` `v1`，`status=candidate`、`human_review_status=pending`，綁定 `evaluation_report_id=EVAL-0002`、`source_run_id=RUN-0002`、`artifact_id=ART-0004`、`artifact_sha256=e492fa75b1c7d77b16001565244c345eb467e12be0b88117da890e1e50e267f7`、`dataset_snapshot_id=SNAP-0001`、`model_spec_hash=9c338eda8148cd7d31897838e2de5460d3e791ad21b5b4a6d77b479c514da205`。
- Usage ledger history：`EVAL-0001 exploratory`, `EVAL-0002 confirmatory APR-EVAL-0001`；`next_contamination_risk=possible`（下次 confirmatory 必須使用新 approval ID）。
- Audit chain：12 entries、`valid=true`、head `1cd183a9cf4069928b6b41e91acd29841b37a8d3e60b1f80465394135b8d3233`；事件序為 `template_approved` → `evaluation_manifest_created` → `sandbox_started` → `sandbox_finished` → `evaluation_report_completed` → `test_usage_recorded` → `evaluation_manifest_created` → `sandbox_started` → `sandbox_finished` → `evaluation_report_completed` → `test_usage_recorded` → `model_version_candidate_created`。
- Container 限制證據：`network_policy=deny_all`、`read_only_rootfs=true`、`user=10001:10001`、僅唯讀掛載 model package 與 test-only snapshot、資源上限 8 CPU／16GB RAM／0 GPU／1024MB tmpfs；x570 實際 Docker integration test 亦驗證無網路、非 root、rootfs 不可寫、test-only 檔案視野與 cgroup 限制。
- 備註：上述數值來自 seeded fixture model，不代表模型效能；本紀錄僅驗證 Evaluation Center 的 manifest→sandbox→report→usage→template→candidate→audit 垂直切片完整性。
