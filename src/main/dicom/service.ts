import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type {
  DicomImportError,
  DicomImportResult,
  DicomInstanceMeta,
  DicomRenderRequest,
  DicomRenderResult,
  DicomWaveformEnvelopeRequest,
  DicomWaveformEnvelopeResult,
  DicomWaveformSummary
} from '../../shared/types'
import { MAX_IMPORT_FILES, MAX_SCAN_DEPTH, collectImportTargets, hasDicomMagic } from './import'
import { WaveformDecodeError } from './errors'
import { DicomParseError, parseDicomInstance } from './parse'
import { DicomRenderError, renderDicomBuffer } from './render'
import { queryWaveformEnvelopeFromBuffer } from './waveform'

export { MAX_IMPORT_FILES, MAX_SCAN_DEPTH }

export class DicomServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'DicomServiceError'
  }
}

interface StoredInstance {
  meta: DicomInstanceMeta
  buffer: Buffer
}

export interface ImportOptions {
  source?: 'local' | 'pacs'
  maxFiles?: number
  maxDepth?: number
  /** Override the generated instance id (used for PACS cached files). */
  instanceId?: string
}

/**
 * In-memory DICOM store: imports files/folders, keeps raw buffers for
 * re-rendering with custom window/level and exposes metadata lookup.
 */
export class DicomService {
  private readonly instances = new Map<string, StoredInstance>()

  importPaths(paths: string[], options: ImportOptions = {}): DicomImportResult {
    const scan = collectImportTargets(paths, {
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {})
    })
    const { files, directoryFiles, errors } = scan
    const imported: DicomInstanceMeta[] = []
    let scanned = 0
    for (const file of files) {
      let buffer: Buffer
      try {
        buffer = readFileSync(file)
      } catch (err) {
        scanned++
        errors.push({ path: file, message: `無法讀取檔案：${(err as Error).message}` })
        continue
      }
      if (directoryFiles.has(file) && !hasDicomMagic(buffer)) {
        // Non-DICOM files found while walking a folder are silently ignored.
        continue
      }
      scanned++
      if (buffer.length === 0) {
        errors.push({ path: file, message: '檔案是空的' })
        continue
      }
      try {
        const meta = this.importBuffer(buffer, { source: options.source ?? 'local', sourcePath: file, instanceId: options.instanceId })
        imported.push(meta)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        errors.push({ path: file, message })
      }
    }
    return { imported, errors, scanned }
  }

  /** Parse and store a DICOM buffer (from disk or from a PACS transfer). */
  importBuffer(buffer: Buffer, options: ImportOptions & { sourcePath?: string } = {}): DicomInstanceMeta {
    const source = options.source ?? 'local'
    const sourcePath = options.sourcePath
    const temporaryId = options.instanceId ?? (sourcePath ? `pending:${sourcePath}` : randomUUID())
    let firstPass: DicomInstanceMeta
    try {
      firstPass = parseDicomInstance(buffer, {
        instanceId: temporaryId,
        source,
        ...(sourcePath ? { sourcePath } : {})
      })
    } catch (err) {
      if (err instanceof DicomParseError) throw err
      throw new DicomParseError(err instanceof Error ? err.message : String(err))
    }
    const instanceId =
      options.instanceId ??
      createHash('sha1')
        .update(`${source}\0${sourcePath ?? ''}\0${firstPass.sopInstanceUid}`)
        .digest('hex')
        .slice(0, 16)
    const meta: DicomInstanceMeta = {
      ...firstPass,
      instanceId,
      contentSha256: createHash('sha256').update(buffer).digest('hex')
    }
    this.instances.set(instanceId, { meta, buffer })
    return structuredClone(meta)
  }

  getWaveformSummary(instanceId: string): DicomWaveformSummary {
    const entry = this.instances.get(instanceId)
    if (!entry) throw new DicomServiceError('INSTANCE_NOT_FOUND', `找不到 instance：${instanceId}`)
    if (!entry.meta.hasWaveformData || !entry.meta.waveform) {
      throw new DicomServiceError('NOT_WAVEFORM', '此 instance 不是 DICOM Waveform 物件')
    }
    return structuredClone(entry.meta.waveform)
  }

  queryWaveformEnvelope(request: DicomWaveformEnvelopeRequest): DicomWaveformEnvelopeResult {
    const entry = this.instances.get(request.instanceId)
    if (!entry) throw new DicomServiceError('INSTANCE_NOT_FOUND', `找不到 instance：${request.instanceId}`)
    if (!entry.meta.hasWaveformData) {
      throw new DicomServiceError('NOT_WAVEFORM', '此 instance 不是 DICOM Waveform 物件')
    }
    try {
      return queryWaveformEnvelopeFromBuffer(entry.buffer, request)
    } catch (err) {
      if (err instanceof WaveformDecodeError) {
        throw new DicomServiceError(err.code, err.message)
      }
      throw new DicomServiceError(
        'WAVEFORM_DECODE_FAILED',
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  getMeta(instanceId: string): DicomInstanceMeta {
    const entry = this.instances.get(instanceId)
    if (!entry) throw new DicomServiceError('INSTANCE_NOT_FOUND', `找不到 instance：${instanceId}`)
    return structuredClone(entry.meta)
  }

  has(instanceId: string): boolean {
    return this.instances.has(instanceId)
  }

  get size(): number {
    return this.instances.size
  }

  listMeta(): DicomInstanceMeta[] {
    return [...this.instances.values()].map((entry) => structuredClone(entry.meta))
  }

  async render(request: DicomRenderRequest): Promise<DicomRenderResult> {
    const entry = this.instances.get(request.instanceId)
    if (!entry) throw new DicomServiceError('INSTANCE_NOT_FOUND', `找不到 instance：${request.instanceId}`)
    if (entry.meta.hasWaveformData) {
      throw new DicomRenderError(
        'WAVEFORM_METADATA_ONLY',
        '此 instance 是 DICOM Waveform；第一階段僅顯示中繼資料，原生波形檢視將於後續版本提供。'
      )
    }
    if (!entry.meta.hasPixelData) {
      throw new DicomRenderError('NO_PIXEL_DATA', '此 instance 沒有像素資料（例如結構化報告），僅能檢視中繼資料。')
    }
    try {
      return await renderDicomBuffer(entry.buffer, {
        instanceId: request.instanceId,
        frame: request.frame,
        windowCenter: request.windowCenter,
        windowWidth: request.windowWidth
      })
    } catch (err) {
      if (err instanceof DicomRenderError || err instanceof DicomServiceError) throw err
      throw new DicomRenderError('RENDER_FAILED', err instanceof Error ? err.message : String(err))
    }
  }
}

export function suggestImportLabel(paths: string[]): string {
  if (paths.length === 1) return basename(paths[0]) || paths[0]
  return `${basename(paths[0]) || paths[0]} 等 ${paths.length} 項`
}
