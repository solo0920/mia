# 下一步方案：A0 PreprocessingContract → A1 Model Trust

本文件回應 2026-12-22 的程式碼審閱意見，將「文件範例修正」與「下一步實作順序」整理成可執行的方案。**第一階段只做文件／規格／現況盤點與相容性評估，不修改 App 程式碼。**

## 1. 審閱意見處理

| 審閱意見 | 判定 | 文件修正／契約動作 |
| --- | --- | --- |
| EA 的 `eps=1e-6` 在 MNE 電壓單位（V）下遠大於協方差（約 1e-10），正則項蓋過訊號 | 正確 | `04` 改為依 trace／特徵值尺度相對正則化；`07` 契約明定單位與 EA 正則化政策 |
| MNE `tmin=0, tmax=4` 預設包含端點 → 641 點，線上／Parquet 視窗為 640 點 | 正確 | `02`、`04`、`07` 明定 MNE 端點語意與精確 `n_times`；契約必須包含 `tmin/tmax/n_times/端點是否包含` |
| EEG 為 LSL 遠端時間戳、事件用本機 `local_clock()`，跨主機需 `time_correction()`／`proc_clocksync`；晚到 marker 可能被默默丟棄 | 正確 | `03` 加入時鐘域轉換與 late marker 明確政策；契約加入 marker 時間基準 |
| FastAPI WebSocket 路由讀不到 worker 區域變數 `recorder` | 正確（參考範例 bug） | 文件改為共享服務／有界 queue 注入；不在路由直接引用 worker 局部變數 |
| 線上用到 EA 並移除 Z-score，但校準資料只做 Z-score、未做 EA | 正確 | `04` 明定校準資料、訓練、線上推論共用同一 `PreprocessingContract` 與轉換管線 |
| 頻段壓力測試若在已 1–40 Hz 帶通的資料上再做 >40 Hz 高通，無法測出肌電捷徑 | 正確 | `02` 改為「由 raw 重新開始」執行高通／低通壓力測試 |
| Average Reference 後再做 EA，協方差矩陣缺秩（≤ C−1） | 正確（第二、三輪決議：預設固定先 reference 再 EA；rank-deficient 預設 `truncate`，`floor` 僅明示數值穩定且不恢復秩；`effective_rank` 於 policy 前計算並記錄 truncated／floored count、raw／effective condition numbers；`EA → reference` 僅實驗比較） | `01`、`04`、`07` 加入參考順序與 rank-aware 降秩政策；程式不得自行調整順序 |
| 參考範例只有單一受試者、約 45 trials、validation 約 9 筆，準確率沒有統計代表性 | 正確 | `02` 加入小樣本警語；`07` A1 要求 LOSO／多 seed／信賴區間，不以單次高分做結論 |
| 第一段程式碼混入 UI 文字（如 `Jump to latest ↓`） | 本目錄文件未抄入該文字；後續附錄程式碼時需清理 | README 已標示所有參考程式碼皆為概念示例、未驗證；新程式碼範例需經測試或標「未驗證」 |

## 2. 方案順序決策

參考兩份意見後，建議主線如下：

```text
A0（PreprocessingContract；只做規格／盤點／相容性）
  → A1（Model Trust Gate：真實可信度驗證）
  → A2（Interpretability：topomap / Haufe / IG）
  → B1（離線分析：品質報告、壞通道、montage/reference、resample、epochs）
  → B2（進階去噪：ICA/ASR/回歸等，視需求另案）
  → C（即時 causal DSP/LSL/binary）
  → D（ONNX 推論、Parquet 錄製、校準、熱重載）
```

- **若目標是「可信的離線模型結果」**：採上述 A0 → A1 → A2 → B1，E（治理／lineage）可並行。
- **若目標是「能接腦波帽的即時示範」**：完成 A0 後可切到 C 的最小切片（stateful causal filter + ring buffer + mock LSL），再接 D；不可跳過 A0 直接做推論。
- **B2（ICA/ASR 等）與整個 D** 建議延後，等 A0/A1 與 C 的契約與測試穩定後再評估。
- **E** 不需等待，可先補模型／前處理 bundle 的 lineage、audit、model card 與不可變評估邊界。

建議建立一個規劃型 OpenSpec change：`add-eeg-preprocessing-contract-and-model-trust`。第一階段只產出 proposal／design／specs／tasks 與現況盤點，不修改 App。確認契約後再拆成 `add-eeg-preprocessing-contract`（A0 實作）與 `add-eeg-model-trust-evaluation`（A1 實作），避免單一 change 過大。

## 3. 分階段工作與 Gate

| 階段 | 範圍 | 產出 | Gate／驗收 |
| --- | --- | --- | --- |
| **Phase 0（規格）** | 現況盤點、PreprocessingContract v1 schema、相容性評估、legacy 模型處理政策、測試矩陣 | proposal／design／spec／tasks；不寫 App 程式碼 | 契約欄位、單位、視窗語意、順序、錯誤碼與 range 定義經確認 |
| **A0（契約實作）** | 契約型別與 canonical hash、訓練／驗收 metadata 寫入與讀取、legacy 唯讀相容（不做遷移工具）、前處理管線集中化、測試 | 契約模組、metadata 版本、parity tests、文件 | 同一訊號離線／線上可重現；錯單位／通道順序／視窗點數被拒絕；舊 job 可讀且不可默默部署 |
| **A1（信任驗證）** | 由 raw 出發的 channel ablation、頻段壓力測試、LOSO／多 seed、每受試者指標、CI、報表 UI | 驗收報告與 UI、gate 判定 | 能以合成＋自有資料重現；單一受試者高分不被當成結論；報告標研究用途 |
| **A2（可解釋性）** | 空間濾波器 topomap、Haufe 活化模式、IG 單筆歸因、通道座標對齊驗證 | 可解釋性 tab、匯出 JSON／圖 | 缺座標／順序不符明確報錯；結果可重現、唯讀 |
| **B1（離線分析基礎）** | 共用通道品質報告、壞通道標記、可選內插、montage／bipolar／參考、resample、epochs、比較報告 | 新 operator／Manifest／audit／UI | 數值容差、preview vs run、FIF 往返、staging／復原／治理測試通過 |
| **C（即時，分支）** | Stateful causal filter、ring buffer、mock LSL、二進位封包 | 可測試即時切片 | stateful 與整段濾波一致；暖機／gap 重置；安全測試通過 |
| **B2／D（延後）** | ICA／ASR／回歸、ONNX Runtime、Parquet、marker、校準、熱重載 | 依各自 change | 不在第一階段承諾 |

## 4. PreprocessingContract v1 必須欄位

契約以 canonical JSON 序列化並計算 SHA-256，存入模型 metadata、驗收報告、推論紀錄與錄製 session 標頭；順序必須是實際套用順序。

| 群組 | 欄位（必要／可選） | 規則 |
| --- | --- | --- |
| 版本 | `schema_version`、`contract_id`、`pipeline_steps` | 固定字串／有序步驟清單；未知 operator 拒絕 |
| 單位 | `unit`（`uV`／`V`）、`conversion` | 建議契約內部明確使用 `uV`，並記錄來源換算係數（MNE 預設 V、×1e6 → µV）；禁止隱性換算 |
| 取樣與通道 | `sampling_rate_hz`、`channel_names`（有序）、`channel_count` | 通道名稱與順序必須與模型輸入一致；不能只存數量 |
| 參考／Montage | `reference`（type、target channels）、`montage`、`bad_channel_policy` | 預設固定 `reference → EA`；rank-deficient 預設 `truncate`（`relative_eigen_floor` 門檻），`floor` 僅明示數值穩定；`EA → reference` 僅明示實驗比較，程式不得自行調整 |
| 濾波器 | `filters[]`：`stage`、`kind`（notch/bandpass/highpass/lowpass）、`family`（fir/iir）、`phase`（zero/causal）、`design`、cutoff、`order`、`q`、`padding`／初始狀態、`warmup_sec` | 離線 `fir + zero` 與線上 `iir_sos + causal` 不可被視為同一契約；若用於部署需明確對齊 |
| 重取樣 | `resample_hz`、抗混疊濾波、方法 | 濾波與重取樣順序固定並記錄 |
| Epoch／視窗 | `tmin_sec`、`tmax_sec`、`n_times`、`endpoint_inclusive`（MNE 預設 true）、`stride_sec`、`baseline`、邊界 policy | **MNE `tmin/tmax` 包含端點**（例：0–4 s @160 Hz = 641；0.5–3.5 s @128 Hz = 385）；線上 ring buffer `4 s @160 Hz = 640`。必須明確聲明端點與精確 `n_times`，禁止只寫秒數 |
| 標準化 | `normalization.profile`（`none`／`per_trial_zscore`／`frozen_train_zscore`／`robust_scaler`）、統計方式、fit scope、凍結統計值／hash | 不同任務可選不同 profile；不得把 per-trial z-score 當成全任務預設；統計只由 train split fit |
| 空間對齊 | `ea.enabled`、`ea.order`、`ea.eigenvalue_policy`（預設 truncate）、`ea.relative_eigen_floor`（v1 預設 1e-6）、`ea.relative_psd_tolerance`（1e-9）、`ea.calibration_source`、`ea.rbar_sha256`、`ea.calibration_sha256`、`ea.rbar_dtype=float64`、`ea.rbar_frozen=true` | EA 契約 v1 的 \(\bar{R}\) 只由指定校準段 float64 估計後凍結；評估資料不得參與；離線與線上共用同一矩陣與 hash；記錄 `effective_rank`（policy 前）、truncated／floored／negative count、raw／effective condition numbers、`reference_policy`、`ea_metadata_version`／`ea_metadata_sha256`；校準／訓練／推論必須同一管線 |
| 事件 | `events.definition`、`marker_map`、時間基準（LSL 本地校正後時間／`local_clock`）、late marker policy | 不接受未定義時鐘域的 marker；多事件同 sample 需有 policy |
| 模型輸入 | `input_shape`（`[1, 1, C, T]`）、`num_classes`、`class_order` | 載入／匯出／推論前必須驗證；不符即拒絕 |

### 4.1 EA 與參考的數值規則

- 若輸入為 MNE 原始伏特（V），EEG 典型方差約 \(10^{-10}\)；`eps=1e-6` 會讓 \(\bar{R}\) 幾乎等於單位矩陣，等於只做整體縮放。**正則化必須相對於最大特徵值**；`relative_eigen_floor` v1 固定預設 `1e-6 × λ_max`（只可明示覆寫並記錄），`relative_psd_tolerance` 預設 `1e-9 × λ_max`。
- 建議在契約層明確換算到 `uV` 再計算，但無論選哪個單位，正則化都要尺度不變並有測試。
- **EA 契約 v1 的 \(\bar{R}\) 估計與凍結**：\(\bar{R}\) 只由預先指定的校準段估計（評估／測試／final holdout 不得參與），以 **float64** 計算，記錄校準來源資料、`calibration_sha256`、`rbar_sha256`、`rbar_dtype=float64`、`rbar_frozen=true`；凍結後離線訓練／評估與線上推論 MUST 共用同一矩陣與 hash，不得重新估計；`covariance_estimator=center_sample`（通道去均值、`R = X_c X_c^T/(T−1)`、T≥2）；metadata 以 canonical JSON 序列化並記錄 `ea_metadata_version`／`ea_metadata_sha256`。
- **負特徵值與 condition number**：容忍內負值視為數值誤差並記錄 `negative_eigenvalue_count`／`minimum_eigenvalue_before_policy`；低於容忍值為非 PSD 拒絕；`raw_condition_number` 與 `effective_condition_number` 分開定義與記錄。
- **Average Reference 後再做 EA**：average reference 強制通道和為 0，\(\bar{R}\) 秩最多 \(C-1\)，直接求逆會放大雜訊或失敗。第三輪決議：**預設固定 `reference → EA`；rank-deficient covariance 預設 `eigenvalue_policy=truncate`**（依 `relative_eigen_floor` 門檻截斷）；`floor` 僅保留為明示的數值穩定策略，不得解釋為恢復秩。`effective_rank` 必須在 flooring／truncation 前計算；分開記錄 `truncated_eigenvalue_count`、`floored_eigenvalue_count`、`raw_condition_number`、`effective_condition_number` 與 `reference_policy`。`EA → reference` 僅保留為明示實驗比較政策，不可混算；程式不得自行調整順序，未指定 policy 或數值不穩必須拒絕。

### 4.2 視窗端點與範例

- MNE `Epochs(tmin=0, tmax=4)` @160 Hz：`n_times = round((4-0)*160) + 1 = 641`。
- MNE `Epochs(tmin=0.5, tmax=3.5)` @128 Hz：`n_times = round(3.0*128) + 1 = 385`（符合目前 PyTorch 工作台既有文件）。
- 線上／Parquet 若定義 `[tmin, tmax)`：4 s @160 Hz = 640；若模型以 MNE 匯出為 641 點，必須明確調整切片（丟掉端點或改 tmax）並重新匯出 ONNX，不可讓熱重載才發現維度不符。

### 4.3 Markers 與時鐘

- 遠端 EEG 串流的 timestamps 位於來源裝置時鐘；本機事件用 `local_clock()`。跨主機時，接收端要用 `inlet.time_correction()` 換算遠端時間戳到本地 LSL 時鐘，或啟用 pylsl 的 `proc_clocksync`（若可用）；錄製時保存原始時間戳與轉換後時間戳。
- 事件可能晚於對應 EEG 樣本抵達：不可直接丟棄。保留 pending markers 到下次 flush；若超過容忍時間，記錄 `lateMarkerCount` 並寫入獨立事件表或明確錯誤，不能默默消失。
- 單一 `int32 marker` 每樣本只能存一個事件，同 sample 多事件要用獨立 `events` 表或 list 欄位。

### 4.4 校正／校準與推論一致性

- 校準資料前處理、訓練與線上推論必須由同一 `PreprocessingContract` 執行；若線上 `filter → EA → 推論`（無 Z-score），校準資料不能仍是 `filter → Z-score`（無 EA）。Adapter／校準載入器應直接吃同一 transform pipeline。
- 這是目前參考範例的明確 bug，A0 的 parity tests 必須覆蓋此情境。

## 5. A0 測試矩陣（必要）

| 測試 | 目的 |
| --- | --- |
| 單位換算 | V ↔ µV 對稱；EA 正則化在 V 與 µV 下得到等價轉換（提供尺度不變測試） |
| 視窗端點 | MNE 641 vs 線上 640／385 的差異明示；契約可產生正確 slice；ONNX 形狀驗證拒絕不符 |
| 濾波一致性 | 同一契約下，stateful chunk 濾波與整段因果濾波一致（浮點容差）；離線 zero-phase 明確標示不可直接與 causal 互換 |
| 參考順序 | 預設 `reference → EA`；rank-deficient 預設 truncate，明示 floor 時不恢復秩；記錄 `effective_rank`（policy 前）、truncated／floored count、raw／effective condition numbers、`reference_policy`；校準段 float64 估計 \(\bar{R}\) 後凍結、記錄 `calibration_sha256`／`rbar_sha256`、評估資料不參與、離線線上共用；無 NaN／Inf 且不混算 |
| 正規化 | per-trial、frozen train、RobustScaler、none 各自統計 scope 與凍結行為正確；推論不 fit |
| Marker／時鐘 | 跨主機時間戳校正、late marker 保留／計數、多事件同 sample 行為 |
| 訓練↔校準↔推論 | 同一 trial 在三條路徑（訓練、離線評估、線上模擬）輸出特徵在容差內一致 |
| 相容性 | 舊 job 無契約時唯讀可查，但不可直接用於新推論／匯出部署；新 job 必須寫契約 hash |
| 安全／治理 | 模型與契約綁定 hash；缺 unit／channel order／shape 時明確拒絕；schema 不允許任意路徑或未知 operator |

## 6. A1 Model Trust Gate 要求

- **由 raw 重新做頻段壓力測試**：不可在已 1–40 Hz 濾波的陣列上再做 >40 Hz 高通；測試流程要跳過原本帶通，直接從 raw 套用高通 >40 Hz 與低通 <4 Hz 後再走同一評估前處理（需與 A0 契約相容）。
- **Channel ablation**：遮蔽指定邊緣／前額電極後評估，並保存 ablation 清單與結果；不以單一分数判定，需呈現對照。
- **LOSO／多 seed 與信賴區間**：小樣本（例如單一受試者約 45 trials、validation 約 9 筆）不得作為泛化結論；至少報每受試者指標與 CI，樣本不足時明示「不足以判定」。
- **報告 UI**：顯示「已通過／未通過／未執行」與原因，區分自我評估與 Evaluation Center 正式評鑑。
- **Gate 與可重現性**：報告需帶契約 hash、checkpoint hash、source hash、切分清單與環境版本；不可只存一個 accuracy 數字。

## 7. 模組責任邊界（避免全塞分析工作台）

| 模組 | 負責 |
| --- | --- |
| EEG Analysis | 訊號處理、品質分析、離線轉換（filter、reference、resample、epochs、QA） |
| PyTorch Workbench | 訓練、模型比較、可信度驗收（契約消費方） |
| EEG Pattern Search | 規則式候選事件搜尋與 experimental ranker（維持候選圖層） |
| EEG Streaming | 即時接收、causal DSP、推論 runtime、錄製 |
| Evaluation Center | 不可變正式評估報告與候選 ModelVersion |
| Governance | Dataset／License／Model Lineage／Audit／隱私分類 |

`PreprocessingContract` 屬共用契約（可放共用 Python 模組與 shared 型別），不可由各模組各自重新實作正規化、濾波或視窗切片。

## 8. 第一階段不做的事

- 不改 App 程式碼、不新增 Python/npm 套件、不改 CSP／IPC、不建立 LSL／ONNX／Parquet 能力。
- 不下載或引用未授權標註資料；不宣稱臨床準確度或診斷效果。
- 不把 A0 做成大規模重構；先定義契約、盤點現有 `eeg_analysis`／`pytorch_workbench` 前處理、評估 legacy 相容策略與測試矩陣。

## 9. 需要確認

1. 是否同意以此方案建立 `add-eeg-preprocessing-contract-and-model-trust`（第一階段只做規格／盤點／相容性，不改程式碼）？
2. 主線是否確認為 **A0 → A1 → A2 → B1**，且 E 可並行？若目前優先目標是即時示範，是否改為 **A0 → C 最小切片**？
3. PreprocessingContract 的標準化政策是否允許不同任務分開選（例如運動想像可用 per-trial Z-score，異常波形偵測保留絕對振幅用 robust／none），而不是單一全域預設？
