# 即時 EEG 推論、串流與錄製

本文件整理即時 EEG 系統的參考設計：有狀態因果濾波、環形緩衝區、ONNX Runtime、LSL 串流、FastAPI WebSocket（JSON 與二進位封包）、Parquet 錄製與事件標記、以及事後重建 Epochs。此為方法論參考架構，**App 現況是 fixture JSON 重播且不含 DSP/ML/錄製**（見 [`05-app-gap-analysis.md`](05-app-gap-analysis.md)）。

## 1. 為何不能直接對每個視窗做離線濾波

即時最常見錯誤：收集滿 4 秒視窗後才對這 4 秒做 `filtfilt`／零相位 FIR／帶通。這會造成：

1. **邊緣振鈴（edge ringing）**：每個視窗頭尾被視為訊號邊界，濾波器暫態在邊緣放大，視窗每次滑動都改變波形。
2. **非因果（non-causal）**：零相位濾波需要未來資料，無法真正即時。
3. **相位／濾波特性與訓練不一致**：若訓練用離線零相位 FIR，線上用因果 IIR，相位延遲與通帶特性不同，模型輸入分布改變。

正確做法：把濾波器做成**跨 chunk 保留狀態的因果濾波器**，持續濾波剛到的小塊，再把濾波後的樣本寫入固定容量環形緩衝區，供標準化與推論。

## 2. 有狀態因果 IIR 濾波

### 2.1 設計

- 採二階節（Second-Order Sections, SOS）串接：先 Notch、再 Bandpass（依需求可反轉或省略 notch）。
- Python/SciPy 參考：
  - `iirnotch(w0=notch_freq, Q=30, fs=sfreq)` → `tf2sos(...)`
  - `butter(N=4, Wn=[1.0, 40.0], btype="bandpass", fs=sfreq, output="sos")`
- 每個 chunk 形狀 `(Channels, Samples)`；`sosfilt(sos, chunk, axis=-1, zi=zi)` 回傳濾波結果與更新後的狀態。
- `zi` 形狀需為 `(n_sections, Channels, 2)`；可用第一筆 chunk 的首樣本初始化：`sosfilt_zi(sos)[:, None, :] * first_chunk[None, :, 0:1]`，降低開機暫態。
- 不可混用 `sosfiltfilt`（非因果）於即時路徑。

### 2.2 關鍵參數

| 參數 | 參考值 | 說明 |
| --- | --- | --- |
| `sfreq` | 160／256 Hz（依裝置） | 濾波器設計需用實際取樣率；Nyquist 以上截止頻率無效 |
| 帶通 | 1–40 Hz（依任務可調） | 1 Hz 去除漂移／汗液；40 Hz 抑制高頻肌電；會同時衰減 gamma 與高頻特徵 |
| Notch | 50／60 Hz、Q≈30 | 依地區選；低通已衰減工頻時仍可選用；注意相位與暫態 |
| 階數 order | 4（或 2–6 試算） | 階數越高越陡峭但延遲、數值敏感度、暫態越長 |
| chunk／hop | 100 ms | 常見即時更新；需與裝置與 UI 節奏對齊 |
| window | 4 s（參考） | 需與模型訓練視窗相同 |
| warmup | 2 s（參考） | 高通／帶通暫態收斂前不輸出控制或推論 |

### 2.3 驗證與邊界

- **狀態連續性測試**：把同一段長訊號切成多個 chunk 做 stateful filtering，與一次濾完整段比較，數值差應在浮點容許範圍內；並對脈衝／階躍測試暫態。
- **暖機期（warm-up）**：即使初始化 `zi`，1 Hz 高通在前 1–2 秒仍有暫態；必須用 `warmup_samples` 標記未就緒，不可拿前幾百毫秒結果當有效推論。
- **斷線與時間跳躍**：若 LSL 訊號 gap > 0.5 秒或重連，必須**重置濾波器狀態與視窗緩衝**（避免把斷裂兩端接成階躍）；重置後重新暖機。同一工作階段連續但掉包的小缺口也要記錄，不可默默補值。
- **濾波契約要版本化**：`filter_type`、`phase`（causal IIR）、SOS 係數或設計參數、order、notch/Q、sfreq、window、warmup、normalization 都必須保存。離線訓練若用 zero-phase FIR，需明確標示與線上不同；若要部署，建議訓練前處理也改成同一因果濾波器（或做 domain adaptation 後驗證）。

## 3. 環形緩衝區與 Online 推論

### 3.1 流程

1. 取得新進原始 chunk `(Channels, Hop_Samples)`。
2. 經 stateful causal filter 得到濾波後 chunk。
3. 將濾波後 chunk 寫入固定長度環形緩衝區 `(Channels, Window_Samples)`；容量不足時 drop-oldest，保留最新資料。
4. 累積樣本數達 `Window + Warmup` 才視為 ready。
5. 依模型契約做標準化（例如 channel-wise Z-score；統計量與訓練一致）。
6. 轉為 PyTorch／ONNX 張量 `(1, 1, Channels, Time)` 推論；輸出 logits → softmax／sigmoid。
7. 以 EMA 平滑機率（如 `alpha=0.3`）降低即時抖動，但需保存原始輸出以便稽核。

### 3.2 CPU vs GPU 與延遲

- EEGNet 參數量極小，單筆 `(1,1,64,640)` 在 CPU 上通常只需約 1–2 ms；送到 GPU 的記憶體拷貝與 kernel 啟動可能更慢。
- 除非同時並行大量視窗或用大型模型，否則單筆即時推論優先 CPU。
- 必須分開量測：**感測器採集 → 濾波 → 緩衝 → 推論 → 傳輸 → 渲染** 各段延遲（p50/p95），而非只看模型 forward。
- 注意 GIL、Python 迴圈、JSON 序列化、阻塞式 LSL `pull_chunk` 都可能讓端到端延遲暴增；需要背景執行緒與 bounded queue。

## 4. ONNX Runtime 部署

### 4.1 匯出與一致性

- 匯出前 `model.eval()`、把模型移到 CPU，使用固定 dummy input `(1, 1, C, T)`。
- 典型參數：`opset_version=17`、`do_constant_folding=True`（可把 Conv+BN 折疊）、`input_names`、`output_names`。
- 匯出後立即用同一 dummy input 比對 PyTorch vs ONNX Runtime 輸出最大絕對差（例如 `np.max(np.abs(pt - ort))`），差異過大不得部署。
- 注意靜態形狀 vs 動態維度：若 ONNX 使用動態 batch/time，session 驗證要能讀取並確認執行時餵入的形狀符合模型契約；固定形狀較好防呆。

### 4.2 Session 選項

- 小模型的低延遲重點是**避免多執行緒同步開銷**：`SessionOptions.intra_op_num_threads = 1`、`inter_op_num_threads = 1`，啟用 `ORT_ENABLE_ALL` 圖優化。
- 啟動時先跑一次 warm-up，確認模型可載入、輸入輸出名稱與維度正確、記憶體配置完成。
- 任何模型／前處理假設變更都應重新匯出並跑 parity 測試；ONNX 檔與前處理契約一起做 hash。

## 5. LSL 與裝置串流

### 5.1 Inlet 基本使用

- 以 `pylsl.resolve_byprop("type", "EEG", timeout=10.0)` 找串流；`StreamInlet(stream, max_buflen=10)`。
- `inlet.info()` 取得 `channel_count()`、`nominal_srate()`；**必須驗證**與模型輸入的通道數、取樣率一致，否則拒絕推論或重新選模型。
- `samples, timestamps = inlet.pull_chunk(timeout=0.05, max_samples=hop_samples)`：
  - `samples` 形狀是 `(Samples, Channels)`，與 DSP／模型習慣的 `(Channels, Samples)` 相反，需 `.T`。
  - `timeout` 避免無資料時空轉吃滿 CPU。
  - 一個 chunk 可能少於 `max_samples`，要接受可變長度並正確更新緩衝。
- 時間戳是 **LSL 時鐘域**，不是一般 Unix time。同一台主機的 EEG 與 `pylsl.local_clock()` 事件可直接比較；若 EEG 來自另一台主機／裝置，其 timestamps 位於來源時鐘，必須用 `inlet.time_correction()` 換算到本地 LSL 時鐘，或啟用 pylsl 的 `proc_clocksync`（若可用），不可直接把遠端時間戳與本地 `local_clock()` 混用。錄製時應保存原始時間戳與轉換後時間戳（或轉換 offset）。

### 5.2 斷線、封包與時間對齊

- 檢查相鄰 chunk 時間戳是否出現大於門檻（如 0.5 s）的斷層；發生時重置濾波狀態、緩衝與 EMA，重新暖機。
- 監控 `pull_chunk` 是否有 gap、channel 數變更、srate 變更、NaN/Inf；這些都應標記並在 UI 顯示原因。
- 無實體硬體時可用 `StreamOutlet.push_chunk` 模擬 64 通道、160 Hz、每 100 ms 的 chunk 做本地測試；正式 App 仍應以受控 Python 端接入，不讓 renderer 直接連外。
- **安全邊界**：LSL 是區網發現／傳輸協定，不能繞過既有 App 主程序代理與 CSP；裝置位址、串流名稱白名單、Token、日誌脫敏都需設計。

## 6. 低延遲前端傳輸：WebSocket JSON vs 二進位

### 6.1 架構職責分離

- LSL 接收、DSP、ONNX 推論放在**背景執行緒**，不阻塞 FastAPI 的 asyncio event loop；結果經執行緒安全的方式投遞回 event loop。
- 前端連線／慢渲染時採用 **drop-oldest** 有界佇列（長度 1–2）；寧可丟舊資料也不要累積延遲。需在 UI 顯示 dropped chunks，不可假裝完整。
- 前端用原生 `<canvas>` + `requestAnimationFrame` 繪製，避免 DOM/SVG 圖表庫造成每 frame 重排；概率條用一般 DOM／CSS 即可。

### 6.2 二進位封包格式（參考）

為避免 64 通道 JSON 解析與 GC 壓力，可使用 Little-Endian 固定 24-byte header + float32 arrays：

| 偏移量 (bytes) | 型別 | 欄位 | 說明 |
| --- | --- | --- | --- |
| 0–7 | `float64` | `ts` | LSL 時間戳或 Unix 秒 |
| 8–11 | `uint32` | `ready` | 0＝暖機中、1＝可推論 |
| 12–15 | `uint32` | `num_channels` | 通道數（如 64） |
| 16–19 | `uint32` | `n_samples` | 本次新增樣本數（如 16） |
| 20–23 | `uint32` | `num_classes` | 類別數（如 2） |
| 24– | `float32[num_classes]` | `probs` | softmax 機率 |
| 後接 | `float32[C*n_samples]` | `wave` | Row-major：通道 0 的 n 個樣本、通道 1… |

- Python `struct.pack("<dIIII", ...)` 產生 header；`np.ascontiguousarray(..., dtype="<f4").tobytes()` 產生陣列。
- JS 端 `ws.binaryType = "arraybuffer"`；用 `DataView(buf)` 讀 header，再用 `new Float32Array(buf, offset, len)` 零拷貝建立視圖。
- 注意：`Float32Array` 視圖必須對齊 4-byte offset；header 24 bytes 與 probs 長度都是 4 的倍數，符合對齊。
- 若保留既有 JSON 路徑，可先小規模使用；但 64 通道高頻傳輸建議二進位。若需多進程分發，可評估 ZeroMQ PUB/SUB 並設 `CONFLATE=1` 維持丟舊保新。

## 7. Parquet 無損錄製與事件標記

### 7.1 Schema 與寫入策略

建議每次 session 一個 Parquet 檔，欄位：

| 欄位 | Arrow 型別 | 說明 |
| --- | --- | --- |
| `timestamp` | `float64` | 與 LSL 同鐘域的樣本時間 |
| `marker` | `int32` | 0＝無事件；>0＝事件／刺激 ID |
| `raw` | `fixed_size_list<float32>`（長度 C） | 原始樣本（µV） |
| `filtered` | `fixed_size_list<float32>`（長度 C） | 因果濾波後樣本（µV） |

- 由獨立 writer 執行緒／程序非同步累積，約每 5–10 秒或每 1,600 樣本（160 Hz × 10 s）寫一個 Row Group，使用 `zstd` 壓縮。
- 寫入前先確保檔案在日誌／正常關閉流程中會 flush 最後一批並寫入 Parquet Footer；daemon thread 若被硬殺可能遺失最後一個 Row Group，需有 shutdown hook、暫存檔與啟動復原策略。
- `raw` 與 `filtered` 都保存：方便事後重跑不同濾波頻段或離線 re-reference；也方便比對即時濾波品質。
- **佇列必須有界**：參考設計中的 `queue.Queue()` 無上限；實作時應設定上限與溢位政策（丟最舊／停止寫入並告警／降採樣存檔），並暴露 dropped samples 指標，避免磁碟慢時吃爆記憶體。
- Runtime 路徑應位於既有資料根目錄（如 `<dataRoot>/recordings/...`），具明確權限、不覆寫原始檔；由未治理來源錄製的 session 預設隱私分類應是 `source_unverified`／`local_only`，不放寬任何治理限制。

### 7.2 事件標記與時間對齊

- 事件標記與 EEG 樣本必須先換算到**同一時鐘域**：同機事件用 `pylsl.local_clock()`；跨主機 EEG 先經 `time_correction()`／`proc_clocksync` 轉到本地時鐘。標記可能非同步到達（更晚於對應 EEG 樣本，或略早）。
- 實作邊界：**標記入口必須由 pipeline／service 持有共享且有界的 queue**（由 API 路由呼叫 service 方法），不能像參考範例那樣在 WebSocket 路由直接引用 worker 執行緒裡的區域變數 `recorder`。workers 只讀 queue，服務關閉時依序關閉入口與 writer。
- writer flush 時：
  - 將待處理標記依時間戳排序；若標記時間大於目前 flush 區間結尾且非最終 flush，保留到下一批。
  - 以 `np.searchsorted(ts, m_ts)` 找最近樣本索引（需比較左右鄰居取最近，而非只取左側）；邊界夾在區間內；略早於本區間起始（容忍如 100 ms）也可吸附。
  - 晚到／過舊 marker 不可默默丟棄：保留 pending 到最終 flush，或寫入獨立事件表並記錄 `lateMarkerCount`／`unmatchedMarkerCount`；若超過容忍值，回報結構化警告。
- **限制**：單一 `int32 marker` 每樣本只能放一個事件；多個事件落在同一個樣本索引時會互相覆蓋（後寫者勝）或無法表示。若需要同時多事件，應另存 `events` 表（timestamp, event_id, label）或允許 list 欄位。
- 瀏覽器送出的刺激標記會含 UI render + WebSocket + 網路延遲（約 15–40 ms 或更多）；ERP 等時間敏感研究應由刺激電腦透過 LSL Marker Stream 或硬體同步送出，或事後校正固定延遲。任何時間偏移都要記錄，不能直接當精確 onset。

### 7.3 從錄製重建 Epochs

1. 讀取 Parquet（可用 Polars／PyArrow），取得 `filtered` 或 `raw` 連續矩陣與 `marker` 陣列。
2. 找出 `marker > 0` 的索引，依事件映射表（例如 1→class 0、2→class 1）標記類別。
3. 以 marker 索引 + `tmin`／`tmax` 換算起訖取樣點；邊界不足的 trial 跳過（記錄略過數量）。
4. 依訓練契約做濾波／重參考／標準化；**不可**在這裡隨意改用與訓練不同的標準化方式（例如訓練用 train-only frozen Z-score，重建卻用 per-trial Z-score）。
5. 輸出 `(N, 1, C, T)` 與標籤，供微調、評估或重訓；切分仍須以受試者／session 為單位避免洩漏。

## 8. 模組化與設定

參考目錄（僅為概念分層，實際專案應沿用既有 `backend/`、`src/main`、`src/preload` 慣例）：

```text
config/
  system.yaml            # LSL、DSP、inference、storage 設定
src/bci/
  ingest/lsl_source.py
  dsp/causal_filter.py
  dsp/online_ea.py
  inference/onnx_engine.py
  storage/parquet_recorder.py
  pipeline.py            # 串接 ingest → DSP → inference
  api/server.py          # FastAPI binary WebSocket + reload API
```

建議設定欄位（若實作，需以現有設定機制與 Pydantic 驗證）：

| 區塊 | 範例欄位 | 驗證重點 |
| --- | --- | --- |
| `lsl` | `stream_type: EEG`、`timeout_sec`、`hop_sec: 0.1`、`max_gap_sec: 0.5` | 串流類型、逾時、hop 與 window 對齊 |
| `dsp` | `sfreq`、`num_channels`、`window_sec: 4.0`、`warmup_sec: 2.0`、`notch_freq`、`bandpass: [1,40]`、EA 參數 | 通道數／取樣率需與模型輸入形狀一致 |
| `inference` | `active_subject`、`default_model`、`num_classes`、`ema_alpha`、`intra_op_threads: 1` | 模型輸入形狀、類別數、前處理契約一致 |
| `storage` | `enabled`、`output_dir`、`flush_sec`、`compression: zstd` | 路徑在白名單內、容量、關閉 flush |

## 9. 執行期失敗模式與監控

| 失敗模式 | 偵測 | 處理 |
| --- | --- | --- |
| LSL 找不到串流／斷線 | resolve timeout、pull 無資料、時間戳停滯 | UI 明示，重連 backoff；不自動造假資料 |
| 時間跳躍 > `max_gap_sec` | 相鄰 chunk 時間戳差 | 清空 ring buffer、重設 filter `zi`、重設 EMA、重新暖機 |
| 通道數／srate 與模型不符 | 啟動時核對 `inlet.info()` 與模型契約 | 拒絕推論，顯示明確錯誤 |
| 推論延遲超標 | 量測 p50/p95 end-to-end；佇列深度 | 降載／丟舊封包／改用 CPU；不可無界排隊 |
| 模型載入失敗或熱重載錯誤 | 載入例外、形狀驗證失敗、warm-up 失敗 | 保留舊模型；回報錯誤，不切到半成品 |
| 錄製寫入失敗／磁碟滿 | writer 例外、容量檢查、磁碟使用率 | 停止錄製並告警；明確標記 dropped 範圍，不留損毀檔 |
| 程序被終止 | stdin EOF／shutdown signal／parent 消失 | 停止接受新資料、flush Parquet、關閉 WebSocket、釋放埠；限定時間內退出 |
| 模型／前處理版本不一致 | bundle version/hash 不符 | 拒絕載入或拒絕推論，不可靜默混用 |
