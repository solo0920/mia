# Spec Delta

## ADDED Requirements

### Requirement: 自動化 API 的服務角色分類

`backend/server/service_roles.py` SHALL 將 automation hpo／triggers 分類為 `training`、evaluations／promotions／deploy 分類為 `evaluation`、context／provenance／quality 分類為 `shared`。角色分離啟用時不符角色 MUST 回 `403 SERVICE_ROLE_FORBIDDEN`；設定 service token 時缺少或錯誤 token MUST 回 `401 SERVICE_TOKEN_REQUIRED`／`SERVICE_TOKEN_INVALID`；未設定角色 MUST 維持 `all` 相容。

#### Scenario: training 角色可存取 HPO 與重訓觸發
- **WHEN** `MIA_BACKEND_SERVICE_ROLE=training` 且設定 training token，呼叫 automation hpo／triggers 與 evaluations／promotions
- **THEN** hpo／triggers 以 training token 成功，evaluations／promotions 回 `403 SERVICE_ROLE_FORBIDDEN`；evaluation 角色情境相反

#### Scenario: scoped token 驗證與 shared context
- **WHEN** 設定 training／evaluation service token 後以錯 token 或省略 token 呼叫對應自動化路徑
- **THEN** 回 `401 SERVICE_TOKEN_INVALID`／`SERVICE_TOKEN_REQUIRED`；shared 的 automation context 依 shared 規則可存取
