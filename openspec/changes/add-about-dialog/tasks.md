# Tasks

## 1. 關於模態與選單

- [x] 1.1 新增 `AboutDialog.tsx`、`diagnostics.ts`，App store 加入 `aboutOpen`，App 掛載對話框並處理 `show-about`
- [x] 1.2 `menu-template.ts` 兩個關於入口改送 `show-about`；更新選單測試、新增 `tests/renderer/about.test.tsx`、新增 E2E 說明選單關於對話框驗證
- [x] 1.3 README 補充關於對話框與選單行為，更新測試數量

## 2. 驗證與發佈

- [ ] 2.1 版本提昇 `0.2.4`（`package.json`、`package-lock.json`），執行 `npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e` 通過
- [ ] 2.2 提交推送 `main`、建立推送 `v0.2.4`，確認 GitHub Actions 成功、Release 附件與 `latest-mac.yml` 為 0.2.4，並更新 x570 `/updates`
- [ ] 2.3 驗證 `openspec validate add-about-dialog --strict`、同步 `app-settings` 主規格並通過 `openspec validate --specs --strict`，歸檔至 `openspec/changes/archive/2026-12-19-add-about-dialog`
