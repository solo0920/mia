# eeg-analysis-jobs Specification

## Purpose

定義 MIA 本機 EEG Analysis Job 的生命週期、佇列、隔離 Python worker、進度／取消／逾時、Main 唯一原子發布權、staging／復原清理、audit 事件與缺少 Python／套件時的行為。

## Requirements

### Requirement: 本機 Analysis Job 狀態機與佇列
正式分析 Job MUST 且僅能處於 `queued`、`running`、`cancelling`、`publishing`、`completed`、`failed`、`cancelled` 之一；合法轉移為 `queued → running|cancelled|failed`、`running → publishing|cancelling|failed`、`cancelling → cancelled|failed`、`publishing → completed|failed`。`publishing` 為不可取消的發布臨界區，`completed`／`failed`／`cancelled` MUST 為終止狀態，不得再變更或發布輸出。Main SHALL 以 FIFO 佇列管理正式 Job 並同時至多執行一個 active worker；Preview MUST 使用獨立操作狀態，不進入正式佇列或歷史。重試失敗或取消的 Job MUST 建立新 `job_id`（可記錄 `retry_of`），不得重用舊 staging、partial 輸出或已完成狀態。

#### Scenario: FIFO 執行與完成
- **WHEN** 使用者連續建立兩個合法正式分析 Job
- **THEN** 第一個 Job 依序經 `queued`、`running`、`publishing`、`completed`，完成後第二個才進入 `running`，兩者都有唯一 job_id、進度事件與終止狀態

#### Scenario: publishing 狀態不可取消
- **WHEN** Job 已由 Main 進入 `publishing` 並正在原子發布時收到取消要求
- **THEN** 取消被拒絕／忽略，Job 仍同步完成 atomic rename 並轉為 `completed`，已發布 Artifact 完整保留

#### Scenario: 取消 queued Job
- **WHEN** Job 尚在 `queued` 時收到取消
- **THEN** 狀態直接轉為 `cancelled`，不啟動 worker、不建立可發布 staging、audit 記錄取消原因

#### Scenario: 終止狀態不可重啟
- **WHEN** 已 `completed`、`failed` 或 `cancelled` 的 Job 再次收到執行或取消請求
- **THEN** 狀態不變，回傳已終止／不可操作的可讀錯誤，不執行任何運算或發布

#### Scenario: 重試建立新 Run
- **WHEN** 使用者重試一個 failed／cancelled Job
- **THEN** 建立新 job_id 與新 run 目錄，記錄 `retry_of`，舊 staging 不重用

### Requirement: 隔離 Worker 子程序與 JSON Lines 協定
正式 Run 與 Preview MUST 以本機 Python worker 子程序執行，Main SHALL 延遲至首次分析操作才啟動，沿用既有 Python 解析優先序（設定 pythonPath → `MIA_PYTHON` → 專案／workspace `.venv` → PATH）；worker MUST NOT 開啟網路監聽或對外連線。Main↔worker MUST 使用嚴格 schema 驗證的 JSON Lines over stdio（stdout 僅供協定，stderr 為結構化日誌），拒絕未知欄位／畸形／超長訊息。Worker MUST 只讀取被授權來源、只寫入 Main 指定的 per-run staging，不得寫入來源、正式 `runs/` 或其他路徑；日誌與回應 MUST NOT 洩漏原始樣本矩陣、PHI 原值、secrets 或不必要完整路徑。

#### Scenario: 正常 worker 協定
- **WHEN** Main 啟動 worker 並傳入合法 preview／run 請求
- **THEN** worker 僅透過 stdout JSON Lines 回傳 progress、result／error 與完成訊息，stderr 紀錄無 PHI／secrets，程序正常退出且不遺留子程序

#### Scenario: 畸形輸入與未知欄位
- **WHEN** Main 或 worker 收到含未知欄位、錯誤型別、非有限數或超長內容的協定訊息
- **THEN** 對方拒絕該操作並回傳結構化錯誤，不進入分析階段、不發布輸出

#### Scenario: Worker 只能寫 staging
- **WHEN** worker 執行正式 Run
- **THEN** 所有衍生檔與 manifest 只寫入本次 staging 目錄，來源與正式 `runs/` 未被 worker 寫入或覆寫

### Requirement: Worker 父程序消失與跨平台終止契約
Worker MUST 以獨立監控執行緒／機制持續偵測 stdin EOF（不依賴運算迴圈），父程序消失或 stdin 關閉時 MUST 在 1 秒內中止運算、不發布輸出、嘗試清理暫存並自行退出。Main 的 worker executor MUST 提供平台無關終止契約：先關閉 stdin 要求 graceful exit 並於 grace timeout 等待退出；逾時後強制終止整個程序樹。POSIX（macOS／Linux）SHALL 以獨立 process group 啟動並先送 SIGTERM、grace 後送 SIGKILL（群組）；Windows SHALL 關閉 stdin 等待後以 `taskkill /PID <pid> /T /F` 或等效 Job Object 終止程序樹，不依賴 POSIX signal 語意。兩平台 MUST 等待子程序退出、無殘留子程序、清理可重複執行，且以可注入程序介面測試。

#### Scenario: 父程序 crash 後 worker 自行退出
- **WHEN** Main 程序在正式 Run 或 Preview 執行中異常消失／stdin pipe 關閉
- **THEN** worker 於 1 秒內偵測 EOF、中止運算且不產生正式發布 Artifact，子程序自行結束不殘留

#### Scenario: Windows 與 POSIX 終止策略
- **WHEN** Main 在 grace timeout 內未見 worker 依 stdin close 結束，需強制終止
- **THEN** POSIX 終止整個 worker process group（SIGTERM→SIGKILL），Windows 以 taskkill /T /F 或等效 Job Object 終止程序樹，兩者都等待退出並確認無子程序殘留

### Requirement: Main 唯一發布權、取消語意與驗證競態
Worker MUST NOT 自行發布；Main MUST 為唯一發布者，且取消與發布決策 MUST 由 Main 明確的序列化狀態機／lock 處理（不得僅依賴 JS 單執行緒假設）。Worker 寫 per-run staging 並最後寫 manifest、退出後，Main 驗證未取消、manifest／hash／size／數值與輸入前後 hash 通過；Main 在進入 `publishing` 前最後檢查取消旗標並同步轉入 `publishing` 後直接 atomic rename，其間 MUST NOT 插入 await／計時器／Promise 排程或其他非同步步驟。`publishing` 或 rename 成功後 MUST NOT 接受取消或刪除輸出；取消／逾時／失敗不得發布 Artifact 或誤刪其他 Run。

#### Scenario: 正常發布流程
- **WHEN** worker 成功完成正式 Run 並退出
- **THEN** Main 驗證 worker 已退出、manifest 與所有 hash 後才將完整 staging 目錄 atomic rename 至正式 `runs/<run_id>/`，讀者不會看到部分檔案；成功後才發出 completed 狀態

#### Scenario: 執行中取消與發布競態
- **WHEN** worker 正在處理或剛寫完 staging 時使用者按下取消，且 Main 尚未進入 `publishing`
- **THEN** Main 標記 `cancelling`、終止並等待 worker 退出、清理 staging、不發布任何 Artifact、狀態為 `cancelled`、audit 記錄原因；不會出現半分結果或 completed 狀態

#### Scenario: 取消檢查與 rename 的同步臨界區
- **WHEN** Main 完成驗證並在 `running` 最後檢查取消旗標時無取消，隨即依明確序列化狀態控制同步轉入 `publishing` 並執行 rename
- **THEN** 檢查旗標、狀態轉 `publishing` 與 rename 之間沒有 await／microtask／timer 讓出，取消請求與發布決策交錯時由序列化控制處理而非依賴 JS 單執行緒假設；rename 成功後狀態轉 `completed` 且呈現完整 Run 目錄

#### Scenario: 發布完成後的晚到取消
- **WHEN** Run 已進入 `publishing`、atomic rename 成功或狀態 `completed` 後才收到取消
- **THEN** 取消被拒絕／視為已完成，狀態維持 `completed`，已發布目錄與 Artifact 完整保留不被刪除

#### Scenario: 驗證失敗不得發布
- **WHEN** manifest schema、輸入／Recipe hash、artifact size／SHA-256 或數值往返驗證任一失敗
- **THEN** Job 轉為 `failed`、staging 不發布並清理或標記 incomplete、audit 記錄失敗原因

### Requirement: Staging、Atomic Publish、Crash 復原與清理
分析執行期狀態 MUST 位於 MIA data root 控制目錄（`<MIA_DATA_ROOT>/eeg-analysis/staging/<run_id>/` 與 `<MIA_DATA_ROOT>/eeg-analysis/runs/<run_id>/`），同一檔案系統；staging 與 runs MUST 拒絕 `..`／symlink 逃逸、任意絕對路徑與覆寫既有 run id。Staging MUST 內含所有者中繼資料（pid、程序啟動識別、lock）且可辨識所屬 job／run、可安全清理；manifest MUST 為 staging 中最後寫入的檔案。Main 啟動清理 MUST 只清理可確認所有者已不存在／lock 已釋放的殘留 staging，仍在執行的 worker staging MUST 保留；不得刪除任何有效已發布 `runs/`；清理與復原 MUST 可重複執行且不阻塞主程序。App 關閉 MUST 先依跨平台終止契約中止 active worker、等待退出、清未發布 staging；已發布 Run 不受影響。

#### Scenario: App 中斷後的殘留 staging
- **WHEN** 前一次執行在 staging 留下未完成目錄且其所有者 worker 已不存在，App 重新啟動
- **THEN** Main 辨識該殘留 staging、清理或移至隔離並記錄 audit，不將它視為可載入的正式 Run，也不刪除任何有效已發布 Run

#### Scenario: 啟動清理不刪除仍在執行的 staging
- **WHEN** Main 啟動掃描 staging 時發現所有者 pid／程序識別仍存活且持有效 lock 的目錄
- **THEN** Main 保留該 staging 不得刪除或隔離，待其所有者結束後再於後續掃描清理；不誤刪 active worker 輸出

#### Scenario: 不可路徑與覆寫攻擊
- **WHEN** 請求或內部參數試圖指定含 `..`、symlink、任意絕對路徑或已存在的 run id 作為輸出位置
- **THEN** Main 拒絕並回傳結構化錯誤，不建立目錄、不覆寫既有檔案

#### Scenario: 關閉 App 清理執行中工作
- **WHEN** 分析 Job running 或 Preview 進行中時關閉應用程式
- **THEN** Main 終止並等待 worker 退出、清除未發布 staging、不發布結果；既有已發布 Run 保留，既有 viewer sidecar 清理流程仍正常

### Requirement: 逾時、失敗與清理
Main MUST 以可設定逾時監督執行中 Job（預設 300000 ms，可由 Main options／測試覆寫）；逾時時 MUST 依跨平台終止契約終止 worker（stdin close → grace → POSIX SIGKILL 群組／Windows taskkill or Job Object）、等待退出、清理 staging、標記 `failed`（reason `timeout`）並寫 audit；worker 非零退出、崩潰、協定錯誤、輸入中途變更或驗證失敗 MUST 標記 `failed` 並清理 staging，不得發布。所有清理 MUST idempotent，不因 worker 已退出或重複呼叫而例外；錯誤訊息 MUST 含可讀原因與穩定錯誤碼，不得含 secrets、PHI 或原始樣本內容。

#### Scenario: 分析逾時
- **WHEN** worker 超過設定的 job timeout 尚未完成
- **THEN** Main 送出終止、逾時後 SIGKILL、等待 worker 退出、清理 staging、狀態 `failed` reason `timeout`，不發布任何 Artifact

#### Scenario: Worker 崩潰或非零退出
- **WHEN** worker 執行中非預期結束或回傳非 0 exit code
- **THEN** Job 轉為 `failed`、staging 清理或隔離、無正式 Run 目錄產生、傳回可讀錯誤

### Requirement: Audit 事件與無敏感資訊
Main MUST 以既有 `AuditLogger` 記錄正式 Job 的建立、完成、失敗、取消、逾時與殘留 staging 清理事件，payload 含 job／run id、recipe／input hash、狀態、原因、時間、manifest／artifact hash（如已有）。Audit、日誌與錯誤 MUST NOT 含原始樣本、完整檔案內容、annotation 自由文字、PHI 原值、密碼、API token 或其他 secrets；Preview 不寫 completed 正式 Run audit 事件。

#### Scenario: 成功與失敗 Run 皆有 Audit
- **WHEN** 正式分析 Job 完成、失敗、逾時或被取消
- **THEN** audit JSONL 追加對應事件且包含 job／run 識別、hash、最終狀態與原因（如有），不含原始樣本或 PHI 原值

#### Scenario: 取消 Audit 保留原因與最終狀態
- **WHEN** 使用者在 queued 或 running 階段取消，或執行逾時
- **THEN** audit 保留取消／逾時原因、時間、最終 `cancelled`／`failed` 狀態與是否已清理 staging 的紀錄

### Requirement: Crash 後已發布 Run 的 Audit 補記
Main MUST 於啟動時對 `runs/<run_id>/` 中驗證通過的已發布 Run 核對既有 `eeg_analysis_job_completed` audit。若 atomic rename 成功後、audit 寫入前程序崩潰造成 completed audit 缺失，Main MUST 依該 Run Manifest 冪等補記 completed audit（含 `recovered: true`、run_id、job_id、manifest_sha256、artifact hashes、最終時間）並以 run_id／manifest_sha256 去重；MUST NOT 修改任何 Run 檔案、不得重複追加相同補記、不得將不完整 Manifest 目錄視為可載入或補記為完成。

#### Scenario: rename 後 crash 的補記
- **WHEN** 某 Run 已原子發布且 Manifest 有效，但 crash 造成 completed audit 尚未寫入，App 下次啟動
- **THEN** Main 補記一筆含 `recovered: true` 的 completed audit，Run 檔案與既有 hash 不變，重複啟動不重複追加

#### Scenario: 不完整或無效 Run 不補記
- **WHEN** `runs/` 目錄缺少必要 manifest 欄位或 artifact hash 驗證失敗
- **THEN** Main 不補記 completed audit、不將它列為可載入 Run，回報可讀錯誤並保留檔案供診斷

### Requirement: Runtime 可用性與封裝模式行為
分析功能 MUST 延遲至需要時才啟動 worker，並先驗證可用 Python、MNE>=1.6、NumPy>=1.24、SciPy；缺少或版本不符時 MUST 回傳清楚錯誤與指引，不啟動 worker／埠，不影響既有離線 EEG／PSD／streaming。`electron-builder.yml` `extraResources` MUST 包含完整 `backend/eeg_analysis/` 但不打包 Python／`.venv`；封裝模式找不到可用解譯器或套件時 MUST 顯示明確狀態並停用分析，同時不新增第三方 runtime 套件；Matplotlib 不直接 import。

#### Scenario: 缺少 Python 或必要套件
- **WHEN** 使用者首次嘗試 Preview／Run，但系統找不到可用 Python 或缺少 MNE／NumPy／SciPy
- **THEN** 回傳清楚的缺少執行環境／套件原因與安裝指引，不啟動 worker、不建立 staging、不影響既有 EEG Viewer

#### Scenario: 封裝模式資源與 fallback
- **WHEN** 應用程式以封裝模式啟動且可用的 workspace `.venv` 存在／不存在
- **THEN** 封裝資源含 `backend/eeg_analysis/` 但不含 Python；可用時分析正常啟動，不可用時顯示缺少 Python 狀態且不啟動不必要的子程序或埠，既有離線 Viewer 仍可操作
