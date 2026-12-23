# EEG 分析基礎（add-eeg-analysis-foundation）

本文件說明 MIA EEG Analysis Foundation 第一階段垂直切片：可重現的 `EegAnalysisRecipe`、隔離的 Python／MNE 分析 worker、Electron 主程序唯一發布權、衍生 FIF 與 Run Manifest、治理 provenance／分類繼承、本機 Audit，以及 EEG 模組內的最小「分析工作台」UI。

> 本階段僅供研究分析用途，演算法輸出不等於臨床診斷。以下 §1–§8 描述 Foundation v1／v2 Recipe、Preview／Run 與治理契約；後續已擴充 v2 operators（Resample／Bipolar／Channel Reference／壞通道內插／Wavelet／Regression 去噪）及研究性進階工具（Montage 互動編輯、ERP／TFR／地形圖、ICA 元件管理、Source Localization、Causal 預覽、SNIRF／fNIRS 與報告匯出，見 §9.1）。

## 1. 架構與程序邊界

```text
Renderer（React）
  ├─ 既有 EegViewer／eeg-draw（Canvas；預設仍為波形 Viewer）
  └─ EegAnalysisWorkbench（Recipe 編輯、排除通道、Preview、Job、結果比較）
        │ 固定 window.mia.eegAnalysis allowlist IPC
Electron Main（src/main/analysis/）
  ├─ AnalysisRuntimeChecker：沿用 resolvePython 優先序檢查 Python／MNE／NumPy／SciPy／Matplotlib metadata
  ├─ AnalysisJobManager：FIFO 佇列、狀態機、進度、逾時、取消、唯一發布權
  ├─ AnalysisRunStore：staging／runs、owner/lock、驗證、atomic rename、復原清理
  └─ AnalysisAuditLogger：沿用 <dataRoot>/audit/audit-YYYY-MM.jsonl append-only JSONL
        │ JSON Lines over stdin/stdout（stderr 結構化日誌，無網路）
Python Worker（backend/eeg_analysis/）
  ├─ recipe.py：EegAnalysisRecipe schema、嚴格 JSON 解析、operator catalog、唯一 canonicalization／recipe_sha256
  ├─ manifest.py：RunManifest v1、環境版本、annots 正規化摘要、治理 provenance／分類繼承
  ├─ processing.py：MNE offline 引擎、Filter、Average Reference、Preview、Run 與 FIF 往返驗證
  └─ worker.py：JSON Lines 協定、stdin EOF 監控執行緒、1 秒內中止
```

- 分析 worker 是獨立套件，不修改既有 `backend/eeg_service.py` viewer sidecar 行為；兩者為獨立子程序。
- 正式 Job 一次至多一個 active worker；Preview 與正式 Job 操作狀態分離，不進正式佇列、歷史、Run store 或完成 audit。
- `recipe_sha256` 只由 Python `backend/eeg_analysis/recipe.py` 計算；Main 與 renderer 不自行計算或偽造。

## 2. EegAnalysisRecipe schema 與 Canonicalization

固定欄位：

```json
{
  "schema_version": 1,
  "operator_catalog_version": "eeg-analysis-foundation-1",
  "input": {
    "sha256": "<64 位小寫 hex>",
    "format": "EDF",
    "kind": "local-file | governance-dataset",
    "dataset_id": "<optional>",
    "dataset_version": "<optional>",
    "relative_path": "<optional>"
  },
  "excluded_channels": ["Cz"],
  "steps": [
    {
      "id": "step-1",
      "op": "filter",
      "op_version": "1",
      "params": {"high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": [60.0]}
    },
    {
      "id": "step-2",
      "op": "average_reference",
      "op_version": "1",
      "params": {}
    }
  ]
}
```

- 只允許 `filter` 與 `average_reference`（`op_version: "1"`）；拒絕未知欄位、未知 operator／版本、重複 step id、非有限數、非法頻率、不存在或非 EEG 的 `excluded_channels`。
- Filter：`high_pass_hz`、`low_pass_hz`、`notch_hz` 至少一項有效；頻率有限且 `> 0`、低於 Nyquist；`high_pass_hz < low_pass_hz`；`notch_hz` 不重複；採 MNE offline zero-phase FIR（`method="fir"`, `phase="zero"`, `fir_design="firwin"`）。
- Average Reference：participating = 未排除的 EEG 類型通道；對 participating 每 sample 算術平均並只自 participating 扣除；excluded 與非 EEG 通道不參與亦不變更；participating 為空回 `NO_EEG_CHANNELS`；不做內插或 bipolar。
- 保留步驟順序；validator 保留未來步驟順序限制掛鉤（`STEP_ORDER_RULES`）。

Canonicalization 規則（Python 單一實作）：

1. 嚴格 JSON 解析：拒絕重複 key、非有限數（NaN／±Infinity）、非字串 key。
2. Schema 驗證並展開預設值（缺省 `excluded_channels=[]`、`params={}`；filter 參數正規化為 `high_pass_hz`／`low_pass_hz`／`notch_hz`）；整數與浮點依欄位型別統一；`-0.0` 正規化為 `0.0`。
3. 字串 Unicode NFC；`excluded_channels` 去重並依 Unicode code point 排序；`steps` 保持有序不排序。
4. 所有物件 key 排序、UTF-8、無多餘空白：`json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)`。
5. `recipe_sha256 = sha256(UTF-8 canonical JSON)` 小寫 64 hex。

## 3. Preview 與正式 Run 差異

| 項目 | Preview | 正式 Run |
| --- | --- | --- |
| 狀態 | 非正式（`formal=false`），不寫正式 store／Manifest／歷史／完成 audit | Job 狀態機 `queued→running→publishing→completed` |
| 範圍 | 目標 `[t0,t1]` 加上依 filter resolved 參數與 sampling frequency 計算的前後 padding samples（非固定秒數），處理後裁切 | 完整錄製 |
| 邊界 | 邊界資料不足時標記 `boundary_limited`、`boundary_sides` 與實際 padding samples | 無裁切，處理整段 |
| 輸出 | 回傳 `target_range`、`read_range`、`padding_before_samples`、`padding_after_samples`、`boundary_limited`、`recipe_sha256`、`input_sha256` 與 target 樣本摘要 | staging 內 `derived.fif`（`fmt="double"`）與最後寫入的 `manifest.json`，經 Main 驗證後 atomic rename 至 `runs/<run_id>/` |
| 與正式 Run 關係 | buffer 足夠時，與正式 Run 裁切同區間 max abs diff ≤ `1e-4 µV` | 正式輸入／Recipe／環境重跑訊號差 ≤ `1e-4 µV` |

## 4. 數值容差與驗證

| 驗項 | 容差 |
| --- | --- |
| FIF 重新載入 vs 計算結果（µV，`rtol=0`） | `max |diff| ≤ 1e-3 µV`；NaN/Inf 位置一致；通道名稱／順序／型別／單位與 sfreq 完全一致 |
| 相同輸入／Recipe／環境重跑正式 Run | `max |diff| ≤ 1e-4 µV`；不要求 FIF bytes 相同，各自記錄實際 SHA-256 與環境 |
| Preview vs 正式 Run 裁切 | `max |diff| ≤ 1e-4 µV` |
| Annotations | 數量與 description 完全一致；onset／duration 誤差 ≤ `1e-6 s`（衍生 FIF 的 annotation onset/duration tag 以 double 精度寫出以避免 float32 在長錄製累積微秒級誤差） |
| Events／stim | event sample index 與整數 event code 完全一致（零容差）；stim 通道不處理；event time 誤差 ≤ `1e-6 s` |

- 衍生 FIF 使用 MNE `raw.save(..., fmt="double")` 寫出；`double` 可避免約 `100 mV`（`100000 µV`）大直流偏移下的單精度捨入誤差超過容差。
- Worker 寫出後立即重新載入驗證；Main 再驗證 Manifest schema、輸入前後 SHA-256、Recipe hash、artifact size/SHA-256 與數值驗證摘要。
- 輸入開始處理前與完成 staging 前各計算一次來源 SHA-256；中途被替換或截斷（即使大小相同）以 `INPUT_CHANGED_DURING_RUN` 失敗、清理 staging、不發布、不寫 completed audit。
- 來源保持唯讀；所有處理都在 `raw.copy()` 上執行；所有 MNE 內部數值以 MIA 分析慣例 µV 呈現，非 EEG 通道（如 stim）保持原值與整數 event code。

## 5. 治理 Provenance、分類繼承與 Audit

- **已治理資料集來源（`input.kind = "governance-dataset"`）**：經既有 `GovernanceService` gate／manifest／approval／license／lockfile／`read_for_use`／SHA-256 驗證；失敗（`GATE_DENIED`／`PROVENANCE_MISMATCH`／`CHECKSUM_MISMATCH` 等）拒絕且不建立 staging。Manifest 記錄 dataset id/version/relative path、`manifest_sha256`、`approval_sha256`、license id、approval flags 與 tier privacy classification。
- **本機未治理檔（`input.kind = "local-file"`）**：Manifest 預設最嚴格分類：
  - `source_trust: "source_unverified"`
  - `privacy_classification: "source_unverified"`
  - `distribution: "local_only"`
  - `remote_transfer_allowed: false`、`redistribution_allowed: false`
  - `approved_for: null`、`license_id: null`
- 衍生輸出永遠不放寬來源 approval／license／privacy classification。
- **Audit**：沿用 `<dataRoot>/audit/audit-YYYY-MM.jsonl` append-only JSONL，事件包含 `eeg_analysis_job_created`、`eeg_analysis_job_completed`、`eeg_analysis_job_failed`、`eeg_analysis_job_cancelled`、`eeg_analysis_job_timeout`、`eeg_analysis_staging_cleaned`。payload 僅含 job/run id、hashes、status/reason、時間、manifest／artifact hash；不含原始樣本、PHI 原值、annotation 原文、secrets 或完整路徑。
- **Crash 復原**：啟動時掃描 `staging/`，只清除可確認已無存活 worker 的殘留（pid 不存在或程序識別不符），仍存活的 staging 保留；`runs/` 中 manifest 與 artifact 驗證通過但缺少 completed audit 時，依 manifest 冪等補記 `eeg_analysis_job_completed` 且 `recovered: true`（以 run_id／manifest_sha256 去重），不修改 Run 檔案；無效／不完整 Run 不補記、不可載入。

## 6. Job、取消與 Main 唯一發布權

- 狀態：`queued`、`running`、`cancelling`、`publishing`、`completed`、`failed`、`cancelled`；`publishing` 為不可取消的發布臨界區，terminal 後不可變更；重試建立新 `job_id`／新 run 目錄並記錄 `retry_of`。
- 佇列 FIFO、一次至多一個正式 active worker；逾時預設 `300000 ms` 可覆寫。
- 取消 queued 立即 `cancelled`；取消 running 進入 `cancelling` 並終止 worker、等待退出、清理 staging 後 `cancelled`；取消發生在 worker 已退出但 Main 驗證中仍接受；進入 `publishing` 或已完成後的晚到取消被拒絕，已發布檔案保留。
- 取消與發布決策透過同一 explicit `JobDecisionLock` 序列化；Main 在 `publishing` 前最後檢查取消並同步設定狀態，接著同步 atomic `renameSync`（無 await／計時器／Promise 邊界）；rename 成功為發布／完成邊界。
- Worker 協定為 JSON Lines over stdin/stdout；stdout 僅供協定、stderr 結構化日誌；訊息長度上限：請求 1 MB、回應 8 MB。Worker 具獨立 stdin EOF 監控執行緒，父程序消失／stdin 關閉時於 1 秒內中止運算、不發布、清理自身 staging 並退出。
- 跨平台終止契約：先關閉 stdin 等待 grace；POSIX 以獨立程序群組先送 SIGTERM、grace 後 SIGKILL；Windows 以 `taskkill /PID <pid> /T /F`（或等效 Job Object）終止程序樹，兩者皆等待退出並 idempotent。

## 7. 執行期目錄與 IPC 安全邊界

- Runtime 目錄位於 MIA data root 下：
  - `<dataRoot>/eeg-analysis/staging/<run_id>/`：Main 建立，含 `.owner.json`（pid／mainPid／processStartId／lockId／jobId／runId）與 `.lock`；worker 只寫此目錄；manifest 最後寫入。
  - `<dataRoot>/eeg-analysis/runs/<run_id>/`：發布後的 `derived.fif` 與 `manifest.json`；新建立且不可覆寫。
  - `<dataRoot>/audit/audit-YYYY-MM.jsonl`：沿用既有 AuditLogger 格式。
- IPC：`src/shared/channels.ts` 凍結 `eegAnalysis*` invoke／event allowlist；`src/preload/bridge.ts` 暴露固定 `window.mia.eegAnalysis` 方法（`getRuntimeStatus`、`getSourceInfo`、`preview`、`startJob`、`cancelJob`、`listJobs`、`getJob`、`retryJob`、`listRuns`、`getRun`、`loadResult`、`exportResult`、`onJobEvent`），拒絕非 allowlist channel；不含任意 URL、Token、spawn 或通用 invoke。
- Main IPC handlers 驗證受信任 sender、參數 schema 與長度上限，以 `Result` 包裝回應，錯誤結構化且不洩漏 stack／完整路徑／secrets；renderer 無直接 Python／spawn／網路能力；正式 CSP 維持 `connect-src 'self'`。
- 匯出衍生 FIF／Manifest 經 Main 原生 save dialog，拒絕覆寫來源或已發布 Run；載入結果只接受已驗證 `run_id`／artifact role，不接受任意路徑。
- 封裝模式 `electron-builder.yml` `extraResources` 包含完整 `backend/eeg_analysis/`（排除 `__pycache__`／`.pyc`）與 `build/bundled-python` → `resources/python`（bundled standalone Python，含 `backend/requirements-bundled.txt` 的最小執行期套件：FastAPI、uvicorn、MNE、NumPy、SciPy、h5py、onnxruntime、pyarrow 等）；不打包 `.venv`。`resolvePython` 依序解析設定 `pythonPath` → `MIA_PYTHON` → bundled（`MIA_BUNDLED_PYTHON` 或 `<projectRoot>/python/bin/python3`／Windows `python.exe`）→ 專案／工作區 `.venv` → PATH；缺少 bundled 與本機 Python 或缺少 MNE／NumPy／SciPy 時以明確錯誤與安裝指引停用分析，不啟動 worker／埠，既有離線 EEG Viewer／PSD 不受影響。

## 8. 錯誤碼

| 錯誤碼 | 說明 |
| --- | --- |
| `VALIDATION_ERROR` | IPC／表單參數驗證失敗 |
| `UNSUPPORTED_RECIPE_VERSION`／`UNSUPPORTED_OPERATOR_CATALOG_VERSION` | Recipe schema／catalog 版本不在支援清單 |
| `UNSUPPORTED_OPERATOR`／`UNSUPPORTED_OPERATOR_VERSION` | 不在 Foundation catalog 的 operator／版本 |
| `UNKNOWN_FIELD`／`DUPLICATE_KEY`／`NON_FINITE_NUMBER` | 嚴格 JSON／schema 違規 |
| `INVALID_FILTER_PARAMS` | Filter 參數無效（非有限、≤0、≥Nyquist、hp≥lp、重複 notch、無有效參數） |
| `INVALID_EXCLUDED_CHANNEL` | 排除通道不存在或非 EEG 類型 |
| `NO_EEG_CHANNELS` | 沒有可用 EEG 通道執行平均重參考 |
| `INPUT_SHA256_MISMATCH`／`INPUT_CHANGED_DURING_RUN` | 來源 hash 與 Recipe 不符／執行期間被變更 |
| `INPUT_NOT_FOUND`／`INPUT_READ_FAILED`／`UNSUPPORTED_FORMAT` | 來源讀取失敗 |
| `GATE_DENIED`／`PROVENANCE_MISMATCH`／`CHECKSUM_MISMATCH` | 治理 gate／provenance／lockfile／hash 驗證失敗 |
| `PYTHON_NOT_FOUND`／`RUNTIME_PACKAGES_MISSING`／`UNSUPPORTED_ENVIRONMENT`／`RUNTIME_UNAVAILABLE` | Python 或必要套件缺少／版本不符 |
| `TIMEOUT` | Job／Preview 逾時 |
| `INPUT_CHANGED_DURING_RUN` | 執行期間來源變更 |
| `FIF_WRITE_FAILED`／`FIF_ROUNDTRIP_FAILED`／`STIM_CHANNEL_MISMATCH`／`EVENTS_MISMATCH`／`ANNOTATIONS_MISMATCH` | 衍生 FIF 寫出或存讀往返／events／annotations 驗證失敗 |
| `MANIFEST_INVALID`／`RECIPE_HASH_MISMATCH`／`VERIFICATION_FAILED`／`ARTIFACT_INVALID` | Main 發布前驗證失敗，不發布 |
| `JOB_NOT_FOUND`／`JOB_NOT_CANCELLABLE`／`JOB_ALREADY_TERMINAL`／`JOB_NOT_RETRYABLE` | Job 狀態操作無效 |
| `RUN_NOT_FOUND`／`RUN_NOT_LOADABLE`／`RUN_ALREADY_EXISTS`／`EXPORT_FAILED` | Run 查詢／載入／匯出／覆寫防護 |
| `WORKER_FAILED`／`WORKER_PROTOCOL_ERROR`／`ABORTED_BY_PARENT` | worker 失敗／協定錯誤／stdin EOF 中止 |

## 9. 分析工作台 UI

- 入口：EEG 工作台「檔案檢視」頁籤內的「波形檢視／分析工作台」內層分頁切換（預設為波形 Viewer）；根層頁籤僅有檔案檢視與即時串流，不新增第三個分析頁籤，既有操作與測試不變。
- 顯示作用中檔案名稱、格式、取樣率、SHA-256、通道數與長度；作用中來源切換時清除不屬於新來源的 Preview／選取／比較狀態。
- Recipe 編輯：新增 High-pass／Low-pass／Band-pass／Notch／Average Reference，支援上移／下移／移除、即時欄位驗證與錯誤顯示；人工排除清單只列出 EEG 類型通道，明確標示「僅排除、不內插、非 EEG 不列入」；顯示 Python 回傳的 `recipe_sha256`。
- Preview 區明確標示「Preview（非正式結果）」與 `boundary_limited` 兩側警示；正式 Run 按鈕建立 Job 並顯示 queued／running／cancelling／publishing（「發布中…」且停用取消）／completed／failed／cancelled、進度、耗時、錯誤與重試（新 `job_id`）。
- 本機 Run 歷史顯示驗證通過的 completed Run 與 Manifest 摘要（recipe／input hash、環境版本、participating／excluded／ignored channels、annotations 摘要、artifacts hash）；損毀或未驗證 Run 顯示不可載入原因且不提供載入。
- 結果載入將已驗證衍生 FIF 加入既有 EEG 檔案清單／Viewer 並保留原始檔可切換；前後波形比較使用相同時間窗與振幅刻度並列標示「原始」／「衍生」；可經 Main 儲存對話框匯出衍生 FIF 與 Manifest JSON。
- 明確顯示「研究分析用途，非臨床診斷」聲明；runtime 不可用時顯示原因與安裝／設定指引並停用分析控制。

## 9.1 進階研究工具與報告匯出（2026-12-23）

- **Montage 互動編輯器**：載入標準 montage 座標（`available_channels`、`positions_2d`、缺座標不猜測），以 SVG 電極畫布拖曳位置、點選 reference channels 或 bipolar pairs；送出 `montage` 驗證參數（`mode=average|channels|bipolar`、`referenceChannels`、`pairs`）由 Python 回傳 `reference_plan` 與 hash（重複 pair／同通道 pair／未知通道／全部通道為 reference 等回 `INVALID_TOOL_PARAMS`／`UNKNOWN_CHANNEL`）。UI 可將計畫加入 Recipe reference step 並經主程序另存對話框匯出 Montage JSON（不含原始訊號、`research_only: true`）。
- **ERPs／TFR／Topography**：`erp` 依來源 annotation 事件以半開區間切 epochs，回傳各 label 平均波形、峰值振幅／潛時、trial 數、skipped edges 與 hash；`tfr` 以 STFT 回傳功率矩陣、峰值頻率／時間／dB 與 hash；`topomap` 依標準 montage 計算頻帶地形圖（缺座標回報 missing_channels，不猜測）。UI 在 `EegAdvancedPanel` 顯示波形／時頻／地形 SVG、峰值表與研究聲明。
- **ICA 元件管理／Source Localization／Causal EEG**：`ica` 提供元件 variance／kurtosis／EOG 相關與規則式標記，人工勾選後以 `ica_apply` 預覽清理前後波形、RMS、excluded components 與 clean hash，不自動刪除或改寫來源；`source_localization` 使用標準 montage 簡化 Gaussian leadfield 的 minimum-norm 研究預覽（非個人化頭模型、非臨床定位）；`causal` 使用 stateful causal IIR（SOS）、chunk parity 與 gap reset 摘要，明示與 offline zero-phase FIR 分離且不自動替換正式 Run。
- **SNIRF／fNIRS**：`snirf` 由虛擬兩波長（760／850 nm）建立研究容器，回傳 format／version、samples、sfreq、channel 數、base64 與 SHA-256，可經主程序另存 `.snirf` 並由 MNE `read_raw_snirf` 讀取；`.snirf` 也可在 EEG 開啟對話框/分析來源讀取，`fnirs` 回傳通道摘要與有限值 Hb 摘要。非臨床 fNIRS 擷取或臨床結論。
- **研究報告與圖形匯出**：`src/renderer/src/lib/eeg-report.ts` 將 Preview 波形與已收集工具摘要產生 JSON 研究報告（`schema_version`／`report_version: eeg-workbench-report-1`／`research_only`／研究免責／來源與 Recipe hash／工具結果；binary base64 以省略標記取代、NaN／Inf 轉 null），並提供 SVG／PNG 波形匯出；所有匯出經主程序 saveReport 原生對話框，不覆寫來源檔。
- **串流整合**：EEG 即時串流面板嵌入 `EegInferencePanel`，見 [`eeg-streaming-foundation.md`](eeg-streaming-foundation.md)。

## 10. 已知限制與後續狀態

**已知限制**
- 研究用途、非臨床診斷；所有分析、ICA 清理、ERP／TFR／地形圖、source localization、causal 與 SNIRF／fNIRS 皆為研究預覽，不得作臨床診斷、病灶定位或外部準確度宣稱。
- Source localization 使用標準 montage 簡化 Gaussian leadfield 與 minimum-norm，非個人化頭模型或臨床定位；ICA 元件標記僅規則式建議，需人工確認，不自動刪除元件或寫回原始檔。
- Causal IIR 與離線 zero-phase FIR 契約不同，不宣稱 parity；正式 Run 仍使用既有 offline FIR Recipe。`boundary_limited` 於 Preview 邊界資料不足時明示，不冒充完整正式 Run。
- 封裝版以 `resources/python` bundled runtime 為主（MNE、NumPy、SciPy、h5py、onnxruntime、pyarrow 等），fallback 使用者 `.venv`／PATH；打包增加體積，未包含 `pylsl`。缺 runtime 或套件時顯示明確錯誤並停用分析，不啟動 worker 或埠；既有離線 Viewer／PSD 仍可用。
- FIF 以 `fmt="double"` 儲存；不同 MNE／環境版本不承諾位元一致，Manifest 保留環境資訊。衍生 FIF 與 Manifest／報告不建立正式 dataset manifest 或 approval，本機未治理來源維持 `source_unverified`／`local_only`。
- 外部驗證（CHB-MIT／TUH 等）維持 blocked：未取得授權資料、條款與標註定義，不以 S001R04 作準確度驗證，不宣稱外部準確度。
- 打包與部署仍需執行 `scripts/prepare-bundled-python.sh`、`npm run dist:mac:arm64`、x570 deploy 並驗證；dist script 已自動先執行 `python:bundle`。

**後續 roadmap**
- 外部授權資料驗證（待書面授權與標註定義）與 A1 正式 final holdout（S011–S030）凍結門檻／執行。
- 固定 digest Docker worker image 建置與實際隔離 gate 測試（目前 skipped）。
- 更多 EEG 進算子（Connectivity、ASR 進正式 Recipe、個人化頭模型等）依獨立 change 規劃。
- 遠端 x570 串流與 WSS/TLS／destination allowlist 仍屬後續 change。
