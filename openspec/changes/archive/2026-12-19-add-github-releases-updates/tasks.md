# Tasks

## 1. GitHub Releases 設定與來源解析

- [x] 1.1 更新 `electron-builder.release.yml` 為 `provider: github`、`releaseType: release`；在 `package.json` 新增 `publish:mac`（`npm run build && electron-builder --config electron-builder.release.yml --mac --arm64 --publish always`），保留既有 `release:*` 的 `--publish never`
- [x] 1.2 `src/shared/types.ts` 的 `UpdateFeedSource` 新增 `'github'`；`src/main/update/config-store.ts` 解析封裝 `app-update.yml` 的 GitHub provider（驗證 owner/repo、組出 `https://github.com/<owner>/<repo>/releases/latest/download`、來源 `github`），並忽略與目前後端 `/updates` 相同的舊儲存 URL 以完成遷移
- [x] 1.3 `UpdateDialog.tsx` 顯示 GitHub 封裝來源說明、更新未設定來源引導與 URL placeholder；`update-service.ts` 未設定來源訊息改為一般更新來源用語；更新 `tests/renderer/update.test.tsx`、`tests/unit/update-service.test.ts` 等對應測試

## 2. GitHub 重新導向與手動更新引擎

- [x] 2.1 `src/main/update/manual-engine.ts` 取得中繼資料時支援最多 5 次 HTTP 重新導向（http/https、相對 Location、超過回 `TOO_MANY_REDIRECTS`），並將安裝檔下載重新導向上限提高至 5
- [x] 2.2 在 `tests/unit/update-manual-engine.test.ts` 新增模擬 GitHub `releases/latest/download` 302 中繼資料與安裝檔下載測試，以及重新導向過多錯誤測試；`tests/unit/update-config.test.ts` 新增 GitHub `app-update.yml` 解析、無效欄位、優先順序與舊 x570 URL 遷移測試

## 3. GitHub Actions 自動發佈與文件

- [x] 3.1 新增 `.github/workflows/release-macos.yml`：`v*` tag 與 `workflow_dispatch` 觸發、`contents: write`、macOS runner、Node 22、`npm ci`、tag 版本比對、`npm run publish:mac`、`GH_TOKEN` 與選用簽章／公證 Secrets
- [x] 3.2 更新 `tests/unit/update-release-config.test.ts` 驗證 GitHub provider release 設定、`publish:mac` 腳本與 workflow 關鍵設定
- [x] 3.3 更新 `README.md` 與 `updates/README.md`：以 GitHub Releases 為主要更新來源與發佈流程（公開 repo、版本提昇、tag 推送、Actions 自動發佈、舊 0.1.0 手動安裝一次、選用簽章 Secrets、私有 repo 限制），保留 x570 `/updates` 選用後備說明

## 4. 驗證與歸檔

- [x] 4.1 執行 `npm run typecheck && npm test && npm run backend:test && npm run build && node tests/e2e/run-e2e.mjs` 全數通過
- [x] 4.2 `openspec validate add-github-releases-updates --strict` 通過，同步 `app-update` 主規格並執行 `openspec validate --specs --strict`，歸檔至 `openspec/changes/archive/2026-12-19-add-github-releases-updates`
