# EEG–DICOM 資料治理、隱私與 Orthanc 匯入

本文件記錄 T2 Governance 擴充、衍生 EEG-DICOM 資料集 `eegmmidb-s001r04-dicom@1.0.0`、本機 Orthanc 匯入結果、已知治理邊界與 audit 欄位。

## 衍生 Manifest 與 Provenance

衍生資料集 manifest 除既有欄位外必須包含 `derivation`：

- `source`：`dataset_id`、`version`、`path`、`sha256`、`license_id`。
- `converter`：`name`、`version`、`options`（固定 `resample=false`、`filter=false`、`quantize=false` 等）。
- `uid_derivation`：UUIDv5 `namespace`、派生 `rule`、`source_sha256`、`converter_version`、`inputs`。
- `outputs`：`waveform` / `preview` 兩個角色的 `path`、`sop_class_uid`、`study_instance_uid`、`series_instance_uid`、`sop_instance_uid`。

`validate_manifest()` 會拒絕缺少 `derivation` 的衍生 manifest、来源 hash 與 UID 派生輸入不一致、SOP Class 與角色不符、輸出 UID 關聯不完整或與 entries 不一致的 manifest。既有 `t0-pacs-demo` manifest 未修改。

`GovernanceService.materialize()` 對衍生資料集：

1. 先驗證衍生 manifest／approval／license snapshot 與 `derivation.source` 的來源資料集 gate。
2. 驗證來源 raw 與 lockfile、來源 SHA-256；來源被替換時回報 `PROVENANCE_MISMATCH`。
3. 以固定 converter 版本產生輸出到 quarantine，逐檔比對 manifest 預期大小／SHA-256，並讀取 DICOM 核對 SOP Class／Study／Series／SOP Instance UID。
4. atomic 寫入 `var/mia-data/raw/<dataset>/<version>` 與 lockfile（lockfile 含來源 SHA-256、converter 版本、輸出角色／SHA-256／UID）。
5. 重複 materialize 會重驗既有輸出並回傳 `already_materialized=true`；若檔案被改動則回報 `OUTPUT_HASH_MISMATCH` 且不覆蓋。

## EDF / Waveform 隱私

- 轉換前 EDF header／annotation 檢查：`backend/eeg_dicom/privacy.py`。patient placeholder（`X X X X`、空白、`ANONYMOUS`）與已知乾淨 recording token 通過；非 placeholder 病患欄位、未知 recording 自由文字、annotation 疑似 PHI 樣式阻擋或標記 `manual_review`；錯誤訊息與報告只含 finding code／索引，不回印原始 PHI。
- DICOM Privacy Inspection（`backend/governance/privacy.py`）支援 Routine Scalp EEG Waveform：檢查 identifying tags、private tags 與 `WaveformAnnotationSequence` 文字；簡單事件代碼（如 `T0`／`T1`／`T2`）通過，自由文字要求 `manual_review`，疑似 PHI 為 `fail`；Waveform 無 pixel data 不執行 OCR，不產生 `OCR_NO_PIXEL_DATA`。SC 預覽維持 OCR 與 `BurnedInAnnotation=YES` fail 規則。
- `eegmmidb-s001r04-dicom@1.0.0` approval 記錄 Waveform／SC 兩個輸出檔 SHA-256 的 privacy review；license snapshot 繼承 ODC-By-1.0 並含來源 attribution、citation 與衍生關係，snapshot 被修改時 gate 回報 `LICENSE_SNAPSHOT_MISMATCH`。

## 本機 Orthanc 匯入結果（2026-12-20）

實際命令：

```bash
EXPORTS="$(.venv/bin/python scripts/demo/env_support.py export-shell .env)"
eval "$EXPORTS"
.venv/bin/python scripts/datasets/seed_orthanc.py \
  --dataset-id eegmmidb-s001r04-dicom --version 1.0.0 \
  --orthanc-url http://127.0.0.1:8042 --workspace-root . --data-root var/mia-data
```

結果：

- 治理閘門＋Privacy Inspection 後以認證 REST `POST /instances` 匯入 2 個 instances：
  - `dicom/waveform/eeg_waveform.dcm`：SOP Class `1.2.840.10008.5.1.4.1.1.9.7.1`，SOP Instance UID `2.25.270807054723750627392223497753261994148`
  - `dicom/preview/eeg_preview_sc.dcm`：SOP Class `1.2.840.10008.5.1.4.1.1.7.2`，SOP Instance UID `2.25.290694810173362789639157740566843102512`
- QIDO 驗證：EEG 資料集 1 Study／2 Series（EEG + OT）／2 Instances；與 `t0-pacs-demo`（3／5／53）共存時 Orthanc 總計 4 Studies／7 Series／55 Instances；第二次 seed 回報 `imported=0, skipped=2`。
- `scripts/demo/verify_demo.py --dataset-id eegmmidb-s001r04-dicom --version 1.0.0` 與 `scripts/demo/verify.sh`（`--all-datasets`）通過。
- STOW-RS 維持關閉：對 `/dicom-web/studies` 認證 POST 回傳 4xx（非成功），compose 仍設定 `ORTHANC__DICOM_WEB__ENABLE_STOW: "false"`。預設 DIMSE C-STORE 維持關閉：`ORTHANC__DICOM_ALWAYS_ALLOW_STORE: "false"`，live test 對 4242 送 C-STORE 被拒且 instance 數不變。

## Audit 欄位

`orthanc_import_completed`／`orthanc_import_failed` 事件包含：

- `dataset_id`、`version`、`relative_path`、`file_sha256`、`sop_instance_uid`、`sop_class_uid`、`study_instance_uid`、`series_instance_uid`、`manifest_sha256`、`approval_sha256`、`privacy_status`、`orthanc_instance_id`、`http_status`、`timestamp`。
- 衍生資料集另含 `provenance`：`source_dataset_id`、`source_version`、`source_path`、`source_sha256`、`source_license_id`、`converter_name`、`converter_version`、`output_role`、`output_sop_instance_uid`、`uid_namespace`。
- 治理事件另含 `gate_decision`、`usage_read`、`privacy_inspection_passed`／`privacy_inspection_manual_review_accepted`、`privacy_inspection_failed`、`orthanc_seed_failed`、`orthanc_cleanup_completed` 等；cleanup 只追加事件，不刪除 audit。

## 部分匯入回收

```bash
.venv/bin/python scripts/datasets/cleanup_orthanc.py \
  --dataset-id eegmmidb-s001r04-dicom --version 1.0.0 \
  --orthanc-url http://127.0.0.1:8042 --workspace-root . --data-root var/mia-data
```

或 `seed_orthanc.py --cleanup ...`／`verify_demo.py --cleanup --dataset-id ...`。cleanup 依 manifest 預期 SOP Instance UID 查詢 Orthanc，只刪除該資料集存在於 Orthanc 的 instances，其他資料集與 audit 保留；部分匯入時 `verify_demo.py` 以預期 SOP UID 集合偵測缺少／非預期 instance 並回傳非 0。

## 已知治理邊界

- 第一階段僅開放治理核准的衍生 EEG-DICOM 資料集（`S001R04.edf`），未批次轉換全部 EEGMMIDB。
- Waveform 的 `WaveformAnnotationSequence` 若含一般自由文字需人工審查後記錄於 approval；結構化事件代碼與已審查 SC 預覽可通過。
- `dciodvfy` 外部 IOD 驗證仍未執行（依 T0 已知限制，以 pydicom 結構／獨立解碼器檢查替代）。
- DIMSE C-GET 對 Routine Scalp EEG SOP Class 不支援（`dcmjs-dimse` StorageClass map 未含 `.9.7.1`），第一階段 EEG 擷取走 DICOMweb QIDO/WADO-RS；C-FIND 可用。
