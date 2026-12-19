# desktop-shell Specification

## Purpose

定義 MIA 桌面應用程式的外殼行為：跨平台啟動、主視窗管理、原生選單與快速鍵、安全的前置處理橋接、首頁工作台與最近開啟項目，作為所有功能模組的共同基礎。

## Requirements

### Requirement: 跨平台啟動與主視窗

應用程式 SHALL 在 Windows、macOS 與 Linux 上以單一主視窗啟動，標題包含「MIA」，預設尺寸 1440×900、最小尺寸 1024×640。視窗關閉前 SHALL 記憶位置與大小，下次啟動時還原並限制在可見顯示器範圍內。應用程式 SHALL 為單一實例，重複啟動時聚焦既有視窗。

#### Scenario: 首次啟動建立主視窗
- **WHEN** 應用程式首次啟動且沒有已儲存的視窗狀態
- **THEN** 建立尺寸 1440×900 的主視窗，標題包含「MIA」，最小尺寸為 1024×640

#### Scenario: 視窗狀態還原
- **WHEN** 使用者移動或縮放視窗後關閉並重新啟動應用程式
- **THEN** 主視窗還原為上次的位置與大小，且完全落在目前可見的顯示器工作區內

#### Scenario: 重複啟動聚焦既有視窗
- **WHEN** 應用程式已在執行時再次啟動
- **THEN** 既有主視窗被還原並聚焦，不會建立第二個主視窗

### Requirement: 應用程式選單與快速鍵

應用程式 SHALL 提供原生選單，包含「檔案」（開啟 DICOM 檔案、開啟 DICOM 資料夾、開啟 EEG 檔案）、「檢視」（重新載入、切換開發者工具、切換右側面板）、「視窗」與「說明」選單。選單動作 SHALL 通知渲染端切換至對應模組或觸發對應行為。macOS SHALL 依平台慣例包含應用程式選單。

#### Scenario: 選單開啟 DICOM 檔案
- **WHEN** 使用者在「檔案」選單選擇「開啟 DICOM 檔案」並於系統對話框選取檔案
- **THEN** 應用程式切換至 DICOM 模組並匯入所選檔案

#### Scenario: 選單要求切換右側面板
- **WHEN** 使用者選擇「檢視 > 切換右側面板」
- **THEN** 渲染端切換 side pane 的收合狀態

#### Scenario: 平台選單慣例
- **WHEN** 應用程式在 macOS 上啟動
- **THEN** 選單列包含含「關於」與「結束」的應用程式選單；在 Windows 或 Linux 上則包含「說明」與「檔案 > 結束」

### Requirement: 安全的渲染處理邊界

渲染端 SHALL 在 `contextIsolation` 啟用、`nodeIntegration` 停用的環境執行。所有具權限的操作（檔案系統、對話框、網路、子程序）MUST 僅透過 preload 以 `contextBridge` 暴露的具型別 API 提供，渲染端 MUST NOT 能直接存取 Node.js 模組。主視窗導航至外部網址 SHALL 被阻擋，且不得在應用程式內開啟任意遠端頁面。

#### Scenario: 渲染端無 Node 存取
- **WHEN** 渲染端指令碼嘗試存取 `require`、`process` 或 `module`
- **THEN** 這些識別字為 undefined，而 `window.mia` 橋接 API 存在且可呼叫

#### Scenario: 阻擋外部導航
- **WHEN** 渲染端嘗試將主框架導航至外部 http(s) 網址
- **THEN** 導航被取消，應用程式維持在原本畫面

#### Scenario: 拒絕格式錯誤的 IPC 輸入
- **WHEN** 渲染端以格式錯誤的參數呼叫橋接 API
- **THEN** 主程序拒絕該次呼叫並回傳錯誤，應用程式不崩潰

### Requirement: 最近開啟項目

應用程式 SHALL 記錄最近開啟的 DICOM 與 EEG 來源（最多 10 筆，含類型、顯示名稱、路徑或來源參照、開啟時間），於首頁由新到舊顯示。使用者 SHALL 能點擊可用項目重新開啟、移除單筆或清除全部；不存在的本機路徑 SHALL 標示為不可用。

#### Scenario: 開啟檔案後列入最近項目
- **WHEN** 使用者成功開啟 DICOM 或 EEG 來源
- **THEN** 該來源成為首頁最近項目的第一筆，重複開啟相同來源不產生重複項目

#### Scenario: 最近項目重新開啟
- **WHEN** 使用者點擊仍存在的最近項目
- **THEN** 應用程式切換至對應模組並重新開啟該來源

#### Scenario: 最近項目失效
- **WHEN** 最近項目的本機檔案已不存在
- **THEN** 該項目標示為不可用，點擊時顯示錯誤訊息，使用者可將其移除

### Requirement: 首頁工作台

應用程式啟動時 `main` SHALL 顯示首頁，提供匯入 DICOM、開啟 EEG、前往 PACS 查詢與開啟設定的捷徑，並顯示 EEG 引擎狀態摘要與最近開啟項目清單；沒有任何最近項目時 SHALL 顯示引導文字。

#### Scenario: 首頁捷徑匯入 DICOM
- **WHEN** 使用者點擊首頁的「匯入 DICOM」捷徑
- **THEN** DICOM 模組變為目前模組並開啟檔案選擇對話框

#### Scenario: 首頁顯示引擎狀態
- **WHEN** EEG 引擎無法使用時開啟首頁
- **THEN** 首頁顯示警示狀態與前往設定頁的連結

#### Scenario: 最近項目空狀態
- **WHEN** 尚無任何最近開啟項目時開啟首頁
- **THEN** 最近項目區域顯示引導文字而非空白
