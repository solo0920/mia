# Proposal

## Why

PyTorch 工作台已具備後端訓練、模型驗收、A1 Model Trust Gate、可選 Docker worker 與治理 UI；`docs/pytorch-workbench-runtime.md` 的下一階段仍缺多 seed／subject-wise k-fold／channel ablation 研究實驗與模型版本生命週期。使用者指定在 Docker worker 後優先補齊 multi-seed／ablation／生命週期，讓小樣本結果有信賴區間、變異與防捷徑對照，並以不可變紀錄管理 candidate→reviewed→promoted→retired。

## What Changes

- 新增 `backend/pytorch_workbench/experiments.py` 與 `WorkbenchManager` 方法：支援 `multi_seed`、`k_fold`、`ablation` 研究實驗；可由已完成訓練工作重用原始碼快照／設定或顯式提交；保存 trials、per-subject 指標、摘要與 canonical `experimentSha256`。
- 擴充 worker 驗收：回傳 `perSubject` 指標與 `ablatedChannels`，支援推論時遮蔽指定通道（z-score 後設 0）；找不到通道回 `ABLATION_CHANNEL_NOT_FOUND`。
- 實驗摘要包含受試者層級 bootstrap CI、seed 變異、多折覆蓋、ablation 配對差異與 Cohen's d、小樣本警語與非臨床／非因果聲明。
- 新增 `/api/v1/pytorch/workbench/experiments` POST／GET 與 `/{experiment_id}`。
- 新增 `backend/model_trust/lifecycle.py` 與 `/api/v1/model-trust/lifecycle/versions` API：`candidate → reviewed → promoted → retired`，每步人工操作者／理由、不可變修訂快照與 hash 驗證、`promoted` 需引用已儲存且 passed 的 Gate 報告、model card／lineage／audit 整合。
- 主程序 `PyTorchService`、IPC channels、preload bridge、renderer store 與 PyTorch 驗收 UI 新增研究實驗面板與模型版本生命週期面板；訓練／驗收畫面顯示後端 worker runtime 與 digest 前綴。
- 修正 Docker worker 允許 job dir 位於 data root 之下（實際 `<data_root>/pytorch-workbench/...` 佈局）並保留 job dir 不可包含 data root 的邊界。
- 同步 README、runtime 文件與 `pytorch-model-workbench` 主規格；不 commit，不代勾 `[使用者驗收]`。

## Capabilities

### New Capabilities
- 無新增 capability；沿用 `pytorch-model-workbench`。

### Modified Capabilities
- 主規格直接更新 `openspec/specs/pytorch-model-workbench/spec.md`（本 change 設 `skip_specs: true` 以維持既有歸檔慣例）。

## Impact

- 後端：`backend/pytorch_workbench/{manager,worker,experiments,container}.py`、`backend/model_trust/{lifecycle,governance,__init__}.py`、`backend/server/{pytorch_models,model_trust}.py` 與測試。
- 前端：`src/shared/{types,channels}.ts`、`src/main/{pytorch/service,ipc-handlers}.ts`、`src/preload/bridge.ts`、`src/renderer/src/store/pytorch-store.ts`、`PyTorch{Training,Acceptance}View.tsx`、新增 `PyTorchExperimentsPanel.tsx`／`PyTorchLifecyclePanel.tsx`。
- 外部驗證授權 blocker 維持不變；未下載或使用任何未授權資料。
