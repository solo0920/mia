# Tasks

## 1. 縮小上方空白

- [x] 1.1 產生新的 `build/background.png`（540×220、箭頭中心 y=92、72 DPI）
- [x] 1.2 `electron-builder.yml` 的 `dmg.contents` 改為 `(130,92)` 與 `(410,92)`；更新 `tests/unit/dmg-layout.test.ts` 驗證新尺寸、座標與上方空白約 52px
- [x] 1.3 版本提昇 `0.2.2`（`package.json`、`package-lock.json`），更新 README DMG 尺寸說明與測試數量

## 2. 驗證與發佈

- [x] 2.1 執行 `npm run typecheck && npm test && npm run backend:test && npm run build && npm run test:e2e` 通過
- [ ] 2.2 提交推送 `main`、建立並推送 `v0.2.2`，確認 GitHub Actions 成功且 Release 附件與 `latest-mac.yml` 為 0.2.2；更新 x570 `updates/` 為 0.2.2 `latest-mac.yml` 與 zip
- [ ] 2.3 驗證 `openspec validate tighten-dmg-window-top-space --strict`、同步 `app-update` 主規格並通過 `openspec validate --specs --strict`，歸檔至 `openspec/changes/archive/2026-12-19-tighten-dmg-window-top-space`
