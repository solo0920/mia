# eeg-analysis-contracts Specification

## Purpose

定義 MIA EEG Analysis Foundation 的資料契約：`EegAnalysisRecipe` schema 與單一 Python canonicalization／`recipe_sha256`、治理來源與衍生分類繼承、不可變 Run Manifest／環境 provenance，以及 Artifact 完整性與數值重現性容差。

## Requirements

### Requirement: EegAnalysisRecipe schema 與嚴格驗證
系統 SHALL 接受固定 schema 的 `EegAnalysisRecipe`：`schema_version`、`operator_catalog_version`、`input`（來源 `sha256`／`format`，已治理來源另含 dataset id／version／relative path）、`excluded_channels` 與非空有序 `steps`（唯一 `id`、`op`、`op_version`、`params`）。v1 僅允許 `filter` 與 `average_reference`；v2 以 additive 方式額外允許 `resample`、`reference`、`interpolate_bads`、`wavelet_denoise`、`regress_reference`，不改變 v1 語意或 hash。驗證器 MUST 拒絕未知欄位／operator／版本、重複 step id、錯誤型別、非有限數、無效參數與不存在的排除通道，並回傳穩定錯誤碼。

#### Scenario: V2 additive catalog 接受 B1／B2 operator
- **WHEN** Recipe 使用 `operator_catalog_version=eeg-analysis-foundation-2` 並含 `resample`、`reference`（bipolar）、`interpolate_bads`、`wavelet_denoise` 或 `regress_reference` 步驟
- **THEN** 驗證成功並保留各步參數；既有 v1 Recipe 的驗證結果與 `recipe_sha256` 不變

#### Scenario: 接受合法 Foundation Recipe
- **WHEN** 輸入含 `schema_version=1`、catalog 版本、有效輸入 SHA-256、唯一 EEG 排除通道，以及有序的 `filter`（例如 high-pass 1 Hz、low-pass 40 Hz、notch 60 Hz）與 `average_reference` 步驟
- **THEN** 驗證成功並回傳正規化 Recipe，operator catalog 版本與各步 `op_version` 被保留

#### Scenario: 拒絕非法欄位與參數
- **WHEN** Recipe 含未知欄位、未知 operator、重複 step id、NaN/Infinity、非正頻率、high-pass ≥ low-pass、notch ≥ Nyquist，或 `excluded_channels` 含不存在的通道／非 EEG 通道
- **THEN** 驗證失敗回傳結構化錯誤碼與欄位路徑，且不啟動任何分析運算

#### Scenario: 拒絕未知 schema／operator 版本
- **WHEN** Recipe 的 `schema_version`、`operator_catalog_version` 或任一步 `op_version` 不在支援清單
- **THEN** 回傳 `UNSUPPORTED_RECIPE_VERSION`、`UNSUPPORTED_OPERATOR` 或 `UNSUPPORTED_OPERATOR_VERSION` 等錯誤，不進行臆測轉換

### Requirement: Python 唯一 canonicalization 與 recipe_sha256
`recipe_sha256` MUST 只由 Python `backend/eeg_analysis/` 的單一 canonicalization 實作計算；Electron Main 與 renderer MUST NOT 自行計算或偽造。Canonicalization MUST 嚴格解析 JSON（拒絕重複 key）、套用 schema 預設值與型別正規化、字串 Unicode NFC／UTF-8、物件 key 排序、無多餘空白、拒絕非有限數、`-0.0` 正規化為 `0.0`、保留 `steps` 順序並將 `excluded_channels` 去重排序；canonical bytes MUST 包含版本欄位，`recipe_sha256` 為其 SHA-256 小寫 64 位十六進位字串。

#### Scenario: 相同語意 Recipe 得到相同 hash
- **WHEN** 兩個 Recipe 僅在 JSON key 順序、空白、等價 Unicode 表示（NFC 前）或 `excluded_channels` 排列／重複上有差異，且語意參數相同
- **THEN** Python 產生完全相同的 canonical JSON bytes 與 `recipe_sha256`

#### Scenario: 參數、順序或版本變更改變 hash
- **WHEN** 任一 Filter 參數、`excluded_channels` 成員、`steps` 順序、輸入 SHA-256 或任一版本欄位改變
- **THEN** `recipe_sha256` 改變，舊 hash 不沿用

#### Scenario: 拒絕重複 key 與非有限數
- **WHEN** 傳入的 JSON 物件含重複 key，或任一數值為 NaN／Infinity／-Infinity
- **THEN** canonicalization／驗證失敗，不產生 `recipe_sha256`

#### Scenario: Main 與 renderer 不自行計算 hash
- **WHEN** renderer 透過 IPC 送出 Recipe 或 Main 將請求交給 worker
- **THEN** Main 僅做傳輸與基本 request 形狀檢查，canonical Recipe 與 `recipe_sha256` 均來自 Python worker 回應；UI 顯示的 hash 與正式 Run Manifest 內 hash 一致

### Requirement: 治理來源 provenance 與衍生分類繼承
已治理資料集來源 MUST 先經既有 `GovernanceService` gate／manifest／approval／license／lockfile／`read_for_use`／SHA-256 驗證，失敗時拒絕分析且不建立 staging。Manifest 與衍生輸出 MUST 繼承來源 dataset／approval／license／privacy 分類且不得放寬；未治理本機檔 MUST 預設最嚴格分類 `source_unverified`／`local_only`／`approved_for=null`，不得捏造核准或宣稱可遠端傳輸。Audit、日誌與錯誤 MUST NOT 含原始樣本、PHI 原值、annotation 原文、secrets 或完整不必要路徑。

#### Scenario: 已治理資料集來源
- **WHEN** 以已核准且 lockfile／SHA-256 驗證通過的治理資料集執行分析
- **THEN** Manifest 記錄該資料集與 manifest／approval／license 引用及繼承 privacy classification，audit 只記必要識別與 hash，不含 PHI 原值

#### Scenario: 治理驗證失敗
- **WHEN** 來源 gate 拒絕、approval 失效或來源 SHA-256 與治理紀錄不符
- **THEN** 分析請求被拒絕並回傳結構化錯誤，不啟動 worker、不建立 staging、不發布任何輸出

#### Scenario: 未治理本機檔預設最嚴格分類
- **WHEN** 使用者直接開啟未登錄治理系統的本機 EDF 並執行分析
- **THEN** 衍生 Manifest 標記 `source_unverified` 與 `local_only`、`approved_for=null`、`remote_transfer_allowed=false`，UI 顯示來源未確認／限本機使用，且輸出不因處理而取得 approval 或 license

### Requirement: Run Manifest 與環境 provenance
每個正式完成 Run MUST 在正式 run 目錄內產生通過驗證的 `manifest.json`（`schema_version: 1`），含 `run_id`、`job_id`、狀態與時間、canonical Recipe 與 `recipe_sha256`、輸入引用／SHA-256／分類、環境版本（Python／MNE／NumPy／SciPy／Matplotlib／平台／app）、有序步驟與 resolved 參數／耗時、excluded／participating／ignored channels、annotations 摘要、artifacts（role／path／format／size／SHA-256）、metrics 與結構化 error；MUST NOT 含原始樣本、PHI 原值、annotation 原文或 secrets。

#### Scenario: 正式 Run Manifest 完整可追溯
- **WHEN** 一個 filter 與 average_reference 的正式 Run 成功完成
- **THEN** `manifest.json` 可被 schema 驗證，包含 canonical recipe 與 hash、環境版本、逐步執行參數、participating／excluded 通道、annotations 摘要、輸出 FIF 的 SHA-256 與 metrics

#### Scenario: 環境版本缺失或實際版本與要求不符
- **WHEN** worker 無法取得必要環境版本資訊，或 MNE／NumPy／SciPy 版本不滿足既有底線（MNE>=1.6、NumPy>=1.24）
- **THEN** Run 失敗並回傳可讀結構化錯誤，Manifest 不宣稱完成，不發布 Artifact

### Requirement: Artifact 完整性與數值重現性契約
正式輸出 MUST 至少包含衍生 FIF 與 Run Manifest；輸出目錄 MUST 為新建立且不可覆寫既有 Run，來源輸入 MUST 保持唯讀且執行前後 SHA-256 一致（中途變更以 `INPUT_CHANGED_DURING_RUN` 失敗）。衍生 FIF MUST 以 MNE `fmt="double"` 寫出。驗證 MUST 分開記錄檔案 SHA-256 與數值：FIF 重新載入後有限樣本誤差 ≤ `1e-3 µV`（`rtol=0`）、NaN/Inf 位置一致、通道／sfreq metadata 一致；相同輸入／Recipe／環境重跑訊號差 ≤ `1e-4 µV`；stim／事件通道整數碼必須完全一致（零容差）。

#### Scenario: FIF 存讀往返數值驗證
- **WHEN** worker 將衍生 FIF 以 `fmt="double"` 寫入 staging 後重新以 MNE 載入比對
- **THEN** 兩者通道與 metadata 一致、所有有限樣本值誤差 ≤ 1e-3 µV、NaN/Inf 位置一致，若超差則 Run 失敗且不得發布

#### Scenario: double FIF 大直流偏移與 stim 整數碼零容差
- **WHEN** 來源含約 100 mV 直流偏移的小振幅 EEG 訊號與整數 stim event code，經處理後以 `fmt="double"` 輸出並重新載入
- **THEN** FIF 為雙精度格式、EEG 樣本誤差 ≤ 1e-3 µV，stim 通道整數 event code 與 event sample index 完全一致（不套用 µV 容差）

#### Scenario: 來源檔在執行中被變更
- **WHEN** worker 開始處理後、完成 staging 前來源檔案被替換或截斷（即使大小相同）
- **THEN** 前後 SHA-256 不符時以 `INPUT_CHANGED_DURING_RUN` 失敗、清理 staging、不發布、不寫 completed audit

#### Scenario: 相同 Recipe 重跑數值重現
- **WHEN** 相同輸入 SHA-256、相同 Recipe 與相同環境版本連續執行兩次正式 Run
- **THEN** 兩個 Run 的訊號陣列最大絕對差 ≤ 1e-4 µV，並各自記錄實際 FIF SHA-256；不以兩次 FIF bytes 必然相同作為驗收條件

#### Scenario: 不覆寫來源與既有結果
- **WHEN** 對同一來源檔案重複執行分析或以相同 run 目錄重試
- **THEN** 原始輸入位元組與 SHA-256 不變，既有已發布 Run 不被覆寫或刪除，新 Run 取得新 run 目錄

### Requirement: A0／A1 已實作狀態

PreprocessingContract（A0）與 Model Trust Gate（A1）已於後續 change 實作並歸檔；介面、報告與文件 MUST 反映實際狀態：`legacy_unversioned` 維持唯讀、不回填 metadata；threshold 尚為 `provisional` 或 final holdout 未就緒時正式 Gate MUST 為 `not_executed`；不得將 `inconclusive` 當成通過或宣稱臨床診斷。

#### Scenario: 狀態標示與 legacy 邊界
- **WHEN** 使用者查閱 UI、API 或報告中的 A0／A1 狀態
- **THEN** 顯示實際契約／ Gate 狀態與非臨床研究用途聲明；legacy 模型不得取得新契約資格或 A1 `passed`


### Requirement: PreprocessingContract 與既有離線 Recipe 邊界

新增 `PreprocessingContract` MUST 作為獨立、版本化的共同前處理契約，MUST NOT 默默替換、重新詮釋或改變既有 `EegAnalysisRecipe` 的 `filter`（MNE offline zero-phase FIR）與 `average_reference` 語意、operator catalog 版本、`recipe_sha256` 或既有 Run Manifest／容差。既有分析 Run 即使沒有新契約欄位，MUST 維持可讀取且不被改寫；新契約若日後被分析工作台引用，MUST 以明確欄位與版本寫入新 Manifest，且不得捏造舊 Run 的 `contract_sha256`。Legacy 模型／資料（包含 0.5–3.5 s、128 Hz、385 samples 的 PyTorch 前處理紀錄）保留原語意、唯讀；轉換為新契約 MUST 經明確 adapter 或重新處理並生成新紀錄，不得默默升級。

#### Scenario: 既有 Recipe 與 Run 不變
- **WHEN** 對同一輸入執行既有 `filter`＋`average_reference` Recipe 或讀取既有 Run Manifest
- **THEN** operator 語意、`recipe_sha256`、Manifest 欄位與數值容差與原本一致，不被新契約欄位或新版本號覆寫

#### Scenario: 新契約與舊輸出並存
- **WHEN** 新流程引用新 `PreprocessingContract` 處理資料，而同目錄仍有既有 Run Manifest
- **THEN** 新舊紀錄分開保存，新 Run 才帶 `contract_sha256`；舊 Run 不被補寫或重新標記為新契約

#### Scenario: Legacy 資料遷移
- **WHEN** 嘗試把 legacy 385 samples 模型或無契約資料直接當新契約輸入
- **THEN** 系統標記 `legacy_unversioned` 並拒絕無 adapter 的隱性升級，要求明確重新處理／重新訓練與新紀錄
