import { useEffect } from 'react'
import { formatDateTime, getMia } from '../lib/mia'
import { useAppStore } from '../store/app-store'
import { useDicomStore } from '../store/dicom-store'
import { useEegStore } from '../store/eeg-store'
import { openEegForViewing } from '../store/eeg-workbench-store'
import { ENGINE_STATE_LABELS, useEngineStore } from '../store/engine-store'

export function HomeModule(): React.JSX.Element {
  const activeModule = useAppStore((s) => s.activeModule)
  const setActiveModule = useAppStore((s) => s.setActiveModule)
  const recentItems = useAppStore((s) => s.recentItems)
  const setRecentItems = useAppStore((s) => s.setRecentItems)
  const pushToast = useAppStore((s) => s.pushToast)
  const setSettingsCategory = useAppStore((s) => s.setSettingsCategory)
  const engine = useEngineStore((s) => s.status)

  useEffect(() => {
    if (activeModule !== 'home') return
    const mia = getMia()
    if (!mia) return
    let active = true
    void mia.settings.refreshRecentAvailability().then((res) => {
      if (active && res.ok) setRecentItems(res.data)
    })
    return () => {
      active = false
    }
  }, [activeModule, setRecentItems])

  const importDicom = (): void => {
    setActiveModule('dicom')
    void useDicomStore.getState().importViaDialog('files')
  }

  const openEeg = (): void => {
    void openEegForViewing({ kind: 'dialog' })
  }

  const goSettings = (category: 'general' | 'eeg' | 'about' = 'general'): void => {
    setSettingsCategory(category)
    setActiveModule('settings')
  }

  const openRecent = (item: (typeof recentItems)[number]): void => {
    if (item.available === false) {
      pushToast('error', `最近項目已不可用：${item.path} 不存在`)
      return
    }
    if (item.kind === 'dicom') {
      setActiveModule('dicom')
      void useDicomStore.getState().importPaths([item.path])
    } else {
      void openEegForViewing({ kind: 'paths', paths: [item.path] })
    }
  }

  const removeRecent = async (id: string): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const res = await mia.settings.removeRecent(id)
    if (res.ok) setRecentItems(res.data)
    else pushToast('error', res.error.message)
  }

  const clearRecent = async (): Promise<void> => {
    const mia = getMia()
    if (!mia) return
    const res = await mia.settings.clearRecent()
    if (res.ok) setRecentItems(res.data)
    else pushToast('error', res.error.message)
  }

  return (
    <div className="module-scroll home-module" aria-label="首頁工作台">
      <div className="home-header">
        <h2>歡迎使用 MIA 工作台</h2>
        <p className="muted">醫學影像與 EEG 分析工作站位於本機，所有資料皆在您的電腦上處理。</p>
      </div>

      <section aria-label="捷徑" className="home-section">
        <h3>捷徑</h3>
        <div className="shortcut-grid">
          <button
            type="button"
            className="shortcut-card"
            data-tooltip="匯入 DICOM：開啟本機 DICOM 檔案並在 DICOM 模組檢視影像與中繼資料"
            onClick={importDicom}
          >
            <span className="shortcut-title">匯入 DICOM</span>
            <span className="shortcut-desc">開啟本機 DICOM 檔案並檢視影像</span>
          </button>
          <button
            type="button"
            className="shortcut-card"
            data-tooltip="開啟 EEG：載入 EDF、BDF、BrainVision、EEGLAB 或 FIF 並檢視波形與頻譜"
            onClick={openEeg}
          >
            <span className="shortcut-title">開啟 EEG</span>
            <span className="shortcut-desc">載入 EDF、BDF、BrainVision、EEGLAB 或 FIF</span>
          </button>
          <button
            type="button"
            className="shortcut-card"
            data-tooltip="PACS 查詢：前往 PACS 模組設定 DICOMweb／DIMSE 伺服器並查詢影像"
            onClick={() => setActiveModule('pacs')}
          >
            <span className="shortcut-title">PACS 查詢</span>
            <span className="shortcut-desc">連線至 DICOMweb 或 DIMSE 伺服器</span>
          </button>
          <button
            type="button"
            className="shortcut-card"
            data-tooltip="Docker / EEG Demo：前往 Docker 模組一鍵啟動 EEG Research Demo 容器並檢視服務狀態"
            onClick={() => setActiveModule('docker')}
          >
            <span className="shortcut-title">Docker / EEG Demo</span>
            <span className="shortcut-desc">一鍵啟動 EEG Research Demo 容器並檢視服務狀態</span>
          </button>
          <button
            type="button"
            className="shortcut-card"
            data-tooltip="設定：調整 PACS 逾時、EEG 引擎、遠端後端與預設時間視窗"
            onClick={() => goSettings('general')}
          >
            <span className="shortcut-title">設定</span>
            <span className="shortcut-desc">調整 PACS 逾時、EEG 引擎與預設時間視窗</span>
          </button>
        </div>
      </section>

      <section aria-label="EEG 引擎狀態" className="home-section">
        <h3>EEG 引擎</h3>
        <div className={`engine-summary engine-${engine.state}`}>
          <span className="engine-state-chip">狀態：{ENGINE_STATE_LABELS[engine.state]}</span>
          {engine.mneVersion ? <span className="muted">MNE {engine.mneVersion}</span> : null}
          {engine.state === 'unavailable' ? (
            <>
              <p className="engine-problem">{engine.message ?? 'EEG 引擎目前無法使用。'}</p>
              <button
                type="button"
                className="btn btn-small"
                data-tooltip="前往設定：開啟 EEG 引擎設定以檢查 Python 解譯器與 MNE 套件"
                onClick={() => goSettings('eeg')}
              >
                前往設定
              </button>
            </>
          ) : engine.state === 'not-started' ? (
            <p className="muted small">首次開啟 EEG 檔案或測試引擎時才會啟動 Python 子程序。</p>
          ) : engine.state === 'ready' ? (
            <p className="muted small">已就緒，可開啟 EEG 檔案。</p>
          ) : (
            <p className="muted small">引擎正在啟動或重新連線，請稍候。</p>
          )}
        </div>
      </section>

      <section aria-label="最近開啟項目" className="home-section">
        <div className="section-heading">
          <h3>最近開啟項目</h3>
          {recentItems.length > 0 ? (
            <button type="button" className="btn btn-small" onClick={() => void clearRecent()}>
              清除全部
            </button>
          ) : null}
        </div>
        {recentItems.length === 0 ? (
          <p className="empty-hint">
            尚無最近開啟的項目。請點擊上方「匯入 DICOM」或「開啟 EEG」開始使用，開啟過的來源會列在這裡。
          </p>
        ) : (
          <ul className="recent-list">
            {recentItems.map((item) => {
              const unavailable = item.available === false
              return (
                <li key={item.id} className={`recent-item${unavailable ? ' unavailable' : ''}`}>
                  <button
                    type="button"
                    className="recent-open"
                    onClick={() => openRecent(item)}
                    title={item.path}
                  >
                    <span className="recent-kind">{item.kind === 'dicom' ? 'DICOM' : 'EEG'}</span>
                    <span className="recent-label">{item.label}</span>
                    <span className="recent-path mono">{item.path}</span>
                    <span className="recent-time muted small">{formatDateTime(item.openedAt)}</span>
                    {unavailable ? <span className="unavailable-badge">不可用</span> : null}
                  </button>
                  <button
                    type="button"
                    className="btn btn-small recent-remove"
                    aria-label={`移除 ${item.label}`}
                    onClick={() => void removeRecent(item.id)}
                  >
                    移除
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

export function HomeAside(): React.JSX.Element {
  const recentCount = useAppStore((s) => s.recentItems.length)
  const dicomCount = useDicomStore((s) => s.instances.length)
  const eegCount = useEegStore((s) => s.files.length)
  const engine = useEngineStore((s) => s.status)
  return (
    <div className="aside-inner">
      <h2 className="aside-title">首頁</h2>
      <section className="aside-section">
        <h3>捷徑摘要</h3>
        <p className="muted small">
          匯入 DICOM、開啟 EEG、PACS 查詢與設定可從主區域的捷徑卡片進入。
        </p>
      </section>
      <section className="aside-section">
        <h3>工作階段摘要</h3>
        <dl className="summary-list">
          <dt>已匯入 DICOM</dt>
          <dd>{dicomCount} 筆</dd>
          <dt>已載入 EEG</dt>
          <dd>{eegCount} 個檔案</dd>
          <dt>最近項目</dt>
          <dd>{recentCount} 筆</dd>
          <dt>EEG 引擎</dt>
          <dd>{ENGINE_STATE_LABELS[engine.state]}</dd>
        </dl>
      </section>
    </div>
  )
}
