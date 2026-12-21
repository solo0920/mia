import type { EegStreamChunkEvent } from './types'

export const STREAM_ORIGIN = 'mia-electron-main://eeg-stream'
export const STREAM_SUBPROTOCOL = 'mia.v1'
export const STREAM_TICKET_PREFIX = 'mia-ticket.'
export const STREAM_SPEED_MIN = 0.25
export const STREAM_SPEED_MAX = 8.0
export const STREAM_DEFAULT_SPEED = 1.0
export const STREAM_PROXY_QUEUE_CAPACITY = 32
export const STREAM_WINDOW_SECONDS = 60
export const STREAM_MAX_CONTROL_FRAME_BYTES = 16 * 1024
export const STREAM_FIXTURE_DATASET_ID = 'mia-eeg-fixture'
export const STREAM_FIXTURE_DATASET_VERSION = '1.0.0'

export const STREAM_SESSION_STATES = [
  'CREATED',
  'READY',
  'RUNNING',
  'PAUSED',
  'STOPPED',
  'FAILED'
] as const

export type StreamValidation<T> = { ok: true; value: T } | { ok: false; error: string }

export function validateStreamSpeed(value: unknown): StreamValidation<number> {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, error: '播放速度必須是 0.25 至 8.0 的有限數值' }
  }
  if (value < STREAM_SPEED_MIN || value > STREAM_SPEED_MAX) {
    return { ok: false, error: '播放速度必須是 0.25 至 8.0 的有限數值' }
  }
  return { ok: true, value }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isInt(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min
}

function isIntOrNull(value: unknown): value is number | null {
  return value === null || isInt(value, 0)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function hasExactKeys(raw: Record<string, unknown>, allowed: Set<string>): string | null {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return `未知欄位：${key}`
  }
  return null
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value))
}

const SESSION_STATE_SET = new Set<string>(STREAM_SESSION_STATES)

export const CHUNK_FRAME_KEYS = new Set<string>([
  'type',
  'session_id',
  'stream_id',
  'request_id',
  'dataset_id',
  'dataset_version',
  'sequence',
  'first_sample_index',
  'signal_timestamp',
  'received_timestamp',
  'sampling_rate',
  'sample_period_ns',
  'channels',
  'sample_count',
  'unit',
  'source_node_id',
  'quality_flags',
  'processing_version',
  'samples'
])

export function validateStreamChunkFrame(raw: unknown): StreamValidation<EegStreamChunkEvent> {
  if (!isRecord(raw)) return { ok: false, error: 'chunk 訊框必須是物件' }
  const unknown = hasExactKeys(raw, CHUNK_FRAME_KEYS)
  if (unknown) return { ok: false, error: `chunk ${unknown}` }
  if (raw.type !== 'chunk') return { ok: false, error: 'chunk type 不符' }
  for (const key of [
    'session_id',
    'stream_id',
    'request_id',
    'dataset_id',
    'dataset_version',
    'unit',
    'source_node_id',
    'processing_version'
  ] as const) {
    if (!isNonEmptyString(raw[key])) return { ok: false, error: `chunk ${key} 必須是非空字串` }
  }
  if (!isInt(raw.sequence, 0)) return { ok: false, error: 'chunk sequence 無效' }
  if (!isInt(raw.first_sample_index, 0)) {
    return { ok: false, error: 'chunk first_sample_index 無效' }
  }
  if (!isFiniteNumber(raw.sampling_rate) || raw.sampling_rate <= 0) {
    return { ok: false, error: 'chunk sampling_rate 無效' }
  }
  if (!isInt(raw.sample_period_ns, 1)) {
    return { ok: false, error: 'chunk sample_period_ns 無效' }
  }
  if (!Array.isArray(raw.channels) || raw.channels.length === 0) {
    return { ok: false, error: 'chunk channels 必須是非空陣列' }
  }
  for (const channel of raw.channels) {
    if (!isNonEmptyString(channel)) return { ok: false, error: 'chunk channels 含無效名稱' }
  }
  if (!isInt(raw.sample_count, 1)) return { ok: false, error: 'chunk sample_count 無效' }
  if (!validTimestamp(raw.signal_timestamp)) {
    return { ok: false, error: 'chunk signal_timestamp 無效' }
  }
  if (!validTimestamp(raw.received_timestamp)) {
    return { ok: false, error: 'chunk received_timestamp 無效' }
  }
  if (!Array.isArray(raw.quality_flags)) {
    return { ok: false, error: 'chunk quality_flags 必須是陣列' }
  }
  for (const flag of raw.quality_flags) {
    if (typeof flag !== 'string') return { ok: false, error: 'chunk quality_flags 含非字串' }
  }
  if (!Array.isArray(raw.samples) || raw.samples.length !== raw.channels.length) {
    return { ok: false, error: 'chunk samples 通道數不符' }
  }
  for (const row of raw.samples) {
    if (!Array.isArray(row) || row.length !== raw.sample_count) {
      return { ok: false, error: 'chunk samples 長度不符' }
    }
    for (const value of row) {
      if (!isFiniteNumber(value)) return { ok: false, error: 'chunk samples 含非有限數值' }
    }
  }
  return { ok: true, value: raw as unknown as EegStreamChunkEvent }
}

export function validateEegStreamChunkEvent(raw: unknown): StreamValidation<EegStreamChunkEvent> {
  return validateStreamChunkFrame(raw)
}

export interface StreamStatusFrame {
  type: 'status'
  session_id: string
  stream_id: string
  request_id: string
  server_instance_id: string
  state: (typeof STREAM_SESSION_STATES)[number]
  reason: string | null
  speed: number
  total_chunks: number
  total_samples: number
  last_emitted_sequence: number | null
  next_sequence: number
  dropped_chunks: number
  dropped_samples: number
  last_dropped_first_sequence: number | null
  last_dropped_last_sequence: number | null
  buffered_chunks: number
  in_flight_sequence: number | null
  connected: boolean
  error_code: string | null
  error_message: string | null
}

export interface StreamAckFrame {
  type: 'ack'
  command_id: string
  action: string
  accepted: true
  state: (typeof STREAM_SESSION_STATES)[number]
  reason: string | null
  speed: number
  last_emitted_sequence: number | null
  next_sequence: number
  total_chunks: number
  total_samples: number
  dropped_chunks: number
  dropped_samples: number
}

export interface StreamErrorFrame {
  type: 'error'
  code: string
  message: string
  command_id?: string | null
  session_id?: string
  state?: (typeof STREAM_SESSION_STATES)[number]
  reason?: string | null
  speed?: number
  last_emitted_sequence?: number | null
  next_sequence?: number
  total_chunks?: number
  total_samples?: number
  dropped_chunks?: number
  dropped_samples?: number
}

export interface StreamHeartbeatAckFrame {
  type: 'heartbeat_ack'
  session_id: string
  server_instance_id: string
}

export type StreamServerFrame =
  | EegStreamChunkEvent
  | StreamStatusFrame
  | StreamAckFrame
  | StreamErrorFrame
  | StreamHeartbeatAckFrame

const STATUS_KEYS = new Set<string>([
  'type',
  'session_id',
  'stream_id',
  'request_id',
  'server_instance_id',
  'state',
  'reason',
  'speed',
  'total_chunks',
  'total_samples',
  'last_emitted_sequence',
  'next_sequence',
  'dropped_chunks',
  'dropped_samples',
  'last_dropped_first_sequence',
  'last_dropped_last_sequence',
  'buffered_chunks',
  'in_flight_sequence',
  'connected',
  'error_code',
  'error_message'
])

export function validateStreamStatusFrame(raw: unknown): StreamValidation<StreamStatusFrame> {
  if (!isRecord(raw)) return { ok: false, error: 'status 訊框必須是物件' }
  const unknown = hasExactKeys(raw, STATUS_KEYS)
  if (unknown) return { ok: false, error: `status ${unknown}` }
  if (raw.type !== 'status') return { ok: false, error: 'status type 不符' }
  for (const key of ['session_id', 'stream_id', 'request_id', 'server_instance_id'] as const) {
    if (!isNonEmptyString(raw[key])) return { ok: false, error: `status ${key} 無效` }
  }
  if (typeof raw.state !== 'string' || !SESSION_STATE_SET.has(raw.state)) {
    return { ok: false, error: 'status state 無效' }
  }
  if (raw.reason !== null && typeof raw.reason !== 'string') {
    return { ok: false, error: 'status reason 無效' }
  }
  const speed = validateStreamSpeed(raw.speed)
  if (!speed.ok) return { ok: false, error: 'status speed 無效' }
  if (!isInt(raw.total_chunks, 0) || !isInt(raw.total_samples, 0)) {
    return { ok: false, error: 'status totals 無效' }
  }
  if (!isIntOrNull(raw.last_emitted_sequence) || !isInt(raw.next_sequence, 0)) {
    return { ok: false, error: 'status sequence 無效' }
  }
  if (!isInt(raw.dropped_chunks, 0) || !isInt(raw.dropped_samples, 0)) {
    return { ok: false, error: 'status dropped 統計無效' }
  }
  if (
    !isIntOrNull(raw.last_dropped_first_sequence) ||
    !isIntOrNull(raw.last_dropped_last_sequence)
  ) {
    return { ok: false, error: 'status dropped range 無效' }
  }
  if (!isInt(raw.buffered_chunks, 0) || !isIntOrNull(raw.in_flight_sequence)) {
    return { ok: false, error: 'status buffer 欄位無效' }
  }
  if (typeof raw.connected !== 'boolean') return { ok: false, error: 'status connected 無效' }
  if (raw.error_code !== null && typeof raw.error_code !== 'string') {
    return { ok: false, error: 'status error_code 無效' }
  }
  if (raw.error_message !== null && typeof raw.error_message !== 'string') {
    return { ok: false, error: 'status error_message 無效' }
  }
  return { ok: true, value: raw as unknown as StreamStatusFrame }
}

const ACK_KEYS = new Set<string>([
  'type',
  'command_id',
  'action',
  'accepted',
  'state',
  'reason',
  'speed',
  'last_emitted_sequence',
  'next_sequence',
  'total_chunks',
  'total_samples',
  'dropped_chunks',
  'dropped_samples'
])

export function validateStreamAckFrame(raw: unknown): StreamValidation<StreamAckFrame> {
  if (!isRecord(raw)) return { ok: false, error: 'ack 訊框必須是物件' }
  const unknown = hasExactKeys(raw, ACK_KEYS)
  if (unknown) return { ok: false, error: `ack ${unknown}` }
  if (raw.type !== 'ack') return { ok: false, error: 'ack type 不符' }
  if (!isNonEmptyString(raw.command_id) || !isNonEmptyString(raw.action)) {
    return { ok: false, error: 'ack command 欄位無效' }
  }
  if (raw.accepted !== true) return { ok: false, error: 'ack accepted 無效' }
  if (typeof raw.state !== 'string' || !SESSION_STATE_SET.has(raw.state)) {
    return { ok: false, error: 'ack state 無效' }
  }
  if (raw.reason !== null && typeof raw.reason !== 'string') {
    return { ok: false, error: 'ack reason 無效' }
  }
  const speed = validateStreamSpeed(raw.speed)
  if (!speed.ok) return { ok: false, error: 'ack speed 無效' }
  if (!isIntOrNull(raw.last_emitted_sequence) || !isInt(raw.next_sequence, 0)) {
    return { ok: false, error: 'ack sequence 無效' }
  }
  if (
    !isInt(raw.total_chunks, 0) ||
    !isInt(raw.total_samples, 0) ||
    !isInt(raw.dropped_chunks, 0) ||
    !isInt(raw.dropped_samples, 0)
  ) {
    return { ok: false, error: 'ack totals 無效' }
  }
  return { ok: true, value: raw as unknown as StreamAckFrame }
}

const ERROR_KEYS = new Set<string>([
  'type',
  'code',
  'message',
  'command_id',
  'session_id',
  'state',
  'reason',
  'speed',
  'last_emitted_sequence',
  'next_sequence',
  'total_chunks',
  'total_samples',
  'dropped_chunks',
  'dropped_samples'
])

export function validateStreamErrorFrame(raw: unknown): StreamValidation<StreamErrorFrame> {
  if (!isRecord(raw)) return { ok: false, error: 'error 訊框必須是物件' }
  const unknown = hasExactKeys(raw, ERROR_KEYS)
  if (unknown) return { ok: false, error: `error ${unknown}` }
  if (raw.type !== 'error') return { ok: false, error: 'error type 不符' }
  if (!isNonEmptyString(raw.code) || typeof raw.message !== 'string') {
    return { ok: false, error: 'error code/message 無效' }
  }
  if (raw.state !== undefined && (typeof raw.state !== 'string' || !SESSION_STATE_SET.has(raw.state))) {
    return { ok: false, error: 'error state 無效' }
  }
  return { ok: true, value: raw as unknown as StreamErrorFrame }
}

export function parseStreamServerFrame(raw: unknown): StreamValidation<StreamServerFrame> {
  if (!isRecord(raw)) return { ok: false, error: 'WebSocket 訊框必須是 JSON 物件' }
  switch (raw.type) {
    case 'chunk':
      return validateStreamChunkFrame(raw)
    case 'status':
      return validateStreamStatusFrame(raw)
    case 'ack':
      return validateStreamAckFrame(raw)
    case 'error':
      return validateStreamErrorFrame(raw)
    case 'heartbeat_ack': {
      const keys = new Set(['type', 'session_id', 'server_instance_id'])
      const unknown = hasExactKeys(raw, keys)
      if (unknown) return { ok: false, error: `heartbeat_ack ${unknown}` }
      if (!isNonEmptyString(raw.session_id) || !isNonEmptyString(raw.server_instance_id)) {
        return { ok: false, error: 'heartbeat_ack 欄位無效' }
      }
      return { ok: true, value: raw as unknown as StreamHeartbeatAckFrame }
    }
    default:
      return { ok: false, error: `未知訊框類型：${String(raw.type)}` }
  }
}
