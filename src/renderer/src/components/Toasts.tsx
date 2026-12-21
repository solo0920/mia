import { useErrorTooltip } from './ErrorTooltip'
import { explainToastError } from '../lib/error-explanations'
import { useAppStore, type Toast } from '../store/app-store'

function ToastItem({
  toast,
  onDismiss
}: {
  toast: Toast
  onDismiss: (id: string) => void
}): React.JSX.Element {
  const isError = toast.kind === 'error'
  const tip = useErrorTooltip(
    isError ? (toast.explanation ?? explainToastError(toast.message)) : null
  )

  return (
    <div
      className={`toast toast-${toast.kind}`}
      role={isError ? 'alert' : 'status'}
      title={isError ? undefined : '點擊關閉通知'}
      tabIndex={0}
      {...(isError ? tip.triggerProps : {})}
      onClick={() => onDismiss(toast.id)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          if (isError) tip.triggerProps.onKeyDown(e)
          return
        }
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault()
          onDismiss(toast.id)
        }
      }}
    >
      <span className="toast-message">{toast.message}</span>
      {isError ? tip.tooltip : null}
    </div>
  )
}

export function Toasts(): React.JSX.Element {
  const toasts = useAppStore((s) => s.toasts)
  const dismiss = useAppStore((s) => s.dismissToast)
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </div>
  )
}
