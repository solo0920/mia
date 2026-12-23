# Design

## Goals / Non-Goals

**Goals**
- 從 App 前端完整操作 PyTorch 進階訓練、續訓、sweep 實驗、匯出／量測／校準、服務治理與串流推論，以及 EEG 進階分析工具與報告匯出。
- 保持既有研究治理邊界：外部驗證 blocked、A1 Gate provisional／not_executed、Docker gate 需固定 digest image、不宣稱臨床或外部準確度、不下載未授權資料。
- 封裝版 App 以 bundled Python runtime 為主，降低對使用者本機 Python／`.venv` 的依賴，同時保留設定與環境變數覆寫。

**Non-Goals**
- 不建立或發佈固定 digest Docker worker image；不進行外部授權資料測試。
- 不把任一模型標記為 promoted，除非引用已儲存且 `overall.status=passed` 的 A1 Gate 報告。
- 不新增頂層模組導覽；新 UI 整合於既有 PyTorch 模型驗收／訓練、EEG 分析工作台與即時串流面板。
- 不進行 git commit、不代勾 `[使用者驗收]`。

## Decisions

### PyTorch 進階訓練與續訓
- `normalize_config` 維持單一驗證入口：排程器限 `none|step|cosine|plateau`，step size 1–50、gamma 0.01–0.99、early stopping patience 0–20／min delta 0–0.5、class weight `none|balanced`、gradient accumulation 1–16、clip norm 0–100、AMP／torch.compile 布林。
- Worker 依設定建立 StepLR／CosineAnnealingLR／ReduceLROnPlateau、early stopping、class weights、grad clip、AMP autocast（CPU 記錄 `ampRequested=true`、`ampEffective=false`、`ampReason=requires_cuda`）、gradient accumulation 與 `torch.compile`（失敗時 fallback 並記錄原因）；`effectiveTrainingOptions` 寫入 job 與 metadata，並保存 `resume_state.pt`（model／optimizer／epoch／history／options）。
- `resume_training` 建立新 job id 並記錄 `resumedFromJobId`；worker 載入 `resume_state.pt` 續訓，不覆寫舊 job 產物；僅 completed job 可續訓。

### Sweep 統計
- `normalize_sweep` 以白名單參數驗證，整數參數拒絕小數；去重後 2–8 個值，若 config 基準值不在清單中則插入並形成 `baseline` variant，其餘為 `<param>=<value>`；值順序保留輸入，功能測試與 UI 依 variants 呈現。
- 每個 variant 執行獨立 trial；以共同 test 受試者的 balanced accuracy 做 paired t-test（SciPy t 分布，缺失時 normal fallback）、bootstrap CI、Cohen's d；多重比較用 Holm-Bonferroni；<2 位共同受試者回 `available:false`／`insufficient_paired_subjects`，不小樣本捏造 p 值。小樣本與非臨床／非因果警語保存於摘要。

### 匯出、量測與校準
- Export worker 重建模型並載入 checkpoint，以固定 dummy input 比對原模型與匯出模型輸出；ONNX 用 `torch.onnx.export`／onnxruntime；TorchScript 因 torch 2.16 無公開 `torch.jit.trace/script/save/load`，使用 `torch.jit._script`／`_trace`／`_serialization` fallback 並記錄能力；輸出 `inputShape`、`outputShape`、`maxAbsDiff`、`atol`、`parityPassed`、hash、size。
- 匯出成功後 `WorkbenchManager.export_model` 嘗試登錄 `ArtifactRegistry`；registry 錯誤保存於 `artifactRegistryError` 而非偽稱成功。Registry 紀錄 write-exclusive、唯讀、canonical hash 每次讀驗證；sha 相同 metadata 不同回 `ARTIFACT_CONFLICT`，`registeredBy` 必填；分類固定 local-only／禁止遠端傳輸。
- Benchmark worker 量測 parameter count／bytes、CPU latency（warmup＋iterations、p50/p95/mean）、GPU latency（無 CUDA 回 `cuda_unavailable`）、process peak RSS 與 CUDA peak；不將量測結果當臨床即時性承諾。
- Adapt 預設使用 job validation 受試者，自訂聯集不得與保留 test 重疊（`ADAPT_SPLIT_INVALID`）；AdaBN 更新 BatchNorm running stats，fine-tune 複製模型並微調；結果保存於 job 的 `adaptations/ADAPT-NNNN/`，來源 checkpoint 不變。

### 服務分離與環境變數
- 預設 `MIA_BACKEND_SERVICE_ROLE=all` 維持既有單程序相容；`training`／`evaluation` 由 ASGI middleware 與路由表限制：training 僅能存取 training paths（training-jobs／experiments，含 evaluate 相關 export／benchmark／adapt 歸 evaluation 角色）與 shared paths（health／service status／models／workbench context／datasets／updates）；evaluation 可存取 evaluation／model-trust／interpretability／registry 與 shared paths。
- 設定 `MIA_TRAINING_SERVICE_TOKEN`／`MIA_EVALUATION_SERVICE_TOKEN` 時，對應角色路徑必須帶相符 Bearer token，否則 `SERVICE_TOKEN_REQUIRED`／`SERVICE_TOKEN_INVALID`；角色不符 `SERVICE_ROLE_FORBIDDEN`；全域／服務 tokens 皆接受於通用認證入口，再由 middleware 限縮路徑。
- `/api/v1/service/status` 回傳 role、roles、token 設定布林與相容資訊，不洩漏 token 值。

### 本機 LLM 導讀
- 僅允許 `http://`／`https://` 且 host 為 `127.0.0.1`、`localhost`、`::1`／`[::1]`；設定（enabled、endpoint、model）存於 userData JSON，環境變數 `MIA_LOCAL_LLM_ENDPOINT`／`MIA_LOCAL_LLM_MODEL` 可覆寫；未設定或停用時不影響規則 tooltip。
- 請求主程序 `httpRequest` 帶 timeout 20 s、maxBytes 512 KiB、prompt 長度限制；回應須為 OpenAI 相容 `choices[0].message.content`；錯誤轉為可讀 `LOCAL_LLM_*` 代碼；導讀快取以來源 SHA-256／block／model 為鍵，最多 64 筆，顯示「AI 生成（本機 LLM）」與免責聲明。
- 官方文件連結由 `docsForPyTorchApis` 在分析結果的 block docs 欄位產生，tooltip 直接顯示，不需 LLM。

### 串流推論
- `backend/streaming/inference.py` 管理 session（TTL／上限）、ONNX Runtime session 與 preprocessing pipeline；contract 驗證沿用 `preprocessing_contract.validate_contract` 與 normalization stats 長度檢查；chunk 形狀錯誤回 `INVALID_SIGNAL_SHAPE`，標籤錯誤回 `INVALID_TRUTH_LABEL`，bundle 錯誤回 `INVALID_MODEL_BUNDLE`。
- 若 contract 濾波為 zero-phase FIR／resample，使用透明標示的 `offline_window_emulation` 並回 `preprocessingWarning`，不宣稱與離線 MNE parity；causal IIR 合約走 `causal_iir`。推論結果包括 predicted label／probs、`ready`、`windowCount`、`labeledWindowCount`、`recentPredictions`、滑動窗 balanced accuracy／accuracy／per-class recall，不足時明確標示。
- 標註來源：simulated（由視窗 hash 決定，僅流程展示）、manual（下一個 ready 視窗套用truth，之後清除）、none；所有結果帶研究免責與非臨床聲明。
- 主程序 `StreamClient`／`EegStreamService` 新增 inference create/chunk/delete 方法與 IPC allowlist；`EegInferencePanel` 從 workbench context 列 completed jobs、呼叫 `inferenceCreateFromJob` 取得 ONNX bundle，再隨串流 chunks 發送並顯示看板、warning、標註狀態與清除控制。

### EEG 進階工具
- `advanced.py` 實作 ERP（annotation events、half-open epochs、平均波形與峰值）、TFR（STFT）、Topography（標準 montage 座標＋頻帶）、ICA apply（人工排除元件，不寫回來源）、Source localization（簡化 Gaussian leadfield 的 minimum-norm，非個人化頭模型）、Causal（stateful SOS/IIR、chunk parity、gap reset）、SNIRF（虛擬 760／850 nm 兩波長與 intensity，MNE `read_raw_snirf` 可讀）與 fNIRS 摘要（光密度／Hb 摘要，有限值 JSON）。
- Montage 擴充 `mode=average|channels|bipolar`＋`referenceChannels`/`pairs` 驗證，重複 pair、同通道 pair、未知通道、全通道皆為參考等錯誤明確；回傳 `reference_plan` 與 hash，前端可將計畫加入 Recipe reference step。
- `EegAdvancedPanel` 嵌入 `EegAnalysisWorkbench`，互動電極畫布支援拖曳、點選 reference channels／bipolar pairs、匯出 Montage JSON；其餘工具各自呈現圖片／表格／hash／研究聲明；`eeg-report.ts` 產生去敏感（排除 binary base64）的 JSON 研究報告，並支援 SVG／PNG 波形匯出經主程序 save dialog。
- `.snirf` 加入 EEG reader 格式與檔案選擇 filter；UI 匯出 SNIRF 以 base64 經 main save dialog 寫入衍生檔，不改來源。

### 封裝版 bundled Python
- `resolvePython` 順序：設定 `pythonPath` → `MIA_PYTHON` → bundled（`MIA_BUNDLED_PYTHON`、`<projectRoot>/python/bin/python3` 或 Windows `python.exe`）→ workspace/project `.venv` → PATH；只接受可執行檔，回傳 `source: 'bundled'`；`resolvedFrom` 型別與 runtime UI 標籤同步新增。
- `backend/requirements-bundled.txt` 列最小執行期（fastapi、uvicorn、python-multipart、mne、numpy、scipy、h5py、onnxruntime、pyarrow）；`scripts/prepare-bundled-python.sh` 從 uv standalone Python 複製至 `build/bundled-python` 並安裝需求，移除 EXTERNALLY-MANAGED 以便打包內 runtime 安裝；`electron-builder.yml` 將 `build/bundled-python` 對應至 `resources/python`（排除 pycache／pyc／.DS_Store），package/dist script 先執行 `python:bundle`。
- 封裝版在找不到 bundled runtime 且無 local Python 時仍回 `STREAM_PYTHON_MISSING`／分析 runtime 不可用且不 spawn／開埠，離線 viewer 仍可用；實際釋出打包仍需使用者執行 dist。

## Risks / Trade-offs
- 進階訓練與 sweep 會增加訓練時間；維持 30 trial 上限與背景執行，UI 輪詢更新。
- TorchScript 依賴 torch private API fallback，已以能力檢查與測試保護，未來 torch 版本可能需調整。
- Source localization 僅簡化 leadfield 研究預覽，不可作臨床定位；SNIRF 為研究虛擬容器，非臨床 fNIRS 擷取。
- 服務分離為 opt-in，未部署雙服務或未設定 scoped token 時預設 all 保持相容；生產分離需各自啟動 `training_service:app`／`evaluation_service:app` 並設定 token。
- 封裝版 bundled Python 增加 App 體積（MNE／SciPy／onnxruntime 等）；以獨立 build 目錄打包且交由使用者決定何時 `dist:mac:arm64`。
