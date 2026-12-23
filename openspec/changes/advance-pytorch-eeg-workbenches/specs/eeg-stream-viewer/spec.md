# Spec Delta

## ADDED Requirements

### Requirement: 即時串流 ONNX 推論與滑動窗看板

即時串流面板 SHALL 提供研究用 ONNX 推論 UI：由已完成 PyTorch 訓練工作取得 bundle、建立推論工作階段、送出 chunks 並顯示滑動窗 balanced accuracy／per-class recall／預測歷史。後端 SHALL 驗證 bundle、contract 與 chunks；causal contract 標示 `causal_iir`，zero-phase FIR／resample 視窗模擬 MUST 標示 `offline_window_emulation` 與 `preprocessingWarning`，不得宣稱 parity。標註支援 simulated／manual／none；UI MUST 顯示模擬與非臨床聲明並可清除工作階段。

#### Scenario: 模擬標註的即時推論看板
- **WHEN** 使用者選擇已完成 job、以模擬標註建立推論工作階段並收到 ready chunk
- **THEN** 主程序呼叫 create／chunk API，UI 顯示模型 SHA-256、前處理模式與 warning、滑動窗 balanced accuracy、每類 recall、最新預測與模擬標註提醒

#### Scenario: 人工標註只作用於下一個視窗
- **WHEN** 使用者選擇人工標註 T2 並等待下一個 ready 視窗
- **THEN** 該 chunk 帶 `truth=1`，處理後清除待標註狀態，後續 chunk 不再附帶 truth

#### Scenario: 視窗模擬與錯誤邊界
- **WHEN** bundle 為 zero-phase FIR／resample contract 或輸入 chunk 形狀錯誤／truth 非法
- **THEN** 前者回傳 `offline_window_emulation` 與 `preprocessingWarning`；後者回傳 `INVALID_SIGNAL_SHAPE`／`INVALID_TRUTH_LABEL`，不捏造推論結果
