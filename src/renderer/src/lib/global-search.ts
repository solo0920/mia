import type { ModuleId, ProjectDoc } from '../../../shared/types'
import type { SettingsCategory } from '../store/app-store'

export type SearchKind = 'page' | 'setting' | 'action' | 'doc'

export type SearchCommand =
  | 'open-dicom-files'
  | 'open-dicom-folder'
  | 'open-eeg-file'
  | 'toggle-side-pane'
  | 'toggle-devtools'
  | 'reload'
  | 'check-update'
  | 'show-about'

export type SearchAction =
  | { type: 'navigate'; moduleId: ModuleId; openspecTab?: 'spec' | 'review' | 'acceptance' }
  | { type: 'settings'; category: SettingsCategory }
  | { type: 'command'; command: SearchCommand }
  | { type: 'open-doc'; path: string }

export interface SearchEntry {
  id: string
  kind: SearchKind
  title: string
  subtitle: string
  keywords: string[]
  action: SearchAction
}

export interface RankedSearchEntry extends SearchEntry {
  score: number
}

export const SEARCH_KIND_LABELS: Record<SearchKind, string> = {
  page: '頁面',
  setting: '設定',
  action: '功能',
  doc: '文件'
}

const KIND_ORDER: Record<SearchKind, number> = {
  page: 0,
  setting: 1,
  action: 2,
  doc: 3
}

export const STATIC_SEARCH_ENTRIES: SearchEntry[] = [
  {
    id: 'page-home',
    kind: 'page',
    title: '首頁',
    subtitle: '首頁工作台：捷徑、EEG 引擎狀態與最近開啟項目',
    keywords: ['home', 'dashboard', '工作台', '首頁', '最近項目', '捷徑'],
    action: { type: 'navigate', moduleId: 'home' }
  },
  {
    id: 'page-dicom',
    kind: 'page',
    title: 'DICOM 影像檢視',
    subtitle: '匯入本機 DICOM 檔案／資料夾，檢視 Study/Series、影像與中繼資料',
    keywords: ['dicom', '影像', 'study', 'series', 'viewer', '窗寬', '窗位', 'dcm'],
    action: { type: 'navigate', moduleId: 'dicom' }
  },
  {
    id: 'page-pacs',
    kind: 'page',
    title: 'PACS 連線與查詢',
    subtitle: '設定 DICOMweb／DIMSE 伺服器，查詢、擷取與檢視影像',
    keywords: ['pacs', 'dicomweb', 'dimse', '查詢', '伺服器', 'c-get', 'c-find'],
    action: { type: 'navigate', moduleId: 'pacs' }
  },
  {
    id: 'page-downloads',
    kind: 'page',
    title: '資料下載',
    subtitle: '探索外部資料集、評估授權、選取子集與管理全域下載佇列',
    keywords: ['downloads', '資料下載', '下載', '來源', 'dataset', 'physionet', 'openneuro'],
    action: { type: 'navigate', moduleId: 'downloads' }
  },
  {
    id: 'page-library',
    kind: 'page',
    title: '本機資料庫',
    subtitle: '瀏覽本機已下載資料、搜尋病患／檔名並預覽 EEG、DICOM、表格與文件',
    keywords: ['library', '資料庫', '本機', '下載', 'dataset', 'eeg', 'dicom', '預覽'],
    action: { type: 'navigate', moduleId: 'library' }
  },
  {
    id: 'page-eeg',
    kind: 'page',
    title: 'EEG 波形與頻譜',
    subtitle: '開啟 EEG 檔案，檢視波形、頻譜與遠端 GPU 分析',
    keywords: ['eeg', '波形', '頻譜', 'mne', 'edf', 'bdf', 'brainvision', 'eeglab', 'fif', 'psd', '遠端分析'],
    action: { type: 'navigate', moduleId: 'eeg' }
  },
  {
    id: 'page-pytorch',
    kind: 'page',
    title: 'PyTorch 模型',
    subtitle: '檢視各 PyTorch 模型製作記錄、模型原始碼（VS Code 主題語法高亮）與模型概要',
    keywords: ['pytorch', 'torch', 'model', '模型', '原始碼', 'source', '概要', '製作記錄', 'theme', '主題'],
    action: { type: 'navigate', moduleId: 'pytorch' }
  },
  {
    id: 'page-docker',
    kind: 'page',
    title: 'Docker 容器',
    subtitle: '檢視目前 Docker 容器、啟動 EEG Demo 容器並查看服務詳情與日誌',
    keywords: ['docker', 'container', '容器', '鯨魚', 'eeg demo', 'server', '伺服器', 'logs', '日誌'],
    action: { type: 'navigate', moduleId: 'docker' }
  },
  {
    id: 'page-openspec',
    kind: 'page',
    title: 'OpenSpec 審核',
    subtitle: 'Spec 文件、審核收件匣與人工驗收（同一工作台分頁切換）',
    keywords: ['openspec', 'spec', 'change', 'archive', '規格', '歸檔', '審核', '驗收'],
    action: { type: 'navigate', moduleId: 'openspec' }
  },
  {
    id: 'page-acceptance',
    kind: 'page',
    title: '人工驗收',
    subtitle: '逐份審閱人工驗收文件、標記驗收通過並一鍵歸檔',
    keywords: ['acceptance', 'accept', '驗收', '人工驗收', '歸檔', 'openspec'],
    action: { type: 'navigate', moduleId: 'openspec', openspecTab: 'acceptance' }
  },
  {
    id: 'page-acceptance-records',
    kind: 'page',
    title: '驗收記錄',
    subtitle: '唯讀檢視已備份的驗收快照、項目狀態、註記與事件歷史',
    keywords: ['acceptance records', '驗收記錄', '備份', '快照', '註記', '歸檔'],
    action: { type: 'navigate', moduleId: 'acceptance-records' }
  },
  {
    id: 'page-settings',
    kind: 'page',
    title: '設定',
    subtitle: '一般設定、EEG 引擎、遠端後端、PyTorch 主題與關於資訊',
    keywords: ['settings', '設定', 'preferences', '偏好'],
    action: { type: 'settings', category: 'general' }
  },
  {
    id: 'settings-general',
    kind: 'setting',
    title: '一般設定',
    subtitle: '設定 → PACS 逾時與 EEG 預設時間視窗',
    keywords: ['general', '一般', 'pacs', 'timeout', 'eeg', 'window', '逾時', '時間視窗'],
    action: { type: 'settings', category: 'general' }
  },
  {
    id: 'settings-eeg',
    kind: 'setting',
    title: 'EEG 引擎設定',
    subtitle: '設定 → Python 解譯器路徑與引擎測試',
    keywords: ['eeg', 'engine', 'python', 'mne', '解譯器', '引擎', '測試'],
    action: { type: 'settings', category: 'eeg' }
  },
  {
    id: 'settings-backend',
    kind: 'setting',
    title: '遠端後端設定',
    subtitle: '設定 → x570 GPU 後端網址、API Token 與連線測試',
    keywords: ['backend', 'remote', 'x570', 'gpu', 'token', 'api', '後端', '遠端'],
    action: { type: 'settings', category: 'backend' }
  },
  {
    id: 'settings-pytorch-theme',
    kind: 'setting',
    title: 'PyTorch 語法主題',
    subtitle: '設定 → PyTorch 語法高亮主題與 VS Code 主題匯入',
    keywords: ['pytorch', 'theme', 'syntax', 'vscode', '主題', '語法', '高亮', '匯入'],
    action: { type: 'settings', category: 'pytorchTheme' }
  },
  {
    id: 'settings-about',
    kind: 'setting',
    title: '關於與診斷',
    subtitle: '設定 → 版本、環境資訊與診斷資訊',
    keywords: ['about', 'version', 'diagnostics', '關於', '診斷', '版本'],
    action: { type: 'settings', category: 'about' }
  },
  {
    id: 'setting-pacs-timeout',
    kind: 'setting',
    title: 'PACS 逾時（毫秒）',
    subtitle: '設定 → 一般設定',
    keywords: ['pacs', 'timeout', 'ms', '逾時', '毫秒'],
    action: { type: 'settings', category: 'general' }
  },
  {
    id: 'setting-eeg-window',
    kind: 'setting',
    title: 'EEG 預設時間視窗（秒）',
    subtitle: '設定 → 一般設定',
    keywords: ['eeg', 'window', 'seconds', '預設', '時間視窗'],
    action: { type: 'settings', category: 'general' }
  },
  {
    id: 'setting-python-path',
    kind: 'setting',
    title: 'Python 解譯器路徑',
    subtitle: '設定 → EEG 引擎設定',
    keywords: ['python', 'interpreter', 'path', '解譯器', 'mne'],
    action: { type: 'settings', category: 'eeg' }
  },
  {
    id: 'setting-engine-test',
    kind: 'setting',
    title: '測試 EEG 引擎',
    subtitle: '設定 → EEG 引擎設定',
    keywords: ['test', 'engine', 'python', 'mne', '測試引擎'],
    action: { type: 'settings', category: 'eeg' }
  },
  {
    id: 'setting-backend-url',
    kind: 'setting',
    title: '遠端後端 URL（Backend URL）',
    subtitle: '設定 → 遠端後端設定',
    keywords: ['backend', 'url', 'remote', 'x570', '後端', '網址'],
    action: { type: 'settings', category: 'backend' }
  },
  {
    id: 'setting-api-token',
    kind: 'setting',
    title: 'API Token',
    subtitle: '設定 → 遠端後端設定',
    keywords: ['api', 'token', 'secret', '驗證', '後端'],
    action: { type: 'settings', category: 'backend' }
  },
  {
    id: 'setting-update-feed',
    kind: 'setting',
    title: '更新來源 URL',
    subtitle: '開啟檢查更新對話框並設定自訂更新來源',
    keywords: ['update', 'feed', 'url', '更新', '來源'],
    action: { type: 'command', command: 'check-update' }
  },
  {
    id: 'action-open-dicom-files',
    kind: 'action',
    title: '開啟 DICOM 檔案…',
    subtitle: '檔案 → 開啟 DICOM 檔案（Ctrl/Cmd+O）',
    keywords: ['open', 'import', 'dicom', 'file', '匯入', '開啟', '檔案'],
    action: { type: 'command', command: 'open-dicom-files' }
  },
  {
    id: 'action-open-dicom-folder',
    kind: 'action',
    title: '開啟 DICOM 資料夾…',
    subtitle: '檔案 → 開啟 DICOM 資料夾（Ctrl/Cmd+Shift+O）',
    keywords: ['open', 'import', 'dicom', 'folder', '匯入', '開啟', '資料夾'],
    action: { type: 'command', command: 'open-dicom-folder' }
  },
  {
    id: 'action-open-eeg-file',
    kind: 'action',
    title: '開啟 EEG 檔案…',
    subtitle: '檔案 → 開啟 EEG 檔案（Ctrl/Cmd+E）',
    keywords: ['open', 'eeg', 'file', 'edf', 'bdf', '開啟', '檔案'],
    action: { type: 'command', command: 'open-eeg-file' }
  },
  {
    id: 'action-toggle-side-pane',
    kind: 'action',
    title: '切換右側面板',
    subtitle: '收合／展開右側資訊面板（Ctrl/Cmd+B）',
    keywords: ['sidebar', 'side pane', 'right panel', '右側面板', '右側邊欄', '收合', '展開', '切換'],
    action: { type: 'command', command: 'toggle-side-pane' }
  },
  {
    id: 'action-toggle-devtools',
    kind: 'action',
    title: '切換開發者工具',
    subtitle: '開啟或關閉 Chrome DevTools（F12 / Ctrl+Shift+I）',
    keywords: ['devtools', 'inspect', 'developer', 'chrome', '開發者工具'],
    action: { type: 'command', command: 'toggle-devtools' }
  },
  {
    id: 'action-reload',
    kind: 'action',
    title: '重新載入',
    subtitle: '檢視 → 重新載入（Ctrl/Cmd+R）',
    keywords: ['reload', 'refresh', '重新載入', '重載'],
    action: { type: 'command', command: 'reload' }
  },
  {
    id: 'action-check-update',
    kind: 'action',
    title: '檢查更新…',
    subtitle: '說明 → 檢查更新',
    keywords: ['update', 'check', '更新', '版本'],
    action: { type: 'command', command: 'check-update' }
  },
  {
    id: 'action-about',
    kind: 'action',
    title: '關於 MIA Workstation',
    subtitle: '開啟關於 MIA Workstation 對話框',
    keywords: ['about', 'version', '關於', '版本', '診斷'],
    action: { type: 'command', command: 'show-about' }
  }
]

function normalize(value: string): string {
  return value.toLowerCase().normalize('NFKC')
}

/**
 * Score a fuzzy subsequence match. Returns null when the query characters do
 * not appear in order; higher scores favor exact substrings, word boundaries
 * and consecutive character runs.
 */
export function fuzzyScore(query: string, target: string): number | null {
  const q = normalize(query).trim()
  const t = normalize(target)
  if (q === '') return 0
  if (t === '') return null
  const direct = t.indexOf(q)
  if (direct >= 0) {
    return 120 + q.length * 6 - direct * 0.5 - Math.min(t.length, 80) * 0.05
  }
  let qi = 0
  let first = -1
  let previous = -2
  let streak = 0
  let score = 0
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue
    if (first < 0) first = ti
    const boundary = ti === 0 || /[\s/._\-:()（）]/.test(t[ti - 1] ?? '')
    streak = ti === previous + 1 ? streak + 1 : 0
    score += 8 + (boundary ? 6 : 0) + Math.min(streak, 4) * 3
    previous = ti
    qi++
  }
  if (qi < q.length) return null
  return Math.max(1, score - first * 0.2 - t.length * 0.02)
}

function scoreEntry(entry: SearchEntry, query: string): number | null {
  const tokens = normalize(query).trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return 0
  const fields: Array<{ text: string; weight: number }> = [
    { text: entry.title, weight: 3 },
    { text: entry.keywords.join(' '), weight: 1.6 },
    { text: entry.subtitle, weight: 1.2 }
  ]
  let total = 0
  for (const token of tokens) {
    let best: number | null = null
    for (const field of fields) {
      const score = fuzzyScore(token, field.text)
      if (score === null) continue
      const weighted = score * field.weight
      if (best === null || weighted > best) best = weighted
    }
    if (best === null) return null
    total += best
  }
  return total
}

export function buildSearchEntries(docs: ProjectDoc[]): SearchEntry[] {
  const docEntries: SearchEntry[] = docs.map((doc) => ({
    id: `doc:${doc.path}`,
    kind: 'doc',
    title: doc.name,
    subtitle: doc.path,
    keywords: [doc.path, doc.name, '專案文件', '文件', 'doc', 'md'],
    action: { type: 'open-doc', path: doc.path }
  }))
  return [...STATIC_SEARCH_ENTRIES, ...docEntries]
}

export function searchEntries(entries: SearchEntry[], query: string, limit = 50): RankedSearchEntry[] {
  const trimmed = query.trim()
  if (trimmed === '') {
    return [...entries]
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
      .slice(0, limit)
      .map((entry) => ({ ...entry, score: 0 }))
  }
  const ranked: RankedSearchEntry[] = []
  for (const entry of entries) {
    const score = scoreEntry(entry, trimmed)
    if (score === null) continue
    ranked.push({ ...entry, score })
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.title.localeCompare(b.title)
  )
  return ranked.slice(0, limit)
}
