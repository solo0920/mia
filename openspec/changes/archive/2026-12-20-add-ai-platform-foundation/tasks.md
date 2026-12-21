# Tasks

## 1. ADR 與只讀盤點

- [x] 1.1 完成既有 `backend/training/`、`scripts/datasets/train_eeg_baseline.py`、Governance manifest／approval／audit、FastAPI routes、Dockerfile／compose、前端與 OpenSpec changes 的唯讀盤點，記錄缺口與相容性；驗證：`openspec/changes/add-ai-platform-foundation/compatibility-analysis.md` 存在且未修改既有 runtime、資料庫、訓練程式或依賴
- [x] 1.2 撰寫 ADR-0001（環境與重現性）、ADR-0002（DatasetSnapshot 與隔離）、ADR-0003（宣告式 Label／Preprocessing Spec）；驗證：`docs/adr/0001-environment-and-reproducibility.md`、`0002-dataset-snapshot-and-isolation.md`、`0003-declarative-label-preprocessing-spec.md` 存在並涵蓋定案規則與待解事項

## 2. Domain Schema 與 Validator

- [x] 2.1 建立 Foundation JSON Schema bundle（domain records、execution／evaluation manifest、job／run、artifact、model package／template／version、tracker event、audit entry、worker request／response contracts）；驗證：`backend/ai_platform/schemas/ai-platform-foundation.schema.json` 載入成功，所有 property 具有 description 與 writer／reader metadata
- [x] 2.2 實作 stdlib-only JSON Schema subset validator 與 canonical JSON／SHA-256 helper，不新增依賴；驗證：`backend/ai_platform/schema_validator.py`、`canonical.py` 可在無 `jsonschema` 套件的 `.venv` 通過測試，`backend/requirements*.txt`／`package.json` 未變更
- [x] 2.3 實作 pure domain validators／狀態機（ID、hash、不可變、split leakage、eligibility、declarative spec、projection／access、job-run、lease／fencing、artifact 雙重 fencing、event spool、PHI Gate、audit chain、evaluation authority、test usage、template／package、model version lifecycle）；驗證：`backend/ai_platform/domain.py` 可匯入且所有狀態機／錯誤碼測試通過

## 3. 契約測試與硬 Gate

- [x] 3.1 撰寫 Foundation contract tests 覆蓋 P0／P1 硬 Gate（snapshot 完整性、status 分離、run-conditioned label、normalization train_only、MNE version lock、projection 不含 test、access 拒絕繞道、job retry、fencing 舊世代、artifact 雙重 fencing／orphan、PHI 白名單、event spool 冪等／gap／容量、audit tamper、evaluation environment／tolerance／contamination、template／package、model lifecycle）；驗證：`.venv/bin/python -m pytest backend/tests/test_ai_platform_foundation.py -q` 通過
- [x] 3.2 驗證既有架構不退化且新增檔案不依賴 MLflow／新資料庫／新 runtime；驗證：`.venv/bin/python -m pytest backend/tests -q` 全數通過，`git status` 僅包含本 change 新增檔案（及使用者既有未提交變更，未被覆蓋）

## 4. EEGMMIDB 紙上演練

- [x] 4.1 以實際 `eegmmidb@1.0.0` 60 個 EDF／10 位受試者建立 Snapshot（subject-level 6/2/2 split）、label／preprocessing spec、ExecutionManifest、Training projection、Job／Run（aborted + retried completed）、ArtifactRecord、EvaluationManifest／Report、TestEvaluationUsage、ModelVersion candidate；驗證：`.venv/bin/python -m backend.ai_platform.paper_exercise` 成功且 `--validate-only` 通過
- [x] 4.2 產生紙上演練報告與每個 schema 欄位的「誰寫入／誰讀取／為何需要」對照表，明確標示 simulated placeholders、60 EDF 僅 10 subjects、runtime 隔離／tolerance 等未解問題；驗證：`openspec/changes/add-ai-platform-foundation/paper-exercise.md` 存在，`check_field_usage_coverage()` 無缺欄

## 5. 驗證與停止點

- [x] 5.1 執行 `openspec validate add-ai-platform-foundation --strict` 並確認所有 delta specs、proposal、design、tasks 結構有效；驗證：命令回傳 valid
- [x] 5.2 更新 design Implementation Notes 的實際測試／驗證結果與 Open Questions，確認停在 Apply 前、未勾選 `[使用者驗收]`、未修改既有 changes 或執行 archive；驗證：人工檢查 tasks 僅 final `6.1 [使用者驗收]` 未勾選

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 ADR-0001／0002／0003、proposal、design、五個 delta specs、schema／validator／contract tests、EEGMMIDB 紙上演練 artifacts 與欄位用途表、相容性分析及 P0/P1 未解問題，確認後才核准進入 Apply 與後續 change
