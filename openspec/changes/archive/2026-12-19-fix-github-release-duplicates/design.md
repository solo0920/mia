# Design

## Context

- electron-builder 26 `PublishManager.getOrCreatePublisher` 對同一 publishConfig 的初始化為非同步且未預先鎖定，`dmg.blockmap`、dmg、zip、`latest-mac.yml` 等 artifact 事件並行時可能各自建立 GitHubPublisher，進而各自 `POST /releases` 建立重複 Release。
- 實測 `GET /repos/solo0920/mia/releases` 顯示 v0.2.0、v0.2.1、v0.2.2 各有兩個 Release：一個只有 `MIA-Workstation-<ver>-arm64.dmg.blockmap`，另一個有 4 個完整附件。

## Goals / Non-Goals

**Goals**：每次標籤發佈只產生一個含完整附件的 GitHub Release；清理既有重複 Release；Workflow 可重跑（idempotent）且失敗可讀。

**Non-Goals**：不改 App 端更新邏輯；不改 electron-builder 套件；不自動遞增版本。

## Decisions

- **建置與發佈分離**：workflow 以 `npm run release:mac:arm64`（`npm run build && electron-builder --config electron-builder.release.yml --mac --arm64 --publish never`）產生 `dist/` 產物、`resources/app-update.yml` 與 `dist/latest-mac.yml`，避免 electron-builder 的 GitHubPublisher 競爭。
- **清理重複 Release**：發佈前執行 `gh api repos/${GITHUB_REPOSITORY}/releases?per_page=100`，以 Node 腳本依 `tag_name` 分組；同一 tag 有多個時保留附件數最多（同數取 id 最大）者，透過 `gh api -X DELETE .../releases/<id>` 刪除其餘。此步驟可一併清除 v0.2.0～v0.2.2 既有重複 Release。
- **唯一發佈**：`gh release view "$tag"` 不存在才 `gh release create "$tag" --target "$GITHUB_SHA"`；隨後 `gh release upload "$tag" dist/latest-mac.yml dist/MIA-Workstation-${version}-arm64.dmg dist/MIA-Workstation-${version}-arm64.zip dist/MIA-Workstation-${version}-arm64.zip.blockmap --clobber`。重跑時更新既有 Release 附件，不新增重複 Release。
- **腳本**：`package.json` 移除 `publish:mac`，新增 `release:mac:arm64`；既有 `release:mac/win/linux` 維持不變。README 同步移除 `publish:mac` 說明並描述新的 workflow 發佈與重複清理行為。
- **重跑 v0.2.2**：提交修正後將 `v0.2.2` 標籤移到新 commit 並 force push 觸發 workflow；workflow 清理重複 Release、保留並覆寫完整 0.2.2 Release 附件。

## Risks / Trade-offs

- [Workflow `gh` CLI 版本差異] → GitHub-hosted runner 內建 `gh`，使用標準 `gh release view/create/upload --clobber` 與 `gh api`。
- [`gh release upload` 對大檔上傳失敗] → `set -e` 使 workflow 失敗，可由 Actions 重新執行；`--clobber` 支援重試覆寫。
- [刪除重複 Release 可能誤刪唯一 Release] → 僅在 `tag_name` 分組長度 > 1 時執行，且保留附件數最多者。
