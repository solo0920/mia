# Proposal

## Why

v0.2.0～v0.2.2 每次發佈都出現兩個相同 tag 的 GitHub Release：一個只有 `dmg.blockmap`，另一個才有完整 `latest-mac.yml`、dmg、zip。原因為 electron-builder 的 GitHubPublisher 同時上傳多個 artifact 時競爭建立 Release，導致 GitHub 產生重複 Release；`releases/latest` 可能指向不完整的那個，造成 `latest-mac.yml` 404、App 無法更新。

## What Changes

- `.github/workflows/release-macos.yml` 改用 `npm run release:mac:arm64`（`electron-builder ... --publish never`）只產生產物，不再由 electron-builder 直接發佈 GitHub Release。
- workflow 新增 `Clean duplicate GitHub Releases`：以 `gh api` 列出 Releases，同 tag 若有多個僅保留附件數最多者，其餘刪除（可清理既有 v0.2.0～v0.2.2 重複項）。
- workflow 新增 `Publish GitHub Release`：以 `gh release view/create/upload --clobber` 建立唯一 Release 並上傳 `latest-mac.yml`、dmg、zip、zip.blockmap。
- `package.json` 移除 `publish:mac`，新增 `release:mac:arm64` 僅建置 arm64 產物；更新測試、README 與 OpenSpec 主規格。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities

- `app-update`: release 腳本改為僅本機建置；GitHub Actions 改以 `gh` CLI 發佈唯一 Release 並清理重複 Release。

## Impact

- 影響檔案：`.github/workflows/release-macos.yml`、`package.json`、`tests/unit/update-release-config.test.ts`、`README.md`。
- 發佈：修正後重新推送 `v0.2.2` 標籤，workflow 會清理重複 Release 並重新上傳完整 0.2.2 附件；`releases/latest/download/latest-mac.yml` 恢復可用。
