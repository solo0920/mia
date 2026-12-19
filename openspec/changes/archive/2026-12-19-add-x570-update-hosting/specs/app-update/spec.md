# Spec Delta

## MODIFIED Requirements

### Requirement: 更新來源設定
更新來源 URL SHALL 依序解析：環境變數 `MIA_UPDATE_FEED_URL` → `<userData>/mia-update.json` → 封裝內 `app-update.yml` → 已設定的遠端後端 URL 加上 `/updates`（來源 `backend`）→ 未設定。URL SHALL 僅接受 `http://` 或 `https://`，無效輸入 SHALL 顯示欄位錯誤且不儲存；對話框 SHALL 顯示來源並允許編輯儲存（環境變數設定時為唯讀）。

#### Scenario: 儲存有效 URL
- **WHEN** 使用者在對話框輸入 `https://updates.example.com/mia` 並儲存
- **THEN** 設定寫入 `mia-update.json`，來源顯示為設定值，可重新檢查更新

#### Scenario: 拒絕無效 URL
- **WHEN** 輸入 `ftp://...` 或缺少協定的網址
- **THEN** 顯示欄位錯誤、不儲存、不發出網路請求

#### Scenario: 環境變數優先
- **WHEN** 設定 `MIA_UPDATE_FEED_URL` 且存在已儲存的 `mia-update.json`
- **THEN** 使用環境變數的值並在對話框顯示唯讀提示

#### Scenario: 來源優先順序
- **WHEN** 同時存在封裝 `app-update.yml`、已設定的遠端後端 URL 與 `mia-update.json`
- **THEN** 依序採用 `mia-update.json`、封裝設定、後端 `/updates` 推導 URL

#### Scenario: 由 x570 後端自動推導更新來源
- **WHEN** 未設定 `MIA_UPDATE_FEED_URL`、未儲存 `mia-update.json`、無封裝更新來源，且遠端後端 URL 為 `http://100.67.216.108:8787`
- **THEN** 更新來源解析為 `http://100.67.216.108:8787/updates`（來源 `backend`），對話框顯示 x570 `/updates` 說明並可檢查更新

#### Scenario: 手動覆蓋後端來源
- **WHEN** 使用者在來源為 `backend` 時輸入自訂 URL 並儲存
- **THEN** 改以 `mia-update.json` 的設定為來源

#### Scenario: 未設定來源引導
- **WHEN** 後端 URL 與其他更新來源皆未設定
- **THEN** 對話框顯示設定引導，使用者儲存 URL 後即可開始檢查

#### Scenario: 設定持久化
- **WHEN** 儲存更新來源後重新啟動應用程式
- **THEN** 設定仍保留並可使用
