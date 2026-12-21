# T0 Spike Report：EEG–DICOM–PACS Pipeline

- 日期：2026-12-20
- Change：`add-eeg-dicom-waveform-pipeline`
- 範圍：tasks 1.1–1.5；未執行 T1–T3，未修改專案程式碼、原始 EDF、既有治理資料或既有 PACS Demo
- 隔離工作目錄（repo 外）：`$T0 = /private/var/folders/hc/08rvznf10hs9qqp1qjvfz9z00000gn/T/opencode/eeg-dicom-t0`

## 環境與可重播入口

- 隔離 venv：`$T0/venv`，Python 3.11.18（`/Users/leesolomon/.local/share/uv/python/cpython-3.11-macos-aarch64-none/bin/python3.11`）
- 主要版本：MNE 1.13.2、pydicom 3.0.2、NumPy 2.4.6、Pillow 13.0.0、edfio 0.4.18、dicom-eeg 0.1.0、dicomwf 0.3.0、dicom-validator 0.9.1、dcmjs-dimse 0.4.0
- 專案 `.venv`、`package.json`、`src/`、`tests/`、`scripts/`、`backend/` 均未因 T0 修改；第三方套件只安裝於 `$T0/venv`
- 證據檔：
  - 套件評估：`$T0/logs/evaluate_packages.json`（腳本 `$T0/evaluate_packages.py`）
  - Waveform／SC／Round-trip：`$T0/logs/spike_results.json`、`$T0/logs/crosscheck.json`（腳本 `$T0/spike_pipeline.py`）
  - Orthanc：`$T0/logs/orthanc_results.json`（腳本 `$T0/orthanc_probe.py`）
  - DIMSE：`$T0/logs/dimse_results.json`（腳本 `$T0/dimse_probe.cjs`）
  - SC 在 dcmjs-imaging 的渲染：`$T0/logs/dcmjs_sc_render.json`（腳本 `$T0/check_dcmjs_sc.mjs`）
  - 原始輸出檔案：`$T0/out/spike/`、下載副本：`$T0/out/retrieved/`

## 1.1 第三方套件評估（PASS，fallback 採用）

實際命令（摘要）：

```bash
python3.11 -m venv "$T0/venv"
"$T0/venv/bin/pip" install mne==1.13.2 pydicom==3.0.2 numpy pillow
"$T0/venv/bin/pip" install dicom-eeg dicomwf
"$T0/venv/bin/pip" install 'edfio>=0.4.10' dicom-validator
"$T0/venv/bin/python" "$T0/evaluate_packages.py"
```

結果：

- `dicom-eeg 0.1.0`
  - License：`GPL-3.0-or-later`（Development Status：Alpha）
  - 原始碼：17 個 Python 模組，wheel 未附測試案例
  - 有 lossless EDF→DICOM、annotation、deterministic `2.25` UID；對 synthetic 與 S001R04 產生之檔案確定性與 Round-trip 可重現
  - 決策：**不作為 runtime 或專案依賴**（GPL 條款與 Alpha 成熟度）；可作為隔離環境的交叉驗證工具。T1 使用自寫 MNE + pydicom writer。
- `dicomwf 0.3.0`
  - License：MIT；3 個 Python 模組；wheel 未附測試案例
  - 實測缺陷：預設使用隨機 UID 與 current time（同輸入兩次輸出 SHA-256 不同）；對 float 資料做量化而非保留 EDF digital samples；不支援 annotations；`PatientName` 寫成 `ANONYMOUS` 而非空值；未寫 `ChannelSensitivityCorrectionFactor`；ChannelSource 使用 `PYDICOM` 私有 coding scheme。雙次輸出 SHA 不同。
  - 決策：**不採用為轉換器**，僅保留為概念參考或必要時交叉比對。
- 交叉驗證：自寫 writer 產生的檔案可被 `dicom-eeg` reader 成功讀取（synthetic：1 channel／16 Hz／16 samples；real：64 channels／160 Hz／20,000 samples／30 annotations；channel code mapping 0 mismatch）。
- Fallback 結論：第三方套件均不進入 runtime 依賴，核心 writer 只用 MNE + pydicom。

## 1.2 Waveform 編碼、公式、DS 精度、Annotation 與 TAL 排除（PASS）

### 標準與實作驗證

- 依 pydicom 3.0.2 `waveforms/numpy_handler.py` 與 DICOM Waveform Module 實作：
  - `physical = stored × ChannelSensitivity × ChannelSensitivityCorrectionFactor + ChannelBaseline`
  - `CorrectionFactor = 1`
  - `ChannelSensitivity = (physical_max - physical_min) / (digital_max - digital_min)`
  - `ChannelBaseline = physical_min - digital_min × ChannelSensitivity`
  - `WaveformBitsAllocated = 16`、`WaveformBitsStored = 16`、`WaveformSampleInterpretation = SS`、`WaveformData` VR `OW`、Explicit VR Little Endian、sample-major interleaved `(samples, channels)`
  - `ChannelSensitivityUnitsSequence = UCUM / uV / microvolt`
- `synthetic_t0.edf`：1 channel、16 Hz、16 samples、0 annotations
  - output Sensitivity `0.00305180437934`（16 字元）、Baseline `0.00152590218967`（16 字元）
  - digital samples 逐值完全相等；physical 最大絕對誤差 `3.22e-12 µV`
- `S001R04.edf`：
  - 原始 EDF header signal count = **65**，最後一個 signal 為 `EDF Annotations`（TAL）
  - 排除 TAL 後 Waveform 為 **64 channels**（非 65）；MNE 與 edfio 均回報 64 channels、30 annotations
  - 160 Hz、20,000 samples／channel、125 秒
  - 64 channels 的 sensitivity = `1`、baseline = `0`；所有 digital samples 逐值完全相等，physical 最大誤差 `0.0`
- Annotation 編碼：
  - `WaveformAnnotationSequence` 30 項，`UnformattedTextValue` 保留 `T0`／`T1`／`T2` 文字
  - `TemporalRangeType = SEGMENT`（duration > 0）；1-based `ReferencedSamplePositions` 採 `[start + 1, end]`（end 為 exclusive sample index）
  - `ReferencedWaveformChannels = [1, 0]`
  - 30/30 annotations 的 start sample、duration samples、description 全部 Round-trip 一致；第一筆 `(0, 672, T0)`、最後一筆 `(19264, 656, T1)`
  - `dicom-eeg` reader 獨立讀取結果一致：64 channels、160 Hz、20,000 samples、30 annotations
- DS 精度與逐通道向量（正負極值、零、極小值、非零 baseline、偏移）：
  - `uV-negative-positive`：sensitivity `0.01392507972839`、baseline `332.840312539864`，digital exact，最大誤差 `1.95e-11 µV`
  - `uV-small`：sensitivity `1.6954468757e-07`、baseline `0.00432107243234`，digital exact，最大誤差 `5.38e-14 µV`
  - `uV-offset`：sensitivity `0.050002`、baseline `50.005`，digital exact，最大誤差 `7.11e-15 µV`
  - `uV-symmetric`：sensitivity `0.00305180437934`、baseline `0.00152590218967`，digital exact，最大誤差 `2.34e-11 µV`
  - 所有 DS 字串長度 ≤ 16；全部通過候選門檻 `max(1e-4 µV, 1e-6 × max(|decoded|, |expected|))`；digital 一律要求 0 誤差

### 確定性 UID 與整份檔案 SHA-256

- Namespace（T0 固定並記錄）：`47b8eaf1-c4b4-535b-94b6-9269ef523f26`
- 派生規則：`uuid5(namespace, "mia-eeg-dicom|converter=<version>|source_sha256=<sha>|role=<study|series|sop>|path=<study|waveform|preview|relpath>") → "2.25.<uuid.int>"`
- 固定 Implementation Class UID `1.2.826.0.1.3680043.8.498.710.0`、Implementation Version Name `MIA_SPIKE_1`、Study/Content/Acquisition date-time 固定 `20260101`／`000000`／`20260101000000`；未使用 current time 或隨機值
- 同輸入連續兩次產生完整檔案 SHA-256：
  - synthetic waveform：`8659bc6151634e962abe1bd315603acdadcdf00bfeedc84dd4a0f0bb3dcd67eb`（兩次相同）
  - synthetic preview：`dc595bb9aa3f8384bb8b686f4e971d1a2fe37ed393178fbd16d0c0bc0d97bd7c`（兩次相同）
  - real waveform：`bf8fcaceff055eed52445dd6021aafb5ec8d2c9f4172745b5ef29aa343faac1f`（兩次相同）
  - real preview：`d46974642270af187caa6ba4c029ff48f97d3abe495c1ffd99df8f5a1522d1e1`（兩次相同）
- UID 範例：real Study `2.25.163763480222212463281876021602253684178`；SC 與 Waveform 共用同一 StudyInstanceUID

## 1.3 SC Reference、Multi-frame SC、IOD Conformance（PASS，fallback 記錄）

- Multi-frame Grayscale Byte SC SOP Class：`1.2.840.10008.5.1.4.1.1.7.2`
- SC 參數：1600×1200、8-bit、1 sample/pixel、Photometric `MONOCHROME2`、每 frame 10 秒、`BurnedInAnnotation=NO`、`ImageType=DERIVED\SECONDARY`、不燒入文字
  - synthetic（1 秒）→ 1 frame；real（125 秒）→ 13 frames；最後 frame 為 120–125 秒，實測左半有波形、右半全白（不拉伸）
  - 重複兩次 PixelData SHA-256 相同；real pixel SHA `97e6f902c9c6d940e7b52ab4d0e26338855a8796d984b19d25d0fb0a90772722`
- SC 與 Waveform 關聯：
  - DICOM PS3.3 2026e A.8 的 SC IOD 包含 General Reference Module（U）；C.12.4 `Source Instance Sequence (0042,0013)` 用於非影像 composite SOP Instance 的來源參照
  - 實作 `SourceInstanceSequence` 指向 Waveform 的 SOP Class `1.2.840.10008.5.1.4.1.1.9.7.1` 與 SOP Instance UID；pydicom 可讀取且值正確
  - 因此不需動用 fallback；manifest provenance 仍會用於治理追蹤
- App 相容性：
  - 以專案 `dcmjs-imaging` 對 Orthanc 下載的 real preview 進行 frame 0 與 frame 12 渲染，均成功：1620×1200/1600×1200 對應、非白像素 102,400 與 51,200，與 pydicom pixel array 統計一致
  - pydicom `pixel_array` 讀取 shape `(13, 1200, 1600)`，值域 {0, 255}
- `dciodvfy`／外部 IOD 驗證：
  - `command -v dciodvfy` 不存在；`brew info dicom3tools` 無此 formula
  - 隔離 venv 安裝 `dicom-validator 0.9.1`，`validate_iods` 嘗試下載 DICOM 2026e PS3.3 超過 60 秒未完成，已終止
  - Fallback：以 pydicom 結構檢查通過（file_meta、SOP Class、Modality、Patient 去識別、Study/Series/SOP UID 關聯、channel 數、bits/interpretation、annotation count、reference、固定時間欄位、SC PixelData/NumberOfFrames）；`dicom-eeg` reader 與 pydicom 交叉讀取通過
  - 已知限制：**未執行外部 IOD 驗證（dciodvfy）**，僅以 pydicom 結構與獨立 reader 檢查取代

## 1.4 隔離 Orthanc、REST 匯入、QIDO、WADO 與隔離驗證（PASS）

- 隔離環境：`docker compose -p mia-eeg-t0-spike --env-file $T0/orthanc.env -f docker-compose.demo.yml up -d orthanc`，使用獨立 ports `127.0.0.1:18042`／`14242` 與 volume `mia-eeg-t0-spike_mia-demo-orthanc-data`；與既有 `mia-demo`（8042／4242、`mia-demo_mia-demo-orthanc-data`）分離
- 既有 Demo `mia-demo` 認證 `/statistics` 隔離前後：`3 Studies / 5 Series / 53 Instances` → 匯入後 `3 / 5 / 53` → 清理後 `3 / 5 / 53`
- 原始 EDF 唯讀／未修改：synthetic SHA `75fdc6a...`、real SHA `3d161f88e1c00632585287d2ce584c2bc0f08862438eb255ea8723e00fac693d`，與 spike 前來源 SHA 相同
- 匯入 4 個檔案（synthetic waveform／preview、real waveform／preview）皆 HTTP 200
- QIDO `GET /dicom-web/studies?Modality=EEG`：HTTP 200、2 個 Study（synthetic 與 real），每個 Study 2 個 Series（EEG Routine Scalp EEG + OT Preview）、各 1 個 Instance；`all_expected_present=true`、`both_series_per_study=true`
- WADO-RS：
  - 4 個 instance 全部 HTTP 200 且 `Content-Type: multipart/related; type="application/dicom"; boundary=...`，解析出 1 part
  - 下載 bytes SHA-256 與本地輸出完全一致
  - 下載後 pydicom 讀取 transfer syntax 皆為 `1.2.840.10008.1.2.1`（Explicit VR Little Endian）
  - real waveform 下載解碼 `(20000, 64)` 與本地 DICOM 逐值相等，30 annotations 保留
  - real preview 13 frames，PixelData SHA 與本地一致
- 清理：`docker compose -p mia-eeg-t0-spike --env-file $T0/orthanc.env -f docker-compose.demo.yml down -v --remove-orphans` 已移除 spike container、network、volume；既有 `mia-demo` 仍存活且統計仍為 3／5／53

## 1.5 dcmjs-dimse C-FIND／C-GET 相容性（PASS with fallback）

- 版本：`dcmjs-dimse 0.4.0`
- `StorageClass` map 檢查：共 59 項；**不含** Routine Scalp EEG `.9.7.1`；包含 SC Multi-frame Byte `.1.1.7.2`
- 實測結果：
  - C-ECHO：成功 status `0x0`
  - C-FIND Studies（ModalitiesInStudy=EEG）：成功回傳 2 個 Study（ModalitiesInStudy `[EEG, OT]`、各 2 Series／2 Instances）
  - C-FIND Series（real Study）：成功回傳 2 個 Series（OT Preview + EEG Routine Scalp EEG）
  - C-FIND Instances（real Waveform Series）：成功回傳 1 筆 Waveform Instance
  - C-GET real Preview（SC SOP `.1.1.7.2`）：成功 status `0x0`，completed 1，received 1，無 store error
  - C-GET real Waveform（`.9.7.1`）：失敗 status `0xC000`，failures 1，completed 0，received 0
  - C-GET synthetic Waveform（`.9.7.1`）：失敗 status `0xC000`，failures 1，completed 0，received 0
- 判定：失敗發生在 C-GET 協商／presentation context 層（`dcmjs-dimse` 的 StorageClass map 沒有該 SOP Class，無法將 `.9.7.1` 加入 association），不是資料傳輸或 Orthanc 檔案損毀；Orthanc WADO-RS 已證明可正確儲存與擷取 Waveform
- Fallback（依 design）：T3 第一階段 EEG Waveform 以 **DICOMweb QIDO + WADO-RS** 擷取；DIMSE C-GET 限制寫明於 UI／文件，不 patch 第三方套件；C-FIND 仍可用
- 未決定／保留：未來 T4 後可評估擴充 presentation context（非本 change 範圍）

## Gate 結論

| 項目 | 結果 | 證據／fallback |
| --- | --- | --- |
| 1.1 第三方套件 | PASS（fallback） | dicom-eeg GPL/Alpha、dicomwf 非確定性且 lossy；皆不進 runtime；自寫 MNE+pydicom writer |
| 1.2 數值映射、公式、DS、Annotation、TAL | PASS | digital 全通道逐值相等；physical 誤差遠低於候選門檻；64 channels（排除 `EDF Annotations`）；30 annotations 往返一致 |
| 1.3 SC reference、Multi-frame SC、dciodvfy | PASS（fallback） | SC `.1.1.7.2`、13 frames、尾段不拉伸；`SourceInstanceSequence` 引用 Waveform；dciodvfy 不可用，已用 pydicom 結構檢查並記錄未做外部 IOD 驗證 |
| 1.4 Orthanc 儲存／QIDO／WADO／隔離 | PASS | 隔離 project、QIDO Modality=EEG 2 Studies／各 2 Series、WADO SHA 與解碼一致、既有 3/5/53 不變、已清理 |
| 1.5 DIMSE | PASS（fallback） | C-FIND 成功；SC C-GET 成功；EEG Waveform C-GET 因 StorageClass map 缺少 `.9.7.1` 失敗；改走 WADO-RS 並記錄限制 |

**Gate 建議：PASS，允許在人工審核後進入 T1（仍待使用者核准）。** 硬失敗條件（無損保存、確定性 UID／bytes、Orthanc 儲存查詢擷取）全部通過；其餘為已記錄且被 design 允許的 fallback／已知限制。

下一步建議（需人工授權才執行）：

1. 將本報告與結果寫入 design Implementation Notes；保留 T1–T3 與人工驗收未勾選。
2. 經人工核准後再進入 T1；T1 實作時固定採本次驗證的 UID namespace／輸入規則、64 channels TAL 排除、1-based annotation 規則與 physical/DS 容許門檻；SC reference 採 `SourceInstanceSequence`，DIMSE Waveform 限制維持 WADO-RS fallback。
