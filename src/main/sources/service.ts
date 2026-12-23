import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  SourceActivity,
  SourceCapabilities,
  SourceOperation,
  SourcePolicyConfig,
  SourcePolicyDecision,
  SourceRegistryEntry,
  SourceRegistryOverview,
  SourceTermsSnapshot
} from '../../shared/types'
import openneuroPublic from './descriptors/openneuro-public.json'
import legacyManifest from './descriptors/legacy-manifest.json'
import physionetCredentialed from './descriptors/physionet-credentialed.json'
import physionetPublic from './descriptors/physionet-public.json'
import tciaIdc from './descriptors/tcia-idc.json'
import type {
  SourceDescriptor,
  SourceHealthCheckResult,
  SourceHealthChecker
} from './types'
import { SourceCredentialResolver } from './credentials'

const SCHEMA_VERSION = 1
const HEALTH_TIMEOUT_MS = 5000
const PUBLIC_OPERATIONS: SourceOperation[] = ['search', 'browse', 'download']

function stableJson(value: unknown): string {
  return JSON.stringify(value)
}

function validateDescriptor(raw: unknown): SourceDescriptor {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('source descriptor 必須是物件')
  }
  const value = raw as Record<string, unknown>
  if (value.schemaVersion !== 1) throw new Error('source descriptor schemaVersion 必須是 1')
  for (const key of [
    'providerId',
    'sourceId',
    'name',
    'description',
    'adapterId',
    'adapterVersion',
    'baseUrl',
    'protocol',
    'apiVersion',
    'accessMode'
  ]) {
    if (typeof value[key] !== 'string' || (value[key] as string).trim() === '') {
      throw new Error(`source descriptor 缺少 ${key}`)
    }
  }
  if (typeof value.enabled !== 'boolean') {
    throw new Error('source descriptor enabled 必須是布林值')
  }
  if (!value.capabilities || typeof value.capabilities !== 'object') {
    throw new Error('source descriptor 缺少 capabilities')
  }
  if (!value.policy || typeof value.policy !== 'object') {
    throw new Error('source descriptor 缺少 policy')
  }
  if (!value.terms || typeof value.terms !== 'object') {
    throw new Error('source descriptor 缺少 terms')
  }
  return value as unknown as SourceDescriptor
}

const DESCRIPTORS: SourceDescriptor[] = [
  physionetPublic,
  physionetCredentialed,
  openneuroPublic,
  tciaIdc,
  legacyManifest
].map(validateDescriptor)

function sourceKey(descriptor: Pick<SourceDescriptor, 'providerId' | 'sourceId'>): string {
  return `${descriptor.providerId}/${descriptor.sourceId}`
}

function reviewStatusFor(
  terms: SourceDescriptor['terms'],
  now = Date.now()
): SourceTermsSnapshot['reviewStatus'] {
  if (!terms.checkedAt) {
    return 'unverified'
  }
  if (terms.nextReviewAt) {
    const due = Date.parse(terms.nextReviewAt)
    if (Number.isFinite(due) && due < now) return 'overdue'
  }
  return terms.contentHash ? 'reviewed' : 'pending-review'
}

async function defaultHealthChecker(
  workspaceRoot: string,
  descriptor: SourceDescriptor
): Promise<SourceHealthCheckResult> {
  if (descriptor.adapterId === 'legacy-manifest' || descriptor.accessMode === 'local') {
    const manifests = path.join(workspaceRoot, 'datasets', 'manifests')
    return existsSync(manifests)
      ? { health: 'available', message: '本機 datasets/manifests 可用' }
      : { health: 'unavailable', message: '找不到 datasets/manifests' }
  }
  if (!descriptor.enabled) {
    return { health: 'unavailable', message: descriptor.disabledReason ?? '來源目前停用' }
  }
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
    try {
      const response = await fetch(descriptor.baseUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal
      })
      if (response.status >= 500) {
        return { health: 'unavailable', message: `HTTP ${response.status}` }
      }
      if (response.status >= 400) {
        return { health: 'degraded', message: `HTTP ${response.status}` }
      }
      return { health: 'available', message: `HTTP ${response.status}` }
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    return {
      health: 'unavailable',
      message: err instanceof Error ? err.message : '來源連線失敗'
    }
  }
}

export interface SourceRegistryOptions {
  healthChecker?: SourceHealthChecker
  credentialResolver?: SourceCredentialResolver
  env?: NodeJS.ProcessEnv
  allowCredentialedDownloads?: boolean
}

export class SourceRegistryService {
  readonly workspaceRoot: string
  readonly dataRoot: string
  readonly registryPath: string
  private readonly db: DatabaseSync
  private readonly healthChecker?: SourceHealthChecker
  private readonly credentials: SourceCredentialResolver
  private readonly allowCredentialedDownloads: boolean

  constructor(workspaceRoot: string, dataRoot: string, options: SourceRegistryOptions = {}) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.dataRoot = path.resolve(dataRoot)
    const env = options.env ?? process.env
    this.credentials = options.credentialResolver ?? new SourceCredentialResolver(env)
    this.allowCredentialedDownloads =
      options.allowCredentialedDownloads ?? env['MIA_ALLOW_CREDENTIALED_DOWNLOADS'] === '1'
    const registryDir = path.join(this.dataRoot, 'registry')
    mkdirSync(registryDir, { recursive: true })
    this.registryPath = path.join(registryDir, 'registry.sqlite3')
    this.healthChecker = options.healthChecker
    this.db = new DatabaseSync(this.registryPath)
    this.initSchema()
  }

  private effectiveEnabled(descriptor: SourceDescriptor): boolean {
    if (descriptor.enabled) return true
    if (descriptor.accessMode !== 'credentialed') return false
    if (!this.allowCredentialedDownloads) return false
    if (!descriptor.capabilities.subsetDownload) return false
    return this.credentials.isConfigured(descriptor.credentialRef)
  }

  private credentialConfigured(descriptor: Pick<SourceDescriptor, 'credentialRef'>): boolean {
    return this.credentials.isConfigured(descriptor.credentialRef)
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS source_registry_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_registry (
        provider_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        descriptor_json TEXT NOT NULL,
        health TEXT NOT NULL DEFAULT 'unknown',
        health_message TEXT,
        last_checked_at TEXT,
        last_error TEXT,
        credential_ref TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS source_terms_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        terms_version TEXT,
        terms_url TEXT,
        content_hash TEXT,
        retrieved_at TEXT,
        effective_at TEXT,
        checked_at TEXT,
        checked_by TEXT,
        next_review_at TEXT,
        review_status TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL
      );
    `)
    const row = this.db
      .prepare('SELECT value FROM source_registry_meta WHERE key = ?')
      .get('schema_version') as { value?: string } | undefined
    if (!row) {
      this.db
        .prepare('INSERT INTO source_registry_meta (key, value) VALUES (?, ?)')
        .run('schema_version', String(SCHEMA_VERSION))
    }
  }

  private ensureDescriptorSeeded(descriptor: SourceDescriptor): void {
    const key = sourceKey(descriptor)
    const descriptorJson = stableJson(descriptor)
    const existing = this.db
      .prepare(
        'SELECT descriptor_json, credential_ref FROM source_registry WHERE provider_id = ? AND source_id = ?'
      )
      .get(descriptor.providerId, descriptor.sourceId) as
      | { descriptor_json: string; credential_ref: string | null }
      | undefined
    const now = new Date().toISOString()
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO source_registry (
            provider_id, source_id, descriptor_json, health, health_message, last_checked_at,
            last_error, credential_ref, updated_at
          ) VALUES (?, ?, ?, 'unknown', NULL, NULL, NULL, ?, ?)`
        )
        .run(
          descriptor.providerId,
          descriptor.sourceId,
          descriptorJson,
          descriptor.credentialRef,
          now
        )
      this.insertActivity(descriptor, 'source_registered', '來源 descriptor 已登錄')
    } else if (existing.descriptor_json !== descriptorJson || existing.credential_ref !== descriptor.credentialRef) {
      this.db
        .prepare(
          'UPDATE source_registry SET descriptor_json = ?, credential_ref = ?, updated_at = ? WHERE provider_id = ? AND source_id = ?'
        )
        .run(
          descriptorJson,
          descriptor.credentialRef,
          now,
          descriptor.providerId,
          descriptor.sourceId
        )
      this.insertActivity(descriptor, 'descriptor_updated', '來源 descriptor 已更新')
    }
    const existingTerms = this.db
      .prepare(
        `SELECT id FROM source_terms_snapshots
         WHERE provider_id = ? AND source_id = ?
           AND COALESCE(terms_version, '') = COALESCE(?, '')
           AND COALESCE(content_hash, '') = COALESCE(?, '')`
      )
      .get(
        descriptor.providerId,
        descriptor.sourceId,
        descriptor.terms.termsVersion,
        descriptor.terms.contentHash
      ) as { id: number } | undefined
    if (!existingTerms) {
      this.db
        .prepare(
          `INSERT INTO source_terms_snapshots (
            provider_id, source_id, terms_version, terms_url, content_hash, retrieved_at,
            effective_at, checked_at, checked_by, next_review_at, review_status, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          descriptor.providerId,
          descriptor.sourceId,
          descriptor.terms.termsVersion,
          descriptor.terms.termsUrl,
          descriptor.terms.contentHash,
          descriptor.terms.retrievedAt,
          descriptor.terms.effectiveAt,
          descriptor.terms.checkedAt,
          descriptor.terms.checkedBy,
          descriptor.terms.nextReviewAt,
          reviewStatusFor(descriptor.terms),
          descriptor.terms.note,
          now
        )
    }
    void key
  }

  private insertActivity(
    descriptor: Pick<SourceDescriptor, 'providerId' | 'sourceId'>,
    kind: string,
    message: string,
    timestamp = new Date().toISOString()
  ): void {
    this.db
      .prepare(
        `INSERT INTO source_activity (provider_id, source_id, timestamp, kind, message)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(descriptor.providerId, descriptor.sourceId, timestamp, kind, message)
  }

  private activityFor(descriptor: SourceDescriptor): SourceActivity[] {
    const rows = this.db
      .prepare(
        `SELECT id, timestamp, kind, message FROM source_activity
         WHERE provider_id = ? AND source_id = ?
         ORDER BY id DESC LIMIT 25`
      )
      .all(descriptor.providerId, descriptor.sourceId) as Array<{
      id: number
      timestamp: string
      kind: string
      message: string
    }>
    return rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      kind: row.kind,
      message: row.message
    }))
  }

  private termsFor(descriptor: SourceDescriptor): SourceTermsSnapshot {
    const row = this.db
      .prepare(
        `SELECT id, terms_version, terms_url, content_hash, retrieved_at, effective_at,
                checked_at, checked_by, next_review_at, review_status, note
         FROM source_terms_snapshots
         WHERE provider_id = ? AND source_id = ?
         ORDER BY id DESC LIMIT 1`
      )
      .get(descriptor.providerId, descriptor.sourceId) as
      | {
          id: number
          terms_version: string | null
          terms_url: string | null
          content_hash: string | null
          retrieved_at: string | null
          effective_at: string | null
          checked_at: string | null
          checked_by: string | null
          next_review_at: string | null
          review_status: string
          note: string | null
        }
      | undefined
    if (!row) {
      return {
        id: null,
        termsVersion: descriptor.terms.termsVersion,
        termsUrl: descriptor.terms.termsUrl,
        contentHash: descriptor.terms.contentHash,
        retrievedAt: descriptor.terms.retrievedAt,
        effectiveAt: descriptor.terms.effectiveAt,
        checkedAt: descriptor.terms.checkedAt,
        checkedBy: descriptor.terms.checkedBy,
        nextReviewAt: descriptor.terms.nextReviewAt,
        reviewStatus: reviewStatusFor(descriptor.terms),
        note: descriptor.terms.note
      }
    }
    const derivedStatus =
      !row.checked_at
        ? 'unverified'
        : row.next_review_at && Date.parse(row.next_review_at) < Date.now()
          ? 'overdue'
          : (row.review_status as SourceTermsSnapshot['reviewStatus'])
    return {
      id: row.id,
      termsVersion: row.terms_version,
      termsUrl: row.terms_url,
      contentHash: row.content_hash,
      retrievedAt: row.retrieved_at,
      effectiveAt: row.effective_at,
      checkedAt: row.checked_at,
      checkedBy: row.checked_by,
      nextReviewAt: row.next_review_at,
      reviewStatus: derivedStatus,
      note: row.note
    }
  }

  overview(): SourceRegistryOverview {
    const warnings: string[] = []
    const sources: SourceRegistryEntry[] = []
    for (const descriptor of DESCRIPTORS) {
      this.ensureDescriptorSeeded(descriptor)
      const row = this.db
        .prepare(
          `SELECT health, health_message, last_checked_at, last_error, credential_ref
           FROM source_registry WHERE provider_id = ? AND source_id = ?`
        )
        .get(descriptor.providerId, descriptor.sourceId) as
        | {
            health: string
            health_message: string | null
            last_checked_at: string | null
            last_error: string | null
            credential_ref: string | null
          }
        | undefined
      const health =
        row && ['unknown', 'available', 'degraded', 'unavailable'].includes(row.health)
          ? (row.health as SourceRegistryEntry['health'])
          : 'unknown'
      const terms = this.termsFor(descriptor)
      const effectiveEnabled = this.effectiveEnabled(descriptor)
      if (effectiveEnabled && terms.reviewStatus === 'overdue') {
        warnings.push(`${descriptor.name} 的條款查核已逾期，需重新人工確認。`)
      }
      if (effectiveEnabled && health === 'unavailable') {
        warnings.push(`${descriptor.name} 目前不可用：${row?.health_message ?? row?.last_error ?? '未知'}`)
      }
      sources.push({
        providerId: descriptor.providerId,
        sourceId: descriptor.sourceId,
        key: sourceKey(descriptor),
        name: descriptor.name,
        description: descriptor.description,
        adapterId: descriptor.adapterId,
        adapterVersion: descriptor.adapterVersion,
        baseUrl: descriptor.baseUrl,
        protocol: descriptor.protocol,
        apiVersion: descriptor.apiVersion,
        accessMode: descriptor.accessMode,
        enabled: effectiveEnabled,
        disabledReason: effectiveEnabled ? null : descriptor.disabledReason,
        credentialRef: row?.credential_ref ?? descriptor.credentialRef,
        credentialConfigured: this.credentialConfigured({
          credentialRef: row?.credential_ref ?? descriptor.credentialRef
        }),
        capabilities: { ...descriptor.capabilities } as SourceCapabilities,
        policy: { ...descriptor.policy } as SourcePolicyConfig,
        health,
        healthMessage: row?.health_message ?? null,
        lastCheckedAt: row?.last_checked_at ?? null,
        lastError: row?.last_error ?? null,
        terms,
        notes: descriptor.notes,
        activity: this.activityFor(descriptor)
      })
    }
    const counts = {
      total: sources.length,
      enabled: sources.filter((source) => source.enabled).length,
      needsAuthentication: sources.filter(
        (source) => source.accessMode === 'credentialed' || source.accessMode === 'controlled'
      ).length,
      issues: sources.filter(
        (source) => source.enabled && (source.health === 'degraded' || source.health === 'unavailable')
      ).length
    }
    return {
      generatedAt: new Date().toISOString(),
      registryPath: this.registryPath,
      sources,
      counts,
      warnings
    }
  }

  evaluatePolicy(
    key: string,
    operation: SourceOperation,
    options: { credentialAvailable?: boolean } = {}
  ): SourcePolicyDecision {
    const overview = this.overview()
    const source = overview.sources.find((item) => item.key === key)
    if (!source) {
      return { sourceKey: key, operation, allowed: false, reasons: ['SOURCE_NOT_FOUND'] }
    }
    if (!source.enabled) {
      return { sourceKey: key, operation, allowed: false, reasons: ['SOURCE_DISABLED'] }
    }
    if (source.accessMode === 'credentialed') {
      const available =
        options.credentialAvailable ?? this.credentialConfigured({ credentialRef: source.credentialRef })
      if (available !== true) {
        return { sourceKey: key, operation, allowed: false, reasons: ['CREDENTIAL_REQUIRED'] }
      }
    }
    if (source.accessMode === 'controlled') {
      return { sourceKey: key, operation, allowed: false, reasons: ['CONTROLLED_ACCESS_REQUIRED'] }
    }
    if (source.health === 'unavailable') {
      return { sourceKey: key, operation, allowed: false, reasons: ['SOURCE_UNAVAILABLE'] }
    }
    if (operation === 'remote_transfer' || operation === 'external_ai') {
      return { sourceKey: key, operation, allowed: false, reasons: ['GOVERNANCE_REQUIRED'] }
    }
    if (operation === 'search' && !source.capabilities.search) {
      return { sourceKey: key, operation, allowed: false, reasons: ['CAPABILITY_NOT_SUPPORTED'] }
    }
    if (operation === 'browse' && !source.capabilities.browse) {
      return { sourceKey: key, operation, allowed: false, reasons: ['CAPABILITY_NOT_SUPPORTED'] }
    }
    if (operation === 'download' && !source.capabilities.subsetDownload) {
      return { sourceKey: key, operation, allowed: false, reasons: ['DOWNLOAD_NOT_SUPPORTED'] }
    }
    if (!PUBLIC_OPERATIONS.includes(operation)) {
      return { sourceKey: key, operation, allowed: false, reasons: ['UNKNOWN_OPERATION'] }
    }
    return { sourceKey: key, operation, allowed: true, reasons: [] }
  }

  /** Authorization header for a credentialed descriptor, same-origin only. */
  authorizationHeadersForUrl(key: string, targetUrl: string): Record<string, string> {
    const source = this.overview().sources.find((item) => item.key === key)
    if (!source || source.accessMode !== 'credentialed' || !source.enabled) return {}
    return this.credentials.authorizationHeadersForUrl(
      source.credentialRef,
      targetUrl,
      source.baseUrl
    )
  }

  async checkHealth(targetKey?: string): Promise<SourceRegistryOverview> {
    const descriptors = DESCRIPTORS.filter(
      (descriptor) => targetKey === undefined || sourceKey(descriptor) === targetKey
    )
    if (targetKey !== undefined && descriptors.length === 0) {
      throw new Error(`找不到來源：${targetKey}`)
    }
    for (const descriptor of descriptors) {
      if (!this.effectiveEnabled(descriptor)) continue
      const checker =
        this.healthChecker ??
        ((item: SourceDescriptor) => defaultHealthChecker(this.workspaceRoot, item))
      let result: SourceHealthCheckResult
      try {
        result = await checker(descriptor)
      } catch (err) {
        result = {
          health: 'unavailable',
          message: err instanceof Error ? err.message : '來源健康檢查失敗'
        }
      }
      const checkedAt = new Date().toISOString()
      const message = result.message ?? null
      this.db
        .prepare(
          `UPDATE source_registry
           SET health = ?, health_message = ?, last_checked_at = ?, last_error = ?, updated_at = ?
           WHERE provider_id = ? AND source_id = ?`
        )
        .run(
          result.health,
          message,
          checkedAt,
          result.health === 'available' ? null : message,
          checkedAt,
          descriptor.providerId,
          descriptor.sourceId
        )
      const label =
        result.health === 'available'
          ? '可用'
          : result.health === 'degraded'
            ? '降級'
            : '不可用'
      this.insertActivity(
        descriptor,
        'health_check',
        `健康檢查：${label}${message ? `（${message}）` : ''}`,
        checkedAt
      )
    }
    return this.overview()
  }
}
