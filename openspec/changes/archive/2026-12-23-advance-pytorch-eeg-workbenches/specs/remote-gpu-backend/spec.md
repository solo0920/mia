# Spec Delta

## ADDED Requirements

### Requirement: 訓練與評估服務角色分離與 scoped token

後端 SHALL 支援 `MIA_BACKEND_SERVICE_ROLE=all|training|evaluation`（預設 `all`）與 `MIA_TRAINING_SERVICE_TOKEN`／`MIA_EVALUATION_SERVICE_TOKEN` scoped Bearer token。角色不符 MUST 回 `403 SERVICE_ROLE_FORBIDDEN`；缺少或錯誤 service token MUST 回 `401 SERVICE_TOKEN_REQUIRED`／`SERVICE_TOKEN_INVALID`。`GET /api/v1/service/status` SHALL 回傳角色、可用角色與 token 設定布林且不洩漏 token；`training_service:app`／`evaluation_service:app` MUST 以對應角色啟動並共用路由表。

#### Scenario: training 角色阻擋 evaluation 路徑
- **WHEN** 後端以 `MIA_BACKEND_SERVICE_ROLE=training` 啟動並設定 service tokens，請求 `/api/v1/model-trust/artifacts` 或 `/api/v1/pytorch/workbench/evaluations`
- **THEN** 回應 `403 SERVICE_ROLE_FORBIDDEN`；training 路徑帶錯誤或 evaluation token 回 `401`，帶正確 training token 可存取

#### Scenario: evaluation 角色與 service status
- **WHEN** 後端以 `evaluation` 角色啟動
- **THEN** `/api/v1/service/status` 顯示 role=evaluation／roles 僅 evaluation；model-trust 路徑可存取而 training 路徑被 403 拒絕

#### Scenario: 預設 all 相容
- **WHEN** 未設定 `MIA_BACKEND_SERVICE_ROLE`
- **THEN** 行為與既有單程序後端相容，training／evaluation 路徑皆可用，token 檢查沿用全域／服務 token 規則
