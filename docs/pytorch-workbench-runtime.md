# PyTorch 工作台：原始碼解析、編輯、後端訓練與模型驗收

本文說明 `add-pytorch-workbench-runtime` 新增的完整流程。既有模型目錄契約、VS Code 主題與右側概要見 [`pytorch-model-workbench.md`](pytorch-model-workbench.md)。

## 1. 工作模式總覽

PyTorch 模組 main 提供四個模式頁籤（`role="tab"`）：

| 模式 | 用途 |
| --- | --- |
| 模型原始碼 | 唯讀檢視、行號、語法主題、滑鼠移入程式碼區塊顯示 tooltip、雙擊進入編輯 |
| 編輯原始碼 | 直接編輯模型原始碼；編輯器在透明 textarea 下方同步顯示語法高亮疊層與行號，提供 PyTorch Snippets 搜尋／插入、儲存前檢查提示、悲觀鎖避免覆蓋他人修改；右側 side pane 顯示即時程式碼解析 |
| 後端訓練 | 將已儲存原始碼交付遠端 FastAPI 後端訓練，設定資料集／超參數並查看資料集 train／validation／保留 test 切分卡片；訓練歷史顯示在右側 side pane（排隊、執行、完成、失敗、指標與前往驗收） |
| 模型驗收 | 以實際 EEG test 受試者驗收訓練完成模型，顯示混淆矩陣、指標、歷史排名、跨模型研判與建議 |

PyTorch 模組 main 不顯示 `.pytorch-context-strip`（「目前工作台狀態」已移除）；模型名稱、版本、原始碼路徑與所選記錄（含日期）改為 hover／focus 標題 `<h2>PyTorch 模型工作台</h2>` 時的 tooltip（`aria-describedby` 關聯，支援 Escape／離出關閉），不再以可見 `.pytorch-header-meta` 段落佔用版面。

語法主題控制（含 VS Code 主題匯入）已從 PyTorch main 移到「設定 → PyTorch 主題」；切換後回到 PyTorch 模組即套用，PyTorch 模組不再有主題下拉選單或匯入按鈕。

## 2. 原始碼解析器與 tooltip 快取

### 2.1 解析器（`src/shared/pytorch-analysis.ts`）

無第三方相依的 Python 結構掃描器，開啟模型原始碼時在 main 程序分析整個檔案：

- 以縮排、括號深度、三引號字串與邏輯敘述邊界辨識 `module`／`import`／`class`／`method`／`function`／`control`／`statement`／`expression` 區塊，支援多行簽名、decorator 與巢狀區塊。
- 對每個區塊產生 `title`、`summary`（設計意義）、`purpose`（用途）、`design`（PyTorch 解析）、`apis`、`watches`、`lineStart`／`lineEnd`、`parentId`、`snippet`。
- 內建 PyTorch API 知識：`nn.Conv2d`（時間卷積／depthwise／separable）、`BatchNorm2d`、`ELU`、`AvgPool2d`、`Dropout`、`nn.Linear`、`Sequential`、`flatten`、`CrossEntropyLoss`、優化器、`torch.no_grad` 等；對 EEGNet 會組出卷積鏈、`groups=F1`／`groups=F1 * D` 意義、池化倍率、`pooled_samples` 公式與分類頭輸入維度提醒。
- 產生 `lineToBlockId[1..lineCount]`：每行對應到涵蓋它且範圍最具體的區塊（敘述優先於方法、方法優先於類別、最後為模組總覽），滑鼠移入任一行即可取得正確 tooltip。
- 產生 `apiUsage` 統計與 `warnings`（缺少 `nn.Module`、缺少 `forward()`、括號／三引號未閉合、找不到 `pooled_samples` 定義、Tab 縮排、動態執行樣式）。
- 分析結果不含時間戳以外的不確定內容；同一份原始碼可重現相同區塊，作為 SHA-256 快取鍵。

### 2.2 快取與 IPC

- 主程序新增受限 IPC：`pytorch:analyze-source(modelId, sourceSha256?)`、`pytorch:save-source(input)`、`pytorch:workbench-context`、`pytorch:submit-training`、`pytorch:list-training-jobs`、`pytorch:evaluate-model`、`pytorch:list-evaluations`、`pytorch:comparison-report`；preload 只暴露凍結的 `window.mia.pytorch` 方法。
- 快取目錄：`MIA_PYTORCH_CACHE_DIR` 優先，否則 `<userData>/pytorch-analysis-cache/`（開發 fallback 為 `<workspace>/var/mia-cache/pytorch-analysis/`）。檔名 `<sourceSha256>.json`，內含 schemaVersion、analyzerVersion、sourceSha256、blocks、lineToBlockId、apiUsage、warnings、generatedAt。
- 快取命中條件：schemaVersion、analyzerVersion、sourceSha256 均相符；命中時回傳 `cacheHit: true` 並沿用原 tooltip，不重新解析；未命中則分析、原子寫入（暫存檔＋rename）並保留最新 64 筆。
- 呼叫端可傳入目前原始碼 SHA-256；若檔案已變更回 `SOURCE_CHANGED`，避免套用過期 tooltip。
- renderer 在 `pytorch:get-source` 成功後自動呼叫分析；UI 顯示「已分析並儲存 tooltip 快取」或「分析快取命中（沿用已儲存 tooltip）」，並提供「重新分析」。

### 2.3 tooltip 互動與定位

- 程式碼行具 `tabIndex=0`、`data-block-id` 與 `aria-describedby`；滑鼠移入或鍵盤聚焦時以 portal 顯示 `role="tooltip"`，含區塊類型／標題／行號範圍、設計意義、用途、PyTorch 解析、API 標籤、留意事項與「雙擊此區塊可進入編輯模式」。
- tooltip 定位（`src/renderer/src/lib/pytorch-tooltip-position.ts`）：
  - 水平方向以滑鼠游標為基準，出現在游標右方（`left = clientX + 14px`），滑鼠在同一行移動時跟著游標水平移動；若右側空間不足則改放游標左方，仍不足時夾在視窗邊界內。
  - 垂直方向一定落在目前 hover 行的範圍之外：優先放在該行下方（`top = 行底部 + 14px`）；若下方空間不足（例如行靠近視窗底部）則改放在該行上方，並以 `bottom` 對齊、限制最大高度。無論放置在上方或下方，tooltip 的垂直範圍都不會與被 hover 的那一行重疊，也不遮擋該行的點擊或雙擊。
  - 鍵盤聚焦時以該行右緣作為水平基準，垂直方向同樣避開該行。
- 程式碼區不再使用原生 `title` 屬性，避免瀏覽器另外彈出一個靠近游標、遮住其他行的原生 tooltip。
- 離開、失焦、按 `Escape`、捲動或視窗大小變更立即關閉；tooltip `pointer-events: none` 不攔截操作。
- 雙擊程式碼區塊（或按「編輯原始碼」頁籤）進入編輯模式。
- 測試：`tests/unit/pytorch-tooltip-position.test.ts` 驗證右方定位、靠近底部翻轉到上方、右側空間不足改放左方、窄視窗夾邊與「tooltip 垂直範圍不與 hover 行重疊」；`tests/renderer/pytorch.test.tsx` 以實際 DOM 事件驗證游標右方、沿行移動、上下翻轉、無重疊與無原生 `title` tooltip。

## 3. 編輯模式

- 在「模型原始碼」畫面雙擊任一程式碼區塊（或按「編輯原始碼」頁籤）即可進入編輯模式。
- `PyTorchEditView` 提供 `<textarea aria-label="編輯模型原始碼內容">`、行號、Tab 插入四空格、Ctrl/Cmd+S 儲存；未儲存時顯示「未儲存變更」及頁籤提示點；「取消編輯」還原為已儲存內容。
- **編輯器語法高亮**：
  - 透明文字的 textarea 疊在語法高亮 `<pre class="pytorch-editor-highlight" aria-hidden="true">` 之上，底層以 `highlightSource(draft, 'python')` 與目前 PyTorch 主題（設定 → PyTorch 主題）逐 token 著色；DOM 仍保留 `data-token-type` 供測試與無障礙檢查。
  - textarea 與高亮層使用相同字型、字級、行高（20px）、padding、tab-size 與 white-space: pre；行號 gutter、高亮層與 textarea 的垂直／水平捲動即時同步。輸入、刪除、Tab 或插入 snippet 後，高亮層立即更新。
  - textarea 使用透明文字與主題前景 caret，選取文字仍可正常複製／貼上／復原。
- **PyTorch Snippets**：
  - 編輯器工具列提供「PyTorch Snippets」按鈕（`aria-expanded`／`aria-controls`），展開可搜尋的片段面板；內建 14 個片段，分為「卷積與特徵層」、「模型結構」、「訓練與優化」、「推論與儲存」：`nn.Conv2d` 時間卷積／depthwise、`BatchNorm2d`、`ELU`、`AvgPool2d`、`Dropout`、`Sequential` 特徵區塊、`Linear` 分類頭、`forward` 方法、Kaiming 初始化、訓練步驟、`torch.no_grad` 推論、checkpoint 儲存與 `weights_only=True` 安全載入。
  - 使用者可依標題、說明、分類、關鍵字或程式碼內容搜尋（多關鍵字需全部符合）；點選片段後插入目前游標位置或取代選取文字，多行片段會沿用目前行的縮排，游標停在插入內容之後並自動關閉面板。無結果時顯示空狀態，`Escape` 可關閉面板。
  - 純函式 `insertPyTorchSnippet` 與片段目錄位於 `src/renderer/src/lib/pytorch-snippets.ts`。
- **右側即時程式碼解析**：原本在編輯頁內的 `<aside class="pytorch-inline-analysis">` 已移除，內容改在右側資訊面板（`#side-pane`）的 `PyTorchEditAnalysisPane` 顯示（`aria-label="即時程式碼解析"`）：
  - 顯示目前草稿的即時分析區塊數／API 種類數、解析警告、可點選的區塊清單與所選區塊說明。
  - 點選區塊會設定 store 的 `editSelectedBlockId` 與 `editJumpLine`，編輯器接收後把游標與捲動位置移到對應行（並同步高亮疊層）。
  - 離開編輯模式後，右側面板恢復顯示模型概要與製作記錄摘要。
- `pytorch:save-source` 由主程序 `PyTorchService.saveSource` 處理：
  1. 驗證 `modelId`、非空 UTF-8、大小上限 2 MiB、`expectedSha256` 格式。
  2. 重新解析模型 manifest 與安全來源路徑（拒絕絕對路徑、symlink 與越界）。
  3. 比對目前檔案 SHA-256 與 `expectedSha256`；不符回 `SOURCE_CONFLICT`。
  4. 寫入同目錄暫存檔後 atomic rename，保留原檔案權限模式，重新計算 SHA-256 並回傳新 `PyTorchModelSource`。
- 儲存後 renderer 重新載入原始碼、重新分析（新 SHA-256 自然產生新快取）；舊快取保留供復原版本快速命中。

## 4. 交付後端訓練

### 4.1 主程序與後端呼叫

- 主程序透過 `BackendService.requestJson` 以設定的 Backend URL／Bearer Token 呼叫後端；Token 只存在主程序，renderer 不直接連網且 CSP 維持 `connect-src 'self'`。
- 未設定後端時，`workbenchContext` 回傳 `backendConfigured:false` 與指引，訓練／驗收模式顯示「前往遠端後端設定」按鈕。
- 訓練模式版面：main 顯示模型原始碼摘要、訓練資料集與超參數表單；訓練資料集標題 `訓練資料集（實際 EEG）` hover／focus 時以 tooltip 顯示切分說明（不再顯示固定說明段落），可見的「資料集」文字標籤已移除、改為 hover／focus `<select aria-label="訓練資料集">` 時的 tooltip；資料集以三張卡片呈現 `train`、`validation`、`保留 test（驗收）` 的受試者晶片、人數與「訓練 worker 不會讀取」提示，下方顯示格式、檔案總數與備註。後端訓練歷史（`aria-label="後端訓練歷史"`）已從 main 移至右側 side pane，顯示工作數／完成數、重新整理、空狀態或工作卡片（狀態、模型版本、時間、資料集、超參數、原始碼與 checkpoint hash、錯誤訊息、訓練指標、完成工作的「前往模型驗收」按鈕）；切到驗收模式後 side pane 恢復模型概要。

### 4.2 後端 API

所有端點沿用 `Authorization: Bearer <MIA_BACKEND_API_TOKEN>`（未設定時開發模式開放），錯誤為 `{ ok:false, code, message }`：

| Method | Path | 用途 |
| --- | --- | --- |
| GET | `/api/v1/pytorch/workbench/context` | 一次取得實際 EEG 資料集、訓練工作、驗收歷史與比較報表 |
| GET | `/api/v1/pytorch/workbench/datasets` | 列出後端資料根目錄可用的 EEG 資料集與保留 test 受試者 |
| POST | `/api/v1/pytorch/workbench/training-jobs` | 交付訓練：`modelId`、`version`、`source`、可選 `entryClass`／`notes`、`config` |
| GET | `/api/v1/pytorch/workbench/training-jobs`、`/{job_id}` | 查詢訓練工作狀態與指標 |
| POST | `/api/v1/pytorch/workbench/evaluations` | 以實際 EEG test 受試者驗收：`jobId`、`datasetId`、`version`、可選 `maxEpochsPerRecording`／`notes` |
| GET | `/api/v1/pytorch/workbench/evaluations` | 驗收歷史 |
| GET | `/api/v1/pytorch/workbench/comparison` | 跨模型比較報表、排名、研判與建議 |

後端狀態儲存在 `<MIA_AI_PLATFORM_DATA_ROOT 或 MIA_DATA_ROOT 或 workspace/var/mia-data>/pytorch-workbench/state.json`，以鎖＋原子寫入保存；每個訓練工作有 `jobs/<id>/source.py`、`spec.json`、`model.py`、`checkpoint.pt`、`model_meta.json`、`result.json`。驗收報告永久保存在 `state.json` 的 `evaluations`。

### 4.3 靜態安全檢查與隔離 worker

- API server **不 import 使用者提交的程式碼**。`backend/pytorch_workbench/validation.py` 先以 Python AST 白名單驗證：只允許 `torch`／`math`／`typing`／`dataclasses` 等安全模組；拒絕檔案、系統、網路、動態 import／執行／反射 API、`while` 迴圈、私有雙底線屬性存取與 AST 過大；要求至少一個含 `forward()` 的 `torch.nn.Module` 類別。
- 通過後才寫入 job source 快照；訓練／驗收各以 `python -m backend.pytorch_workbench.worker --spec ...` 啟動新子程序，帶逾時（預設 300 秒訓練／180 秒驗收可調整）與最小環境變數（刻意不傳 API Token）；失敗寫入結構化錯誤，不使 API server 崩潰。
- **限制**：此版 worker 為同一主機／容器的受限子程序，不是核心級沙箱。高資安場域應再把 worker 放進 `--network none`、唯讀 rootfs、非 root、resource limit 的容器（沿用 `backend/ai_platform/container.py` 原則）；文件不宣稱目前子程序等於容器隔離。

### 4.4 真實 EEG 資料集與切分

- 資料集只從資料根目錄下的 `raw/<dataset-id>/<version>/` 掃描 `.edf`、`.fif`、`.bdf`（不允許 symlink 越界，不由 client 指定路徑）。`eegmmidb@1.0.0` 的 60 個 EDF（S001–S010）會被辨識為 10 位受試者。
- 切分依排序後受試者：最後 20%（至少 1 位）為保留 `test`（EEGMMIDB 為 S009、S010），其餘最後 1 位為 validation（S008），其他為 train（S001–S007）；至少需 3 位受試者才能訓練，且 train／validation 不可重疊。
- 訓練 worker 只接收 train／validation 受試者清單，只讀取這些受試者的檔案；`test` 受試者不進訓練目錄，訓練指標僅為 validation。驗收才使用 test 受試者。
- 前處理：移除 EOG／STI 通道、取 EEG 通道最多 64、1–40 Hz bandpass、128 Hz resample、0.5–3.5 秒 epochs（385 samples）、T1/T2 映射為 0/1 兩類；z-score 統計（per-channel mean/std）只在 train epochs 上 fit，凍結存入 `model_meta.json`；驗收沿用同一凍結統計，不重新 fit。
- 模型建構：worker 以 `entryClass` 載入 `nn.Module`，依 `__init__` 簽名對應 `n_classes`、`channels`、`samples`、`F1`、`D`、`F2`、`kernel_length`、`dropout` 等參數（支援常見別名）；以 `[1, 1, channels, samples]` 探測輸出必須為 `[batch, n_classes]`。EEGNet 可直接使用，編輯後的原始碼與 checkpoint 一併快照保存，驗收重建時再次驗證原始碼 SHA-256 與 checkpoint hash。
- 訓練產出：validation balanced accuracy／accuracy／macro F1、train loss、epochs、樣本數、耗時；checkpoint 以 `torch.save(state_dict)` 保存，驗收時以 `torch.load(weights_only=True)` 載入。

## 5. 模型驗收與比較報表

- 驗收 API 只接受已完成的訓練工作（否則 `JOB_NOT_COMPLETED`）；worker 驗證 checkpoint 與模型快照 SHA-256，重建模型、載入 state_dict、從資料集保留 test 受試者擷取 epochs、套用凍結前處理、執行推論。
- 報告欄位：`id`（`PTEVAL-NNNN`）、`jobId`、模型與版本、資料集、受試者、epoch／檔案數、`accuracy`、`balancedAccuracy`、`macroF1`、`cohenKappa`、混淆矩陣、各類別 precision／recall／F1／support、訓練設定、環境、耗時、`comparedToEvaluationId`、`deltaBalancedAccuracy`、`isBest`、`insights`。
- 每次驗收保存為不可覆寫的歷史項目；比較報表以 balanced accuracy（次為 macro F1、時間）排名，回傳 `bestEvaluationId`、`ranking`、`insights`、`recommendations`。
- 研判規則（可解釋、非黑箱）：相鄰驗收差異與設定 diff；新結果是否刷新最佳；兩類 recall 差距提醒；對每個超參數分組計算已完成驗收平均 balanced accuracy，差距 ≥0.005 時列出較佳設定；最佳分數低於 0.6 時建議優先檢查 epochs、資料覆蓋、標籤與前處理；樣本少時提醒重複驗收與統計限制。
- 明確標示非臨床診斷、不得作為情緒辨識或療效宣稱；驗收看板僅供研究與模型設計選型。

## 6. 環境變數與測試

```bash
# 後端（x570 / 本機 .venv）
MIA_DATA_ROOT=var/mia-data \
MIA_BACKEND_API_TOKEN=dev-token \
.venv/bin/python -m uvicorn backend.server.app:app --host 0.0.0.0 --port 8787

# 測試（同步模式讓訓練在測試中等同完成；正常服務為背景執行緒）
MIA_PYTORCH_WORKBENCH_SYNC=1 .venv/bin/python -m pytest backend/tests/test_pytorch_workbench.py -q
```

| 變數 | 說明 |
| --- | --- |
| `MIA_DATA_ROOT`／`MIA_AI_PLATFORM_DATA_ROOT` | 後端資料根目錄（找 `raw/` 與儲存 `pytorch-workbench/`） |
| `MIA_WORKSPACE_ROOT`／`MIA_PYTORCH_MODELS_ROOT` | 模型目錄與工作區路徑 |
| `MIA_PYTORCH_WORKBENCH_SYNC` | `1` 時同步執行 worker（測試用） |
| `MIA_PYTORCH_WORKBENCH_TIMEOUT_SECONDS` | 訓練 worker 逾時（預設 300） |
| `MIA_PYTORCH_EVAL_TIMEOUT_SECONDS` | 驗收 worker 逾時（預設 180） |
| `MIA_PYTORCH_WORKBENCH_DEVICE` | `cpu`（預設）或 `cuda`（worker 內可用時） |
| `MIA_PYTORCH_CACHE_DIR`（App 主程序） | 覆寫 tooltip 分析快取目錄 |

## 7. PyTorch 功能 Solution 方案（已實作與後續建議）

### 7.1 本輪已補上的機制

- **先驗證再執行**：AST 白名單＋原始碼快照 SHA-256＋checkpoint hash＋`weights_only=True` 載入，避免直接 import 任意程式與不完整模型。
- **資料與評估隔離**：subject-wise train／validation／reserved test；前處理統計 train-only 並凍結；訓練歷史與驗收歷史分離保存，避免 test 回流污染訓練。
- **可重現 lineage**：每次訓練保存原始碼、config、seed、環境版本、切分受試者、checkpoint 與指標；每次驗收保存對應 job、設定、受試者與報告，可追溯。
- **設計實驗可解釋**：比較報表用設定 diff、分組平均與相鄰差異提供研判，不宣稱因果；UI 同時顯示限制提醒。
- **快取與悲觀鎖**：tooltip 依 SHA-256 快取、編輯用 expected hash 防覆寫；後端狀態 JSON 以鎖＋原子寫入。
- **雙擊編輯到交付的閉環**：tooltip 直接提示雙擊編輯，儲存後可切換後端訓練與驗收，不必切換工具。

### 7.2 建議下一階段（尚未實作）

1. **容器化 worker**：把 `pytorch_workbench.worker` 打包進固定 digest 的 `--network none`、唯讀 rootfs、非 root、CPU/GPU/記憶體/disk 限制容器，並限制 AST 仍保留為第一道防線；加入 seccomp、no-new-privileges、逾時終止與 orphan 清理。
2. **實驗與消融（ablation）引擎**：支援多 seed、subject-wise k-fold、一次只改一項超參數的自動排程；報表加入 bootstrap 信賴區間、配對檢定與 effect size，避免小樣本偶然差異被過度解讀。
3. **模型版本生命週期**：完成驗收後由 governance 流程建立 candidate→reviewed→promoted ModelVersion，寫入不可變 lineage／model card，禁止直接以 UI 修改歷史報告；掛回 `models/<id>/records.json` 與 `backend/ai_platform` evaluation ledger。
4. **更多 PyTorch 訓練能力**：learning-rate scheduler、early stopping、class weight、mixed precision（AMP）、gradient accumulation、gradient clipping、`torch.compile` 開關、checkpoint resume；在 UI 將進階選項分組並顯示實際生效設定。
5. **模型品質與部署指標**：加入 AUROC、AUPRC、calibration（ECE）、混淆矩陣正規化、每受試者變異、CPU/GPU latency、模型大小、記憶體峰值；提供 ONNX／TorchScript 匯出與一致性測試（匯出前後輸出誤差容許）。
6. **更聰明的 tooltip 與文件**：以純規則模板為基礎，選擇性接上本機 LLM 產生白話導讀（需明確標示 AI 生成、快取並可切換原文），並把每個區塊對應到 PyTorch 官方文件錨點；快取加入失效版本與分析器遷移。
7. **即時回饋與串流驗收**：整合既有 EEG streaming，在實際錄製中 run model.eval() 前向推論與滑動窗 balanced accuracy 即時看板，並標示為研究模式，不屬於臨床診斷。
8. **硬體與後端部署建議**：x570 GPU 以 CUDA runtime 容器執行訓練 worker、CPU fallback 保持可重現；評估服務與訓練服務分離，透過現有 FastAPI bearer token／簽章憑證與 artifact registry 控制許可權，不暴露內部資料路徑。
