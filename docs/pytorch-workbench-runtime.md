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
| POST | `/api/v1/pytorch/workbench/training-jobs/{job_id}/resume` | 由已完成訓練工作的 `resume_state.pt` 建立新 job 續訓（`resumedFromJobId`） |
| POST | `/api/v1/pytorch/workbench/training-jobs/{job_id}/export` | 匯出 ONNX／TorchScript 並回傳 parity、shape、hash 與 Artifact Registry 登錄結果 |
| POST | `/api/v1/pytorch/workbench/training-jobs/{job_id}/benchmark` | 量測模型大小、CPU／GPU latency 與 RSS／CUDA 記憶體峰值 |
| POST | `/api/v1/pytorch/workbench/training-jobs/{job_id}/adapt` | 執行 AdaBN／fine-tune 跨受試者校準（不得使用保留 test 受試者） |
| GET | `/api/v1/pytorch/workbench/training-jobs/{job_id}/inference-bundle` | 取得最新 ONNX 匯出 bundle、contract 與凍結 normalization stats（主程序串流推論用） |
| GET | `/api/v1/service/status` | 回傳服務角色、可用角色與 token 設定布林（不洩漏秘密） |
| GET、POST | `/api/v1/model-trust/artifacts` | 列出或登錄不可變 Artifact Registry 紀錄（`/artifacts/{artifact_id}` 查詢） |
| GET、POST | `/api/v1/eeg/stream/inference/sessions` | 串流推論工作階段（create／chunks／delete；於本機串流服務提供，見 `docs/eeg-streaming-foundation.md`） |
| POST、GET | `/api/v1/pytorch/workbench/experiments` | 建立／列出研究實驗（`multi_seed`、`k_fold`、`ablation`）；可由 `jobId` 重用已完成訓練工作的原始碼與設定，或直接傳 `source`／`config` |
| GET | `/api/v1/pytorch/workbench/experiments/{experiment_id}` | 查詢實驗報告、trials、摘要與 `experimentSha256` |
| GET、POST | `/api/v1/model-trust/lifecycle/versions` | 列出不可變模型版本；由已完成訓練工作＋驗收報告建立 `candidate` |
| POST | `/api/v1/model-trust/lifecycle/versions/{model_version_id}/transition` | 人工轉換 `reviewed`／`promoted`／`retired`（需操作者與理由）；`promoted` 需引用已儲存且 `passed` 的 Gate 報告 |

後端狀態儲存在 `<MIA_AI_PLATFORM_DATA_ROOT 或 MIA_DATA_ROOT 或 workspace/var/mia-data>/pytorch-workbench/state.json`，以鎖＋原子寫入保存；每個訓練工作有 `jobs/<id>/source.py`、`spec.json`、`model.py`、`checkpoint.pt`、`model_meta.json`、`result.json`。驗收報告與研究實驗保存在 `state.json` 的 `evaluations`／`experiments`；實驗 trial 產物在 `pytorch-workbench/experiments/<PTEXP-id>/`。模型版本生命週期快照在 `model-lifecycle/versions/<PTMVER-id>/rev-NNNN.json`（write-exclusive＋唯讀），模型卡在 `model-trust/model-cards/`，audit 在 `audit/`。 匯出模型 artifact registry 紀錄存於 `model-registry/artifacts/artifact-<sha256>.json`（write-exclusive＋唯讀、canonical `record_sha256` 驗證），分類固定 `source_unverified`／模型為 `restricted_governance`／`distribution=local_only`／`remote_transfer_allowed=false`。

### 4.3 靜態安全檢查與隔離 worker

- API server **不 import 使用者提交的程式碼**。`backend/pytorch_workbench/validation.py` 先以 Python AST 白名單驗證：只允許 `torch`／`math`／`typing`／`dataclasses` 等安全模組；拒絕檔案、系統、網路、動態 import／執行／反射 API、`while` 迴圈、私有雙底線屬性存取與 AST 過大；要求至少一個含 `forward()` 的 `torch.nn.Module` 類別。
- 通過後才寫入 job source 快照；訓練／驗收各以 `python -m backend.pytorch_workbench.worker --spec ...` 啟動新子程序，帶逾時（預設 300 秒訓練／180 秒驗收可調整）與最小環境變數（刻意不傳 API Token）；失敗寫入結構化錯誤，不使 API server 崩潰。
- **限制**：預設 worker 為同一主機／容器的受限子程序，不是核心級沙箱。高資安場域可選用固定 digest Docker runtime（`MIA_PYTORCH_WORKER_RUNTIME=docker`＋`MIA_PYTORCH_WORKER_IMAGE_DIGEST=sha256:<64hex>`、`backend/Dockerfile.worker`）：容器以 `--network none`、`--read-only`、非 root、`--cap-drop ALL`、`no-new-privileges`、pids／CPU／RAM／tmpfs 限制執行，只掛載 job dir 可寫與 data root 唯讀；digest 缺失／不符、Docker 不可用或 timeout 會失敗或清理容器且不回退本機執行。Docker runtime 為 opt-in，預設仍為 local，UI 會顯示目前後端 worker runtime 與 digest 前綴。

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

### 5.1 研究實驗引擎（多 seed／subject-wise k-fold／channel ablation）

- `POST /api/v1/pytorch/workbench/experiments` 支援 `kind=multi_seed`、`k_fold`、`ablation`；可傳 `jobId` 重用已完成訓練工作的原始碼快照與設定，或直接傳 `source`／`config`。實驗在 `<data_root>/pytorch-workbench/experiments/<PTEXP-id>/` 各自執行獨立 worker trial，保存 trials、per-subject 指標、摘要與 canonical `experimentSha256`。
- 多 seed：同一保留 test 受試者切分下依 seeds（預設 42–46，最多 10 個、不可重複）重跑訓練／驗收；報表列每 trial 指標、每受試者平均、seed 變異、受試者層級 bootstrap 95% CI（少於 2 位受試者明示不可用）。
- Subject-wise k-fold：以排序後受試者 round-robin 分折（2–5 折），每折 held-out 受試者僅用於 test；其餘受試者中取最後一位為 validation、其他為 train；測試受試者不重疊且涵蓋全部受試者。受試者不足或每折保留後 train／validation 不足會回 `EXPERIMENT_FOLDS_INVALID`／`EXPERIMENT_DATASET_INVALID`。
- Channel ablation：對同一訓練 checkpoint 執行完整推論與推論時遮蔽指定通道（after z-score 設為 0，即訓練集通道均值）的對照，預設通道為 `Fp1,Fp2,AF3,AF4,F7,F8,T7,T8`；找不到任何指定通道回 `ABLATION_CHANNEL_NOT_FOUND` 並使實驗失敗。報表提供配對受試者差異、bootstrap CI（可行時）與 Cohen's d，明確標示不代表因果或臨床效果。
- 小樣本（受試者 < 5 或 seed < 5）一律加註警語；所有實驗報告包含研究用途／非臨床診斷聲明，不取代 A1 Gate。

### 5.2 模型版本生命週期（不可變治理紀錄）

- `ModelLifecycleStore` 以已完成、`contract_bound` 的訓練工作與同一工作的完成驗收報告建立 `PTMVER-NNNN` 的 `candidate` 版本；驗證 validation job／evaluation 的 `sourceSha256`、`checkpointSha256`、`contractSha256` 一致，legacy／未綁定契約或不一致資料拒絕。建立時同步產生不可變 model card（`model-trust/model-cards/`），有 Gate 報告時保存 lineage hash。
- 狀態機僅允許 `candidate → reviewed → promoted → retired`；每次轉換需非空 `actor`、`reason` 並寫入新修訂快照 `rev-NNNN.json`（舊修訂不改寫、`chmod 0444`、`snapshot_sha256` 驗證）。`promoted` 要求引用已儲存的 A1 Gate 報告且 `overall.status=passed`，否則回 `GATE_NOT_PASSED`；`retired` 後不可再轉換。
- API 只接受 `gateReportId` 或引用已儲存 `report_id` 的 `gateReport`（會與不可變報告 hash 比對），禁止以任意 client JSON 偽造 passed；audit 以 append-only 記錄建立與每次轉換（allowlist 過濾，不含原始資料／PHI／secret）。
- UI 在「模型驗收」顯示版本清單、狀態、Gate 狀態、model card／checkpoint／snapshot hash、歷史與人工轉換表單；不提供修改歷史報告的能力；未具 passed Gate 時 promoted 按鈕停用。掛回 `models/<id>/records.json` 與 `backend/ai_platform` evaluation ledger 仍列後續整合。

### 5.3 進階訓練選項與 checkpoint 續訓

- 訓練 config 欄位（`WorkbenchManager.normalize_config` 驗證，非法回 `CONFIG_INVALID`）：`lrScheduler`（`none`／`step`／`cosine`／`plateau`）、`lrSchedulerStepSize`（1–50）、`lrSchedulerGamma`（0.01–0.99）、`earlyStoppingPatience`（0–20；0 關閉）、`earlyStoppingMinDelta`（0–0.5）、`classWeight`（`none`／`balanced`）、`amp`、`gradientAccumulationSteps`（1–16）、`gradientClipNorm`（0–100；0 關閉）、`torchCompile`。
- Worker 實作 StepLR／CosineAnnealingLR／ReduceLROnPlateau、early stopping、class weight、AMP autocast（CPU 上僅記錄 `ampRequested=true`／`ampEffective=false`／`ampReason=requires_cuda`）、gradient accumulation／clipping 與 `torch.compile`（失敗回退並記錄原因）；實際生效狀態寫入 job 的 `effectiveTrainingOptions` 與 `model_meta.json`，每輪保存 `resume_state.pt`。
- `resume_training(job_id)` 驗證原 job 已完成並載入 `resume_state.pt` 建立新 `PTJOB-NNNN`；新 job 記錄 `resumedFromJobId` 並延續 epoch／優化器／歷史，原 job 與 checkpoint 不被覆寫。UI 在「後端訓練」提供「進階訓練選項（研究）」分組表單與歷史卡片「從 checkpoint 續訓」按鈕，並顯示實際生效選項與 AMP 未生效原因。

### 5.4 單一超參數自動掃描與配對顯著性

- 實驗引擎新增 `kind=sweep`：`sweepParameter` 必須在白名單（如 `learningRate`、`dropout`、`epochs`、`batchSize`、`f1`、`d`、`f2`、`kernelLength`、`earlyStoppingPatience` 等），`sweepValues` 需 2–8 個不同值（整數參數拒絕小數、範圍驗證）；config 原有基準值自動納入並形成 `baseline` variant，其餘命名為 `<parameter>=<value>`；非法回 `EXPERIMENT_SWEEP_INVALID`。
- 每個 variant 各自執行 trial，並以共同保留 test 受試者的 balanced accuracy 做兩尾 paired t-test、bootstrap 95% CI、Cohen's d；非 baseline 比較以 Holm-Bonferroni 校正，<2 位共同受試者回 `available:false`／`insufficient_paired_subjects` 且不捏造 p 值。摘要保存 `sweep` 物件與小樣本／非臨床／非因果聲明。
- UI 的「研究實驗與消融」新增「單一超參數掃描（自動排程＋配對顯著性檢定）」選項、參數與數值輸入；送出前驗證重複值／整數限制，否則停用送出；報告卡顯示 variants、配對受試者數、平均差、CI、p 值、校正後 p 值、顯著性與解讀。

### 5.5 模型匯出、效能量測與跨受試者校準

- **ONNX／TorchScript 匯出（`POST .../export`）**：只接受已完成 job；重建模型並載入 checkpoint，以固定 dummy input（`[1,1,channels,n_times]`）比對原模型與匯出模型輸出，回傳 `format`、`filename`、`relativePath`、`sha256`、`sizeBytes`、`inputShape`、`outputShape`、`maxAbsDiff`、`atol`（預設 1e-4，範圍 (0,1]）、`parityPassed`、`contractStatus`、`contractSha256`、`checkpointSha256`。ONNX 以 `torch.onnx.export`＋onnxruntime 量測；TorchScript 因 torch 2.16 缺少公開 `torch.jit.trace/script/save/load`，使用 `torch.jit._script`／`_trace`／`_serialization` fallback 並保存 `model.ts`。成功後自動登錄 Artifact Registry，失敗保留 `artifactRegistryError`。匯出歷史保存在 job 的 `exports`（最多 20 筆）。
- **效能量測（`POST .../benchmark`）**：`iterations` 1–200、`warmup` 0–50、可選 `batchSize` 1–512；回傳 `size`（parameterCount／parameterBytes／checkpointBytes／sourceBytes）、`latency.cpu`（mean／p50／p95／min／max）、`latency.gpu`（無 CUDA 回 `available:false`／`cuda_unavailable`）、`memory`（processPeakRssBytes／cudaPeakAllocatedBytes），結果不宣稱臨床即時性。
- **D 階段校準（`POST .../adapt`）**：`method=adabn|finetune`、`steps` 1–200、`learningRate` 1e-6–0.1、`momentum` 0.01–1、`freezePrefixes`、`calibrationSubjects`（預設 job validation 受試者）；任何與保留 test 受試者重疊或未知受試者回 `ADAPT_SPLIT_INVALID`。AdaBN 更新 BatchNorm running stats；fine-tune 複製模型後微調並記錄 losses；結果保存於 `jobs/<job_id>/adaptations/ADAPT-NNNN/checkpoint.pt`，`sourceModelUnchanged=true`，來源 checkpoint 不改寫。
- **推論 bundle（`GET .../inference-bundle`）**：回傳最新成功 ONNX 匯出、contract、normalization stats、classNames 與輸入 shape；檔案 hash 與 export 紀錄不符回 `EXPORT_HASH_MISMATCH`，無匯出回 `EXPORT_NOT_FOUND`。
- UI 在「模型驗收」內提供「部署治理、匯出與效能量測（研究）」面板（`PyTorchRuntimePanel`）：ONNX／TorchScript 匯出與 parity、量測 iterations／warmup（含輸入驗證）、AdaBN／fine-tune 表單與結果、服務分離狀態與 Artifact Registry 清單；所有結果標示研究用途與 `restricted／local_only`。

### 5.6 驗收校準可視化

- `metrics.py` 由驗收樣本計算 calibration bins（confidence／accuracy／gap）、ECE、Brier score、per-class ROC 與列正規化混淆矩陣；保留既有 `confusionMatrix` 形狀並新增 `calibration`、`roc`、`confusionMatrixNormalized`。
- 驗收報告 UI 顯示可靠度圖（SVG `data-testid="pytorch-calibration-chart"`、ECE／Brier／非空 bin 數）、原混淆矩陣與列正規化混淆矩陣；無 calibration 資料時不捏造圖表。

### 5.7 訓練／評估服務角色分離與 Artifact Registry

- 環境變數 `MIA_BACKEND_SERVICE_ROLE=all|training|evaluation`（或別名 `MIA_SERVICE_ROLE`，預設 `all`）；`MIA_TRAINING_SERVICE_TOKEN`／`MIA_EVALUATION_SERVICE_TOKEN` 設定後只接受相符 Bearer token 存取對應角色路徑；`MIA_BACKEND_API_TOKEN` 與服務 token 皆可通過通用認證，再由 role middleware 限縮。
- 路徑分類：training 為 `/api/v1/pytorch/workbench/training-jobs`（含 resume）、`/experiments`、`/api/v1/pytorch/workbench/automation/hpo`、`/api/v1/pytorch/workbench/automation/triggers`；evaluation 為 `/evaluations`、`/comparison`、training-jobs 的 `export`／`benchmark`／`adapt` 後綴、`/api/v1/pytorch/workbench/automation/evaluations`、`/api/v1/pytorch/workbench/automation/promotions`、`/api/v1/pytorch/workbench/automation/deploy`、`/api/v1/model-trust`、`/api/v1/interpretability/workbench`、`/api/v1/model-registry`；shared 為 `/health`、`/updates/`、`/api/v1/service/status`、`/api/v1/pytorch/models`、`/api/v1/pytorch/workbench/context`、`/api/v1/pytorch/workbench/automation/context`、`/api/v1/pytorch/workbench/automation/provenance`、`/api/v1/pytorch/workbench/automation/quality`、`/datasets`、`/api/v1/datasets`。角色不符回 `403 SERVICE_ROLE_FORBIDDEN`；需 scoped service token 時缺 token 回 `401 SERVICE_TOKEN_REQUIRED`、錯誤回 `401 SERVICE_TOKEN_INVALID`。
- `backend.server.training_service:app`／`evaluation_service:app` 為設定對應角色後啟動的 ASGI 入口；`GET /api/v1/service/status` 回傳角色與 token 設定布林。
- `ArtifactRegistry`（`backend/model_trust/registry.py`）建立不可變 `artifact-<sha256>.json`：驗證 SHA-256、format 白名單、size、contract／checkpoint hash、安全 id 與 `registeredBy`；相同 hash 不同 metadata 回 `ARTIFACT_CONFLICT`、竄改回 `ARTIFACT_INTEGRITY_FAILED`；紀錄固定分類 `source_unverified`／模型 `restricted_governance` 或其他 `source_unverified`／`local_only`／禁止遠端傳輸與研究免責；支援 API 查詢／登錄與 audit 事件。UI runtime 面板顯示角色、token 設定（只顯示布林）與 registry 清單。

### 5.8 PyTorch 官方文件與可選本機 LLM 導讀

- 分析器 1.1.0 為使用到的 PyTorch API 附加 `docs`（官方文件 URL，例如 `nn.Linear` → `https://pytorch.org/docs/stable/generated/torch.nn.Linear.html`），tooltip 顯示「PyTorch 官方文件連結」。
- `src/main/pytorch/local-llm.ts`：設定存於 `<userData>/pytorch-local-llm.json`，欄位 `enabled`、`endpoint`、`model`；只允許 `http://` 或 `https://` 的 loopback host（`127.0.0.1`／`localhost`／`::1`／`[::1]`），未啟用或欄位缺失回 `LOCAL_LLM_NOT_CONFIGURED`；環境變數 `MIA_LOCAL_LLM_ENDPOINT`／`MIA_LOCAL_LLM_MODEL` 覆寫並標示 `envOverride`。
- 導讀請求以主程序 `httpRequest`（timeout 20 s、maxBytes 512 KiB）送至 OpenAI 相容 `choices[0].message.content`；限制 prompt 與回應長度，錯誤代碼 `LOCAL_LLM_REQUEST_FAILED`／`LOCAL_LLM_INVALID_RESPONSE`；成功結果標示 `aiGenerated: true`、「AI 生成（本機 LLM）」與免責聲明，以來源 SHA-256／block／model 快取最多 64 筆。未設定時規則 tooltip 完全不受影響；設定頁「PyTorch 主題」提供 endpoint／模型／啟用／儲存與錯誤顯示。

### 5.9 自動化訓練、評測、HPO 與研究部署閘門

- **資料 provenance 與 golden holdout**：`backend/pytorch_workbench/automation/provenance.py` 對資料集逐檔計算 SHA-256，於 `<data_root>/pytorch-workbench/automation/provenance/<dataset>/<version>/` 保存不可變 snapshot 與 `latest.json`；相同內容 idempotent，snapshot 被竄改回 `PROVENANCE_INTEGRITY_FAILED`。`HoldoutLockStore` 將 golden holdout 受試者清單與 provenance hash 綁定於 `automation/holdout/`，不同清單回 `HOLDOUT_LOCK_CONFLICT`；HPO／early stopping／SWA 選擇／AdaBN 校準重疊 holdout 回 `HOLDOUT_LEAKAGE`。`compute_split`、`build_split_plan`（subject holdout／grouped／LOSO）確保 train／validation／test 互斥且 folds 排除 holdout。
- **前處理與品質**：`extract_epochs` 支援 `referenceType=average_reference`、`filterMode=causal`（causal IIR SOS）與 frozen EA；EA 僅以 train epochs 校準（`calibration_source.split=train`），矩陣與 metadata 存於 `stats_artifact.ea_calibration`，驗收重建時驗證 `rbar_sha256` 與 contract metadata。`quality.py` 提供 flatline／非有限值檢查、IQR 髒 epoch 剔除（`rejectIqrOutliers`／`iqrK`，僅 train、至少保留 1 筆）、時間遮罩／通道 dropout／高斯雜訊增強、EEGNet depthwise max-norm 與單 batch 過擬合 sanity check；實際結果記錄於 `effectiveTrainingOptions`、`dataQuality` 與 `model_meta.json`。既有預設仍為 legacy zero-phase FIR。
- **訓練配方**：`normalize_config` 新增 `optimizerType=adamw`、`weightDecay`、`lrWarmupEpochs`（warmup＋cosine）、`labelSmoothing`、`sampler=weighted`（WeightedRandomSampler）、`eegnetMaxNorm`、增強參數、`swaEpochs`、`overfitSanityCheck`／`overfitSanitySteps`；非法值回 `CONFIG_INVALID`，sanity check 失敗回 `SANITY_CHECK_FAILED`，early stopping 還原最佳 validation 權重，SWA 僅在 validation 不劣於 best 時採用。
- **完整指標與 baseline ladder**：`metrics.py` 新增 `logLoss` 與 `summarize_subject_metrics`（mean、std、P10、min、max、worstSubject）。`automation/baselines.py` 以 numpy／scipy 實作 Dummy、CSP+LDA（二元）與 Riemann MDM（log-Euclidean），每列含 metrics 或 `available:false` 原因，fit 僅使用 train split；自動化評測輸出 Dummy → 傳統 baseline → Champion → Challenger 的 ladder。
- **自動化評測與閘門**：`POST /api/v1/pytorch/workbench/automation/evaluations` 呼叫 worker `mode=automated_evaluate`，僅使用 locked golden holdout，重新匯出 ONNX 並檢查 parity、量測 CPU P99 latency；閘門檢查 `provenance_binding`、`holdout_lock`、`primary_metrics`、`baseline_ladder`、`channel_masking_stress`（Fp1/Fp2）、`frequency_stress`（>40 Hz 純雜訊）、`onnx_parity`、`p99_latency`，逐項回 `passed`／`failed`／`not_executed`。預設 policy：`minBalancedAccuracy=0.5`、`requireBaselineWin=true`、`minMaskedBalancedAccuracy=0.4`、`maxNoiseBalancedAccuracy=0.7`、`atol=1e-4`、`maxP99LatencyMs=250`，可由 `gatePolicy` 覆寫並記錄。報告不可變保存於 `automation/evaluations/PTEVAL-NNNN.json`（含 `reportSha256`、`gateReportSha256`）並加入既有驗收歷史。
- **HPO 與實驗帳本**：`automation/hpo.py` 白名單參數 `learningRate`、`dropout`、`weightDecay`、`labelSmoothing`、`batchSize`、`augmentGaussianNoiseStd`、`eegnetMaxNorm`，每參數 2–8 個合法去重值，`maxTrials` 1–30、`stages` 1–3、每階段 epochs 預算 1–50；非法回 `HPO_CONFIG_INVALID`。每個 trial 透過既有 `submit_training` 建立 job（不使用 holdout），並依 validation balanced accuracy 中位數 pruning；study 存於 `automation/hpo/PTHPO-NNNN.json`（`studySha256` 驗證）。`ExperimentsLedger` 使用 SQLite WAL（`synchronous=FULL`）append-only hash chain 保存 provenance、holdout、HPO、評測、閘門、晉升、reload／rollback 與 trigger 事件；直接改寫 SQLite payload 會被 `verify()` 以 `LEDGER_INTEGRITY_FAILED` 拒絕。
- **Champion／Challenger、安全 reload 與 rollback**：晉升要求評測 gate `overall.status=passed`（否則 `GATE_NOT_PASSED`），且勝過現任 Champion＋`minImprovement`（否則 `CHALLENGER_NOT_BETTER`）。通過後以 `HotReloadService` 載入 ONNX bundle 並執行 contract guard／warm-up reload，失敗回 `RELOAD_FAILED` 且不改 Champion；`autoReload=false` 保留 pending 狀態，`deploy/reload` 再執行安全切換。`deploy/rollback` 切回上一個 Champion，無前版回 `NO_PREVIOUS_CHAMPION`；晉升報告與紀錄保存於 `automation/promotions/`、狀態於 `automation/deployment/state.json`，晉升報告與 ONNX 皆登錄不可變 Artifact Registry（local-only／restricted）。
- **重訓觸發**：`triggers/check` 比對目前 provenance 與 job 綁定快照（新增／變更／移除檔案 → `new_data`），並以實際資料抽樣 channel mean／std 與 job 凍結 stats 比較（偏移門檻 `driftThreshold=1.0`、受影響通道比例 `driftChannelFraction=0.25` → `data_drift`）；`autoSubmit=true` 時以原 job 原始碼快照建立新重訓 job（仍使用鎖定 holdout），記錄 `triggerJobId` 與 ledger 事件。
- **API 與前端**：新增 `/api/v1/pytorch/workbench/automation/{context,provenance,provenance/verify,provenance/holdout,quality,hpo,evaluations,promotions,deploy/reload,deploy/rollback,triggers/check}`；共用型別與 IPC channels、`PyTorchService`、mock 與 `PyTorchAutomationPanel` 已同步。面板嵌入「模型驗收」的部署治理區，顯示 provenance／holdout、品質摘要、HPO trials、閘門檢查、baseline ladder、P10／log loss、Champion／Challenger、reload／rollback 與重訓觸發控制，並固定顯示研究用途、`formalA1Gate=not_executed`、`thresholdPolicy=provisional` 與 `externalValidation=blocked` 聲明。所有自動化 gate 僅為研究部署閘門，不繞過正式 A1 lifecycle／Gate。
- **驗證指令**：`.venv/bin/python -m pytest backend/tests/test_pytorch_workbench_automation.py -q -rs`；`npx vitest run tests/renderer/pytorch-automation.test.tsx tests/unit/pytorch-ipc.test.ts tests/unit/pytorch-service.test.ts`；`npm run typecheck`。

### 5.10 即時串流推論（研究）

- 本機串流服務新增 `/api/v1/eeg/stream/inference/sessions` create／chunks／delete：接受 ONNX bundle（base64，上限 64 MiB）、contract 與 normalization stats；`labelSource=simulated|manual|none`；session 具有上限與 TTL 清理。
- causal IIR contract 走 `causal_iir`；zero-phase FIR／resample contract 採透明標示的 `offline_window_emulation`（視窗模擬，回應含 `preprocessingWarning`），不宣稱與離線處理 parity；chunks 形狀錯誤回 `INVALID_SIGNAL_SHAPE`、truth 非法回 `INVALID_TRUTH_LABEL`、bundle 無效回 `INVALID_MODEL_BUNDLE`。
- 回應包含 `ready`、`probs`、`predictedLabel`、`label`／`labelSimulated`／`correct`、滑動窗 `slidingBalancedAccuracy`／`slidingAccuracy`／`perClassRecall`／`recentPredictions`、`insufficientMetrics`、`labeledWindowCount` 與研究免責；manual truth 只套用下一個 ready 視窗，之後清除；simulated 以視窗 hash 決定且明確標示非真值。主程序透過 inference bundle API 取得模型，再送本機串流服務；UI 見 `docs/eeg-streaming-foundation.md`。

## 6. 環境變數與測試

```bash
# 後端（x570 / 本機 .venv）
MIA_DATA_ROOT=var/mia-data \
MIA_BACKEND_API_TOKEN=dev-token \
.venv/bin/python -m uvicorn backend.server.app:app --host 0.0.0.0 --port 8787

# 測試（同步模式讓訓練在測試中等同完成；正常服務為背景執行緒）
MIA_PYTORCH_WORKBENCH_SYNC=1 .venv/bin/python -m pytest backend/tests/test_pytorch_workbench.py -q
.venv/bin/python -m pytest backend/tests/test_pytorch_workbench_automation.py -q -rs
npx vitest run tests/renderer/pytorch-automation.test.tsx
```

| 變數 | 說明 |
| --- | --- |
| `MIA_DATA_ROOT`／`MIA_AI_PLATFORM_DATA_ROOT` | 後端資料根目錄（找 `raw/` 與儲存 `pytorch-workbench/`） |
| `MIA_WORKSPACE_ROOT`／`MIA_PYTORCH_MODELS_ROOT` | 模型目錄與工作區路徑 |
| `MIA_PYTORCH_WORKBENCH_SYNC` | `1` 時同步執行 worker（測試用） |
| `MIA_PYTORCH_WORKBENCH_TIMEOUT_SECONDS` | 訓練 worker 逾時（預設 300） |
| `MIA_PYTORCH_EVAL_TIMEOUT_SECONDS` | 驗收 worker 逾時（預設 180） |
| `MIA_PYTORCH_WORKBENCH_DEVICE` | `cpu`（預設）或 `cuda`（worker 內可用時） |
| `MIA_PYTORCH_WORKER_RUNTIME` | `local`（預設）或 `docker`（opt-in 固定 digest worker） |
| `MIA_PYTORCH_WORKER_IMAGE_DIGEST` | Docker runtime 必填的 `sha256:<64hex>` image digest |
| `MIA_PYTORCH_WORKER_CPUS`／`MIA_PYTORCH_WORKER_RAM_GB`／`MIA_PYTORCH_WORKER_DISK_MB` | Docker worker 資源限制（預設 2 cores／4 GB／2048 MB tmpfs） |
| `MIA_PYTORCH_WORKER_GPU` | `1` 時 Docker worker 使用 `--gpus device=0`（需 CUDA runtime image） |
| `MIA_PYTORCH_CACHE_DIR`（App 主程序） | 覆寫 tooltip 分析快取目錄 |
| `MIA_BACKEND_SERVICE_ROLE`／`MIA_SERVICE_ROLE` | `all`（預設）、`training` 或 `evaluation` |
| `MIA_TRAINING_SERVICE_TOKEN`／`MIA_EVALUATION_SERVICE_TOKEN` | 選填 scoped Bearer token（不洩漏） |
| `MIA_LOCAL_LLM_ENDPOINT`／`MIA_LOCAL_LLM_MODEL`（App 主程序） | 覆寫可選本機 LLM 端點／模型（僅 loopback） |
| `MIA_BUNDLED_PYTHON`（App 主程序） | 明確指定封裝內建 Python runtime 路徑 |

## 7. PyTorch 功能 Solution 方案（已實作與後續建議）

### 7.1 本輪已補上的機制

- **先驗證再執行**：AST 白名單＋原始碼快照 SHA-256＋checkpoint hash＋`weights_only=True` 載入，避免直接 import 任意程式與不完整模型。
- **資料與評估隔離**：subject-wise train／validation／reserved test；前處理統計 train-only 並凍結；訓練歷史與驗收歷史分離保存，避免 test 回流污染訓練。
- **可重現 lineage**：每次訓練保存原始碼、config、seed、環境版本、切分受試者、checkpoint 與指標；每次驗收保存對應 job、設定、受試者與報告，可追溯。
- **設計實驗可解釋**：比較報表用設定 diff、分組平均與相鄰差異提供研判，不宣稱因果；UI 同時顯示限制提醒。
- **快取與悲觀鎖**：tooltip 依 SHA-256 快取、編輯用 expected hash 防覆寫；後端狀態 JSON 以鎖＋原子寫入。
- **雙擊編輯到交付的閉環**：tooltip 直接提示雙擊編輯，儲存後可切換後端訓練與驗收，不必切換工具。

### 7.2 後續階段狀態（2026-12-23 更新）

**本輪已補上**
1. **進階訓練與續訓**：LR scheduler（step／cosine／plateau）、early stopping、class weight、AMP（CPU 記錄未生效原因）、gradient accumulation／clipping、`torch.compile` fallback、`resume_state.pt` 與 `/resume` API／UI 已實作；實際生效狀態保存於 job 與 metadata。
2. **單一超參數掃描**：`kind=sweep` 與 paired t-test／bootstrap CI／Cohen's d／Holm 校正已實作並有 backend／renderer 測試；受試者不足時明確 unavailable。
3. **匯出、量測與校準**：ONNX／TorchScript parity 匯出、模型大小／CPU-GPU latency／記憶體峰值量測、AdaBN／fine-tune 校準、calibration reliability diagram 與正規化混淆矩陣、Artifact Registry 自動登錄（不可變 local-only）已實作。
4. **官方文件與本機 LLM**：tooltip 顯示 PyTorch 官方文件 URL；可選 loopback OpenAI 相容端點之 LLM 導讀、快取、AI 生成標示與設定頁已實作，未設定不影響規則 tooltip。
5. **即時串流推論**：本機串流服務 ONNX 推論 session、causal IIR／`offline_window_emulation` 標示、滑動窗看板、模擬／人工標註與 UI 已實作；詳細見 `docs/eeg-streaming-foundation.md`。
6. **服務分離**：`MIA_BACKEND_SERVICE_ROLE`＋scoped token、`/api/v1/service/status`、training／evaluation ASGI 入口與 role middleware 已實作，預設 `all` 相容。
7. **封裝版 Python**：bundled runtime 解析與打包設定（`resources/python`）已實作；實際打包與部署仍需執行 dist／deploy 流程。

**仍待後續／限制**
- 外部驗證（CHB-MIT／TUH 等）仍 blocked：未取得授權資料／條款／標註定義，不執行也不宣稱準確度；S001R04 禁止用於準確度驗證。
- A1 threshold policy 預設仍 `provisional`、正式 Gate 維持 `not_executed`，`promoted` 需已儲存且 passed 的 Gate 報告；未凍結門檻與 S011–S030 final holdout 前不宣稱通過。
- Docker worker 為 opt-in；固定 digest worker image 尚未建立／發佈，因此實際 Docker 隔離 gate 測試維持 skipped。
- TorchScript 匯出依賴 torch 2.16 private JIT 序列化 fallback；未來 PyTorch 升級需重測。
- Source localization／ERP／TFR／SNIRF 等 EEG 工具僅研究預覽，非臨床診斷或個人化頭模型。
- 封裝 runtime 增加 App 體積；未含 `pylsl`（LSL 硬體 adapter 缺套件時回 `PYLSL_UNAVAILABLE`）。
- `models/<id>/records.json` 與 `backend/ai_platform` evaluation ledger 掛回仍為後續整合。
