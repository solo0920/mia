export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

/** Parse a lenient semver string (`v` prefix, 1–3 numeric parts, optional pre-release/build). */
export function parseVersion(input: string): ParsedVersion | null {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (value === '') return null
  if (value.startsWith('v') || value.startsWith('V')) value = value.slice(1)
  // Build metadata is ignored for precedence.
  const plus = value.indexOf('+')
  if (plus !== -1) value = value.slice(0, plus)
  if (value === '') return null
  const dash = value.indexOf('-')
  const core = dash === -1 ? value : value.slice(0, dash)
  const preText = dash === -1 ? '' : value.slice(dash + 1)
  if (dash !== -1 && preText === '') return null
  const parts = core.split('.')
  if (parts.length < 1 || parts.length > 3) return null
  const numbers: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const parsed = Number(part)
    if (!Number.isSafeInteger(parsed)) return null
    numbers.push(parsed)
  }
  const prerelease = preText === '' ? [] : preText.split('.')
  if (prerelease.some((id) => id === '')) return null
  return {
    major: numbers[0] ?? 0,
    minor: numbers[1] ?? 0,
    patch: numbers[2] ?? 0,
    prerelease
  }
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  // A version without pre-release has higher precedence than one with it.
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)
    if (leftNumeric && rightNumeric) {
      const diff = Number(left) - Number(right)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (leftNumeric && !rightNumeric) {
      return -1
    } else if (!leftNumeric && rightNumeric) {
      return 1
    } else if (left !== right) {
      return left < right ? -1 : 1
    }
  }
  return 0
}

/**
 * Compare two semver strings. Returns >0 when `a` is newer than `b`, 0 when
 * equal, <0 when older. Throws on invalid versions.
 */
export function compareVersions(a: string, b: string): number {
  const parsedA = parseVersion(a)
  if (!parsedA) throw new Error(`版本格式無效：${String(a)}`)
  const parsedB = parseVersion(b)
  if (!parsedB) throw new Error(`版本格式無效：${String(b)}`)
  if (parsedA.major !== parsedB.major) return parsedA.major > parsedB.major ? 1 : -1
  if (parsedA.minor !== parsedB.minor) return parsedA.minor > parsedB.minor ? 1 : -1
  if (parsedA.patch !== parsedB.patch) return parsedA.patch > parsedB.patch ? 1 : -1
  return comparePrerelease(parsedA.prerelease, parsedB.prerelease)
}

export function isNewerVersion(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0
}
