# Tasks

## 1. Tolerance 校準、Baseline 設計與 Additive Schema

- [x] 1.1 新增 `scripts/datasets/calibrate_evaluation_tolerance.py`，以同一 model package checkpoint 在 training／evaluation 環境執行可重播推論比較（labels 一致性與 balanced accuracy／macro F1／kappa 差異），輸出報告並在 x570 實跑；將實際命令、環境、量測數值與正式固定的 tolerance policy 記錄於 `docs/ai-platform-evaluation.md`；驗證：校準命令成功且文件包含實際量測與 policy hash
- [x] 1.2 以 additive-only 擴充 EvaluationReport `metrics.baseline_comparison` schema（majority_class 與 logistic_regression metrics）與 domain validator（新報告要求存在、舊 paper exercise 更新為 simulated baseline），同步更新 `backend/ai_platform/paper_exercise.py`、`schema` 與 `backend/tests/test_ai_platform_foundation.py` 欄位覆蓋；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_foundation.py -q`
- [x] 1.3 實作 deterministic metrics 與 baseline 計算模組（balanced accuracy、macro F1、Cohen's kappa、confusion matrix、per-subject、majority-class、以 numpy／torch 實作的 logistic regression，不新增 sklearn）；撰寫已知數值與標籤順序測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_metrics.py -q`

## 2. Evaluation Sandbox、核准模板載入與獨立推論

- [x] 2.1 新增 evaluation Python 入口／model loader：驗證 model package manifest 與安全相對路徑、template id／version／hash 對應核准模板、以 `torch.load(weights_only=True)` 載入 `weights.pt`、依 model spec 建立 EEGNet、檢查 input／output shape 與 frozen preprocessing state，拒絕未核准／竄改／路徑穿越 package；撰寫對應拒絕與成功測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_loader.py -q`
- [x] 2.2 實作受限 Docker evaluation sandbox（固定 image digest、`--network none`、`--read-only`、non-root、CPU／RAM／GPU／disk 限制、只唯讀掛載 model package 與 test snapshot、不掛 train／validation／Library／DB／Docker socket），sandbox 不可用時回傳 `EVALUATION_SANDBOX_UNAVAILABLE`；撰寫 container spec 與實際 Docker 整合測試（確認無網路、test-only 視野、資源限制與環境欄位記錄）；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_sandbox.py -q`（x570 需實際執行）
- [x] 2.3 實作獨立推論與報告計算：使用 frozen test split 重算正式 metrics／per-subject／baseline，讀取 training self-report 作 `training_self_report_status` 比對，套用環境一致性與固定 tolerance policy 決定 `complete`／`environment_mismatch`／`reproducibility_warning`／`failed`；撰寫環境不一致、label 不一致、超限、policy 未固定／hash 不符與 bitwise 宣稱拒絕測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_runner.py -q`

## 3. Evaluation 治理、Usage Ledger 與模板 Registry

- [x] 3.1 延伸 control-plane SQLite migration（schema version 2）新增 evaluation manifests／reports／test usages／template approvals／candidate model versions 表格與交易操作，維持 immutable hash／status 驗證與重開復原；撰寫 migration／rollback／不可變報告竄改測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_store.py -q`
- [x] 3.2 實作 Model Template Approval registry（CLI／service／API 操作）：server 端重算 repo 內核准模板 source files SHA-256、保存 approved_by／approval_record_id／version、支援撤銷且保留原始不可變核准紀錄、寫入 audit；撰寫核准／查詢／撤銷／hash 不符與未核准拒絕測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_templates.py -q`
- [x] 3.3 實作 TestEvaluationUsage ledger：每次 exploratory／confirmatory 寫入 usage、confirmatory 要求非空 approval ID、同 test_split_hash 重複 confirmatory 不得重用 approval（`REPEAT_APPROVAL_REUSED`）、首次 risk none／重複 risk possible、history 查詢 API；撰寫未核准、重用、污染風險與 history 測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_usage.py -q`
- [x] 3.4 撰寫 evaluation 治理、approval、template 與 usage 文件段落（`docs/ai-platform-evaluation.md`）與結構化錯誤碼表；驗證：文件範例與測試一致

## 4. Evaluation API／CLI、Candidate ModelVersion 與 Audit

- [x] 4.1 擴充 FastAPI `/api/v1/ai/evaluations...`、`/api/v1/ai/templates...`、usage 查詢 endpoints 與 CLI `scripts/datasets/run_evaluation.py`，沿用 Bearer token、結構化錯誤且不洩漏 secrets／PHI；撰寫 API／CLI 建立 manifest、執行、查詢、未授權與非法輸入測試；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_api.py -q`
- [x] 4.2 實作 candidate ModelVersion 建立與 gating：只有 `complete` report + 成功 usage 才建立 candidate（human_review_status=pending），綁定 source_run／artifact／snapshot／evaluation report；警告／環境不一致／failed／缺 usage 拒絕；撰寫 candidate 成功與拒絕測試並寫入 audit；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_evaluation_candidate.py -q`
- [x] 4.3 撰寫 API／CLI／candidate 行為與 audit 驗證文件段落（`docs/ai-platform-evaluation.md`）；驗證：文件中端點、模式與錯誤碼與實作測試一致

## 5. x570 端到端評鑑與回歸

- [x] 5.1 以 x570 上 change 2 產出的 EEGMMIDB model package 執行 exploratory 與經核准 confirmatory 評鑑（乾淨環境使用固定 policy；含 environment_match 與 container 限制證據），確認 report、usage、template registry、candidate ModelVersion 與 audit chain 完整；驗證：實際 x570 指令成功且結果與命令記錄於 `docs/ai-platform-evaluation.md`
- [x] 5.2 執行完整回歸：`.venv/bin/python -m pytest backend/tests -q`、既有前端測試（無前端變更確認未退化）、`openspec validate add-evaluation-center --strict`；確認未新增 MLflow／PostgreSQL／MinIO／Redis／sklearn 或其他第三方依賴；驗證：上述命令全數通過

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 tolerance 重算實驗結果與固定 policy、受限容器獨立推論與核准模板載入證據、EvaluationReport／baseline／usage／contamination／template registry／candidate ModelVersion／audit 與 x570 端到端評鑑結果，確認可接續 MLflow adapter 或 Model Registry 等後續工作
