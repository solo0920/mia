# Proposal

## Why

前面的 EEG–DICOM 流程已能解析、儲存、解碼 Routine Scalp EEG Waveform 並提供 min/max envelope API，但共用 DICOM Viewer 對 Waveform 只顯示 metadata 摘要與「後續版本提供」訊息。真實 `eeg_waveform.dcm` 含 64 channels、160 Hz、20,000 samples（125 秒）與 30 annotations，使用者無法從中判讀波形、調整時間範圍或定位事件，也無法據此進行後續研究。SC 預覽是固定 1600×1200、13 frames 的衍生影像，不能取代原始多通道波形，因此需要原生波形檢視器。

## What Changes

- **原生 Waveform Viewer 路由**：`DicomViewer` 對 `hasWaveformData`／`waveform` 的 instance 改為開啟新的 `DicomWaveformViewer`，不再顯示 metadata-only 提示；缺少 `waveform` summary 時顯示明確 fallback。SC 預覽仍走既有影像檢視器，兩者不互相替代。
- **多通道波形繪製**：以 canvas 可調列高（預設每通道 56px，可透過「通道列高」滑桿或拖曳任兩列之間的邊界在 28–180px 間統一調整所有可見通道列高）與左側通道標籤繪製所有可見通道，時間網格、selected row 高亮、envelope min/max 波形、annotations 垂直線／持續區塊／標籤；支援 DPR backing store、垂直捲動與響應式寬度。
- **時間軸與振幅控制**：視窗長度 0.25–60 秒（輸入框＋滑桿）、開頭／結尾、放大／縮小、時間位置滑桿、左右平移、畫布水平拖曳、鍵盤快捷鍵；振幅刻度滑桿 10–1000 µV（步進 10 µV，預設 200 µV，並顯示目前數值，避免真實 EEG ±376 µV 被裁切）、高 DPI 重繪；EEG 波形檢視器振幅刻度同步改為 10–500 µV 滑桿並顯示數值，並支援 24–160px 通道列高滑桿與畫布列邊界拖曳（調整任一列同步變更所有通道列高）。
- **通道與事件導覽**：通道面板提供顯示／隱藏 checkbox、全部顯示／全部隱藏、選取 channel 與 sensitivity／baseline／unit 詳細資訊；annotation 下拉選單可跳至事件附近時間；目前時間範圍與通道數即時顯示。
- **Envelope 查詢整合**：沿用既有的 `mia.dicom.waveformEnvelope` 共享契約，以 40ms debounce 查詢可見通道與目前時間範圍；以 sequence guard 忽略過期回應；全部通道隱藏時不呼叫 API；錯誤顯示可重試訊息。
- **主程序解碼快取**：`DicomService` 快取解碼後 Waveform（最多 4 筆 insertion-order LRU-ish，重匯入同 instanceId 時清除），避免每次平移／縮放重解 2.5MB DICOM 與 1.28M samples；`render` 仍以 `WAVEFORM_METADATA_ONLY` 拒絕 Waveform 並提供導向原生 Viewer 的訊息，維持既有契約相容。
- **不在本 change 範圍**：不以 SC 預覽替代原生波形、不將完整原始樣本送到 renderer、不提供診斷級量測游標／電極拓樸圖／濾波或重參考（進階分析沿用 EEG 模組）、不改動其他 Waveform SOP Class 或儲存格式。

## Capabilities

### New Capabilities

- `dicom-waveform-viewer`: 定義原生 DICOM Waveform 檢視器的路由、canvas 多通道繪製、時間軸縮放平移、振幅刻度、通道面板、annotation 導覽、envelope 查詢與載入／錯誤／降級狀態。

### Modified Capabilities

- `dicom-waveform-storage`: 主程序快取解碼波形並於重匯入時失效；共享資料契約由原生 Waveform Viewer 實際使用，SOP Class 路由不再停留在 metadata-only。
- `pacs-eeg-retrieval`: 擷取 Waveform 後在共用檢視器顯示原生多通道波形，SC 預覽維持既有影像檢視器，兩者不得互相誤用。

## Impact

- Renderer：新增 `src/renderer/src/lib/dicom-waveform-draw.ts`、`src/renderer/src/components/DicomWaveformViewer.tsx`；更新 `DicomViewer.tsx` 路由與 `src/renderer/src/styles.css`（含 library preview 高度撐滿修正）。
- Main：`src/main/dicom/waveform.ts` 拆出 `queryWaveformEnvelopeFromDecoded` 並 export `DecodedWaveform`；`src/main/dicom/service.ts` 新增 decoded waveform 快取與 `WAVEFORM_METADATA_ONLY` 訊息調整。共享型別與 IPC/preload 契約不變。
- 測試：新增 `tests/renderer/dicom-waveform-draw.test.ts`、`tests/renderer/dicom-waveform-viewer.test.tsx`；更新 `tests/renderer/dicom.test.tsx`、`tests/renderer/pacs.test.tsx`、`tests/renderer/helpers/mock-mia.ts` 與 `tests/unit/dicom-waveform.test.ts`（快取／失效／淘汰）。
- 文件：更新 `README.md`。不新增第三方套件，不變更 DICOM 影像渲染流程。
