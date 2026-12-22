# Design

## Context

見 `proposal.md` 與 delta specs。以下說明實作決策、資料契約與安全邊界。

### 現況盤點

- 模組清單集中於 `src/shared/types.ts`（`ModuleId`）、`src/shared/nav-order.ts`（`DEFAULT_NAV_ORDER`）、`src/shared/validation.ts`（`MODULES`）、`src/renderer/src/components/NavRail.tsx`（`NAV_MODULES`／圖示）、`src/renderer/src/App.tsx`（aside／main／side pane 切換）與 `app-store.ts` 白名單；新增模組需同步更新。
- 既有 `backend/training/eegnet.py` 提供實際 PyTorch `EEGNet` 模型；`var/mia-data/models/eegmmidb/1.0.0/{baseline-v1,smoke-real}/lineage.json` 提供真實訓練摘要（資料集版本、seed、metrics、環境與 checkpoint hash），適合作為 `models/eegnet/records.json` 的來源資料。
- Renderer 無檔案系統權限；所有檔案讀取須經主程序受限 IPC。既有 CSP 維持 `connect-src 'self'`，本功能不新增網路能力。
- 專案沒有 syntax highlighting 第三方套件，且不新增 npm 相依性；以共用 TypeScript tokenizer／VS Code 主題 parser 實作。

## Goals / Non-Goals

**Goals**

- 讓後端開發者以簡單目錄契約新增／驗證 PyTorch 模型，App 立即在 PyTorch 模組看到模型製作記錄、原始碼與概要。
- 以 VS Code 色彩主題檔（`colors`、`tokenColors`、`include`）驅動原始碼語法高亮，並提供可用的內建深／淺主題。
- 保持主程序／preload／renderer 安全邊界與現有佈局、設定遷移相容。

**Non-Goals**

- 不在 App 執行 PyTorch 訓練或推論；不提供模型權重上傳／下載或遠端同步。
- 不解析 `.vsix` 或 semantic token 規則；非 Python 原始碼僅以純文字顯示。
- 不修改既有 EEG／DICOM／PACS／OpenSpec 功能；不新增第三方套件。

## Decisions

### 1. 模型目錄契約（`models/`）

每個模型一個資料夾：`model.json`（manifest）、`model.py`（預設原始碼，可由 manifest `source` 指向工作區相對路徑如 `backend/training/eegnet.py`）與 `records.json`（製作記錄；或 inline `records`）。`model.json` 欄位支援 camelCase 並容忍常見 snake_case 別名；`framework` 僅接受 `pytorch`／`torch` 並正規化為 `pytorch`；無效模型以頂層 `warnings` 回報並略過，不使整個目錄載入失敗。記錄狀態限 `draft`／`training`／`completed`／`evaluated`／`failed`，無效狀態降為 `draft` 並加 warning；記錄依 `createdAt` 新到舊排序，`latestRecordId` 取第一筆。

### 2. 主程序 `PyTorchService`

- `resolvePyTorchPaths()` 解析順序：`MIA_PYTORCH_MODELS_ROOT` → `<workspaceRoot>/models` → 封裝 `resources/models`／`appPath/models`／`cwd/models`；`sourceRoots` 包含 workspace、resources、appPath、cwd 與 modelsRoot，支援打包後 `backend/training` extraResource。
- 原始碼路徑安全：拒絕絕對路徑與 Windows 磁碟路徑；候選路徑經 `realpath` 正規化後必須位於允許的 source root 內，阻擋 symlink 逃脫；檔案必須是 regular file；超過 2MB 回 `SOURCE_TOO_LARGE`；非 UTF-8 回 `SOURCE_NOT_UTF8`。`modelId` 以 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` 驗證。
- `overview()` 每次重新掃描（不長期快取），只讀取 models root 直屬目錄，略過隱藏目錄與無 `model.json` 的資料夾；`getSource()` 回傳內容、行數、位元組數、SHA-256 與語言。
- 主題匯入由 `importTheme()` 呼叫注入的原生檔案對話框；`loadVsCodeThemeFile()` 以 JSONC parser 讀取 `.json`／`.jsonc`，遞迴合併相對 `include`（深度上限 5、循環參照拒絕、單檔 1MB 上限），再以共用 `parseVsCodeTheme()` 驗證與正規化名稱／型別。錯誤以結構化 `PyTorchServiceError.code`（如 `THEME_INVALID`、`THEME_NOT_FOUND`、`THEME_INCLUDE_CYCLE`）回傳。

### 3. IPC 與 preload

新增三個允許清單 channel：`pytorch:overview`、`pytorch:get-source`、`pytorch:import-theme`。`ipc-handlers.ts` 驗證 `refresh` 為布林（可省略）與 `modelId` 為安全 segment；服務未注入時回 `PYTORCH_UNAVAILABLE`。preload 暴露凍結的 `window.mia.pytorch = { overview(refresh?), getSource(modelId), importTheme() }`，不提供通用 invoke、檔案路徑或網路參數。

### 4. VS Code 主題解析與 Python 高亮（`src/shared/code-theme.ts`）

- `parseVsCodeTheme(raw, options)`：解析 `name`、`type`（或依 `editor.background` 亮度推斷）、`colors`（editor.background／foreground、lineHighlightBackground、editorLineNumber.foreground、selectionBackground、panel.border）、`tokenColors`（陣列或 scope→settings 物件；支援逗號分隔 scope、scope 陣列、字串前景色、`fontStyle`）。顏色支援 3/4/6/8 位 hex 與 rgb(a)，正規化為 CSS 色值；未指定 token 樣式時退回所選 theme type 的 Dark+／Light+ 色盤。
- scope 匹配以「規則 selector 為 token scope 前綴，取匹配 segment 數最高者；同分取較後規則」簡化 TextMate 規則；各 token 類別定義常見 scope 候選（keyword、comment、string、entity.name.function、entity.name.type.class、variable.parameter、variable.language.special.self、support.function.builtin、meta.decorator 等）。
- `tokenizePython(source)` 以無狀態掃描器＋分類 pass 產生 token：註解、單／雙／三引號字串（含前綴與跨行）、數字（hex/bin/oct/float/scientific/complex）、operator／punctuation、keyword、constant、self／cls、builtin、decorator、def 後函式名、class 後類別名、def 參數列參數、大寫開頭型別／類別與呼叫位置函式；未知語言退回純文字行。
- renderer 以 `activePyTorchTheme()` 產生 CSS inline style（前景色、fontStyle），維持 token DOM 的 `data-token-type` 以利測試與無障礙閱讀。

### 5. Renderer 狀態與版面

- `usePyTorchStore`：`overview`、`loading`、`error`、`selectedModelId`、`selectedRecordId`、`source`、`sourceLoading`、`sourceError`、`themeId`（預設 `vscode-dark-plus`）、`importedTheme`、`themeError`；actions：`ensureLoaded`、`load(force)`、`selectModel`、`selectRecord`、`loadSource`、`setTheme`、`importVsCodeTheme`。模組首次被啟動時載入；重新整理呼叫 `overview(true)`；狀態不寫入 settings。
- `PyTorchAside`：模型群組與記錄清單（外層 `<ul aria-label="模型製作記錄">`），顯示狀態 badge、日期、版本與首個指標；點選記錄更新 store。
- `PyTorchModule`：標頭顯示目前模型與主題控制（內建主題 select＋「匯入 VS Code 主題…」按鈕）；main 顯示 `<div role="region" aria-label="模型原始碼">` 與行號、token spans、複製原始碼按鈕；載入／錯誤／空目錄狀態提供重試與後端 scaffold 指引。
- `PyTorchSidePane`：固定顯示「模型概要」標題與模型中繼資料、說明、架構、輸入／輸出、摘要指標、所選製作記錄、指標、執行環境、產出檔案與模型目錄資訊。
- 模組沿用 `App.tsx` 的 `<section hidden>` 保活模式，切換模組保留所選模型／記錄／主題。

### 6. 後端開發支援

- `backend/pytorch_models/registry.py` 與 TS service 採相同契約與正規化行為；`overview()`、`get_source()`、`scaffold_model()` 可用於 CLI 與 FastAPI。`python -m backend.pytorch_models scaffold <id>` 產生 `model.py`（含 `nn.Module` 骨架）、`model.json`、`records.json`；`validate` 有 warning 或無模型時非 0。
- FastAPI router `backend/server/pytorch_models.py` 掛載於 `/api/v1/pytorch`，沿用 `require_token`；提供列表／單一模型／原始碼；找不到回 404，參數錯誤回 400。
- 預載 `models/eegnet/`：manifest 指向既有 `backend/training/eegnet.py`，`records.json` 收錄 `baseline-v1` 與 `smoke-real` 兩筆實際訓練 lineage 摘要（非臨床診斷用途註記）。

## Risks / Trade-offs

- **[自訂 Python tokenizer 非完整 parser]** → 對 EEGNet 等一般 PyTorch 程式碼足夠，遇動態語法（f-string 內插、match 進階模式）僅影響高亮粒度不影響內容；非 Python 檔案一律純文字。
- **[主題只支援 colors／tokenColors]** → 未涵蓋 semanticTokenColors 與 `.vsix` 套件；缺規則時以 Dark+／Light+ 色盤補齊，仍保持可讀。
- **[模型記錄為手動 JSON]** → 不自動回寫 training lineage；`models/README.md` 與 scaffold 提供格式與流程，避免魔術耦合。
- **[既有測試硬編碼模組數量／順序]** → 同步更新 shell、validation、settings、mock 與 E2E 的預期清單，保留既有模組相對順序。
