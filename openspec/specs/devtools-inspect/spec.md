# devtools-inspect Specification

## Purpose

定義 MIA 前端的 Chrome DevTools 檢視與元素檢視（Inspect Element）能力，讓開發者與進階使用者能從工具列、右鍵內容選單、應用程式選單或快速鍵開啟開發者工具並檢視任意介面元素。

## Requirements

### Requirement: 工具列開發者工具控制

工具列 SHALL 提供「Inspect」按鈕，具可存取名稱與 `aria-pressed` 狀態。點擊按鈕 SHALL 開啟或關閉目前視窗的 Chrome DevTools（開啟時停靠於視窗右側）。無論 DevTools 因按鈕、選單、快速鍵或其自身關閉控制而改變狀態，按鈕的 `aria-pressed` SHALL 同步更新。

#### Scenario: 以工具列按鈕開啟 DevTools
- **WHEN** DevTools 未開啟且使用者點擊工具列 Inspect 按鈕
- **THEN** DevTools 以右側停靠模式開啟，按鈕 `aria-pressed` 變為 true

#### Scenario: 再次點擊關閉 DevTools
- **WHEN** DevTools 已開啟且使用者再次點擊 Inspect 按鈕
- **THEN** DevTools 關閉，按鈕 `aria-pressed` 變為 false

#### Scenario: 由 DevTools 自身關閉時同步狀態
- **WHEN** 使用者透過 DevTools 內建的關閉控制關閉 DevTools
- **THEN** 工具列 Inspect 按鈕的 `aria-pressed` 更新為 false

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
- **THEN** DevTools 狀態切換，工具列 Inspect 按鈕狀態同步更新

#### Scenario: 選單切換開發者工具
- **WHEN** 使用者選擇「檢視 > 切換開發者工具」
- **THEN** DevTools 狀態切換且工具列按鈕狀態同步

#### Scenario: 快速鍵重新載入
- **WHEN** 使用者在 Windows 或 Linux 上按下 Ctrl+R
- **THEN** 渲染端重新載入

### Requirement: 開發模式自動開啟

當應用程式以開發模式（未打包）啟動，且環境變數 `MIA_OPEN_DEVTOOLS` 未設為 `0` 時，DevTools SHALL 於主視窗載入後自動開啟；正式打包版本 SHALL 預設不自動開啟 DevTools。

#### Scenario: 開發模式自動開啟
- **WHEN** 應用程式以開發模式啟動且未設定 `MIA_OPEN_DEVTOOLS`
- **THEN** 主視窗首次載入完成後 DevTools 自動開啟，工具列按鈕 `aria-pressed` 為 true

#### Scenario: 停用自動開啟
- **WHEN** 應用程式以開發模式啟動且 `MIA_OPEN_DEVTOOLS=0`
- **THEN** DevTools 不自動開啟

#### Scenario: 打包版本預設不開啟
- **WHEN** 應用程式以正式打包版本啟動
- **THEN** DevTools 不自動開啟，但使用者仍可透過工具列按鈕、右鍵選單或快速鍵開啟
