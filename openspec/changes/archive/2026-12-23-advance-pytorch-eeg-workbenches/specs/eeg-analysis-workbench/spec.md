# Spec Delta

## ADDED Requirements

### Requirement: Montage 互動編輯器與 Reference 計畫

EEG 分析工作台 SHALL 提供 Montage 互動編輯器：載入標準 montage 座標後以 SVG 畫布顯示電極，支援拖曳位置、點選 reference channels 或 bipolar pairs，由 Python worker 驗證並產生 `reference_plan` 與 hash；重複 pair、同通道 pair、未知通道或全部通道皆為參考時 MUST 回傳結構化錯誤。UI SHALL 可將驗證後的計畫加入 Recipe reference step（不自行計算 hash）並經主程序另存對話框匯出 Montage JSON（不含原始訊號、標示 research_only）。

#### Scenario: 載入座標並建立 bipolar 計畫
- **WHEN** 使用者載入 Montage 座標、在 bipolar 模式點選 Fz 與 Cz 後點擊驗證
- **THEN** worker 收到 `mode=bipolar` 與 `pairs=[["Fz","Cz"]]` 並回傳 reference_plan；UI 顯示計畫與 hash，可加入 Recipe 並匯出 JSON

#### Scenario: 驗證失敗不建立計畫
- **WHEN** 送出重複 pair 或未知 reference channel
- **THEN** worker 回傳 `INVALID_TOOL_PARAMS`／`UNKNOWN_CHANNEL`，UI 顯示可讀錯誤且不建立計畫步驟

### Requirement: Epochs／ERP、時頻與地形圖分析

EEG 工作台 SHALL 提供 ERP／Epochs、TFR 時頻與 Topography 地形圖研究工具，透過既有 analysis worker 執行並只回傳摘要／圖形資料，來源保持唯讀。ERP SHALL 依 annotation events 以半開區間切 epochs 並回傳各 label 平均波形、峰值、trial 數與 hash；TFR SHALL 以 STFT 回傳功率矩陣、峰值與 hash；Topography SHALL 依標準 montage 座標計算指定頻帶電極分布，缺座標時不猜測。UI MUST 顯示圖形、峰值／表格、hash 與研究用途／非臨床聲明，非法時間範圍或未知通道 SHALL 明確報錯。

#### Scenario: 計算 ERP 與呈現平均波形
- **WHEN** 使用者在 ERP 區設定 tmin／tmax 並點擊計算
- **THEN** worker 回傳 epoch 點數、skipped edges、labels 與 channels 平均波形；UI 顯示折線圖、峰值表與 hash

#### Scenario: 計算 TFR 與地形圖
- **WHEN** 使用者選擇通道與時間／頻率範圍計算 TFR，再選擇頻帶計算地形圖
- **THEN** 兩者各以對應 operation 送出並顯示時頻／地形 SVG 圖與峰值欄位，無效參數回傳 `INVALID_TOOL_PARAMS`／`UNKNOWN_CHANNEL`

### Requirement: ICA 元件管理、Source Localization 與 Causal 前處理預覽

EEG 工作台 SHALL 顯示 ICA 元件審核清單（變異數、kurtosis、EOG 相關與規則標記），由人工勾選排除元件後再預覽 `ica_apply`，不自動刪除或改寫原始檔。Source localization SHALL 以簡化 Gaussian leadfield 的 minimum-norm 提供研究預覽並明示非個人化頭模型／非臨床定位；Causal EEG SHALL 提供 stateful causal IIR（SOS）前處理、chunk parity 與 gap reset 摘要，明示與 offline zero-phase FIR 分離且不自動替換正式 Run。UI MUST 顯示清理前後波形、RMS／hash／peak／activation／filter 摘要與研究聲明，錯誤時顯示可讀 alert。

#### Scenario: 人工選擇 ICA 元件並套用預覽
- **WHEN** 使用者取得 ICA 元件、取消或勾選指定元件後點擊套用清理
- **THEN** 主程序以 `exclude` 清單呼叫 `ica_apply`，UI 顯示前後波形、RMS 變化、excluded components、clean hash 與研究聲明

#### Scenario: Source localization 與 causal 摘要
- **WHEN** 使用者執行 Source localization 與 Causal 前處理預覽
- **THEN** UI 顯示 leadfield hash、峰值座標／activation 與 causal filter family／chunks／reset count／max parity diff；未知通道與無效頻率被拒

### Requirement: SNIRF／fNIRS 與研究報告匯出

EEG 工作台 SHALL 支援虛擬兩波長 SNIRF 研究容器匯出（含格式版本、取樣率、samples、channel 數、SHA-256 與 base64；MNE `read_raw_snirf` 可讀）與 `.snirf` fNIRS 讀取摘要（通道平均值／標準差與有限 Hb 摘要）；UI SHALL 可將 SNIRF 經主程序另存對話框寫出衍生檔。工作台 SHALL 可將 Preview 波形與已收集進階工具摘要匯出為研究 JSON 報告（含 schema／report version、研究聲明、來源 hash、Recipe／Preview 摘要與工具結果；binary base64 payload MUST 以省略標記取代、NaN／Inf 轉 null），並支援 SVG／PNG 波形匯出；匯出 MUST NOT 覆寫來源檔。

#### Scenario: 匯出 SNIRF 與 fNIRS 摘要
- **WHEN** 使用者執行 SNIRF 容器與 fNIRS 摘要並另存 SNIRF
- **THEN** UI 顯示來源通道數、NIRS 通道數、samples、sfreq、size 與 hash；saveReport 以 application/x-hdf5 與 base64 接收；fNIRS 表格顯示通道摘要與 hb_summary

#### Scenario: 匯出 JSON 研究報告
- **WHEN** 使用者在進階分析後點擊匯出 JSON 報告
- **THEN** 主程序 saveReport 收到符合 schema 的 JSON，含來源與工具摘要、省略 binary payload、研究免責聲明，且非臨床／非正式結果標示正確
