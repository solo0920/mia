# Design

## Context

- 見 `proposal.md`。目前 `electron-builder.yml` 未設定 `mac.identity`；electron-builder 找不到 Developer ID 憑證時直接跳過簽章。Electron 原始 binary 的 ad-hoc 簽章因 App 被改名、Info.plist 被修改而失效，macOS 回報 code does not match original signed code。
- `MacTargetHelper.findSigningIdentity` 在 `identity: "-"` 時建立 ad-hoc identity 並簽署整個 bundle；`hardenedRuntime` 預設 true，而 electron-builder 內建 `entitlements.mac.plist` 已含 `com.apple.security.cs.allow-jit`、`allow-unsigned-executable-memory`、`disable-library-validation`。

## Goals / Non-Goals

**Goals**：未提供 Developer ID 時 App 有有效 ad-hoc 簽章並可經 Gatekeeper 右鍵開啟；workflow 自動驗證簽章；仍支援選用 Developer ID Secrets。

**Non-Goals**：不取得 Apple Developer ID、不公證；ad-hoc 簽章的 App 更新時仍走手動替換引導；不改 x570 後端。

## Decisions

- **預設 ad-hoc**：`electron-builder.yml` 的 `mac` 設 `identity: "-"`；`dist:mac`、`release:mac`、`release:mac:arm64` 與 workflow 無 Secrets 時皆產出 ad-hoc 簽章 App。
- **Developer ID 相容**：workflow Build 步驟檢查 `${CSC_LINK:-}`；非空時傳 `--config.mac.identity=`（空字串）覆蓋設定，`findIdentity` 會自動搜尋已匯入的 Developer ID Application 憑證；未提供時不加參數而使用 `identity: "-"`。`Configure optional code signing` 步驟仍在 Secrets 非空時寫入 `GITHUB_ENV`。
- **簽章驗證**：新增 `Verify macOS code signature` 步驟執行 `codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/MIA Workstation.app"`，任何嵌套 sign 錯誤會讓 workflow 失敗；並輸出 `codesign -dv` 摘要（Signature=adhoc 或 Authority=Developer ID Application）。
- **版本與發佈**：版本提昇 `0.2.3`，推送 `v0.2.3`；workflow 仍先清理重複 Release 再以 `gh release upload --clobber` 發佈；驗證 DMG 內 App 含 `_CodeSignature/CodeResources`，x570 `updates/` 更新為 0.2.3。

## Risks / Trade-offs

- [Ad-hoc 簽章仍非 Developer ID/公證] → 瀏覽器下載會被 Gatekeeper 隔離；首次需右鍵「打開」或 `xattr -dr com.apple.quarantine`。README 明確說明；正式對外散佈仍建議設定 Developer ID Secrets。
- [硬體限制無法在 Linux 執行 codesign] → workflow 在 macOS runner 執行 `codesign --verify`；本機解開新 DMG 檢查 `_CodeSignature` 檔案存在。
