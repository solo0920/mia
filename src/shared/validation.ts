import type {
  BackendConfigInput,
  DockerActionRequest,
  DockerEegDemoRequest,
  DockerLogsRequest,
  DicomRenderRequest,
  DicomWaveformEnvelopeRequest,
  EegFileFingerprint,
  EegPatternArtifactRequest,
  EegPatternEvent,
  EegPatternKind,
  EegPatternProfileId,
  EegPatternSearchRequest,
  GoogleAuthConfigInput,
  EegSignalRequest,
  FieldError,
  ModuleId,
  PacsAuthType,
  PacsProfileInput,
  PacsProtocol,
  PacsQuery,
  SettingsUpdate
} from './types'
import {
  ASIDE_MAX,
  ASIDE_MIN,
  SIDE_PANE_MAX,
  SIDE_PANE_MIN,
  clampAsideWidth,
  clampSidePaneWidth
} from './layout'
import { isValidNavOrder } from './nav-order'

export {
  validateAnalysisRecipeShape,
  validateAnalysisPreviewRequest,
  validateAnalysisStartJobRequest,
  validateAnalysisCancelJobRequest,
  validateAnalysisRunManifest,
  validateAnalysisPreviewResult,
  validateAnalysisJob,
  validateAnalysisJobEvent,
  validateAnalysisErrorPayload,
  sanitizeAnalysisMessage
} from './analysis'

export const PACS_TIMEOUT_MIN = 1000
export const PACS_TIMEOUT_MAX = 120000
export const PACS_TIMEOUT_DEFAULT = 10000
export const EEG_WINDOW_MIN = 1
export const EEG_WINDOW_MAX = 60
export const EEG_WINDOW_DEFAULT = 10
export const EEG_PATTERN_SEARCH_ID_MAX_LENGTH = 128
export const EEG_PATTERN_FILE_ID_MAX_LENGTH = 256
export const EEG_PATTERN_TOP_N_MIN = 1
export const EEG_PATTERN_TOP_N_MAX = 1000
const EEG_PATTERN_KINDS: readonly EegPatternKind[] = [
  'spike_sharp',
  'focal_delta',
  'generalized_slow',
  'low_voltage_flat',
  'spike_wave_3hz',
  'burst_suppression'
]
export const EEG_PATTERN_PROFILES: readonly EegPatternProfileId[] = [
  'high_specificity',
  'balanced',
  'high_sensitivity'
]
export const EEG_PATTERN_ENGINES: readonly ('heuristic' | 'pytorch')[] = ['heuristic', 'pytorch']
export const EEG_PATTERN_SENSITIVITY_MIN = 0.5
export const EEG_PATTERN_SENSITIVITY_MAX = 1.5
const EEG_PATTERN_SEARCH_ID_PATTERN = /^[A-Za-z0-9._:-]+$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
export const MODULES: ModuleId[] = [
  'home',
  'dicom',
  'pacs',
  'eeg',
  'pytorch',
  'downloads',
  'library',
  'openspec',
  'acceptance-records',
  'docker',
  'settings'
]

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function validateSettingsUpdate(raw: unknown): ValidationResult<SettingsUpdate> {
  if (!isRecord(raw)) return { ok: false, errors: [{ field: '', message: '設定更新必須是物件' }] }
  const errors: FieldError[] = []
  const value: SettingsUpdate = {}
  const allowed = new Set(['pythonPath', 'pacsTimeoutMs', 'eegDefaultWindowSec', 'layout', 'ui'])

  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) errors.push({ field: key, message: `不支援的設定欄位：${key}` })
  }

  if ('pythonPath' in raw) {
    const v = raw.pythonPath
    if (v === null) value.pythonPath = null
    else if (typeof v === 'string') value.pythonPath = v.trim() === '' ? null : v.trim()
    else errors.push({ field: 'pythonPath', message: 'Python 解譯器路徑必須是字串或 null' })
  }

  if ('pacsTimeoutMs' in raw) {
    const v = raw.pacsTimeoutMs
    if (!isFiniteNumber(v) || !Number.isInteger(v) || v < PACS_TIMEOUT_MIN || v > PACS_TIMEOUT_MAX) {
      errors.push({
        field: 'pacsTimeoutMs',
        message: `PACS 逾時必須是 ${PACS_TIMEOUT_MIN}–${PACS_TIMEOUT_MAX} 之間的整數（毫秒）`
      })
    } else {
      value.pacsTimeoutMs = v
    }
  }

  if ('eegDefaultWindowSec' in raw) {
    const v = raw.eegDefaultWindowSec
    if (!isFiniteNumber(v) || v < EEG_WINDOW_MIN || v > EEG_WINDOW_MAX) {
      errors.push({
        field: 'eegDefaultWindowSec',
        message: `EEG 預設時間視窗必須介於 ${EEG_WINDOW_MIN}–${EEG_WINDOW_MAX} 秒`
      })
    } else {
      value.eegDefaultWindowSec = v
    }
  }

  if ('layout' in raw) {
    const l = raw.layout
    if (!isRecord(l)) {
      errors.push({ field: 'layout', message: '版面設定必須是物件' })
    } else {
      const layout: NonNullable<SettingsUpdate['layout']> = {}
      if ('asideWidth' in l) {
        if (!isFiniteNumber(l.asideWidth)) {
          errors.push({ field: 'layout.asideWidth', message: `aside 寬度必須是 ${ASIDE_MIN}–${ASIDE_MAX} 的數字` })
        } else {
          layout.asideWidth = clampAsideWidth(l.asideWidth)
        }
      }
      if ('sidePaneWidth' in l) {
        if (!isFiniteNumber(l.sidePaneWidth)) {
          errors.push({
            field: 'layout.sidePaneWidth',
            message: `side pane 寬度必須是 ${SIDE_PANE_MIN}–${SIDE_PANE_MAX} 的數字`
          })
        } else {
          layout.sidePaneWidth = clampSidePaneWidth(l.sidePaneWidth)
        }
      }
      if ('sidePaneCollapsed' in l) {
        if (typeof l.sidePaneCollapsed !== 'boolean') {
          errors.push({ field: 'layout.sidePaneCollapsed', message: 'side pane 收合狀態必須是布林值' })
        } else {
          layout.sidePaneCollapsed = l.sidePaneCollapsed
        }
      }
      for (const key of Object.keys(l)) {
        if (!['asideWidth', 'sidePaneWidth', 'sidePaneCollapsed'].includes(key)) {
          errors.push({ field: `layout.${key}`, message: `不支援的版面欄位：${key}` })
        }
      }
      if (Object.keys(layout).length > 0) value.layout = layout
    }
  }

  if ('ui' in raw) {
    const u = raw.ui
    if (!isRecord(u)) {
      errors.push({ field: 'ui', message: 'UI 設定必須是物件' })
    } else {
      const ui: NonNullable<SettingsUpdate['ui']> = {}
      if ('lastModule' in u) {
        if (typeof u.lastModule !== 'string' || !MODULES.includes(u.lastModule as ModuleId)) {
          errors.push({ field: 'ui.lastModule', message: '未知的模組識別碼' })
        } else {
          ui.lastModule = u.lastModule as ModuleId
        }
      }
      if ('navOrder' in u) {
        if (!isValidNavOrder(u.navOrder)) {
          errors.push({ field: 'ui.navOrder', message: '導覽列順序必須包含所有模組且不可重複' })
        } else {
          ui.navOrder = [...u.navOrder]
        }
      }
      for (const key of Object.keys(u)) {
        if (key !== 'lastModule' && key !== 'navOrder') {
          errors.push({ field: `ui.${key}`, message: `不支援的 UI 欄位：${key}` })
        }
      }
      if (Object.keys(ui).length > 0) value.ui = ui
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  if (Object.keys(value).length === 0) {
    return { ok: false, errors: [{ field: '', message: '沒有可更新的設定欄位' }] }
  }
  return { ok: true, value }
}

export function validateGoogleAuthConfigInput(raw: unknown): ValidationResult<GoogleAuthConfigInput> {
  if (!isRecord(raw)) return { ok: false, errors: [{ field: '', message: 'Google OAuth 設定必須是物件' }] }
  const errors: FieldError[] = []
  const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : ''
  if (clientId === '') {
    errors.push({ field: 'clientId', message: '請輸入 Google OAuth Client ID' })
  } else if (/\s/.test(clientId)) {
    errors.push({ field: 'clientId', message: 'Google OAuth Client ID 不可包含空白' })
  } else if (clientId.length > 256) {
    errors.push({ field: 'clientId', message: 'Google OAuth Client ID 過長' })
  }
  let clientSecret: string | undefined
  if (raw.clientSecret !== undefined && raw.clientSecret !== null) {
    if (typeof raw.clientSecret !== 'string') {
      errors.push({ field: 'clientSecret', message: 'Google OAuth Client Secret 必須是字串' })
    } else {
      const trimmed = raw.clientSecret.trim()
      if (trimmed.length > 256) errors.push({ field: 'clientSecret', message: 'Google OAuth Client Secret 過長' })
      else if (trimmed !== '') clientSecret = trimmed
    }
  }
  const clearClientSecret = raw.clearClientSecret === true
  if (clearClientSecret && clientSecret !== undefined) {
    errors.push({ field: 'clientSecret', message: '不可同時提供與清除 Client Secret' })
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      clientId,
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(clearClientSecret ? { clearClientSecret: true } : {})
    }
  }
}

export interface ValidatedPacsProfile {
  input: PacsProfileInput
  keepExistingSecret: boolean
}

const AUTH_TYPES: PacsAuthType[] = ['none', 'basic', 'bearer']
const PROTOCOLS: PacsProtocol[] = ['dicomweb', 'dimse']

export function validatePacsProfileInput(
  raw: unknown,
  options: { hasExistingSecret?: boolean } = {}
): ValidationResult<ValidatedPacsProfile> {
  if (!isRecord(raw)) return { ok: false, errors: [{ field: '', message: '伺服器設定必須是物件' }] }
  const errors: FieldError[] = []
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (name.length === 0) errors.push({ field: 'name', message: '請輸入伺服器名稱' })
  if (name.length > 80) errors.push({ field: 'name', message: '名稱不可超過 80 個字元' })

  const protocol = raw.protocol
  if (typeof protocol !== 'string' || !PROTOCOLS.includes(protocol as PacsProtocol)) {
    errors.push({ field: 'protocol', message: '協定類型必須是 dicomweb 或 dimse' })
    return { ok: false, errors }
  }

  const input: PacsProfileInput = {
    name,
    protocol: protocol as PacsProtocol
  }
  if (typeof raw.id === 'string' && raw.id.trim() !== '') input.id = raw.id.trim()

  let keepExistingSecret = false
  const rawSecret = typeof raw.secret === 'string' ? raw.secret : ''

  if (protocol === 'dicomweb') {
    const baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : ''
    let urlValid = false
    if (baseUrl.length === 0) {
      errors.push({ field: 'baseUrl', message: '請輸入 DICOMweb Base URL' })
    } else {
      try {
        const url = new URL(baseUrl)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          errors.push({ field: 'baseUrl', message: 'Base URL 必須以 http:// 或 https:// 開頭' })
        } else {
          urlValid = true
        }
      } catch {
        errors.push({ field: 'baseUrl', message: 'Base URL 格式無效，需包含 http:// 或 https://' })
      }
    }
    if (urlValid) input.baseUrl = baseUrl.replace(/\/+$/, '')

    const authType = (raw.authType ?? 'none') as PacsAuthType
    if (!AUTH_TYPES.includes(authType)) {
      errors.push({ field: 'authType', message: '驗證方式必須是 none、basic 或 bearer' })
    } else {
      input.authType = authType
      if (authType === 'basic') {
        const username = typeof raw.username === 'string' ? raw.username.trim() : ''
        if (username.length === 0) errors.push({ field: 'username', message: 'Basic 驗證需要使用者名稱' })
        input.username = username
        if (rawSecret !== '') input.secret = rawSecret
        else keepExistingSecret = Boolean(options.hasExistingSecret)
      } else if (authType === 'bearer') {
        if (rawSecret !== '') input.secret = rawSecret
        else if (options.hasExistingSecret) keepExistingSecret = true
        else errors.push({ field: 'secret', message: 'Bearer 驗證需要 Token' })
      }
    }
    if (typeof raw.verifyTls === 'boolean') input.verifyTls = raw.verifyTls
    else input.verifyTls = true
  } else {
    const host = typeof raw.host === 'string' ? raw.host.trim() : ''
    if (host.length === 0) {
      errors.push({ field: 'host', message: '請輸入 PACS 主機位址' })
    } else if (/\s/.test(host) || /^[a-z]+:\/\//i.test(host)) {
      errors.push({ field: 'host', message: '主機位址不可包含空白或協定前綴' })
    } else {
      input.host = host
    }
    const port = raw.port
    if (!isFiniteNumber(port) || !Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push({ field: 'port', message: 'Port 必須是 1–65535 的整數' })
    } else {
      input.port = port
    }
    const called = typeof raw.calledAeTitle === 'string' ? raw.calledAeTitle.trim() : ''
    if (called.length === 0 || called.length > 16) {
      errors.push({ field: 'calledAeTitle', message: 'Called AE Title 長度需為 1–16 個字元' })
    } else {
      input.calledAeTitle = called
    }
    const calling = typeof raw.callingAeTitle === 'string' ? raw.callingAeTitle.trim() : ''
    if (calling.length === 0 || calling.length > 16) {
      errors.push({ field: 'callingAeTitle', message: 'Calling AE Title 長度需為 1–16 個字元' })
    } else {
      input.callingAeTitle = calling
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { input, keepExistingSecret } }
}

export function validateDicomRenderRequest(raw: unknown): ValidationResult<DicomRenderRequest> {
  if (!isRecord(raw)) return { ok: false, errors: [{ field: '', message: '渲染請求必須是物件' }] }
  const errors: FieldError[] = []
  const instanceId = typeof raw.instanceId === 'string' ? raw.instanceId.trim() : ''
  if (instanceId.length === 0) errors.push({ field: 'instanceId', message: '缺少 instanceId' })
  const value: DicomRenderRequest = { instanceId }
  if (raw.frame !== undefined) {
    if (!isFiniteNumber(raw.frame) || !Number.isInteger(raw.frame) || raw.frame < 0) {
      errors.push({ field: 'frame', message: 'frame 必須是非負整數' })
    } else value.frame = raw.frame
  }
  if (raw.windowCenter !== undefined) {
    if (!isFiniteNumber(raw.windowCenter)) errors.push({ field: 'windowCenter', message: 'windowCenter 必須是數字' })
    else value.windowCenter = raw.windowCenter
  }
  if (raw.windowWidth !== undefined) {
    if (!isFiniteNumber(raw.windowWidth) || raw.windowWidth <= 0) {
      errors.push({ field: 'windowWidth', message: 'windowWidth 必須是大於 0 的數字' })
    } else value.windowWidth = raw.windowWidth
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value }
}

export function validateDicomWaveformEnvelopeRequest(
  raw: unknown
): ValidationResult<DicomWaveformEnvelopeRequest> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'Waveform 查詢請求必須是物件' }] }
  }
  const errors: FieldError[] = []
  const instanceId = typeof raw.instanceId === 'string' ? raw.instanceId.trim() : ''
  if (instanceId.length === 0) errors.push({ field: 'instanceId', message: '缺少 instanceId' })
  const value: DicomWaveformEnvelopeRequest = {
    instanceId,
    t0: 0,
    t1: 0,
    widthPx: 0
  }
  let channels: number[] | undefined
  if (raw.channels !== undefined && raw.channels !== null) {
    if (!Array.isArray(raw.channels)) {
      errors.push({ field: 'channels', message: 'channels 必須是 channel index 陣列' })
    } else if (
      raw.channels.length > 512 ||
      !raw.channels.every(
        (item) => isFiniteNumber(item) && Number.isInteger(item) && item >= 0
      )
    ) {
      errors.push({ field: 'channels', message: 'channels 必須是非負整數陣列（最多 512 個）' })
    } else {
      channels = [...(raw.channels as number[])]
    }
  }
  const t0 = raw.t0
  const t1 = raw.t1
  if (!isFiniteNumber(t0) || t0 < 0) errors.push({ field: 't0', message: 't0 必須是非負數字' })
  if (!isFiniteNumber(t1)) errors.push({ field: 't1', message: 't1 必須是數字' })
  else if (isFiniteNumber(t0) && t1 <= t0) errors.push({ field: 't1', message: 't1 必須大於 t0' })
  const widthPx = raw.widthPx
  if (!isFiniteNumber(widthPx) || !Number.isInteger(widthPx) || widthPx < 1 || widthPx > 8192) {
    errors.push({ field: 'widthPx', message: 'widthPx 必須是 1–8192 的整數' })
  }
  if (errors.length > 0) return { ok: false, errors }
  value.t0 = t0 as number
  value.t1 = t1 as number
  value.widthPx = widthPx as number
  if (channels !== undefined) value.channels = channels
  return { ok: true, value }
}

export function validateEegSignalRequest(raw: unknown): ValidationResult<EegSignalRequest> {
  if (!isRecord(raw)) return { ok: false, errors: [{ field: '', message: '訊號請求必須是物件' }] }
  const errors: FieldError[] = []
  const fileId = typeof raw.fileId === 'string' ? raw.fileId.trim() : ''
  if (fileId.length === 0) errors.push({ field: 'fileId', message: '缺少 fileId' })
  const channels = Array.isArray(raw.channels) ? raw.channels.filter((c): c is string => typeof c === 'string') : null
  if (!channels || channels.length !== (raw.channels as unknown[]).length) {
    errors.push({ field: 'channels', message: 'channels 必須是字串陣列' })
  } else if (channels.length > 512) {
    errors.push({ field: 'channels', message: '通道數量過多' })
  }
  const t0 = raw.t0
  const t1 = raw.t1
  if (!isFiniteNumber(t0) || t0 < 0) errors.push({ field: 't0', message: 't0 必須是非負數字' })
  if (!isFiniteNumber(t1)) errors.push({ field: 't1', message: 't1 必須是數字' })
  else if (isFiniteNumber(t0) && t1 <= t0) errors.push({ field: 't1', message: 't1 必須大於 t0' })
  const widthPx = raw.widthPx
  if (!isFiniteNumber(widthPx) || !Number.isInteger(widthPx) || widthPx < 1 || widthPx > 8192) {
    errors.push({ field: 'widthPx', message: 'widthPx 必須是 1–8192 的整數' })
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      fileId,
      channels: channels as string[],
      t0: t0 as number,
      t1: t1 as number,
      widthPx: widthPx as number
    }
  }
}

export function validateEegPatternSearchId(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, errors: [{ field: 'searchId', message: 'searchId 必須是字串' }] }
  }
  if (raw.length === 0 || raw.length > EEG_PATTERN_SEARCH_ID_MAX_LENGTH) {
    return {
      ok: false,
      errors: [
        {
          field: 'searchId',
          message: `searchId 長度必須介於 1–${EEG_PATTERN_SEARCH_ID_MAX_LENGTH}`
        }
      ]
    }
  }
  if (!EEG_PATTERN_SEARCH_ID_PATTERN.test(raw)) {
    return {
      ok: false,
      errors: [{ field: 'searchId', message: 'searchId 格式無效（僅允許英數與 . _ : -）' }]
    }
  }
  return { ok: true, value: raw }
}

export function validateEegFileId(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, errors: [{ field: 'fileId', message: '缺少 fileId' }] }
  }
  const value = raw.trim()
  if (value.length > EEG_PATTERN_FILE_ID_MAX_LENGTH) {
    return { ok: false, errors: [{ field: 'fileId', message: 'fileId 過長' }] }
  }
  return { ok: true, value }
}

export function validateEegPatternSearchRequest(
  raw: unknown
): ValidationResult<EegPatternSearchRequest> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'pattern 搜尋請求必須是物件' }] }
  }
  const errors: FieldError[] = []
  for (const key of Object.keys(raw)) {
    if (!['searchId', 'fileId', 'kinds', 'topN', 'profile', 'sensitivity', 'engine'].includes(key)) {
      errors.push({ field: key, message: `不支援的搜尋欄位：${key}` })
    }
  }
  const searchIdCheck = validateEegPatternSearchId(raw.searchId)
  if (!searchIdCheck.ok) errors.push(...searchIdCheck.errors)
  const fileIdCheck = validateEegFileId(raw.fileId)
  if (!fileIdCheck.ok) errors.push(...fileIdCheck.errors)
  let kinds: EegPatternKind[] | undefined
  if (raw.kinds !== undefined) {
    if (!Array.isArray(raw.kinds) || raw.kinds.length === 0 || raw.kinds.length > EEG_PATTERN_KINDS.length) {
      errors.push({ field: 'kinds', message: 'kinds 必須是非空且不重複的 pattern 陣列' })
    } else {
      const selected: EegPatternKind[] = []
      const seen = new Set<string>()
      for (let index = 0; index < raw.kinds.length; index++) {
        const value = raw.kinds[index]
        if (typeof value !== 'string' || !EEG_PATTERN_KINDS.includes(value as EegPatternKind)) {
          errors.push({ field: `kinds[${index}]`, message: '不支援的 pattern kind' })
        } else if (seen.has(value)) {
          errors.push({ field: `kinds[${index}]`, message: `pattern kind 重複：${value}` })
        } else {
          seen.add(value)
          selected.push(value as EegPatternKind)
        }
      }
      if (selected.length === raw.kinds.length) kinds = selected
    }
  }
  let topN: number | undefined
  if (raw.topN !== undefined) {
    if (
      !isFiniteNumber(raw.topN) ||
      !Number.isInteger(raw.topN) ||
      raw.topN < EEG_PATTERN_TOP_N_MIN ||
      raw.topN > EEG_PATTERN_TOP_N_MAX
    ) {
      errors.push({
        field: 'topN',
        message: `topN 必須是 ${EEG_PATTERN_TOP_N_MIN}–${EEG_PATTERN_TOP_N_MAX} 的整數`
      })
    } else {
      topN = raw.topN
    }
  }
  let profile: EegPatternProfileId | undefined
  if (raw.profile !== undefined) {
    if (
      typeof raw.profile !== 'string' ||
      !EEG_PATTERN_PROFILES.includes(raw.profile as EegPatternProfileId)
    ) {
      errors.push({
        field: 'profile',
        message: `profile 必須是 ${EEG_PATTERN_PROFILES.join('、')} 之一`
      })
    } else {
      profile = raw.profile as EegPatternProfileId
    }
  }
  let sensitivity: number | undefined
  if (raw.sensitivity !== undefined) {
    if (
      !isFiniteNumber(raw.sensitivity) ||
      raw.sensitivity < EEG_PATTERN_SENSITIVITY_MIN ||
      raw.sensitivity > EEG_PATTERN_SENSITIVITY_MAX
    ) {
      errors.push({
        field: 'sensitivity',
        message: `sensitivity 必須介於 ${EEG_PATTERN_SENSITIVITY_MIN}–${EEG_PATTERN_SENSITIVITY_MAX}`
      })
    } else {
      sensitivity = raw.sensitivity
    }
  }
  let engine: EegPatternSearchRequest['engine']
  if (raw.engine !== undefined) {
    if (
      typeof raw.engine !== 'string' ||
      !EEG_PATTERN_ENGINES.includes(raw.engine as 'heuristic' | 'pytorch')
    ) {
      errors.push({
        field: 'engine',
        message: `engine 必須是 ${EEG_PATTERN_ENGINES.join('、')} 之一`
      })
    } else {
      engine = raw.engine as 'heuristic' | 'pytorch'
    }
  }
  if (errors.length > 0 || !searchIdCheck.ok || !fileIdCheck.ok) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    value: {
      searchId: searchIdCheck.value,
      fileId: fileIdCheck.value,
      ...(kinds !== undefined ? { kinds } : {}),
      ...(topN !== undefined ? { topN } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(sensitivity !== undefined ? { sensitivity } : {}),
      ...(engine !== undefined ? { engine } : {})
    }
  }
}

export function validateEegPatternArtifactRequest(
  raw: unknown
): ValidationResult<EegPatternArtifactRequest> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'pattern 儲存請求必須是物件' }] }
  }
  const errors: FieldError[] = []
  for (const key of Object.keys(raw)) {
    if (!['action', 'fileId', 'sourcePath', 'result'].includes(key)) {
      errors.push({ field: key, message: `不支援的儲存欄位：${key}` })
    }
  }
  const action = raw.action
  if (action !== 'annotations' && action !== 'export') {
    errors.push({ field: 'action', message: 'action 必須是 annotations 或 export' })
  }
  const fileIdCheck = validateEegFileId(raw.fileId)
  if (!fileIdCheck.ok) errors.push(...fileIdCheck.errors)
  let sourcePath: string | undefined
  if (raw.sourcePath !== undefined) {
    if (
      typeof raw.sourcePath !== 'string' ||
      raw.sourcePath.trim() === '' ||
      raw.sourcePath.length > 4096
    ) {
      errors.push({ field: 'sourcePath', message: 'sourcePath 必須是非空字串（最長 4096）' })
    } else {
      sourcePath = raw.sourcePath
    }
  }
  const result = raw.result
  if (!isRecord(result)) {
    errors.push({ field: 'result', message: 'result 必須是 pattern 搜尋結果物件' })
  } else {
    if (typeof result.searchId !== 'string' || result.searchId.trim() === '') {
      errors.push({ field: 'result.searchId', message: 'result.searchId 無效' })
    }
    if (fileIdCheck.ok && result.fileId !== fileIdCheck.value) {
      errors.push({ field: 'result.fileId', message: 'result.fileId 與 fileId 不一致' })
    }
    if (result.status !== 'completed') {
      errors.push({ field: 'result.status', message: '只能儲存已完成的搜尋結果' })
    }
    if (result.dataFingerprint !== null && result.dataFingerprint !== undefined) {
      const fpCheck = validateEegFileFingerprint(result.dataFingerprint)
      if (!fpCheck.ok) errors.push(...fpCheck.errors)
    }
    if (typeof result.algorithmVersion !== 'string' || result.algorithmVersion.trim() === '') {
      errors.push({ field: 'result.algorithmVersion', message: 'algorithmVersion 無效' })
    }
    if (typeof result.parametersHash !== 'string' || result.parametersHash.trim() === '') {
      errors.push({ field: 'result.parametersHash', message: 'parametersHash 無效' })
    }
    if (!isRecord(result.parameters)) {
      errors.push({ field: 'result.parameters', message: 'parameters 必須是物件' })
    }
    if (!isRecord(result.detectorVersions)) {
      errors.push({ field: 'result.detectorVersions', message: 'detectorVersions 必須是物件' })
    } else {
      for (const [kind, version] of Object.entries(result.detectorVersions)) {
        if (typeof version !== 'string' || version.trim() === '') {
          errors.push({ field: `result.detectorVersions.${kind}`, message: '版本必須是非空字串' })
        }
      }
    }
    if (!Array.isArray(result.results)) {
      errors.push({ field: 'result.results', message: 'results 必須是陣列' })
    } else {
      for (let groupIndex = 0; groupIndex < result.results.length; groupIndex += 1) {
        const group = result.results[groupIndex]
        const prefix = `result.results[${groupIndex}]`
        if (!isRecord(group)) {
          errors.push({ field: prefix, message: '候選群組必須是物件' })
          continue
        }
        if (
          typeof group.kind !== 'string' ||
          !EEG_PATTERN_KINDS.includes(group.kind as EegPatternKind)
        ) {
          errors.push({ field: `${prefix}.kind`, message: 'pattern kind 無效' })
        }
        if (!isFiniteNumber(group.totalCount) || group.totalCount < 0) {
          errors.push({ field: `${prefix}.totalCount`, message: 'totalCount 無效' })
        }
        if (!isFiniteNumber(group.returnedCount) || group.returnedCount < 0) {
          errors.push({ field: `${prefix}.returnedCount`, message: 'returnedCount 無效' })
        }
        if (!Array.isArray(group.candidates)) {
          errors.push({ field: `${prefix}.candidates`, message: 'candidates 必須是陣列' })
          continue
        }
        for (let candidateIndex = 0; candidateIndex < group.candidates.length; candidateIndex += 1) {
          const candidate = group.candidates[candidateIndex]
          const cprefix = `${prefix}.candidates[${candidateIndex}]`
          if (!isRecord(candidate)) {
            errors.push({ field: cprefix, message: '候選必須是物件' })
            continue
          }
          if (typeof candidate.id !== 'string' || candidate.id.trim() === '') {
            errors.push({ field: `${cprefix}.id`, message: '候選 id 無效' })
          }
          for (const numericKey of ['onsetSec', 'durationSec', 'peakTimeSec', 'peakAmplitudeUv', 'score']) {
            if (!isFiniteNumber(candidate[numericKey])) {
              errors.push({ field: `${cprefix}.${numericKey}`, message: `${numericKey} 必須是有限數字` })
            }
          }
          if (!Array.isArray(candidate.channels) || candidate.channels.some((item) => typeof item !== 'string')) {
            errors.push({ field: `${cprefix}.channels`, message: 'channels 必須是字串陣列' })
          }
          if (!isRecord(candidate.features)) {
            errors.push({ field: `${cprefix}.features`, message: 'features 必須是物件' })
          }
        }
      }
    }
  }
  if (errors.length > 0 || !fileIdCheck.ok) return { ok: false, errors }
  return {
    ok: true,
    value: {
      action: action as EegPatternArtifactRequest['action'],
      fileId: fileIdCheck.value,
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      result: result as EegPatternArtifactRequest['result']
    }
  }
}

export function validateEegFileFingerprint(raw: unknown): ValidationResult<EegFileFingerprint> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: 'dataFingerprint', message: 'dataFingerprint 必須是物件' }] }
  }
  const errors: FieldError[] = []
  for (const key of Object.keys(raw)) {
    if (!['sha256', 'sizeBytes', 'mtimeMs', 'source'].includes(key)) {
      errors.push({ field: `dataFingerprint.${key}`, message: `不支援的 fingerprint 欄位：${key}` })
    }
  }
  const source = raw.source
  if (source !== 'sha256' && source !== 'stat-fallback') {
    errors.push({ field: 'dataFingerprint.source', message: 'fingerprint source 無效' })
  }
  let sha256: string | null = null
  if (raw.sha256 === null || raw.sha256 === undefined) {
    sha256 = null
  } else if (typeof raw.sha256 === 'string' && SHA256_HEX_PATTERN.test(raw.sha256)) {
    sha256 = raw.sha256
  } else {
    errors.push({ field: 'dataFingerprint.sha256', message: 'sha256 必須是 null 或 64 位小寫十六進位' })
  }
  if (source === 'sha256' && sha256 === null) {
    errors.push({ field: 'dataFingerprint.sha256', message: 'sha256 source 必須提供 sha256' })
  }
  const sizeBytes = raw.sizeBytes
  if (!isFiniteNumber(sizeBytes) || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
    errors.push({ field: 'dataFingerprint.sizeBytes', message: 'sizeBytes 必須是非負整數' })
  }
  const mtimeMs = raw.mtimeMs
  if (!isFiniteNumber(mtimeMs) || mtimeMs < 0) {
    errors.push({ field: 'dataFingerprint.mtimeMs', message: 'mtimeMs 必須是非負數字' })
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      sha256,
      sizeBytes: sizeBytes as number,
      mtimeMs: mtimeMs as number,
      source: source as EegFileFingerprint['source']
    }
  }
}

function validatePatternEventText(
  raw: unknown,
  field: string,
  errors: FieldError[],
  maxLength = 4096
): string | null {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > maxLength) {
    errors.push({ field, message: `${field} 必須是非空字串` })
    return null
  }
  return raw
}

export function validateEegPatternEvent(raw: unknown): ValidationResult<EegPatternEvent> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'pattern 事件必須是物件' }] }
  }
  const errors: FieldError[] = []
  if (raw.type !== undefined && raw.type !== 'eeg_pattern_event') {
    errors.push({ field: 'type', message: 'pattern 事件類型無效' })
  }
  const event = raw.event
  if (
    event !== 'fingerprint_upgraded' &&
    event !== 'fingerprint_hash_failed' &&
    event !== 'file_changed'
  ) {
    return {
      ok: false,
      errors: [...errors, { field: 'event', message: '不支援的 pattern 事件' }]
    }
  }
  const fileId = validatePatternEventText(raw.fileId, 'fileId', errors, EEG_PATTERN_FILE_ID_MAX_LENGTH)
  const path = validatePatternEventText(raw.path, 'path', errors)
  if (event === 'fingerprint_upgraded' || event === 'fingerprint_hash_failed') {
    const fingerprintCheck = validateEegFileFingerprint(raw.dataFingerprint)
    if (!fingerprintCheck.ok) {
      errors.push(
        ...fingerprintCheck.errors.map((entry) => ({
          ...entry,
          field: entry.field ? `dataFingerprint` : 'dataFingerprint'
        }))
      )
    }
    if (event === 'fingerprint_upgraded') {
      const loadGeneration = raw.loadGeneration
      const rekeyed = raw.rekeyedCacheEntries
      if (
        !isFiniteNumber(loadGeneration) ||
        !Number.isInteger(loadGeneration) ||
        loadGeneration < 0
      ) {
        errors.push({ field: 'loadGeneration', message: 'loadGeneration 必須是非負整數' })
      }
      if (!isFiniteNumber(rekeyed) || !Number.isInteger(rekeyed) || rekeyed < 0) {
        errors.push({ field: 'rekeyedCacheEntries', message: 'rekeyedCacheEntries 必須是非負整數' })
      }
      if (errors.length > 0 || !fileId || !path || !fingerprintCheck.ok) {
        return { ok: false, errors }
      }
      return {
        ok: true,
        value: {
          event: 'fingerprint_upgraded',
          fileId,
          path,
          dataFingerprint: fingerprintCheck.value,
          loadGeneration: loadGeneration as number,
          rekeyedCacheEntries: rekeyed as number
        }
      }
    }
    if (errors.length > 0 || !fileId || !path || !fingerprintCheck.ok) {
      return { ok: false, errors }
    }
    return {
      ok: true,
      value: {
        event: 'fingerprint_hash_failed',
        fileId,
        path,
        dataFingerprint: fingerprintCheck.value
      }
    }
  }
  const reason = validatePatternEventText(raw.reason, 'reason', errors, 256)
  const message = validatePatternEventText(raw.message, 'message', errors)
  let oldFileId: string | undefined
  if (raw.oldFileId !== undefined) {
    if (
      typeof raw.oldFileId !== 'string' ||
      raw.oldFileId.trim() === '' ||
      raw.oldFileId.length > EEG_PATTERN_FILE_ID_MAX_LENGTH
    ) {
      errors.push({ field: 'oldFileId', message: 'oldFileId 無效' })
    } else {
      oldFileId = raw.oldFileId
    }
  }
  let newFileId: string | undefined
  if (raw.newFileId !== undefined) {
    if (
      typeof raw.newFileId !== 'string' ||
      raw.newFileId.trim() === '' ||
      raw.newFileId.length > EEG_PATTERN_FILE_ID_MAX_LENGTH
    ) {
      errors.push({ field: 'newFileId', message: 'newFileId 無效' })
    } else {
      newFileId = raw.newFileId
    }
  }
  let fingerprint: EegFileFingerprint | undefined
  if (raw.dataFingerprint !== undefined) {
    const fingerprintCheck = validateEegFileFingerprint(raw.dataFingerprint)
    if (!fingerprintCheck.ok) {
      errors.push(...fingerprintCheck.errors.map((entry) => ({ ...entry, field: 'dataFingerprint' })))
    } else {
      fingerprint = fingerprintCheck.value
    }
  }
  if (errors.length > 0 || !fileId || !path || !reason || !message) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    value: {
      event: 'file_changed',
      fileId,
      path,
      reason,
      message,
      ...(oldFileId !== undefined ? { oldFileId } : {}),
      ...(newFileId !== undefined ? { newFileId } : {}),
      ...(fingerprint !== undefined ? { dataFingerprint: fingerprint } : {})
    }
  }
}

export function validatePacsQuery(raw: unknown): ValidationResult<PacsQuery> {
  if (!isRecord(raw)) return { ok: false, errors: [{ field: '', message: '查詢條件必須是物件' }] }
  const errors: FieldError[] = []
  const value: PacsQuery = {}
  const textKeys = ['patientName', 'patientId', 'modality', 'accessionNumber', 'studyDescription'] as const
  for (const key of textKeys) {
    const v = raw[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') {
      errors.push({ field: key, message: `${key} 必須是字串` })
      continue
    }
    const trimmed = v.trim()
    if (trimmed.length > 128) {
      errors.push({ field: key, message: `${key} 過長` })
      continue
    }
    if (trimmed !== '') value[key] = trimmed
  }
  for (const key of ['studyDateFrom', 'studyDateTo'] as const) {
    const v = raw[key]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') {
      errors.push({ field: key, message: `${key} 必須是字串` })
      continue
    }
    const trimmed = v.trim()
    if (trimmed === '') continue
    if (!/^\d{8}$/.test(trimmed)) {
      errors.push({ field: key, message: '日期格式須為 YYYYMMDD' })
      continue
    }
    value[key] = trimmed
  }
  if (value.studyDateFrom && value.studyDateTo && value.studyDateFrom > value.studyDateTo) {
    errors.push({ field: 'studyDate', message: '開始日期不可晚於結束日期' })
  }
  for (const key of Object.keys(raw)) {
    if (!['patientName', 'patientId', 'modality', 'accessionNumber', 'studyDescription', 'studyDateFrom', 'studyDateTo'].includes(key)) {
      errors.push({ field: key, message: `不支援的查詢欄位：${key}` })
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value }
}

export const UPDATE_FEED_URL_MAX_LENGTH = 2048

/** Validate the self-hosted update feed URL; empty string clears the saved value. */
export function validateUpdateFeedUrl(raw: unknown): ValidationResult<string | null> {
  if (typeof raw !== 'string') {
    return { ok: false, errors: [{ field: 'url', message: '更新來源 URL 必須是字串' }] }
  }
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (trimmed.length > UPDATE_FEED_URL_MAX_LENGTH) {
    return {
      ok: false,
      errors: [{ field: 'url', message: `更新來源 URL 不可超過 ${UPDATE_FEED_URL_MAX_LENGTH} 個字元` }]
    }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      ok: false,
      errors: [{ field: 'url', message: '更新來源 URL 格式無效，需以 http:// 或 https:// 開頭' }]
    }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, errors: [{ field: 'url', message: '更新來源 URL 僅支援 http:// 或 https://' }] }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, errors: [{ field: 'url', message: '更新來源 URL 不可包含帳號或密碼' }] }
  }
  return { ok: true, value: trimmed.replace(/\/+$/, '') }
}

export const BACKEND_URL_MAX_LENGTH = 2048
export const BACKEND_TOKEN_MAX_LENGTH = 4096

/** Validate the remote backend URL; an empty string means "clear configuration". */
export function validateBackendUrl(raw: unknown): ValidationResult<string | null> {
  if (typeof raw !== 'string') {
    return { ok: false, errors: [{ field: 'url', message: 'Backend URL 必須是字串' }] }
  }
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (trimmed.length > BACKEND_URL_MAX_LENGTH) {
    return { ok: false, errors: [{ field: 'url', message: `Backend URL 不可超過 ${BACKEND_URL_MAX_LENGTH} 個字元` }] }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return {
      ok: false,
      errors: [{ field: 'url', message: 'Backend URL 格式無效，需以 http:// 或 https:// 開頭，例如 http://x570:8787' }]
    }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      errors: [{ field: 'url', message: 'Backend URL 僅支援 http:// 或 https://' }]
    }
  }
  return { ok: true, value: trimmed.replace(/\/+$/, '') }
}

export function validateBackendConfigInput(
  raw: unknown
): ValidationResult<Omit<BackendConfigInput, 'url'> & { url: string | null }> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: '後端設定必須是物件' }] }
  }
  const errors: FieldError[] = []
  const urlResult = validateBackendUrl(raw.url)
  if (!urlResult.ok) errors.push(...urlResult.errors)

  let clearToken = false
  if ('clearToken' in raw && raw.clearToken !== undefined) {
    if (typeof raw.clearToken !== 'boolean') {
      errors.push({ field: 'clearToken', message: 'clearToken 必須是布林值' })
    } else {
      clearToken = raw.clearToken
    }
  }

  let token: string | undefined
  if ('token' in raw && raw.token !== undefined && raw.token !== null) {
    if (typeof raw.token !== 'string') {
      errors.push({ field: 'token', message: 'API Token 必須是字串' })
    } else {
      const trimmedToken = raw.token.trim()
      if (trimmedToken.length > BACKEND_TOKEN_MAX_LENGTH) {
        errors.push({ field: 'token', message: `API Token 不可超過 ${BACKEND_TOKEN_MAX_LENGTH} 個字元` })
      } else if (trimmedToken !== '') {
        token = trimmedToken
      }
    }
  }
  if (clearToken && token !== undefined) {
    errors.push({ field: 'token', message: '不可同時提供新 Token 與清除 Token' })
  }
  if (errors.length > 0) return { ok: false, errors }

  const value: Omit<BackendConfigInput, 'url'> & { url: string | null } = {
    url: urlResult.ok ? urlResult.value : null
  }
  if (token !== undefined) value.token = token
  if (clearToken) value.clearToken = true
  return { ok: true, value }
}

export function validateIdString(raw: unknown, field = 'id'): ValidationResult<string> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, errors: [{ field, message: `${field} 必須是非空字串` }] }
  }
  return { ok: true, value: raw }
}

// ---------------------------------------------------------------------------
// Docker container management
// ---------------------------------------------------------------------------

const DOCKER_CONTAINER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/
export const DOCKER_LOGS_TAIL_DEFAULT = 200
export const DOCKER_LOGS_TAIL_MIN = 1
export const DOCKER_LOGS_TAIL_MAX = 1000
const DOCKER_ACTIONS: readonly DockerActionRequest['action'][] = ['start', 'stop', 'restart']
const DOCKER_DEMO_ACTIONS: readonly DockerEegDemoRequest['action'][] = ['start', 'stop', 'rebuild']

export function validateDockerContainerId(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, errors: [{ field: 'containerId', message: 'containerId 必須是非空字串' }] }
  }
  const trimmed = raw.trim()
  if (!DOCKER_CONTAINER_ID_PATTERN.test(trimmed)) {
    return { ok: false, errors: [{ field: 'containerId', message: 'containerId 格式無效' }] }
  }
  return { ok: true, value: trimmed }
}

export function validateDockerLogsRequest(raw: unknown): ValidationResult<Required<DockerLogsRequest>> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: '日誌請求必須是物件' }] }
  }
  const errors: FieldError[] = []
  const idResult = validateDockerContainerId(raw.containerId)
  if (!idResult.ok) errors.push(...idResult.errors)

  let tail = DOCKER_LOGS_TAIL_DEFAULT
  if ('tail' in raw && raw.tail !== undefined) {
    const v = raw.tail
    if (
      !isFiniteNumber(v) ||
      !Number.isInteger(v) ||
      v < DOCKER_LOGS_TAIL_MIN ||
      v > DOCKER_LOGS_TAIL_MAX
    ) {
      errors.push({
        field: 'tail',
        message: `tail 必須是 ${DOCKER_LOGS_TAIL_MIN}–${DOCKER_LOGS_TAIL_MAX} 之間的整數`
      })
    } else {
      tail = v
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { containerId: idResult.ok ? idResult.value : '', tail } }
}

export function validateDockerActionRequest(raw: unknown): ValidationResult<DockerActionRequest> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'Docker 操作請求必須是物件' }] }
  }
  const errors: FieldError[] = []
  const idResult = validateDockerContainerId(raw.containerId)
  if (!idResult.ok) errors.push(...idResult.errors)
  let action: DockerActionRequest['action'] | null = null
  if (typeof raw.action !== 'string' || !DOCKER_ACTIONS.includes(raw.action as DockerActionRequest['action'])) {
    errors.push({ field: 'action', message: 'action 必須是 start、stop 或 restart' })
  } else {
    action = raw.action as DockerActionRequest['action']
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { containerId: idResult.ok ? idResult.value : '', action: action as DockerActionRequest['action'] } }
}

export function validateDockerEegDemoRequest(raw: unknown): ValidationResult<DockerEegDemoRequest> {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ field: '', message: 'EEG Demo 請求必須是物件' }] }
  }
  if (
    typeof raw.action !== 'string' ||
    !DOCKER_DEMO_ACTIONS.includes(raw.action as DockerEegDemoRequest['action'])
  ) {
    return { ok: false, errors: [{ field: 'action', message: 'action 必須是 start、stop 或 rebuild' }] }
  }
  return { ok: true, value: { action: raw.action as DockerEegDemoRequest['action'] } }
}

/** Only loopback HTTP(S) URLs may be opened from the Docker service view. */
export function validateDockerServiceUrl(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, errors: [{ field: 'url', message: 'url 必須是非空字串' }] }
  }
  const trimmed = raw.trim()
  if (trimmed.length > 2048) {
    return { ok: false, errors: [{ field: 'url', message: 'url 過長' }] }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, errors: [{ field: 'url', message: 'url 格式無效' }] }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, errors: [{ field: 'url', message: '僅支援 http:// 或 https:// 本機服務網址' }] }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, errors: [{ field: 'url', message: '網址不可包含帳號密碼' }] }
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    return { ok: false, errors: [{ field: 'url', message: '僅允許開啟本機 loopback 服務網址' }] }
  }
  return { ok: true, value: trimmed }
}
