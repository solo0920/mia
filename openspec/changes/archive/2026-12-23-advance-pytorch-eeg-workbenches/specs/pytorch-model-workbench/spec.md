# Spec Delta

## ADDED Requirements

### Requirement: 進階訓練選項與 checkpoint 續訓

PyTorch 訓練設定 SHALL 支援 LR scheduler、early stopping、class weight、AMP、gradient accumulation／clipping、`torch.compile` 與 checkpoint resume；後端 MUST 驗證範圍並拒絕非法設定，保存 `effectiveTrainingOptions` 與 `resume_state.pt`。CPU 請求 AMP MUST 記錄 `ampReason=requires_cuda` 且不宣稱生效；compile 失敗回退並記錄原因。已完成 job SHALL 經 `POST /api/v1/pytorch/workbench/training-jobs/{id}/resume` 建立新 job 續訓且舊 job 不變；UI MUST 提供進階選項表單、生效狀態與續訓控制。

#### Scenario: 交付含進階選項的訓練工作
- **WHEN** 使用者於後端訓練頁設定 scheduler step、early stopping、class weight、gradient accumulation／clipping、AMP 與 torch.compile 後送出
- **THEN** API 收到完整 config；job 回傳 `effectiveTrainingOptions` 與 `resume_state.pt`，CPU 上 AMP 顯示未生效原因，歷史卡片顯示實際選項

#### Scenario: 從 checkpoint 續訓
- **WHEN** 使用者對已完成訓練工作點擊「從 checkpoint 續訓」
- **THEN** 後端建立新 job 並記錄 `resumedFromJobId`，載入 `resume_state.pt` 繼續訓練；原 job 與 checkpoint 保持不變

#### Scenario: 非法進階設定被拒
- **WHEN** 送出不在白名單的 scheduler 或超出範圍的 step／patience／accumulation 數值
- **THEN** 後端回傳 `CONFIG_INVALID`，不建立訓練工作

### Requirement: 單一超參數掃描與配對顯著性檢定

研究實驗引擎 SHALL 支援 `kind=sweep`：只允許白名單單一超參數、2–8 個去重值（整數參數 MUST 為整數），並自動將 config 基準值納入為 `baseline` variant；其餘 variant 命名為 `<parameter>=<value>`。後端 MUST 以共同 test 受試者計算 paired t-test、bootstrap 95% CI、Cohen's d 與 Holm-Bonferroni 校正後 p 值；共同受試者少於 2 位時 MUST 標示 `available:false` 且不產生 p 值。摘要 MUST 包含小樣本警告、僅供研究與非因果／非臨床聲明。UI SHALL 可提交 sweep 並顯示各 variant 的配對受試者數、平均差、CI、p 值、校正後 p 值、顯著性與解讀，無效輸入時停用送出。

#### Scenario: 產生單一超參數掃描摘要
- **WHEN** 使用者以 dropouts 數值 `0.1,0.2` 對已完成 job 建立 sweep 實驗
- **THEN** 實驗報告含 `sweep` 摘要、baseline 與 `dropout=0.2` 等 variants、paired 統計與 Holm 校正；UI 顯示 `超參數掃描結果` 表格

#### Scenario: 共同受試者不足
- **WHEN** 某 variant 與 baseline 沒有至少 2 位共同 test 受試者
- **THEN** 該列 `available=false`、p 值為空並在 UI 標示受試者不足，不捏造顯著性

#### Scenario: 拒絕無效掃描範圍
- **WHEN** 掃描值少於 2 個、重複、超過 8 個或整數參數含小數
- **THEN** UI 停用送出且後端回傳 `EXPERIMENT_SWEEP_INVALID`

### Requirement: 模型匯出、效能量測、跨受試者校準與校準視覺化

PyTorch 工作台 SHALL 為已完成訓練工作提供 ONNX 與 TorchScript 匯出及數值 parity 檢查（固定 dummy input、紀錄 `maxAbsDiff`／`atol`／`parityPassed`／input／output shape／SHA-256）；SHALL 提供模型大小、CPU／GPU latency（p50／p95／mean）與 process RSS／CUDA 記憶體峰值量測；SHALL 提供 D 階段 AdaBN／fine-tune 跨受試者校準，預設使用 job validation 受試者、自訂受試者 MUST NOT 與保留 test 重疊，來源 checkpoint MUST 保持不變。驗收報告 SHALL 保存 calibration bins、ECE、Brier、ROC 與列正規化混淆矩陣；UI MUST 顯示可靠度圖、正規化混淆矩陣與匯出／量測／校準面板及可讀錯誤。

#### Scenario: 匯出 parity 並登錄模型 artifact
- **WHEN** 使用者點擊匯出 ONNX 或 TorchScript
- **THEN** 後端重建模型比對輸出、回傳 parity 與 artifact id；UI 顯示一致狀態、shape、hash、local-only 分類；匯出紀錄保存於 job

#### Scenario: 效能量測與無 CUDA 回退
- **WHEN** 使用者在無 CUDA 的後端執行效能量測
- **THEN** 報表含模型大小、CPU latency、process peak RSS，GPU latency 明確標示 `cuda_unavailable`；UI 顯示同樣欄位

#### Scenario: 校準不得包含保留 test 受試者
- **WHEN** 請求 AdaBN／fine-tune 且 calibrationSubjects 包含 test 受試者
- **THEN** 後端回傳 `ADAPT_SPLIT_INVALID` 且不產生 adapted checkpoint；合法校準回傳 `sourceModelUnchanged=true`

#### Scenario: 驗收可靠度圖與正規化矩陣
- **WHEN** 驗收報告含 calibration 與 `confusionMatrixNormalized`
- **THEN** UI 渲染可靠度圖（ECE／Brier）、列正規化混淆矩陣與原混淆矩陣，不隱藏研究用途聲明

### Requirement: PyTorch 官方文件與可選本機 LLM 導讀

PyTorch 原始碼分析 SHALL 為使用的 API 產生官方文件連結並在 tooltip 顯示；系統 SHALL 可選設定本機 OpenAI 相容 LLM 端點（僅允許 loopback 位址）以產生區塊白話導讀，未設定或停用 MUST NOT 影響規則 tooltip 或對外連網。導讀結果 MUST 標示「AI 生成（本機 LLM）」、模型與免責聲明，並依來源 SHA-256／區塊／模型快取；錯誤 SHALL 以可讀訊息顯示且保留規則 tooltip。設定頁 SHALL 提供 endpoint、模型、啟用與儲存控制；環境變數可覆寫設定。

#### Scenario: tooltip 顯示官方文件與 LLM 導讀
- **WHEN** 使用者 hover 含 `nn.Linear` 的區塊並點擊「本機 LLM 導讀」
- **THEN** tooltip 顯示 PyTorch 官方文件 URL；主程序呼叫 loopback endpoint 後 UI 顯示 AI 生成徽章、導讀內容與免責聲明

#### Scenario: 本機 LLM 未設定或失敗
- **WHEN** 使用者未設定 LLM 或端點回傳錯誤
- **THEN** 規則 tooltip 仍可用；LLM 錯誤以可讀 alert 顯示，不捏造導讀

#### Scenario: 儲存本機 LLM 設定
- **WHEN** 使用者在設定頁輸入 loopback endpoint、模型並勾選啟用後儲存
- **THEN** 設定經驗證後持久化，UI 顯示已儲存；非 loopback endpoint 被拒絕
