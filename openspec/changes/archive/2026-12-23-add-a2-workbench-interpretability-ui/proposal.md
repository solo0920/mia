# Proposal

## Why

A2 可解釋性核心模組與 API 已完成，但尚未接到 PyTorch 工作台可操作介面；使用者無法從訓練工作產生、檢視或匯出可解釋性報告。本 change 補齊後端 job 報告端點、主程序服務／IPC、preload bridge、renderer store／UI 與測試，維持非臨床研究聲明與唯讀報告邊界。

## What Changes

- 新增 `backend/interpretability/workbench.py`：由 job 目錄的 `model_meta.json`／checkpoint 擷取 `(K,1,C,1)` 空間濾波器，透過 MNE standard montage（1005 fallback 1020、strip 尾點正規化）對齊座標，產生 topomap／Haufe 報告並寫入 `<data_root>/model-trust/interpretability-reports/<job_id>.json`。
- 新增 `/api/v1/interpretability/workbench/{job_id}`（既有 Bearer token），安全檢查 job id 與 artifacts。
- 擴充 `PyTorchService.interpretabilityForJob`、`pytorch:interpretability` IPC channel、preload bridge、renderer store `runInterpretability` 與 PyTorch 驗收畫面 A2 可解釋性面板（產生報告、峰值／Haufe 摘要、匯出 JSON、研究用途非臨床聲明）。
- 補齊 backend／renderer／IPC 測試；不 commit、不改既有 A2 核心公式與非臨床邊界。

## Capabilities

### New Capabilities
- 無新增 capability 定義。

### Modified Capabilities
- 無規格 delta；設 `skip_specs: true`。

## Impact

- 新增 `backend/interpretability/workbench.py`、更新 `backend/server/advanced.py`、`src/main/pytorch/service.ts`、`src/shared/{types,channels}.ts`、`src/preload/bridge.ts`、`src/main/ipc-handlers.ts`、`src/renderer/src/store/pytorch-store.ts`、`src/renderer/src/modules/PyTorchAcceptanceView.tsx` 與對應測試。
