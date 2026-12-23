# EEG 模型訓練、資料增強與可解釋性

本文件整理以 **MNE-Python（前處理）＋ PyTorch EEGNet（端到端模型）** 為核心的訓練流程、資料增強、防範「偽影捷徑」的驗證策略，以及空間濾波器地形圖、Haufe 活化模式與 Captum 單筆歸因。內容供研究與教學參考，非臨床診斷；模型分數與可視化都不能單獨作為醫療結論。

## 1. 流程總覽

```text
原始 EEG 檔（EDF/BDF/BrainVision/EEGLAB/FIF）
  → MNE 讀取、事件擷取、濾波、重參考／重取樣、epochs
  → Channel-wise 標準化（train-only fit 並凍結，或逐 trial 標準化）
  → subject-wise train / validation / held-out test 切分
  → （可選）資料增強（僅 train）
  → PyTorch EEGNet 訓練
  → validation 選最佳 checkpoint
  → test 受試者驗收 + 捷徑／壓力測試 + 可解釋性檢查
  → 匯出模型／前處理契約／model card
```

### 1.1 參考範例：PhysioNet EEGBCI 運動想像

- MNE 內建 `mne.datasets.eegbci.load_data(subject, runs)`，常用 runs `[6, 10, 14]`（對應雙手／雙腳運動想像任務），採樣率約 160 Hz、64 通道。
- 事件 T1（雙手握拳）與 T2（雙腳移動）映射為 0/1；視窗 0–4 秒、`baseline=None`、`preload=True`。
  - **端點陷阱**：MNE `Epochs` 的 `tmin`／`tmax` 預設包含端點，0–4 秒 @160 Hz 會得到 **641** 點（`round(4*160)+1`），而線上 4 秒環形緩衝是 **640** 點。若離線匯出 641 點模型、線上餵 640 點，ONNX／模型形狀驗證會失敗；必須在契約明定 `n_times` 與端點語意並做切片測試。
  - **樣本量警語**：若只用單一受試者（例如約 45 個 trials、validation 約 9 筆），準確率與 validation 差異的統計參考價值很低，不能拿來宣稱模型有效或比較方案優劣；需多受試者／多 seed／信賴區間，或至少明示「樣本不足，僅供流程驗證」。
- 典型前處理：60 Hz 陷波（歐陸資料改 50 Hz）→ 1.0–40.0 Hz 帶通（FIR `firwin`）→ 事件切片。
- MNE 預設濾波是**離線零相位 FIR**，不可直接假設與線上因果 IIR 的波形／相位一致；若模型要部署到即時系統，訓練前處理必須對齊同一種濾波契約（見 doc 03、04）。

### 1.2 標準化：兩種做法與取捨

| 做法 | 計算方式 | 優點 | 風險／適用 |
| --- | --- | --- | --- |
| Per-trial channel-wise Z-score | 每個 trial、每個通道用自己的 mean/std 標準化 | 推論不依賴訓練統計；可即時適應阻抗漂移；實作簡單 | 會抹除 trial 間的絕對振幅資訊；不適合偵測高振幅棘波等依賴振幅大小的任務；與全局凍結統計混用會造成 train-serve skew |
| Train-only frozen Z-score | 只用 train split 計算每通道 mean/std 並凍結，存進 model package | 保留振幅相對關係；部署一致性佳；可重現 | 需要保存並在推論／驗收載入統計；新受試者或新 session 阻抗差異大時可能需要校準／EA |
| RobustScaler | 中位數與 IQR（或 MAD） | 抗離群值、適合高振幅偽影或絕對振幅任務 | 需凍結統計與版本；仍可能受極端劣質通道影響 |

**建議：** 一個模型只能有一份明確、版本化的標準化契約；若日後改成 EA 或 AdaBN，必須與濾波契約一起納入模型 bundle（詳 doc 04）。

## 2. EEGNet 架構原理

輸入張量形狀為 `(Batch, 1, Channels, Time)`，刻意比一般 1D-CNN 多出前兩維，讓時間濾波與空間濾波分離：

| 區塊 | 層 | 作用 | 輸出概念 |
| --- | --- | --- | --- |
| Block 1 | `Conv2d(1, F1, kernel=(1, kernel_length))` | 在時間軸上學可微分的帶通／濾波器組 | `(B, F1, C, T)` |
| Block 1 | `BatchNorm2d(F1)` | 穩定特徵分布 | 同上 |
| Block 1 | `Conv2d(F1, F1*D, kernel=(C, 1), groups=F1)` | Depthwise 空間濾波（類似可微分 ICA/CSP），跨電極線性組合 | `(B, F1*D, 1, T)` |
| Block 1 | `BatchNorm2d`、`ELU`、`AvgPool2d((1, 4))`、`Dropout` | 非線性、降採樣、正則化 | 時間降 4 倍 |
| Block 2 | Depthwise `Conv2d(1, 15)`（或可調）、Pointwise `1×1 Conv2d` | Separable Conv：先時間特徵再通道混合 | `(B, F2, 1, T/4)` |
| Block 2 | `BatchNorm2d`、`ELU`、`AvgPool2d((1, 8))`、`Dropout` | 再次降採樣（累計 32 倍） | 時間降 32 倍 |
| 分類頭 | `flatten` → `Linear(F2 * pooled_samples, n_classes)` | 輸出 logits | `(B, n_classes)` |

### 2.1 為什麼不用單一 `Conv1d(Channels, …)`

- `Conv1d` 直接混和電極與時間，參數多、在小樣本 EEG 容易過擬合，也失去「空間濾波器可解釋」的結構。
- EEGNet 的 temporal conv 參數量少，depthwise spatial conv 只有 `(F1*D) × C` 個權重，總參數通常不到 3,000，適合小資料。
- `kernel_length` 建議奇數以確保 `padding = k // 2` 對稱；Block 2 的 temporal kernel 若使用偶數長度與對稱 padding，可能造成時間長度多 1，分類頭 flatten 維度需用實際輸出維度或公式驗證，避免某些 `samples` 組合出現 shape mismatch。

### 2.2 訓練設定參考

- Loss：`CrossEntropyLoss`（可選 `label_smoothing`，小資料有助抑制過度自信）。
- 優化器：`AdamW`（如 `lr=1e-3`、`weight_decay=1e-2`）。
- 驗證：每個 epoch 以 validation balanced accuracy／macro F1 選最佳 checkpoint，而不是只看 train loss。
- 可選：gradient clipping、LR scheduler、early stopping、class weight、AMP；任何新增選項都要在 UI 與 model metadata 顯示實際生效值。
- 不要用 test 受試者做超參數選擇或 checkpoint 選擇；test 只用於最終驗收。

## 3. 資料切分與防洩漏

1. **以受試者為單位切分**：`GroupKFold`／Leave-One-Subject-Out（LOSO）／固定 subject-wise train/validation/reserved-test。不可把同一人的 trials 隨機打散到 train 與 validation。
2. **以 session／時段為單位檢查**：同一天連續錄製的 trials 可能共享電極阻抗與基線漂移；跨日驗證更能反映泛化。
3. **前處理統計只在 train fit**：濾波參數雖可固定，但標準化 mean/std、PCA/ICA 元件、偽影門檻等都不可使用 validation/test 資料。
4. **多 seed／多 fold**：小樣本下單次切分差異很大，應報告平均與變異／信賴區間；不要把單次高分當結論。
5. **受試者指紋風險**：同一人背景腦波、頭型、阻抗、alpha 峰頻率都可能讓模型「認人」；未嚴謹切分時 validation 95% 可能只是記住受試者。

## 4. 資料增強（EEG 專用）

EEG 不可像影像一樣任意上下翻轉、旋轉或縮放，因為會破壞空間拓樸與頻率物理意義。有效增強必須保留神經生理語意，並刻意降低模型對偽影／單一通道／固定時間點的依賴。

| 類別 | 技巧 | 做法（參考） | 設計目的 | 注意事項 |
| --- | --- | --- | --- | --- |
| 時域 | Smooth Time Masking | 隨機遮蔽每個 trial 約 5–15% 連續時間段（歸零或平滑過渡） | 避免只靠單一瞬間突發波形（如單次眨眼）判斷 | 不要在小視窗遮蔽過大比例；邊緣平滑可避免假高頻 |
| 時域 | 隨機裁切／時間平移（Cropped Training） | 4 秒 trial 每次隨機取 2–3 秒或微幅平移輸入 | 增加有效樣本、學平移不變性 | 裁切後模型輸入長度需一致；不要切掉任務關鍵區段而不驗證 |
| 時域 | 微幅 Gaussian Noise | 加入約通道標準差 5–10% 的白雜訊 | 模擬熱雜訊與接觸微抖 | 不可過量；對絕對振幅任務要更保守 |
| 空間 | Channel Dropout | 隨機將 1–2 個電極訊號歸零 | 降低對單一電極（尤其 Fp1/Fp2）依賴；模擬電極脫落 | 標準化後歸零等於平均值；要有足夠冗餘通道 |
| 空間 | 左右對稱翻轉（Channels Symmetry Swap） | 互換 10-20 奇／偶（左／右腦）電極並同步對調標籤 | 左右對稱任務（左手 vs 右手）可倍增資料 | 僅適用左右對稱且標籤也對稱的任務；非對稱 montage 或病灶側不適用 |
| 頻域 | Frequency Shift | 以 Hilbert 轉換將離散頻譜微調 ±0.5–1.0 Hz | 適應不同人 Alpha/Mu 峰值頻率差異 | 需重建解析訊號，保留相位；處理不當會產生邊界失真 |
| 頻域 | Narrow Bandstop Masking | 隨機移除一小段頻率（如 1–2 Hz 寬） | 避免模型依賴特定工頻殘留或單一頻率 | 不可移除關鍵任務頻段；要記錄增強參數 |
| 片段重組 | Segmentation & Recombination（S&R） | 同類別不同 trial 各切 1 秒片段再拼成新 trial | 小樣本下常有效增加多樣性 | 拼接邊界不連續可能產生假高頻；需平滑或只用於非相位敏感任務 |

### 4.1 實作原則

- 增強只在 **train** 階段啟用，且僅在訓練模式（`model.training`）；validation/test 不做增強。
- 增強順序建議在標準化之後（或依任務定義固定順序），並把增強設定寫入 model metadata／config，才能重現。
- 對「絕對振幅」敏感的任務（棘波偵測、低電壓偵測、振幅分類）不要用 per-trial Z-score 或隨意縮放振幅；以 robust 統計與更保守的增強為主。
- 增強不是萬靈丹：若 validation 提升但 channel ablation／頻段壓力測試變差，可能只是模型更依賴偽影或增強造成的假象，需回到資料與前處理檢查。
- 典型的 `nn.Module` 增強器（time mask + channel dropout + noise）可放在 GPU batch 上執行以降低 CPU 資料載入瓶頸；但 `S&R`、Hilbert 頻移等較複雜操作可考慮離線／CPU 預處理並快取。

## 5. 防範「偽影捷徑」的驗證策略

高 validation 分數可能來自 EOG（眨眼）、EMG（咬牙）、基線漂移或錄製場次差異，而非任務相關腦波。建議四道防線：

### 5.1 嚴格資料切分

- LOSO／GroupKFold／session-based split；同一受試者不可跨 train/validation 洩漏。
- 任何資料集版本、受試者清單、切分 hash 都要保存於 lineage。

### 5.2 邊緣與前額電極消融（Channel Ablation）

- 訓練完成後，遮蔽最容易受眨眼／咬牙污染的前額與顳葉邊緣電極（如 **Fp1、Fp2、AF3、AF4、F7、F8、T7、T8**），重新評估。
- 判讀：運動想像模型理論上應集中在中央溝感覺運動區（**C3、C4、Cz**）；若遮蔽 Fp1/Fp2 後準確率暴跌，代表模型大量依賴眨眼／前額訊號。視覺誘發任務應關注枕葉 O1/O2；若遮蔽邊緣電極反而提升，也要檢查是否過擬合雜訊。

### 5.3 頻段壓力測試（Bandpass Sanity Check）

**必須從 raw（尚未帶通）重新開始**，不可拿已經過 1–40 Hz 帶通的陣列再做 >40 Hz 高通，否則高頻早已被濾掉，測不出肌電捷徑。流程：

1. 讀取 raw（或未濾波來源），跳過原本的 1–40 Hz 帶通。
2. 分兩組做極端濾波，再套用其餘與正式評估一致的前處理（參考、重取樣、切片、依契約的標準化）：
   - **高通 > 40 Hz**：只留純高頻（多為 EMG 雜訊）。
   - **低通 < 4 Hz**：只留低頻（多為眨眼 EOG 與基線漂移）。
3. 將兩組結果送進同一個已訓練模型。

判讀：若模型在「>40 Hz 純高頻雜訊」仍遠高於隨機（例如 >70%），或只靠 <4 Hz 低頻仍高分，表示模型在用偽影作弊，需回頭做 ICA/ASR／品質排除、調整前處理、加入增強或重新設計實驗。測試需保存 raw 來源 hash 與濾波參數，確保可重現。

### 5.4 空間權重與可解釋性稽核

- 對 EEGNet 空間卷積權重畫頭皮地形圖；或使用 Grad-CAM／Integrated Gradients 檢查關注區域。
- 判讀原則：
  - 運動想像健康模型：高權重熱區應靠近中央溝 C3/C4/Cz。
  - 眨眼／眼動作弊：多數濾波器熱區鎖在眼眶前額（Fp1/Fp2/AFz）。
  - 咬牙／肌電作弊：熱區集中在頭部兩側邊緣（F7/F8/T7/T8）或後頸／枕下邊緣（Iz、O1/O2 邊界）。
- 注意：**原始空間濾波器權重 W 是濾波器，不是訊號來源活化圖**。模型可能給雜訊電極大權重來「抵銷」其他電極雜訊；要更嚴謹歸因需用 Haufe 活化模式（見下節）。

## 6. 可解釋性分析方法

### 6.1 必要前置：通道座標與對齊

1. 先標準化電極名稱：PhysioNet EEGBCI 常帶點號（如 `Fc5.`），需 `mne.datasets.eegbci.standardize(raw)`；其他來源需用自身 naming convention 對應到標準名稱。
2. 設定 montage：如 `mne.channels.make_standard_montage("standard_1005")` 後 `raw.set_montage(montage)`。
3. **通道順序必須一致**：`plot_topomap` 只吃位置陣列，若權重順序與 `info['ch_names']` 不一致會默默畫錯；缺少／多出電極時應明確報錯或重新對齊，不要猜測。
4. 僅支援有座標的頭皮電極；bipolar、內生電極或 unknown 名稱需另處理。

### 6.2 EEGNet 空間濾波器地形圖

- EEGNet 的 depthwise spatial conv 位於 `model.block1[2]`（以典型 Sequential 順序而言）；權重形狀 `(F1*D, 1, C, 1)`，可壓成 `(F1*D, C)`。
- 以 `F1 × D` 子圖呈現每個時間濾波器對應的空間濾波器，使用共用對稱色階 `vlim` 方便比較；`RdBu_r` 以 0 為中心。
- 解讀：這只是空間濾波器 \(W\)，不是直接的大腦活化位置；權重正負也不等於興奮／抑制。

### 6.3 Haufe 活化模式（Activation Pattern）

針對線性空間濾波器，Haufe et al. (2014) 建議將濾波器權重轉成活化模式，才能反映輸入特徵與模型輸出的關係：

\[
A = \frac{\Sigma_Z\,w}{w^\top \Sigma_Z w + \varepsilon}
\]

- EEGNet 的空間濾波器輸入不是原始腦波 \(X\)，而是**經過第一層時間卷積與 BatchNorm 後**的特徵圖 \(Z\)：形狀 `(N, F1, C, T)`。
- 對每個時間濾波器 \(i\)，取其輸出 \(Z_i\) 在 `N × T` 上的通道協方差矩陣 \(\Sigma_{Z_i}\)，再乘上對應的空間權重 \(w\)（每個 \(D\) 子濾波器各自計算），並除以投影變異數標準化。
- 實作要點：
  - 在 `torch.no_grad()` 下取得 \(Z\)（例如 `block1[1](block1[0](x))`，依實際 Sequential 索引確認）。
  - `z_i` 需整理成 `(C, N*T)` 後 `np.cov`，得到 `C×C`。
  - 權重順序要與 `info` 一致；協方差奇異時加微小 \(\varepsilon\)，或只用 train/validation 的足夠樣本估計。
- 判讀：活化模式通常比原始濾波器權重更接近「哪些電極的訊號支持這個濾波器輸出」；仍不能宣稱因果或臨床定位。

### 6.4 Captum Integrated Gradients 單筆歸因

用於回答「這一筆 trial 中，模型在哪些時間點、哪些電極上受到最大影響」：

- `IntegratedGradients(model)`、baseline 用全零張量（於標準化空間中代表均值參考）、`n_steps=50`；輸入需 `requires_grad_(True)`。
- 得到 `attr_map` 形狀 `(C, T)` 後：
  - 每個時間點的總重要度可用 `sum(abs(attr_map), axis=0)`，取峰值時間 `peak_idx`。
  - 左圖：`(C, T)` 熱圖（色階用 99 百分位避免單一離群值壓縮）。
  - 右圖：峰值時間切片的通道歸因，以頭皮地形圖呈現。
- 正負歸因：`RdBu_r` 中紅色（正值）代表支持目標類別，藍色（負值）代表反對該類別；方向取決於 target 與 baseline 定義，判讀時要一起看。
- 實務注意：
  - Vanilla saliency 對高頻雜訊敏感；IG 較平滑且滿足一定公理，但仍受 baseline、模型非線性與標準化方式影響。
  - 模型可能學到早期視覺誘發電位（VEP）而不是運動想像：若 4 秒 trial 的歸因集中在提示剛出現的前 0.3 秒（或 Peak 落在刺激起始瞬間），可考慮將訓練視窗往後裁切（例如 tmin=0.5、tmax=3.5），或在訓練時加入時間裁切增強並重新驗證。
  - 單筆 trial 的歸因只能作為除錯線索；不應將單一 trial 的熱區當成臨床定位。

### 6.5 可視化與稽核建議

- 統一色階、通道排序與方向；圖旁標示模型版本、checkpoint hash、資料集與視窗。
- 若模型權重圖與 Haufe 圖差異很大，優先看 Haufe 作為訊號來源參考，並檢查是否共線性或某電極被當成雜訊抵銷項。
- 任何「模型關注前額／顳葉」的結果都要與 channel ablation、頻段測試互相印證；單一圖不能定罪或背書。
- 將可解釋性輸出視為研究／除錯產物，不寫回原始臨床檔，不自動產生診斷文字。

## 7. 工程化檢查清單

- [ ] 模型輸入 `(C, T)`、通道順序、取樣率、濾波方式（FIR zero-phase 或 IIR causal）、參考、負載單位（µV/V）均有版本與 hash。
- [ ] 標準化統計、濾波器參數、EA/AdaBN 狀態與推論前處理一致；訓練與推論使用同一契約。
- [ ] 切分為 subject-wise，test 受試者只在最終驗收使用；前處理統計不從 validation/test fit。
- [ ] 儲存 seed、config、環境版本（PyTorch/MNE/CUDA/CPU）、checkpoint hash、source hash。
- [ ] 驗證指標至少包含 balanced accuracy、macro F1、Cohen's κ、混淆矩陣、每類 precision/recall/F1；建議再加 AUROC/AUPRC、ECE（校準）與每受試者變異。
- [ ] 完成 channel ablation、頻段壓力測試與至少一種空間歸因檢查（或明示尚未執行）。
- [ ] 任何增強、效能提升或外部資料使用都有可追溯紀錄與獨立資料治理核准。
