# openspec-review Specification

## Purpose

定義 MIA 工作台的 OpenSpec 審核與人工驗收模組（參考 CTS Spec Studio）：在左側 nav 新增 OpenSpec 與驗收按鈕，提供 change 清單、Markdown 文件審閱、互動任務驗收、逐份人工驗收文件通過、歸檔摘要文字與人工點擊的一鍵歸檔，方便快速審視並完成 OpenSpec 流程。

## Requirements

### Requirement: OpenSpec 導覽模組與工作區
應用程式 SHALL 在左側 nav 提供「OpenSpec」按鈕，且 MUST 位於 nav 第一位；應用程式啟動時 SHALL 預設開啟 OpenSpec 模組（`activeModule` 預設為 `openspec`）。模組 SHALL 顯示工作區根目錄（`MIA_OPENSPEC_ROOT` → 開發模式專案根目錄 → `~/projects/mia` → 目前工作目錄）、待審 changes、已歸檔 changes 與主規格清單。每個待審 change SHALL 顯示名稱、摘要、狀態、任務進度與歸檔阻擋原因；已歸檔 change SHALL 顯示歸檔日期與唯讀文件。aside 分組 SHALL 可展開／收合，預設僅「待審 changes」在有待處理項目時展開，「已歸檔」與「主規格」預設收合。找不到工作區時 SHALL 顯示明確引導。

#### Scenario: 預設開啟 OpenSpec 模組
- **WHEN** 應用程式啟動
- **THEN** 左側 nav 第一個按鈕為「OpenSpec」且標示 `aria-current="page"`，主區域顯示 OpenSpec 模組內容

#### Scenario: 開啟 OpenSpec 模組
- **WHEN** 使用者點擊 nav 的「OpenSpec」按鈕
- **THEN** 模組載入並在 aside 顯示待審 changes 與已歸檔 changes，預設選取第一個待審 change

#### Scenario: 預設僅展開待處理分組
- **WHEN** 開啟 OpenSpec 模組且有至少一筆待審 change
- **THEN** 「待審 changes」分組展開顯示待審項目；「已歸檔」與「主規格」分組預設收合，點擊分組標題才展開

#### Scenario: 沒有待審 change
- **WHEN** 開啟 OpenSpec 模組且待審 changes 為 0
- **THEN** 「待審 changes」分組預設收合，不展開空白清單

#### Scenario: 沒有工作區
- **WHEN** 找不到包含 `openspec/changes` 的工作區
- **THEN** 顯示找不到工作區的說明與 `MIA_OPENSPEC_ROOT` 設定提示，不崩潰

### Requirement: OpenSpec 外部變更自動更新
主程序 SHALL 監看 OpenSpec 工作區的 `openspec/`（優先使用遞迴 `fs.watch`，平台不支援時退回 fingerprint 輪詢），檔案變更經 350ms debounce 後透過 allowlist 事件通道 `openspec:changed` 通知 renderer。Renderer 收到事件後 SHALL 自動重新讀取 `openspec:overview` 與目前選取文件（保持目前選取的 change／文件），並在文件工具列顯示「已自動重新載入更新（時間）」提示；切換進入 OpenSpec 模組時亦 SHALL 重新載入最新資料。

#### Scenario: 外部更新 tasks.md
- **WHEN** 使用者在 MIA 外部修改 `openspec/changes/<change>/tasks.md`
- **THEN** 主程序觸發 `openspec:changed`，前端自動更新任務進度、checkbox 狀態與文件內容並顯示重新載入提示

#### Scenario: 重新進入 OpenSpec 模組
- **WHEN** 使用者切換到其他模組後再次進入 OpenSpec
- **THEN** 模組重新讀取工作區最新 overview 與文件，不顯示舊快取資料

### Requirement: OpenSpec 文件審閱與歸檔摘要
主區域 SHALL 以分頁呈現所選 change 的文件與虛擬「歸檔摘要」分頁，分頁順序 MUST 為 `Tasks`（`tasks.md`）、`Proposal`、`Design`、各 delta spec 文件、`歸檔摘要`；`Tasks` MUST 位於第一位並為預設選取與預設顯示文件。Markdown SHALL 安全渲染（不使用 `dangerouslySetInnerHTML`），支援標題、段落、清單、程式碼區塊、引用、表格與行內格式。歸檔摘要 SHALL 整理狀態、任務進度、驗證結果、工作區路徑、文件清單、規格變更統計與歸檔前檢查，並提供複製按鈕。右側資訊面板 SHALL 顯示所選 change 的狀態、文件、未完成任務、規格變更統計、工作區資訊與重新整理按鈕。

#### Scenario: 預設顯示 Tasks
- **WHEN** 開啟 OpenSpec 模組或選擇一個待審 change
- **THEN** 分頁列第一個分頁為 `Tasks` 且為選取狀態，主區域顯示 `tasks.md` 內容與互動 checkbox

#### Scenario: 切換文件分頁
- **WHEN** 使用者點擊「Proposal」、「Design」或「Tasks」分頁
- **THEN** 主區域載入並渲染對應 Markdown 文件

#### Scenario: 檢視與複製歸檔摘要
- **WHEN** 使用者點擊「歸檔摘要」分頁並按「複製歸檔摘要」
- **THEN** 顯示整理後的 Markdown 摘要，複製內容包含 change 名稱、任務進度、規格變更與歸檔前檢查

### Requirement: 任務快速驗收與樂觀鎖
`tasks.md` 預覽中的任務項目 SHALL 提供可點擊 checkbox 與 task 文字（`role="checkbox"`）：未完成項目前方顯示 `☐` 且整列使用 `--gold`（`#e8c66a`）顏色，已完成項目前方顯示 `☑` 並使用一般文字顏色。點擊即切換完成狀態並寫回 `tasks.md`；寫入 MUST 以整檔 `baseHash` 做樂觀鎖，只替換目標行 checkbox 並 atomic rename，檔案被外部修改時 MUST 拒絕並提示重新載入。`[使用者驗收]` 任務顯示「人工驗收」標籤，其 checkbox MUST 唯讀停用且不可手動點選；主程序 toggleTask MUST 拒絕（`ACCEPTANCE_TASK_MANAGED`）。已歸檔 checkbox 唯讀；待審 change 的 tasks 工具列不提供批次勾選，改由「Apply」按鈕啟動實作套用流程。

#### Scenario: 勾選任務
- **WHEN** 使用者在待審 change 的 tasks 分頁點擊未完成任务
- **THEN** checkbox 變為已勾選、寫回 `tasks.md`，aside 進度與 Archive 按鈕狀態同步更新

#### Scenario: 檔案已被外部修改
- **WHEN** 使用者切換任務時 `tasks.md` 的 hash 與載入時 baseHash 不符
- **THEN** 後端拒絕寫入並回傳可讀錯誤，UI 顯示錯誤訊息

#### Scenario: 已歸檔唯讀
- **WHEN** 檢視已歸檔 change 的 tasks 文件
- **THEN** checkbox 停用，不提供切換或一鍵歸檔

### Requirement: Apply 一鍵套用實作任務
待審 change 的 tasks 工具列 SHALL 提供「Apply」按鈕（取代批次標記完成）；按下後主程序 MUST 在 OpenSpec 工作區以 `opencode run --auto --format json` 啟動 OpenCode 套用流程，提示 agent 依 `openspec instructions apply` 與 `tasks.md` 順序完成所有未完成的實作任務，且 MUST NOT 勾選 `[使用者驗收]` 或執行 `openspec archive`。執行中 SHALL 停用重複啟動、任務切換與一鍵歸檔；完成後 SHALL 顯示「Apply 完成，等待使用者驗收」；失敗或無實作任務待辦時 SHALL 顯示可讀原因或停用按鈕。主程序啟動時 Apply 狀態 SHALL 重設為 `idle`，UI 於模組啟用、外部檔案變更與 Apply 狀態事件時 MUST 重新取得實際狀態，不得殘留過期的執行中或取消中訊息。

#### Scenario: 按下 Apply 套用所有實作任務
- **WHEN** 使用者在有待完成實作任務的待審 change 點擊「Apply」
- **THEN** 主程序以 `opencode run --auto --format json` 啟動 OpenCode 套用流程，所選 change 的按鈕變成「取消」，agent 依 tasks 順序完成實作任務、每項驗證通過才勾選、不擅自擴大範圍且不勾選 `[使用者驗收]`

#### Scenario: Apply 完成後交給使用者驗收
- **WHEN** Apply 流程結束且所有實作任務皆已勾選
- **THEN** UI 顯示「Apply 完成，等待使用者驗收」，唯一的 `[使用者驗收]` 任務維持未勾選，由使用者自行審閱後勾選

#### Scenario: 只剩人工驗收時停用 Apply
- **WHEN** 所有實作任務均完成、只剩 `[使用者驗收]` 任務未勾選
- **THEN** Apply 按鈕停用，tooltip 顯示「實作任務已完成，等待使用者驗收」，工具列顯示「實作任務 n/n 完成，等待使用者驗收」與 100% 的實作任務進度（即使主程序剛啟動、狀態為 `idle` 亦然），並顯示等待驗收狀態的 OpenCode 處理流程區塊

#### Scenario: 重新開啟模組同步 Apply 狀態
- **WHEN** 使用者切換至 OpenSpec 模組或外部修改 OpenSpec 檔案後重新載入
- **THEN** UI 向主程序重新取得 Apply 狀態並覆蓋先前顯示，避免看到過期的 `Applying…`、取消中或執行中狀態

#### Scenario: Apply 失敗
- **WHEN** OpenCode CLI 找不到、agent 非零結束，或結束後仍有實作任務未完成
- **THEN** Apply 狀態變為失敗並顯示可讀原因，人工驗收任務維持未勾選

#### Scenario: OpenCode CLI 解析順序
- **WHEN** 主程序啟動 Apply 流程
- **THEN** CLI 依序解析 `MIA_OPENCODE_BIN`／`OPENCODE_BIN`、`~/.opencode/bin/opencode`、Homebrew／`/usr/local/bin`、PATH，找不到時顯示可讀錯誤

### Requirement: Apply 檢查記錄與最新結果
Apply 失敗時主程序 SHALL 記錄檢查結果與時間（`checks`）；重新載入、模組啟用或工作區檔案變更時 MUST 依目前 `tasks.md` 重新檢查並附加最新檢查記錄。若最新檢查確認已無未完成實作任務，SHALL 將狀態更新為已完成並顯示「先前的 Apply 失敗已解決」與最新通過結果，不得再以失敗徽章或過期訊息誤導使用者問題仍存在。UI SHALL 列出每筆檢查記錄的時間與結果，並明確標示最新檢查結果。

#### Scenario: Apply 失敗列出檢查記錄與時間
- **WHEN** Apply 流程失敗
- **THEN** Apply 狀態包含至少一筆含時間、失敗結果與原因的檢查記錄，UI 於 OpenCode 處理流程列出檢查記錄與時間並標示最新檢查結果

#### Scenario: 過期 Apply 失敗重新檢查後顯示最新結果
- **WHEN** 主程序載入先前保存的 Apply 失敗狀態，或工作區 `tasks.md` 後續被修改
- **THEN** 主程序依目前 `tasks.md` 重新檢查並記錄新的檢查時間與結果；若所有實作任務已完成，狀態改為已完成且顯示已解決訊息與最新通過結果，錯誤提示不再顯示為目前失敗

### Requirement: Apply 執行中取消
Apply 執行中所選 change 的 Apply 按鈕 SHALL 變成「取消」按鈕；點擊 MUST 立即中斷 OpenCode 子程序（POSIX 對 process group 送出 SIGTERM，1.8 秒未結束再送 SIGKILL；Windows 使用 `taskkill /T /F`），狀態轉為 `cancelled` 並顯示「Apply 已取消」，保留已完成的任務進度；取消中按鈕 SHALL 顯示「取消中…」並停用。

#### Scenario: Apply 執行中取消
- **WHEN** 使用者在 Apply 執行中點擊已變成「取消」的按鈕
- **THEN** 主程序立即中斷 OpenCode 子程序，狀態轉為 `cancelled`，按鈕恢復為「Apply」，顯示「Apply 已取消」通知與標記為已取消的 OpenSpec 驗證 span；已完成的實作任務保留，`[使用者驗收]` 維持未勾選

### Requirement: Apply 處理流程 waterfall 與事件追蹤
所選 change 的 Apply 正在執行或已有結果時，UI SHALL 以「OpenCode 處理流程」waterfall 顯示處理階段與時間線；主程序 SHALL 解析 OpenCode `--format json` 的 NDJSON 事件為階段、span、Token 與耗時追蹤。

#### Scenario: OpenCode 處理流程 waterfall
- **WHEN** 所選 change 的 Apply 正在執行或已有結果
- **THEN** 工具列下方顯示 waterfall：header 顯示總耗時、狀態徽章、Session 與開始時間，並提供可收合／展開整段流程的切換按鈕（`aria-expanded`／`aria-controls`，預設展開，收合後仍保留 header 與總耗時）；摘要顯示步驟數、工具呼叫數、Token 統計與實作任務已完成數／總數及百分比，並保留 `role="progressbar"` 與 `aria-valuenow`／`aria-valuemax`／`aria-valuetext`（排除 `[使用者驗收]` 任務）；每階段一列顯示色點、階段名稱、說明、累計耗時與 span 數，並以比例 timeline bar 顯示各 span 的起訖位置；階段可展開檢視 span 明細

#### Scenario: 收合與展開 OpenCode 處理流程
- **WHEN** 使用者點擊 OpenCode 處理流程 header 的收合／展開按鈕
- **THEN** 收合時隱藏檢查記錄、摘要與階段清單，header 仍顯示狀態徽章與總耗時，按鈕 `aria-expanded=false` 且可再次點擊展開全部內容；`aria-controls` 指向流程內容區塊

#### Scenario: 階段分類
- **WHEN** 主程序收到 OpenCode 事件
- **THEN** 事件依序歸類為 OpenCode 啟動、Agent 步驟、搜尋與定位、讀取檔案、修改檔案、執行指令、任務清單、其他工具、回覆輸出與 OpenSpec 驗證階段

#### Scenario: 解析 OpenCode NDJSON 事件
- **WHEN** OpenCode CLI 輸出 `step_start`、`tool_use`、`text`、`step_finish` 或 `error` NDJSON 事件
- **THEN** 主程序解析事件為 session、Agent 步驟、工具分類、回覆輸出、Token 與耗時追蹤資料，非 JSON 輸出退回文字紀錄且不中斷流程；完成後附加 OpenSpec 驗證 span

### Requirement: Tasks 最後一項人工驗收規則
每個 change 的 `tasks.md` SHALL 將人工驗收設為全部實作任務之外獨立新增的最後一項：若共有 n 項實作任務，第 n+1 項 MUST 為唯一一項 `[使用者驗收]` 任務（本專案以獨立分組 `## 6. 人工驗收` 的 `6.1 [使用者驗收]` 表示），不得在各分組重複插入人工驗收任務。此任務 MUST 由使用者逐項驗收後由驗收流程自動勾選，checkbox 不可手動點選；AI MUST NOT 代勾、代取消或捏造驗收結果。Apply 流程與任何批次操作 SHALL NOT 勾選 `[使用者驗收]` 任務；套用提示與文件 SHALL 說明此規則。

#### Scenario: 全部實作任務後為唯一人工驗收
- **WHEN** 檢視 change 的 `tasks.md`
- **THEN** 全部實作任務（n 項）之後只有第 n+1 項獨立的人工驗收任務，且沒有在其他分組重複的人工驗收項目

#### Scenario: Apply 不代勾人工驗收
- **WHEN** 使用者點擊 Apply 並完成所有實作任務
- **THEN** 只有非 `[使用者驗收]` 任務被勾選，人工驗收項目維持原狀態並由使用者自行驗收

#### Scenario: 驗收自動勾選後不再顯示等待驗收
- **WHEN** 只剩人工驗收任務且驗收流程因驗收項目／文件全數通過而自動勾選該 `[使用者驗收]` 任務
- **THEN** 工具列顯示「可準備歸檔」，OpenCode 處理流程（無執行工作階段時）狀態徽章由「等待驗收」更新為「已驗收」並提示人工驗收已完成可準備歸檔；驗收取消而取消勾選時恢復「等待驗收」

### Requirement: 人工點擊一鍵歸檔
「一鍵歸檔」按鈕 SHALL 僅在 change 未歸檔、`tasks.md` 存在且 `completedTasks === totalTasks`（>0）、`openspec validate --strict` 通過、OpenSpec CLI 可用且無歸檔阻擋時啟用；停用時 SHALL 以 tooltip／`aria-label` 說明原因。按鈕 SHALL 僅由人工點擊觸發，不得在最后一項任務勾選後自動歸檔。按下後主程序 MUST 重新取得 `openspec list --json` 確認任務完成、執行 `openspec validate <change> --strict --json`、再執行 `openspec archive <change> --yes --json`；成功後顯示「已歸檔：<change>」通知並更新清單，失敗時 SHALL 顯示可讀原因且保留原 change。

#### Scenario: 任務未完成時不可歸檔
- **WHEN** change 仍有未完成任务或找不到 tasks
- **THEN** 一鍵歸檔按鈕停用，tooltip／aria-label 說明「tasks 尚未完成：x/y」或「找不到 tasks.md」

#### Scenario: 驗證失敗時不可歸檔
- **WHEN** `openspec validate --strict` 失敗
- **THEN** 後端拒絕歸檔並回傳 validate 錯誤訊息，UI 顯示錯誤且 change 仍在待審清單

#### Scenario: 人工點擊完成歸檔
- **WHEN** 所有任務與 validate 皆通過且使用者點擊「一鍵歸檔」
- **THEN** 後端執行 validate 與 archive，成功後 change 移到已歸檔清單並顯示成功通知

### Requirement: OpenSpec IPC 與路徑安全
主程序 SHALL 以 allowlist IPC 通道 `openspec:overview`、`openspec:acceptance-overview`、`openspec:set-document-acceptance`、`openspec:set-acceptance-item`、`openspec:set-acceptance-item-note`、`openspec:read-document`、`openspec:read-acceptance-item`、`openspec:toggle-task`、`openspec:set-all-tasks`、`openspec:apply`、`openspec:cancel-apply`、`openspec:get-apply-state`、`openspec:archive` 提供功能，並以事件通道 `openspec:changed`、`openspec:apply-state-changed` 通知更新，再經 preload 凍結橋接給 renderer。

#### Scenario: 拒絕路徑穿越
- **WHEN** renderer 要求讀取 `../README.md`、絕對路徑或 symlink 文件
- **THEN** 主程序拒絕並回傳錯誤，不讀取工作區外檔案

### Requirement: OpenSpec 路徑與 CLI 參數安全
讀取文件 MUST 只允許 `openspec/changes/**` 的 Markdown 並拒絕 `..`、絕對路徑或 symlink；change 名稱 MUST 拒絕空白、斜線、`.`、`..`、`archive` 與 symlink；CLI MUST 以參數陣列執行。驗收寫入 MUST 驗證文件路徑屬於目標 change、核對內容 hash 並以樂觀鎖更新 tasks。

#### Scenario: 拒絕越權驗收寫入
- **WHEN** renderer 送出不在目標 change 目錄下的文件路徑或過期 baseHash
- **THEN** 主程序以 `INVALID_PATH` 或 `DOC_CHANGED` 拒絕，且不修改 tasks.md 與驗收狀態

### Requirement: OpenSpec CLI 進度與降級
`openspec:overview` MUST 解析 `openspec list --json` 與 `openspec validate --changes --strict --json` 作為進度與驗證來源；OpenSpec CLI 不可用時，模組 SHALL 仍可唯讀檢視本機 change 文件，但 MUST 標示 CLI 不可用且標記不可歸檔。

#### Scenario: CLI 不可用
- **WHEN** 找不到 `openspec` 執行檔或 CLI 執行失敗
- **THEN** 模組仍顯示本機 change 文件，但標示 CLI 不可用且 Archive 按鈕保持停用

### Requirement: 驗收模組與人工驗收項目
應用程式 SHALL 在左側 nav 提供「驗收」按鈕（預設位於 OpenSpec 之後），開啟後以獨立模組列出所有 active 且 `tasks.md` 具有 `[使用者驗收]` 任務的 change。aside SHALL 顯示 change 選擇器與驗收項目清單，MUST NOT 顯示文件清單。切換 change 時 SHALL 自動選取第一個尚未通過項目（全部通過則選第一個項目）。main MUST 只顯示所選驗收項目內容與說明；無項目或 sidecar 無效時 MUST 顯示設定錯誤且不得提供驗收操作，MUST NOT 顯示文件內容、文件驗收進度或完整驗收歷史清單。右側資訊面板 MUST 只顯示目前項目的驗收通過內容、註記輸入與按鈕；無項目時顯示設定錯誤，MUST NOT 顯示文件資訊或文件驗收按鈕。

#### Scenario: 檢視人工驗收模組
- **WHEN** 使用者點擊 nav 的「驗收」按鈕或切換 change
- **THEN** aside 顯示 change 選擇器與驗收項目清單，自動載入第一個待驗收項目；main 只顯示該驗收項目內容，右側資訊面板只顯示該項目驗收資訊、註記輸入與按鈕；無驗收項目或 sidecar 無效時顯示設定錯誤且不提供驗收操作，也不顯示任何文件內容或文件清單

### Requirement: 人工驗收項目設定防呆

每個具 `[使用者驗收]` 任務的 active change MUST 具備有效 `acceptance-locations.json`，且該任務 MUST 至少對應 1 個驗收項目。sidecar 缺失、格式錯誤、空陣列或任務編號不符時，系統 MUST 標示驗收設定錯誤，不得提供驗收操作、不得自動勾選、不得以文件驗收替代通過，並 MUST 阻擋歸檔。建立 `tasks.md` 的流程 MUST 同步要求建立或維持 sidecar，Apply 前後也 MUST 檢查。

#### Scenario: 缺少或無效的驗收項目設定
- **WHEN** active change 具有 `[使用者驗收]` 任務，但 `acceptance-locations.json` 不存在、格式錯誤、無對應項目或為空陣列
- **THEN** OpenSpec 與驗收模組顯示明確設定錯誤與歸檔阻擋原因，不顯示可操作驗收按鈕，任何驗收請求被拒絕，也不自動勾選 `[使用者驗收]`

#### Scenario: 建立 tasks 同步建立驗收項目
- **WHEN** 建立或更新 `tasks.md` 的流程執行
- **THEN** 專案規則要求同步建立或維持 `acceptance-locations.json`，且 `[使用者驗收]` 任務編號至少對應 1 個實際變更檔案項目

### Requirement: 人工驗收項目清單與內容檢視

系統 SHALL 讀取 change 目錄的 `acceptance-locations.json`（`tasks` 以任務編號對應項目陣列，每項含 `label`／`path`，可選 `symbol`／`line`／`note`），將 `locations` 掛載至相符的 `[使用者驗收]` 任務。驗收 aside SHALL 逐項列出驗收項目；點選或自動選取項目後 main MUST 載入並顯示該項目檔案內容與說明，程式碼 SHALL 套用主題語法高亮與行號，右側資訊面板 MUST 顯示該項目的驗收通過內容。主程序 MUST 僅允許讀取 sidecar 宣告且位於工作區內的非 symlink 文字檔，拒絕任意路徑、路徑穿越、二進位或過大檔案。

#### Scenario: 點選驗收項目
- **WHEN** 使用者在驗收 aside 點選或由系統自動選取某個驗收項目
- **THEN** main 顯示該項目名稱、路徑、symbol、檢查重點與語法高亮檔案內容；右側資訊面板顯示該項目的驗收通過內容

#### Scenario: 位置對照檔無效或路徑不安全
- **WHEN** `acceptance-locations.json` 不存在、格式錯誤、無對應任務項目，或請求的項目檔案不在 sidecar 清單內／為 symlink／超出工作區／二進位／過大
- **THEN** sidecar 無效時顯示驗收設定錯誤並阻擋驗收、自動勾選與歸檔；不安全的檔案請求被拒絕並顯示可讀錯誤，不自動勾選任務

### Requirement: 驗收程式碼區塊功能說明工具提示

驗收模組與驗收記錄顯示驗收項目程式碼時，SHALL 以唯讀方式分析 TypeScript／TSX、JavaScript／JSX 與 Python 的程式碼區塊（檔案、匯入、介面／型別、類別、函式／方法、變數與流程控制），並於使用者將滑鼠移入或鍵盤聚焦程式碼行時顯示包含功能說明、用途、區塊解析與留意事項的 tooltip；同時間最多顯示一個，移出、失焦、按 Escape、捲動或視窗尺寸變更時 SHALL 隱藏，且不得修改原始碼或驗收狀態。無法解析的檔案類型 SHALL 仍顯示檔案總覽說明且不影響內容顯示。

#### Scenario: 滑鼠移入程式碼區塊
- **WHEN** 使用者將滑鼠移入驗收項目的匯入、介面、函式或流程控制程式碼行
- **THEN** 顯示對應區塊的 tooltip，包含區塊名稱、行號範圍、功能說明、用途、區塊解析與留意事項，且被移入的行標示為目前區塊

#### Scenario: 鍵盤聚焦與關閉工具提示
- **WHEN** 使用者以鍵盤聚焦程式碼行後按下 Escape，或將滑鼠移出、使焦點離開、捲動頁面或改變視窗尺寸
- **THEN** tooltip 立即隱藏且對應程式碼行移除 `aria-describedby`

#### Scenario: 驗收記錄唯讀內容沿用工具提示
- **WHEN** 使用者在驗收記錄模組檢視已備份的程式碼項目並移入程式碼行
- **THEN** 以相同唯讀工具提示顯示備份程式碼的區塊功能說明，且不提供任何修改操作

### Requirement: 驗收項目逐項通過與人工驗收自動勾選

驗收項目 SHALL 逐項保存通過狀態（依 change、任務編號、索引與 sidecar 內容指紋；內容變更使舊狀態失效）；右側資訊面板 SHALL 提供「驗收通過」按鈕，已通過項目 SHALL 可「取消驗收通過」。有驗收項目之 change 全部項目通過時，主程序 MUST 自動勾選 `tasks.md` 的 `[使用者驗收]` 任務並使人工驗收通過；取消任一項目時 MUST 取消勾選；無效、缺少或空的 sidecar MUST NOT 被視為已驗收，亦 MUST NOT 退回文件驗收自動通過，必須先補齊至少 1 個有效驗收項目。

#### Scenario: 每個驗收項目都通過
- **WHEN** 使用者依序點選每個驗收項目的「驗收通過」按鈕且全部通過
- **THEN** 主程序將 `[使用者驗收]` 任務勾選，UI 顯示人工驗收通過並更新 aside 通過標記；side pane 顯示已通過與驗收時間

#### Scenario: 取消單一驗收項目
- **WHEN** 已通過項目按下「取消驗收通過」
- **THEN** 該項目回復未通過、`[使用者驗收]` 任務取消勾選，UI 回復待人工驗收並可重新驗收

### Requirement: 驗收註記與驗收紀錄

右側驗收資訊面板 SHALL 提供「註記」輸入框與儲存按鈕，讓使用者記錄驗收時發現的問題或意見，並依變更、任務編號、索引與項目路徑持久保存；註記內容變更 MUST NOT 使既有驗收通過狀態失效。右側註記輸入框 SHALL 依輸入內容自動增高；未觸及右側資訊面板底部前 MUST NOT 顯示內部捲軸，外框到達面板底部後 MAY 啟用內部垂直捲軸。每次驗收項目或文件通過／取消驗收通過、儲存或清除註記、以及歸檔前，主程序 SHALL 將當下驗收內容備份至「驗收記錄」；驗收模組主要內容區 MUST NOT 重複顯示完整驗收歷史清單，歷史紀錄與先前註記統一由「驗收記錄」模組呈現。

#### Scenario: 註記輸入框自動增高
- **WHEN** 使用者在右側「註記」輸入多行內容超過預設三行高度
- **THEN** 輸入框依內容自動增高且不顯示內部捲軸；當輸入框外框到達右側資訊面板底部時改為顯示垂直捲軸

#### Scenario: 儲存並保留註記
- **WHEN** 使用者在右側面板的「註記」輸入框填寫內容並儲存，之後切換到其他項目再切換回來
- **THEN** 註記內容與更新時間仍顯示在該項目的右側面板，且已通過狀態不因註記變更而失效，同時備份快照更新

#### Scenario: 驗收通過後仍可檢視先前紀錄
- **WHEN** 使用者驗收通過項目、取消驗收通過或重新驗收通過
- **THEN** 主程序將每次動作的時間、項目名稱、狀態與註記保存至驗收記錄備份，使用者可在「驗收記錄」模組檢視先前紀錄與註記

#### Scenario: 驗收通過後備份至驗收記錄
- **WHEN** 使用者驗收通過項目、取消驗收通過或重新驗收通過
- **THEN** 主程序將每次動作的時間、項目名稱、狀態與註記保存至驗收記錄備份，驗收模組維持只顯示目前驗收項目與註記輸入

### Requirement: 驗收快捷鍵 Y

驗收模組且 main 顯示驗收項目時，焦點位於驗收主要內容區內按 `Y`（大小寫皆可）SHALL 執行與右側「驗收通過」按鈕相同之逐項驗收；成功後 MUST 自動選取並顯示下一個尚未通過的驗收項目（自目前索引向後循環尋找，全部通過則停留目前項目）。焦點位於 aside、右側資訊面板、input／textarea／select／contenteditable、含 Ctrl／Meta／Alt 修飾鍵、按鍵重複或無顯示項目時 MUST NOT 觸發。主要內容區 SHALL 可接收焦點（點擊非互動背景時聚焦），右側按鈕 SHALL 標示 `aria-keyshortcuts="Y"` 與快捷鍵提示。

#### Scenario: 按 Y 驗收並跳下一項
- **WHEN** main 正顯示尚未通過的驗收項目且使用者按下 `Y`
- **THEN** 目前項目變成已驗收通過（與右側按鈕相同 API），並自動選取／載入下一個尚未通過項目；若全部通過則停留在目前項目

#### Scenario: 焦點在表單控制項時不觸發
- **WHEN** 焦點位於變更選擇 select 或其他 input／textarea／contenteditable，或按鍵含修飾鍵
- **THEN** 按 `Y` 不呼叫驗收 API、不改變目前項目

#### Scenario: 焦點在 aside 或右側資訊面板時不觸發
- **WHEN** 焦點位於驗收 aside 的 change 選擇器／項目按鈕，或右側資訊面板的按鈕／註記輸入
- **THEN** 按 `Y` 不呼叫驗收 API、不改變目前項目；只有焦點位於主要內容區時才觸發快捷鍵

### Requirement: 人工驗收完成、回 OpenSpec 與歸檔

逐項驗收狀態 MUST 依 change、任務編號、索引與 sidecar 內容指紋保存，內容變更使舊通過狀態失效。有驗收項目之 change 全部項目通過時，主程序 MUST 以樂觀鎖原子勾選 `tasks.md` 唯一的 `[使用者驗收]` 任務，UI SHALL 顯示人工驗收通過並啟用「一鍵歸檔」；取消任一項目時 MUST 同步取消勾選。驗收模組 SHALL 提供「回 OpenSpec」按鈕返回 OpenSpec 並選取其 change；外部檔案變更時 SHALL 自動重新載入並提示。

#### Scenario: 全部項目通過
- **WHEN** change 的每個驗收項目都驗收通過
- **THEN** 主程序勾選 `tasks.md` 的 `[使用者驗收]` 任務，UI 顯示「人工驗收通過」並啟用「一鍵歸檔」

#### Scenario: 返回 OpenSpec
- **WHEN** 驗收完成後點擊「回 OpenSpec」
- **THEN** 返回 OpenSpec 模組並選取該 change，其「一鍵歸檔」按鈕可用

#### Scenario: 外部檔案變更
- **WHEN** 驗收模組開啟期間 change 檔案在外部被修改
- **THEN** 模組自動重新載入 overview 與目前驗收項目內容並顯示更新提示
