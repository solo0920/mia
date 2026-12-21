# devtools-inspect Specification

## Purpose

定義 MIA 前端的 Chrome DevTools 檢視與元素檢視（Inspect Element）能力，讓開發者與進階使用者能從右鍵內容選單、應用程式選單或快速鍵開啟開發者工具並檢視任意介面元素。

## Requirements

### Requirement: 無工具列 Inspect 按鈕

應用程式 SHALL NOT 在底部狀態列、工作台工具列或其他渲染端介面提供 `Inspect` 按鈕，亦 MUST NOT 顯示「工作台工具列」`role="toolbar"` 群組。DevTools SHALL 仍可透過「檢視」選單、右鍵內容選單與快速鍵開啟或關閉。

#### Scenario: Inspect 按鈕已移除
- **WHEN** 開啟應用程式並檢視工作台與底部狀態列
- **THEN** DOM 中不存在可存取名稱為「Inspect」的按鈕，也不存在「工作台工具列」`role="toolbar"` 群組

#### Scenario: 選單仍可開啟 DevTools
- **WHEN** 使用者選擇「檢視 > 切換開發者工具」
- **THEN** DevTools 以右側停靠模式開啟，再次選擇則關閉，不依賴渲染端按鈕

### Requirement: 右鍵內容選單的 Inspect Element

在應用程式內容區域按右鍵 SHALL 顯示原生內容選單，其中包含「Inspect Element」項目；選取後 SHALL 開啟 DevTools 並在 Elements 面板選取右鍵座標所在的 DOM 元素。內容選單 SHALL 另包含「Reload」項目。

#### Scenario: 右鍵檢視元素
- **WHEN** 使用者在 main 區域的某個按鈕上按右鍵並選擇「Inspect Element」
- **THEN** DevTools 開啟，Elements 面板選取該按鈕元素

#### Scenario: 依座標選取元素
- **WHEN** 使用者於內容區域座標 (x, y) 開啟內容選單並選擇「Inspect Element」
- **THEN** 主程序以該座標呼叫元素檢視，選取位於 (x, y) 的元素

#### Scenario: 右鍵選單重新載入
- **WHEN** 使用者在內容區域按右鍵並選擇「Reload」
- **THEN** 渲染端重新載入，已保存的版面設定仍然生效

### Requirement: 快速鍵與應用程式選單

應用程式 SHALL 支援快速鍵切換 DevTools：Windows/Linux 為 `F12` 與 `Ctrl+Shift+I`，macOS 為 `Cmd+Option+I`。應用程式「檢視」選單的「切換開發者工具」與「重新載入」項目 SHALL 觸發相同行為。

#### Scenario: F12 切換 DevTools
- **WHEN** 使用者在 Windows 或 Linux 上於渲染端按下 F12
- **THEN** DevTools 開啟或關閉狀態切換

#### Scenario: 選單切換開發者工具
- **WHEN** 使用者選擇「檢視 > 切換開發者工具」
- **THEN** DevTools 狀態切換

#### Scenario: 快速鍵重新載入
- **WHEN** 使用者在 Windows 或 Linux 上按下 Ctrl+R
- **THEN** 渲染端重新載入

### Requirement: 開發模式自動開啟

當應用程式以開發模式（未打包）啟動，且環境變數 `MIA_OPEN_DEVTOOLS` 未設為 `0` 時，DevTools SHALL 於主視窗載入後自動開啟；正式打包版本 SHALL 預設不自動開啟 DevTools。

#### Scenario: 開發模式自動開啟
- **WHEN** 應用程式以開發模式啟動且未設定 `MIA_OPEN_DEVTOOLS`
- **THEN** 主視窗首次載入完成後 DevTools 自動開啟

#### Scenario: 停用自動開啟
- **WHEN** 應用程式以開發模式啟動且 `MIA_OPEN_DEVTOOLS=0`
- **THEN** DevTools 不自動開啟

#### Scenario: 打包版本預設不開啟
- **WHEN** 應用程式以正式打包版本啟動
- **THEN** DevTools 不自動開啟，但使用者仍可透過選單、右鍵選單或快速鍵開啟
