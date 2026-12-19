import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'

interface BuilderConfig {
  dmg?: {
    contents?: Array<{ x: number; y: number; type?: string; path?: string }>
  }
}

const ROOT = join(__dirname, '..', '..')

function pngInfo(path: string): { width: number; height: number; hasDpi: boolean } {
  const buffer = readFileSync(path)
  expect(buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    hasDpi: buffer.includes(Buffer.from('pHYs'))
  }
}

describe('macOS DMG installer layout', () => {
  it('uses a compact 540x220 background with DPI metadata', () => {
    expect(pngInfo(join(ROOT, 'build', 'background.png'))).toEqual({
      width: 540,
      height: 220,
      hasDpi: true
    })
  })

  it('moves icons up, halves the top whitespace and stays horizontally symmetric', () => {
    const config = parseYaml(readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')) as BuilderConfig
    const contents = config.dmg?.contents ?? []
    expect(contents).toHaveLength(2)
    expect(contents[0]).toMatchObject({ x: 130, y: 92, type: 'file' })
    expect(contents[1]).toMatchObject({ x: 410, y: 92, type: 'link', path: '/Applications' })

    const [app, applications] = contents
    expect(app!.x + applications!.x).toBe(540)
    expect(app!.y).toBe(applications!.y)
    // 80px icon => top edge at y - 40 = 52px (was 103px in 0.2.1).
    expect(app!.y - 40).toBe(52)
    expect(Math.abs(app!.y + 10 - 220 / 2)).toBeLessThanOrEqual(10)
  })
})
