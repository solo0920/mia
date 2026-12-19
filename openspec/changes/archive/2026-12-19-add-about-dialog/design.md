# Design

## Context

- 見 `proposal.md`。`buildMenuTemplate` 的 macOS 應用程式選單使用 `role: 'about'`（Electron 預設面板），「說明」選單的關於項目則送出 `{ type:'navigate', payload:'settings' }`，`applyMenuAction` 只設定 activeModule 為 settings，因此停在預設「一般」分類。
- 既有 `SettingsModule` 的 `AboutSettings` 已顯示版本／環境資訊並可複製診斷資訊；可抽出共用邏輯供模態重用。

## Goals / Non-Goals

**Goals**：從任一模块點選單「說明 → 關於 MIA Workstation」或 macOS app 選單「關於」即刻顯示關於模態，不切換模組；保留設定頁「關於」分類。

**Non-Goals**：不取代 Electron 原生 `role: 'about'` 以外功能；不變更更新檢查選單；不改 x570 後端。

## Decisions

- **選單動作**：`MenuActionType` 新增 `'show-about'`；`menu-template.ts` 的兩個關於項目都改為 `click: () => ctx.send({ type: 'show-about' })`（移除 `role: 'about'` 以確保一致的自訂模態）。
- **狀態**：`app-store` 新增 `aboutOpen` 與 `setAboutOpen(open)`，`resetAppStoreForTests` 重設；`App.tsx` 的 `applyMenuAction` 收到 `show-about` 時呼叫 `setAboutOpen(true)`，不呼叫 `setActiveModule`。
- **共用資訊**：新增 `src/renderer/src/lib/diagnostics.ts`：`resolveAboutInfo(appInfo, snapshot)` 與 `diagnosticText(info)`；`SettingsModule.tsx` 與 `AboutDialog.tsx` 共用，維持相同文字格式。
- **AboutDialog**：沿用 `modal-backdrop` 與 `update-dialog` 樣式（CSS 選擇器改 `.update-dialog, .about-dialog`）；按鈕「複製診斷資訊」呼叫 `mia.clipboard.writeText` 與成功/失敗回饋；監聽 Escape 關閉；關閉按鈕 `aria-label="關閉關於對話框"`。
- **驗證**：選單單元測試確認兩個入口送出 `show-about`；renderer 測試確認不切換模組、顯示所有欄位、複製成功與 Escape 關閉；E2E 透過實際 Electron Menu 點擊「說明 → 關於 MIA Workstation」驗證模態與版本。

## Risks / Trade-offs

- [現有選單測試預期 `navigate settings`] → 同步更新測試與 E2E。
- [設定頁「關於」與模態資訊重複] → 共用 `diagnostics.ts`，格式一致。
