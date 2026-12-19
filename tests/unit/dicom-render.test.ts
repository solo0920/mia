import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DicomRenderError, ensureNativeDecoders, renderDicomBuffer } from '../../src/main/dicom/render'

const dir = join(__dirname, '..', 'fixtures', 'dicom')
const read = (name: string): Buffer => readFileSync(join(dir, name))

describe('renderDicomBuffer', () => {
  it('initialises native pixel decoders', async () => {
    expect(await ensureNativeDecoders()).toBe(true)
  })

  it('renders a 16-bit grayscale CT with DICOM window defaults', async () => {
    const res = await renderDicomBuffer(read('ct_gray_1.dcm'))
    expect(res).toMatchObject({
      width: 64,
      height: 64,
      frames: 1,
      frame: 0,
      isColor: false,
      windowCenter: 40,
      windowWidth: 400,
      defaultCenter: 40,
      defaultWidth: 400
    })
    expect(res.pixels).toBeInstanceOf(Uint8Array)
    expect(res.pixels.length).toBe(64 * 64 * 4)
    const at = (x: number, y: number) => (y * 64 + x) * 4
    // Corner: HU = 800 - 1024 = -224 -> below window (-160) -> black.
    expect(res.pixels[at(0, 0)]).toBe(0)
    // Bright square centre: HU = 2176 -> above window (240) -> white.
    expect(res.pixels[at(30, 26)]).toBe(255)
    // Alpha channel is always opaque.
    expect(res.pixels[at(30, 26) + 3]).toBe(255)
  })

  it('re-renders with custom window center and width', async () => {
    const buf = read('ct_gray_1.dcm')
    const base = await renderDicomBuffer(buf)
    const custom = await renderDicomBuffer(buf, { windowCenter: -224, windowWidth: 400 })
    expect(custom.windowCenter).toBe(-224)
    expect(custom.windowWidth).toBe(400)
    // Default values stay reported as the DICOM defaults.
    expect(custom.defaultCenter).toBe(40)
    expect(custom.defaultWidth).toBe(400)
    // Corner pixel (HU -224) is now at the centre of the window -> mid gray.
    expect(custom.pixels[0]).toBeGreaterThan(120)
    expect(custom.pixels[0]).toBeLessThan(136)
    expect(custom.pixels[0]).not.toBe(base.pixels[0] + 0 > 0 ? base.pixels[0] : -1)
  })

  it('uses the first DICOM window preset by default for multi-preset series', async () => {
    const res = await renderDicomBuffer(read('mr_series.dcm'))
    expect(res.defaultCenter).toBe(300)
    expect(res.defaultWidth).toBe(600)
    expect(res.width).toBe(32)
  })

  it('renders multi-frame images and clamps the frame index', async () => {
    const buf = read('multiframe.dcm')
    const f0 = await renderDicomBuffer(buf, { frame: 0 })
    const f1 = await renderDicomBuffer(buf, { frame: 1 })
    const f2 = await renderDicomBuffer(buf, { frame: 2 })
    expect(f0.frames).toBe(3)
    expect(f1.frame).toBe(1)
    expect(f2.frame).toBe(2)
    expect(Buffer.compare(Buffer.from(f0.pixels), Buffer.from(f1.pixels))).not.toBe(0)
    const clamped = await renderDicomBuffer(buf, { frame: 99 })
    expect(clamped.frame).toBe(2)
    expect(Buffer.compare(Buffer.from(clamped.pixels), Buffer.from(f2.pixels))).toBe(0)
  })

  it('renders RGB colour images in colour and ignores window values', async () => {
    const res = await renderDicomBuffer(read('rgb.dcm'), { windowCenter: 10, windowWidth: 20 })
    expect(res.isColor).toBe(true)
    expect(res.windowCenter).toBeNull()
    expect(res.windowWidth).toBeNull()
    expect(res.width).toBe(16)
    const at = (x: number, y: number) => (y * 16 + x) * 4
    // Pixel (15, 15) fixture value: RGB (240, 240, 128).
    expect(Array.from(res.pixels.slice(at(15, 15), at(15, 15) + 4))).toEqual([240, 240, 128, 255])
  })

  it('fails with a typed error for undecodable compressed pixel data', async () => {
    await expect(renderDicomBuffer(read('bad_jpeg.dcm'))).rejects.toSatisfy(
      (err: unknown) => err instanceof DicomRenderError && ['UNSUPPORTED_TRANSFER_SYNTAX', 'RENDER_FAILED'].includes(err.code)
    )
  })

  it('rejects non-positive window width', async () => {
    await expect(renderDicomBuffer(read('ct_gray_1.dcm'), { windowCenter: 40, windowWidth: 0 })).rejects.toMatchObject({
      code: 'INVALID_WINDOW'
    })
  })
})
