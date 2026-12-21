import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  LibraryLineage,
  LineageConverter,
  LineageEdge,
  LineageEndpoint,
  RegisteredDerivative,
  RegisterDerivativeInput
} from '../../shared/types'

interface LineageRow {
  edge_id: string
  origin: LineageEdge['origin']
  source_dataset_id: string
  source_version: string
  source_path: string | null
  source_sha256: string | null
  target_dataset_id: string
  target_version: string
  target_path: string
  target_sha256: string | null
  target_kind: LineageEdge['target']['kind']
  derivative_id: string | null
  converter_name: string
  converter_version: string
  converter_options_json: string | null
  created_at: string | null
}

interface DerivedManifestSource {
  dataset_id?: string
  version?: string
  path?: string
  relative_path?: string
  sha256?: string
  source_sha256?: string
  license_id?: string | null
}

interface DerivedManifest {
  schema_version?: number
  dataset_id?: string
  version?: string
  derivation?: {
    source?: DerivedManifestSource
    source_sha256?: string
    converter?: { name?: string; version?: string; options?: Record<string, unknown> | null }
    outputs?: Array<{ path?: string; sha256?: string }>
  }
}

interface RegisteredDerivativeManifest {
  schema_version: number
  derivative_id: string
  created_at: string
  source: {
    dataset_id: string
    version: string
    path: string
    sha256: string
    license_id: string | null
  }
  converter: { name: string; version: string; options: Record<string, unknown> | null }
  outputs: Array<{ path: string; sha256: string; sizeBytes: number; role: string | null }>
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function isSafeRelativePath(value: string): boolean {
  if (typeof value !== 'string' || value.trim() === '' || value.startsWith('/')) return false
  const normalized = value.replace(/\\/g, '/')
  if (normalized !== value) return false
  return normalized.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function isSafeId(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}

function rowToEdge(row: LineageRow): LineageEdge {
  let options: Record<string, unknown> | null = null
  if (row.converter_options_json) {
    try {
      const parsed = JSON.parse(row.converter_options_json) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        options = parsed as Record<string, unknown>
      }
    } catch {
      options = null
    }
  }
  return {
    edgeId: row.edge_id,
    origin: row.origin,
    source: {
      datasetId: row.source_dataset_id,
      version: row.source_version,
      path: row.source_path,
      sha256: row.source_sha256
    },
    target: {
      datasetId: row.target_dataset_id,
      version: row.target_version,
      path: row.target_path,
      sha256: row.target_sha256,
      kind: row.target_kind,
      derivativeId: row.derivative_id
    },
    converter: {
      name: row.converter_name,
      version: row.converter_version,
      options
    },
    createdAt: row.created_at
  }
}

export class LineageError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'LineageError'
    this.code = code
  }
}

export class LineageService {
  readonly workspaceRoot: string
  readonly dataRoot: string
  readonly derivativesRoot: string
  readonly derivativesManifestDir: string
  private readonly db: DatabaseSync

  constructor(workspaceRoot: string, dataRoot: string) {
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.dataRoot = path.resolve(dataRoot)
    this.derivativesRoot = path.join(this.dataRoot, 'derivatives')
    this.derivativesManifestDir = path.join(this.derivativesRoot, 'manifests')
    mkdirSync(path.join(this.dataRoot, 'registry'), { recursive: true })
    this.db = new DatabaseSync(path.join(this.dataRoot, 'registry', 'registry.sqlite3'))
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS lineage_edges (
        edge_id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        source_dataset_id TEXT NOT NULL,
        source_version TEXT NOT NULL,
        source_path TEXT,
        source_sha256 TEXT,
        target_dataset_id TEXT NOT NULL,
        target_version TEXT NOT NULL,
        target_path TEXT NOT NULL,
        target_sha256 TEXT,
        target_kind TEXT NOT NULL,
        derivative_id TEXT,
        converter_name TEXT NOT NULL,
        converter_version TEXT NOT NULL,
        converter_options_json TEXT,
        created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS lineage_source_idx
        ON lineage_edges(source_dataset_id, source_version);
      CREATE INDEX IF NOT EXISTS lineage_target_idx
        ON lineage_edges(target_dataset_id, target_version);
    `)
  }

  private edgeId(parts: Array<string | null | undefined>): string {
    return 'LE-' + sha256Text(parts.map((part) => part ?? '').join('\u0000')).slice(0, 20)
  }

  private collectManifestEdges(): LineageEdge[] {
    const edges: LineageEdge[] = []
    const manifestsRoot = path.join(this.workspaceRoot, 'datasets', 'manifests')
    if (existsSync(manifestsRoot)) {
      for (const datasetId of readdirSync(manifestsRoot).sort()) {
        const datasetDir = path.join(manifestsRoot, datasetId)
        try {
          if (!statSync(datasetDir).isDirectory()) continue
        } catch {
          continue
        }
        for (const fileName of readdirSync(datasetDir).sort()) {
          if (!fileName.endsWith('.json')) continue
          const version = fileName.slice(0, -'.json'.length)
          let manifest: DerivedManifest
          try {
            manifest = JSON.parse(
              readFileSync(path.join(datasetDir, fileName), 'utf8')
            ) as DerivedManifest
          } catch {
            continue
          }
          const derivation = manifest.derivation
          if (!derivation || !derivation.source) continue
          const source = derivation.source
          const sourceDataset = typeof source.dataset_id === 'string' ? source.dataset_id : ''
          const sourceVersion = typeof source.version === 'string' ? source.version : ''
          const sourcePath =
            typeof source.path === 'string'
              ? source.path
              : typeof source.relative_path === 'string'
                ? source.relative_path
                : null
          if (!sourceDataset || !sourceVersion) continue
          const sourceSha =
            (typeof source.sha256 === 'string' ? source.sha256 : null) ??
            (typeof source.source_sha256 === 'string' ? source.source_sha256 : null) ??
            (typeof derivation.source_sha256 === 'string' ? derivation.source_sha256 : null)
          const converter: LineageConverter = {
            name:
              typeof derivation.converter?.name === 'string'
                ? derivation.converter.name
                : 'unknown-converter',
            version:
              typeof derivation.converter?.version === 'string'
                ? derivation.converter.version
                : 'unknown',
            options:
              derivation.converter?.options &&
              typeof derivation.converter.options === 'object' &&
              !Array.isArray(derivation.converter.options)
                ? derivation.converter.options
                : null
          }
          const outputs = Array.isArray(derivation.outputs) ? derivation.outputs : []
          const targetDataset = manifest.dataset_id ?? datasetId
          const targetVersion = manifest.version ?? version
          outputs.forEach((output, index) => {
            if (typeof output.path !== 'string' || output.path.trim() === '') return
            const targetPath = output.path
            const targetSha = typeof output.sha256 === 'string' ? output.sha256 : null
            edges.push({
              edgeId: this.edgeId([
                'manifest-derivation',
                sourceDataset,
                sourceVersion,
                sourcePath,
                targetDataset,
                targetVersion,
                targetPath,
                String(index)
              ]),
              origin: 'manifest-derivation',
              source: {
                datasetId: sourceDataset,
                version: sourceVersion,
                path: sourcePath,
                sha256: sourceSha
              },
              target: {
                datasetId: targetDataset,
                version: targetVersion,
                path: targetPath,
                sha256: targetSha,
                kind: 'dataset-output',
                derivativeId: null
              },
              converter,
              createdAt: null
            })
          })
        }
      }
    }

    if (existsSync(this.derivativesManifestDir)) {
      for (const fileName of readdirSync(this.derivativesManifestDir).sort()) {
        if (!fileName.endsWith('.json')) continue
        let record: RegisteredDerivativeManifest
        try {
          record = JSON.parse(
            readFileSync(path.join(this.derivativesManifestDir, fileName), 'utf8')
          ) as RegisteredDerivativeManifest
        } catch {
          continue
        }
        if (!record || !record.derivative_id || !record.source) continue
        const outputs = Array.isArray(record.outputs) ? record.outputs : []
        for (const output of outputs) {
          edges.push({
            edgeId: this.edgeId([
              'registered-derivative',
              record.derivative_id,
              record.source.dataset_id,
              record.source.version,
              record.source.path,
              output.path
            ]),
            origin: 'registered-derivative',
            source: {
              datasetId: record.source.dataset_id,
              version: record.source.version,
              path: record.source.path,
              sha256: record.source.sha256
            },
            target: {
              datasetId: `derivative:${record.derivative_id}`,
              version: '',
              path: output.path,
              sha256: output.sha256,
              kind: 'derivative-artifact',
              derivativeId: record.derivative_id
            },
            converter: {
              name: record.converter.name,
              version: record.converter.version,
              options: record.converter.options ?? null
            },
            createdAt: record.created_at
          })
        }
      }
    }
    return edges
  }

  sync(): void {
    const edges = this.collectManifestEdges()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM lineage_edges')
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO lineage_edges (
          edge_id, origin, source_dataset_id, source_version, source_path, source_sha256,
          target_dataset_id, target_version, target_path, target_sha256, target_kind,
          derivative_id, converter_name, converter_version, converter_options_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      for (const edge of edges) {
        insert.run(
          edge.edgeId,
          edge.origin,
          edge.source.datasetId,
          edge.source.version,
          edge.source.path,
          edge.source.sha256,
          edge.target.datasetId,
          edge.target.version,
          edge.target.path,
          edge.target.sha256,
          edge.target.kind,
          edge.target.derivativeId,
          edge.converter.name,
          edge.converter.version,
          edge.converter.options ? JSON.stringify(edge.converter.options) : null,
          edge.createdAt
        )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
  }

  query(datasetId: string, version: string): LibraryLineage {
    this.sync()
    const upstreamRows = this.db
      .prepare(
        `SELECT * FROM lineage_edges
         WHERE target_dataset_id = ? AND target_version = ?
         ORDER BY target_path, edge_id`
      )
      .all(datasetId, version) as unknown as LineageRow[]
    const downstreamRows = this.db
      .prepare(
        `SELECT * FROM lineage_edges
         WHERE source_dataset_id = ? AND source_version = ?
         ORDER BY target_dataset_id, target_path, edge_id`
      )
      .all(datasetId, version) as unknown as LineageRow[]
    return {
      upstream: upstreamRows.map(rowToEdge),
      downstream: downstreamRows.map(rowToEdge)
    }
  }

  registerDerivative(input: RegisterDerivativeInput): RegisteredDerivative {
    if (!input || typeof input !== 'object') {
      throw new LineageError('VALIDATION_ERROR', '衍生資料參數無效')
    }
    if (!isSafeId(input.derivativeId)) {
      throw new LineageError('INVALID_DERIVATIVE_ID', '無效的 derivativeId')
    }
    const source = input.source
    if (
      !source ||
      !isSafeId(source.datasetId) ||
      !isSafeId(source.version) ||
      !isSafeRelativePath(source.path)
    ) {
      throw new LineageError('INVALID_SOURCE', '來源 dataset/version/path 無效')
    }
    const sourceAbs = path.join(
      this.dataRoot,
      'raw',
      source.datasetId,
      source.version,
      ...source.path.split('/')
    )
    if (!existsSync(sourceAbs)) {
      throw new LineageError('SOURCE_FILE_MISSING', `找不到來源 RAW 檔案：${source.path}`)
    }
    const sourceStat = statSync(sourceAbs)
    if (!sourceStat.isFile()) {
      throw new LineageError('SOURCE_FILE_MISSING', `來源不是檔案：${source.path}`)
    }
    const sourceSha = sha256File(sourceAbs)

    // Cross-check against manifest source hash when available.
    try {
      const manifestPath = path.join(
        this.workspaceRoot,
        'datasets',
        'manifests',
        source.datasetId,
        `${source.version}.json`
      )
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          entries?: Array<{ path?: string; source_sha256?: string | null }>
          license?: { id?: string }
        }
        const entry = (manifest.entries ?? []).find((item) => item.path === source.path)
        if (entry?.source_sha256 && entry.source_sha256 !== sourceSha) {
          throw new LineageError(
            'SOURCE_HASH_MISMATCH',
            `來源檔案 hash 與 manifest 不符：${source.path}`
          )
        }
      }
    } catch (err) {
      if (err instanceof LineageError) throw err
    }

    let licenseId: string | null = null
    try {
      const manifestPath = path.join(
        this.workspaceRoot,
        'datasets',
        'manifests',
        source.datasetId,
        `${source.version}.json`
      )
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          license?: { id?: string }
        }
        if (typeof manifest.license?.id === 'string') licenseId = manifest.license.id
      }
    } catch {
      licenseId = null
    }

    if (
      !input.converter ||
      typeof input.converter.name !== 'string' ||
      input.converter.name.trim() === '' ||
      typeof input.converter.version !== 'string' ||
      input.converter.version.trim() === ''
    ) {
      throw new LineageError('INVALID_CONVERTER', 'converter name/version 為必填')
    }
    if (!Array.isArray(input.outputs) || input.outputs.length === 0) {
      throw new LineageError('INVALID_OUTPUTS', '衍生資料必須至少包含一個輸出檔案')
    }
    const seen = new Set<string>()
    for (const output of input.outputs) {
      if (!output || !isSafeRelativePath(output.path) || typeof output.text !== 'string') {
        throw new LineageError('UNSAFE_PATH', '衍生輸出路徑或內容無效')
      }
      if (seen.has(output.path)) {
        throw new LineageError('DUPLICATE_OUTPUT', `衍生輸出路徑重複：${output.path}`)
      }
      seen.add(output.path)
    }

    const manifestPath = path.join(this.derivativesManifestDir, `${input.derivativeId}.json`)
    if (existsSync(manifestPath)) {
      throw new LineageError('DERIVATIVE_EXISTS', `衍生資料已存在：${input.derivativeId}`)
    }
    const outputRoot = path.join(this.derivativesRoot, input.derivativeId)
    mkdirSync(outputRoot, { recursive: true })
    const createdAt = new Date().toISOString()
    const outputs: RegisteredDerivative['outputs'] = []
    for (const output of input.outputs) {
      const outAbs = path.join(outputRoot, ...output.path.split('/'))
      mkdirSync(path.dirname(outAbs), { recursive: true })
      const bytes = Buffer.from(output.text, 'utf8')
      writeFileSync(outAbs, bytes)
      outputs.push({
        path: output.path,
        sha256: sha256Text(output.text),
        sizeBytes: bytes.length,
        role: output.role ?? null
      })
    }
    const manifest: RegisteredDerivativeManifest = {
      schema_version: 1,
      derivative_id: input.derivativeId,
      created_at: createdAt,
      source: {
        dataset_id: source.datasetId,
        version: source.version,
        path: source.path,
        sha256: sourceSha,
        license_id: licenseId
      },
      converter: {
        name: input.converter.name.trim(),
        version: input.converter.version.trim(),
        options:
          input.converter.options && typeof input.converter.options === 'object'
            ? input.converter.options
            : null
      },
      outputs
    }
    mkdirSync(this.derivativesManifestDir, { recursive: true })
    const tmp = `${manifestPath}.tmp-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    renameSync(tmp, manifestPath)
    this.sync()
    const endpoint: LineageEndpoint & { licenseId: string | null } = {
      datasetId: source.datasetId,
      version: source.version,
      path: source.path,
      sha256: sourceSha,
      licenseId
    }
    return {
      derivativeId: input.derivativeId,
      manifestPath,
      source: endpoint,
      converter: manifest.converter,
      outputs,
      createdAt
    }
  }
}
