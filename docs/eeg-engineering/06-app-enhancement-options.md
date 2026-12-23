# App 強化方案選項（供評估下一步）

本文件依 [`05-app-gap-analysis.md`](05-app-gap-analysis.md) 的缺口，提出五個主要方案與一個可延後的可選方案。每個方案都可獨立成 OpenSpec change；大型方案（尤其 D）需再拆成數個垂直切片，不建議一次實作。複雜度為相對估計：**S** 小、**M** 中、**L** 大、**XL** 很大，實際工時需再依測試、治理與套件封裝評估。

## 方案總覽

| 方案 | 一句話 | 複雜度 | 風險 | 新相依／封裝影響 | 主要受益功能 |
| --- | --- | --- | --- | --- | --- |
| **A. 模型可信度與可解釋性（離線）** | 把訓練前處理契約、防捷徑稽核、可解釋性與更完整指標補進 PyTorch 工作台 | M | 低—中 | 多數可用現有 PyTorch／MNE／NumPy；IG 可用 PyTorch autograd，topomap 視實作可能要 matplotlib 或自製 SVG | 模型工作台、研究可信度 |
| **B. 離線前處理與去噪工作台** | 擴充分析工作台 operator：共用品質報告、壞通道、內插、montage／參考、resample、epochs，後續實驗性 ICA/ASR | L（分階段） | 中—高 | 主要用現有 MNE／NumPy／SciPy；不需即時 runtime | 分析工作台、檢視器、既有 filter／reference |
| **C. 因果即時串流 DSP 與 LSL／二進位** | 補上有狀態 causal filter、ring buffer、LSL source（先 mock）、二進位封包；不做 ML | L | 中—高 | 需 `pylsl`（可選）；維持現有 loopback／ticket 安全模型 | 即時串流、後續即時推論的基礎 |
| **D. 即時推論、錄製、校準與熱重載** | ONNX export/runtime、Parquet 錄製與 markers、epoch 重建、EA/AdaBN／微調、模型 bundle 熱重載 | XL（必須拆 D1/D2/D3） | 高 | 需 `onnxruntime`、`pyarrow`（可選）、可能再加相關套件；需健康檢查與缺環境降級 | 即時 BCI、個人化、可重訓閉環 |
| **E. 治理、外部驗證與模型生命週期** | 把模型／錄製／報告納入 lineage／audit、model card、Evaluation Center 候選流程；外部標註資料待授權後驗證 | M | 低—中 | 多為既有治理與 AI Platform 擴充；不需新 runtime | 全 App 的合規性、可追溯性 |
| **F.（可選、低優先）圖形特徵知識庫與教學判讀輔助** | 依 doc 01 的圖形特徵表做非診斷性教學參考與人工標註輔助 | S—M | 中（誤用為診斷的風險） | 前端為主 | 教學／展示；與模型可信度無直接關係 |

---

## 方案 A：模型可信度與可解釋性（離線）

### 目標

在不引入即時 runtime 與新傳輸架構的前提下，讓目前 PyTorch 工作台產出的模型「可驗證、可解釋、可重現」，避免高分來自偽影捷徑或前處理不一致。

### 範圍

1. **PreprocessingContract v1**
   - 明確欄位：取樣率、通道順序與數量、輸入視窗、濾波器（type、phase、截止頻率、order、notch）、參考、重取樣、標準化方式與凍結統計、EA 順序（若有）、單位、類別順序。
   - 以 canonical JSON SHA-256 綁定 checkpoint；訓練、驗收、匯出與未來推論都可查。
   - 解決現有固定 1–40 Hz / 128 Hz / 0.5–3.5 s / train-only z-score 與文件範例（per-trial z-score、causal IIR）的不一致。
2. **防捷徑與泛化驗證**
   - Channel ablation（前額／顳葉邊緣電極遮蔽）報表。
   - 頻段壓力測試（>40 Hz、<4 Hz 後送模型）與顯示。
   - 多 seed／LOSO 或 GroupKFold 擴充（可先從固定多 seed 開始）；每受試者指標與變異。
3. **更完整指標**
   - AUROC、AUPRC、ECE（或可靠度曲線）、bootstrap／正規信賴區間；保留現有 balanced accuracy、macro F1、κ、混淆矩陣、每類指標。
   - 報表明確標示研究用，不宣稱臨床準確度。
4. **可解釋性**
   - EEGNet 空間濾波器 topomap（先檢查標準 10-05 通道對齊，缺座標時明確報錯）。
   - Haufe 活化模式（以時間卷積＋BN 後的 \(Z\) 計算每時間濾波器協方差）。
   - 單筆 Integrated Gradients（可用 PyTorch autograd 自實作，Captum 為可選）與峰值時間 topomap。
   - 結果唯讀、可匯出研究用圖／JSON，不寫回原始檔。
5. **既有功能強化**
   - 在工具提示、UI 文案與文件補上增強與可解釋性說明；補強 `model_meta.json` 的契約版本。
   - 若發現 EEGNet Block 2 偶數 kernel 與 padding 在特定 sample 長度造成 flatten 維度不一致，修正前先加測試鎖定。

### 不包含

- 不改即時串流、不加 LSL／ONNX／Parquet。
- 不做 ICA/ASR 等去噪 operator（屬 B/D）。
- 不改治理規則或開啟外部資料下載。

### 依賴與複雜度

- 依賴現有 `backend/pytorch_workbench/`、`backend/training/`、MNE／PyTorch；主要風險是統計／視覺化正確性與 UI 整合，複雜度 **M**。
- 建議先實作 **A0（PreprocessingContract + metadata + 測試）** 與 **A1（ablation／頻段測試／多 seed／CI）**，再做 A2 可解釋性。

### 驗收重點

- 同一 checkpoint 以契約重建推論，輸出與訓練平台一致（容差內）；任何欄位缺失／通道順序錯置都被拒絕。
- Channel ablation、頻段壓力測試、多 seed 報表可在 UI 與匯出 JSON 重現，測試覆蓋「偽影捷徑」合成案例。
- 可解釋性結果有通道對齊與缺座標錯誤測試；同一輸入、模型、參數可重現。
- 仍維持既有 subject-wise split 與禁止 test 洩漏。

---

## 方案 B：離線前處理與去噪工作台

### 目標

擴充既有的 Analyze Workbench，讓使用者能以可追溯、唯讀來源、衍生輸出的方式完成更完整的 EEG 清理與前處理，而不是只有 Filter + Average Reference。

### 建議分階段

**B1（基礎強化，建議先做）**

- 共用 Channel Quality 報告：整理現有 pattern quality 特徵（振幅、斜率、zero fraction、低／高頻比、工頻比、單位與增益）成為共用服務／報告；在 Viewer、Analysis、PyTorch 前處理前顯示。
- 壞通道「標記」與人工確認（不自動刪）；可選內插 operator（記錄方法、參數與影響通道）。
- 更完整的參考／montage operator（bipolar、linked reference 等）與檢視；保留 `reReferenceApplied` 等 provenance。
- Resample、Epoching、Baseline correction operator 進 `EegAnalysisRecipe`，沿用 canonicalization、preview padding、staging、manifest、audit 與數值容差。
- Run 比較增加 PSD／頻帶功率與品質報告差異。

**B2（進階研究性去噪，較高風險）**

- ICA／CCA：離線分解、元件檢視與半自動標記、人工確認後重建；輸出衍生物件與 provenance；不可自動刪除或改原始檔。
- ASR：以校準資料估計、門檻可調、重建前後比較。
- 參考回歸（LMS/RLS，需 EOG/ECG 參考）與 Wavelet/EMD 研究工具：先以實驗性 operator／功能開關與清楚警語呈現。
- 所有去噪 operator 都要有缺參考／缺多通道／記憶體不足的結構化錯誤與邊界測試。

### 不包含

- 不做即時 causal DSP、LSL 或串流推論（屬 C/D）。
- 不改候選搜尋分數語意，不自動把清理結果寫成搜尋結果或原始 annotations。
- 不在沒有授權資料時宣稱去噪提升診斷準確度。

### 依賴與複雜度

- 依賴現有分析工作台 recipe/manifest/job 架構與 MNE；不需新 runtime 套件（多數 SciPy 隨 MNE 安裝）。但 operator catalog 擴充與數值驗證工作量大，複雜度 **L**，風險中—高（計算量、參數主觀、治理與 provenance）。

### 驗收重點

- 每個新 operator 有 schema、參數驗證、canonical hash、preview vs run 容差、FIF 往返驗證、Manifest 欄位與 audit。
- 品質報告與 artifact 標記可重現、可解釋；內插／ICA/ASR 不修改原始檔，衍生輸出有 `recipe_sha256` 與版本。
- 大型檔／記憶體不足／缺套件錯誤有明確文案與 retry；既有 filter/reference 行為不回歸。

---

## 方案 C：因果即時串流 DSP 與 LSL／二進位傳輸

### 目標

把現有 fixture JSON 串流基礎擴充成可接真實（或 mock）EEG 即時資料、具因果濾波與低延遲前端傳輸的管線，但**先不做 ML 推論**。

### 範圍

1. **共用即時 DSP 模組**：SOS Notch + Bandpass、stateful `zi`、暖機、gap 重置、chunk 大小驗證；與離線 FIR 的差異明確文件化。
2. **Ring Buffer／Pipeline 抽象**：固定視窗、drop-oldest、ready 狀態、EMA placeholder；可先接 fixture 與 synthetic source 做 parity 測試。
3. **LSL source adapter**：以 `pylsl` 接收（或 mock LSL sender）；驗證通道數／srate、轉置、時間戳、gap／斷線處理；不讓 renderer 直連。
4. **二進位 WebSocket frame**：24-byte header + float32 probs／wave；沿用既有 ticket／Origin／token／session 生命週期；可保留 JSON 舊格式或漸進遷移。
5. **前端與監控**：Canvas 多通道效能、缺口／丟棄／暖機狀態、延遲量測；保持模組結構不新增根層頁籤。

### 不含

- 不含 ONNX／PyTorch 即時推論（D）。
- 不含 Parquet 錄製或 markers（D）。
- 不含跨受試者校準、模型熱重載（D/E）。

### 依賴與複雜度

- 需評估並可能新增 `pylsl`；LSL 是網路來源，需維持主程序／受控後端代理與 loopback 安全模型。複雜度 **L**，風險中—高（即時併發、裝置差異、封裝缺套件）。

### 驗收重點

- 同一段訊號「一次濾完整段」與「切 chunk 連續濾波」數值一致（浮點容差內）；暖機與 gap 重置有測試。
- 以 mock LSL 或合成 sender 串流 64 通道，session／pause／resume／重連／逾時／清理與既有 fixture 行為不退化。
- 二進位封包 header／offset／little-endian／零拷貝解析有單元與整合測試；慢消費端 drop-oldest 不累積延遲。
- 安全測試：renderer 無直接 LSL／WS存取，ticket 單次、Origin 檢查、無秘密日誌。

---

## 方案 D：即時推論、錄製、校準與熱重載

### 目標

完成可研究用的即時 BCI 閉環：模型可在即時串流中推論、錄製可重播資料、以新受試者少量資料校準，並能無中斷切換模型版本。此方案範圍很大，**必須拆成 D1／D2／D3**，不建議一次交付。

### 建議拆分

- **D1 推論與錄製（優先）**
  - 以固定輸入形狀匯出 ONNX、PyTorch vs ONNX parity 測試、ONNX Runtime 單執行緒 session、warm-up。
  - 有界 Parquet recorder（timestamp、marker、raw、filtered；zstd；定期 row group；關機最終 flush）；`raw` 與 `filtered` 分開保存。
  - Marker 對齊（`local_clock`、searchsorted、late marker 行為、同 sample 多事件限制與替代方案）。
  - 從 Parquet 重建 epochs（邊界檢查、事件映射、與訓練一致的 preprocessing contract）。
- **D2 跨受試者校準**
  - 校準資料集版本化、calibration/validation split。
  - 離線／線上 EA（EMA、trace outlier 跳過更新、shrinkage、重算間隔、重置）。
  - AdaBN 與凍結層／差異學習率微調；與評估流程整合，避免校準集過擬合。
  - 校準後模型／前處理 bundle 匯出與版本紀錄。
- **D3 熱重載與併發安全**
  - 不可變 `ModelBundle`（模型 session＋前處理契約＋版本＋metadata）、背景載入／形狀驗證／warm-up、原子替換。
  - 控制面 reload 序列化、失敗保留舊模型、推論紀錄模型版本、狀態重置矩陣（同受試者 vs 新受試者 vs gap vs 前處理變更）。
  - 與既有 FastAPI session／ticket／IPC／Parquet 連續錄製整合。

### 依賴與複雜度

- 依賴 C（即時 DSP／LSL／傳輸）與 A（PreprocessingContract、訓練／評估基礎）；D1 需要 `onnxruntime` 與 `pyarrow`，D2 主要用 PyTorch，D3 延續既有 streaming 生命週期。
- 複雜度 **XL**（拆開後每個切片約 M–L），風險高：train-serve skew、執行緒／併發、磁碟與記憶體、模型／前處理不一致、跨受試者過擬合；任何一項都不能跳過驗證。

### 驗收重點

- ONNX 與 PyTorch 輸出最大差異在約定容差內；模型輸入形狀／前處理不符時拒絕部署。
- Parquet 檔可完整重開、事件時間吸附可重現、最終 flush 不遺失、多事件／late marker 有明確行為與測試；重播與原始串流數值一致。
- EA／AdaBN／fine-tune 在 calibration 分割上有可重現對照，能重置且不跨受試者污染；顯示實際生效設定。
- 熱重載期間串流不中斷；失敗不切換；in-flight 請求使用一致 bundle；前處理變更會重置對應狀態並記錄。

---

## 方案 E：治理、外部驗證與模型生命週期

### 目標

讓上述任何模型、錄製、衍生分析與報告在既有治理框架下可追溯、不可變且不越界；同時為未來（取得授權後）的外部驗證建立流程。

### 範圍

- 模型／前處理 bundle、checkpoint、錄製 session、報告的 lineage 與 audit 事件（source hash、config hash、privacy classification、操作者、時間、模型版本）。
- 研究用模型／錄製預設 `source_unverified`／`local_only`，不因產生報告或匯出而放寬分類。
- 與 AI Platform Evaluation Center 的候選 ModelVersion 流程銜接（正式評鑑只認 Evaluation Center 在凍結 test split 的獨立重算）；PyTorch 工作台報表標示自我評估 vs 正式評鑑邊界。
- Model card／限制說明／已知偽影風險；UI 研究用途聲明。
- 外部公開標註資料（如 CHB-MIT、TUH 等）流程維持 blocked 直至取得書面／可追溯授權與標註定義，並建立 event-level 指標腳本；不引用未授權資料。
- 既有候選搜尋 ranker 維持 experimental，待授權資料後才訓練／驗證。

### 不包含

- 不代替技術方案 A–D；是本質上可與 A 並行的治理強化。
- 不建立新的臨床認證或醫療器材宣稱。

### 依賴與複雜度

- 沿用既有治理模組、audit、AI Platform；複雜度 **M**，風險低—中（主要在流程與資料邊界設計）。

### 驗收重點

- 新 artifacts／模型／報告都有不可變 lineage 與 audit，敏感資料不外洩；無授權資料不出現在 fixture／報告。
- 工作台報表與 Evaluation Center 權威來源的區別清楚、測試覆蓋；模型 card 與限制可從 UI 查閱。
- 未核准資料的 gate 測試維持通過。

---

## 方案 F（可選、低優先）：圖形特徵知識庫與教學判讀輔助

### 目標

把 doc 01 的圖形特徵與代表意義做成 App 內可查閱的教學參考，並在候選事件旁提供「可能相關的波形特徵」說明，協助教學與人工檢視，但**不做診斷推論**。

### 範圍

- 靜態知識庫／說明面板（含免責聲明、參考文獻、適用限制）。
- 與候選搜尋結果連結的唯讀說明卡；不自動寫入 annotations、不輸出診斷文字。
- 可選：人工標註 workflow 匯出研究用 CSV／JSON（衍生檔）。

### 為什麼不建議先做

- 直接面對臨床語意誤用風險；對模型／資料品質提升有限；需先有方案 A/E 的治理與可信度基礎。適合在 A、B、E 之後作為教學功能。

---

## 方案比較與建議順序

### 比較矩陣

| 評估面向 | A | B | C | D | E | F |
| --- | --- | --- | --- | --- | --- | --- |
| 對現有功能立即價值 | 高（模型工作台） | 高（分析工作台） | 中（僅當要即時） | 高（即時 BCI） | 中—高（合規／可信） | 低—中（教學） |
| 技術風險 | 低—中 | 中—高 | 中—高 | 高 | 低—中 | 中（誤用） |
| 新相依／封裝負擔 | 低 | 低—中 | 中（`pylsl`） | 高（ONNX/Parquet） | 低 | 低 |
| 依賴其他方案 | 無 | 無（可重用既有配方） | 部分依賴 A 的契約概念 | 依賴 A、C | 可獨立／可與 A 並行 | 依賴 A/E 治理 |
| 是否需要外部授權資料 | 否（合成／自有） | 否（自有／合成） | 否（mock LSL） | 部分（跨受試者需自有資料） | 外部驗證需授權 | 否 |
| 最適合作為下一步 | **是（穩健首選）** | 是（若優先強化離線分析） | 是（若優先即時） | 否（需先有 A/C） | 可並行 | 否（延後） |

### 建議路線（穩健首選；依 2026-12-22 審閱修正）

1. **A0 → A1 → A2 → B1** 為主線：先做 **A0（PreprocessingContract；只做規格／現況盤點／相容性，不改 App 程式碼）**，再依序 A1 信任驗證、A2 可解釋性、B1 離線分析基礎；E 可並行。
2. **B2（ICA/ASR 等）與整個 D 延後**：等 A0/A1 與必要時的 C 穩定後再評估。
3. **若優先目標是即時示範**：A0 後改走 **C 的最小切片**（stateful causal filter + ring buffer + mock LSL），再接 D；不可跳過前處理契約直接做推論。
4. **E 的治理與外部驗證流程**可貫穿全程，不需等最後。

詳細 schema、審閱意見處理與測試矩陣見 [`07-a0-a1-next-step-plan.md`](07-a0-a1-next-step-plan.md)。

### 依目標的替代路線

| 如果你的首要目標是… | 建議先做 | 理由 |
| --- | --- | --- |
| 提升模型工作的可信度與解釋性 | **A（A0→A1→A2）** | 用現有架構即可完成，直接回應偽影捷徑與不可解釋問題 |
| 讓離線分析更好用、能清理更多雜訊 | **B（B1 先，B2 後）** | 直接擴充分析工作台 operator，符合既有治理與 manifest 模式 |
| 做即時 BCI／腦波帽串流 | **C → D1 → D2 → D3**（同時把 A0 契約納入 C） | 先建立可靠的即時 DSP／來源／傳輸，再談推論與錄製；不可直接跳 D |
| 研究發表／法規準備／對外展示可信度 | **A + E 並行** | 先有不可變 lineage、評估邊界與可解釋性，再談更炫的功能 |
| 教學或展示圖形特徵 | A → E → F | 先建立治理與非診斷邊界，再放教學內容 |

### 最小第一步建議

若希望先用低風險方式啟動，第一個 change 應是 **規劃型 change `add-eeg-preprocessing-contract-and-model-trust`**，第一階段僅做規格、現況盤點與相容性評估，不修改 App 程式碼；之後再拆成 A0（契約實作）與 A1（信任驗證）：

- 定義版本化 PreprocessingContract（單位、通道順序、參考與 EA 順序、濾波器類型／相位、精確視窗點數、標準化 profile、事件時間基準）與 legacy 相容策略。
- 加入由 raw 重新濾波的頻段壓力測試、channel ablation、LOSO／多 seed、每受試者指標與信賴區間的測試矩陣。
- 先不引入 Captum／matplotlib 等新相依；A2 可解釋性視情況使用自製圖形或另案加入。

若使用者的優先目標是**即時 BCI**，則完成 A0 後第一個實作 change 應是 **C 的最小切片（stateful causal filter + ring buffer parity tests + mock LSL source）**，避免先把模型部署在錯誤前處理上。

## 需要你決定的問題

1. **下一步主要目標**：模型可信度（A）、離線分析強化（B）、即時串流（C/D），還是治理／發表（E）？
2. **可接受新增的 Python 套件與封裝方式**：是否接受 `pylsl`／`onnxruntime`／`pyarrow`？封裝版缺環境時只降級顯示錯誤，還是需要自帶 runtime（後者是更大的獨立工程）？
3. **資料與硬體**：是否有可用 LSL 裝置／錄製檔、以及可用於跨受試者校準的自有資料？外部標註資料是否正在申請授權？
4. **是否同意先凍結前處理契約**：所有後續訓練、驗收、即時推論統一走版本化契約（可能會需要重新驗收舊模型的一次性成本）。
5. **UI 範圍**：新功能要放在現有 PyTorch／EEG 模組的既有頁籤與 side pane，還是需要新的工作流程頁？建議維持現有根層導覽與安全邊界，不新增根層頁籤。
