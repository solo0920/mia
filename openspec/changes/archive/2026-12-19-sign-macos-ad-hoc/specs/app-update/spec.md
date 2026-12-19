# Spec Delta

## ADDED Requirements

### Requirement: macOS 未簽章建置 Ad-hoc 簽章
未設定 Developer ID 憑證時，macOS 封裝 SHALL 以 `mac.identity: "-"` 執行 ad-hoc 簽章，使用含 `allow-jit`、`allow-unsigned-executable-memory` 與 `disable-library-validation` 的 entitlements，不得跳過簽章而使 Electron 巢狀簽章失效。Workflow SHALL 以 `codesign --verify --deep --strict` 驗證簽章，並在提供 `CSC_LINK` 時以 `--config.mac.identity=` 改用 Developer ID 簽章。

#### Scenario: 無 Developer ID 的建置
- **WHEN** 在 GitHub Actions 未設定 `CSC_LINK` 等 Developer ID Secrets 執行 macOS release 建置
- **THEN** electron-builder 以 `identity: "-"` ad-hoc 簽署整個 App 與巢狀 framework/helper，不再跳過簽章

#### Scenario: 簽章驗證通過
- **WHEN** workflow 完成 macOS 建置
- **THEN** `codesign --verify --deep --strict` 對 `dist/mac-arm64/MIA Workstation.app` 驗證成功，簽章無效時 workflow 失敗且不發佈

#### Scenario: 提供 Developer ID Secrets
- **WHEN** Repository 設定了 `CSC_LINK`、`CSC_KEY_PASSWORD` 等 Secrets
- **THEN** workflow 以 `--config.mac.identity=` 覆蓋預設 ad-hoc，改用匯入的 Developer ID Application 憑證簽章，並依設定公證

#### Scenario: 首次開啟未公證 App
- **WHEN** 使用者下載 ad-hoc 簽章的 DMG 並首次開啟 App
- **THEN** App 不再顯示 modified/damaged 錯誤；受 Gatekeeper 隔離時可右鍵「打開」或執行 `xattr -dr com.apple.quarantine` 後正常啟動

#### Scenario: 更新引擎維持手動安裝
- **WHEN** 已安裝的 App 為 ad-hoc 簽章（非 Developer ID）
- **THEN** 更新下載完成後仍顯示手動替換引導，不呼叫 electron-updater 自動安裝
