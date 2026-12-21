# Design

## Context

- 動機與 scope 見 `proposal.md`；行為契約見五個 delta specs。
- 現有資料：`var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf`（64 channels、160 Hz、125 秒、30 annotations）、`var/mia-data/raw/t0-synthetic-demo/1.0.0/eeg/synthetic_t0.edf`（1 channel、16 Hz、1 秒、無 annotations）、`var/mia-data/raw/ds003805/1.0.0/`（3 個 epochs，非 raw continuous，第一階段排除）。
- 現有技術棧：`.venv` 已安裝 MNE 1.13.2、pydicom 3.0.2、numpy、PIL；`dicom-eeg`、`dicomwf`、`highdicom`、`dciodvfy` 未安裝。Electron App 的 `DicomViewer` 已支援多幀影像（`NumberOfFrames`、幀滑桿、前後幀、左右方向鍵）與窗寬窗位，但 `DicomService.render()` 僅支援 `PixelData`，沒有 Waveform renderer。
- 現有 PACS：Orthanc Demo（固定 project `mia-demo`）已可用，DICOMweb QIDO／WADO 與 DIMSE C-ECHO／C-FIND／C-GET 經過 `t0-pacs-demo`（3 Studies／5 Series／53 Instances）驗證；STOW-RS 與預設 DIMSE C-STORE 關閉。`scripts/datasets/seed_orthanc.py` 與 `scripts/demo/verify_demo.py` 目前把 `t0-pacs-demo` baseline 與全域 3／5／53 計數寫死。
- 現有治理：manifest 欄位白名單嚴格、`verify_dicom_import()` 以 `inspect_dicom()` 做 Privacy Inspection、approval 以 `privacy_reviews` 逐檔記錄；`privacy.py` 目前對 SR／附加物件要求人工審查、`BurnedInAnnotation=YES` 直接 `fail`、沒有 pixel data 的物件會因 OCR 不可用落入 `manual_review`。
- `dcmjs-dimse` 的 `StorageClass` 清單沒有 Routine Scalp EEG Waveform Storage；本機 C-STORE SCP 只接受清單內 abstract syntax。此風險必須在 T0 用實際測試確認，不能假設既有 C-GET 可用。

## Goals / Non-Goals

**Goals:**

- 建立從已核准 raw EDF 到可重現 DICOM Waveform + SC 預覽、治理核准、Orthanc 匯入、App 查詢擷取與 Round-trip 數值驗證的第一條完整管線。
- 在第一階段就固定數值映射、annotation、SC 繪圖參數與 Waveform Viewer 資料契約，讓後續 `add-dicom-waveform-viewer` 不需變更儲存模型。
- 保持既有 `t0-pacs-demo`、DICOM 影像 Viewer、PACS 設定與治理規則不退化。

**Non-Goals:**

- 本 change 不實作原生 Waveform Viewer UI，也不修改既有 `DicomViewer` 的影像渲染流程（除了依 SOP Class 顯示 Waveform metadata-only 狀態與預留路由）。
- 不做批次轉換全部 60 個 EEGMMIDB 檔、不處理 `ds003805` epochs、不支援 BDF／EDF+ 以外格式的完整驗收（BDF／EEGLAB 保留擴充介面）。
- 不 patch 或 fork `dcmjs-dimse` 來支援 EEG C-GET（除非 T0 證實是低風險官方 API 擴充且經審查同意）；不啟用 STOW-RS／DIMSE C-STORE。
- 不改 `t0-pacs-demo` baseline、不改既有 `privacy.py` 對 `fail` 的阻擋規則。

## Decisions

### 1. T0 Spike 是硬 Gate，不在通過前寫正式轉換器

T0 在隔離環境產出可重播的 spike 腳本／測試與決策紀錄，必須回答：

1. `dicom-eeg`、`dicomwf` 的版本、授權、原始碼品質、測試覆蓋、是否可產生符合 Routine Scalp EEG IOD 的檔案；是否適合作交叉驗證而非常駐 runtime 依賴。
2. MNE + pydicom 自製 writer 產生的檔案是否能被 pydicom 解碼、被 `dciodvfy`（若可安裝）接受；`dciodvfy` 不可用時需記錄並以 pydicom conformance 測試替代。
3. Orthanc Demo 是否可直接以認證 REST `/instances` 匯入 Routine Scalp EEG Waveform DICOM，QIDO 以 `Modality=EEG` 查到，WADO-RS 取回 bytes 與 local 檔案一致並可解碼。
4. Waveform Annotation Sequence、SC 與 Waveform 的標準 reference 方式（SC IOD 允許的 reference sequence；若標準不允許，退回相同 Study + manifest provenance）。
5. `dcmjs-dimse` 對 `.9.7.1` 的 C-FIND／C-GET 行為；若 C-GET 不支援，採 WADO-RS 為第一階段 EEG 擷取路徑，DIMSE 列為已知限制。
6. Waveform Data Encoding 的實際位元格式、Channel Sensitivity／Correction Factor／Baseline 的 DICOM 公式與符號方向，以及 EDF digital sample 的無損表示方式。

**Gate 失敗出口與 fallback（不可變成開放式探索）**：

- 第三方套件不可用或審查不通過 → 不加入 runtime 依賴，核心 writer 只使用 MNE + pydicom 自寫（本來就是主路線），第三方僅作交叉驗證。
- SC 無法以標準 reference 關聯 Series A → 使用相同 `StudyInstanceUID` 加 manifest provenance 的 fallback，不捏造私有 tag。
- `dciodvfy` 取不到或無法安裝 → 改用 pydicom 結構／欄位檢查與獨立解碼器測試，並把「未執行外部 IOD 驗證」明確列入已知限制。
- DIMSE C-GET 不支援 Routine Scalp EEG SOP Class → 第一階段改以 DICOMweb WADO-RS 擷取，DIMSE 限制寫入文件與 UI 訊息，不在此階段 patch 第三方套件。
- **硬失敗（Gate FAIL）**：若無法證明 digital samples 可無損保存、無法建立可重現 UID／位元組，或 Orthanc 無法正確儲存／查詢／取回 Waveform，則停止 T0 並先修訂 proposal／design／specs；不得帶著未解風險進入 T1。

T0 執行邊界：原始 raw EDF 只能唯讀，不得修改；第三方套件只安裝在專案外的暫存隔離 venv，不污染 `.venv` 或 repo 依賴；Orthanc 測試使用獨立暫存 project／container（或唯一測試 Study 且可清理），不得改動既有 `mia-demo`／`t0-pacs-demo` 資料。每一項 spike 必須記錄實際命令、套件／工具版本、輸出摘要、PASS／FAIL、fallback 選擇與是否允許進入 T1，不得以推測標記 PASS；Gate 結果與證據寫入本 design 的 Implementation Notes 並保留可重播測試。

### 2. 同一個 Study、兩個 Series：Waveform 為主，SC 為輔

- 正確 SOP Class UID（以本機 pydicom 3.0.2 字典確認）：
  - Routine Scalp EEG Waveform Storage：`1.2.840.10008.5.1.4.1.1.9.7.1`，Modality `EEG`
  - Sleep EEG：`1.2.840.10008.5.1.4.1.1.9.7.4`（本階段不輸出）
  - Multi-frame Grayscale Byte Secondary Capture：`1.2.840.10008.5.1.4.1.1.7.2`
- SC IOD 與 Waveform 之間的 reference 方式在 T0 以標準與 `dciodvfy` 確認；若 SC 不允許直接引用 Waveform SOP Instance，使用相同 `StudyInstanceUID` 加上 manifest provenance 的明確關聯，不捏造非標準 tag。
- **確定性 UID 與位元組**：Study／Series／SOP Instance UID 以 UUIDv5 派生（輸入為來源 EDF SHA-256 + converter 版本 + 角色／輸出路徑），對應到 DICOM `2.25.<UUID 整數>` 根，固定寫入 manifest。所有時間戳與版本欄位（StudyDate／StudyTime、InstanceCreationDate／Time、ContentDate／Time、ImplementationVersionName 等）必須使用 manifest 內的固定值或來源確定性值，禁止 current time、隨機 UUID 或其他非決定性欄位；同一來源與版本重跑 MUST 產生相同 UID 與逐檔相同 bytes。
- 去識別化：`PatientID=ANONYMOUS`、`PatientName` 空值、`PatientSex=O`，不把 EDF 原始檔名、Subject ID、原始 header 個資寫入 DICOM 識別欄位。

### 3. EDF digital sample 的可逆映射：先驗證公式，再實作

- 第一階段只支援連續 raw EDF（`S001R04.edf` 與 `synthetic_t0.edf`）；epoched EEGLAB `.set` 明確拒絕。
- `S001R04.edf` 是 EDF+：MNE 可能暴露 `EDF Annotations` 或 TAL 專用通道；轉換器 MUST 將該 annotation 通道排除在 EEG waveform channels 之外（只處理為 annotations），輸出必須是 64 個 EEG channels，不得變成 65 個。
- 不重新取樣、不濾波、不自動量化。轉換器先讀取 EDF header 的 digital min/max、physical min/max、dimension、sample 數與 sampling frequency，以及實際 digital samples。
- 不假設「16-bit EDF digital sample 可以原封不動塞入 DICOM」：T0 先依 DICOM PS3.3 Waveform Module 確認 `WaveformBitsAllocated`、`WaveformBitsStored`、`WaveformSampleInterpretation`、`Waveform Data` 的排列與 byte order，以及 Channel Sensitivity／Channel Sensitivity Correction Factor／Channel Baseline 的物理公式與符號方向，確認 EDF digital min/max 與 DICOM 有號整數範圍及 per-channel physical gain／offset 的對應。
- 實作策略：在可無損表示的位寬下，選擇 DICOM 儲存整數與來源 digital sample 的一一對應（優先 `stored = source digital`），並計算 DICOM channel 參數使 DICOM 標準 physical 公式重現 EDF 的 physical 轉換；若來源範圍或位寬無法無損表示（例如需要超過所選格式的位寬），回報 `UNREPRESENTABLE_SAMPLE` 並失敗，不靜默量化。
- **兩層驗收分開**：digital sample MUST 逐值完全相等（誤差 0）；physical 值因 DICOM DS 欄位最多 16 字元，`ChannelSensitivity`／`CorrectionFactor`／`Baseline` 可能有十進位表示捨入，因此 physical 比對允許有明確定義的相對誤差，預設門檻為 `|decoded - expected| <= max(1e-4 µV, 1e-6 * max(|decoded|, |expected|))`。T0 必須以實際 DS 精度確認此門檻足夠，並由 manifest 記錄；此容忍不得放寬 digital sample 的 0 誤差要求。
- 轉換器內部必須把「來源 digital → DICOM stored → DICOM physical → EDF physical」的完整公式與參數寫入 provenance；T1 必須有正數、負數、非零 baseline、極值與 DS 邊界值的單元測試，並用獨立解碼器（pydicom 與 T0 驗證過的第三方套件）交叉確認。

### 4. Annotation 分類、篩檢與轉換

- 先將來源 annotations 分為：
  1. **時間事件**：具可信 onset／duration 的結構化事件，轉入 DICOM Waveform Annotation Sequence，保存時間範圍、channel 關聯與 coded concept／description。
  2. **自由文字註記**：保留文字前必須經 PHI 篩檢；若通過，依 DICOM annotation 文字欄位規則保存。
  3. **疑似 PHI／無法分類文字**：阻擋轉換或標記 `manual_review`，不得靜默丟棄或寫入可發布 DICOM。
- T0 先確認 DICOM Waveform Annotation Sequence 的 tag、時間單位（秒或 sample offset）、coded concept 與文字限制。若無法完整映射某 annotation，轉換必須失敗並列出該 annotation，不可只轉部分。
- `S001R04.edf` 的 30 個 annotations 全部納入 Round-trip 比對（數量、onset、duration、description），`synthetic_t0.edf` 驗證無 annotation 的路徑。

### 5. SC 預覽固定繪圖契約與尾段處理

- 使用 Multi-frame Grayscale Byte Secondary Capture（`.1.1.7.2`），統一固定參數並寫入 manifest／provenance：
  - 每 frame 時間窗固定 10 秒；frame 數 `ceil(durationSec / 10)`。125 秒 → 13 frames：frames 0–11 對應 0–10、10–20、…、110–120 秒；frame 12 對應 120–125 秒。
  - 最後不足 10 秒的 frame 維持相同水平時間比例（5 秒佔一半寬度），未錄製的右側區域填背景色，不拉伸、不補波形值；每個 frame 的時間範圍由 manifest 記錄。
  - 固定畫布寬高（預設 1600×1200，必要時由 manifest 明示覆寫）、固定通道列高、固定絕對振幅比例（µV/px，寫入 manifest）、固定時間軸、固定黑白配色、固定繪圖順序與捨入規則；不得依 frame 自動縮放，確保同輸入同參數輸出 PixelData 完全相同。
  - `ImageType = DERIVED\SECONDARY`，`SeriesDescription` 標示非診斷預覽（ASCII，例如 `EEG Preview (Non-Diagnostic)`）；**不燒入文字、不設 `BurnedInAnnotation=YES`**，避免與現行 Privacy Inspection 衝突；免責文字放 manifest、SeriesDescription 與 App UI。
- SC 只用於現有 Viewer 的快速預覽，不是 Waveform 的替代資料來源；Round-trip 一律從 Series A 解碼。

### 6. 治理資料模型與衍生 Materialize

- 在 manifest schema 增加受控的 `derivation` 區塊（非 optional 的欄位仍嚴格驗證），至少包含：
  - 來源 dataset/version/path/sha256 與來源 license／attribution 繼承；
  - converter 名稱、版本、選項（無 resample、無 filter、waveform/SC SOP Class）；
  - 輸出角色清單（`waveform`、`preview`）對應的 relative path、SOP Class UID、Study／Series／SOP Instance UID；
  - manifest entries 保持既有 path／size_bytes／source_sha256／license_id 結構，不改變 `t0-pacs-demo`。
- `validate_manifest()` 需確認 `derivation` 來源與輸出 UID／SOP Class 關聯完整；`GovernanceService.materialize()` 新增衍生流程：先驗證來源資料集 gate、來源 lockfile 與 raw SHA-256，再用 T1 converter 產生輸出到暫存目錄，逐檔比對 manifest 預期 SHA-256 後 atomic 寫入 raw 與 lockfile；不一致即失敗，不覆蓋現有輸出。
- 衍生資料集使用 T1 真實資料（`eegmmidb` ODC-By），manifest／license snapshot／approval 保留來源署名、citation、ODC-By 與衍生關係；approval 的 `privacy_reviews` 針對 T1 產生的 Waveform／SC 檔案記錄。
- 隱私設計：
  - 新增 EDF header／annotation 檢查模組，於轉換前檢查病患欄位、錄製日期時間、自由文字與 annotation 的疑似 PHI；失敗或 manual_review 時不得繼續產生可發布 DICOM。
  - 擴充 `privacy.py` 對 Routine Scalp EEG Waveform 的判定：不做 pixel OCR，改為檢查 identifying／private tags 與 Waveform Annotation Sequence 文字；對 SC 預覽維持 pixel OCR／`BurnedInAnnotation` 檢查。既有 `t0-pacs-demo` 與 fail 規則不變。
- 泛化 `seed_orthanc.py`／`verify_demo.py`：
  - seed 接受任意 manifest-driven dataset（保留 `t0-pacs-demo` 專用 baseline 驗證作為 adapter 或 contract），以 SOP Instance UID 查重、下載比對 SHA-256、只匯入缺少檔案。
  - verify 不再以全域 `PatientID=ANONYMOUS` 期望固定 3／5／53；改以各資料集 manifest 的 Study／Series／Instance 清單驗證，Orthanc 統計改核對預期總和或各自差異，確保 `t0-pacs-demo` 與 EEG 資料集可共存且原有驗收通過。
  - **部分匯入失敗處理**：匯入中途失敗可能已在 Orthanc 留下部分 Study；verify MUST 依 manifest 預期 SOP UID 集合偵測缺少或非預期 instance 並回報不完整（非 0），不得只檢查總數；另提供 manifest-driven cleanup／回收命令，只依指定資料集 manifest 的 SOP UID 查詢並移除其已匯入 instances，不動其他資料集、保留 audit，且操作前後輸出摘要不洩漏秘密。
- STOW-RS 與預設 DIMSE C-STORE 維持關閉；所有匯入走治理後的認證 REST `/instances`。

### 7. DICOMweb 擷取、Transfer Syntax 與 DIMSE 邊界

- QIDO-RS 依既有 `DicomwebClient` 查 `Modality=EEG`，展開 Series／Instances；UI 沿用既有 PACS 清單，不新增伺服器設定。
- WADO-RS 必須驗證實際 Orthanc 回應的 `multipart/related; type="application/dicom"` boundary 解析，以及單段 `application/dicom`。Waveform 儲存與傳輸優先使用 Explicit VR Little Endian（與 pydicom writer 設定一致），T0 另確認 Orthanc 是否改寫 transfer syntax；解碼器至少支援 Explicit VR Little Endian 與 Implicit VR Little Endian，不支援時回傳明確錯誤。
- 擷取後沿用 `PacsService` 快取與 `DicomService.importBuffer`，新增檔案 SHA-256／SOP UID 核對；SC 預覽走既有多幀 Viewer。
- DIMSE：
  - 必須驗證 C-FIND 可查詢 EEG Study／Series／Instances。
  - T0 實測 `dcmjs-dimse` 對 `.9.7.1` 的 C-GET；若 StorageClass 清單／本地 SCP 不支援，**第一階段不強行 patch 第三方套件**，明確標示 EEG C-GET 不支援並引導使用 DICOMweb WADO-RS；保留未來評估擴充的路徑。不得以假成功或無限期等待呈現。

### 8. MIA 主程序 Waveform 解析與 Viewer 介面契約（第二階段預留）

本 change 只實作儲存、解析與契約，不實作原生波形繪圖；但必須先把介面固定：

- 共享型別（設計名稱，實作可微調但不改變語意）：
  - `DicomWaveformChannel`：`index`、`label`、`codedSource?`、`unit`、`sensitivity`、`correctionFactor`、`baseline`、`bitsStored` 等。
  - `DicomWaveformAnnotation`：`onsetSec`、`durationSec`、`text?`、`code?`、`channelIndexes?`。
  - `DicomWaveformSummary`：`multiplexGroups`、`channels`、`samplingFrequency`、`sampleCount`、`durationSec`、`bitsAllocated`、`bitsStored`、`sampleInterpretation`、`annotations`。
  - `DicomInstanceMeta` 新增 `hasWaveformData`／`waveform?: DicomWaveformSummary`；既有 `hasPixelData` 與影像欄位不變。
  - 波形查詢 API（主程序／IPC）：`{ instanceId, channels?: number[], t0, t1, widthPx }` → 選定時間區間的 channels min/max envelope（每像素欄位至多 2 點）＋時間範圍；不把整份原始檔送 renderer。
- 主程序新增 `src/main/dicom/waveform.ts` 解析 Waveform Sequence 與 Waveform Data（dicom-parser 的 element bytes 或等價解析），`DicomService` 保存 raw buffer 並提供 summary／segment 查詢；`DicomViewer` 依 SOP Class 路由：
  - 影像 SOP Class → 既有 renderer；
  - Waveform SOP Class → 本階段顯示 Waveform metadata-only 與「原生波形檢視將於後續版本提供」訊息，並可檢視完整中繼資料；
  - 兩者皆無 → 沿用現有無 PixelData 說明。
- 第二個 change `add-dicom-waveform-viewer` 只新增 Waveform renderer UI（channel 選擇、時間軸縮放／平移、gain、annotations）並消費既有契約，不改儲存格式。
- **T1 完成後契約試讀**：在進入 T2 前，必須用 T1 實際產出的 Waveform DICOM 經主程序 parser／預定 IPC 契約試讀一次，確認 channel descriptor（含 unit、sensitivity、correction factor、baseline）、sampling frequency、time range 與 annotations 欄位足夠；不足時立即修訂本契約、spec 與 tasks，不得等到 T4 才發現缺欄位。

### 9. Round-trip 驗證與 Gate

- 提供 CLI／腳本（建議 `scripts/datasets/verify_eeg_dicom.py`，可整合進 `scripts/demo/verify.sh` 或獨立 `verify-eeg-dicom.sh`）：
  1. 檢查來源 raw EDF 與 manifest／approval／lockfile；
  2. 解碼本地 materialized Waveform DICOM 與原始 EDF，比對 digital samples（逐值誤差 0）、channel 順序／名稱（排除 EDF Annotations 通道）、sampling frequency、sample count、長度、physical 公式（套用 manifest 記載的 DS 精度容忍規則）與 annotations；
  3. 以 WADO-RS 從 Orthanc 下載 Waveform 與 SC，核對 SHA-256／UID，再解碼下載版本重複數值與 annotation 比對；
  4. 驗證 `t0-pacs-demo` 舊流程仍通過；
  5. 失敗回傳非 0，錯誤訊息不包含秘密或 PHI。
- T3 Gate 必須同時有「本地解碼」與「PACS 下載解碼」的通過證據，不能只看 UI 畫面；若第三方函式庫有差異，以獨立解碼器與標準公式交叉確認。

## Risks / Trade-offs

- **`dicom-eeg`／`dicomwf` 很新、品質未知** → T0 先做授權／原始碼／conformance 審查，核心 writer 自製 MNE + pydicom，第三方僅作交叉驗證。
- **DICOM Waveform 位元編碼與 sensitivity／baseline 公式實作錯誤會造成數值或符號錯** → T0 先以標準條文與測試向量確認，T1 用正負值、baseline、獨立解碼器與逐樣本 Round-trip 鎖定。
- **`dcmjs-dimse` 不支援 EEG SOP Class** → T0 實測；第一階段接受 WADO-RS-only 擷取並明確標示，不急著 fork／patch。
- **SC 與 Waveform 的標準 reference sequence 不允許或不通過 `dciodvfy`** → T0 先確認；不可行時以相同 Study + manifest provenance 作為可接受 fallback，不發明私有 tag。
- **Privacy Inspection 與 SC 燒字衝突** → 不燒入文字、不設 `BurnedInAnnotation=YES`；免責資訊放 SeriesDescription／manifest／UI，維持既有 fail 規則。
- **EDF header／annotation PHI 洩漏** → 轉換前專用檢查與去識別化，為 PHI 測試案例建立阻擋測試，錯誤訊息不回印原值。
- **EDF+ annotation 通道被誤當 EEG channel** → T1 明確排除 TAL／annotation channel，並以 `S001R04.edf` 必須為 64 channels（非 65）鎖定測試。
- **匯入中途失敗留下半套 Study** → verify 依 manifest SOP UID 集合偵測缺少／非預期 instance，並提供只作用於目標 manifest 的 cleanup／回收流程。
- **現有 seed／verify 硬編碼全域 3／5／53** → T2 先泛化並用雙資料集共存測試，否則新資料集匯入會弄壞舊驗收。
- **Long recordings 的效能與 instance 大小** → 第一階段 S001R04 約 2.56 MB 可接受；保留 multiplex group／多 instance 擴充，Viewer 查詢預設只回 min/max envelope。
- **衍生 materialize 依賴函式庫版本造成 bytes 漂移** → 固定 MNE／pydicom 版本、deterministic writer、lockfile 比對；不符時明確失敗而不是默默覆寫。
- **T0 套件或工具（dciodvfy）不可取得** → 記錄限制與替代驗證（pydicom 欄位／IOD 測試、獨立解碼器），不阻塞已可驗證的 Round-trip 目標。

## Migration Plan

1. 先執行 T0 Spike（僅唯讀原始 EDF、隔離 venv、隔離 Orthanc），將每項實際命令／版本／輸出摘要／PASS／FAIL／fallback 與決策補入本 design 的 Implementation Notes；Gate FAIL 時停止並修訂設計，未通過不進入 T1。
2. T1 先以 `synthetic_t0.edf` 建轉換器與單元測試，再以 `S001R04.edf` 驗收；期間不改既有 `t0-pacs-demo`。
3. T2 泛化 manifest／privacy／seed／verify，並以雙資料集共存測試確認既有流程不退化；新增衍生資料集 metadata 與 approval。
4. T3 完成 DICOMweb 擷取、App PACS 流程與 Round-trip Gate，更新 `scripts/demo/verify.sh`（或新增 EEG 驗證入口）與文件。
5. 回滾：移除新增衍生資料集 raw／lockfile／metadata、還原 seed／verify 泛化變更與新增模組；既有 `t0-pacs-demo`、Orthanc volume 與 audit 保留，不影響其他資料集。

## Implementation Notes

### T0 Spike Gate（2026-12-20）— PASS（允許人工審核後進入 T1）

完整證據、命令與輸出見 [`spike-report.md`](spike-report.md)。

- 隔離環境：專案外暫存 venv（Python 3.11.18、MNE 1.13.2、pydicom 3.0.2、dicom-eeg 0.1.0、dicomwf 0.3.0）與隔離 Orthanc project `mia-eeg-t0-spike`（獨立 ports／volume，已清理）。
- 數值與 annotation：`synthetic_t0.edf`（1ch／16Hz／16 samples）與 `S001R04.edf`（64ch／160Hz／20,000 samples／30 annotations，已排除 EDF+ `EDF Annotations` TAL channel）digital samples 逐值完全相等；physical 最大誤差 0（real）與 3.22e-12 µV（synthetic），DS 向量測試全部在 `max(1e-4 µV, 1e-6×relative)` 候選門檻內；30 annotations 全部往返一致。
- 確定性：UUIDv5 namespace `47b8eaf1-c4b4-535b-94b6-9269ef523f26`，`2.25` UID 派生與固定時間／版本欄位下，兩次執行完整 DICOM bytes SHA-256 完全相同（waveform 與 SC 皆同）。
- SC：Multi-frame Grayscale Byte SC（`.1.1.7.2`），125 秒產生 13 frames、最後 frame 5 秒右側留白不拉伸；`SourceInstanceSequence` 引用 Waveform（DICOM PS3.3 2026e General Reference Module / C.12.4 允許非影像來源）；`dcmjs-imaging` 可渲染下載副本。
- Orthanc：獨立環境 REST 匯入成功、QIDO `Modality=EEG` 查到 2 Studies／各 2 Series、WADO-RS multipart 下載 SHA-256 與解碼一致；既有 `mia-demo` 維持 3 Studies／5 Series／53 Instances，原始 EDF SHA 未變。
- 已知限制／fallback：
  - `dicom-eeg` 為 GPL-3.0-or-later／Alpha，`dicomwf` 非確定性且 lossy → 皆不進 runtime 依賴，核心 writer 用 MNE + pydicom。
  - `dciodvfy` 不可取得、`dicom-validator validate_iods` 下載 spec 逾時 → 改用 pydicom 結構檢查與獨立 reader 交叉讀取；**未執行外部 IOD 驗證**列為已知限制。
  - `dcmjs-dimse 0.4.0` StorageClass map 不含 `.9.7.1`；C-FIND 成功、SC C-GET 成功，EEG Waveform C-GET 回 `0xC000`（協商層失敗，received 0）→ 第一階段 EEG 擷取採 WADO-RS fallback 並記錄限制，不 patch 第三方套件。
- T0 任務 1.1–1.5 已完成；T1 尚未開始，等待人工核准。

### T1 實作與 Viewer 契約試讀（2026-12-20）

- 核心模組：`backend/eeg_dicom/`（`edf.py`、`channels.py`、`annotations.py`、`privacy.py`、`preview.py`、`converter.py`、`decode.py`、`phi.py`）與 CLI `scripts/datasets/convert_eeg_to_dicom.py`；文件見 `docs/eeg-dicom-conversion.md`（含 EDF 第一階段範圍、錯誤碼、BDF／EEGLAB `register_format_reader` 擴充介面）。
- 確定性：沿用 T0 namespace `47b8eaf1-c4b4-535b-94b6-9269ef523f26` 與 UID 派生規則，converter version `mia-eeg-dicom-1.0.0`；`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q` 12 passed，重跑 `S001R04.edf` 兩次 UID 與逐檔 SHA-256 相同。
- 契約試讀命令：先以 CLI 產生 `S001R04.edf` 的 T1 實際 Waveform DICOM，再執行：
  `.venv/bin/python scripts/datasets/read_waveform_contract.py <staging>/dicom/waveform/eeg_waveform.dcm --summary-only`
- 試讀結果：`sopClassUid=1.2.840.10008.5.1.4.1.1.9.7.1`、`modality=EEG`、`hasWaveformData=true`、`multiplexGroups=1`、`channelCount=64`（`Fc5`…`Iz`）、`samplingFrequency=160.0`、`sampleCount=20000`、`durationSec=125.0`、`timeRange={startSec:0.0,endSec:125.0}`、`bitsAllocated=16`、`bitsStored=16`、`sampleInterpretation=SS`、`annotationCount=30`（首筆 onset `0.0`／duration `4.2`／text `T0`）；channel descriptor 含 `codedSource`（MDC/99MIA）、`unit=uV`、`sensitivity`、`correctionFactor`、`baseline`、`bitsStored`。
- 契約結論：欄位已涵蓋 Viewer 所需 channel descriptor、unit、sensitivity、correction factor、baseline、sampling frequency、time range、annotations，無需修訂 design／specs／tasks 契約；T3 的 TypeScript `DicomWaveformSummary` 依此欄位實作。

### T2 治理、隱私與 Orthanc 匯入（2026-12-20）

- 衍生資料集 `eegmmidb-s001r04-dicom@1.0.0` 已建立 manifest（`derivation.source` 指向 `eegmmidb@1.0.0/S001/S001R04.edf`、SHA-256 `3d161f88…`；converter `mia-eeg-dicom-converter@mia-eeg-dicom-1.0.0`；輸出 waveform／preview 角色與 SOP Class／Study／Series／SOP Instance UID 關聯）、approval（含兩個輸出檔 privacy reviews）與 ODC-By license snapshot；`materialize` 經來源 gate／來源 lockfile 與 SHA-256 驗證後產生並原子寫入 raw／lockfile，重複 materialize 會驗證一致性且不覆寫。
- Privacy Inspection 已支援 Waveform-aware（identifying／private tags、WaveformAnnotationSequence 文字；clean waveform 不執行 OCR 且回 `pass`，自由文字 `manual_review`，疑似 PHI／private tag `fail`；SC 維持 OCR 與 `BurnedInAnnotation` 規則），既有 `t0-pacs-demo` 行為不變。
- 本機 Orthanc（`mia-demo`）以治理 REST `/instances` 匯入 EEG 2 instances（Waveform `.9.7.1` + SC `.1.1.7.2`）；與 `t0-pacs-demo` 共存總計 4 Studies／7 Series／55 Instances；`scripts/demo/verify_demo.py --all-datasets` 各自驗證通過；STOW-RS 與預設 DIMSE C-STORE 維持關閉；audit `orthanc_import_completed` 含 provenance 與 SOP UID／SOP Class。詳見 `docs/eeg-dicom-governance.md`。
- 泛化 `seed_orthanc.py`／`verify_demo.py`／新增 `cleanup_orthanc.py`：manifest-driven 冪等 seed、部分匯入 SOP UID 集合偵測、manifest-scoped cleanup 保留其他資料集與 audit。

### T3 PACS 查詢、擷取、介面契約與完成 Gate（2026-12-20）— PASS

- 主程序新增 `src/main/dicom/waveform.ts`：辨識 Routine Scalp EEG Waveform SOP Class、解析 Waveform Sequence 中繼資料（channel／unit／sensitivity／correctionFactor／baseline／bitsStored、samplingFrequency、durationSec、annotations）並提供 Waveform Data 解碼（Explicit／Implicit VR Little Endian，損毀資料結構化錯誤）與 `{instanceId, channels?, t0, t1, widthPx}` min/max envelope 查詢 API；`DicomInstanceMeta` 新增 `hasWaveformData`／`waveform`；IPC／preload 新增 `dicom.waveformEnvelope`。
- UI 路由：Waveform instance 顯示 metadata-only（Waveform 摘要與「原生波形檢視將於後續版本提供」）且不呼叫影像 renderer；側欄 `MetadataPanel` 顯示 channel descriptor 與 annotations；SC preview 仍由既有多幀 Viewer 顯示並可切換 13 frames。
- DICOMweb：QIDO 支援 `ModalitiesInStudy=EEG` 並相容 `Modality=EEG`；WADO-RS multipart／單段解析、快取寫入與 SHA-256／SOP UID 核對、transfer syntax 檢查；DIMSE C-FIND 可用，C-GET 對 `.9.7.1` 在建立本機 SCP 前明確拒絕（`CGET_SOP_CLASS_UNSUPPORTED`）並提示 WADO-RS，SC preview C-GET 仍可用，不遺留 port／關聯。
- Round-trip 驗證：`scripts/datasets/verify_eeg_dicom.py` local／pacs 模式皆通過；`eegmmidb-s001r04-dicom` 64 channels × 20,000 samples digital 誤差 0、physical 最大誤差 0.0 µV、30 annotations 逐項一致；WADO-RS 下載 waveform/preview SHA-256 與 UID 和 manifest 一致，損毀／截斷回應以非 0 失敗。可重現入口 `scripts/demo/verify-eeg-dicom.sh` 與更新後 `scripts/demo/verify.sh`（`--all-datasets`）通過；缺環境變數／Orthanc／未匯入資料集皆非 0 且不輸出秘密或 PHI。
- 測試結果：`.venv/bin/python -m pytest backend/tests -q` 108 passed；`npx vitest run tests/renderer tests/unit` 51 files／380 tests passed；`npm run typecheck` passed；`openspec validate add-eeg-dicom-waveform-pipeline --strict` valid；完整命令與證據見 [`t3-gate-report.md`](t3-gate-report.md)。
- Gate 結論：T3 Gate PASS；Viewer 契約未漂移（後續 `add-dicom-waveform-viewer` 可直接使用既有契約與 envelope API）；僅剩 task 6.1 `[使用者驗收]` 未勾選，未執行 `openspec archive`。

## Open Questions

（無需在此階段阻擋實作；T0 的未知項目列為 Gate 條件，依實測結果選擇已定義的 fallback，不改變 proposal 的 scope。）
