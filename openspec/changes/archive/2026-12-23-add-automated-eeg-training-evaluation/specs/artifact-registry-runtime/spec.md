# Spec Delta

## ADDED Requirements

### Requirement: 自動化 provenance 與晉升 artifact 登錄

自動化評測與晉升 SHALL 將 ONNX 模型或 promotion 紀錄登錄於不可變 `ArtifactRegistry`，payload MUST 包含 `sha256`、`format`、`sizeBytes`、`jobId`、`modelId`、`version`、`contractSha256`、`checkpointSha256`、`registeredBy` 與 note；Artifact Registry MUST 維持 `local_only` 與 `restricted_governance` 分類，不得允許遠端傳輸。資料 provenance manifest MUST 保存逐檔 SHA-256 與整體 manifest hash，重複登錄相同內容 MUST 為 idempotent，內容衝突或完整性失敗 MUST 明確拒絕。晉升紀錄 MUST 引用 gate report 與 evaluation hash，並在 ledger 留下對應事件。

#### Scenario: 自動化匯出登錄 Artifact Registry
- **WHEN** 自動化評測產生 ONNX 輸出並晉升成功
- **THEN** `GET /api/v1/model-trust/artifacts` 可看到對應 artifact（`format=onnx`、local-only、具 contract／checkpoint hash），重複登錄相同內容回傳相同 artifact id

#### Scenario: 資料 provenance 完整性
- **WHEN** provenance snapshot 檔案在寫入後被修改且呼叫 verify
- **THEN** 回傳 `PROVENANCE_INTEGRITY_FAILED`，不宣稱 provenance 有效
