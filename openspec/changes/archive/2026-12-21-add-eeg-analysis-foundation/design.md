# Design

## Context

動機與變更範圍見 `proposal.md`；可驗證行為契約見四個 delta specs。以下記錄影響實作的現況盤點、決策、技術契約、驗收容差與已知限制。

### 已驗證的現有基礎（只讀盤點）

- **EEG Viewer 與 sidecar**：`backend/eeg_service.py` 以 Python JSON Lines over stdio 提供 `ping`／`load`／`signal`／`psd`／`unload`／`shutdown`，以 MNE 讀取 EDF／BDF／BrainVision／EEGLAB／FIF 並以 `mne.time_frequency.psd_array_welch` 計算 PSD；stdout 保留給協定、stderr 記錄日誌，首次開啟檔案才啟動。Renderer 以 `src/renderer/src/lib/eeg-draw.ts`、`EegViewer.tsx`、`eeg-store.ts` 繪製自製 Canvas 波形／事件／PSD，**不使用 MNE／Matplotlib GUI 繪圖**。
- **Python 解析優先序**：`src/main/eeg/interpreter.ts` 與 `src/main/index.ts` 已提供設定 `pythonPath` → `MIA_PYTHON` → 專案 `.venv`／封裝 workspace `.venv` → PATH 的解析慣例；`src/main/eeg/service.ts` 已有延遲啟動、監督、錯誤正規化與關閉清理可參考。
- **治理與 audit**：`backend/governance/audit.py` 的 `AuditLogger.record(event, payload)` 以 UTC append-only JSONL 寫入 `<dataRoot>/audit/audit-YYYY-MM.jsonl`；`GovernanceService` 提供 gate、manifest／approval 載入、`read_for_use`、SHA-256 與 lockfile；`backend/governance/manifest.py` 以檔案原始 bytes 計算 manifest hash。分析輸入為已治理資料集時必須重用這些入口，不另寫授權判斷。
- **已歸檔的串流基礎**：`openspec/changes/archive/2026-12-21-add-eeg-streaming-foundation/` 已存在且 tasks 24/24 全部標記完成（含 6.1 `[使用者驗收]` 在歸檔檔案中標記完成）。程式存在：`backend/streaming/`、`src/main/streaming/`、`src/shared/streaming.ts`；其 process 清理（`terminateChild`、等待退出與 SIGKILL）、stdin EOF／Token 隔離、IPC allowlist 與受信任 sender 模式可沿用概念。**注意：本次只讀盤點僅確認檔案狀態；6.1 是否由使用者本人實際操作勾選，無法由檔案本身證明，須由使用者自行確認。**
- **AI Platform Artifact 參考**：`backend/ai_platform/artifacts.py`、`control_plane.py` 已有 ArtifactRecord／hash-chained audit 概念與 SQLite 控制平面，但屬 AI Platform 領域；本 change 只參考其不可變、hash 與 audit 設計，**不直接耦合或修改其 schema／table**。
- **既有 UI／IPC**：`src/shared/channels.ts`、`src/preload/bridge.ts`、`src/main/ipc-handlers.ts`、`src/main/ipc.ts` 已提供凍結 invoke／event 允許清單、受信任 sender 與 `Result` 錯誤；`electron-builder.yml` 已以 `extraResources` 帶入 `backend/streaming/` 與 fixture，仍不打包 Python／`.venv`。
- **本機環境**：`.venv` 為 Python 3.11.18，MNE **1.13.2**、NumPy **2.4.6**、SciPy **1.17.1**、Matplotlib **3.11.2**（MNE 1.13.2 的必要相依 `matplotlib>=3.9`）、Pandas 3.1.2；**未安裝** `scikit-learn`、`h5py`、`mne-connectivity`、`pyvista`。`backend/requirements.txt` 目前只列 `mne>=1.6`、`numpy>=1.24`；Matplotlib 並非 direct requirement，本 change 不直接 import Matplotlib。
- **既有 EEG 資料**：`var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf`（64 channels、160 Hz、125 秒）與 `t0-synthetic-demo@1.0.0` 的 `synthetic_t0.edf`（1 channel、16 Hz、1 秒）可作本機驗收；`var/mia-data` 另有 DICOM／PACS demo 資料，不屬本 change 寫入範圍。

## Pre-Apply Baseline（規劃前基準）

- **HEAD**：`68670d6a06a35fec2997769bff25a02917ec1680`（branch `main`，未變更）。
- **工作樹狀態**：`git status --porcelain` 共 **324** 筆；先前變更（含五個已歸檔 change 與 `backend/streaming/`、`src/main/streaming/`、`src/shared/streaming.ts`）目前仍為未提交／未追蹤狀態，**串流程式尚未進入任何 git commit**（`git log --all -- backend/streaming src/main/streaming` 無結果）。本規劃不執行 commit／stash／reset，也不修改任何既有程式碼；此狀態需由使用者另行決定何時提交。
- **已歸檔 change 任務狀態**：`add-eeg-dicom-waveform-pipeline` 30/30、`add-eeg-streaming-foundation` 24/24、`add-evaluation-center` 16/16、`add-execution-manifest` 19/19、`add-mia-demo-pacs-workflow` 26/26（皆在 `openspec/changes/archive/`）。
- **串流 focused 測試**：
  - `.venv/bin/python -m pytest backend/tests/test_eeg_stream_replay.py backend/tests/test_eeg_stream_session.py backend/tests/test_eeg_stream_api.py backend/tests/test_remote_transfer.py -q` → **56 passed**（1 個 Starlette TestClient deprecation warning）。
  - `npx vitest run tests/unit/eeg-stream-service.test.ts tests/unit/eeg-stream-client.test.ts tests/unit/preload-bridge.test.ts tests/unit/security.test.ts tests/renderer/eeg-stream.test.tsx tests/integration/eeg-stream.test.ts` → **6 files／65 tests passed**。
- **全量回歸基準**：
  - `.venv/bin/python -m pytest backend/tests -q` → **274 passed, 2 skipped, 1 warning**（skips 為需要 Docker 映像的 evaluation sandbox／worker isolation 測試；已在 x570 以實際映像另行驗證）。
  - `npx vitest run` → **75 files passed / 2 skipped（77）**、**562 passed / 3 skipped（565）**。
  - `npm run typecheck` → PASS；先前最新 `npm run build`、`npm run test:e2e` 亦已通過（E2E 含本機串流、EEG、遠端後端與關閉清理）。
- **注意**：本 change 的 tasks 均未實作；上述基準只用於未來區分新舊失敗，不能作為本 change 已驗收的證據。

## Goals / Non-Goals

**Goals:**

- 建立可重現的 `EegAnalysisRecipe` 契約、單一 Python canonicalization 與 `recipe_sha256`。
- 建立本機 Analysis Job 生命週期、隔離 Python worker、進度、取消、逾時、Main 唯一發布權與 crash-safe staging／atomic publish。
- 以 MNE offline 模式實作第一條垂直切片：Filter（HP／LP／Band-pass／Notch）＋ Average Reference，並支援人工排除 EEG 通道（不內插）。
- 區分 Preview（有界、含 buffer、不發布）與正式 Run（全量、可重現、產出不可變衍生 FIF 與 Run Manifest）。
- 整合既有治理 provenance／audit／分類繼承與不洩漏 PHI 原則。
- 提供最小但可操作的 Analysis Workbench UI：配方編輯、排除通道、Preview、Run、進度／取消、結果載入、前後波形比較、Manifest 與匯出。
- 不影響既有離線 EEG Viewer、PSD、streaming、Library／Downloads／OpenSpec／AI Platform 功能，不新增 runtime 依賴。

**Non-Goals:**

- 第一階段不做 Bad Channel Detection 或 Interpolation、Montage／電極座標、Bipolar Reference。
- 不做 Resample、Epochs、ERP、PSD／TFR、ICA／SSP／EOG regression、Connectivity、Decoding／CSP、AI 訓練、Source Localization、3D／PyVista。
- 不做 PNG／SVG 或 `mne.Report` 匯出（列後續 spectral／reporting change）。
- 不嵌入 MNE Qt／Matplotlib GUI，不做即時串流因果處理。
- 不新增第三方相依（不使用 scikit-learn／FastICA、h5py／SNIRF 等）；不修改原始 EDF／PACS Waveform／既有 Manifest／Approval／Lockfile 或 AI Platform schema。
- 不自動下載 `mne.datasets` 或任何外部資料。

## Decisions

### 1. 架構與程序邊界

```text
Renderer（React）
  ├─ 既有 EegViewer／eeg-draw（Canvas；維持不變）
  └─ EegAnalysisWorkbench（Recipe 編輯、Preview、Job、結果比較）
        │ 固定 window.mia.eegAnalysis allowlist IPC
Electron Main（src/main/analysis/）
  ├─ Recipe request schema 基本檢核（語意／canonical hash 由 Python 唯一計算）
  ├─ AnalysisJobManager：FIFO queue、進度、逾時、取消、staging 監督、publishing 序列化
  ├─ Main-only publish：驗證 worker 已退出／manifest／hash／未被取消 → 同檔案系統 atomic rename
  └─ RunStore 查詢、匯出（native save dialog）、audit 寫入與啟動補記
        │ JSON Lines over stdin/stdout（stderr logs），無網路
Python Worker（backend/eeg_analysis/）
  ├─ Recipe canonicalization／validation／operator catalog
  ├─ MNE offline engine：load raw copy → Filter → Average Reference
  ├─ Preview executor（buffer → process → crop，不寫正式輸出）
  └─ Run executor（全量處理、寫入 Main 指定 staging、manifest 最後寫入）
```

- **獨立分析套件，不改 `eeg_service.py`**：分析 worker 是新的 `backend/eeg_analysis/`（CLI 入口 `python -u -m backend.eeg_analysis.worker`），不修改 viewer sidecar 的命令與生命週期，避免長時濾波阻塞波形／PSD 或造成回歸；沿用 `resolvePython` 概念與既有 Python 解析優先序，但兩者為獨立子程序。
- **Worker 採 job 隔離子程序（第一版）**：預設每個正式 Job 啟動一個子程序，取消／逾時可直接終止、崩潰不影響主程序與 viewer；在 Main 以獨立 `AnalysisWorkerExecutor` 介面包裝，design 記錄啟動成本與取消可靠性量測，未來可視量測改 persistent worker 而不改外部契約。
- **Preview 為獨立短生命週期 worker 操作**：kind=`preview`，有自己的 operationId，不進入正式 Job 歷史、不寫 published run；可由 Main 以同一終止機制取消。Preview 與正式 Run 的結果在 UI／狀態嚴格區分。

### 2. Recipe schema、canonicalization 與 `recipe_sha256`（Python 唯一來源）

`schema_version: 1`、`operator_catalog_version: "eeg-analysis-foundation-1"`。Recipe 欄位固定為：

```json
{
  "schema_version": 1,
  "operator_catalog_version": "eeg-analysis-foundation-1",
  "input": {
    "sha256": "<64 hex>",
    "format": "EDF",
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
      "params": { "high_pass_hz": 1.0, "low_pass_hz": 40.0, "notch_hz": [60.0] }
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

- **單一實作**：canonicalization、預設值展開、operator schema 驗證與 `recipe_sha256` 只在 Python `backend/eeg_analysis/recipe.py` 實作；Main／Renderer 不自行計算 hash。Main 將使用者送出的 Recipe 結構傳給 worker，Python 回傳 canonical JSON 字串與 `recipe_sha256`；正式 Run 的 Manifest 嵌入 canonical recipe（或 canonical bytes 的穩定存放）與 hash。Renderer 只顯示 Python 回傳的 hash。
- **canonicalization 規則**：
  - 第 1 步：嚴格 JSON 解析，**拒絕重複 key**、未知欄位、非字串 key、非有限數（NaN／±Infinity）。
  - 第 2 步：operator schema 驗證並展開預設值；型別正規化（例如數值欄位不接受字串）；`excluded_channels` 去除重複、依 Unicode code point 排序；`steps` 為有序陣列，**不排序**，但每個 step 的 `id` 須唯一、允許的 op 只限 catalog。
  - 第 3 步：字串做 Unicode **NFC** 正規化、保留 UTF-8；所有物件 key 依 Unicode code point 排序；輸出無多餘空白（separators `,`／`:`）。
  - 第 4 步：數值正規化：整數保持整數；有限浮點以 Python `json` 的最短往返十進位表示，`-0.0` 正規化為 `0.0`，不使用科學記號差異？實作以 Python `json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)` 為唯一 canonicalizer；schema 驗證器先將等價輸入正規化成相同 Python 值（例如 `1` 與 `1.0` 依 schema 型別統一），因此相同語意 Recipe 得到相同 bytes。
  - 第 5 步：`recipe_sha256 = sha256(UTF-8 canonical JSON)` 小寫 64 hex；canonical 格式與範例固定於文件與測試向量。
- **版本與相容性**：`schema_version`／`operator_catalog_version`／每步 `op_version` 都納入 hash；未知版本或 op 拒絕（`UNSUPPORTED_RECIPE_VERSION`／`UNSUPPORTED_OPERATOR`／`UNSUPPORTED_OPERATOR_VERSION`）。未來新增 operator 或改變語意必須遞增版本，不得默默改寫既有 recipe 解讀。步驟順序為契約，validation 保留未來 step 相容性規則掛鉤（例如 bipolar 後禁止原始電極內插）。

### 3. 處理語意（MNE offline；第一階段）

- 來源以 MNE 讀取後轉為 MIA 分析慣例單位 µV（沿用現有 viewer 顯示慣例；與 MNE 內部 SI 單位轉換誤差納入數值容差測試）；讀入後立即建立來源 SHA-256 核對，所有處理都在 `raw.copy()` 上，不寫回來源。
- **通道範圍與人工排除**：
  - Recipe `excluded_channels` 來自 UI 中人工勾選，只允許實際存在且 MNE channel type 為 `eeg` 的通道；未知／非 EEG 名稱驗證拒絕（`INVALID_EXCLUDED_CHANNEL`）。
  - **Filter**：只對未排除的 EEG 通道運算並套用；excluded EEG 通道與非 EEG 通道（如 stim／misc／eog 等）保持原值不變。保留所有原始通道、順序、名稱、型別與單位。
  - **Average Reference**：participating = 未排除的 EEG 通道；以 participating 通道在每個 sample 的算術平均作為 reference，從 participating 通道扣除；excluded 與非 EEG 通道不參與亦不修改。若 participating 為空 → `NO_EEG_CHANNELS` 驗證失敗。記錄 reference 方法、participating 清單、excluded 清單、非 EEG 忽略清單於 Manifest；**不做自動壞通道偵測、也不做內插或 bipolar**。
  - 步驟依 Recipe 順序執行；1a 不預先承諾其他 operator 或 bipolar 規則（僅在 validator 留下未來順序限制介面）。
- **Filter 參數**：
  - `filter` operator 支援 high-pass（`high_pass_hz`）、low-pass（`low_pass_hz`）、band-pass（兩者）、notch（`notch_hz` 陣列）；至少一個有效頻率參數；逾界／非有限／`high_pass_hz >= low_pass_hz`／notch ≤0 或 ≥Nyquist 等拒絕（結構化 validation error）。
  - 使用 MNE offline zero-phase `raw.filter`／`raw.notch_filter`（實際參數與 MNE 預設由 operator version 固定；resolved filter length／transition bandwidth 等寫入 Manifest）；**不可聲稱即時／因果濾波**。
  - 不做 resample；filter 與 average reference 均為線性運算但仍依 Recipe 順序執行並記錄。
- **Annotations／events 保留**：Filter／Average Reference 不得修改 annotations 或 stim／non-EEG 通道。Manifest 記錄 annotation count 與正規化摘要 hash（不記 free-text 內容於 log／audit）；FIF reload 後驗證 annotations count、description 完全一致、onset／duration 誤差 ≤ `1e-6 s`；stim／事件通道的整數 event code 與 event sample index 必須**完全一致（零容差）**，不得以 µV 容差比較；其他未處理非 EEG 通道樣本維持原值。
- **Preview buffer**：
  - Preview 請求目標範圍 `[t0, t1]`；worker 依 filter operator 解析後的 filter length／transition／transient 計算所需前後 padding samples（含安全餘量；不得使用固定秒數常數），讀取來源的 `[t0 - pad_before, t1 + pad_after]`（限制於錄製範圍），在副本上執行 Recipe 步驟後裁切至 `[t0, t1]`。
  - 若來源在邊界（開頭／結尾）無法提供足夠 padding，使用可得資料並在 result 標記 `boundary_limited`（含 affected side `start`／`end`）及實際 padding samples；UI 顯示 Preview 邊界限制提示。Preview metadata 包含 `target_range`、`read_range`、`padding_before_samples`、`padding_after_samples`、`boundary_limited`、`recipe_sha256`、`input_sha256`。
  - 正式 Run 永遠處理完整錄製；驗收以完整 Run 結果裁切到相同 target range 與 Preview 比對（buffer 足夠時 max abs diff ≤ `1e-4 µV`）。
  - Preview **不得**寫入正式 runs store、manifest、歷史或 audit 完成事件；不得與正式 Run 共用 completed 狀態。

### 4. 數值容差與可重現性驗收

| 驗項 | 容差 |
| --- | --- |
| FIF 匯出後重新載入 vs 匯出前計算結果（全部通道與 samples，µV） | `max |diff| ≤ 1e-3 µV`（`rtol=0`），NaN/Inf 位置一致；通道名稱／順序／型別／單位與 sfreq 完全一致 |
| 相同 input／recipe／環境重跑正式 Run（µV） | `max |diff| ≤ 1e-4 µV`（`rtol=0`）；不要求 FIF 檔案 bytes 相同；Manifest 各自記錄檔案 SHA-256 |
| Preview（buffer 足夠）vs 正式 Run 裁切至同區間（µV） | `max |diff| ≤ 1e-4 µV`（`rtol=0`） |
| Annotations | count 與 description 完全一致；onset／duration 絕對誤差 ≤ `1e-6 s` |
| Events／stim 通道 | event sample index 與整數 stim/event code **完全一致（零容差）**、event time 誤差 ≤ `1e-6 s`；不得對 stim 套用 µV 容差 |

- 每個正式 Run 的 Manifest 記錄實際環境（Python／MNE／NumPy／SciPy／Matplotlib（metadata）／平台／app 版本／operator catalog 版本）；不同環境版本不承諾 bitwise 相同，但 Manifest 必須足以辨識差異。
- 衍生 FIF MUST 以 MNE `raw.save(..., fmt="double")` 雙精度格式寫出，不得使用預設單精度；FIF 由 MNE 寫出到 staging，worker 內先重新讀取驗證上述容差與 metadata 後才完成 staging；Main 再核對檔案 SHA-256 與 Manifest 一致性。
- 數值測試必須包含大直流偏移（約 `100 mV`，即 `100000 µV`）疊加低振幅訊號的案例，確認 double FIF 存讀後誤差仍 ≤ 容差；若用單精度，該偏移下的捨入誤差（可達約 `0.004 µV`）會超過容差。
- **輸入檔中途變更偵測**：worker 開始處理前計算來源 SHA-256，處理完成／準備 staging manifest 前由來源路徑再次計算 SHA-256；任一不一致 MUST 以 `INPUT_CHANGED_DURING_RUN` 失敗，清理 staging、不發布、不寫入 completed audit。內容大小相同但位元組改變亦必須偵測。
- 任何 NaN／Inf 非預期出現、通道／annotations 遺失、驗證失敗 → job failed，staging 不發布。

### 5. Job、取消、逾時與 Main 唯一發布權

- **狀態機**：`queued → running | cancelled | failed`（queued 可直接取消）、`running → publishing | cancelling | failed`、`cancelling → cancelled | failed`（worker 無法正常終止時 failed 並記錄原因，仍不得發布）、`publishing → completed | failed`；terminal 後不可再變更。`publishing` 為 Main 進入 atomic publish 的不可取消臨界區；進入後不再接受取消。失敗／取消可另建新 Job 重試（新 `job_id`、`retry_of` 指向舊 Job，絕不重用 partial staging）。
- **佇列**：Main 以 FIFO 佇列管理正式 Job；同時至多一個 active worker；Job 與 Preview 的 operation 狀態分開，Preview 不列正式佇列或歷史。
- **Worker 協定與父程序消失**：Main 啟動 `python -u -m backend.eeg_analysis.worker`（或等效），以 JSON Lines 傳入 request（`kind: preview|run`、`job_id`、`operation_id`、`staging_dir`、`input` 路徑/ref、recipe 結構、逾時）；worker stdout 僅供協定，stderr 為結構化日誌；worker 只讀取來源、只寫 Main 建立的 per-run staging，不回傳 secrets／PHI／原始樣本矩陣到 log 或主程序以外。無網路監聽或外部請求。Worker MUST 以獨立執行緒／監控者持續監看 stdin EOF（不依賴主運算迴圈輪詢）；父程序消失／stdin 關閉時 MUST 在 1 秒內中止目前運算、不得發布、嘗試清理自身暫存並自行退出。Main 對 Preview 套用相同生命週期監督。
- **跨平台終止契約**：Main 的 `AnalysisWorkerExecutor` MUST 提供平台無關 `terminate(graceMs)` 契約：先關閉 worker stdin 要求 graceful exit，於 grace timeout 內等待退出；逾時後強制終止整個 worker 程序樹。POSIX（macOS／Linux）SHALL 以獨立程序群組啟動，先送程序群組 SIGTERM，grace 後送 SIGKILL；Windows SHALL 先關閉 stdin 等待，逾時後以 `taskkill /PID <pid> /T /F`（或等效 Job Object 樹終止，不依賴 POSIX signal 語意）強制終止。兩平台皆 MUST 等待子程序退出、確認無殘留子程序、執行 idempotent 清理；具體實作以可注入程序介面測試，不假設 Windows 支援 SIGTERM/SIGKILL。
- **Main-only publish（決策序列化）**：
  1. Worker 在 `<dataRoot>/eeg-analysis/staging/<run_id>/` 寫入衍生 FIF 與 `manifest.json`（manifest 最後寫入）；staging 內含所有者中繼資料（worker pid／程序識別與 locker）。
  2. Worker 完成自我驗證後通知 Main 並正常退出（exit 0）。
  3. Main 確認 child 已退出、Manifest schema／輸入 hash／Recipe hash／每個 artifact 的 size 與 SHA-256 與數值驗證皆通過，期間取消仍可被接受。
  4. Main 的 cancel 與 publish 決策 MUST 透過同一個明確序列化狀態機／lock（例如 per-job decision queue 或 mutex 保護的狀態轉移）處理，**不得僅依賴 JavaScript 單執行緒／事件迴圈直覺假設**；Main 在進入 `publishing` 前重新檢查取消旗標，並在同一同步臨界區設定 `publishing` 後直接執行 atomic rename，**其間不得插入 `await`、計時器、Promise 排程或其他非同步步驟**。測試 MUST 注入取消請求與發布決策交錯（含 microtask／timer／async 邊界）以驗證序列化有效。
  5. 將整個 staging directory 以**同一檔案系統的 atomic rename** 移到 `<dataRoot>/eeg-analysis/runs/<run_id>/`；不逐漸搬移檔案、不覆寫既有 run id；rename 成功即為發布／完成邊界。
  6. Main 更新 Job 為 `completed`、寫 audit 並發出狀態事件；外部讀者只會看到不存在或完整 Run 目錄。
  7. 若步驟 4–5 的 rename 失敗，狀態轉 `failed`、不發布、清理 staging 並寫失敗 audit。
- **取消語意（Main 唯一決策）**：
  - 取消 queued：立即 `cancelled`，無 worker、無 staging、無 publish；audit 記 reason。
  - 取消 running（尚未進入 `publishing`）：Main 標記 `cancelling` → 依跨平台終止契約關閉 stdin／終止 worker（POSIX SIGTERM→SIGKILL；Windows stdin close→taskkill／Job Object）→ 等子程序退出 → 丟棄／清除該 run staging → `cancelled`。Worker 無 publish 權，即使它已寫完 staging 也不會被發布。
  - 取消要求發生在 worker 已退出、Main 驗證中但尚未進入 `publishing`：仍依序列化決策接受取消，不發布、清 staging、標記 `cancelled`。
  - 取消要求發生在已進入 `publishing` 臨界區（檢查旗標與 rename 同步完成）或 rename 之後：不中斷發布、不接受取消，最終狀態為 `completed`；已發布輸出 MUST NOT 被刪除或修改。
  - 取消／逾時／失敗前已存在之其他已完成 Run 目錄不可被誤刪。
- **逾時**：Main 以可設定的 job timeout（預設 300000 ms，可由 main service options／測試覆寫）監督 running Job；逾時後以跨平台終止契約終止 worker、清 staging、狀態 `failed`（reason `timeout`）、寫 audit；不得發布任何 Artifact。
- **Crash／復原與啟動清理範圍**：
  - App 啟動或 Main 初始化時掃描 `staging/`；每筆 staging 含所有者 pid／程序啟動識別／lock，只能清理或隔離可確認已無存活 worker（pid 不存在、程序識別不符或 lock 可取得且 owner 非本行程 active job）的目錄；仍在執行的 staging 不得刪除，保留並待其結束後再處理。殘留 staging 標記 incomplete 並清理／移入隔離，寫 audit；published `runs/` 不做自動刪除。
  - 已發布 `runs/<run_id>/` 且 manifest 驗證通過、但對應 `eeg_analysis_job_completed` audit 缺失（rename 成功後、寫 audit 前崩潰）時，Main 啟動 MUST 依 manifest 內容冪等補記 completed audit（例如 `recovered: true`，以 run_id／manifest_sha256 去重），不修改任何 run 檔案；已存在 audit 不重複追加。manifest 不完整／無效的目錄回報可讀錯誤且不可載入，不冒充完成。
  - 清理、補記與復原 MUST 可重複執行且不阻塞主程序。
- **App 關閉**：關閉 Electron 時先以跨平台終止契約中止 active preview／analysis worker（等待退出）、清未發布 staging、不發布未完成結果；已發布 run 不受影響；既有 viewer sidecar 清理流程不變。

### 6. 治理、Provenance、分類與 Audit

- **來源處理**：
  - `input.kind = "governance-dataset"`（Library／已治理資料集）：經 `GovernanceService` 既有 gate／manifest／approval／license／lockfile／`read_for_use` 等同儕入口驗證來源 SHA-256；失敗（GATE_DENIED／PROVENANCE_MISMATCH 等）回傳結構化錯誤且不執行分析、不寫 staging。Manifest 記錄 dataset id／version／relative path／manifest_sha256／approval_sha256／license id／approval flags（如有）。
  - `input.kind = "local-file"`（使用者直接開啟、無治理核准的檔案）：計算並核對 SHA-256；manifest 無 approval／license 時 **classification 預設最嚴格**：
    - `source_trust: "source_unverified"`
    - `privacy_classification: "source_unverified"`
    - `distribution: "local_only"`
    - `remote_transfer_allowed: false`、`redistribution_allowed: false`、`approved_for: null`（不捏造 approval／license）
    - UI 顯示「來源未確認／限本機使用」徽章與說明。
  - **衍生繼承**：Run Manifest 與衍生 FIF 的分類／approval／license／privacy 資訊繼承來源且不得放寬（取來源與處理政策較嚴格者）；不在本 change 建立新正式 dataset manifest／approval。已治理來源的衍生輸出仍保留其 license／approval 引用與既有 privacy 分級限制。
- **Manifest schema（`schema_version: 1`）必要欄位**：`run_id`、`job_id`、`kind`、`status`、`created_at`、`started_at`、`finished_at`、`recipe`（canonical）＋`recipe_sha256`、`operator_catalog_version`、`input`（source ref、sha256、format、classification）、`environment`（python、mne、numpy、scipy、matplotlib、platform、app_version）、`steps`（依序含 op／op_version／resolved params、耗時、warnings；average_reference 列 participating/excluded/ignored 通道清單）、`excluded_channels`、`annotations_summary`（count 與正規化摘要 hash）、`artifacts`（role、relative_path、format、size_bytes、sha256）、`metrics`（samples、channels、sfreq、duration、processing_seconds）、`error`（如有；code／message 不含 PHI 或 secrets）。
- **Audit**：使用既有 `AuditLogger.record()` 追加事件（不新增獨立 audit 格式），至少 `eeg_analysis_job_created`、`eeg_analysis_job_completed`、`eeg_analysis_job_failed`、`eeg_analysis_job_cancelled`、`eeg_analysis_job_timeout`（或合併 status/reason）與 `eeg_analysis_staging_cleaned`；payload 含 job_id/run_id、recipe_sha256、input_sha256、status、reason、duration_ms、manifest_sha256、artifact hashes（如有），**不含**原始樣本、annotation 文字、完整檔案內容、PHI 原值、secrets 或完整本機路徑。Preview 不寫 completed audit 事件（可選 debug log 僅結構化非 PHI）。正式 rename 後若 crash 造成 completed audit 缺失，啟動補記 MUST 只追加 recovered completed 事件並以 run_id／manifest_sha256 去重，不重寫或改動 Run。
- **日誌／錯誤**：worker stdout 只回協定 JSON；stderr／Main 日誌與 UI 錯誤不含 token、密碼、原始樣本矩陣、EDF/FIF 內容、annotation 自由文字或 PHI；錯誤提供穩定 code 與可讀訊息。

### 7. 分析工作台 UI（最小垂直切片）

- **入口**：EEG 模組新增「分析工作台」入口（按鈕／分頁切換，預設仍為既有波形 Viewer，既有操作與測試不變）；無作用中 EEG 檔或 runtime 不可用時顯示原因。
- **Recipe 編輯**：
  - 顯示目前來源檔名、SHA-256、channel 清單；可勾選人工排除 EEG 通道（僅列 MNE type=eg EEG；不做自動偵測／內插；排除後 UI 明確標示不參與濾波與平均重參考、輸出保留原值）。
  - 可新增／移除／排列有序步驟：Filter（HP／LP／Band-pass／Notch，輸入驗證錯誤即時顯示）與 Average Reference（顯示 participating／excluded 摘要）；未知／非法參數不送正式 run。
  - 不暴露任意 Python／shell／路徑／expression；所有請求經 Main validation 與 IPC allowlist；hash 字串顯示 Python 計算結果。
- **Preview／Run**：獨立按鈕；Preview 結果區域標示「Preview（非正式結果）」與 `boundary_limited` 提示，不列入歷史或 Manifest；正式 Run 進入 FIFO Job queue 並顯示 job id／狀態／進度（step 名稱、百分比或階段）、可取消。
- **Job UI**：狀態機對應文字 `queued/running/cancelling/publishing/completed/failed/cancelled`；取消僅在 queued／running 可用（cancelling 顯示取消中、publishing 顯示「發布中…」且不可取消）；逾時／失敗顯示可讀錯誤與 retry（建立新 Job）；完成後結果區顯示 recipe hash、input hash、環境摘要、排除／參與通道、artifacts 與 manifest 摘要。
- **結果與比較**：
  - 歷史清單從本機 Run store 讀取已驗證 Manifests；failed／cancelled 不出現在已完成結果或不可載入。
  - 「載入衍生 FIF」透過 Main 以 run_id／artifact role 載入至既有 `useEegStore`（保留原始檔於檔案清單，可切換）；若載入失敗顯示錯誤。
  - **前後波形比較**：以原始與衍生結果在相同時間窗／相同振幅刻度下並列或同步 overlay 顯示（使用既有 Canvas 繪圖慣例；清楚標示原始／衍生、排除通道處理），可回到單一 Viewer；比較需由已驗證 Run 的衍生 artifact 取得，不允許任意路徑。
  - **匯出**：可另存衍生 FIF 與 Run Manifest JSON（Main 原生 save dialog 或安全複製到使用者選擇位置；不任意覆寫來源），並可開啟結果資料夾；匯出動作不修改原始輸入。
- **不可用與非回歸**：缺少 Python／MNE／必要套件或封裝模式找不到可用 runtime → 顯示明確安裝／設定指引，分析控制停用，不啟動 worker 或埠；既有離線 EEG Viewer／PSD／streaming、電極顯示與既有測試不受影響。UI 明確標示「研究分析用途，非臨床診斷」。

### 8. IPC／安全／封裝

- 新增 `window.mia.eegAnalysis` 固定方法 allowlist（例如 `getRuntimeStatus`、`preview`、`startJob`、`cancelJob`、`getJobs`/`listRuns`、`getRun`、`loadResult`、`exportResult`，實際名稱以實作 pending 規劃為準）：全部加入 `src/shared/channels.ts` 凍結清單與 `src/preload/bridge.ts`；IPC handlers 驗證受信任 sender、參數 schema 與長度上限；回傳既有 `Result` 格式，不 throw 至 renderer；不暴露任意檔案路徑、URL、埠、Token、spawn 或通用 invoke；renderer 不直接呼叫 Python 或網路，正式 CSP 維持 `connect-src 'self'`。
- `electron-builder.yml` 的 `extraResources` 納入 `backend/eeg_analysis/`（完整 Python 模組，不打包 Python／`.venv`）；沿用既有 interpreter 解析優先序 fallback，若封裝模式找不到可用 Python 或 MNE／NumPy／SciPy → 分析狀態不可用與清楚的缺少執行環境／套件錯誤，不啟動 worker 或埠，offline viewer 仍可開啟。
- Runtime store 位於可控 MIA data root（如 `<dataRoot>/eeg-analysis/`）；Main 建立並限制路徑在 store 下，拒絕 `..`／symlink 逃逸／任意目標覆寫（沿用既有安全路徑原則）。

### 9. 測試策略與驗收

- **Python 單元／整合**：Recipe canonicalization/hash 向量（Unicode NFC、排列、浮點/整數、預設、重複 key、非有限數、未知 op）、filter 各模式與頻率驗證、平均重參考通道挑選（僅 EEG、排除通道、excluded 保持不變、stim 不參與）、preview buffer 計算／裁切比對、annotations/events 保留、FIF 存讀容差、manifest schema／治理分類繼承、worker 協定／staging／無網路。
- **Main 單元整合**：以注入假 worker／時鐘／程序介面覆蓋 queue FIFO、進度、取消（queued／running／publishing 進入前／publishing 中／已發布後）、publishing 與取消決策序列化及 check→rename 無 await 臨界區、逾時、跨平台終止契約（POSIX process group SIGTERM→SIGKILL／Windows stdin close→taskkill or Job Object）、worker stdin EOF 自行結束（≤1s）、staging 清理只刪非 active owner、atomic publish、crash 後殘留 staging 清理、rename 後 audit 缺失的啟動補記與去重、manifest/hash 驗證失敗不發布、已發布不被取消誤刪、Python 缺失／套件缺失／封裝路徑解析、IPC 驗證與 audit payload 無 PHI。
- **輸入完整性**：注入處理中變更來源檔案的測試（同 size 改內容與截斷／替換），驗證前後 SHA-256 不符回傳 `INPUT_CHANGED_DURING_RUN`、不發布且 audit failed；double FIF 大直流偏移（100 mV）存讀測試與 stim/event code 零容差一致測試。
- **Renderer**：Recipe 編輯、排除通道僅 EEG、filter 驗證、Preview 標示與邊界提示、正式 Run 與歷史分離、progress／cancel／error／timeout、結果載入與比較、manifest 檢視與匯出、不可用狀態、StrictMode 無重複 listeners、既有 EEG 測試不需修改。
- **整合／E2E**：實際 Python worker + MNE 在 `tests/fixtures/eeg/fixture.edf` 與 `S001R04.edf` 執行 filter+avg ref、人工排除通道、Preview 與正式 Run；核對 derived FIF 載入、annotations、manifest、audit；E2E 以 built app 完成 open EEG → 建 recipe → preview → run → progress → result load/compare；取消競態以可注入慢速 worker 整合測試；全量 typecheck／vitest／pytest／build／E2E 無新失敗。
- **實作檢查點**：可先完成 Group 1–4（不含 Analysis Workbench UI）作為內部工程檢查點，確認 Recipe／Job／Worker／取消／atomic publish／audit 基礎可靠；**該檢查點不視為本 change 完成、不可勾選任何 `[使用者驗收]`**。最終仍 MUST 完成 Group 5 的最小 Analysis Workbench UI、結果載入／比較／匯出與 E2E，才能交付人工驗收。
- **後續 roadmap（不納入本 change tasks）**：`add-eeg-channel-tools`（montage／人工確認壞通道／內插／bipolar）、`add-eeg-resample-export`（resample／PNG／SVG／JSON 匯出）、`add-eeg-epochs-erp`、`add-eeg-spectral-topography`、`add-eeg-ica-artifacts`、`add-eeg-advanced-analysis`、`add-eeg-source-localization`、`add-causal-eeg-preprocessing`、SNIRF/fNIRS 等各自獨立 change。

### 10. 已知風險與限制

- Preview 邊界可能無法取得充分 padding（特別是短檔或開頭／結尾）；以 `boundary_limited` 明示，不假冒與正式 Run 相同。
- FIF 以 `fmt="double"` 雙精度儲存，避免單精度在大直流偏移下的捨入誤差；驗收仍以訊號數值容差與檔案 hash 分開檢查而非要求檔案 bytes 相同；不同 MNE 版本不承諾位元一致，Manifest 必須保留環境資訊。
- 封裝版仍依賴使用者本機可用的 Python／MNE 環境（不打包 Python）；缺少時清楚停用分析。
- 第一階段僅支援離線原始連續 EEG 的 filter/average reference；不含 resample、epoch、ICA、montage、來源定位等功能，勿對外宣稱已完成。
