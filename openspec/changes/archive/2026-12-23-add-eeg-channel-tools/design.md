# Design

## Goals / Non-Goals

**Goals**

- 在既有分析工作台內補齊 Montage 電極座標摘要、人工確認壞通道內插、Channel Reference 設定，維持 additive／版本化且不改原始檔。
- 品質工具只提供建議；使用者必須明確勾選壞通道才建立內插步驟。

**Non-Goals**

- 不提供完整 Montage 互動編輯器或自動 re-reference。
- 不改既有 Recipe v1 行為與既有工具契約。

## Decisions

- Montage 重用 MNE standard montage 座標解析，缺通道以 partial 結果回報 missing channels 而整體仍可顯示可用 positions。
- 品質坏通道 UI 以 checkbox 呈現，未勾選時「以人工確認壞通道新增內插步驟」停用；確認後才寫入 store draft 並在 build 時產生 `interpolate_bads` step。
- Channel Reference 透過設定欄位選擇參考通道，builder 轉為 operator params；保持參數驗證與 provenance。

## Risks / Trade-offs

- Montage 缺座標時只顯示部分摘要並列出缺失通道，不阻斷其他分析。
- 人工確認流程需額外點擊，換取不自動修改分析 recipe 的治理邊界。
