# Tasks

> 本 change 僅建立規劃文件、現況盤點、相容性矩陣、A0／A1 驗收條件與風險清單；**不修改 App 程式碼、不開始 A0 實作、不執行 Apply、不 commit、不改動既有 OpenSpec changes**。以下規劃任務於文件建立完成後勾選；`[使用者驗收]` 由使用者人工審閱後自行勾選。

## 1. 契約與 Model Trust 規格

- [x] 1.1 建立 `proposal.md`：說明現況缺口、planning-only 範圍、新增與修改的 capabilities、後續 change 邊界。驗證：proposal 含 Why／What Changes／Capabilities／Impact，且明示不修改 App 程式碼。
- [x] 1.2 建立 `design.md`：定案新契約視窗半開區間 `[tmin, tmax)` 與 `n_times`（4 s @160 Hz = 640、MNE 641 丟尾點、legacy 385 唯讀）；定案 parity 只比較相同契約路徑且 zero-phase／causal 不要求數值一致；定案 canonicalization／`contract_sha256`／`stats_sha256`、單位、參考與 EA 降秩、標準化 profile、事件時間與 marker、legacy 政策、A1 預設門檻與 E 邊界。驗證：`design.md` 含 Goals／Non-Goals、逐項 Decisions、Risks／Trade-offs、Migration Plan 與 Open Questions。
- [x] 1.3 建立 delta specs：
  - `specs/eeg-preprocessing-contract/spec.md`（new capability）
  - `specs/eeg-model-trust-evaluation/spec.md`（new capability）
  - `specs/pytorch-model-workbench/spec.md`（modified capability）
  - `specs/eeg-analysis-contracts/spec.md`（modified capability）
  驗證：四份 delta spec 使用 ADDED Requirements 與 Requirement／Scenario 格式，涵蓋 schema、canonical hash、視窗、單位／EA／參考／標準化、時鐘／marker、parity／legacy、A1 Gate、資料充足性、raw 壓力測試、ablation、報告邊界與舊 Recipe 相容。
- [x] 1.4 建立 `inventory-and-compatibility.md`：盤點現有 Viewer／分析工作台／PyTorch 工作台／候選搜尋／串流／治理與評估程式碼現況與檔案依據，列出前處理熱點、缺口與相容性矩陣（新舊模型、Recipe、資料切分、外部資料、候選搜尋、串流、Evaluation Center、audit）。驗證：每個現況與後續動作可對照實際 repo 檔案或既有文件，無宣稱已實作不存在的功能。
- [x] 1.5 建立 `acceptance-and-risks.md`：列出本 planning change 驗收、A0 實作驗收條件、A1 程序與 provisional 四態數值門檻表（PASS／FAILED／INCONCLUSIVE／NOT_EXECUTED）、聚合規則、報告欄位、EA 測試案例、四態邊界案例、A1 實作驗收、統計限制、風險清單與待確認事項。驗證：A1 門檻含最低 5 位 development subjects／2 recordings／每類 10 trials／5 seeds／1000 次 subject-level bootstrap、pilot（S001–S008，S009–S010 不足正式 holdout）與 S011+ 正式 final holdout（預先註冊選取、QC、目標 20 最低 10）、由 raw 重做且保留 60 Hz notch 的壓力測試。
- [x] 1.6 依 2026-12-22 第二輪審閱修訂：固定 `reference → EA`（rank-aware；`EA → reference` 僅實驗比較）；A1 分 pilot／正式 final holdout、程序可凍結但數值門檻 provisional、ablation 以 subject mean／CI 判定、>40 Hz 壓力測試保留 60 Hz notch、Legacy 385 唯讀且不做遷移工具、補 E 欄位與既有格式對應表。驗證：相關文件一致並通過 strict validation。
- [x] 1.7 依 2026-12-22 第三輪審閱修訂：A1 Gate 改四態 `passed/failed/inconclusive/not_executed`，新增互斥判定與邊界案例表（stress FAILED 維持 `p ≥ c+0.20` 或 `L > c+0.10`），正式 Gate 先檢查 threshold_status（未 confirmed 一律 not_executed、pilot 只列 observations）；更正 `eegmmidb` 上游 109 位／repo 目前 S001–S010，S011+ 以預先註冊固定規則與 QC 選取（目標 20、最低 10）；EA 規則改為 rank-deficient 預設 truncate、floor 僅明示且不恢復秩，新增 `eigenvalue_policy`／`truncated_eigenvalue_count`／`floored_eigenvalue_count`／`raw_condition_number`／`effective_condition_number` 與降秩測試案例；E additive 明確 legacy 不回填；補後續 A0／A1 規格歸屬。驗證：相關文件一致並通過 strict validation。
- [x] 1.8 依 2026-12-22 第四輪審閱修訂：補齊統計一致性規則（受試者為單位、每位受試者先平均 5 seeds 後 subject-level bootstrap、CI 必須有限且包含點估計、無效統計 `not_executed`）；S011+ holdout 使用鎖定順序與「同資料集 subject-independent final holdout」命名；EA 演算法細節（`covariance_estimator=center_sample`、`relative_eigen_floor` v1 固定預設 `1e-6`、`relative_psd_tolerance` 預設 `1e-9`、負特徵值與 condition number 定義、metadata canonical hash）；**EA 契約 v1 的 \(\bar{R}\) 只由指定校準段以 float64 估計後凍結，記錄校準來源資料與 `calibration_sha256`／`rbar_sha256`，評估資料不得參與，離線與線上共用同一矩陣**；補 A0 legacy 必要測試；delta specs 標明「A0／A1 尚未實作」；將 3.1／3.2 改為移交 `add-eeg-model-trust-evaluation` 的非任務紀錄。驗證：相關文件一致並通過 strict validation。

## 2. 文件一致性與邊界確認

- [x] 2.1 交叉檢查 `proposal.md`、`design.md`、delta specs、`inventory-and-compatibility.md`、`acceptance-and-risks.md` 的欄位、門檻、狀態與 legacy 政策一致；確認 `docs/eeg-engineering/07-a0-a1-next-step-plan.md` 與變更後的審閱要求一致。驗證：無互相矛盾（例如視窗語意、legacy 385 點、A1 狀態優先序、EA 正則化、raw 壓力測試）。
- [x] 2.2 確認本次僅新增 `openspec/changes/add-eeg-preprocessing-contract-and-model-trust/` 下規劃文件；不修改 `backend/`、`src/`、`tests/`、既有 active／archive changes 或 App 設定。驗證：`git status --short` 僅顯示本 change 目錄（及先前既有文件工作樹狀態未由本任務改動）。
- [x] 2.3 執行 strict validation。驗證：`openspec validate add-eeg-preprocessing-contract-and-model-trust --strict` 通過；失敗時修正規劃文件後重跑。

## 3. 已決策紀錄與移交（非本 change 實作／驗收任務）

- **已決策紀錄（僅規劃決策，不代表程式實作或人工驗收完成）**：使用者已接受 E additive extension 方向（沿用既有 Governance／Snapshot／Audit／Evaluation Center，缺口以 additive 欄位／事件補齊，不重構；legacy 紀錄不回填既有不存在的 hash／approval／audit／CI／Gate metadata）。此紀錄不是 `[x]` 實作任務，實際補齊待後續 A0／A1 change。
- **移交至後續 `add-eeg-model-trust-evaluation`（未完成、不屬於本 change、不可標成完成）**：
  - **移交 A1-1（原 3.1）**：A1 數值門檻於 pilot／baseline 後由人工凍結；確認前正式 Gate 維持 `not_executed`（pilot 只列 observations）。
  - **移交 A1-2（原 3.2）**：依預先註冊規則執行 S011+ 正式 final holdout 的選取與 QC（目標 20 位、最低 10 位；160 Hz／64 通道／T1-T2 事件／完整性／無重複），記錄排除原因證據、QC 規則版本、執行日期與前後數量，並更新 manifest／approval／lockfile 後下載；正式評估前鎖定 model／contract／protocol；完成前正式 A1 維持 `not_executed`。

## 6. 人工驗收

- [x] 6.1 [使用者驗收] 審閱 `proposal.md`、`design.md`、delta specs、`inventory-and-compatibility.md`、`acceptance-and-risks.md` 與 `tasks.md`，確認：(1) 新契約採 `[tmin, tmax)` 半開區間且舊 385 模型唯讀、無遷移工具；(2) 參考與 EA 固定 `reference → EA`，rank-deficient 預設 `truncate`、`floor` 僅明示且不恢復秩，EA 契約 v1 的 \(\bar{R}\) 只由指定校準段以 float64 估計後凍結、記錄來源與 `rbar_sha256`、評估資料不參與、離線線上共用；parity 只比較相同契約路徑；(3) A1 採四態、正式 Gate 先檢查 threshold_status（未 confirmed 一律 not_executed）、受試者層級統計與多 seed 聚合、CI 有效性、pilot S001–S008 與 S011+ 同資料集 subject-independent final holdout（預先註冊選取、QC、使用鎖定、目標 20 最低 10）分開、ablation 以受試者平均＋CI、壓力測試由 raw 重做並保留 60 Hz notch；(4) E 欄位對應表與缺口可接受且 legacy 不回填；(5) A0／A1 尚未實作且本次未改 App 程式碼、未勾選本項；確認後才由使用者自行勾選。

## 後續 change（不在本 change 任務範圍）

- A0 實作：待本 planning change 經使用者審閱並由使用者勾選 6.1 後歸檔，再另開 `add-eeg-preprocessing-contract`；只引用歸檔後的主規格（`eeg-preprocessing-contract`／`eeg-analysis-contracts`／`pytorch-model-workbench`），不複製第二份契約規格；依指示先寫測試再實作，只做 A0，不 commit。
- A1 實作：另開 `add-eeg-model-trust-evaluation`，引用主規格 `eeg-model-trust-evaluation`／`pytorch-model-workbench`；承接上述移交 A1-1／A1-2，執行 pilot／baseline 門檻凍結與 S011+ 選取／QC／治理上線；正式 Gate 在門檻 confirmed 與 final holdout 上線前維持 `not_executed`。
- A2 可解釋性、B1 離線分析基礎、C 即時串流最小切片與 E 治理實作各自另案；B2 與 D 延後。
