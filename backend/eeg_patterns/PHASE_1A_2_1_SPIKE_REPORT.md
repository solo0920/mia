# Phase 1A 2.1 Spike Report（實驗性、可丟棄）

- 日期：2026-12-22
- 範圍：`backend/eeg_service.py`、`backend/eeg_patterns/`、`backend/tests/test_eeg_pattern_spike.py`（backend-only spike；**尚未實作任何 pattern detector**）
- 狀態：spike／benchmark 完成；未修改 shared contract、IPC、preload、renderer；未 commit、未 Apply。
- 警示：`backend/eeg_patterns/spike.py` 與 `spike_benchmark.py` 為 Phase 1A 2.1 的實驗性 scaffolding，正式 detector 實作時可直接丟棄或重寫。

## 受測環境與 fixture

- 機器：Apple M1 Max、64 GB RAM、macOS 27.3（arm64）
- Python 3.11.18、MNE 1.13.2、NumPy 2.4.6、SciPy 1.17.1
- Fixture：`var/mia-data/raw/eegmmidb/1.0.0/S001/S001R04.edf`
  - 2,596,896 bytes；SHA-256 `3d161f88e1c00632585287d2ce584c2bc0f08862438eb255ea8723e00fac693d`
  - 64 channels、160 Hz、20,000 samples、125 秒
  - MNE 開啟為 `preload=False`
  - 用途僅為效能／取消／快照策略驗證，不是癲癇波形準確度驗證資料
- 快照：float32 µV、64 × 20,000 = 5,120,000 bytes（4.88 MiB）；上限 256 MiB

## 量測協定

- `signal` 請求：同檔案、4 channels、t0=0、t1=10 秒、widthPx=800。
- idle baseline：closed-loop 連續請求 50 次。
- 搜尋中 latency：synthetic spectral-scan placeholder（80 iterations），啟動後以 closed-loop 連續送出 `signal` 直到搜尋完成（N≥50；nearest-rank p95；包含全部搜尋期間樣本）。
- 取消測試：`heavySvdSize=1536` 的大型單一 `numpy.linalg.svd`（約 644–648 ms，不可分割）進行中送出 `spike_cancel`，每模式 5 次；分開量測 cancel ACK latency 與 worker 真正停止 latency。
- 所有資料由 `backend/eeg_patterns/spike_benchmark.py` 對真正 sidecar subprocess 量測。

## 1. Lazy Raw 快照策略（`preload=False`）

| 策略 | 實測 | 結論 |
|---|---|---|
| 主迴圈以共享 `LoadedFile.raw` 準備快照（參考量測） | 開啟 raw 105.462 ms、`get_data`+float32 轉換 6.478 ms，合計 **111.94 ms 阻塞主迴圈**（尚未計入更大檔或 256 MiB 上限時間） | 不採用；會阻塞 signal／cancel，檔案越大越嚴重 |
| **Worker thread 開啟獨立 MNE raw handle 讀檔建立快照** | 首次搜尋 snapshotAcquire **103.146 ms**（OS 暖機後 **11.408 ms**）；快照 4.88 MiB；搜尋期間 sidecar peak RSS **81.33 MB**（heavy SVD warm 為 129.89 MB） | **採用候選**：不共用 `LoadedFile.raw`，不阻塞主迴圈；需注意 thread 與主迴圈仍有 GIL 競爭（見下） |
| **Worker process 開啟獨立 MNE raw handle 讀檔建立快照** | 子程序 snapshotAcquire **120.566 ms**（暖機 116.681 ms）；子程序 peak RSS **79.23 MB**（heavy SVD 123.50 MB）；程序啟動額外約 127–222 ms | 可行備援；隔離性最好、可強制終止，代價是 spawn 啟動開銷 |

- 兩種 worker 模式都不會與主迴圈共用 lazy MNE Raw 讀取；快照建立完成後 worker 只操作自己的 float32 snapshot。
- Worker thread 的 snapshotAcquire 在 OS 暖機後約 11 ms；首次冷讀約 103 ms 且期間 `signal` p95 仍為 7.97 ms（見下），未阻塞主迴圈。
- 記憶體峰值為各 worker holder 的 `ru_maxrss`：thread 模式是 sidecar 本身；process 模式是子程序本身（未含 sidecar 父程序）。256 MiB 上限在配置前檢查，超限不配置快照。

## 2. 搜尋中 `signal` latency

| 模式 | idle signal p95 | 搜尋中 signal p95 | 搜尋中 N | 搜尋總耗時（closed-loop 壓力） | 結果 |
|---|---:|---:|---:|---:|---|
| thread | 7.804 ms | **7.971 ms**（p50 7.559、max 11.193） | 481 | 3,661 ms | 通過 ≤200 ms |
| process | 7.655 ms | **7.860 ms**（p50 7.550、max 14.301） | 85 | 646 ms | 通過 ≤200 ms |

兩者皆遠低於 200 ms 門檻。補充觀察：閉迴路連續 signal 壓力下，thread 的 NumPy 工作會被主迴圈 GIL 競爭拖慢（同一 80-iteration workload 約 3.5 秒，process 約 0.39 秒）；若以 50 ms 間隔送 signal，thread 搜尋約 0.50 秒、process 約 0.68 秒。正式 detector 需避免長時間不可分割的單一運算，或改用 process。

## 3. 最壞情況取消（大型不可分割 NumPy 運算期間）

| 模式 | cancel ACK p95 | worker 實際停止 p95 | 觀察到的取消階段 | 備註 |
|---|---:|---:|---|---|
| thread | **0.257 ms**（p50 0.212） | **483.938 ms**（p50 478.095、max 483.938） | 5/5 為 `heavy_svd` | 停止時間約等於不可分割 SVD 剩餘時間（SVD 全長約 644 ms）；≤1000 ms 通過 |
| process | **0.548 ms**（p50 0.436） | **36.850 ms**（p50 14.781、max 36.850） | 5/5 為 `heavy_svd` | terminate／reap 可強制停止；≤1000 ms 通過 |

- Cancel ACK 僅表示取消請求已接受；thread 模式必須等 SVD 完成後才在下一個檢查點停止並回報 `cancelled`，不是強制終止。process 模式由父程序終止並回收子程序。
- 取消後可立即再啟動新搜尋（`recoveryOk=true`，thread／process 皆通過）。
- 若未來單一不可分割 detector 運算超過約 1 秒，thread 模式將超過 1000 ms 門檻，必須改用 process 或把運算拆成可檢查點的小塊。

## 結論（提供 Phase 1A 2.2 設計參考）

1. **依既定門檻，thread 通過**：搜尋中 signal p95 7.97 ms ≤200 ms、最壞情況取消停止 p95 483.94 ms ≤1000 ms、取消 ACK 0.257 ms；且 worker thread 開啟獨立 raw handle 的快照策略可行、快照 4.88 MiB、sidecar peak RSS 約 81.3 MB。因此 2.2 可以 thread 作為預設 worker，但需保留 process 模式作為退路。
2. **process 模式亦已驗證可行**：取消停止 p95 36.85 ms、signal p95 7.86 ms，且不受 GIL 競爭影響；代價是每次 spawn 約 127–222 ms 與較高實作複雜度。若 2.2 detector 有較重或不可分割的運算，或要求強制取消保證，可直接切 process（正式版可考慮 persistent worker 攤提啟動成本）。
3. **快照策略定案**：不採主迴圈共享 lazy Raw；thread／process worker 各自以獨立 raw handle 讀檔建立 float32 µV 快照。`preload=False` 的 EDF 已用 S001R04 實測。
4. **Phase 1A 2.1 驗證**：`backend/tests/test_eeg_pattern_spike.py` 7 tests passed；既有 `tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts` 15 tests passed；`py_compile` 通過。尚未更新 `tasks.md` 或 commit（等待審閱）。
