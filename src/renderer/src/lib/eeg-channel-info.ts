interface ChannelPrefixInfo {
  zh: string
  en: string
}

const CHANNEL_PREFIXES: Record<string, ChannelPrefixInfo> = {
  FP: { zh: '前額極', en: 'frontopolar' },
  AF: { zh: '前額前區', en: 'anterior frontal' },
  F: { zh: '額葉', en: 'frontal' },
  FC: { zh: '額中央', en: 'frontocentral' },
  FT: { zh: '額顳', en: 'frontotemporal' },
  C: { zh: '中央', en: 'central' },
  CP: { zh: '中央頂', en: 'centroparietal' },
  TP: { zh: '顳頂', en: 'temporoparietal' },
  P: { zh: '頂葉', en: 'parietal' },
  PO: { zh: '頂枕', en: 'parieto-occipital' },
  O: { zh: '枕葉', en: 'occipital' },
  T: { zh: '顳葉', en: 'temporal' }
}

const SPECIAL_CHANNEL_NOTES: Record<string, string> = {
  FP1: '前額電極，常用於觀察眼動／眨眼等前額偽跡',
  FP2: '前額電極，常用於觀察眼動／眨眼等前額偽跡',
  C3: '左側運動皮質附近，常作為 T1 左手運動想像主要觀察通道',
  CZ: '頭頂中央，輔助觀察雙側運動想像',
  C4: '右側運動皮質附近，常作為 T2 右手運動想像主要觀察通道'
}

function normalizePrefix(raw: string): string {
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase()
}

function distanceLabel(num: number): string {
  if (num <= 2) return '靠近中線'
  if (num <= 4) return '距中線中等'
  return '距中線較外側'
}

function normalizeChannelName(name: string): string {
  // EDF channel labels are often padded with trailing dots (e.g. "C6..", "Cp5.").
  return name.trim().replace(/\.+$/g, '').trim()
}

function parseChannelCode(name: string): { prefix: string; suffix: string } | null {
  const match = normalizeChannelName(name).match(/^([A-Za-z]+)(z|\d+)$/i)
  if (!match) return null
  return { prefix: normalizePrefix(match[1] ?? ''), suffix: (match[2] ?? '').toLowerCase() }
}

export function eegChannelMeaning(name: string): string {
  const normalized = normalizeChannelName(name)
  const special = SPECIAL_CHANNEL_NOTES[normalized.toUpperCase()]
  const parsed = parseChannelCode(normalized)
  if (!parsed) return special ?? 'EEG 電極通道'
  const info = CHANNEL_PREFIXES[parsed.prefix.toUpperCase()]
  if (!info) return special ?? 'EEG 電極通道'
  const suffix = parsed.suffix
  if (suffix === 'z') {
    const base = `${info.zh}中線（${info.en} midline）— 位於頭部中線；代號 ${parsed.prefix} = ${info.zh}區、z = 中線`
    return special ? `${base}；${special}` : base
  }
  const number = Number(suffix)
  const side = number % 2 === 1 ? '左半球' : '右半球'
  const sideZh = number % 2 === 1 ? '左' : '右'
  const parity = number % 2 === 1 ? '奇數' : '偶數'
  const base =
    `${sideZh}${info.zh}（${info.en}）第 ${number} 號電極 — 位於${side}、${distanceLabel(number)}；` +
    `代號 ${parsed.prefix} = ${info.zh}區、${parity} = ${side}、數字越大越偏外側`
  return special ? `${base}；${special}` : base
}

export function eegChannelTooltip(name: string, type?: string | null, unit?: string | null): string {
  const meaning = eegChannelMeaning(name)
  const meta = [type, unit]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .join(' · ')
  return meta ? `${name}：${meaning}（${meta}）` : `${name}：${meaning}`
}

export function eegChannelVisibilityTooltip(name: string, visible: boolean): string {
  const action = visible ? '目前顯示中；點擊可隱藏此通道波形' : '目前隱藏中；點擊可顯示此通道波形'
  return `${name}：${eegChannelMeaning(name)}。${action}`
}
