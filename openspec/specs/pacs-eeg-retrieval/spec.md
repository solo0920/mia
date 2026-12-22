# pacs-eeg-retrieval Specification

## Purpose

定義 MIA 從 PACS 查詢、擷取與快取 DICOM EEG Waveform 及 SC 預覽的行為，以及 DIMSE 對 EEG SOP Class 的驗證邊界。

## Requirements

### Requirement: QIDO-RS 查詢 EEG Study 與 Series

PACS 模組 SHALL 支援以 Modality `EEG` 查詢 Studies，並可展開取得 Series 與 Instances；結果清單 MUST 顯示 modality、series description 與 instance 數量，且 Waveform 與 SC 兩個 Series 均能正確列出。查無資料或查詢失敗時 MUST 顯示明確狀態並可重試，不影響既有查詢結果。

#### Scenario: 以 Modality=EEG 查詢
- **WHEN** 使用者在 DICOMweb 設定檔輸入 Modality `EEG` 並查詢
- **THEN** 應用程式向 `/studies` 送出含 `Modality=EEG` 的 QIDO-RS 請求並列出衍生 EEG-DICOM Study

#### Scenario: 展開兩個 Series
- **WHEN** 使用者展開該 EEG Study
- **THEN** 清單顯示 Waveform Series（Modality `EEG`）與 SC Preview Series，展開後皆可列出對應 Instances

#### Scenario: 查詢失敗保留操作
- **WHEN** 查詢時 PACS 回傳 HTTP 500 或連線失敗
- **THEN** 顯示錯誤與重試動作，應用程式不崩潰且既有結果不被清除

### Requirement: WADO-RS Multipart 與 Transfer Syntax 擷取

應用程式 MUST 以 WADO-RS 擷取 EEG Waveform 與 SC instance，Accept 含 `multipart/related; type="application/dicom"` 與 `application/dicom`；MUST 正確解析 multipart/related（含 boundary、多 part 與單一 `application/dicom` 回應）。Waveform 解碼 MUST 支援 Explicit VR Little Endian 與 Implicit VR Little Endian；不支援的 transfer syntax 或 malformed multipart MUST 回報清楚錯誤。

#### Scenario: 擷取 multipart Waveform
- **WHEN** Orthanc 以 `multipart/related; type="application/dicom"; boundary=...` 回應 Waveform instance
- **THEN** 應用程式正確切出 DICOM bytes、保存快取、解析 Waveform 中繼資料，且取回的 SOP Instance UID 與查詢結果一致

#### Scenario: 擷取單段 SC 回應
- **WHEN** 伺服器以 `Content-Type: application/dicom` 直接回應 SC instance
- **THEN** 應用程式直接解析該 bytes 並載入多幀 SC 預覽

#### Scenario: 不支援的傳輸語法
- **WHEN** Waveform instance 使用未支援的 transfer syntax 或 Waveform Data 無法依規範解碼
- **THEN** 擷取流程回傳明確錯誤且不覆蓋先前的 Viewer 內容

### Requirement: SC 預覽與 Waveform 擷取後呈現

擷取 SC 預覽後 MUST 在既有共用 DICOM Viewer 顯示，並沿用多幀導覽控制；擷取 Waveform 後 MUST 在共用檢視器開啟原生多通道波形檢視器，以 envelope API 顯示所選通道與時間範圍的 min/max 波形、時間軸、通道與 annotations 控制，即使 waveform 摘要缺失也不得崩潰或誤顯示為影像。SC 預覽 MUST NOT 被當作 Waveform 的替代資料來源。

#### Scenario: 開啟多幀 SC 預覽
- **WHEN** 使用者從 PACS 擷取並開啟 13 frames 的 SC 預覽
- **THEN** Viewer 顯示第 1 幀並提供幀滑桿與前後幀控制，可切換至第 13 幀

#### Scenario: 開啟 Waveform 顯示契約狀態
- **WHEN** 使用者開啟已擷取的 Routine Scalp EEG Waveform instance
- **THEN** 畫面顯示原生波形檢視器與波形 canvas、channel 與 annotations 控制、取樣率與時間長度摘要，呼叫 `mia.dicom.waveformEnvelope` 取得可見通道的 envelope、不呼叫影像 renderer，且 side pane 可檢視中繼資料

### Requirement: DIMSE 查詢與擷取能力邊界

DIMSE C-FIND MUST 能查詢 EEG Study／Series／Instances。EEG Waveform 的 DIMSE C-GET MUST 依 T0 Spike 實測結果決定是否支援；若 `dcmjs-dimse` 或 PACS 不支援該 SOP Class，應用程式 MUST 明確回報不支援原因並記錄 WADO-RS 為可用擷取路徑，不得靜默失敗或假裝成功。STOW-RS 與 DIMSE C-STORE MUST 維持預設關閉。

#### Scenario: C-FIND 查到 EEG Study
- **WHEN** 以 DIMSE 設定檔查詢 Modality `EEG`
- **THEN** C-FIND 回傳衍生 EEG-DICOM Study，展開 Series 與 Instances 的結果與 DICOMweb 一致

#### Scenario: C-GET 不支援 EEG SOP Class
- **WHEN** 使用者對含 Routine Scalp EEG Waveform 的 Series 啟動 C-GET 而目前 DIMSE client 不支援該 SOP Class
- **THEN** 顯示明確不支援訊息與改用 DICOMweb WADO-RS 的指引，不留下未關閉的關聯或監聽 port

#### Scenario: 匯入政策不變
- **WHEN** 完成 EEG DICOM 匯入與擷取驗收
- **THEN** 本機 Demo Orthanc 的 STOW-RS 與預設 DIMSE C-STORE 仍為關閉狀態，資料匯入僅經治理流程與認證 REST 端點
