# Spec Delta

## ADDED Requirements

### Requirement: 封裝版 bundled Python runtime 優先解析

EEG 引擎 Python 解譯器解析 SHALL 在既有設定 `pythonPath` 與環境變數 `MIA_PYTHON` 之後、工作區 `.venv` 與 PATH 之前，優先嘗試 bundled runtime：`MIA_BUNDLED_PYTHON`、明確傳入路徑，或 `<projectRoot>/python/bin/python3`（Windows 為 `<projectRoot>/python/python.exe`）；候選 MUST 存在且可執行，成功時 SHALL 回傳 `source: "bundled"`，設定頁解析來源標籤 SHALL 顯示封裝內建 Python runtime。封裝設定 SHALL 將 `build/bundled-python` 複製至 `resources/python`（排除 `__pycache__`／`.pyc`／`.DS_Store`），並提供需求清單與準備腳本；缺少 bundled runtime 且無本機 Python 時 MUST 維持既有清楚不可用錯誤、不啟動子程序或埠，離線 EEG viewer 仍可用。

#### Scenario: 優先使用 bundled runtime
- **WHEN** 封裝 resources 下存在可執行 `python/bin/python3`，同時工作區 `.venv` 與 PATH 也有 Python
- **THEN** 解析結果為 bundled 路徑且來源為 bundled；設定或環境變數明確指定時仍優先於 bundled

#### Scenario: 缺少 bundled 與本機 Python
- **WHEN** 封裝 resources 無 `python/`、無本機 Python／`.venv` 且 PATH 為空
- **THEN** 解析失敗，串流與分析服務回報缺少 Python 執行環境，不 spawn、不開埠，離線 EEG 功能仍可用

#### Scenario: 打包設定包含 bundled runtime
- **WHEN** 檢查 `electron-builder.yml`
- **THEN** `extraResources` 包含 `build/bundled-python` → `python`，且不打包 `.venv`
