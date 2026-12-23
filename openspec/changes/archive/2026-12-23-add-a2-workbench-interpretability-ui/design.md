# Design

> 引用 A2 核心與 `PyTorch` 工作台邊界；本 change 只做整合，不變更核心公式。

## Decisions

- Job checkpoint 空間權重辨識：接受 `(K,1,C,1)` 或 `(K,1,1,C)`，優先 filters 數最多者；找不到回 `NO_SPATIAL_FILTERS`，checkpoint／meta 缺回 `JOB_ARTIFACTS_MISSING`。
- 電極座標：MNE `standard_1005` 優先、`standard_1020` fallback；電極名稱比較前 strip 尾點並 casefold；缺座標回 `COORDINATE_MISSING`，不猜測。
- Haufe covariance 以擷取 spatial filters 的 covariance 提供（不足時 identity）；報告含 model／job／filter key、coordinate／report hash、非臨床 disclaimer，原子寫入後回傳。
- IPC：新增 allowlisted `pytorch:interpretability`；jobId 必須符合 `PTJOB-\d{4,}`；service 只呼叫後端固定路徑，不接受任意 URL／路徑。
- UI：PyTorch 模型驗收畫面新增「A2 可解釋性分析」section，按鈕觸發 `runInterpretability(selectedJobId)`，顯示 topomap 峰值與 Haufe pattern 數、report hash 與非臨床聲明；JSON 匯出由 renderer 以 Blob 下載，失敗不影響主流程。

## Risks / Trade-offs

- 非所有模型皆有 depthwise 空間卷積；此情況明確回 `NO_SPATIAL_FILTERS`，不模仿或捏造可解釋性輸出。
- 缺少標準 montage 座標時回 `COORDINATE_MISSING`，不自動配置任意座標。
- 匯出 JSON 為研究除錯產物，不寫回模型或臨床檔。
