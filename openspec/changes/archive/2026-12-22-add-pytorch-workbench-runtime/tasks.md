# Tasks

> 以下實作任務均已完成；`[使用者驗收]` 保留給使用者人工審閱後自行勾選，AI 不得代勾或取消。

## 1. 共用契約與原始碼解析器

- [x] 1.1 新增 `src/shared/types.ts` 的原始碼分析、tooltip 區塊、儲存、後端訓練、驗收報告、比較報表與工作台 context 型別，擴充 `window.mia.pytorch` 與 IPC channels／preload allowlist。驗證：`npm run typecheck` 通過。
- [x] 1.2 實作 `src/shared/pytorch-analysis.ts`：整檔 Python 結構解析、巢狀區塊、`lineToBlockId`、PyTorch API 知識表、EEGNet 卷積／池化／分類頭／forward／builder 說明、警告與 API 統計。驗證：`tests/unit/pytorch-analysis.test.ts` 通過。
- [x] 1.3 新增 `tests/unit/pytorch-analysis.test.ts` 覆蓋實際 `backend/training/eegnet.py`、control／decorator 區塊、缺 forward／nn.Module／未閉合括號／Tab／動態執行警告與決定性。

## 2. 主程序分析快取、編輯儲存與後端代理

- [x] 2.1 擴充 `src/main/pytorch/service.ts`：`analyzeSource` 以 SHA-256 快取分析至 `<cacheDir>/<sha>.json`（schema／analyzerVersion／hash 驗證、原子寫入、保留 64 筆、cacheHit 回報、來源變更偵測）；`saveSource` 以悲觀鎖、路徑安全檢查、大小上限與同目錄原子替換儲存。驗證：`tests/unit/pytorch-service.test.ts` 新增案例通過。
- [x] 2.2 擴充 `BackendService.requestJson` 與 `PyTorchService` 後端代理方法：context、提交訓練、列出訓練、執行驗收、列出驗收、比較報表；未設定／失敗 context 回傳可顯示狀態，config 與 jobId 先驗證；更新主程序 `src/main/index.ts` 組裝 userData 快取與 backend transport。
- [x] 2.3 新增 IPC handlers 與 preload 方法並更新 `tests/unit/pytorch-ipc.test.ts`、`tests/unit/preload-bridge.test.ts`：覆蓋新 allowlist、cache 重用、原子儲存、stale hash 衝突、validation 與 PYTORCH_UNAVAILABLE。
- [x] 2.4 新增 `tests/unit/pytorch-service.test.ts` 分析快取跨實例重用、儲存／衝突／路徑拒絕、未設定 context 與 backend transport 請求／驗證。

## 3. 後端工作台 runtime

- [x] 3.1 新增 `backend/pytorch_workbench/errors.py`、`validation.py`：AST 白名單（允許 torch/math/typing 等，拒絕系統／檔案／網路／動態執行／反射／while／私有屬性）、必須有 nn.Module＋forward、entryClass 檢查與大小限制。驗證：`backend/tests/test_pytorch_workbench.py` 通過。
- [x] 3.2 新增 `datasets.py`：只掃資料根目錄 `raw/<dataset>/<version>` 的實際 EEG 檔、subject-wise 切分（最後 20% reserved test）、train／validation 選檔、MNE 濾波／重採樣／epochs／T1-T2 標籤與警告；驗證：discovery／split 測試與實際 `eegmmidb@1.0.0` 檔案擷取（64 channels × 385 samples）通過。
- [x] 3.3 新增 `metrics.py`、`worker.py`：分類指標、混淆矩陣、per-class、Cohen's κ；獨立 worker 子程序重新驗證原始碼、train-only 凍結正規化、訓練 best checkpoint、保存 model.py／model_meta／history、`weights_only=True` 驗收載入與 hash 驗證。驗證：同步 worker 訓練與驗收測試通過。
- [x] 3.4 新增 `manager.py`：JSON 狀態鎖＋原子寫入、job／eval ID、訓練背景執行緒或同步模式、逾時／最小環境子程序、錯誤記錄、驗收呼叫、insights 與 compare_evaluations 整合、context 查詢。驗證：端到端測試通過。
- [x] 3.5 擴充 `backend/server/pytorch_models.py`：`/workbench/context`、`/workbench/datasets`、`/workbench/training-jobs`（POST／GET／GET id）、`/workbench/evaluations`（POST／GET）、`/workbench/comparison`，沿用 Bearer 驗證與結構化錯誤；更新 `backend/Dockerfile` 複製 `backend/pytorch_workbench/`。驗證：FastAPI 測試（401／400／200／404／Token 關閉開發模式）通過。
- [x] 3.6 新增 `backend/tests/test_pytorch_workbench.py`：資料集切分、AST 拒絕、指標與比較、兩次訓練／驗收／歷史比較端到端、失敗工作錯誤、FastAPI 認證與流程。

## 4. Renderer 工作台模式與設定搬遷

- [x] 4.1 擴充 `pytorch-store.ts`：mode、analysis 快取狀態、編輯 draft／saving／saveError、workbench context、submit／evaluate 狀態、action 與 test reset；失敗保留可讀錯誤、完成後刷新 context。
- [x] 4.2 實作 `PyTorchCodeViewer.tsx` 與 `lib/pytorch-tooltip-position.ts`：tooltip portal（設計意義／用途／PyTorch 解析／API／留意）、懸停游標右方定位並隨水平移動、垂直置於被 hover 行下方（不足時翻轉上方）以確保不遮擋該行、hover／focus／Escape／scroll／resize、移除原生 `title` 重複提示、快取狀態、重新分析、雙擊進入編輯、警告與 API 摘要。驗證：`tests/unit/pytorch-tooltip-position.test.ts` 與 renderer tooltip 定位測試通過。
- [x] 4.3 實作 `PyTorchEditView.tsx`、`PyTorchEditAnalysisPane.tsx` 與 `lib/pytorch-snippets.ts`：透明 textarea 疊層語法高亮（依目前主題、隨輸入即時更新、行號／高亮／textarea 捲動同步）、搜尋式 PyTorch Snippets 面板（14 個片段、分類、空狀態、插入游標／取代選取、多行縮排繼承、Escape 關閉）、即時解析內容由編輯頁 inline aside 移至右側 side pane（點選區塊跳轉行並高亮所選說明，離開編輯恢復模型概要）、未儲存提示、儲存／儲存並返回檢視／取消、Ctrl/Cmd+S、錯誤顯示。驗證：`tests/unit/pytorch-snippets.test.ts`、`tests/unit/pytorch-tooltip-position.test.ts` 與 renderer 編輯器測試通過。
- [x] 4.4 實作 `PyTorchTrainingView.tsx` 與 `PyTorchTrainingHistoryPane.tsx`：後端設定引導、訓練資料集改以 train／validation／保留 test 三張受試者切分卡片版面（人數、受試者晶片、格式與備註）、超參數表單與範圍驗證、交付訓練；訓練歷史（工作數／完成數、重新整理、空狀態、工作卡片、指標與「前往模型驗收」）由 main 移至右側 side pane，離開訓練模式恢復模型概要；active job 輪詢。
- [x] 4.5 實作 `PyTorchAcceptanceView.tsx`：選擇已完成模型與實際資料集、test 受試者預覽、驗收執行、指標卡、混淆矩陣、per-class、歷史排名表、選列查看報告、跨模型研判與建議、失敗紀錄；`PyTorchModule.tsx` 整合四個 role=tab 模式與雙擊流程。
- [x] 4.6 將主題控制搬至「設定 → PyTorch 主題」：`SettingsModule.tsx` 新增主題選擇／VS Code 匯入／錯誤／預覽，`SettingsAside.tsx`／`SettingsSidePane.tsx`／`app-store.ts`／global search 同步，PyTorch main 移除主題控制；更新 `styles.css` 與 `actions`。
- [x] 4.7 更新 `tests/renderer/helpers/mock-mia.ts` 並擴充 `tests/renderer/pytorch.test.tsx`、`tests/renderer/settings.test.tsx`：tooltip hover／focus／cache hit、雙擊編輯與兩次儲存、後端訓練交付與設定引導、驗收與比較報表更新、主題設定搬遷與匯入錯誤。
- [x] 4.8 精簡 PyTorch 工作台資訊呈現：移除 `.pytorch-context-strip`；模型標題中繼資料（名稱／版本／原始碼路徑／所選記錄）由可見 `.pytorch-header-meta` 改為 hover／focus `<h2>PyTorch 模型工作台</h2>` 時的 tooltip；訓練資料集說明段落改為 hover `<h4>訓練資料集（實際 EEG）</h4>` 的 tooltip；可見 `<span>資料集</span>` 移除並改為 hover `<select aria-label="訓練資料集">` 時的 tooltip；同步 CSS 與 renderer 測試。

## 5. 整合、文件與回歸

- [x] 5.1 更新 `docs/pytorch-workbench-runtime.md`（流程、API、環境變數、安全限制、已實作與後續 PyTorch solution 方案）、`docs/pytorch-model-workbench.md`、`models/README.md`、`README.md`、`electron-builder.yml` 與本 change 文件。
- [x] 5.2 執行 `npm run typecheck`、`npm test`、後端 `pytest backend/tests/test_pytorch_models.py backend/tests/test_pytorch_workbench.py backend/tests/test_server.py`、`npm run build` 驗證通過。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 proposal、design、delta specs、tasks 與文件，實際操作 PyTorch 模組：確認 PyTorch 工作台已無「目前工作台狀態」strip、hover／focus 標題「PyTorch 模型工作台」顯示模型版本／原始碼／所選記錄 tooltip、訓練資料集 hover／focus 標題顯示切分說明 tooltip 且 hover 資料集下拉選單顯示「資料集」tooltip、開啟原始碼自動分析並顯示快取狀態、hover 任一程式碼區塊時 tooltip 出現在滑鼠游標右方（靠右邊緣時改放左方）、靠視窗底部時翻轉到該行上方且不遮擋被 hover 的那一行、鍵盤聚焦顯示同一 tooltip、在模型原始碼畫面雙擊原始碼進入編輯、編輯器顯示與目前主題一致的語法高亮且輸入／捲動時同步、PyTorch Snippets 可搜尋並插入／取代選取且更新高亮、即時程式碼解析顯示在右側 side pane 而非編輯頁內且點選可跳行、訓練歷史顯示在右側 side pane 而非 main、訓練資料集以 train／validation／保留 test 卡片呈現、儲存／衝突提示正常、主題控制已位於「設定 → PyTorch 主題」且 PyTorch main 不再顯示、交付後端訓練可看到狀態與歷史、以實際 EEG test 資料驗收後可查看報告／排名／比較研判與建議；確認後才自行勾選本項。
