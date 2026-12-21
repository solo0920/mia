# Proposal

## Why

MIA 已具備可重現的資料治理、Library／Dataset 管理、AI Platform Snapshot／Artifact、離線 EEG 波形／PSD Viewer 與已歸檔的即時串流基礎；但目前 EEG 分析仍只是「開檔、看波形、算 Welch PSD」，沒有一套可重現的處理流程、分析 Job、衍生結果與 provenance，無法把 MNE-Python 的專業訊號處理能力安全地納入可追溯的研究流程。

若直接讓 UI 逐項呼叫 MNE API，會出現參數驗證分散、無法重現、原始資料可能被改寫、取消與部分輸出難以清理、衍生資料未繼承治理限制，以及後續 Epochs／ERP／TFR／ICA 各自重造契約的問題。本 change 先建立最小但完整的 EEG Analysis Framework，固定 Recipe、Job、Preview、Artifact 與 Provenance 契約，作為後續 MNE 分析功能的唯一基礎。

## What Changes

- **可重現 Analysis Recipe**：定義 `EegAnalysisRecipe` schema、operator catalog 版本、嚴格參數驗證與 canonicalization；`recipe_sha256` 只由 Python 實作一份，Electron／renderer 僅傳遞與顯示，不自行計算。Recipe 保存有序步驟、operator 版本、輸入 SHA-256、人工排除通道，並拒絕未知欄位、非法參數與非有限數。
- **Foundation 處理能力（MNE offline）**：只包含 Filter（High-pass／Low-pass／Band-pass／Notch）與 Average Reference；Average Reference 僅對未排除的 EEG 類型通道計算與套用，非 EEG 通道不參與也不變更；人工排除通道只排除、不內插，輸出保留原通道資料。所有操作在唯讀輸入的副本上執行，不覆寫原始 EDF／PACS Waveform／FIF。
- **Preview 與正式 Run 嚴格分離**：Preview 明確標示為非正式結果，不建立正式 Run 或 Artifact 紀錄；Preview 需讀取目標區間前後足夠的緩衝再濾波、裁切，緩衝依 filter 參數與 resolved filter transient 計算，無法取得足夠邊界資料時標示 `boundary_limited`。
- **本機 Analysis Job 與 Worker**：新增本機 Python analysis worker（延遲啟動、JSON Lines 協定、無網路監聽，父程序消失／stdin EOF 時 1 秒內自行結束），以每次工作隔離的子程序執行；Electron 主程序負責 job queue、進度、逾時、跨平台程序樹終止（POSIX process group／Windows taskkill 或 Job Object）、取消、清理與**唯一發布權**。取消與發布決策序列化；Worker 只能寫入含 owner/lock 的 per-run staging；Main 在確認 worker 已退出、manifest／hash／輸入前後 hash／數值驗證通過，進入不可取消的 `publishing` 臨界區後同步以同檔案系統 atomic rename 發布完整 Run 目錄，rename 成功為發布邊界；取消／逾時／失敗不得發布正式 Artifact、不誤刪已完成輸出。啟動清理只清非 active 所有者的 staging，並對 rename 後缺失的 completed audit 冪等補記。
- **Run Manifest、Artifact 與 Provenance**：Manifest 記錄 input hash（執行前後重算並拒絕中途變更）、recipe SHA-256、operator 版本／解析參數、人工排除通道、Average Reference 參與通道、MNE／Python／NumPy／SciPy／Matplotlib 等環境版本、輸出 SHA-256、數值重現性容差、annotations 保留摘要、耗時與錯誤；衍生 FIF 以 MNE double 精度格式（`fmt="double"`）寫出，重新載入後與計算結果比對訊號、通道、events、annotations，stim 整數事件碼零容差。Audit 沿用既有 append-only JSONL，不記錄原始樣本、PHI 原值或 secrets，並對 crash 後缺失的 completed audit 啟動補記。
- **治理與分類繼承**：來源為已治理資料集時先經既有 Governance gate／hash 驗證並記錄 manifest／approval／license／privacy 來源；來源為使用者直接開啟的本機檔時，衍生結果預設最嚴格分類 `source_unverified`、限本機使用、不得宣稱已核准或可遠端傳輸；衍生資料永遠不寬鬆於來源。
- **最小 Analysis Workbench UI**：在既有 EEG 模組提供分析工作台入口，支援 Filter 與 Average Reference 配方編輯、EEG 通道人工排除勾選、Preview、正式 Run、Job 狀態／進度／取消／失敗、結果清單、載入衍生 FIF、原始與衍生波形前後比較、Manifest 檢視與結果匯出；不影響既有離線波形／PSD／串流功能。
- **不新增 runtime 相依**：第一階段只使用既有 `.venv` 的 MNE、NumPy、SciPy 與 Python 標準庫；不新增 `scikit-learn`、`h5py`、`mne-connectivity`、`pyvista` 或其他第三方套件。Matplotlib 已是 MNE 的必要相依，本階段只記錄版本，不直接 import；若未來直接使用，須先在 requirements 明訂版本政策。封裝模式不打包 Python／`.venv`，缺少執行環境或套件時停用分析功能並清楚提示，不啟動 worker 或埠。

## Capabilities

### New Capabilities

- `eeg-analysis-contracts`: 定義 `EegAnalysisRecipe` schema／canonicalization／單一 Python `recipe_sha256`、Run Manifest、Artifact 契約、環境版本、治理分類繼承與數值重現性容許誤差。
- `eeg-analysis-jobs`: 定義本機 Analysis Job 狀態機與佇列、隔離 Worker 子程序、進度／取消／逾時語意、Main 控制的 staging／atomic publish、清理復原與缺少 Python／套件時的行為。
- `eeg-analysis-processing`: 定義 MNE Filter（HP／LP／BP／Notch）、Average Reference 的 EEG 通道與人工排除通道規則、Preview 緩衝與裁切、annotations／events 保留、FIF 存讀往返與數值驗收。
- `eeg-analysis-workbench`: 定義 EEG 模組分析工作台 UI、Recipe 編輯、人工排除通道、Preview 與正式 Run 分離、Job 進度／取消／錯誤、結果歷史、衍生波形載入／前後比較／匯出與不可用狀態。

### Modified Capabilities

（無；既有 `eeg-viewer`、`dataset-governance`、`remote-gpu-backend` 與已歸檔的 `eeg-stream-*` 行為要求不變；新流程沿用既有治理、audit 與 IPC 安全邊界。）

## Impact

- 新增 Python 套件 `backend/eeg_analysis/` 與測試（`backend/tests/test_eeg_analysis_*.py`），使用既有 MNE／NumPy／SciPy；不修改 `backend/eeg_service.py` 既有 viewer sidecar 行為。
- 新增 Electron 主程序分析服務／worker 監督（`src/main/analysis/`）、共享型別與 validation（`src/shared/`）、IPC allowlist／handlers、preload 固定 `window.mia.eegAnalysis` API；沿用既有 Python 解析優先序與受信任 sender／`Result` 契約。
- 新增 renderer analysis store 與 Analysis Workbench UI，整合進既有 `EegModule`；既有 `EegViewer`、`eeg-draw`、`eeg-store`、PSD、Libary／Downloads 與 streaming 流程不退化。
- 新增執行期資料目錄（位於 MIA data root 下，例如 `eeg-analysis/staging/`、`eeg-analysis/runs/`）與 audit 事件；不更動原始資料集 manifest／approval／lockfile 或既有 AI Platform control-plane schema。
- 更新 `electron-builder.yml` 的 `extraResources` 納入 `backend/eeg_analysis/`（仍不打包 Python／`.venv`）；更新 `docs/eeg-analysis-foundation.md`、README 與相關靜態／單元／renderer／整合／E2E 測試。
- 明確不在本 change 範圍：Bad Channel Detection／Interpolation、Montage／電極座標、Bipolar Reference、Resample、PNG／SVG 報告匯出、Epochs、ERP、PSD／TFR、ICA／SSP／EOG regression、Connectivity、Decoding／CSP、AI 訓練、Source Localization、3D／PyVista、MNE Qt 視窗、即時串流因果濾波、Sleep-EDF／fNIRS／SNIRF 或其他資料集 onboarding。上述功能僅列後續 roadmap，不納入本 change 實作任務。
