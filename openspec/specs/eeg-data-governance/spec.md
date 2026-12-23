# eeg-data-governance Specification

## Purpose

定義 EEG-DICOM 衍生資料集的治理閘門、provenance、隱私審查、授權保存，以及多資料集 Orthanc 匯入與驗證行為。

## Requirements

### Requirement: 衍生資料集 Manifest 與 Provenance

衍生 EEG-DICOM 資料集的 manifest MUST 記錄 `derivation` provenance：來源資料集與版本、來源相對路徑、來源 EDF SHA-256、轉換器名稱與版本、轉換選項、輸出角色與 SOP Class／Study／Series／SOP Instance UID 關聯。Manifest validator MUST 拒絕缺少 provenance、來源 SHA-256 不符、輸出 UID 關聯不完整或 SOP Class 不符的 manifest。

#### Scenario: 合法衍生 Manifest 通過驗證
- **WHEN** 建立含完整來源 provenance 與兩個輸出 Series 的 `eegmmidb-s001r04-dicom` manifest
- **THEN** manifest 通過驗證，且可追溯至來源 `eegmmidb@1.0.0` 的指定 EDF 與 SHA-256

#### Scenario: 來源遭替換時拒絕
- **WHEN** 已核准 manifest 的來源 EDF SHA-256 與目前 materialized raw 檔案不符
- **THEN** gate／materialize 以 provenance mismatch 錯誤拒絕，且不重新產生或覆寫輸出

#### Scenario: 缺少 Provenance 拒絕
- **WHEN** 衍生資料集 manifest 缺少 `derivation` 區塊或遺漏輸出 SOP Class
- **THEN** manifest 驗證失敗並回報對應欄位錯誤

### Requirement: EDF 與 Annotation 隱私檢查

轉換前系統 MUST 檢查 EDF header 與 annotation 中的病患識別欄位、錄製日期時間、自由文字與可能的 PHI，並在產生 DICOM 前完成去識別化。高風險 PHI MUST 阻擋轉換或標記人工審查；未通過檢查的內容 MUST NOT 被複製到 DICOM、manifest 或 log。

#### Scenario: EDF Header 含 PHI 被阻擋
- **WHEN** 來源 EDF header 的 PatientName、PatientID、BirthDate 或錄製日期含可識別資訊
- **THEN** 轉換回報隱私阻擋或待人工審查，不輸出可匯入的 DICOM，且錯誤訊息不重印 PHI 原值

#### Scenario: Clean EDF 通過
- **WHEN** 來源 EDF 的識別欄位為空白／placeholder 且 annotations 不含 PHI
- **THEN** 隱私檢查通過並記錄檢查結果與來源 SHA-256

#### Scenario: Annotation 含 PHI 需人工審查
- **WHEN** EDF+ annotation 自由文字含疑似姓名、病歷號或電話樣式
- **THEN** 檢查結果至少為 `manual_review`，未取得核准前不得匯入 Orthanc

### Requirement: Waveform-aware DICOM Privacy Inspection

DICOM Privacy Inspection MUST 支援 Routine Scalp EEG Waveform Storage 與衍生 SC 預覽：Waveform 物件 MUST 檢查 identifying tags、private tags 與 Waveform Annotation Sequence 文字，且 MUST NOT 僅因沒有 pixel data 就要求 OCR；SC 預覽 MUST 檢查像素文字與 `BurnedInAnnotation`。既有 `t0-pacs-demo` fail／manual_review 行為 MUST 維持不變。

#### Scenario: Clean Waveform 通過
- **WHEN** Waveform DICOM 無 identifying／private tags，且 annotation 無 PHI 文字
- **THEN** Privacy Inspection 回傳 `pass` 並記錄 SOP Class 與檢查結果

#### Scenario: Waveform Annotation 含自由文字
- **WHEN** Waveform Annotation Sequence 含未經核准的自由文字
- **THEN** Privacy Inspection 回傳 `manual_review` 或 `fail`，未取得對應審查紀錄前匯入被阻擋

#### Scenario: SC 預覽燒入文字被拒
- **WHEN** SC 預覽標記 `BurnedInAnnotation=YES` 或 OCR 偵測到燒入文字
- **THEN** Privacy Inspection 回傳 `fail`，不得放行匯入

### Requirement: 衍生資料集治理閘門與 Materialize

衍生 EEG-DICOM 資料集 MUST 具備 manifest、approval、license snapshot 與 lockfile；materialize MUST 先驗證來源資料集 gate、來源 raw SHA-256、manifest／approval 與授權，再執行或驗證衍生輸出。未核准、授權不符、來源未 materialize 或輸出 hash 不符時 MUST 拒絕，且重複執行不得產生不一致結果。

#### Scenario: 未核准衍生資料集被拒
- **WHEN** 對衍生資料集執行 `demo` 匯入但 approval 未核准或 license snapshot hash 不符
- **THEN** 治理閘門拒絕並記錄失敗 audit，不建立輸出

#### Scenario: Materialize 後 Lockfile 可重驗
- **WHEN** 合法核准的衍生資料集完成 materialize
- **THEN** lockfile 記錄來源與輸出 SHA-256，後續 `read_for_use` 重驗通過

#### Scenario: 輸出一致性
- **WHEN** 對同一來源與參數重複驗證或重建衍生輸出
- **THEN** 輸出檔案清單與 SHA-256 與 lockfile 一致；不一致時回報錯誤而不覆蓋既有輸出

### Requirement: ODC-By 授權與署名保存

衍生資料集 MUST 繼承來源 `eegmmidb` 的 ODC-By 授權條件；manifest、license snapshot 與 approval MUST 保存來源署名、citation 與授權資訊，並記錄衍生關係。授權快照遭修改時 MUST 被 gate 拒絕。

#### Scenario: 衍生 Manifest 保留署名
- **WHEN** 建立衍生 EEG-DICOM manifest
- **THEN** manifest 包含 ODC-By 授權、來源 citation／attribution 與指向 license snapshot 的 SHA-256

#### Scenario: License Snapshot 不符
- **WHEN** license snapshot 內容與 manifest／approval 記錄的 SHA-256 不符
- **THEN** gate 以 `LICENSE_SNAPSHOT_MISMATCH` 拒絕

### Requirement: 多資料集 Orthanc Seed 與 Verify

Seed 與 verify 流程 MUST 由 manifest 驅動並可容納多個資料集，MUST NOT 再以全域 3 Studies／5 Series／53 Instances 假設 Orthanc 僅有 `t0-pacs-demo`。匯入 EEG-DICOM 資料集 MUST 經既有治理閘門與 Privacy Inspection，並在 audit 記錄 dataset、version、SOP Instance UID 與 provenance。既有 `t0-pacs-demo` 驗收 MUST 維持通過。

#### Scenario: 新增 EEG 資料集不破壞既有驗證
- **WHEN** 同一個 Orthanc 同時含有 `t0-pacs-demo` 與衍生 EEG-DICOM 資料集，執行更新後 verify
- **THEN** `t0-pacs-demo` 仍以自身 manifest 驗證通過，EEG 資料集亦以自身 manifest 驗證通過，不因全域 instance 計數改變而失敗

#### Scenario: Seed 冪等匯入 EEG 資料集
- **WHEN** 首次 seed EEG-DICOM 資料集後再次執行 seed
- **THEN** 第二次回報所有已存在 instance 皆 skipped，Orthanc 計數不變，且不覆寫相同 SOP Instance UID

#### Scenario: 匯入仍受治理閘門約束
- **WHEN** 嘗試匯入 manifest 外或隱私檢查未通過的 EEG-DICOM 檔案
- **THEN** 匯入在送出 HTTP 前被拒絕，並記錄治理／隱私 audit 事件

### Requirement: 外部驗證設定流程

設定模組 SHALL 提供「外部驗證」分類，讓使用者透過主程序檔案對話框選取本機評估輸入 JSON 與授權紀錄 JSON，設定 0.01–60 秒匹配容差後由主程序 analysis worker 執行受治理評估，並顯示授權 ID、資料集、per-kind 指標、report SHA-256 與非臨床聲明。主程序 MUST 僅保存選取路徑、Renderer 僅取得檔名，MUST NOT 自動下載或連外。

#### Scenario: 設定頁執行外部驗證
- **WHEN** 使用者選取評估輸入與授權紀錄 JSON 並按下執行
- **THEN** 主程序以 worker 執行 `external_validation`，成功時顯示可重現報告摘要，授權不足或參數非法時顯示可讀錯誤且不產生報告

### Requirement: 認證來源的環境憑證引用

Source Registry 的 credentialed 來源 SHALL 預設停用；僅當 `MIA_ALLOW_CREDENTIALED_DOWNLOADS=1` 且 descriptor 的 `credentialRef`（`env:<NAME>`）對應環境變數已設定時才可啟用下載。憑證 MUST 只在與 descriptor `baseUrl` 同源的下載 URL 注入 Authorization，MUST NOT 寫入 registry、manifest、lockfile、activity 或 log；受控來源仍須外部核准，未同源或缺少憑證時 MUST 拒絕且不呼叫下載。

#### Scenario: 環境憑證與同源限制
- **WHEN** credentialed 來源具備已設定的 env 憑證與明確 opt-in，且 manifest 下載 URL 與來源 baseUrl 同源
- **THEN** 下載請求帶入 Authorization header，registry／回應／資料庫皆不含秘密值；非同源 URL 或未設定 opt-in／憑證時下載失敗

### Requirement: 部分匯入偵測與回收

當資料集 seed／匯入中途失敗留下部分 Study 時，verify MUST 依 manifest 預期 SOP Instance UID 集合偵測缺少或非預期 instance，回報不完整並以非 0 結束。系統 MUST 提供 manifest-driven 回收命令，只移除指定資料集 manifest 所列且實際存在於 Orthanc 的 instances，不影響其他資料集與 audit 歷史。

#### Scenario: 偵測半套 Study
- **WHEN** EEG-DICOM 資料集只成功匯入部分 manifest 檔案後執行 verify
- **THEN** verify 指出缺少的 SOP Instance UID／數量並回傳非 0，不因 Study 已存在而誤判通過

#### Scenario: 回收只移除目標資料集
- **WHEN** 對部分匯入的 EEG-DICOM 資料集執行 manifest-driven 回收
- **THEN** 只刪除該 manifest 所列且存在於 Orthanc 的 instances，`t0-pacs-demo` 與其他資料集計數不變，audit 不被清除

#### Scenario: 匯入失敗保留失敗紀錄
- **WHEN** seed 因 Orthanc 錯誤或隱私閘門在中途失敗
- **THEN** 回傳非 0、不宣稱成功，並保留 `orthanc_import_failed` 等 audit 事件與可回收狀態
