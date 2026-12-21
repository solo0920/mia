# Proposal

## Why

MIA 已具備 EDF／EEGLAB 讀取、Dataset Governance、Orthanc、DICOMweb／DIMSE 查詢擷取與共用 DICOM Viewer，但目前只有合成 CT／MR／CR 的 T0 PACS Demo，尚無任何已下載 EEG 資料可以轉成標準 DICOM、通過治理閘門匯入 PACS，再由 App 查詢擷取並完成數值可驗證的端到端循環。

此 change 建立 MIA 第一個完整的 EEG–DICOM–PACS 整合案例：以標準 DICOM Routine Scalp EEG Waveform Storage 作為主要資料格式，Secondary Capture 只作為可重現的預覽，並以 Round-trip 數值驗證作為第一階段完成條件，作為未來擴充 ECG、EMG、EOG 等生理訊號 DICOM 的可重用基礎。

## What Changes

- **T0 技術 Spike（Gate）**：在正式實作前評估 `dicom-eeg`、`dicomwf` 的成熟度與授權，驗證 Orthanc 對 Routine Scalp EEG Waveform 的儲存／查詢／擷取、DICOMweb 與 DIMSE 行為、Waveform Annotation 編碼、SC 與 Waveform 的標準 reference 方式，以及 `dciodvfy` 可用性；未通過 Gate 前不進入正式轉換器實作。
- **T1 EEG → DICOM 轉換器**：以 MNE + pydicom 為核心（第三方套件僅作交叉驗證），先以 `synthetic_t0.edf` 開發、再以 `eegmmidb S001R04.edf` 驗收。輸出同一個 Study 的兩個 Series：
  - Series A：Routine Scalp EEG Waveform Storage（`1.2.840.10008.5.1.4.1.1.9.7.1`，Modality `EEG`），保存可逆的原始數值。
  - Series B：Multi-frame Grayscale Byte Secondary Capture（`1.2.840.10008.5.1.4.1.1.7.2`），固定 10 秒時間窗與振幅比例，不燒入文字。
- **T2 Governance 與 PACS 匯入**：新增衍生 EEG-DICOM 資料集的 manifest／approval／license snapshot／provenance（含原始 EDF 來源、SHA-256、轉換器版本與參數、ODC-By 署名）；新增 EDF header／annotation 隱私檢查與 Waveform-aware DICOM Privacy Inspection；放行新 SOP Class 並泛化現有 seed／verify 流程，使其不再綁死 `t0-pacs-demo` 的 3／5／53 計數。
- **T3 PACS 查詢、擷取與 Round-trip 驗證**：支援 QIDO-RS 以 `Modality=EEG` 查詢、WADO-RS multipart 擷取，並驗證 transfer syntax 與 Waveform 解碼相容性；從 Orthanc 重新下載 DICOM 後解碼，與原始 EDF 比對 channels、sampling rate、sample count、units、physical mapping、樣本值與 annotations。DIMSE 行為依 T0 Spike 結果處理，若 `dcmjs-dimse` 不支援則明確標示 EEG 擷取走 DICOMweb，不以未經驗證的 patch 阻塞第一階段。
- **Viewer 介面契約**：在第一階段定義 Waveform metadata／channel／sampling rate／time range／annotation 的共享資料契約與 SOP Class 路由介面，保留給後續獨立 change `add-dicom-waveform-viewer` 實作原生波形檢視；本 change 只讓現有 DICOM Viewer 顯示 SC 預覽與 waveform 中繼資料。
- **不在本 change 範圍**：原生 Waveform Viewer UI（通道選擇、縮放、gain、事件互動）、Montage／Filter／PSD、批次轉換全部 60 個 EEGMMIDB 檔、epoched 的 `ds003805` 轉換、ECG／EMG／EOG 轉換、啟用 STOW-RS 或 DIMSE C-STORE、修改既有 `t0-pacs-demo` baseline 或 `privacy.py` 既有 fail 規則。

## Capabilities

### New Capabilities

- `eeg-dicom-conversion`: 定義 EDF（本階段）到 DICOM EEG Waveform 與 Multi-frame SC 預覽的可逆數值映射、channel／unit／sampling／UID／annotation 規則，以及固定 SC 繪圖參數與 provenance 輸出。
- `eeg-data-governance`: 定義衍生 EEG-DICOM 資料集的 manifest／approval／license／provenance、EDF header／annotation 隱私檢查、Waveform-aware DICOM Privacy Inspection，以及多資料集 seed／verify 的治理行為。
- `dicom-waveform-storage`: 定義 MIA 解析與保存 DICOM Waveform 中繼資料、SOP Class 辨識、Waveform Data 解碼及提供後續 Viewer 資料契約的行為（本階段不渲染波形）。
- `pacs-eeg-retrieval`: 定義以 DICOMweb QIDO-RS／WADO-RS 查詢、擷取與快取 EEG Waveform 及 SC 預覽的行為，以及 DIMSE C-FIND／C-GET 的驗證邊界與已知限制回報。
- `eeg-roundtrip-validation`: 定義從 PACS 重新下載 DICOM 後解碼並與原始 EDF 逐項比對的 Round-trip 驗收，包含數值完全相等預設、channel／sampling／unit／annotation 檢查與可重現驗證腳本。

### Modified Capabilities

（無；本 change 新增的能力由上述五個 capability 承接，既有 `dicom-viewer`、`pacs-connectivity`、`eeg-viewer` 的行為要求不變。）

## Impact

- 新增 Python 轉換／驗證模組與 CLI、Waveform-aware privacy／governance 測試、衍生 EEG-DICOM 資料集 metadata（manifest／approval／license snapshot）。
- 調整 `backend/governance/`（manifest schema、privacy、derived materialize／import 行為）與 `scripts/datasets/`、`scripts/demo/`（seed／verify 多資料集泛化）。
- 調整 `src/main/dicom/`、`src/shared/types.ts`、IPC／preload 資料契約，以及 PACS DICOMweb 擷取流程；不新增原生 Waveform Viewer UI。
- 影響測試：新增轉換器／隱私／治理單元測試、Orthanc EEG 整合測試、Round-trip 驗證與 E2E 驗收；既有 `t0-pacs-demo` 驗收須維持通過。
- 依賴：沿用既有 `.venv` 的 MNE 與 pydicom；`dicom-eeg`、`dicomwf` 僅在 T0 隔離評估，通過審查前不成為 runtime 依賴。
