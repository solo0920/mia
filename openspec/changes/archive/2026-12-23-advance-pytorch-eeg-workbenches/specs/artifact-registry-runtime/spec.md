# Spec Delta

## ADDED Requirements

### Requirement: 模型匯出 Artifact Registry 登錄與不可變治理

系統 SHALL 提供不可變 Artifact Registry（`<data_root>/model-registry/artifacts/`）與受保護 API `/api/v1/model-trust/artifacts`。註冊 MUST 驗證 SHA-256、format、size、hash、安全 id 與 `registeredBy`，紀錄 MUST write-exclusive／唯讀、以 canonical `record_sha256` 驗證完整性並標示 `source_unverified`／`restricted_governance`／`local_only`、禁止遠端傳輸。衝突回 `ARTIFACT_CONFLICT`；PyTorch 匯出成功後 SHALL 自動登錄，失敗 MUST 保存 `artifactRegistryError`；Audit 與 UI SHALL 顯示登錄結果。

#### Scenario: 首次登錄與冪等重送
- **WHEN** 以相同匯出 payload 註冊 artifact 兩次
- **THEN** 回傳相同 `artifact_id` 與 `record_sha256`；清單僅一筆且分類為 restricted_governance／local_only／禁止遠端傳輸

#### Scenario: 衝突與竄改偵測
- **WHEN** 相同 SHA-256 以不同 size 重新註冊，或已儲存紀錄被修改
- **THEN** 衝突回 `ARTIFACT_CONFLICT`；竄改於讀取時回 `ARTIFACT_INTEGRITY_FAILED`，不將損毀紀錄視為有效

#### Scenario: 匯出後自動登錄與失敗揭露
- **WHEN** PyTorch 模型匯出成功
- **THEN** 匯出報告含 `artifactId` 與 registry record hash；若 registry 失敗則含 `artifactRegistryError` 且不宣稱已登錄
