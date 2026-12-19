# dicom-viewer Specification

## Purpose

定義 MIA 對本機 DICOM 檔案的匯入、解析、分組與影像檢視行為，讓使用者能離線檢視 DICOM 影像與其中繼資料，並在切換模組時保留檢視狀態。

## Requirements

### Requirement: 匯入 DICOM 檔案與資料夾

使用者 SHALL 能透過模組按鈕、空狀態引導、應用程式選單、拖放或 aside 的匯入控制，匯入單一或多個 DICOM 檔案或遞迴匯入整個資料夾。匯入完成後 SHALL 回報成功與失敗數量；非 DICOM 或損毀檔案 SHALL 被略過並列入錯誤摘要，不得影響其他有效檔案的匯入。

#### Scenario: 匯入單一 DICOM 檔案
- **WHEN** 使用者選取一個有效的 DICOM Part-10 檔案
- **THEN** 檔案被解析並依 Study/Series 分組顯示，匯入摘要顯示成功 1 筆

#### Scenario: 遞迴資料夾匯入
- **WHEN** 使用者選取包含多層子資料夾與非 DICOM 檔案的資料夾
- **THEN** 所有有效的 DICOM 檔案被遞迴匯入，非 DICOM 檔案被忽略

#### Scenario: 混合損毀檔案
- **WHEN** 選取的檔案中包含損毀檔案與有效 DICOM 檔案
- **THEN** 有效檔案成功匯入，錯誤摘要列出損毀檔案的名稱與原因

#### Scenario: 拖放匯入
- **WHEN** 使用者將 DICOM 檔案或資料夾拖放至 DICOM 模組的 main 區域
- **THEN** 執行與對話框匯入相同的匯入流程

### Requirement: DICOM 中繼資料解析

每個成功匯入的檔案 SHALL 擷取至少下列中繼資料：SOP Instance UID、Study Instance UID、Series Instance UID、Modality、Patient Name、Patient ID、Study Date、Study Description、Series Number、Series Description、Instance Number、Rows、Columns、Transfer Syntax UID、Bits Allocated、Window Center/Width、Rescale Slope/Intercept 與 Number of Frames（依檔案實際存在者）。缺少的病人或檢查欄位 SHALL 以預設文字呈現而不導致失敗。

#### Scenario: 解析完整中繼資料
- **WHEN** 匯入含病人、檢查與序列標籤的 CT 檔案
- **THEN** 解析結果包含所有列出的欄位，side pane 顯示所有標籤（含 group-element 編號、VR、名稱、值）

#### Scenario: 缺少病人欄位
- **WHEN** 匯入缺少 PatientName 與 PatientID 的檔案
- **THEN** 匯入成功，介面以「未知」呈現缺漏欄位

#### Scenario: 顯示序列標籤
- **WHEN** 使用者在清單中選取某個 instance
- **THEN** side pane 以可展開的階層列出其中繼資料標籤，包含序列內部標籤

### Requirement: Study/Series/Instance 分組

已匯入的 DICOM 資料 SHALL 依 Study Instance UID、Series Instance UID、Instance Number 的階層分組，並在 aside 以可展開的樹狀清單呈現。Study 節點 SHALL 顯示病人、日期、檢查描述與序列數；Series 節點 SHALL 顯示模態、描述與影像數。選取 Series SHALL 在 main 載入其第一個（或最後選取的）instance。

#### Scenario: 跨檢查分組
- **WHEN** 匯入屬於兩個不同 Study 的多個檔案
- **THEN** aside 顯示兩個 Study 節點，各 Study 下的 Series 與 Instances 依 Instance Number 排序

#### Scenario: 選取 Series
- **WHEN** 使用者點擊 aside 中的某個 Series
- **THEN** main 載入並顯示該 Series 的第一個 instance，該 Series 呈選取狀態

#### Scenario: 切換 Series 內的 Instance
- **WHEN** 使用者選擇同一 Series 中的另一個 instance
- **THEN** main 改為顯示該 instance，並標示目前選取的 instance

### Requirement: 影像渲染

main SHALL 以 canvas 將所選 instance 的像素資料渲染為灰階或彩色 RGBA，保持原始長寬比並置中適配可用區域；預設窗寬窗位 SHALL 採用 DICOM 標籤值，缺省時依像素分布自動計算。沒有像素資料或傳輸語法不受支援的 instance SHALL 顯示明確說明訊息，且中繼資料仍可檢視。

#### Scenario: 未壓縮灰階影像
- **WHEN** 顯示含 WindowCenter/WindowWidth 的 16-bit 灰階 CT 影像
- **THEN** canvas 以正確長寬比顯示影像並套用 DICOM 預設窗值

#### Scenario: 彩色影像
- **WHEN** 顯示 RGB 彩色 DICOM 影像
- **THEN** canvas 以彩色渲染，且不顯示灰階窗寬窗位控制或將其停用

#### Scenario: 無像素資料的 instance
- **WHEN** 選取沒有 PixelData 的 instance（例如結構化報告）
- **THEN** main 顯示無法渲染影像的說明訊息，side pane 仍可檢視其中繼資料

#### Scenario: 不支援的傳輸語法
- **WHEN** instance 的像素資料使用解碼器不支援的傳輸語法
- **THEN** main 顯示明確的錯誤訊息，應用程式不崩潰且中繼資料仍可檢視

### Requirement: 窗寬窗位調整

檢視器 SHALL 提供窗寬（Window Width）與窗位（Window Center）的數值/滑桿控制以及重設控制；調整後影像 SHALL 即時重新渲染並更新 HUD 顯示的數值。影像具有多組 DICOM 窗值預設時 SHALL 提供預設切換；重設 SHALL 回到 DICOM 預設值或自動計算值。

#### Scenario: 調整窗寬與窗位
- **WHEN** 使用者將窗寬改為 400、窗位改為 40
- **THEN** canvas 重新渲染，HUD 顯示 W:400 / L:40，畫面對比與亮度隨之改變

#### Scenario: 選擇 DICOM 窗值預設
- **WHEN** 影像含多組 WindowCenter/WindowWidth 且使用者選擇第二組預設
- **THEN** 窗寬窗位更新為第二組數值且影像重新渲染

#### Scenario: 重設窗值
- **WHEN** 使用者調整窗值後點擊重設
- **THEN** 窗寬窗位回到 DICOM 預設值或自動計算值

### Requirement: 多幀影像導覽

當 Number of Frames 大於 1 時，檢視器 SHALL 提供上一幀、下一幀控制、目前幀索引顯示（從 1 起算）與幀滑桿，並支援在檢視器取得焦點時以左右方向鍵切換幀。單幀影像 SHALL 隱藏或停用幀導覽控制。

#### Scenario: 多幀切換
- **WHEN** 顯示含 5 幀的影像且使用者點擊下一幀
- **THEN** 幀索引顯示 2/5 並渲染第 2 幀

#### Scenario: 鍵盤切換幀
- **WHEN** 多幀影像檢視器取得焦點且使用者按下右方向鍵
- **THEN** 顯示下一幀；在第一幀按左方向鍵仍停留於第一幀

#### Scenario: 單幀影像
- **WHEN** 顯示 Number of Frames 為 1 或缺省的影像
- **THEN** 幀導覽控制不顯示或呈停用狀態

### Requirement: 檢視器 HUD 與工作階段保存

影像檢視區 SHALL 顯示 HUD 資訊：病人姓名、Modality、Study Description、Series Description、Instance 序號（目前/總數）與目前窗寬窗位。已匯入的資料與檢視狀態 SHALL 在目前工作階段內保留，切換模組後返回無須重新匯入或重新載入。

#### Scenario: HUD 顯示與更新
- **WHEN** 影像顯示且使用者調整窗寬
- **THEN** HUD 顯示病人姓名、Modality、序列描述、instance 序號與最新的窗寬窗位數值

#### Scenario: 切換模組後保留資料
- **WHEN** 匯入 DICOM 並檢視影像後切換至 PACS 模組再切回 DICOM
- **THEN** aside 的 Study 樹狀清單與 main 的影像仍保持原狀，無須重新匯入
