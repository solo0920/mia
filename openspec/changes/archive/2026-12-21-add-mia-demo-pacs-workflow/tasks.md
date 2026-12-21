# Tasks

> 以下 25 項實作任務已完成，僅剩 `7.1 [使用者驗收]` 尚未勾選。`7.1 [使用者驗收]` 只能由使用者人工審閱後自行勾選，AI 不得代勾；請勿在未經人工審核前勾選該項。

## Execution Batches

> Apply MUST 依下列批次分段執行；每批完成先執行該批測試並記錄結果，經人工檢視 diff 後才進入下一批，不得一次修改全部項目後才測試。

- **Batch 1（任務 1–3）**：Generator、Manifest、Approval、Privacy Review；執行 governance／generator golden、manifest／approval／review 與隔離展示 pytest，人工檢視 diff 後再繼續。
- **Batch 2（任務 4）**：Orthanc C-STORE Policy 與測試；執行 compose 靜態測試、預設拒絕與 opt-in C-STORE 整合測試（含 Orthanc 26.12.0 實測校準），人工檢視 diff 後再繼續。
- **Batch 3（任務 5）**：Import audit、Seed、Demo Scripts、Reset；執行 seed／reset／env／import pytest、腳本測試與 MBP smoke，人工檢視 diff 後再繼續。
- **Batch 4（任務 6）**：MBP 實機整合與 App 線上／離線驗證、全套回歸；完成後僅回報結果，`7.1` 留待使用者勾選。

## 1. Repository Audit

- [x] 1.1 核對 `backend/governance/t0.py`、`manifest.py`、`service.py`、`cli.py` 與 `privacy.py` 的實際介面（generator dispatch、materialize、lockfile、manual review、privacy placeholder 與事件名稱），將任何與 `design.md` 不符的落差記錄回 design；驗證：以檔案行號與函式簽名逐項對照，且未修改任何既有程式碼。
- [x] 1.2 核對 `docker-compose.demo.yml`、`backend/tests/test_orthanc_demo.py`、`backend/tests/test_acceptance_p1.py`、`tests/integration/orthanc-demo.test.ts` 與 App PACS 流程的影響範圍；驗證：確認 `privacy.py`、`t0-synthetic-demo`、舊 change `add-dataset-governance-safe-demo` 與 Backend DICOM API 均不在修改清單。

## 2. Synthetic Dataset Generator

- [x] 2.1 擴充 `backend/governance/t0.py` 的 generator dispatch，支援固定 `t0-pacs-demo` 版本與 seed 的路徑 pattern，保留既有 `t0-synthetic-demo` 輸出完全不變，並拒絕未知 version／seed／path；驗證：既有 T0 測試仍通過，新增不支援組合的錯誤測試通過。
- [x] 2.2 實作 `t0-pacs-demo@1.0.0` 的 deterministic DICOM bytes：3 個 Study、5 個 Series、53 個 Instance（CT 40、MR 3×4、CR 1）、固定 UID 區段 `.700`、固定 StudyDate／Description／SeriesDescription、64×64 16-bit MONOCHROME2 像素 pattern、`PatientID=ANONYMOUS`、`PatientName` 空值（Type 2，不留識別值）、`PatientSex=O`，且無 identifying tags／private tags／SR／BurnedInAnnotation；數量、UID 與路徑由 `design.md` Baseline Contract 的單一常數集合推導；驗證：pydicom 解析與標籤測試、每個檔案 `privacy-check` 為 `manual_review` 且含 `OCR_UNAVAILABLE`、不含 `fail`/`pass`，且 audit／approval 語義不把 OCR unavailable 當成 `privacy_inspection_passed`。
- [x] 2.3 新增 generator golden 測試：以暫存 manifest 在兩個獨立 temp dir 呼叫 `generate_t0_dataset`，逐檔位元組與 SHA-256 相同、manifest 排序固定、不依賴系統時間或網路；驗證：指定 pytest 測試通過且重複執行結果穩定，且 golden bytes／SHA-256 在進入任務 3.1 前已凍結（完成 3.1 後再由 3.2 驗證正式 materialize 與 lockfile）。

## 3. Dataset Manifest / Approval / Privacy Review

- [x] 3.1 **前置條件：2.2 與 2.3 已通過且 bytes／SHA-256 已凍結。** 建立固定 `datasets/license-snapshots/t0-pacs-demo/1.0.0.txt`、排序固定的 `datasets/manifests/t0-pacs-demo/1.0.0.json`（entries 數由 Baseline Contract 推導為 53 筆、固定 size_bytes）與 `datasets/approvals/t0-pacs-demo/1.0.0.json`（固定 reviewed_at／review_note、預載對應的 53 筆 privacy_reviews）；驗證：`verify --action demo` 允許、materialize 後 lockfile 與 manifest／approval／逐檔 SHA-256 一致，且 review 筆數與 manifest entry／generator 檔案數相同。
- [x] 3.2 新增 metadata golden 測試，鎖定 manifest SHA-256、approval SHA-256、license snapshot SHA-256、逐檔 actual SHA-256 與每筆 review 對應，並交叉檢查 generator 輸出、manifest entries、approval reviews、seed 預期與 verify 清單皆源自同一 baseline 定義；另行驗證檔案被替換時 gate／checksum／review 會失敗，且正常 materialize／seed 不重寫 tracked approval；驗證：pytest 測試通過，且刻意 baseline 更新程序需同步更新所有 artifact 並在 diff 中可見。
- [x] 3.3 新增隔離的 manual review 展示腳本（`scripts/demo/manual-review-demo.sh` 或等價 helper）：在暫存 workspace／data root 移除單一 review，展示 `PRIVACY_MANUAL_REVIEW_REQUIRED` → `record-privacy-review` → 匯入前檢核與隔離匯入呼叫成功；驗證：腳本輸出兩種結果，且測試確認 tracked approval、正式 raw／lockfile／audit 與正式 Orthanc 完全不變。
- [x] 3.4 新增假 PHI 拒絕展示／測試：以既有 `tests/fixtures/dicom-privacy/privacy_patient_tags.dcm` 驗證 `privacy-check` 回 `fail` 與 `PATIENT_IDENTIFYING_TAGS`、暫存 workspace 匯入在 HTTP 前回 `PRIVACY_INSPECTION_FAILED`、`record-privacy-review` 無法放行；驗證：pytest 與腳本通過，且掃描確認 fixture 未被複製到 `datasets/` 或正式 raw。

## 4. Orthanc C-STORE Policy

- [x] 4.1 將 `docker-compose.demo.yml` 的預設 `ORTHANC__DICOM_ALWAYS_ALLOW_STORE` 改為 `"false"`，不設定可寫入 modality，保留既有 loopback／Basic Auth／STOW false／healthcheck／volumes；驗證：更新 `backend/tests/test_orthanc_demo.py` 靜態斷言並通過。
- [x] 4.2 新增獨立 opt-in `docker-compose.demo-cstore.yml` override 與清楚警告註解，僅在明確疊加時將 always-allow store 設為 true；驗證：`docker compose -f docker-compose.demo.yml config` 未啟用 store，疊加 override 的 config 才啟用，且有靜態測試防止預設載入。
- [x] 4.3 更新 `tests/integration/orthanc-demo.test.ts` 與相關整合測試：預設 C-STORE 被拒絕且 Instance 數量不變，C-FIND／C-GET／DICOMweb 所需 fixture 改由認證 REST 上傳；成功 C-STORE 移至獨立 opt-in 測試檔（例如 `tests/integration/orthanc-demo-cstore.test.ts`），以明確環境門檻控制並使用獨立暫存 compose project／volumes，新增可執行 npm script 或文件指令（例如 `npm run test:integration:cstore`）並納入 CI／驗收清單；驗證：Docker 可用時實際執行預設與 opt-in 明確指令皆通過，且 opt-in 測試不因預設略過而被誤認為已驗證。
- [x] 4.4 在 Orthanc 26.12.0 實測停用 C-STORE 後的實際拒絕型態與 C-GET 子 C-STORE 行為，將測試斷言校準為實際可觀察結果（仍須確保不新增 Instance），並記錄於實作筆記；驗證：C-ECHO／C-FIND／C-GET／QIDO／WADO 通過且 default C-STORE 被拒。

## 5. Demo Scripts

- [x] 5.1 更新 `scripts/datasets/import_orthanc.py`：解析並記錄 `sop_instance_uid` 到 `orthanc_import_failed`／`orthanc_import_completed` audit 與回傳值，沿用既有事件名稱且失敗不得記錄 completed；驗證：使用 fake `urlopen` 的 pytest 檢查成功與失敗 audit 欄位。
- [x] 5.2 新增 seed helper（`scripts/datasets/seed_orthanc.py` 或等價）並重用 `import_file()`：處理 materialize／`read_for_use`、依 SOP UID 查詢 Orthanc、下載比對 SHA-256、只匯入缺少檔案、相同 UID 不同內容立即失敗、計數與 UID 清單由 manifest／Baseline Contract 推導核對；驗證：以 fake Orthanc 測試首次、部分缺少、重跑步驟、內容衝突與計數不符，並確認重跑回報 0 imported／53 skipped、tracked approval 未變更。
- [x] 5.3 新增 `scripts/demo/{up,seed,stop}.sh`：固定 `-p mia-demo -f docker-compose.demo.yml`，在沒有 `.env` 且沒有既有 `mia-demo` Orthanc volume／container 時產生權限 0600 的隨機 `.env`（禁止 `dev-token`、不覆寫既有 `.env`、缺少必要變數或弱值明確失敗、不輸出秘密）；若 `.env` 缺失但既有 volume／container 存在則明確中止並提示還原 `.env` 或 reset；等待既有 healthcheck、呼叫 seed、stop 保留 volume；驗證：腳本測試涵蓋 `.env` 建立／保留／缺失／缺變數／既有 volume 衝突／弱值與 stdout／log 不洩漏秘密，MBP smoke 通過。
- [x] 5.4 新增 `scripts/demo/reset.sh`：先列出目標容器／volume 與絕對路徑，互動模式要求確認、非互動模式要求 `--yes`，否則非 0 結束且不刪除；驗證並限制 `MIA_DATA_ROOT` 為安全明確路徑；只移除 `mia-demo` project 的容器／網路與 Orthanc PACS volume，只刪除 `t0-pacs-demo@1.0.0` 的 raw／lockfile／quarantine，保留 audit、其他資料集、metadata、`.env` 與 App 設定；禁止 `docker volume prune`；驗證：以 stub docker 與 temp `MIA_DATA_ROOT` 測試其他檔案與 audit 不變、未確認／缺 `--yes`／不安全 root 不刪除、腳本不含 prune。
- [x] 5.5 新增 `scripts/demo/verify.sh` 與 live 驗證 helper（重用既有 PACS／DIMSE client 與 Vitest 測試能力）：檢查 `.env` 權限與變數、匿名 401、認證 `/system`、QIDO 3 Studies／5 Series／53 Instances（由 manifest 推導 UID／計數）、WADO 擷取解析、C-ECHO／C-FIND／C-GET、預設 C-STORE 拒絕、假 PHI `privacy-check` fail、audit 的治理與匯入事件／`sop_instance_uid` 欄位；驗證：任一失敗回傳非 0、成功輸出不含秘密，並在 MBP 上通過。
- [x] 5.6 更新 `README.md` 的 Demo 流程與治理邊界：列出腳本用法（含 `reset.sh --yes` 與 opt-in C-STORE 測試指令）、reset 範圍與確認機制、`.env` 遺失但有既有 volume 的處理、audit 保留、預設 C-STORE 關閉與 opt-in 警告、流程治理與網路控制區分，以及 HTTP `/instances` 仍需密碼的已知限制；驗證：文件指令與實際腳本選項一致，且包含所有限制聲明。

## 6. End-to-End Acceptance

- [x] 6.1 在 MBP 執行 `scripts/demo/reset.sh`（非互動加 `--yes`）後執行 `scripts/demo/up.sh`，確認 materialize 與 seed 產生 3 Studies／5 Series／53 Instances，且檔案 SHA-256 與 committed baseline 一致；驗證：腳本結束碼 0、輸出不洩漏秘密。
- [x] 6.2 再執行一次 `scripts/demo/seed.sh`，確認回報 0 imported／53 skipped、計數不變、tracked approval 位元組未變更、audit 歷史僅追加不重寫；驗證：輸出與 audit／approval hash 檢查通過。
- [x] 6.3 執行 `scripts/demo/verify.sh`、manual review 展示與假 PHI 拒絕展示，確認 PASS／REJECT／MANUAL_REVIEW 結果清楚區分，audit 同時包含治理／隱私事件與 `orthanc_import_completed`；驗證：所有腳本結果符合規格且正式資料未被展示流程修改。
- [x] 6.4 以 MBP App 手動建立 DICOMweb 與 DIMSE 設定檔（密碼自行輸入、不預填），查詢 `ANONYMOUS` 看到 3 個 Study，展開 Series／Instance 並在共用 DICOM Viewer 開啟影像；驗證：App 操作結果與腳本輸出一致，無秘密出現在 log 或畫面。
- [x] 6.5 執行 `scripts/demo/stop.sh` 後在 App 對已設定的 DICOMweb／DIMSE 設定檔按「測試連線」，確認在合理時間內顯示明確的無法連線錯誤且不崩潰或懸置；再執行 `scripts/demo/up.sh` 後測試連線恢復成功；驗證：若既有文案不清楚才做最小修正並重跑相關 renderer 測試，且輸出無秘密。
- [x] 6.6 執行相關後端與前端測試（pytest、Vitest 預設 Orthanc integration、依文件指令實際執行 opt-in C-STORE integration、PACS renderer 測試），確認既有測試未被破壞且 git diff 未修改禁止清單中的檔案；驗證：測試全數通過、opt-in 指令確實執行而非略過，並記錄結果。

## 7. 人工驗收

- [x] 7.1 [使用者驗收] 使用者審閱 proposal、design、spec、各批次實作結果與 MBP 展示（reset→up→verify、第二次 seed 0 imported／53 skipped、manual review／假 PHI 拒絕、App 線上連線、Viewer 與 stop 後離線錯誤提示），確認通過後才核准歸檔此 change。
