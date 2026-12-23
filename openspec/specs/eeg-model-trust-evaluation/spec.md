# eeg-model-trust-evaluation Specification

## Purpose

Versioned EEG preprocessing contract and model trust evaluation specification.

## Requirements

### Requirement: A0／A1 已實作狀態

PreprocessingContract（A0）與 Model Trust Gate（A1）已於後續 change 實作並歸檔；介面、報告與文件 MUST 反映實際狀態：`legacy_unversioned` 維持唯讀、不回填 metadata；threshold 尚為 `provisional` 或 final holdout 未就緒時正式 Gate MUST 為 `not_executed`；不得將 `inconclusive` 當成通過或宣稱臨床診斷。

#### Scenario: 狀態標示與 legacy 邊界
- **WHEN** 使用者查閱 UI、API 或報告中的 A0／A1 狀態
- **THEN** 顯示實際契約／ Gate 狀態與非臨床研究用途聲明；legacy 模型不得取得新契約資格或 A1 `passed`


### Requirement: Model Trust Gate 四態與預先註冊

A1 MUST 採四種互斥狀態：`passed`（已執行且符合通過條件）、`failed`（已執行且觸發失敗條件）、`inconclusive`（已執行但結果落在灰色區間）、`not_executed`（未執行、缺資料或必要條件不成立）。系統 SHALL 在實驗前固定實驗程序與門檻版本；每個檢查 MUST 回傳四態之一與結構化 reason，不得有模糊結果或人工直接改為 `passed` 的路徑。Gate 僅供研究與模型設計參考，不得自動轉成臨床聲明；`inconclusive` MUST NOT 被當成 PASS，且 MUST NOT 與 `not_executed` 混為一談。

#### Scenario: 全部通過且門檻已確認
- **WHEN** 模型具備有效契約、足夠 development subjects 與必要 raw 資料，所有必要檢查皆 `passed` 且 `threshold_status=confirmed`
- **THEN** 整體 Gate 為 `passed`，報告列出各檢查 metric、CI、threshold、threshold policy 版本與 hash

#### Scenario: 任一檢查失敗
- **WHEN** 主要效能通過但 channel ablation 觸發 `failed` 條件
- **THEN** 整體 MUST 為 `failed`，即使其他檢查為 `passed`、`inconclusive` 或 `not_executed`

#### Scenario: 資料不足或未執行
- **WHEN** 缺少 raw、缺少必要電極、可用 development subjects 少於最低數、或 S011+ final holdout 尚不符合條件
- **THEN** 受影響檢查為 `not_executed` 並附原因，整體不得為 `passed`；UI 不得隱藏或省略該狀態

#### Scenario: Inconclusive 不得通過
- **WHEN** 所有已執行檢查皆未 failed，但其中一項為 `inconclusive`
- **THEN** 整體為 `inconclusive`，不得顯示為 `passed`，且報告區分它與 `not_executed`

#### Scenario: 禁止事後改門檻與手動覆寫
- **WHEN** 實驗完成後修改門檻、或嘗試以 API／UI 把 `failed`／`inconclusive`／`not_executed` 標為 `passed`
- **THEN** 系統拒絕或建立新版本報告，舊報告與舊門檻保持不可變

### Requirement: 正式 Gate 門檻前置檢查與聚合順序

正式 Gate MUST 先檢查 `threshold_status == confirmed`；未 confirmed 時，正式 Gate 與正式檢查結果 MUST 一律為 `not_executed`（`reason=thresholds_not_confirmed`），pilot 數值只以 provisional observations 呈現，不得產生正式 `passed`、`failed` 或 `inconclusive`。確認後聚合 MUST 依序為：任一必要檢查 `failed` → `failed`；否則任一必要檢查 `not_executed`／資料不足 → `not_executed`；否則任一 `inconclusive` → `inconclusive`；全部 `passed` → `passed`。pilot 只能使用 development 資料，不得使用 final holdout。

#### Scenario: 門檻未確認時即使數值超標也不得 failed
- **WHEN** `threshold_status=provisional` 且某項 pilot 數值觸發 provisional failed 條件
- **THEN** 正式 Gate 與正式檢查皆為 `not_executed`（`thresholds_not_confirmed`），該數值只列為 pilot observation，不產生正式 failed／passed／inconclusive

#### Scenario: 聚合優先序
- **WHEN** 門檻已 confirmed，且檢查結果同時含 `failed` 與 `not_executed`
- **THEN** 整體為 `failed`；若無 failed 但含 `inconclusive` 與 `not_executed`，整體為 `not_executed`；若僅含 `passed` 與 `inconclusive`，整體為 `inconclusive`

### Requirement: Pilot 資料切分與保留受試者

A1 MUST 以受試者為單位切分，MUST NOT 讓同一受試者的 trials 同時出現在 train 與評估 fold。`eegmmidb@1.0.0` 的 S001–S008 SHALL 僅作為 pilot／development（8-fold subject-wise LOSO 與流程測試）；S009–S010 保留、不參與調參，但不得作為正式 final holdout 的唯一來源。Pilot 結果 MUST 清楚標示為 pilot，MUST NOT 作為正式 A1 驗收結論。

#### Scenario: 使用保留受試者調參
- **WHEN** pilot 或 A1 的 LOSO、模型選擇或門檻調整流程讀取 S009／S010
- **THEN** 流程違反切分邊界並被拒絕；報告不得標記 `passed`，並記錄 split 違規

#### Scenario: Pilot 結果不得冒充正式驗收
- **WHEN** 使用 S001–S008 完成 pilot LOSO
- **THEN** 報告標示 pilot／development 範圍與 S009–S010 保留狀態，不得稱為正式 final holdout 驗收或 `passed`

### Requirement: S011+ Final Holdout 預先註冊選取

上游 PhysioNet `eegmmidb@1.0.0` 共 109 位受試者；repo 目前僅 manifest／approval／下載 S001–S010。正式 final holdout MUST 自 S011 之後依**預先註冊的固定選取規則**挑選，目標 20 位、最低 10 位（例如 S011 起升冪取前 20 位通過 QC 者）；規則、QC 標準與排除條件 MUST 在查看模型於 S011+ 的表現前固定，不得依效能挑選或替換。新受試者 MUST 經既有 governance 更新 manifest／approval／lockfile 並下載驗證；未完成前正式 A1 Gate MUST 為 `not_executed`（`insufficient_final_holdout`）。使用後不得再回頭調參或選模型。

#### Scenario: 最終 Holdout 不足或未上線
- **WHEN** 通過 QC 且完成核准／下載的 S011+ 受試者少於 10 位
- **THEN** 正式 A1 為 `not_executed`（`insufficient_final_holdout`），不得宣稱 `passed`，不得以 S001–S010 充數

#### Scenario: 依表現挑選 Holdout
- **WHEN** 選取 S011+ 受試者時參考了模型表現或事後更改選取規則
- **THEN** 流程拒絕並記為 split／selection 違規，該資料不得作為正式 final holdout

### Requirement: Final Holdout QC 與排除紀錄

Final holdout 候選受試者 MUST 逐檔通過 QC：取樣率 160 Hz、64 通道、通道名稱／順序、單位可對應契約、T1/T2 事件標記存在且可解析、檔案完整性／SHA-256、受試者未重複且未參與開發。S088、S092、S100 等僅為待 QC 確認例子，MUST NOT 作為永久排除名單。任何排除 MUST 記錄原因與證據、QC 規則版本、執行日期、排除前後受試者數量，且不得依模型表現排除；不足 10 位通過者正式 A1 不得 `passed`。

#### Scenario: 客觀 QC 與排除紀錄
- **WHEN** 某候選受試者未通過取樣率、通道、事件標記或完整性規則而被排除
- **THEN** 報告記錄該受試者 ID、原因／證據、QC 規則版本、執行日期與排除前後數量，不把他列為永久黑名單或依模型表現排除

#### Scenario: 取樣率或事件不相容
- **WHEN** 候選受試者取樣率非 160 Hz、通道數不符或缺少可解析 T1/T2 事件，且契約無明示重取樣規則
- **THEN** 該受試者被 QC 排除或整體回報 `not_executed`，不得隱性轉換或降級標準

### Requirement: 最低資料量、多 Seed 與信賴區間

A1 最低資料量 MUST 為至少 5 位 development subjects、每位至少 2 個 recordings、每位每類至少 10 個有效 trials；此為最低完整性條件，不代表統計充分；未達門檻 MUST 記為 `not_executed`（`insufficient_data`）。A1 預設 MUST 使用至少 5 個固定 seeds 與 1000 次固定 seed 的 **subject-level bootstrap** 95% CI，並回報每受試者 min／median／max；不得只報單一 accuracy。5 seeds 不等於 5 位獨立受試者，bootstrap 不增加原始受試者數。

#### Scenario: 資料量不足
- **WHEN** 少於 5 位 development subjects、每位少於 2 個 recordings，或少於每類 10 個有效 trials
- **THEN** 評估為 `not_executed` 並註明缺少的資料條件；不得以降低門檻、重複 trials 或合併保留受試者補足

#### Scenario: 多 seed 與 subject-level 信賴區間
- **WHEN** 符合資料門檻的模型完成 A1 評估
- **THEN** 報告包含 5 個固定 seeds、每受試者指標、以受試者為抽樣單位的 bootstrap 95% CI（方法與 seed 明列）與整體聚合狀態

### Requirement: Final Holdout 使用鎖定與命名

正式 final holdout MUST 依序鎖定：1) 固定選取規則、QC 規則、排除條件與名單；2) 完成下載、hash、manifest、approval、lockfile、QC；3) 凍結 model、preprocessing contract 與 evaluation protocol；4) 才執行正式 final evaluation。結果揭露後 MUST NOT 用同一批 holdout 調參並仍宣稱獨立測試；若調參必須取得新的獨立 holdout。`eegmmidb` 同資料集 holdout MUST 稱為「同資料集 subject-independent final holdout」，MUST NOT 稱為 external validation。

#### Scenario: Holdout 結果揭露後重用
- **WHEN** 正式 final evaluation 結果揭露後，再以同一批 S011+ holdout 調參、選模型或調門檻
- **THEN** 該批資料不再是獨立 final holdout；流程拒絕並記違規，需另行取得新的獨立 holdout

#### Scenario: 命名與 external validation 區分
- **WHEN** 使用同一 `eegmmidb` 資料集的 S011+ 受試者作 final evaluation
- **THEN** 報告、model card 與 UI 標示為「同資料集 subject-independent final holdout」，不得標示 external validation

### Requirement: 受試者層級統計單位與多 Seed 聚合

A1 MUST 以受試者為獨立統計單位。Channel ablation 每位受試者 MUST 先對 seeds 計算 `Δ_{s,i}` 並平均為 `Δ_i`，再以受試者為單位計算 mean、median 與 subject-level bootstrap 95% CI；Frequency stress 每頻段 MUST 對每位受試者先平均 seeds 的 balanced accuracy，再以受試者為單位計算 p、L、U；主要效能亦同。5 個 seeds 是重複訓練，不是獨立受試者，seed-to-seed 變異 MUST 單獨報告，MUST NOT 計入樣本數。

#### Scenario: 多 seed 聚合不膨脹樣本數
- **WHEN** 同一受試者有 5 個 seeds 的評估結果
- **THEN** 受試者值為 5 seeds 的平均，bootstrap 抽樣單位仍是受試者（N=subjects），同時另行報告 seed 間 min／max／SD，不把 N 乘上 seed 數

### Requirement: CI 有效性與無效統計處理

所有 A1 CI MUST 來自同一估計對象、有限數值且滿足 `L ≤ point estimate ≤ U`；`p`、`L`、`U`（或 subject mean／median／CI）MUST 使用相同的受試者層級估計流程。有效受試者數不足、CI 反向、非有限、未包含點估計或其他無效統計 MUST 記為 `not_executed`（`invalid_statistics`／`insufficient_subjects`），MUST NOT 進入四態 PASS／FAILED／INCONCLUSIVE 的一般判定。

#### Scenario: CI 無效無法判定
- **WHEN** 某檢查的 CI 為非有限、`L > U`、不包含點估計，或有效受試者數不足
- **THEN** 該檢查為 `not_executed` 並記錄無效原因，不產生 PASS／FAILED／INCONCLUSIVE

### Requirement: 實驗程序與數值門檻分離

A1 實驗程序（最低資料量、5 固定 seeds、1000 次 subject-level bootstrap、受試者切分與保留隔離、由 raw 重新濾波）可於執行前凍結；數值門檻（主要效能、ablation、壓力測試上界）在基準模型與 pilot 結果完成並經人工確認前 MUST 為 `provisional`。報告 MUST 記錄 `threshold_status`、`threshold_policy_version` 與 hash；`provisional` 期間正式 Gate 為 `not_executed`（`thresholds_not_confirmed`），不得宣稱正式 `passed`。確認後門檻 MUST 凍結，不得事後調整。

#### Scenario: 門檻版本與狀態
- **WHEN** 執行 A1 或 pilot 評估
- **THEN** 報告記錄 `threshold_status=provisional|confirmed`、`threshold_policy_version`、threshold hash 與各檢查使用數值；provisional 只作 observations，不產生正式狀態

#### Scenario: 未定義基準模型即要求凍結
- **WHEN** 尚未指定基準模型／基準指標或完成 pilot 結果，即嘗試把主要效能門檻標為 `confirmed`
- **THEN** 系統拒絕凍結並要求先完成基準實驗與人工確認

### Requirement: 主要效能門檻（provisional 預設）

主要效能檢查 MUST 以 subject-wise LOSO 的 balanced accuracy（各類 recall 平均）與 macro F1（各類 F1 平均）判定，並依受試者層級統計單位與多 Seed 聚合規則計算。在基準模型與 baseline 結果確認前，以下為 provisional 參考值：balanced accuracy 平均 ≥ `chance + 0.15`（2 類 0.65、4 類 0.40）、macro F1 平均 ≥ `chance + 0.10`（2 類 0.60、4 類 0.35）、balanced accuracy 95% CI 下界 > `chance + 0.05`（2 類 0.55）。具備足夠資料完成評估但未達已凍結門檻時 MUST 為 `failed`。

#### Scenario: 主要效能評估
- **WHEN** subject-wise LOSO 的 balanced accuracy 平均低於門檻、macro F1 平均低於門檻，或 95% CI 下界未大於門檻
- **THEN** 主要效能檢查為 `failed`（有足夠資料完成評估時），不得以單次最佳分數或 validation 高分取代

### Requirement: Channel Ablation 稽核

A1 MUST 包含 channel ablation，遮蔽可用之前額／顳葉邊緣電極（Fp1、Fp2、AF3、AF4、F7、F8、T7、T8；缺電極須記錄）並以相同 folds／seeds 重評。每位受試者 i MUST 先依 seeds 計算 `Δ_{s,i} = balanced_accuracy_full_{s,i} − balanced_accuracy_ablated_{s,i}` 並平均為 `Δ_i`，回報 subject mean、median、subject-level bootstrap 95% CI `[L,U]`；不得只憑單一受試者或 pooled 判定。Provisional 四態規則：PASS 為 mean ≤ 0.10 且 U ≤ 0.15；FAILED 為 mean ≥ 0.20 或 L > 0.15；已執行但不符合兩者為 INCONCLUSIVE；缺電極／無可比對 ablations／無效統計為 NOT_EXECUTED。

#### Scenario: Channel ablation 四態邊界
- **WHEN** subject mean Δ = 0.09、CI [0.06, 0.14] → PASS；mean = 0.12、CI [0.08, 0.18] → INCONCLUSIVE；mean = 0.21、CI [0.16, 0.26] → FAILED；mean = 0.18、CI [0.16, 0.22] → FAILED（L > 0.15）
- **THEN** 每個案例只落入一個狀態，報告顯示每受試者 Δ_i（及各 seed 值）、mean、median、CI、threshold、provisional 狀態；不得重疊或把 INCONCLUSIVE 當 PASS

#### Scenario: Channel ablation 缺電極
- **WHEN** montage 缺少必要電極或無可比對 ablations
- **THEN** 該檢查為 `not_executed` 並記錄缺少的電極，不得標為 `passed`

### Requirement: 由 Raw 出發的頻段壓力測試

頻段壓力測試 MUST 由 raw 開始、跳過契約原有常規 bandpass（如 1–40 Hz），分別套用 >40 Hz 高通與 <4 Hz 低通，再套用契約其餘步驟送進同一模型；MUST NOT 在已帶通輸出再做極端高通／低通。**>40 Hz 分支 MUST 保留 60 Hz notch**（記錄參數與位置）。每頻段 MUST 以受試者層級估計 `p`、`L`、`U`（同一估計對象，依多 seed 聚合與 CI 規則），`c = 1/K`：PASS 為 `p ≤ c+0.10` 且 `U ≤ c+0.15`；FAILED 為 `p ≥ c+0.20` 或 `L > c+0.10`；其餘已執行為 INCONCLUSIVE；無 raw／無法重做濾波／無契約／無效統計為 NOT_EXECUTED。多頻段依 `failed → not_executed → inconclusive → passed` 聚合。

#### Scenario: 壓力測試從 raw 重做並保留 60 Hz notch
- **WHEN** 契約原本含 1–40 Hz bandpass，A1 執行 >40 Hz 與 <4 Hz 壓力測試
- **THEN** 測試讀取 raw，跳過原本 bandpass，>40 Hz 分支保留 60 Hz notch，再套用其餘契約步驟；報告記錄 raw hash、notch／濾波參數與被跳過步驟

#### Scenario: 壓力測試四態邊界（2 類 c=0.50）
- **WHEN** p=0.58、CI [0.53, 0.64] → PASS；p=0.65、CI [0.58, 0.70] → INCONCLUSIVE；p=0.72、CI [0.66, 0.78] → FAILED；p=0.62、CI [0.61, 0.64] → FAILED（L=0.61 > 0.60）
- **THEN** 每個案例只落入一個狀態；`inconclusive` 不得標為 `passed`，`not_executed` 只保留給未執行／缺資料／無效統計

### Requirement: 外部資料治理前提

A1 使用外部標註資料集 MUST 先通過既有 governance gate（manifest／approval／license／lockfile／privacy classification）與標註定義審查；未具備書面／可追溯授權與核准 manifest 時，MUST 拒絕下載或納入為 `not_executed`，不得出現在測試 fixture 或準確度報告。外部資料亦 MUST 符合 pilot／正式 final holdout 切分、預先註冊選取與取樣率／通道／事件相容要求。

#### Scenario: 外部資料未核准
- **WHEN** 使用 CHB-MIT、TUH 或其他外部標註資料集執行 A1
- **THEN** 若未具備授權與核准 manifest，流程拒絕或回報 `not_executed`，不出現在結果與準確度報告中

### Requirement: Gate 報告內容與不可變性

每次 A1 評估 MUST 產生不可變報告，至少包含：`contract_sha256`、`stats_sha256`、source／checkpoint hash、dataset／version、pilot 與 S011+ final holdout 分列的 split 清單與 hash、seeds、CI 方法、每檢查的四態 status／metric／CI／threshold／reason、`threshold_status`、threshold policy hash、EA metadata（含 `calibration_sha256`、`rbar_sha256` 與 metadata hash）、環境版本與執行時間。`legacy_unversioned` 或無有效契約模型 MUST 標示且不得取得 A1 `passed`；報告不得事後修改。

#### Scenario: 報告欄位完整
- **WHEN** A1 Gate 報告完成
- **THEN** 報告含四態、threshold status／policy hash、split hash、CI 與 EA metadata（`eigenvalue_policy`、`relative_eigen_floor`、`relative_psd_tolerance`、`effective_rank`、`truncated_eigenvalue_count`、`floored_eigenvalue_count`、`negative_eigenvalue_count`、`raw_condition_number`、`effective_condition_number`、`reference_policy`、`calibration_sha256`、`rbar_sha256`、`rbar_dtype`、`rbar_frozen`、`ea_metadata_version`、`ea_metadata_sha256`），且不可變

#### Scenario: Legacy 模型送進 A1
- **WHEN** 對 `legacy_unversioned` 的舊 385 samples 模型執行新 A1 Gate
- **THEN** 報表標記缺少契約且 Gate 不得為 `passed`；舊模型保留 legacy 唯讀顯示，且不得回填新契約 metadata

### Requirement: Gate UI 四態顯示與非臨床邊界

報表 UI SHALL 分別顯示 `passed`、`failed`、`inconclusive`、`not_executed`、pilot 與正式標示、threshold status、原始數值與門檻及研究用途聲明；MUST NOT 掩蓋失敗／未定／未執行項目，MUST NOT 將其描述為臨床準確度；`inconclusive` MUST NOT 與 `not_executed` 合併或顯示為通過。

#### Scenario: 顯示四態與原因
- **WHEN** 使用者開啟 A1 Gate 報表，其中包含 failed、inconclusive、not_executed
- **THEN** 畫面以三種獨立狀態與結構化原因（如 `ablation_drop`、`ci_uncertain`、`missing_raw`、`insufficient_final_holdout`）顯示，不互相合併或隱藏，且不顯示臨床聲明
