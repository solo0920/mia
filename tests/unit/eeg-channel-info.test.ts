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

  it('explains the channel code prefix, hemisphere parity and lateral distance', () => {
    const fc5 = eegChannelMeaning('Fc5')
    const fc3 = eegChannelMeaning('Fc3')
    const fcz = eegChannelMeaning('Fcz')
    const c5 = eegChannelMeaning('C5')
    expect(fc5).toContain('左額中央（frontocentral）第 5 號電極')
    expect(fc5).toContain('位於左半球、距中線較外側')
    expect(fc5).toContain('代號 Fc = 額中央區、奇數 = 左半球、數字越大越偏外側')
    expect(fc3).toContain('第 3 號電極')
    expect(fc3).toContain('距中線中等')
    expect(fcz).toContain('額中央中線（frontocentral midline）')
    expect(fcz).toContain('代號 Fc = 額中央區、z = 中線')
    expect(c5).toContain('左中央（central）第 5 號電極')
    expect(new Set([fc5, fc3, fcz, c5]).size).toBe(4)
  })

  it('handles EDF channel labels with trailing dots', () => {
    expect(eegChannelMeaning('C6..')).toContain('右中央（central）第 6 號電極')
    expect(eegChannelMeaning('C6..')).toContain('偶數 = 右半球')
    expect(eegChannelMeaning('Cp5.')).toContain('左中央頂（centroparietal）第 5 號電極')
    expect(eegChannelMeaning('Cp3.')).toContain('左中央頂（centroparietal）第 3 號電極')
    expect(eegChannelMeaning('Fp1.')).toContain('左前額極（frontopolar）第 1 號電極')
    expect(eegChannelMeaning('Fp1.')).toContain('前額電極，常用於觀察眼動／眨眼等前額偽跡')
  })

  it('includes channel type and unit metadata when available', () => {
    expect(eegChannelTooltip('Cz', 'eeg', 'µV')).toBe(
      'Cz：中央中線（central midline）— 位於頭部中線；代號 C = 中央區、z = 中線；頭頂中央，輔助觀察雙側運動想像（eeg · µV）'
    )
    expect(eegChannelTooltip('Cz')).toBe(
      'Cz：中央中線（central midline）— 位於頭部中線；代號 C = 中央區、z = 中線；頭頂中央，輔助觀察雙側運動想像'
    )
  })

  it('explains the visibility toggle state', () => {
    expect(eegChannelVisibilityTooltip('C3', true)).toContain('目前顯示中')
    expect(eegChannelVisibilityTooltip('C3', false)).toContain('目前隱藏中')
  })
})
