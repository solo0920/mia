# Design

## Context

既有 PyTorch 工作台已能讀取 `models/` 目錄、顯示原始碼（含 VS Code 主題語法高亮）與右側概要。本次延伸同一模組，不新增第三方套件；App 維持 renderer 無檔案系統／網路權限，所有工作經主程序與後端 API。

## Goals / Non-Goals

**Goals**

- 開啟原始碼即完成整檔解析；tooltip 依 SHA-256 快取並可跨服務重啟重用。
- 雙擊進入編輯、悲觀鎖儲存、即時解析提醒。
- 主題控制集中到設定，PyTorch main 不再持有主題 UI。
- 後端以真實 EEG 資料訓練自訂 PyTorch 原始碼，完成模型以保留 test 受試者驗收，保存歷史並產生可解釋比較報表。
- 維持舊目錄契約、設定、EEG／DICOM／PACS／OpenSpec 測試與安全邊界。

**Non-Goals**

- 本版不把 worker 放進 Docker 容器、不執行多 seed／k-fold 統計顯著性檢定、不自動回寫 `records.json`、不提供模型權重下載或臨床診斷宣稱。
- 解析器不追求完整 Python grammar 或執行期 shape inference，只提供可讀且可重現的結構與設計說明。

## Decisions

### 1. 解析器（`src/shared/pytorch-analysis.ts`）

- 以縮排與括號／三引號掃描為基礎，先建立 class／def／control 容器與 statement／import 葉節點，待區塊範圍收斂後再以完整區塊程式碼產生說明（__init__、forward 與 Sequential 區塊都需要完整 body）。
- API 知識表驅動 `apis`／`apiUsage`；EEGNet 專屬語意（時間卷積、depthwise groups=F1、separable block、pool 倍率、pooled_samples、classifier logits）以模板產生。
- `lineToBlockId` 取涵蓋該行且 span 最小的區塊；root module 區塊涵蓋全檔，確保任一行都有 tooltip。
- 分析器為純函式，結果可序列化，除 `generatedAt` 外不含不確定欄位。

### 2. 快取與主程序流程（`PyTorchService`）

- `analyzeSource(modelId, sourceSha256?)` 先驗來源安全，再以 SHA-256 讀 `<cacheDir>/<sha>.json`；版本、schema、hash 任一不符即重算。快取寫入使用暫存檔＋rename，保留 64 筆。
- `saveSource` 以 `expectedSha256` 悲觀鎖避免覆蓋其他程序修改；拒絕絕對路徑、symlink、越界、大檔與空內容；同目錄原子替換。
- 後端呼叫由 `PyTorchBackendTransport` 抽象；正式組裝使用 `BackendService.requestJson`（Bearer Token 只留主程序），service 測試注入 fake transport。`getWorkbenchContext` 在未設定或網路失敗時回傳可顯示狀態，不使工作台崩潰。

### 3. IPC 與 preload

- 新增 allowlist channels 並同步 `INVOKE_CHANNELS`／`window.mia.pytorch`；handler 先驗 modelId、SHA 格式、物件參數；PyTorchService 再做領域驗證（config 範圍、jobId 格式等）。
- 不在 renderer 暴露通用 invoke、URL、Token 或檔案路徑。

### 4. 後端 runtime（`backend/pytorch_workbench/`）

- **狀態**：`WorkbenchManager` 以 `RwLock→RLock` + atomic JSON 將 jobs／evaluations 保存於 `<data_root>/pytorch-workbench/state.json`；每 job 一個資料夾保存 source／spec／result／model.py／checkpoint／meta。
- **安全**：`validation.py` 以 AST 白名單拒絕系統、檔案、網路、動態執行、反射、`while`、私有屬性；worker 在另一個 `python -m` 子程序內重新驗證後才 import 提交的 nn.Module；最小環境不繼承 API Token；逾時終止。這不是核心級沙箱，文件明列限制。
- **資料**：`datasets.py` 只掃資料根目錄 `raw/<dataset>/<version>` 的 EDF/FIF/BDF，依受試者排序切出 train／validation／test（最後 20% 至少 1 位為 test，test 前一位為 validation）；訓練 worker 只收到 train／validation 受試者，驗收才收到 test。MNE bandpass 1–40 Hz、resample 128 Hz、0.5–3.5 s epochs、T1/T2 兩類；z-score 只在 train fit 並凍結。
- **模型建構**：worker 由原始碼找入口 nn.Module，依 `__init__` 參數名稱對應 n_classes/channels/samples/F1/D/F2/kernel_length/dropout，以 `[1,1,C,T]` 探測輸出為 `[1,n_classes]`。
- **訓練**：Adam + CrossEntropyLoss，依 validation balanced accuracy 選 best state_dict，保存 checkpoint／model.py 快照／model_meta／history；metrics 不含 test 資料。
- **驗收**：載入 job 快照、以 `weights_only=True` 載入 state_dict、strict load、驗證 hash、前處理沿用 train-only 統計；送進 `compute_classification_metrics` 產生 accuracy、balanced accuracy、macro F1、Cohen's κ、混淆矩陣與 per-class。
- **比較**：`compare_evaluations` 以 balanced accuracy 排名，產生相鄰差異、設定 diff、超參數分組平均與建議；`evaluation_insights` 計算與前次最佳差異。均為規則式可解釋文字，不宣稱因果。
- **錯誤**：`WorkbenchError` 對應 HTTP 400／404／409／413／422，回應 `{ok:false, code, message}`；沿用 Bearer 驗證。

### 5. Renderer 狀態與 UI

- `pytorch-store` 增加 mode、analysis 快取狀態、draft／saving／saveError、workbench context、submitting／evaluating 等狀態；沿用 App `<section hidden>` 保活。
- `PyTorchModule` 提供四個 role=tab 模式；`PyTorchCodeViewer` 以入口/行元素顯示 tooltip portal，`aria-describedby`、Escape／scroll／resize 關閉。
- 編輯頁左右分割：textarea + 行號 + 即時 `analyzePyTorchSource(draft)` 區塊清單；儲存成功後重載並重新分析。
- 訓練／驗收頁在後端未設定時提供設定引導；有 active jobs 時輪詢 context；訓練完成可切換驗收；驗收完成後更新報告與排名。
- 主題控制搬到 `PyTorchThemeSettings`（Settings 分類 `pytorchTheme`），共用同一 store 與 active theme；設定側欄顯示目前主題。

## Risks / Trade-offs

- **[自製解析器非完整 AST]** → 以縮排與括號掃描處理 EEGNet 與一般 PyTorch 風格；解析警告會顯示但不阻止編輯，後端交付訓練改用 Python AST 嚴格檢查。
- **[後端提交程式碼執行風險]** → AST 白名單＋快照＋獨立子程序＋逾時＋不傳 Token；文件明列非核心沙箱，建議後續接上固定 digest 容器。
- **[真實 EEG 訓練耗時]** → 預設僅 train/validation 受試者、限制每檔 epochs、背景執行與狀態輪詢；測試以同步模式與小型真實格式 EDF fixture 驗證完整流程。
- **[小樣本研判可能過度解讀]** → 報表明示規則式相關性、樣本數提醒與非臨床用途；不宣稱因果或臨床效能。
- **[設定分類數變動]** → 更新既有 setting 測試與 global search；保留既有分類相對順序並插入 PyTorch 主題於遠端後端之後。
