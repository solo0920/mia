# Tasks

## 1. DMG 背景與版面設定

- [x] 1.1 由 electron-builder 預設背景裁切產生 `build/background.png`（540×300，保留箭頭）
- [x] 1.2 `electron-builder.yml` 新增 `dmg.contents`：`(130,143)` file 與 `(410,143)` link `/Applications`

## 2. 版本、測試與文件

- [x] 2.1 將 `package.json` 與 `package-lock.json` 根版本提昇為 `0.2.1`；新增 `tests/unit/dmg-layout.test.ts` 驗證 PNG 尺寸與 dmg 版面座標；README 補充 DMG 版面說明
- [x] 2.2 執行 `npm run typecheck && npm test && npm run backend:test && npm run build` 通過

## 3. 發佈與歸檔

- [ ] 3.1 提交並推送 `main`、建立與推送 `v0.2.1` 標籤，確認 GitHub Actions `Release macOS` 成功、Release 附件含 `latest-mac.yml`（版號 0.2.1）與新 dmg／zip
- [ ] 3.2 驗證 `openspec validate adjust-dmg-installer-layout --strict`，同步 `app-update` 主規格，`openspec validate --specs --strict` 通過後歸檔至 `openspec/changes/archive/2026-12-19-adjust-dmg-installer-layout`
