# Tasks

## 1. T0 技術 Spike 與 Gate

- [x] 1.1 在專案外暫存隔離 venv 評估 `dicom-eeg`、`dicomwf`（版本、授權、原始碼、測試與產出檔案品質），記錄是否可作交叉驗證或 runtime 依賴；fallback：不可用或未通過審查時不加入任何 runtime 依賴，核心 writer 只用 MNE + pydicom；驗證：`openspec validate add-eeg-dicom-waveform-pipeline --strict` 通過、spike 報告列出實際命令／版本／PASS／FAIL／fallback 決策，且 `.venv`、`package.json`、repo 依賴未因 spike 改變
- [x] 1.2 以 `synthetic_t0.edf` 實測並記錄 DICOM Waveform Data Encoding、bits allocated／stored、sample interpretation、Channel Sensitivity／Correction Factor／Baseline 公式與符號方向、DS 16 字元精度容忍，以及 Waveform Annotation Sequence 編碼；同時確認 EDF+ `S001R04.edf` 的 `EDF Annotations`／TAL channel 不列入 EEG channels、30 個 annotations 的來源與編碼；驗證：spike 測試包含正數、負數、非零 baseline、極值與 DS 邊界向量並全部通過，實際命令／結果寫入 Spike Report
- [x] 1.3 確認 SC IOD 與 Waveform 的標準 reference 方式、Multi-frame Grayscale Byte SC 輸出與 `dciodvfy`（或替代 conformance 檢查）可用性；fallback：SC reference 不允許時改用相同 Study + manifest provenance；`dciodvfy` 無法取得時改用 pydicom 結構檢查並把「未執行外部 IOD 驗證」記為已知限制；驗證：spike 產出檔案以 pydicom 可讀，pydicom／conformance 檢查結果、命令與 fallback 決策寫入 Spike Report
- [x] 1.4 以獨立 Orthanc 測試 project／container（或唯一測試 Study，不修改既有 `mia-demo`／`t0-pacs-demo` 資料）實測認證 REST `/instances` 匯入 spike Waveform DICOM、QIDO `Modality=EEG` 查詢、WADO-RS multipart 取回與 transfer syntax／解碼一致性；驗證：Spike Report 包含實際 HTTP／DICOM 結果、下載 bytes 與本地檔 SHA-256 比對、raw EDF 唯讀未被修改，且測試容器／volume 已清理或與既有 Demo 隔離
- [x] 1.5 實測 `dcmjs-dimse` 對 Routine Scalp EEG SOP Class 的 C-FIND／C-GET 行為並整理 T0 Gate 報告；fallback：C-GET 不支援時採 WADO-RS-only 並寫明已知限制，不 patch 第三方套件；驗證：Spike Report／design Implementation Notes 逐項列出命令、版本、證據、PASS／FAIL、fallback 與「是否允許進入 T1」，任一硬失敗（無法無損保存、無法確定性 UID／bytes、Orthanc 無法正確儲存／查詢／取回 Waveform）即 Gate FAIL 並停止，不執行 T1

## 2. T1 EEG → DICOM 轉換器

- [x] 2.1 實作 EDF 讀取與核心 Waveform DICOM writer（確定性 UUIDv5→`2.25` UID、固定日期時間／版本欄位、去識別化、無 resample／filter、無損 digital mapping 與無法表示時的拒絕錯誤）；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q -k "synthetic or deterministic"` 通過，重跑兩次 UID 與逐檔 SHA-256 相同
- [x] 2.2 實作 EEG channel／unit／sampling 中繼資料正規化與 10-20／10-10 coded concept 對照（含 EDF 尾點正規化、`EDF Annotations` 通道排除與未知通道警告）；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q -k channel` 通過，`S001R04.edf` 為 64 channels（非 65）、160 Hz、125 秒、每 channel 20,000 samples
- [x] 2.3 實作 EDF+ TAL annotation 分類、PHI 篩檢與 Waveform Annotation Sequence 轉換（無法映射時失敗、不靜默丟棄）；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q -k annotation` 通過，`S001R04.edf` 30 個 annotations 的 onset／duration／description 往返一致，PHI annotation 阻擋測試通過
- [x] 2.4 實作可重現 Multi-frame SC 預覽（10 秒／frame、`ceil` frame 數、最後不足 10 秒留白不拉伸、固定畫布／增益／配色／捨入、無燒入文字與無 `BurnedInAnnotation=YES`）；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q -k preview` 通過，125 秒輸入產生 13 frames 且重複轉換 PixelData SHA-256 相同
- [x] 2.5 提供轉換 CLI（`scripts/datasets/convert_eeg_to_dicom.py`）與 manifest 所需 provenance 輸出（來源 SHA-256、converter 版本、UID 派生輸入、轉換選項、輸出角色／UID／SOP Class）；驗證：對 `synthetic_t0.edf` 與 `S001R04.edf` 執行 `.venv/bin/python scripts/datasets/convert_eeg_to_dicom.py ... --staging-dir <temp>` 成功，epoched／損毀／無法無損表示輸入失敗且不留下部分檔案
- [x] 2.6 補齊轉換器單元與整合測試、錯誤碼測試及文件；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_conversion.py -q` 全數通過，文件記載 EDF 第一階段支援範圍與 BDF／EEGLAB 擴充介面
- [x] 2.7 以 T1 實際產出的 Routine Scalp EEG Waveform DICOM 經主程序／預定 parser 試讀 Viewer 資料契約（channel descriptor、unit、sensitivity、correction factor、baseline、sampling frequency、time range、annotations），確認欄位足夠；若不足立即更新 design／specs／tasks 契約後才算完成；驗證：契約試讀腳本輸出完整欄位摘要並記錄於 design Implementation Notes

## 3. T2 Governance、隱私與 Orthanc 匯入

- [x] 3.1 擴充 manifest schema 與 validator 支援 `derivation` provenance、來源／輸出 UID 與 SOP Class 關聯、輸出角色；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_governance.py -q -k manifest` 通過，缺少 provenance／來源 hash 不符／SOP Class 不符／UID 關聯不完整皆被拒絕，且既有 `t0-pacs-demo` manifest 不變
- [x] 3.2 實作 EDF header 與 annotation 轉換前隱私檢查／去識別化（病患欄位、日期、自由文字與 PHI 樣式），錯誤訊息不得回印 PHI；驗證：`-k edf_privacy` 測試通過，clean EDF 通過、含 PHI header／annotation 的 fixture 被阻擋或標記 manual_review
- [x] 3.3 擴充 `privacy.py` 支援 Waveform-aware 判定（檢查 identifying／private tags 與 Waveform Annotation Sequence，不因無 pixel data 強制 OCR），維持 SC 與 `BurnedInAnnotation` 規則及既有 `t0-pacs-demo` 行為；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_governance.py backend/tests/test_governance.py -q` 通過，clean waveform 通過、annotation 自由文字／private tag／SC 燒入文字符合規格
- [x] 3.4 實作衍生資料集 materialize／gate 流程：先驗證來源 gate、來源 raw 與 lockfile、來源 SHA-256，再執行或驗證 T1 輸出與 manifest hash，atomic 寫入 raw／lockfile 並記錄 audit；驗證：`-k materialize` 測試通過，未核准、來源被替換、輸出 hash 不符與重複 materialize 一致性案例皆符合規格
- [x] 3.5 建立 `eegmmidb-s001r04-dicom@1.0.0` 的 manifest、approval、license snapshot 與 ODC-By 署名／citation／provenance，並記錄 privacy reviews；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_dicom_governance.py -q -k metadata` 通過，授權快照被修改時 gate 拒絕
- [x] 3.6 泛化 `scripts/datasets/seed_orthanc.py` 與 `scripts/demo/verify_demo.py` 為 manifest-driven 多資料集流程並保留 `t0-pacs-demo` baseline contract；驗證：`scripts/demo/seed.sh`、`scripts/demo/verify.sh` 與 `.venv/bin/python -m pytest backend/tests/test_orthanc_demo.py -q` 通過，同一 Orthanc 同時含兩個資料集時各自驗證通過且第二次 seed 回報 skipped
- [x] 3.7 實作部分匯入偵測與 manifest-driven 回收／cleanup（verify 比對預期 SOP UID 集合，缺少／非預期即非 0；cleanup 只刪除指定 manifest 已匯入 instances、保留 audit、不動其他資料集）；驗證：`-k partial_import` 與 `.venv/bin/python -m pytest backend/tests/test_eeg_dicom_governance.py -q -k cleanup` 通過，模擬中途失敗後 verify 偵測不完整且回收後其他資料集計數不變
- [x] 3.8 驗證治理匯入 EEG Waveform 與 SC 至本機 Orthanc（認證 REST `/instances`、SOP UID 抽取出、audit 含 provenance／SOP UID），確認 STOW-RS 與預設 DIMSE C-STORE 仍關閉；驗證：`.venv/bin/python -m pytest backend/tests/test_orthanc_demo.py backend/tests/test_eeg_dicom_governance.py -q` 與 `scripts/demo/verify.sh` 通過，文件記載匯入結果、已知治理邊界與 audit 欄位

## 4. T3 PACS 查詢、擷取與 App 整合

- [x] 4.1 擴充共享型別與主程序 DICOM 解析，辨識 Routine Scalp EEG Waveform SOP Class，解析 Waveform Sequence 中繼資料與 annotations，新增 Waveform Data 解碼及時間區段 min/max envelope 查詢 API；驗證：`npx vitest run tests/unit/dicom-waveform.test.ts` 通過，含解碼值／排序、視窗查詢 envelope、損毀資料錯誤與既有影像解析回歸
- [x] 4.2 完成 Waveform metadata／channel／sampling rate／time range／annotation 的 IPC／preload 契約與 SOP Class 路由（Waveform 於本階段顯示 metadata-only 與待後續 Viewer 支援訊息，SC 仍由既有影像 renderer 顯示）；驗證：`npx vitest run tests/unit/preload-bridge.test.ts tests/renderer/dicom.test.tsx tests/renderer/pacs.test.tsx` 通過，契約可供後續 `add-dicom-waveform-viewer` 使用
- [x] 4.3 確認並強化 PACS DICOMweb 流程：QIDO `Modality=EEG`、WADO-RS multipart／單段解析、Explicit／Implicit VR Little Endian Waveform transfer syntax、擷取快取與 SHA-256／SOP UID 核對；驗證：`npx vitest run tests/integration/orthanc-eeg-dicom.test.ts` 通過，可查詢 EEG Study／兩個 Series、下載並解碼 Waveform，SC 預覽可在既有 Viewer 切換 13 frames
- [x] 4.4 依 T0 結果實作 DIMSE 邊界：確認 C-FIND 可查詢 EEG Study／Series／Instances；fallback：若 C-GET 不支援 `.9.7.1`，提供明確不支援訊息與 WADO-RS 指引且不遺留連線／port；驗證：`npx vitest run tests/integration/orthanc-eeg-dicom.test.ts` 與 DIMSE 單元測試涵蓋 C-FIND 與 C-GET 支援或明確拒絕路徑，文件記載已知限制
- [x] 4.5 完成 App 端 PACS 查詢／擷取整合測試與操作文件（含 SC 預覽與 Waveform metadata-only 狀態、側欄中繼資料）；驗證：`npx vitest run tests/renderer/pacs.test.tsx tests/renderer/dicom.test.tsx` 通過，README 記載 EEG DICOM 查詢／擷取步驟與限制

## 5. T3 Round-trip 驗證與完成 Gate

- [x] 5.1 實作本地 DICOM 解碼與原始 EDF 的 Round-trip 驗證（digital sample 誤差 0、排除 annotation channel 的 channel／sampling rate／sample count／長度、physical µV 公式與 DS 精度容忍、annotations 逐項比對）；驗證：`.venv/bin/python -m pytest backend/tests/test_eeg_roundtrip.py -q` 與 `.venv/bin/python scripts/datasets/verify_eeg_dicom.py --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode local` 通過，刻意改值／改 sensitivity／改 annotation 時非 0 失敗
- [x] 5.2 整合 Orthanc WADO-RS 下載版本完整性與 Round-trip 驗證（下載 SHA-256／UID 與 manifest 一致後再解碼比對，涵蓋 multipart 解析與損毀下載失敗案例）；驗證：`.venv/bin/python scripts/datasets/verify_eeg_dicom.py --dataset eegmmidb-s001r04-dicom --version 1.0.0 --mode pacs` 與 `npx vitest run tests/integration/orthanc-eeg-dicom.test.ts` 通過，損毀／截斷回應被偵測為失敗
- [x] 5.3 提供可重現驗證入口（整合 `scripts/demo/verify.sh` 或新增 `scripts/demo/verify-eeg-dicom.sh`），更新 README 與 T0 Gate／實作結果紀錄，確認 `t0-pacs-demo` 舊驗證與全套測試仍通過；驗證：`scripts/demo/verify.sh`（或新腳本）、`npx vitest run tests/renderer tests/unit`、`.venv/bin/python -m pytest backend/tests -q` 全數通過，缺 Orthanc／環境變數／未匯入資料集時以非 0 結束且不輸出秘密或 PHI
- [x] 5.4 執行 T3 完成 Gate 回顧（本地與 PACS 下載解碼證據、既有驗收、DIMSE 已知限制、Viewer 介面契約未漂移），並將可重現驗證結果摘要記錄於 design 的 Implementation Notes；若 Gate FAIL 則不得開啟／進入 `add-dicom-waveform-viewer`，須修正並重跑驗證；驗證：`openspec validate add-eeg-dicom-waveform-pipeline --strict` 通過且 Gate 文件列出實際執行命令與結果

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 proposal、design、五個 delta specs、T0 Gate 報告、T1–T3 實作與可重現驗證結果（`synthetic_t0.edf` 與 `S001R04.edf` 的轉換、治理匯入、Orthanc 查詢／WADO-RS 擷取、App 顯示 SC 預覽與 Waveform metadata、Round-trip 數值完全相等、既有 `t0-pacs-demo` 驗證通過及 DIMSE 已知限制），確認通過後才核准歸檔
