# eeg-preprocessing-contract Specification

## Purpose

Versioned EEG preprocessing contract and model trust evaluation specification.

## Requirements

### Requirement: A0／A1 已實作狀態

PreprocessingContract（A0）與 Model Trust Gate（A1）已於後續 change 實作並歸檔；介面、報告與文件 MUST 反映實際狀態：`legacy_unversioned` 維持唯讀、不回填 metadata；threshold 尚為 `provisional` 或 final holdout 未就緒時正式 Gate MUST 為 `not_executed`；不得將 `inconclusive` 當成通過或宣稱臨床診斷。

#### Scenario: 狀態標示與 legacy 邊界
- **WHEN** 使用者查閱 UI、API 或報告中的 A0／A1 狀態
- **THEN** 顯示實際契約／ Gate 狀態與非臨床研究用途聲明；legacy 模型不得取得新契約資格或 A1 `passed`


### Requirement: PreprocessingContract schema 與必要欄位

系統 SHALL 定義版本化 `PreprocessingContract`，作為訓練、校準、評估、推論與錄製的唯一前處理語意來源。契約 MUST 包含 `schema_version`、`contract_version`、`unit`、`sampling_rate_hz`、有序 `channel_names`／`channel_count`、`pipeline_steps`、`reference`、`filters[]`、`resample`、`epoch`、`normalization`、`events` 與 `model_input`；未知欄位、未知 operator 或非有限數 MUST 被拒絕。`pipeline_steps` MUST 為實際執行順序的唯一權威，`filter` 在 `resample` 前、`epoch` 在 `normalization` 前。

#### Scenario: 接受完整契約
- **WHEN** 輸入包含標準 µV 單位、160 Hz、有序 64 通道、半開區間 4 秒視窗（`n_times=640`）、因果 IIR 濾波器、`filter → epoch → normalization` 步驟與 `frozen_train_zscore` 統計 hash 的契約
- **THEN** schema 驗證成功，預設值展開、步驟順序保留，且可產生 canonical 表示

#### Scenario: 拒絕缺欄位或未知操作
- **WHEN** 契約缺少 `unit`、`n_times`、濾波器 family／phase，包含未知 operator，或 `pipeline_steps` 把 `resample` 放在 `filter` 之前
- **THEN** 驗證失敗並回傳結構化錯誤碼與欄位路徑，不建立模型 bundle、不執行前處理

### Requirement: Canonicalization、contract hash 與外部統計 hash

`contract_sha256` MUST 只由單一 Python canonicalizer 計算；其他程序只傳輸與顯示。Canonical JSON MUST 先拒絕重複 key、非有限數並套用 schema 預設值，字串 Unicode NFC，物件 key 排序，UTF-8 無 BOM、無多餘空白；數值依 schema 精度量化（頻率與秒數 6 位小數、Q 值 3 位小數、整數欄位必須為整數），`-0.0` 正規化為 `0.0`，版本欄位納入 hash。訓練統計等外部 artifact MUST 有獨立 canonical `stats_sha256`；模型 bundle MUST 記錄 `contract_sha256`、`stats_sha256`（若有）與 checkpoint／來源 hash。任一內容、順序、預設值、精度或版本變更 MUST 改變 hash。

#### Scenario: 相同語意得到相同 hash
- **WHEN** 兩個契約僅在 JSON key 順序、空白或等價 Unicode 表示上有差異，且所有語意欄位、版本與精度相同
- **THEN** 兩者產生完全相同的 canonical bytes 與 `contract_sha256`

#### Scenario: 統計不同但契約參數相同
- **WHEN** 兩個 `frozen_train_zscore` 契約欄位相同，但統計 artifact 的均值／標準差不同
- **THEN** 兩者的 `stats_sha256` 不同，模型 bundle 被視為不同身分；只改契約參數或只改統計皆不得沿用舊 hash

#### Scenario: 拒絕非規範輸入
- **WHEN** 契約 JSON 含重複 key、NaN／Infinity、未依 schema 精度量化的數值或未知欄位
- **THEN** canonicalization／驗證失敗，不產生 `contract_sha256`

### Requirement: 視窗半開區間與精確樣本數

新契約的 epoch／window MUST 採半開區間 `[tmin_sec, tmax_sec)`；`n_times` MUST 等於 `round((tmax_sec - tmin_sec) * sampling_rate_hz)` 且為正整數，切片 MUST 回傳恰好 `n_times` 個樣本且不包含 `tmax` 對應的結尾樣本。MNE 轉換器 MUST 處理 MNE 預設含端點的差異（例如 0–4 s @160 Hz 的 641 點丟除尾點為 640 點），並在契約或轉換紀錄中註明。既有 0.5–3.5 s @128 Hz（385 點）模型 MUST 保留 legacy 語意、唯讀，不得被重新詮釋為新契約。

#### Scenario: 4 秒 160 Hz 視窗
- **WHEN** 新契約定義 `tmin_sec=0`、`tmax_sec=4`、`sampling_rate_hz=160`
- **THEN** `n_times` 為 640，切片與模型輸入皆為 640；若以 MNE 取得 641 點，轉換器丟除尾點並記錄，否則拒絕

#### Scenario: 非整數樣本或端點誤用
- **WHEN** `(tmax_sec - tmin_sec) * sampling_rate_hz` 非正整數，或輸出長度與 `n_times` 不符
- **THEN** 契約驗證或推論前檢查失敗，回傳結構化錯誤，不靜默裁切或補零

#### Scenario: Legacy 385 點模型
- **WHEN** 載入既有 `tmin=0.5`、`tmax=3.5`、128 Hz、385 samples 的 PyTorch 工作台模型
- **THEN** 系統標記為 `legacy_unversioned` 並保留原唯讀語意，不得填入新契約 hash、不得作為新契約推論或 A1 PASS 模型

### Requirement: 單位換算與濾波器契約

契約標準單位 MUST 為 µV；來源若為 MNE 原生 V，MUST 記錄來源單位與換算係數並於 ingress 轉換，未標示或數量級不符時 MUST 以 `UNIT_MISMATCH` 拒絕。濾波器 MUST 分別宣告 family（FIR／IIR）、phase（zero-phase／causal）、截止頻率、order、Q、padding／初始狀態與暖機；FIR zero-phase 與 IIR causal MUST NOT 被互換或宣稱 parity。

#### Scenario: 單位未標示或數量級不符
- **WHEN** 訓練或推論輸入未標示來源單位，或標示為 µV 但數值量級明顯為 V
- **THEN** 系統以 `UNIT_MISMATCH` 拒絕，不自動猜測或縮放

#### Scenario: 濾波器宣告
- **WHEN** 契約宣告 causal IIR bandpass（1–40 Hz、order 4、SOS）或 FIR zero-phase（1–40 Hz）
- **THEN** 契約保存 family、phase 與所有參數，兩者被視為不同前處理語意

### Requirement: 參考順序與 EA 降秩政策

契約 MUST 明示 Average Reference 與 EA 的相對順序（`reference_policy`），且程式 MUST NOT 自行調整。預設且優先評估順序 MUST 為 `reference → EA`（`reference_before_ea`）；`EA → reference` 僅允許作為明示的比較實驗政策（`ea_before_reference_experimental`），不得為預設或與前者混算。Average Reference 造成的降秩 MUST 被記錄，不得被數值正則化掩蓋。

#### Scenario: Reference → EA 為預設
- **WHEN** 契約同時啟用 Average Reference 與 EA 且未另指定實驗比較政策
- **THEN** `reference_policy` 必須為 `reference_before_ea`，程式不得自動改為 `EA → reference`

#### Scenario: EA → Reference 僅為實驗比較政策
- **WHEN** 契約將順序設為 `EA → reference`
- **THEN** 僅在明確標記為 `ea_before_reference_experimental` 時允許，不得作為預設，報告標明順序且不與 `reference → EA` 結果混算

### Requirement: EA 校準矩陣（R̄）估計、凍結與離線／線上共用

EA 契約 v1 的 \(\bar{R}\) MUST 只由預先指定的校準段估計，MUST NOT 使用評估／測試／final holdout 資料參與；估計 MUST 以 float64 計算，並記錄來源資料（dataset／split／subject／file hash 或等價識別）、`calibration_sha256`、`rbar_sha256`（矩陣 canonical hash）、`rbar_dtype=float64`、`rbar_frozen=true`。矩陣凍結後 MUST NOT 因評估或線上串流資料重新估計；離線訓練／評估與線上推論 MUST 共用同一矩陣與 hash；缺校準資料或 hash 不符 MUST 拒絕。

#### Scenario: R̄ 僅由校準段估計且凍結
- **WHEN** 契約指定校準段並以 float64 估計 \(\bar{R}\)，評估／final holdout 資料不在校準段內
- **THEN** metadata 記錄校準來源資料、`calibration_sha256`、`rbar_sha256`、`rbar_dtype=float64`、`rbar_frozen=true`；改變評估資料不改變 `rbar_sha256`；缺校準資料或超出校準段使用評估資料 MUST 拒絕

#### Scenario: 離線與線上共用同一矩陣
- **WHEN** 離線評估與線上推論使用同一 contract v1
- **THEN** 兩者載入相同的凍結 \(\bar{R}\)（相同 `rbar_sha256`、float64），不得各自重估或使用不同矩陣；不符時拒絕

#### Scenario: 評估資料污染校準矩陣
- **WHEN** 嘗試把 final holdout／評估資料納入 \(\bar{R}\) 估計或線上重新估計
- **THEN** 契約執行／驗證拒絕，記錄結構化錯誤，不產生或替換凍結矩陣

### Requirement: EA covariance estimator 與 eigenvalue 門檻

EA 契約 v1 MUST 固定 `covariance_estimator=center_sample`（通道去均值，`R = X_c X_c^T/(T−1)`，T≥2）、`relative_eigen_floor=1e-6`（相對 `λ_max` 的版本化預設，只可明示覆寫）與 `relative_psd_tolerance=1e-9`（相對 `λ_max`）。`effective_rank` MUST 在 flooring／truncation 前以 `λ > threshold` 計算；`eigenvalue_policy=truncate` 為 rank-deficient 預設（保留高於門檻方向、`truncated_eigenvalue_count=C−effective_rank`），`floor` 僅明示且不增加 `effective_rank`（`floored_eigenvalue_count=C−effective_rank`）。

#### Scenario: Average Reference 降秩與預設 truncate
- **WHEN** 對合成 C 通道資料執行 Average Reference 後，原始協方差有低於 `relative_eigen_floor × λ_max` 的方向且採預設 rank-deficient 政策
- **THEN** `eigenvalue_policy=truncate`、`effective_rank` 在 policy 前計算且小於 C（例如 C−1）、`truncated_eigenvalue_count = C − effective_rank`、`floored_eigenvalue_count = 0`；輸出有限且可重現，降秩不被掩蓋

#### Scenario: floor 僅為明示數值穩定且不恢復秩
- **WHEN** 契約明示 `eigenvalue_policy=floor` 且存在一個低於門檻的特徵值
- **THEN** 該特徵值被提升至 threshold、`floored_eigenvalue_count ≥ 1`、`truncated_eigenvalue_count = 0`，`effective_rank` 維持 policy 前數值（不因 floor 增加），輸出有限且可追溯

#### Scenario: EA 正則化尺度不變與無效輸入
- **WHEN** 同一訊號以伏特與微伏（經契約換算）計算 EA，或契約缺少 `eigenvalue_policy`／`reference_policy`／校準來源
- **THEN** 合法輸入的等效對齊結果尺度不變；缺少或不合法 policy／calibration／數值不穩時 MUST 以結構化錯誤拒絕，不產生 NaN／Inf

### Requirement: EA 負特徵值與零 covariance 處理

EA 契約 v1 MUST 以 `relative_psd_tolerance`（相對 `λ_max`，預設 `1e-9`）區分數值誤差與非 PSD 輸入：容忍內負特徵值視為數值誤差，記錄 `negative_eigenvalue_count` 與 `minimum_eigenvalue_before_policy`；低於容忍值為非 PSD 或零 covariance（`λ_max ≤ 0`）時 MUST 以結構化錯誤拒絕，不產生 NaN／Inf。

#### Scenario: 負特徵值與無效 covariance
- **WHEN** 特徵值在 `relative_psd_tolerance` 內為負，或低於容忍值／零 covariance／非有限特徵值
- **THEN** 容忍內視為數值誤差並記錄 `negative_eigenvalue_count` 與 `minimum_eigenvalue_before_policy`；超出容忍或非有限 MUST 以結構化錯誤拒絕，不產生 NaN／Inf

### Requirement: EA condition number 定義

EA 報告 MUST 分開記錄 `raw_condition_number` 與 `effective_condition_number`：前者為處理前原始協方差的 `λ_max/λ_min`，無界或 `λ_min ≤ 0` 時為 `null` 並附 `column_rank_deficient=true`；後者依實際保留有效方向計算（truncate 用保留方向、floor 用 floor-clamped 值）。Average Reference 造成的降秩 MUST 標記為結構性 rank deficiency；兩者不得混稱或寫 NaN／Infinity。

#### Scenario: Condition number 可重現
- **WHEN** 對同一輸入連續計算 EA 的 `raw_condition_number` 與 `effective_condition_number`
- **THEN** 兩者分開且可解釋；無界時 `raw_condition_number` 為 `null` 並附 `column_rank_deficient=true`；`effective_condition_number` 依實際保留方向計算；Average Reference 降秩標記為結構性 rank deficiency

### Requirement: EA metadata 序列化與 hash

EA metadata MUST 以 canonical JSON 序列化（沿用單一 Python canonicalizer），記錄 `ea_metadata_version` 與 `ea_metadata_sha256`；並包含 `reference_policy`、`eigenvalue_policy`、`relative_eigen_floor`、`relative_psd_tolerance`、`effective_rank`、`truncated_eigenvalue_count`、`floored_eigenvalue_count`、`negative_eigenvalue_count`、`calibration_sha256`、`rbar_sha256`、`rbar_dtype`、`rbar_frozen`、`raw_condition_number`、`effective_condition_number`。同一輸入連續計算 MUST 產生完全相同的 canonical JSON 與 `ea_metadata_sha256`。

#### Scenario: Metadata 序列化與 hash 可重現
- **WHEN** 對同一輸入及 EA metadata 連續計算兩次
- **THEN** canonical JSON、`ea_metadata_version` 與 `ea_metadata_sha256` 完全相同，且欄位完整包含契約 policy、校準來源／`rbar_sha256`、condition number 與 rank metadata

### Requirement: 標準化 profile 與統計凍結

`normalization.profile` MUST 為必填，允許 `none`、`per_trial_zscore`、`frozen_train_zscore`、`robust_scaler`；系統 MUST NOT 將 `per_trial_zscore` 當成全任務預設。`frozen_train_zscore` 與 `robust_scaler` 的統計 MUST 只由 train split fit、凍結並以 `stats_sha256` 綁定；推論 MUST NOT 重新 fit，且訓練、校準、評估與推論 MUST 使用相同 profile。

#### Scenario: 任務選用不同標準化
- **WHEN** 異常波形振幅任務選 `normalization.profile=none` 或 `robust_scaler`，而運動想像分類選 `per_trial_zscore` 或 `frozen_train_zscore`
- **THEN** 兩者皆為合法契約；系統不強制以單一全域標準化套用所有任務

#### Scenario: 推論重新 fit 統計
- **WHEN** 推論端嘗試以當下資料重新計算 frozen 統計或使用不同 profile 的統計
- **THEN** 契約執行器拒絕並回報不一致，不更新或覆寫凍結統計

### Requirement: 事件時間基準、時鐘與 marker 政策

契約 MUST 宣告 `events.timebase`、事件 ID／label 映射與 late marker 政策。遠端 LSL 來源時間戳 MUST 經 `time_correction()` 或等效 `proc_clocksync` 轉到本地 LSL 時鐘，並保存原始與校正後時間戳；MUST NOT 直接把未同步來源時間戳與本機 `local_clock()` 混用。Late marker MUST 保留至下一批 flush、寫入獨立事件表或明確拒絕並記錄計數，MUST NOT 默默丟棄；同 sample 多事件 MUST 以獨立事件表／list 表示或明確記錄碰撞／拒絕，不得靜默覆寫。

#### Scenario: 跨主機 LSL 與本機事件
- **WHEN** EEG 來自遠端 LSL 串流、事件來自主機 `local_clock()`，且時間戳未做時鐘校正
- **THEN** 系統拒絕或先套用校正規則並記錄原始／校正時間戳，事件與樣本不會錯位對齊

#### Scenario: Late marker 或同 sample 多事件
- **WHEN** 事件在對應 EEG flush 之後才抵達，或兩個事件落在同一樣本
- **THEN** 事件不會被靜默丟棄；依契約政策進入 late event table／保留 pending／計數告警，多事件以 events 儲存或明確回報碰撞

### Requirement: Parity、部署拒絕與 legacy 相容

Parity 報告 MUST 區分 `applicable` 與濾波器契約。同一 causal 契約下，整段因果濾波與 chunked stateful 濾波、以及訓練／校準／離線評估／線上推論 MUST 在契約容差內一致（A0 預設樣本 `max abs diff ≤ 1e-3 µV`、特徵差 ≤ `1e-4`，以測試鎖定）。FIR zero-phase 與 causal IIR 轉換結果預期不同，MUST NOT 要求數值一致或計為 parity 失敗；若模型要以 causal 線上契約部署，訓練契約 MUST 為同一 causal 契約或經重新訓練／校準，契約或前處理不符時 MUST 拒絕載入／推論。無契約或 legacy 未綁定模型 MUST 標記 `legacy_unversioned`、維持唯讀且不得進入新契約部署路徑。

#### Scenario: 同契約離線與線上一致
- **WHEN** 使用同一 causal SOS 契約，對合成或實際 EEG 比較整段濾波與 100 ms chunked 濾波，並經相同標準化與切片
- **THEN** 暖機後樣本與特徵在容差內一致，parity 報告標記 `applicable=true` 且 PASSED

#### Scenario: Zero-phase 訓練模型接上 causal 線上推論
- **WHEN** 模型訓練契約為 FIR zero-phase，推論端提供 causal IIR 契約或缺少契約
- **THEN** 系統以 `CONTRACT_MISMATCH`（或等效錯誤）拒絕載入／推論，不因輸入 shape 相同而放行

#### Scenario: 校準與線上管線一致
- **WHEN** 線上契約為 `filter → EA → inference` 且 normalization 為 `none`，校準資料卻只做 z-score 且無 EA
- **THEN** 契約執行器拒絕該校準輸入或回報不一致，不得用它微調／校準該模型
