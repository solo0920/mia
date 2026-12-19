# Proposal

## Why

目前專案只有預先準備好的 Python 虛擬環境（`.venv`，含 MNE、FastAPI 等套件），尚無應用程式程式碼。醫療影像與電生理資料（本機 DICOM 影像、PACS 上的檢查、EEG 記錄）分散在不同系統與格式，需要一個跨平台桌面工作站，讓使用者在單一介面中匯入、查詢、檢視與比對這些資料，並具備 Chrome DevTools 級的前端檢視與除錯能力。採用 Electron 可同時支援 Windows、macOS 與 Linux，並重用 Node.js 生態系的 DICOM 工具與既有 Python EEG 分析能力。

## What Changes

- 建立以 Electron + React + TypeScript 為基礎的跨平台桌面應用程式「MIA（Medical Imaging & Analytics Workstation）」，包含 electron-vite 開發/建置流程與 electron-builder 打包設定。
- 建立四區工作台版面：左側 `nav` 圖示列、`aside` 模組面板、`main` 主工作區，以及右側可收合的 `side pane`；支援寬度拖曳調整、收合狀態記憶與鍵盤操作。
- 在前端提供 Chrome inspect 功能：工具列按鈕、快速鍵、應用程式選單與右鍵內容選單的「Inspect Element」，可開啟/關閉 DevTools 並檢視指定元素。
- 支援本機 DICOM 檔案與資料夾匯入、解析中繼資料、依 Study/Series/Instance 分組，並在 `main` 以 canvas 渲染影像（窗寬窗位、多幀切換）。
- 支援 PACS 連線設定與查詢：DICOMweb（QIDO-RS/WADO-RS）與 DIMSE（C-ECHO/C-FIND/C-GET）伺服器設定檔、連線測試、查詢檢查/序列/影像並擷取檢視。
- 支援 EEG 檔案讀取與檢視：透過 Electron main 啟動的 Python MNE sidecar 讀取 EDF/BDF/BrainVision/EEGLAB/FIF 等格式，提供波形畫布、時間軸縮放/平移、振幅調整、通道顯示控制、事件標記、頻譜與中繼資料。
- 建立首頁工作台（匯入/連線捷徑、最近開啟項目、EEG 引擎狀態）與設定頁面（Python 解譯器路徑、資料目錄、版本資訊）。
- 建立型別安全的前置處理橋接（preload API）與安全基線（`contextIsolation`、停用 `nodeIntegration`、CSP、導航限制）。
- 加入單元測試、整合測試、端對端驗證與 README 使用說明。

## Capabilities

### New Capabilities

- `desktop-shell`: Electron 應用程式生命週期、跨平台視窗與選單、安全的前置處理橋接與最近開啟項目。
- `workbench-layout`: 四區工作台版面（nav、aside、main、可收合 side pane）的結構、尺寸調整、收合與狀態保存。
- `devtools-inspect`: 前端 Chrome DevTools 檢視與元素檢視（Inspect Element）功能。
- `dicom-viewer`: 本機 DICOM 檔案匯入、解析、分組、影像渲染與中繼資料檢視。
- `pacs-connectivity`: PACS 伺服器設定檔管理、DICOMweb 與 DIMSE 連線測試、查詢與影像擷取。
- `eeg-viewer`: Python/MNE sidecar 管理、EEG 檔案讀取、波形檢視、事件標記、頻譜與中繼資料。
- `app-settings`: 設定頁面、應用程式設定的持久化與版本資訊。

### Modified Capabilities

（無）

## Impact

- 全新程式碼：`src/main`、`src/preload`、`src/renderer`、`backend/eeg_service.py`、`tests/`、`scripts/`。
- 新依賴：`electron`、`electron-vite`、`vite`、`react`、`typescript`、`dicom-parser`、`dcmjs-imaging`、`dcmjs-dimse` 等（實際版本於 design 決定）。
- 既有環境：沿用專案根目錄 `.venv`（Python 3.12 + MNE 1.13.2）作為 EEG sidecar 執行環境，不修改其內容。
- 平台：Windows、macOS、Linux。完整 EEG 功能需要本機可用的 Python 環境；缺少時顯示明確錯誤與解法。
