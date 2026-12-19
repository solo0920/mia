# Proposal

## Why

目前「說明 → 關於 MIA Workstation」只送出 `navigate settings`，會把使用者導到「設定 → 一般」，看不到版本與環境資訊；macOS 應用程式選單的「關於」則使用 Electron 預設面板，兩個入口行為不一致。使用者希望點擊後直接跳出關於資訊的模態對話框。

## What Changes

- 新增 `AboutDialog` 模態（`role="dialog"`、`aria-modal="true"`、標題「關於 MIA Workstation」），顯示應用程式名稱、版本、Electron、Chromium、Node.js、平台、架構、使用者資料目錄與「複製診斷資訊」按鈕，支援關閉按鈕與 Escape。
- 選單動作新增 `show-about`；「說明 → 關於 MIA Workstation」與 macOS 應用程式選單「關於 MIA Workstation」皆改為傳送 `show-about`，不切換目前模組或設定分類。
- App store 新增 `aboutOpen` 狀態；App 掛載 `AboutDialog` 並處理 `show-about`；抽出 `diagnostics.ts` 共用診斷文字與關於資訊。
- 新增 `tests/renderer/about.test.tsx`、更新選單單元測試與 E2E 驗證；README 補充關於對話框說明。

## Capabilities

### New Capabilities

（無）

### Modified Capabilities

- `app-settings`: 新增「關於對話框與選單入口」需求；既有設定頁「關於」分類維持不變。

## Impact

- 影響檔案：`src/shared/types.ts`、`src/main/menu-template.ts`、`src/renderer/src/store/app-store.ts`、`src/renderer/src/App.tsx`、`src/renderer/src/components/AboutDialog.tsx`、`src/renderer/src/lib/diagnostics.ts`、`src/renderer/src/modules/SettingsModule.tsx`、`src/renderer/src/styles.css`、相關測試、README。
- 版本提昇 `0.2.4`，透過 `v0.2.4` 標籤自動發佈。
