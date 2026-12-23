# acceptance-records Specification

## Purpose

定義 MIA 將「驗收」內容備份為唯讀「驗收記錄」的能力，包含備份時機、快照範圍、歸檔後保留與獨立導覽模組的檢視行為。

## Requirements

### Requirement: 驗收內容備份時機與範圍

系統 SHALL 在每次驗收項目通過／取消、驗收文件通過／取消、儲存或清除註記，以及執行歸檔前，為該 change 建立或更新一份驗收內容備份快照。快照 MUST 包含 change 基本資料與狀態、驗收進度、`[使用者驗收]` 任務、驗收項目清單與通過狀態及驗收時間、使用者註記與更新時間、文件驗收狀態，以及歷次驗收事件紀錄。備份 MUST 持久保存並於服務重新啟動後還原。

#### Scenario: 驗收動作更新備份快照
- **WHEN** 使用者將驗收項目標記為驗收通過、取消驗收通過或儲存註記
- **THEN** 系統更新該 change 的驗收備份快照，重新載入服務後仍可取得最新的項目狀態、驗收時間與註記

#### Scenario: 註記變更不破壞已通過狀態
- **WHEN** 使用者儲存或清除某個驗收項目的註記
- **THEN** 備份快照反映最新註記，但該項目既有的驗收通過狀態與驗收時間維持不變

### Requirement: 驗收備份項目內容快照

驗收備份快照 SHALL 保存每個已通過驗收項目在備份當下可檢視的檔案內容，內容包含檔案名稱、類型、文字內容、大小與行數；項目通過時 MUST 擷取當時的程式碼或 Markdown 內容，歸檔前 MUST 確保已通過項目皆具備內容快照。備份內容 SHALL 僅來自 sidecar 宣告且位於工作區內的安全檔案，並沿用既有檔案大小與路徑安全限制。

#### Scenario: 備份已通過項目的內容
- **WHEN** 使用者驗收通過一個驗收項目
- **THEN** 備份快照保存該項目當下顯示的程式碼或 Markdown 內容，之後可在驗收記錄中以唯讀方式檢視

#### Scenario: 拒絕不安全的項目內容
- **WHEN** 驗收項目檔案為 symlink、超出工作區、不存在或超過大小限制
- **THEN** 系統不將該檔案內容寫入備份快照，且不影響其他可行驗收項目的備份

### Requirement: 驗收備份的保留與歸檔

驗收備份快照 MUST 獨立於目前有效的驗收指紋狀態保存；change 歸檔後系統 SHALL 清除目前有效的驗收指紋與工作註記，但 MUST 保留該 change 的驗收備份快照並記錄歸檔路徑。已歸檔 change 的備份 MUST 仍可透過驗收記錄查詢，且不得因原 change 目錄已移至 archive 而失效。

#### Scenario: 歸檔後保留驗收備份
- **WHEN** 已全部驗收通過的 change 執行一鍵歸檔
- **THEN** 歸檔前保存最終驗收快照，歸檔成功後快照標記歸檔路徑並保留，原本的有效驗收指紋與工作註記被清除

#### Scenario: 歸檔後查詢先前驗收內容
- **WHEN** 使用者在 change 歸檔後開啟「驗收記錄」並選擇該 change
- **THEN** 仍可檢視當時的驗收項目清單、通過狀態、備份的檔案內容、註記與驗收事件紀錄

### Requirement: 驗收記錄模組與唯讀檢視

應用程式 SHALL 在左側 nav 提供「驗收記錄」按鈕（預設位於「驗收」之後），開啟後顯示已備份的驗收記錄。aside SHALL 列出有備份的 change（含已歸檔標記）與所選 change 的驗收項目清單；main SHALL 以唯讀方式顯示所選項目的備份內容、基本資料與驗收事件歷史，無備份時顯示空狀態；右側資訊面板 SHALL 顯示所選項目的通過狀態、驗收時間、備份註記與同項目先前註記。驗收記錄模組 MUST NOT 提供修改註記、驗收通過、取消驗收通過或歸檔操作。

#### Scenario: 檢視已備份的驗收記錄
- **WHEN** 使用者點擊 nav 的「驗收記錄」並選擇一個有多筆備份項目的 change
- **THEN** aside 顯示該 change 與驗收項目清單，main 顯示所選項目的唯讀備份內容，右側資訊面板顯示其驗收資訊、註記與先前註記

#### Scenario: 沒有驗收備份
- **WHEN** 系統尚無任何驗收備份快照且使用者開啟「驗收記錄」
- **THEN** 模組顯示尚無驗收記錄的空狀態提示，不顯示錯誤

### Requirement: 驗收記錄查詢 API

主程序 SHALL 提供 allowlist IPC 通道 `openspec:acceptance-records` 與 `openspec:read-acceptance-record`，分別回傳已備份 change 的清單摘要與指定 change 的完整唯讀快照；輸入 MUST 驗證 change 名稱並拒絕不存在或無效的查詢，經 preload 凍結橋接給 renderer。

#### Scenario: 查詢備份清單與詳細快照
- **WHEN** renderer 呼叫 `openspec:acceptance-records` 後再以有效的 change 名稱呼叫 `openspec:read-acceptance-record`
- **THEN** 主程序回傳包含 active 與已歸檔 change 的備份摘要清單，以及所選 change 的完整項目、內容、註記與歷史快照

#### Scenario: 查詢不存在的驗收記錄
- **WHEN** renderer 以不存在或無效的 change 名稱查詢驗收記錄詳細快照
- **THEN** 主程序拒絕請求並回傳可讀錯誤，不讀取或洩漏其他工作區資料
