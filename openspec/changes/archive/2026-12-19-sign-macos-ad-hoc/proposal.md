# Proposal

## Why

在 MBP 開啟 GitHub Actions 產生的 macOS App 時，macOS 顯示「The app has been modified or damaged. The app has been modified, and its code does not match the original signed code.」。原因是 electron-builder 在未設定 Developer ID 憑證時跳過整個簽章流程，Electron 範本原有的巢狀簽章在 electron-builder 改名／修改 Info.plist 後失效；Apple Silicon 要求有效的 ad-hoc 簽章，因而判定 App 已損壞。

## What Changes

- `electron-builder.yml` 的 `mac` 增加 `identity: "-"`，未提供 Developer ID 時一律以 ad-hoc 方式簽署整個 App（含 framework/helper），沿用 electron-builder 預設包含 `allow-jit`、`allow-unsigned-executable-memory`、`disable-library-validation` 的 entitlements。
- `.github/workflows/release-macos.yml` 建置改用 shell 條件：若 `CSC_LINK` 非空（提供 Developer ID Secrets）則加 `--config.mac.identity=` 讓 electron-builder 自動採用匯入的 Developer ID 憑證；否則使用 config 的 `identity: "-"` 進行 ad-hoc 簽章。
- workflow 建置後新增 `codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/MIA Workstation.app"` 驗證簽章，失敗即中止，不發佈損壞 App。
- 版本提昇 `0.2.3` 發佈並更新 x570 `/updates`。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities

- `app-update`: 新增 macOS 未簽章建置的 ad-hoc 簽章與簽章驗證需求。

## Impact

- 影響檔案：`electron-builder.yml`、`.github/workflows/release-macos.yml`、`package.json`、`package-lock.json`、`tests/unit/update-release-config.test.ts`、`README.md`。
- 發佈：`v0.2.3` 標籤；新 dmg／zip 的 App 具有有效 ad-hoc 簽章，不再出現 modified/damaged 錯誤；首次開啟仍需右鍵「打開」或移除 quarantine（未經 Developer ID 公證）。
