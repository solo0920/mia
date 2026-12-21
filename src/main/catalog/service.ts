import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type {
  DataSourceCatalog,
  DownloadCatalogDataset,
  DownloadCatalogEntry,
  DownloadCatalogRecord,
  DownloadLocalStatus,
  SourceAccessMode,
  SourceHealthStatus,
  SourceTermsSnapshot
} from '../../shared/types'
import type { SourceRegistryService } from '../sources/service'

interface CatalogManifestEntry {
  path?: string
  size_bytes?: number
  source_sha256?: string | null
}

interface CatalogManifest {
  schema_version?: number
  dataset_id?: string
  version?: string
  title?: string
  modality?: string
  tier?: string
  notes?: string | null
  source?: { name?: string; url?: string; doi?: string | null }
  license?: { id?: string; url?: string }
  citation?: string | null
  attribution?: string | null
  derivation?: unknown
  generator?: unknown
  entries?: CatalogManifestEntry[]
}

function mapSourceKey(manifest: CatalogManifest, datasetId: string): string | null {
  if (manifest.derivation) return null
  if (manifest.generator) return null
  const sourceUrl = manifest.source?.url?.toLowerCase() ?? ''
  const sourceName = manifest.source?.name?.toLowerCase() ?? ''
  if (sourceUrl.startsWith('synthetic://')) return null
  if (sourceUrl.includes('openneuro.org') || sourceName.includes('openneuro') || datasetId.startsWith('ds')) {
    return 'openneuro/openneuro-public'
  }
  if (sourceUrl.includes('datacommons.cancer.gov') || datasetId.includes('qin')) {
    return 'tcia-idc/tcia-idc-controlled'
  }
  if (sourceUrl.includes('physionet.org') || sourceName.includes('physionet') || datasetId.startsWith('eegmmidb')) {
    return 'physionet/physionet-public'
  }
  return null
}

function formatOf(relativePath: string): string {
  const lower = relativePath.toLowerCase()
  if (lower.endsWith('.fif.gz')) return 'FIF'
  const ext = path.posix.extname(lower).replace(/^\./, '')
  if (ext === 'edf') return 'EDF'
  if (ext === 'bdf') return 'BDF'
  if (ext === 'vhdr') return 'BrainVision'
  if (ext === 'set') return 'EEGLAB'
  if (ext === 'fif') return 'FIF'
  if (ext === 'dcm') return 'DICOM'
  if (ext === 'tsv') return 'TSV'
  if (ext === 'json') return 'JSON'
  if (ext === 'md') return 'Markdown'
  if (ext === 'txt') return 'TXT'
  if (ext === 'eeg' || ext === 'vmrk' || ext === 'fdt') return ext.toUpperCase()
  return ext ? ext.toUpperCase() : '未知'
}

function recordInfo(
  relativePath: string,
  manifest: CatalogManifest,
  datasetId: string
): { key: string; label: string; runLabel: string | null } {
  const parts = relativePath.split('/').filter(Boolean)
  const base = parts.at(-1) ?? relativePath
  const eegMatch = /^([A-Za-z]\d+)R(\d+)\./i.exec(base)
  if (eegMatch) {
    const record = eegMatch[1] as string
    return { key: record, label: record, runLabel: `R${eegMatch[2]}` }
  }
  const subMatch = relativePath.match(/(^|\/)(sub-[A-Za-z0-9]+)(\/|$)/)
  if (subMatch) {
    const record = subMatch[2] as string
    return { key: record, label: record, runLabel: null }
  }
  if (parts.length > 1 && /^S\d+$/i.test(parts[0] ?? '')) {
    return { key: parts[0] as string, label: parts[0] as string, runLabel: null }
  }
  if (parts[0] === 'dicom' && parts.length > 2) {
    const dir = parts.slice(0, -1).join('/')
    return { key: dir, label: dir.replace(/^dicom\//, ''), runLabel: null }
  }
  if (parts.length > 1) {
    return { key: parts[0] as string, label: parts[0] as string, runLabel: null }
  }
  return {
    key: '_root',
    label: manifest.title?.trim() || datasetId,
    runLabel: null
  }
}

export class DataSourceCatalogService {
  readonly workspaceRoot: string
  readonly dataRoot: string
  private readonly sourceRegistry: SourceRegistryService

  constructor(workspaceRoot: string, dataRoot: string, sourceRegistry: SourceRegistryService) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.dataRoot = path.resolve(dataRoot)
    this.sourceRegistry = sourceRegistry
  }

  listCatalog(): DataSourceCatalog {
    const overview = this.sourceRegistry.overview()
    const sourceByKey = new Map(overview.sources.map((source) => [source.key, source]))
    const warnings: string[] = []
    const datasets: DownloadCatalogDataset[] = []
    const manifestsRoot = path.join(this.workspaceRoot, 'datasets', 'manifests')
    if (!existsSync(manifestsRoot)) {
      return {
        generatedAt: new Date().toISOString(),
        datasets: [],
        warnings: ['找不到 datasets/manifests']
      }
    }
    for (const datasetId of readdirSync(manifestsRoot).sort()) {
      const datasetDir = path.join(manifestsRoot, datasetId)
      let isDir = false
      try {
        isDir = statSync(datasetDir).isDirectory()
      } catch {
        isDir = false
      }
      if (!isDir) continue
      for (const fileName of readdirSync(datasetDir).sort()) {
        if (!fileName.endsWith('.json')) continue
        const version = fileName.slice(0, -'.json'.length)
        const manifestPath = path.join(datasetDir, fileName)
        let manifest: CatalogManifest
        try {
          manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as CatalogManifest
        } catch {
          warnings.push(`manifest 無法解析：${datasetId}@${version}`)
          continue
        }
        const sourceKey = mapSourceKey(manifest, datasetId)
        if (!sourceKey) continue
        const source = sourceByKey.get(sourceKey)
        if (!source) {
          warnings.push(`找不到對應的 Source Registry 條目：${sourceKey}`)
          continue
        }
        const pathEntries = (manifest.entries ?? []).filter(
          (entry): entry is CatalogManifestEntry & { path: string } =>
            typeof entry.path === 'string' && entry.path.trim() !== ''
        )
        if (pathEntries.length === 0) continue
        const rawRoot = path.join(this.dataRoot, 'raw', datasetId, version)
        const recordMap = new Map<string, DownloadCatalogRecord>()
        const runColumns = new Set<string>()
        let totalBytes = 0
        let localFiles = 0
        for (const entry of pathEntries) {
          const entryPath = entry.path as string
          const info = recordInfo(entryPath, manifest, datasetId)
          if (info.runLabel) runColumns.add(info.runLabel)
          const sizeBytes = typeof entry.size_bytes === 'number' ? entry.size_bytes : 0
          totalBytes += sizeBytes
          const localPath = path.join(rawRoot, ...entryPath.split('/'))
          let localPresent = false
          let localSizeMatches = false
          try {
            const stat = statSync(localPath)
            localPresent = stat.isFile()
            localSizeMatches = localPresent && stat.size === sizeBytes
          } catch {
            localPresent = false
          }
          if (localPresent && localSizeMatches) localFiles += 1
          const catalogEntry: DownloadCatalogEntry = {
            path: entryPath,
            sizeBytes,
            sourceSha256: typeof entry.source_sha256 === 'string' ? entry.source_sha256 : null,
            recordKey: info.key,
            recordLabel: info.label,
            runLabel: info.runLabel,
            format: formatOf(entryPath),
            localPresent,
            localSizeMatches
          }
          let record = recordMap.get(info.key)
          if (!record) {
            record = {
              key: info.key,
              label: info.label,
              entries: [],
              totalBytes: 0,
              downloadedCount: 0
            }
            recordMap.set(info.key, record)
          }
          record.entries.push(catalogEntry)
          record.totalBytes += sizeBytes
          if (localPresent && localSizeMatches) record.downloadedCount += 1
        }
        const records = [...recordMap.values()].sort((a, b) =>
          a.label.localeCompare(b.label, 'en', { numeric: true, sensitivity: 'base' })
        )
        for (const record of records) {
          record.entries.sort((a, b) => a.path.localeCompare(b.path))
        }
        const localStatus: DownloadLocalStatus =
          localFiles === 0
            ? 'not_downloaded'
            : localFiles >= pathEntries.length
              ? 'complete'
              : 'partial'
        const downloadable =
          source.enabled &&
          source.accessMode === 'public' &&
          source.capabilities.subsetDownload &&
          source.health !== 'unavailable'
        const disabledReason = downloadable
          ? null
          : source.disabledReason ??
            (source.accessMode !== 'public'
              ? '此來源需要認證或受控存取，第一版不支援自動下載'
              : !source.capabilities.subsetDownload
                ? '此來源不支援子集下載'
                : source.health === 'unavailable'
                  ? `來源目前不可用：${source.healthMessage ?? ''}`
                  : '來源目前停用')
        datasets.push({
          id: `${sourceKey}:${datasetId}@${version}`,
          sourceKey,
          providerId: source.providerId,
          sourceId: source.sourceId,
          sourceName: source.name,
          datasetId,
          version,
          title: manifest.title?.trim() || `${datasetId}@${version}`,
          description: manifest.notes?.trim() || `${source.name} 資料集`,
          modality: manifest.modality ?? 'unknown',
          tier: manifest.tier ?? null,
          licenseId: manifest.license?.id ?? '未知',
          licenseUrl: manifest.license?.url ?? '',
          citation: manifest.citation ?? source.terms.termsUrl,
          attribution: manifest.attribution ?? null,
          sourceUrl: manifest.source?.url ?? source.baseUrl,
          sourceDoi: manifest.source?.doi ?? null,
          totalFiles: pathEntries.length,
          totalBytes,
          recordCount: records.length,
          localFiles,
          localStatus,
          runColumns: [...runColumns].sort((a, b) =>
            a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
          ),
          records,
          downloadable,
          disabledReason,
          sourceEnabled: source.enabled,
          sourceAccessMode: source.accessMode as SourceAccessMode,
          sourceHealth: source.health as SourceHealthStatus,
          sourceTermsStatus: source.terms.reviewStatus as SourceTermsSnapshot['reviewStatus']
        })
      }
    }
    datasets.sort((a, b) => a.title.localeCompare(b.title))
    return {
      generatedAt: new Date().toISOString(),
      datasets,
      warnings
    }
  }
}
