# Phase 2 5.8 重疊分段搜尋效能報告

日期：2026-12-22

## 總結

- 大型檔案（float32 完整快照 281,608,192 bytes ≈ 268.56 MiB，超過 256 MiB 上限）以 **2.0 秒重疊分段**處理，共 2 段。
- 每段 snapshot 最大 **268,435,456 bytes（256 MiB）**，未超過上限。
- Worker peak RSS **457,113,600 bytes（435.94 MiB）≤ 512 MiB 預算**；parent peak RSS **70,516,736 bytes（67.25 MiB）**。
- 搜尋期間 signal latency（N=850）：p50 **8.247 ms**、p95 **9.454 ms**、max **29.94 ms**，遠低於 200 ms 門檻。
- 搜尋結果狀態 `completed`，六個 pattern group 均正常回傳（此合成噪音檔 totalCount 皆為 0）。

## 環境

| 項目 | 值 |
|---|---|
| 平台 | macOS 27.3（arm64，MacBookPro18,2） |
| CPU | Apple M1 Max |
| RAM | 64.0 GiB |
| 電源 | AC Power |
| Python | 3.11.18 |
| MNE | 1.13.2 |
| NumPy | 2.4.6 |
| SciPy | 1.17.1 |

## Fixture

- 名稱：`segmented_large.edf`（合成 64 channels × 128 Hz，檔案大小 140,820,736 bytes）
- SHA-256：`79ea3b0e2622b1e31a21c4ef883756d9dce075ad65560ea2292b7e2a00e049e8`
- 實際 samples：1,100,032（requested 1,100,000）
- 完整 float32 snapshot：281,608,192 bytes（268.56 MiB）

## 分段參數

| 參數 | 值 |
|---|---|
| mode | `overlapping-segments` |
| maxSnapshotBytes | 268,435,456 |
| segmentSamples | 1,048,576 |
| overlapSamples | 256 |
| overlapSeconds | 2.0 |
| stepSamples | 1,048,320 |
| segmentCount | 2 |
| processedSegments | 2 |

## 記憶體與時間

| 項目 | 值 |
|---|---|
| snapshot bytes（每段上限） | 268,435,456 |
| estimatedTransientBytes | 41,943,040 |
| loadedCacheEstimateBytes | 0 |
| estimatedRequiredBytes | 545,259,520 |
| admission.checked | true |
| availableBytes（量測時） | 24,700,796,928 |
| workerMaxRssBytes | 457,113,600（435.94 MiB） |
| parentMaxRssBytes | 70,516,736（67.25 MiB） |
| timing.total | 7,022.454 ms |
| timing.snapshotAcquire | 1,017.575 ms |
| timing.workload | 6,004.879 ms |
| searchElapsedMs（含 IPC / spawn） | 7,178.185 ms |

## 搜尋中 signal 延遲（nearest-rank）

| 階段 | N | p50 (ms) | p95 (ms) | max (ms) | mean (ms) |
|---|---:|---:|---:|---:|---:|
| Idle baseline | 50 | 8.132 | 8.526 | 9.309 | 8.165 |
| 搜尋進行中 | 850 | 8.247 | 9.454 | 29.940 | 8.444 |

## 重現方式

```bash
.venv/bin/python backend/eeg_patterns/phase2_segmented_benchmark.py \
  --json-out /tmp/phase2-segmented-benchmark.json
```

腳本會產生暫存大型 EDF（執行結束刪除）、啟動正式 sidecar 與 per-job worker process、量測 idle／搜尋中 signal 延遲並輸出 JSON。重疊分鐘級事件會由跨段 NMS 合併；分段補償由 `backend/tests/test_eeg_pattern_worker.py::test_large_file_uses_overlapping_segments_and_keeps_boundary_event` 驗證。
