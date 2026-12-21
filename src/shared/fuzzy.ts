/** Small deterministic fuzzy matcher used by Library search (no external deps). */

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

export interface FuzzyMatch {
  score: number
  normalizedQuery: string
}

export function fuzzyMatch(query: string, rawText: string): FuzzyMatch | null {
  const q = normalize(query)
  if (q === '') return { score: 0, normalizedQuery: '' }
  const text = normalize(rawText)
  if (text === '') return null

  const exactIndex = text.indexOf(q)
  if (exactIndex >= 0) {
    const base = exactIndex === 0 ? 1000 : 800
    return { score: base + q.length * 12 - Math.min(exactIndex, 80), normalizedQuery: q }
  }

  let cursor = 0
  let first = -1
  let last = -1
  let contiguous = 0
  let bestRun = 0
  for (const char of q) {
    if (char === ' ') {
      contiguous = 0
      continue
    }
    const found = text.indexOf(char, cursor)
    if (found < 0) return null
    if (first < 0) first = found
    if (found === last + 1) {
      contiguous += 1
      bestRun = Math.max(bestRun, contiguous)
    } else {
      contiguous = 0
    }
    last = found
    cursor = found + 1
  }
  const span = Math.max(1, last - first + 1)
  const density = q.replace(/\s+/g, '').length / span
  const score = 420 + density * 240 + bestRun * 18 - Math.min(first, 60)
  return { score, normalizedQuery: q }
}

/** Match all whitespace-separated terms against the weighted fields. */
export function fuzzyScore(query: string, fields: Array<{ text: string; weight?: number }>): number | null {
  const terms = normalize(query).split(' ').filter(Boolean)
  if (terms.length === 0) return 0
  let total = 0
  for (const term of terms) {
    let best: number | null = null
    for (const field of fields) {
      const match = fuzzyMatch(term, field.text)
      if (!match) continue
      const weighted = match.score * (field.weight ?? 1)
      if (best === null || weighted > best) best = weighted
    }
    if (best === null) return null
    total += best
  }
  return total
}
