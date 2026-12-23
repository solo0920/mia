import { useAppStore, type SettingsCategory } from '../store/app-store'

export const SETTINGS_CATEGORIES: Array<{ id: SettingsCategory; label: string; description: string }> = [
  { id: 'general', label: '一般', description: 'PACS 逾時與 EEG 預設時間視窗' },
  { id: 'eeg', label: 'EEG 引擎', description: 'Python 解譯器路徑與引擎測試' },
  { id: 'backend', label: '遠端後端', description: 'x570 GPU 後端網址、Token 與連線測試' },
  { id: 'pytorchTheme', label: 'PyTorch 主題', description: 'PyTorch 原始碼語法高亮主題與 VS Code 主題匯入' },
  { id: 'datasets', label: '資料集', description: '公開資料集授權、治理狀態與義務' },
  { id: 'sources', label: '資料來源', description: 'Source Registry、存取政策、健康狀態與條款查核' },
  { id: 'externalValidation', label: '外部驗證', description: 'EEG Pattern 授權資料、標註定義與可重現評估' },
  { id: 'about', label: '關於', description: '版本、環境與診斷資訊' }
]

export function SettingsAside(): React.JSX.Element {
  const category = useAppStore((s) => s.settingsCategory)
  const setCategory = useAppStore((s) => s.setSettingsCategory)
  return (
    <div className="aside-inner">
      <h2 className="aside-title">設定</h2>
      <ul className="settings-categories" aria-label="設定分類">
        {SETTINGS_CATEGORIES.map((item) => {
          const active = category === item.id
          return (
            <li key={item.id}>
              <button
                type="button"
                className={`settings-category${active ? ' selected' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => setCategory(item.id)}
              >
                <span className="settings-category-label">{item.label}</span>
                <span className="muted small">{item.description}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
