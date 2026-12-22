import type { DicomRenderResult } from '../../../shared/types'

export interface FitSize {
  width: number
  height: number
}

/**
 * Largest box preserving the image aspect ratio, scaled up or down to fit the
 * available area. Returns null when either side is missing/invalid.
 */
export function fitDicomToBox(
  imageWidth: number,
  imageHeight: number,
  boxWidth: number,
  boxHeight: number
): FitSize | null {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    !Number.isFinite(boxWidth) ||
    !Number.isFinite(boxHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    boxWidth <= 0 ||
    boxHeight <= 0
  ) {
    return null
  }
  const scale = Math.min(boxWidth / imageWidth, boxHeight / imageHeight)
  return {
    width: Math.max(1, Math.floor(imageWidth * scale)),
    height: Math.max(1, Math.floor(imageHeight * scale))
  }
}

/**
 * Copy rendered RGBA pixels from the main process result onto a canvas. The
 * canvas backing store matches the image's intrinsic dimensions, so CSS can
 * scale it with preserved aspect ratio and centering.
 */
export function drawDicomResult(canvas: HTMLCanvasElement, result: DicomRenderResult): boolean {
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    return false
  }
  if (!ctx) return false
  try {
    canvas.width = result.width
    canvas.height = result.height
    const expected = result.width * result.height * 4
    const bytes = new Uint8ClampedArray(expected)
    bytes.set(result.pixels.subarray(0, Math.min(result.pixels.length, expected)))
    if (typeof ctx.createImageData === 'function') {
      const imageData = ctx.createImageData(result.width, result.height)
      imageData.data.set(bytes)
      ctx.putImageData(imageData, 0, 0)
    } else if (typeof ImageData !== 'undefined') {
      ctx.putImageData(new ImageData(bytes, result.width, result.height), 0, 0)
    } else {
      return false
    }
    return true
  } catch {
    return false
  }
}
