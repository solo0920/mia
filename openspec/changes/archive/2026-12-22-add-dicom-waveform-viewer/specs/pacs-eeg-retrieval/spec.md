# Spec Delta

## MODIFIED Requirements

### Requirement: SC 預覽與 Waveform 擷取後呈現

擷取 SC 預覽後 MUST 在既有共用 DICOM Viewer 顯示，並沿用多幀導覽控制；擷取 Waveform 後 MUST 在共用檢視器開啟原生多通道波形檢視器，以 envelope API 顯示所選通道與時間範圍的 min/max 波形、時間軸、通道與 annotations 控制，即使 waveform 摘要缺失也不得崩潰或誤顯示為影像。SC 預覽 MUST NOT 被當作 Waveform 的替代資料來源。

#### Scenario: 開啟多幀 SC 預覽
- **WHEN** 使用者從 PACS 擷取並開啟 13 frames 的 SC 預覽
- **THEN** Viewer 顯示第 1 幀並提供幀滑桿與前後幀控制，可切換至第 13 幀

#### Scenario: 開啟 Waveform 顯示契約狀態
- **WHEN** 使用者開啟已擷取的 Routine Scalp EEG Waveform instance
- **THEN** 畫面顯示原生波形檢視器與波形 canvas、channel 與 annotations 控制、取樣率與時間長度摘要，呼叫 `mia.dicom.waveformEnvelope` 取得可見通道的 envelope、不呼叫影像 renderer，且 side pane 可檢視中繼資料
