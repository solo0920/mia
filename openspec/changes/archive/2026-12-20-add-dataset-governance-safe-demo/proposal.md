# Proposal

## Why

MIA 需要以小型、合法、可重現的公開醫療資料建立安全 Demo，但目前後端只有無狀態的 `/api/v1/eeg/analyze` 上傳分析與 `updates` 靜態檔服務，沒有資料集 manifest、授權閘門、checksum 驗證、下載紀錄或資料隔離機制。若直接下載公開 DICOM／EEG 資料，容易發生授權誤用、原始資料誤入 Git／Docker image、未核准資料送往遠端 GPU 或把公開 demo PACS 當成正式環境等問題。

本 change 只建立 Dataset Governance 的 OpenSpec 規格與設計，不修改現有核心程式、不下載任何真實醫療資料、不訓練模型。

## What Changes

- 定義精簡的 Dataset Manifest（資料集事實：來源、DOI、版本、license、授權快照、逐檔／逐 series license、檔案清單、source hash）與獨立 Approval 記錄（MIA 審批：`approved_for`、`manifest_sha256`、`license_snapshot_sha256`、`reviewed_at`、`review_note`）。
- 定義 License Gate 單一實作（Python `backend/governance`）與 action：`download`、`training`、`demo`、`redistribution`、`remote_transfer`；預設拒絕，並交叉驗證 license 事實、approval、義務與 manifest/approval hash。
- 定義具體 `license_id` 規則表推導 obligations（attribution、share_alike、non_commercial、no_redistribution 等），不以通用 `share_alike` 狀態取代 license id。
- 定義 `source_sha256`（來源提供時）與 `actual_sha256`（本機下載後計算）分離、下載後 quarantine／atomic move、使用前重驗 checksum（降低 TOCTOU）。
- 定義 append-only JSONL audit log 與 runtime lockfile；MVP 不引入 SQLite registry。
- 定義 DICOM Privacy Inspection 的能力邊界與 `pass`／`manual_review`／`fail` 結果；OCR 未執行一律 `manual_review` 並被 gate 阻擋；明示通過指定自動檢查不等於去識別化保證。
- 定義 Remote Transfer（x570）為獨立資料出口，預設所有資料拒絕，只有明確核准且符合 license／DUA／目的地／暫存清理／日誌規範才可傳送。
- 定義資料分級 T0–T3、資料目錄隔離、`.gitignore`／`.dockerignore`、本機 Orthanc 127.0.0.1＋認證設定與自動化匿名拒絕測試。
- 定義 T0 合成資料垂直切片（manifest → gate → 產生 → quarantine → checksum → 正式目錄 → 訓練入口讀取）作為第一個實作 Change 的驗收核心。

## Capabilities

### New Capabilities

- `dataset-governance`: Dataset Manifest／Approval 分離、License 規則與 obligations、後端共用 License Gate、checksum 與溯源、資料隔離與下載管理、audit log、DICOM Privacy Inspection 邊界、Remote Transfer 閘門、T0 離線測試與資料分級。

### Modified Capabilities

（無）

## Impact

- 本 change 僅新增 OpenSpec 文件；實作階段才會影響 `backend/governance/`、`backend/server/`、`backend/Dockerfile`、`docker-compose.demo.yml`、`scripts/datasets/`、`.gitignore`、`.dockerignore`、MIA IPC／preload 與後續 UI；不下載或提交任何真實醫療資料。
- 後續實作會新增列出、下載、檢視與歸檔 OpenSpec 變更的 MIA 功能，以及 OpenSpec review workspace。
- 不在本 change 範圍：TUH、MIMIC-CXR、SEED、ABCD、UK Biobank 等需審核／DUA 資料、生成式模型、VAE／MAE、即時 EEG 或重寫前端技術棧。
