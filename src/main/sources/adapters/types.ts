import type { SourceCapabilities } from '../../../shared/types'

export interface SourceSearchQuery {
  text: string
  category?: string
  provider?: string
  limit?: number
}

export interface DatasetSearchResult {
  items: Array<{ providerId: string; sourceId: string; datasetId: string; title: string }>
  nextPageToken?: string | null
}

export interface DatasetDescriptor {
  providerId: string
  sourceId: string
  datasetId: string
  version: string
  title: string
  modality?: string
  license?: string
  capabilities?: Partial<SourceCapabilities>
}

export interface RemoteEntry {
  entryId: string
  path: string
  sizeBytes: number | null
  sourceSha256: string | null
  recordId?: string
  role?: 'primary' | 'companion' | 'sidecar'
  dependencies?: Array<{ entryId: string; requirement: 'required' | 'optional' }>
}

export interface DatasetSelection {
  datasetId: string
  version: string
  entryIds?: string[]
  recordIds?: string[]
}

export interface ResolvedSelection {
  entries: RemoteEntry[]
  totalBytes: number | null
}

export interface SizeEstimate {
  bytes: number | null
  files: number
}

export interface SourceHealth {
  status: 'available' | 'degraded' | 'unavailable'
  checkedAt: string
  message?: string | null
}

export interface DownloadRequest {
  sourceId: string
  datasetId: string
  version: string
  selection: DatasetSelection
  stagingDir: string
}

export type DownloadEvent =
  | { type: 'started'; totalFiles: number; totalBytes: number | null }
  | { type: 'progress'; entryId: string; bytesWritten: number; totalBytes: number | null }
  | { type: 'verified'; entryId: string; sha256: string }
  | { type: 'completed' }
  | { type: 'failed'; message: string }

/**
 * Contract for trusted, code-backed source adapters. Descriptors only select an
 * adapter id; they never load or execute arbitrary module paths.
 */
export interface SourceAdapter {
  readonly adapterId: string
  readonly adapterVersion: string
  discover(): Promise<{ sourceIds: string[] }>
  search(query: SourceSearchQuery): Promise<DatasetSearchResult>
  describe(datasetId: string): Promise<DatasetDescriptor>
  listEntries(datasetId: string, version: string): Promise<RemoteEntry[]>
  resolveSelection(selection: DatasetSelection): Promise<ResolvedSelection>
  resolveDependencies(entries: RemoteEntry[]): Promise<RemoteEntry[]>
  estimateSize(selection: ResolvedSelection): Promise<SizeEstimate>
  checkAvailability(): Promise<SourceHealth>
  download(request: DownloadRequest): AsyncIterable<DownloadEvent>
}
