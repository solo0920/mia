import { describe, expect, it } from 'vitest'
import { fitDicomToBox } from '../../src/renderer/src/lib/dicom-draw'

describe('fitDicomToBox', () => {
  it('scales a small image up to fit the available area while keeping aspect ratio', () => {
    expect(fitDicomToBox(64, 64, 900, 700)).toEqual({ width: 700, height: 700 })
  })

  it('scales a large image down and preserves a wide aspect ratio', () => {
    expect(fitDicomToBox(512, 256, 900, 700)).toEqual({ width: 900, height: 450 })
    expect(fitDicomToBox(1024, 1024, 400, 300)).toEqual({ width: 300, height: 300 })
  })

  it('handles tall images using the height constraint', () => {
    expect(fitDicomToBox(100, 400, 900, 600)).toEqual({ width: 150, height: 600 })
  })

  it('returns null for invalid dimensions', () => {
    expect(fitDicomToBox(0, 64, 900, 700)).toBeNull()
    expect(fitDicomToBox(64, 64, 0, 700)).toBeNull()
    expect(fitDicomToBox(64, 64, Number.NaN, 700)).toBeNull()
  })
})
