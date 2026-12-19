# Design

## Context

- 見 `proposal.md`。electron-builder 在 macOS 打包 dmg 時，`computeBackground()` 會優先使用 `build/background.png`（若存在），並以 `sips` 取得圖片尺寸決定 Finder 視窗大小；`DmgOptions.contents` 的座標為圖示中心（距視窗左側／上方）。
- 目前 `electron-builder.yml` 沒有 `dmg` 設定，使用預設背景 540×380、圖示座標 `(130,220)` 與 `(410,220)`，導致圖示偏下且上方留白較大。

## Goals / Non-Goals

**Goals**：縮小 DMG 視窗高度至 300、保留原有背景風格與拖曳箭頭、讓兩個拖曳圖示水平對稱且垂直置中；以 0.2.1 重新發佈。

**Non-Goals**：不改 App 圖示或產品名稱、不新增自訂背景設計、不更動 zip 更新機制與簽章流程、不相容舊 x86_64（目前 Release 仍為 arm64）。

## Decisions

- **背景圖**：以 electron-builder 內建 `dmg-builder/templates/background.tiff` 為來源，裁切 `(0, 80, 540, 300)` 產生 `build/background.png`（保留原淺灰 `#edecec` 與中央箭頭）。不設定 `dmg.backgroundColor`／`dmg.window`，讓 `computeBackground()` 自動採用 `build/background.png` 並以其實際尺寸 540×300 作為 DMG 視窗尺寸；避免同時有背景圖與 `dmg.window` 時的覆蓋行為差異。
- **圖示座標**：`DmgContent` 預設 icon-size 80、text-size 12；視覺區塊（圖示加上下方文字）中心約在 y+10。設定 y=143 可讓箭頭中心（原圖 y=223，裁切後 y=143）與圖示對齊，視覺區塊中心約 153（接近 300/2=150）；x 維持 130／410 保持左右各 130px 對稱邊距。
- **設定**：`electron-builder.yml` 新增：
  ```yaml
  dmg:
    contents:
      - x: 130
        y: 143
        type: file
      - x: 410
        y: 143
        type: link
        path: /Applications
  ```
  第一項不指定 `path` 時 electron-builder 自動使用 App 路徑與名稱；第二項為 `/Applications` 連結。
- **版本與發佈**：`package.json`／`package-lock.json` 根版本提昇 0.2.1，建立 `v0.2.1` 標籤觸發既有 `.github/workflows/release-macos.yml`；0.2.0 已安裝的 MBP 下次啟動會看到 0.2.1 更新提示（未簽章仍顯示手動替換引導）。
- **驗證**：本機 Linux 無法執行 macOS `hdiutil`/dmg 打包，故以 `tests/unit/dmg-layout.test.ts` 驗證 PNG IHDR 尺寸、YAML 解析的 dmg 設定與對稱／置中公式；實際 dmg 由 GitHub Actions macOS runner 建置，並檢查 Release 附件與 `latest-mac.yml` 版本 0.2.1。

## Risks / Trade-offs

- [Linux 無法實際開啟 DMG 檢查 Finder 視窗] → 以尺寸與中心座標計算確保置中，並在 macOS Actions 成功建置後提供新 dmg 供使用者確認；必要時可再微調 y。
- [預設模板授權] → 來源為 electron-builder 內建模板（與目前建置已使用之背景相同），裁切僅調整高度。
- [版本提昇需同步 package-lock 根版本] → 一併更新兩個版本欄位並由測試/workflow 版本比對確認。
