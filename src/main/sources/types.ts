import type {
  SourceAccessMode,
  SourceCapabilities,
  SourcePolicyConfig
} from '../../shared/types'

export interface SourceTermsDescriptor {
  termsVersion: string | null
  termsUrl: string | null
  contentHash: string | null
  retrievedAt: string | null
  effectiveAt: string | null
  checkedAt: string | null
  checkedBy: string | null
  nextReviewAt: string | null
  note: string | null
}

export interface SourceDescriptor {
  schemaVersion: number
  providerId: string
  sourceId: string
  name: string
  description: string
  adapterId: string
  adapterVersion: string
  baseUrl: string
  protocol: string
  apiVersion: string
  accessMode: SourceAccessMode
  enabled: boolean
  disabledReason: string | null
  credentialRef: string | null
  capabilities: SourceCapabilities
  policy: SourcePolicyConfig
  terms: SourceTermsDescriptor
  notes: string | null
}

export interface SourceHealthCheckResult {
  health: 'available' | 'degraded' | 'unavailable'
  message?: string | null
}

export type SourceHealthChecker = (descriptor: SourceDescriptor) => Promise<SourceHealthCheckResult>
