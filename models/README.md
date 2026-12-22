# PyTorch 模型目錄

此目錄是 MIA PyTorch 模組的模型來源（App 預設讀取 `<workspace>/models/`，可用環境變數 `MIA_PYTORCH_MODELS_ROOT` 覆寫）。後端開發者在此新增模型後，App 的「PyTorch」模組會自動列出各模型的製作記錄、原始碼與概要。

## 目錄契約

```text
models/
  <model-id>/
    model.json      # 模型 manifest（必要）
    model.py        # PyTorch 原始碼（預設；或由 manifest 的 source 指向工作區內檔案）
    records.json    # 模型製作記錄（選用，預設會自動讀取）
```

`<model-id>` 僅允許 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`。`model.json` 的 `schemaVersion` 必須為 `1`，`framework` 為 `pytorch`。

### `model.json` 欄位

| 欄位 | 說明 |
| --- | --- |
| `schemaVersion` | `1` |
| `id` | 模型 id（需與目錄名稱一致） |
| `name`、`version` | 顯示名稱與版本 |
| `framework` | `pytorch` |
| `task`、`summary`、`description` | 右側「模型概要」顯示的任務與說明 |
| `entryClass` | 模型 `nn.Module` 類別名稱 |
| `source` | 原始碼路徑；可為模型目錄相對路徑（預設 `model.py`）或工作區相對路徑（如 `backend/training/eegnet.py`） |
| `language` | `python`（預設依副檔名推斷） |
| `tags` | 標籤字串陣列 |
| `parameterCount` | 選用參數數量 |
| `inputs`／`outputs` | `{ name, shape, dtype?, description? }` 陣列；`shape` 可為字串或陣列 |
| `architecture` | 架構參數鍵值物件 |
| `metrics` | 模型層級摘要指標（選用） |
| `records`／`recordsFile` | 內嵌記錄陣列或記錄檔（預設 `records.json`） |

### `records.json` 欄位

```json
{
  "schemaVersion": 1,
  "records": [
    {
      "id": "baseline-v1",
      "title": "baseline v1",
      "version": "0.1.0",
      "status": "completed",
      "createdAt": "2026-12-20T00:00:00Z",
      "startedAt": "2026-12-20T00:00:00Z",
      "finishedAt": "2026-12-20T00:05:00Z",
      "dataset": "eegmmidb@1.0.0",
      "seed": 42,
      "notes": "訓練設定與備註",
      "tags": ["baseline"],
      "metrics": [
        { "name": "mean_validation_accuracy", "label": "平均驗證準確率", "value": 0.53, "split": "validation" }
      ],
      "environment": { "torch": "2.16.0", "device": "cpu" },
      "artifacts": [{ "name": "fold-0.pt", "sha256": "…" }]
    }
  ]
}
```

`status` 允許 `draft`、`training`、`completed`、`evaluated`、`failed`。記錄依 `createdAt` 由新到舊排列。

## 新增模型（後端開發流程）

```bash
# 1. 產生模型骨架（model.py／model.json／records.json）
.venv/bin/python -m backend.pytorch_models scaffold my_model \
  --name "My Model" --version 0.1.0 --task "EEG classification"

# 2. 在 models/my_model/model.py 實作 PyTorch nn.Module 與 forward()

# 3. 驗證全部模型 manifest、原始碼路徑與記錄
.venv/bin/python -m backend.pytorch_models validate

# 4. 列出 App 將看到的模型與記錄
.venv/bin/python -m backend.pytorch_models list
```

完成訓練或評估後，將該次製作記錄（資料集版本、seed、metrics、環境版本、checkpoint 或 lineage）加入 `records.json`；App 的 aside 會依模型列出記錄，main 顯示對應原始碼，右側顯示概要與記錄詳情。

## 遠端後端 API

FastAPI 後端提供同一份目錄的唯讀 API（沿用 `MIA_BACKEND_API_TOKEN` Bearer 驗證）：

- `GET /api/v1/pytorch/models`
- `GET /api/v1/pytorch/models/{model_id}`
- `GET /api/v1/pytorch/models/{model_id}/source`

工作台 runtime 端點（訓練、實際 EEG 驗收與比較）位於 `/api/v1/pytorch/workbench/*`：
`context`、`training-jobs`、`evaluations`、`comparison`；完整契約與安全限制見 [`docs/pytorch-workbench-runtime.md`](../docs/pytorch-workbench-runtime.md)。模型來源可在 App 內雙擊程式碼區塊進入編輯（悲觀鎖保護、儲存後重新分析 tooltip），再交付後端訓練與驗收；目前不自動改寫 `records.json`。
