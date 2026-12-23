# A0／A1 驗收條件與風險清單

本文件為規劃基準；**本 change 不實作 A0／A1**。A1 的**實驗程序**可先凍結，**數值門檻**在基準模型與 pilot 結果經人工確認前維持 `provisional`；正式 Gate 在門檻未 confirmed 前一律 `not_executed`。主規格與本文件描述的 A0／A1 行為目前均**尚未實作**。

## 1. A0 驗收

### 1.1 本 planning change 的驗收（現在）

- [ ] 已建立 `proposal.md`、`design.md`、`tasks.md`、delta specs、`inventory-and-compatibility.md` 與本文件。
- [ ] `PreprocessingContract` 已定案包含單位、通道順序、濾波器 family／phase、參考與 EA 順序、視窗半開區間與 `n_times`、標準化 profile、事件時間基準／marker 政策。
- [ ] 參考與 EA 已定案：預設 `reference → EA`；rank-deficient covariance 預設 **`eigenvalue_policy=truncate`**，`floor` 僅明示數值穩定且不恢復秩；記錄 `eigenvalue_policy`、`relative_eigen_floor`、`effective_rank`（policy 前計算）、`truncated_eigenvalue_count`、`floored_eigenvalue_count`、`raw_condition_number`、`effective_condition_number`、`reference_policy`、`relative_psd_tolerance` 等；**EA 契約 v1 的 \(\bar{R}\) 只由指定校準段以 float64 估計後凍結，記錄校準來源資料與 `rbar_sha256`／`calibration_sha256`，評估資料不得參與，離線與線上共用同一矩陣**。
- [ ] EA 演算法細節已固定：`covariance_estimator=center_sample`、`relative_eigen_floor` v1 預設 `1e-6`、`relative_psd_tolerance` 預設 `1e-9`、負特徵值容忍與非 PSD 拒絕、metadata canonical serialization／`ea_metadata_version`／`ea_metadata_sha256`。
- [ ] Canonicalization 規則已明定（欄位排序、數值精度、預設值、版本、序列化、單一 Python canonicalizer、外部統計 `stats_sha256`）。
- [ ] Parity 定義已明定：只比較相同契約路徑；zero-phase FIR 與 causal IIR 不要求數值一致；線上部署需 causal 訓練契約或拒絕。
- [ ] Legacy 政策已明定：既有 385 samples 模型保留顯示並標 `legacy_unversioned`、原語意唯讀；本階段不提供遷移工具；**legacy records 不回填 contract hash／approval／audit／CI／Gate metadata**，不因新增欄位取得新版 A1 資格。
- [ ] A1 Gate 已採四態 `passed／failed／inconclusive／not_executed`、先檢查 threshold_status、設定互斥邊界與聚合順序；統計規則已定：受試者為獨立單位、每位受試者先平均 seeds 再 subject-level bootstrap、CI 必須有限且包含點估計、無效統計記 `not_executed`。
- [ ] A1 資料政策已定案：上游 `eegmmidb` 109 位、repo 目前僅 S001–S010；S001–S008 為 pilot／development、S009–S010 保留；S011+ 以預先註冊固定規則與 QC 選取目標 20 位（最低 10 位），完成治理上線前正式 Gate 為 `not_executed`；正式 holdout 僅用於最終評估，名稱限「同資料集 subject-independent final holdout」。
- [ ] 後續 A0／A1 change 只引用本 change 歸檔後的主規格，不複製第二份 contract／Gate 規格；主規格標明「A0／A1 尚未實作」；未完成 3.1（門檻凍結）與 3.2（S011+ 上架／QC）已移交 `add-eeg-model-trust-evaluation`，在本 change 只留移交紀錄。
- [ ] `openspec validate add-eeg-preprocessing-contract-and-model-trust --strict` 通過。
- [ ] 未修改 App 程式碼、未執行 Apply、未 commit、未改動既有 OpenSpec changes。
- [ ] `[使用者驗收]` 由使用者人工審閱後自行勾選，AI 不代勾；本 planning change 經確認後才建立 A0 實作 change。

### 1.2 A0 實作驗收（另開 `add-eeg-preprocessing-contract`，現在不執行）

| 面向 | 通過條件 |
| --- | --- |
| Schema | 必填欄位、未知欄位拒絕、版本不支援拒絕、operator 未知拒絕；`pipeline_steps` 順序驗證（filter 在 resample 前、epoch 在 normalization 前） |
| Canonical hash | 同一語意不同 key 順序／空白／NFC 等價字串得到相同 hash；精度量化與 `-0.0` 正規化可重現；`contract_sha256` 僅由 Python 單一 canonicalizer 產生 |
| 外部統計 | `stats_sha256` 與契約分離且被 bundle 綁定；只改統計或只改契約皆改變 bundle 身分 |
| 視窗語意 | 新契約 4 s @160 Hz = 640；MNE 641 轉換明確丟尾點；非整數樣本數拒絕；長度不符拒絕 |
| EA 參考與數值政策 | 預設 `reference → EA`；rank-deficient 預設 truncate；floor 僅明示；V／µV 尺度不變；所有 EA metadata 可追溯；Average Reference 降秩不被 floor 掩蓋（詳 §1.3） |
| EA 校準矩陣 | \(\bar{R}\) 只由指定校準段 float64 估計後凍結；記錄校準來源、`calibration_sha256`、`rbar_sha256`；評估資料不得參與；離線與線上共用同一矩陣；hash／範圍不符拒絕 |
| 統計與 Gate | 受試者層級多 seed 聚合、CI 有效性、四態互斥判定、門檻未 confirmed 一律 not_executed；pilot 只列 observations（詳 §2） |
| 標準化 | 四種 profile 的 train fit scope、凍結與推論不 fit 測試；per-trial 不當全域預設 |
| 事件時間 | 跨主機時鐘校正測試；late marker 不靜默丟棄；同 sample 多事件有明確 events／碰撞處理 |
| Parity | 同契約 causal chunked vs full stream 在容差內一致（A0 預設 `≤1e-3 µV`、特徵 `≤1e-4`）；zero-phase vs causal 報 `applicable=false` 而非失敗；契約不符部署／推論被拒絕（`CONTRACT_MISMATCH`） |
| Legacy | 既有 385 samples 模型／舊 job 仍可讀取、顯示並標 `legacy_unversioned`；不補造 contract／stats hash、approval、audit、CI、Gate metadata；不可用於新契約推論／A1 PASS；不提供自動遷移工具；既有 `EegAnalysisRecipe`、`recipe_sha256`、Run Manifest 行為不變 |
| E 對應 | 不新增／重構治理 schema；後續 A0 只補 `inventory-and-compatibility.md` §4 列出的 additive 欄位與事件；錯誤訊息不含原始樣本、PHI、secrets 或完整路徑；既有測試不回歸 |
| 規格歸屬 | A0 只引用主規格（本 change 歸檔後）；不複製或重寫 `PreprocessingContract` 規範，必要變更以 delta spec 回主規格 |

### 1.3 EA 數值政策測試案例（A0 必要）

| 案例 | 輸入／policy | 預期 |
| --- | --- | --- |
| Average Reference 降秩、預設 truncate | 合成 C 通道資料先 average reference，原始協方差有 1 個低於 `relative_eigen_floor` 的方向；`eigenvalue_policy=truncate` | `effective_rank` 在 policy 前計算 = C−1；`truncated_eigenvalue_count=1`、`floored_eigenvalue_count=0`；`raw_condition_number` 記錄（無界時為 null + `column_rank_deficient=true`）、`effective_condition_number` 依保留方向計算；輸出有限且可重現，無 NaN／Inf |
| 明示 floor | 同上，`eigenvalue_policy=floor` | `effective_rank` 仍 = C−1（不因 floor 增加）；`floored_eigenvalue_count=1`、`truncated_eigenvalue_count=0`；輸出有限；文件與報告不得稱已恢復秩 |
| floor vs truncate 區分 | 同一輸入分別 truncate 與 floor | 兩者輸出與 metadata 不同；truncated／floored count 與 condition number 可解釋；不得互換或混稱 |
| 校準段估計與凍結 | 指定校準段（不含評估／holdout）估計 \(\bar{R}\)，float64 | 記錄校準來源資料、`calibration_sha256`、`rbar_sha256`、`rbar_dtype=float64`、`rbar_frozen=true`；以評估資料替換／擾動不改變 `rbar_sha256`；缺校準來源或校準段含評估資料 → 拒絕 |
| 離線與線上共用 | 同一凍結 \(\bar{R}\) 用於離線評估與線上推論 | 兩者 `rbar_sha256` 相同且 float64；線上不得重新估計或載入不同矩陣；不符拒絕 |
| 特徵值與負值規則 | `covariance_estimator=center_sample`、`relative_eigen_floor=1e-6`、`relative_psd_tolerance=1e-9`；含容忍內負值與超出容忍負值／零 covariance | 容忍內負值視為數值誤差並記錄 `negative_eigenvalue_count` 與 `minimum_eigenvalue_before_policy`；超出容忍、`λ_max≤0` 或非有限 → 拒絕 |
| Metadata 序列化 | 同一 EA metadata 連續產生兩次 | canonical JSON 相同；`ea_metadata_version`、`ea_metadata_sha256` 完全相同；`raw`／`effective` condition number 分開 |
| 尺度不變 | 同一訊號以 V 與 µV（契約換算） | 等效對齊結果一致；不因固定絕對 eps 而失真 |
| 參考順序 | 契約指定 `EA → reference` | 僅在 `ea_before_reference_experimental` 明示政策下允許；報告標明順序，不與 `reference → EA` 混算 |
| 無效輸入 | 缺少 `eigenvalue_policy`／`reference_policy`／校準來源、非有限特徵值或 `relative_eigen_floor` 無效 | 結構化錯誤拒絕，不產生 NaN／Inf 或推測性 policy |

### 1.4 A0 Legacy 相容必要測試

- 舊模型沒有 contract hash → 仍能依 legacy 流程讀取、顯示與原語意評估。
- 舊模型不得取得新版 A1 `passed`。
- 新版模型缺少必要 contract hash → 拒絕進入嚴格管線。
- 新舊 preprocessing metadata 不得自動混用。
- legacy record 不得因新增欄位或預設值而被誤認為新版資料；不得回填 contract hash、approval、audit、CI、Gate metadata。

## 2. A1 Model Trust Gate

### 2.1 四態、門檻前置檢查與聚合

| 狀態 | 意義 |
| --- | --- |
| `passed` | 已執行，符合預先定義通過條件 |
| `failed` | 已執行，觸發失敗條件 |
| `inconclusive` | 已執行，但結果落在灰色區間／CI 跨越門檻 |
| `not_executed` | 未執行、缺資料、缺必要條件，或門檻尚未 confirmed |

- **正式 Gate 前置**：先檢查 `threshold_status == confirmed`。未 confirmed 時，正式 Gate 與正式檢查結果一律 `not_executed`（`reason=thresholds_not_confirmed`）；pilot 數值只列為 observations，不得產生正式 `passed`／`failed`／`inconclusive`。
- **已 confirmed 的聚合優先序**：
  1. 任一必要檢查 `failed` → 整體 `failed`
  2. 否則任一必要檢查 `not_executed`／資料不足 → 整體 `not_executed`
  3. 否則任一 `inconclusive` → 整體 `inconclusive`
  4. 全部必要檢查 `passed` → 整體 `passed`
- `inconclusive` MUST NOT 被視為 PASS，MUST NOT 與 `not_executed` 混為一談；UI 與報告分開標示。
- **多 seed 聚合與受試者單位**：每位受試者 i 先對 5 個固定 seeds 聚合（`metric_i = mean_s metric_{s,i}`；Channel ablation 為 `Δ_i = mean_s Δ_{s,i}`），再以受試者為獨立單位計算 mean／median 與 subject-level bootstrap 95% CI；seed-to-seed 變異（min／max／SD）另報，MUST NOT 把 seeds 當成獨立樣本或把 N 乘上 seed 數。
- **CI 有效性**：所有 CI 必須有限且來自同一估計對象，滿足 `L ≤ point estimate ≤ U`；`p`、`L`、`U`（或 subject mean／median／CI）必須使用相同的受試者層級估計流程；有效受試者數不足、CI 反向／不含點估計／非有限或其他無效統計 → `not_executed`（`invalid_statistics`／`insufficient_subjects`），不得進入四態 PASS／FAILED／INCONCLUSIVE 判定。
- 判決邏輯只由單一共用實作執行，不得由 UI／報表各自重算一套門檻。
- 數值門檻維持 `provisional`，待 pilot／baseline 與人工確認後才凍結為 `confirmed`；不得事後依結果調整，不得手動覆寫，重跑產生新報告並保留舊報告。

### 2.2 可先凍結的實驗程序與資料政策

| 程序 | 定案內容 |
| --- | --- |
| 受試者單位 | 所有評估以 subject 為單位；同一受試者不可同時出現在 train 與評估 fold |
| 資料規模事實 | 上游 PhysioNet `eegmmidb@1.0.0` 共 **109 位**受試者（64 通道、160 Hz）；repo 目前 manifest／approval／下載僅 **S001–S010**（60 檔），兩者分開描述 |
| Pilot／development | S001–S008 僅作 pilot／development（8-fold LOSO 與流程測試）；S009–S010 保留、不參與調參，但不足以作正式 final holdout |
| 正式 final holdout 選取與使用 | 自 **S011+** 依**預先註冊固定規則**選取（例如 S011 起升冪取前 20 位通過 QC 者）；目標 **20 位**、最低 **10 位**；規則、QC 標準與排除條件須先固定，不可依模型在 S011+ 的表現挑選或替換。使用鎖定順序：固定規則／QC／排除名單 → 完成下載／hash／manifest／approval／lockfile／QC → 凍結 model／preprocessing contract／evaluation protocol → 才執行正式 final evaluation。結果揭露後不得用同一批 holdout 調參並宣稱獨立測試；需另取新 holdout。名稱限「同資料集 subject-independent final holdout」，不得稱 external validation |
| QC 項目 | 160 Hz、64 通道、通道名稱／順序、單位可對應契約、T1/T2 事件標記存在且可解析、檔案完整性／SHA-256、受試者不重複且未參與開發 |
| 排除紀錄 | S088、S092、S100 等僅為待 QC 確認例子，不得作永久黑名單；排除須記錄原因與證據、QC 規則版本、執行日期、排除前後受試者數量；不得依模型表現排除 |
| 治理上線 | S011+ 須經既有 governance 更新 manifest／approval／lockfile 並下載驗證；確認 ODC-By-1.0 attribution 義務與 `approved_for` 範圍（可下載不等於可重新散布；維持 `redistribution=false`／`remote_transfer=false`）；完成前正式 A1 Gate 為 `not_executed` |
| 最低 development 資料量 | 至少 5 位 development subjects、每位至少 2 recordings、每位每類至少 10 個有效 trials；僅為最低完整性，不代表統計充分 |
| 重複實驗 | 至少 5 個固定 seeds（例如 42–46）；5 seeds 是模型重複實驗，不等於 5 位獨立受試者 |
| 信賴區間 | 1000 次固定 seed 的 subject-level bootstrap 95% CI，回報每受試者 min／median／max；bootstrap 不增加原始受試者數 |
| 外部資料 | 通過既有 governance gate 與標註定義審查；未核准不得下載／納入，記 `not_executed` |

### 2.2.1 外部 EEG 資料集評估清單

| # | 檢查項目 | 判定 |
| --- | --- | --- |
| 1 | 資料集是否允許研究與模型訓練（license／approval／attribution） | 未核准或用途不符 → 不採用；正式 Gate `not_executed` |
| 2 | 是否能取得至少 10 位未參與開發的獨立受試者（目標 20 位） | 不足 → 正式 Gate `not_executed`；不得降低人數 |
| 3 | 取樣率、通道數／順序、單位是否能對應契約 | 不一致且無契約明示重取樣規則 → 排除或 `not_executed` |
| 4 | 任務標籤／事件是否與現有模型任務一致 | 事件定義／標籤不相容 → 不採用或另案 |
| 5 | 是否存在資料洩漏、受試者重複、run 重疊 | 有疑慮 → 排除並記錄證據；不得用於正式 holdout |

### 2.3 數值門檻（provisional；待 baseline／pilot 與人工確認凍結）

| 檢查 | PASS | FAILED | INCONCLUSIVE | NOT_EXECUTED | 備註 |
| --- | --- | --- | --- | --- | --- |
| 契約與模型綁定 | 有效 `contract_sha256`、`stats_sha256`（若有）、checkpoint／source hash、shape／channel 一致 | 契約 hash／stats hash／checkpoint 不符或完整性驗證失敗 | — | 無有效契約、legacy_unversioned、無法載入 | Legacy 僅唯讀顯示，不回填 metadata、不得 A1 PASS |
| 主要效能（subject-wise LOSO，K 類 chance = 1/K） | balanced accuracy（各類 recall 平均，受試者層級先平均 seeds）平均 ≥ `c+0.15`（2 類 0.65；4 類 0.40）、macro F1（各類 F1 平均）平均 ≥ `c+0.10`（2 類 0.60；4 類 0.35）、balanced accuracy 95% CI 下界 > `c+0.05`（2 類 0.55） | 有足夠資料完成評估但任一條件未達 | —（未另行定義灰色區間） | 少於 5 位 development subjects、每位 <2 recordings、每類 <10 有效 trials、無契約或無效統計 | provisional；須先定義基準模型與評估指標，pilot／baseline 後人工確認；seeds 為重複訓練，變異另報 |
| Channel ablation（Fp1/Fp2/AF3/AF4/F7/F8/T7/T8） | 每位受試者先平均 seeds 得 `Δ_i = mean_s(full BA_{s,i} − ablated BA_{s,i})`；subject mean Δ ≤ 0.10 **且** subject-level bootstrap 95% CI 上界 U ≤ 0.15 | subject mean Δ ≥ 0.20 **或** subject-level CI 下界 L > 0.15 | 已執行但不符合 PASS／FAILED（例如 mean 0.12、CI [0.08, 0.18]） | 缺少必要電極／無可比對 ablations／無效統計 | provisional；以受試者平均／CI 判定，不只看單人；Δ 下降也可能反映使用真實通道 |
| 頻段壓力測試：>40 Hz（**保留 60 Hz notch**）與 <4 Hz（由 raw 重新開始） | 每頻段以受試者層級 `p`（先平均 seeds）≤ `c+0.10` 且 subject-level CI 上界 `U ≤ c+0.15`（2 類 p ≤ 0.60、U ≤ 0.65） | `p ≥ c+0.20` **或** subject-level CI 下界 `L > c+0.10`（2 類 p ≥ 0.70 或 L > 0.60） | 已執行但不符合 PASS／FAILED（例如 p=0.65、CI [0.58, 0.70]） | 無 raw、缺濾波參數、無法重做濾波、無契約、無效統計 | provisional；跳過原常規 bandpass；>40 Hz 保留 60 Hz notch；多頻段依 failed→not_executed→inconclusive→passed 聚合 |
| 資料充足性 | ≥5 位 development subjects、每位 ≥2 recordings、每類 ≥10 有效 trials、5 seeds、1000 次 subject-level bootstrap | — | — | 未達任何最低資料條件 | 最低完整性 ≠ 統計充分 |
| Pilot／S011+ 正式切分 | pilot 僅 S001–S008；正式 holdout S011+ 依預先註冊規則取 ≥10 位通過 QC 且完成治理上線 | 以保留受試者調參、依表現挑選／替換 holdout、重用 holdout、取樣率不符而未處理 → 違規拒絕 | — | S011+ 尚未完成 QC／核准／下載，或少於 10 位；無核准外部資料 | 正式 Gate 在 S011+ 就緒與門檻 confirmed 前不得 `passed` |

### 2.4 壓力測試上界與理由（provisional）

| 數值（K 類 chance c = 1/K） | 提議值（2 類範例） | 理由 |
| --- | --- | --- |
| PASS 點估計上界：`c + 0.10` | ≤ 0.60 | 要求模型在已去 60 Hz 的純高頻（EMG 為主）或純低頻（EOG／漂移）上接近隨機 |
| PASS CI 上界：`c + 0.15` | ≤ 0.65 | 小樣本 CI 寬；要求 CI 上界也受控，避免「點估計低但其實可能很高」被誤判安全 |
| FAILED 來源：`p ≥ c + 0.20` 或 `L > c + 0.10` | ≥ 0.70 或 L > 0.60 | 點估計極高或 CI 下界明確高於 `c+0.10` 即為明顯超標；與 PASS 互斥（PASS 要求 p ≤ c+0.10 且 CI 有效包含 p；FAILED 要求 L > c+0.10 或 p ≥ c+0.20） |
| 其餘已執行結果 | — | 落在 PASS 與 FAILED 之間 → `inconclusive`（不通過、需人工複查） |
| 60 Hz notch | 強制保留 | >40 Hz 高通若保留工頻，高分可能只是學到電源線而非肌電 |
| 由 raw 跳過常規 bandpass | 強制 | 在已 1–40 Hz 帶通資料上做 >40 Hz 高通會濾空，測不出捷徑 |

上述數值維持 provisional，需以 pilot／baseline 實際變異與樣本量確認（尤其 CI 寬度）；確認後凍結為 confirmed，不得事後調整。`p`、`L`、`U` MUST 使用同一受試者層級估計對象（每位受試者先平均 seeds，再以受試者為單位 bootstrap；CI 必須有限且包含點估計）。

### 2.5 報告必要欄位

- `contract_sha256`、`stats_sha256`、source／checkpoint hash、模型版本／class order。
- dataset／version、**pilot／development 與 S011+ final holdout 分列的 split 清單與 hash**、QC 規則版本／排除紀錄、seeds、CI 方法與 seed、環境版本。
- 每個檢查：檢查 ID、四態 status、metric、CI、threshold、`threshold_status`、reason code、輸入資料 hash、耗時／時間。
- EA metadata（若契約啟用 EA）：`eigenvalue_policy`、`relative_eigen_floor`、`relative_psd_tolerance`、`effective_rank`、`truncated_eigenvalue_count`、`floored_eigenvalue_count`、`negative_eigenvalue_count`、`raw_condition_number`、`effective_condition_number`、`reference_policy`、`calibration_sha256`、`rbar_sha256`、`rbar_dtype=float64`、`rbar_frozen=true`、`ea_metadata_version`、`ea_metadata_sha256`。
- `threshold_policy_version`／hash；pilot 與正式報告分開，pilot observations 不冒充正式狀態。
- 明確標示「研究／模型設計參考，非臨床診斷」；`failed`／`inconclusive`／`not_executed`／`provisional` 不得被 UI 隱藏或重新命名。

### 2.6 A1 實作驗收（另開 `add-eeg-model-trust-evaluation`）

- 四態、門檻前置檢查、聚合優先序與報告欄位寫入且不可變；`provisional` 期間正式 Gate 一律 `not_executed`，pilot 只列 observations。
- 合成測試覆蓋 §2.8 全部邊界案例：PASS、FAILED、INCONCLUSIVE、NOT_EXECUTED、灰色區間、CI 邊界、無效 CI、門檻未 confirmed、聚合優先序、手動覆寫被拒。
- 由 raw（非已帶通資料）重做壓力測試的測試、保留 60 Hz notch 的測試與被跳過步驟紀錄；FAILED 條件為 `p ≥ c+0.20` 或 `L > c+0.10`。
- Channel ablation 有每受試者 Δ、subject mean／median／CI 與四態邊界測試；不得以單一受試者或 pooled 判定。
- S011+ 預先註冊選取規則、QC 與排除紀錄、取樣率／通道／事件檢查、最少 10 位（目標 20）及治理上線測試；不足或未上線時正式 A1 為 `not_executed`；新增 holdout 使用鎖定順序、結果揭露後重用違規、以及「同資料集 subject-independent final holdout」命名測試。
- 統計一致性測試：每位受試者先平均 5 seeds 再 subject-level bootstrap；驗證 N 不乘 seed 數、seed 變異另報、CI 無效／不含點估計／受試者不足時為 `not_executed`；Channel ablation 以 `Δ_i` 而非單一 trial 計算。
- 對 legacy 模型送出 A1 的結果不可 `passed`，且不提供遷移工具／不回填 metadata。
- 報表 UI 區分四態、pilot／正式與 provisional 標示、顯示研究用途聲明；後端 API 沿用既有認證與不可變報告邊界。

### 2.7 統計限制（不得忽略）

- 5 個 seeds 是模型訓練重複實驗，不是 5 位獨立受試者；1000 次 bootstrap 不增加原始受試者數。
- 單一受試者約 45 trials 的變異很大；不得以單一受試者結果或 pooled accuracy 判定模型可信度。
- Channel ablation 效能下降可能反映模型確實使用該通道的真實神經訊號，不一定代表依賴偽影；需與其他證據與人工判讀一起看。
- 頻段壓力測試區分「對干擾的敏感度」與「是否依賴偽影」：低分不自動證明模型安全，高分則是明確警訊。
- 正式 final holdout 一旦使用即不得再參與任何模型或門檻抉擇，否則失去獨立性。
- `inconclusive` 是需要更多資料或人工複查的狀態，不得計入通過率或與 `not_executed` 合併。

### 2.8 四態 Gate 邊界案例測試表

> 以下 subject mean／CI 均指：每位受試者先平均固定 5 個 seeds 的指標（Channel ablation 為 `Δ_i = mean_s Δ_{s,i}`），再以受試者為單位計算 mean／median 與 subject-level bootstrap 95% CI；CI 須有限且包含點估計，否則 `not_executed`（`invalid_statistics`）。

#### Channel ablation（provisional：PASS mean ≤ 0.10 且 U ≤ 0.15；FAILED mean ≥ 0.20 或 L > 0.15）

| 案例 | subject mean Δ | 95% CI [L,U] | 判定 | 理由 |
| --- | --- | --- | --- | --- |
| 缺電極 | — | — | `not_executed` | 缺少 Fp1/Fp2/… 必要電極或無 ablations |
| PASS 邊界內 | 0.09 | [0.06, 0.14] | `passed` | mean ≤ 0.10 且 U ≤ 0.15；FAILED 條件不成立 |
| 灰色區間 | 0.12 | [0.08, 0.18] | `inconclusive` | 不符合 PASS（U>0.15）也不符合 FAILED（mean<0.20、L≤0.15） |
| 邊界 PASS | 0.10 | [0.05, 0.15] | `passed` | 等號符合 PASS 條件；FAILED 不成立 |
| FAILED（mean） | 0.21 | [0.16, 0.26] | `failed` | mean ≥ 0.20；同時 L > 0.15 |
| FAILED（CI 下界） | 0.18 | [0.16, 0.22] | `failed` | mean < 0.20，但 L=0.16 > 0.15 |
| CI 邊界 | 0.15 | [0.15, 0.20] | `inconclusive` | PASS 不成立；FAILED 需要 L>0.15（L 等於 0.15 不觸發） |
| 無效 CI | 0.12 | [0.18, 0.10] 或 NaN | `not_executed` | `invalid_statistics`；CI 無效不判定通過或失敗 |

#### Frequency stress test（provisional，2 類 c=0.50：PASS p ≤ 0.60 且 U ≤ 0.65；FAILED p ≥ 0.70 或 L > 0.60）

| 案例 | p | 95% CI [L,U] | 判定 | 理由 |
| --- | --- | --- | --- | --- |
| 缺 raw／契約 | — | — | `not_executed` | 無法從 raw 重做或缺少濾波參數 |
| PASS | 0.58 | [0.53, 0.64] | `passed` | p ≤ 0.60 且 U ≤ 0.65；FAILED 不成立 |
| PASS 邊界 | 0.60 | [0.55, 0.65] | `passed` | 等號符合 PASS；L=0.55 不 > 0.60 |
| 灰色區間 | 0.65 | [0.58, 0.70] | `inconclusive` | PASS 不成立（p/U 超標）；FAILED 不成立（p<0.70、L≤0.60） |
| FAILED（CI 下界） | 0.62 | [0.61, 0.64] | `failed` | L=0.61 > 0.60；PASS 因 p>0.60 不成立 |
| FAILED（點估計） | 0.70 | [0.65, 0.75] | `failed` | p ≥ 0.70 |
| FAILED（點估計、遠離） | 0.72 | [0.66, 0.78] | `failed` | p ≥ 0.70；L>0.60 |
| CI 不包含點估計／反向 | 0.58 | [0.61, 0.64] 或 L>U | `not_executed` | `invalid_statistics`；避免條件重疊或誤判 |
| 輕微超標 | 0.60 | [0.55, 0.66] | `inconclusive` | U=0.66 > 0.65；FAILED 不成立（p<0.70、L≤0.60） |

#### 多頻段與整體 Gate 聚合

| 情境 | 輸入 | 整體結果 | 理由 |
| --- | --- | --- | --- |
| 門檻未 confirmed + 數值本應 failed | threshold_status=provisional；stress p=0.72 | `not_executed` | 前置檢查優先；pilot 只列 observation，不產生正式 failed／passed／inconclusive |
| 已 confirmed：failed + not_executed | 一頻段 failed；另一頻段缺 raw | `failed` | 聚合優先序：failed 優先 |
| 已 confirmed：inconclusive + not_executed | 一頻段 inconclusive；另一缺 raw | `not_executed` | 無 failed；not_executed 優先於 inconclusive |
| 已 confirmed：passed + inconclusive | 一頻段 pass；另一 inconclusive | `inconclusive` | 無 failed／not_executed，但未全部 pass；不可標 passed |
| 已 confirmed：全部 passed | 兩頻段 pass；所有必要檢查 pass | `passed` | 全部通過且門檻 confirmed |
| 已 confirmed：inconclusive 不是 passed | 任一必要檢查 inconclusive | `inconclusive` | 不得當 PASS；UI 單獨顯示 |

## 3. 風險清單

| 風險 | 影響 | 可能性 | 緩解 |
| --- | --- | --- | --- |
| Legacy 模型／紀錄被誤當新契約或補造 metadata | 錯誤推論、虛假可重現性、審計失真 | 中 | 明確 `legacy_unversioned`、唯讀、拒絕新契約推論；不回填 contract／stats hash、approval、audit、CI、Gate；本階段不做遷移工具 |
| MNE 端點造成 641／640／385 混淆 | 形狀拒絕或切片錯位 | 高 | 契約 `n_times` 與 `[tmin,tmax)`；A0 切片與轉換測試；報表記錄長度 |
| EA 絕對 `eps` 蓋過 V 單位協方差 | EA 實質無效、跨受試者效果不彰 | 高 | `relative_eigen_floor` 相對最大特徵值；V／µV 尺度不變測試 |
| EA `floor` 掩蓋 Average Reference 降秩 | 放大不存在方向、錯誤白化 | 高 | rank-deficient 預設 `truncate`；`effective_rank` policy 前計算；truncate／floored count 分開；raw／effective condition number 分開；測試降秩 |
| 程式自行調整 reference／EA 順序或把 truncate 改 floor | 研究間不可比、再現失敗 | 中 | 契約明示 `reference_policy`／`eigenvalue_policy`、拒絕缺政策；報告記錄 |
| Parity 被誤解為所有濾波器數值相同 | 錯誤測試或錯誤部署 | 高 | 同契約 causal parity；zero-phase vs causal 報 `applicable=false`；不符契約拒絕部署 |
| 訓練用 zero-phase、線上用 causal 造成 skew | 線上掉點且難察覺 | 高 | 模型 bundle 綁定契約；線上部署需 causal 訓練契約；遷移指南 |
| 校準資料與線上管線不一致（EA／Z-score） | 微調無效或更差 | 高 | 共用 contract runner；A0／A1 測試校準路徑；禁止各自實作 |
| EA \(\bar{R}\) 由評估／holdout 資料參與估計或離線／線上各自重估 | 資料洩漏、特徵不一致、報告不可重現 | 高 | 契約 v1 限定 \(\bar{R}\) 只由指定校準段 float64 估計後凍結；記錄 `calibration_sha256`／`rbar_sha256`；評估資料不得參與；離線／線上共用同一矩陣；不符拒絕 |
| 多 seed 當獨立樣本或 CI 無效 | 信賴區間過窄、虛高有效樣本數 | 高 | 每位受試者先平均 seeds 再 subject-level bootstrap；seed 變異另報；CI 必須有限且包含點估計；無效統計／受試者不足記 not_executed |
| Final holdout 結果揭露後反覆調參或錯稱 external validation | 失去獨立性、對外宣稱不實 | 高 | 固定使用鎖定順序；揭露後重用即失效並要求新 holdout；同資料集只稱「同資料集 subject-independent final holdout」 |
| 誤將 ODC-By-1.0 可下載當可重新散布／忽略 attribution | 合規風險 | 中 | 沿用既有 governance approval；標示 attribution 義務；維持 `redistribution=false`／`remote_transfer=false`，不把可下載等同可散布 |
| A1 PASS／FAILED 重疊或把 inconclusive 當通過 | 判定不可信、錯誤宣稱 | 高 | 四態互斥邊界；§2.8 邊界測試；門檻未 confirmed 一律 not_executed；inconclusive 獨立且不算通過、不與 not_executed 混用 |
| 頻段壓力測試在已帶通資料上做，或漏掉 60 Hz notch | 誤判通過或把工頻當肌電捷徑 | 高 | 從 raw 開始、跳過常規 bandpass、>40 Hz 保留 60 Hz notch、FAILED 維持 `L > c+0.10`；測試鎖定 |
| 誤以為 repo 的 eegmmidb 只有 10 位；或未確認上游 109 位 | 錯誤規劃資料來源、重複找資料集 | 中 | 文件分開記錄「上游 109 位」與「repo 目前 S001–S010」；S011+ 正式 holdout 需治理上線 |
| S011+ 選取偏差或永久黑名單 | holdout 不獨立、結果偏誤 | 高 | 先註冊固定選取規則／QC／排除條件再看表現；S088 等僅為 QC 例子；排除記錄原因證據、規則版本、日期與前後數量 |
| 正式 final holdout 不足 10 位或取樣率／事件不一致 | 正式 A1 無法成立或泛化結論不穩 | 高 | 目標 20 位、最低 10 位；QC 檢查 160 Hz／64 通道／T1-T2；不足或未上線為 `not_executed` |
| 小樣本／pilot 結果被當正式結論 | 錯誤模型結論、重複驗收偏誤 | 高 | 分 pilot／formal；最低資料量僅完整性；subject-level bootstrap CI；5 seeds ≠ 5 位受試者；bootstrap 不加人 |
| 以 test／final holdout 調參或重用 | 資料汙染、虛高驗收 | 中 | 隔離與 split hash；重用測試／違規拒絕；A1 只用 development／pilot |
| 數值門檻過早凍結或事後調整 | 過嚴全 FAILED／INCONCLUSIVE 或假通過 | 中 | 程序先凍結、數值 provisional 待 baseline／pilot + 人工確認；threshold status／version／hash 記錄；不得事後改 |
| Channel ablation 被過度解讀為作弊 | 誤刪有用特徵或錯誤結論 | 中 | 以受試者平均／CI 判定、要求人工檢視；結合頻段測試與 A2 可解釋性 |
| 跨主機 LSL 時鐘未同步、late marker 遺失 | 事件錯位、ERP 研究失真 | 中 | 契約 timebase、`time_correction()`／`proc_clocksync`、late marker 表／計數 |
| E 欄位缺口被誤認為已具備 | 無法追溯或誤稱有 audit／CI／Gate | 高 | 依 `inventory-and-compatibility.md` §4 對應表與缺口，A0／A1 additive 補齊；不重構治理 |
| E 範圍膨脹成完整治理實作 | 拖慢 A0／A1、增加風險 | 中 | 本階段僅定義欄位與責任邊界；E 實作另案 |
| 未授權外部資料被下載或引用 | 合規／治理違規 | 中 | 授權 gate；未核准一律 not_executed／拒絕；不納入 fixture |
| Canonicalization 跨語言不一致 | 契約 hash 不可重現 | 中 | 單一 Python canonicalizer；精度／排序／版本規則；測試向量鎖定 |
| 後續實作改變舊 Recipe／舊 Run 語意 | 歷史不可重現、舊報告失效 | 中 | 新契約獨立；legacy 唯讀；回歸測試既有 `recipe_sha256`／manifest／容差 |
| 後續 A0／A1 change 複製兩份規格 | 規範漂移、行為不一致 | 中 | 本 change 歸檔後為主規格來源；A0／A1 只引用，變更以 delta spec 回主規格 |
| A0 被 A1 資料／門檻阻塞 | 進度不必要停滯 | 低—中 | A0 只依賴契約與驗收設計，不需等 S011+ 下載或 A1 門檻凍結；A1 正式 Gate 維持 not_executed |

## 4. 已決議與待確認事項

### 4.1 已決議（本輪）

- A1 Gate 採四態 `passed／failed／inconclusive／not_executed`；正式 Gate 先檢查 `threshold_status=confirmed`，未確認一律 `not_executed`；確認後聚合 `failed → not_executed → inconclusive → passed`；`inconclusive` 不當 PASS、不與 `not_executed` 混用。
- Channel ablation：PASS mean≤0.10 且 U≤0.15；FAILED mean≥0.20 或 L>0.15；其餘已執行為 inconclusive；缺資料 not_executed；以 subject mean／CI 判定，門檻 provisional。
- Frequency stress test：從 raw、跳過常規 bandpass、>40 Hz 保留 60 Hz notch；PASS p≤c+0.10 且 U≤c+0.15；FAILED p≥c+0.20 或 L>c+0.10；其餘已執行 inconclusive；缺資料或無效 CI not_executed；門檻 provisional。
- 資料切分：上游 eegmmidb 109 位、repo 目前 S001–S010；S001–S008 為 pilot／development；S009–S010 保留；S011+ 以預先註冊固定規則選取（目標 20、最低 10）並經 QC／治理上線後才能正式評估；S088、S092、S100 等僅列 QC 例子，不永久排除；排除須記錄原因證據、QC 規則版本、日期與前後數量；正式 holdout 只稱「同資料集 subject-independent final holdout」，結果揭露後不得重用調參。
- EA 數值政策：預設 `reference → EA`；rank-deficient covariance 預設 `eigenvalue_policy=truncate`；`floor` 僅明示數值穩定且不恢復秩；`effective_rank` 在 policy 前計算；truncated／floored count、raw／effective condition number、`relative_psd_tolerance`、negative eigenvalue 處理、metadata canonical 序列化與 hash 全部記錄與測試；**契約 v1 的 \(\bar{R}\) 只由指定校準段以 float64 估計後凍結，記錄 `calibration_sha256`／`rbar_sha256`／來源資料，評估資料不得參與，離線與線上共用同一矩陣**。
- 統計規則：受試者為獨立單位；每位受試者先平均 5 seeds 再 subject-level bootstrap；seed 變異另報；所有 CI 必須有限且包含點估計；無效統計或受試者不足為 `not_executed`。
- Legacy 385 samples：保留顯示與 `legacy_unversioned`、唯讀；本階段不做遷移工具；legacy 紀錄不回填 contract hash、approval、audit、CI 或 Gate metadata，新欄位只由新流程產生，不自動取得 A1 資格。
- E：additive extension、不重構既有 Governance／Snapshot／Audit／Evaluation Center；ODC-By-1.0 attribution 義務維持，不把可下載等同可重新散布。
- 規格歸屬：本 planning change 歸檔後併入主規格並標明「A0／A1 尚未實作」；後續 A0（`add-eeg-preprocessing-contract`）與 A1（`add-eeg-model-trust-evaluation`）只引用主規格，不複製第二份。
- 任務移交：A1 數值門檻凍結（3.1）與 S011+ 上架／QC（3.2）移交 `add-eeg-model-trust-evaluation`，本 change 只保留移交紀錄，不標成完成。

### 4.2 已移交後續 A1 change（不屬於本 change，不可標成完成）

1. **A1 數值門檻凍結**：目前全部維持 provisional；待 pilot／baseline 結果後由人工確認是否凍結。確認前正式 Gate 一律 `not_executed`。
2. **S011+ 正式 holdout 上線**：需實際依預先註冊規則選取（目標 20、最低 10）、執行 QC、更新 manifest／approval／lockfile 並下載驗證；完成前正式 A1 不得 `passed`。A1 可先做 pilot／流程測試。

> A0 啟動：本 planning change 經使用者審閱並由使用者勾選 6.1 後，才建立 `add-eeg-preprocessing-contract`；A0 不需等 S011+ 下載或 A1 門檻凍結。
