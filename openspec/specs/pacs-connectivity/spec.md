# pacs-connectivity Specification

## Purpose

定義 MIA 與 PACS 伺服器連線的能力，涵蓋伺服器設定檔管理、DICOMweb 與 DIMSE 兩種協定的連線測試、查詢與影像擷取，讓使用者能從遠端 PACS 讀取檢查並在應用程式內檢視。

## Requirements

### Requirement: PACS 伺服器設定檔管理

使用者 SHALL 能在 PACS 模組新增、編輯、刪除與切換 PACS 伺服器設定檔。每個設定檔 SHALL 包含名稱、協定類型（`dicomweb` 或 `dimse`）與對應連線參數；DICOMweb 參數為 Base URL、驗證方式（無、Basic、Bearer）與帳密/Token；DIMSE 參數為 Host、Port、Called AE Title 與 Calling AE Title。設定檔 SHALL 持久化並在重新啟動後保留，無效設定 SHALL 被拒絕並顯示欄位錯誤。

#### Scenario: 新增 DICOMweb 設定檔
- **WHEN** 使用者填寫有效名稱與 Base URL 後儲存設定檔
- **THEN** 設定檔出現在伺服器清單並成為目前選擇，重新啟動應用程式後仍存在

#### Scenario: 拒絕無效設定
- **WHEN** 使用者輸入缺少 http(s) 協定的 URL 或超出 1–65535 的 Port
- **THEN** 儲存被拒絕，對應欄位顯示錯誤訊息，既有設定檔不被修改

#### Scenario: 刪除設定檔
- **WHEN** 使用者經確認後刪除目前選取的設定檔
- **THEN** 該設定檔自清單移除，選擇自動切換至其他設定檔或顯示無設定檔狀態

#### Scenario: 敏感欄位保護
- **WHEN** 設定檔包含密碼或 Bearer Token 並被儲存或發生連線錯誤
- **THEN** 介面與 IPC 回傳僅顯示遮蔽後的值，日誌與錯誤訊息不包含原始秘密

### Requirement: 本機 Demo Orthanc 預設設定引導
當 PACS 模組尚無任何設定檔時，aside SHALL 顯示本機安全 Demo Orthanc 的預設端點資訊（DICOMweb `http://127.0.0.1:8042/dicom-web/`、DIMSE `127.0.0.1:4242`、AE Title `MIA_DEMO`）與「建立本機 Orthanc 設定」動作。點擊後 SHALL 開啟預填表單（名稱「本機 Orthanc Demo」、DICOMweb、Basic Auth、使用者名稱 `orthanc`），但 MUST NOT 預填或自動寫入密碼；密碼僅由使用者在表單中輸入並由安全儲存保存。

#### Scenario: 建立本機 Orthanc 設定
- **WHEN** 使用者在尚無設定檔時點擊「建立本機 Orthanc 設定」
- **THEN** 表單預填本機 Orthanc 的 DICOMweb URL、Basic Auth 與使用者名稱，密碼欄位保持空白

### Requirement: DICOMweb 連線測試

對 DICOMweb 設定檔，應用程式 SHALL 提供「測試連線」，送出最小 QIDO-RS 請求（`GET {base}/studies?limit=1`）並顯示成功（含伺服器回應時間）或失敗原因（HTTP 狀態碼、驗證失敗、逾時、TLS 或網路錯誤）。測試 SHALL 在設定的逾時時間（預設 10 秒）內完成。

#### Scenario: 連線成功
- **WHEN** 伺服器對 `GET {base}/studies?limit=1` 回應 HTTP 200
- **THEN** 狀態顯示連線成功並附上回應時間（毫秒）

#### Scenario: 驗證失敗
- **WHEN** 伺服器回應 HTTP 401 或 403
- **THEN** 狀態顯示連線失敗並標明驗證錯誤

#### Scenario: 連線逾時
- **WHEN** 伺服器在逾時時間內未回應
- **THEN** 測試中止並顯示逾時錯誤，介面維持可操作

### Requirement: DICOMweb 查詢

使用者 SHALL 能以選填條件（Patient Name、Patient ID、Study Date 範圍、Modality、Accession Number、Study Description）執行 QIDO-RS 查詢 Studies，並可展開 Study 查詢其 Series 與 Instances。查詢 SHALL 顯示載入狀態、結果清單（病人、日期、描述、模態、序列/影像數）、無結果空狀態，以及可重試的錯誤訊息。

#### Scenario: 依病人姓名查詢
- **WHEN** 使用者輸入 Patient Name `DOE` 並送出查詢
- **THEN** 應用程式向 `{base}/studies` 送出含病人姓名查詢參數的請求並列出回應中的 Studies

#### Scenario: 無條件查詢
- **WHEN** 所有查詢欄位皆為空時送出查詢
- **THEN** 應用程式向 `{base}/studies` 送出請求並列出伺服器回傳的 Studies

#### Scenario: 查詢無結果
- **WHEN** 伺服器回傳空陣列 `[]`
- **THEN** 結果區域顯示查無資料訊息

#### Scenario: 查詢失敗可重試
- **WHEN** 伺服器回傳 HTTP 500 或發生網路錯誤
- **THEN** 結果區域顯示錯誤訊息與「重試」動作，點擊後重新送出相同查詢

#### Scenario: 展開 Series 與 Instances
- **WHEN** 使用者展開某個 Study 節點
- **THEN** 應用程式請求 `{base}/studies/{studyUid}/series` 並列出 Series；展開 Series 時請求 `{base}/studies/{studyUid}/series/{seriesUid}/instances` 並列出 Instances

### Requirement: DICOMweb 影像擷取

使用者 SHALL 能從查詢結果選取 Instance，應用程式以 WADO-RS（`GET {base}/studies/{studyUid}/series/{seriesUid}/instances/{sopUid}`，Accept 含 `multipart/related; type="application/dicom"` 與 `application/dicom`）擷取 DICOM 並解析顯示於 PACS 的影像檢視區，提供與 DICOM 檢視器一致的窗寬窗位與中繼資料功能。擷取失敗 SHALL 顯示錯誤且不影響既有畫面。

#### Scenario: 擷取並顯示影像
- **WHEN** 使用者點擊查詢結果中的某個 Instance
- **THEN** 應用程式送出 WADO-RS 請求，解析回應中的 DICOM，main 顯示影像且 side pane 列出其中繼資料標籤

#### Scenario: 解析 multipart 回應
- **WHEN** 伺服器以 `multipart/related; type="application/dicom"; boundary=...` 回應
- **THEN** 應用程式正確切割並解析每個 part 的 DICOM 位元組

#### Scenario: 單段 DICOM 回應
- **WHEN** 伺服器以 `Content-Type: application/dicom` 直接回應單一 DICOM
- **THEN** 應用程式直接解析該位元組並顯示影像

#### Scenario: 擷取失敗
- **WHEN** WADO-RS 回應 HTTP 404 或 500
- **THEN** 顯示擷取失敗原因，先前的影像或結果清單仍可使用

### Requirement: DIMSE 連線測試

對 DIMSE 設定檔，應用程式 SHALL 能與 PACS 建立關聯並送出 C-ECHO 驗證，顯示成功（含回應時間）或失敗原因（連線被拒、逾時、關聯被拒絕、網路錯誤）。測試 SHALL 在逾時時間內完成並於結束後釋放連線。

#### Scenario: C-ECHO 成功
- **WHEN** PACS 接受關聯並回應 C-ECHO 成功狀態
- **THEN** 顯示連線成功與回應時間，關聯正常釋放

#### Scenario: 連線被拒或逾時
- **WHEN** PACS 位址無法連線或未在逾時時間內回應
- **THEN** 顯示連線失敗原因（拒絕連線或逾時），應用程式不崩潰

#### Scenario: 關聯被 PACS 拒絕
- **WHEN** PACS 以未知 Calling AE Title 為由拒絕關聯
- **THEN** 顯示關聯被拒絕的失敗原因

### Requirement: DIMSE 查詢

使用者 SHALL 能以 Patient Name、Patient ID、Study Date 範圍、Modality 與 Accession Number 等條件透過 DIMSE C-FIND（Study Root，Study 層級）查詢 Studies，並可展開 Study 查詢 Series 與 Instances。查詢結果欄位與 DICOMweb 查詢一致，無結果與錯誤（含逾時）SHALL 明確顯示且不影響介面操作。

#### Scenario: C-FIND 查詢 Studies
- **WHEN** 使用者輸入 Patient ID 並透過 DIMSE 設定檔查詢
- **THEN** 應用程式送出 Study Root C-FIND 請求，將所有 Pending 回應蒐集為 Study 清單並以最終 Successful 狀態結束

#### Scenario: 展開 Series 與 Instances
- **WHEN** 使用者展開 DIMSE 查詢結果中的 Study
- **THEN** 應用程式以該 StudyInstanceUID 送出 Series 層級 C-FIND 並列出 Series；展開 Series 時以 SeriesInstanceUID 查詢 Instances

#### Scenario: 查無匹配
- **WHEN** PACS 未回傳任何 Pending 回應並以 Successful 結束
- **THEN** 結果區域顯示查無資料訊息

#### Scenario: C-FIND 失敗或逾時
- **WHEN** PACS 回傳失敗狀態或未在逾時時間內回應
- **THEN** 顯示錯誤或逾時訊息與重試動作，先前的查詢結果不被破壞

### Requirement: DIMSE 影像擷取

使用者 SHALL 能對 DIMSE 查詢結果中的 Study 或 Series 啟動 C-GET 擷取。應用程式 SHALL 在短暫的本機 port 啟動 C-STORE SCP 接收影像，存入工作階段快取，並於完成後列出擷取到的 Instances 供開啟檢視。擷取過程 SHALL 顯示已完成、剩餘與失敗數量；逾時、部分失敗或 PACS 拒絕 SHALL 明確回報並關閉本機接收端。

#### Scenario: 成功擷取 Study
- **WHEN** 使用者對含 3 個 Instances 的 Study 啟動 C-GET
- **THEN** 本機 SCP 接收 3 個 C-STORE 請求，進度由 0/3 更新至 3/3，完成後 Instances 可開啟並顯示於影像檢視區

#### Scenario: 部分失敗
- **WHEN** PACS 回報部分子作業失敗
- **THEN** 摘要顯示完成數與失敗數，已接收的影像仍可檢視，並標示警示訊息

#### Scenario: 擷取逾時
- **WHEN** C-GET 在逾時時間內未完成
- **THEN** 操作中止並顯示逾時錯誤，本機 C-STORE SCP 關閉且不遺留監聽 port

### Requirement: PACS 模組版面與狀態

PACS 模組 SHALL 在 aside 顯示伺服器設定檔選擇/管理與查詢表單，在 main 顯示查詢結果清單與擷取後的影像檢視（可於結果與影像間切換或並列），在 side pane 顯示所選伺服器的連線狀態、所選 Study/Instance 摘要或擷取影像的中繼資料。沒有設定檔時 SHALL 顯示新增伺服器的引導。

#### Scenario: 無設定檔引導
- **WHEN** 尚未建立任何 PACS 設定檔時開啟 PACS 模組
- **THEN** aside 與 main 顯示新增伺服器的引導按鈕

#### Scenario: 伺服器連線狀態
- **WHEN** 使用者切換至某個 PACS 設定檔
- **THEN** aside 顯示對應協定的查詢表單，side pane 顯示該伺服器最近一次連線測試狀態（尚未測試時顯示未測試）
