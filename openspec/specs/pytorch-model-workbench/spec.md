# pytorch-model-workbench Specification

## Purpose

定義 MIA 的 PyTorch 模型工作台模組：導覽入口、模型目錄契約、aside 製作記錄、main 原始碼與 VS Code 主題語法高亮、右側模型概要、後端開發工具與安全邊界。

## Requirements

### Requirement: PyTorch 導覽入口

工作台 `nav` SHALL 提供顯示名稱為「PyTorch」的模組按鈕（模組識別 `pytorch`），具圖示、可存取名稱、自訂工具提示與 `aria-current` 狀態；`navOrder`／`lastModule` 設定 SHALL 支援 `pytorch`，既有模組設定遷移後仍有效。

#### Scenario: 點擊 PyTorch 按鈕
- **WHEN** 使用者點擊 nav 中的「PyTorch」按鈕
- **THEN** `activeModule` 為 `pytorch`，aside 顯示模型製作記錄、main 顯示模型原始碼、side pane 顯示模型概要

#### Scenario: 既有設定相容
- **WHEN** 載入缺少 `pytorch` 的舊 `navOrder`
- **THEN** 系統補入 `pytorch` 且保留其他模組順序；`lastModule: "pytorch"` 通過設定驗證

### Requirement: 模型目錄契約

PyTorch 模組 SHALL 從模型目錄（預設 `<workspace>/models`，可由 `MIA_PYTORCH_MODELS_ROOT` 覆寫）讀取每個模型的 `model.json`、原始碼與製作記錄；manifest SHALL 支援名稱、版本、`framework: "pytorch"`、任務、概要、說明、入口類別、`source`、`tags`、`inputs`、`outputs`、`architecture` 與 `records`／`recordsFile`。無效模型 MUST 以警告略過而非使整個目錄失敗。

#### Scenario: 載入有效模型
- **WHEN** `models/eegnet/model.json` 指向 `backend/training/eegnet.py` 並含 `records.json`
- **THEN** overview 回傳 `eegnet` 模型、原始碼路徑與依 `createdAt` 新到舊排序的製作記錄

#### Scenario: 無效模型隔離
- **WHEN** 某模型 `framework` 非 PyTorch 或原始碼不存在
- **THEN** 該模型不出現在 models 清單，overview 的 warnings 包含可讀原因，其他模型正常載入

### Requirement: aside 模型製作記錄

PyTorch 模組的 `aside` SHALL 列出各模型與其製作記錄，顯示模型名稱／版本／任務、記錄標題、狀態（草稿／訓練中／已完成／已評估／失敗）、日期、版本與摘要指標；使用者 SHALL 能選取模型與記錄，選取狀態反映於 aside 與右側概要；aside SHALL 提供重新整理與空目錄指引。

#### Scenario: 列出與切換記錄
- **WHEN** 模型含多筆製作記錄且使用者點擊其中一筆
- **THEN** 該記錄標示為目前選取，右側模型概要顯示該記錄的資料集、seed、指標、環境與 artifacts

#### Scenario: 無模型空狀態
- **WHEN** 模型目錄不存在或沒有有效模型
- **THEN** aside 顯示尚無模型與新增 `models/<model-id>/` 的指引，main 顯示 scaffold 指令提示

### Requirement: main 模型原始碼與 VS Code 主題語法高亮

PyTorch 模組的 `main` SHALL 顯示所選模型的原始碼，包含行號、檔名／路徑、語言、行數與大小；Python 原始碼 SHALL 以語法 token 類別著色（註解、關鍵字、字串、數字、函式、類別、參數、decorator 等），並支援內建 Dark+／Light+ 與匯入 VS Code 色彩主題 JSON（`.json`／`.jsonc`）。

#### Scenario: Python 原始碼高亮
- **WHEN** 使用者進入 PyTorch 模組並載入 `eegnet.py`
- **THEN** main 顯示含行號的原始碼，`import` 等關鍵字、字串、註解、函式與類別各自具有對應 token 樣式

#### Scenario: 匯入 VS Code 主題檔
- **WHEN** 使用者匯入含 `colors.editor.background`、`tokenColors`（如 `comment`、`keyword`、`string`）的 VS Code 主題 JSON／JSONC 檔（可含相對 `include`）
- **THEN** 主題被解析並套用：程式碼區背景、前景與各 token 類別前景色／fontStyle 依主題規則更新，主題名稱出現在主題選擇器

#### Scenario: 主題檔錯誤
- **WHEN** 匯入非 JSON 物件、格式錯誤或 include 循環的主題檔
- **THEN** 顯示可讀錯誤訊息並維持原本選取的主題，程式碼仍可閱讀

### Requirement: 右側模型概要

PyTorch 模組的 `side pane` SHALL 顯示「模型概要」，包含模型名稱、版本、框架（PyTorch）、任務、入口類別、原始碼路徑、標籤、摘要／說明、架構參數、輸入／輸出、摘要指標與所選製作記錄詳情；所選模型或記錄變更時 SHALL 同步更新。

#### Scenario: 顯示模型與記錄摘要
- **WHEN** 使用者選取 `EEGNet` 的 `baseline-v1` 記錄
- **THEN** 右側顯示模型資訊、輸入／輸出、訓練指標、資料集版本、seed、執行環境與產出檔案

### Requirement: 後端模型開發工具與 API

後端 SHALL 提供 `backend.pytorch_models` CLI（`scaffold`、`validate`、`list`、`source`）與受 `MIA_BACKEND_API_TOKEN` 保護的唯讀 FastAPI 端點 `GET /api/v1/pytorch/models`、`GET /api/v1/pytorch/models/{model_id}`、`GET /api/v1/pytorch/models/{model_id}/source`；`scaffold` SHALL 產生含 PyTorch `nn.Module` 骨架的 `model.py`、`model.json` 與 `records.json`。

#### Scenario: 產生並驗證新模型
- **WHEN** 後端執行 `python -m backend.pytorch_models scaffold my_model` 後執行 `validate`
- **THEN** 產生有效 manifest／原始碼／初始 draft 記錄，validate 以 0 結束

#### Scenario: API 認證與查詢
- **WHEN** 未帶 Bearer Token 呼叫 `/api/v1/pytorch/models`，或帶有效 Token 查詢模型與原始碼
- **THEN** 未認證回 401；有效查詢回 200 與對應模型／原始碼，找不到模型回 404

### Requirement: 模型與主題檔案安全邊界

主程序 SHALL 只透過受限 IPC 提供模型清單、原始碼與主題匯入；原始碼路徑 MUST NOT 為絕對路徑或經 symlink 超出允許根目錄，`modelId`／記錄 id MUST 符合安全 segment 格式，原始碼與主題檔 SHALL 有大小上限且以 UTF-8 讀取；renderer MUST NOT 直接存取檔案系統或網路，主題匯入 MUST NOT 執行主題檔中的任何程式碼。

#### Scenario: 拒絕路徑逃脫
- **WHEN** manifest 的 `source` 為 `/etc/passwd`、含 symlink 指向工作區外或 `modelId` 含 `..`
- **THEN** 主程序拒絕讀取並回傳結構化錯誤或 warning，不洩漏外部檔案內容

#### Scenario: 無效 IPC 參數
- **WHEN** renderer 以空字串或非安全 modelId 呼叫 `pytorch:get-source`
- **THEN** 主程序回傳 `VALIDATION_ERROR`，不讀取任何檔案

### Requirement: 原始碼區塊解析與 tooltip 快取

PyTorch 模組載入模型原始碼後 SHALL 自動解析整個檔案，辨識模組、匯入、類別、方法（含 `__init__` 與 `forward`）、函式、控制區塊與敘述區塊，並為每個區塊產生設計意義、用途、PyTorch 解析、使用的 API 與留意事項。每一行原始碼 SHALL 對應到涵蓋它且最具體的區塊；使用者以滑鼠移入或鍵盤聚焦該行時 SHALL 顯示 `role="tooltip"` 的說明，並於移出、失焦、按 `Escape`、捲動或視窗大小變更時關閉。分析結果 SHALL 依原始碼 SHA-256 與分析器版本快取於主程序快取目錄，重複開啟未變更的原始碼時 MUST 重用快取並標示快取命中；原始碼變更時 MUST 重新分析。分析器 MUST NOT 執行原始碼。

#### Scenario: 開啟模型即完成解析
- **WHEN** 使用者進入 PyTorch 模組並載入 `EEGNet` 原始碼
- **THEN** 主程序分析全檔並回傳含 `nn.Module` 類別、`__init__`、`forward`、Sequential 特徵區塊、`pooled_samples`、classifier 與 `build_eegnet` 的 tooltip 區塊，UI 顯示區塊數與「已分析並儲存 tooltip 快取」

#### Scenario: hover 程式碼區塊顯示 tooltip
- **WHEN** 使用者將滑鼠移入 `class EEGNet(nn.Module):` 或 `self.classifier = nn.Linear(...)` 所在行
- **THEN** 顯示對應的 `role="tooltip"`，含標題、設計意義、用途、PyTorch 解析、API 標籤與留意事項，該行 `aria-describedby` 指向 tooltip；tooltip 水平座位於游標右方，垂直範圍完全位於被 hover 行的上方或下方，不遮擋被 hover 的那一行，且不使用原生 `title` tooltip

#### Scenario: 游標移動與靠底邊翻轉
- **WHEN** 使用者沿同一行水平移動游標，或 hover 靠近視窗底部的行
- **THEN** tooltip 隨著游標維持在右方（右側空間不足時改放左方），靠近底部時翻轉到該行上方，垂直範圍仍不與該行重疊

#### Scenario: 快取重用
- **WHEN** 相同原始碼（相同 SHA-256）在分析過後再次被開啟
- **THEN** 服務回傳 `cacheHit: true` 的快取分析結果，不重新解析，UI 顯示「分析快取命中（沿用已儲存 tooltip）」

#### Scenario: 原始碼已變更時拒絕過期分析
- **WHEN** renderer 請求分析時提供的 `sourceSha256` 與目前檔案 SHA-256 不符
- **THEN** 回傳 `SOURCE_CHANGED` 錯誤，不套用過期 tooltip

#### Scenario: 鍵盤操作與關閉
- **WHEN** 使用者以鍵盤聚焦程式碼行後按 `Escape`
- **THEN** tooltip 關閉且不再關聯 `aria-describedby`

### Requirement: 雙擊編輯模式與安全儲存

PyTorch 模組 SHALL 允許使用者雙擊程式碼區塊或選擇「編輯原始碼」頁籤進入編輯頁，提供可編輯原始碼的 textarea、行號、即時解析區塊清單與提醒；編輯狀態 SHALL 標示未儲存變更。儲存 SHALL 由主程序以 `modelId`、內容與 `expectedSha256` 執行悲觀鎖檢查，僅在目前檔案 SHA-256 相符且來源路徑安全時，以暫存檔加 atomic rename 寫入；成功後 MUST 回傳新的原始碼 SHA-256 並重新分析，失敗時 MUST 保留編輯內容並顯示可讀錯誤。

#### Scenario: 雙擊進入編輯
- **WHEN** 使用者在模型原始碼區塊上雙擊
- **THEN** 模式切換為編輯，textarea 載入目前原始碼，按鈕「儲存變更」與「儲存並返回檢視」可使用，右側顯示即時解析區塊與 API 數量

#### Scenario: 儲存編輯內容
- **WHEN** 使用者修改原始碼並按「儲存變更」
- **THEN** 主程序驗證通過後原子更新檔案、回傳新 SHA-256，UI 顯示儲存時間、重新載入原始碼並觸發新的分析快取

#### Scenario: 悲觀鎖衝突
- **WHEN** 儲存時的 `expectedSha256` 與目前檔案 SHA-256 不符
- **THEN** 主程序回傳 `SOURCE_CONFLICT`，不覆寫檔案，UI 顯示錯誤並保留草稿

#### Scenario: 拒絕不安全或無效儲存
- **WHEN** `modelId` 含 `..`、內容為空、超過 2 MiB，或來源路徑經 symlink 越界
- **THEN** 主程序以結構化錯誤拒絕，不寫入任何檔案

### Requirement: 編輯器語法高亮與捲動同步

編輯原始碼模式 SHALL 在透明 textarea 下層同步顯示與目前 PyTorch 主題一致的語法高亮疊層與行號，並於輸入、Tab、插入片段或儲存後即時更新。高亮層與 textarea MUST 使用相同字型、字高、padding、tab-size 與換行規則；水平或垂直捲動時，高亮層與行號 MUST 同步捲動。

#### Scenario: 進入編輯即顯示語法高亮
- **WHEN** 使用者在「模型原始碼」畫面雙擊程式碼區塊進入「編輯原始碼」模式
- **THEN** textarea 下層顯示語法高亮疊層，`import`／`class`／`def`／字串／註解等具有對應 token 顏色，行號與高亮行數與 textarea 內容一致

#### Scenario: 編輯與捲動時高亮同步
- **WHEN** 使用者在 textarea 新增註解或程式碼，或水平／垂直捲動編輯器
- **THEN** 高亮疊層立即出現新的 comment／keyword token，且高亮層與行號 gutter 的 scrollTop／scrollLeft 與 textarea 同步

### Requirement: PyTorch Snippets 面板

編輯器 SHALL 提供「PyTorch Snippets」按鈕與可搜尋片段面板，內含卷積、正規化、激活、池化、Dropout、Sequential、分類頭、forward、權重初始化、訓練步驟、推論與 checkpoint 片段。點選片段 MUST 插入游標位置或取代選取文字、沿用目前行縮排、將游標移至插入內容之後、更新語法高亮並關閉面板；無結果與 `Escape`／關閉按鈕 SHALL 有對應空狀態或收起行為。

#### Scenario: 搜尋並插入 PyTorch Snippet
- **WHEN** 使用者開啟「PyTorch Snippets」、搜尋 `sequential 特徵區塊` 並點選片段
- **THEN** 片段插入目前游標位置（或取代選取文字）、多行片段沿用目前行縮排、面板關閉、草稿標示未儲存變更且高亮疊層包含插入的程式碼

#### Scenario: Snippet 無結果與關閉
- **WHEN** 使用者搜尋不存在的關鍵字或按 `Escape`／「關閉」
- **THEN** 無結果時顯示空狀態；按 `Escape` 或「關閉」會收起面板

### Requirement: 即時程式碼解析顯示於右側 side pane

編輯模式 SHALL 將即時程式碼解析內容顯示在右側 side pane，MUST NOT 再以編輯頁 main 內的 inline aside 呈現。side pane SHALL 顯示目前草稿的區塊數／API 種類數、警告、可點選的區塊清單與所選區塊說明；點選區塊 SHALL 讓編輯器游標與捲動位置跳到對應行，離開編輯模式後 side pane SHALL 恢復模型概要。

#### Scenario: 即時解析顯示於右側 side pane
- **WHEN** 使用者處於編輯模式
- **THEN** 編輯頁 main 內沒有 `pytorch-inline-analysis` inline aside，右側 `#side-pane` 顯示「即時程式碼解析」區塊清單、區塊數／API 種類數、警告與所選區塊說明

#### Scenario: 點選右側區塊跳到編輯器行
- **WHEN** 使用者點選右側即時解析中的 `forward` 區塊
- **THEN** 該區塊標示為選取、說明更新，編輯器 textarea 游標與捲動位置移到 `def forward` 所在行，高亮層同步捲動

#### Scenario: 離開編輯恢復模型概要
- **WHEN** 使用者儲存並返回檢視或取消編輯
- **THEN** 右側 side pane 不再顯示即時程式碼解析，恢復顯示模型概要與所選製作記錄摘要

### Requirement: 語法主題設定搬遷

PyTorch 語法高亮主題的選擇、VS Code 主題匯入與錯誤訊息 SHALL 位於「設定 → PyTorch 主題」分類；設定 aside SHALL 列出該分類，side pane SHALL 顯示目前生效的 PyTorch 主題名稱。PyTorch 模組 main MUST NOT 再顯示主題選擇器或匯入按鈕，但 MUST 套用設定頁所選主題於原始碼與 tooltip 觸發後的高亮，並提示主題設定已移至設定。

#### Scenario: 在設定切換主題
- **WHEN** 使用者在「設定 → PyTorch 主題」將主題改為 Light+ 或匯入 VS Code 主題 JSON／JSONC
- **THEN** 設定頁即時顯示主題名稱與預覽，PyTorch 原始碼區套用相同主題，side pane 顯示目前主題

#### Scenario: PyTorch 模組不再有主題控制
- **WHEN** 使用者回到 PyTorch 模組
- **THEN** main 不再有語法主題下拉或「匯入 VS Code 主題…」按鈕，只顯示提示文字與原始碼

#### Scenario: 主題匯入錯誤
- **WHEN** 使用者在設定頁匯入無效主題檔
- **THEN** 設定頁顯示可讀錯誤訊息並維持原本主題

### Requirement: 交付後端訓練模式

PyTorch 模組 SHALL 提供「後端訓練」模式，讓使用者選擇後端資料根目錄中實際 EEG 資料集並設定 epochs、batch size、learning rate、seed、F1、D、F2、kernel length、dropout、每受試者檔案數與每檔 epochs 上限，將已儲存模型原始碼交付遠端 FastAPI 後端。後端 SHALL 先以 Python AST 白名單與 nn.Module／forward 結構檢查驗證原始碼，再以帶逾時且不繼承 API Token 的獨立 worker 子程序訓練；訓練 SHALL 只讀取 train／validation 受試者、在 train 上 fit 並凍結前處理統計、保存原始碼快照／checkpoint／模型 meta／訓練歷史與 validation 指標，工作狀態與歷史 MUST 持久化並可查詢。未設定後端時 SHALL 顯示引導且不提交任何工作；非法設定、原始碼或資料集 MUST 以結構化錯誤拒絕，失敗工作 MUST 標示 `failed` 與可讀原因。

#### Scenario: 交付訓練工作
- **WHEN** 使用者在後端訓練表單設定資料集 `eegmmidb@1.0.0`、epochs 與超參數後按「交付後端訓練」
- **THEN** 後端建立工作、回應 `PTJOB-NNNN`，UI 顯示排隊／訓練中／已完成狀態，完成後顯示 validation 指標、checkpoint hash 與「前往模型驗收」

#### Scenario: 預設後端引導
- **WHEN** App 尚未設定遠端後端 URL 而使用者開啟後端訓練模式
- **THEN** 顯示「後端執行模式需要遠端後端」與「前往遠端後端設定」按鈕，點擊後切換至設定模組的遠端後端分類

#### Scenario: 拒絕高風險原始碼
- **WHEN** 提交的模型原始碼匯入 `os`、呼叫 `eval`、存取 `__subclasses__`、使用 `while` 或缺少含 `forward()` 的 `nn.Module`
- **THEN** 後端回傳 `SOURCE_REJECTED` 或 `SOURCE_SYNTAX_ERROR`，不建立工作、不執行 worker

#### Scenario: 保留 test 受試者不進訓練
- **WHEN** 後端對 `eegmmidb@1.0.0` 執行訓練
- **THEN** 受試者切分為 train S001–S007、validation S008、reserved test S009–S010，訓練 worker 只讀取 train／validation 檔案，`model_meta.json` 的 preprocessing 標記 `fit_scope=train_only`、`frozen=true`

#### Scenario: 訓練失敗可追蹤
- **WHEN** 模型 forward 輸出形狀與類別數不符或 worker 逾時
- **THEN** 工作狀態為 `failed`，包含可讀錯誤訊息，且不可用於驗收

### Requirement: 工作台狀態精簡與資訊 tooltip

PyTorch 模組 main SHALL NOT 顯示 `.pytorch-context-strip` 或「目前工作台狀態」區塊；模型名稱／版本／原始碼路徑／所選製作記錄與日期 SHALL 改為滑鼠移入或鍵盤聚焦 `<h2>PyTorch 模型工作台</h2>` 時顯示的 tooltip，MUST NOT 以可見 `.pytorch-header-meta` 段落呈現。後端訓練模式的資料集說明文字 SHALL 改為 hover／focus `<h4>訓練資料集（實際 EEG）</h4>` 的 tooltip；可見 `<span>資料集</span>` 標籤 MUST 移除，改為 hover／focus `<select aria-label="訓練資料集">` 時的 tooltip（內容須包含「資料集」）。各 tooltip SHALL 以 `role="tooltip"` 與 `aria-describedby` 關聯，離開、失焦或按 `Escape` 時關閉。

#### Scenario: 移除目前工作台狀態 strip
- **WHEN** 使用者進入 PyTorch 模組
- **THEN** main 內沒有 `.pytorch-context-strip` 或「目前工作台狀態」元素，也沒有「主題設定已移至…」或模型中繼資料的可見段落

#### Scenario: 標題 hover 顯示模型中繼資料
- **WHEN** 使用者將滑鼠移入或鍵盤聚焦 `<h2>PyTorch 模型工作台</h2>`
- **THEN** 顯示 `role="tooltip"`，包含模型名稱、版本、原始碼路徑與所選記錄（例如 `EEGNet · 0.1.0 · backend/training/eegnet.py · 記錄 baseline-v1（2026-12-20）`），h2 的 `aria-describedby` 指向該 tooltip；移出、失焦或按 Escape 後 tooltip 關閉且 `aria-describedby` 移除

#### Scenario: 訓練資料集標題 hover 顯示切分說明
- **WHEN** 使用者在後端訓練模式將滑鼠移入或聚焦 `<h4>訓練資料集（實際 EEG）</h4>`
- **THEN** 顯示 tooltip「從後端資料根目錄讀取實際 EEG，依受試者排序切分；保留 test 受試者只供驗收，不進訓練 worker。」，原本的可見說明段落不存在

#### Scenario: 資料集下拉選單 hover 顯示標籤 tooltip
- **WHEN** 使用者將滑鼠移入或聚焦 `<select aria-label="訓練資料集">`
- **THEN** 顯示包含「資料集」與選擇說明的 `role="tooltip"`，select 的 `aria-describedby` 指向該 tooltip；可見的 `<span>資料集</span>` 標籤不存在，移出後 tooltip 關閉

### Requirement: 訓練歷史顯示於右側 side pane 與訓練資料集版面

後端訓練模式 SHALL 將「後端訓練歷史」顯示在右側 side pane（`aria-label="後端訓練歷史"`），main MUST NOT 再呈現 `.pytorch-jobs-panel` 或重複的訓練歷史清單。side pane 訓練歷史 SHALL 顯示工作數／完成數、重新整理控制、無工作或未設定後端時的空狀態，以及每筆工作的狀態、模型版本、時間、資料集、超參數摘要、原始碼／checkpoint hash、錯誤訊息與訓練指標；已完成工作 SHALL 提供「前往模型驗收」按鈕。訓練資料集區塊 SHALL 以獨立卡片呈現 train、validation 與保留 test 的受試者晶片與人數，並標示 test 受試者不會被訓練 worker 讀取；下方 SHALL 顯示格式、檔案總數與備註。離開訓練模式後 side pane SHALL 恢復模型概要。

#### Scenario: 訓練模式顯示歷史於右側 side pane
- **WHEN** 使用者切換至「後端訓練」且後端尚無訓練工作
- **THEN** main 內沒有 `.pytorch-jobs-panel` 或「後端訓練歷史」region；右側 side pane 顯示「後端訓練歷史」、`0 筆 · 0 筆完成` 與尚無工作提示，且不再顯示模型概要

#### Scenario: 訓練資料集切分卡片
- **WHEN** 所選資料集為 `eegmmidb@1.0.0`（10 位受試者）
- **THEN** 訓練資料集區塊顯示訓練 train（7 位：S001–S007）、驗證 validation（1 位：S008）、保留 test（驗收）（2 位：S009、S010）三張卡片與受試者晶片，test 卡片顯示「訓練 worker 不會讀取」，下方顯示格式、檔案總數與備註

#### Scenario: 交付訓練後更新右側歷史
- **WHEN** 使用者送出訓練設定並完成工作
- **THEN** 工作卡片只出現在右側 side pane 的「後端訓練歷史」，顯示狀態、驗證指標與「前往模型驗收」按鈕，side pane 計數更新為 `1 筆 · 1 筆完成`

#### Scenario: 前往驗收與離開訓練模式
- **WHEN** 使用者點擊右側工作卡片的「前往模型驗收」
- **THEN** 模式切換為驗收，右側 side pane 不再顯示後端訓練歷史，恢復模型概要

### Requirement: 以實際 EEG 資料進行模型驗收與歷史比較

PyTorch 模組 SHALL 提供「模型驗收」模式，允許對已完成的後端訓練工作選擇後端資料根目錄中的實際 EEG 資料集，以該資料集保留的 test 受試者執行驗收。後端 worker SHALL 驗證模型原始碼快照與 checkpoint SHA-256、以 `torch.load(weights_only=True)` 載入 state_dict、沿用訓練時凍結的前處理統計且不重新 fit、重算 accuracy、balanced accuracy、macro F1、Cohen's κ、混淆矩陣與 per-class precision／recall／F1／support。每次驗收 SHALL 保存為不可覆寫歷史報告，MUST 包含與前次驗收的 balanced accuracy 差異、是否為目前最佳與可解釋研判；比較報表 SHALL 依 balanced accuracy 排名，列出跨模型／跨設定的洞察與下一步建議，並明確標示僅供研究、非臨床診斷用途。

#### Scenario: 對已完成模型執行驗收
- **WHEN** 使用者選擇已完成的訓練工作與 `eegmmidb@1.0.0` 並按「以實際 EEG 資料執行驗收」
- **THEN** 後端只對 test 受試者 S009、S010 推論，回傳 `PTEVAL-NNNN` 報告，UI 顯示 balanced accuracy、accuracy、macro F1、Cohen's κ、混淆矩陣、各類別指標與完成時間

#### Scenario: 歷史比較與研判
- **WHEN** 已有兩次以上完成的驗收
- **THEN** 比較報表顯示排名表、目前最佳模型與分數、相鄰驗收差異、設定 diff、超參數分組平均或樣本數提醒的研判，以及下一步建議

#### Scenario: 未完成工作不可驗收
- **WHEN** 對排隊中、訓練中或失敗的工作呼叫驗收
- **THEN** 後端回傳 `JOB_NOT_COMPLETED`，不建立驗收報告

#### Scenario: 驗收失敗仍留下紀錄
- **WHEN** 驗收 worker 因 checkpoint 損毀、模型無法載入或 EEG 擷取失敗而未完成
- **THEN** 回傳失敗報告（`status: failed`、可讀 `error`），納入失敗紀錄但不列入排名

### Requirement: 後端工作台安全與持久化邊界

後端工作台端點 SHALL 沿用 `MIA_BACKEND_API_TOKEN` Bearer 驗證（未設定時為開發模式），錯誤 MUST 為結構化 JSON 且不洩漏 Token、PHI 或未授權檔案內容。資料集 MUST 僅由後端資料根目錄 `raw/<dataset-id>/<version>/` 掃描，拒絕不安全 segment、symlink 與越界；模型原始碼與設定 SHALL 有大小與範圍上限；前置訓練／驗收狀態 MUST 以鎖與原子寫入持久化，重啟後仍能查詢。worker MUST 以獨立子程序、逾時與最小環境變數執行，但本版不宣稱其等於核心級或容器級沙箱，文件 MUST 明列此限制與後續容器化建議。

#### Scenario: API 認證
- **WHEN** 未帶 Bearer Token 呼叫 `/api/v1/pytorch/workbench/context` 或提交訓練，而後端設定了 Token
- **THEN** 回傳 HTTP 401，不執行任何狀態變更

#### Scenario: 查無資料集或工作
- **WHEN** 提交訓練時 datasetId／version 不存在，或查詢不存在的 jobId
- **THEN** 回傳 HTTP 404 與結構化錯誤碼（`DATASET_NOT_FOUND`／`JOB_NOT_FOUND`）

#### Scenario: 狀態跨重啟保留
- **WHEN** 後端程序重啟後再次查詢 context
- **THEN** 先前完成的訓練工作、驗收報告與比較排名仍由 `pytorch-workbench/state.json` 載入

#### Scenario: 文件與 UI 明示非臨床用途
- **WHEN** 使用者檢視驗收表單與比較報表
- **THEN** 顯示驗收只使用保留 test 受試者、不重新 fit 前處理，且結果僅供研究／模型設計參考、非臨床診斷用途

### Requirement: A0／A1 已實作狀態

PreprocessingContract（A0）與 Model Trust Gate（A1）已於後續 change 實作並歸檔；介面、報告與文件 MUST 反映實際狀態：`legacy_unversioned` 維持唯讀、不回填 metadata；threshold 尚為 `provisional` 或 final holdout 未就緒時正式 Gate MUST 為 `not_executed`；不得將 `inconclusive` 當成通過或宣稱臨床診斷。

#### Scenario: 狀態標示與 legacy 邊界
- **WHEN** 使用者查閱 UI、API 或報告中的 A0／A1 狀態
- **THEN** 顯示實際契約／ Gate 狀態與非臨床研究用途聲明；legacy 模型不得取得新契約資格或 A1 `passed`

### Requirement: PreprocessingContract 綁定與拒絕條件

PyTorch 工作台的訓練工作與模型驗收 MUST 綁定有效的 `PreprocessingContract` 與統計 artifact hash（`contract_sha256`、`stats_sha256`）；訓練完成後產生的 metadata／模型 bundle MUST 記錄契約版本、單位、有序通道、濾波器 family／phase、視窗 `n_times`、標準化 profile 與類別順序。以新契約訓練或驗收時，若模型契約與資料／前處理契約不一致、缺必要欄位、形狀或通道順序不符，MUST 以結構化錯誤拒絕（例如 `CONTRACT_MISMATCH`、`STATS_HASH_MISMATCH`、`MODEL_INPUT_MISMATCH`），不得靜默重採樣、轉單位或沿用舊統計。

#### Scenario: 新訓練保存契約與統計身分
- **WHEN** 使用新契約訓練一個 EEGNet 模型並完成
- **THEN** job metadata 與模型 bundle 同時包含 `contract_sha256`、`stats_sha256`、完整契約版本與切分資訊；重新開啟或驗收時可驗證一致

#### Scenario: 驗收契約不符
- **WHEN** 以新契約資料或不同標準化統計對不符契約的模型執行新驗收流程
- **THEN** 後端回傳 `CONTRACT_MISMATCH`／`STATS_HASH_MISMATCH`，不執行推論、不產生新契約驗收報告

### Requirement: Legacy 模型唯讀邊界

既有未含契約的 PyTorch 工作台 job／模型（例如固定 1–40 Hz、128 Hz、0.5–3.5 s、385 samples、train-only z-score 的 legacy 紀錄）MUST 標記為 `legacy_unversioned` 並保留原語意、唯讀。系統 MUST NOT 自動補造其契約／統計 hash、approval、audit、CI 或 Gate metadata，也不得將其用於新契約線上部署或 A1 PASS 宣告；新欄位只由新流程產生，legacy 紀錄不因欄位新增而自動取得新版 A1 資格或可部署性。可查詢歷史與依原 legacy 語意評估；本階段不提供遷移工具，未來另開 change 並要求重新前處理／訓練／評估。

#### Scenario: Legacy 紀錄不回填且無遷移工具
- **WHEN** 讀取既有 385 samples 模型、舊訓練工作或歷史驗收紀錄
- **THEN** 系統顯示 `legacy_unversioned` 與原始狀態，不提供自動轉新契約工具，不補造 contract／stats hash、approval、audit、CI 或 Gate metadata，不因新增欄位取得新版 A1 資格或部署資格

### Requirement: A1 Model Trust Gate 呈現與既有驗收邊界

PyTorch 工作台的後端與 UI SHALL 提供 A1 Model Trust Gate 結果的查詢與顯示，包含整體與各檢查狀態（`passed`／`failed`／`inconclusive`／`not_executed`）、原因、metric／CI／threshold／threshold status、契約與模型 hash、development 與 S011+ final holdout 切分、pilot／正式標示、seeds 與環境版本。既有不可變驗收與保留 test 邊界 MUST 沿用；A1 使用 development subjects，最終驗收使用獨立 final holdout（≥10 位未參與開發），且 A1 調參後不得把同一 test 結果宣稱獨立驗收。既有驗收指標與歷史排名行為 SHALL 維持並新增契約與 Gate 狀態欄位；`failed`／`inconclusive`／`not_executed`／`provisional` 不得被 UI 隱藏或改寫為通過；報表 MUST 標示研究用途、非臨床診斷。

#### Scenario: 查詢 Gate 結果
- **WHEN** 使用者開啟已完成 A1 評估模型的 Gate 報表
- **THEN** API 回傳整體與各檢查四態狀態、metric、CI、threshold、原因與 `contract_sha256`；UI 分別顯示通過／失敗／未定／未執行與「研究用途、非臨床診斷」聲明

#### Scenario: Pilot 與正式 Final Holdout 隔離
- **WHEN** 執行 A1 pilot 與正式評估
- **THEN** pilot 只使用 development subjects（`eegmmidb` 為 S001–S008）；正式 A1 的 final holdout 須自 S011+ 依預先註冊規則選取至少 10 位未參與開發且取樣率一致者，與 pilot／development 分開記錄；S009–S010 不可作為唯一正式 final holdout；報告顯示 pilot／正式標示與各自 split hash

#### Scenario: Legacy 模型 Gate 狀態
- **WHEN** 對 legacy 模型查詢或嘗試建立新 A1 模型 Gate 報告
- **THEN** 顯示缺少有效契約／`legacy_unversioned`，整體不得為 `passed`，且不回填 legacy 缺失的 metadata

### Requirement: PyTorch 容器 worker 與治理 UI

PyTorch 後端 SHALL 支援 opt-in Docker worker：`MIA_PYTORCH_WORKER_RUNTIME=docker` 需 `sha256:` 固定 digest，以 `--network none`、唯讀 rootfs、非 root、cap-drop ALL、no-new-privileges 與資源限制執行，只掛載 job dir 可寫與 data root 唯讀；digest 缺失／不符、Docker 不可用或逾時 MUST 拒絕或清理且不回退本機。UI SHALL 顯示 worker runtime、A1 門檻政策、模型卡與治理 audit，並提供人工門檻凍結表單。

#### Scenario: Docker worker 隔離與 digest 檢查
- **WHEN** 設定 docker runtime 與固定 digest 並提交訓練或驗收工作
- **THEN** 後端先檢查 image digest，再以受限容器執行 worker；若 digest 缺失或不符、映像不可用或容器逾時，工作失敗並顯示可讀原因且不修改 active 模型

#### Scenario: 顯示 worker runtime
- **WHEN** 後端工作台 context 回傳 worker runtime 狀態
- **THEN** 訓練與驗收畫面顯示 Docker 固定 digest（附 digest 前綴）或本機受限子程序，不將 opt-in Docker runtime 誤示為預設

#### Scenario: 人工凍結門檻
- **WHEN** 使用者在 UI 填寫 baseline model、evidence SHA-256、確認人與時間並明確勾選確認
- **THEN** 主程序呼叫治理 API 凍結政策；未填完整或未勾選時按鈕停用，系統不自動確認

### Requirement: PyTorch 研究實驗引擎（多 seed／k-fold／channel ablation）

PyTorch 工作台後端 SHALL 提供研究實驗 API，以已完成訓練工作快照或模型來源執行多 seed、subject-wise k-fold 與 inference-time channel ablation（只遮蔽指定通道，不改原始資料）。實驗 MUST 保存 kind、seeds、config、trials、per-subject 指標、experiment SHA-256 與研究用途／非臨床聲明；報表 MUST 以受試者為單位呈現 bootstrap CI（少於 2 位明示不可用），受試者 < 5 或 seed < 5 加註小樣本警告；ablation MUST 呈現配對差異、CI 與 effect size，MUST NOT 宣稱因果或取代 A1 Gate。k-fold 切分 MUST 以受試者為單位且 train／test 不重疊。UI SHALL 在模型驗收模式提供實驗表單與摘要。

#### Scenario: 多 seed 實驗
- **WHEN** 使用者以已完成訓練工作建立 multi_seed 實驗
- **THEN** 後端依指定 seeds 各自訓練並以保留 test 受試者評估，回傳每 trial 指標、per-subject 指標、平均與 seed 變異摘要及 experiment SHA-256

#### Scenario: subject-wise k-fold 實驗
- **WHEN** 使用者建立 k_fold 實驗並指定折數
- **THEN** 後端將受試者分為不重疊測試折，每折僅以其他受試者訓練／驗證，回傳各折與受試者層級 CI，並拒絕不足受試者或非法折數

#### Scenario: Channel ablation 實驗
- **WHEN** 使用者建立 ablation 實驗並指定通道
- **THEN** 後端對同一 checkpoint 執行完整與遮蔽指定通道的推論，保存實際遮蔽通道、配對差異、CI／effect size 可用性與非因果聲明；找不到指定通道時回傳 `ABLATION_CHANNEL_NOT_FOUND` 並使實驗失敗且不產生成功摘要

### Requirement: 模型版本生命週期與不可變治理紀錄

Model Trust governance SHALL 提供模型版本生命週期儲存與 API：以已完成且契約綁定的訓練工作與驗收報告建立 `candidate` 版本，狀態僅允許 `candidate → reviewed → promoted → retired`，每次轉換 MUST 要求非空操作者與理由並寫入新的不可變快照（舊修訂不可覆寫）與 append-only audit；`promoted` MUST 要求引用已儲存的 A1 Gate 報告且其 `overall.status=passed`，否則回 `GATE_NOT_PASSED`；legacy／未綁定契約或訓練／驗收不一致的資料 MUST 被拒絕。UI SHALL 顯示版本狀態、Gate 狀態、model card／checkpoint hash、歷史與人工轉換表單，且 MUST NOT 提供修改歷史報告的功能；所有版本與報告 MUST 標示研究用途、非臨床診斷。

#### Scenario: 建立候選版本
- **WHEN** 使用者以已完成且有契約綁定的訓練工作與驗收報告建立模型版本
- **THEN** 系統寫入不可變 candidate 快照、可重現 lineage 與 model card，並回傳模型版本 id 與 snapshot hash

#### Scenario: 人工生命週期轉換
- **WHEN** 使用者依序填寫操作者與理由將 candidate 轉為 reviewed、reviewed 轉為 promoted、promoted 轉為 retired
- **THEN** 每次轉換產生新修訂快照並保留先前修訂；未提供操作者／理由或跳級轉換被拒絕，promoted 未具 passed Gate 報告時被拒絕

#### Scenario: 快照遭竄改
- **WHEN** 已儲存的模型版本快照內容被修改
- **THEN** 讀取與轉換回傳 `MODEL_VERSION_INTEGRITY_FAILED`，不採用遭竄改狀態

### Requirement: 進階訓練選項與 checkpoint 續訓

PyTorch 訓練設定 SHALL 支援 LR scheduler、early stopping、class weight、AMP、gradient accumulation／clipping、`torch.compile` 與 checkpoint resume；後端 MUST 驗證範圍並拒絕非法設定，保存 `effectiveTrainingOptions` 與 `resume_state.pt`。CPU 請求 AMP MUST 記錄 `ampReason=requires_cuda` 且不宣稱生效；compile 失敗回退並記錄原因。已完成 job SHALL 經 `POST /api/v1/pytorch/workbench/training-jobs/{id}/resume` 建立新 job 續訓且舊 job 不變；UI MUST 提供進階選項表單、生效狀態與續訓控制。

#### Scenario: 交付含進階選項的訓練工作
- **WHEN** 使用者於後端訓練頁設定 scheduler step、early stopping、class weight、gradient accumulation／clipping、AMP 與 torch.compile 後送出
- **THEN** API 收到完整 config；job 回傳 `effectiveTrainingOptions` 與 `resume_state.pt`，CPU 上 AMP 顯示未生效原因，歷史卡片顯示實際選項

#### Scenario: 從 checkpoint 續訓
- **WHEN** 使用者對已完成訓練工作點擊「從 checkpoint 續訓」
- **THEN** 後端建立新 job 並記錄 `resumedFromJobId`，載入 `resume_state.pt` 繼續訓練；原 job 與 checkpoint 保持不變

#### Scenario: 非法進階設定被拒
- **WHEN** 送出不在白名單的 scheduler 或超出範圍的 step／patience／accumulation 數值
- **THEN** 後端回傳 `CONFIG_INVALID`，不建立訓練工作

### Requirement: 單一超參數掃描與配對顯著性檢定

研究實驗引擎 SHALL 支援 `kind=sweep`：只允許白名單單一超參數、2–8 個去重值（整數參數 MUST 為整數），並自動將 config 基準值納入為 `baseline` variant；其餘 variant 命名為 `<parameter>=<value>`。後端 MUST 以共同 test 受試者計算 paired t-test、bootstrap 95% CI、Cohen's d 與 Holm-Bonferroni 校正後 p 值；共同受試者少於 2 位時 MUST 標示 `available:false` 且不產生 p 值。摘要 MUST 包含小樣本警告、僅供研究與非因果／非臨床聲明。UI SHALL 可提交 sweep 並顯示各 variant 的配對受試者數、平均差、CI、p 值、校正後 p 值、顯著性與解讀，無效輸入時停用送出。

#### Scenario: 產生單一超參數掃描摘要
- **WHEN** 使用者以 dropouts 數值 `0.1,0.2` 對已完成 job 建立 sweep 實驗
- **THEN** 實驗報告含 `sweep` 摘要、baseline 與 `dropout=0.2` 等 variants、paired 統計與 Holm 校正；UI 顯示 `超參數掃描結果` 表格

#### Scenario: 共同受試者不足
- **WHEN** 某 variant 與 baseline 沒有至少 2 位共同 test 受試者
- **THEN** 該列 `available=false`、p 值為空並在 UI 標示受試者不足，不捏造顯著性

#### Scenario: 拒絕無效掃描範圍
- **WHEN** 掃描值少於 2 個、重複、超過 8 個或整數參數含小數
- **THEN** UI 停用送出且後端回傳 `EXPERIMENT_SWEEP_INVALID`

### Requirement: 模型匯出、效能量測、跨受試者校準與校準視覺化

PyTorch 工作台 SHALL 為已完成訓練工作提供 ONNX 與 TorchScript 匯出及數值 parity 檢查（固定 dummy input、紀錄 `maxAbsDiff`／`atol`／`parityPassed`／input／output shape／SHA-256）；SHALL 提供模型大小、CPU／GPU latency（p50／p95／mean）與 process RSS／CUDA 記憶體峰值量測；SHALL 提供 D 階段 AdaBN／fine-tune 跨受試者校準，預設使用 job validation 受試者、自訂受試者 MUST NOT 與保留 test 重疊，來源 checkpoint MUST 保持不變。驗收報告 SHALL 保存 calibration bins、ECE、Brier、ROC 與列正規化混淆矩陣；UI MUST 顯示可靠度圖、正規化混淆矩陣與匯出／量測／校準面板及可讀錯誤。

#### Scenario: 匯出 parity 並登錄模型 artifact
- **WHEN** 使用者點擊匯出 ONNX 或 TorchScript
- **THEN** 後端重建模型比對輸出、回傳 parity 與 artifact id；UI 顯示一致狀態、shape、hash、local-only 分類；匯出紀錄保存於 job

#### Scenario: 效能量測與無 CUDA 回退
- **WHEN** 使用者在無 CUDA 的後端執行效能量測
- **THEN** 報表含模型大小、CPU latency、process peak RSS，GPU latency 明確標示 `cuda_unavailable`；UI 顯示同樣欄位

#### Scenario: 校準不得包含保留 test 受試者
- **WHEN** 請求 AdaBN／fine-tune 且 calibrationSubjects 包含 test 受試者
- **THEN** 後端回傳 `ADAPT_SPLIT_INVALID` 且不產生 adapted checkpoint；合法校準回傳 `sourceModelUnchanged=true`

#### Scenario: 驗收可靠度圖與正規化矩陣
- **WHEN** 驗收報告含 calibration 與 `confusionMatrixNormalized`
- **THEN** UI 渲染可靠度圖（ECE／Brier）、列正規化混淆矩陣與原混淆矩陣，不隱藏研究用途聲明

### Requirement: PyTorch 官方文件與可選本機 LLM 導讀

PyTorch 原始碼分析 SHALL 為使用的 API 產生官方文件連結並在 tooltip 顯示；系統 SHALL 可選設定本機 OpenAI 相容 LLM 端點（僅允許 loopback 位址）以產生區塊白話導讀，未設定或停用 MUST NOT 影響規則 tooltip 或對外連網。導讀結果 MUST 標示「AI 生成（本機 LLM）」、模型與免責聲明，並依來源 SHA-256／區塊／模型快取；錯誤 SHALL 以可讀訊息顯示且保留規則 tooltip。設定頁 SHALL 提供 endpoint、模型、啟用與儲存控制；環境變數可覆寫設定。

#### Scenario: tooltip 顯示官方文件與 LLM 導讀
- **WHEN** 使用者 hover 含 `nn.Linear` 的區塊並點擊「本機 LLM 導讀」
- **THEN** tooltip 顯示 PyTorch 官方文件 URL；主程序呼叫 loopback endpoint 後 UI 顯示 AI 生成徽章、導讀內容與免責聲明

#### Scenario: 本機 LLM 未設定或失敗
- **WHEN** 使用者未設定 LLM 或端點回傳錯誤
- **THEN** 規則 tooltip 仍可用；LLM 錯誤以可讀 alert 顯示，不捏造導讀

#### Scenario: 儲存本機 LLM 設定
- **WHEN** 使用者在設定頁輸入 loopback endpoint、模型並勾選啟用後儲存
- **THEN** 設定經驗證後持久化，UI 顯示已儲存；非 loopback endpoint 被拒絕

### Requirement: 資料檔案 SHA-256 provenance 與 golden holdout 鎖定

自動化 workflow SHALL 為後端資料集每個 EEG 檔案計算 SHA-256 並寫入不可變 provenance manifest（含 `manifest_sha256`、subject、sizeBytes 與 snapshot 指標）；相同內容 MUST 為 idempotent，內容竄改 MUST 回 `PROVENANCE_INTEGRITY_FAILED`，不同記錄衝突 MUST 回 `PROVENANCE_CONFLICT`。系統 SHALL 能鎖定 golden holdout 受試者並保存 provenance 綁定；與既有鎖不一致 MUST 回 `HOLDOUT_LOCK_CONFLICT`。HPO、early stopping、SWA 選擇與 AdaBN 校準 MUST NOT 使用 golden holdout 受試者，違反 MUST 回 `HOLDOUT_LEAKAGE`。訓練切分與 LOSO／受試者分組規劃 MUST 使 train／validation／test 受試者互不重疊且排除 golden holdout 於開發折外。

#### Scenario: 記錄與驗證資料 provenance
- **WHEN** 使用者對 `eeg-fixture@1.0.0` 請求記錄 provenance
- **THEN** 回傳含逐檔 SHA-256 與 `manifestSha256` 的不可變 manifest，再次請求相同內容回傳相同 hash；檔案被修改後 verify 回報不符

#### Scenario: 鎖定 golden holdout 並阻止洩漏
- **WHEN** 自動化流程鎖定 test 受試者為 golden holdout 後嘗試以重疊受試者作為 tuning／calibration 資料
- **THEN** 系統回傳 `HOLDOUT_LEAKAGE`，training／HPO 的 split 不含任何 golden holdout 受試者

#### Scenario: 受試者分組與 LOSO 切分無重疊
- **WHEN** 對 4 位受試者規劃 `loso` 或 `grouped` 切分且鎖定 1 位 golden holdout
- **THEN** 每個 fold 的 train 與 validation 受試者互斥，且不含 golden holdout；golden holdout 僅出現在最終評測

### Requirement: 資料品質檢查、因果濾波、EA 與 IQR 髒樣本剔除

PyTorch worker SHALL 支援 contract 的 `average_reference`、causal IIR SOS bandpass（`family=iir`,`phase=causal`）與 frozen EA 校準，並維持 legacy zero-phase FIR 行為。EA 校準矩陣 MUST 只由 train epochs 以 `freeze_ea_calibration` 計算並凍結於 `stats_artifact`，評估時 MUST 以 `apply_frozen_ea` 驗證 hash 與 metadata。系統 SHALL 提供 channel flatline／非有限值檢查與 IQR epoch 剔除；剔除門檻 MUST 只由 train 統計決定，至少保留 1 個 epoch，validation／test MUST NOT 被剔除；結果 MUST 記錄於 `model_meta.dataQuality`。IQR 剔除 MUST 可由 config `rejectIqrOutliers`／`iqrK` 控制。

#### Scenario: causal 濾波與 EA 訓練
- **WHEN** 以 `filterMode=causal`、`referenceType=average_reference`、`eaEnabled=true` 提交訓練
- **THEN** 契約記錄 causal IIR 與 EA 設定，stats artifact 含 train-only EA 校準矩陣與 hash；驗收重建 frozen EA 後可完成推論

#### Scenario: IQR 剔除離群 epoch
- **WHEN** train epochs 中含明顯振幅離群的 epoch 且啟用 `rejectIqrOutliers`
- **THEN** worker 剔除該 epoch 並記錄 removed 數量與門檻，validation 樣本不被剔除

#### Scenario: EA 校準逸出 train split
- **WHEN** EA 校準來源 split 標示 test 或受試者與評估 holdout 重疊
- **THEN** 系統回傳 `EA_CALIBRATION_LEAKAGE` 且不產生模型

### Requirement: 自動化訓練配方與可追溯生效選項

PyTorch 訓練設定 SHALL 支援 AdamW、weight decay、warmup＋cosine 學習率、label smoothing、WeightedRandomSampler、EEGNet depthwise max-norm、時間遮罩／通道 dropout／高斯雜訊增強、SWA 權重平均與單 batch 過擬合 sanity check；非法數值 MUST 回 `CONFIG_INVALID`。實際生效選項（含 AMP／compile fallback 原因、SWA 是否採用、sanity check 結果與 max-norm layer 數）MUST 記錄於 `effectiveTrainingOptions` 與 `model_meta.json`；early stopping MUST 還原最佳 validation 權重。sanity check 若 loss 未下降 MUST 回 `SANITY_CHECK_FAILED`。

#### Scenario: 以完整配方訓練
- **WHEN** 使用者提交 `optimizerType=adamw`、`lrWarmupEpochs=1`、`labelSmoothing=0.1`、`sampler=weighted`、`eegnetMaxNorm=1`、增強參數、`swaEpochs=1` 與 `overfitSanityCheck=true`
- **THEN** 訓練完成，`effectiveTrainingOptions` 包含 optimizer、warmup、labelSmoothing、sampler、maxNormLayerCount、augmentation、swa 與 sanityCheck 結果；舊有設定仍維持 backward compatible

#### Scenario: 非法配方被拒
- **WHEN** 送出超出範圍的 `labelSmoothing`、`lrWarmupEpochs`、`iqrK` 或未知 optimizerType
- **THEN** 後端回傳 `CONFIG_INVALID`，不建立訓練工作

### Requirement: 完整評測指標、P10 最差受試者與 baseline ladder

自動化評測 SHALL 輸出 balanced accuracy、Macro-F1、Cohen's κ、log loss、ECE／Brier 校準指標、per-subject 指標與 `subjectSummary`（mean、std、P10 worst-tail、min、max、worstSubject）。系統 MUST 以 numpy／scipy 等價實作 Dummy、CSP+LDA 與 Riemann MDM baseline，並對同一 golden holdout 輸出 Dummy → 傳統 baseline → Champion → Challenger 的 baseline ladder；資料退化或非二元 MUST 標示 `available:false` 與原因，不得捏造指標。

#### Scenario: 自動化評測產生指標與 baseline ladder
- **WHEN** 對已完成訓練工作執行自動化評測
- **THEN** 報告含 logLoss、cohenKappa、macroF1、subjectSummary.p10、worstSubject 與 baseline ladder 的 dummy／csp_lda／riemann_mdm／champion 列，每列有 metrics 或 available:false 原因

#### Scenario: 二元 CSP+LDA 與 Riemann MDM 數值穩定
- **WHEN** 以可分的合成 2-class epochs 訓練 baselines
- **THEN** Dummy 使用 train 先驗，CSP+LDA 與 Riemann MDM 回傳可用指標，且 baseline 僅在 train split 擬合、在 holdout 評估

### Requirement: HPO、本機實驗帳本與資料量／漂移觸發重訓

系統 SHALL 提供本機多階段 HPO：白名單參數、每參數 2–8 個合法去重值、`maxTrials` ≤ 30、依 validation 指標中位數 pruning，並記錄 trial 的 jobId、params、objective 與狀態；非法設定 MUST 回 `HPO_CONFIG_INVALID`。系統 SHALL 提供 SQLite WAL append-only hash chain 實驗帳本，事件含 runId、kind、payload 與連鎖 hash；竄改 MUST 回 `LEDGER_INTEGRITY_FAILED`。系統 SHALL 比較目前 provenance 與 job 綁定 provenance（新增／變更檔案）及凍結 channel 統計（漂移門檻），回報 `new_data`／`data_drift` 觸發；`autoSubmit=true` 且觸發時 SHALL 建立重訓 job 並記錄，但不使用 golden holdout 於訓練。

#### Scenario: 多階段 HPO 與 pruning
- **WHEN** 對已完成 job 提交 2 階段、`maxTrials=2` 的 dropout／learningRate 搜尋
- **THEN** study 含各 trial 的 jobId、params、stage、objective 與 pruned/completed 狀態，選出最佳 trial 並寫入 ledger 事件

#### Scenario: 實驗帳本防竄改
- **WHEN** 直接修改 ledger SQLite 的事件 payload
- **THEN** verify 回傳 `LEDGER_INTEGRITY_FAILED`，不宣稱帳本有效

#### Scenario: 新資料與漂移觸發重訓
- **WHEN** 已綁定 provenance 的資料集新增檔案或通道統計偏移超過門檻後呼叫 triggers/check 且 `autoSubmit=true`
- **THEN** 報告回報 `new_data`／`data_drift` 觸發與建議，並建立新的重訓 job，記錄 triggerJobId

### Requirement: 自動化上線閘門、Champion 晉升與安全 reload／rollback

自動化評測 SHALL 執行 provenance／holdout、主要指標、baseline ladder、Fp1/Fp2 遮蔽、>40 Hz 純雜訊、ONNX parity 與 P99 latency checks，逐項回報四態並保存不可變報告。Champion 晉升 MUST 要求 gate `passed`（否則 `GATE_NOT_PASSED`）且勝過現任 Champion（否則 `CHALLENGER_NOT_BETTER`）；通過後 SHALL 以 `HotReloadService` warm-up 與 contract-guarded reload 才更新 Champion，失敗回 `RELOAD_FAILED` 並保留原 Champion。Rollback 無前版 MUST 回 `NO_PREVIOUS_CHAMPION`。正式 A1 Gate 與 `provisional` 邊界 MUST 維持不變。

#### Scenario: Gate 未通過不得晉升
- **WHEN** 以嚴格 policy（如 `minBalancedAccuracy=1.0` 或 `maxP99LatencyMs=0.0001`）執行評測後嘗試晉升
- **THEN** gate `overall.status` 為 `failed`，晉升回傳 `GATE_NOT_PASSED` 且 Champion 不變

#### Scenario: 通過 gate 的 Challenger 晉升與 reload
- **WHEN** 自動化評測在寬鬆但仍明確記錄的 policy 下全部 checks passed，且尚無 Champion 或新分數較高
- **THEN** 晉升成功、Champion 更新、`HotReloadService` reload 歷史含 warm-up 成功紀錄、Artifact Registry 有對應 artifact，帳本可見 promotion 事件

#### Scenario: Rollback 還原前版 Champion
- **WHEN** 已有前版 Champion 時呼叫 rollback
- **THEN** active 切回前版並通過 warm-up 驗證，reload 歷史記錄 rollback；無前版時回傳 `NO_PREVIOUS_CHAMPION`

#### Scenario: 契約不同模型 reload 被拒
- **WHEN** 嘗試以不同 contractSha256 的模型對目前 active 進行 reload 且未明確允許
- **THEN** 回傳 `CONTRACT_MISMATCH`，目前 active 與 Champion 保持不變

### Requirement: 自動化 API、角色分離與研究治理 UI

系統 SHALL 於 `/api/v1/pytorch/workbench/automation/*` 提供 context、provenance、quality、hpo、evaluations、promotions、reload／rollback 與 triggers API；角色分類 MUST 依 `service_roles.py` 的 training／evaluation／shared 前綴並維持 scoped token 拒絕。前端 SHALL 以 `PyTorchAutomationPanel` 整合於 PyTorch 驗收頁，顯示 provenance、品質、HPO、gate、baseline ladder、P10、Champion 與 reload／rollback／重訓控制，並保留研究用途／非臨床聲明；外部驗證 MUST 維持 blocked，不得宣稱臨床或外部準確度。

#### Scenario: 角色與 scoped token 存取自動化 API
- **WHEN** 後端角色為 training、evaluation 時分別呼叫 automation 的 hpo／triggers 與 evaluations／promotions
- **THEN** 相符角色與 token 可存取，跨角色回 `403 SERVICE_ROLE_FORBIDDEN`，缺 token 回 `401 SERVICE_TOKEN_REQUIRED`，context 以符合 shared 規則存取

#### Scenario: 前端顯示自動化結果與操作
- **WHEN** 使用者在 PyTorch 驗收頁查看自動化面板並觸發 provenance、HPO、評測或晉升操作
- **THEN** 面板顯示 provenance hash、HPO 最佳 trial、gate 檢查、baseline ladder、P10 與 promotion／reload 結果，錯誤以可讀訊息呈現，不隱藏研究用途聲明
