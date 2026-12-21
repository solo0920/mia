# Design

## Context

### 唯讀盤點確認的現有實作

- **治理核心**：`backend/governance/service.py` 的 `GovernanceService.verify_and_gate()`、`materialize()`、`read_for_use()`、`verify_dicom_import()`、`record_privacy_review()` 已是唯一治理入口。`materialize()` 走 `download` gate、quarantine、size／actual SHA-256 驗證、atomic move 至 `var/mia-data/raw/<dataset>/<version>/`；lockfile 位於 `var/mia-data/lockfiles/<dataset>/<version>.json`，內含 `manifest_sha256`、`approval_sha256` 與逐檔 `actual_sha256`。
- **Manifest／Approval 介面**：`backend/governance/manifest.py` 的 `load_manifest()` 以檔案原始 bytes 計算 `manifest_sha256`；`validate_manifest()` 允許 T0 `generator.kind == "t0-synthetic"` 與 `path` entries（`path`、`size_bytes`、`source_sha256`、`license_id`），且未禁止 generator 物件內的其他欄位。`validate_approval()` 只允許固定欄位，`privacy_reviews` 每筆欄位固定為 `file_sha256`、`reviewed_at`、`review_note`、`result=manual_review_accepted`。
- **T0 Generator**：`backend/governance/t0.py` 的 `generate_t0_dataset()` 逐 manifest entry 呼叫 `generate_content(path, seed)`，目前僅支援 `eeg/synthetic_t0.edf`、`dicom/synthetic_t0.dcm`、`dicom/synthetic_privacy_t0.dcm`、`metadata/synthetic_metadata.json`，以手寫 DICOM bytes 避免外部依賴；`t0-synthetic-demo` 的 synthetic DICOM 含 `PatientName`／`PatientID`，privacy 結果為 `fail`，不可沿用或修改。
- **Privacy Inspection 規則**：`backend/governance/privacy.py` 的 `IDENTIFYING_TAGS` 包含 `PatientName`、`PatientID`、`AccessionNumber`、`InstitutionName` 等；`_value_is_present()` 將 `ANONYMOUS`、`UNKNOWN`、`EMPTY`、`ANON` 視為未填寫；`PatientSex` 的 `O`、`Z`、`U` 被視為安全 placeholder；OCR 未執行時必有 `OCR_UNAVAILABLE` 並使狀態至少為 `manual_review`；有 `fail` finding 時狀態為 `fail`，且 `record_privacy_review()` 拒絕放行 `fail`。
- **匯入腳本**：`scripts/datasets/import_orthanc.py` 的 `import_file()` 先呼叫 `verify_dicom_import()`，然後以 Basic Auth POST `/instances`，拒絕 `/dicom-web` 端點，並寫 `orthanc_import_failed` 或 `orthanc_import_completed` audit。目前沒有查重、沒有下載比對，也尚未把 `sop_instance_uid` 寫入 audit；CLI 介面為 `dataset_id --version --path [--orthanc-url] [--username] [--workspace-root] [--data-root]`。
- **CLI**：`python -m backend.governance` 已提供 `materialize`、`verify`、`read`、`catalog`、`privacy-check <file>`、`verify-dicom-import <dataset> --version --path`、`record-privacy-review <dataset> --version --path --note`；`privacy-check` 對 `fail` 回傳非 0。
- **Audit**：`backend/governance/audit.py` 以 UTC timestamp append-only JSONL 寫入 `var/mia-data/audit/audit-YYYY-MM.jsonl`；既有事件包含 `gate_decision`、`download_started`、`download_completed`、`privacy_inspection_passed`、`privacy_inspection_failed`、`privacy_inspection_manual_review_required`、`privacy_inspection_manual_review_accepted`、`privacy_manual_review_recorded`、`orthanc_import_completed`、`orthanc_import_failed`。
- **Orthanc compose**：`docker-compose.demo.yml` 的 project 名稱為 `mia-demo`，`orthanc` 與 `backend` 皆綁 `127.0.0.1`，Orthanc 使用 Basic Auth、STOW-RS `false`、獨立 named volumes、兩個 service 皆有既有 healthcheck，目前 `ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "true"`、`ORTHANC__OVERWRITE_INSTANCES: "false"`。compose 變數插值要求 `ORTHANC_PASSWORD` 與 `MIA_BACKEND_API_TOKEN` 均存在（即使只啟動 `orthanc`）。
- **既有測試**：`backend/tests/test_orthanc_demo.py` 的靜態 compose 測試與單檔阻擋／審查／匯入測試；`tests/integration/orthanc-demo.test.ts` 目前斷言匿名 401、loopback、STOW 停用，以及 C-ECHO／C-FIND／C-STORE（成功）／C-GET／DICOMweb 與 PACS Client 查詢擷取；`tests/integration/pacs-dimse.test.ts` 的 C-STORE 是針對 mock SCP，不是 Orthanc Demo。
- **App**：`src/renderer/src/modules/PacsAside.tsx` 已顯示本機 Demo 端點與 `ORTHANC_PASSWORD` 說明，`openLocalOrthancForm()` 會預填 DICOMweb URL、Basic Auth、`orthanc` 使用者但不預填密碼；`src/main/pacs/profiles.ts` 以 `safeStorage` 盡力加密秘密；PACS Client 已具 DICOMweb QIDO／WADO 與 DIMSE C-ECHO／C-FIND／C-GET，擷取影像可開啟共用 DICOM Viewer。App 不需要新功能。
- **既有變更**：`openspec/changes/add-dataset-governance-safe-demo` 已實作 18/19 項、僅待人工驗收；本 change 不修改或歸檔它。

### 已鎖定的決策邊界

- 新增 dataset `t0-pacs-demo`，不碰 `t0-synthetic-demo`。
- 不改 `backend/governance/privacy.py`。
- `PatientID` 使用 `ANONYMOUS` placeholder；`PatientName` 保留但設為空值（Type 2），不填識別值；不發明 `SYN-0001` 等新規則。
- 不安裝 Tesseract；以未安裝 OCR 的 `manual_review` 呈現人工審查流程。
- 假 PHI fixture 不進任何 approved dataset 或正式 raw。
- 預設關閉 DIMSE C-STORE；成功 C-STORE 只留 opt-in 展示設定，不納入治理主張。
- 不新增 Electron Docker lifecycle control、自動背景輪詢或 Backend DICOM import API。

### Dataset Baseline Contract（單一來源）

以下基準為 `t0-pacs-demo@1.0.0` 的唯一權威定義；generator、manifest、approval、seed、verify 與 golden tests 的計數、UID 與路徑 SHALL 由此定義或 manifest 推導，不得在多處各自維護重複魔術數字。

| 項目 | 固定基準 |
| --- | --- |
| Generator | `kind=t0-synthetic`、`version=1`、`seed=mia-t0-pacs-v1` |
| Study 總數 | 3：Study 1 `MIA DEMO CT CHEST`／`20260101`、Study 2 `MIA DEMO MR BRAIN`／`20260102`、Study 3 `MIA DEMO CR CHEST`／`20260103` |
| Series 總數 | 5：CT 1 個、MR 3 個（`MIA DEMO T1`／`T2`／`FLAIR`）、CR 1 個 |
| Instance 總數 | 53：CT 40、MR 12（3×4）、CR 1；manifest entries 與 baseline `privacy_reviews` 均為 53 |
| 相對路徑 | `dicom/ct/chest/series-01/instance-01.dcm`…`instance-40.dcm`、`dicom/mr/brain/series-{t1,t2,flair}/instance-01.dcm`…`04.dcm`、`dicom/cr/chest/series-01/instance-01.dcm` |
| UID 命名空間 | `1.2.826.0.1.3680043.8.498.700`；Study `.700.<study>`、Series `.700.<study>.<series>`、SOP Instance `.700.<study>.<series>.<instance>` |
| 病人標籤 | `PatientName` 保留但設為空值（Type 2，不留識別值）、`PatientID=ANONYMOUS`、`PatientSex=O`；不加入其他 identifying tags |
| 影像格式 | 64×64、16-bit MONOCHROME2、Explicit VR Little Endian；CT／MR／CR 標準 SOP Class 與固定 WindowCenter／WindowWidth |
| 治理中繼資料 | license `CC0-1.0`；manifest／approval／license snapshot 固定排序內容，`reviewed_at` 與 `license.captured_at` 固定，approval 預載 53 筆 `manual_review_accepted` review |

## Goals / Non-Goals

**Goals:**

- 建立可供 Phase 1 Demo 重現的 T0 合成 PACS 資料、固定治理中繼資料與隔離的失敗／人工審查展示。
- 以固定 `mia-demo` project 的腳本完成 up／seed／verify／stop／reset，seed 可重入且 reset 範圍精準。
- 讓 Orthanc 預設寫入面收斂到受密碼保護的 REST 匯入路徑，並把治理成功與 PACS 寫入成功在 audit 中清楚區分。
- 在 MBP 上以 App 手動連線驗證 DICOMweb／DIMSE 查詢、擷取與 Viewer。

**Non-Goals:**

- 不建立 custom PACS server、不將 Orthanc 打包進 Electron、不由 App 啟停 Docker。
- 不實作 HTTP `/instances` 讀寫分權、反向代理或網路層強制治理；此限制在文件與輸出中明示。
- 不更動既有 `t0-synthetic-demo`、`privacy.py`、既有 PACS Client 架構或後端 FastAPI DICOM API。
- 不處理 x570 部署、GPU、AI 推論或 production PACS 資安強化。

## Decisions

### 1. PatientID 使用 ANONYMOUS placeholder、PatientName 留空，不改治理規則

- 新 DICOM 設定 `PatientID=ANONYMOUS`、`PatientName` 保留為空值（Type 2）、`PatientSex=O`，省略 `AccessionNumber`、`InstitutionName`、`ReferringPhysicianName`、`PatientBirthDate` 等其他 identifying tags。
- 理由：`privacy.py` 的 `_value_is_present()` 已把字串 `ANONYMOUS`、`UNKNOWN`、`EMPTY`、`ANON` 與安全 `PatientSex=O` 視為未填寫；同一 `PatientID=ANONYMOUS` 可讓多個 Study 被病人層級查詢取得，不需改動規則或 approval 語義。
- **實作前盤點發現的落差（2.2）**：pydicom 讀取 `PatientName` 時回傳 `PersonName` 而非 `str`；`_value_is_present()` 對非字串 iterable 採逐項檢查，會把 `PersonName('ANONYMOUS')` 判為有值並產生 `PATIENT_IDENTIFYING_TAGS`（`fail`）。因此本設計選擇不修改 `privacy.py`，而將 `PatientName` 保留為標準 Type 2 空值，避免任何識別值；`PatientID=ANONYMOUS`（LO 字串）與 `PatientSex=O` 仍通過 placeholder 規則。此決議已同步至 proposal、spec、tasks，待日後若需於 DICOM 顯示 `ANONYMOUS` 名稱時再獨立評估 `privacy.py` 的 PersonName 正規化修正。
- 替代方案 `SYN-0001` 需要修改 privacy 規則、tier context、CLI 與測試；直接修改 `privacy.py` 處理 `PersonName` 則違反本 change 不改治理規則的邊界，均不採用。
- 展示時以 `StudyDescription`、`StudyDate` 與 modality 區分三個 Study；文件說明這是刻意的隱私預設。

### 2. 新建 `t0-pacs-demo` deterministic generator

- 保留 `generator.kind: "t0-synthetic"` 以相容 `validate_manifest()`；manifest 的 generator 加入版本標記，固定 `seed: "mia-t0-pacs-v1"` 與 `version: 1`。`t0.py` 在 `generate_t0_dataset()`／新分派函式驗證支援的 seed／version／路徑，未知組合回傳既有錯誤碼風格的 `UNSUPPORTED_GENERATOR` 或 `UNKNOWN_GENERATOR_PATH`。Study／Series／Instance 數量、UID 與固定描述由前述 Baseline Contract 的單一常數集合推導；測試與 manifest 產生器亦共用同一份 baseline 定義交叉驗證，不重複硬編碼 3／5／53。
- 新資料路徑例如：
  - `dicom/ct/chest/series-01/instance-01.dcm` … `instance-40.dcm`（CT 40 張、單 Series）
  - `dicom/mr/brain/series-t1/instance-01.dcm` … `04.dcm`、`series-t2`、`series-flair`（MR 3 Series × 4 張）
  - `dicom/cr/chest/series-01/instance-01.dcm`（CR 1 張）
- UID scheme 使用固定的 MIA 合成 UID 根保留區段 `1.2.826.0.1.3680043.8.498.700`：Study 1／2／3 為 `.700.1`、`.700.2`、`.700.3`；Series 為 `.700.<study>.<series>`；SOP Instance UID 為 `.700.<study>.<series>.<instance>`。此區段不與現有 `.1`／`.2`／`.3`／`.11`／`.21`／`.22`／`.100` 等測試 UID 重疊。
- 固定檢查描述與日期：
  - Study 1：`MIA DEMO CT CHEST`、`20260101`
  - Study 2：`MIA DEMO MR BRAIN`、`20260102`，Series 描述 `MIA DEMO T1`／`T2`／`FLAIR`
  - Study 3：`MIA DEMO CR CHEST`、`20260103`
- DICOM 影像採用固定 64×64、16-bit MONOCHROME2、固定 WindowCenter／WindowWidth 與固定幾何像素 pattern（不含文字）；使用既有手寫 DICOM element serializer 產生固定 bytes，不依賴 pydicom 寫檔或系統時間。提供 CT（`1.2.840.10008.5.1.4.1.1.2`）、MR（`...1.1.4`）、CR（`...1.1.1`）之 SOP Class 與 Explicit VR Little Endian 傳輸語法，確保 App Viewer 可解析與顯示。
- Manifest entries 依相對路徑字典序排序；`size_bytes` 固定，`source_sha256` 維持 `null`（不改變既有「來源提供 hash」語義），逐檔實際 SHA-256 由 lockfile、approval review 與 golden 測試固定。
- 替代方案：每次執行時動態產生 manifest 或依 pydicom 版本寫檔會使 manifest／approval hash 與檔案 SHA 漂移，放棄。

### 3. Manifest／Approval／License Snapshot 固定並預載全部 Reviews

- `datasets/manifests/t0-pacs-demo/1.0.0.json`、`datasets/approvals/t0-pacs-demo/1.0.0.json`、`datasets/license-snapshots/t0-pacs-demo/1.0.0.txt` 直接版本控管；manifest JSON 固定排序與欄位，`license.captured_at`、`reviewed_at`、所有 `privacy_reviews[].reviewed_at` 與 `review_note` 使用固定值（例如 `2026-12-20T00:00:00Z`）。
- License 使用 `CC0-1.0`；`approved_for` 為 `download=true`、`demo=true`、`training=true`、`redistribution=false`、`remote_transfer=false`。
- Approval 預載 53 筆 `privacy_reviews`（每檔一筆，`result="manual_review_accepted"`，`file_sha256` 對應產生檔案的實際 SHA-256）；baseline seed 不需也不得呼叫 `record-privacy-review`，避免改寫 tracked approval 與 approval hash。`manual_review_accepted` 僅表示人工審查已記錄，MUST NOT 將 OCR unavailable 的檢查結果改寫或標示為 `privacy_inspection_passed`／`pass`。
- **實作與重生順序**：先完成 2.2 的 deterministic bytes 與 2.3 的 golden SHA-256 測試並凍結輸出，才能依實際 hash 產生 3.1 的 approval reviews 與 3.2 的 metadata golden 測試；若順序反過來會反覆重算 approval。任何刻意變更 generator 或 metadata 的 baseline 更新都必須透過同一更新程序（先改 generator／基線、重算 manifest／approval、更新 golden 測試）並在 diff 中明確呈現，materialize／seed／verify runtime MUST NOT 自動改寫 tracked approval。
- Generator／metadata 變更時以 golden pytest 驗證：manifest 排序、所有 file size、materialize 後的 actual SHA-256、approval 每筆 review 對應無誤、lockfile 與 approval hash 一致；任何漂移都會使測試或匯入失敗，不會默默更新 tracked approval。

### 4. Manual Review 展示使用暫存 Workspace 隔離

- 新增展示腳本（建議 `scripts/demo/manual-review-demo.sh` 搭配小型 Python helper），流程：
  1. 建立暫存 workspace 與暫存 data root，複製 tracked manifest（若需要）與 license snapshot，並在暫存 approval 中複製後移除單一檔案的 review；不複製 tracked lockfile。
  2. 以暫存 `GovernanceService` materialize；呼叫 `verify_dicom_import()` 或 `import_orthanc.import_file()`，得到 `PRIVACY_MANUAL_REVIEW_REQUIRED`，並確認未送出 HTTP。
  3. 在暫存 approval 呼叫 `record_privacy_review()`；`verify_dicom_import()` 通過，再以隔離的測試接收端／注入的 `urlopen` 展示 `import_file()` 成功與暫存 audit 的 `orthanc_import_completed`。
  4. 結束恢復／刪除暫存目錄。
- 正式 Orthanc、正式 raw／lockfile／audit 與 tracked approval 完全不變；測試斷言展示前後檔案 hash、audit 行數與 Orthanc 計數不變。
- 理由：直接對 baseline 執行 `record-privacy-review` 會改寫 tracked approval 與其 hash，之後 reset（保留 approval）就不再是可重現 baseline；此方案保留 baseline 全自動可重現性，同時完整展示阻擋與放行。

### 5. 假 PHI 拒絕案例不進 Approved Dataset

- 僅使用既有 `tests/fixtures/dicom-privacy/privacy_patient_tags.dcm`；不放入 `datasets/`、不 materialize 到正式 raw、不列入 `t0-pacs-demo` manifest。
- `verify.sh`／拒絕展示直接執行 `python -m backend.governance privacy-check tests/fixtures/dicom-privacy/privacy_patient_tags.dcm`，驗證非 0、`status="fail"`、`PATIENT_IDENTIFYING_TAGS`。
- 另以暫存 workspace 測試 `verify_dicom_import()`／`import_file()` 在 HTTP 前拋出 `PRIVACY_INSPECTION_FAILED`，且 `record_privacy_review()` 拒絕放行 `fail`；這避免把檔案放進 manifest 才能在 `verify_dicom_import()` 看到 privacy fail 的測試死角。

### 6. 預設關閉 DIMSE C-STORE，成功案例獨立 Opt-in

- `docker-compose.demo.yml` 改為 `ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "false"`，不設定任何 `AllowStore` modality；保留既有 loopback、Basic Auth、STOW off、volumes 與 healthcheck。
- 依據：治理匯入走 HTTP REST `/instances`；Calling AE 不是強認證，開放已知 AE 只多一條治理外寫入通道，故預設完全關閉最一致。HTTP `/instances` 仍可由持有密碼者寫入列為已知限制，不以網路層控制宣稱治理強制力。
- 新增獨立 `docker-compose.demo-cstore.yml`（或等價 opt-in override）只覆寫 `ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "true"`，檔內與 README 明示僅供協定展示、不納入治理主張；預設腳本不載入它。opt-in 測試使用獨立的暫存 compose project／volumes，不得連帶重啟或污染固定 `mia-demo` stack。
- Opt-in C-STORE 成功測試置於獨立測試檔（例如 `tests/integration/orthanc-demo-cstore.test.ts`），以明確環境變數門檻（例如 `MIA_TEST_ORTHANC_CSTORE=1`）控制，預設 `npm test`／預設整合測試不會載入 override；新增明確的 npm script 或文件指令（例如 `npm run test:integration:cstore`）並列於 Stage 2／Stage 6 驗收清單與 CI 執行說明，避免成為永遠被 skip 的死測試。實作時確認 script 命名與 package.json 一致。
- C-GET 是由 Orthanc 對 SCU 發送 C-STORE，應不受 inbound `DICOM_ALWAYS_ALLOW_STORE=false` 影響；實際行為、未授權 C-STORE 的拒絕型態（association reject 或非成功 status）列為 acceptance 實測與測試斷言校準項目，不在 proposal 先斷言。

### 7. 腳本固定 Project、憑證與 Seed 冪等性

- `scripts/demo/up.sh`、`seed.sh`、`verify.sh`、`stop.sh`、`reset.sh` 全部明確使用 `docker compose -p mia-demo -f docker-compose.demo.yml`（opt-in 另行加入 override）。`up.sh` 啟動 `orthanc`（不啟動 backend，避免誤把 Backend 當治理服務），等待既有 healthcheck／`/system` 成功後執行 seed。
- `.env` 若不存在，先檢查是否已有 `mia-demo` project 的 Orthanc volume／container：若存在，MUST 以明確錯誤中止，提示還原 `.env` 或先執行 `reset.sh` 移除舊 volume 後重建，不得自動產生可能與既有部署或已儲存 App 設定不一致的新憑證，也不得自動刪除 volume；只有在沒有既有 volume 時才以 `umask 077` 與密碼學隨機來源產生 `ORTHANC_PASSWORD`、`MIA_BACKEND_API_TOKEN` 並設權限 0600。已存在 `.env` 時不覆寫，缺少必要變數或含弱值（如 `dev-token`）則明確失敗；禁止固定弱密碼，腳本 stdout／log 不輸出秘密。
- 新增 seed helper（建議 `scripts/datasets/seed_orthanc.py`）並由 `seed.sh` 呼叫：
  1. 若 raw 與 lockfile 皆存在，呼叫 `read_for_use(action="demo")` 重驗；若皆不存在，呼叫 `materialize`；若只存在其一，直接失敗並提示使用 reset，不自動刪除。
  2. 以認證 Orthanc REST 查詢每個 manifest SOP Instance UID（實作前確認 26.12.0 `/tools/find` 或等價端點）；若已存在，下載 `/instances/{id}/file` 計算 SHA-256：相同則 skip，任何不同立即失敗且不覆蓋、不繼續。
  3. 缺少者逐檔呼叫既有 `import_orthanc.import_file()`（不另寫 POST 路徑），重用治理閘門、Privacy Inspection、approval/lockfile 驗證與 audit。
  4. 最後由 manifest／Baseline Contract 推導核對固定 Study／Series／Instance 計數 3／5／53 與預期 UIDs；重複執行應回報 0 imported、53 skipped，且不變更 approval。
- 若 acceptance 實測 Orthanc 對重複 SOP 的行為與預期不同，以 seed 的先查重邏輯為主，不依賴重複 POST 的回應語義。

### 8. Audit 沿用既有事件，補 `sop_instance_uid`

- 不新增／不改名成 `PRIVACY_INSPECTION_COMPLETED`、`GOVERNANCE_APPROVED`、`ORTHANC_IMPORT_COMPLETED` 等新格式；既有事件已分開治理與 PACS 寫入。
- 修改 `scripts/datasets/import_orthanc.py`：在讀取已驗證 raw 檔案後解析 `SOPInstanceUID`（可用既有 pydicom 讀 bytes），將 `sop_instance_uid` 加入 `orthanc_import_failed`／`orthanc_import_completed` audit payload 與回傳結果。Audit logger 已自動加 UTC `timestamp`；`orthanc_import_completed` 維持僅在 HTTP 成功後記錄。
- 文件列出事件對照：治理／隱私（如 `privacy_inspection_manual_review_required`、`privacy_inspection_manual_review_accepted`、`privacy_inspection_passed`）與 PACS 寫入（`orthanc_import_completed`／`orthanc_import_failed`）分開。

### 9. Reset 精準範圍並保留 Audit

- `reset.sh` 固定 project `mia-demo`，且為破壞性操作防誤刪：
  1. 先解析並列出即將移除的 `mia-demo` 容器／網路／Orthanc PACS volume 與 `t0-pacs-demo@1.0.0` 的 raw／lockfile／quarantine 絕對路徑；互動模式要求確認，非互動模式必須顯式傳入 `--yes`，否則以非 0 結束且不得執行任何刪除。`MIA_DATA_ROOT` 須解析為安全、明確且非根目錄／非空白路徑，否則拒絕執行。
  2. `docker compose -p mia-demo -f docker-compose.demo.yml down --remove-orphans` 移除本 project 容器／網路；不使用全域 `docker volume prune`。
  3. 僅移除本 project 的 Orthanc PACS volume（以 compose project／volume label 或固定 project 命名解析，只刪名稱屬於 `mia-demo` 的 Orthanc volume；不刪其他 project volume，也不以 `down -v` 連帶清除 backend demo volume）。
  4. 僅刪除 `${MIA_DATA_ROOT:-var/mia-data}` 下 `t0-pacs-demo@1.0.0` 的 `raw/`、`lockfiles/1.0.0.json` 與 `quarantine/`；保留 `audit/`、其他 dataset 的 raw／lockfile、`datasets/` metadata、`.env` 與 App PACS 設定檔。
- 理由：保留 audit 才能維持「可追溯」驗收；刪除其他 dataset 或整個 `var/mia-data` 會破壞其他工作。Reset 後執行 up 重新 materialize 與 seed，應恢復相同 SHA-256 基準。

### 10. Verify 重用既有 PACS Client／DIMSE 測試輔助

- `verify.sh` 分層檢查：`.env` 權限與變數、anonymous 401、認證 `/system`、QIDO-RS（`PatientID=ANONYMOUS` 3 Studies、預期 Series／Instance 與 UIDs）、WADO-RS 擷取與 DICOM 解析、DIMSE C-ECHO／C-FIND／C-GET、預設 C-STORE 拒絕、假 PHI `privacy-check` 與 audit 欄位／事件檢查。
- DIMSE 與 PACS Client 檢查重用 `src/main/pacs/dimse.ts`、`src/main/pacs/service.ts`、`tests/helpers/mock-scp.ts` 的既有能力；以 Vitest 驅動的新 live integration test 或同等 Node helper 呼叫既有 client，不重寫 DIMSE stack。HTTP／audit／privacy 檢查可使用 Python 標準庫。任何一項失敗回傳非 0 且不輸出秘密。
- 既有 `tests/integration/orthanc-demo.test.ts` 更新：預設 C-STORE 改為預期被拒且 instance 計數不變；需要上傳的 C-FIND／C-GET／DICOMweb 案例改由認證 REST `/instances` 上傳 fixture（即治理外測試資料）；成功 C-STORE 移到獨立 opt-in 測試檔與明確指令（見 Decision 6），並在 Stage 2、Stage 6 與 CI／文件清單中實際執行，不能只存在檔案而沒有執行路徑。
- 既有 `backend/tests/test_orthanc_demo.py` 更新靜態 compose 斷言為 store false，新增 seed、reset、audit 與 generator 測試；`backend/tests/test_acceptance_p1.py` 的既有靜態斷言不應被破壞，若需要只更新與 C-STORE 新政策衝突的斷言。
- `verify.sh` 的 3／5／53、Study／Series／Instance UID 與路徑檢查由 manifest／Baseline Contract 推導，不另寫一組可能漂移的硬編碼清單。

### 11. App 維持既有 PACS Client，只做手動驗收

- 不修改 PACS Client 架構、不做 Docker lifecycle；沿用 `PacsAside` 的本機 Orthanc 引導與 `openLocalOrthancForm()`（不預填密碼）、`PacsProfileStore` 加密保存與共用 DICOM Viewer。
- 操作者在 App 手動建立 DICOMweb profile（`http://127.0.0.1:8042/dicom-web/`、Basic、`orthanc`、密碼由 `.env` 讀取後自行輸入）及 DIMSE profile（`127.0.0.1:4242`、Called AE `MIA_DEMO`）；查詢 `ANONYMOUS` 應見 3 個 Study，展開 Series／Instance 並開啟 Viewer。此為人工驗收與腳本輸出資訊即可完成，若發現誤導文案才做最小文字修正，不新增 UI 功能。
- **離線情境**：停止 Orthanc 後在 App 按「測試連線」應在合理時間內顯示明確的連線錯誤，不得崩潰、懸置或洩漏秘密；重新啟動後可恢復。現有 `src/main/pacs/http.ts` 已將 `ECONNREFUSED` 映射為「無法連線至伺服器（連線被拒絕）」、`src/main/pacs/dimse.ts` 映射為 `CONNECTION_REFUSED`／「無法連線至 PACS …（連線被拒絕）」，`src/renderer/src/store/pacs-store.ts` 會把退化狀態與訊息顯示於 UI；本 change 先以實測確認文案清楚，僅在確有誤導或不清楚時做最小文案修正並重跑既有 renderer 測試。

### 12. 誠實對外描述治理邊界

- 文件與腳本輸出固定區分：
  - **流程治理**：`import_orthanc.py`／Governance 在匯入前執行 gate、approval、Privacy Inspection、lockfile checksum 重驗；`fail` 與未審查 `manual_review` 被阻擋。
  - **網路控制**：loopback bind、Basic Auth、STOW-RS 關閉、DIMSE C-STORE 預設關閉、獨立 demo volumes。
- 主動揭露已知限制：持有 Orthanc 密碼者仍可直接呼叫 HTTP `/instances` 寫入；治理不是網路層強制；Privacy Inspection 通過不等於去識別化保證。此限制留待 Phase 2 再評估 proxy／分權。

## Implementation Notes

### Orthanc 26.12.0 實測（任務 4.4）

- 預設 `ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "false"` 且未設定可寫入 modality 時，`tests/integration/orthanc-demo.test.ts` 實測：MIA-SCU 與 `MIA_DEMO` 的 DIMSE association 可被接受，但送出 C-STORE-RQ 後 Orthanc 立即回傳 A-ABORT（Service user，reason Not specified）並關閉連線，Instance 計數不變。測試 helper `sendCStore` 因而新增 `abort` 事件處理以立即回報拒絕，不等待 timeout。
- 同一預設設定下，C-ECHO、C-FIND、C-GET 與 DICOMweb（QIDO/WADO）皆成功；C-GET 由 Orthanc 發起的 outbound C-STORE 子作業正常抵達本機暫時 SCP，完成 1 筆、失敗 0 筆。
- 疊加 `docker-compose.demo-cstore.yml` 的獨立 opt-in stack 後，C-STORE 成功（status Success），REST `/studies` 與 `/instances` 均可查到新增 Instance；此 opt-in 測試以獨立 project／volume 與 `npm run test:integration:cstore` 執行，不影響預設 `mia-demo` stack。
- 預設 `npm test` 不載入 opt-in override；`tests/integration/orthanc-demo-cstore.test.ts` 由 `MIA_TEST_ORTHANC_CSTORE=1` 明確 gate，`scripts/demo/*.sh` 亦不得引用 `docker-compose.demo-cstore.yml`。
- 實機驗證（MBP，固定 `mia-demo`）：`scripts/demo/reset.sh --yes` 保留 audit、其他資料集與 `.env`；`up.sh` 重新 materialize 並匯入 53 筆，`seed.sh` 第二次回報 0 imported／53 skipped；`verify.sh` 通過；manual-review demo 與假 PHI 拒絕展示不改正式資料。另以獨立 `--user-data-dir` 的 headless Electron App 操作 PACS UI（DICOMweb／DIMSE 設定檔、查詢 `ANONYMOUS`、展開 Series／Instance、開啟 64×64 Viewer、`stop.sh` 後測試連線顯示明確錯誤、`up.sh` 後恢復成功），未出現密碼外洩或 renderer 錯誤。
- Orthanc 26.12.0 的 QIDO-RS `/studies` 預設不包含 `StudyDescription (00081030)`，需請求 `includefield=00081030`；`verify_demo.py` 已帶入並核對，App 既有 PACS client 未變更，Study 清單仍可用 StudyDate／modality 與展開後的 SeriesDescription 區分，擷取後中繼資料可見完整 StudyDescription。

## Risks / Trade-offs

- **Orthanc 關閉 `DicomAlwaysAllowStore` 後 C-GET 或 DICOMweb 行為與假設不同** → 以 acceptance 實測 C-ECHO／C-FIND／C-GET／QIDO／WADO；若 C-GET 受影響，保留查詢功能並回報取捨，不先假設或靜默放寬 C-STORE。
- **未授權 C-STORE 的拒絕型態未知**（association reject vs 非成功 store status） → 測試接受任一「被拒絕且不新增 Instance」的可觀察結果，實作 acceptance 時記錄實際型態，不把猜測寫死為唯一協定碼。
- **Orthanc 重複 SOP UID 與 `/instances/{id}/file` 回傳內容可能與假設有差異** → seed 先以 SOP UID 查重並比對下載 SHA-256；acceptance 實測相同／不同內容與重跑，若檔案被標準化則調整比對方式並記錄，不默默覆蓋。
- **53 筆預載 privacy review 使 approval 檔案較大且人工維護成本增加** → 以確定性排序產生一次並 commit，golden 測試鎖定每筆 hash；不在 runtime 產生或改寫 approval。
- **Manual review 展示若誤操作正式 workspace 會改寫 approval** → 展示腳本強制使用暫存目錄、trap cleanup，測試驗證 tracked approval hash 與 audit 不變。
- **`down -v` 會連帶清除 demo backend volume** → 選擇只針對 `mia-demo` 的 Orthanc volume，保留其他 project volume 與宿主 audit。
- **HTTP `/instances` 仍可被持有密碼者寫入** → 文件明示限制，Phase 1 以 loopback、強隨機密碼、禁用 STOW／DIMSE store 與治理流程降低風險，不在宣傳上誇大。
- **T0 影像 pattern 過於簡單可能不符合 Viewer 期待** → generator 使用標準 Part-10 DICOM、標準 SOP Class 與 fixed WindowCenter／WindowWidth，並以 pydicom 與現有 App 擷取驗收；若 Viewer 解析有問題再調整固定 pixel/tag 參數並更新 manifest／approval。
- **基準數字在多處重複造成漂移** → 以 Baseline Contract 與 manifest 作為唯一來源，generator／測試共用定義，verify 與 seed 從 manifest 推導並交叉檢查。
- **`.env` 遺失但 Orthanc volume 仍在** → `up.sh` 偵測既有 volume 即中止並給出還原 `.env` 或 reset 的明確指示，不自動產生可能不一致的新憑證或刪除 volume。
- **Reset 在錯誤的 `MIA_DATA_ROOT` 或非互動環境誤刪** → 先列出完整目標、要求確認或 `--yes`、驗證路徑安全範圍，並以 stub docker／temp root 測試未確認與錯路徑皆不刪除。
- **Opt-in C-STORE 測試變成無人執行的死測試** → 獨立測試檔搭配明確環境門檻、npm script／文件指令，列入 Stage 2／Stage 6 驗收與 CI 說明。

## Migration Plan

1. 完成本 proposal／design／specs／tasks 的人工審核後，才進入實作。
2. 依賴順序與**強制分段關卡**如下；每段完成先跑該段測試、記錄結果並人工檢視 diff，通過後才進入下一段，不得一次修改所有項目後才測試：
   - **Stage 1（任務 1–3）**：唯讀盤點 → generator 與 golden 測試（先凍結 bytes）→ 固定 manifest／approval／license snapshot → manual review 隔離與假 PHI 測試；執行 governance／generator pytest 後人工檢視 diff。
   - **Stage 2（任務 4）**：compose C-STORE 預設關閉、opt-in override 與整合測試更新；執行 compose config 靜態測試、預設與 opt-in Orthanc integration（Orthanc 26.12.0 實測校準）後人工檢視 diff。
   - **Stage 3（任務 5）**：import audit、seed helper、`up/seed/stop/reset/verify` 腳本與文件；執行 pytest 腳本／seed／reset 測試與 MBP smoke 後人工檢視 diff。
   - **Stage 4（任務 6）**：MBP 全流程、App 線上／離線與 Viewer 驗收、全套回歸；`7.1 [使用者驗收]` 僅由使用者人工審閱後勾選，AI 不得代勾。
3. 不遷移既有資料集或 approval；`t0-synthetic-demo` 與 `add-dataset-governance-safe-demo` 保持不變。
4. 回滾：停止並移除 `mia-demo` project 的 demo 資源，還原 `docker-compose.demo.yml`、移除新增腳本與 `t0-pacs-demo` metadata；host audit 保留，其他 dataset runtime 不受影響。

## Open Questions

（無需再討論的架構問題；Orthanc 26.12.0 的重複 SOP 與 C-STORE 關閉協定回應列為 acceptance 實測項目，只影響測試斷言細節，不改變上述設計。）
