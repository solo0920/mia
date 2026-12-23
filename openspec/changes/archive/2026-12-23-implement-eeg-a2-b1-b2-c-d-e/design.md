# Design

> 規範與方法論依據：`docs/eeg-engineering/01`–`07`、`openspec/specs/eeg-preprocessing-contract/spec.md`、`eeg-model-trust-evaluation/spec.md`、`pytorch-model-workbench/spec.md`、`eeg-analysis-contracts/spec.md`、`eeg-analysis-processing/spec.md`、`eeg-stream-*/spec.md`。

## Goals / Non-Goals

**Goals**

- 將 A2／B1／B2／C／D／E 的核心演算法、資料契約、結構化錯誤、持久化與 API 做成可獨立測試的 Python 模組。
- 所有輸出帶可追溯 hash／metadata／非臨床研究聲明；不可變檔案 write-exclusive＋唯讀權限；legacy 流程維持不動。
- A2/B1/B2/C/D/E 各自有邊界與拒絕測試；full backend／frontend／typecheck／strict validation 回歸通過。

**Non-Goals**

- 不改寫既有 Analysis Recipe operator catalog（避免破壞 foundation 規格與既有測試）；B1 以獨立模組與 additive API 提供。
- 不下載或納入任何未核准外部資料、不實際部署 ONNX Runtime（本機無 onnx／onnxruntime 時提供結構化 `ONNX_UNAVAILABLE` 與通用 parity 驗證）。
- 不修改既有未提交的 pattern-search／UI 工作；不 commit；人工 checkboxes 不代勾。

## Decisions

### A2 Interpretability
- 電極名稱正規化（strip 尾點、casefold）後做座標對齊；缺座標 `COORDINATE_MISSING`、多出／順序集合不符 `CHANNEL_ORDER_MISMATCH`；3D 座標以確定性 PCA 投影 2D。
- Topomap 以 scipy griddata 線性內插（點數不足 fallback nearest），標記峰值電極與 coordinate hash。
- Haufe 活化模式 `A = Σ Wᵀ (W Σ Wᵀ + εI)⁻¹`，提供 covariance 或 data 估計；報告含公式與研究警語。
- Integrated Gradients 以 PyTorch autograd 對 baseline→input 線性插值取平均梯度，回報 convergence delta、時間重要度與峰值索引。

### B1 Offline Foundation
- 品質報告：flatline、robust log-variance high_variance、line-noise ratio、drift、clipping；人工標記獨立保存；插值採 good-channel least-squares regression（不修改來源）。
- Reference 支援 none／average／指定通道／bipolar pairs；resample 採 polyphase FIR；epoch 採 half-open 精確 `n_times` 並記錄 skipped edges；FIF 往返檢查通道、shape、最大絕對差；comparison 報告含 RMS／diff／correlation／hash。

### B2 Denoising
- OLS／normalized LMS regression；ICA 採 NumPy deterministic FastICA（Whitening＋symmetric fixed-point），artifact 候選以 EOG correlation／kurtosis 標記但保留人工 exclude list；ASR 以 calibration 特徵基底與 component std 做保守 masking 重建；Wavelet 為 Haar soft/hard threshold；EMD 以線性包絡 sifting，輸出 reconstruction error。

### C Realtime
- `RealtimeCausalPipeline` 只接受 causal IIR filters；鏈式 StatefulCausalFilter、average reference、frozen EA matrix、frozen normalization；`RingBuffer` 固定容量；gap > 0.5 s 呼叫 reset 並計數。
- Binary packet：24-byte `<dIIII` header（timestamp, ready, num_channels, n_samples, num_classes）+ float32 probs + float32 wave row-major；長度／非有限／header 檢查。
- Marker 對齊：以相鄰樣本最近距離吸附；多事件同 sample 保存全部 events 並計 collision／unmatched；late 依 `pending_next_flush`／`late_event_table`／`reject_with_error` 處理，不靜默丟棄。

### D Deployment
- Parquet schema：timestamp float64、marker int32、raw／filtered fixed_size_list<float32>[C]；bounded pending batches，drop-oldest 計數；finalize atomic rename；可依 marker 重建 half-open epochs。
- ONNX：`validate_parity` 通用 callable parity；`export_onnx_model`／`verify_onnx_parity` 在本機有 onnx／onnxruntime 時執行，缺套件回 `ONNX_UNAVAILABLE`。
- AdaBN 以 target data 更新 BatchNorm running stats；fine-tune deepcopy 後只更新未凍結參數；EA matrix 僅套用已凍結矩陣。
- HotReloadService：control lock、snapshot 推論、契約 hash 變更預設拒絕 `CONTRACT_MISMATCH`（需 allow_contract_change）、warmup 失敗保留舊 active、history 記錄 old/new hash／時間／operator，無原始樣本。

### E Governance
- `ModelTrustAudit` 沿用 JSONL append-only，欄位經 allowlist 過濾（raw/samples/patient/token/secrets/paths 丟棄）。
- `build_model_card` 綁 lineage hashes、dataset/split、A1 gate status/report hash／threshold policy hash、known limitations、非臨床聲明；legacy 不可為 passed；`ModelCardStore` write-exclusive＋唯讀。
- `build_evaluation_lineage` 驗 contract／checkpoint hash 一致，明示非正式 Evaluation Center 宣稱。

### API
- `/api/v1/interpretability/*`、`/api/v1/eeg-analysis/foundation/*`、`/api/v1/denoising/*`、`/api/v1/deployment/parity` 全部沿用既有 `require_token` Bearer 認證；錯誤以結構化 code/to_dict 回傳；只回傳 JSON 可序列化資料。

## Risks / Trade-offs

- 未修改既有 Recipe／分析工作台 UI；B1/B2/A2 以獨立模組與 API 提供，後續若需整合入現有分析 UI 需另開 UI 整合 change。
- 本機無 onnx／onnxruntime，ONNX 匯出路徑僅以 parity 與結構化 unavailable 測試；已安裝環境可直接呼叫。
- ASR／ICA／EMD 為研究級簡化實作，均標示研究用途與人工審核邊界，不宣稱臨床效果。
