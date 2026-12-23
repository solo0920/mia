# 跨受試者校準、領域對齊與模型熱重載

本文件整理跨受試者 EEG 的領域偏移、少量標籤校準策略（AdaBN、凍結層微調、差異學習率）、歐幾里得對齊（離線與線上）、模型／前處理契約版本化，以及零中斷熱重載與狀態重置規則。內容供研究與工程規劃參考。

## 1. 為何跨受試者準確率驟降

每位受試者的頭骨厚度、頭皮電導、腦溝回形態、電極阻抗、帽子配戴位置、Alpha／Mu 峰值頻率、眨眼／咬牙習慣與當日狀態都不同；這些差異造成 input distribution 的 **domain shift**：

- 空間協方差矩陣（通道間相關結構）不同。
- 訊號縮放與漂移不同。
- 頻譜峰值位置不同（例如 Mu 波 9.5 Hz vs 11 Hz）。
- session 之間電極阻抗與接觸品質也會漂移。

### 1.1 策略選擇（依可用標籤量）

| 新受試者有標籤 trial 數 | 建議策略 | 說明 |
| --- | --- | --- |
| 0（只有無標籤連續訊號） | **Online EA**（空間白化）＋（可選）**AdaBN** | 不需標籤；用 1–2 分鐘穩定訊號估協方差／更新 BN 統計 |
| 約 10–30 | 凍結 `block1`（或特徵萃取出器），只微調 `block2` 與分類頭 | 保留通用時空濾波器，降低小樣本過擬合 |
| 約 40 以上 | 全網路差異學習率微調 | `block1` 用很小 LR（如 0.1×），`block2` 中 LR，分類頭正常 LR |
| 有跨 session 資料 | 另留校準後的驗證／session split | 不可把校準資料全用來調參後仍宣稱獨立驗證 |

上述門檻是實務經驗值，不是保證；應以 held-out calibration/session 資料決定，且避免把校準集準確率練到 100%。

## 2. AdaBN（Adaptive Batch Normalization）

想法：卷積濾波器具一定通用性，但 BatchNorm 的 `running_mean`／`running_var` 綁定訓練受試者分布；只更新 BN 統計量即可往新受試者對齊，無需標籤或梯度。

參考做法：

1. 設 `model.eval()` 避免 Dropout 等行為；僅把 `nn.BatchNorm2d` 切到 `train()`。
2. 對每個 BN 層：`reset_running_stats()`、`momentum = None`（PyTorch 以累積移動平均精確統計當前資料，而非緩慢 EMA）。
3. 以新受試者校準資料（無標籤即可）做前向傳播（`torch.no_grad()`）更新 BN 統計。
4. 還原各層 `momentum` 與 `eval()`。

注意：

- **凍結 `block1` 時必須同時 `block1.eval()`**：`requires_grad=False` 只停止更新權重，不會阻止 BN 在 `model.train()` 時用小型 calibration batch 覆寫統計，反而破壞剛做好的 AdaBN。
- AdaBN 只調整分布，不改變分類邊界；若新受試者任務特徵完全不同，仍需少量標籤微調。
- 校準資料應先經過與推論一致的濾波／品質檢查；不要用含大量爆音的資料更新 BN。
- 若模型改用 GroupNorm／LayerNorm，AdaBN 概念不同，需重新設計。

## 3. 少量標籤微調

### 3.1 凍結策略與學習率

```text
freeze_block1 = True（適合 < 40 trials）
  - block1: requires_grad=False，且 block1.eval()
  - block2 + classifier: lr = base_lr（例如 1e-3）

freeze_block1 = False（適合 >= 40 trials）
  - block1: lr = base_lr * 0.1
  - block2: lr = base_lr * 0.5
  - classifier: lr = base_lr
```

其他建議：

- 先對新受試者做 AdaBN，再進行微調。
- 使用 `AdamW`、較高 weight decay（例如 1e-2–2e-2）、`label_smoothing=0.05`、gradient clip（例如 max norm 1.0）。
- epochs 控制約 15–30，batch size 依資料量調整（例如 4–8），不可過大或過小。
- 保留一個 calibration 內部驗證切分（或 cross-validation）避免只看訓練準確率。
- 微調後要再跑一次前處理契約與輸入形狀檢查，且儲存微調前後版本與 hash。

## 4. 歐幾里得對齊（Euclidean Alignment, EA）

### 4.1 原理

對每位受試者，以 trial 矩陣 \(X_i \in \mathbb{R}^{C \times T}\) 計算平均空間協方差：

\[
\bar{R} = \frac{1}{N} \sum_{i=1}^{N} \frac{1}{T} X_i X_i^\top
\]

再做白化轉換：

\[
\tilde{X}_i = \bar{R}^{-1/2} X_i
\]

理想上所有受試者的平均空間協方差都被拉近單位矩陣，降低空間分布差異。EA 是無標籤、線性的空間對齊，計算成本低。

### 4.2 離線做法（契約 v1：校準段估計、float64、凍結共用）

- **必須按受試者分開估計 \(\bar{R}\)**，不可把不同受試者混在一起；且契約 v1 **只能由預先指定的校準段**（不含評估／測試／final holdout）估計，評估資料不得參與。估計以 **float64** 計算，記錄校準來源資料（dataset／split／subject／file hash 或等價識別）、`calibration_sha256`、`rbar_sha256`（矩陣 canonical hash）、`rbar_dtype=float64`、`rbar_frozen=true`。
- **共識矩陣凍結後**：離線訓練／評估與線上推論 MUST 共用同一凍結 \(\bar{R}\) 與 hash；不得因評估資料或線上串流重新估計。`covariance_estimator=center_sample`（通道去均值，`R = X_c X_c^T/(T−1)`，T≥2）。
- 以對稱矩陣特徵分解 `np.linalg.eigh` 計算 \(\bar{R}^{-1/2}\)；`relative_eigen_floor` v1 固定預設 `1e-6 × λ_max`（只可明示覆寫並記錄），`relative_psd_tolerance` 預設 `1e-9 × λ_max`；不要加固定的 `1e-6`。MNE 原始資料單位是伏特，EEG 方差約 \(10^{-10}\)，固定 `eps=1e-6` 會完全蓋過訊號，使 EA 退化成整體縮放。契約建議統一轉成 µV 後計算，且在 V 與 µV 下都有尺度不變測試。
- **參考與 EA 的順序**：Average Reference 會使通道和為 0，協方差矩陣秩最多 \(C-1\)，直接反演會放大雜訊或失敗。預設政策固定為 `reference → EA`；對 rank-deficient covariance **預設 `eigenvalue_policy=truncate`**（依 `relative_eigen_floor` 門檻截斷），`floor` 僅保留為明示的數值穩定策略且不得被解釋為恢復秩。必須在 flooring／truncation 前計算 `effective_rank`，分開記錄 `truncated_eigenvalue_count`／`floored_eigenvalue_count`、`negative_eigenvalue_count`／`minimum_eigenvalue_before_policy`、`raw_condition_number`／`effective_condition_number`、`reference_policy` 與 `ea_metadata_version`／`ea_metadata_sha256`；`EA → reference` 僅保留為明示的實驗比較政策，不得為預設或混算。程式不得自行調整順序，未指定 policy 或數值不穩時必須拒絕，不可靠加一個絕對 eps 就宣稱可逆。
- 輸入 epoch 若已做濾波，EA 應在**同一濾波階段之後**計算；不要把原始與濾波資料混算。
- 若資料包含多個 session，只能由事先指定的校準段估計並記錄來源，不得把評估 session 混入。

### 4.3 線上做法（Online EA）

- **契約 v1 預設**：線上推論載入離線校準段估計並凍結的同一 \(\bar{R}\) 與 `rbar_sha256`（float64），直接以同一矩陣做對齊；**不得在評估／線上串流中重新估計**，也不得離線／線上各自使用不同矩陣。缺校準來源、hash 不符或試圖以評估／串流資料重估 → 拒絕。
- 線上若載入凍結矩陣後出現長時間斷線或換受試者，必須重新載入對應的新校準矩陣（新 hash），不得沿用前一人的 \(\bar{R}\)。
- 以下為**非契約 v1 的實驗性未來模式**，不得混入 v1 或預設啟用：以滑動視窗／EMA 增量更新 \(\bar{R}\)、偽影爆衝時跳過更新、shrinkage、定期重算 `eigh`；若未來需要，必須另立版本化契約並重新驗證離線／線上 parity 與評估資料隔離。

### 4.4 EA 與 Z-score 的順序

- EA 已把通道變異數大致白化，理論上可不再做 per-trial Z-score；若仍要保留，**離線訓練與線上推論的順序必須完全一致**（例如一律 `filter → EA → z-score` 或 `filter → z-score → EA`）。
- 若使用 train-only 凍結 Z-score，EA 後的分布統計也要用 train split 重新 fit 並凍結；不可在推論時即時更新模型統計。
- **校準資料必須走同一管線**：若線上推論是 `filter → EA → 推論` 且移除 Z-score，校準／微調資料不能仍是 `filter → Z-score` 而沒有 EA。參考範例的 `load_epochs_from_parquet` 只做 z-score，直接餵給已開 EA 的模型會嚴重錯配；應由同一個契約／transform runner 產生訓練、校準、評估與線上特徵。
- 常見錯誤是訓練時沒 EA、線上卻開 EA（或反之），這會造成特徵分布嚴重不匹配。

## 5. 前處理契約（Preprocessing Contract）

參考架構的核心教訓：**模型檔本身不足以部署**。必須把以下項目封裝成版本化契約，與模型 checkpoint 一起驗證：

| 項目 | 範例 | 風險 |
| --- | --- | --- |
| 取樣率與通道順序 | 160 Hz、64 通道 `Fp1…` | 順序錯置會讓模型看到錯亂空間關係 |
| 濾波器 | 離線 FIR zero-phase 1–40 Hz vs 線上 causal IIR order 4 | 相位與通帶差異造成 train-serve skew |
| Notch | 60 Hz、Q=30（或省略） | 地區 50 Hz 需調整 |
| 參考 | average reference／原本參考；固定預設 `reference → EA`，rank-deficient 預設 `truncate`、`floor` 僅明示數值穩定，`EA → reference` 僅實驗比較 | 影響所有通道振幅；先平均參考再 EA 會缺秩，需保留 `effective_rank`、truncated／floored count 與 raw／effective condition number，不得被 floor 掩蓋 |
| 標準化 | per-trial Z-score vs train-only frozen mean/std vs RobustScaler vs none | 最常見不一致來源；不同任務可能不適合 per-trial |
| 空間對齊 | EA on/off、順序、eigenvalue policy、校準矩陣來源與凍結 hash | 訓練／校準／推論共用同一凍結 \(\bar{R}\)（float64）；契約 v1 不在評估或線上資料重估；固定 eps 在 V 單位下會失效 |
| 視窗 | `tmin`/`tmax`、**精確 `n_times`**、端點是否包含 | MNE 包含端點（0–4 s @160 Hz = 641）；線上 4 s = 640；必須明確切片與驗證 |
| 單位 | µV vs V | 差 10^6 倍；EA eps 與統計量會受影響 |
| 模型輸入形狀 | `(1,1,64,640)` | 載入／推論時必須驗證 |
| 校準／推論管線 | 訓練、校準、離線評估、線上推論共用同一 transform runner | 只換模型或只換前處理都會造成隱性失準 |

**契約應包含可計算 hash**（canonical JSON SHA-256），寫入 model metadata、推論紀錄與每次錄製 session 的標頭。完整 schema 與 A0 測試矩陣見 [`07-a0-a1-next-step-plan.md`](07-a0-a1-next-step-plan.md)。

## 6. 模型熱重載（Hot Reload）

### 6.1 設計原則

- 熱路徑（LSL 接收、濾波、推論、WebSocket 廣播）不可被模型載入阻塞。
- 控制面在背景載入新 ONNX 模型（或 PyTorch 模型）並完成形狀驗證與 warm-up；失敗時舊模型保持服務。
- 以**不可變的 ModelBundle**（session、input/output 名稱、model path、version、preprocessing contract）一次替換 active reference；推論端先用區域變數取得 snapshot，完成本次推論，舊 session 再由 GC 回收。
- Python 中單純屬性替換在 CPython 通常原子，但**不是跨實作／多執行緒同步保證**；控制面應加鎖序列化並發 reload，推論只讀取快照。若未來改多程序／多 worker，需共享版本與 reload 廣播。
- 形狀驗證不可只比較 `list(inp.shape) == [...]` 而忽略動態維度；若模型有 `None`／symbolic dim，應確認執行時形狀與契約。建議匯出固定形狀避免歧義。
- **模型與前處理必須一起切換**：只換模型但沿用舊濾波／標準化／EA 是本設計最危險的 bug。ModelBundle 應同時包含 preprocessing contract，替換時兩者原子生效；若新模型需要不同視窗長度或濾波器，必須連同 ring buffer、filter、aligner 一起重建。
- 每次 reload 寫 audit／log：舊版本、新版本、hash、時間、操作者／來源；推論紀錄應可標註當時模型版本，便於回溯。

### 6.2 與既有 App 邊界的整合注意

- 若在 FastAPI 後端提供 `POST /api/v1/model/reload`，需沿用既有 Bearer Token 驗證；路徑只能用伺服器端允許的模型目錄／ID，不可接受任意本機絕對路徑。
- 使用 `asyncio.to_thread` 或背景 worker 做檔案載入與 warm-up，避免阻塞 API event loop。
- 若熱重載物件存在主程序或本機 sidecar，renderer 只能透過 allowlist IPC 查詢狀態與觸發 reload，不可直接連 HTTP 或讀模型檔。

## 7. 狀態重置規範

| 操作場景 | LSL／濾波器狀態 (`zi`) | EA 凍結矩陣 (`rbar_sha256`) | 預測平滑 (`ema_probs`) | Parquet 錄製 |
| --- | --- | --- | --- | --- |
| 同受試者熱重載微調模型（前處理契約不變） | 保留（不中斷） | 保留（同一凍結矩陣與 hash） | 重置（避免混到舊模型輸出） | 繼續寫入（記錄模型版本 marker） |
| 熱重載但前處理契約／視窗長度／濾波器／EA 設定改變 | **重置**並重新暖機 | 重新載入對應校準段凍結的新矩陣（新 hash）；不符拒絕 | 重置 | 開新檔或於檔中標記契約切換；不可混算 |
| 切換至新受試者 | 重置（阻抗與接觸不同） | 載入新受試者校準段凍結矩陣（不可混入前一人協方差） | 重置 | 關閉舊檔，開啟新受試者 Parquet |
| LSL 訊號斷層 > 0.5 s | 重置（消除斷裂階躍） | 保留（凍結矩陣不因斷線重估；需換受試者時另行載入） | 重置 | 繼續寫入（時間戳自然呈現斷層；必要時標記 gap） |
| 模型／前處理驗證失敗 | 不動 | 不動（不替代不同 hash 矩陣） | 不動 | 不動，保持舊模型 |

## 8. 驗證與注意事項

- 跨受試者流程不可用 calibration 同一批資料同時調參與報告最終準確率；至少分成 calibration-fit 與 calibration-validation，或另留 session。
- EA、AdaBN、微調都會改變輸出分布，必須在相同模型版本、相同切分下做 ablation 對照（原始 vs AdaBN vs EA vs 微調）。
- 任何「跨受試者提升 X%」都要以多受試者、多 seed、confidence interval 驗證；EEG 小樣本波動大。
- 保持研究定位：校準後模型仍只能用於研究／教學輔助，不宣稱臨床診斷或治療效果。
