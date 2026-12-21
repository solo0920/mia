# demo-pacs-automation Specification

## Purpose

定義 MIA 本機 Orthanc Demo 的安全寫入政策、可重複且精準範圍的腳本自動化、可追溯性與端到端驗證，讓 PACS Demo 可穩定重跑且不誤導治理強制力的範圍。

## Requirements

### Requirement: 預設關閉 DIMSE C-STORE 與 STOW-RS

本機 Demo compose SHALL 只綁定 `127.0.0.1`、要求 Orthanc Basic Auth、停用 DICOMweb STOW-RS，並預設停用 DIMSE C-STORE（不允許 always-allow store，也不設定可寫入 modality）。預設設定 SHALL 維持 C-ECHO、C-FIND、C-GET 與 DICOMweb QIDO-RS／WADO-RS 可用；任何 C-STORE 嘗試 SHALL 被拒絕且不得新增 Instance。

#### Scenario: 預設 C-STORE 被拒絕且不寫入
- **WHEN** 對預設 Demo Orthanc 送出 C-STORE
- **THEN** 連線或 store 回應被拒絕，且 Orthanc Instance 數量不變

#### Scenario: 查詢與擷取維持可用
- **WHEN** 以 C-ECHO、C-FIND、C-GET 或 DICOMweb 查詢並擷取 baseline 資料
- **THEN** 均可成功取得預期的 Study、Series 與 Instance，且匿名 HTTP／DICOMweb 請求仍回傳 401

### Requirement: Opt-in C-STORE 展示設定

成功 C-STORE 展示 SHALL 由獨立、明確 opt-in 的 compose override 或 profile 啟用，MUST NOT 影響預設 compose，且 opt-in 測試 SHALL 使用獨立暫存 compose project／volumes，不得污染固定 `mia-demo` stack。此模式 SHALL 僅用於協定展示，不列入治理匯入路徑或治理強制力主張，文件 SHALL 明確標示；測試 SHALL 分別驗證預設拒絕與 opt-in 成功，且 opt-in 測試 SHALL 具備明確的環境門檻與可重複執行的指令（測試檔、npm script 或文件指令），列入驗收與 CI 執行說明，MUST NOT 成為預設測試中永遠被略過而無人執行的死測試。

#### Scenario: 明確啟用後可展示 C-STORE
- **WHEN** 以 opt-in override 啟動獨立測試 stack 並送出 C-STORE
- **THEN** 儲存成功且可查詢到新增 Instance

#### Scenario: 預設設定未包含 opt-in
- **WHEN** 檢查預設 `docker-compose.demo.yml` 與預設啟動流程
- **THEN** 未啟用 always-allow store，且 opt-in 設定未被預設載入

#### Scenario: Opt-in 測試可被明確執行
- **WHEN** 依文件執行 opt-in C-STORE 測試指令
- **THEN** 測試在獨立 project 實際執行並通過，不以「未設定而略過」作為通過結果

### Requirement: 固定 Project、憑證與啟動停止腳本

Demo 腳本 SHALL 固定使用 compose project `mia-demo` 與 `docker-compose.demo.yml`。`up.sh` SHALL 在 `.env` 缺少且不存在既有 `mia-demo` Orthanc volume／container 時產生隨機 `ORTHANC_PASSWORD` 與 `MIA_BACKEND_API_TOKEN`、將檔案權限設為 0600，且 MUST NOT 使用固定弱密碼或覆寫既有秘密；若 `.env` 缺少但偵測到既有 `mia-demo` Orthanc volume／container，MUST 以明確錯誤中止（提示還原 `.env` 或先執行 reset），不得自動產生可能不一致的新憑證或刪除 volume。已存在 `.env` 缺少必要變數或含弱值時 MUST 明確失敗且不改寫檔案。啟動 Orthanc、等待健康檢查、執行 seed 並輸出不含密碼的連線資訊。`stop.sh` SHALL 停止容器並保留 volume。

#### Scenario: 首次啟動自動建立憑證
- **WHEN** 沒有 `.env` 且沒有既有 `mia-demo` Orthanc volume／container 時執行 `up.sh`
- **THEN** 建立含隨機值且權限 0600 的 `.env`，不把密碼輸出到 stdout／log，Orthanc 通過健康檢查並完成 seed

#### Scenario: 憑證遺失但既有 Volume 仍在
- **WHEN** `.env` 不存在但 `mia-demo` 的 Orthanc volume／container 已存在時執行 `up.sh`
- **THEN** 腳本以非 0 結束並提示還原 `.env` 或執行 reset，不產生新憑證、不覆寫 `.env`、不刪除 volume 或啟動使用不一致憑證的 stack

#### Scenario: 既有 .env 不被覆寫且不洩漏秘密
- **WHEN** `.env` 已存在（完整或缺少必要變數）時執行 `up.sh`
- **THEN** 腳本不覆寫既有內容；完整時沿用既有憑證，缺少變數或含弱值時明確失敗；stdout／log 均不含密碼或 API token

#### Scenario: 停止不刪除資料
- **WHEN** 執行 `stop.sh`
- **THEN** compose project `mia-demo` 的容器停止，Orthanc volume 與既有資料保留

### Requirement: 冪等 Seed

`seed.sh` SHALL 先確認 `t0-pacs-demo@1.0.0` 已 materialize 並重驗 checksum；未 materialize 時呼叫既有 governance materialize，部分狀態或不一致時失敗。匯入前 SHALL 以 SOP Instance UID 查詢 Orthanc：缺少者透過既有 `import_orthanc.py` 的治理閘門、Privacy Inspection 與 audit 匯入；已存在且下載檔案 SHA-256 相同者略過；相同 UID 但內容不同 SHALL 立即失敗且不覆蓋、不繼續。完成後 SHALL 核對 Study／Series／Instance 數量為 3／5／53。

#### Scenario: 首次與重複執行
- **WHEN** 首次執行 `seed.sh` 後再次執行 `seed.sh`
- **THEN** 首次匯入全部缺少檔案，第二次匯入 0 筆、略過全部檔案，最終計數維持 3 個 Study、5 個 Series、53 個 Instance，且 tracked approval 位元組未改變、audit 僅追加不重寫

#### Scenario: 相同 UID 不同內容立即失敗
- **WHEN** Orthanc 已存在某 SOP Instance UID 但檔案 SHA-256 與 baseline 不同
- **THEN** seed 回報錯誤、不覆蓋既有 Instance、不繼續匯入，且結束碼非 0

### Requirement: Reset 範圍與稽核歷史保留

`reset.sh` SHALL 只重置固定 compose project `mia-demo` 的容器／網路與 Orthanc PACS volume，以及 `t0-pacs-demo@1.0.0` 的 runtime raw、lockfile 與 quarantine；MUST NOT 呼叫 `docker volume prune`、刪除整個 `var/mia-data`、刪除 audit log，或修改其他資料集的 raw／lockfile、manifest、approval、license snapshot、`.env` 與 App PACS 設定檔。執行刪除前 SHALL 列出所有目標容器／volume 與絕對路徑；互動模式 SHALL 要求明確確認，非互動模式 SHALL 要求 `--yes`，否則 MUST 以非 0 結束且不執行任何刪除。腳本 SHALL 驗證解析後的 `MIA_DATA_ROOT` 為明確安全路徑，空白、根目錄或無法安全解析時 MUST 拒絕執行。

#### Scenario: Reset 保留其他資料與歷史
- **WHEN** 系統有其他資料集 runtime 檔、audit 歷史與既有 approval 時，確認執行 `reset.sh`（或 `reset.sh --yes`）
- **THEN** 只有 `mia-demo` 的 PACS volume 與 `t0-pacs-demo` 的 raw／lockfile／quarantine 被移除，其他檔案與 audit 內容保持不變

#### Scenario: 未確認或路徑不安全時不刪除
- **WHEN** 非互動執行 `reset.sh` 未加 `--yes`，或 `MIA_DATA_ROOT` 為不安全／空白路徑
- **THEN** 腳本列出或不執行刪除並以非 0 結束，所有 container、volume、runtime 檔與 audit 保持原狀

#### Scenario: Reset 後可重建一致基準
- **WHEN** 執行 `reset.sh` 後再執行 `up.sh`
- **THEN** materialize 重新產生相同 SHA-256 的 53 個檔案，seed 後恢復 3／5／53 計數

### Requirement: Audit 區分治理與 PACS 寫入

Audit SHALL 沿用既有 snake_case 事件名稱，將治理／隱私結果與 Orthanc 匯入結果分開記錄；`orthanc_import_completed` SHALL 僅在 HTTP 匯入成功後寫入，並包含 `dataset_id`、version、relative path、`file_sha256`、`sop_instance_uid`、`orthanc_instance_id`、HTTP 狀態與 timestamp。匯入失敗 MUST NOT 產生 `orthanc_import_completed`；治理或隱私拒絕時 MUST NOT 送出 HTTP 或記錄匯入成功。

#### Scenario: 成功匯入可追溯
- **WHEN** seed 透過治理閘門成功匯入一個 DICOM 檔
- **THEN** audit 先後包含隱私審查結果事件與 `orthanc_import_completed`，後者欄位包含資料集版本、檔案 SHA-256、SOP Instance UID、Orthanc Instance ID 與 timestamp

#### Scenario: 失敗與治理拒絕分開記錄
- **WHEN** Orthanc HTTP 匯入失敗或 privacy 檢核拒絕
- **THEN** 記錄對應失敗或拒絕事件，不記錄 `orthanc_import_completed`；privacy 拒絕時沒有 HTTP 請求

### Requirement: Demo 驗證腳本

`verify.sh` SHALL 檢查 `.env` 權限與必要變數、匿名 HTTP／DICOMweb 回傳 401、認證後 `/system` 成功、QIDO-RS 查詢 `ANONYMOUS` 回傳 3 個 Study 與預期 Series／Instance 數量、WADO-RS 可擷取且解析 DICOM、DIMSE C-ECHO／C-FIND／C-GET 成功、預設 C-STORE 被拒絕，以及假 PHI fixture 的 `privacy-check` 為 `fail`。任一檢查失敗 SHALL 以非 0 結束碼回報，成功時不得輸出秘密。

#### Scenario: 完整驗證通過
- **WHEN** 完成 reset、up 與 seed 後執行 `verify.sh`
- **THEN** 所有正向與負向檢查通過、結束碼為 0，且輸出不含 `ORTHANC_PASSWORD` 或 API token

#### Scenario: 基準不一致時失敗
- **WHEN** Orthanc 少一個 Instance 或 C-STORE 未如預期被拒絕
- **THEN** `verify.sh` 回報失敗並以非 0 結束碼結束

### Requirement: 治理邊界與 App 手動連線相容性

文件與腳本輸出 SHALL 明確區分流程治理（匯入工具先經治理閘門與隱私檢查）與網路控制（loopback、Basic Auth、STOW 關閉、C-STORE 關閉），並 SHALL 揭露持有 Orthanc 密碼者仍可寫入 HTTP `/instances` 的已知限制；MUST NOT 宣稱治理為網路層強制或隱私檢查等於去識別化保證。App SHALL 能由使用者手動建立 DICOMweb／DIMSE 設定檔、自行輸入密碼（不預填、不記錄），查詢 `ANONYMOUS` 並開啟擷取影像檢視；Orthanc 停止後 App 測試連線 SHALL 在合理時間內顯示明確的連線錯誤，不得崩潰、懸置或洩漏秘密，重新啟動後 SHALL 可恢復連線。

#### Scenario: 文件與輸出如實描述限制
- **WHEN** 閱讀 Demo 操作文件或執行腳本輸出
- **THEN** 可清楚看到流程治理與網路控制的區分，以及 HTTP `/instances` 仍為密碼保護寫入端點的限制說明

#### Scenario: App 手動連線與檢視
- **WHEN** 使用者在 App 建立本機 Orthanc DICOMweb 設定檔並輸入 `.env` 中的密碼後查詢 `ANONYMOUS`
- **THEN** 連線成功、列出 3 個 Study，展開 Series／Instance 後可開啟 DICOM Viewer 顯示影像，且密碼欄位未被預填

#### Scenario: Orthanc 停止時的 App 錯誤提示
- **WHEN** 執行 `stop.sh` 後在 App 對已設定的 DICOMweb／DIMSE 設定檔按「測試連線」
- **THEN** App 顯示明確的無法連線錯誤且不崩潰或懸置，UI 仍可操作；再執行 `up.sh` 後同一設定檔測試連線可恢復成功
