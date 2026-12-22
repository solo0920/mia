# dicom-waveform-storage Specification

## Purpose

定義 MIA 主程序對 DICOM Waveform 物件的辨識、中繼資料解析、數值解碼，以及供未來波形檢視器使用的共享資料契約。

## Requirements

### Requirement: Waveform SOP Class 辨識與中繼資料解析

MIA SHALL 辨識 Routine Scalp EEG Waveform Storage（`1.2.840.10008.5.1.4.1.1.9.7.1`）並保留擴充至其他 Waveform SOP Class 的能力。成功匯入或自 PACS 擷取後，MUST 解析且可查詢 SOP Class、Modality、Multiplex Group 數量、channel 數量、sampling frequency、每 channel sample 數、時間長度、bits allocated／stored、sample interpretation，以及 channel 名稱、單位、sensitivity、correction factor、baseline 與 annotations；缺少 PixelData 不得被視為解析失敗。

#### Scenario: 匯入本地 EEG Waveform DICOM
- **WHEN** 使用者匯入或用 PACS 擷取一個 Routine Scalp EEG Waveform DICOM
- **THEN** MIA 成功解析並保存中繼資料，回傳 channel 數、sampling frequency、時間長度與 annotations 摘要，不因沒有 PixelData 而匯入失敗

#### Scenario: 中繼資料面板顯示
- **WHEN** 使用者選取 Waveform instance
- **THEN** 中繼資料面板可檢視 SOP Class、Waveform 摘要與所有 DICOM 標籤，且不明欄位以預設文字呈現而不崩潰

#### Scenario: 非 Waveform 影像不受影響
- **WHEN** 匯入既有 CT／MR／CR 影像
- **THEN** 其解析、分組與 PixelData 可用狀態與變更前一致

### Requirement: Waveform Data 解碼與時間區段 API

MIA 主程序 MUST 能依 transfer syntax 與 Waveform Data Encoding 正確解碼 Waveform Data（含 Multiplex Group、signed integer、bits allocated／stored 與 sample ordering），並提供依 channel 清單與時間範圍取得資料的查詢介面。介面 MUST 回傳所選時間區間的 min/max envelope 或等價壓縮表示，避免預設將完整原始波形資料送到渲染端；非法或損毀資料 MUST 回傳可讀錯誤。主程序 SHALL 快取每個 instance 的解碼結果以支援互動式平移／縮放查詢（最多 4 筆，依最近使用淘汰），並於同一 instanceId 重新匯入時清除舊快取。

#### Scenario: 解碼已知樣本
- **WHEN** 解碼一個含已知數值序列的測試 Waveform DICOM
- **THEN** 解碼 API 回傳的 channel 數、sampling frequency、sample count 與數值順序符合測試資料定義

#### Scenario: 依時間窗與通道查詢
- **WHEN** 渲染端針對 0–10 秒與選定 channel 子集要求寬度 1200px 的波形摘要
- **THEN** 主程序回傳每 pixel 欄位至多 2 個極值點的 envelope 與時間範圍資訊，不傳回整份 125 秒原始樣本

#### Scenario: 互動查詢重用解碼快取
- **WHEN** 同一 Waveform instance 連續查詢不同通道或時間範圍
- **THEN** 主程序只解碼一次並從快取產生各次 envelope；重新匯入同 instanceId 後必須重新解碼；快取超過 4 筆時淘汰最久未使用的一筆

#### Scenario: 損毀 Waveform 資料
- **WHEN** Waveform DICOM 的 Waveform Data 長度不足或位元定義無效
- **THEN** 解碼回傳結構化錯誤且應用程式不崩潰，中繼資料仍可檢視

### Requirement: 後續 Waveform Viewer 共享資料契約

MIA MUST 在主程序、preload 與渲染端之間定義可版本化的 Waveform 介面契約，至少包含 instance 身分與 SOP Class、Modality、Waveform metadata 摘要、channel descriptor（index、label、coded source、unit、sensitivity、baseline）、sampling frequency、總時間長度、目前查詢時間範圍與 annotation（onset、duration、文字／code）。Viewer 路由 MUST 可依 SOP Class 區分影像、Waveform 與僅中繼資料物件；本 change 完成原生 `DicomWaveformViewer` 接入相同契約與 envelope API，不重新定義欄位語意，影像 renderer 對 Waveform 仍以 `WAVEFORM_METADATA_ONLY` 錯誤碼拒絕並提示改用原生 Viewer。

#### Scenario: 契約欄位可取得
- **WHEN** 渲染端透過 IPC 取得 Waveform instance 的資訊
- **THEN** 回傳完整 channel 清單、sampling frequency、時間長度與 annotation 摘要，且不包含原始檔案路徑、秘密或未核准 PHI

#### Scenario: SOP Class 路由預留
- **WHEN** 同一個 instance 被 DICOM 模組或 PACS 模組開啟
- **THEN** Waveform 由原生多通道波形檢視器顯示；SC 預覽仍由既有影像 Renderer 顯示；非 Waveform／非 PixelData 物件仍顯示僅中繼資料或無像素資料的明確說明

#### Scenario: 第二階段介面不需破壞變更
- **WHEN** 原生 Waveform Viewer 使用既有契約與區間查詢 API
- **THEN** 儲存格式、Waveform metadata 與解碼 API 不需重新定義或改變既有欄位語意，既有 `WAVEFORM_METADATA_ONLY` 錯誤碼仍相容
