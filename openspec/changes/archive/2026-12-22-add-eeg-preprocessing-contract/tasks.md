# Tasks

> A0 實作範圍：只做 preprocessing contract、EA 數值政策、causal parity、legacy 相容與測試；不實作 A1 Gate 或 UI 整合。先寫測試再寫實作；不 commit。

## 1. 契約與前處理核心

- [x] 1.1 新增 `backend/tests/test_preprocessing_contract.py`（先寫測試，red）：641／640 點與 MNE 端點、單位換算、canonical hash／stats hash、EA 校準段凍結與評估資料隔離、Average Reference 降秩與 truncate／floor、causal 整段與分塊一致、契約不符拒絕、legacy 唯讀與不回填、契約未知欄位／缺 policy 拒絕。
- [x] 1.2 新增 `backend/preprocessing_contract/`（errors、contract、filters、ea、legacy、__init__），依規劃規格實作契約 schema／canonicalization／視窗／單位／filter／EA／legacy helper。
- [x] 1.3 執行新增測試至全綠（green），確認無 skipped；執行既有 `backend/tests` 回歸，確認既有工作台測試不受影響。

## 2. 回報與檢查

- [x] 2.1 確認未修改既有 App 程式碼、未新增相依、未 commit；整理改動檔案與測試結果（含跳過數）。
- [x] 2.2 執行 strict validation 相關檢查（本 change `skip_specs: true` 與規劃 change 狀態），回報未完成的人工／後續項目（6.1、移交 3.1／3.2 給 A1 change）。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 使用者人工審閱 A0 改動檔案、測試結果與邊界行為後自行勾選；AI 不代勾。
