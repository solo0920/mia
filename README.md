# MIA — Medical Imaging & Analytics Workstation

MIA 是一套以 **Electron + React + TypeScript** 打造的跨平台（Windows / macOS / Linux）桌面工作站，提供：

- **本機 DICOM 檢視**：匯入單一檔案或遞迴資料夾、Study/Series/Instance 分組、灰階／彩色／多幀影像、窗寬窗位（含 DICOM 預設切換、重設、拖曳調整）、完整標籤與序列階層中繼資料。Routine Scalp EEG Waveform（`.9.7.1`）會以原生多通道波形檢視器開啟：可調列高 canvas（預設每列 56px，可拖曳任兩列之間的邊界或使用「通道列高」滑桿同步調整所有通道列高）、每 pixel min/max 包封（不傳整份原始樣本）、通道顯示／隱藏與選取、0.25–60 秒時間視窗與縮放平移、時間位置滑桿、振幅刻度、annotations 線／區塊與事件跳轉、高 DPI 繪製；無 PixelData 的 Waveform 不會誤呼叫影像 renderer，SC 預覽仍以既有影像檢視器顯示。
- **PACS 連線**：DICOMweb（QIDO-RS 查詢、WADO-RS 擷取）與 DIMSE（C-ECHO、C-FIND、C-GET 經暫用本機 C-STORE SCP）設定檔管理、連線測試、查詢、漸進式擷取與共用檢視器。
- **EEG 檢視**：透過 Python + MNE 子程序（JSON Lines over stdio，無網路監聽）讀取 EDF / BDF / BrainVision / EEGLAB / FIF，繪製波形（min/max 包封、高 DPI）、時間軸縮放平移、事件註記、通道可見性與 Welch PSD 頻譜。
- **EEG 異常波形候選搜尋（Phase 1B–1C／Phase 2 5.4–5.8／Phase 3 5.9）**：在 Library 預覽、Library 選擇對話框與 EEG 工作台 `EegViewer` meta 區共用 `EegPatternSearchBar`，提供六種候選搜尋（棘波／尖波、局部 Delta 慢波、廣泛慢波、低電位／平坦候選區段、實驗性 3 Hz 棘-慢波、實驗性爆發-抑制）與參數 profile（高特異度／平衡／高敏感度）／敏感度（0.5–1.5）／候選引擎（heuristic 基準或 PyTorch ranker 實驗性，失敗自動回退）設定；含按鈕數量、實驗性標示、搜尋中／取消、錯誤重試、0 筆與品質警告、結果摘要（`kind · n/N`、時間、通道、持續時間、非機率候選分數、truncated「顯示前 N／共 M 筆」與「載入更多候選」50→500）、候選清單與上一個／下一個同步；波形上方 sticky 箭頭軌與 canvas 搜尋圖層（候選箭頭、持續時間半透明區塊、選取定位線、密集事件分層、DPR／時間窗同步），點擊箭頭／清單／按鈕循環 Top-N 導覽，選取時自動顯示 peak channel、設為 selected 並在事件位於窗外時平移 `t0`；「隱藏搜尋圖層／顯示搜尋圖層」可獨立切換 overlay，切換檔案清除選取且不寫回檔案或 `meta.annotations`。有效門檻、NMS、profile、sensitivity、engine、segmentation 皆納入 `parameters`／`parametersHash` 與快取 key（Phase 1D 授權資料未到位時以合成 baseline 校準）；5.5 支援 Montage／參考電極 metadata 與空間分組（不重算 montage／re-reference）、artifact evidence 僅作 bounded ranking penalty 不刪除候選；5.6 支援提高 Top-N／載入更多；5.7 提供經使用者明確確認的「轉為 Annotation」與 JSON 匯出（canonical JSON、sha256、只寫獨立衍生檔案，`notWrittenToSource: true`，不改原始檔或 annotations）；5.8 對超過 256 MiB snapshot 的大檔自動以 2 秒重疊分段處理（每段 ≤256 MiB、跨段 NMS、worker peak 435.94 MiB、搜尋中 signal p95 9.454 ms）；5.9 以既有候選契約整合 PyTorch 1D-CNN ranker 並附模型／版本 metadata，保留 heuristic baseline 可切換對照；三相波 detector 仍列 backlog 不輸出於第一版。共用 `eeg-store` 快取、fingerprint 升級 re-key 與變更清除提示；結果僅為研究／教學候選圖層，不改振幅刻度、不新增工作台根層頁籤或分析入口。詳細操作、共用狀態與快取、錯誤狀態見 [`docs/eeg-pattern-search.md`](docs/eeg-pattern-search.md)。
- **EEG 工作台**：左側導覽名稱維持「EEG」，主區域提供「檔案檢視」（預設，內含波形檢視／分析工作台切換）與「即時串流」（內建 fixture 重播，持續標示「模擬資料」、非裝置擷取，並顯示串流狀態點）兩個根層頁籤；頁籤狀態不持久化，重新進入一律回到檔案檢視。使用者主動開檔成功後會統一回到檔案檢視並於必要時導向 EEG 模組；資料庫預覽與分析結果載入不觸發此路由。
- **EEG 分析工作台（Analysis Foundation）**：在 EEG 模組的檔案檢視內提供「分析工作台」內層分頁，支援可重現的 `EegAnalysisRecipe`（v1 Filter／Average Reference；v2 additive Resample／Bipolar Reference／Channel Reference／`interpolate_bads`／Wavelet 去噪／Regression 去噪）、人工排除 EEG 通道、Preview（非正式、依 resolved filter 參數計算 padding、`boundary_limited` 提示）、FIFO 正式分析 Job（進度／取消／逾時／重試）、Main 唯一原子發布、衍生雙精度 FIF 與 Run Manifest、治理 provenance／分類繼承、append-only audit、結果載入至既有 Viewer、原始／衍生前後波形比較與衍生 FIF／Manifest 匯出；另整合研究性 **EEG 進階分析工具**（`EegAdvancedPanel`）：Montage 互動編輯器（拖曳電極、reference channels／bipolar pairs、Python 驗證 reference plan 加入 Recipe、匯出 JSON）、ERP／Epochs、TFR 時頻與地形圖、ICA 元件管理（人工勾選排除並預覽清理）、Source Localization（標準 montage 簡化 leadfield 研究預覽）、Causal EEG 前處理預覽、SNIRF 匯出與 `.snirf` fNIRS 讀取摘要、JSON／SVG／PNG 研究報告與波形匯出（來源唯讀）；詳細契約與已知限制見 [`docs/eeg-analysis-foundation.md`](docs/eeg-analysis-foundation.md)。
- **PyTorch 模型工作台**：左側 nav 新增「PyTorch」按鈕；aside 列出 `models/` 下各模型的製作記錄，main 提供四個模式：①原始碼檢視（行號＋語法高亮＋整檔解析，tooltip 顯示設計意義／用途／官方文件 URL，依 SHA-256 快取於 `<userData>/pytorch-analysis-cache/`；可選 loopback 本機 LLM 白話導讀〔AI 生成標示、快取〕；雙擊區塊進入編輯）②編輯（透明 textarea 疊層語法高亮＋主題 token、行號／高亮／輸入捲動同步、PyTorch Snippets 搜尋與縮排插入、即時程式碼解析顯示於右側 side pane、原子儲存與 SHA-256 悲觀鎖）③後端訓練（交付 FastAPI 後端以 AST 白名單＋隔離 worker 訓練，train／validation／reserved test 受試者切分與 train-only 凍結正規化；顯示後端 worker runtime 為本機子程序或 Docker 固定 digest；進階訓練選項 LR scheduler／early stopping／class weight／AMP／gradient accumulation／gradient clipping／`torch.compile` 與 checkpoint 續訓、實際生效狀態）④模型驗收（以實際 EEG test 受試者重算推論，保存歷次報告、混淆矩陣／列正規化矩陣、AUROC／AUPRC／ECE／Brier／ROC 與可靠度圖、排名、跨模型研判與設計建議；A1 門檻政策／人工凍結、四態 Gate 報告、模型卡與治理 audit、研究實驗與消融〔多 seed／subject-wise k-fold／channel ablation／單一超參數掃描 paired t-test＋Holm 校正〕及不可變模型版本生命週期〔candidate→reviewed→promoted→retired，需人工操作者與理由，promoted 需 A1 Gate passed〕；ONNX／TorchScript 匯出 parity、模型大小／CPU-GPU latency／記憶體峰值量測、AdaBN／fine-tune 跨受試者校準、服務分離狀態與 Artifact Registry 治理可於 UI 操作；自動化面板提供逐檔 SHA-256 provenance／golden holdout、品質與 IQR／causal IIR／EA 訓練配方、Dummy→CSP+LDA／Riemann MDM→Champion→Challenger baseline ladder、Cohen's κ／log loss／P10 最差受試者、Fp1/Fp2 遮蔽與 >40 Hz 純雜訊壓力測試、ONNX parity／P99 latency 閘門、本機多階段 HPO 與 SQLite WAL hash-chain 實驗帳本、新資料／漂移重訓觸發、Champion 晉升與安全 reload／rollback）；右側顯示模型概要。語法主題、VS Code 主題匯入與本機 LLM 設定移至「設定 → PyTorch 主題」。細節見 [`docs/pytorch-model-workbench.md`](docs/pytorch-model-workbench.md)、[`docs/pytorch-workbench-runtime.md`](docs/pytorch-workbench-runtime.md) 與 [`models/README.md`](models/README.md)。
- **Docker 容器管理與 EEG Demo 快速啟動**：左側 nav 新增「Docker」鯨魚圖示；aside 列出目前 Docker 容器（狀態、映像、連接埠）與「EEG Demo 服務」快速啟停卡片，main 顯示所選服務詳情（狀態／health／restart policy、映像與 command、網路與 IP、連接埠一鍵開啟、掛載、環境變數 sensitive keys 遮蔽、Labels 與最近日誌自動更新），右側 side pane 顯示容器摘要。Docker 操作由主程序以受驗證容器 ID 呼叫 `docker` CLI（overview／inspect／logs／start／stop／restart，透過 allowlist IPC 傳遞），EEG Demo 啟動優先使用 `eeg_demo/docker-compose.yml`（固定容器名 `mia-eeg-demo`；映像已存在時直接 `compose up -d`，首次才 `--build`），找不到 compose 時 fallback 以既有 `mia-eeg-demo:local` 映像 `docker run`；compose 路徑可用 `MIA_EEG_DEMO_COMPOSE` 或 `MIA_EEG_DEMO_DIR` 覆寫；外部開啟僅允許本機 loopback HTTP(S) 服務網址。
- **遠端 GPU 後端（x570）**：FastAPI + MNE + PyTorch（CUDA 優先、CPU 退回）EEG 頻帶分析服務，Docker Compose GPU 部署；MBP 上的 App 可設定後端 URL 與 API Token、測試連線並於 EEG side pane 執行遠端分析。後端另提供 A2 可解釋性、B1/B2 工具、D 部署 runtime（Parquet 錄製／epoch 重建、EA 校準、熱重載）與 A1 Model Trust 治理 API；ONNX／ONNX Runtime／PyArrow 已納入 `requirements-server.txt`。PyTorch workbench 支援可選固定 digest 容器 worker（`MIA_PYTORCH_WORKER_RUNTIME=docker` + `MIA_PYTORCH_WORKER_IMAGE_DIGEST=sha256:…`，`backend/Dockerfile.worker`），預設 local 子程序以避免 macOS／容器內部署被 Docker 綁死。
- **即時串流 DSP 與推論**：本機 FastAPI 提供 stateful causal DSP session、二進位 packet 與研究性 ONNX 串流推論 session；Electron 主程序代理建立、逐 chunk 處理、二進位解碼與刪除，renderer 串流面板可對最近緩衝執行 DSP 預覽（ready／reset／shape）、寫入後端 Parquet，並在「即時串流」面板由已完成 PyTorch job 取得 ONNX bundle 建立推論工作階段，顯示滑動窗 balanced accuracy／per-class recall／最近預測看板（支援 simulated／manual／none 標註，zero-phase FIR／resample 明示 `offline_window_emulation` 與 warning，不宣稱 parity 或臨床準確度）。LSL 硬體來源 adapter 以可選 `pylsl` 提供，缺少時回報 `PYLSL_UNAVAILABLE` 不影響 fixture 串流。
- **自動更新**：每次 App 啟動時自動靜默檢查更新，有新版本才開啟提示；也可由原生選單「說明 → 檢查更新…」手動檢查。封裝版本預設向 GitHub Releases（`provider: github` 的 `app-update.yml`，正規化為 `https://github.com/<owner>/<repo>/releases/latest/download`）檢查版本、下載目前平台安裝檔、顯示進度與重新啟動提示；仍支援 `MIA_UPDATE_FEED_URL`／對話框自訂 URL 與 x570 `/updates` 自架後備來源；未簽章 macOS 以手動安裝引導處理。
- **工作台版面**：左側 `nav` 圖示列 → 模組 `aside` → `main` → 右側可收合 `side pane`，具可拖曳／鍵盤操作的無障礙分隔線與寬度記憶；`side pane` 每次啟動預設展開（收合僅當次有效）。
- **Chrome DevTools 檢視**：「檢視」選單、右鍵選單 `Inspect Element` / `Reload`、F12 / Ctrl+Shift+I / macOS Cmd+Option+I。
- **OpenSpec 審核**：左側 nav 第一位為「OpenSpec」且啟動預設開啟，可審視 `openspec/changes` 的 tasks／proposal／design／delta specs 與已歸檔變更（文件分頁以 Tasks 為第一且預設顯示）；Markdown 安全渲染、互動任務 checkbox（樂觀鎖寫回；`[使用者驗收]` checkbox 唯讀停用，不可手動點選，由驗收流程自動勾選）、「Apply」一鍵透過 OpenCode 套用所有未完成實作任務後交給使用者人工驗收（不代勾 `[使用者驗收]`），執行中顯示 OpenCode 處理流程 waterfall（階段、span、耗時與 Token 統計）並可即時「取消」中斷 OpenCode、外部變更自動更新與提示、歸檔摘要整理與複製、已歸檔唯讀檢視；全部 tasks 完成且 `openspec validate --strict` 通過後，人工點擊「一鍵歸檔」執行 `openspec archive`。工作區解析順序為 `MIA_OPENSPEC_ROOT`、開發模式專案根目錄、`~/projects/mia`、目前工作目錄。
- **人工驗收**：左側 nav 新增「驗收」按鈕，列出 active 且有待 `[使用者驗收]` 任務的 change；aside 只顯示 change 選擇器與逐項驗收項目清單（不再顯示文件清單），切換 change 自動選取第一個待驗收項目；main 只顯示所選驗收項目的語法高亮／行號檔案內容與說明（無項目／sidecar 缺失或格式錯誤時顯示設定錯誤，不顯示 Proposal／Design 等文件內容或文件驗收進度，也不提供驗收操作），右側資訊面板只顯示目前驗收項目的驗收通過內容（項目、路徑、symbol、行號、檢查重點、狀態與驗收時間）及「驗收通過／取消驗收通過」按鈕（無項目時顯示「未設定」與設定錯誤）；「註記」輸入框依內容自動增高，未觸及右側資訊面板底部前不顯示內部捲軸，到達面板底部後才顯示垂直捲軸；main 顯示驗收項目時按 `Y`（大小寫皆可）可執行與「驗收通過」相同操作並自動跳至下一個尚未通過項目（全部通過則停留；焦點須位於 main 驗收內容區，aside／右側資訊面板／表單焦點／修飾鍵不觸發），按鈕具 `aria-keyshortcuts="Y"` 與快捷鍵提示。每個驗收項目逐項保存通過狀態；全部項目通過時自動勾選 `tasks.md` `[使用者驗收]` 並完成人工驗收，取消任一項目即取消勾選；`[使用者驗收]` checkbox 不可手動點選，僅由驗收流程自動勾選／取消；可「回 OpenSpec」或直接「一鍵歸檔」。驗收項目檔案僅能讀取 sidecar 宣告且位於工作區內的非 symlink 文字檔（拒絕任意路徑、穿越、二進位或過大檔案）；每個具 `[使用者驗收]` 任務的 active change MUST 有有效 `acceptance-locations.json` 且該任務至少對應 1 個驗收項目，sidecar 缺失、格式錯誤、空陣列或任務編號不符時視為設定錯誤：不可進行驗收、不可自動勾選、不可歸檔，且 OpenSpec／驗收模組都會顯示明確阻擋原因；建立 tasks 流程（`openspec/config.yaml` 與 Apply 提示）同步要求在建立／更新 `tasks.md` 時建立或維持 sidecar，Apply 前後也會檢查，缺少時拒絕執行或標示失敗。
- **關於對話框**：原生選單「說明 → 關於 MIA Workstation」（macOS 應用程式選單「關於」亦同）直接開啟模態對話框顯示版本、Electron/Chromium/Node.js、平台/架構與使用者資料目錄，可複製診斷資訊，不切換目前模組。
- **設定與最近項目**：JSON 設定（原子寫入、損毀 `.bak` 復原）、遠端後端設定、EEG 引擎解譯器設定與測試、關於／診斷資訊複製、最近 10 筆開啟來源；設定另含「外部驗證」分類，可選取本機授權評估輸入 JSON 與授權紀錄 JSON、設定匹配容差後執行受治理外部驗證並顯示 per-kind 指標、report SHA-256 與非臨床聲明（不自動下載、不連外）。
- **安全邊界**：`contextIsolation` 啟用、`nodeIntegration` 停用、凍結的 `window.mia` 白名單橋接、嚴格 CSP、外部導航封鎖；所有後端／更新網路請求僅由主程序發起。
- **無頂部標題列與全域搜尋**：不顯示獨立 `<header>`；最上方 36px 頂部列（macOS 為隱藏式標題列可拖曳區）配置全域 fuzzy 搜尋輸入框（`role="combobox"`），可搜尋頁面、設定、功能動作與專案相關文件檔名（`README.md`、`updates/README.md`、`openspec/specs/**/*.md`），支援方向鍵／Enter／Escape 操作；右側面板由最上方右側的小型圖示按鈕收合／展開（參考 VS Code 版面設計，快速鍵 Ctrl/Cmd+B），底部狀態列僅顯示狀態資訊。

本專案以 OpenSpec 規劃與追蹤規格：主規格位於 `openspec/specs/`，變更規劃與歸檔位於 `openspec/changes/`。

## 系統需求

- **Node.js ≥ 22**、npm。
- **Python 3.10+（含 `venv`）**：供本機 EEG 引擎與 FastAPI 後端本機開發使用，需安裝 `mne`、`numpy`（`backend/requirements.txt`）與 `backend/requirements-server.txt`（FastAPI、Uvicorn、PyTorch 等）。未安裝時 App 仍可操作，EEG 引擎／分析工作台顯示「不可用」與安裝指引。EEG 分析（Filter／Average Reference）使用同一 `.venv` 的 MNE／NumPy／SciPy，不新增第三方套件。
- **x570 GPU 後端（選用）**：NVIDIA 驅動、NVIDIA Container Toolkit、Docker Engine 與 Compose v2（用於 `docker compose up`）；或直接在 `.venv` 以 uvicorn 執行。
- **作業系統**：Linux / macOS / Windows（x64 或 arm64）。
- 開發／測試不需要 X 伺服器：E2E 以 Electron 的 `--ozone-platform=headless` 執行，無需 Xvfb。

## 安裝

```bash
npm install

# 建立專案虛擬環境並安裝 EEG 相依套件（Linux / macOS）
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt

# 本機執行遠端後端（FastAPI + MNE + PyTorch）或 pytest 時另安裝：
.venv/bin/pip install -r backend/requirements-server.txt

# Windows（PowerShell）
# py -3 -m venv .venv
# .venv\Scripts\pip install -r backend\requirements.txt
# .venv\Scripts\pip install -r backend\requirements-server.txt
```

> EEG 引擎會依序解析 Python 解譯器：設定頁的 Python 路徑 → 環境變數 `MIA_PYTHON` → 封裝內建 bundled runtime（`MIA_BUNDLED_PYTHON` 或 `<resources>/python/bin/python3`／Windows `python.exe`）→ 專案／工作區 `.venv` → 系統 `PATH` 的 `python3` / `python`。不存在的候選會自動略過；封裝版 dist 前會以 `npm run python:bundle` 準備 bundled runtime（`backend/requirements-bundled.txt`），全部失敗時顯示明確原因與安裝指引。

## 常用指令

| 指令 | 說明 |
| --- | --- |
| `npm run dev` | 以 electron-vite 啟動開發模式（HMR；非封裝模式預設自動開啟 DevTools，設 `MIA_OPEN_DEVTOOLS=0` 可停用）。 |
| `npm run build` | 執行型別檢查並建置主程序、preload、渲染端至 `out/`。 |
| `npm start` | 以建置輸出預覽啟動（`electron-vite preview`）。 |
| `npm run typecheck` | 檢查 `tsconfig.node.json` 與 `tsconfig.web.json`。 |
| `npm test` | 以 Vitest 執行全部單元、元件與整合測試（含真實 `.venv` EEG sidecar、FastAPI 後端整合、DICOM 解析/渲染、本機 mock PACS 伺服器）。 |
| `npm run backend:test` | 以 `.venv/bin/python -m pytest backend/tests -q` 執行 FastAPI 後端與 PyTorch 分析測試（需 `requirements-server.txt`）。 |
| `npm run backend:dev` | 以 `.venv` 在本機啟動 FastAPI 後端（`0.0.0.0:8787`，`--reload`）。 |
| `npm run test:e2e` | 對 `out/` 建置輸出執行真實 Electron 端對端測試（需先 `npm run build`；需 `.venv` 與 backend pytest 相依）。 |
| `npm run test:integration:cstore` | 明確 opt-in 的獨立 Demo Orthanc C-STORE 協定展示測試（使用 `docker-compose.demo-cstore.yml` 與獨立暫存 project／volumes；不屬於預設測試或治理匯入流程）。 |
| `npm run docker:up` | 在 x570 以 Docker Compose 建置並啟動 GPU 後端（背景）。 |
| `npm run docker:dev` | 以開發 override（原始碼掛載、`--reload`）啟動後端容器（前景）。 |
| `npm run docker:down` / `docker:logs` | 停止並移除容器／查看後端日誌。 |
| `npm run fixtures:dicom` | 產生 DICOM 測試檔至 `tests/fixtures/dicom/`。 |
| `npm run fixtures:eeg` | 以 `.venv` + MNE 產生 EEG 測試檔至 `tests/fixtures/eeg/`。 |
| `npm run python:bundle` | 以 `scripts/prepare-bundled-python.sh` 準備 `build/bundled-python` 內建 Python runtime 並安裝 `backend/requirements-bundled.txt`（`MIA_FORCE_BUNDLE_PYTHON=1` 可強制重建）。 |
| `npm run package` | 先準備 bundled Python runtime，建置並使用 electron-builder 產生目前平台未封裝目錄（`dist/<platform>-unpacked/`）。 |
| `npm run dist:mac` / `dist:win` / `dist:linux` | 建置並產生各平台安裝檔（dmg/zip、NSIS、AppImage/deb）。 |
| `npm run dist:mac:x64` / `dist:mac:arm64` | 指定 macOS 架構產出 dmg/zip。 |
| `npm run release:mac` / `release:mac:arm64` / `release:win` / `release:linux` | 以 `electron-builder.release.yml`（GitHub publish provider）產出安裝檔與 `latest*.yml` 更新中繼資料；只建置不發佈（`--publish never`），GitHub Release 由 workflow 以 `gh` CLI 發佈。 |

## 遠端 GPU 後端（x570）與 Docker 開發

架構：MBP 上的 Electron App 由**主程序**呼叫 x570 的 FastAPI 後端；渲染端不直接連網，CSP 維持 `connect-src 'self'`。API Token 以 Electron `safeStorage` 加密儲存在 `<userData>/mia-backend.json`，僅主程序解密使用。

### 後端服務（`backend/server/`）

- `GET /health`（公開）：回傳 `status`、`service`、`version`、`pythonVersion`、`mneVersion`、`torchVersion`、`cudaAvailable`、`deviceName`、`device`。
- `POST /api/v1/eeg/analyze`（multipart：`file` 主檔；BrainVision 可附 `companions` 的 `.eeg`/`.vmrk`）：以 MNE 讀取、PyTorch 張量計算 Welch PSD 與 delta/theta/alpha/beta/gamma 絕對（µV²）／相對頻帶功率及主頻率；回傳 `file`、`engine`（`torch-welch-bandpower`、裝置、PyTorch/MNE 版本）、`channels`、`elapsedMs`。
- **PyTorch 工作台 runtime**：`GET /api/v1/pytorch/models*` 唯讀模型目錄；`/api/v1/pytorch/workbench/context`、`POST/GET .../training-jobs`（含 `/resume` 續訓、`/export` ONNX／TorchScript parity、`/benchmark`、`/adapt` AdaBN／fine-tune、`/inference-bundle`）、`POST/GET .../evaluations`、`POST/GET .../experiments`（多 seed／subject-wise k-fold／channel ablation／單一超參數 sweep paired 統計）、`GET .../comparison`；`/api/v1/pytorch/workbench/automation/*` 提供 provenance／holdout 鎖、品質檢查、多階段 HPO、golden holdout 自動化評測與閘門、Champion 晉升、安全 reload／rollback、重訓觸發與 context（路徑依 training／evaluation／shared 角色分類）；`/api/v1/model-trust/*` 提供 A1 Gate／門檻政策／模型卡／audit、`/lifecycle/versions` 不可變模型版本生命週期（candidate→reviewed→promoted→retired，promoted 需 passed Gate）與 `/artifacts` 不可變 Artifact Registry；`/api/v1/service/status` 顯示角色／token 設定布林（伺服器角色分離以 `MIA_BACKEND_SERVICE_ROLE=training|evaluation` 與 scoped `MIA_TRAINING_SERVICE_TOKEN`／`MIA_EVALUATION_SERVICE_TOKEN` opt-in，預設 `all`）。狀態保存於資料根目錄 `pytorch-workbench/state.json`／`pytorch-workbench/automation/`（provenance、holdout、hpo、evaluations、promotions、deployment、quality、triggers、ledger SQLite WAL）／`model-lifecycle/`／`model-registry/artifacts/`，訓練／驗收／實驗／自動化評測由 AST 白名單檢查後的獨立 worker 子程序或可選固定 digest Docker 容器執行；所有自動化功能與 gate 均屬研究用途，正式 A1 Gate 維持 `not_executed`、threshold policy `provisional`、外部驗證 `blocked`，完整流程與限制見 [`docs/pytorch-workbench-runtime.md`](docs/pytorch-workbench-runtime.md)。
- 環境變數（皆於請求時讀取）：

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `MIA_BACKEND_API_TOKEN` | 空（不驗證） | 非空時 `/api/v1/*` 需 `Authorization: Bearer <token>`；`/health` 維持公開。 |
| `MIA_BACKEND_PORT` / `MIA_BACKEND_HOST` | `8787` / `0.0.0.0` | 本機／容器監聽位址。 |
| `MIA_BACKEND_MAX_UPLOAD_MB` | `200` | 單次上傳總大小上限（超過回 413）。 |
| `MIA_BACKEND_DEVICE` | `auto` | `auto`（有 CUDA 用 `cuda:0`，否則 CPU）、`cpu`、`cuda`（無 CUDA 時仍退回 CPU）。 |
| `MIA_BACKEND_MAX_ANALYZE_SECONDS` | `600` | 最長分析秒數（支援的錄製可更長）。 |
| `MIA_BACKEND_MAX_CHANNELS` | `64` | 最多分析通道數。 |

### x570 以 Docker Compose 部署（GPU）

若尚未安裝 Docker，可先執行安裝腳本（Docker CE 官方 apt 來源、Compose plugin、Buildx、NVIDIA Container Toolkit，並設定 NVIDIA Docker runtime 與驗證 GPU 容器）：

```bash
sudo bash scripts/install-docker-x570.sh
```

```bash
# x570：先確認 NVIDIA Container Toolkit 可用（docker run --rm --gpus all ... 可通過）
cat > .env <<'EOF'
MIA_BACKEND_API_TOKEN=replace-with-a-long-random-token
MIA_BACKEND_PORT=8787
MIA_BACKEND_MAX_UPLOAD_MB=200
MIA_BACKEND_DEVICE=auto
# 建議只綁 Tailscale 介面或 127.0.0.1（透過 SSH tunnel）：
# MIA_BACKEND_BIND=127.0.0.1
EOF

docker compose up -d --build
docker compose ps                        # 等待 healthy（PyTorch 首次 import 較慢，start_period 40s）
curl http://127.0.0.1:8787/health
docker compose logs -f backend
```

- 容器映像：`backend/Dockerfile` 以 `pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime` 為基底、安裝 `backend/requirements-server.txt`、非 root 使用者 `mia`、內建 Python urllib healthcheck。`docker-compose.yml` 保留 NVIDIA GPU（`deploy.resources.reservations.devices`）、資料 volume `mia-data:/data`、`restart: unless-stopped` 與可設定的綁定位址／port。
-  Docker 開發模式（x570 上直接改 `backend/server` 原始碼，容器以 `uvicorn --reload` 重新載入）：

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

- 本機（不經 Docker）開發：`npm run backend:dev`（使用 `.venv/bin/uvicorn`）。
- 注意：目前開發主機若尚未安裝 Docker CLI，`docker compose` 指令需在安裝 Docker 的 x570 上執行；本專案已以 `tests/unit/docker-config.test.ts` 靜態驗證 Dockerfile／Compose 設定，並以 `.venv` 實際啟動同一個 FastAPI app 進行整合與 E2E 測試。

### App 端設定與 EEG 遠端分析

1. **設定 → 遠端後端**：填入 Backend URL（例如 `http://x570:8787` 或 Tailscale IP `http://100.x.y.z:8787`）與 API Token，選「儲存」；「測試連線」會呼叫 `/health` 並顯示延遲、PyTorch/MNE/Python 版本、CUDA 是否可用與裝置名稱。Token 欄位留空可保留既有 Token，亦可勾選「清除已儲存的 Token」。
2. **EEG 模組**：載入檔案後於 side pane 的「遠端 GPU 分析」按「執行遠端分析」。主程序會上傳檔案（BrainVision 自動附帶同目錄 `.eeg`/`.vmrk`；EEGLAB `.set` 附帶 `.fdt`）並顯示引擎裝置、耗時、分析長度與每通道主頻率及 δ/θ/α/β/γ 相對比例。未設定後端時提供「前往設定」引導；分析失敗（401、網路、422）不影響本機波形、PSD 與時間軸操作。
3. 後端 v1 為頻譜分析（非臨床診斷模型）；模型上傳、DICOM 影像 AI 推論與模型版本管理列為後續擴充。

### 建議的 x570 網路安全設定

- **Tailscale（建議）**：x570 與 MBP 加入同一 tailnet，於 App 設定 `http://<x570-tailscale-ip>:8787`。可限制只允許 MBP 連線 8787：`sudo ufw allow in on tailscale0 to any port 8787 proto tcp`。
- **SSH tunnel**：`ssh -N -L 8787:127.0.0.1:8787 user@x570`，App URL 設 `http://127.0.0.1:8787`。
- **不要**把 8787 直接映射到公網；若需外部存取，請設定 `MIA_BACKEND_API_TOKEN` 並在 x570 前加 HTTPS 反向代理（Caddy／Nginx）或僅限 Tailscale ACL。

## Dataset Governance 與 DICOM Privacy Inspection

- 唯一授權閘門位於 Python `backend/governance/`（`verify_and_gate()`）；下載、訓練、Demo、Orthanc 匯入與遠端傳輸預設拒絕，manifest／approval／license snapshot hash 與檔案 actual SHA-256 皆會重驗。
- DICOM Privacy Inspection（`python -m backend.governance privacy-check <file>`）檢查 patient identifying tags、private tags、Structured Report／附加物件與 burned-in text（本機 OCR 未安裝或無法執行一律 `manual_review`）。結果分 `pass`／`manual_review`／`fail`；`manual_review` 需寫入人工審查紀錄後才可匯入，`fail` 一律拒絕。
- **通過指定自動檢查，非去識別化保證**：此檢查僅為輔助過濾，T1 公開資料重點是異常偵測，並非重新去識別化或匿名化保證；介面亦顯示相同提示。
- T0 合成隱私測試 fixture：`npm run fixtures:privacy` 產生 `tests/fixtures/dicom-privacy/`（含測試用 PatientName、PatientID、private tags、模擬 burned-in text、Structured Report 與乾淨對照組），對應測試為 `backend/tests/test_privacy_inspection.py`。
- EEGMMIDB（T1，PhysioNet 1.0.0，ODC-By-1.0）manifest／approval／license snapshot 位於 `datasets/`，下載經 `python -m backend.governance materialize eegmmidb --version 1.0.0`；EEG baseline 訓練入口為 `scripts/datasets/train_eeg_baseline.py`（呼叫 gate 並重驗檔案 actual hash，MNE 前處理＋EEGNet＋固定 seed subject-wise k-fold，lineage 與 checkpoint hash 保存於 runtime `models/`）。UI 顯示 license、attribution、使用紀錄與「非臨床診斷用途；不宣稱情緒辨識能力」提示。
- IDC 小型 CC BY collection：`scripts/datasets/idc_collection.py manifest` 以官方 `idc-index` 建立 series 層級 manifest（記錄 `idc_index_version`、逐 series license 過濾，排除 CC BY-NC／未知）；`preview`／`download --dry-run` 顯示授權與義務，`download --yes` 經 gate 下載至 runtime 目錄（需 `uv pip install -r backend/requirements-datasets.txt`）。目前示範 collection 為 `qin_pet_phantom`（44 個 CC BY 3.0 series）。
- OpenNeuro CC0 小型 BIDS EEG：`scripts/datasets/openneuro_dataset.py manifest` 透過官方 GraphQL 確認 snapshot tag/hexsha、dataset_description.json 的 License=CC0 與無 DUA 標記後，更新 manifest 與 license snapshot；`preview` 顯示 snapshot／授權／義務，`download --yes` 經 gate 下載。目前示範為 `ds003805` snapshot `1.0.0`（CC0，12 檔）。
- Remote Transfer（x570 獨立資料出口）：預設所有資料拒絕，需 `approved_for.remote_transfer=true`、license 允許、目的地列於 `MIA_REMOTE_TRANSFER_ALLOWLIST`（例如 `x570`），且 T2/T3／DUA 資料一律拒絕；`python -m backend.governance transfer <dataset> --version <v> --destination x570 --endpoint <url>` 先 gate＋actual hash 重驗，暫存檔以 hash 命名並於傳輸後刪除，audit 不記錄病患識別資訊；x570 `/api/v1/eeg/analyze` 可用 `MIA_REQUIRE_REMOTE_TRANSFER_GATE=true` 強制檢查 `X-MIA-Dataset-Id`／`X-MIA-Dataset-Version`／`X-MIA-Request-Id`／`X-MIA-Destination`。
- 本機安全 Demo Orthanc：固定 compose project `mia-demo`，`up.sh`／`seed.sh`／`verify.sh`／`stop.sh`／`reset.sh` 與 `t0-pacs-demo@1.0.0` 的完整操作、C-STORE 預設關閉、reset 範圍與限制請見下方「[本機 T0 PACS Demo](#本機-t0-pacs-demo固定-compose-project-mia-demo)」。
- UI 預設位置：runtime 資料根目錄為 `<workspace>/var/mia-data`（可用 `MIA_DATA_ROOT` 覆寫），manifest／approval／license snapshot 位於 `datasets/`，T0 合成 EEG 範例為 `var/mia-data/raw/t0-synthetic-demo/1.0.0/eeg/synthetic_t0.edf`。「設定 → 資料集」會顯示上述路徑並可開啟 Finder；PACS 空狀態提供「建立本機 Orthanc 設定」預填 `http://127.0.0.1:8042/dicom-web/`、Basic Auth 與使用者名稱 `orthanc`（不預填密碼）；EEG 空狀態提供「載入 T0 合成 EEG」捷徑與「從資料庫選擇」大型選擇對話框（上方以資料來源／種類按鈕 chips 篩選；下方左側列出每個項目、右側預覽相關資料；選取 EEG 直接載入、DICOM 匯入後切換至 DICOM 模組、其他資料切換至資料庫模組）。

### 本機 T0 PACS Demo（固定 compose project `mia-demo`）

需求：Docker Engine + Compose v2，以及含 pydicom 的 `.venv`（`backend/requirements-server.txt`）。

第一次啟動：

```bash
scripts/demo/up.sh
```

- `up.sh` 固定使用 `docker compose -p mia-demo -f docker-compose.demo.yml`，只啟動 `orthanc`、等待 healthcheck 後呼叫 `seed.sh`，不啟動 backend。
- `.env` 不存在且沒有既有 `mia-demo` Orthanc volume／container 時，會以密碼學隨機來源產生 `ORTHANC_PASSWORD` 與 `MIA_BACKEND_API_TOKEN`、建立權限 `0600` 的 `.env`，且 stdout／log 不輸出秘密。
- `.env` 已存在時不覆寫；權限非 `0600`、缺必要變數或含弱值（如 `dev-token`）時會拒絕啟動。若 `.env` 不存在但偵測到既有 `mia-demo` Orthanc volume／container，`up.sh` 會以非 0 結束並提示還原 `.env` 或先執行 `scripts/demo/reset.sh --yes`，不會自動產生可能不一致的新憑證或刪除 volume。

| 指令 | 說明 |
| --- | --- |
| `scripts/demo/up.sh` | 建立／驗證 `.env`、啟動固定 `mia-demo` 的 Orthanc、等待 healthcheck、執行 seed，最後輸出不含密碼的連線資訊。 |
| `scripts/demo/seed.sh` | 冪等 seed `t0-pacs-demo@1.0.0`：必要時 materialize，或重驗既有 raw／lockfile；先以 SOP Instance UID 查詢 Orthanc，已存在且下載 SHA-256 相同則略過；相同 UID 但內容不同立即失敗、不覆蓋、不繼續；缺少者才透過 `scripts/datasets/import_orthanc.py` 的治理閘門與 Privacy Inspection 匯入；完成後核對 3 Studies／5 Series／53 Instances。第二次執行應回報 `0 imported / 53 skipped`。 |
| `scripts/demo/verify.sh` | 檢查 `.env` 權限與必要變數、匿名 HTTP／DICOMweb 401、認證 `/system`、以 manifest 逐資料集驗證 QIDO Study／Series／Instance 集合（`t0-pacs-demo` 仍核對 3／5／53 baseline，另可與衍生 EEG-DICOM 共存）、WADO-RS 擷取解析、DIMSE C-ECHO／C-FIND／C-GET、預設 C-STORE 拒絕且不新增 Instance、假 PHI fixture `privacy-check` 為 `fail`，以及 audit 治理／隱私事件與 `orthanc_import_completed`／`sop_instance_uid`／provenance 欄位；若衍生 EEG-DICOM 已 materialize 也會執行 local／pacs Round-trip。 |
| `scripts/demo/verify-eeg-dicom.sh` | 可重現的衍生 EEG-DICOM 驗證入口：要求 `.env`、本機 Orthanc 與已匯入的 `eegmmidb-s001r04-dicom@1.0.0`（缺少任一項以非 0 結束且不輸出秘密／PHI），執行 QIDO／audit 驗證、local 與 WADO-RS PACS Round-trip 下載解碼比對，以及 EEG DICOMweb／DIMSE 整合測試。 |
| `scripts/demo/stop.sh` | 停止 `mia-demo` containers，保留 named volumes 與資料。 |
| `scripts/demo/reset.sh [--yes]` | 先列出將刪除的容器／網路／Orthanc PACS volume 與絕對路徑；互動模式要求確認，非互動模式必須加 `--yes`；只清 `mia-demo` project 的容器／網路與 Orthanc PACS volume，以及 `t0-pacs-demo@1.0.0` 的 raw／lockfile／quarantine。保留 audit 歷史、其他資料集、manifest／approval／license snapshot、`.env` 與 App PACS 設定；不使用 `docker volume prune`。 |
| `scripts/demo/manual-review-demo.sh` | 在暫存 workspace／data root 展示 `PRIVACY_MANUAL_REVIEW_REQUIRED` → `record-privacy-review` → 匯入前檢核與隔離匯入成功；不改 tracked approval、正式 raw／lockfile／audit 或正式 Orthanc。 |
| `npm run test:integration:cstore` | 以獨立暫存 project／volumes 與 `docker-compose.demo-cstore.yml` 執行 C-STORE 成功展示；預設測試與預設 Demo 流程都不載入此 override。 |

**資料集與治理語義**

- `t0-pacs-demo@1.0.0` 由離線 deterministic T0 generator 產生：3 Studies（`MIA DEMO CT CHEST` 40 張、`MIA DEMO MR BRAIN` T1／T2／FLAIR 各 4 張、`MIA DEMO CR CHEST` 1 張）、5 Series、53 Instances；固定 UID 根為 `1.2.826.0.1.3680043.8.498.700`，檔案 SHA-256 由 golden 測試鎖定。
- 所有檔案使用 `PatientID=ANONYMOUS`、`PatientName` 空值（標準 Type 2，不留識別值）、`PatientSex=O`；不加入其他 identifying tags、private tags、Structured Report 或 `BurnedInAnnotation=YES`。
- 未安裝 Tesseract（也不安裝）時每張影像的 Privacy Inspection 為 `manual_review` 並帶 `OCR_UNAVAILABLE`，不會被標示成 `privacy_inspection_passed`／`pass`。軌跡控管的 approval 預載 53 筆對應實際檔案 SHA-256 的 `manual_review_accepted` review（固定 `reviewed_at`），代表已完成人工審查紀錄；`fail` 永遠不可用人工審查放行。baseline materialize／seed 不會改寫 tracked approval。
- 假 PHI fixture `tests/fixtures/dicom-privacy/privacy_patient_tags.dcm` 僅用於拒絕展示：`privacy-check` 會回 `fail` 與 `PATIENT_IDENTIFYING_TAGS`，不會列入任何 approved dataset，也不會 materialize 到正式 raw。
- 單檔手動匯入仍可使用 `ORTHANC_PASSWORD=... .venv/bin/python scripts/datasets/import_orthanc.py t0-pacs-demo --version 1.0.0 --path <manifest-relative-path>`；它會先執行 gate 與 Privacy Inspection，再以認證的本機 POST `/instances` 匯入（腳本不使用 STOW-RS）。一般 Demo 流程請直接使用 `scripts/demo/up.sh`／`seed.sh`。

**預設寫入策略與 opt-in C-STORE**

- 預設 `docker-compose.demo.yml` 只綁 `127.0.0.1`、Orthanc 啟用 Basic Auth、停用 DICOMweb STOW-RS，並設 `ORTHANC__DICOM_ALWAYS_ALLOW_STORE=false`（不設定可寫入 modality）。C-ECHO／C-FIND／C-GET 與 DICOMweb QIDO-RS／WADO-RS 維持可用；預設 C-STORE 會被拒絕（Orthanc 26.12.0 於 association 接受 C-STORE-RQ 後回 A-ABORT）且不會新增 Instance。
- `docker-compose.demo-cstore.yml` 是獨立、明確 opt-in 的 override，僅供 C-STORE 協定展示，不納入治理匯入路徑或治理強制力主張；預設腳本與 `npm test` 不會載入它。要實際驗證成功 C-STORE 請執行 `npm run test:integration:cstore`（使用獨立暫存 project／volumes，不影響固定 `mia-demo` stack）。
- 匯入完成與失敗的 audit 事件沿用既有 snake_case 名稱並分開記錄：治理／隱私事件（如 `privacy_inspection_manual_review_required`、`privacy_inspection_manual_review_accepted`、`privacy_manual_review_recorded`）與 PACS 寫入事件（`orthanc_import_completed`／`orthanc_import_failed`）。`orthanc_import_completed` 僅在 HTTP 成功後寫入，包含資料集版本、相對路徑、檔案 SHA-256、`sop_instance_uid`、`orthanc_instance_id`、HTTP 狀態與 timestamp。reset 保留 audit 目錄，因此歷史可追溯。

**治理邊界與已知限制**

- **流程治理**：`import_orthanc.py`／`seed.sh` 在匯入前先執行 Manifest／Approval／license gate、lockfile checksum 重驗與 DICOM Privacy Inspection；`fail` 與未完成 review 的 `manual_review` 會在送出 HTTP 前被阻擋。這不代表網路層強制。
- **網路控制**：loopback 綁定、Orthanc Basic Auth、STOW-RS 關閉、DIMSE C-STORE 預設關閉與獨立 demo volumes 用於降低暴露面。持有 Orthanc 密碼的人仍可直接呼叫 `POST http://127.0.0.1:8042/instances` 繞過流程治理；Phase 1 未實作 proxy 或讀寫分權，請勿將 8042／4242 暴露到非 loopback。Privacy Inspection 通過或完成人工審查不等於去識別化保證。

**App 手動連線（DICOMweb／DIMSE）**

- 在 App 的 PACS 設定使用「建立本機 Orthanc 設定」或手動建立 DICOMweb 設定檔：Base URL `http://127.0.0.1:8042/dicom-web/`、Basic Auth、使用者名稱 `orthanc`，密碼由使用者自行從 `.env` 的 `ORTHANC_PASSWORD` 讀取後輸入；App 不預填密碼且不記錄秘密。
- DIMSE 設定檔：Host `127.0.0.1`、Port `4242`、Called AE `MIA_DEMO`、Calling AE `MIA-SCU`（或 App 預設值）。
- 以 Patient ID `ANONYMOUS` 查詢應看到 3 個 Study（以 StudyDate、modality 與展開後的 SeriesDescription 區分；Orthanc QIDO 預設未回傳 StudyDescription 時該欄可能顯示未知，擷取後中繼資料可看到完整 StudyDescription）；展開可見 5 個 Series、53 個 Instance，擷取後可在共用 DICOM Viewer 開啟 64×64 16-bit 影像。執行 `scripts/demo/stop.sh` 後按「測試連線」應顯示明確的無法連線錯誤且不崩潰、不洩漏秘密；重新執行 `scripts/demo/up.sh` 後可恢復。

### EEG DICOM（Routine Scalp EEG Waveform ＋ SC 預覽）

第一階段以 `eegmmidb@1.0.0` 的 `S001/S001R04.edf` 產生衍生資料集 `eegmmidb-s001r04-dicom@1.0.0`（同一 Study 的 Routine Scalp EEG Waveform `.9.7.1` 與 13 frames Multi-frame Grayscale Byte SC 預覽 `.1.1.7.2`）。轉換器細節見 [`docs/eeg-dicom-conversion.md`](docs/eeg-dicom-conversion.md)，治理、隱私與匯入紀錄見 [`docs/eeg-dicom-governance.md`](docs/eeg-dicom-governance.md)。

1. **Materialize 衍生資料集**（需要來源 `eegmmidb@1.0.0` 已 materialize）：
   ```bash
   .venv/bin/python -m backend.governance materialize eegmmidb-s001r04-dicom --version 1.0.0
   ```
   會先驗證來源 gate／raw／lockfile／SHA-256，再以固定 converter 版本產生輸出、核對 manifest hash、atomic 寫入 raw／lockfile 並記錄 audit。
2. **治理匯入本機 Orthanc**（認證 REST `/instances`，不使用 STOW-RS；先做 Privacy Inspection）：
   ```bash
   scripts/demo/seed.sh --dataset-id eegmmidb-s001r04-dicom --version 1.0.0
   ```
   再次執行會回報 `imported=0 / skipped=2`；與 `t0-pacs-demo` 共存時 Orthanc 總計 4 Studies／7 Series／55 Instances，各自 manifest 驗證互不干擾。
3. **可重現驗證**：
   ```bash
   scripts/demo/verify-eeg-dicom.sh    # 需 .env、Orthanc、已匯入 EEG 資料集
   scripts/demo/verify.sh              # t0 baseline 與所有已 materialize 資料集
   .venv/bin/python scripts/datasets/verify_eeg_dicom.py --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode local
   .venv/bin/python scripts/datasets/verify_eeg_dicom.py --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode pacs
   ```
   Round-trip 要求 64 channels × 20,000 digital samples 誤差 0、physical µV 在 DS 精度容忍內、30 個 annotations 逐項一致；PACS 模式以 WADO-RS（multipart 解析）下載並核對 SHA-256／UID 後解碼比對，損毀或截斷回應會非 0 失敗。
4. **App 內查詢與擷取**：
   - PACS 設定使用本機 Orthanc DICOMweb（`http://127.0.0.1:8042/dicom-web/`）。
   - 查詢表單 Modality 輸入 `EEG`（送出 QIDO `ModalitiesInStudy=EEG` 並相容 `Modality=EEG`）；展開 Study 可見兩個 Series：Routine Scalp EEG（Modality `EEG`）與 EEG Preview (Non-Diagnostic)（Modality `OT`）。
   - 擷取 Waveform Series：App 以原生 DICOM Waveform Viewer 開啟，顯示可調列高的多通道波形（64 channels、160 Hz、125 秒、30 annotations，預設每列 56px）；主程序依 transfer syntax 解碼並以每 instance 快取解碼結果，renderer 只透過 envelope API 取得所選 channel 與時間範圍的每 pixel min/max。工具列可調視窗長度（0.25–60 秒）、縮放、開頭／結尾、時間位置滑桿、左右平移、振幅刻度、通道列高（28–180px 滑桿）與 annotation 跳轉；畫布可拖曳平移，拖曳任兩列之間的邊界可同步調整所有通道列高（游標顯示 `ns-resize`），聚焦後支援 `←`/`→`、`+`/`-`、`Home`/`End`；通道面板可顯示／隱藏／選取通道並檢視 sensitivity／baseline／unit。側欄同時提供完整 DICOM 標籤與 channel descriptor／annotations；不會誤呼叫影像 renderer。
   - 擷取 SC Preview Series：走既有共用 DICOM Viewer，可看到 13 frames 並以幀滑桿／上一幀／下一幀／方向鍵切換至第 13 幀（120–125 秒，右側留白不拉伸；`BurnedInAnnotation=NO`，無燒入文字）。
5. **DIMSE 邊界**：C-FIND 可查詢 EEG Study／Series／Instances；對包含 Routine Scalp EEG Waveform `.9.7.1` 的 Study／Series 啟動 C-GET 時，App 會明確回報不支援並提示改用 DICOMweb QIDO／WADO-RS，且不開啟本機 C-STORE port；SC Preview `.1.1.7.2` 的 C-GET 仍可用。
6. **限制**：Waveform viewer 以 min/max 包封繪製，適合巨觀檢視與時間定位，非診斷級逐點量測工具（無量測游標、電極拓樸圖、濾波／重參考；進階分析請用 EEG 模組）；只轉換 EDF（BDF／EEGLAB 為擴充介面，見轉換器文件）；未執行外部 IOD 驗證（`dciodvfy` 不可取得）；未批次轉換全部 60 個 EEGMMIDB 檔；STOW-RS 與預設 DIMSE C-STORE 維持關閉。

## MBP 本地開發流程（主要開發環境）

專案原始碼以 GitHub `solo0920/mia` 與 MBP 的 `~/projects/mia` 為準；x570 僅保留為 GPU 後端執行環境（`.env`、`updates/` 與部屬用 backend/compose）。在 MBP 第一次建立或更新環境：

```bash
cd ~/projects
# 若是舊的工作目錄，先備份（保留 .venv 與 .env 後可刪除備份）
mv mia "mia.backup-$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
git clone https://github.com/solo0920/mia.git mia
cd mia
npm ci
```

- 本地建置 macOS App（**建議直接執行 `dist/mac-arm64/MIA Workstation.app`，不需安裝到 `/Applications`**）：`npm run dist:mac:arm64`，只更新 `dist/` 內的 App、DMG 與 ZIP。若確實需要安裝到 `/Applications`：`npm run install:mac`（等同 `bash scripts/install-local-mac.sh`，會移除 `dist/mac-arm64` 舊副本避免 LaunchServices 重複）。
- 部署後端到 x570（rsync `backend/` 與 compose 檔後以 SSH 執行 `docker compose up -d --build`；需 MBP 能以 SSH 連線 `solo@100.67.216.108`）：`npm run deploy:backend:x570`（可用 `X570_HOST`、`X570_USER`、`X570_REMOTE_DIR` 覆寫）
- x570 上的 `.env` 與 `updates/` 不會被同步覆蓋；舊版 App 更新來源仍由 `updates/` 提供。

## 在 MBP（macOS）上部署 App

1. 在 MBP 安裝 Node.js 22 與 npm（建議透過 nvm／Homebrew）；於專案目錄執行：

   ```bash
   npm ci
   # 若要在 MBP 離線使用本機 EEG 檢視（非必須，若只用遠端後端分析仍建議）：
   python3 -m venv .venv
   .venv/bin/pip install -r backend/requirements.txt
   ```

2. 打包 macOS App（需在 macOS 主機上執行）：

   ```bash
   npm run dist:mac           # 依目前架構（Apple Silicon 或 Intel）
   npm run dist:mac:arm64     # 指定 Apple Silicon
   npm run dist:mac:x64       # 指定 Intel
   ```

   產出位於 `dist/`：`MIA-Workstation-<version>-<arch>.dmg` 與 `.zip`（electron-builder mac target 為 dmg + zip）。DMG 安裝視窗使用 `build/background.png`（540×220），App 圖示與 Applications 連結位於 y=92、水平對稱，上方留白約 52px。由於這是未簽章（ad-hoc，`mac.identity: "-"`）版本，未提供 Developer ID 憑證時 electron-builder 會以 ad-hoc 簽署整個 App 與巢狀 framework（含 allow-jit、allow-unsigned-executable-memory、disable-library-validation entitlements），避免 Apple Silicon 出現「app has been modified or damaged」：
   - 安裝／開啟 dmg 後將 App 拖到「應用程式」，出現提示選「替換」；首次開啟若被 Gatekeeper 阻擋，於 Finder 對 App 按右鍵「打開」，或執行 `xattr -dr com.apple.quarantine "/Applications/MIA Workstation.app"`。
   - .zip 可用於解壓縮替換（亦為自動更新 feed 的 mac 產物）。

3. **Developer ID 簽章與公證（選用，未來啟用 macOS 自動更新時需要）**：準備 Apple Developer ID Application 憑證與公證金鑰，於環境設定 `CSC_LINK`、`CSC_KEY_PASSWORD`，以及 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 後再執行 `npm run dist:mac`。electron-builder 會簽章並公證；簽章後的 App 才會在更新流程中被判斷為可使用 electron-updater 自動安裝。

4. 在 MBP 開啟 App：
   - 「設定 → 遠端後端」填入 x570 的 URL（Tailscale IP 或區網 IP）與 `MIA_BACKEND_API_TOKEN`，儲存並「測試連線」。
   - 切到 EEG 載入檔案後執行「遠端分析」。
   - 更新：封裝版本（`resources/app-update.yml` 為 `provider: github`）預設向 GitHub Releases 檢查，不需另外設定更新 URL。舊版 App（0.1.0 或未含 GitHub 來源解析）請先從 GitHub Releases 頁面手動下載新版安裝一次；若當時在更新對話框填過 `http://100.67.216.108:8787/updates`，升級後封裝 GitHub 來源會自動忽略這個舊 `<後端>/updates` 設定（見下節）。

## 自動更新（GitHub Releases）

- **啟動時自動提示**：App 每次啟動完成 hydration 後會靜默檢查一次更新；**只有發現較新版本**才會自動開啟更新對話框顯示「發現新版本」與「立即更新／稍後」。已是最新版本、未設定來源或網路失敗時不開啟任何對話框、不干擾操作；若靜默檢查進行中手動點選單，對話框會立即開啟並顯示結果。
- **操作**：原生選單 **說明 → 檢查更新…**（macOS／Windows／Linux 皆有）。主程序向更新來源檢查版本，App 開啟「檢查更新」對話框：
  - 已是最新版本：顯示「已是最新版本」與目前版本。
  - 有新版本：顯示版本、更新重點與「立即更新」。
  - 下載中：顯示進度列與已下載／總位元組；可關閉對話框背景下載。
  - 下載完成：提示重新啟動；未簽章 macOS／非 AppImage／未封裝環境顯示手動引導與「開啟下載位置（Finder）」、「重新啟動」。
  - 錯誤：顯示可讀原因與重試；未設定更新來源時可直接在對話框輸入更新來源 URL 後「儲存並檢查」。
- **更新來源設定優先順序**：環境變數 `MIA_UPDATE_FEED_URL`（唯讀）→ `<userData>/mia-update.json`（可由對話框編輯，支援清除）→ 封裝內 `resources/app-update.yml`（release 建置時帶入）→ 已設定的遠端後端 URL + `/updates`（舊版相容後備）→ 未設定。封裝設定支援：
  - `provider: github`（`owner`／`repo`）：正規化為 `https://github.com/<owner>/<repo>/releases/latest/download`，來源 `github`；
  - `provider: generic`（`url`）：直接作為更新來源目錄，來源 `bundled`。
  URL 僅接受 `http://` 或 `https://`，不可含帳密。若封裝來源為 GitHub 且 `mia-update.json` 儲存的是目前後端 URL 加上 `/updates`（舊版 x570 自動／手動設定），App 會忽略該舊值並改用封裝 GitHub 來源；其他自訂 URL 仍覆蓋封裝來源。
- **平台行為**：

| 執行環境 | 引擎 | 下載後行為 |
| --- | --- | --- |
| Windows（封裝 NSIS） | electron-updater | 下載完成提示「立即重新啟動」，`quitAndInstall` 自動安裝並重啟。 |
| Linux（封裝 AppImage） | electron-updater | 同上，替換 AppImage 並重啟。 |
| Linux 非 AppImage／未封裝／開發模式 | 手動下載引擎 | 下載 `latest-linux.yml` 指向的檔案至 `<userData>/updates/<version>/`，顯示「開啟下載位置」與「重新啟動」。 |
| macOS（未簽章／ad-hoc） | 手動下載引擎 | 下載 `latest-mac.yml` 的 zip 至 `<userData>/updates/<version>/`，引導解壓縮並替換「應用程式」內的 App 後重新啟動。 |
| macOS（Developer ID 簽章、封裝） | electron-updater | 自動下載、提示重新啟動並由 Squirrel 安裝重啟。 |

- **GitHub Releases 更新來源（封裝預設）**
  - `electron-builder.release.yml` 使用 `provider: github`、`releaseType: release`；封裝時 electron-builder 會從 `package.json` 的 `repository` 或 git `origin` 解析 `owner`／`repo`，寫入 `resources/app-update.yml`（含 `provider: github`）。發佈前請確認 repo 的 `origin` 為 `https://github.com/<owner>/<repo>.git`（或於 `package.json` 設定 `repository`）。
  - App 讀取封裝設定後向 `https://github.com/<owner>/<repo>/releases/latest/download` 取得 `latest-mac.yml`／`latest.yml`／`latest-linux.yml` 與安裝檔；手動下載引擎會跟隨 GitHub 的 302 重新導向（中繼資料與安裝檔皆支援，上限 5 次）。**GitHub repository 必須是公開的**（未認證下載）；私有 repo 的更新下載尚未支援。
  - 舊版 MBP App（0.1.0 或尚未含 GitHub 來源解析與中繼資料重新導向的建置）：請先從 GitHub Releases 頁面手動下載 `MIA-Workstation-<version>-arm64.dmg`（或 zip）並替換 `/Applications/MIA Workstation.app` 一次；安裝含 GitHub 來源的新版（0.2.0 起）後，後續啟動／手動檢查即可直接向 GitHub Releases 更新。
  - 若新封裝為 GitHub 來源但 `<userData>/mia-update.json` 仍留有舊的 `<已設定後端 URL>/updates`（x570），App 會忽略該舊值並使用 GitHub Releases；其他自訂 URL 或 `MIA_UPDATE_FEED_URL` 仍可覆蓋。
- **由 GitHub Actions 自動建置與發佈 macOS 版本**
  - `.github/workflows/release-macos.yml`：推送 `v*` 標籤或手動 `workflow_dispatch` 時，在 GitHub-hosted macOS runner 以 Node.js 22 執行 `npm ci`、`npm run build` 與 `npx electron-builder --config electron-builder.release.yml --mac --arm64 --publish never`；未設定 `CSC_LINK` 時使用 `electron-builder.yml` 的 `mac.identity: "-"` 做 ad-hoc 簽章，設定 `CSC_LINK` 時改加 `--config.mac.identity=` 使用 Developer ID 憑證。
  - 建置後執行 `Verify macOS code signature`（`codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/MIA Workstation.app"`），簽章無效即失敗不發佈。
  - 接著 workflow 以 `GITHUB_TOKEN`（`contents: write`）執行 `Clean duplicate GitHub Releases`（同一 tag 若有多個 Release，只保留附件數最多者並刪除其餘）與 `gh release create/upload --clobber`，建立唯一已發佈的 GitHub Release 並上傳 `latest-mac.yml`、`MIA-Workstation-<version>-arm64.dmg`、`MIA-Workstation-<version>-arm64.zip` 與 zip blockmap；推送標籤時會先驗證 `v<package.json version>` 與標籤完全相同，不一致時失敗且不發佈。
  - 發佈新版本流程（不需在 MBP 本機建置，也不需上傳 x570）：

    ```bash
    # 1. 提昇版本（或直接修改 package.json 的 version）
    npm version patch --no-git-tag-version

    # 2. 提交並推送版本標籤
    version="$(node -p "require('./package.json').version")"
    git commit -am "chore: release v${version}"
    git tag "v${version}"
    git push origin HEAD --tags
    ```

    Workflow 完成後，GitHub Releases 頁面會出現對應版本與附件；已安裝 0.2.0 以上的 App 下次啟動（或手動「說明 → 檢查更新…」）會看到新版本提示。也可在 GitHub Actions 頁面手動執行 `Release macOS`（使用目前 `package.json` 版本）。
  - 本機建置備援：`npm run release:mac` 或 `npm run release:mac:arm64` 只在 `dist/` 產生產物（`--publish never`）；直接由 electron-builder 發佈的 `publish:mac` 已移除（會競爭建立重複 Release），本機發佈請使用 `gh release create/upload --clobber`。
  - **Developer ID 簽章與公證（選用）**：在 GitHub repo 的 **Settings → Secrets and variables → Actions** 加入 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`；workflow 會自動傳入 electron-builder 簽章與公證（需 Apple Developer Program 的 Developer ID Application 憑證）。未設定時仍會建置並發佈 ad-hoc 簽章 App（有效簽章但未公證，首次開啟需右鍵「打開」或移除 quarantine），更新下載完成後顯示手動引導（「開啟下載位置」替換 App）。
- **選用自架 generic 靜態來源（x570 `/updates` 後備）**
  - 仍可在更新對話框輸入任何放有 `latest*.yml` 的目錄 URL（例如 `http://x570:8787/updates`），或以 `MIA_UPDATE_FEED_URL=http://x570:8787/updates` 啟動 App 覆蓋；x570 FastAPI 的 `GET /updates/{filename}` 與 `./updates:/data/updates:ro` 掛載維持不變，作為不依賴 GitHub 的自架替代方案。
  - 目錄結構：

    ```text
    updates/
      latest.yml             # Windows 中繼資料（NSIS exe）
      latest-mac.yml         # macOS 中繼資料（zip）
      latest-linux.yml       # Linux 中繼資料（AppImage）
      MIA-Workstation-0.2.0-setup.exe
      MIA-Workstation-0.2.0-arm64.zip
      MIA-Workstation-0.2.0-x86_64.AppImage
    ```

    `/updates/*` 為公開唯讀端點（不需 API Token），請勿放入 `.env` 或任何憑證。需要自架產物時仍可用 `npm run release:mac` 產生 `dist/` 檔案並上傳至自架目錄，再以 `MIA_UPDATE_FEED_URL` 或對話框 URL 指向該目錄。
- **限制**：未簽章 macOS 無法自動替換 App（需手動引導，見上表）；GitHub repository 需公開；多架構（x64 + arm64）建議各自分開 feed（手動引擎會依檔名中的 `x64`/`arm64` 等選擇，但 electron-updater 以單一中繼資料為準）；每次啟動僅靜默檢查一次（僅有新版本才提示）；目前無背景定期輪詢、Beta 頻道或差異下載。再次檢查更新時若已下載完成，會直接顯示重啟提示而不重新下載；`<userData>/updates/` 可手動清除舊版本。

## 品質驗證與 E2E 實際執行方式

```bash
npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e
npx electron-builder --dir
```

- **測試（2026-12-23）**：116 個 Vitest 測試檔（114 passed／2 skipped）、853 個測試（850 passed／3 skipped；`tests/unit`、`tests/integration`、`tests/renderer`）與 Python pytest 測試（500 passed／2 skipped：Docker 固定 digest image 與 evaluation sandbox 需外部映像而 skipped）。涵蓋真實 `.venv` EEG sidecar、真實 FastAPI/PyTorch 後端（含 Token／service token 驗證、角色分離、BrainVision 夥伴檔、401/413/422）、PyTorch 進階訓練／續訓、sweep paired 統計、匯出 parity／量測／校準、Artifact Registry 不可變驗證、自動化 provenance／holdout／品質與 causal-EA／HPO／SQLite WAL 帳本／baseline ladder／閘門／Champion 晉升／安全 reload／rollback／重訓觸發／前端自動化面板、串流推論、EEG 進階工具（ERP／TFR／地形圖／ICA／source localization／causal／SNIRF／fNIRS）、本機 LLM loopback 限制、bundled Python 解析、原始碼分析快取／語法高亮／Snippets、更新狀態機／semver／手動下載引擎與封裝設定靜態檢查等。
- **E2E（`tests/e2e/run-e2e.mjs`）**：使用 Playwright 的 `_electron` 驅動**實際建置後的 Electron 應用程式**，啟動參數為 `--no-sandbox --ozone-platform=headless --disable-gpu`，不需要 X display 或 Xvfb。E2E 會先啟動：
  - 真實 FastAPI/PyTorch 後端（`uvicorn backend.server.app:app`，隨機 port、`MIA_BACKEND_API_TOKEN`、`MIA_BACKEND_UPDATES_DIR` 指向測試用 updates 目錄）；
  - 透過後端 `/updates` 託管 `latest-linux.yml` 與假 AppImage（版本與目前 App 相同／9.9.9）；
  - 真實 `.venv` Python/MNE EEG sidecar。

  並驗證：視窗標題與最小尺寸 1024×640、`window.mia` 凍結且無 `require`/`process`/`module`、四區版面順序與無重疊、頂部全域 fuzzy 搜尋與專案文件檔名結果、DevTools 由選單開啟且無 Inspect 按鈕、右上角側欄切換按鈕與 side pane 預設展開／收合／Ctrl+B／重載後預設展開並保留寬度、**PyTorch nav／aside 製作記錄／main 原始碼語法高亮／右側模型概要與主題切換**、DICOM 匯入（摘要、canvas 像素、HUD、窗寬重設、多幀按鈕與方向鍵、缺漏欄位「未知」、無像素 SR、RGB 彩色）、EEG 本機波形與 PSD／時間軸／事件／通道可見性、**EEG 分析工作台（Filter＋Average Reference、排除通道、Preview 非正式結果、正式 Run 進度與完成、結果載入 Viewer 保留原始檔、前後波形比較、Manifest 摘要、衍生 FIF／Manifest 匯出）**、**遠端後端設定與 EEG 遠端分析（Pz 主頻率約 10 Hz）**、**無頂部 `<header>`、底部狀態列無工具列按鈕、工作台右上角側欄切換按鈕**、**說明選單檢查更新（自動由後端 URL 推導 x570 `/updates`，未手動設定來源）→ 已是最新版本 → 上傳新版本中繼資料後重新載入模擬下次啟動 → 啟動靜默檢查自動提示發現新版本 → 從 x570 `/updates` 下載 → 下載完成重新啟動提示**、首頁最近項目、關閉後 EEG sidecar／本機串流 FastAPI／EEG 分析 worker 清理，以及 `mia-settings.json`／`mia-backend.json`（Token 非明文）／`updates/` 下載檔持久化（未手動覆蓋時不產生 `mia-update.json`）。E2E 以本機 FastAPI 後端 `/updates` 模擬更新來源；GitHub `app-update.yml` 解析與 `releases/latest/download` 302 中繼資料重新導向由單元測試涵蓋。
- 若環境沒有 `.venv` 或 backend 相依套件，E2E 的 EEG 與遠端後端區段會失敗；請先依「安裝」章節建立 `.venv` 並安裝 `requirements.txt` 與 `requirements-server.txt`。在無頭環境下本專案實測可直接以 headless ozone 執行 Electron，無需替代方案。
- **打包驗證**：`npx electron-builder --dir` 產生 `dist/linux-unpacked/`（包含 `resources/app.asar`、`resources/backend/eeg_service.py`、`resources/backend/requirements.txt`、`resources/backend/streaming/`、`resources/backend/eeg_analysis/`、`resources/backend/training/`、`resources/models/` 與 `app.asar.unpacked/node_modules/dcmjs-imaging/build/dcmjs-native-codecs.wasm`）；封裝後的執行檔亦可於 headless ozone 啟動並完成首頁 hydration（`app.isPackaged === true`）。

## 快速鍵與操作

| 操作 | 快速鍵／方式 |
| --- | --- |
| 切換模組 | 左側 nav 按鈕（Tab 聚焦後 Enter / Space）；「OpenSpec」按鈕可審核 changes 與一鍵歸檔；「驗收」按鈕可逐項審閱人工驗收項目（缺少有效 `acceptance-locations.json` 時顯示設定錯誤並禁止驗收／歸檔）。 |
| 全域 fuzzy 搜尋 | 最上方搜尋框輸入頁面、功能、設定或專案文件名稱；`↑`/`↓` 選取、`Enter` 執行、`Escape` 關閉。 |
| 切換右側 side pane | 工作台右上角的小型圖示切換按鈕，或 `Ctrl+B`（macOS `Cmd+B`）。 |
| 切換開發者工具 | 「檢視 > 切換開發者工具」、`F12`、`Ctrl+Shift+I`（macOS `Cmd+Option+I`）。 |
| 重新載入 | `Ctrl+R` / `Cmd+R` 或「檢視 > 重新載入」。 |
| Inspect Element | 內容區右鍵選單（座標傳入 `inspectElement(x, y)`）。 |
| 檢查更新 | 「說明 → 檢查更新…」。 |
| 關於 MIA Workstation | 「說明 → 關於 MIA Workstation」（macOS 應用程式選單「關於」亦同）。 |
| 調整 aside／side pane 寬度 | 拖曳分隔線、聚焦分隔線後 `←`/`→`（每次 16px，`Home`/`End` 至最小/最大）、雙擊重設預設寬度（aside 260px、side pane 296px）。 |
| DICOM 多幀切換 | 檢視器聚焦時 `←`/`→`，或工具列上一幀／下一幀／幀滑桿。 |
| DICOM Waveform 時間軸 | 波形 viewer 聚焦時 `←`/`→` 平移 10% 視窗、`+`/`-` 縮放、`Home`/`End` 跳至開頭／結尾；波形畫布可左右拖曳平移；拖曳任兩列之間的邊界或使用「通道列高」滑桿可同步調整所有通道列高（28–180px）；工具列可調視窗長度（0.25–60 秒）、時間位置、振幅刻度與 annotation 跳轉。 |
| EEG 時間軸 | 檢視器聚焦時 `←`/`→` 平移 10% 視窗、`+`/`-` 縮放；波形畫布可左右拖曳平移；拖曳任兩列之間的邊界或使用「通道列高」滑桿可同步調整所有通道列高（24–160px）；工具列可調視窗長度（0.25–60 秒，短錄製仍可在 0.25 秒至錄製長度間縮放）、振幅刻度與時間位置。 |
| EEG 候選搜尋圖層 | 搜尋列六個按鈕第一次點擊搜尋並選第一筆、再次點擊同一 kind 於 Top-N 內循環下一筆；可切換參數 profile（高特異度／平衡／高敏感度）與敏感度（0.5–1.5），切換後下一次搜尋以新參數重建並寫入 `parameters`／`parametersHash`；上一個／下一個、候選清單、波形上方箭頭軌互相同步；選取候選自動顯示／選取 peak channel 並在事件位於窗外時平移 `t0`（保留 `windowSec`）；`EegViewer` meta 區「隱藏搜尋圖層／顯示搜尋圖層」可獨立切換箭頭、持續時間區塊與定位線，不影響原始 annotations；切換檔案清除選取且不寫回檔案。 |
| 開啟檔案 | 「檔案」選單（開啟 DICOM 檔案…／開啟 DICOM 資料夾…／開啟 EEG 檔案…）、空狀態按鈕、aside 按鈕或拖放；DICOM 檔案／資料夾選擇對話框預設開啟已儲存資料目錄 `<dataRoot>/raw`（不存在時退回 `<dataRoot>`）；EEG 檔案選擇對話框預設開啟 T0 合成 EEG 所在目錄（不存在時退回資料根目錄）；EEG 模組的「從資料庫選擇」大型對話框以上方資料來源／種類按鈕篩選，下方左側項目清單與右側即時預覽，可開啟本機資料庫資料並切換至對應模組。使用者主動開啟 EEG 檔案成功後（含多檔部分成功）統一切回 EEG 工作台「檔案檢視」頁籤；取消或全部失敗維持原頁籤，資料庫預覽與分析結果載入不切換工作台頁籤。 |

## EEG 格式與引擎

- 支援格式：EDF（`.edf`）、BDF（`.bdf`）、BrainVision（`.vhdr`）、EEGLAB（`.set`）、FIF（`.fif`）及其他 MNE 可讀格式；EEGLAB epoched `.set` 會以 `read_epochs_eeglab` 讀取、依序串接 epochs 並在邊界加上 `Epoch N` 註記後預覽。
- 引擎 `backend/eeg_service.py` 以 Python `-u` 啟動，透過 stdin/stdout 的 JSON Lines 協定提供 `ping`、`load`、`signal`、`psd`、`unload`、`shutdown`，不開啟任何網路連線。
- 延遲啟動：應用程式啟動時不啟動 Python；首次開啟 EEG 檔案或於設定頁「測試引擎」時才啟動。
- 訊號傳輸：每個可見通道每像素欄位僅回傳 min/max 兩個極值（µV），長時間範圍不傳完整樣本。
- 異常結束：主程序自動重啟（退避 300ms / 1s / 3s，60 秒內最多 3 次），介面狀態依序反映「重新連線中 → 就緒」或「不可用」。
- 關閉應用程式時會送出 `shutdown` 並確保終止子程序，不遺留孤兒行程。
- 設定（設定頁 →「EEG 引擎」）：Python 解譯器路徑（留空自動解析）、目前引擎狀態與解析來源、MNE/Python 版本、「測試引擎」以已儲存的設定做一次性探測、儲存新路徑時若引擎執行中會自動重啟。


### EEG 分析基礎（Filter／Average Reference／Preview／Run）

- **Recipe**：`EegAnalysisRecipe` 固定欄位（`schema_version=1`、`operator_catalog_version="eeg-analysis-foundation-1"`、`input`、`excluded_channels`、非空有序 `steps`）；只允許 `filter`（`op_version="1"`）與 `average_reference`（`op_version="1"`）。`recipe_sha256` 只由 Python `backend/eeg_analysis/recipe.py` 以 UTF-8、Unicode NFC、key 排序、無多餘空白、schema 預設值展開、`-0.0→0.0`、`excluded_channels` 去重排序且保留 steps 順序的 canonical JSON 計算；Main／renderer 不自行計算。嚴格 JSON 解析拒絕重複 key 與非有限數。
- **處理語意**：來源唯讀、所有運算在 `raw.copy()`；MNE offline zero-phase FIR（`phase="zero"`）；Filter 只套用於未排除 EEG 通道，excluded 與非 EEG（stim／misc 等）保持原值；Average Reference 僅使用未排除 EEG 通道計算算術平均並只扣除 participating，excluded／非 EEG 不參與，不做內插或 bipolar。來源開始與完成前各核對 SHA-256，中途變更回 `INPUT_CHANGED_DURING_RUN`，清理 staging、不發布、不寫 completed audit。
- **Preview 與正式 Run 分離**：Preview 為非正式（`formal=false`）短生命週期操作，依 filter resolved 參數與 sampling frequency 計算前後 padding samples（非固定秒數），讀取目標區間＋buffer、處理後裁切，回傳 `target_range`／`read_range`／`padding_before_samples`／`padding_after_samples`／`boundary_limited`／`recipe_sha256`／`input_sha256`，不寫正式 Run store／Manifest／歷史／完成 audit。正式 Run 處理完整錄製，於 Main 指定 per-run staging 寫出 `derived.fif`（MNE `fmt="double"`）與最後寫入的 `manifest.json`，重新載入驗證通過後由 Main 以同檔案系統 atomic rename 發布至 `runs/<run_id>/`。
- **數值容差**：FIF 重新載入 vs 計算結果 `max |diff| ≤ 1e-3 µV`（NaN/Inf 位置一致；通道名稱／順序／型別／單位與 sfreq 完全一致）；相同輸入／Recipe／環境重跑 `≤ 1e-4 µV`；Preview vs 正式 Run 裁切 `≤ 1e-4 µV`；annotations count/description 完全一致且 onset/duration 誤差 `≤ 1e-6 s`；events sample index 與 stim 整數 event code 完全一致（零容差）。約 100 mV 大直流偏移測試涵蓋 double FIF 精度。
- **Job／Worker／唯一發布權**：狀態 `queued → running → publishing → completed | failed`（含 `cancelling → cancelled`）；FIFO、一次至多一正式 active worker；預設逾時 300000 ms 可覆寫；Main 以 explicit `JobDecisionLock` 序列化取消與發布決策，進入 `publishing` 前最後檢查取消並同步 atomic rename（其間無 await／計時器／Promise 邊界）；`publishing` 或已完成後的晚到取消被拒絕並保留輸出。Worker 為獨立 Python 子程序（`python -u -m backend.eeg_analysis.worker`），JSON Lines over stdio，stderr 結構化日誌，無網路；獨立 stdin EOF 監控執行緒於父程序消失／stdin 關閉 1 秒內中止、不發布並退出；POSIX 以程序群組 SIGTERM→SIGKILL、Windows 以 `taskkill /T /F`（或等效 Job Object）終止。
- **Staging／復原／Audit**：runtime 目錄位於 `<dataRoot>/eeg-analysis/staging/<run_id>/`（含 owner pid／程序識別／lock，manifest 最後寫入）與 `<dataRoot>/eeg-analysis/runs/<run_id>/`；啟動清理只移除可確認無存活 worker 的殘留 staging、保留 active staging；`runs/` 中 manifest 與 artifacts 驗證通過但缺 completed audit 時，依 manifest 冪等補記 `recovered: true`（以 run_id／manifest_sha256 去重）且不改 Run 檔。Audit 沿用 `<dataRoot>/audit/audit-YYYY-MM.jsonl` append-only JSONL（`eeg_analysis_job_created`／`completed`／`failed`／`cancelled`／`timeout`／`staging_cleaned`），payload 不含樣本、PHI 原值、annotation 原文、secrets 或完整路徑。
- **治理與分類**：已治理資料集經既有 `GovernanceService` gate／manifest／approval／license／lockfile／`read_for_use`／SHA-256 驗證；失敗拒絕且不建 staging。本機未治理檔衍生 Manifest 預設最嚴格 `source_unverified`／`local_only`／`approved_for=null`／`remote_transfer_allowed=false`／`redistribution_allowed=false`，不捏造核准；已治理來源衍生不放寬 approval／license／privacy classification。
- **IPC／封裝**：`src/shared/channels.ts` 新增凍結 `eegAnalysis*` allowlist，`window.mia.eegAnalysis` 僅暴露固定方法（runtime status、source info、preview、startJob、cancelJob、listJobs/getJob/retryJob、listRuns/getRun、loadResult、exportResult、onJobEvent），無任意 URL／Token／spawn／通用 invoke；renderer 無直接 Python／網路能力，CSP 維持 `connect-src 'self'`。`electron-builder.yml` `extraResources` 納入完整 `backend/eeg_analysis/`但不打包 Python／`.venv`；缺少 Python 或 MNE／NumPy／SciPy 時顯示錯誤與指引、不啟動 worker／埠，既有離線 EEG Viewer／PSD 仍正常。
- **已知限制與後續**：v1/v2 Recipe 已涵蓋 Filter、Average Reference、Resample、Bipolar Reference、Channel Reference、壞通道內插、Wavelet 與 Regression 去噪；Montage 互動編輯器、ERP／TFR／地形圖、人工確認 ICA 元件清理、Source Localization（研究預覽）、Causal IIR 前處理預覽、SNIRF／fNIRS 與 JSON／SVG／PNG 報告匯出已整合至 `EegAdvancedPanel`（均為研究用途、非臨床診斷）；Pause／來源／邊界規則維持 `boundary_limited` 明示與來源唯讀。PyTorch 已提供 Docker worker（opt-in）、研究實驗（多 seed／k-fold／ablation／sweep paired 統計）、不可變模型版本生命週期、進階訓練與續訓、ONNX／TorchScript 匯出 parity／量測／AdaBN-fine-tune 校準、服務角色分離與 Artifact Registry 治理、本機 LLM 導讀；`models/<id>/records.json` 與 `backend/ai_platform` evaluation ledger 掛回仍待後續整合。封裝版優先使用 bundled Python（`.venv` fallback 保留）；外部驗證與正式 A1 Gate（S011–S030 final holdout 與門檻凍結）仍 blocked／not_executed，Docker 固定 digest image 尚未建立／發佈；遠端 x570 streaming（WSS/TLS）與 LSL 硬體 adapter（可選 `pylsl`，缺套件回 `PYLSL_UNAVAILABLE`）仍屬後續。

### EEG 異常波形候選搜尋（Phase 1B–1C／Phase 2 5.4–5.8／Phase 3 5.9）

詳細操作、共用狀態與快取、錯誤狀態與資料邊界見 [`docs/eeg-pattern-search.md`](docs/eeg-pattern-search.md)。

- **操作位置**：Library 檔案資訊列、Library 選擇對話框預覽資訊列與 EEG 工作台 `EegViewer` meta 區共用同一 `EegPatternSearchBar`；Picker 在等待載入或 active EEG 不符合檔案時停用。窄版（<560px）為雙欄精簡呈現，仍顯示全部名稱、數量與實驗性資訊。
- **參數 profile 與敏感度**：搜尋列提供「參數 profile」（高特異度／平衡／高敏感度）與「敏感度」滑桿（0.5–1.5、預設 1.0）；所有有效 detector 門檻、NMS 設定、`profile`、`sensitivity`、`profileVersion` 與 `thresholdScale` 都寫入結果 `parameters` 並納入 `parametersHash`（亦為快取 key 的一部分）。切換設定會取消／丟棄 active search、清除選取；新設定不命中舊快取而重建，切回舊設定可重用對應 hash 的已完成快取。Phase 1D 授權資料未到位前，profile 門檻依 Phase 1A／1B 合成精度與效能 fixture 校準。
- **候選引擎與模型溯源**：5.9 新增「候選引擎」選單（`heuristic` 基準／`pytorch` 實驗性），`pytorch` 以輕量 1D-CNN ranker 重新評分 heuristic 候選後仍走同一 NMS／Top-N 與候選契約；模型載入或推論失敗自動回退 heuristic（不丟失候選）。結果附 `engine`／`modelMetadata`（modelId `eeg-pattern-ranker`、modelVersion `0.1.0`、weightsVersion、featureSchemaVersion、torchVersion、fallbackToHeuristic）；`parameters.engine`／`parameters.ranker` 納入 `parametersHash`，切換引擎不混用快取；可用 `MIA_PATTERN_RANKER_CHECKPOINT` 指定 checkpoint，預設 seeded weights，為未經核准資料驗證之整合示範。
- **搜尋操作與載入更多**：點選 pattern 按鈕第一次搜尋並跳到第一筆候選；同一 kind 再次點擊在回傳 Top-N 內循環下一筆（不重新 detect）；搜尋中可按「取消搜尋」或點其他 pattern 更新 pending kind；錯誤顯示專屬文案與「重試」；0 筆顯示明確訊息。5.6 在 truncated 且有未載入候選時提供「載入更多候選」，每次 topN +50（上限 500），保留選取並維持 totalCount／returnedCount／truncated 與循環範圍語意。
- **結果、衍生匯出與視覺導覽**：摘要顯示 `kind · n/N`、時間／峰值時間、通道／峰值通道、持續時間、非機率候選分數與品質警告；truncated 顯示「顯示前 N／共 M 筆」；上一個／下一個、候選清單、波形上方 sticky 箭頭軌與 canvas 圖層（半透明持續時間區塊、選取垂直定位線）同步，密集事件自動分層；DPR 與時間窗縮放／平移時重新對齊。選取候選會自動顯示並選取 hidden peak channel、在事件位於窗外時平移 `t0` 且保留 `windowSec`／限制邊界；不改振幅刻度。5.7 提供「轉為 Annotation」與「匯出 JSON」按鈕，兩者皆跳出明確確認（取消不呼叫 API、不寫入），確認後才寫入 `<dataRoot>/derived/pattern-annotations` 或 `pattern-exports` 獨立 canonical JSON 檔（含 `dataFingerprint`、algorithm/detector 版本、`parametersHash`／`parameters`、品質資訊、候選 features 與 `notWrittenToSource: true`），同輸入重現相同 sha256，不改原始 EEG 檔或原始 annotations。
- **大型檔案重疊分段**：5.8 當完整 float32 snapshot 超過 256 MiB 時，controller 計算 `overlapping-segments` 計畫（預設 2 秒 overlap、每段 ≤256 MiB），worker 逐段讀取、品質檢查與六種 detector，候選時間平移後跨段合併、NMS 去重與 Top-N 排名；`parameters.segmentation` 與結果 `snapshot.segmented` 記錄分段資訊，超限不再直接拒絕（除非單一取樣點仍超過上限）。效能報告：`backend/eeg_patterns/PHASE_2_5_8_SEGMENTED_BENCHMARK_REPORT.md`。
- **搜尋圖層切換與分離**：`EegViewer` meta 區提供「隱藏搜尋圖層／顯示搜尋圖層」，只切換箭頭軌、區塊與定位線；原始 `meta.annotations` 不受影響且仍會繪製。搜尋結果只存在搜尋狀態／圖層，不自動寫入 EDF 或 annotations；切換檔案會清除選取並取消／丟棄舊搜尋，且不自動搜尋新檔。
- **共用狀態與快取**：`eeg-store` 集中管理 `activeSearch`／`completedByKey`／`selectedPattern`／`pendingKind`／`patternNotice`／`patternOverlayVisible`／`patternProfile`／`patternSensitivity`／`patternEngine`；cache key 為 `fileId|fingerprintKey|algorithmVersion|canonical(detectorVersions)|parametersHash`。同 key 進行中重用並更新 `pendingKind`；已完成快取跨檔案與 Library → EEG 工作台沿用；fingerprint 背景 SHA-256 升級只 re-key 不清快取或重跑；`file_changed` 或 fingerprint 不符時清除受影響檔案結果與提示。
- **取消與競爭**：切檔只取消／丟棄舊搜尋並保留已完成快取，不自動搜尋新檔；新檔主動搜尋立即啟動，`PATTERN_SEARCH_BUSY` 時保持 `queued` 重試；`cancel` 先 `cancelling`，收到 worker 停止回應才 `cancelled`；舊 `searchId`／`fileId`／fingerprint 回應一律丟棄。
- **錯誤狀態**：`PATTERN_INPUT_TOO_LARGE` 顯示「檔案超過可分段搜尋的記憶體上限，請確認檔案格式或通道數後重試。」（一般超限大檔已自動分段）；`PATTERN_MEMORY_INSUFFICIENT`、`PATTERN_WORKER_CRASHED`、`TIMEOUT` 等有專屬文案與重試；0 筆不是錯誤。
- **偽影、品質與空間支援**：5.5 加入 Montage／參考電極 metadata 與空間分組（由 channel 名稱／context 推導 hemisphere／region／group／bipolar pair，支援 raw／average／bipolar／referential／linked-reference；不重算 montage／re-reference），將空間資訊寫入 quality settings／channel spatial、detector features 與 `parameters.spatial`；artifact evidence（眼動樣態優先 frontal 區域等）只作每候選 bounded score penalty（總上限 0.30）與人工判讀，不刪除候選、不直接當成偽影分類；三相波 `triphasic_wave` 仍為 backlog，不出現於第一版按鈕／契約 kind／結果，待核准資料與後續 detector 變更。
- **已知限制與治理**：Phase 1C 視覺導覽僅 overlay 目前選取的 pattern group（不同 pattern 不同時疊加）；Montage／參考電極僅 metadata 與空間分組、不執行重算／re-reference；Phase 1D 授權資料 baseline 延後至獨立 backlog，profile 門檻、montage／三相波邊界、5.8 大型檔案分段與 5.9 PyTorch ranker 對照僅有合成資料，無核准資料測試，不宣稱臨床準確度；5.6 Top-N 載入更多（上限 500）、5.7 經確認衍生 Annotation／JSON 匯出、5.8 重疊分段與 5.9 PyTorch ranker（未訓練 seeded／可選 checkpoint，失敗回退 heuristic）已實作但仍屬候選／實驗性參考；公開標註資料驗證已拆分至 [`docs/eeg-pattern-research-validation-backlog.md`](docs/eeg-pattern-research-validation-backlog.md)，在取得授權前不納入未授權資料。5.9 對照報告與 5.10 治理審查見 `backend/eeg_patterns/PHASE_3_5_9_PYTORCH_VS_HEURISTIC_REPORT.md` 與 `backend/eeg_patterns/PHASE_3_5_10_EXTERNAL_VALIDATION_AND_GOVERNANCE_REVIEW.md`。

## PACS 設定與限制

- **DICOMweb 設定檔**：名稱、Base URL（`http://` 或 `https://`）、驗證方式（無／Basic／Bearer）、TLS 憑證驗證選項。
  - 測試連線：`GET {base}/studies?limit=1`，回報延遲（ms）或 HTTP/驗證/逾時/TLS/網路錯誤。
  - 查詢：QIDO-RS Studies（Patient Name、Patient ID、Study Date 起訖 `YYYYMMDD`、Modality、Accession Number、Study Description）、展開 Study 查詢 Series、展開 Series 查詢 Instances，錯誤可重試且不破壞既有結果。
  - 擷取：WADO-RS（Accept 含 `multipart/related; type="application/dicom"` 與 `application/dicom`），支援 multipart 與單段 `application/dicom` 回應；成功後寫入快取並以共用檢視器顯示，失敗保留先前影像與結果。
- **DIMSE 設定檔**：Host、Port（1–65535）、Called AE Title、Calling AE Title。
  - 測試連線：C-ECHO（逾時內完成並釋放關聯）。
  - 查詢：Study Root C-FIND（Studies / Series / Instances），收集 Pending 回應並檢查最終狀態；錯誤／逾時可重試。
  - 擷取：對 Study 或 Series 啟動 C-GET，於短暫本機 port 啟動 C-STORE SCP 接收影像並寫入 Part-10 快取，介面顯示已完成／剩餘／失敗與部分失敗摘要；已接收影像可開啟檢視，逾時或失敗會關閉 SCP 與暫存檔。
- **秘密保護**：密碼／Token 以 Electron `safeStorage` 加密儲存於 `mia-pacs.json`（系統僅提供弱儲存時標記 `secretWeakStorage`），IPC 與介面僅回傳 `hasSecret`，不顯示原始秘密；錯誤訊息與日誌亦不包含秘密。
- **逾時**：PACS 逾時可於設定頁調整（1000–120000 ms，預設 10000 ms），後續請求即時套用。
- 快取位置：`<userData>/pacs-cache/<profile>/…`。
- 限制：目前未實作 C-MOVE、C-FIND 模糊比對以外的查詢條件對應、DICOM TLS（TLS 僅用於 DICOMweb HTTPS）與 WADO-RS 整 Study 大量平行下載；DICOMweb 每次擷取單一 Instance。

## 設定與資料儲存

使用者資料目錄由平台決定（Linux `~/.config/MIA Workstation`、Windows `%APPDATA%\MIA Workstation`、macOS `~/Library/Application Support/MIA Workstation`）：

- `mia-settings.json`：`version`、`pythonPath`、`pacsTimeoutMs`、`eegDefaultWindowSec`、`layout`（aside/side pane 寬度；舊版 `sidePaneCollapsed` 僅相容保留，啟動時忽略並預設展開）、`windowBounds`、`recentItems`（最多 10 筆、去重、含可用性標記）、`ui.lastModule`。寫入採暫存檔原子替換；檔案損毀時備份為 `mia-settings.json.bak`、以預設值啟動並在設定頁顯示警示。
- `mia-pacs.json`：PACS 設定檔與目前選取（秘密加密儲存）。
- `mia-backend.json`：遠端後端 URL 與 API Token（Token 以 `safeStorage` 加密；弱儲存時標記 `tokenWeakStorage`）。
- `mia-update.json`：自訂更新來源 URL（封裝 GitHub Releases 為預設；`MIA_UPDATE_FEED_URL` 優先；與目前後端 `/updates` 相同的舊值會被封裝 GitHub 來源忽略）。
- `updates/<version>/`：手動下載引擎儲存的更新檔（含 `.part` 暫存檔，完成後原子更名並驗證 sha512）。
- `pacs-cache/`：PACS 擷取快取。

## 專案結構

```text
backend/                 Python 後端與 EEG sidecar
  eeg_service.py         本機 MNE sidecar（stdio JSON Lines）
  eeg_analysis/          分析 Recipe／operator catalog／RunManifest／MNE 處理引擎／Preview／Run／worker／advanced 研究工具（ERP／TFR／地形圖／ICA／source／causal／SNIRF-fNIRS）
  pytorch_models/        PyTorch 模型目錄 registry／CLI（scaffold、validate、list、source）
  pytorch_workbench/     原始碼安全檢查、真實 EEG 資料集切分、背景訓練／驗收／匯出／量測／校準 worker、實驗（含 sweep）與比較報表；automation/ 含 provenance／holdout、品質與 IQR、baseline ladder、SQLite WAL 實驗帳本、多階段 HPO、自動化評測閘門／晉升／reload／rollback／重訓觸發
  server/                遠端 FastAPI + PyTorch 後端（app.py 含 /updates 託管與 role middleware、service_roles.py、training_service／evaluation_service、pytorch_models.py、model_trust.py）
  training/              EEGNet baseline 與前處理（models/eegnet manifest 的原始碼來源）
  tests/test_server.py   後端 pytest
  tests/test_pytorch_models.py PyTorch 模型目錄、CLI 與 API 測試
  tests/test_pytorch_workbench.py 後端訓練／實際 EEG 驗收／歷史比較 API 與 worker 測試
  tests/test_pytorch_workbench_automation.py 自動化 provenance／holdout／品質／causal-EA／配方／HPO／ledger／baseline／閘門／晉升／reload／trigger／角色 API 測試
  Dockerfile              CUDA PyTorch runtime 映像
  requirements.txt       sidecar 相依（mne、numpy）
  requirements-server.txt 遠端後端相依（fastapi、uvicorn、python-multipart、mne、numpy、torch、onnx、onnxruntime、pyarrow、h5py 等）
  requirements-bundled.txt 封裝版 standalone Python runtime 相依（mne、numpy、scipy、h5py、onnxruntime、pyarrow、fastapi 等）
models/                  PyTorch 模型目錄契約（models/<model-id>/model.json、原始碼、records.json；含 eegnet 範例與 README）
updates/                 x570 選用自架更新檔目錄（README.md；安裝檔上傳於此，容器唯讀掛載；正式來源為 GitHub Releases）
.github/workflows/release-macos.yml  GitHub Actions：v* 標籤／手動觸發建置並發佈 macOS arm64 GitHub Release
docker-compose.yml       x570 GPU 後端（NVIDIA reservation、healthcheck、volume、updates 掛載）
docker-compose.dev.yml   開發 override（backend 原始碼掛載、--reload）
.dockerignore            Docker build context 排除清單
scripts/                 DICOM / EEG 測試 fixtures 產生器、install-docker-x570.sh（Docker CE + NVIDIA runtime 安裝）
src/shared/              共用型別、IPC channel 白名單、驗證、版面計算、CSP、錯誤 Result、VS Code 主題解析與 Python 語法 tokenizer（code-theme.ts）
src/main/                Electron 主程序
  index.ts               視窗生命週期、單一實例、CSP、導航守衛、選單、服務組裝
  window.ts / devtools.ts / context-menu.ts / menu-template.ts / menu.ts / security.ts
  store/settings-store.ts 設定與最近項目（原子寫入、.bak 復原）
  dicom/                  parse / render / import / service（dcmjs-imaging、dicom-parser）
  pacs/                   profiles / http / dicomweb / dimse / service
  eeg/                    interpreter / engine（子程序與重啟退避）/ service
  analysis/               runtime checker／worker executor／JobManager（FIFO／狀態機／唯一發布權）／RunStore／audit／service
  pytorch/service.ts      PyTorch 模型目錄掃描、原始碼安全讀取、VS Code 主題檔載入與進階 API（IPC 暴露）
  pytorch/local-llm.ts    可選 loopback-only 本機 LLM 設定、快取與導讀
  backend/                config-store（mia-backend.json）/ service（FastAPI client、multipart）
  update/                 config-store（mia-update.json）/ semver / manual-engine / electron-engine / update-service
  openspec/service.ts     OpenSpec change 讀取、人工驗收文件狀態、tasks 樂觀鎖、validate／archive CLI 整合
  ipc-handlers.ts / ipc.ts IPC 處理器與白名單註冊
src/preload/             contextBridge 凍結橋接（bridge.ts 可單獨測試）
src/renderer/            React 工作台
  src/App.tsx            nav / aside / main / side pane 外殼
  src/components/        NavRail、Resizer、DicomViewer、DicomWaveformViewer、MetadataPanel、UpdateDialog、StatusBar（底部工具列）、Toasts…
  src/modules/           Home、DICOM、PACS、EEG（Viewer／EegAnalysisWorkbench／EegAdvancedPanel／EegStreamPanel／EegInferencePanel）、PyTorch（Aside／Module／CodeViewer／EditView／TrainingView／AcceptanceView／RuntimePanel／AutomationPanel／ExperimentsPanel／SidePane）、OpenSpec、驗收（Acceptance）、Settings（含 BackendSettings、PyTorch 主題與本機 LLM 設定）及其 aside / side pane
  src/store/             zustand stores（app、layout、dicom、pacs、eeg、engine、eeg-analysis、pytorch、openspec、acceptance、settings form、backend form、update）
  src/lib/               DICOM／DICOM Waveform／eeg 繪製、PyTorch 格式化、格式化工具
  src/shared/code-theme.ts VS Code 主題 JSONC 解析／scope 匹配與 Python tokenizer（無第三方相依）
  src/styles.css         深色主題與 :focus-visible 高對比焦點樣式
tests/
  unit/                  純函式與主程序單元測試（含 update-*、docker-config、backend-config、remote service、eeg-analysis-service）
  integration/           DICOM 匯入、PACS mock 伺服器、EEG sidecar／IPC、真實 FastAPI 後端、EEG 分析 worker／MNE 整合
  renderer/              渲染端 store 與元件測試（jsdom + Testing Library；含 backend、update、eeg-analysis、pytorch-automation）
  e2e/run-e2e.mjs        Playwright Electron headless E2E（含真實後端與靜態更新伺服器）
  fixtures/              DICOM 與 EEG 測試檔
openspec/                OpenSpec 主規格、變更規劃與歸檔
electron-builder.yml     一般打包設定（extraResources 包含 backend/eeg_service.py、backend/streaming、backend/eeg_analysis、backend/training、models 與 build/bundled-python → resources/python，不含 .venv）
electron-builder.release.yml release 設定（GitHub publish provider、releaseType: release）
```

## 打包注意事項

- `electron-builder.yml` 會將 `out/**` 與 production dependencies 打入 `app.asar`，將 `backend/eeg_service.py`、`backend/requirements.txt`、`backend/streaming/`、`backend/eeg_analysis/`、`backend/training/` 與 `models/` 以 `extraResources` 複製到 `resources/`（PyTorch 模組可讀取 `models/eegnet` 與其原始碼），並將 `dcmjs-imaging` 的 WASM 解碼器列入 `asarUnpack`。
- 封裝後的應用程式優先使用**bundled standalone Python runtime**（`resources/python`，由 `scripts/prepare-bundled-python.sh` 依 `backend/requirements-bundled.txt` 準備，內含 MNE／NumPy／SciPy／h5py／onnxruntime／pyarrow 等）；不打包 `.venv`，亦不再要求使用者本機必須安裝 Python 即可使用本機 EEG viewer／分析工作台／串流推論（遠端 PyTorch 訓練與驗收仍由後端提供）。解析順序為設定 `pythonPath` → `MIA_PYTHON` → bundled（`MIA_BUNDLED_PYTHON` 或 `resources/python/bin/python3`／Windows `python.exe`）→ 專案／工作區 `.venv` → `PATH`；缺少 bundled 且本機也沒有可用 Python／套件時，分析工作台顯示原因與指引並停用分析、不啟動 worker／埠，既有離線 Viewer／PSD 仍可用。封裝模式下 EEG 引擎腳本路徑為 `process.resourcesPath/backend/eeg_service.py`，分析 worker 模組位於 `resources/backend/eeg_analysis/`，串流推論模組位於 `resources/backend/streaming/`；bundled runtime 增加安裝包體積，`npm run dist:mac:arm64` 等 dist script 會先執行 `python:bundle`。
- 更新發佈使用 `electron-builder.release.yml`（`provider: github`、`releaseType: release`；由 `package.json` `repository` 或 git `origin` 解析 owner/repo 並寫入 `resources/app-update.yml`，同時產生 `latest*.yml`）；GitHub Actions `.github/workflows/release-macos.yml` 於版本標籤自動建置並上傳 GitHub Release。可選用 `MIA_UPDATE_FEED_URL` 或對話框 URL 指向自架 generic 靜態來源（例如 x570 `/updates`）。未簽章 macOS 僅支援手動引導下載，簽章／公證需 Apple Developer 憑證。
- 密鑰儲存依賴各平台 Electron `safeStorage`（Linux 若無 Keyring 後端會退回明文並於介面提示弱儲存）。

## 授權

本專案以 MIT License 釋出，Copyright (c) 2026 MIA Workstation contributors。詳見 [LICENSE](LICENSE)。
