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

- `backend/tests/test_eeg_pattern_spike.py`：**13 passed**
- 既有 `tests/integration/eeg-engine.test.ts`、`tests/integration/eeg-ipc.test.ts`：**15 passed**
- `npm run package`：**通過**
- 尚未實作（屬正式 2.2 範圍，不在本次 spike 實作）：正式 worker controller／正式 detect_patterns 契約、shared contract／IPC／preload／renderer、fingerprint 外部修改 during-search（G8）、正式 2.2 G1–G13 全數驗收與 spike 退場（G13）。本次補測只為 spike 層級的四項前置驗證與 crash／cancel／restart 證據；正式 2.2 任務（2.2、2.3）仍保持未完成，不得據此進入正式 detector（2.4+）。
