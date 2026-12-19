# Spec Delta

## Purpose

讓 MIA 前端 App 能從自架靜態更新來源檢查是否有新版本、依目前主機平台下載對應安裝檔、提示重新啟動，並在 Windows、Linux 與 macOS（未簽章時提供手動引導）上完成更新流程。

## ADDED Requirements

### Requirement: 說明選單檢查更新
應用程式 SHALL 在原生選單「說明」中提供「檢查更新…」項目；點擊後由主程序啟動版本檢查，渲染端 SHALL 自動開啟更新對話框並顯示目前版本與檢查狀態。更新對話框 SHALL 以 `role="dialog"` 呈現，具可存取名稱與關閉控制。

#### Scenario: 選單項目存在
- **WHEN** 開啟應用程式選單
- **THEN** 「說明」子選單包含「檢查更新…」項目

#### Scenario: 點擊檢查更新
- **WHEN** 使用者點擊「檢查更新…」
- **THEN** 更新對話框開啟並顯示「檢查更新中…」與目前版本

#### Scenario: 關閉對話框
- **WHEN** 使用者點擊關閉按鈕或按下 Esc
- **THEN** 更新對話框關閉；背景下載（若正在進行）可繼續

#### Scenario: 未設定更新來源
- **WHEN** 尚未設定更新來源 URL 時點擊「檢查更新…」
- **THEN** 對話框顯示設定引導與 URL 輸入欄位，且不發出網路請求

### Requirement: 版本比較與最新版判定
主程序 SHALL 向設定的更新來源取得目前平台的中繼資料（`latest-mac.yml`、`latest.yml` 或 `latest-linux.yml`），以語意版本比較目前 App 版本與最新版本；相同或較舊時 SHALL 回報已是最新版本並顯示目前版本，較新時 SHALL 顯示可用版本與「立即更新」選項。

#### Scenario: 已是最新版
- **WHEN** 目前版本為 0.1.0 且來源版本為 0.1.0 或較舊
- **THEN** 對話框顯示「已是最新版本」與目前版本，且不出現「立即更新」按鈕

#### Scenario: 有新版本
- **WHEN** 來源版本 0.2.0 大於目前版本 0.1.0
- **THEN** 對話框顯示新版本號、版本重點（若有）與「立即更新」按鈕

#### Scenario: 語意版本比較
- **WHEN** 比較 0.10.0 與 0.9.9、1.0.0 與 1.0.0、v0.2.0 與 0.1.9
- **THEN** 分別判定為較新、相同、較新

#### Scenario: 檢查失敗
- **WHEN** 更新來源無法連線、逾時或中繼資料格式無效
- **THEN** 對話框顯示可讀錯誤與重試動作，App 不崩潰

### Requirement: 下載更新與重新啟動提示
使用者點擊「立即更新」後，主程序 SHALL 下載目前平台最新版本的安裝檔並透過事件回報進度（百分比、已下載與總位元組）；下載完成後對話框 SHALL 提示重新啟動，並提供重新啟動與「稍後」選項。

#### Scenario: 開始下載
- **WHEN** 在可用更新狀態點擊「立即更新」
- **THEN** 狀態變為下載中，按鈕停用並顯示進度列

#### Scenario: 下載進度
- **WHEN** 主程序回報下載進度
- **THEN** 對話框更新百分比文字與進度列的 `aria-valuenow`

#### Scenario: 下載完成提示重新啟動
- **WHEN** 下載完成
- **THEN** 對話框顯示下載完成與重新啟動提示，並出現重新啟動按鈕

#### Scenario: 稍後重新啟動
- **WHEN** 使用者在已下載狀態點擊「稍後」
- **THEN** 對話框關閉且已下載狀態保留；再次檢查更新時直接顯示重新啟動提示而不重新下載

#### Scenario: 下載失敗
- **WHEN** 下載中斷或安裝檔無法取得
- **THEN** 顯示可讀錯誤與重試選項，不自動重新啟動

### Requirement: 跨平台主機辨識與安裝策略
主程序 SHALL 依執行主機的 `process.platform` 與架構自動選擇平台更新中繼資料與安裝檔，並在對話框顯示目前主機平台。Windows NSIS、Linux AppImage 與具 Developer ID 簽章的 macOS SHALL 使用 electron-updater 自動安裝與重啟；未簽章 macOS 與非 AppImage／未封裝環境 SHALL 使用手動引導下載。

#### Scenario: 平台與架構辨識
- **WHEN** 在 macOS arm64、Windows x64 或 Linux x64 執行檢查更新
- **THEN** 取得對應平台中繼資料並在對話框顯示對應主機平台（如 macOS (arm64)）

#### Scenario: 自動更新平台
- **WHEN** Windows NSIS、Linux AppImage 或簽章 macOS 下載完成後點擊重新啟動
- **THEN** 呼叫 electron-updater 的 `quitAndInstall` 結束並啟動新版本

#### Scenario: 未簽章 macOS 手動引導
- **WHEN** 未簽章 macOS 下載完成
- **THEN** 對話框顯示需手動安裝的說明與「開啟下載位置」按鈕（`shell.showItemInFolder`），不自動替換 App

#### Scenario: 非 AppImage 或開發模式
- **WHEN** 未封裝或 Linux 非 AppImage 環境下載完成
- **THEN** 顯示手動引導與重新啟動按鈕，重新啟動時以 `app.relaunch()` 重新啟動

#### Scenario: 架構選擇
- **WHEN** 更新來源同時提供 x64 與 arm64 安裝檔
- **THEN** 依目前執行架構選擇對應的安裝檔

### Requirement: 更新來源設定
更新來源 URL SHALL 可由環境變數 `MIA_UPDATE_FEED_URL` 或 `<userData>/mia-update.json` 設定，環境變數優先。URL SHALL 僅接受 `http://` 或 `https://`，無效輸入 SHALL 顯示欄位錯誤且不儲存；對話框 SHALL 顯示來源並允許編輯儲存（環境變數設定時為唯讀）。

#### Scenario: 儲存有效 URL
- **WHEN** 使用者在對話框輸入 `https://updates.example.com/mia` 並儲存
- **THEN** 設定寫入 `mia-update.json`，來源顯示為設定值，可重新檢查更新

#### Scenario: 拒絕無效 URL
- **WHEN** 輸入 `ftp://...` 或缺少協定的網址
- **THEN** 顯示欄位錯誤、不儲存、不發出網路請求

#### Scenario: 環境變數優先
- **WHEN** 設定 `MIA_UPDATE_FEED_URL` 且存在已儲存的 `mia-update.json`
- **THEN** 使用環境變數的值並在對話框顯示唯讀提示

#### Scenario: 未設定來源引導
- **WHEN** 兩者皆未設定
- **THEN** 對話框顯示設定引導，使用者儲存 URL 後即可開始檢查

#### Scenario: 設定持久化
- **WHEN** 儲存更新來源後重新啟動應用程式
- **THEN** 設定仍保留並可使用

### Requirement: 更新封裝產物與自架更新來源
專案 SHALL 提供各平台 release 封裝設定與腳本，使用 electron-builder generic provider 產生 `latest-mac.yml`、`latest.yml`、`latest-linux.yml` 與安裝檔（macOS dmg+zip、Windows NSIS、Linux AppImage）；README SHALL 說明上傳至自架 HTTP(S) 靜態伺服器、設定更新來源及未簽章 macOS 限制。

#### Scenario: Release 設定
- **WHEN** 檢視 release 設定與 npm 腳本
- **THEN** 包含三平台 generic publish 設定與建置指令，網址由 `MIA_UPDATE_FEED_URL` 提供

#### Scenario: 自架靜態來源
- **WHEN** 將建置產生的中繼資料與安裝檔放至同一靜態目錄並設定對應 URL
- **THEN** App 可取得中繼資料與下載連結

#### Scenario: 文件完整性
- **WHEN** 閱讀 README
- **THEN** 可找到更新來源目錄結構、三平台建置指令、`MIA_UPDATE_FEED_URL` 與未簽章 macOS 手動安裝說明

#### Scenario: 一般建置不受影響
- **WHEN** 未設定 `MIA_UPDATE_FEED_URL` 執行 `npm run build` 或 `npx electron-builder --dir`
- **THEN** 建置仍成功，release 設定不影響一般開發建置
