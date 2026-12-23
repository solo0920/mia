# MIA EEG App 現況、缺口與強化規劃

本文件以目前 repo 程式碼與既有文件為依據，盤點 App 已具備的 EEG 能力，對照 [`01`](01-signal-noise-and-processing.md)–[`04`](04-cross-subject-adaptation-and-hot-reload.md) 的方法論，列出缺口、可強化的既有功能，以及資料處理／雜訊處理的規劃。方案選項與比較見 [`06-app-enhancement-options.md`](06-app-enhancement-options.md)。

> 本文件是評估與規劃，不代表已實作。repo 目前有未提交修改，動工前需先確認工作樹狀態與既有契約測試；所有新能力都應另開 OpenSpec change。

## 1. 現有能力盤點

| 領域 | 現況 | 主要依據 |
| --- | --- | --- |
| EEG 檢視 | 透過 Python + MNE sidecar（stdin/stdout JSON Lines：`ping/load/signal/psd/unload/shutdown`，無網路監聽）讀取 EDF／BDF／BrainVision／EEGLAB／FIF；Canvas min/max 包封波形、時間軸縮放平移、事件 annotations、通道顯示、Welch PSD；**檢視器本身不濾波、不重參考** | `backend/eeg_service.py`、[`../eeg-streaming-foundation.md`](../eeg-streaming-foundation.md)、README |
| EEG 分析工作台（離線） | `EegAnalysisRecipe` 只允許 `filter`（High-pass／Low-pass／Band-pass／Notch，MNE offline zero-phase FIR）與 `average_reference`；人工排除通道（只排除、不內插、非 EEG 不列入）；Preview 非正式、正式 FIFO Job、staging→原子發布、衍生 FIF（double）與 Manifest、治理 provenance／分類繼承、append-only audit、載入 Viewer 與前後波形比較、匯出 FIF／Manifest | [`../eeg-analysis-foundation.md`](../eeg-analysis-foundation.md)、`backend/eeg_analysis/` |
| EEG 異常波形候選搜尋 | 六種 pattern kind（棘波／尖波、局部 Delta、廣泛慢波、低電位／平坦、實驗性 3 Hz 棘-慢波、實驗性爆發-抑制）；profile（高特異度／平衡／高敏感度）＋敏感度；heuristic 候選＋實驗性 PyTorch 1D-CNN ranker（未訓練 seeded weights 或可選 checkpoint，失敗回退 heuristic）；品質特徵（振幅、斜率、zero/extreme fraction、低頻比、高頻比、工頻比）與 artifact evidence 作為有界排序懲罰（不刪候選）；Montage／空間分組只解析 metadata（不重參考）；大型檔案重疊分段、Top-N 載入更多、衍生 Annotation／JSON 匯出 | [`../eeg-pattern-search.md`](../eeg-pattern-search.md)、`backend/eeg_patterns/` |
| PyTorch 模型工作台 | 模型目錄 `models/` 掃描、原始碼語法高亮與解析 tooltip 快取、編輯器（悲觀鎖、片段搜尋插入）、右側即時解析；遠端 FastAPI 後端訓練與模型驗收；訓練資料集實際 EEG，受試者切分 train/validation/reserved test；前處理固定 1–40 Hz bandpass、128 Hz resample、0.5–3.5 s epochs、移除 EOG/STI、最多 64 EEG 通道、T1/T2 兩類；train-only 凍結每通道 z-score；EEGNet 家族（AST 白名單、受限 worker 子程序）；驗收指標 accuracy／balanced accuracy／macro F1／Cohen's κ／混淆矩陣／每類 precision、recall、F1；歷史與跨模型規則式比較報表 | [`../pytorch-workbench-runtime.md`](../pytorch-workbench-runtime.md)、`backend/pytorch_workbench/`、`backend/training/`、`models/` |
| 本機即時串流 | 僅內建 fixture EDF 重播（4 通道 Fz/Cz/Pz/Oz、256 Hz、10 s、JSON chunk、125 ms）；本機 loopback FastAPI、一次性 ticket＋Bearer Token、Origin 與 `mia.v1` subprotocol；固定容量 drop-oldest 環形緩衝、狀態機、pause/resume/reconnect、尾段對帳；Electron 主程序代理、allowlist IPC、React Canvas 繪圖。**明確不包含** LSL、DSP／濾波／重取樣、ML 訓練／推論、epoch、癲癇偵測、二進位格式、Parquet 錄製、打包 Python／`.venv` | [`../eeg-streaming-foundation.md`](../eeg-streaming-foundation.md)、`backend/streaming/` |
| 治理、稽核與評估 | 資料集 manifest／approval／license／lockfile、`verify_and_gate()`、DICOM Privacy Inspection、append-only audit、AI Platform Evaluation Center（不可變報告、test usage ledger、模板核准）、遠端後端 token 與安全邊界；候選搜尋 Phase 1D 授權資料驗證仍 blocked | [`../eeg-dicom-governance.md`](../eeg-dicom-governance.md)、[`../ai-platform-evaluation.md`](../ai-platform-evaluation.md)、[`../eeg-pattern-research-validation-backlog.md`](../eeg-pattern-research-validation-backlog.md) |
| App 安全邊界 | `contextIsolation`、停用 `nodeIntegration`、凍結 `window.mia` allowlist IPC、CSP `connect-src 'self'`、所有網路／子程序由主程序發起、秘密以 `safeStorage` 儲存（弱儲存時提示） | `src/main/`、`src/preload/bridge.ts`、`src/shared/channels.ts`、README |

## 2. 缺口對照矩陣

> 優先級：**P0**＝模型／推論正確性與治理前提（不做會讓結果不可信）；**P1**＝高價值且常見；**P2**＝進階研究或成本較高；**既有**＝已有基礎但可強化。

| 能力 | 現況 | 缺口／風險 | 建議動作 | 優先級 |
| --- | --- | --- | --- | --- |
| 裝置即時輸入（LSL 等） | 無，只有 fixture 重播 | 無法接真實腦波帽或模擬串流；無時間戳／斷層處理 | 新增 LSL source adapter（可先用 mock LSL 測試），驗證通道數／srate、gap 偵測、主程序代理 | P1（即時路線） |
| 有狀態因果濾波 | 分析工作台僅離線 zero-phase FIR；串流無 DSP | 若直接把離線濾波套到即時視窗會邊緣效應且非因果；目前無可共用 causal filter 模組 | 新增共用 `StatefulCausalFilter`（SOS notch/bandpass、`zi` 跨 chunk、暖機、重置）；與離線 FIR 明確分離並版本化 | P1（即時路線） |
| 即時推論 | 無；ONNX 僅出現在文件／UI 分析型別字串，尚無 ONNX Runtime runtime | 模型訓練完無法在串流中推論；無延遲量測與模型／前處理 bundling | 新增 ONNX export/parity 測試、ONNX Runtime session、ring buffer、方向一致的標準化契約 | P1（即時路線，依賴前處理契約） |
| 即時錄製與重播 | 無；串流不對外暴露二進位 | 無 Parquet／markers／replay／事後微調資料 | 新增有界 queue + Parquet recorder（raw/filtered/marker）、最終 flush、session 路徑治理；二進位 WebSocket 可視頻寬需求 | P1（即時路線） |
| 即時傳輸 | JSON text、4 通道 fixture、主程序代理佇列 | 64 通道高頻 JSON 解析成本高；無二進位協議 | 新增 binary frame 契約與零拷貝前端解析；保留既有 JSON 相容與 ticket／Origin／token 安全模型 | P2（依通道數需求） |
| 通道品質報告 | pattern backend 已有品質特徵與 good/warning/bad 判定（未涵蓋所有分析入口） | 檢視器／分析工作台沒有統一品質面板；使用者需自己判斷壞通道 | 抽出共用 EEG 品質服務，檢視器／分析／訓練前顯示報告；輸出可追溯原因，不自動刪資料 | P0／既有強化 |
| 壞通道處理／內插／Bipolar／Montage | 分析工作台只有人工排除＋average reference；pattern 只解析 montage metadata | 沒有自動偵測、內插、bipolar／linked reference、電極座標互動；montage 不重算 | 擴充 operator catalog：標記、排除、內插（需記錄方法）、bipolar／連結參考、montage 檢視；保留原始與衍生 | P1 |
| 重取樣／Epoching／基線 | 僅存在於 PyTorch workbench 固定程式；分析工作台無 operator | 使用者無法在分析工作台重取樣或切 epochs；參數綁死訓練程式 | 擴充 `EegAnalysisRecipe` operator（resample、epoch、baseline）並對齊數值容差測試 | P1 |
| 進階去噪（ICA/CCA/ASR/回歸/Wavelet/EMD） | 無（只有文件與候選品質／artifact evidence） | 與腦波重疊的偽影（眨眼、肌電）無法真正清理；目前只做候選排序懲罰 | 先離線實驗性 operator（ICA/ASR），人工元件／門檻確認、保留 provenance；不在即時熱路徑先做 | P2 |
| 資料增強 | 無（訓練 worker 未使用增強） | 小樣本泛化有限；無法驗證增強是否有效 | 在訓練 config／worker 加入可選增強（time mask、channel dropout、noise、crop、S&R 等），記錄 config 與 seed | P1（模型路線） |
| 防捷徑驗證 | 有 subject-wise 固定切分與 frozen 前處理；無 ablation／壓力測試／LOSO | 高分可能來自 EOG/EMG 捷徑；無法自動稽核 | 新增 channel ablation、bandpass sanity、LOSO／多 seed、每受試者指標與報表 | P0（模型可信度） |
| 模型驗收指標 | accuracy／balanced accuracy／macro F1／Cohen's κ／混淆矩陣／每類指標 | 缺 AUROC/AUPRC、校準（ECE）、信賴區間、每受試者變異 | 擴充指標與視覺化；小樣本報信賴區間；仍禁止宣稱臨床準確度 | P1 |
| 可解釋性 | 無；無 topomap／Haufe／IG | 無法檢查模型是否依賴前額／顳葉偽影；空間濾波器不可視化 | 新增模型可解釋性 tab（topomap、Haufe、IG）與通道對齊驗證；不寫回原始資料 | P1（模型路線） |
| 前處理契約／模型 metadata | `model_meta.json` 有 channels、samples、class_names、source_sha、checkpoint_sha、frozen z-score；但無獨立 preprocessing contract hash | 訓練用 offline FIR 1–40 Hz + 128 Hz + 0.5–3.5 s；即時參考設計用 causal IIR；另有 per-trial z-score 範例 → 容易 train-serve skew；未記錄濾波器參數 | 定義版本化 `PreprocessingContract`（濾波、參考、重取樣、視窗、單位、正規化、EA），與模型 checkpoint 綁定 hash；遷移既有 metadata 並補測試 | P0 |
| 跨受試者校準（EA／AdaBN／微調） | 無（僅固定 train-only z-score；評估用保留 test 受試者） | 新受試者分布差異大；無校準流程與重置規則 | 新增校準資料版本化、EA（離線／線上）、AdaBN、凍結／差異學習率微調、calibration split | P1／P2（依即時路線） |
| 模型熱重載 | 無；後端模型訓練完成但 App 無即時模型切換 | 上線模型換版需重啟；模型與前處理可能不一致 | 控制面載入＋warm-up＋原子 bundle 替換；序列化 reload；狀態重置矩陣；audit | P2 |
| 模型匯出 | 只存 PyTorch `checkpoint.pt`；無 ONNX/TorchScript | 無法在低延遲 runtime 部署或跨環境驗證 | 新增 ONNX 匯出、靜態形狀驗證、數值一致性測試、模型 hash | P1（即時路線） |
| 候選搜尋模型 ranker | seeded weights／可選 checkpoint，未以核准資料訓練；有 heuristic 對照 | 無法確認 ranker 是否真的更好或只是過擬合；不能宣稱準確度 | 等 Phase 1D 授權資料；在此之前維持實驗性、補 robustness 測試與明確 UI 標示 | 既有（維持） |
| 候選搜尋去噪整合 | 品質／artifact evidence 只作候選排序懲罰；搜尋不改原始檔 | 沒有「先看濾波／去噪後波形」的選項；使用者可能誤把偽影當候選 | 維持搜尋圖層與原始檔分離；新增獨立「前處理預覽」／品質提示，不自動修改候選或原始 annotations | P1 |
| 錄製與事件標記 | 無 | 無法保留即時 session 重訓；無法對齊刺激 marker；多事件同 sample 無法表示 | 有界 Parquet writer、marker table/欄位、`local_clock`、最終 flush、late marker 指標；未治理 session 標 `source_unverified` | P1（即時路線） |
| 報告／視覺化 | 有波形、PSD、候選圖層、比較報表；無空間地形圖 | 無法呈現空間濾波器／活化模式／montage 電極分布 | 加入 topomap（依 MNE 或 Python worker）、montage 圖、模型可解釋性；需處理缺電極座標 | P1／P2 |
| 前端 IPC／安全 | 完整 allowlist、CSP、主程序代理；串流 ticket／Origin | 新功能若直接引入 WebSocket／LSL／檔案路徑會破壞邊界 | 新能力一律經主程序／後端；避免 renderer 直接連網或拿絕對路徑 | P0（所有 change） |
| 套件與封裝 | 現有 App 不內嵌 Python／.venv；必要時依賴使用者環境 | `onnxruntime`／`pylsl`／`pyarrow` 等新相依需缺環境降級與打包設計 | 各 change 明列 requirements、health check、錯誤碼、解譯器／版本檢查；封裝不含 checkpoint／私密資料 | P0（若新增 runtime） |

## 3. 既有功能可以如何強化

### 3.1 EEG 檢視器／分析工作台

- **品質報告先行**：把 `backend/eeg_patterns/quality.py` 已算出的通道特徵（低變異、飽和、工頻比、高頻比、振幅、斜率）抽成共用能力，但**不要直接讓候選搜尋模組變成通用分析依賴**；可透過獨立 QA 模組或 worker 協定共用，並補上 montage／參考／單位驗證。品質只做標記，不自動刪通道。
- **Operator catalog 擴充**：在第一階段 filter + average reference 之上，評估加入 bad-channel 標記／排除（既有 excluded_channels 可重用）、內插、bipolar／連結參考、resample、epochs、baseline；每個 operator 都要有 canonical 參數、數值容差、staging 清理與 manifest record。
- **明確區分離線與線上濾波**：保留現有 zero-phase FIR 的語意；若日後新增 causal IIR，應是明確標示的新 operator／模式，不可悄悄替換既有 `filter` 行為，否則舊 Run 重現性會破裂。
- **Run 比較更完整**：保留原始 vs 衍生波形比較，增加 PSD／頻帶功率比較、品質與排除通道差異摘要；不聲稱臨床改善。
- **記錄缺失與邊界**：Preview 的 padding／`boundary_limited` 已具備，新增 operator 需沿用「依實際濾波器長度與 sfreq 計算，不用模糊固定秒數」的原則。

### 3.2 異常波形候選搜尋

- **保持圖層分離**：候選、品質警告、artifact evidence、原始 annotations 必須繼續獨立；「轉 Annotation／JSON」仍需明確確認且只寫衍生檔，不改原始 EDF/annotations。
- **提升可讀性**：將品質特徵與 artifact evidence 的具體原因呈現於 candidate／warning tooltip（例如「lineNoiseRatio 高於門檻」），避免只有分數；但不要把 evidence 當成確定偽影分類。
- **去噪預覽另開路徑**：若未來有 ICA/ASR 或 causal filter，只能先做預覽圖層或獨立處理，不能默默改變搜尋結果；候選分數不能跨 pattern 比較，仍維持非機率定位。
- **PyTorch ranker 的科學化**：在授權標註資料到位前維持 experimental，進一步補模型版本、feature schema、fallback 原因、與 heuristic 的對照；取得資料後才做訓練與外部驗證；不可由 seeded weights 推論臨床效果。
- **Montage 與空間**：現有 metadata 解析可視為日後空間特徵的基礎；若加入真正的重參考／montage 重算，必須是獨立 operator 並保留 `reReferenceApplied: false` 等既有溯源語意。

### 3.3 PyTorch 模型工作台

- **訓練可重現性**：把 config 中每個實際生效選項、增強、切分策略、前處理契約 hash寫入 model metadata／result；保留 source／checkpoint hash；與 AI Platform 模板核准及不可變評估流程的界線要清楚。
- **實驗能力**：增加 augmentation config、多 seed／LOSO/GroupKFold、early stopping／LR scheduler（可選）、class weight、AMP／gradient clipping（視裝置）；UI 要區分「研究選項」與「已生效」。
- **模型可信度**：新增 channel ablation、bandpass sanity、per-subject 指標、AUROC／AUPRC、ECE／可靠度圖、bootstrap 或正規信賴區間；報告需避免因果宣稱與小樣本過度解讀。
- **可解釋性**：新增空間濾波器 topomap、Haufe 活化模式、Captum IG 單筆歸因；先檢查通道順序與標準 10-05 座標是否齊全，缺失時顯示錯誤而非硬畫。
- **推論契約**：訓練完成後可匯出 ONNX（含 parity 測試），並讓後續即時系統使用同一 preprocessing contract；若模型輸入 shape 或濾波契約不同，必須拒絕部署。
- **模型生命週期**：完成驗收後與 AI Platform Evaluation Center 候選 ModelVersion 流程整合，而不是只手寫 `records.json`；任何報告不可被 UI 任意編輯。

### 3.4 即時串流

- **擴充而非取代**：保留既有 session 狀態機、ticket／Bearer Token／Origin／subprotocol、drop-oldest 對帳與錯誤 UI；新增能力應作為獨立 change 接入。
- **補齊 DSP 垂直切片**：先 causal filter + ring buffer + 暖機 + 斷線重置 + 與離線 FIR 差異的測試，再接推論；每個階段都要有可觀測指標（緩衝延遲、dropped、gap、filter transient）。
- **來源抽象**：fixture 來源已穩定；新增 LSL source 時保留 fixture 作為測試來源，並以 mock LSL sender 做自動化整合測試；不要直接讓 renderer 連 LSL。
- **二進位與錄製**：當需要 64 通道或高頻率時再引入 binary frame；錄製與 marker 對齊需有界 queue、最終 flush、磁碟容量檢查與明確語意；不要把即時錄製檔預設為已治理資料集。
- **推論與熱重載**：ONNX Runtime session 放後端／sidecar；模型與前處理 bundle 一起驗證、warm-up、原子替換；推論狀態與模型版本寫入紀錄，失敗保留舊模型。

## 4. 資料處理與雜訊處理規劃（整合視角）

| 層次 | 目前 App 覆蓋 | 建議補齊／強化 | 對應文件 |
| --- | --- | --- | --- |
| 來源與格式驗證 | EDF/BDF/BrainVision/EEGLAB/FIF（viewer/analysis）；PyTorch dataset 只 `.edf/.fif/.bdf`；串流只 fixture | 訓練資料集格式擴充／明確錯誤；LSL 來源驗證；來源時間戳與通道 metadata | doc 01、03 |
| 通道品質 | 候選搜尋後端有品質特徵與 bad/warning；分析與 viewer 無統一報告 | 共用 QA、可追溯原因、UI 警示、匯出品質報告；不自動刪資料 | doc 01、05 |
| 線性濾波（離線） | 分析工作台 filter（HP/LP/BP/Notch, MNE FIR zero-phase） | 參數預設與範例、Run 比較；讓訓練前處理也能引用同一契約；避免重複濾波 | doc 01、04 |
| 線性濾波（即時因果） | 無 | SOS notch/bandpass、stateful `zi`、暖機、gap 重置、與離線差異測試 | doc 03 |
| 重參考與 montage | 分析只有 average reference；候選只解析 metadata | bad channel 排除後 average reference、bipolar／連結參考、montage 視覺化與不重算邊界 | doc 01、02 |
| 壞通道／內插 | 分析只能人工排除；pattern 有品質判定 | 自動候選警示＋人工確認；可選內插（記錄方法、匯出衍生） | doc 01 |
| 與腦波重疊的偽影去噪 | 沒有實際清理；只有候選排序懲罰 | 先離線研究性 ICA/ASR/CCA/回歸，保留元件與門檻 provenance；不預設開啟；必要時才進即時 | doc 01 |
| 非平穩／時頻去噪 | 無 | Wavelet/EMD 作為研究工具或後續 operator；參數眾多，暫不列核心 | doc 01 |
| 重新取樣／Epoching／基線 | 只在 PyTorch worker 固定參數 | 分析工作台 operator 化；與訓練契約共用；數值容差與邊界規則 | doc 01、02 |
| 標準化／空間對齊 | 訓練 frozen z-score；無 EA | PreprocessingContract 版本化；EA 離線／線上、AdaBN、校準 split | doc 04 |
| 資料增強 | 無 | 可選 train-only 增強、config/metadata、效能與捷徑檢查 | doc 02 |
| 模型評估與防捷徑 | 基本指標＋規則式比較 | ablation、bandpass sanity、LOSO／多 seed、CI、校準與每受試者指標 | doc 02 |
| 可解釋性 | 無 | 模型空間濾波器 topomap、Haufe、IG；通道對齊檢查；唯讀衍生圖 | doc 02 |
| 串流／錄製／重播 | fixture 串流（無存檔） | Parquet raw/filtered/marker、有界寫入、關機 flush、重播與 epoch 重建 | doc 03 |
| 即時推論／部署 | 無 | ONNX export/parity、runtime、ring buffer、低延遲、bundle 版本 | doc 03、04 |
| 熱重載／校準 | 無 | bundle 原子替換、reload 序列化、狀態重置、audit | doc 04 |
| 治理與稽核 | 已有強治理與 audit；候選／模型驗收仍有邊界 | 新輸出（錄製、特徵、模型、報告）納入 lineage／隱私分類／audit；外部資料仍需授權 | 既有文件、doc 05 |

## 5. 關鍵風險與整合約束

1. **Train–serve skew（最高風險）**：目前工作台用離線 zero-phase FIR + train-only frozen z-score；方法論文件中的即時 pipeline 用因果 IIR + ring buffer，且不同範例用 per-trial Z-score 或 EA。任何部署方案都必須先統一 **PreprocessingContract**（濾波、參考、重取樣、視窗、單位、標準化、EA 順序）並做 parity 測試，否則模型上線會默默失準。
2. **模型與前處理不可分離**：熱重載或匯出 ONNX 時，模型檔、前處理參數、通道順序、window 長度、類別標籤順序必須綁成同一 bundle；只換模型檔不安全。
3. **研究與臨床邊界**：目前 app 是研究／教學工作站，無臨床認證；任何波形特徵對應病症、模型分數或可解釋性圖都不能寫成診斷結論。外部標註資料（CHB-MIT/TUH 等）在取得書面授權與標註定義前不得下載或納入驗證。
4. **安全邊界**：renderer 不可直接連 LSL/WebSocket/網路、不可讀任意路徑或啟動 Python；所有新 runtime 需走主程序／受控後端、loopback 位址、ticket、allowlist IPC 與 CSP `connect-src 'self'`。若新增本地埠／服務，必須評估 ticket、Origin、單一消費者、逾時清理與日誌脫敏。
5. **套件與封裝可用性**：App 目前不內嵌 Python／`.venv`；`onnxruntime`、`pylsl`、`pyarrow`、`scipy` 等可能不在使用者環境。新功能必須明確定義缺套件時的錯誤碼、健康檢查、UI 指引與離線降級，且不能破壞既有 Viewer／PSD／分析。
6. **數值與時間正確性**：濾波器狀態初始化、暖機、gap 重置、不同 chunk 大小 parity、downsample 抗 aliasing、marker 對齊（same-sample 多事件、late marker、browser/WS 延遲）、Parquet 最終 flush、有界 queue 的記憶體上限都要有測試；不能只測正常路徑。
7. **併發與資源**：LSL/推論/讀寫磁碟不可阻塞 FastAPI event loop；ONNX session 單執行緒；reload 控制面序列化；writer 與廣播 queue 有界；關閉順序和孤兒程序清理需比照既有 streaming e2e 測試。
8. **治理延續**：即時錄製檔預設 `source_unverified`／`local_only`；衍生 FIF、模型、圖表、報告不自動成為已治理資料集或臨床文件；若日後要 remote transfer，必須另過 gate 與 allowlist。
9. **UI 與架構紀律**：不任意新增 EEG 根層頁籤；沿用現有模組／side pane／tooltip／無障礙模式；新能力不應讓候選搜尋與原始波形語意混淆。
10. **參考範例已辨識的實作陷阱**（詳見 [`07-a0-a1-next-step-plan.md`](07-a0-a1-next-step-plan.md)）：EA 的絕對 `eps` 在 V 單位下會蓋過協方差；MNE `tmin/tmax` 包含端點（0–4 s @160 Hz 為 641 點，線上 4 s 為 640 點）；cross-host marker 需 `time_correction()`／`proc_clocksync` 且 late marker 不可默默丟棄；平均參考會使 EA 協方差降秩；頻段壓力測試必須由 raw 重新濾波；線上／校準／訓練前處理順序必須一致；參考範例的 `recorder` 區域變數不能由路由直接存取。
11. **小樣本統計限制**：目前工作台可用資料量有限；單一受試者約 45 trials、validation 約 9 筆的結果只能用於流程驗證，不能作為模型有效性或跨受試者泛化結論，必須以多受試者／多 seed／信賴區間支撐。

## 6. 建議推進順序（詳見 doc 06、07）

1. **A0（規格先行，P0）**：建立 `PreprocessingContract`（單位、通道順序、參考、濾波器類型／相位、精確視窗點數、標準化 profile、EA／Z-score 順序、時鐘與 marker 政策）與 legacy 相容性／測試矩陣；第一階段只做規格、現況盤點與相容性評估。
2. **A1（模型可信度驗證，P0）**：由 raw 重新做頻段壓力測試、channel ablation、LOSO／多 seed、每受試者指標與信賴區間；不以單一 accuracy 判定。
3. **A2（可解釋性，P1）**：topomap、Haufe 活化模式、IG；缺電極座標或順序不符要明確拒絕。
4. **B1（離線分析基礎，P1）**：共用通道品質報告、壞通道標記、可選內插、montage／bipolar／參考、resample、epochs、比較報告。**B2（ICA/ASR 等進階去噪）延後。**
5. **E（治理與模型生命週期）並行**：契約 hash、模型 card、audit、Evaluation Center 銜接。
6. **C → D（即時路線，P1/P2，分支）**：若目標是即時示範，A0 後先做 C 最小切片（stateful causal filter + ring buffer + mock LSL），再接 D；不可直接跳過前處理契約做推論。

## 7. 待決策問題

1. 下一步主要目標是 **離線分析可信度**、**PyTorch 模型工作台強化**，還是 **即時串流／BCI**？不同目標的最短路徑不同（見 doc 06）。
2. 是否接受新增 Python 相依與封裝需求（`onnxruntime`、`pylsl`、`pyarrow` 等）？若否，需限制在現有 MNE/NumPy/SciPy/PyTorch 環境可做的離線功能。
3. 是否有真實 EEG 裝置或可用 LSL 串流可做硬體測試？目前只有 fixture；若無，先以 mock LSL／重播錄製檔驗證。
4. 是否已有授權標註資料或可用來做外部驗證的資料集？在沒有之前，所有候選／模型準確度宣稱都必須保持研究定位且不得引用未授權資料。
5. 即時功能是否需要在 App 打包環境中自帶 Python／runtime，或先接受依賴使用者 `.venv`？這會顯著影響部署方案大小與複雜度。
6. 是否需要將即時錄製與模型正式納入既有治理／Evaluation Center（不可變紀錄、audit、model card），或先做研究性本機 artifact？


## 目前實作與缺口狀態（2026-12-23 更新）

| 能力 | 現況（已可在 App 操作） | 仍屬研究／後續邊界 |
| --- | --- | --- |
| EEG 前處理與分析 | Filter／Average／Resample／Bipolar／Channel Reference／人工壞通道內插／Wavelet／Regression（v2 Recipe）；Montage 互動編輯器（reference plan 加入 Recipe、Montage JSON 匯出）；ERP、TFR、Topography、ICA 元件人工管理與清理預覽、Source Localization 預覽、Causal IIR 預覽、SNIRF 匯出與 `.snirf` fNIRS 摘要、JSON／SVG／PNG 報告匯出 | 所有進階工具為研究／教學預覽，非臨床診斷；Source Localization 非個人化頭模型；ASR 尚未作為正式 Recipe operator |
| PyTorch 訓練與評估 | 進階訓練選項（LR scheduler／early stopping／class weight／AMP／gradient accumulation／clipping／torch.compile）與 checkpoint 續訓；multi-seed／subject-wise k-fold／channel ablation／單一超參數 sweep（paired t-test、bootstrap CI、Holm 校正）；ONNX／TorchScript parity 匯出、CPU-GPU latency／大小／記憶體量測、AdaBN／fine-tune 跨受試者校準（排除保留 test）；calibration reliability diagram／normalized confusion matrix | 外部驗證與正式 A1 Gate 仍 blocked／not_executed；threshold policy provisional；小樣本統計僅供流程驗證；`models/<id>/records.json` 與 AI Platform evaluation ledger 尚未回寫 |
| 即時串流與推論 | causal DSP／二進位 packet；研究性 ONNX 推論 session、滑動窗 balanced accuracy／per-class recall 看板、模擬／人工標註、zero-phase FIR／resample 視窗模擬明示 `offline_window_emulation` | 不宣稱離線 parity 或臨床準確度；遠端 x570 streaming（WSS/TLS）與 LSL 硬體 adapter（`pylsl` 可選）仍待後續；無實體裝置擷取 |
| 服務與封裝 | `MIA_BACKEND_SERVICE_ROLE`／scoped token／`service/status`／training・evaluation ASGI 入口；不可變 local-only Artifact Registry；bundled Python runtime（`resources/python`、`requirements-bundled.txt`、`prepare-bundled-python.sh`）與設定／環境變數覆寫 | Docker 固定 digest worker image 尚未建立／發佈（實際 Docker gate skipped）；bundled runtime 增加安裝包體積；需執行 dist／deploy 驗證 |
| 工具與治理 | PyTorch 官方文件 tooltip；可選 loopback 本機 LLM 導讀（AI 生成標示、快取、設定頁）；append-only audit／provenance 繼承 | 本機 LLM 僅 loopback 且未設定不影響規則工具；不下載未授權資料，不宣稱外部準確度 |

本表僅整理目前 repo 實作與限制；方法論內容與未來方案仍以本目錄其他章節及 OpenSpec change 為準。
