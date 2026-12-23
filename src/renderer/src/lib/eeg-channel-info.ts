const EEG_CHANNEL_MEANINGS: Record<string, string> = {
  Fp1: '左前額極（frontopolar）— 前額電極，常用於觀察眼動／眨眼等前額偽跡',
  Fp2: '右前額極（frontopolar）— 前額電極，常用於觀察眼動／眨眼等前額偽跡',
  F3: '左額（frontal）— 左側前額區，輔助觀察前額與運動相關訊號',
  Fz: '額中線（frontal midline）— 前額中線，輔助觀察前額與運動相關訊號',
  F4: '右額（frontal）— 右側前額區，輔助觀察前額與運動相關訊號',
  Fc1: '左額中央（frontocentral）— 左側運動區前緣',
  Fcz: '額中央中線（frontocentral midline）— 運動區前緣中線',
  Fc2: '右額中央（frontocentral）— 右側運動區前緣',
  Fc3: '左額中央（frontocentral）— 左側運動區前緣',
  Fc4: '右額中央（frontocentral）— 右側運動區前緣',
  C3: '左中央（central）— 左側運動皮質附近，常作為左手運動想像主要觀察通道',
  Cz: '中央中線（central midline）— 頭頂中央，輔助觀察雙側運動想像',
  C4: '右中央（central）— 右側運動皮質附近，常作為右手運動想像主要觀察通道',
  Cp3: '左中央頂（centroparietal）— 左側感覺運動區後緣',
  Cpz: '中央頂中線（centroparietal midline）— 感覺運動區後緣中線',
  Cp4: '右中央頂（centroparietal）— 右側感覺運動區後緣',
  P3: '左頂（parietal）— 左側頂葉區',
  Pz: '頂中線（parietal midline）— 頂葉中線',
  P4: '右頂（parietal）— 右側頂葉區',
  O1: '左枕（occipital）— 左側視覺皮質區',
  Oz: '枕中線（occipital midline）— 視覺皮質中線',
  O2: '右枕（occipital）— 右側視覺皮質區',
  T7: '左顳（temporal）— 左側顳葉區',
  T8: '右顳（temporal）— 右側顳葉區',
  P7: '左後顳（parietotemporal）— 左側後顳區',
  P8: '右後顳（parietotemporal）— 右側後顳區'
}

export function eegChannelMeaning(name: string): string {
  return EEG_CHANNEL_MEANINGS[name] ?? 'EEG 電極通道'
}

export function eegChannelTooltip(name: string, type?: string | null, unit?: string | null): string {
  const meaning = eegChannelMeaning(name)
  const meta = [type, unit].filter((value): value is string => typeof value === 'string' && value.trim() !== '').join(' · ')
  return meta ? `${name}：${meaning}（${meta}）` : `${name}：${meaning}`
}

export function eegChannelVisibilityTooltip(name: string, visible: boolean): string {
  const action = visible ? '目前顯示中；點擊可隱藏此通道波形' : '目前隱藏中；點擊可顯示此通道波形'
  return `${name}：${eegChannelMeaning(name)}。${action}`
}
