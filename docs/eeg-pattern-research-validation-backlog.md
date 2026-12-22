# EEG Pattern Search Phase 1D 公開標註資料研究驗證 Backlog

- 狀態：Backlog／未啟動（正式拆分日期：2026-12-22）
- 對應未來 change 名稱：`add-eeg-pattern-research-validation`（尚未建立 OpenSpec change 目錄；取得授權資料並決定執行時再建立）
- 來源 change：`add-eeg-pattern-search`（原 Phase 1D tasks 5.1–5.3）
- 治理依據：`openspec/changes/add-eeg-pattern-search/phase-0-decision-record.md` §1.3／§7／§10

## 資料治理前提

- 目前**無另指派專責資料負責人**；由開發者本人擔任資料治理與申請窗口。
- 目前**未取得** CHB-MIT、TUH EEG Events 或其他公開標註異常 EEG 資料的授權／使用條款／標註定義核准。
- 未取得書面或可追溯授權前：不得下載、納入測試 fixture、產生準確度報告或引用於研究結論。
- 公開可下載不等於可任意使用；TUH 需另提出申請，CHB-MIT 仍需確認條款與標註定義。
- S001R04 僅供 UI／效能／偽影觀察，不得作為準確度驗證資料。
- 所有結果維持「候選／實驗性」定位，不得宣稱臨床診斷、病因、腦死判定、敏感度、特異度、準確度或誤報率，直到未來獨立研究驗證 change 完成並經人工審閱。

## 未納入第一版的三相波 detector 與 Phase 2 5.5 限制

- 三相波（`triphasic_wave`）detector 仍列 backlog，未加入第一版六種 `PATTERN_KINDS`、`EegPatternKind`、搜尋按鈕、worker results 或契約欄位；`parameters.spatial.triphasicWaveDetector` 明確標示 `"backlog"`。
- 5.5 已補齊空間分組、Montage／參考電極 metadata、候選偽影證據懲罰與品質檢查，但三相波 detector 仍需要：可用的 montage／參考電極與空間分組、背景特徵（候選背景統計）以及經授權的標註資料驗證；在目前未取得公開標註資料授權（目前**未取得** CHB-MIT／TUH 等授權）前不得加入結果或宣稱準確度。
- 未來若要啟動三相波 detector，應建立在獨立 detector change／`add-eeg-pattern-research-validation` 的核准資料與背景特徵之上，且不得改變既有六種 kind 欄位語意或未經確認寫回 annotations／EDF。
- 現階段僅有合成測試覆蓋 montage／spatial grouping、artifact evidence 與三相波情境不被第一版契約輸出的邊界；沒有核准資料測試，不宣稱臨床準確度。

## 移轉的 Phase 1D 任務

### 1. 資料授權、使用條款、標註定義與治理審查

- [ ] 完成 Phase 1D 資料授權、使用條款、標註定義與治理審查，記錄資料版本、SHA-256、申請／使用窗口與核准狀態；未核准前不得下載或納入驗證。
- 驗證：治理紀錄與核准憑證完整，未核准資料不出現在測試 fixture 或報告。

### 2. 評估流程與重現腳本

- [ ] 建立 Phase 1D 評估流程與腳本：event-level sensitivity、precision、每小時誤報數（FP/hour）、interval overlap／duration error、subject／record 分割、按 kind／品質分組，記錄環境與參數版本；S001R04 僅列 UI／效能／偽影觀察。
- 驗證：以小型核准 fixture 執行 smoke test 並產生可重現報告，S001R04 未被用於準確度結論。

### 3. Baseline 報告與門檻修正提案

- [ ] 產出 Phase 1D baseline 報告與門檻修正提案，評估兩個 experimental pattern（`spike_wave_3hz`、`burst_suppression`）是否維持 experimental；本 change 連結與拆分結果在此追蹤；無可用資料時明確記錄 blocker 與不得宣稱的指標。
- 驗證：報告含所有指標與版本／參數，審閱紀錄確認無臨床準確度或診斷宣稱。

## 與原 change 的界線

- `add-eeg-pattern-search` 的 Phase 1B／1C（UI、箭頭定位、候選導覽與 Annotation 分離）與 Phase 1A 合成驗收不依賴本 backlog，可在資料授權前完成並歸檔原 change。
- 本 backlog 啟動前不影響既有搜尋 API、契約、worker 效能或六種 detector 的候選／實驗性定位。
- 若未來取得授權，建立獨立 change `add-eeg-pattern-research-validation` 並將本文件三項任務移轉為該 change 的 tasks；原 change 的決策紀錄與本文件保留追溯連結。
