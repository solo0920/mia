# remote-gpu-backend Specification

## Purpose

提供執行於 x570 的 FastAPI/PyTorch GPU 遠端後端、Docker 開發與部署設定，並讓 MBP 上的 MIA App 能安全設定後端連線、測試健康狀態與對目前 EEG 檔案執行遠端 GPU 分析。

## Requirements

### Requirement: 後端健康檢查端點
後端服務 SHALL 提供不需驗證的 `GET /health`，回傳 `status`、`service`、`version`、Python/MNE/PyTorch 版本、`cudaAvailable` 與 `deviceName`；無 GPU 時 SHALL 仍能啟動並回報 CPU 模式。

#### Scenario: 健康檢查回應
- **WHEN** 後端已啟動並收到 `GET /health`
- **THEN** 回傳 HTTP 200 JSON，包含 `status: "ok"`、服務版本與 Python/MNE/PyTorch/裝置欄位

#### Scenario: 無 GPU 仍可啟動
- **WHEN** 執行環境沒有可用的 CUDA 裝置
- **THEN** `/health` 回傳 `cudaAvailable: false`，服務仍回應 200

#### Scenario: 後端不可達
- **WHEN** 後端未啟動或位址錯誤時呼叫健康檢查
- **THEN** 呼叫端連線測試失敗並取得可讀原因

### Requirement: EEG 遠端分析 API
後端 SHALL 提供 `POST /api/v1/eeg/analyze`，接受 multipart 上傳 EEG 檔（EDF/BDF/FIF/EEGLAB，BrainVision 可附 `.eeg`/`.vmrk` 夥伴檔），以 MNE 讀取並以 PyTorch（優先 CUDA，否則 CPU）計算 Welch PSD、頻帶功率（delta/theta/alpha/beta/gamma）與主頻率；回應 SHALL 含每通道結果、運算裝置、引擎版本與耗時。

#### Scenario: 分析 EDF 檔
- **WHEN** 上傳有效的 `fixture.edf` 至 `/api/v1/eeg/analyze`
- **THEN** 回傳 200，包含 Fz/Cz/Pz/Oz 各通道的絕對與相對頻帶功率、主頻率（Pz 約 10 Hz）、`engine.torchVersion`、`engine.mneVersion`、`engine.device` 與 `elapsedMs`

#### Scenario: BrainVision 夥伴檔
- **WHEN** 上傳 `.vhdr` 並附上同名 `.eeg` 與 `.vmrk` 夥伴檔
- **THEN** 後端以同一暫存目錄讀取並回傳 200 與通道分析結果

#### Scenario: 損毀或不支援的檔案
- **WHEN** 上傳損毀檔案或不支援的副檔名
- **THEN** 回傳 422 與可讀錯誤訊息，後端維持可用

#### Scenario: 上傳大小限制
- **WHEN** 上傳檔案超過 `MIA_BACKEND_MAX_UPLOAD_MB` 設定的上限
- **THEN** 回傳 413 與明確的大小上限訊息，且不執行分析

### Requirement: 後端 API Token 保護
當環境變數 `MIA_BACKEND_API_TOKEN` 非空時，後端 SHALL 對所有 `/api/v1/*` 請求要求 `Authorization: Bearer <token>`，缺少或錯誤時回傳 401 且不執行分析；`/health` SHALL 維持公開，Token SHALL NOT 出現在回應或錯誤訊息中。

#### Scenario: 缺少 Token
- **WHEN** 已設定 Token 且呼叫 `/api/v1/eeg/analyze` 時未帶 `Authorization`
- **THEN** 回傳 401

#### Scenario: 錯誤 Token
- **WHEN** 已設定 Token 且請求帶入錯誤的 Bearer Token
- **THEN** 回傳 401 且不執行分析

#### Scenario: 正確 Token
- **WHEN** 已設定 Token 且請求帶入正確的 Bearer Token
- **THEN** 分析請求成功並回傳 200

#### Scenario: 未設定 Token
- **WHEN** `MIA_BACKEND_API_TOKEN` 未設定或為空白
- **THEN** `/api/v1/eeg/analyze` 無需 `Authorization` 即可使用

#### Scenario: 健康檢查維持公開
- **WHEN** 已設定 Token 且未帶 `Authorization` 呼叫 `/health`
- **THEN** 仍回傳 200

### Requirement: 容器化 GPU 後端與 Docker 開發設定
專案 SHALL 提供以 CUDA PyTorch runtime 為基底的後端 Dockerfile、Compose 服務（NVIDIA GPU reservation、可設定的 8787 port、healthcheck、資料 volume、重啟策略）、開發用 override（原始碼掛載與熱重載）、`.dockerignore` 與 npm 腳本，供 x570 以 Docker Compose 建置與啟動。

#### Scenario: Compose GPU 服務設定
- **WHEN** 檢視 `docker-compose.yml`
- **THEN** 後端服務以 CUDA PyTorch 基底建置、要求 NVIDIA GPU、對外開放可設定的 8787 port、具 healthcheck 與資料 volume

#### Scenario: 開發 override
- **WHEN** 以 `docker-compose.dev.yml` 啟動
- **THEN** 掛載本機 `backend/` 原始碼並以 uvicorn `--reload` 執行，沿用 GPU 設定

#### Scenario: 可設定環境變數
- **WHEN** 設定 `MIA_BACKEND_API_TOKEN`、`MIA_BACKEND_PORT`、`MIA_BACKEND_MAX_UPLOAD_MB` 與 `MIA_BACKEND_DEVICE`
- **THEN** 容器內服務採用對應的 Token、port、上傳上限與運算裝置設定

#### Scenario: 無 GPU 退回 CPU
- **WHEN** 容器執行環境沒有可用的 GPU
- **THEN** 後端仍可啟動，分析以 CPU 執行並在回應標示 `device: "cpu"`

### Requirement: 遠端後端設定管理
應用程式 SHALL 在設定模組提供「遠端後端」分類，可設定 Backend URL（http/https，可留空停用）與選填 API Token；設定 SHALL 持久化於使用者資料目錄，Token SHALL 以系統安全儲存加密且僅透過 `hasToken`／`tokenWeakStorage` 呈現；無效 URL SHALL 被拒絕並顯示欄位錯誤。

#### Scenario: 儲存有效 URL
- **WHEN** 輸入 `http://x570:8787` 並儲存
- **THEN** 設定持久化且表單與側邊摘要顯示已儲存的 URL

#### Scenario: 拒絕無效 URL
- **WHEN** 輸入 `ftp://x570` 或缺少協定的網址並嘗試儲存
- **THEN** 顯示欄位錯誤、不呼叫儲存，既有設定維持不變

#### Scenario: Token 遮蔽與加密
- **WHEN** 儲存包含 API Token 的設定後重新啟動應用程式
- **THEN** 介面僅顯示已儲存 Token（已遮蔽），`hasToken` 為 true，設定檔不含明文 Token

#### Scenario: 保留既有 Token
- **WHEN** 已有 Token 且儲存新 URL 時 Token 欄位留空
- **THEN** 既有 Token 被保留

#### Scenario: 清除 Token
- **WHEN** 勾選清除 Token 並儲存
- **THEN** `hasToken` 變為 false 且不再送出 Authorization

#### Scenario: 草稿保留與還原
- **WHEN** 修改欄位尚未儲存便切換至其他分類再切回
- **THEN** 草稿內容仍保留並顯示「未儲存變更」，點擊還原可回到已儲存值

### Requirement: 遠端後端連線測試
設定頁 SHALL 提供「測試連線」，由主程序以已儲存的 URL 與 Token 呼叫後端 `/health`；成功時 SHALL 顯示延遲（ms）、後端版本、PyTorch 版本、CUDA 是否可用／裝置名稱與 MNE 版本；失敗時 SHALL 顯示可讀原因且介面維持可操作。

#### Scenario: 連線成功
- **WHEN** 後端可達且使用者點擊測試連線
- **THEN** 顯示連線成功（含延遲 ms）與 PyTorch/MNE 版本及 CUDA 裝置資訊

#### Scenario: 未設定 URL
- **WHEN** Backend URL 尚未設定時點擊測試連線
- **THEN** 顯示尚未設定提示且不發出網路請求

#### Scenario: 連線失敗
- **WHEN** 後端未啟動、逾時或回應非 2xx
- **THEN** 顯示連線失敗與可讀原因，其他設定仍可操作

#### Scenario: 測試中狀態
- **WHEN** 連線測試進行中
- **THEN** 按鈕顯示測試中並停用，完成後恢復可用

### Requirement: EEG 模組遠端 GPU 分析
載入 EEG 檔案後，side pane SHALL 顯示「遠端 GPU 分析」區塊；已設定後端時可執行分析並顯示運算裝置、耗時、分析長度與每通道主頻率及頻帶比例；未設定後端時 SHALL 顯示設定引導。分析失敗 SHALL NOT 影響本機波形、頻譜與時間軸操作。

#### Scenario: 執行遠端分析
- **WHEN** 已設定後端並點擊執行遠端分析
- **THEN** 按鈕顯示分析中並停用，成功後顯示運算裝置、耗時與每通道主頻率及頻帶比例

#### Scenario: 未設定後端引導
- **WHEN** Backend URL 為空時檢視 EEG side pane
- **THEN** 顯示設定引導與前往設定按鈕，點擊後切換至設定的遠端後端分類

#### Scenario: 分析失敗保留波形
- **WHEN** 遠端分析因 401 或網路錯誤失敗
- **THEN** 顯示可讀錯誤訊息，本機波形與時間軸仍可操作並可再次執行分析

#### Scenario: 切換檔案清除結果
- **WHEN** 切換至另一個 EEG 檔案或重新載入檔案
- **THEN** 先前的遠端分析結果與錯誤被清除

#### Scenario: 主程序代理與 Token 隔離
- **WHEN** 使用者執行遠端分析
- **THEN** 渲染端僅提供本機檔案路徑，由主程序附加 Authorization 上傳，渲染端無法取得 Token

### Requirement: MBP 部署與 x570 連線
專案 SHALL 提供 macOS 打包設定與部署文件：在 MBP 以 `npm run dist:mac` 產出 dmg/zip（未簽章或 Developer ID 簽章／公證），並說明 x570 以 Docker Compose 啟動 GPU 後端與 MBP 透過 Tailscale／區網／SSH tunnel 連線 8787 的步驟、防火牆與安全注意事項。

#### Scenario: macOS 打包
- **WHEN** 在 macOS 執行 `npm run dist:mac`
- **THEN** 於 `dist/` 產出 dmg 與 zip 安裝檔（未提供憑證時為未簽章版本）

#### Scenario: Tailscale／區網連線
- **WHEN** MBP 與 x570 位於同一 Tailscale 網路且 Backend URL 設為 `http://<x570-tailscale-ip>:8787`
- **THEN** 測試連線成功並可執行遠端 EEG 分析

#### Scenario: 安全部署提醒
- **WHEN** 文件說明 x570 部署
- **THEN** 明確标示不建議將 8787 直接暴露公網，應設定 API Token 並以 Tailscale／SSH tunnel／反向代理保護

#### Scenario: x570 啟動步驟
- **WHEN** 依文件在 x570 執行 `docker compose up -d --build`
- **THEN** 容器健康檢查通過且 `/health` 回傳 200

### Requirement: 更新檔靜態託管端點
遠端後端 SHALL 提供唯讀 `GET /updates/{filename}`，由 `MIA_BACKEND_UPDATES_DIR`（預設 `/data/updates`）回傳 electron-builder 的 `latest*.yml` 與安裝檔；檔名僅允許安全字元且防路徑穿越，找不到或非法回 404，不需 API Token；容器 SHALL 將專案 `./updates` 目錄唯讀掛載至 `/data/updates`。

#### Scenario: 下載中繼資料與安裝檔
- **WHEN** `updates` 目錄含 `latest-mac.yml` 與 zip，且請求 `GET /updates/latest-mac.yml`
- **THEN** 回傳 200 與 YAML 內容（`Cache-Control: no-cache`），安裝檔亦可以 `GET /updates/<檔名>` 下載

#### Scenario: 公開讀取與錯誤處理
- **WHEN** 後端設定了 `MIA_BACKEND_API_TOKEN`，或請求不存在的檔名／非法檔名
- **THEN** 存在的更新檔無需 Authorization 即可下載；不存在或非法檔名回 404

#### Scenario: 容器掛載更新目錄
- **WHEN** 以 docker-compose 啟動後端
- **THEN** `./updates` 以唯讀方式掛載到容器 `/data/updates`，於 x570 放入檔案後立即可由 `http://<x570>:8787/updates/<檔名>` 取得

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

### Requirement: 自動化 API 的服務角色分類

`backend/server/service_roles.py` SHALL 將 automation hpo／triggers 分類為 `training`、evaluations／promotions／deploy 分類為 `evaluation`、context／provenance／quality 分類為 `shared`。角色分離啟用時不符角色 MUST 回 `403 SERVICE_ROLE_FORBIDDEN`；設定 service token 時缺少或錯誤 token MUST 回 `401 SERVICE_TOKEN_REQUIRED`／`SERVICE_TOKEN_INVALID`；未設定角色 MUST 維持 `all` 相容。

#### Scenario: training 角色可存取 HPO 與重訓觸發
- **WHEN** `MIA_BACKEND_SERVICE_ROLE=training` 且設定 training token，呼叫 automation hpo／triggers 與 evaluations／promotions
- **THEN** hpo／triggers 以 training token 成功，evaluations／promotions 回 `403 SERVICE_ROLE_FORBIDDEN`；evaluation 角色情境相反

#### Scenario: scoped token 驗證與 shared context
- **WHEN** 設定 training／evaluation service token 後以錯 token 或省略 token 呼叫對應自動化路徑
- **THEN** 回 `401 SERVICE_TOKEN_INVALID`／`SERVICE_TOKEN_REQUIRED`；shared 的 automation context 依 shared 規則可存取
