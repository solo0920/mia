# MIA 選用自架更新檔目錄（x570 `/updates`）

> **正式更新來源已是 GitHub Releases**：`.github/workflows/release-macos.yml` 會在推送 `v*` 標籤或手動觸發時，於 GitHub macOS runner 建置並發佈 `latest-mac.yml`、macOS arm64 zip 與 dmg 到 GitHub Release；App 封裝的 `app-update.yml` 會自動指向 `https://github.com/<owner>/<repo>/releases/latest/download`。
>
> 此目錄與後端 `GET /updates/{filename}` 僅保留作為**選用自架 generic 更新來源**（例如不依賴 GitHub 的內網後備）；一般發佈新版本不需要再上傳檔案到這裡。

此目錄會以唯讀方式掛載到後端容器 `/data/updates`，由 `GET /updates/<檔名>` 公開提供：

- 範例 URL：`http://100.67.216.108:8787/updates`（Tailscale）或 `http://<x570-LAN-IP>:8787/updates`
- 副檔名 `.yml` 的中繼資料（`latest-mac.yml`、`latest.yml`、`latest-linux.yml`）
- 對應的安裝檔（macOS zip、Windows NSIS exe、Linux AppImage）

## 選用：上傳自架更新檔

1. 在 macOS（MBP）建置 release 產物（以 macOS arm64 為例）：
   ```bash
   npm run release:mac
   ```
   `dist/` 會產生 `latest-mac.yml`、`MIA-Workstation-<version>-arm64-mac.zip` 與 dmg 等。
2. 將 `latest-mac.yml` 與 zip 安裝檔上傳到 x570 的本目錄：
   ```bash
   scp dist/latest-mac.yml dist/MIA-Workstation-*-arm64*.zip solo@100.67.216.108:/home/solo/projects/mia/updates/
   ```
   （Windows／Linux 版本同理：上傳 `latest.yml` + NSIS exe、`latest-linux.yml` + AppImage。）
3. 不需要重啟容器；檔案放入後即可以 `http://100.67.216.108:8787/updates/latest-mac.yml` 取得。
4. App 端需以 `MIA_UPDATE_FEED_URL=http://100.67.216.108:8787/updates` 啟動，或在更新對話框手動輸入該 URL。新封裝若已內建 GitHub 來源，其他自訂 URL 仍可覆蓋；但舊版儲存的 `<後端>/updates` 值會被視為舊設定而自動改用 GitHub Releases。

> 此目錄僅放公開的更新檔，不要放 `.env`、Token 或其他秘密。實際安裝檔已被 `.gitignore` 排除。
