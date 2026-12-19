# Tasks

## 1. 修正發佈流程

- [x] 1.1 `.github/workflows/release-macos.yml` 改用 `npm run release:mac:arm64`（`--publish never`）建置，新增清理重複 GitHub Release 步驟與 `gh release create/upload --clobber` 發佈步驟
- [x] 1.2 `package.json` 移除 `publish:mac`、新增 `release:mac:arm64`；更新 `tests/unit/update-release-config.test.ts`、`README.md` 與相關說明

## 2. 驗證與重新發佈

- [x] 2.1 執行 `npm run typecheck && npm test` 通過
- [x] 2.2 提交修正、推送 `main`、更新 `v0.2.2` 標籤觸發 workflow；確認清理重複 Release 成功、`releases/latest/download/latest-mac.yml` 回傳 0.2.2、dmg／zip 可下載，且 `v0.2.0`／`v0.2.1`／`v0.2.2` 各只剩一個 Release
- [x] 2.3 更新 x570 `/updates` 為 0.2.2 的 `latest-mac.yml` 與 zip；驗證 `openspec validate fix-github-release-duplicates --strict`、同步 `app-update` 主規格、`openspec validate --specs --strict` 並歸檔至 `openspec/changes/archive/2026-12-19-fix-github-release-duplicates`
