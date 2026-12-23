# eeg-analysis-workbench Specification

## Purpose

定義 EEG 模組內最小 EEG Analysis Workbench：配方編輯與人工排除通道、Preview 與正式 Run 分離、Job 狀態／進度／取消／錯誤、結果歷史／載入／前後波形比較／Manifest 與匯出，以及 runtime 不可用、研究用途聲明、安全 IPC 與既有離線 EEG 非回歸。

## Requirements

### Requirement: Workbench 入口與作用中 EEG 來源綁定
EEG 模組 SHALL 提供可存取的「分析工作台」入口（按鈕或分頁切換），預設與未開啟工作台時維持既有離線波形 Viewer 操作；工作台 MUST 綁定目前作用中的 EEG 檔案（名稱、格式、SHA-256、sampling rate、channel 清單），無作用中檔案、來源不可讀或 runtime 不可用時 SHALL 顯示可讀原因且停用分析操作。切換作用中 EEG 檔案 SHALL 更新工作台可用通道與來源資訊並清除不屬於新來源的舊 Preview／選取狀態；既有已執行 Job 歷史仍可獨立查閱。

#### Scenario: 開啟工作台並顯示作用中來源
- **WHEN** 使用者在已載入 EEG 檔案的狀態開啟「分析工作台」
- **THEN** 顯示目前檔名、SHA-256、sampling rate 與通道，並可編輯只作用於該檔案的 Recipe；切回波形檢視仍顯示既有波形且狀態不遺失

#### Scenario: 無作用中檔案
- **WHEN** 尚未開啟任何 EEG 檔案時嘗試開啟分析工作台
- **THEN** 顯示需先開啟 EEG 檔案的提示，Preview／Run 控制停用，不啟動 worker

#### Scenario: 切換來源後清除舊 Preview
- **WHEN** 使用者從檔案 A 切換至檔案 B
- **THEN** 工作台載入 B 的來源資訊與通道，A 的 Preview 結果與舊選取不再顯示／不可載入，B 的 Recipe 與 Run 以 B 的 SHA-256 綁定

### Requirement: Recipe 編輯與人工排除 EEG 通道
工作台 SHALL 提供有序 Recipe 步驟編輯，v1 允許 Filter（High-pass／Low-pass／Band-pass／Notch）與 Average Reference；使用 v2 operator 時 SHALL 切換至 `eeg-analysis-foundation-2` 並提供 Resample、Bipolar Reference、壞通道內插、Wavelet 去噪與 Regression 去噪。工作台 SHALL 列出來源中 MNE channel type 為 `eeg` 的通道供人工勾選排除（`excluded_channels`），明確標示排除通道不參與 Filter 與 Average Reference、輸出保留原值且不自動偵測或內插；非 EEG 通道不列入可勾選清單。顯示的 `recipe_sha256` MUST 來自 Python 驗證／canonicalization，UI 與 Main MUST NOT 自行計算或偽造 hash；不得提供任意 Python、shell、運算式或檔案路徑輸入。

#### Scenario: 編輯 Filter 與 Average Reference Recipe
- **WHEN** 使用者在工作台新增 high-pass 1 Hz、low-pass 40 Hz、notch 60 Hz Filter 與 Average Reference 步驟
- **THEN** UI 顯示有序步驟與參數，送出驗證後顯示 Python 回傳的 `recipe_sha256`，正式 Run／Preview 使用相同 Recipe

#### Scenario: 人工勾選排除通道
- **WHEN** 使用者在 EEG 通道清單勾選排除 `Cz` 與 `Pz`
- **THEN** 清單標示兩者被排除且不參與 Filter／Average Reference、輸出保留原值；非 EEG 通道不出現在可排除 EEG 清單；Recipe 的 `excluded_channels` 包含兩者且無內插選項或假稱已修補

#### Scenario: 非法參數不送出
- **WHEN** 使用者輸入非法頻率（例如 high-pass 50 Hz、low-pass 40 Hz、notch 高於 Nyquist 或非數值）
- **THEN** 表單顯示欄位錯誤且 Preview／Run 控制停用或請求被拒絕，不啟動 worker

### Requirement: B1/B2 研究工具面板
工作台 SHALL 提供 B1/B2 唯讀研究工具（通道品質報告、Epochs 摘要、ICA 元件檢視、ASR 摘要、EMD 摘要、Montage 電極座標），針對目前作用中來源以主程序 worker 執行並只回傳摘要；品質警示壞通道 SHALL 僅作建議，需人工勾選確認才建立壞通道內插步驟。UI MUST 標示研究用途、非臨床診斷且不改寫原始檔，失敗時顯示可讀錯誤。

#### Scenario: 執行通道品質與 ICA 摘要
- **WHEN** 使用者在 B1/B2 研究工具面板選擇通道品質報告或 ICA 元件檢視
- **THEN** 主程序以作用中來源路徑執行對應 worker 工具，UI 顯示工具版本、通道數、取樣率與摘要結果，不修改原始檔或正式 Run 歷史

### Requirement: Preview 與正式 Run 嚴格分離
工作台 SHALL 提供各自獨立的「Preview」與「執行正式分析（Run）」控制，並在 Preview 結果區域明確標示「Preview／非正式結果」；Preview 結果（含 waveform 或 summary）MUST NOT 顯示為 completed 正式 Run、MUST NOT 加入正式結果歷史或 Manifest。Preview 若回傳 `boundary_limited` SHALL 顯示邊界限制提示。正式 Run SHALL 先經 Python Recipe 驗證，再建立正式 Job；工作台 MUST NOT 將 Preview 失敗或結果當作正式 Run 狀態，亦不得將 Preview 結果載入為正式 Artifact。

#### Scenario: 執行 Preview
- **WHEN** 使用者在工作台設定合法 Recipe 與目前時間窗後點擊 Preview
- **THEN** 工作台顯示明確 Preview 狀態與非正式結果；Preview 不出現在正式 Job 清單、結果歷史或衍生 FIF 匯出清單

#### Scenario: Preview 邊界限制訊息
- **WHEN** Preview 回傳 `boundary_limited=true`
- **THEN** 結果區顯示邊界資料不足提示與受影響側，不宣稱等同完整正式 Run

#### Scenario: 開始正式分析
- **WHEN** 使用者點擊正式 Run 且 Recipe 通過驗證
- **THEN** 工作台建立正式 Job 並顯示 job_id、queued／running 狀態、步驟進度與可取消控制，完成後才可載入衍生 FIF 與 Manifest

### Requirement: Job 狀態、進度、取消與錯誤 UI
工作台 SHALL 顯示正式 Job 的狀態（queued／running／cancelling／publishing／completed／failed／cancelled）、目前 step／進度、耗時與可讀錯誤，狀態更新以可存取 live region 通知。只有 queued 或 running Job 可取消：queued 取消立即顯示 cancelled；running 取消先顯示 cancelling，待 Main 確認 worker 退出後顯示 cancelled；`publishing` 顯示「發布中…」且不可取消；已完成後不得再取消或刪除結果。失敗／逾時 SHALL 顯示穩定錯誤碼與可讀訊息（無 stack trace、secrets 或 PHI），並提供以相同輸入／Recipe 建立新 Job 的重試控制；重試為新 Job 不重用舊 staging。工作台 MUST NOT 捏造完成或取消狀態，所有狀態以 Main 回報為準。

#### Scenario: 進度更新與完成
- **WHEN** 正式 Job 經過 queued、running 各步驟並完成
- **THEN** UI 依 Main 事件更新狀態、進度與步驟文字，完成後顯示 completed 與可載入的結果資訊

#### Scenario: 取消 queued 與 running Job
- **WHEN** 使用者對 queued Job 或 running Job 點擊取消
- **THEN** queued 立即顯示 cancelled；running 顯示 cancelling 後於 Main 確認 worker 退出時顯示 cancelled；被取消 Job 不出現在正式結果可載入清單

#### Scenario: publishing 狀態不可取消
- **WHEN** Main 回報 Job 處於 `publishing`
- **THEN** 工作台顯示「發布中…」、停用取消按鈕，不送出可改變結果的取消，待完成後顯示 completed 與可載入結果

#### Scenario: 失敗／逾時可重試且不誤導
- **WHEN** Job 因 worker 錯誤、驗證失敗或逾時轉為 failed
- **THEN** UI 顯示可讀原因與重試控制，重試建立新 job_id；不顯示任何未發布 Artifact 為可載入結果

### Requirement: 結果歷史、衍生載入、前後波形比較、Manifest 與匯出
工作台 SHALL 從本機 run store 載入通過 Manifest 驗證的歷史，僅 completed 且完整驗證通過者可載入衍生 FIF；failed／cancelled／驗證失敗 MUST 顯示不可載入原因。選取 completed Run SHALL 顯示 Manifest 摘要與 artifact hash（不含原始樣本／PHI），可經 Main 以 run／artifact id 載入衍生 FIF 並保留原始檔；提供同時間窗與振幅刻度的原始／衍生前後波形比較（清楚標示）及另存衍生 FIF／Manifest 匯出，不修改來源或已發布 Run。

#### Scenario: 載入衍生 FIF 並保留原始檔
- **WHEN** 使用者選擇 completed Run 並點擊「載入衍生結果」
- **THEN** 衍生 FIF 加入既有 EEG 檔案清單並可檢視波形，原始檔案仍在清單且可切換；載入失敗顯示可讀錯誤

#### Scenario: 前後波形比較
- **WHEN** 使用者選取 completed Run 並開啟「前後比較」
- **THEN** 同一時間窗與振幅刻度下顯示清楚標示的原始與衍生波形（並列或同步疊圖），可切回單一檢視，不假稱兩者為同一檔案

#### Scenario: Manifest 檢視與匯出
- **WHEN** 使用者檢視 Run Manifest 並選擇匯出衍生 FIF／Manifest
- **THEN** 顯示合法 Manifest 摘要與 artifact hash；匯出經 Main 安全對話框或路徑檢查複製檔案，不覆寫來源、已發布 Run 或允許任意路徑穿越

#### Scenario: 損毀或未驗證 Run 不可載入
- **WHEN** run store 中的 Run Manifest 缺少必要欄位、hash 與檔案不符或目錄不完整
- **THEN** 工作台顯示不可載入原因，不載入衍生 FIF、不顯示為 completed 可用結果

### Requirement: Runtime 不可用、研究用途聲明、安全與既有功能非回歸
缺少可用 Python、必要套件、版本不符或封裝環境找不到解譯器時，工作台 SHALL 顯示明確原因與安裝／設定指引並停用 Preview／Run／取消控制，不啟動 worker 或埠；既有離線 EEG Viewer、波形、PSD、時間軸、通道控制與 streaming 必須維持正常。工作台 SHALL 顯示研究分析用途與非臨床診斷聲明。Renderer MUST 僅透過凍結 IPC allowlist 的 `window.mia.eegAnalysis` API 取得狀態與送出請求，不得直接呼叫 Python／網路／任意路徑／Token；新增 IPC channels MUST 列入 `src/shared/channels.ts` 凍結清單並由 preload 暴露最小固定方法；正式 CSP MUST 維持 `connect-src 'self'`，renderer 不得直接 WebSocket／fetch／spawn 或取得憑證。所有錯誤訊息與日誌 MUST NOT 含 secrets、Token 或 PHI 原值。

#### Scenario: 缺少 Python 或套件
- **WHEN** 工作台在缺少可用 Python／MNE／NumPy／SciPy 的環境開啟
- **THEN** 顯示缺少執行環境或套件的原因與指引，Preview／Run 停用且不啟動 worker；既有離線 EEG 開檔、波形、PSD 與 streaming 仍可正常使用

#### Scenario: Renderer 安全邊界
- **WHEN** 進行安全性與 preload 測試檢查 `window.mia.eegAnalysis` 與 renderer bundle
- **THEN** 只暴露允許清單固定方法、拒絕非 allowlist channel 與不受信任 sender，renderer 無直接 Python／網路／spawn／任意檔案路徑能力，正式 CSP 與既有離線 EEG 測試不需修改即通過

#### Scenario: 研究用途聲明
- **WHEN** 使用者開啟分析工作台
- **THEN** 介面明確顯示此為研究分析用途、演算法輸出不等於臨床診斷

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
