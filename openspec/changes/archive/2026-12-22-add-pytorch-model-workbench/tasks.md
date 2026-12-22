# Tasks

> 以下實作任務均已完成；6.1 `[使用者驗收]` 保留給使用者人工審閱後自行勾選，AI 不得代勾或取消。

## 1. 共用契約與後端模型目錄

- [x] 1.1 新增 `src/shared/types.ts` 的 PyTorch 模型／記錄／原始碼／主題型別與 `ModuleId` `pytorch`，同步 `nav-order.ts`、`validation.ts` 與 IPC channels／preload 型別。驗證：`npm run typecheck` 通過。
- [x] 1.2 建立 `models/<model-id>/` 契約與 `backend/pytorch_models/registry.py`（overview／get_model／get_source／scaffold／validate／CLI），支援 camelCase／snake_case、記錄排序與警告隔離。驗證：`backend/tests/test_pytorch_models.py` 通過。
- [x] 1.3 新增 `models/eegnet/model.json`、`models/eegnet/records.json` 指向既有 `backend/training/eegnet.py` 並收錄兩筆訓練 lineage 摘要，撰寫 `models/README.md` 與 `docs/pytorch-model-workbench.md`。驗證：`python -m backend.pytorch_models validate` 回傳 0。
- [x] 1.4 新增 FastAPI `/api/v1/pytorch/models` 系列端點並沿用 Bearer 驗證；更新 `backend/Dockerfile` 複製 `backend/pytorch_models`、`backend/training`、`models`。驗證：後端 API 測試（401／200／404）通過。

## 2. 主程序服務與安全邊界

- [x] 2.1 實作 `src/main/pytorch/service.ts`：模型目錄解析、manifest 正規化、來源路徑安全檢查（拒絕絕對路徑、symlink 越界、大小上限、UTF-8）、`getSource` 與 VS Code 主題檔 JSONC／`include` 載入。驗證：`tests/unit/pytorch-service.test.ts` 通過。
- [x] 2.2 註冊 `pytorch:overview`／`pytorch:get-source`／`pytorch:import-theme` handlers（參數驗證與 `PYTORCH_UNAVAILABLE`）並在 `src/main/index.ts` 以原生檔案對話框組裝服務；更新 `electron-builder.yml` extraResources。驗證：`tests/unit/pytorch-ipc.test.ts`、`tests/unit/preload-bridge.test.ts`、`tests/unit/security.test.ts` 通過。
- [x] 2.3 preload 暴露凍結的 `window.mia.pytorch`（overview／getSource／importTheme），不提供檔案路徑、通用 invoke 或網路能力。驗證：型別檢查與 bridge 測試通過。

## 3. 語法高亮與 VS Code 主題

- [x] 3.1 實作 `src/shared/code-theme.ts`：JSONC 解析、VS Code `colors`／`tokenColors` 正規化、scope 匹配、顏色與 fontStyle 解析、內建 Dark+／Light+ 與 Python tokenizer／`highlightSource`。驗證：`tests/unit/code-theme.test.ts` 通過。
- [x] 3.2 在 `PyTorchModule` 套用主題樣式（背景／前景／token 顏色與 fontStyle）、提供主題選擇器與「匯入 VS Code 主題…」按鈕；主題錯誤顯示 alert 並保留原主題。驗證：`tests/renderer/pytorch.test.tsx` 通過。

## 4. Renderer PyTorch 模組

- [x] 4.1 NavRail 新增「PyTorch」按鈕與圖示／工具提示；App 接入 `PyTorchModule`、`PyTorchAside`、`PyTorchSidePane`；`global-search.ts` 新增 PyTorch 頁面搜尋項目。驗證：shell／global-search／pytorch renderer 測試通過。
- [x] 4.2 實作 `pytorch-store.ts` 與 `pytorch-format.ts`：overview 載入／重新整理、模型與記錄選取、原始碼載入、主題切換與匯入、錯誤處理與測試重置。驗證：store 行為由 `tests/renderer/pytorch.test.tsx` 覆蓋。
- [x] 4.3 實作 aside 模型製作記錄清單（狀態、日期、摘要指標、重新整理與空狀態）、main 原始碼檢視（行號、token、複製、載入／錯誤／空狀態）與右側模型概要（模型、架構、I/O、記錄詳情、環境、artifacts、目錄資訊）。驗證：renderer 測試覆蓋預設、選記錄、切換模型、錯誤重試、空目錄與多模型。
- [x] 4.4 更新既有測試與 mock（`tests/renderer/helpers/mock-mia.ts`、`reset.ts`、`shell.test.tsx`、`validation.test.ts`、`settings-store.test.ts`、E2E nav 清單）以容納第 10 個模組，維持既有模組相對順序與設定相容。驗證：`npm test` 全部通過。

## 5. 整合驗證

- [x] 5.1 執行 `npm run typecheck`、`npm test`、後端 `pytest backend/tests/test_pytorch_models.py`、`npm run build`；更新 README 功能與專案結構說明。驗證：指令通過且無非預期差異。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 proposal、design、delta specs 與 tasks，實際操作 PyTorch 模組：確認 nav 按鈕與工具提示、aside 各模型製作記錄可切換、main 原始碼行號與語法高亮正常、可匯入 VS Code 主題 JSON（含 include）且錯誤有提示、右側模型概要與所選記錄同步、後端 scaffold／validate／API 可用且無安全邊界退化；確認後才自行勾選本項。
