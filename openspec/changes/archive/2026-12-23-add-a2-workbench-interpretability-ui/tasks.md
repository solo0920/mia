# Tasks

## 1. 實作與測試

- [x] 1.1 新增 `backend/interpretability/workbench.py` 與 `/api/v1/interpretability/workbench/{job_id}`，擷取空間濾波器、解析 montage 座標、產生／儲存可追溯報告。
- [x] 1.2 新增 `PyTorchService.interpretabilityForJob`、`pytorch:interpretability` IPC、preload bridge、store `runInterpretability` 與 PyTorch 驗收畫面 A2 面板（含非臨床聲明與 JSON 匯出）。
- [x] 1.3 更新／新增 backend、renderer、IPC 測試；後端全套、前端全套、typecheck 與 strict validation 通過。

## 2. 人工驗收

- [x] 2.1 [使用者驗收] 使用者人工審閱 A2 workbench 整合改動與測試後自行勾選；AI 不代勾。

## 3. 後續補強（2026-12-23）

- [x] 3.1 A2 topomap 增 canvas 負載圖；E model-card／lineage／audit API 與自動 audit 事件；A1 一次性 metrics→Gate 報告 API；主規格同步為 A0／A1 已實作狀態與 Purpose 更新。
