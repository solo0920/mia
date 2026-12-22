# PyTorch 模型製作工作台

MIA 的「PyTorch」模組提供後端開發 PyTorch 模型時的檢視與紀錄介面：

- **nav**：左側新增「PyTorch」按鈕。
- **aside（模型製作記錄）**：列出 `models/` 下各模型及其製作記錄，可切換模型與記錄；顯示記錄狀態、版本、日期與摘要指標。
- **main（模型原始碼與工作模式）**：顯示所選模型的原始碼，含行號與語法高亮；自動分析整份檔案並在滑鼠移入程式碼區塊時於游標右方顯示設計意義／用途 tooltip（垂直避開被 hover 的行），tooltip 依原始碼 SHA-256 快取在 `<userData>/pytorch-analysis-cache/`；雙擊程式碼區塊進入編輯模式，編輯器以語法高亮疊層即時著色、提供 PyTorch Snippets 搜尋插入，並把即時程式碼解析顯示在右側 side pane；另提供後端訓練與模型驗收模式（詳見 [`pytorch-workbench-runtime.md`](pytorch-workbench-runtime.md)）。
- **右側（模型概要）**：顯示模型名稱、版本、任務、說明、入口類別、輸入／輸出、架構參數、標籤、來源路徑與所選製作記錄的資料集、seed、指標、環境、artifact 等資訊。
- **語法主題設定**：語法高亮主題選擇與 VS Code 主題匯入（`.json`／`.jsonc`，支援 `include`、`colors`、`tokenColors`）已移至「設定 → PyTorch 主題」，支援內建 Dark+／Light+；PyTorch main 不再重複顯示主題控制。

## 模型目錄契約

模型來源位於專案根目錄 `models/`（或環境變數 `MIA_PYTORCH_MODELS_ROOT` 指定的目錄）。每個模型一個資料夾：

```text
models/<model-id>/
  model.json      # manifest：名稱、版本、task、summary、source、entryClass、inputs/outputs...
  model.py        # 原始碼（預設）；manifest 的 source 也可指向工作區相對路徑
  records.json    # 製作記錄（draft/training/completed/evaluated/failed）
```

完整欄位與範例見 [`models/README.md`](../models/README.md)。既有 `EEGNet` 設定於 `models/eegnet/`，原始碼指向 `backend/training/eegnet.py`，並收錄 `baseline-v1` 與 `smoke-real` 兩筆實際訓練 lineage 摘要。

### 後端 CLI

```bash
# 新增模型骨架
.venv/bin/python -m backend.pytorch_models scaffold <model-id> --name "Model Name"

# 驗證 manifest、來源路徑與記錄（有警告或無模型時非 0）
.venv/bin/python -m backend.pytorch_models validate

# 列出 App 會載入的模型與記錄
.venv/bin/python -m backend.pytorch_models list

# 輸出模型原始碼
.venv/bin/python -m backend.pytorch_models source eegnet
```

### 遠端 FastAPI 端點

- `GET /api/v1/pytorch/models`
- `GET /api/v1/pytorch/models/{model_id}`
- `GET /api/v1/pytorch/models/{model_id}/source`

皆需 `Authorization: Bearer <MIA_BACKEND_API_TOKEN>`（未設定 token 時為開發模式）。

## App 內實作

- 主程序 `src/main/pytorch/service.ts` 掃描模型目錄、驗證 manifest、安全解析工作區內原始碼（拒絕絕對路徑、symlink 越界與過大檔案），並透過受限 IPC 提供原始碼、分析快取、編輯儲存與後端工作台代理（`pytorch:overview`、`pytorch:get-source`、`pytorch:import-theme`、`pytorch:analyze-source`、`pytorch:save-source`、`pytorch:submit-training` 等）；renderer 不直接接觸檔案系統或網路。
- 語法高亮為無第三方相依的 `src/shared/code-theme.ts`：解析 VS Code 主題 JSON 的 `colors`／`tokenColors`（支援 `scope` 陣列、逗號分隔與 `settings` 物件），並以 Python tokenizer 產生 token；未指定或無匹配 scope 的 token 會退回所選主題的基礎色盤。原始碼結構解析與 tooltip 文案由 `src/shared/pytorch-analysis.ts` 產生，依 SHA-256 快取。
- 主題匯入由主程序原生檔案對話框讀取 `.json`／`.jsonc`（支援相對 `include` 合併），回傳解析後的原始主題物件給 renderer 套用；不執行任何主題或模型程式碼。主題控制位於「設定 → PyTorch 主題」，與 PyTorch 模組共用同一個 zustand store。
- 模組狀態（目前模型、目前記錄、主題、模式、分析快取結果、後端工作台歷史）保留在 renderer 的 zustand store；重新整理按鈕會重新掃描模型目錄。後端訓練與驗收狀態持久化於遠端後端。

### 已知限制

- 本機 `models/` 目錄的型錄讀取仍只讀；後端訓練、實際 EEG 驗收與跨模型比較報表由遠端 FastAPI 後端執行（`/api/v1/pytorch/workbench/*`，見 [`pytorch-workbench-runtime.md`](pytorch-workbench-runtime.md)）。App 不在 renderer 內執行 PyTorch 訓練或推論。
- 原始碼高亮以 Python tokenizer 為主，非 Python 檔案以純文字顯示；VS Code 主題僅解析 `colors` 與 `tokenColors`（不支援 semantic token 規則或 `.vsix` 套件）。
- 模型記錄 `records.json` 仍為手動維護；後端工作台歷史存於 `pytorch-workbench/state.json`，目前不會自動回寫 `records.json`。
- 編輯模式以 UTF-8、2 MiB 上限與悲觀鎖（expected SHA-256）保護；後端交付訓練前會再以 AST 白名單與子程序逾時檢查，完整限制與後續容器化建議見 runtime 文件。
