# Spec Delta

## ADDED Requirements

### Requirement: 關於對話框與選單入口
原生選單「說明 → 關於 MIA Workstation」與 macOS 應用程式選單「關於 MIA Workstation」SHALL 直接開啟 `role="dialog"` 且 `aria-modal="true"` 的關於對話框，不切換目前模組或設定分類。對話框 SHALL 顯示應用程式名稱、版本、Electron、Chromium、Node.js、平台、架構與使用者資料目錄，提供「複製診斷資訊」按鈕與關閉控制，並支援 Escape 關閉。

#### Scenario: 選單直接開啟關於對話框
- **WHEN** 使用者在首頁或其他模組點選「說明 → 關於 MIA Workstation」
- **THEN** 直接開啟「關於 MIA Workstation」模態對話框，目前模組保持不變

#### Scenario: 關於資訊與複製診斷資訊
- **WHEN** 關於對話框開啟
- **THEN** 顯示應用程式版本、Electron、Chromium、Node.js、平台、架構與使用者資料目錄；點擊「複製診斷資訊」後剪貼簿包含上述文字並顯示已複製回饋

#### Scenario: 關閉對話框
- **WHEN** 使用者點擊關閉按鈕或按下 Escape
- **THEN** 關於對話框關閉，原先模組與設定分類維持不變

#### Scenario: macOS 應用程式選單
- **WHEN** 使用者在 macOS 應用程式選單點選「關於 MIA Workstation」
- **THEN** 開啟同一個關於模態對話框

#### Scenario: 設定頁關於分類保留
- **WHEN** 使用者進入「設定 → 關於」
- **THEN** 仍顯示與對話框一致的版本／環境資訊與複製診斷資訊功能
