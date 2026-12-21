# EEG → DICOM 轉換器（第一階段）

`backend/eeg_dicom/` 與 `scripts/datasets/convert_eeg_to_dicom.py` 實作本專案第一階段的 EEG–DICOM 轉換流程，使用 MNE 讀取原始 EEG／annotations、以 pydicom 輸出標準 DICOM；`dicom-eeg`、`dicomwf` 不作為 runtime 依賴。

## 第一階段支援範圍

- **輸入格式**：連續 raw EDF／EDF+C（`.edf`）。`synthetic_t0.edf` 作為快速開發／單元測試，`eegmmidb@1.0.0` 的 `S001/S001R04.edf` 作為真實驗收。
- **明確拒絕**：
  - EEGLAB `.set`、`.fif` 等非連續／epoched 來源：`UNSUPPORTED_EPOCHED`。
  - BDF（`.bdf`）：第一階段尚未內建 reader，回報 `UNSUPPORTED_FORMAT`。
  - 空檔：`EMPTY_FILE`；header／資料截斷或不一致：`CORRUPT_EDF`。
  - 非 µV 單位：`UNSUPPORTED_UNIT`；混合 sampling rate：`UNSUPPORTED_MIXED_SAMPLING`。
  - digital sample 超出 DICOM 16-bit signed 可無損表示範圍：`UNREPRESENTABLE_SAMPLE`，不量化、不裁切。
  - EDF header／annotation 疑似 PHI：`PRIVACY_BLOCKED` 或 `PRIVACY_MANUAL_REVIEW`（錯誤訊息不回印 PHI 原值）。
  - annotation 缺少時間資訊、未對齊 sampling grid 或超出錄製範圍：`ANNOTATION_UNMAPPABLE`。
- **不含**：resample、filter、quantization、epoched 資料、批次轉換全部 60 個 EEGMMIDB 檔、ECG/EMG/EOG 轉換。

## 輸出

執行：

```bash
.venv/bin/python scripts/datasets/convert_eeg_to_dicom.py <source.edf> --staging-dir <dir>
```

成功時在同一 Study 產生兩個 Series：

- `dicom/waveform/eeg_waveform.dcm`：Routine Scalp EEG Waveform Storage (`1.2.840.10008.5.1.4.1.1.9.7.1`，Modality `EEG`)，`WaveformBitsAllocated=16`、`WaveformBitsStored=16`、`WaveformSampleInterpretation=SS`、Explicit VR Little Endian，digital sample 一對一無損映射。
- `dicom/preview/eeg_preview_sc.dcm`：Multi-frame Grayscale Byte Secondary Capture (`1.2.840.10008.5.1.4.1.1.7.2`)，固定 1600×1200、10 秒／frame、`ceil(duration/10)` frames、最後不足 10 秒右側留白不拉伸、固定全域振幅比例、無燒入文字、`BurnedInAnnotation=NO`。

EDF+ 的 `EDF Annotations`／TAL channel 不列入 EEG waveform channels，只作為 annotations；EDF channel 標籤尾點會正規化（例如 `Fc5.` → `Fc5`），10-20／10-10 已知名稱對應 DICOM MDC coded concept，未知通道保留原標籤、使用 `99MIA` scheme 並記錄 `UNKNOWN_CHANNEL` warning。

STDOUT 為 provenance JSON：來源 SHA-256、converter 名稱／版本／選項、UID 派生輸入、隱私檢查摘要、channel／sampling／annotation metadata、輸出角色／路徑／SHA-256／SOP Class／UID。失敗時回傳非 0、輸出錯誤 JSON，且 `--staging-dir` 不留下任何部分檔案。

## 確定性 UID 與固定欄位

- UUIDv5 namespace：`47b8eaf1-c4b4-535b-94b6-9269ef523f26`
- 派生字串：`mia-eeg-dicom|converter=<version>|source_sha256=<sha>|role=<study|series|sop>|path=<study|waveform|preview|relpath>`，映射為 `2.25.<uuid.int>`。
- 所有日期時間（StudyDate/StudyTime、ContentDate/Time、AcquisitionDateTime）與 Implementation Class/Version 固定；不使用 current time 或隨機值，同一來源與版本重跑 UID 與逐檔 SHA-256 相同。
- 去識別化：`PatientID=ANONYMOUS`、`PatientName` 空值、`PatientSex=O`、`PatientBirthDate` 空值；不把原始 EDF header 識別欄位或來源檔名寫入 DICOM 識別欄位。

## 數值映射與 DS 精度

- `ChannelSensitivity = (physical_max - physical_min) / (digital_max - digital_min)`
- `ChannelBaseline = physical_min - digital_min * ChannelSensitivity`
- `ChannelSensitivityCorrectionFactor = 1`
- DICOM physical 公式：`stored * ChannelSensitivity * ChannelSensitivityCorrectionFactor + ChannelBaseline`
- digital sample 逐值誤差必須為 0；physical 比對容許 `max(1e-4 µV, 1e-6 * max(|decoded|, |expected|))`（DS 16 字元精度），容許規則寫入 provenance `ds_tolerance`。

## Annotations

EDF+ TAL annotations 經分類為結構化時間事件與自由文字註記；時間事件轉入 `WaveformAnnotationSequence`（`TemporalRangeType=SEGMENT/POINT`、1-based `ReferencedSamplePositions`、`ReferencedWaveformChannels=[1,0]`），自由文字先經 PHI 篩檢。若無法完整映射或含疑似 PHI，轉換整體失敗並列出索引／finding code（不含 annotation 原文），不靜默丟棄或輸出部分結果。

## BDF／EEGLAB 擴充介面

`backend/eeg_dicom/edf.py` 提供格式 reader registry：

```python
from backend.eeg_dicom.edf import register_format_reader, supported_formats

def read_bdf(path, raw_bytes):
    # 回傳與內建 EDF reader 相同結構的 dict：
    # channels, excluded_channels, sampling_frequency, n_samples,
    # duration_sec, warnings, header_signal_count, header_bytes,
    # num_records, record_duration, patient_field, recording_field,
    # start_date, start_time, reserved
    ...

register_format_reader(".bdf", read_bdf)
```

後續 BDF（24-bit digital）或 EEGLAB `.set`（離線匯出連續資料後）reader 只需轉成同一 `EdfData`/channel dict 結構；若來源數值超出 16-bit signed 可無損表示範圍，核心 writer 會以 `UNREPRESENTABLE_SAMPLE` 拒絕，不會靜默降位。
