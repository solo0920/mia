# Phase 1A 2.2 前置補測報告（實驗性、可丟棄）

- 日期：2026-12-22
- 範圍：Phase 1A 2.1／2.2 前置 spike 補測；**未實作任何 pattern detector、未修改 shared contract／IPC／preload／renderer、未執行 Apply**。
- 與 2.1 報告關係：`PHASE_1A_2_1_SPIKE_REPORT.md` 為 2.1 原始 thread/process 基準；本報告補做 2.2 前置 gate 的四項架構驗證與 crash／cancel／restart 測試。正式架構依 `design.md` 決策採 **per-job process 預設**（persistent 僅基準證明有必要才升級，thread 不採用）。
- 產出：`backend/eeg_patterns/spike.py` 實驗性補強、`spike_validate.py`、`backend/tests/test_eeg_pattern_spike.py`、`electron-builder.yml` 增加 `backend/eeg_patterns` extraResources。

## 受測環境

- Apple M1 Max、64 GB RAM、macOS 27.3（arm64）
- Python 3.11.18、MNE 1.13.2、NumPy 2.4.6、SciPy 1.17.1
- 主要效能 fixture：`var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf`（64 ch、160 Hz、125 秒、SHA-256 `3d161f88…`）
- 近上限合成 fixture：64 ch、128 Hz、1,024 samples/record × 1,024 records = **1,048,576 samples（8,192 秒）**，EDF 檔案 134,234,368 bytes；float32 snapshot **268,435,456 bytes（256.0 MiB，恰好等於 `SNAPSHOT_MAX_BYTES`）**

## 補強之 spike 參數與行為

- `SNAPSHOT_BLOCK_CHANNELS = 2`（可由 `blockChannels` 調整；以 `resolve_block_channels()` 依 `SNAPSHOT_TRANSIENT_BUDGET_BYTES = 64 MiB` 自動 clamp）。
- 暫存估算：`SNAPSHOT_ESTIMATED_BYTES_PER_SAMPLE = 20`（float64 raw block 8 + scaled temporary 8 + float32 cast 4），`estimatedTransientBytes = 20 × blockChannels × nTimes`。
- Worker→sidecar process 通訊改為 **JSON bytes（`send_bytes`／`recv_bytes`）**，不使用 pickle；`PATTERN_RESPONSE_MAX_BYTES = 4 MiB`，超過回 `PATTERN_RESPONSE_TOO_LARGE`。
- Worker 以獨立 raw handle 建立快照；process 結果／進度／錯誤皆為 JSON；parent-death 以控制 pipe EOF watcher 偵測（非 PID 存活檢查），parent 消失時 child 立即 `os._exit(1)`。
- Process crash 回 `PATTERN_WORKER_CRASHED`；snapshot 建立失敗回 `SNAPSHOT_FAILED`；cancel 以 terminate → wait → kill → reap 確認停止。
- Result memory 欄位分開回報 `workerMaxRssBytes`、`parentMaxRssBytes`；snapshot 回報 `bytes`、`blockChannels`、`estimatedTransientBytes`、`transientBudgetBytes`。
- `electron-builder.yml` extraResources 加入 `backend/eeg_patterns`（排除 `__pycache__`、`.pyc`），並以自動化測試檢查資源清單。

## 1. 近 256 MiB 快照實測（per-job process）

以 `backend/eeg_patterns/spike_validate.py` 對真實 sidecar subprocess 執行（`iterations=0`、`heavySvdSize=0`，只驗證 snapshot 建立與 process 生命週期）：

| 指標 | 實測值 |
|---|---:|
| EDF 檔案大小 | 134,234,368 bytes |
| channels / samples / duration | 64 / 1,048,576 / 8,192 秒 @128 Hz |
| snapshot bytes | **268,435,456 bytes（256.0 MiB）** |
| snapshotAcquire | **927.597 ms** |
| client 全程（含 spawn + IPC） | **1,062.164 ms** |
| spawn + IPC 額外開銷 | **134.565 ms** |
| sidecar load metadata | 197.751 ms |
| blockChannels | **2** |
| temporary buffer 估算 | **41,943,040 bytes（40.0 MiB）**（預算 67,108,864 bytes／64.0 MiB） |
| worker peak RSS | **406,994,944 bytes（388.1 MiB）** |
| parent（sidecar）peak RSS | **63,848,448 bytes（60.9 MiB）** |
| 合併 parent + worker peak | 約 470,843,392 bytes（449.0 MiB） |

結論：snapshot 恰好等於 256 MiB 上限仍可成功建立；worker RSS 大於 snapshot 本身約 132 MiB，包含 Python/MNE 基底與讀取／轉換暫存，證實「256 MiB 是 snapshot 上限、不是程序總記憶體上限」；報告與設計分開記錄 parent RSS、worker RSS、snapshot、temporary buffer 與 peak RSS。超過 snapshot 上限仍由 `PATTERN_INPUT_TOO_LARGE` 拒絕且不配置；暫存預算以 `blockChannels` 與 64 MiB clamp 控管。

## 2. 最壞候選 payload JSON 序列化

- 建構 6 kinds × Top-N 50 candidates（每筆含 12 個 features、qualityWarnings、artifactEvidence、channels 等）的 worst-case payload：
  - 序列化大小：**146,004 bytes（0.1392 MiB）**
  - `encode_worker_message()` 時間：**1.429 ms**
  - 上限：**4,194,304 bytes（4 MiB）**，遠低於上限
  - 超限測試：>4 MiB payload 會回 `PATTERN_RESPONSE_TOO_LARGE`，不靜默截斷
- Process protocol 已改為 JSON bytes，無 pickle；worker 只回傳 Top-N 與 totalCount 等 metadata（正式 detector 亦須遵守；不得傳 Top-N 前全部候選或 raw 陣列）。

## 3. Crash／Cancel／Restart／Snapshot failure／Orphan 測試

新增並通過於 `backend/tests/test_eeg_pattern_spike.py`（**13 passed**）：

- **Process worker crash recovery**：對 worker 送 SIGKILL → 目前搜尋回 `PATTERN_WORKER_CRASHED`、active job 清除；下一次搜尋成功建立新 process 完成。
- **Process cancel／restart**：長搜尋 cancel ACK accepted → 回應 cancelled；舊 child 確認消失；下一次 process 搜尋成功完成。
- **Sidecar SIGKILL orphan cleanup**：對 sidecar 送 SIGKILL 後，spawn worker 透過 parent-death pipe EOF watcher 於 **3.9 ms** 實測消失（測試容忍值 5 秒），無 orphan 殘留。
- **Snapshot 建立失敗**：載入後刪除檔案再搜尋 → 回 `SNAPSHOT_FAILED`、sidecar 仍存活，下一次有效檔案搜尋成功。
- **Payload 上限／JSON**：worst-case 6×50 payload 在 4 MiB 內且可 round-trip；超限回 `PATTERN_RESPONSE_TOO_LARGE`。
- **Packaged resource 清單自動檢查**：`electron-builder.yml` extraResources 包含 `backend/eeg_patterns` 且排除 pycache／pyc（pytest 檢查通過）。
- **Busy／stale／cancel unknown**：`PATTERN_SEARCH_BUSY`、未知 `searchId` cancel 回 accepted=false／not_found、缺 searchId 回 BAD_REQUEST。

## 4. macOS 打包版 spawn smoke

- `npm run package` 成功（typecheck、electron-vite build、electron-builder --dir 全部通過）。
- 打包後 `dist/mac-arm64/MIA Workstation.app/Contents/Resources/backend/` 包含 `eeg_service.py` 與 `eeg_patterns/`（`spike.py`、`spike_benchmark.py`、`spike_validate.py`、報告；無 `__pycache__`）。
- 以 workspace `.venv/bin/python` 直接啟動 packaged `Resources/backend/eeg_service.py`：
  - ping ok、load fixture ok
  - `spike_detect` per-job process：mode process、status completed（4ch fixture，259.6 ms）
  - `spike_cancel` ACK accepted → cancelled
  - 取消後再啟動 `spike_detect` 成功 completed
- 注意：Spike package 內含實驗性 `eeg_patterns`；正式 2.2 完成時須依 G13 刪除 spike.py／spike_benchmark.py／spike_validate.py，保留報告與正式 `eeg_patterns` 模組，並重做 packaged smoke。

## 5. Regression 與目前狀態

- `backend/tests/test_eeg_pattern_spike.py`：**13 passed**（spike 階段）
- 既有 `tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts`：**15 passed**
- `npm run package`：**通過**
- 尚未實作（屬正式 2.2 範圍，不在本次 spike 實作）：正式 worker controller／正式 detect_patterns 契約、shared contract／IPC／preload／renderer、fingerprint 外部修改 during-search（G8）、正式 2.2 G1–G13 全數驗收與 spike 退場（G13）。本次補測只為 spike 層級的四項前置驗證與 crash／cancel／restart 證據；正式 2.2 任務（2.2、2.3）仍保持未完成，不得據此進入正式 detector（2.4+）。

## 6. 正式 Phase 1A 2.2 Worker Controller 驗收（2026-12-22 後續完成）

正式實作已建立於 `backend/eeg_patterns/`（`contracts.py`、`snapshot.py`、`worker.py`、`controller.py`），sidecar 正式命令為 `detect_patterns`／`cancel_search`；spike 程式碼與測試已依 G13 刪除，歷史報告保留。正式 worker 尚無 detector，`results` 為六個 kind 的空 group，待 2.6+ 填入。

- 正式測試：`backend/tests/test_eeg_pattern_worker.py` **11 passed**
- 既有 integration regression：`tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts` **15 passed**
- 正式 worker 模式：per-job process（`mode: "per-job-process"`）；persistent 未實作、thread 不採用。
- 記憶體准入：spawn 前估算 `snapshotBytes + transientBudget + workerBase(96 MiB) + parentBase(64 MiB) + safety(64 MiB) + loadedCache`；`MIA_PATTERN_AVAILABLE_MEMORY_BYTES` 可由環境覆寫供測試；不足回傳 `PATTERN_MEMORY_INSUFFICIENT` 含 `estimatedRequiredBytes`／`availableBytes`／`snapshotBytes`／`transientBudgetBytes`，測試確認不 spawn worker。
- 正式 G4／G6 近上限量測（64ch × 1,048,576 samples @128Hz、snapshot 268,435,456 bytes）：
  - process search elapsed：**1,073.680 ms**；snapshotAcquire：約 978 ms
  - idle signal（N=50）：p50 **7.274 ms**、p95 **8.217 ms**、max 8.349 ms
  - 搜尋中 signal（N=130）：p50 **8.091 ms**、**p95 9.182 ms**、max 19.742 ms（≤200 ms 通過）
  - snapshot：268,435,456 bytes、blockChannels=2、estimatedTransientBytes=41,943,040、transientBudget=67,108,864
  - worker peak RSS：**406,929,408 bytes（388.1 MiB）**；parent peak RSS：**65,175,552 bytes（62.2 MiB）**；合計約 450.3 MiB
  - admission：checked=true，available≈26.72 GB，estimatedRequiredBytes=545,259,520（520 MiB）
- G1–G7、G9–G12 通過證據：
  - G1 per-job process 模式（正式測試斷言 mode）
  - G2 worker SIGKILL → `PATTERN_WORKER_CRASHED`，下一次搜尋重建成功
  - G3 cancel ACK accepted→cancelled、舊 child 消失、重啟成功；busy 回 `PATTERN_SEARCH_BUSY`
  - G4 signal p95 9.182 ms ≤200 ms（N=130）
  - G5 完成／取消／錯誤／超限均清理 active job 與資源（正式測試）
  - G6 near-cap memory／admission／loaded cache 估算與多檔估算測試；超限 `PATTERN_INPUT_TOO_LARGE`
  - G7 JSON-only（無 pickle）、Top-N+totalCount only、worst-case 6×50 payload ≤4 MiB、超限 `PATTERN_RESPONSE_TOO_LARGE`
  - G9 snapshot 建立失敗 → `SNAPSHOT_FAILED`，下一次有效檔案搜尋成功
  - G10 sidecar SIGKILL orphan 測試重複 5 次，皆在 5 秒容忍值內退出（測試通過）
  - G11 既有 EEG integration 15 passed
  - G12 `electron-builder.yml` extraResources 含 `backend/eeg_patterns` 自動檢查通過；已執行 `npm run install:mac` 完整安裝流程（build、DMG/ZIP、簽章驗證、複製到 `/Applications`），並從 `/Applications/MIA Workstation.app/Contents/Resources/backend/eeg_service.py` 實測 packaged sidecar：ping／load ok、`detect_patterns` completed（per-job-process）、cancel ACK→cancelled、restart completed；resources 僅含正式 `eeg_patterns` 模組與兩份報告，無 spike 檔。
  - G13 spike 退場：`spike.py`、`spike_benchmark.py`、`spike_validate.py`、`test_eeg_pattern_spike.py` 與 spike hook 已刪除；只保留兩份報告。
- 尚未完成、依規格不屬 2.2 完成條件：
  - **G8**：搜尋期間外部檔案修改失效（已於 2026-12-22 2.5 完成），隨 fingerprint 任務驗收；正式 detector 開始前仍必須通過（現已通過）。
  - **G14**：第一個 priority detector 完成後以近 256 MiB 合成檔量測偵測期峰值記憶體（初始 worker peak RSS ≤512 MiB，parent 另計）；未通過不得進 2.9 其餘 detector。
  - Shared contract／IPC／preload／renderer 尚未修改；正式 detector 尚未開始。

## 7. 正式 Phase 1A 2.5 Fingerprint／Cache 與 G8 驗收（2026-12-22 後續完成）

- 新增 `backend/eeg_patterns/fingerprint.py`；`EegService` 整合 stat fingerprint、背景 streaming SHA-256、`loadGeneration`、搜尋快取 re-key／失效、`eeg_pattern_event`（`fingerprint_upgraded`、`fingerprint_hash_failed`、`file_changed`）、`get_file_fingerprint` 後端查詢。
- 搜尋快取 key：`fileId|fingerprintKey|algorithmVersion|canonical(detectorVersions)|parametersHash`；相同內容重複搜尋回 `cacheHit: true`（更新 `searchId`、`cachedSearchId`）且不 spawn worker。
- G8：`detect_patterns` 前檢查 stat，搜尋進行中 monitor 每輪檢查 stat；檔案被外部修改時 terminate worker、回 `PATTERN_FILE_CHANGED`、清 active job／loaded／pattern cache 並發 `file_changed` 事件；`_finish_job` 再檢查 fingerprint，不把舊世代結果寫入快取。
- 背景 hash 升級：以 `loadGeneration` + stat 守衛原子 re-key 快取並更新 result `dataFingerprint`；卸載／關閉／重新載入／stat 改變時取消或丟棄 hash，不留孤立快取。
- 測試：`backend/tests/test_eeg_pattern_worker.py` 16 passed（含 fingerprint 升級 re-key 不重跑、unload mid-hash、stat 變更 reload 清快取、G8 搜尋期間外部修改、fallback、cache key/失效）。
- 狀態：G1–G13 全部通過；G14 尚待第一個 detector 後量測；shared contract（2.6）仍待 PyTorch shared baseline 協調；正式 detector 尚未開始。

## 8. 正式 Phase 1A 2.7 Channel Quality／特徵抽取／Artifact Evidence（2026-12-22 後續完成）

- 新增 `backend/eeg_patterns/quality.py`；worker 在 snapshot 後執行特徵抽取與 Channel Quality，並將 `quality.channels`（含 per-channel features）、`quality.warnings`、`quality.settings`、`quality.artifactEvidence` 納入結果。
- 特徵：mean/std/RMS/min/max/peakToPeak/absMax、maxSlopeUvPerSample、zeroFraction、extremeFraction、0.5–4 Hz 低頻比、20–100 Hz 高頻比、50/60 Hz line ratio 與頻率。
- Channel Quality：
  - settings 記錄 `sfreq`、highpass/lowpass、notch、reference（raw）、unit（µV）、channel 單位／scale／gain 驗證資訊。
  - bad：non-eeg-channel、lead-off（peakToPeak ≤0.01 µV 或 zeroFraction≥0.9999）、gain-invalid（scale/cal/range 無效）、saturation-or-clipping（peakToPeak ≥5000 µV 或重複極值比例≥1% 且 peakToPeak≥500 µV）。
  - warning：low-variance（peakToPeak <1 µV）、unit-unverified、line-noise（line ratio ≥0.25）、high-frequency-noise（high-frequency ratio ≥0.45）、low-sampling-rate（<100 Hz）。
- Artifact Evidence：`eye_movement_like`（peakToPeak≥100 µV 且低頻比≥0.4）、`muscle_like`（高頻比≥0.45 且 rms≥5 µV）、`electrode_pop_like`（maxSlope≥50 µV/sample 且≥6× median slope）、`line_noise_like`（line ratio≥0.25）；每筆附 threshold evidence 與「僅為樣態證據，非確定偽影分類」註記，不直接成為 Quality 分類。提供 `evaluate_candidate_artifact_evidence(snapshot, context, onset_sec, duration_sec)` 供未來 candidate window 使用。
- 低電位資格：`assess_low_voltage_eligibility(quality, low_channels, duration_sec)` 僅計 good 通道，要求至少 2 個 good EEG 且低電位 good 通道數≥max(2, ceil(good 數×0.5))、duration≥0.5s；bad/warning 排除；無 good 通道／僅單一 good 通道／duration 不足皆不合格。
- 測試：`backend/tests/test_eeg_pattern_quality.py` 3 passed、`backend/tests/test_eeg_pattern_worker.py` 16 passed（合計 19 passed）；worker integration 斷言 quality.settings、64 channels schema、artifactEvidence 與 memory/fingerprint 仍通過。
- 狀態：2.7 完成；2.6 shared contract 仍需 shared baseline；2.8 第一個 detector + G14 尚未開始。

## 9. 正式 Phase 1A 2.8 第一個 detector（Spike／Sharp Wave）與 G14 驗收（2026-12-22 後續完成）

- 新增 `backend/eeg_patterns/spike_sharp.py`：per-channel 記憶體受控啟發式 detector；使用 0.5 秒移動平均背景、robust MAD/sigma、峰值門檻 `max(20 µV, 6×sigma)`、slope 門檻、20% 波形寬度量測 duration、20–70 ms spike 與 70–200 ms sharp_wave 分類；排除 bad 通道、warning 通道參與但降分並帶 qualityWarnings、單通道候選降分並標 `single-channel-support`；跨通道 ±0.12 s 聚合 channels，候選依 score 排序並套用 topN；artifactEvidence 只帶入既有證據 tag，不作硬分類。
- Worker 整合：snapshot → Channel Quality/features → artifact evidence → `detect_spike_sharp` → 結果 `results` 中 `spike_sharp` group 填入 candidates（其餘五個 detector 仍為空 group）；`detectorVersions.spike_sharp = "spike_sharp-1.0.0"`。
- 測試：`backend/tests/test_eeg_pattern_spike_sharp.py` 3 passed；連同 quality/worker tests 共 **22 passed**；覆蓋多通道群組 vs 單通道降分、sharp wave、純噪音負例、bad channel 排除、warning 通道降分／警告、artifact evidence 附加、topN truncated。
- G14 正式 near-cap 驗收（64ch × 1,048,576 samples @128 Hz；非零 8/12 Hz 正弦使全部 64 通道 good，detector 實際執行所有通道）：
  - snapshot bytes：268,435,456（256 MiB）
  - blockChannels=2、estimatedTransientBytes=41,943,040（40 MiB，budget 64 MiB）
  - parent peak RSS：**68,960,256 bytes（65.8 MiB）**
  - worker peak RSS：**455,229,440 bytes（434.1 MiB）** ≤ 512 MiB 預算
  - 合計約 499.9 MiB；client elapsed 3,867 ms；worker total 3,732 ms；spike_sharp totalCount 0（未對純 8/12 Hz 正弦誤報）
  - detector intermediate／quality working buffers：包含於 worker peak RSS（相對 snapshot-only 388.1 MiB 增加約 46 MiB；per-channel streaming，未建立整份 64ch float64 副本）
- 狀態：G14 通過；2.9 其餘 detector 可開始。2.6 shared contract 仍待 shared baseline；2.9 尚未開始。

## 10. 正式 Phase 1A 2.9 其餘五個 detector（2026-12-22 後續完成）

- 新增 `backend/eeg_patterns/detectors.py`，完成其餘五個 candidate detector（不新增三相波）：
  - `focal_delta`（priority）：2 秒 epoch、0.5–4 Hz Delta 比例≥0.45 且高於 peer median ≥0.20；持續≥2 秒；輸出 peerAsymmetry、deltaRatio、bandHz、threshold、peakAmplitudeUv（µV）。
  - `generalized_slow`（priority）：2 秒 epoch、多數通道（≥50%）Delta 比例≥0.45；輸出 medianDeltaRatio、channelCoverage、bandHz、threshold；與 `focal_delta` 分開 kind 回傳。
  - `low_voltage_flat`（priority）：0.5 秒 window、RMS<5 µV；**僅使用 good 通道**，需≥max(2, ceil(good 數×0.5)) 個 sustained low channels 且 duration≥0.5 秒；以通道交集維持空間一致性，排除 bad／warning；輸出門檻、duration、參與通道、濾波／參考／unit 資訊；無 good 通道或僅單一 good 通道時結果 quality.warnings 加入 `low-voltage-flat:` 提示。
  - `spike_wave_3hz`（experimental）：以 `spike_sharp` 的 spike candidates 聚合 2.5–4 Hz（gap 0.20–0.45 秒）、至少 3 個 complex、跨通道同步、雙側名稱近似（odd/even 末位數字）、棘波後 0.04–0.28 秒慢波≥15 µV；輸出 observedFrequencyHz、complexCount、slowWaveSupportComplexes、bilateralCandidate、frequencyRangeHz。
  - `burst_suppression`（experimental）：0.5 秒 frame、以可用通道滾動 median RMS 串流分段（不保留整份 frames 陣列），burst≥20 µV、suppression≤5 µV；需≥2 burst 與≥2 suppression 交替且相鄰；輸出 suppressionRatio、suppressionDurationSec、burstPeakRmsUv、suppressionMeanRmsUv、門檻與 frameSeconds。
- 所有 detector 共用規則：bad 通道一律排除；warning 通道（低電位除外）可參與但分數降 0.1 並附 `qualityWarnings`；候選輸出完整契約欄位（id、kind、maturity、onsetSec、durationSec、channels、peakChannel、peakTimeSec、peakAmplitudeUv、score、features、qualityWarnings、artifactEvidence）；每個 detector 自行套用 topN 與 totalCount／returnedCount／truncated；以分 epoch／分 window／逐 frame 串流處理，無整份大型中間副本。
- 契約與參數：`DETECTOR_VERSIONS` 六種 kind 皆為 `<kind>-1.0.0`（無 placeholder）；`pattern_parameters()` 新增 `quality` 與 `detectors` 門檻子樹（含各 kind 初始參數）並納入 `parametersHash`；worker 回傳 `parametersHash` 與 result parameters 一致。
- Worker 整合：六個 groups 皆填入 detector 結果（仍依 `PATTERN_KINDS` 順序）；`spike_sharp` 內部先以 top≥200 偵測供 `spike_wave_3hz` 使用再截回要求 topN；`timingMs.workload` 改為實際品質＋detector 工作量；加入 `low_voltage_support_warnings` 至 quality.warnings。
- 測試：新增 `backend/tests/test_eeg_pattern_detectors.py` **6 passed**：
  - focal delta 合成正例（C3 2.5 Hz 4 秒）、均勻背景負例、bad 通道排除、generalized 不重複觸發、warning 降分與 qualityWarnings；
  - generalized slow 合成正例（4 通道同步 2.5 Hz 4 秒）、均勻背景負例、不與 focal delta 合併；
  - low-voltage 正例（4 good 通道中 A/B 低電位 4 秒）、lead-off bad 不觸發、單一 low good 不足、warning 通道不計入、無 good／單一 good 的 quality warning；
  - 3 Hz spike-wave 合成正例（4 通道雙側 spike+slow、約 3 Hz）、無 slow wave、單側、2 Hz 負例；
  - burst-suppression 合成正例（B/S/B/S，2 bursts+2 suppressions）、持續低振幅、持續高振幅、單一 burst 負例；
  - detectorVersions 與 parameters 曝光檢查。
- 連同既有 pattern tests：`test_eeg_pattern_quality.py` 3 + `test_eeg_pattern_spike_sharp.py` 3 + `test_eeg_pattern_worker.py` 16 + `test_eeg_pattern_detectors.py` 6 = **28 passed**；`tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts` **15 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。
- G14 追加近上限全 detector 量測（同 64ch × 1,048,576 samples @128 Hz、8/12 Hz 正弦、64 通道 good）：
  - worker peak RSS：**456,212,480 bytes（435.1 MiB）** ≤512 MiB；parent peak RSS：**68,681,728 bytes（65.5 MiB）**
  - snapshot 268,435,456 bytes、blockChannels=2、estimatedTransientBytes 41,943,040 bytes
  - worker total 5,620.281 ms（snapshotAcquire 907.474 ms、workload 4,712.806 ms）；client elapsed 5,760.212 ms
  - 六個 detector totalCount 皆為 0（未對純 8/12 Hz 正弦誤報）；G14 維持通過。
- 狀態：2.9 完成；下一個 backend 任務為 2.10 Candidate Ranking & Dedupe（NMS 尚未實作）；2.6 shared contract 仍待 PyTorch shared baseline 協調。

## 11. 正式 Phase 1A 2.10 Candidate Ranking & Dedupe（2026-12-22 後續完成）

- 新增 `backend/eeg_patterns/ranking.py`：
  - 同 kind NMS、不同 kind 絕不合併；`spike_sharp` 為 point-like（`|onset1-onset2| ≤ 0.10 s` 且 channel overlap ratio ≥0.5 或 `peakChannel` 相同）；其餘五種 kind 為 interval-like（time overlap ratio ≥0.5 且 channel overlap ratio ≥0.5）。
  - 合併結果：`onset=min`、`end=max`、`duration=end-onset`、`channels` 聯集排序、`score` 維持最高分候選；peak 欄位與 `features` 取最高分候選；`qualityWarnings`／`artifactEvidence` 取聯集排序；不修改輸入候選物件。
  - 排序：`score` 降冪 → `onsetSec` 升冪 → kind → `peakChannel` → 原始候選順序（穩定識別）；Top-N 預設 50，`totalCount` 為去重後全部候選數，`returnedCount=min(totalCount,topN)`、`truncated=totalCount>returnedCount`；最終候選重新編號 `<kind>-1..N`。
  - NMS 參數：`pointLikeMaxOnsetDiffSec=0.10`、`timeOverlapRatio=0.5`、`channelOverlapRatio=0.5`、point/interval kind 清單；`nms_parameters()` 納入 `pattern_parameters()` 的 `nms` 子樹與 `parametersHash`。
- Detector／worker 整合：六個 detector 支援 `top_n=None`（不預先截斷）以便完整去重；worker 以所有候選送入 `rank_and_dedupe_groups` 後才套 Top-N；`spike_wave_3hz` 使用完整 `spike_sharp` 候選；移除 worker 內部預先 topN 截斷邏輯。
- 測試：新增 `backend/tests/test_eeg_pattern_ranking.py` **6 passed**，覆蓋 point-like 合併欄位／0.10 邊界／channel overlap／同 peakChannel 例外／不應合併、interval-like time/channel overlap／transitive merge、不同 kind 不合併、排序 tie-break／Top-N 截斷／重複執行穩定與輸入不變、NMS 參數曝光與 hash 變化。
- 連同既有 pattern tests：quality 3 + spike_sharp 3 + detectors 6 + ranking 6 + worker 16 = **34 passed**；`tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts` **15 passed**；`openspec validate add-eeg-pattern-search --strict` 通過。
- worker 契約測試同步驗證六組 candidates 分數遞減、IDs 連續、`parametersHash` 與 `parameters`（含 quality／detectors／nms）一致。
- 狀態：2.10 完成；下一個 backend 任務為 2.11 合成測試／float32 精度與效能基準報告；2.6 shared contract 仍待 shared baseline；2.12 於 Phase 1A 結束時執行。G14 既有通過紀錄維持有效。

## 12. 正式 Phase 1A 2.11 合成測試／float32 精度與效能基準（2026-12-22 後續完成）

- 新增 `backend/eeg_patterns/phase1a_benchmark.py`：可重現腳本，量測環境／fixture fingerprint、每 kind 時間、parent／worker RSS、snapshot／transient、搜尋中 signal（nearest-rank p95；不足 50 會清除快取重跑）、取消 ACK／停止延遲、fingerprint／cache probe，以及六種 kind 的 float32 vs float64 精度比較。
- 新增 `backend/eeg_patterns/PHASE_1A_2_11_BENCHMARK_REPORT.md`：完整記錄環境（Apple M1 Max／MacBookPro18,2、64 GiB、macOS 27.3 build 26C62、AC Power、Python 3.11.18、MNE 1.13.2、NumPy 2.4.6、SciPy 1.17.1）、fixture（`S001R04.edf`、2,596,896 bytes、SHA-256 `3d161f88...ac693d`、64ch、160 Hz、20,000 samples、125 s）、量測協定、所有結果與限制。
- 新增 `backend/tests/test_eeg_pattern_precision.py` 2 passed：六種合成 fixture 的 float32 快照與 float64 參考比較，候選數量／通道／peak channel／排序 IDs／quality 狀態全一致；時間 ≤0.02 s、score ≤0.05、peak amplitude ≤5% 定義容差內（本次最大差異 0.0）；NMS duplicate merge 與 Top-N=2 截斷一致。
- 測試合計：quality 3 + spike_sharp 3 + detectors 6 + ranking 6 + precision 2 + worker 16 = **36 passed**；既有 integration **15 passed**；`npm run typecheck` 通過；`openspec validate add-eeg-pattern-search --strict` 通過。Worker 測試補強完成搜尋／取消後 child process 已終止與回收（資源釋放）斷言。
- 效能（S001R04，per-job-process）：client 392.587 ms、worker total 242.702 ms（snapshot 126.531 ms、workload 116.171 ms）；每 kind 中位數 spike_sharp 59.209、focal_delta 9.328、generalized_slow 8.555、low_voltage_flat 8.661、spike_wave_3hz 0.032（重用 spike 候選）、burst_suppression 7.570、quality 21.941、ranking 0.331 ms；snapshot 5,120,000 bytes（4.883 MiB）、transient 800,000 bytes（0.763 MiB）、worker peak RSS 70.812 MiB、parent 67.875 MiB；search 中 signal p95 **8.405 ms ≤200 ms**（N=50；idle p95 7.974 ms）；cancel ACK p95 0.321 ms、停止 p95 27.245 ms（5/5 cancelled）；cache probe cacheHit true 8.201 ms。
- 狀態：2.11 完成；Phase 1A 後端實作與報告完成。2.6 shared contract 仍待 PyTorch shared files baseline；2.12 Phase 1D 拆分決策於 Phase 1A 結束時執行。
