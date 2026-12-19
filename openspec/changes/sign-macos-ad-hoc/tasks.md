# Tasks

## 1. Ad-hoc 簽章設定與 workflow

- [x] 1.1 `electron-builder.yml` 的 `mac` 新增 `identity: "-"`；`.github/workflows/release-macos.yml` Build 步驟改為條件式 `--config.mac.identity=`（僅 `CSC_LINK` 非空時），並新增 `Verify macOS code signature` 步驟
- [x] 1.2 更新 `tests/unit/update-release-config.test.ts` 驗證 `identity: "-"`、條件式 Developer ID、`codesign --verify --deep --strict`；更新 README 說明 ad-hoc 簽章與首次開啟需右鍵打開／移除 quarantine

## 2. 版本、發佈與驗證

- [ ] 2.1 版本提昇 `0.2.3`（`package.json`、`package-lock.json`），執行 `npm run typecheck && npm test && npm run backend:test && npm run build` 通過
- [ ] 2.2 提交推送 `main`、建立推送 `v0.2.3` 標籤，確認 `Release macOS` 成功且簽章驗證通過；下載 DMG 確認 App 內含 `_CodeSignature` 並更新 x570 `/updates` 為 0.2.3
- [ ] 2.3 驗證 `openspec validate sign-macos-ad-hoc --strict`，同步 `app-update` 主規格並通過 `openspec validate --specs --strict`，歸檔至 `openspec/changes/archive/2026-12-19-sign-macos-ad-hoc`
