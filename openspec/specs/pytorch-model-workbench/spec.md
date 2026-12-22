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
