import { useState } from 'react'
import type {
  PyTorchEvaluationReport,
  PyTorchLifecycleStatus,
  PyTorchModelLifecycleVersion,
  PyTorchTrainingJob,
  PyTorchWorkbenchContext
} from '../../../shared/types'
import { formatDateTime } from '../lib/mia'
import { shortSha } from '../lib/pytorch-workbench'
import { usePyTorchStore } from '../store/pytorch-store'

const STATUS_LABELS: Record<string, string> = {
  candidate: '候選（candidate）',
  reviewed: '已審閱（reviewed）',
  promoted: '已上線（promoted）',
  retired: '已淘汰（retired）'
}

const NEXT_TRANSITION: Record<string, { toStatus: PyTorchLifecycleStatus; label: string }> = {
  candidate: { toStatus: 'reviewed', label: '標記已人工審閱' },
  reviewed: { toStatus: 'promoted', label: '核准上線' },
  promoted: { toStatus: 'retired', label: '淘汰版本' }
}

function LifecycleVersionCard({
  version,
  saving
}: {
  version: PyTorchModelLifecycleVersion
  saving: boolean
}): React.JSX.Element {
  const transitionModelLifecycleVersion = usePyTorchStore((s) => s.transitionModelLifecycleVersion)
  const [actor, setActor] = useState('')
  const [reason, setReason] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const next = NEXT_TRANSITION[version.status]
  const needsGate = next?.toStatus === 'promoted' && version.gate_status !== 'passed'
  const canTransition = Boolean(next) && actor.trim() !== '' && reason.trim() !== '' && !saving && !needsGate

  const submitTransition = async (): Promise<void> => {
    if (!next) return
    if (actor.trim() === '' || reason.trim() === '') {
      setFormError('狀態轉換需要填寫操作者與理由')
      return
    }
    setFormError(null)
    const updated = await transitionModelLifecycleVersion(version.model_version_id, {
      toStatus: next.toStatus,
      actor: actor.trim(),
      reason: reason.trim()
    })
    if (updated) {
      setReason('')
    }
  }

  return (
    <article
      className="pytorch-gate-report pytorch-lifecycle-version"
      aria-label={`模型版本 ${version.model_version_id}`}
      data-lifecycle-status={version.status}
      data-gate-status={version.gate_status ?? 'unknown'}
    >
      <div className="pytorch-gate-report-head">
        <h5 className="mono">{version.model_version_id}</h5>
        <span
          className={`pytorch-badge gate-status-${
            version.status === 'promoted' ? 'passed' : version.status === 'retired' ? 'failed' : 'not_executed'
          }`}
        >
          {STATUS_LABELS[version.status] ?? version.status}
        </span>
        <span className="pytorch-badge version">rev {version.revision}</span>
        <span className="muted small">
          {version.model_id} v{version.version} · {version.training_job_id} · {version.evaluation_id}
        </span>
      </div>
      <dl className="summary-list">
        <dt>A1 Gate 狀態</dt>
        <dd>
          {version.gate_status ?? 'not_executed'}
          {version.gate_report_id ? ` · ${version.gate_report_id}` : ' · 未引用 Gate 報告'}
        </dd>
        <dt>Checkpoint</dt>
        <dd className="mono small">{shortSha(version.checkpoint_sha256 ?? null)}</dd>
        <dt>Model card</dt>
        <dd className="mono small">{shortSha(version.model_card_sha256 ?? null)}</dd>
        <dt>快照 SHA-256</dt>
        <dd className="mono small break-all">{version.snapshot_sha256 ?? '—'}</dd>
        {version.dataset ? (
          <>
            <dt>資料集</dt>
            <dd className="small">
              {String(version.dataset.dataset_id ?? '—')}@{String(version.dataset.version ?? '—')}
            </dd>
          </>
        ) : null}
      </dl>
      <ol className="pytorch-lifecycle-history small" aria-label={`${version.model_version_id} 狀態歷史`}>
        {version.history.map((entry) => (
          <li key={`${entry.revision}-${entry.status}`}>
            <span className="mono">rev {entry.revision}</span> · {entry.status} · {entry.actor} ·{' '}
            {formatDateTime(entry.timestamp)} · {entry.reason}
          </li>
        ))}
      </ol>
      {version.non_clinical_disclaimer ? (
        <p className="muted small" role="note">
          {version.non_clinical_disclaimer}；歷史報告不可由 UI 修改。
        </p>
      ) : null}
      {next ? (
        <div className="pytorch-lifecycle-transition" aria-label={`${version.model_version_id} 下一步轉換`}>
          {needsGate ? (
            <p className="muted small" role="note">
              需要 A1 Gate 報告 status=passed 才能 promoted；目前為 {version.gate_status ?? 'not_executed'}。
            </p>
          ) : null}
          <div className="pytorch-experiment-controls">
            <label className="field">
              <span>操作者</span>
              <input
                type="text"
                aria-label={`${version.model_version_id} 轉換操作者`}
                maxLength={256}
                value={actor}
                disabled={saving}
                onChange={(event) => setActor(event.target.value)}
                placeholder="例如：reviewer"
              />
            </label>
            <label className="field">
              <span>轉換理由</span>
              <input
                type="text"
                aria-label={`${version.model_version_id} 轉換理由`}
                maxLength={2000}
                value={reason}
                disabled={saving}
                onChange={(event) => setReason(event.target.value)}
                placeholder="人工審閱／核准／淘汰理由"
              />
            </label>
          </div>
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-small"
              disabled={!canTransition}
              onClick={() => void submitTransition()}
            >
              {saving ? '轉換中…' : `${next.label}（${next.toStatus}）`}
            </button>
          </div>
          {formError ? (
            <div className="error-box" role="alert">
              {formError}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="muted small">已 retired；不可再轉換狀態。</p>
      )}
    </article>
  )
}

export function PyTorchLifecyclePanel({
  workbench,
  selectedJob,
  selectedReport
}: {
  workbench: PyTorchWorkbenchContext | null
  selectedJob: PyTorchTrainingJob | null
  selectedReport: PyTorchEvaluationReport | null
}): React.JSX.Element {
  const versions = usePyTorchStore((s) => s.lifecycleVersions)
  const lifecycleLoading = usePyTorchStore((s) => s.lifecycleLoading)
  const lifecycleError = usePyTorchStore((s) => s.lifecycleError)
  const lifecycleSaving = usePyTorchStore((s) => s.lifecycleSaving)
  const loadModelLifecycle = usePyTorchStore((s) => s.loadModelLifecycle)
  const createModelLifecycleVersion = usePyTorchStore((s) => s.createModelLifecycleVersion)
  const [intendedUse, setIntendedUse] = useState('研究用途模型驗證；非臨床診斷')
  const [gateReportId, setGateReportId] = useState('')
  const [actor, setActor] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)

  const passedGateReports = (workbench?.gateReports ?? []).filter(
    (report) => report.overall?.status === 'passed'
  )
  const pairingValid = Boolean(
    selectedJob &&
      selectedReport &&
      selectedReport.status === 'completed' &&
      selectedReport.jobId === selectedJob.id
  )
  const canCreate =
    pairingValid && intendedUse.trim() !== '' && actor.trim() !== '' && !lifecycleSaving

  const createCandidate = async (): Promise<void> => {
    if (!selectedJob || !selectedReport || !pairingValid) return
    if (actor.trim() === '') {
      setCreateError('建立候選模型版本需要填寫操作者')
      return
    }
    setCreateError(null)
    await createModelLifecycleVersion({
      jobId: selectedJob.id,
      evaluationId: selectedReport.id,
      intendedUse: intendedUse.trim(),
      actor: actor.trim(),
      ...(gateReportId ? { gateReportId } : {})
    })
  }

  return (
    <section className="settings-section pytorch-lifecycle-panel" aria-label="模型版本生命週期">
      <div className="pytorch-section-head">
        <h4>模型版本生命週期（candidate → reviewed → promoted → retired）</h4>
        <span className="muted small">
          研究治理流程；狀態轉換需人工填寫操作者與理由，不可修改歷史報告，promoted 需 A1 Gate passed。
        </span>
      </div>
      <div className="form-actions">
        <button
          type="button"
          className="btn btn-small"
          disabled={lifecycleLoading}
          onClick={() => void loadModelLifecycle(false)}
        >
          {lifecycleLoading ? '載入中…' : '重新整理模型版本'}
        </button>
      </div>
      {!pairingValid ? (
        <p className="muted small">
          {selectedJob && selectedReport
            ? `目前選取的驗收報告 ${selectedReport.id} 與訓練工作 ${selectedJob.id} 不一致；請先在上方驗收歷史選取同一工作的完成報告。`
            : '請先在上方驗收歷史選擇一筆已完成的模型驗收，才能建立候選模型版本。'}
        </p>
      ) : (
        <p className="muted small">
          由訓練工作 <span className="mono">{selectedJob!.id}</span> 與驗收報告{' '}
          <span className="mono">{selectedReport!.id}</span> 建立不可變 lineage／model card 與 candidate 版本。
        </p>
      )}
      <div className="pytorch-experiment-controls">
        <label className="field">
          <span>模型預期用途</span>
          <input
            type="text"
            aria-label="模型預期用途"
            maxLength={2000}
            value={intendedUse}
            disabled={lifecycleSaving}
            onChange={(event) => setIntendedUse(event.target.value)}
          />
        </label>
        <label className="field">
          <span>引用 A1 Gate 報告（選填，需為已儲存報告）</span>
          <select
            aria-label="引用 A1 Gate 報告"
            value={gateReportId}
            disabled={lifecycleSaving}
            onChange={(event) => setGateReportId(event.target.value)}
          >
            <option value="">不引用 Gate 報告（candidate，gate=not_executed）</option>
            {passedGateReports.map((report) => (
              <option key={report.report_id} value={report.report_id}>
                {report.report_id} · passed · {report.report_scope ?? 'formal'} · 門檻 {report.threshold_status ?? 'unknown'}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>建立操作者</span>
          <input
            type="text"
            aria-label="建立模型版本操作者"
            maxLength={256}
            value={actor}
            disabled={lifecycleSaving}
            onChange={(event) => setActor(event.target.value)}
            placeholder="例如：reviewer"
          />
        </label>
      </div>
      <div className="form-actions">
        <button
          type="button"
          className="btn btn-primary btn-small"
          disabled={!canCreate}
          onClick={() => void createCandidate()}
        >
          {lifecycleSaving ? '處理中…' : '建立候選模型版本'}
        </button>
      </div>
      {createError ? (
        <div className="error-box" role="alert">
          {createError}
        </div>
      ) : null}
      {lifecycleError ? (
        <div className="error-box" role="alert">
          {lifecycleError}
        </div>
      ) : null}
      {versions.length === 0 ? (
        <p className="muted small">尚無模型版本生命週期紀錄。</p>
      ) : (
        <div className="pytorch-gate-reports">
          {versions.map((version) => (
            <LifecycleVersionCard key={version.model_version_id} version={version} saving={lifecycleSaving} />
          ))}
        </div>
      )}
    </section>
  )
}
