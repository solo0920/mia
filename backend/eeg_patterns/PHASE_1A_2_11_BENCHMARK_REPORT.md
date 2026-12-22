# Phase 1A 2.11 合成測試、float32 精度比較與效能基準報告

- 日期：2026-12-22
- 範圍：`backend/eeg_patterns/`（backend-only；未修改 shared contract、IPC、preload、renderer）
- 狀態：完成；Phase 1A 後端 detector／ranking／fingerprint／worker／benchmark 全部可重現
- 重現腳本：`backend/eeg_patterns/phase1a_benchmark.py`
- 注意：以下所有結果皆為候選搜尋與效能／樣態觀察，不是臨床診斷或標註資料準確度驗證；`S001R04` 僅作效能與偽影觀察，不列入 Phase 1D 準確度結論。

## 1. 環境與 fixture

### 受測環境

| 欄位 | 實測值 |
|---|---|
| 機器 | Apple M1 Max（MacBookPro18,2） |
| 架構 | Apple Silicon / arm64 |
| RAM | 64.0 GiB（68,719,476,736 bytes） |
| OS | macOS 27.3（build 26C62） |
| 電源模式 | AC Power |
| Python | 3.11.18 |
| MNE | 1.13.2 |
| NumPy | 2.4.6 |
| SciPy | 1.17.1 |
| Worker 模式 | `per-job-process`；persistent 未啟用（per-job 已通過 G1／G4／G14 且無性能需求） |
| algorithmVersion | `2.2.0-worker` |
| detectorVersions | `spike_sharp-1.0.0`、`focal_delta-1.0.0`、`generalized_slow-1.0.0`、`low_voltage_flat-1.0.0`、`spike_wave_3hz-1.0.0`、`burst_suppression-1.0.0` |
| parametersHash | `690843238839e0c982ec7fe3c635efe992e356b8980053c654503f30fd077e06` |

### Fixture

| 欄位 | 值 |
|---|---|
| 名稱／路徑 | `S001R04.edf` / `var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf` |
| 大小 | 2,596,896 bytes |
| SHA-256 | `3d161f88e1c00632585287d2ce584c2bc0f08862438eb255ea8723e00fac693d` |
| 格式 | EDF |
| 通道數 | 64 |
| 取樣率 | 160 Hz |
| 樣本數 | 20,000 |
| 時長 | 125 秒 |
| 載入 fingerprint | 起始 `stat-fallback`（sha256=null）→ 背景升級 `sha256`，loadGeneration=1 |
| 用途 | 僅效能、async／cancel、指紋與偽影樣態觀察；不作準確度驗證 |

## 2. 重現方式

```bash
.venv/bin/python backend/eeg_patterns/phase1a_benchmark.py \
  --fixture var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf \
  --json-out /tmp/phase1a-benchmark.json

.venv/bin/pytest -q backend/tests/test_eeg_pattern_quality.py \
  backend/tests/test_eeg_pattern_spike_sharp.py \
  backend/tests/test_eeg_pattern_detectors.py \
  backend/tests/test_eeg_pattern_ranking.py \
  backend/tests/test_eeg_pattern_precision.py \
  backend/tests/test_eeg_pattern_worker.py

npx vitest run tests/integration/eeg-engine.test.ts tests/integration/eeg-ipc.test.ts
npm run typecheck
```

量測協定：

- 以真正 sidecar subprocess 載入 fixture，等待背景指紋升級為 SHA-256。
- Idle baseline：closed-loop 連續 50 次固定 `signal` 請求（同檔、4 channels、`t0=0`、`t1=10`、`widthPx=800`）。
- 搜尋中 signal：`detect_patterns` 全六種 pattern、`topN=50`，同時 closed-loop 送出相同 `signal` 請求直到搜尋完成；p95 使用 nearest-rank。若單次搜尋樣本不足 50，腳本會卸載／重新載入清除快取後重跑並分次記錄（本次單次即取得 N=50）。
- 取消：`detect_patterns` 送出後 10 ms 送出 `cancel_search`，重複 5 次；分開量測 ACK 延遲與從送出取消到收到 `cancelled` 回應的停止延遲。
- 每 kind 時間：對同一 fixture 以 `acquire_snapshot` 建立 float32 snapshot 後，直接量測 quality、各 detector、ranking 共 3 passes，取中位數；worker 搜尋總時間另由 sidecar 回應取得。
- 精度：`backend/eeg_patterns/phase1a_benchmark.py` 的 `measure_float32_precision()` 產生六種 kind 的合成 float64 基準，再分別轉成 float32 與 float64 快照比較。

## 3. 合成測試與 float32／float64 精度

### 測試覆蓋

| 測試檔 | 通過數 | 覆蓋 |
|---|---:|---|
| `backend/tests/test_eeg_pattern_quality.py` | 3 | lead-off／飽和／warning、artifact evidence 只作證據、低電位多通道與 duration 資格 |
| `backend/tests/test_eeg_pattern_spike_sharp.py` | 3 | 棘波／尖波正負例、跨通道分組、單通道降分、bad／warning 通道、artifact evidence |
| `backend/tests/test_eeg_pattern_detectors.py` | 6 | 其餘五種 kind 正負例、maturity、欄位、低電位 good-only、無交替結構、參數曝光 |
| `backend/tests/test_eeg_pattern_ranking.py` | 6 | 同 kind NMS、不同 kind 不合併、Top-N、tie-break、重複執行穩定、參數 hash |
| `backend/tests/test_eeg_pattern_precision.py` | 2 | 六種 kind float32 vs float64、NMS duplicate merge、Top-N 截斷一致 |
| `backend/tests/test_eeg_pattern_worker.py` | 16 | fingerprint 升級／cache re-key／G8、busy／cancel／restart、worker crash、SIGKILL orphan、snapshot failure、admission、payload 上限、完成／取消後 worker 與資源釋放、搜尋中 signal |
| 合計 | **36 passed** | 既有 EEG integration 另 **15 passed**；`npm run typecheck` 通過 |

### float32 快照 vs float64 參考

定義容差：

- 候選時間（`onsetSec`／`durationSec`／`peakTimeSec`）絕對誤差 ≤ **0.02 s**
- `score` 絕對誤差 ≤ **0.05**
- `peakAmplitudeUv` 相對誤差 ≤ **5%** 或絕對誤差 ≤ 0.001 µV
- 候選數量、通道集合、peak channel、排序 IDs、quality status／reasons 需完全一致

實測（六種合成 fixture）：

| Kind | 正例候選數 | 數量一致 | 通道／peak channel 一致 | 時間／score／peak 最大差異 | Quality 狀態一致 |
|---|---:|---|---|---|---|
| `spike_sharp` | 3 | ✓ | ✓ | 0.0 s / 0.0 / 0.0 | ✓ |
| `focal_delta` | 1 | ✓ | ✓ | 0.0 s / 0.0 / 0.0 | ✓ |
| `generalized_slow` | 1 | ✓ | ✓ | 0.0 s / 0.0 / 0.0 | ✓ |
| `low_voltage_flat` | 1 | ✓ | ✓ | 0.0 s / 0.0 / 0.0 | ✓ |
| `spike_wave_3hz` | 1 | ✓ | ✓ | 0.0 s / 0.0 / 0.0 | ✓ |
| `burst_suppression` | 1 | ✓ | ✓ | 0.0 s / 0.0 / 0.0 | ✓ |

- 將每個 kind 注入一個 jitter 的重複候選後，六種 kind 的 NMS 都以相同數量合併 float32／float64 候選。
- Top-N=2 時 `spike_sharp` 兩者皆 `truncated: true`、`returnedCount: 2`；其餘總數 1 的 kind 兩者皆 `truncated: false`、`returnedCount: 1`。
- 結果：`allWithinTolerance: true`；偵測快照僅使用 float32 µV，renderer `signal` 波形查詢仍使用原本 float64 路徑，未受影響。

## 4. 效能基準結果（S001R04）

### 完整搜尋與記憶體

| 欄位 | 實測值 |
|---|---|
| Worker 模式 | `per-job-process` |
| 搜尋狀態 | `completed` |
| Client 端搜尋耗時（含 spawn + IPC） | 392.587 ms |
| Worker `timingMs.total` | 242.702 ms |
| Worker `timingMs.snapshotAcquire` | 126.531 ms |
| Worker `timingMs.workload` | 116.171 ms |
| Snapshot | float32、64 × 20,000 = **5,120,000 bytes（4.883 MiB）** |
| `blockChannels` | 2 |
| Estimated transient bytes | 800,000 bytes（0.763 MiB）；budget 67,108,864 bytes（64 MiB） |
| Loaded cache estimate | 0 bytes |
| Worker peak RSS | **74,252,288 bytes（70.812 MiB）** |
| Parent（sidecar）peak RSS | **71,172,096 bytes（67.875 MiB）** |
| Parent + worker peak RSS | 145,424,384 bytes（約 138.69 MiB） |
| 記憶體准入 | available 26,653,147,136 bytes（約 24.82 GiB）；estimatedRequired 240,801,024 bytes（約 229.65 MiB）；checked=true |
| Quality 摘要 | 64 channels：63 good、1 warning、0 bad；warnings=1；artifactEvidence=2 |
| Groups（totalCount／returnedCount／truncated） | spike_sharp 23/23/false；focal_delta 14/14/false；generalized_slow 2/2/false；low_voltage_flat 1/1/false；spike_wave_3hz 0/0/false；burst_suppression 0/0/false |

註：`S001R04` 的 23 筆 spike_sharp、14 筆 focal_delta 等僅為候選搜尋輸出與效能／樣態觀察，不代表臨床正確性。

### 每 kind 搜尋時間（3 passes 中位數）

| 階段 | 時間（ms） |
|---|---:|
| Snapshot 取得（直接量測，另計） | 120.362 |
| Quality / features / artifact evidence | 21.941 |
| `spike_sharp` | 59.209 |
| `focal_delta` | 9.328 |
| `generalized_slow` | 8.555 |
| `low_voltage_flat` | 8.661 |
| `spike_wave_3hz` | 0.032（重用 `spike_sharp` 候選，主要成本已計於 `spike_sharp`） |
| `burst_suppression` | 7.570 |
| Ranking / NMS / Top-N | 0.331 |
| Detector + quality + ranking 合計 | 115.627 |

Worker 實測 `workload` 116.171 ms 與直接量測合計 115.627 ms 相符（差異為量測與巡查開銷）。

### 搜尋中 `signal` 延遲

| 情境 | N | p50（ms） | p95（ms） | max（ms） | min（ms） | mean（ms） |
|---|---:|---:|---:|---:|---:|---:|
| Idle baseline（closed-loop） | 50 | 7.219 | 7.974 | 8.561 | 7.005 | 7.348 |
| 搜尋期間（closed-loop，單次搜尋） | 50 | 7.518 | **8.405** | 20.889 | 7.041 | 7.851 |

- 門檻：搜尋中 `signal` p95 ≤ **200 ms** → 8.405 ms，**通過**。
- 單次搜尋期間已收集 N=50，無需清除快取重跑累積；trial 記錄：searchElapsedMs 392.587、signalSamples 50。

### 取消 ACK 與停止延遲（5 trials）

| 指標 | p50 | p95 | max | 備註 |
|---|---:|---:|---:|---|
| Cancel ACK latency | 0.229 ms | 0.321 ms | 0.321 ms | 5/5 `accepted: true` |
| Stop latency（送出取消 → `cancelled` 回應） | 16.515 ms | 27.245 ms | 27.245 ms | 5/5 status `cancelled`、`detectOk: true` |
| Worker 自報 `cancel.stopMs` | 15.953 ms | 16.382 ms | 16.382 ms | 5 trials 範圍 15.540–16.382 ms |

- 取消在送出 `detect_patterns` 後 10 ms 觸發，觀察階段為 `queued`（worker 生命週期啟動中）；控制器 terminate／reap 後才回傳取消結果，下一搜尋可重建。

### 指紋升級與快取

- 載入初始：`source: stat-fallback`、`sha256: null`、`sizeBytes: 2,596,896`、`mtimeMs: 1797726747387`。
- 背景升級後：`source: sha256`、`sha256: 3d161f88...ac693d`、`pendingHash: false`、`loadGeneration: 1`。
- 相同內容重複搜尋（cache probe）：`cacheHit: true`、`cachedSearchId: phase1a-bench-0`、耗時 **8.201 ms**，未重新 spawn worker。

### Near-cap 參考（G14，承接 2.9 量測）

- 合成 64ch × 1,048,576 samples @128 Hz（snapshot 256 MiB、blockChannels=2、transient 估算 40 MiB）全 64 通道 good：
  - worker peak RSS **435.1 MiB ≤512 MiB**；parent peak RSS 65.5 MiB
  - worker total 5,620 ms（snapshotAcquire 907 ms、workload 4,713 ms）
  - 六種 detector 對純 8/12 Hz 正弦 totalCount 皆為 0（無誤報）
- 詳見 `backend/eeg_patterns/PHASE_1A_2_2_PREREQ_VALIDATION.md` §10；G14 通過紀錄維持有效。

## 5. 結論與限制

1. Phase 1A 六種 detector、NMS／ranking／Top-N、低電位品質閘門、fingerprint／cache、async／cancel、worker crash／orphan／snapshot failure 與資源釋放皆有可重現的自動化測試，合計 **36 passed**，既有 EEG integration **15 passed**，typecheck 通過。
2. float32 偵測快照與 float64 參考在六種合成 pattern 上，候選數量、通道、peak channel、排序、quality 狀態與時間／分數／振幅皆在定義容差內一致（本次輸出值最大差異為 0.0）。
3. 效能與資源門檻：搜尋中 `signal` p95 8.405 ms ≤200 ms；worker peak RSS 70.812 MiB、parent 67.875 MiB；snapshot 4.883 MiB、transient 估算 0.763 MiB；取消 ACK p95 0.321 ms、停止 p95 27.245 ms；near-cap worker peak RSS 435.1 MiB ≤512 MiB。
4. 正式 worker 維持 `per-job-process`，persistent 未啟用（無基準需求）；thread 不採用。
5. 限制：S001R04 不用於準確度驗證；Phase 1D 公開標註資料仍因無專責資料負責人與未取得授權，依 1.3 決策拆分為獨立研究驗證 change／backlog；本功能結果維持候選與實驗性標示，不輸出疾病診斷、腦死判定或臨床警示。
