# Tasks

> 依 2026-12-23 指示補齊 A2／B1／B2／C／D／E 可執行核心、API 與測試；人工驗收 checkbox 留給使用者；不 commit。

## 1. A2 可解釋性

- [x] 1.1 新增 `backend/interpretability/`：座標對齊與投影、topomap、Haufe 模式、Integrated Gradients、可追溯報告。
- [x] 1.2 新增 `backend/tests/test_interpretability.py`，涵蓋缺座標／順序、已知線性混合 Haufe 恢復、IG 線性模型 attribution、報告 hash／唯讀。

## 2. B1 離線分析基礎

- [x] 2.1 新增 `backend/eeg_offline_foundation/`：品質報告、壞通道標記、regression 內插、reference／bipolar、resample、half-open epochs、FIF 往返、前後比較。
- [x] 2.2 新增 `backend/tests/test_eeg_offline_foundation.py`，涵蓋品質偵測、來源唯讀與插值、reference／resample／epoch 邊界、FIF 往返與比較 hash。

## 3. B2 進階去噪

- [x] 3.1 新增 `backend/denoising/`：OLS／LMS regression、ICA FastICA 與候選審核、ASR、Haar wavelet、EMD。
- [x] 3.2 新增 `backend/tests/test_denoising.py`，涵蓋 reference artifact removal、ICA 元件排除、ASR 抑制與校準拒絕、wavelet／EMD 重建。

## 4. C 即時串流

- [x] 4.1 擴充 `backend/streaming/dsp.py`、`protocol.py`、`markers.py`：causal stateful pipeline＋ring window、gap reset、binary packet、LSL clock 校正與 late／多事件 policy。
- [x] 4.2 新增 `backend/tests/test_streaming_causal.py`，涵蓋 chunks 與 full stream parity、window 形狀、gap reset、packet roundtrip／損壞、時鐘與 marker 邊界。

## 5. D 部署與熱重載

- [x] 5.1 新增 `backend/deployment/`：ONNX parity／可用時匯出、Parquet recorder／epochs 重建、AdaBN／fine-tune／EA matrix、atomic HotReloadService。
- [x] 5.2 新增 `backend/tests/test_deployment.py`，涵蓋 Parquet bounded flush／重建、hot reload swap／rollback／contract guard、AdaBN／fine-tune、parity 錯誤。

## 6. E 治理邊界與 API

- [x] 6.1 新增 `backend/model_trust/governance.py`：audit allowlist、model card 與不可變 store、evaluation lineage 一致性。
- [x] 6.2 新增 `backend/server/advanced.py` 並掛載 `/api/v1/interpretability/*`、`/api/v1/eeg-analysis/foundation/*`、`/api/v1/denoising/*`、`/api/v1/deployment/parity`；新增 `backend/tests/test_advanced_api.py`、`backend/tests/test_model_trust_governance.py`。
- [x] 6.3 執行全部 backend／frontend 測試、`npm run typecheck`、strict validation；回報檔案與 skip 數。

## 7. 人工驗收

- [x] 7.1 [使用者驗收] 使用者人工審閱 A2／B1／B2／C／D／E 改動、測試結果與邊界行為後自行勾選；AI 不代勾。
