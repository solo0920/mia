# dataset-governance Specification

## Purpose

定義 MIA 資料集治理：manifest 與 approval 分離、license 規則與義務、後端 license gate、來源 provenance、受控下載與衍生資料集驗證，以及外部資料集的安全匯入與審查邊界。

## Requirements

### Requirement: Dataset Manifest 與 Approval 分離
系統 SHALL 將資料集事實（manifest）與 MIA 專案審批（approval）分開保存。Manifest MUST 包含 schema_version、dataset_id、version、title、modality、單一 tier（T0–T3）、來源 URL／DOI、license_id、license snapshot 與 sha256、license_verified（預設 false）及逐檔／逐 series entries（含 size_bytes、nullable source_sha256、license_id）。Approval MUST 包含 manifest_sha256、license_snapshot_sha256、approved_for（download、training、demo、redistribution、remote_transfer，預設全 false）、reviewed_at、review_note。系統 MUST NOT 重複定義 tier，也 MUST NOT 以通用 share_alike 取代具體 license_id。

#### Scenario: 建立 T0 合成資料 manifest 與 approval
- **WHEN** 建立一筆 T0 合成資料集
- **THEN** manifest 記錄來源、tier、license_id、snapshot 與 entries；approval 記錄 manifest_sha256 與 approved_for（全為 false 直到人工核准）

#### Scenario: 核准後 manifest 被修改
- **WHEN** 核准後 manifest 內容被修改，導致重新計算的 manifest_sha256 與 approval 不符
- **THEN** gate 拒絕所有 action、寫入 audit，並回報 approval 已失效

#### Scenario: 逐檔授權混雜
- **WHEN** 同一 collection 中有 entry 的 license_id 為未核准或禁止的授權（例如 CC BY-NC）
- **THEN** 該 entry 被拒絕下載與匯入，不得因其他 entry 為 CC BY 而混入

### Requirement: License 規則與義務推導
系統 SHALL 以 `backend/governance/licenses.py` 的具體 license_id 規則表推導使用權限與 obligations。`approved_for.X=true` 只有在 license facts 允許且無衝突時才有效。商業使用（context.commercial=true）MUST 檢查 license 是否允許商業使用並回傳署名等義務；CC BY-SA 等 share-alike 授權 MUST 回傳對應義務；未知 license MUST 回傳 requires_review 並預設拒絕。

#### Scenario: CC BY 商業 Demo
- **WHEN** CC BY 4.0 資料集取得 demo 與商業使用核准
- **THEN** gate 允許並回傳 attribution 義務；UI 與 audit 顯示署名義務

#### Scenario: 禁止授權與核准衝突
- **WHEN** license 規則判定 redistribution 為 prohibited，但 approved_for.redistribution 為 true
- **THEN** gate 拒絕並寫入衝突理由到 audit

### Requirement: 後端 License Gate 強制執行
系統 SHALL 以 Python 套件 `backend/governance/verify_and_gate()` 作為唯一授權判斷實作，供下載腳本、Orthanc 匯入腳本、訓練入口與 FastAPI 直接呼叫；Electron 主程序 MUST 僅透過本機 FastAPI endpoints 呼叫，Renderer MUST NOT 直接判斷授權。Gate MUST 支援 download、training、demo、redistribution、remote_transfer actions，並在未知或缺失資料時 fail closed。UI 隱藏按鈕 MUST NOT 被視為安全邊界。

#### Scenario: 未驗證授權被所有入口拒絕
- **WHEN** manifest 的 license_verified=false 或 approval 缺失，任何入口請求 download／training／demo／remote_transfer
- **THEN** gate 回傳 allowed=false 與可讀 reason，且不執行下載、匯入、訓練或傳輸

#### Scenario: 未知 action 或 schema 缺漏
- **WHEN** 呼叫端傳入未知 action 或 manifest 缺少必要欄位
- **THEN** gate 預設拒絕並寫入 audit

### Requirement: SHA-256 來源與本機雜湊分離及 TOCTOU 防護
系統 SHALL 區分 `source_sha256`（僅來自來源官方 checksum，nullable）與 `actual_sha256`（下載後本機計算，儲存於 runtime lockfile 與 audit）。下載完成後 MUST 先暫存於 quarantine；若來源提供 source_sha256 或 size，MUST 驗證相符才可 atomic move 至正式資料目錄，失敗時 MUST 清除且不得留下正式檔案。訓練、Orthanc 匯入與遠端傳輸前 MUST 重新計算 manifest/approval 與檔案 actual hash 並核對，以降低 TOCTOU；audit MUST 記錄 decision 時的 manifest_sha256、approval_sha256 與檔案雜湊。

#### Scenario: 來源沒有 checksum
- **WHEN** 來源未提供 source_sha256
- **THEN** manifest 的 source_sha256 為 null；下載後記錄 actual_sha256 於 lockfile，但不得宣稱已驗證來源完整性

#### Scenario: 下載檔案雜湊不符
- **WHEN** 下載後 actual_sha256 與 source_sha256 不符，或實際大小與 manifest 不符
- **THEN** 拒絕匯入、清除 quarantine 檔案、不建立正式資料目錄檔案並記錄 audit

#### Scenario: 使用前檔案被替換
- **WHEN** 訓練或遠端傳輸讀取前 actual_sha256 與 lockfile 不符
- **THEN** gate 或讀檔入口拒絕執行並記錄 audit

### Requirement: 資料隔離與下載管理
系統 SHALL 將原始資料、衍生資料、下載中檔案與 audit 保存在 gitignored 且不進 Docker image 的 runtime 資料根目錄（可由 MIA_DATA_ROOT 設定）；repo MUST 只保存 manifest、approval、license snapshot 與腳本。`.gitignore` 與 `.dockerignore` MUST 排除所有 runtime 資料目錄。下載器 MUST 在下載前顯示來源、估算大小、授權與義務並要求使用者確認，支援中斷續傳（來源支援時）與失敗回滾，且 MUST 在正式目錄只接受通過 gate 與 checksum 的資料。

#### Scenario: 原始資料不進 Git 或 Docker image
- **WHEN** 建置 Docker image 或檢查 Git 追蹤檔案
- **THEN** 不包含 runtime 資料目錄中的原始醫療資料

#### Scenario: 未核准資料下載
- **WHEN** 使用者嘗試下載未經 gate 核准的資料集
- **THEN** 下載器在下載前拒絕，且不建立正式資料目錄檔案

### Requirement: Audit Log 與資料分級
系統 SHALL 以 append-only JSONL 寫入 audit（時間、action、dataset_id、version、manifest_sha256、approval_sha256、決定、理由、obligations、目的地等），MVP MUST NOT 需要 SQLite registry。資料 SHALL 分為 T0–T3：T0 合成資料可進 CI 與 Demo；T1 明確允許使用及散布的小樣本可進 CI 小樣本與 Demo；T2 可受控使用但禁止再散布且不進一般 CI；T3 需 DUA／人工審核且不可進 CI、通過審核前不可下載。模型與衍生資料紀錄 MUST 保存來源 dataset_id、version、manifest_sha256 與設定／seed，以便追溯授權義務。

#### Scenario: T0 合成資料完全離線測試
- **WHEN** 在沒有網路且沒有真實醫療資料的環境執行 T0 測試
- **THEN** manifest、gate、quarantine、checksum、正式目錄、訓練入口讀取與 audit 全部通過

#### Scenario: T3 資料進 CI 或遠端傳輸
- **WHEN** 嘗試讓 T3／DUA 資料進入一般 CI 或 remote_transfer
- **THEN** gate 拒絕並記錄原因

### Requirement: DICOM Privacy Inspection 能力邊界
系統 SHALL 在 DICOM 匯入 Orthanc 前執行 Privacy Inspection，檢查 patient identifying tags、private tags、Structured Report／附加物件與 burned-in text。檢查結果 MUST 為 pass、manual_review 或 fail；OCR 未安裝或無法判定 MUST 為 manual_review，且 gate MUST 將其視為阻擋（不是僅警告），直到人工審查紀錄寫入。`fail` MUST 一律拒絕匯入。文件與 UI MUST 明示此檢查為輔助過濾，通過指定自動檢查不等於去識別化或匿名化保證，T1 公開資料重點為異常偵測而非重新去識別化。

#### Scenario: OCR 缺失
- **WHEN** 匯入 DICOM 時 OCR 引擎不可用
- **THEN** Privacy Inspection 回傳 manual_review，gate 阻擋匯入並要求人工審查紀錄

#### Scenario: 發現識別資訊
- **WHEN** 自動檢查發現測試用 PatientName、PatientID 或 private identifying tag
- **THEN** Privacy Inspection 回傳 fail，Orthanc 匯入被拒並記錄 audit

#### Scenario: T0 合成隱私測試
- **WHEN** 執行包含測試用識別欄位、private tags 與模擬 burned-in text 的 T0 DICOM 測試
- **THEN** 檢查器能辨識並回報對應結果，且離線測試可重現

### Requirement: Remote Transfer 為獨立資料出口
系統 SHALL 將送往遠端 GPU（x570）視為獨立 action `remote_transfer`，預設所有資料 false 並拒絕。Gate MUST 檢查 license 是否允許遠端處理與網路傳輸、DUA 是否限制儲存位置、approval 是否明確允許、目的地是否在核准 allowlist、是否為 T2/T3 或 DUA 限制資料，以及暫存清理與遠端日誌不得包含識別資訊。未通過 gate MUST NOT 上傳檔案到遠端後端。

#### Scenario: 預設拒絕遠端傳輸
- **WHEN** 未設定 remote_transfer 核准的 T1 資料要求送往 x570
- **THEN** gate 拒絕並寫入 audit，不上傳檔案

#### Scenario: 遠端傳輸通過後清理
- **WHEN** 已核准的資料送往核准的 x570 目的地
- **THEN** audit 記錄 dataset/version、manifest_hash、檔案 hash、目的地與請求 id；遠端分析後暫存檔刪除且日誌不含病患識別資訊

### Requirement: 本機 Orthanc 安全與匿名拒絕
Demo 環境的本機 Orthanc 與 backend SHALL 綁定 127.0.0.1（或內部受控網路），Orthanc MUST 啟用認證、使用獨立 volume，且 MUST 停用對外 STOW。公開 Orthanc demo MUST 僅用於唯讀連線測試，禁止上傳資料。系統 MUST 有自動化測試確認匿名請求被拒且 compose 綁定位址不是 0.0.0.0。既有 production compose 預設值調整另案評估，不破壞 x570 遠端部署。

#### Scenario: 匿名請求被拒
- **WHEN** 對 Demo Orthanc 發出未認證的 HTTP 請求
- **THEN** 伺服器回傳 401／拒絕，且測試通過

#### Scenario: 匯入僅接受已核准資料
- **WHEN** Orthanc 匯入腳本處理未通過 gate 或 Privacy Inspection 的檔案
- **THEN** 匯入被拒且不送到 STOW 端點

### Requirement: 一鍵重建與可重現驗收
系統 MUST 提供可重複執行的腳本，使刪除 runtime 資料根目錄後可重新建立 T0 合成資料與 T1 下載結果；T0 合成資料 SHALL 位元級可重現；T1 驗收 SHALL 以 checksum 與 manifest 一致為準，MUST NOT 承諾 GPU 非確定性運算後分析結果位元級相同。模型評估紀錄 MUST 包含資料集版本、manifest hash、前處理參數、seed、split 與 checkpoint hash，並避免同一受試者的資料同時進入訓練與測試。

#### Scenario: 重建 T0 資料
- **WHEN** 刪除 runtime 資料根目錄並重新執行 T0 腳本
- **THEN** 產生相同檔案與 SHA-256，gate 與離線測試再次通過

#### Scenario: 模型 lineage
- **WHEN** 執行 T1 EEG baseline 訓練
- **THEN** 模型輸出與紀錄保存 dataset_id、version、manifest_sha256、config、seed、subject-wise split 與 checkpoint hash
