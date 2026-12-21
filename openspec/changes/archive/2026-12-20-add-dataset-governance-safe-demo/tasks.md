# Tasks

> 本 change 僅完成第一階段 1.1–1.5；其後實作任務尚未開始。請勿在未經人工審核前勾選實作任務或人工驗收項目。

## 1. Governance Foundation + T0 Vertical Slice

- [x] 1.1 新增 `backend/governance/`：manifest／approval schema 載入與驗證、`licenses.py` 具體 license 規則表、`verify_and_gate()`、storage、checksum、append-only JSONL audit、CLI（`python -m backend.governance`）；不引入 SQLite。
- [x] 1.2 實作 T0 合成資料生成器（合成 EEG、合成 DICOM／metadata）與 manifest、approval、license snapshot 範例；確認 T0 完全離線可執行。
- [x] 1.3 走通垂直切片：`gate(download)` → 產生／下載至 quarantine → actual SHA-256 與 source SHA-256（若有）驗證 → atomic move → `gate(training)`＋讀檔 hash 重驗 → audit 完整紀錄；失敗不留下正式目錄檔案。
- [x] 1.4 更新 `.gitignore`／`.dockerignore` 排除 runtime 資料根目錄；新增負向測試：未驗證授權、缺 approval、manifest/approval hash 不符、未知 license、source/actual hash 不符、TASKS/entry 缺 license_id 全部拒絕。
- [x] 1.5 整合 FastAPI `/api/v1/datasets/*` 與 Electron main/preload allowlist（只呼叫同一 Python gate；Renderer 僅顯示狀態與義務）；新增 IPC／preload／renderer 測試。

## 2. DICOM Privacy Inspection + Local Orthanc

- [x] 2.1 實作 DICOM Privacy Inspection：patient identifying tags、private tags、Structured Report／附加物件、burned-in text（OCR 未執行 → `manual_review`）；結果分 `pass`／`manual_review`／`fail`，`manual_review`／`fail` 被 gate 阻擋直到人工審查紀錄。
- [x] 2.2 建立 T0 DICOM 隱私測試 fixture（含 PatientName、PatientID、private tags、模擬 burned-in text）與對應 pytest；文件與 UI 明示「通過指定自動檢查，非去識別化保證」。
- [x] 2.3 新增 `docker-compose.demo.yml`：Orthanc 與 backend 綁 `127.0.0.1`、Basic Auth／API token、獨立 volumes、停用對外 STOW；匯入腳本先經 gate＋Privacy Inspection。
- [x] 2.4 整合測試：C-ECHO、C-FIND、C-STORE、C-GET、DICOMweb；驗證匿名 Orthanc 請求被拒（401）且綁定位址非 `0.0.0.0`。

## 3. EEG Baseline Pipeline（T1：EEGMMIDB）

- [x] 3.1 建立 EEGMMIDB manifest（來源 URL／DOI／版本／license snapshot／逐檔 source_sha256）與人工核准 approval；先下載單一受試者，再擴大到 10–20 人。
- [x] 3.2 訓練入口呼叫 gate 並重驗檔案 actual hash；MNE 前處理、EEGNet baseline、leave-subjects-out 或固定 seed k 折評估；保存 dataset/version、manifest hash、config、seed、checkpoint hash。
- [x] 3.3 在 UI 顯示 license、attribution、使用紀錄與非臨床診斷提示；確認不宣稱情緒辨識能力。

## 4. Public Dataset Expansion（T1）

- [x] 4.1 IDC 小型 CC BY collection：使用官方 `idc-index` 工具、series 層級 manifest（記錄 `idc_index_version`）、逐 series license 過濾（排除 CC BY-NC／未知）；下載前顯示授權與義務。
- [x] 4.2 OpenNeuro CC0 小型 BIDS EEG dataset：下載前確認 snapshot 與 dataset 特定授權／DUA；更新 manifest 與 license snapshot。
- [x] 4.3 實作 `remote_transfer` 審批與 x570 資料出口檢查（目的地 allowlist、暫存刪除、日誌不含識別資訊）；T2/T3／DUA 資料預設拒絕。

## 5. Verification & Acceptance

- [x] 5.1 P0 驗收：未核准資料不能下載／訓練／Demo／Orthanc 匯入／遠端傳輸；原始資料不進 Git／Docker image；source/actual hash 不符拒絕匯入；Remote Transfer 預設拒絕；T0 完全離線測試通過。
- [x] 5.2 P1 驗收：DICOM Privacy Inspection 測試通過且 OCR 缺失 blocked；Orthanc 本機安全與匿名拒絕測試通過；每筆資料可追溯來源、版本、license snapshot、manifest hash、下載與使用紀錄。
- [x] 5.3 P2 驗收：刪除資料目錄後重跑腳本可重建且 checksum 與 manifest 一致；模型 lineage 可追溯。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 使用者審閱 proposal、design、spec、全部實作任務結果與示範資料後確認通過，才核准歸檔此 change／執行下一階段。
