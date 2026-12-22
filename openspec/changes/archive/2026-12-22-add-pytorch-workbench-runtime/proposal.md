# Proposal

## Why

既有 PyTorch 工作台只能唯讀顯示原始碼與製作記錄：開發者無法在原始碼區塊取得設計意義與 PyTorch 用途說明，看到問題也不能直接編輯；模型寫好後必須另開終端機交付訓練，訓練完成後又缺乏以實際 EEG 資料驗收、跨版本比較與研判設計改善的閉環。此外語法主題控制散落在 PyTorch main，與其他偏好設定不一致。

## What Changes

- **整檔原始碼解析與 tooltip 快取**：新增無第三方相依的 Python／PyTorch 結構分析器，開啟模型即分析全檔區塊（module／import／class／method／function／control／statement），為每行對應最具體區塊，滑鼠移入或鍵盤聚焦時顯示設計意義、用途、PyTorch 解析、API 與留意事項；tooltip 分析結果依原始碼 SHA-256 持久化於主程序快取，下次命中直接沿用並顯示快取狀態。
- **雙擊編輯模式**：雙擊程式碼區塊或按「編輯原始碼」進入編輯頁，提供行號、即時解析清單與警告、Ctrl/Cmd+S、悲觀鎖（expected SHA-256）原子儲存、衝突與錯誤提示，儲存後重新載入並重新分析。
- **主題控制搬至設定**：新增「設定 → PyTorch 主題」分類，集中管理 Dark+／Light+、VS Code 主題 JSON／JSONC 匯入、錯誤訊息與主題預覽；PyTorch main 移除主題下拉與匯入按鈕，只保留原始碼與分析功能。
- **交付後端訓練模式**：新增後端 `backend.pytorch_workbench` 與 `/api/v1/pytorch/workbench/*` 端點；App 可設定 train／validation／reserved test 受試者切分、epochs、batch、learning rate、seed、F1／D／F2／kernel／dropout 等超參數，將已儲存原始碼交付後端；後端先做 AST 白名單與 nn.Module 結構檢查，再於帶逾時、最小環境的獨立 worker 子程序訓練，保存原始碼快照、凍結 train-only 前處理、checkpoint 與指標，工作歷史永久保存。
- **模型驗收模式與比較報表**：已完成訓練工作可以實際 EEG test 受試者驗收；worker 驗證 checkpoint／原始碼 hash、載入 `weights_only=True` state_dict、沿用凍結前處理、重算 accuracy／balanced accuracy／macro F1／Cohen's κ／混淆矩陣／per-class 指標。每次驗收永久保存，提供排名、最佳模型、相鄰驗收差異、設定分組平均與可解釋的設計建議；UI 顯示歷史比較表、目前報告、研判、建議與非臨床用途提醒。
- **補充機制**：未設定後端時的設定引導、訓練失敗可讀錯誤、非法設定／資料集／未完成工作拒絕、資料集只從後端資料根目錄掃描、舊設定與既有 EEGNet 目錄契約相容。

## Capabilities

### New Capabilities

- 無新增獨立 capability；延伸既有 `pytorch-model-workbench`。

### Modified Capabilities

- `pytorch-model-workbench`：新增原始碼解析快取、編輯、後端訓練、實際 EEG 驗收、歷史比較與安全限制。
- `app-settings`：設定分類新增「PyTorch 主題」與其主題控制／預覽。

## Impact

- Shared／main／preload：`src/shared/types.ts`、`channels.ts`、新增 `pytorch-analysis.ts`、`src/main/pytorch/service.ts`、`backend/service.ts`、`ipc-handlers.ts`、`index.ts`、`preload/bridge.ts`。
- Renderer：`pytorch-store.ts`、`PyTorchModule.tsx`、新增 `PyTorchCodeViewer.tsx`／`PyTorchEditView.tsx`／`PyTorchTrainingView.tsx`／`PyTorchAcceptanceView.tsx`、`pytorch-workbench.ts`、`SettingsModule.tsx`、`SettingsAside.tsx`、`SettingsSidePane.tsx`、`app-store.ts`、`global-search.ts`、`styles.css`。
- Backend：新增 `backend/pytorch_workbench/`（errors、validation、datasets、metrics、worker、manager）與 `backend/server/pytorch_models.py` 端點，`Dockerfile` 複製模組。
- 測試與文件：新增 `tests/unit/pytorch-analysis.test.ts`、`backend/tests/test_pytorch_workbench.py`，擴充既有 PyTorch IPC／service／renderer／settings 測試；新增 `docs/pytorch-workbench-runtime.md`，更新 README、models/README、docs/pytorch-model-workbench.md 與 OpenSpec specs。
- 不新增 npm／pip 套件；本版後端 worker 為 AST 白名單＋逾時子程序，容器化列為已提案後續強化，不宣稱為核心級沙箱。
