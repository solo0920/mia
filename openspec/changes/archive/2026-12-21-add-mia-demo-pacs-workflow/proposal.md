# Proposal

## Why

MIA 已有本機 Orthanc Demo compose、Dataset Governance、DICOM Privacy Inspection、`import_orthanc.py` 與 App 的 PACS Client，但目前 T0 合成 DICOM 使用會被 privacy 規則判定為 `fail` 的病人識別標籤、DIMSE C-STORE 預設開放，且沒有可重現的 seed／verify／reset 流程。這使得 Phase 1 Demo 無法穩定展示「治理閘門與隱私審查 → Orthanc 匯入 → PACS 查詢 → App 檢視」的完整流程，也無法清楚區分流程治理與網路控制。

本 change 只建立 Phase 1 的 OpenSpec 規格與設計，不修改既有程式碼、設定、資料集或測試。

## What Changes

- 新增 `t0-pacs-demo` T0 合成資料集：固定 UID、固定內容與固定排序的 manifest／approval／license snapshot，包含同一 `ANONYMOUS` PatientID 病人的多個 Study（CT 40 張、MR 3 個 Series 共 12 張、CR 1 張），並預載全部檔案的 `privacy_reviews` 作為可重現 baseline。
- 保留既有 `t0-synthetic-demo` 與 `backend/governance/privacy.py` 規則不變；新資料使用 `PatientID=ANONYMOUS`、`PatientName` 空值（不填識別值）、`PatientSex=O`，不加入其他 identifying tags。
- 新增隔離的 manual review 展示流程：在暫存 workspace／data root 示範 `PRIVACY_MANUAL_REVIEW_REQUIRED` → `record-privacy-review` → 匯入前檢核通過，不污染版本控管的 approval、正式 raw／lockfile／audit 或 Orthanc。
- 假 PHI 拒絕案例沿用既有 `tests/fixtures/dicom-privacy/privacy_patient_tags.dcm`，以 `privacy-check` 與暫存 workspace 展示 `fail` 與匯入前阻擋，不將 fixture 放入 approved dataset、`datasets/` 或正式 raw。
- 將本機 Demo Orthanc 的 DIMSE C-STORE 預設關閉，保留 C-ECHO／C-FIND／C-GET 與 DICOMweb；另提供明確的 opt-in compose 設定保留成功 C-STORE 的協定展示。
- 新增 `scripts/demo/` 的 `up`、`seed`、`verify`、`stop`、`reset` 腳本：固定 compose project `mia-demo`、自動產生權限 0600 的本機密碼、冪等 seed、精準 reset（保留 audit 與其他資料集）以及可重現驗證。
- 在上傳完成的 audit 事件補上 `sop_instance_uid`，沿用既有 snake_case 事件名稱，維持 privacy／governance 結果與 `orthanc_import_completed` 分開記錄。
- 文件明確區分「流程治理」（匯入工具先經閘門與隱私檢查）與「網路控制」（loopback、Basic Auth、STOW 關閉、DIMSE store 關閉），並如實揭露持有 Orthanc 密碼者仍可呼叫 HTTP `/instances` 的限制。

不在本 change 範圍：

- 修改既有 `privacy.py` 規則或 `t0-synthetic-demo` 資料集。
- 新增 Electron Docker lifecycle 控制、PACS Client 重寫或自動背景輪詢。
- 新增 Backend DICOM import API；治理操作仍由 MIA Governance Python 模組／CLI 執行。
- 使用真實病患資料、安裝 Tesseract、部署至 x570 或建立 production PACS。

## Capabilities

### New Capabilities

- `demo-pacs-dataset`: 定義可重現的 T0 PACS Demo 合成 DICOM 資料集、固定 manifest／approval／privacy review 中繼資料，以及 manual review 與假 PHI 拒絕案例的隔離展示邊界。
- `demo-pacs-automation`: 定義本機 Orthanc Demo 的寫入政策、opt-in C-STORE 展示、冪等 seed、生命週期腳本、reset 範圍、audit 可追溯性與驗證要求。

### Modified Capabilities

（無；既有 `pacs-connectivity`、`dicom-viewer` 與 dataset governance 的行為要求不變。）

## Impact

- 新增 OpenSpec artifacts：`openspec/changes/add-mia-demo-pacs-workflow/{proposal.md,design.md,tasks.md,specs/}`。
- 實作階段預計新增／修改：
  - `backend/governance/t0.py`（擴充 deterministic T0 generator，保留既有輸出）。
  - `datasets/{manifests,approvals,license-snapshots}/t0-pacs-demo/1.0.0*`（固定 metadata）。
  - `scripts/datasets/import_orthanc.py`、新增 seed 輔助程式、`scripts/demo/{up,seed,verify,stop,reset}.sh`。
  - `docker-compose.demo.yml`、新增 opt-in C-STORE override。
  - `backend/tests/test_orthanc_demo.py`、新增 generator／seed／reset 測試、`tests/integration/orthanc-demo.test.ts` 及 opt-in C-STORE 測試。
  - `README.md`（Demo 操作與治理邊界說明）。
- 明確不修改：`backend/governance/privacy.py`、`t0-synthetic-demo`、舊 change `add-dataset-governance-safe-demo`、Backend DICOM API、Electron Docker 控制與 PACS Client 核心。
- App 端僅進行既有手動 PACS 設定檔連線、查詢與 Viewer 的端到端驗收；不預填密碼、不新增 UI 管理功能。
