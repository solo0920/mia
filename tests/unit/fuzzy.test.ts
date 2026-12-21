import { describe, expect, it } from 'vitest'
import { fuzzyMatch, fuzzyScore } from '../../src/shared/fuzzy'

describe('fuzzy matching', () => {
  it('matches substrings, prefixes and subsequences deterministically', () => {
    expect(fuzzyMatch('s001', 'PhysioNet EEGMMIDB S001')?.score).toBeGreaterThan(0)
    const prefix = fuzzyMatch('eeg', 'EEGMMIDB')?.score ?? 0
    const subsequence = fuzzyMatch('eeg', 'xExEyG')?.score ?? 0
    expect(prefix).toBeGreaterThan(subsequence)
    expect(fuzzyMatch('zzz', 'EEGMMIDB')).toBeNull()
    expect(fuzzyMatch('   ', 'anything')).toEqual({ score: 0, normalizedQuery: '' })
  })

  it('requires every whitespace-separated term across weighted fields', () => {
    const fields = [
      { text: 'PhysioNet EEGMMIDB', weight: 1 },
      { text: 'S001R04.edf', weight: 1.2 }
    ]
    expect(fuzzyScore('physio s001r04', fields)).not.toBeNull()
    expect(fuzzyScore('physio s999', fields)).toBeNull()
    expect(fuzzyScore('  ', fields)).toBe(0)
  })
})
