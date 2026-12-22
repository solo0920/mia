# Design

## Context

見 `proposal.md` 與 delta specs。此 change 接續已歸檔的 `add-eeg-dicom-waveform-pipeline`：主程序已能解碼 DICOM Waveform、提供 `mia.dicom.waveformEnvelope` min/max envelope API，且 `DicomInstanceMeta.waveform` 已含 channel descriptors、sampling frequency、durationSec 與 annotations。本 change 只在此契約上接上原生渲染與互動，不重做儲存／解碼模型。

## Goals / Non-Goals

**Goals**

- 讓 64 通道、125 秒、30 annotations 的真實 `eeg_waveform.dcm` 能以固定列高、可縮放／平移／拖曳的方式清楚檢視。
- 查詢只傳可見通道與目前時間範圍的每 pixel min/max envelope，避免 renderer 取得完整原始樣本。
- 平移／縮放時不重複解碼大型 Waveform Data；錯誤、載入與缺漏 summary 都有可理解的介面狀態。
- 不破壞既有 DICOM 影像、PACS SC 預覽與 `WAVEFORM_METADATA_ONLY` 錯誤碼相容性。

**Non-Goals**

- 不做診斷級量測、量測游標、電極拓樸圖、montage、濾波或重參考；需要進階分析時使用 EEG 模組。
- 不修改 Waveform 儲存格式、SOP Class 清單或 PACS 擷取協定；不以 SC 預覽作為波形資料來源。
- 不新增第三方套件。

## Decisions

### 1. 路由與降級

- `DicomViewer` 仍先處理空狀態，接著若 `meta.hasWaveformData || meta.waveform` 即回傳 `<DicomWaveformViewer key={meta.instanceId} meta={meta} />`，否則走既有 `DicomViewerInner`。
- `DicomWaveformViewer` 若沒有 `meta.waveform`，顯示 `WaveformUnavailable`（`role="status"`），提示無法解析 Waveform Sequence 且仍可在側欄檢視 DICOM 標籤；不呼叫 envelope API、不嘗試影像 renderer。
- 移除舊 `WaveformMetadataOnly` 元件；側欄 `MetadataPanel` 的「Waveform 中繼資料」仍保留。

### 2. 繪圖模組與座標

- 新增獨立純繪圖模組 `src/renderer/src/lib/dicom-waveform-draw.ts`，方便單元測試：
  - `DICOM_WAVEFORM_ROW_HEIGHT = 56`、`DICOM_WAVEFORM_MIN_ROW_HEIGHT = 28`、`DICOM_WAVEFORM_MAX_ROW_HEIGHT = 180`、`DICOM_WAVEFORM_LABEL_WIDTH = 84`、上／下／右 padding、時間視窗 0.25–60 秒。
  - `DICOM_WAVEFORM_AMPLITUDE_OPTIONS = [10, 20, 50, 100, 200, 500, 1000]`、`MIN=10`、`MAX=1000`、`STEP=10`，預設 `200`（以 range 滑桿操作且顯示目前數值）。真實 `eeg_waveform.dcm` sensitivity=1、physical 約 ±376 µV，預設 50 會嚴重裁切。
  - `computeDicomWaveformLayout` 計算不重疊固定列（top/bottom/baseline/color）、plot 左緣與寬度、時間範圍內 annotations 的像素 x。
  - `drawDicomWaveforms` 以 DPR 設定 backing size 與 `setTransform(dpr, 0, 0, dpr, 0, 0)`，繪製背景、selected row 高亮、時間刻度網格、每通道基線／分隔線／標籤、envelope min/max 垂直線段（clip 至列範圍）、annotation 持續區塊／垂直線／標籤，以及空通道提示。
  - `dicomWaveformCanvasHeight(rowCount, rowHeight = DICOM_WAVEFORM_ROW_HEIGHT)` 在 0 列時回傳 200px 以顯示空狀態，其餘為 `rowCount * rowHeight + top + bottom`。
- Overlay canvas 尺寸固定依 `widthPx` 與可見通道高度；通道過多時 `.dicom-waveform-canvas-wrap` 垂直捲動，時間刻度與 annotations 標籤位於上方 padding。
- 列高調整：pointer down 先以 canvas 內 y 座標檢查是否落在相鄰列邊界（`TOP_PADDING + i * rowHeight`，±6px，至少 2 列）內；命中時進入 resize 模式，依垂直拖曳距離加總到所有可見通道的列高並限制在 28–180px，否則進入水平平移。拖曳期間套用 `resizing` 類別（`ns-resize` 游標），hover 邊界套用 `row-hover`。工具列另提供「通道列高」range 滑桿與目前 px 數值；列高變更只重繪 canvas，不重算 envelope 查詢。EEG Viewer 以相同模式套用 24–160px 列高，並以 store 的 `rowHeight` 在切換檔案時保留。

### 3. Annotation 顯示與跳轉

- 以 annotation 與時間視窗重疊判定是否繪製：`duration > 0` 時檢查 `onset + duration >= t0` 且 `onset <= t1`；零 duration 要求 `onset` 在 `[t0, t1]`。起點早於 `t0` 的持續事件會 clamp 到 plot 左緣，持續區塊末端 clamp 到 plot 右緣。
- 標籤優先 `text`，其次 `code`，皆無則 `Annotation`。事件選單依 onset 排序，選擇後將視窗中心移至 onset 並自動 clamp 邊界。

### 4. Envelope 查詢與狀態管理

- 查詢參數：`{ instanceId, channels: 可見 channel indexes, t0, t1, widthPx: plotWidthPx }`，其中 `plotWidthPx = clamp(1, canvasWidth - labelWidth - rightPadding, 8192)`。
- 使用 40ms debounce；每次 effect 遞增 `seqRef`，cleanup 時若 sequence 仍為自己的就遞增，非同步回應回來時比對 sequence 以忽略過期結果。
- 可見通道清單為空時不呼叫 API，清空 envelope 並顯示「沒有可見的通道」overlay。
- 查詢錯誤顯示 `role="alert"` 訊息與「重試」按鈕；重試透過 `retryTick` 重新觸發。`getMia()` 缺失也有明確錯誤。
- 元件寬度量以 `ResizeObserver`／`window.resize` 更新；量不到寬度時 fallback 800px（jsdom 測試因此 plot 寬 704px）。

### 5. 互動控制

- 時間視窗：number + range 控制 0.25–60 秒；放大／縮小按 0.8／1.25 倍並 clamp；開頭／結尾直接跳轉；時間位置滑桿範圍 `0..duration-windowSec`；左右平移按鈕移動 10% 視窗。
- 畫布拖曳：pointer down 先判斷是否命中列邊界（見決策 2 的列高調整），命中時拖曳調整所有通道列高；否則記錄 startX/startT0/plot 寬/視窗長度，pointer move 以 `((startX - clientX) / width) * windowSec` 改變 `t0` 並 clamp；結束／取消／lost capture 清除 dragging／resizing 狀態，使用 pointer capture 為 best-effort。
- 鍵盤（region 聚焦且焦點不在 input/select/textarea/button 時）：`←`／`→` 平移 10%、`+`/`=` 放大、`-`/`_` 縮小、`Home`／`End` 跳開頭／結尾。
- 通道面板（可折疊）：checkbox 切換顯示、全部顯示／全部隱藏、選取 channel 按鈕更新右側明細並嘗試將對應列捲入視圖；channel 顯示以 `Record<number, boolean>` 追蹤。

### 6. 主程序 decoded waveform 快取

- `waveform.ts` 從 `queryWaveformEnvelopeFromBuffer` 拆出 `queryWaveformEnvelopeFromDecoded(decoded, request)` 並 export `DecodedWaveform`，buffer 版本保留供單元測試／相容。
- `DicomService` 以 `Map<string, DecodedWaveform>` 快取，最多 4 筆；命中時先 delete 再 set 以刷新 recency，超量時刪除第一個（最舊）key。`importBuffer` 同 instanceId 重匯入前先 `decodedWaveforms.delete(instanceId)`，避免沿用舊樣本。
- `render()` 對 Waveform 仍丟 `DicomRenderError('WAVEFORM_METADATA_ONLY', ...)`，但訊息改為請使用原生波形檢視器、影像 render API 僅適用 PixelData 影像，保留既有錯誤碼測試相容。

### 7. 樣式與版面撐滿

- `.dicom-waveform-viewer` 為 flex column 並撐滿父層；`.library-preview` 加 `display:flex; flex-direction:column;`，其內 `.dicom-viewer`／`.dicom-waveform-viewer` 設定 `flex:1 1 auto; min-height:0;`，修正 DICOM Library 預覽高度塌陷。
- Toolbar 控制列可換行；body 由通道面板與可捲動 canvas wrap 組成。

## Risks / Trade-offs

- **[min/max envelope 非原始逐點]** → 適合巨觀檢視與定位，不能量測微小波形細節；規格與 README 明確標示非診斷級，進階分析使用 EEG 模組。
- **[jsdom 無 canvas / ResizeObserver]** → 寬度 fallback 800px、canvas mock 已支援所有使用方法和樣式 property；DPR 測試以 `window.devicePixelRatio` 覆寫驗證 backing size。
- **[快取記憶體]** → 只保留 4 筆 decoded waveform；每筆真實 64×20,000 int16 約 2.56MB，上限約 10MB，重匯入時立即失效。
- **[annotation 大量重疊]** → 標籤可能重疊，但垂直線與時間位置仍可辨識；目前不實作標籤避讓，避免增加互動複雜度。
- **[WAVEFORM_METADATA_ONLY 名稱保留]** → 名稱語意略舊但維持錯誤碼相容；僅訊息更新，不移除既有測試依賴。

## Testing

- `tests/renderer/dicom-waveform-draw.test.ts`：多列不重疊佈局、64 通道、label fallback、annotation 重疊判定與 clamp、空通道、DPR、選取列高亮、envelope 線段座標、annotation 區塊。
- `tests/renderer/dicom-waveform-viewer.test.tsx`：預設查詢參數（channels/t0/t1/widthPx）、canvas 與 metadata、通道選取／收合、時間視窗／滑桿／縮放／平移／拖曳／鍵盤、annotation 跳轉、振幅重繪、全隱藏不呼叫 API、錯誤重試、stale response、DPR、缺漏 waveform fallback。
- `tests/renderer/dicom.test.tsx`、`pacs.test.tsx`：Waveform 路由至原生 viewer、呼叫 envelope API、不呼叫影像 render；SC 預覽仍為影像。
- `tests/unit/dicom-waveform.test.ts`：聚合快取重用、重匯入清除、4 筆 LRU 淘汰；既有 `render` `WAVEFORM_METADATA_ONLY` 相容。
