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

function pngSize(path: string): { width: number; height: number } {
  const buffer = readFileSync(path)
  expect(buffer.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

describe('macOS DMG installer layout', () => {
  it('uses a 540x300 background that reduces top whitespace', () => {
    expect(pngSize(join(ROOT, 'build', 'background.png'))).toEqual({ width: 540, height: 300 })
  })

  it('centers the app icon and Applications link symmetrically', () => {
    const config = parseYaml(readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8')) as BuilderConfig
    const contents = config.dmg?.contents ?? []
    expect(contents).toHaveLength(2)
    expect(contents[0]).toMatchObject({ x: 130, y: 143, type: 'file' })
    expect(contents[1]).toMatchObject({ x: 410, y: 143, type: 'link', path: '/Applications' })

    const [app, applications] = contents
    expect(app!.x + applications!.x).toBe(540)
    expect(app!.y).toBe(applications!.y)
    // The visual block is the 80px icon plus ~20px label below its center.
    expect(Math.abs(app!.y + 10 - 150)).toBeLessThanOrEqual(5)
  })
})
