import { DicomImage, NativePixelDecoder, WindowLevel } from 'dcmjs-imaging'
import type { DicomRenderResult } from '../../shared/types'

export class DicomRenderError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'DicomRenderError'
  }
}

let nativeInitPromise: Promise<boolean> | null = null

/** Register the WebAssembly pixel decoders once. Returns true when available. */
export function ensureNativeDecoders(): Promise<boolean> {
  if (!nativeInitPromise) {
    nativeInitPromise = NativePixelDecoder.initializeAsync()
      .then(() => NativePixelDecoder.isInitialized())
      .catch(() => false)
  }
  return nativeInitPromise
}

export function resetNativeDecodersForTests(): void {
  nativeInitPromise = null
}

export interface RenderOptions {
  instanceId?: string
  frame?: number
  windowCenter?: number
  windowWidth?: number
}

function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
}

function toUint8Array(pixels: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (pixels instanceof Uint8Array) return new Uint8Array(pixels)
  if (ArrayBuffer.isView(pixels)) {
    return new Uint8Array(pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength) as ArrayBuffer)
  }
  return new Uint8Array((pixels as ArrayBuffer).slice(0))
}

function mapRenderError(err: unknown): DicomRenderError {
  if (err instanceof DicomRenderError) return err
  const message = err instanceof Error ? err.message : String(err)
  const lower = message.toLowerCase()
  if (lower.includes('transfer syntax') || lower.includes('not supported') || lower.includes('unsupported') || lower.includes('codec')) {
    return new DicomRenderError('UNSUPPORTED_TRANSFER_SYNTAX', `不支援的傳輸語法或無法解碼像素資料：${message}`)
  }
  if (lower.includes('pixel data') || lower.includes('pixeldata')) {
    return new DicomRenderError('NO_PIXEL_DATA', `此影像沒有可渲染的像素資料：${message}`)
  }
  return new DicomRenderError('RENDER_FAILED', `影像渲染失敗：${message}`)
}

/** Decode a DICOM Part-10 buffer and render one frame to RGBA pixels. */
export async function renderDicomBuffer(buffer: Buffer, options: RenderOptions = {}): Promise<DicomRenderResult> {
  await ensureNativeDecoders()
  let image: DicomImage
  try {
    image = new DicomImage(toArrayBuffer(buffer))
  } catch (err) {
    throw mapRenderError(err)
  }

  let totalFrames = 1
  try {
    const n = image.getNumberOfFrames()
    if (Number.isFinite(n) && n > 0) totalFrames = n
  } catch {
    totalFrames = 1
  }
  const requested = Number.isFinite(options.frame) ? Math.trunc(options.frame as number) : 0
  const frame = Math.min(Math.max(0, requested), totalFrames - 1)

  try {
    const base = image.render({ frame, calculateHistograms: false, renderOverlays: true })
    const isColor = !base.windowLevel
    const defaultCenter = base.windowLevel ? base.windowLevel.getLevel() : null
    const defaultWidth = base.windowLevel ? base.windowLevel.getWindow() : null

    let rendered = base
    let windowCenter: number | null = null
    let windowWidth: number | null = null

    if (!isColor) {
      const wantCenter = options.windowCenter ?? defaultCenter
      const wantWidth = options.windowWidth ?? defaultWidth
      if (wantWidth !== null && wantWidth <= 0) {
        throw new DicomRenderError('INVALID_WINDOW', '窗寬必須大於 0')
      }
      if (wantCenter !== null && wantWidth !== null) {
        if (wantCenter !== defaultCenter || wantWidth !== defaultWidth) {
          rendered = image.render({
            frame,
            calculateHistograms: false,
            renderOverlays: true,
            windowLevel: new WindowLevel(wantWidth, wantCenter)
          })
        }
        windowCenter = rendered.windowLevel ? rendered.windowLevel.getLevel() : wantCenter
        windowWidth = rendered.windowLevel ? rendered.windowLevel.getWindow() : wantWidth
      }
    }

    return {
      instanceId: options.instanceId ?? '',
      width: rendered.width,
      height: rendered.height,
      pixels: toUint8Array(rendered.pixels as ArrayBuffer),
      windowCenter,
      windowWidth,
      frame,
      frames: totalFrames,
      isColor,
      defaultCenter,
      defaultWidth
    }
  } catch (err) {
    throw mapRenderError(err)
  }
}
