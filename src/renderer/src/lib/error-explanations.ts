import type {
  OpenSpecApplySpan,
  OpenSpecApplySpanKind,
  OpenSpecApplyState
} from '../../../shared/types'

export interface ErrorExplanation {
  cause: string
  resolution: string
}

export type OpenSpecErrorContext = 'load' | 'validate' | 'doc' | 'action'

function cleanText(text: string | null | undefined, fallback: string): string {
  const trimmed = (text ?? '').trim()
  return trimmed || fallback
}

function formatCheckRecordTime(value: string): string {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return value
  return new Date(ms).toLocaleString('zh-TW', { hour12: false })
}

function checkStatusLabel(status: 'passed' | 'failed'): string {
  return status === 'passed' ? '通過' : '失敗'
}

function resolutionForApplyStage(kind: OpenSpecApplySpanKind): string {
  switch (kind) {
    case 'session':
      return '確認 OpenCode CLI 已安裝且可執行，或設定 MIA_OPENCODE_BIN 後重新按 Apply。'
    case 'verify':
      return '展開失敗的「OpenSpec 驗證」與「回覆輸出」階段，確認未完成任務或 Agent 回覆的阻塞原因；完成或修正後重新按 Apply。'
    case 'tool-command':
      return '展開「執行指令」查看失敗命令與輸出，修正環境、權限或程式錯誤後重新按 Apply。'
    case 'tool-edit':
      return '檢查檔案權限、內容衝突與測試失敗原因，修正後重新按 Apply。'
    case 'tool-read':
      return '確認檔案仍存在且可讀取，修正路徑或權限後重新按 Apply。'
    case 'tool-search':
      return '確認搜尋路徑與工作區狀態，修正後重新按 Apply。'
    case 'tool-task':
      return '確認 tasks.md 格式正確且可寫入，修正後重新按 Apply。'
    case 'output':
      return '閱讀 Agent 回覆中的阻塞原因與建議，依內容處理後重新按 Apply。'
    case 'step':
      return '展開「Agent 步驟」與「回覆輸出」查看失敗原因，修正後重新按 Apply。'
    default:
      return '展開該階段查看失敗的工具輸出，修正後重新按 Apply。'
  }
}

export function explainApplyFailureMessage(message: string): ErrorExplanation {
  const text = cleanText(message, 'Apply 執行失敗')
  const remaining = text.match(/仍有\s*(\d+)\s*項實作任務未完成/)
  if (remaining) {
    return {
      cause: `OpenCode 程序已結束，但 tasks.md 仍有 ${remaining[1]} 項實作任務未完成；通常代表 Agent 遇到前置依賴、規格衝突或驗證錯誤而停止。`,
      resolution:
        '展開失敗的「OpenSpec 驗證」與「回覆輸出」階段，依 Agent 指出的阻塞原因修正（例如先完成或套用前置 change），再重新按 Apply。'
    }
  }
  if (/無法讀取 tasks\.md/.test(text)) {
    return {
      cause: 'OpenCode 已結束，但 MIA 無法讀取 tasks.md 確認任務是否完成。',
      resolution:
        '確認 openspec/changes/<change>/tasks.md 存在、可讀取且未被其他程式鎖定，然後重新整理工作區並重新按 Apply。'
    }
  }
  if (/acceptance-locations\.json/.test(text)) {
    return {
      cause: text,
      resolution:
        '在 change 目錄建立 acceptance-locations.json，於 tasks \'6.1\' 設定至少 1 個實際變更檔案項目後，重新按 Apply。'
    }
  }
  const exitCode = text.match(/exit\s+([^\s）)]+)/i)
  if (exitCode) {
    return {
      cause: `OpenCode CLI 執行失敗並以 exit ${exitCode[1]} 結束：${text}`,
      resolution: '展開「回覆輸出」查看最後錯誤訊息；修正環境、權限或程式錯誤後，重新按 Apply。'
    }
  }
  const signal = text.match(/已中止（([^）]+)）/)
  if (signal) {
    return {
      cause: `Apply 程序被訊號 ${signal[1]} 中止，可能是取消逾時或程序被作業系統終止。`,
      resolution: '確認目前程式與工作區狀態後重新按 Apply，會從尚未完成的任務繼續。'
    }
  }
  if (/找不到 OpenCode CLI/.test(text)) {
    return {
      cause: 'MIA 找不到可執行的 OpenCode CLI，無法啟動 Apply。',
      resolution:
        '安裝 OpenCode，或設定環境變數 MIA_OPENCODE_BIN 指向可執行檔，重新啟動 MIA 後再按 Apply。'
    }
  }
  if (/無法啟動 OpenCode CLI/.test(text)) {
    return {
      cause: text,
      resolution: '確認 OpenCode 執行檔路徑、執行權限與工作目錄可存取，修正後重新按 Apply。'
    }
  }
  if (/已有 Apply 正在執行/.test(text)) {
    return {
      cause: text,
      resolution: '等待目前的 Apply 完成或先按「取消」，再重新啟動此 change 的 Apply。'
    }
  }
  return {
    cause: text,
    resolution: '展開失敗階段與「回覆輸出」查看詳細訊息；修正後重新按 Apply。'
  }
}

export function explainApplyState(state: OpenSpecApplyState): ErrorExplanation | null {
  if (state.status !== 'failed') return null
  const base = explainApplyFailureMessage(state.message)
  const remaining = state.remainingTasks?.filter((task) => task.text.trim() !== '') ?? []
  let cause = base.cause
  if (remaining.length > 0) {
    const lines = remaining.map((task) => {
      const text = task.text.trim()
      const error = (task.error ?? '').trim()
      return error ? `• ${text}\n  錯誤訊息：${error}` : `• ${text}`
    })
    cause += `\n未完成項目：\n${lines.join('\n')}`
    const hasTaskErrors = remaining.some((task) => (task.error ?? '').trim() !== '')
    const report = (state.agentReport ?? '').trim()
    if (!hasTaskErrors && report !== '') {
      cause += `\nAgent 最後回報：\n${report.slice(0, 1600)}`
    }
  }
  const checks = state.checks ?? []
  if (checks.length > 0) {
    const history = [...checks]
      .reverse()
      .slice(0, 8)
      .map((check, index) => {
        const prefix = index === 0 ? '• 最新' : '•'
        const count =
          check.remainingTaskCount !== undefined && !/\d+\s*項/.test(check.message)
            ? `（未完成 ${check.remainingTaskCount} 項）`
            : ''
        return `${prefix} ${formatCheckRecordTime(check.checkedAt)} ${checkStatusLabel(check.status)}：${check.message}${count}`
      })
      .join('\n')
    cause += `\n檢查記錄：\n${history}`
  }
  return { cause, resolution: base.resolution }
}

export function explainSpanFailure(span: OpenSpecApplySpan): ErrorExplanation {
  const detail = cleanText(span.detail, `${span.label} 執行失敗`)
  return {
    cause: `${span.label} 失敗：${detail}`,
    resolution: resolutionForApplyStage(span.kind)
  }
}

export function explainStageFailure(
  kind: OpenSpecApplySpanKind,
  name: string,
  detail: string
): ErrorExplanation {
  const cleanDetail = cleanText(detail, '階段執行失敗，未提供詳細訊息')
  return {
    cause: `${name}階段失敗：${cleanDetail}`,
    resolution: resolutionForApplyStage(kind)
  }
}

export function explainOpenSpecError(
  context: OpenSpecErrorContext,
  message: string
): ErrorExplanation {
  const text = cleanText(message, '未知錯誤')
  if (context === 'load') {
    return {
      cause: `無法載入 OpenSpec 工作區：${text}`,
      resolution:
        '確認專案目錄包含 openspec/changes、已安裝 openspec CLI，且目前使用者有讀取權限；修正後按「重試」。'
    }
  }
  if (context === 'validate') {
    return {
      cause: `OpenSpec 驗證未通過：${text}`,
      resolution:
        '依驗證訊息修正對應的 spec／tasks 內容，執行 openspec validate <change> --strict 確認通過後重新整理。'
    }
  }
  if (context === 'doc') {
    return {
      cause: `無法讀取 OpenSpec 文件：${text}`,
      resolution: '確認文件仍存在、未被外部程式移動或修改，然後重新選擇文件或重新整理工作區。'
    }
  }
  if (/前置 change/.test(text)) {
    return {
      cause: text,
      resolution:
        '先完成並驗證缺少的前置 change（所有 tasks 完成且通過 OpenSpec 驗證），再回到此 change 執行 Apply；MIA 已阻止 OpenCode 啟動。'
    }
  }
  if (/Apply|OpenCode CLI|實作任務/.test(text)) {
    return explainApplyFailureMessage(text)
  }
  if (/tasks\.md 已變更/.test(text)) {
    return {
      cause: 'tasks.md 在載入後已被其他程式或操作修改，為避免覆蓋內容而拒絕本次更新。',
      resolution: '重新整理 OpenSpec 工作區載入最新 tasks.md，確認內容後再操作。'
    }
  }
  if (/acceptance-locations\.json/.test(text)) {
    return {
      cause: text,
      resolution:
        '在 change 目錄建立 acceptance-locations.json，於 tasks \'6.1\' 設定至少 1 個實際變更檔案項目後重新整理；缺少驗收項目時不可進行驗收或歸檔。'
    }
  }
  if (/找不到 change|無效的 change|change 不是有效/.test(text)) {
    return {
      cause: `OpenSpec change 不存在或狀態無效：${text}`,
      resolution: '重新整理工作區確認 change 是否已改名、移動或歸檔，再重新選擇該 change。'
    }
  }
  if (/OpenSpec 工作區|openspec\/changes|找不到 OpenSpec/.test(text)) {
    return {
      cause: `找不到可用的 OpenSpec 工作區：${text}`,
      resolution:
        '從包含 openspec/changes 的專案目錄啟動 MIA，或設定 MIA_OPENSPEC_ROOT 指向專案根目錄後重試。'
    }
  }
  return {
    cause: `OpenSpec 操作失敗：${text}`,
    resolution: '確認工作區檔案權限與 tasks.md 狀態後重試；若持續失敗，查看 OpenSpec CLI 輸出。'
  }
}

export function explainArchiveBlocker(blocker: string): ErrorExplanation {
  const text = cleanText(blocker, '尚未符合歸檔條件')
  const remaining = text.match(/tasks 尚未完成：(\d+)\/(\d+)/)
  if (remaining) {
    return {
      cause: `仍有實作或人工驗收任務未完成（${remaining[1]}/${remaining[2]}），OpenSpec 不允許歸檔。`,
      resolution:
        '完成剩餘實作任務（可執行 Apply），並由使用者人工勾選 [使用者驗收] 任務後，再按「一鍵歸檔」。'
    }
  }
  if (/validate 失敗/.test(text)) {
    return {
      cause: text,
      resolution: '依驗證訊息修正 spec／tasks，執行 openspec validate <change> --strict 通過後重新整理。'
    }
  }
  if (/前置 change/.test(text)) {
    return {
      cause: text,
      resolution:
        '先完成並驗證前置 change（所有 tasks 完成且通過 OpenSpec 驗證），再整理此 change；MIA 不允許在此狀態歸檔。'
    }
  }
  if (/無法執行 openspec CLI/.test(text)) {
    return {
      cause: text,
      resolution: '確認 openspec CLI 已安裝且在 PATH 中，重新啟動或重新整理 MIA 後再試。'
    }
  }
  if (/無法取得 validate 結果/.test(text)) {
    return {
      cause: 'MIA 無法取得 OpenSpec validate 的結果，因此保守禁止歸檔。',
      resolution: '重新整理工作區；若持續失敗，執行 openspec validate <change> --strict 檢查 CLI 是否正常。'
    }
  }
  if (/人工驗收任務尚未勾選/.test(text)) {
    return {
      cause: '最後的人工驗收任務尚未由使用者審閱並勾選。',
      resolution: '請使用者完成人工驗收並手動勾選 [使用者驗收] 任務，再由使用者按「一鍵歸檔」。'
    }
  }
  if (/acceptance-locations\.json/.test(text)) {
    return {
      cause: text,
      resolution:
        '在 change 目錄建立 acceptance-locations.json，於 tasks \'6.1\' 設定至少 1 個實際變更檔案項目；缺少驗收項目時不可驗收或歸檔。'
    }
  }
  return {
    cause: text,
    resolution: '依提示完成或修正該項目後，重新嘗試歸檔。'
  }
}

export function explainToastError(message: string): ErrorExplanation {
  const text = cleanText(message, '操作失敗')
  if (/前置 change/.test(text)) {
    return explainOpenSpecError('action', text)
  }
  if (/Apply|OpenCode CLI|實作任務未完成/.test(text)) {
    return explainApplyFailureMessage(text)
  }
  if (/歸檔失敗/.test(text)) {
    return {
      cause: text,
      resolution: '展開歸檔前檢查清單，完成未勾選任務或修正 validate 問題後再嘗試歸檔。'
    }
  }
  if (/載入 OpenSpec 失敗/.test(text)) {
    return explainOpenSpecError('load', text.replace(/^載入 OpenSpec 失敗：?/, ''))
  }
  return {
    cause: text,
    resolution: '確認錯誤訊息提及的設定、權限與資料狀態，修正後重試。'
  }
}
