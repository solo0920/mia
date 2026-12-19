# Spec Delta

## ADDED Requirements

### Requirement: 更新檔靜態託管端點
遠端後端 SHALL 提供唯讀 `GET /updates/{filename}`，由 `MIA_BACKEND_UPDATES_DIR`（預設 `/data/updates`）回傳 electron-builder 的 `latest*.yml` 與安裝檔；檔名僅允許安全字元且防路徑穿越，找不到或非法回 404，不需 API Token；容器 SHALL 將專案 `./updates` 目錄唯讀掛載至 `/data/updates`。

#### Scenario: 下載中繼資料與安裝檔
- **WHEN** `updates` 目錄含 `latest-mac.yml` 與 zip，且請求 `GET /updates/latest-mac.yml`
- **THEN** 回傳 200 與 YAML 內容（`Cache-Control: no-cache`），安裝檔亦可以 `GET /updates/<檔名>` 下載

#### Scenario: 公開讀取與錯誤處理
- **WHEN** 後端設定了 `MIA_BACKEND_API_TOKEN`，或請求不存在的檔名／非法檔名
- **THEN** 存在的更新檔無需 Authorization 即可下載；不存在或非法檔名回 404

#### Scenario: 容器掛載更新目錄
- **WHEN** 以 docker-compose 啟動後端
- **THEN** `./updates` 以唯讀方式掛載到容器 `/data/updates`，於 x570 放入檔案後立即可由 `http://<x570>:8787/updates/<檔名>` 取得
