import { useMemo } from 'react'
import { LibraryPickerButton } from '../components/LibraryPickerDialog'
import { eegChannelTooltip, eegChannelVisibilityTooltip } from '../lib/eeg-channel-info'
import { useAppLocations } from '../lib/use-app-locations'
import { useEegStore } from '../store/eeg-store'
import { openEegForViewing } from '../store/eeg-workbench-store'

export function EegAside(): React.JSX.Element {
  const files = useEegStore((s) => s.files)
  const activeFileId = useEegStore((s) => s.activeFileId)
  const visibleChannels = useEegStore((s) => s.visibleChannels)
  const selectedChannel = useEegStore((s) => s.selectedChannel)
  const openError = useEegStore((s) => s.openError)
  const opening = useEegStore((s) => s.opening)
  const locations = useAppLocations()
  const toggleChannel = useEegStore((s) => s.toggleChannel)
  const showAllChannels = useEegStore((s) => s.showAllChannels)
  const hideAllChannels = useEegStore((s) => s.hideAllChannels)
  const selectChannel = useEegStore((s) => s.selectChannel)
  const dismissOpenError = useEegStore((s) => s.dismissOpenError)

  const active = useMemo(() => files.find((f) => f.fileId === activeFileId) ?? null, [files, activeFileId])
  const visibleCount = active
    ? active.channels.filter((c) => visibleChannels[c.name] !== false).length
    : 0

  return (
    <div className="aside-inner">
      <h2 className="aside-title">EEG 檔案與通道</h2>
      <div className="aside-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={opening}
          data-tooltip="開啟 EEG 檔案：從本機選擇 EDF、BDF、BrainVision、EEGLAB 或 FIF 檔案並載入波形"
          onClick={() => void openEegForViewing({ kind: 'dialog' })}
        >
          {opening ? '開啟中…' : '開啟 EEG 檔案'}
        </button>
        <LibraryPickerButton
          defaultCategory="eeg"
          data-tooltip="從資料庫選擇：從已下載的 EEG 資料集挑選檔案並載入波形"
        />
      </div>

      {openError ? (
        <div className="error-box" role="alert">
          <span>開啟失敗：{openError}</span>
          <button type="button" className="btn btn-small" onClick={dismissOpenError}>
            關閉
          </button>
        </div>
      ) : null}

      <section className="aside-section" aria-label="已載入的 EEG 檔案">
        <h3>檔案清單</h3>
        {files.length === 0 ? (
          <>
            <p className="muted small">尚未開啟 EEG 檔案。支援 EDF、BDF、BrainVision、EEGLAB 與 FIF。</p>
            {locations ? (
              <div className="aside-section">
                <h3>預設 T0 範例</h3>
                <p className="muted small mono break-all">{locations.eegSamplePath}</p>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={opening || !locations.eegSampleExists}
                  data-tooltip="載入 T0 合成 EEG：開啟內建合成示範檔，用於離線測試波形與分析功能"
                  onClick={() =>
                    void openEegForViewing({
                      kind: 'paths',
                      paths: [locations.eegSamplePath]
                    })
                  }
                >
                  {locations.eegSampleExists
                    ? '載入 T0 合成 EEG'
                    : '尚未產生 T0 範例（請先 materialize t0-synthetic-demo）'}
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <ul className="eeg-file-list">
            {files.map((file) => {
              const activeFile = file.fileId === activeFileId
              return (
                <li key={file.fileId}>
                  <button
                    type="button"
                    className={`eeg-file-row${activeFile ? ' selected' : ''}`}
                    aria-current={activeFile ? 'true' : undefined}
                    data-tooltip={`切換至 ${file.name}：${file.format} · ${file.nChannels} 通道 · ${file.durationSec.toFixed(2)} 秒`}
                    onClick={() => void openEegForViewing({ kind: 'file', fileId: file.fileId })}
                  >
                    <span className="eeg-file-name">{file.name}</span>
                    <span className="muted small">
                      {file.format} · {file.nChannels} 通道 · {file.durationSec.toFixed(2)} 秒
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {active ? (
        <section className="aside-section" aria-label="通道清單">
          <div className="section-heading">
            <h3>通道（可見 {visibleCount}/{active.channels.length}）</h3>
          </div>
          <div className="channel-actions">
            <button
              type="button"
              className="btn btn-small"
              data-tooltip="全部顯示：在波形畫布顯示此檔案的所有通道"
              onClick={showAllChannels}
            >
              全部顯示
            </button>
            <button
              type="button"
              className="btn btn-small"
              data-tooltip="全部隱藏：隱藏所有通道波形，只保留清單以便重新勾選"
              onClick={hideAllChannels}
            >
              全部隱藏
            </button>
          </div>
          <ul className="channel-list">
            {active.channels.map((channel) => {
              const visible = visibleChannels[channel.name] !== false
              const selected = selectedChannel === channel.name
              return (
                <li
                  key={channel.name}
                  className={`channel-row${selected ? ' selected' : ''}${visible ? '' : ' hidden-channel'}`}
                >
                  <input
                    type="checkbox"
                    aria-label={`顯示通道 ${channel.name}`}
                    checked={visible}
                    data-tooltip={eegChannelVisibilityTooltip(channel.name, visible)}
                    onChange={() => toggleChannel(channel.name)}
                  />
                  <button
                    type="button"
                    className="channel-select"
                    aria-pressed={selected}
                    data-tooltip={eegChannelTooltip(channel.name, channel.type, channel.unit)}
                    onClick={() => selectChannel(channel.name)}
                  >
                    <span className="channel-name">{channel.name}</span>
                    <span className="channel-meta muted small">
                      {channel.type} · {channel.unit}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
