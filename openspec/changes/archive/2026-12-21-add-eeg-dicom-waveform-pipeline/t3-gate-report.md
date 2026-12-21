# T3 完成 Gate 回顧：EEG–DICOM–PACS Pipeline

- 日期：2026-12-20
- Change：`add-eeg-dicom-waveform-pipeline`
- 範圍：tasks 2.1–5.4 實作與可重現驗證；未執行 `openspec archive`，未勾選 `[使用者驗收]` 6.1。
- 結論：**Gate PASS**（本地與 PACS 下載解碼證據、既有 T0 驗收、DIMSE 限制與 Viewer 契約均符合規格）；後續可另案開啟 `add-dicom-waveform-viewer`，本 change 不代為開啟。

## 實際執行命令與結果

| 項目 | 實際命令 | 結果 |
| --- | --- | --- |
| T1 轉換測試（全數） | `.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q` | 12 passed |
| T1 選擇性驗證 | `-k "synthetic or deterministic"`／`-k channel`／`-k annotation`／`-k preview` | 4／2／3／1 passed |
| T2 治理測試（全數） | `.venv/bin/python -m pytest backend/tests/test_eeg_dicom_governance.py -q` | 8 passed（manifest／edf_privacy／materialize／metadata／partial_import／cleanup） |
| T2 既有治理回歸 | `.venv/bin/python -m pytest backend/tests/test_governance.py backend/tests/test_orthanc_demo.py -q` | 10 passed |
| T3 本地 Round-trip | `.venv/bin/python scripts/datasets/verify_eeg_dicom.py --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode local` | `ok=true`；64 channels × 20,000 samples、160 Hz、125 s、30 annotations、digital error 0、max physical error 0.0 µV |
| T3 PACS Round-trip | `.venv/bin/python scripts/datasets/verify_eeg_dicom.py --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode pacs` | `ok=true`；WADO-RS 下載 waveform SHA-256 `dab82775…`、preview SHA-256 `6f60b02f…`（13 frames）皆與 manifest 相符，解碼後逐樣本相等 |
| T3 Round-trip 測試 | `.venv/bin/python -m pytest backend/tests/test_eeg_roundtrip.py -q` | 5 passed（含改值／改 sensitivity／改 annotation／損毀下載／截斷 multipart 失敗案例） |
| T3 前端單元／元件 | `npx vitest run tests/renderer tests/unit` | 51 files／380 tests passed |
| T3 前端指定測試 | `npx vitest run tests/unit/dicom-waveform.test.ts tests/unit/preload-bridge.test.ts tests/renderer/dicom.test.tsx tests/renderer/pacs.test.tsx tests/integration/orthanc-eeg-dicom.test.ts` | 5 files／43 tests passed |
| T3 整合 Orthanc（EEG） | `npx vitest run tests/integration/orthanc-eeg-dicom.test.ts` | 6 passed；QIDO `Modality=EEG`、WADO-RS waveform/SC、DICOMweb 快取 hash／SOP UID、DIMSE C-FIND、waveform C-GET 明確拒絕且不開 port、SC preview C-GET 成功 |
| 既有 Demo 驗證 | `scripts/demo/verify.sh` | `VERIFY_OK`；`--all-datasets` 同時驗證 `t0-pacs-demo`（3／5／53）與 `eegmmidb-s001r04-dicom`（1／2／2），兩 live 測試 8 passed |
| 可重現 EEG 驗證入口 | `scripts/demo/verify-eeg-dicom.sh` | `VERIFY_EEG_DICOM_OK`；缺 `.env`／Orthanc 不可用／缺 audit 匯入紀錄皆非 0 且不洩漏秘密或 PHI |
| 全後端測試 | `.venv/bin/python -m pytest backend/tests -q` | 108 passed |
| 型別檢查 | `npm run typecheck` | passed |
| OpenSpec 嚴格驗證 | `openspec validate add-eeg-dicom-waveform-pipeline --strict` | valid |
| Viewer 契約試讀 | `.venv/bin/python scripts/datasets/read_waveform_contract.py <T1 waveform> --summary-only` | 64 channels、160 Hz、20,000 samples、125 s、30 annotations、channel descriptor 欄位完整（記錄於 design Implementation Notes） |

## 驗收證據摘要

- **本地解碼**：`eegmmidb-s001r04-dicom` 的 Waveform DICOM 解碼為 64 channels（排除 `EDF Annotations`）、160 Hz、20,000 samples／channel、125 秒、30 annotations；digital sample 與來源 EDF 逐值完全相等（誤差 0），physical µV 最大誤差 0.0 µV（在 manifest `ds_tolerance` `max(1e-4 µV, 1e-6 × relative)` 內）。
- **PACS 下載解碼**：從本機 Orthanc 以認證 DICOMweb WADO-RS 下載 multipart waveform 與 SC preview，下載 SHA-256／SOP Class／Study／Series／SOP Instance UID 與 manifest 一致；下載版 Waveform 解碼結果與來源 EDF 完全相同；SC preview 13 frames 可在既有 Viewer 顯示與切換。
- **既有驗收**：`t0-pacs-demo` baseline manifest／approval／golden 未變更，`scripts/demo/verify.sh` 與既有 `test_t0_pacs_demo.py`、`test_demo_scripts.py`、`test_seed_orthanc.py`、`test_orthanc_demo.py` 全部通過；同一 Orthanc 同時存在兩個資料集時各自 manifest 驅動驗證通過，第二次 seed 回報 `imported=0, skipped=2`（EEG）／`skipped=53`（t0）。
- **治理與隱私**：衍生 manifest 含完整 `derivation` provenance、來源 ODC-By 署名／citation、license snapshot hash；snapshot 被修改時 gate 回報 `LICENSE_SNAPSHOT_MISMATCH`；EDF header／annotation PHI 阻擋且錯誤不回印原值；Waveform-aware Privacy Inspection 通過 clean waveform、自由文字 annotation 需人工審查、PHI annotation 為 `fail`、private tag `fail`、SC `BurnedInAnnotation=YES` `fail`；STOW-RS 認證 POST 回 415 且 instance 數不變，預設 DIMSE C-STORE 維持拒絕。
- **DIMSE 已知限制**：`dcmjs-dimse 0.4.0` 的 `StorageClass` map 不包含 Routine Scalp EEG Waveform `.9.7.1`；C-FIND（Study／Series／Instances，含 `Modality/ModalitiesInStudy=EEG`）可用；C-GET 遇到 `.9.7.1` 在建立本機 SCP／關聯前以 `CGET_SOP_CLASS_UNSUPPORTED` 明確拒絕並提示改用 DICOMweb WADO-RS，不遺留 port／連線；SC preview `.1.1.7.2` 的 C-GET 仍支援。此限制已記錄於 README 與 `docs/eeg-dicom-governance.md`。
- **Viewer 介面契約未漂移**：主程序 `src/main/dicom/waveform.ts` 解析的 `DicomWaveformSummary`（channel descriptor、unit、sensitivity、correctionFactor、baseline、samplingFrequency、durationSec、annotations）與 T1 契約試讀一致；IPC／preload 新增 `dicom.waveformEnvelope` 區間 min/max envelope API；本階段 Waveform 只顯示 metadata-only 與待後續 Viewer 支援訊息，SC 仍由既有影像 renderer 顯示 13 frames。後續 `add-dicom-waveform-viewer` 可直接使用既有契約而不需變更儲存模型。

## Gate 判定

所有 T0 硬失敗條件與 T3 完成 Gate 條件（本地與 PACS 下載解碼證據、既有驗收、Viewer 契約、DIMSE 已知限制、嚴格 OpenSpec validation）均已通過，**T3 Gate PASS**。剩餘僅 task 6.1 `[使用者驗收]`，未勾選並交由使用者人工驗收；不執行 `openspec archive`。
