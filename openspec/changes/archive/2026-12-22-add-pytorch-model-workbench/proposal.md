# Proposal

## Why

後端已具備多個 PyTorch 模型與訓練／評估紀錄（例如 `backend/training/eegnet.py` 與 `var/mia-data/models/` 的 lineage），但目前 App 只能在 EEG 模組執行遠端分析，缺乏一個讓後端開發者集中檢視「各模型製作記錄、模型原始碼與模型概要」的 PyTorch 模組。若沒有一致的模型目錄契約與可讀的程式碼檢視，後端新增或調整 PyTorch 模型時只能靠人工翻找檔案與 JSON，難以確認 App 會看到哪些記錄與摘要。

## What Changes

- **nav 新增 PyTorch 按鈕**：左側導覽列新增 `pytorch` 模組（顯示名稱「PyTorch」），沿用 `navOrder`／`lastModule` 設定與工具提示；既有導覽名稱與功能不變。
- **aside 顯示各模型製作記錄**：PyTorch 模組的 aside 列出模型目錄中的模型與其 `records.json` 製作記錄（狀態、版本、日期、摘要指標），可切換模型與記錄；提供重新整理與空狀態指引。
- **main 顯示模型原始碼與 VS Code 主題語法高亮**：main 顯示所選模型的 Python 原始碼與行號；支援內建 Dark+／Light+ 與匯入 VS Code 色彩主題 JSON（`.json`／`.jsonc`，支援 `include`、`colors`、`tokenColors`），依主題 scope 規則套用前景色與 fontStyle。
- **右側顯示模型概要**：side pane 顯示模型名稱、版本、任務、說明、入口類別、來源路徑、標籤、架構、輸入／輸出、摘要指標，以及所選製作記錄的資料集、seed、指標、環境與 artifacts。
- **後端模型開發契約**：新增專案根目錄 `models/<model-id>/`（`model.json`、`model.py`／manifest `source`、`records.json`）與 `backend/pytorch_models` registry／CLI（`scaffold`／`validate`／`list`／`source`），以及受 Bearer 驗證的 FastAPI `/api/v1/pytorch/models` 端點；預載 `EEGNet` 模型與兩筆真實訓練 lineage 摘要作為範例。
- **安全邊界**：主程序透過受限 IPC `pytorch:overview`、`pytorch:get-source`、`pytorch:import-theme` 讀取模型與主題；原始碼路徑不得為絕對路徑或 symlink 越界，來源檔案有大小上限；renderer 不直接接觸檔案系統或網路。
- **不在本 change 範圍**：不執行模型訓練或推論、不上傳／下載模型權重、不新增第三方 npm／pip 套件、不改動既有 EEG／DICOM／PACS 功能。

## Capabilities

### New Capabilities

- `pytorch-model-workbench`: 定義 PyTorch 導覽模組、模型目錄契約（manifest／原始碼／製作記錄）、aside 製作記錄、main 原始碼與 VS Code 主題語法高亮、右側模型概要、後端 CLI／API，以及檔案安全與錯誤處理。

### Modified Capabilities

- `workbench-layout`: 導覽列新增 PyTorch 模組按鈕與工具提示，並更新 aside／main／side pane 的內容對照。

## Impact

- Renderer：`src/shared/types.ts`、`src/shared/nav-order.ts`、`src/shared/validation.ts`、`src/renderer/src/components/NavRail.tsx`、`App.tsx`、`src/renderer/src/lib/global-search.ts`、新增 `src/shared/code-theme.ts`、`src/renderer/src/store/pytorch-store.ts`、`src/renderer/src/modules/PyTorchModule.tsx`、`PyTorchAside.tsx`、`PyTorchSidePane.tsx`、`src/renderer/src/lib/pytorch-format.ts` 與樣式。
- Main／preload：新增 `src/main/pytorch/service.ts`、IPC channels／handlers、`window.mia.pytorch` 橋接與 `src/main/index.ts` 組裝；`electron-builder.yml` 加入 `models`、`backend/training` 與 docs。
- Backend：新增 `backend/pytorch_models/`、`backend/server/pytorch_models.py`、`models/eegnet/`、`models/README.md`、`docs/pytorch-model-workbench.md`；FastAPI 掛載新 router；Dockerfile 複製模型目錄與 registry。
- 測試：新增 `tests/unit/code-theme.test.ts`、`tests/unit/pytorch-service.test.ts`、`tests/unit/pytorch-ipc.test.ts`、`tests/renderer/pytorch.test.tsx`、`backend/tests/test_pytorch_models.py`；更新 shell／settings／validation／mock 與 E2E 的模組清單。
- 相依性：不新增 npm／pip 套件；語法高亮與主題解析以共用 TypeScript 實作。
