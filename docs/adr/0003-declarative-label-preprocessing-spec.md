# ADR-0003：宣告式 Label 與 Preprocessing Spec

- 狀態：Accepted（Foundation 設計定案；runtime 實作留待後續 change）
- 日期：2026-12-20
- 相關文件：`openspec/changes/add-ai-platform-foundation/design.md`、`backend/ai_platform/domain.py`、`backend/ai_platform/schemas/ai-platform-foundation.schema.json`

## Context

EEG 研究常把 label 與前處理寫在任意 Python 程式裡：同一段 YAML 或參數文字看似相同，換個函式庫版本或實作細節就得到不同結果；若只 hash 原始 YAML 文字，排版或欄位順序改變就會產生不同 hash。EEGMMIDB 更具體暴露 label 表達力問題：`T1`／`T2` 的語意依 run 類型不同，單純把 annotation code 映射成固定類別會混雜不同任務。

## Decision

### 1. 只接受宣告式、有限 operator 集合的 JSON／YAML

Label spec 與 preprocessing spec MUST 以 schema（JSON Schema 驗證）定義，欄位只能是受控 declarative 欄位；**不接受任意 Python operator**。新增 operator 或改變語意 MUST 以新 schema 版本／OpenSpec change 處理。YAML 與 JSON 等價內容解析後得到相同 canonical JSON 與 hash；hash MUST 對 schema 驗證後的 canonical JSON（sorted keys、UTF-8、無多餘空白）計算 SHA-256，不得直接 hash 原始 YAML 文字。JSON 路徑只用 Python stdlib；YAML 解析使用環境既有 PyYAML（Foundation 未新增依賴）。

### 2. Label spec 必須支援 run／task 條件映射

Label spec 欄位：

- `schema_version`、`spec_id`、`task_name`
- `task_labels[]`：納入分類的語意標籤（不包含 rest）
- `unmapped_policy: "reject"`（不可靜默丟棄未映射 annotation）
- `rules[]`：每條含 `rule_id`、`run_numbers[]`、`annotation_code`、`label`

規則 MUST 能表達「同一 annotation code 在不同 run 代表不同類別」，且同一 `(run, annotation_code)` 不得被多條規則匹配（`LABEL_RULE_CONFLICT`）；未匹配時拒絕（`UNMAPPED_ANNOTATION`）；每個 task label 至少被一條規則映射。

**EEGMMIDB 驗收案例**（已納入紙上演練）：

| Run 類型 | T0 | T1 | T2 |
| --- | --- | --- | --- |
| R04／R08／R12（單側拳頭想像） | rest | imagine_left_fist | imagine_right_fist |
| R06／R10／R14（雙手／雙腳想像） | rest | imagine_both_fists | imagine_both_feet |

若只寫「T1 → class A」而忽略 run 條件，validator 與測試會在 R04/R06 的語意差異上失敗；紙上演練與 `apply_label_spec()` 已驗證此案例。

### 3. Preprocessing operator 必須定義完整運算語意

第一版有限 operator 與必要欄位：

| Operator | 必要語意欄位 |
| --- | --- |
| `bandpass` | `implementation`、`implementation_version`、`l_freq_hz`、`h_freq_hz`、`method`、`phase`、`fir_design`、`fir_window`、`padding` |
| `resample` | `implementation`、`implementation_version`、`sampling_rate_hz`、`method` |
| `epoch` | `implementation`、`implementation_version`、`tmin_s`、`tmax_s`、`reject_by_annotation` |
| `normalization` | `implementation`、`implementation_version`、`normalization_method`、`fit_scope`、`apply_to[]`、`frozen_state_path` |

- Filter／resample 不得只寫 operator 名稱；必須固定實作、版本、filter type/method、phase response、FIR design/window、padding／boundary handling。
- `fit_scope` MUST 為 `train_only`；`apply_to` MUST 涵蓋 `train`、`validation`、`test`。統計參數只能由 train split 計算，並凍結到 model package 的 `frozen_state_path`（例如 `preprocessing_state.json`）；Evaluation Manifest／Report MUST 綁定凍結 `preprocessing_state_sha256`，Evaluation 只能讀取，不得在任何 split 重新 fit（違反時 `PREPROCESSING_STATE_MISMATCH`／`NORMALIZATION_SCOPE_INVALID`）。
- MNE operator 的 `implementation_version` MUST 等於 ExecutionManifest／EvaluationManifest `environment.mne_version`；不一致時 validator 拒絕（`ENVIRONMENT_SPEC_MISMATCH`），避免「同一 spec 文字、不同 MNE 行為」。

### 4. Canonical hash 與變更規則

- Spec 內容驗證通過後才計算 canonical hash；snapshot／manifest/evaluation 綁定 spec hash。
- 任何 spec 內容變動都會改變 hash，必須建立新 snapshot／manifest 版本；不可原地修改既有的 snapshot 或 manifest（immutable 規則）。
- Spec schema 以 `schema_version` 管理，相容變更 additive-only；不相容變更建立新版本，不可重新解釋舊欄位。

## Consequences

- 優點：label／preprocessing 可 diff、可比較、可重現，且 train-only normalization 不會洩漏 test 資訊；EEGMMIDB 的 run-conditioned 標籤可被正確表達。
- 成本：新運算需擴充受控 operator schema，不能任意貼 Python；後續實作必須真的把 filter/normalization 參數套用到 freeze state 並驗證版本。
- 限制：Foundation 只驗證契約與 canonical hash，未實際執行 MNE 前處理或 fit 統計參數；紙上演練的 preprocessing state 為明確標示的 placeholder。
