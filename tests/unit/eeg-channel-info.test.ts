import { describe, expect, it } from 'vitest'
import {
  eegChannelMeaning,
  eegChannelTooltip,
  eegChannelVisibilityTooltip
} from '../../src/renderer/src/lib/eeg-channel-info'

describe('EEG channel tooltip helpers', () => {
  it('describes canonical 10-20 channels and falls back for unknown names', () => {
    expect(eegChannelMeaning('Cz')).toContain('中央中線')
    expect(eegChannelMeaning('C3')).toContain('左中央')
    expect(eegChannelMeaning('Fp1')).toContain('左前額極')
    expect(eegChannelMeaning('X9')).toBe('EEG 電極通道')
  })

  it('includes channel type and unit metadata when available', () => {
    expect(eegChannelTooltip('Cz', 'eeg', 'µV')).toBe(
      'Cz：中央中線（central midline）— 頭頂中央，輔助觀察雙側運動想像（eeg · µV）'
    )
    expect(eegChannelTooltip('Cz')).toBe(
      'Cz：中央中線（central midline）— 頭頂中央，輔助觀察雙側運動想像'
    )
  })

  it('explains the visibility toggle state', () => {
    expect(eegChannelVisibilityTooltip('C3', true)).toContain('目前顯示中')
    expect(eegChannelVisibilityTooltip('C3', false)).toContain('目前隱藏中')
  })
})
