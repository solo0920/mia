# eeg-roundtrip-validation Specification

## Purpose

定義 EEG 經轉換、治理匯入 Orthanc、PACS 擷取後，重新解碼並與原始 EDF 逐項比對的 Round-trip 數值與結構驗證契約。

## Requirements

### Requirement: Round-trip 樣本完全相等

Round-trip 驗證 SHALL 同時解碼轉換後的本地 DICOM 與自 Orthanc 經 WADO-RS 下載的 DICOM，並與原始 EDF 比對。第一階段 MUST 要求每個 EEG channel 的每個 digital sample 完全相等（誤差為 0）；channel 數量（排除 EDF Annotations 通道）、順序、名稱、sampling frequency、sample count、總時長與 annotations 數量 MUST 完全一致。

#### Scenario: S001R04 逐樣本相等
- **WHEN** 對 `S001R04.edf` 執行完整轉換、Orthanc 匯入與 WADO-RS 下載後解碼
- **THEN** 64 個 EEG channels × 20,000 samples（不含 EDF Annotations 通道）全部與原始 EDF digital samples 相等，sampling frequency 為 160 Hz，且 30 個 annotations 逐項一致

#### Scenario: 任一數值不符即失敗
- **WHEN** 擷取後的 DICOM 有任一 sample、channel 順序、長度或 sampling frequency 與原始 EDF 不同
- **THEN** 驗證腳本回傳非 0 並指出差異的 channel、index 與來源，不標示為通過

#### Scenario: 合成檔快速驗證
- **WHEN** 對 `synthetic_t0.edf` 執行相同 Round-trip 流程
- **THEN** 1 channel、16 Hz、1 秒的樣本與 annotations 結果與來源一致

### Requirement: Physical 單位轉換驗證

Round-trip 驗證 MUST 以 DICOM Channel Sensitivity、Channel Sensitivity Correction Factor 與 Channel Baseline 計算 physical 值，並與 EDF header 的 physical 轉換比較。digital sample 維持 0 誤差；physical 值 MUST 依 manifest 記錄的 DS 精度容忍規則判定（預設 `|decoded - expected| <= max(1e-4 µV, 1e-6 * max(|decoded|, |expected|))`），且 MUST 涵蓋負值、非零 baseline、正負號方向與 DS 邊界值。

#### Scenario: Physical 值一致
- **WHEN** 以 DICOM 中繼資料還原選定 channel 的 physical µV 值
- **THEN** 還原值與 EDF physical 轉換符合 manifest 的 DS 精度容忍規則，且符號與 baseline 位移正確

#### Scenario: 錯誤 Sensitivity 被偵測
- **WHEN** 測試刻意修改 Channel Sensitivity 或 Correction Factor 使 physical 映射偏移或反相超出容忍規則
- **THEN** Physical 驗證失敗並回報受影響 channel，不因 digital samples 相同而誤判通過

### Requirement: 擷取檔案完整性與來源追蹤

Round-trip 驗證 MUST 檢查自 PACS 下載的 DICOM 與 materialized raw 檔案的 SHA-256、SOP Instance UID、Study／Series UID 與 Series 數量，並確認下載檔案可被獨立解碼器解碼為相同 Waveform。任何截斷、multipart 解析錯誤或 UID 不符 MUST 使驗證失敗。

#### Scenario: 下載檔案完整性
- **WHEN** 從 Orthanc WADO-RS 下載 Waveform 與 SC instance
- **THEN** 下載 bytes 的 SHA-256 與 lockfile 記錄一致，SOP／Study／Series UID 與 manifest 相符

#### Scenario: 損毀下載被偵測
- **WHEN** 下載回應被截斷或 multipart boundary 解析錯誤
- **THEN** Round-trip 驗證失敗並回報擷取完整性錯誤，不繼續比對部分資料

### Requirement: 可重現 Round-trip 驗證入口

系統 MUST 提供可重現的命令列驗證入口，串接轉換結果、治理 materialize／Orthanc 查詢與 WADO-RS 擷取、DICOM 解碼與原始 EDF 比對；成功時輸出不含秘密與 PHI 的摘要，任何步驟失敗 MUST 回傳非 0。此驗證 MUST 納入 T3 完成 Gate，且不得在未實際執行下載與解碼的情況下標記通過。

#### Scenario: 完整驗證成功
- **WHEN** 執行 Round-trip 驗證指令且 Orthanc Demo 可用、資料集已正確 seed
- **THEN** 指令完成本地與 PACS 下載解碼、數值與 annotation 比對，回傳 0 並列出來源、目標、channel／sample 數與通過摘要

#### Scenario: 服務或設定缺失時失敗
- **WHEN** Orthanc 未啟動、環境變數缺失或資料集未匯入時執行驗證
- **THEN** 指令以非 0 結束並顯示明確原因，不輸出任何秘密，也不誤報部分通過

#### Scenario: 既有 PACS 驗收維持通過
- **WHEN** 新增 EEG Round-trip 驗證後執行既有 `t0-pacs-demo` verify 與相關 Orthanc 測試
- **THEN** 既有 CT／MR／CR 資料集驗收仍全部通過，且多資料集計數互不干擾
