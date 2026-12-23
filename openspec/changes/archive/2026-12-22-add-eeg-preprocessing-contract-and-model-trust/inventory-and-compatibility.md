# 既有功能盤點與相容性矩陣（Planning Only）

本文件依據目前 repo 程式碼與既有文件盤點與 `PreprocessingContract`、模型訓練／驗收、串流及治理相關的現況。**本 change 不修改這些程式碼**；後續 A0／A1 實作前應再以當時工作樹確認。盤點基準檔案：

- `backend/eeg_analysis/{recipe.py,processing.py,manifest.py,worker.py}`
- `backend/eeg_service.py`（viewer sidecar）
- `backend/pytorch_workbench/{datasets.py,worker.py,manager.py,metrics.py,validation.py}`
- `backend/training/{preprocess.py,eegnet.py}`
- `backend/streaming/{replay.py,ring.py,session.py,app.py}`
- `backend/server/{app.py,pytorch_models.py}`、`backend/ai_platform/`
- `docs/eeg-analysis-foundation.md`、`docs/pytorch-workbench-runtime.md`、`docs/eeg-streaming-foundation.md`、`docs/eeg-engineering/01`–`07`

## 1. 現有能力盤點

| 領域 | 實際現況 | 關鍵檔案／符號 | 與本契約的關係 |
| --- | --- | --- | --- |
| EEG Viewer sidecar | 以 Python + MNE 讀取 EDF／BDF／BrainVision／EEGLAB／FIF；JSON Lines over stdio；`ping/load/signal/psd/unload/shutdown`；無網路監聽；Viewer 不濾波、不重參考 | `backend/eeg_service.py` | 只做檢視與 PSD；非模型前處理契約來源；維持不變 |
| 離線分析 Recipe | 只允許 `filter`（MNE offline zero-phase FIR，HP/LP/BP/Notch）與 `average_reference`；人工排除通道只排除不內插；canonicalization 與 `recipe_sha256` 由 Python 單一實作；Manifest／staging／audit／治理繼承已存在 | `backend/eeg_analysis/recipe.py`、`processing.py`、`manifest.py` | 既有離線語意保留；新契約獨立且不覆寫舊 Recipe／Run；A0 需避免重複實作 canonical 規則 |
| 分析工作台 UI | Preview（非正式、padding、`boundary_limited`）、正式 FIFO Job、取消／逾時／發布、衍生 FIF 與 Manifest 匯出、原／衍生波形比較 | `EegAnalysisWorkbench.tsx`、`src/main/analysis/` | 後續 B1 才擴充 operator；本 change 不改 UI |
| PyTorch 資料集與切分 | 上游 PhysioNet `eegmmidb@1.0.0` 共 109 位受試者；repo 目前核准與下載 S001–S010（60 檔）。掃描後端資料根目錄 `raw/<dataset>/<version>/` 的 `.edf/.fif/.bdf`；`compute_split` 對目前 10 位受試者取排序最後 20%（至少 1 位）為 test，其餘最後 1 位 validation，其他 train → 現有 train S001–S007、validation S008、test S009–S010 | `backend/pytorch_workbench/datasets.py`、`scripts/datasets/build_eegmmidb.py`（`DEFAULT_SUBJECTS` 硬編 1–10）、`datasets/manifests/eegmmidb/1.0.0.json`（60 entries） | 切分邏輯已有但僅針對目前 10 位；A1 需新增 pilot／development（S001–S008）、S011+ 預先註冊 final holdout（目標 20、最低 10）、QC 與治理上線流程；上游 109 位與 repo 已下載範圍分開記錄 |
| PyTorch epochs 前處理 | 移除 EOG／STI；取最多 64 EEG 通道；MNE bandpass 1–40 Hz；resample 128 Hz；epochs `tmin=0.5`、`tmax=3.5`、`baseline=None`、`reject_by_annotation=True`、`preload=True`；T1/T2 → 0/1；MNE 含端點 → 385 samples；回傳 µV | `backend/pytorch_workbench/datasets.py`、`backend/training/preprocess.py` | 目前固定且未以契約描述；無 `contract_sha256`、無獨立統計 artifact hash、無 legacy 標記 |
| PyTorch 標準化與訓練 | 只用 train split 計算每通道 mean/std 並凍結；標準化 train／val；Adam + CrossEntropyLoss；以 validation balanced accuracy 選 best state；`model_meta.json` 有 `preprocessing`（means/stds/channel_count/frozen/fit_scope）；儲存 `source.py`、`checkpoint.pt`、`model.py`、`model_meta.json`、`history` | `backend/pytorch_workbench/worker.py` | 需遷移到版本化契約與 `stats_sha256`；legacy meta 保持唯讀 |
| PyTorch 驗收 | 驗證 checkpoint/source hash、`torch.load(weights_only=True)`、重用 frozen means/stds、只推論保留 test 受試者；回傳 accuracy／balanced accuracy／macro F1／Cohen's κ／混淆矩陣／per-class；歷史比較為規則式；無 LOSO／ablation／壓力測試／AUROC／ECE／CI | `backend/pytorch_workbench/worker.py`、`manager.py`、`metrics.py` | A1 需補 Gate 與報表，既有 test 驗收與不可變報告保留 |
| 候選搜尋（Pattern Search） | 六種 pattern 候選；quality 特徵（振幅、斜率、zero/extreme fraction、low/high frequency ratio、line noise ratio、gain/unit 檢查）；artifact evidence 僅 bounded ranking penalty；PyTorch ranker 為 experimental seeded weights；不修改原始檔/annotations | `backend/eeg_patterns/`、`docs/eeg-pattern-search.md` | 有品質特徵但非前處理契約；本 change 不整合、不改變候選語意；B1 才討論共用 QA |
| 本機串流 | fixture 4 通道 256 Hz JSON chunk；loopback FastAPI、stdin token、ticket／Origin／`mia.v1`；固定容量 drop-oldest ring；session 狀態機／暫停／重連／尾段對帳；無 LSL、DSP、推論、錄製 | `backend/streaming/` | 無前處理契約；C 之後才消費 causal 契約；本 change 不改 |
| 治理、稽核、評估 | Governance manifest／approval／license／lockfile、gate、DVC/audit、AI Platform Evaluation Center 不可變報告與 test usage ledger；候選搜尋 Phase 1D 外部標註資料驗證 blocked | `backend/governance/`、`backend/ai_platform/`、`docs/eeg-dicom-governance.md`、`docs/ai-platform-evaluation.md` | E 只在本 change 定義 lineage／audit／model card／Evaluation Center 必要欄位與邊界，不實作；`eegmmidb` 為 ODC-By-1.0 需 attribution，repo approval 只允許 download/training/demo，`redistribution=false`／`remote_transfer=false`，可下載不等於可重新散布 |
| App 安全邊界 | contextIsolation、停用 nodeIntegration、凍結 `window.mia` allowlist IPC、CSP `connect-src 'self'`、網路／子程序由主程序發起、必要時依賴外部 `.venv` | `src/main/`、`src/preload/bridge.ts`、`src/shared/channels.ts` | 後續實作新功能不得破壞；本 change 無程式碼變更 |

## 2. 前處理熱點與缺口

| 熱點 | 現況 | 缺口 |
| --- | --- | --- |
| 單位 | Viewer／分析／訓練內部多以 µV 呈現，但 MNE 原始為 V；轉換散落各處（例如 `× 1e6`） | 契約未明示來源單位、換算係數與拒絕條件；EA 正則化會被單位尺度影響 |
| 通道順序 | 分析 workbench 保留來源通道順序；PyTorch worker 檢查 channels 與 meta 一致 | 未形成共用、可 hash 的 channel order／types；pattern montage 僅 metadata |
| 視窗長度 | 離線分析保留整段；PyTorch 工作台 0.5–3.5 s @128 Hz = 385（MNE 含端點）；方法論參考 0–4 s @160 Hz = 641 vs 線上 640 | 無 `[tmin,tmax)` 與 `n_times` 規格；無離線／線上切片 parity 測試 |
| 濾波器 | 分析 workbench 用 zero-phase FIR；即時參考設計用 causal IIR；目前無共用的濾波器參數與 phase 契約文件 | 無法阻擋 zero-phase 模型接 causal 線上；兩者本不應數值 parity |
| 參考與 EA | 分析 workbench 有 average reference；EA 尚未實作 | 未定義 average reference 與 EA 先後順序、rank-deficient 預設 truncate／明示 floor、EA 演算法與校準矩陣規則；契約 v1 須只由校準段 float64 估計並凍結 \(\bar{R}\)、記錄來源與 `rbar_sha256`／`calibration_sha256`、評估資料不參與、離線線上共用 |
| 標準化 | PyTorch workbench 用 train-only frozen z-score；參考文件另有 per-trial z-score 與 EA | 無 profile 欄位、fit scope 與 stats hash；不同任務共用同一預設的風險 |
| 重取樣 | 只在 PyTorch 前處理固定 128 Hz | 無抗混疊與 filter→resample 順序契約 |
| 事件與時間 | Viewer 讀 annotations；PyTorch 用 MNE events（T1/T2）；串流 fixture 只有序列索引與時間戳 | 無跨主機 LSL 時鐘、late marker、多事件同 sample 政策 |
| 模型 metadata | `model_meta.json` 已有 channels、samples、class_names、source_sha256、checkpoint_sha256、preprocessing means/std | 無 contract hash、stats artifact hash、版本化 schema、legacy 標記 |
| A1 驗證 | 有固定 subject-wise test 驗收與基本指標、規則式比較 | 無 raw 頻段壓力測試、channel ablation、LOSO、多 seed、CI、四態 Gate、報告不可覆寫／預註冊 |

## 3. 相容性矩陣

| 既有資料／流程 | 既有語意 | 新契約下狀態 | 允許操作 | 禁止事項／遷移 |
| --- | --- | --- | --- | --- |
| 既有 Analysis Recipe（`filter`／`average_reference`） | offline zero-phase FIR、`recipe_sha256`、原 Manifest／容差 | 保持原契約，不屬於新 `PreprocessingContract`；若未來新流程引用，另以新 Manifest 欄位記錄 | 既有 Run 重現、查詢、匯出 | 不得修改舊語意或覆寫 `recipe_sha256`；不得捏造舊 Run 的 `contract_sha256` |
| 既有 PyTorch 工作台 job／模型（385 samples、1–40 Hz、128 Hz、train-only zscore） | 原 `model_meta.json`、validation／test 歷史 | `legacy_unversioned`、唯讀；保留既有顯示與歷史 | 歷史查詢、原語意 legacy 評估顯示 | 不得自動補 contract/stats hash、approval、audit、CI、Gate metadata；不得用於新契約線上推論或 A1 `passed`；**本階段不提供遷移工具**，未來另開 change 重新前處理／訓練／評估 |
| 新 PyTorch 訓練工作 | 尚未實作新契約 | 必須寫入 `contract_sha256`、`stats_sha256`、契約版本與切分 | 新契約訓練／驗收／匯出／Gate | 缺契約或 hash 不符必須拒絕 |
| `eegmmidb@1.0.0` 資料切分 | 上游共 109 位受試者、160 Hz、64 通道；repo 目前 manifest／approval／下載僅 S001–S010（60 檔）；既有 train S001–S007、validation S008、reserved test S009–S010 | S001–S008 僅 pilot／development；S009–S010 保留且不調參，但不足以作正式 final holdout；正式 final holdout 自 S011+ 依預先註冊固定規則與 QC 選取（目標 20、最低 10），完成下載／hash／manifest／approval／lockfile／QC 並凍結 model／contract／protocol 後才正式評估；名稱限「同資料集 subject-independent final holdout」，結果揭露後不得重用調參 | Pilot LOSO／多 seed 流程測試；S011+ 治理上線後正式 A1；既有最終 test 驗收流程保留 | A1 不得用 S009–S010 調參或作唯一正式 holdout；不得依模型表現挑選 S011+ 或稱 external validation；排除需客觀 QC 紀錄（S088/S092/S100 僅例子）；不足 10 位或未上線時 `not_executed` |
| 外部標註資料（CHB-MIT、TUH 等） | 尚未授權、未納入 | 不得進入本階段契約／驗收資料 | 無（取得治理核准與取樣率／切分確認後另案） | 不得下載、不得製成 fixture、不得引用結果 |
| 候選搜尋 quality／artifact evidence | 排序懲罰與人工判讀；不是前處理 | 不屬於新契約；維持獨立圖層 | 維持既有候選搜尋與匯出 | 不得把 quality 當成契約、不得用 artifact evidence 自動刪資料或寫回原檔 |
| 本機串流 fixture | JSON、4 通道、256 Hz、無 DSP | 無契約；未來 C 才消費 causal 契約 | 維持 fixture 重播 | 不得宣稱已具因果濾波或模型推論；不可直接套用新契約若無 adapter／版本 |
| Evaluation Center | 自有 manifest／report／usage schema | 沿用；A1 報告為工作台自我評估，非正式 Evaluation Center 報告 | 未來以必要欄位對接（另案） | 本 change 不新增 schema／不修改既有治理程式 |
| Audit／Run Manifest | 既有 append-only audit JSONL 與 Run Manifest | 不變；未來新事件只擴充 additive 欄位 | 保留既有雜湊與驗證 | 不記錄原始樣本、PHI、secrets；本 change 不實作 |

## 4. E 欄位與既有格式對應表（lineage／audit／model card／Evaluation Center）

本表依目前 repo 既有格式逐項對照；**「缺口」欄為後續 A0／A1 change 需 additive 補齊或明確保留為空**，本 change 不修改治理程式或 schema。所有欄位不得含原始樣本、PHI 或 secrets。

| 資料類別／必要欄位 | 既有格式與實際欄位 | 沿用判定／缺口 |
| --- | --- | --- |
| **Dataset**：dataset_id／version、snapshot hash、license、approval | 治理 manifest `datasets/manifests/<id>/<version>.json`（`dataset_id`、entries 的 `path`／`size_bytes`／`source_sha256`／`license_id`、`license.id`／`snapshot_sha256`／`captured_at`）；approval `datasets/approvals/<id>/<version>.json`（`manifest_sha256`、`license_snapshot_sha256`、`approved_for`、`privacy_reviews`、`reviewed_at`）；`LoadedManifest.manifest_sha256`／`LoadedApproval.raw_sha256`；AI Platform Snapshot（`snapshot_id`、`source_datasets[]` 含 dataset_id／version／manifest_sha256／approval_sha256／license_id／license_snapshot_sha256、`snapshot_manifest_hash`） | 可沿用；**缺口**：PyTorch 工作台 job／驗收只存 `datasetId`／`datasetVersion`／subjects，未記錄 manifest／approval／snapshot hash；analysis Run Manifest 僅在 governance provenance 時記 manifest_sha256／approval_sha256／license_id，無 snapshot id。需 additive hash 欄位／引用 |
| **Preprocessing**：contract version、contract hash、stats hash、EA metadata | `EegAnalysisRecipe`＋Run Manifest（`recipe_sha256`、`steps`、`resolved_params`、`environment`、channels）；PyTorch `model_meta.json` `preprocessing`（`schema_version`、`frozen`、`fit_scope`、`method`、`channel_count`、`channel_means`、`channel_stds`）；AI Platform `preprocessing_spec`（`spec_id`／hash）與 EvaluationManifest／Report 的 `preprocessing_state_sha256` | 部分沿用；**缺口**：無統一 `contract_sha256`、無 `stats_sha256`、無單位／視窗端點／參考／EA 順序／marker timebase 欄位；無 EA 校準段來源、`calibration_sha256`、`rbar_sha256`、`rbar_dtype`、`rbar_frozen`、eigenvalue policy／rank／condition number／metadata hash；PyTorch 濾波參數與 385 samples 端點語意只存在程式與 `config`，未形成可驗證契約。需新增 contract JSON／hash 與 stats hash（或 stats 內嵌 hash）並綁 model bundle |
| **Model**：model id、checkpoint hash、架構、版本 | `models/<id>/model.json`（name／version／entryClass／source／inputs／outputs／architecture）；`model_meta.json`（`entry_class`、`constructor_kwargs`、`channels`、`samples`、`n_classes`、`class_names`、`channel_names`、`source_sha256`、`checkpoint_sha256`、`config`、`seed`）；AI Platform `model_version`（`model_version_id`、`model_id`、`version`、`model_spec_id`／hash、`artifact_id`／`artifact_sha256`、`source_run_id`、`evaluation_report_id`、`status`、`human_review_status`） | 可沿用部分；**缺口**：model.json／model_meta 未連到 contract／stats hash、無 model card 與 A1 Gate 狀態；PyTorch 工作台模型未連到 AI Platform artifact／ModelVersion registry。需 additive 欄位與（若採正式生命週期）連結 |
| **Training**：code version、config、seed、訓練資料版本 | PyTorch 工作台 `state.json` job（`id`、`modelId`、`version`、`sourceSha256`、`status`、`config`、`split`、`checkpointSha256`、`environment`、`createdAt`／`finishedAt`）；job 目錄 `source.py`、`model.py`、`model_meta.json`、`training_history.json`；AI Platform 控制平面 `execution_manifests`、`model_specs`、`jobs`、`runs`、`artifact_records`、`audit_entries`（見 `docs/ai-platform-execution.md`） | 部分沿用；**缺口**：PyTorch 工作台 job 無 contract／stats hash、無 split hash、無 audit actor；與 AI Platform ExecutionManifest／Run 是兩套未統一的 lineage。A0／A1 先補 additive 欄位於工作台，正式統一生命週期另案 |
| **Split**：subject IDs、train／validation／test 分組、split hash | PyTorch `datasets.py` 決定性切分；job `split`（`trainSubjects`、`validationSubjects`、`testSubjects`）；AI Platform Snapshot `split_manifest`、`split_manifest_hash`、`file_manifest`（`subject_id`、`path`、`source_path`、`sha256`）；Evaluation Center `test_split_hash` | 部分沿用；**缺口**：PyTorch job split 無 hash／演算法版本；無 pilot／development 與正式 final holdout 的區分，也無法表達「≥10 位未參與開發」條件。A1 需新增 split schema／hash 與 final holdout 欄位 |
| **Evaluation**：評估報告 hash、指標、CI、A1 Gate 狀態 | PyTorch 工作台 `state.json` `evaluations`（`id`、`jobId`、`modelId`、`modelName`、`version`、`sourceSha256`、`datasetId`、`datasetVersion`、`split`、`subjects`、`fileCount`、`epochCount`、`status`、`metrics`、`accuracy`、`balancedAccuracy`、`macroF1`、`cohenKappa`、`confusionMatrix`、`perClass`、`config`、`environment`、`createdAt`／`finishedAt`、`durationMs`、`error`、`insights`、`comparedToEvaluationId`、`deltaBalancedAccuracy`、`isBest`、`checkpointSha256`、`notes`）；AI Platform EvaluationReport（`evaluation_report_hash`、`evaluation_id`、`evaluation_manifest_id`、`dataset_snapshot_id`、`test_split_hash`、`model_version_id`、`model_spec_hash`、`model_artifact_sha256`、`preprocessing_state_sha256`、`template_id`／`template_hash`、`metrics` 含 `balanced_accuracy`／`macro_f1`／`cohen_kappa`／`confusion_matrix`／`per_subject`／`baseline_comparison`、`environment`、`status`、`tolerance_policy`、`test_contamination_risk`、`purpose`、`reproducibility_level`）；TestEvaluationUsage ledger | 部分沿用；**缺口**：工作台驗收無不可變報告 hash、無 CI／bootstrap、無 threshold policy／A1 Gate／contract hash；Evaluation Center 報告有 hash 與正式 metrics，但無 CI、無 A1 Gate 欄位、無 `threshold_status`。A1 報表先 additive 建立於工作台，未達正式認證前不冒充 EvaluationReport；正式整合另案 |
| **Audit**：執行者、時間、操作、核准紀錄 | `AnalysisAuditLogger`（`<dataRoot>/audit/audit-YYYY-MM.jsonl`，allowlist：`job_id`、`run_id`、`recipe_sha256`、`input_sha256`、`status`、`reason`、`duration_ms`、`manifest_sha256`、`artifact_sha256`、`artifacts`、`recovered`、`staging_cleaned`、`error_code`、`retry_of` 等＋`timestamp`／`event`）；Governance `AuditLogger`（JSONL `{timestamp,event,...payload}`，dataset gate 記錄 `dataset_id`／`version`／`action`／`allowed`／`reason_codes`／`manifest_sha256`）；AI Platform control-plane／EvaluationStore `audit_entries`（hash chain，`actor`、`entry`、`entry_hash`） | 部分沿用；**缺口**：`backend/pytorch_workbench` 目前無 audit 記錄（無 job／eval／Gate 事件、無 actor）；AnalysisAuditLogger allowlist 無 actor／approval_id／contract hash／threshold status；需 additive 事件與欄位（至少 `actor`、`approval_id`、`contract_sha256`、`threshold_status`），不可記原始樣本／PHI／secrets |

### 4.1 對應結論（給 E 邊界）

- **可沿用**：Dataset 治理 manifest／approval／Snapshot hash、既有 analysis Run Manifest 的 recipe／environment／artifact hash、AI Platform EvaluationReport 的不可變 hash 與 test usage ledger、既有 audit JSONL 與 AI Platform hash-chained audit。
- **必須 additive 補齊**：`contract_sha256`／`stats_sha256`、EA 數值 metadata（`eigenvalue_policy`／`effective_rank`／condition numbers 等）、PyTorch job／eval 的 split hash 與 dataset snapshot／approval 引用、A1 四態 Gate 報告（CI／threshold policy／threshold_status／pilot vs final holdout）、workbench audit 事件（actor／approval／contract）。
- **不回填 Legacy**：additive 只適用新流程產生的紀錄；既有 legacy job／model／evaluation／audit 保留原始狀態，不得補造 contract hash、approval、audit、CI 或 Gate metadata，也不因新增欄位自動取得新版 A1 資格或可部署性。
- **不在本階段處理**：不重構 Governance 或 Evaluation Center schema；不把工作台自我評估報表寫成正式 EvaluationReport；不新增資料庫表或 API，等 A0／A1 實作 change 再以 additive 方式處理。

## 5. 實作前注意事項（供後續 change 參考）

- A0 canonicalizer 必須是單一 Python 實作；不能讓 Main／renderer 依賴第二套 JSON 序列化或自行算 hash。
- 新契約不得重用或改寫既有 `EegAnalysisRecipe` 的 schema 欄位語意；可用 wrapper／adapter 或獨立模組，但需避免兩套 canonicalization 規則漂移。
- 既有 `model_meta.json` 讀取器（worker／manager／UI）需有兼容策略：先讀取舊欄位並標 `legacy_unversioned`，再支援新契約欄位；本規劃不指定檔案格式細節，留給 A0 design 決定。
- 後續 A0／A1 實作 change 只引用本 planning change 歸檔後的主規格，不複製第二份 `PreprocessingContract` 或 Model Trust Gate 規格；若需變更行為，以新的 delta spec 修改主規格並記錄相容性影響。
- 本 change 不修改 `backend/`、`src/`、`tests/` 或既有 `openspec/changes/archive/`；上述盤點僅供後續 change 開工前重新確認。
