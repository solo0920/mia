# Tasks

## 1. 後端：研究實驗引擎

- [x] 1.1 新增 `backend/pytorch_workbench/experiments.py`：multi_seed／k_fold／ablation 正規化、受試者 k-fold 切分、trial/摘要、bootstrap CI、Cohen's d 與小樣本警語。
- [x] 1.2 擴充 `backend/pytorch_workbench/worker.py`：回傳 `perSubject`、`aurocMacro` 等欄位與 `ablation` 通道遮蔽（`ABLATION_CHANNEL_NOT_FOUND`）。
- [x] 1.3 擴充 `WorkbenchManager`（experiments 狀態、`submit_experiment`／查詢／背景執行／jobId 重用快照）與 `backend/server/pytorch_models.py` endpoints。
- [x] 1.4 新增 `backend/tests/test_pytorch_workbench_experiments.py` 與 Docker nested job dir 測試；修正 container data-root 包含 job-dir 邊界。

## 2. 後端：模型版本生命週期

- [x] 2.1 新增 `backend/model_trust/lifecycle.py`：不可變修訂快照、hash 驗證、candidate→reviewed→promoted→retired、promoted 需 passed Gate、model card／lineage。
- [x] 2.2 新增 `/api/v1/model-trust/lifecycle/versions` 與 transition endpoints、gateReport 引用驗證與 audit allowlist 更新。
- [x] 2.3 新增 `backend/tests/test_model_trust_lifecycle.py` 涵蓋狀態機、Gate 擋關、tamper 偵測、API 與 audit。

## 3. 主程序與前端整合

- [x] 3.1 擴充 shared types／channels、`PyTorchService` 驗證與 HTTP、IPC handlers、preload bridge 與 mock helpers。
- [x] 3.2 擴充 PyTorch store；新增 `PyTorchExperimentsPanel`／`PyTorchLifecyclePanel` 並整合至模型驗收畫面；訓練／驗收顯示 worker runtime。
- [x] 3.3 新增 renderer／service／IPC 測試（多 seed/k-fold/ablation、人工生命週期轉換、未通過 Gate 擋 promoted、worker runtime 顯示）。

## 4. 文件、規格與驗證

- [x] 4.1 更新 README、`docs/pytorch-workbench-runtime.md`、`openspec/specs/pytorch-model-workbench/spec.md`；建立本 change 紀錄。
- [x] 4.2 執行 backend（479 passed／2 skipped）、frontend（801 passed／3 skipped）、typecheck、`npm run test:e2e` 與 `openspec validate --specs --strict` 通過。
- [x] 4.3 部署 x570 後端（health／context／experiments／lifecycle endpoints 驗證）並重新打包 macOS App 更新 `/Applications/MIA Workstation.app`（codesign 驗證通過）。

## 5. 人工驗收

- [x] 5.1 [使用者驗收] 使用者人工審閱研究實驗、模型生命週期與 Docker runtime UI 改動、測試結果與邊界行為後自行勾選；AI 不代勾。
