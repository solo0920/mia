# Spec Delta

## Purpose

定義 MIA 的 PyTorch 模型工作台模組：導覽入口、模型目錄契約、aside 製作記錄、main 原始碼與 VS Code 主題語法高亮、右側模型概要、後端開發工具與安全邊界。

## ADDED Requirements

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
