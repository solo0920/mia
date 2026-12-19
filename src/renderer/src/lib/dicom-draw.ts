import type { DicomRenderResult } from '../../../shared/types'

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
