# eeg-analysis-processing Specification

## Purpose

定義 Foundation 的 MNE 離線處理語意：原始輸入唯讀、Filter（High-pass／Low-pass／Band-pass／Notch）、Average Reference 與人工排除 EEG 通道、Preview 緩衝與裁切、annotations／events 保留，以及 FIF 存讀往返與數值重現性驗收容差。

## Requirements

### Requirement: 原始輸入唯讀與 Foundation Operator 範圍
分析 MUST 以唯讀方式載入來源，於開始處理前與處理完成前各計算一次來源 SHA-256，兩者不符時 MUST 以 `INPUT_CHANGED_DURING_RUN` 失敗；所有處理 MUST 在 `raw.copy()` 上執行。Operator catalog v1 支援 `filter`（High-pass／Low-pass／Band-pass／Notch）與 `average_reference`；v2 additive catalog 額外支援 `resample`、`reference`（average／channels／bipolar）、`interpolate_bads`、`wavelet_denoise` 與 `regress_reference`；未列於所選版本 catalog 的 operator MUST NOT 被接受或暗中介入流程。

#### Scenario: 載入並驗證來源後不改原始檔
- **WHEN** 使用者對已開啟的本機 EDF 或已治理資料集執行 Preview／Run
- **THEN** 開始處理前核對來源 SHA-256 與 Recipe input 一致，處理在副本上完成，原始檔位元組、mtime 與 SHA-256 不變

#### Scenario: 來源檔在處理中被變更
- **WHEN** 處理期間來源檔案被替換、截斷或位元組改變（即使檔案大小相同）
- **THEN** 完成前再次計算之 SHA-256 與初始值不符，回傳 `INPUT_CHANGED_DURING_RUN`，清理 staging、不發布 Artifact、不寫 completed audit

#### Scenario: 拒絕未列於所選 catalog 的 Operator
- **WHEN** v1 Recipe 包含 `resample`、`interpolate_bads`、`bipolar_reference`、`ica`、`epochs` 或其他未列於該版本 Foundation catalog 的 op
- **THEN** 驗證失敗回傳 `UNSUPPORTED_OPERATOR` 並拒絕執行，不產生部分輸出；v2 Recipe 依其 additive catalog 驗證並執行允許的 operator

#### Scenario: V2 重取樣與 bipolar reference
- **WHEN** v2 Recipe 指定 `resample` 目標取樣率與 bipolar `reference` pairs
- **THEN** 處理在副本上重取樣並依 pairs 產生雙極衍生通道，結果及 resolved 參數記錄於 Preview／Run Manifest，來源檔不變

### Requirement: Filter Operator（HP／LP／Band-pass／Notch）
`filter` operator MUST 支援 high-pass、low-pass、band-pass（同時指定 high／low）與 notch（一或多個頻率）並使用 MNE offline zero-phase 濾波；參數 MUST 先經 schema 驗證：至少一項有效參數、所有頻率有限且 >0、低於 Nyquist、high-pass < low-pass、notch 清單元素不重複且未逾界，拒絕未知欄位與非法型別。Filter MUST 只對未列於 `excluded_channels` 的 EEG 類型通道套用；`excluded_channels`、非 EEG 通道（如 stim／misc／eog 等）MUST 保持原值、名稱、順序、型別與單位不變。MNE 實際 resolved 參數（例如 filter length／transition bandwidth／phase／notch 設定）與耗時 MUST 記錄於 Run Manifest；filter 為離線零相位分析，不得宣稱可用於即時因果串流。

#### Scenario: 多種 Filter 模式
- **WHEN** 對 EEGMMIDB 64 通道 EDF 執行 high-pass 1 Hz、low-pass 40 Hz、band-pass 1–40 Hz 或 notch 60 Hz 的合法 Recipe
- **THEN** 未排除的 EEG 通道被正確濾波並保留原始通道數、名稱、單位與順序；MNE 解算參數與耗時寫入 Manifest

#### Scenario: 非法 Filter 參數
- **WHEN** Filter 參數為非有限數、0／負頻率、高於或等於 Nyquist、high-pass ≥ low-pass，或帶有未知欄位
- **THEN** 驗證失敗並回傳結構化欄位錯誤，不啟動處理

#### Scenario: 排除通道與非 EEG 通道不被 Filter
- **WHEN** Recipe 將某 EEG 通道列於 `excluded_channels`，且來源含 stim／misc 等非 EEG 通道
- **THEN** 被排除 EEG 與非 EEG 通道樣本值完全未被濾波運算修改，僅其餘 EEG 通道套用 Filter；Manifest 記錄實際處理通道範圍

### Requirement: Average Reference 與人工排除 EEG 通道
`average_reference` MUST 只選用 MNE channel type 為 `eeg` 且不在 `excluded_channels` 的通道作為 participating channels；對每個 sample 計算 participating 通道的算術平均作為 reference 並只從 participating 通道扣除，participating 為空時 MUST 以 `NO_EEG_CHANNELS` 失敗。非 EEG 通道與 `excluded_channels` MUST 不參與平均且樣本值保持不變；本階段不做壞通道自動偵測、不內插、不標記 bipolar、不改通道數量。Manifest MUST 記錄 reference 方法（`average`）、participating channels、excluded channels 與 ignored 非 EEG 通道清單。

#### Scenario: 平均重參考只使用未排除 EEG
- **WHEN** 來源含多個 EEG 通道、一個 stim 通道與 `excluded_channels=["Cz"]`
- **THEN** 平均僅由不含 `Cz` 的 EEG 通道計算，僅該 participating 集合扣除平均；`Cz` 與 stim 通道樣本不變；Manifest 記錄 participating／excluded／ignored 清單

#### Scenario: 無可用 EEG 通道
- **WHEN** 所有 EEG 通道都被列為 `excluded_channels`，或來源沒有 EEG 通道
- **THEN** 驗證或執行以 `NO_EEG_CHANNELS` 失敗，不產生輸出 Artifact

#### Scenario: 人工排除通道不被解讀為內插
- **WHEN** 使用者勾選 `excluded_channels` 後執行 Recipe
- **THEN** 輸出保留該通道原樣且 Manifest 標示 excluded，UI 與文件不宣稱已進行壞通道偵測或內插

### Requirement: Preview 緩衝、裁切與非正式語意
Preview MUST 針對目標區間讀取依 filter 解析參數與 sampling rate 計算的足夠前後緩衝（不得寫死固定秒數），在副本上執行 Recipe 後裁切；邊界資料不足時 MUST 使用可得資料並標記 `boundary_limited`、受影響側與實際 padding，UI 顯示提示。Preview MUST 標為非正式，不得寫正式 run store／Manifest／歷史／completed audit。正式 Run 處理完整錄製；緩衝足夠時 Preview 與正式 Run 裁切差 MUST ≤ `1e-4 µV`。

#### Scenario: Preview 緩衝與裁切
- **WHEN** 對 10 秒 fixture 的 4–6 秒區間執行含 high-pass／low-pass filter 的 Preview
- **THEN** worker 讀取含依 filter 參數計算之前後 padding 的來源區段，在 buffer 上濾波後裁切成 4–6 秒，回應包含 target_range、read_range、padding_before_samples、padding_after_samples 與 recipe_sha256；結果標示為 Preview 且不發布正式 Artifact

#### Scenario: 邊界資料不足
- **WHEN** Preview 目標區間在錄製開頭或結尾且無法取得足夠前／後 padding
- **THEN** 結果標記 `boundary_limited=true` 與受影響側，UI 顯示 Preview 邊界限制提示，不宣稱等同完整 Run

#### Scenario: Preview 與正式 Run 結果分離
- **WHEN** 使用者執行數次 Preview 後查看正式 Job 清單與本機 run store
- **THEN** Preview 不出現在正式 Job 歷史、Run Manifest 或 `runs/` 目錄中，正式 Run 清單與狀態不受 Preview 影響

### Requirement: Annotations 與 Events 保留
Filter 與 Average Reference MUST NOT 刪除、新增、移動或改寫 annotations（count、onset、duration、description 與原始時間基準），且 MUST NOT 修改 stim／events 通道。衍生 FIF 重新載入後 annotations MUST 全數保留：數量與 description 完全一致、onset／duration 誤差 ≤ `1e-6 s`；events sample index 與數量 MUST 完全一致、event time 誤差 ≤ `1e-6 s`；stim／事件通道整數 event code MUST 完全一致且**不得套用 µV 容差**。Manifest 記錄 annotations 摘要（count 與正規化摘要 hash）供追溯，但不將 annotation 自由文字寫入 audit／日誌。

#### Scenario: FIF 重新載入後 Annotations 無遺失或位移
- **WHEN** 來源含 annotations 與 events 並執行 filter＋average_reference 後重新載入衍生 FIF
- **THEN** annotations 數量與 description 完全一致、onset／duration 誤差 ≤ 1e-6 秒，events sample index 與整數 event code 完全一致，stim 通道未被處理且不套用 µV 容差

#### Scenario: 無 annotations 來源
- **WHEN** 來源沒有 annotations 或 events
- **THEN** 衍生 FIF 仍無新增 annotation／event，Manifest annotations 摘要為空結果且不報錯

### Requirement: FIF 存讀往返與數值重現性驗收
Worker MUST 以 MNE `fmt="double"` 寫出衍生 FIF（不得使用預設單精度），並於同一 Run 內重新載入比對：通道數／名稱／順序／型別／單位與 sampling frequency 完全一致；所有有限樣本值（含未處理非 EEG 與 excluded 通道）MUST 滿足 `max |abs(reloaded - computed)| <= 1e-3 µV`（`rtol=0`）且 NaN/Inf 位置一致；超差 MUST 失敗且不得發布。相同輸入 SHA-256、Recipe 與環境版本重跑兩個正式 Run 時，訊號陣列 MUST 滿足 `max |abs(run2 - run1)| <= 1e-4 µV`（`rtol=0`）；不以 FIF bytes 或 SHA-256 必須相同作為數值重現條件，但每個 Run 記錄實際 artifact SHA-256 與環境版本（含平台）；不同環境版本不承諾位元一致。

#### Scenario: FIF 存讀容差失敗即拒絕
- **WHEN** 寫出的衍生 FIF 重新載入後任一通道樣本最大誤差超過 1e-3 µV、NaN 位置不同，或通道／sampling frequency metadata 不符
- **THEN** Run 驗證失敗轉為 `failed`、staging 清理、不發布 FIF 或 Manifest

#### Scenario: double FIF 大直流偏移存讀容忍
- **WHEN** 來源含約 100 mV 直流偏移疊加低振幅 EEG 訊號，經處理後以 `fmt="double"` 輸出並重新載入
- **THEN** FIF 以雙精度儲存且樣本最大誤差 ≤ 1e-3 µV；測試必須涵蓋大直流偏移（單精度在此偏移可產生超過容差之捨入誤差）

#### Scenario: 相同環境重跑訊號重現
- **WHEN** 以相同 fixture EDF、相同 Recipe 與相同環境連續執行兩次正式 Run
- **THEN** 兩次結果的訊號陣列最大絕對差 ≤ 1e-4 µV、annotations／events 一致，Manifest 各自記錄環境版本與實際輸出 SHA-256

#### Scenario: 衍生結果可重新載入既有 Viewer
- **WHEN** 已發布 Run 的衍生 FIF 以既有 MNE／viewer 路徑重新載入
- **THEN** 可取得正確通道、取樣率、時間長度、annotations 與訊號，不因雙精度 FIF 儲存而宣稱位元相同或遺失資料
