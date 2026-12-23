# Design

> 狀態：本 change 僅為規劃文件；**A0（PreprocessingContract）與 A1（Model Trust Gate）尚未實作**。後續實作另開 `add-eeg-preprocessing-contract` 與 `add-eeg-model-trust-evaluation`，且只引用歸檔後的主規格。

## Context

本 change 只建立 `add-eeg-preprocessing-contract-and-model-trust` 的規劃文件，作為後續 A0（契約實作）與 A1（模型信任驗收）的審核基準，不修改 App 程式碼。

現況與依據（詳見 `inventory-and-compatibility.md`）：

- 離線分析工作台：`backend/eeg_analysis/recipe.py`、`processing.py` 只支援 `filter`（MNE offline zero-phase FIR）與 `average_reference`，既有 `recipe_sha256` 由 Python 單一實作計算，容差已寫在 `docs/eeg-analysis-foundation.md`。
- PyTorch 工作台：`backend/pytorch_workbench/datasets.py` 與 `worker.py` 固定 1–40 Hz bandpass、128 Hz resample、0.5–3.5 s epochs（MNE 端點含入 → 385 samples）、最多 64 EEG 通道、移除 EOG/STI、T1/T2 兩類、train-only frozen per-channel z-score；`model_meta.json` 目前沒有獨立 preprocessing contract 或統計 artifact hash。
- 串流基礎：`backend/streaming/` 僅 fixture 重播（4 通道、256 Hz、JSON chunk）與 drop-oldest ring；尚未有 LSL、causal DSP、ONNX、Parquet 或模型推論。
- 方法論整理與審閱修正：`docs/eeg-engineering/01`–`07`，其中 `07-a0-a1-next-step-plan.md` 已記錄 EA `eps` 尺度、MNE 641 vs 線上 640、跨主機 LSL 時鐘、average reference 後 EA 降秩、由 raw 重新做頻段壓力測試與校準管線一致性等議題。
- 資料規模事實：上游 PhysioNet `eegmmidb@1.0.0` 共 109 位受試者（64 通道、160 Hz、14 runs）；repo 目前 manifest／approval／下載僅含 S001–S010（60 檔，imagery runs 04/06/08/10/12/14），由 `scripts/datasets/build_eegmmidb.py` 的 `DEFAULT_SUBJECTS` 限制為 T1 子集。上游規模與 repo 已核准／下載範圍必須分開描述。

## Goals / Non-Goals

**Goals：**

- 定義版本化 `PreprocessingContract`，作為訓練、校準、離線評估、線上推論與錄製的共同唯一前處理語意來源。
- 定義 canonicalization／hash 規則，確保契約與外部統計 artifact 可重現且不可默默變更。
- 定義 legacy 相容邊界：既有 385 samples、zero-phase FIR、train-only z-score 的模型保留原語意、唯讀，不得被當成新契約模型或用於新契約線上推論。
- 定義 A1 Model Trust Gate 的四態結果聚合、預先註冊門檻、資料充足性、pilot／S011+ final holdout 選取與 QC、報告欄位，避免看結果後才決定「算不算通過」。
- 定義 E（治理／lineage／audit／model card／Evaluation Center）在本階段的責任邊界與必要欄位，但不實作完整治理系統。

**Non-Goals：**

- 不實作 A0、A1、A2、B1、C、D；不修改任何 App 程式碼、不新增依賴、不執行 Apply、不 commit。
- 不實作 B2（ICA／ASR／CCA／回歸／Wavelet／EMD）、即時推論、ONNX、Parquet、LSL、熱重載或跨受試者校準。
- 不建立完整治理系統或 AI Platform 新 schema；只列必要邊界與未來 change 的責任。
- 不宣稱臨床準確度、不診斷疾病、不引用任何未授權外部標註資料。

## Decisions

### 1. 新契約視窗採半開區間 `[tmin_sec, tmax_sec)`

- `n_times` 明確定義為 `round((tmax_sec - tmin_sec) * sampling_rate_hz)`；正整數且乘積必須在容許誤差內為整數，否則拒絕契約。4 s @160 Hz → **640** samples。
- 切片以 marker 對應起始樣本加上 `tmin` offset 後取 `n_times` 個樣本，結尾索引不含（end-exclusive）。
- **MNE 端點相容**：MNE `Epochs(tmin, tmax)` 預設包含端點，0–4 s @160 Hz 會得到 641 samples；新契約的 MNE 轉換器 MUST 明確丟除尾點（或將 `tmax` 調整為契約定義值）並記錄轉換，不可直接把 MNE 回傳長度當成契約 `n_times`。
- **Legacy 保留**：目前 PyTorch 工作台的 0.5–3.5 s @128 Hz → 385 samples（MNE 含端點）保留原語意、唯讀；不重新詮釋為半開區間，也不自動產生新契約 hash。新訓練 job 必須寫入新契約；舊模型可查詢歷史、可在 legacy 模式下以原語意重放評估，但不可作為新契約線上部署或通過 A1 契約 gate 的模型。
- 設計理由：避免 641/640/385 混用造成 ONNX 形狀驗證失敗、訓練／推論切片錯位與隱性裁切。

### 2. Parity 的定義：只比較相同契約的路徑

- 新契約的 `parity` 測試必須先分類為 `applicable: true/false`，不能把不同濾波器硬比數值。
- **同契約因果路徑**：使用同一組 causal IIR SOS 參數與同一套狀態初始化／暖機規則時，整段連續濾波（offline causal over full stream）與 chunked stateful 濾波（online）在暖機後的樣本值與後續特徵 MUST 在契約容差內一致（A0 預設鎖定 `max abs diff ≤ 1e-3 µV`、模型輸入特徵差 ≤ `1e-4`，以實作測試確認；容差改動需新契約版本）。
- **離線零相位 FIR vs 因果 IIR**：兩者相位與暫態不同，**不要求數值一致**。各自必須與自己的參考（零相位完整訊號／因果完整訊號）驗證；跨濾波器的測試只檢查「有差異且未偽稱 parity」。
- **部署規則**：若模型要部署到線上 causal 路徑，訓練必須使用 causal 契約（或在 causal 契約上重新訓練／校準並驗收）；拿 zero-phase 訓練模型接 causal 線上推論 MUST 被拒絕（`CONTRACT_MISMATCH` 或等效錯誤），不得只因輸入形狀相同就放行。
- 校準資料、離線評估、線上推論必須透過同一 `PreprocessingContract` 執行器；若線上開啟 EA 並移除 Z-score，校準資料也必須是相同管線（不可仍只做 Z-score）。

### 3. Canonical hash 與外部統計 artifact

- `contract_sha256` 只由單一 Python canonicalizer 計算（沿用既有 `eeg_analysis/recipe.py` 的單一實作原則），Main／renderer／API 不自行重算或偽造。
- 序列化規則：
  1. 嚴格 JSON 解析：拒絕重複 key、NaN／Infinity、非字串 key；字串 Unicode NFC。
  2. 先套用 schema 預設值、拒絕未知欄位、型別正規化；`-0.0` → `0.0`。
  3. 欄位精度依 schema 量化：頻率類（Hz）到 `1e-6`、時間類（秒）到 `1e-6`、Q 值到 `1e-3`、整數欄位必須是整數；量化後才序列化。版本字串（`schema_version`、`contract_version`）為必要 key。
  4. 物件 key 依 Unicode code point 排序，UTF-8、無 BOM、`ensure_ascii=false`、無多餘空白，separators 為 `(",", ":")`。
  5. `contract_sha256 = sha256(canonical_bytes)` 小寫 64 位 hex；canonical bytes 包含版本與所有排序步驟。
- **外部 artifact**：train-only 統計（mean/std/median/IQR 等）不得只以「契約欄位看起來一樣」就視為相同；統計內容 MUST 以同一 canonical JSON 規則計算獨立 `stats_sha256`（或將 stats 值內嵌契約後一併 hash，二選一並在 A0 契約版本固定）。模型 bundle MUST 同時記錄 `contract_sha256`、`stats_sha256`（若有）與 checkpoint/source hash；任一不符即拒絕載入或推論。
- 契約欄位變更、順序變更、預設值變更、量化精度變更或版本變更都 MUST 改變 `contract_sha256`；舊 hash 不可沿用。

### 4. 單位、通道與轉換順序

- 契約標準單位為 **µV**；若來源是 MNE 原生伏特（V），MUST 在 ingress 轉換並記錄 `source_unit`、`conversion_factor`（例如 `1e6`）。契約不接受未標示單位的數值；推論／訓練入口發現單位或數量級不符 MUST 拒絕（`UNIT_MISMATCH`）。
- 欄位必須包含 `sampling_rate_hz`、有序 `channel_names`、`channel_count`、`channel_types`、`unit`、`reference`、`filters[]`、`resample`、`epoch/window`、`pipeline_steps` 與 `normalization`。
- `pipeline_steps` 為唯一權威的有序執行清單（不是只看欄位分組猜順序）。約束：
  - `filter` 必須在 `resample` 之前（除非契約明示 specific anti-alias policy 且為獨立版本，A0 預設拒絕）。
  - `epoch/window` 必須在 `normalization` 之前。
  - EA 與 reference 的相對順序必須明示且不得由程式自行調整；若同時啟用，新契約預設且優先評估順序為 `reference → EA`（`reference_before_ea`，使用 `relative_eigen_floor`；見第 5 點）。`EA → reference` 僅允許作為明示的比較實驗政策（`ea_before_reference_experimental`），不得為預設，且報告需標明。
  - 事件時間基準與 marker 對齊屬於契約一部分（見第 6 點）。

### 5. 參考、EA 與尺度不變正則化

- **EA 校準矩陣 \(\bar{R}\) 只由指定校準段估計並凍結**（契約 v1）：
  - \(\bar{R}\) MUST 只由預先指定的校準段估計，**評估／測試／S011+ final holdout 資料不得參與**；估計 MUST 以 **float64** 計算，並記錄校準來源資料（dataset／split／subject／file hash 或等價識別）、`calibration_sha256`、`rbar_sha256`（矩陣 canonical hash）、`rbar_dtype="float64"`、`rbar_frozen=true`。
  - 矩陣凍結後 MUST NOT 因評估資料或線上串流資料重新估計；**離線訓練／評估與線上推論 MUST 共用同一矩陣與 hash**；缺校準來源／校準段含評估資料／hash 不符 → 結構化錯誤拒絕。線上增量重估（EMA）非契約 v1 行為，如需另開版本化模式。
- **EA 正則化必須尺度不變**：不得使用固定絕對 `eps=1e-6`。MNE 伏特單位下 EEG 方差約 \(10^{-10}\)，固定 eps 會讓 EA 退化成整體縮放。契約與報告 MUST 使用以下可追溯欄位：`reference_policy`、`eigenvalue_policy`、`relative_eigen_floor`、`relative_psd_tolerance`、`effective_rank`、`truncated_eigenvalue_count`、`floored_eigenvalue_count`、`negative_eigenvalue_count`、`raw_condition_number`、`effective_condition_number`、`minimum_eigenvalue_before_policy`、`calibration_sha256`、`rbar_sha256`、`rbar_dtype`、`rbar_frozen`、`ea_metadata_version`、`ea_metadata_sha256`。
- **Eigenvalue flooring 與 truncation 的語意區分**：
  - `covariance_estimator` 固定預設 `center_sample`：通道去均值後 `R = X_c X_c^T / (T−1)`（T≥2）；`relative_eigen_floor` 是相對最大特徵值的門檻，**v1 固定預設 `1e-6`**（threshold = `relative_eigen_floor × λ_max`，只可明示覆寫並記錄）；先以原始協方差特徵值計算 **`effective_rank`**（`λ > threshold` 的方向數），再做 flooring 或 truncation；`effective_rank` 不得因 floor 而增加。
  - **`eigenvalue_policy = truncate`**（rank-deficient covariance 的預設，尤其 Average Reference 後）：捨棄低於門檻的特徵方向、在保留子空間使用 pseudoinverse／截斷；`truncated_eigenvalue_count = C − effective_rank`，`floored_eigenvalue_count = 0`。不得把已捨棄方向重新引入。
  - **`eigenvalue_policy = floor`**（僅限契約明示的數值穩定策略）：將低於門檻的特徵值提升至 threshold 再反演；`floored_eigenvalue_count = C − effective_rank`，`truncated_eigenvalue_count = 0`。floor MUST NOT 被解釋為恢復原本不存在的秩。
  - **負特徵值**：`relative_psd_tolerance` 預設 `1e-9`（相對 `λ_max`）；在容忍內的負特徵值視為數值誤差，記錄 `negative_eigenvalue_count` 與 `minimum_eigenvalue_before_policy`；低於容忍值為非 PSD → 結構化錯誤拒絕；零 covariance（`λ_max ≤ 0`）拒絕。
  - `raw_condition_number` 是處理前原始協方差的 \(\lambda_{\max}/\lambda_{\min}\)（數學上無界或 λ_min ≤ 0 時為 `null` 並附 `column_rank_deficient=true`，不得寫 NaN／Infinity）；`effective_condition_number` 依實際保留的有效特徵方向計算（truncate：保留方向中 \(\lambda_{\max}/\lambda_{\min,\text{retained}}\)；floor：套用下限後 \(\lambda_{\max}/\min(\lambda_{\text{clamped}})\)）。兩者必須分開記錄，不得混稱。
  - **Average Reference 降秩是結構性結果**：預期降秩（例如 C−1）MUST 標記為結構性 rank deficiency，不可被當成一般數值異常以 floor 掩蓋。
  - Metadata MUST 以 canonical JSON 序列化（沿用單一 Python canonicalizer）、記錄 `ea_metadata_version` 與 `ea_metadata_sha256`；V／µV 下須有等效、尺度不變的測試。
- **Average Reference 與 EA 的降秩**：Average Reference 會使通道和為 0，協方差秩 ≤ C−1。定案政策：
  - **預設且優先評估**：`reference → EA`（`reference_policy="reference_before_ea"`），對 rank-deficient covariance **預設 `eigenvalue_policy="truncate"`**，以 `relative_eigen_floor` 作為截斷門檻並記錄全部 EA metadata。
  - `EA → reference`（`ea_before_reference_experimental`）僅允許作為明示的比較實驗方案；不得作為預設、不得與 `reference → EA` 結果混算，且必須在契約與報告中標明。
  - 程式 MUST NOT 自行調整順序或自動把 truncate 改成 floor；未指定順序／policy、policy 與秩不一致或數值不穩時 → 結構化錯誤，不可產生 NaN／Inf。
- **標準化 profile 不是全域預設**：契約 `normalization.profile` 必填，允許（A0 範圍）`none`、`per_trial_zscore`、`frozen_train_zscore`、`robust_scaler`。
  - `frozen_train_zscore`／`robust_scaler` MUST 記錄 `fit_scope = "train_only"`、統計 artifact hash、通道順序。
  - `per_trial_zscore` 可用於部分 BCI 分類，但不可作為所有任務預設；絕對振幅任務（棘波、低電位、振幅分類）必須可選 `none` 或 robust；此為任務層決策，不是 A0 自動判定。
  - 推論不得重新 fit 訓練統計；EA 與 normalization 的順序以 `pipeline_steps` 為準且訓練／校準／推論一致。

### 6. 事件、時間基準與時鐘

- 契約宣告 `timebase`（例如 `lsl_local_corrected`、`unix_epoch`、`relative_seconds` 等版本化 enum）與 marker 定義（事件 ID 映射、欄位語意）。
- 遠端 LSL 裝置時間戳 MUST 以 `inlet.time_correction()` 或 `proc_clocksync` 換算到本地 LSL 時鐘；原始時間戳與校正後時間戳都要保存，禁止直接把來源主機時間戳與本機 `local_clock()` 混用。
- Late marker 政策必填：`pending_next_flush`、`late_event_table` 或 `reject_with_error`；不得默默丟棄。記錄 `late_marker_count`／`unmatched_marker_count`。
- 單一每樣本 `int32 marker` 欄位只能表達一個事件；同 sample 多事件時 MUST 使用獨立 `events` 儲存（timestamp + event_id + label）或明確拒絕／記錄碰撞，不可靜默覆寫。
- 契約與模型 bundle 只接受已定義時間基準的事件；時鐘域未宣告或校正失敗 → 拒絕。

### 7. Legacy 相容與版本政策

- 既有 `EegAnalysisRecipe`（offline zero-phase FIR、average reference）語意不變；新契約不替換、不改寫其步驟或歷史 Run。
- 舊 PyTorch 工作台 job／模型（385 samples、1–40 Hz、128 Hz、train-only z-score）標記為 `legacy_unversioned`，保留原語意、唯讀；可查詢、顯示既有驗收歷史與依原 legacy 流程評估，但 MUST NOT：
  - 被視為已綁定新契約；
  - 用於新契約推論、線上部署或 A1 PASS 宣告；
  - 自動補造或猜測 `contract_sha256`／`stats_sha256`。
- **本階段不做遷移工具**：保留既有顯示與 `legacy_unversioned` 標記即可；不建立自動轉換。未來若需遷移，另開獨立 change，且必須重新前處理、重新訓練／重新評估並產生新紀錄，不得只改 metadata。
- **Legacy 紀錄不得回填**：既有 legacy job／model／evaluation／audit 紀錄 MUST 保留原始狀態，不得補造不存在的 `contract_sha256`、`stats_sha256`、approval、audit、CI 或 Gate metadata；新欄位只由新流程產生，legacy 紀錄不因新增欄位而自動取得新版 A1 資格。
- 從 legacy 遷移到新契約若未來另行實作，必須透過明確的 adapter 或重新訓練，建立新版本紀錄與新 hash；舊紀錄保留可追溯。
- `schema_version` 未支援、`contract_sha256` 不符、必要欄位缺失、未知 operator、未知鍵、單位／通道順序／形狀不符 → 結構化錯誤拒絕，不做隱性猜測。

### 8. A1 Model Trust Gate（四態；程序可先凍結、數值門檻 provisional）

A1 的檢查結果 MUST 採四種互斥狀態：`passed`（已執行且符合通過條件）、`failed`（已執行且觸發失敗條件）、`inconclusive`（已執行但落在灰色區間／CI 跨越門檻）、`not_executed`（未執行、缺資料、缺必要條件或門檻未 confirmed）。**正式 Gate MUST 先檢查 `threshold_status == confirmed`**：未 confirmed 時，正式 Gate 與正式檢查結果一律為 `not_executed`（`reason=thresholds_not_confirmed`），pilot 數值只以 `pilot observations` 呈現，不得產生正式 `passed`／`failed`／`inconclusive`。門檻已 confirmed 後，聚合優先序為：1) 任一必要檢查 `failed` → `failed`；2) 否則任一必要檢查 `not_executed`／資料不足 → `not_executed`；3) 否則任一 `inconclusive` → `inconclusive`；4) 全部 `passed` → `passed`。`inconclusive` MUST NOT 被視為 PASS，且 MUST NOT 與 `not_executed` 混為一談。實驗程序可先凍結；數值門檻在基準模型與 pilot 結果經人工確認前一律為 `provisional`，不得事後看結果調整；報告須記錄 `threshold_status`、`threshold_policy_version` 與 hash；不得手動覆寫，重跑產生新報告並保留舊報告。

- **Pilot／development 與 S011+ 正式 final holdout**：
  - 上游 PhysioNet `eegmmidb@1.0.0` 共有 **109 位受試者**（64 通道、160 Hz）；repo 目前 manifest／approval／下載僅有 **S001–S010**（60 檔），兩者必須分開描述。
  - `eegmmidb` 的 **S001–S008** 僅保留為 pilot／development（8-fold subject-wise LOSO 與流程測試）；**S009–S010** 保留、不參與調參，但不足以作為正式 final holdout。
  - **正式 final holdout**：自 **S011 之後**依**預先註冊的固定規則**選取，目標 **20 位**、最低 **10 位**（例如：自 S011 起按受試者編號升冪，取前 20 位通過 QC 者；規則、QC 標準與排除條件須先固定，不可先看模型在 S011+ 的表現再挑選或替換）。新受試者必須經既有 governance 更新 manifest／approval／lockfile 並下載驗證（確認 ODC-By-1.0 署名義務與目前 `approved_for`：可下載不等於可重新散布，維持 `redistribution=false`／`remote_transfer=false`）；完成前正式 A1 Gate 為 `not_executed`，pilot 仍可執行但不能宣稱正式跨受試者通過。
  - **使用鎖定順序**：1) 固定選取規則／QC 規則／排除條件與名單；2) 完成下載、hash、manifest、approval、lockfile、QC；3) 凍結 model、preprocessing contract、evaluation protocol；4) 才執行正式 final evaluation。結果揭露後不得再用同一批 holdout 調參並宣稱獨立測試；若調參須取得新的獨立 holdout。
  - **命名**：同一 `eegmmidb` 資料集的 S011+ holdout MUST 稱為「同資料集 subject-independent final holdout」，不得稱為 external validation。
  - **QC／排除規則**：逐檔確認 160 Hz、64 通道、通道名稱／順序、單位可對應契約、T1/T2 事件標記存在且可解析、檔案完整性與受試者未重複／未參與開發。S088、S092、S100 等僅列為待 QC 確認的例子，**不得當成永久排除名單**；任何排除 MUST 記錄原因與證據、QC 規則版本、執行日期、排除前後受試者數量；不得依模型表現排除。
  - 最終 holdout 一旦使用後，不得再回頭做模型選擇或門檻調整；不足 10 位時正式 A1 不得 `passed`。外部資料集同樣先經 governance gate 與相同切分／QC 要求。
- **可先凍結的實驗程序**：至少 5 位 development subjects、每位至少 2 個 recordings、每位每類至少 10 個有效 trials（僅為最低完整性，不代表統計充分）；不足 → `not_executed`（`insufficient_data`）。A1 至少 5 個固定 seeds（例如 42–46）與 1000 次固定 seed 的 **subject-level bootstrap** 95% CI，回報每受試者 min／median／max。5 個 seeds 是模型重複實驗，不等於 5 位獨立受試者；bootstrap 不增加原始受試者數，也不取代 final holdout。
- **統計單位與多 seed 聚合**：每位受試者 i 先對 seeds 聚合（例如 `metric_i = mean_s metric_{s,i}`），再以受試者為獨立單位計算 mean／median 與 subject-level bootstrap 95% CI；seed-to-seed 變異（min／max／SD）另行報告，不把 seeds 當成獨立樣本。所有 CI 必須有限且 `L ≤ point ≤ U`，`p`／`L`／`U`（或 mean／CI）必須來自同一估計對象；無效統計或有效受試者不足 → `not_executed`（`invalid_statistics`／`insufficient_subjects`），不得進入四態一般判定。
- **主要效能門檻（provisional）**：以 subject-wise LOSO 平均，K 類 chance = 1/K；balanced accuracy = 各類 recall 平均、macro F1 = 各類 F1 平均。暫定參考條件：balanced accuracy 平均 ≥ `chance + 0.15`（2 類 0.65、4 類 0.40）、macro F1 平均 ≥ `chance + 0.10`（2 類 0.60、4 類 0.35）、balanced accuracy 95% CI 下界 > `chance + 0.05`（2 類 0.55）；需先定義基準模型與評估指標，於 pilot／baseline 後由人工確認是否凍結。已執行且有足夠資料但未達條件 → `failed`。
- **Channel ablation（四態；provisional；以受試者為單位）**：遮蔽可用之 Fp1、Fp2、AF3、AF4、F7、F8、T7、T8 後，以相同 folds／seeds 對每位受試者 i 先計算各 seed 的 `Δ_{s,i} = balanced_accuracy_full_{s,i} − balanced_accuracy_ablated_{s,i}` 並平均為 `Δ_i`，回報 subject mean、median、subject-level bootstrap 95% CI `[L,U]`。暫定互斥規則：`passed` = `mean Δ ≤ 0.10` 且 `U ≤ 0.15`；`failed` = `mean Δ ≥ 0.20` 或 `L > 0.15`；已執行但不符合兩者 = `inconclusive`；缺必要電極／無可比對 ablations／無效統計 = `not_executed`。數值門檻維持 provisional；ablation 下降也可能反映模型使用真實通道，不必然等於作弊。
- **頻段壓力測試（四態；provisional；由 raw 重新開始）**：跳過契約原有常規 bandpass（例如 1–40 Hz），直接從 raw 分別套用 **>40 Hz 高通**與 **<4 Hz 低通**，再套用契約其餘步驟（參考、重取樣、切片、標準化）送進同一模型；記錄 raw hash、濾波參數與被跳過步驟。**>40 Hz 高頻分支 MUST 固定保留 60 Hz notch**，避免把工頻漏電當成肌電／高頻捷徑。每頻段以受試者層級估計 `p`、95% CI `[L,U]`、`c = 1/K`（同 seed 聚合與 CI 規則）：`passed` = `p ≤ c + 0.10` 且 `U ≤ c + 0.15`；`failed` = `p ≥ c + 0.20` 或 `L > c + 0.10`；已執行但不符合兩者 = `inconclusive`；無 raw／無法重做濾波／缺契約 = `not_executed`。多頻段依 `failed → not_executed → inconclusive → passed` 聚合；若 CI 格式無效（非有限、`L > U`、不含點估計或無法判定）記 `not_executed`（`invalid_statistics`）。上界理由與邊界案例見 `acceptance-and-risks.md` §2.4、§2.8，待 baseline 資料後確認凍結。
- **報告必要欄位**：`contract_sha256`、`stats_sha256`、source／checkpoint hash、dataset／version、split 清單與 hash（pilot／development 與 S011+ final holdout 分列）、seeds、CI 方法與 seed、每個檢查的 metric／CI／threshold／threshold status／四態 status／reason、`threshold_policy_version`／hash、EA metadata（`eigenvalue_policy`、`relative_eigen_floor`、`relative_psd_tolerance`、`effective_rank`、`truncated_eigenvalue_count`、`floored_eigenvalue_count`、`negative_eigenvalue_count`、`raw_condition_number`、`effective_condition_number`、`reference_policy`、`calibration_sha256`、`rbar_sha256`、`rbar_dtype`、`rbar_frozen`、`ea_metadata_version`、`ea_metadata_sha256`）、環境版本、執行時間、報告版本；UI 顯示「研究用途、非臨床診斷」，四態各有獨立標示且不得隱藏 FAILED／INCONCLUSIVE／NOT_EXECUTED。
- **未決事項**：S011+ 正式 final holdout 的實際受試者清單、QC 結果、manifest／approval 更新與下載需在 A1 前完成；所有數值門檻維持 provisional，經 pilot／baseline 與人工確認後才凍結。A1 預設先以二分類（現有工作台 T1/T2）驗證；其他 K 類或跨資料集驗證列後續 change。

### 9. E 的邊界（只定義、不實作）

- 本階段只定義未來 lineage／audit／model card／Evaluation Center 必要欄位與責任邊界：
  - lineage：dataset/version/split hash、`contract_sha256`、`stats_sha256`、checkpoint/source hash、環境版本、privacy classification。
  - audit：建立／完成／失敗／重跑事件，只含識別碼、hash、狀態、時間；不含原始樣本、PHI、secrets。
  - model card：預期用途（研究）、訓練資料與切分、前處理契約版本、A1 Gate 狀態與已知限制、非臨床聲明。
  - Evaluation Center：正式指標以 Evaluation Center 在凍結 split 上獨立重算為準；工作台自我評估／A1 報表不得冒充正式評鑑。未核准外部資料不得進入。
- E 不擴大本 change：不實作新資料庫 schema、不新增 audit 系統、不改寫既有 governance／evaluation 程式；必要欄位與既有格式的逐項對應、可沿用與缺口已列於 `inventory-and-compatibility.md` §4。缺口優先以 additive 欄位／事件記錄處理，不為 A0 重構整個 Governance。
- **Additive 不等於回填**：既有 legacy 紀錄保留原狀態，不得補造 contract hash、approval、audit、CI 或 Gate metadata；新欄位只由新流程產生，legacy 紀錄不因欄位新增而自動取得新版 A1 資格或可部署性。

### 10. 模組責任邊界

| 模組 | 負責 | 不負責 |
| --- | --- | --- |
| EEG Analysis | 離線訊號處理、品質分析、離線轉換（filter、reference、resample、epochs） | 模型訓練、模型 gate、即時推論 |
| PyTorch Workbench | 訓練、模型比較、A1 Gate 報表 | 重複實作濾波／正規化；自行定義契約 |
| EEG Pattern Search | 規則式候選事件搜尋與 experimental ranker（維持候選圖層） | 變成通用前處理或清理服務 |
| EEG Streaming | 即時接收、causal DSP、推論 runtime、錄製 | 訓練、模型選擇 |
| Evaluation Center | 不可變正式評估報告與候選 ModelVersion | 任意修改訓練／模型 |
| Governance | Dataset／License／Model Lineage／Audit／隱私分類 | UI 功能實作 |

`PreprocessingContract` 與 canonicalizer 屬共用契約（未來可放共用 Python 模組與 shared 型別），禁止各模組各自實作一套濾波、標準化或切片規則。

### 11. 後續 change 的規格歸屬（避免兩份規格）

- 本 planning change 擁有 `eeg-preprocessing-contract`、`eeg-model-trust-evaluation` 的規範性 delta specs（以及對 `pytorch-model-workbench`、`eeg-analysis-contracts` 的邊界要求）；本 change 經人工驗收並歸檔後，這些 requirements 併入主規格 `openspec/specs/`，成為唯一規範來源。
- 後續 A0 實作 change（`add-eeg-preprocessing-contract`）與 A1 實作 change（`add-eeg-model-trust-evaluation`）**MUST 引用主規格，不得複製或重寫同一份 contract／Gate requirements**；若實作發現規範缺口或需變更行為，才以新的 delta spec 明確修改主規格，並記錄理由與相容性影響。
- A0／A1 的 tasks 只描述實作、測試與文件工作，不再建立第二份 `PreprocessingContract` 或 Model Trust Gate 定義。

## Risks / Trade-offs

- **[Legacy 過渡]**：既有 385 samples 模型不能直接套用新契約；保留唯讀會讓某些舊模型無法立即用於新管線 → 以明確 legacy 標籤與未來獨立重訓指引處理，不捏造相容性、不回填 metadata。
- **[視窗半開區間改變數值]**：既有離線訓練以 MNE 含端點切片；新契約丟尾點可能改變模型輸入 → 由 A0 測試與重新訓練確認，舊模型保留 legacy 語意。
- **[EA 數值政策]**：`reference → EA` 後協方差缺秩；預設 `truncate` 可避免 floor 放大不存在的方向，但 `floor` 若被誤用會掩蓋真實秩不足 → 必須先算 `effective_rank`、分開記錄 truncated／floored count 與 raw／effective condition number，並測試 Average Reference 降秩。
- **[EA 校準矩陣污染或漂移]**：若 \(\bar{R}\) 由評估資料參與估計，或離線／線上各自重估，會造成資料洩漏與特徵不一致 → 契約 v1 限制只用指定校準段、float64、記錄 `calibration_sha256`／`rbar_sha256` 並凍結；評估資料不得參與，離線與線上共用同一矩陣；hash 不符或跨段使用拒絕。
- **[A1 統計偽重複與 CI 無效]**：將 seeds 或 trials 當成獨立樣本會低估 CI、膨脹有效樣本數 → 先按受試者平均 seeds，再以受試者為 bootstrap 單位；seed 變異另報；CI 必須有限且包含點估計，無效統計記 `not_executed`。
- **[最終 holdout 誤用與命名混淆]**：上游 `eegmmidb` 有 109 位但 repo 目前只下載／核准 S001–S010；S011+ 必須先固定選取規則與 QC 再下載評估，不可先看表現挑受試者；異常受試者排除需客觀規則與證據，不能當永久黑名單；不足 10 位不得正式 PASS。Holdout 不可在結果揭露後反覆調參；同資料集 holdout 不得稱為 external validation。
- **[A1 門檻與四態判定]**：PASS／FAILED／INCONCLUSIVE 邊界若未互斥會重疊；門檻未 confirmed 時若先判 failed 會產生正式假結果 → 固定四態互斥規則、正式 Gate 先檢查 threshold_status（未確認一律 not_executed），pilot 只列 observations；`inconclusive` 不得當 PASS 或與 `not_executed` 混用。
- **[最終 holdout 誤解與選擇偏差]**：上游 `eegmmidb` 有 109 位但 repo 目前只下載／核准 S001–S010；S011+ 必須先固定選取規則與 QC 再下載評估，不可先看表現挑受試者；異常受試者排除需客觀規則與證據，不能當永久黑名單；不足 10 位不得正式 PASS。
- **[統計誤讀]**：5 個 seeds 不是 5 位獨立受試者、1000 次 bootstrap 不會增加有效樣本數；單一受試者約 45 trials 波動大；channel ablation 下降可能反映模型使用真實通道 → 報告須以受試者為單位、呈現 CI 與限制，不以單一數字下定論。
- **[頻段壓力測試偏離訓練分布與工頻污染]**：刻意從 raw 建立超出分佈的測試輸入，目的是抓偽影捷徑而非平常效能；>40 Hz 分支若未保留 60 Hz notch 會把工頻漏電誤認為肌電捷徑 → 強制保留 60 Hz notch、記錄參數並在報表明示；FAILED 條件維持 `p ≥ c+0.20` 或 `L > c+0.10`。
- **[Canonicalization 跨語言風險]**：只由 Python canonicalizer 計算 hash，其他語言只傳輸／顯示，不重算；版本與精度寫入契約。
- **[範圍蔓延]**：E 只定義邊界與欄位映射、B2／D 延後；避免同時開多條功能線造成契約未穩定就打掉重來。
- **[未授權資料]**：外部標註資料未授權時不得下載／納入測試或報告，A1 相關檢查維持 NOT_EXECUTED。
- **[Legacy 遷移期望]**：本階段不做遷移工具，只保留 legacy 顯示與唯讀；若使用者期待舊模型轉新契約，需明確說明必須重新前處理／訓練並另開 change。
- **[規格重複漂移]**：若 A0／A1 各自複製 contract／Gate spec，未來會產生兩份真相 → 依 §11 僅引用主規格，變更以 delta spec 回到主規格。

## Migration Plan

1. 本 change 完成最後一輪規劃修訂、strict validation 與使用者人工審閱；`6.1 [使用者驗收]` 由使用者確認後才勾選，AI 不代勾。
2. **待辦移交**：A1 數值門檻凍結（pilot／baseline 後）與 S011+ final holdout 上架／QC 不屬於本 planning change，移交後續 `add-eeg-model-trust-evaluation`（本 change 只保留移交紀錄，不標成完成、不阻擋歸檔）。
3. 6.1 勾選並歸檔本 change 後，另開 `add-eeg-preprocessing-contract`（A0 實作）：新增契約模組／canonicalizer、legacy 標記與唯讀相容（不回填 legacy metadata）、metadata 寫入、`reference → EA` 預設 truncate + `relative_eigen_floor` + 校準段凍結 \(\bar{R}\)（float64、`rbar_sha256`、`calibration_sha256`）與全部 EA metadata、parity 測試；不做 legacy 遷移工具；引用主規格，不複製 spec；先寫測試再實作。
4. 另開 `add-eeg-model-trust-evaluation`（A1 實作）：承接 S011+ 選取／QC／上架與 pilot／baseline 門檻凍結；實作四態 Gate、統計一致性規則、由 raw 重做壓力測試（保留 60 Hz notch）、受試者層級多 seed／CI 聚合、LOSO 報表；完成前正式 A1 Gate 維持 `not_executed`。
5. 通過後再依序規劃 A2 可解釋性與 B1 離線分析；B2／C／D 另案。
6. 回滾：A0 實作必須維持舊檔唯讀與既有工作台流程不受影響；契約版本不支援時明確拒絕，不猜測升級。

## Open Questions

1. **A1 數值門檻凍結**：實驗程序（5 位 development subjects／2 recordings／每類 10 有效 trials／5 seeds／1000 次 subject-level bootstrap）已可先凍結；主要效能、ablation（subject mean 0.10、CI 上界 0.15、CI 下界 0.15／0.05）、壓力測試（PASS `c+0.10`／CI 上界 `c+0.15`；FAILED `p ≥ c+0.20` 或 `L > c+0.10`）仍為 provisional，須待 pilot／baseline 結果後由人工確認凍結；已移交 `add-eeg-model-trust-evaluation`。
2. **S011+ 正式 final holdout 的實際選取與資料上線**：自 S011 起依預先註冊固定規則與 QC／排除紀錄選取（目標 20、最低 10）；需更新 manifest／approval／lockfile 並下載 S011+、完成 QC，凍結 model/contract/evaluation protocol 後才能執行正式 A1；已移交 `add-eeg-model-trust-evaluation`。S001–S010 仍維持目前核准範圍；未完成前正式 Gate 為 `not_executed`。
3. **A0 啟動時機**：本 planning change 經人工審閱並由使用者勾選 6.1 後，才建立 `add-eeg-preprocessing-contract`；A0 不需等待 S011+ 下載或 A1 數值門檻凍結。

> 已決議、不再列為 Open Questions：A1 採四態 `passed/failed/inconclusive/not_executed` 且門檻未 confirmed 一律 `not_executed`；EA 預設 `reference → EA`，rank-deficient 預設 truncate（floor 僅明示數值穩定）、\(\bar{R}\) 只由指定校準段以 float64 估計後凍結並供離線／線上共用；legacy 385 模型只顯示、標 `legacy_unversioned`、不做遷移工具且不回填 metadata；E additive extension 不重構既有治理架構；後續 A0／A1 change 引用主規格不複製。
