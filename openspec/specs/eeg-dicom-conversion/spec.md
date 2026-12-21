# eeg-dicom-conversion Specification

## Purpose

定義將原始 EDF EEG 資料轉成標準 DICOM EEG Waveform 與可重現 Multi-frame Secondary Capture 預覽的轉換行為與數值保存契約。

## Requirements

### Requirement: 轉換來源與輸出結構

轉換器 SHALL 以 MNE 讀取原始 EEG、以 pydicom 輸出 DICOM；第一階段 SHALL 支援 EDF，並以 `synthetic_t0.edf` 作為快速測試、`eegmmidb S001R04.edf` 作為真實驗收。輸出 MUST 位於同一個 Study，包含 Routine Scalp EEG Waveform Storage（`1.2.840.10008.5.1.4.1.1.9.7.1`，Modality `EEG`）與 Multi-frame Grayscale Byte Secondary Capture（`1.2.840.10008.5.1.4.1.1.7.2`）兩個 Series。

#### Scenario: 轉換真實驗收 EDF
- **WHEN** 轉換器處理 `eegmmidb/1.0.0/S001/S001R04.edf`
- **THEN** 產生一個 Study 與兩個 Series：Waveform Series 的 SOP Class 為 `1.2.840.10008.5.1.4.1.1.9.7.1` 且 Modality 為 `EEG`，SC Series 的 SOP Class 為 `1.2.840.10008.5.1.4.1.1.7.2`

#### Scenario: 產物去識別化
- **WHEN** 轉換含原始 EDF header 識別欄位的檔案
- **THEN** DICOM PatientID 為 `ANONYMOUS`、PatientName 為空值、PatientSex 為 `O`，且 DICOM 識別欄位不含原始姓名、病歷號、出生日期或原始檔名

#### Scenario: 不支援的來源格式被拒絕
- **WHEN** 輸入為 epoched EEGLAB `.set`、損毀檔或空檔案
- **THEN** 轉換失敗並回傳明確錯誤代碼與訊息，不產生部分輸出檔案

### Requirement: 可逆取樣值映射

轉換器 MUST 依 DICOM Waveform Data Encoding 規範決定 `WaveformBitsAllocated`、`WaveformBitsStored`、`WaveformSampleInterpretation`、Channel Sensitivity、Channel Sensitivity Correction Factor 與 Channel Baseline，並將 EDF digital sample 到 DICOM 儲存整數的映射寫入 provenance。第一階段 MUST NOT 重新取樣、濾波或量化；若來源數值無法無損表示，轉換 MUST 失敗。

#### Scenario: Digital 樣本完全相等
- **WHEN** 轉換 `S001R04.edf` 後以 DICOM 解碼器讀回 Waveform Data
- **THEN** 每個 channel 的每個 digital sample 與原始 EDF digital sample 逐值完全相等，差異為 0

#### Scenario: Physical 公式與 DS 精度容忍
- **WHEN** 解碼器以 DICOM Channel Sensitivity、Correction Factor 與 Baseline 還原 physical 值
- **THEN** 還原的 µV 值與 EDF physical 轉換結果一致（含負值、非零 baseline 與正負號方向），且誤差符合 manifest 記錄的 DS 精度容忍規則（預設絕對誤差 ≤ 1e-4 µV 或相對誤差 ≤ 1e-6，取較寬者），此容忍不影響 digital sample 的 0 誤差要求

#### Scenario: 無法無損表示時拒絕轉換
- **WHEN** 來源 sample 所需位寬或範圍超出選定 DICOM Waveform 儲存格式可無損表示的範圍
- **THEN** 轉換回報 `UNREPRESENTABLE_SAMPLE` 類錯誤並中止，不靜默裁切或量化

### Requirement: 通道與取樣中繼資料

轉換器 MUST 保留 EEG channel 數量、順序、sampling frequency、sample count、錄製長度與 physical 單位（µV）；EDF+ 的 `EDF Annotations`／TAL channel MUST NOT 被當成 EEG waveform channel。已知 10-20／10-10 名稱 MUST 對應 DICOM coded concept，未知名稱 MUST 保留原標籤、記錄 warning 且不得靜默丟棄；轉換 MUST 正規化 EDF 標籤多餘尾點（例如 `Fc5.` → `Fc5`）。

#### Scenario: 64 個 EEG 通道完整保留
- **WHEN** 轉換含 TAL annotation channel 的 EDF+ `S001R04.edf`
- **THEN** DICOM Waveform 具有 64 個 EEG channels（排除 annotation channel，非 65 個）、順序與正規化後名稱和原 EDF 對照表一致，sampling frequency 為 160 Hz，總長度為 125 秒且每 channel 為 20,000 samples

#### Scenario: 未知通道明確處理
- **WHEN** 來源包含無法映射標準 coded concept 的 channel 名稱
- **THEN** 該 channel 仍保留原名稱與順序，manifest 記錄 mapping warning，且不導致其他 channel 遺失

### Requirement: 確定性 UID 與可重現位元組

轉換器 MUST 以 UUIDv5（來源 EDF SHA-256 + converter 版本 + 角色／輸出路徑）確定性派生 Study／Series／SOP Instance UID，並映射至 DICOM `2.25.<UUID 整數>` 根後固定寫入 manifest。所有日期時間、版本與 meta 資訊欄位 MUST 固定或由來源確定性計算，MUST NOT 使用 current time 或隨機值。

#### Scenario: 重跑 UID 與位元組一致
- **WHEN** 對同一 `S001R04.edf` 以相同 converter 版本與參數執行轉換兩次
- **THEN** 兩次產生的所有 Study／Series／SOP Instance UID 相同，且每個輸出檔案的 SHA-256 完全相同

#### Scenario: 來源或版本改變時 UID 不同
- **WHEN** 來源 EDF SHA-256 或 converter 版本改變
- **THEN** 派生 UID 隨之改變且不與舊版本衝突，manifest 記錄 UID 派生輸入

### Requirement: Annotation 分類與轉換

轉換器 MUST 將來源 annotations 分類為時間事件（具 onset 與 duration 的離散事件）與自由文字註記；時間事件 SHALL 轉成 DICOM Waveform Annotation Sequence 並保存正確時間範圍。自由文字 annotation MUST 先經 PHI 篩檢；高風險內容 MUST 被阻擋或標記人工審查，不得被靜默丟棄或直接進入輸出。

#### Scenario: 30 個事件完整轉換
- **WHEN** 轉換含 30 個 annotations 的 `S001R04.edf` 且無 PHI 風險
- **THEN** 解碼後的 Waveform Annotation 數量為 30，onset、duration 與 description 與原 EDF 逐項一致

#### Scenario: Annotation 含疑似 PHI
- **WHEN** 原始 EDF+ annotation 文字包含病歷號、姓名或其他識別資訊樣式
- **THEN** 轉換被標記為隱私阻擋或待人工審查，且該文字不得寫入可發布的 DICOM 輸出

#### Scenario: Annotation 無法對應時拒絕
- **WHEN** annotation 缺少必要時間資訊或無法依規則轉成標準結構
- **THEN** 轉換失敗並列出來源 annotation，不輸出部分轉換結果

### Requirement: 可重現 SC 預覽

SC 預覽 MUST 使用固定的畫布寬高、每 frame 10 秒時間窗、固定通道列高、固定 µV/px 振幅比例、固定時間軸與固定黑白繪圖參數；frame 數 MUST 為 `ceil(總時長 / 10 秒)`，最後不足 10 秒的 frame MUST 維持相同時間比例並將未錄製尾端留白，不得拉伸或補值。預覽 MUST NOT 燒入文字，且 MUST NOT 使用逐 frame 自動縮放。

#### Scenario: 125 秒錄製產生 13 frames
- **WHEN** 轉換 125 秒的 `S001R04.edf` 為 SC 預覽
- **THEN** 產生 13 個 frames；前 12 個 frames 各表示連續 10 秒，第 13 個 frame 表示 120–125 秒，右側 5 秒區域留白且時間比例與其他 frames 相同

#### Scenario: 相同輸入產生相同預覽
- **WHEN** 以相同來源檔與相同轉換參數重複執行轉換
- **THEN** SC instance 的 PixelData SHA-256 與繪圖參數紀錄完全相同

#### Scenario: 無燒入文字
- **WHEN** 檢查產出的 SC 預覽
- **THEN** ImageType 為 `DERIVED\SECONDARY`、BurnedInAnnotation 不為 `YES`，且像素中沒有燒入文字或病患識別資訊
