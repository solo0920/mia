# Design

## Context

目前 `OpenspecService` 已透過 `mia-openspec-acceptance.json` 保存有效驗收狀態（文件與驗收項目的內容指紋、通過時間）、項目註記與事件歷史；「驗收」模組會即時掃描 active changes 與 `acceptance-locations.json` 顯示待驗收內容。先前的實作會在歸檔時清除該 change 的所有紀錄，且「驗收」主區域沒有可長期查閱的唯讀備份。

本次要將「驗收」當下內容完整備份到獨立 nav 模組「驗收記錄」。備份必須獨立於有效驗收狀態，歸檔後仍可查閱，且不改動既有逐項驗收、人工驗收自動勾選與歸檔阻擋規則。

## Goals / Non-Goals

**Goals:**
- 每次驗收狀態、註記或文件狀態變更，以及歸檔前，保存該 change 的最新驗收備份快照。
- 備份內容包含驗收畫面所需的完整資料：change 資訊、進度、驗收項目與狀態／時間／註記、已通過項目的檔案內容快照、文件狀態與事件歷史。
- 歸檔後保留備份並標記歸檔路徑，清除有效指紋與工作註記。
- 新增「驗收記錄」模組與查詢 API，提供 aside、main、side pane 的唯讀檢視與先前註記查詢。
- 保留現有「驗收」模組的註記輸入與操作流程，移除重複的歷史紀錄顯示。

**Non-Goals:**
- 不提供編輯、刪除或還原備份快照的功能。
- 不變更驗收項目指紋規則、人工驗收自動勾選時機或歸檔阻擋條件。
- 不備份 change 目錄內所有文件，只備份驗收項目 sidecar 所宣告且已通過／被納入快照的檔案內容。
- 不新增獨立的備份檔或外部儲存。

## Decisions

### 1. 備份快照與有效驗收狀態分區保存

沿用 `mia-openspec-acceptance.json`，提升 payload `version` 為 3，新增 `acceptanceBackups` 區塊：

```json
{
  "version": 3,
  "workspaces": { "<workspace>": { "<doc-or-item-key>": { "hash": "...", "acceptedAt": "..." } } },
  "itemNotes": { "<workspace>": { "<item-key>": { "note": "...", "updatedAt": "..." } } },
  "history": { "<workspace>": [ ... ] },
  "acceptanceBackups": { "<workspace>": { "<changePath>": { ... } } }
}
```

`acceptanceBackups` 以 workspace 與 change 相對路徑（`openspec/changes/<name>`）索引，每個 change 保存最新完整快照。歸檔清理只處理 `workspaces`、`itemNotes` 與 `history` 中該 change 的資料；`acceptanceBackups` 永遠保留，並在歸檔成功後寫入 `archivedPath` 與 `archivedAt`。

替代方案是將備份另存新檔；但現有 constructor 與測試已注入 `acceptancePath`，同一檔案的原子寫入與版本遷移較單純，且可讓有效狀態與備份在同一次交易寫入。

### 2. 快照資料結構

```ts
interface OpenSpecAcceptanceRecordItem extends OpenSpecAcceptanceLocation {
  content?: OpenSpecAcceptanceItemContent
}

interface OpenSpecAcceptanceRecordDetail {
  change: string
  workspacePath: string
  title: string
  summary: string
  archivedPath: string | null
  archivedAt: string | null
  updatedAt: string
  acceptanceTask: { line: number; checked: boolean; text: string } | null
  items: OpenSpecAcceptanceRecordItem[]
  documents: OpenSpecAcceptanceDocument[]
  acceptedItems: number
  totalItems: number
  allItemsAccepted: boolean
  acceptedCount: number
  totalDocuments: number
  allDocumentsAccepted: boolean
  manualAcceptancePassed: boolean
  completedTasks: number
  totalTasks: number
  validateValid: boolean | null
  validationMessage: string
  archiveReady: boolean
  archiveBlocked: boolean
  archiveBlockers: string[]
  history: OpenSpecAcceptanceRecord[]
}
```

列表 API 只回傳摘要（change、workspacePath、archivedPath、updatedAt、進度、manualAcceptancePassed、recordCount），避免一次載入所有項目內容。

### 3. 備份時機與內容快照策略

- `setAcceptanceItem`、`setDocumentAcceptance`、`setAcceptanceItemNote` 成功寫入有效狀態後，重建該 change 備份快照。
- `archive` 在 CLI archive 成功前先建立最終快照；成功後補上 `archivedPath`、`archivedAt` 再清理有效狀態，失敗時不標記歸檔並保留原備份。
- 項目檔案內容透過既有 `readAcceptanceItem` 的安全讀取流程取得（sidecar allowlist、symlink／路徑穿越／大小限制皆沿用）。重建快照時優先沿用前一份快照中相同項目路徑的 `content`，避免每次文字操作重讀所有檔案；項目新通過或尚無內容時才讀取。歸檔前會補齊所有已通過項目缺少的內容。
- 個別項目內容讀取失敗不阻斷整份備份，該項目在快照中不帶 `content`，UI 顯示「此項目無備份內容」。

### 4. 註記與事件歷史

- 有效項目註記仍存於 `itemNotes`，寫入／清除時重建備份快照，快照內的項目 `acceptanceNote` 永遠是最新值；註記變更不影響通過指紋。
- 事件歷史沿用既有 `history`，每次通過／取消記錄 action、時間、label、path、index、taskKey 與當下註記；重建快照時將該 change 的歷史事件複製進快照。
- 「驗收記錄」side pane 顯示快照內該項目的最新註記，並從快照歷史與先前週期紀錄整理同項目曾出現的註記（依時間新到舊、去重）。

### 5. API 與模組架構

- 新增 IPC：
  - `openspec:acceptance-records` → `acceptanceRecords(): Promise<OpenSpecAcceptanceRecordsOverview>`
  - `openspec:read-acceptance-record` → `readAcceptanceRecord(input: { change: string }): Promise<OpenSpecAcceptanceRecordDetail>`
- IPC handler 驗證輸入為物件、change 為非空字串（最長 256）；service 再以 `validateChangeName` 驗證並查詢備份，找不到時拋出 `ACCEPTANCE_RECORD_NOT_FOUND`。
- Renderer 新增 `acceptance-records-store.ts`：管理清單載入、所選 change、詳細快照載入、loading／error；模組開啟時載入，收到 `openspec:changed` 時重新載入目前選擇。
- 新增 `AcceptanceRecordsAside.tsx`、`AcceptanceRecordsModule.tsx`、`AcceptanceRecordsSidePane.tsx`；`ModuleId` 加入 `acceptance-records`，`DEFAULT_NAV_ORDER` 排在 `acceptance` 之後，並補齊 `NavRail` 圖示、`App.tsx` 與 `app-store` whitelist。
- 「驗收」模組保留右側註記輸入，移除 `AcceptanceModule.tsx` 內嵌的「驗收紀錄」卡片與 `AcceptanceSidePane.tsx` 的先前註記區塊，避免與新模組重複。

### 6. 舊資料相容

`loadAcceptanceStore` 接受 version 1／2 檔案：舊有 `workspaces`、`itemNotes`、`history` 照舊載入，缺少 `acceptanceBackups` 時視為空清單；後續第一次驗收動作或歸檔時建立快照。不自動回填歷史已歸檔 change，因舊資料已無可安全還原的完整內容。

## Risks / Trade-offs

- [備份 JSON 含檔案內容可能變大] → 每個 change 僅保留最新快照、沿用未變更項目的內容快取、限制每項目 512KB 與最多 30 項，並維持原子寫入。
- [歸檔後原檔案已移動，若快照缺少內容就無法補救] → 歸檔前強制補齊已通過項目的內容快照，之後才執行 archive CLI。
- [每次註記儲存都重建快照增加 I/O] → 只重建單一 change 快照並沿用內容快取；備份失敗不阻斷註記正式寫入（備份重建失敗時記錄但回傳主操作結果？實作上於同一交易寫入，若失敗則整體回報錯誤，保持一致性）。
- [舊版既有驗收紀錄沒有備份] → 明確接受限制，不猜測檔案內容；新動作開始建立備份。
- [與既有的未提交驗收註記／歷史修改重疊] → 在同一份工作樹上延伸既有 schema，保留欄位相容並更新相關測試，不重置使用者既有修改。

## Migration Plan

1. 擴充 shared types、channels、preload bridge 與 IPC handler。
2. `OpenspecService` 擴充 `acceptanceBackups` 載入／儲存、快照重建與查詢 API，修改歸檔流程。
3. 新增 renderer store 與「驗收記錄」三個元件，串接 App／NavRail／nav order／app store。
4. 調整「驗收」模組移除重複紀錄卡片，更新測試與 CSS。
5. 驗證：執行相關 vitest、`npm run typecheck`、`openspec validate add-acceptance-records-backup --strict`。

Rollback：移除新模組與 IPC 後，version 3 檔案的 `workspaces`／`itemNotes`／`history` 仍與舊版相容，`acceptanceBackups` 可忽略。
