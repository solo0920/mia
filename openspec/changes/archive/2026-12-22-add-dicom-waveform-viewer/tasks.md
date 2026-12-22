# Tasks

> 以下實作任務均已完成；`[使用者驗收]` 保留給使用者人工審閱後自行勾選，AI 不得代勾或取消。

## 1. 繪圖模組與主程序快取

- [x] 1.1 新增 `src/renderer/src/lib/dicom-waveform-draw.ts`：固定列高／標籤寬度／padding、時間視窗與振幅常數（預設 200 µV）、`computeDicomWaveformLayout`（列不重疊、annotation 重疊與 clamp）、`drawDicomWaveforms`（DPR、網格、通道標籤、selected row、envelope、annotation 線／區塊／標籤、空通道）。驗證：`npx vitest run tests/renderer/dicom-waveform-draw.test.ts` 通過。
- [x] 1.2 修改 `src/main/dicom/waveform.ts` 拆出 `queryWaveformEnvelopeFromDecoded` 並 export `DecodedWaveform`，保留 `queryWaveformEnvelopeFromBuffer` 行為。驗證：`npx vitest run tests/unit/dicom-waveform.test.ts` 通過。
- [x] 1.3 修改 `src/main/dicom/service.ts` 加入最多 4 筆 decoded waveform 快取、重匯入清除快取，並更新 `WAVEFORM_METADATA_ONLY` 訊息導向原生 Viewer。驗證：`tests/unit/dicom-waveform.test.ts` 新增快取重用／重匯入失效／LRU 淘汰測試通過。

## 2. 原生 Waveform Viewer

- [x] 2.1 新增 `src/renderer/src/components/DicomWaveformViewer.tsx`：接 `mia.dicom.waveformEnvelope`、40ms debounce、sequence guard、ResizeObserver 寬度量、DPR canvas、垂直捲動與缺漏 waveform fallback。驗證：`tests/renderer/dicom-waveform-viewer.test.tsx` 通過。
- [x] 2.2 實作工具列與互動：0.25–60 秒視窗（number/range）、開頭／結尾、放大／縮小、時間位置滑桿、左右平移、畫布拖曳、鍵盤 ←/→/+/−/Home/End、振幅刻度滑桿（10–1000 µV，顯示目前數值）、通道列高滑桿（28–180px）與畫布列邊界拖曳（任一列邊界同步調整所有可見通道列高）、事件跳轉選單與目前範圍顯示；EEG 波形檢視器同步支援振幅刻度滑桿與 24–160px 列高滑桿／列邊界拖曳。驗證：viewer 互動測試（含 stale response、錯誤重試、全隱藏不呼叫 API、DPR、列高拖曳與 annotation 跳轉）通過。
- [x] 2.3 實作可折疊通道面板：顯示／隱藏 checkbox、全顯／全隱、channel 選取與 index／unit／sensitivity／baseline 明細、選取時捲動對應列。驗證：viewer 通道測試通過。
- [x] 2.4 更新 `src/renderer/src/components/DicomViewer.tsx` 將 waveform 路由至 `DicomWaveformViewer` 並移除 `WaveformMetadataOnly`；更新 `src/renderer/src/styles.css` 加入 viewer 樣式、列邊界 `row-hover`／`resizing` 的 `ns-resize` 游標並修正 `.library-preview` 高度塌陷。驗證：`tests/renderer/dicom.test.tsx`、`tests/renderer/pacs.test.tsx` 與 `tests/renderer/dicom-fit.test.ts` 通過。

## 3. 測試、文件與整合驗證

- [x] 3.1 更新 `tests/renderer/helpers/mock-mia.ts` 的 `waveformEnvelope` render hook 與預設回傳；更新 `dicom.test.tsx`、`pacs.test.tsx` 舊 metadata-only 測試為原生 viewer 行為。驗證：`npx vitest run tests/renderer/dicom.test.tsx tests/renderer/pacs.test.tsx` 通過。
- [x] 3.2 新增 `tests/renderer/dicom-waveform-draw.test.ts`、`tests/renderer/dicom-waveform-viewer.test.tsx`，覆蓋佈局、annotation、DPR、查詢參數、縮放平移、拖曳鍵盤、振幅滑桿數值、列高滑桿與列邊界拖曳、通道、錯誤與 fallback；更新 `tests/renderer/eeg.test.tsx` 與 `tests/renderer/eeg-store.test.ts` 驗證 EEG 振幅滑桿及列高滑桿／列邊界拖曳。驗證：`npx vitest run tests/renderer/dicom-waveform-draw.test.ts tests/renderer/dicom-waveform-viewer.test.tsx tests/renderer/eeg.test.tsx tests/renderer/eeg-store.test.ts` 通過。
- [x] 3.3 更新 `README.md` 功能清單、EEG DICOM 操作步驟、鍵盤快捷鍵與限制，移除 metadata-only／後續版本描述。驗證：文件無殘留「後續版本／metadata-only／留待 add-dicom-waveform-viewer」字樣。
- [x] 3.4 執行 `npm run typecheck` 與相關 Vitest／完整測試，確認 DICOM 影像、PACS SC 預覽、EEG viewer 無回歸。驗證：指令通過。

## 4. 人工驗收

- [x] 4.1 [使用者驗收] 審閱 proposal、design、delta specs 與 tasks，實際載入 `eeg_waveform.dcm`：確認 64 通道固定列高波形可讀、通道顯示／隱藏與選取正常、0.25–60 秒縮放／平移／滑桿／拖曳／鍵盤操作正常、振幅預設 200 µV 不裁切、30 annotations 標記與跳轉正常、載入與錯誤狀態清楚，且 SC 預覽仍正常；確認後才自行勾選本項。
