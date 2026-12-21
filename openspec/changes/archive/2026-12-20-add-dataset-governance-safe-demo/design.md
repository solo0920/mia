# Design

## 1. Architecture Audit（唯讀盤點）

- **Electron 主程序**：已有 `src/main/dicom/`、`src/main/pacs/`（DICOMweb／DIMSE）、`src/main/eeg/`、`src/main/backend/`、`src/main/store/settings-store.ts`、`src/main/ipc-handlers.ts`、`src/preload/bridge.ts` 與 `src/shared/channels.ts` allowlist；沿用，不重寫技術棧。
- **FastAPI 後端**：`backend/server/app.py` 目前提供 `/health`、`/api/v1/eeg/analyze`（multipart 上傳至暫存目錄後分析）與 `/updates/{filename}`；`analysis.py` 使用 MNE＋PyTorch Welch PSD／頻帶功率，沒有資料集持久化、manifest、registry、audit 或下載管理。
- **EEG sidecar**：`backend/eeg_service.py` 為 stdio JSON Lines 本機子程序，維持不變。
- **Docker**：`docker-compose.yml` 目前只有 `backend`（預設 `0.0.0.0:8787`、volume `mia-data:/data`、`updates` ro mount）；`backend/Dockerfile` 只複製 `backend/server`；`.dockerignore` 尚未排除新的資料目錄；本機 Orthanc 尚未建立。
- **OpenSpec workspace**：`openspec/specs/` 已有多個主規格，`openspec/changes/` 目前無 active change；MIA 已新增 OpenSpec review 模組（平台內建）供人工審視 change 文件、勾選 tasks、一鍵歸檔。
- **測試**：Vitest（unit／integration／renderer／e2e）與 `backend/tests/test_server.py`；新治理測試以 T0 合成資料為主，不依賴網路。

### 需注意的架構衝突

1. 現有分析 API 為無狀態上傳，不能作為 T1/T2/T3 資料的治理入口；未來分析前必須以 `dataset_id/version` 經 gate 並記錄 lineage。
2. 現有 compose 預設綁 `0.0.0.0`；Demo 需獨立 `docker-compose.demo.yml` 綁 `127.0.0.1`、加認證，不改動既有 x570 遠端部署行為，除非另案評估。
3. 新增 `backend/governance` 後，後續 Dockerfile 需同步複製；治理資料根目錄不得進入 Git 或 Docker build context。

## 2. Gate 單一實作位置（Decision）

- 唯一實作：Python 套件 `backend/governance/`，核心 `verify_and_gate(dataset_id, version, action, context)`。
- 呼叫端：
  - 下載腳本、Orthanc 匯入腳本、訓練入口：直接 `import backend.governance`。
  - FastAPI：同套套件提供 `/api/v1/datasets/*` endpoints（後續實作）。
  - Electron 主程序：透過既有主程序 HTTP 模式呼叫本機 FastAPI endpoints；Renderer 僅透過 preload allowlist 呼叫主程序。
- 不在 TypeScript 重複實作 gate；UI 隱藏按鈕不是安全邊界。若本機 FastAPI 未啟動，資料治理操作不可用，不得 fallback 到前端授權判斷。
- CLI：`python -m backend.governance verify ...` 供離線腳本與測試使用，與 FastAPI 共用同一函式。

## 3. Manifest 與 Approval 分離

### Manifest（資料集事實）

路徑：`datasets/manifests/<dataset_id>/<version>.json`

- `schema_version`、`dataset_id`、`version`、`title`、`modality`（`dicom|eeg|synthetic|mixed`）、`tier`（僅保留一個 T0–T3 欄位，移除重複的 `data_classification`）。
- `source`: `name`、`url`、`doi`（可 null）。
- `license`: `id`（具體 license id，例如 `CC-BY-4.0`、`CC0-1.0`、`ODC-By-1.0`）、`url`、`snapshot_path`、`snapshot_sha256`、`captured_at`；另以 `license_verified`（預設 false）記錄人工是否完成該授權事實查核。
- `entries`: 逐檔／逐 series 清單：
  - 一般檔案：`path`、`size_bytes`、`source_sha256`（nullable，只能來自來源官方 metadata）、`license_id`。
  - IDC 類 series：`series_instance_uid`、`instance_count`、`size_bytes`、`license_id`、`idc_index_version`；避免在 manifest 逐 instance 展開數千筆。
- `files_count` 不得為空；未列於 manifest 的檔案不得下載或匯入。

### Approval（MIA 專案審批）

路徑：`datasets/approvals/<dataset_id>/<version>.json`

- `manifest_sha256`、`license_snapshot_sha256`。
- `approved_for`: `download`、`training`、`demo`、`redistribution`、`remote_transfer`（預設全 false）。
- `reviewed_at`、`review_note`（單人專案不強制 `reviewed_by`）。
- Gate 必須重新計算 manifest 與 snapshot sha256；核准後 manifest 被修改即失效並寫入 audit。
- 明確聲明：單人專案的 approval 是自我簽核，只能防止「忘記」，不是法律合規保證。

### License 事實與 Approval 分離

- Manifest 保存具體 `license_id`；`backend/governance/licenses.py` 規則表推導 `commercial_use`、`redistribution`、`attribution`、`share_alike`、`non_commercial` 等義務。
- 不允許用通用 `share_alike` 取代 license id；CC BY-SA、GPL 等各自規則不同。
- `approved_for.X=true` 只有在 license facts 允許且無衝突時才有效；`prohibited` 與 approval true 交叉驗證一律拒絕。

## 4. Gate 行為與 TOCTOU 防護

Action：`download | training | demo | redistribution | remote_transfer`。

預設拒絕（fail closed）：

- `license_verified` 未完成、未知 license、snapshot 缺失或 hash 不符、approval 缺失、manifest 與 approval hash 不符、entry 缺 license_id、`approved_for[action] != true`、license 與 approval 衝突。
- 商業展示 context（`commercial: true`）要求 license 允許商業使用並回傳 attribution 等義務。
- `redistribution` 檢查 `redistribution` 規則與批准；CC BY-SA 回傳 share-alike 義務。
- 每次 decision 寫入 audit（時間、action、dataset/version、manifest_sha256、approval_sha256、決定、理由、obligations）。
- 使用前重驗（降低 TOCTOU）：訓練入口、Orthanc 匯入與遠端傳輸前重新計算 manifest/approval hash 與檔案 actual hash，對應實際讀取的版本；audit 記錄「當時決定」所對應的檔案版本。

## 5. SHA-256 與下載流程

- `source_sha256`：來源提供的官方 checksum，沒有就 null，不得自稱來源完整性證明。
- `actual_sha256`：下載後本機計算，寫入 runtime `lockfile.json` 與 audit；之後檔案被換掉可由 local hash 發現。
- 流程：gate(download) → 下載至 `<MIA_DATA_ROOT>/quarantine/<dataset>/<version>/` → 計算 actual hash → 若 source hash 存在則比對，不符拒絕並清除；亦核對 size（若來源提供）→ 通過後 atomic rename 到 `raw/<dataset>/<version>/`；失敗不留下正式目錄檔案。
- 下載器顯示估算大小、來源、授權與義務，使用者確認後才下載；支援中斷續傳（來源支援時）。
- `expected` 與 `actual` 分開記錄，報告與 UI 不得混用。

## 6. 儲存、分級與 Audit

```text
datasets/                         # tracked metadata only
  manifests/<dataset>/<version>.json
  approvals/<dataset>/<version>.json
  license-snapshots/<dataset>/<version>.txt
scripts/datasets/                 # download / verify / import scripts
<MIA_DATA_ROOT>/                  # gitignored，不進 Docker image
  quarantine/
  raw/<dataset>/<version>/
  derived/<dataset>/<version>/
  downloads/
  lockfiles/<dataset>/<version>.json
  audit/audit-YYYY-MM.jsonl
```

- Tier：T0 程式生成合成資料（可進 CI、Demo）；T1 明確允許使用及散布的小樣本（可進 CI 小樣本、Demo）；T2 允許使用但禁止再散布（不進一般 CI，受控環境）；T3 需 DUA／人工審核（不可進 CI，審核後才可用）。
- MVP 不引入 SQLite registry；使用 manifest + approval + append-only JSONL audit + runtime lockfile。待有查詢需求再評估 DB。
- `.gitignore`／`.dockerignore` 必須排除所有 runtime 資料根目錄；CI 檢查不允許原始醫療資料進入 repo／image。
- 一鍵重建：刪除 `<MIA_DATA_ROOT>` 後重跑下載／合成與匯入腳本；T0 可位元級一致；T1 驗收為 checksum 與 manifest 一致（不承諾 GPU 非確定性分析結果完全相同）。

## 7. DICOM Privacy Inspection 能力邊界

- 目的：輔助過濾異常，不是去識別化證明；T1 公開資料（IDC／PhysioNet 已由來源去識別化）重點是檢測異常，不是重新做去識別化。
- 結果：`pass`（通過指定自動檢查）、`manual_review`（有項目無法自動判定）、`fail`（發現識別資訊或違規）。
- 檢查範圍：patient identifying tags、private tags、Structured Report／附加物件、burned-in text；OCR 未安裝或無法執行一律 `manual_review`，不得視為 pass。
- Gate 對 `manual_review` 亦阻擋匯入／Demo／訓練，直到人工審查紀錄（時間、備註）寫入 approval/audit；`fail` 一律拒絕。
- 文件與 UI 不得寫成「保證匿名化」或「已去識別化」。

## 8. Remote Transfer（x570 為獨立資料出口）

- `remote_transfer` 預設所有資料 false；與 `demo`／`training` 分開審批。
- 檢查：license 是否允許遠端處理／網路傳輸；DUA 是否限制儲存位置；approval 是否明確允許；目的地 allowlist（例如 x570）；T2/T3 或 DUA 資料一律拒絕；T1 也要明確 checklist。
- x570 端：暫存目錄分析後立即刪除、不記錄病患識別資訊、記錄 dataset/version/request id 與 destination audit。現有 `/api/v1/eeg/analyze` 後續需能關聯 dataset metadata／transfer gate，不能只靠 UI 不按按鈕。
- 未來 Electron 或本機 FastAPI 發起遠端分析前，必須先通過 gate 並寫入 audit，才可上傳檔案。

## 9. Orthanc 與本地 Demo 隔離

- 新增 `docker-compose.demo.yml`（後續實作）：`backend` 與 `orthanc` 都只綁 `127.0.0.1`，設定 API token 與 Orthanc Basic Auth，使用獨立 volumes。
- Orthanc 停用對外 STOW；匯入僅透過本機腳本（先經 gate 與 Privacy Inspection）。
- 公開 Orthanc demo 僅可唯讀連線測試，禁止上傳任何資料。
- 自動化測試：啟動後匿名 HTTP 請求必須被拒（401）；驗證 compose 綁定位址不是 `0.0.0.0`。
- 既有 `docker-compose.yml` 的 `0.0.0.0` 預設是否修正列為另案評估，避免破壞 x570 遠端部署。

## 10. T0 垂直切片與後續變更切分

第一個實作 Change 僅走通 T0 合成資料完整垂直切片：

```text
manifest → approval → gate(download) → 產生至 quarantine → checksum/atomic move
  → 正式 raw 目錄 → gate(training) + 讀檔 hash 驗證 → audit 完整紀錄
```

後續依序：

1. Governance foundation + T0 vertical slice＋`.gitignore`／`.dockerignore`
2. DICOM Privacy Inspection＋T0 synthetic DICOM＋本機 Orthanc demo
3. EEGMMIDB T1 下載與 EEG baseline（MNE、EEGNet、subject-wise evaluation、lineage）
4. IDC 小型 CC BY collection（series 級 manifest、idc_index 版本、逐 series license 過濾）與 OpenNeuro CC0 小型 BIDS
5. 後續才考慮 VAE／MAE／異常偵測／即時模擬（不列入 MVP）

## 11. Design Decisions 待人工審核重點

- Gate 單一實作在 Python backend/governance；Electron 只透過本機 FastAPI 呼叫，不在 TypeScript 重複授權邏輯。
- Manifest 與 Approval 分離；approval 記錄 manifest hash，核准後修改會失效。
- 隱私檢查能力邊界明確：OCR 缺失為 manual_review 且阻塞；不得宣稱匿名化保證。
- MVP 不引入 SQLite；先 manifest + approval + JSONL audit + lockfile。
- 既有 `docker-compose.yml` 不改預設 bind；Demo 用安全 override；另案評估 production 預設值。
