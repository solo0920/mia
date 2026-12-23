import type { PyTorchApiUsage, PyTorchCodeBlock, PyTorchDocLink } from './types'

export const PYTORCH_ANALYZER_VERSION = '1.1.0'

type BlockKind = PyTorchCodeBlock['kind']
type BlockCategory = PyTorchCodeBlock['category']

interface BlockDraft {
  id: string
  parentId: string | null
  kind: BlockKind
  name: string
  title: string
  lineStart: number
  lineEnd: number
  depth: number
  category: BlockCategory
  summary: string
  purpose: string
  design: string
  apis: string[]
  watches: string[]
  snippet: string
}

interface Container {
  id: string
  kind: BlockKind
  name: string
  indent: number
  className: string | null
}

export interface AnalyzerResult {
  analyzerVersion: string
  blocks: PyTorchCodeBlock[]
  lineToBlockId: Array<string | null>
  apiUsage: PyTorchApiUsage[]
  warnings: string[]
  lineCount: number
}

interface ApiSpec {
  pattern: RegExp
  name: string
  note: string
}

const API_SPECS: ApiSpec[] = [
  { pattern: /\bnn\.Conv2d\b/g, name: 'nn.Conv2d', note: '二維卷積：抽取時間／空間特徵，常設定 groups 作深度卷積。' },
  { pattern: /\bnn\.Conv1d\b/g, name: 'nn.Conv1d', note: '一維卷積：常用於時間序列特徵抽取。' },
  { pattern: /\bnn\.BatchNorm2d\b/g, name: 'nn.BatchNorm2d', note: '批次正規化：穩定各特徵圖分布並加速收斂。' },
  { pattern: /\bnn\.BatchNorm1d\b/g, name: 'nn.BatchNorm1d', note: '一維批次正規化：常用於序列或全連接特徵。' },
  { pattern: /\bnn\.LayerNorm\b/g, name: 'nn.LayerNorm', note: '層正規化：在小批次或序列模型穩定表徵。' },
  { pattern: /\bnn\.Sequential\b/g, name: 'nn.Sequential', note: '順序容器：把多個子層封裝成可命名、可序列化的特徵區塊。' },
  { pattern: /\bnn\.ModuleList\b/g, name: 'nn.ModuleList', note: '模組清單：註冊可迭代的子層讓 PyTorch 追蹤參數。' },
  { pattern: /\bnn\.Linear\b/g, name: 'nn.Linear', note: '全連接層：將特徵維度映射到類別 logits。' },
  { pattern: /\bnn\.ELU\b/g, name: 'nn.ELU', note: 'ELU 激活函數：保留負值平滑輸出，改善梯度流。' },
  { pattern: /\bnn\.ReLU\b/g, name: 'nn.ReLU', note: 'ReLU 激活函數：加入非線性、計算簡單。' },
  { pattern: /\bnn\.GELU\b/g, name: 'nn.GELU', note: 'GELU 激活函數：平滑非線性，常用於 Transformer。' },
  { pattern: /\bnn\.AvgPool2d\b/g, name: 'nn.AvgPool2d', note: '平均池化：降低時間或空間解析度、壓縮序列長度。' },
  { pattern: /\bnn\.MaxPool2d\b/g, name: 'nn.MaxPool2d', note: '最大池化：保留局部最強訊號並降採樣。' },
  { pattern: /\bnn\.AdaptiveAvgPool2d\b/g, name: 'nn.AdaptiveAvgPool2d', note: '自適應平均池化：輸出固定尺寸，降低對輸入長度的敏感度。' },
  { pattern: /\bnn\.Dropout\b/g, name: 'nn.Dropout', note: '隨機失活：訓練時正則化，推論時由 model.eval() 停用。' },
  { pattern: /\bnn\.Flatten\b/g, name: 'nn.Flatten', note: '展平多維特徵，準備送入分類頭。' },
  { pattern: /\bnn\.CrossEntropyLoss\b/g, name: 'nn.CrossEntropyLoss', note: '交叉熵損失：接受 logits 與整數類別標籤。' },
  { pattern: /\btorch\.optim\.AdamW\b/g, name: 'torch.optim.AdamW', note: 'AdamW 優化器：權重衰減與梯度更新解耦。' },
  { pattern: /\btorch\.optim\.Adam\b/g, name: 'torch.optim.Adam', note: 'Adam 優化器：自適應學習率更新參數。' },
  { pattern: /\btorch\.optim\.SGD\b/g, name: 'torch.optim.SGD', note: 'SGD 優化器：隨機梯度下降，可搭配動量。' },
  { pattern: /\btorch\.nn\.functional\b|\bnn\.functional\b/g, name: 'torch.nn.functional', note: '函數式 PyTorch API：無狀態操作（如 F.relu、F.pad）。' },
  { pattern: /\.flatten\s*\(/g, name: 'Tensor.flatten', note: 'Tensor.flatten：攤平指定維度，連結卷積特徵與分類頭。' },
  { pattern: /\.view\s*\(/g, name: 'Tensor.view', note: 'Tensor.view：重塑張量形狀（需記憶體連續）。' },
  { pattern: /\.reshape\s*\(/g, name: 'Tensor.reshape', note: 'Tensor.reshape：重塑張量形狀，必要時複製資料。' },
  { pattern: /torch\.cat\s*\(/g, name: 'torch.cat', note: '張量拼接：合併多個特徵或分支輸出。' },
  { pattern: /torch\.softmax\s*\(|\bF\.softmax\s*\(/g, name: 'softmax', note: 'Softmax：將 logits 轉為類別機率分布。' },
  { pattern: /torch\.randn\s*\(/g, name: 'torch.randn', note: '產生常態分布隨機張量（測試或初始化用）。' },
  { pattern: /torch\.zeros\s*\(/g, name: 'torch.zeros', note: '產生全零張量。' },
  { pattern: /torch\.no_grad\s*\(/g, name: 'torch.no_grad', note: '停用梯度追蹤：推論與評估時節省記憶體與計算。' },
  { pattern: /\.argmax\s*\(/g, name: 'Tensor.argmax', note: '取最大值索引：分類預測類別。' },
  { pattern: /\.backward\s*\(/g, name: 'Tensor.backward', note: '反向傳播：由損失計算各參數梯度。' },
]

const API_DOC_URLS: Record<string, string> = {
  'nn.Conv2d': 'https://pytorch.org/docs/stable/generated/torch.nn.Conv2d.html',
  'nn.Conv1d': 'https://pytorch.org/docs/stable/generated/torch.nn.Conv1d.html',
  'nn.BatchNorm2d': 'https://pytorch.org/docs/stable/generated/torch.nn.BatchNorm2d.html',
  'nn.BatchNorm1d': 'https://pytorch.org/docs/stable/generated/torch.nn.BatchNorm1d.html',
  'nn.LayerNorm': 'https://pytorch.org/docs/stable/generated/torch.nn.LayerNorm.html',
  'nn.Sequential': 'https://pytorch.org/docs/stable/generated/torch.nn.Sequential.html',
  'nn.ModuleList': 'https://pytorch.org/docs/stable/generated/torch.nn.ModuleList.html',
  'nn.Linear': 'https://pytorch.org/docs/stable/generated/torch.nn.Linear.html',
  'nn.ELU': 'https://pytorch.org/docs/stable/generated/torch.nn.ELU.html',
  'nn.ReLU': 'https://pytorch.org/docs/stable/generated/torch.nn.ReLU.html',
  'nn.GELU': 'https://pytorch.org/docs/stable/generated/torch.nn.GELU.html',
  'nn.AvgPool2d': 'https://pytorch.org/docs/stable/generated/torch.nn.AvgPool2d.html',
  'nn.MaxPool2d': 'https://pytorch.org/docs/stable/generated/torch.nn.MaxPool2d.html',
  'nn.AdaptiveAvgPool2d': 'https://pytorch.org/docs/stable/generated/torch.nn.AdaptiveAvgPool2d.html',
  'nn.Dropout': 'https://pytorch.org/docs/stable/generated/torch.nn.Dropout.html',
  'nn.Flatten': 'https://pytorch.org/docs/stable/generated/torch.nn.Flatten.html',
  'nn.CrossEntropyLoss': 'https://pytorch.org/docs/stable/generated/torch.nn.CrossEntropyLoss.html',
  'torch.optim.AdamW': 'https://pytorch.org/docs/stable/generated/torch.optim.AdamW.html',
  'torch.optim.Adam': 'https://pytorch.org/docs/stable/generated/torch.optim.Adam.html',
  'torch.optim.SGD': 'https://pytorch.org/docs/stable/generated/torch.optim.SGD.html',
  'torch.nn.functional': 'https://pytorch.org/docs/stable/nn.functional.html',
  'Tensor.flatten': 'https://pytorch.org/docs/stable/generated/torch.flatten.html',
  'Tensor.view': 'https://pytorch.org/docs/stable/generated/torch.Tensor.view.html',
  'Tensor.reshape': 'https://pytorch.org/docs/stable/generated/torch.Tensor.reshape.html',
  'torch.cat': 'https://pytorch.org/docs/stable/generated/torch.cat.html',
  'softmax': 'https://pytorch.org/docs/stable/generated/torch.nn.functional.softmax.html',
  'torch.randn': 'https://pytorch.org/docs/stable/generated/torch.randn.html',
  'torch.zeros': 'https://pytorch.org/docs/stable/generated/torch.zeros.html',
  'torch.no_grad': 'https://pytorch.org/docs/stable/generated/torch.no_grad.html',
  'Tensor.argmax': 'https://pytorch.org/docs/stable/generated/torch.argmax.html',
  'Tensor.backward': 'https://pytorch.org/docs/stable/generated/torch.Tensor.backward.html'
}

export function docsForPyTorchApis(apis: string[]): PyTorchDocLink[] {
  return apis
    .map((name) => ({ name, url: API_DOC_URLS[name] }))
    .filter((item): item is PyTorchDocLink => typeof item.url === 'string')
}

const PYTHON_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield'
])

const CONTROL_RE = /^(if|elif|else|for|async\s+for|while|with|async\s+with|try|except|finally)\b/

function indentWidth(line: string): number {
  let width = 0
  for (const ch of line) {
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4
    else break
  }
  return width
}

/** Strip a trailing Python comment while respecting quoted strings. */
function stripComment(line: string): string {
  let quote: string | null = null
  let triple = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (triple) {
        if (line.slice(i, i + 3) === quote.repeat(3)) {
          quote = null
          triple = false
          i += 2
        }
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '#') return line.slice(0, i)
    if (ch === '"' || ch === "'") {
      quote = ch
      triple = line.slice(i, i + 3) === ch.repeat(3)
      if (triple) i += 2
    }
  }
  return line
}

function scanBracketDelta(line: string, state: { tripleQuote: string | null; depth: number }): string {
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (state.tripleQuote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (line.slice(i, i + 3) === state.tripleQuote.repeat(3)) {
        state.tripleQuote = null
        i += 2
      }
      continue
    }
    if (quote) {
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '#') break
    if (ch === '"' || ch === "'") {
      if (line.slice(i, i + 3) === ch.repeat(3)) {
        state.tripleQuote = ch
        i += 2
      } else {
        quote = ch
      }
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') state.depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') state.depth = Math.max(0, state.depth - 1)
  }
  return line
}

/** Find the last physical line of a logical statement starting at `start`. */
function logicalStatementEnd(lines: string[], start: number): number {
  const state = { tripleQuote: null as string | null, depth: 0 }
  let index = start
  while (index < lines.length) {
    scanBracketDelta(lines[index]!, state)
    const trimmed = stripComment(lines[index]!).trimEnd()
    const continuation = trimmed.endsWith('\\')
    if (state.depth <= 0 && state.tripleQuote === null && !continuation) return index
    index += 1
  }
  return lines.length - 1
}

function detectApis(text: string): string[] {
  const found: string[] = []
  for (const spec of API_SPECS) {
    spec.pattern.lastIndex = 0
    if (spec.pattern.test(text)) found.push(spec.name)
  }
  return found
}

function countApis(source: string): PyTorchApiUsage[] {
  const usage: PyTorchApiUsage[] = []
  for (const spec of API_SPECS) {
    const matches = source.match(spec.pattern)
    if (matches && matches.length > 0) {
      usage.push({ name: spec.name, count: matches.length, note: spec.note })
    }
  }
  return usage
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)]
}

function compactSnippet(text: string, maxLength = 360): string {
  const compact = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, 8)
    .join(' ⏎ ')
  return compact.length > maxLength ? `${compact.slice(0, maxLength - 1)}…` : compact
}

function firstDocstringSentence(text: string): string | null {
  const match = text.trim().match(/^(?:"""|''')([\s\S]*?)(?:"""|''')/)
  if (!match) return null
  const sentence = match[1]!.trim().split('\n')[0]!.trim()
  return sentence === '' ? null : sentence
}

function methodNameFromHeader(header: string): string | null {
  const match = header.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/)
  return match?.[1] ?? null
}

function classInfoFromHeader(header: string): { name: string; bases: string } | null {
  const match = header.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?\s*:/)
  if (!match) return null
  return { name: match[1]!, bases: (match[2] ?? '').trim() }
}

function sequentialLayerChain(code: string): string[] {
  const layers: string[] = []
  const regex = /\bnn\.([A-Z][A-Za-z0-9]*)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(code)) !== null) {
    layers.push(match[1]!)
  }
  return layers
}

function describeLayers(code: string): string[] {
  const notes: string[] = []
  const has = (pattern: RegExp): boolean => pattern.test(code)
  if (has(/nn\.Conv2d\([^)]*\(\s*1\s*,\s*kernel_length\s*\)|nn\.Conv2d\([^)]*\(\s*1\s*,\s*\w*[Kk]ernel\w*\s*\)/)) {
    notes.push('時間卷積以 (1, kernel_length) 卷積核沿時間軸抽取頻率特徵，padding=(0, kernel_length // 2) 讓時間長度大致維持不變，bias=False 通常由後方 BatchNorm 吸收偏移。')
  }
  if (has(/nn\.Conv2d\([^)]*\(\s*channels\s*,\s*1\s*\)[^)]*groups\s*=\s*F1\b/)) {
    notes.push('深度卷積以 (channels, 1) 卷積核跨電極混合空間資訊，groups=F1 表示每個時間濾波器各自卷積，形成 EEGNet 的 depthwise spatial convolution 並大幅降低參數量。')
  }
  if (has(/\bnn\.Conv2d\([\s\S]*?\(\s*1\s*,\s*16\s*\)[\s\S]*?groups\s*=\s*F1\s*\*\s*D/)) {
    notes.push('第二階段深度卷積以 groups=F1 * D 在每個特徵圖上做時間卷積，再接 1×1 卷積混合通道，形成可分離卷積（separable convolution）。')
  }
  if (has(/nn\.BatchNorm2d/)) notes.push('BatchNorm2d 在卷積後正規化特徵分布，通常可省略卷積 bias 並提升訓練穩定性。')
  if (has(/nn\.ELU/)) notes.push('ELU 提供平滑非線性；相較 ReLU 對負值保留梯度。')
  if (has(/nn\.AvgPool2d\(\s*\(?1,\s*4\)?\s*\)/)) notes.push('AvgPool2d((1, 4)) 將時間解析度降為 1/4，降低後續運算量。')
  if (has(/nn\.AvgPool2d\(\s*\(?1,\s*8\)?\s*\)/)) notes.push('AvgPool2d((1, 8)) 再將時間解析度降為 1/8，累積總降採樣倍率為 32。')
  if (has(/nn\.AvgPool2d\(\s*\(?1,\s*16\)?\s*\)/)) notes.push('AvgPool2d((1, 16)) 進一步壓縮時間維度，會改變後方 classifier 的輸入維度。')
  if (has(/nn\.Dropout/)) notes.push('Dropout 在訓練時隨機丟棄特徵，推論前需 model.eval() 才會停用。')
  return notes
}

function categoryFor(kind: BlockKind, name: string, code: string): BlockCategory {
  if (kind === 'class') return /nn\.Module|Module\b/.test(code) ? 'model' : 'other'
  if (name === 'forward') return 'forward'
  if (name === '__init__') return 'model'
  if (/^build_/.test(name)) return 'builder'
  if (/train|optim|loss|backward|dataloader|dataset/i.test(name + code)) return 'utility'
  if (/Conv|Pool|BatchNorm|Dropout|Sequential|feature|block/.test(code)) return 'feature'
  if (/Linear|classifier|logits/.test(code)) return 'classifier'
  return 'other'
}

function baseWatches(code: string, kind: BlockKind, name: string): string[] {
  const watches: string[] = []
  if (/\bnn\.Dropout\b/.test(code)) watches.push('推論與驗收前請呼叫 model.eval()；訓練階段使用 model.train()。')
  if (/\bnn\.Linear\b/.test(code) && !/softmax/i.test(code)) {
    watches.push('nn.Linear 輸出的是 logits；若訓練使用 nn.CrossEntropyLoss，不需要先加 softmax。')
  }
  if (/groups\s*=/.test(code)) watches.push('groups 必須同時整除輸入與輸出通道數，否則 PyTorch 會在建構時拋出錯誤。')
  if (kind === 'method' && name === '__init__' && !/super\s*\(\s*\)\s*\.\s*__init__\s*\(/.test(code)) {
    watches.push('未偵測到 super().__init__()；nn.Module 子類別必須先初始化父類才能註冊子層。')
  }
  if (/\bnn\.Sequential\b/.test(code) && /\bnn\.Linear\b/.test(code)) {
    watches.push('Sequential 最後的 Linear 會輸出 [batch, features]；若下一個區塊期望 4D 張量需先 reshape。')
  }
  return watches
}

function explainHeaderClass(
  name: string,
  bases: string,
  code: string
): Pick<BlockDraft, 'title' | 'category' | 'summary' | 'purpose' | 'design'> {
  const isModule = /(^|[\s,.(])nn\.Module\b|(^|[\s,.(])Module\b/.test(bases) || /nn\.Module/.test(code.slice(0, 200))
  return {
    title: `模型類別 ${name}`,
    category: isModule ? 'model' : 'other',
    summary: isModule
      ? `定義 PyTorch 模型類別 ${name}${bases ? `（繼承 ${bases}）` : ''}，集中管理子模組、可學習參數與前向計算圖。`
      : `定義 Python 類別 ${name}${bases ? `（繼承 ${bases}）` : ''}，封裝此模型相關的狀態與方法。`,
    purpose: isModule
      ? '繼承 nn.Module 後，model.parameters()、.to(device)、state_dict()、train()/eval() 與 checkpoint 載入才能自動追蹤所有子層。'
      : '提供可重用的程式結構；若作為模型使用，建議繼承 torch.nn.Module 以整合 PyTorch 生態。',
    design: `類別主體包含 ${unique([...code.matchAll(/^\s*def\s+(\w+)/gm)].map((m) => m[1]!)) .join('、') || '數個方法'}；建構子負責定義層，forward 定義資料如何流經這些層。`
  }
}

function explainMethod(
  name: string,
  className: string | null,
  code: string,
  header: string
): Pick<BlockDraft, 'title' | 'category' | 'summary' | 'purpose' | 'design' | 'watches'> {
  const watches: string[] = []
  if (name === '__init__') {
    const blocks = unique([...code.matchAll(/self\.(\w+)\s*=\s*nn\.Sequential/g)].map((m) => m[1]!))
    const hasClassifier = /self\.\w+\s*=\s*nn\.Linear/.test(code)
    const hasSuper = /super\s*\(\s*\)\s*\.\s*__init__\s*\(/.test(code)
    const defaults = [
      ...code.matchAll(/\b([A-Za-z_]\w*)\s*:\s*(?:int|float|bool|str)\s*=\s*([^,\n)]+)/g)
    ]
      .map((match) => `${match[1]}=${match[2]!.trim()}`)
      .slice(0, 14)
    if (!hasSuper) watches.push('缺少 super().__init__()：nn.Module 子類別在建構子開頭必須呼叫。')
    return {
      title: `${className ?? '模型'} 初始化（__init__）`,
      category: 'model',
      summary: `建立 ${className ?? '模型'} 的子模組與可學習參數；每次建立模型實例時執行一次。`,
      purpose: '向 PyTorch 註冊 nn.Module 子層與參數，使 .to(device)、parameters()、state_dict() 與 checkpoint 能完整追蹤。',
      design: [
        hasSuper ? '先呼叫 super().__init__() 初始化父類。' : '未呼叫 super().__init__()。',
        blocks.length > 0 ? `使用 nn.Sequential 封裝 ${blocks.map((b) => `self.${b}`).join('、')} 等特徵萃取區塊。` : '',
        hasClassifier ? '以 nn.Linear 建立分類頭，將展平特徵映射為類別 logits。' : '',
        /kernel_length\s*\/\/\s*2|kernel_length\s*%\s*2/.test(code)
          ? '動態調整 kernel_length 為奇數，確保 same padding 後長度一致。'
          : '',
        defaults.length > 0 ? `超參數預設值：${defaults.join('、')}。` : ''
      ]
        .filter(Boolean)
        .join(' '),
      watches
    }
  }
  if (name === 'forward') {
    const sequence = unique([...code.matchAll(/self\.(\w+)\s*\(/g)].map((m) => m[1]!)).filter((n) => n !== 'flatten')
    const flatten = /\.flatten\s*\(|\.view\s*\(|\.reshape\s*\(/.test(code)
    const returnMatch = code.match(/return\s+([^\n]+)/)
    if (!/return\b/.test(code)) watches.push('forward 沒有 return 語句，model(x) 會回傳 None。')
    return {
      title: `${className ?? '模型'} 前向傳播（forward）`,
      category: 'forward',
      summary: `定義 ${className ?? '模型'}.forward：把輸入 tensor x 依序轉換為模型輸出。`,
      purpose: 'forward 是 model(x) 的實際計算路徑；訓練、推論與匯出（TorchScript/ONNX）都共用同一段邏輯。',
      design: [
        '輸入慣例為 [batch, 1, channels, samples] 的 EEG epochs。',
        sequence.length > 0 ? `前向順序：${sequence.map((n) => `self.${n}`).join(' → ')}${flatten ? ' → flatten' : ''} → 輸出。` : '',
        flatten ? 'flatten(start_dim=1) 保留 batch 維度，將每個樣本的特徵攤平後交給分類頭。' : '',
        returnMatch ? `最終回傳 ${returnMatch[1]!.trim()}。` : ''
      ]
        .filter(Boolean)
        .join(' '),
      watches
    }
  }
  return {
    title: `${className ? `${className}.` : ''}${name}()`,
    category: categoryFor('method', name, code),
    summary: `定義${className ? ` ${className} 的` : ''}方法 ${name}()，封裝此段 PyTorch 邏輯。`,
    purpose: '將特定計算步驟模組化，讓 forward 或訓練流程保持可讀與可測試。',
    design: `方法接收的簽名為 ${stripComment(header).trim()}。`,
    watches
  }
}

function explainSequential(name: string, code: string): Pick<BlockDraft, 'title' | 'summary' | 'purpose' | 'design' | 'watches'> {
  const chain = sequentialLayerChain(code)
  const notes = describeLayers(code)
  const watches: string[] = []
  if (/groups\s*=\s*F1\s*\*\s*D/.test(code)) {
    watches.push('第二段深度卷積的輸出通道為 F1 * D；若調整 F1 或 D，請同步確認 groups 與下一層輸入通道。')
  }
  if (/kernel_length\s*\/\/\s*2/.test(code)) {
    watches.push('若把 kernel_length 改成偶數，中心對稱 padding 會讓輸出長度多 1，請維持奇數或改用明確 padding。')
  }
  return {
    title: `${name} 特徵萃取區塊`,
    summary: `以 nn.Sequential 封裝 ${chain.length > 0 ? chain.join(' → ') : '多個子層'}，依序套用於輸入特徵圖。`,
    purpose: 'Sequential 會自動註冊所有子層與參數，讓 forward 只需呼叫一次即可完成整段卷積、正規化、激活、池化與正則化。',
    design: notes.map((note) => `• ${note}`).join(' ') || '依序執行此區塊中的 PyTorch 子層，將輸入轉換為下一階段的特徵。',
    watches
  }
}

function explainClassifier(name: string, code: string): Pick<BlockDraft, 'title' | 'summary' | 'purpose' | 'design' | 'watches'> {
  const linear = code.match(/nn\.Linear\(\s*([^,]+),\s*([^)]+?)\s*\)/)
  return {
    title: `${name} 分類頭`,
    summary: `使用 nn.Linear 將攤平後的特徵維度（${linear?.[1]?.trim() ?? 'F2 * pooled_samples'}）映射為 ${linear?.[2]?.trim() ?? 'n_classes'} 個類別 logits。`,
    purpose: '在訓練時提供每個類別的原始分數（logits），由損失函數（如 CrossEntropyLoss）計算誤差；推論時取 argmax 即為預測類別。',
    design: '輸入維度取決於前段卷積輸出通道數 F2 與池化後時間長度 pooled_samples；若更改 pool 大小、輸入 samples 或 F2，必須同步更新此維度。',
    watches: [
      'nn.Linear 輸出 logits 而非機率；若要顯示機率請在推論後另行套用 softmax。',
      '輸入必須先 flatten 成 [batch, features]，否則 Linear 的維度會不符。'
    ]
  }
}

function explainStatement(
  logicalText: string,
  parent: Container | null,
  code: string
): Pick<BlockDraft, 'title' | 'summary' | 'purpose' | 'design' | 'watches'> {
  const compact = logicalText.replace(/\s+/g, ' ').trim()
  const firstLine = logicalText.split('\n')[0]!.trim()
  const parentClass = parent?.className ?? (parent?.kind === 'class' ? parent.name : null)
  const parentLabel = parent?.kind === 'method' ? `${parentClass ?? ''}.${parent.name}` : parent?.name ?? ''

  if (/^super\s*\(\s*\)\s*\.\s*__init__\s*\(/.test(firstLine)) {
    return {
      title: '初始化 nn.Module 父類',
      summary: '呼叫 super().__init__() 初始化 PyTorch nn.Module 的內部狀態。',
      purpose: '必須在任何 self.xxx = nn.Layer 指派之前執行，否則 PyTorch 無法註冊子模組與參數。',
      design: '這是 PyTorch 自訂模型的固定起點；之後指派的子層會進入 _modules，Parameter 會進入 _parameters。',
      watches: []
    }
  }

  if (/^return\b/.test(firstLine)) {
    return {
      title: `${parentLabel || '模組'} 回傳輸出`,
      summary: `回傳計算結果：${compact.replace(/^return\s*/, '').slice(0, 140)}。`,
      purpose: '把張量交給呼叫端（loss、optimizer 或推論程式）；在 forward 中通常回傳 [batch, n_classes] logits。',
      design: /self\.classifier|self\.\w+\s*\(/.test(compact)
      ? '回傳前最後一個運算會保留 autograd 計算圖，讓 training 的 loss.backward() 能反向傳播。'
      : '回傳值即為此區塊的輸出。',
      watches: []
    }
  }

  if (/^(?:self\.)?(\w+)\s*=\s*nn\.Sequential\s*\(/.test(firstLine)) {
    const name = (firstLine.match(/^(?:self\.)?(\w+)\s*=/) ?? [])[1] ?? parentLabel
    return explainSequential(name, code)
  }

  if (/nn\.Linear\s*\(/.test(firstLine) && /=/.test(firstLine)) {
    const name = (firstLine.match(/^(?:self\.)?(\w+)\s*=/) ?? [])[1] ?? 'classifier'
    return explainClassifier(name, code)
  }

  if (/nn\.Sequential\s*\(/.test(firstLine) && /=/.test(firstLine)) {
    const name = (firstLine.match(/^(?:self\.)?(\w+)\s*=/) ?? [])[1] ?? 'sequential'
    return explainSequential(name, code)
  }

  if (/pooled_samples\s*=/.test(firstLine)) {
    return {
      title: '計算分類頭輸入長度（pooled_samples）',
      summary: '計算 EEG 時間維度經過兩段池化後剩餘的取樣點數，作為 Linear 分類頭的輸入長度。',
      purpose: '讓分類頭輸入維度 F2 * pooled_samples 隨 samples 與池化倍率自動對齊，避免 shape mismatch。',
      design: '目前架構先 AvgPool2d((1, 4)) 再 AvgPool2d((1, 8))，總降採樣為 32 倍；pooled_samples = max(1, ((samples // 4) // 8))。',
      watches: [
        '若修改任一 AvgPool2d 的 pool 大小或 forward 的展平方式，必須同步調整此公式。'
      ]
    }
  }

  if (/(loss|optimizer|criterion)\s*=|\.backward\s*\(|optimizer\.step\s*\(/.test(firstLine)) {
    return {
      title: '訓練步驟（損失／反向傳播／優化器）',
      summary: `設定或執行訓練更新：${compact.slice(0, 140)}。`,
      purpose: '定義模型如何從誤差學習：前向計算 loss、backward 產生梯度、optimizer.step 更新權重。',
      design: '常見順序為 optimizer.zero_grad() → logits = model(x) → loss = criterion(logits, y) → loss.backward() → optimizer.step()。',
      watches: ['更新前請確認已清空舊梯度，並在正確的 device 上計算。']
    }
  }

  if (/^with\s+torch\.no_grad\s*\(/.test(firstLine)) {
    return {
      title: '停用梯度追蹤（torch.no_grad）',
      summary: '在 with torch.no_grad() 區塊中執行前向計算，不建立 autograd 計算圖。',
      purpose: '用於推論、驗證與驗收，可降低記憶體占用並加速計算。',
      design: '不影響模型參數，僅停用梯度記錄；對應的 model.eval() 需另外呼叫。',
      watches: []
    }
  }

  if (/^@/.test(firstLine)) {
    return {
      title: `裝飾器 ${firstLine}`,
      summary: `以 ${firstLine} 裝飾下方函式或方法。`,
      purpose: '在不大幅改動函式主體的情況下附加行為（例如 torch.no_grad、property 或自訂包裝）。',
      design: '裝飾器會在定義時套用，呼叫時走包裝後的函式。',
      watches: []
    }
  }

  const assigned = firstLine.match(/^(self\.)?([A-Za-z_]\w*)\s*(?::[^=]+)?=/)
  const isCall = /^[A-Za-z_][\w.]*\s*\(/.test(firstLine)
  const apis = detectApis(code)
  return {
    title: assigned ? `設定 ${assigned[1] ? 'self.' : ''}${assigned[2]}` : isCall ? `呼叫 ${firstLine.replace(/\s*\(.*/, '')}()` : parentLabel || '敘述區塊',
    summary: assigned
      ? `計算並指派 ${assigned[1] ? 'self.' : ''}${assigned[2]}：${compact.slice(0, 140)}。`
      : `執行此處的 PyTorch／Python 敘述：${compact.slice(0, 140)}。`,
    purpose: apis.length > 0
      ? `使用 ${apis.slice(0, 4).join('、')} 完成此步驟，作為後續層或訓練流程的輸入。`
      : '完成此區塊所需的資料前處理、維度調整或中介運算。',
    design: `位於 ${parentLabel || '模組'} 的第 ${logicalText.split('\n')[0]!.search(/\S/) + 1} 欄縮排層級；依 Python 順序執行。`,
    watches: baseWatches(code, 'statement', parent?.name ?? '')
  }
}

function explainControl(
  keyword: string,
  logicalText: string
): Pick<BlockDraft, 'title' | 'summary' | 'purpose' | 'design' | 'watches'> {
  const condition = logicalText.replace(/\s+/g, ' ').trim()
  if (keyword === 'if' && /kernel_length\s*%\s*2\s*==\s*0/.test(condition)) {
    return {
      title: '確保卷積核長度為奇數',
      summary: '若 kernel_length 為偶數則減 1，避免對稱 padding 讓卷積輸出時間長度多 1。',
      purpose: '讓 Conv2d((1, kernel_length), padding=(0, kernel_length // 2)) 的輸出長度與輸入長度一致，維持後續 pooled_samples 公式。',
      design: '卷積輸出長度 = floor((L + 2p - k) / s) + 1；奇數 k 且 p=(k-1)/2 時輸出長度為 L，偶數 k 且 p=k/2 時為 L+1。',
      watches: ['若刪除此保護，請同步確認後方分類頭輸入維度與 pooled_samples。']
    }
  }
  if (keyword === 'if' && /kernel_length\s*<\s*3/.test(condition)) {
    return {
      title: '限制最小卷積核長度',
      summary: '當 kernel_length 小於 3 時強制設為 3，確保卷積核具有中心點。',
      purpose: '避免過小的卷積核或零 padding 導致卷積無法運算或長度不足。',
      design: '搭配前面的 min(int(kernel_length), max(3, samples // 2))，形成上下界保護。',
      watches: []
    }
  }
  const descriptions: Record<string, string> = {
    if: '依條件決定是否執行後續區塊；在模型建構時常用來處理可變輸入大小或參數保護。',
    elif: '在前一個條件不成立時檢查替代條件，用於多分支設定。',
    else: '當前述條件皆不成立時執行，補齊控制流程的預設分支。',
    for: '迭代指定序列，重複執行區塊主體；若位於模型建構子可用來註冊多個同性質子層。',
    while: '在條件成立期間重複執行；請確保條件最終會改變以避免無限迴圈。',
    with: '進入上下文管理器，離開區塊時自動釋放資源或還原狀態（例如 torch.no_grad）。',
    try: '嘗試執行可能失敗的運算，讓錯誤由後續 except 處理。',
    except: '捕捉並處理 try 區塊拋出的例外，提供可讀錯誤或降級路徑。',
    finally: '無論 try／except 結果如何都執行，通常用於清理資源。'
  }
  return {
    title: `${keyword} 控制流程`,
    summary: `條件式區塊：${condition.slice(0, 150)}。`,
    purpose: descriptions[keyword] ?? '控制程式執行路徑。',
    design: '區塊結束時依縮排自動決定作用範圍；修改條件時請確認所有分支的輸出 shape 一致。',
    watches: keyword === 'while' ? ['請確保迴圈終止條件會成立。'] : []
  }
}

function explainImport(code: string): Pick<BlockDraft, 'title' | 'summary' | 'purpose' | 'design'> {
  const modules = unique(
    [...code.matchAll(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map((m) => m[1] ?? m[2] ?? '')
  ).filter(Boolean)
  return {
    title: '匯入模組',
    summary: `匯入 ${modules.join('、') || '所需模組'}，提供此 PyTorch 模型使用的型別與運算 API。`,
    purpose: 'PyTorch 模型慣例匯入 torch 與 torch.nn（常別名為 nn）；torch 提供張量運算，torch.nn 提供子層與損失函數。',
    design: 'from __future__ import annotations 讓型別註解延後求值，降低循環型別參考問題；其餘 import 決定下方程式可使用的 API。',
  }
}

export function analyzePyTorchSource(source: string): AnalyzerResult {
  const normalized = source.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const lineCount = lines.length
  const warnings: string[] = []
  const drafts: BlockDraft[] = []

  if (normalized.includes('\t')) warnings.push('原始碼含 Tab 縮排；Python 允許但混合空白可能造成縮排錯誤，建議統一為 4 個空格。')
  if (/\bexec\s*\(|\beval\s*\(|subprocess|os\.system/.test(normalized)) {
    warnings.push('原始碼含動態執行或系統呼叫樣式；後端交付訓練時會以靜態白名單拒絕高風險 API。')
  }

  const rootId = 'block-1-module'
  const root: BlockDraft = {
    id: rootId,
    parentId: null,
    kind: 'module',
    name: 'module',
    title: '模組總覽',
    lineStart: 1,
    lineEnd: Math.max(1, lineCount),
    depth: 0,
    category: 'other',
    summary: '',
    purpose: '',
    design: '',
    apis: [],
    watches: [],
    snippet: compactSnippet(Array.from({ length: Math.min(lineCount, 4) }, (_, i) => lines[i] ?? '').join('\n'))
  }
  drafts.push(root)

  const moduleDoc = firstDocstringSentence(normalized)
  root.summary = moduleDoc
    ? `此檔案是 PyTorch 模型程式碼：${moduleDoc}`
    : '此檔案包含 PyTorch 模型定義、前向傳播或模型建構輔助函式。'
  root.purpose = '作為可被後端訓練與驗收流程載入的模型來源；分析器會依區塊產生 tooltip 說明模型設計。'
  root.design = `共 ${lineCount} 行；分析器會辨識匯入、模型類別、初始化、forward、特徵區塊與分類頭，並在滑鼠移入程式碼時顯示對應說明。`
  root.apis = detectApis(normalized)
  root.watches = ['模型權重需透過 checkpoint 儲存；正式結果仍以後端訓練與實際 EEG 驗收為準。']

  const stack: Container[] = [{ id: rootId, kind: 'module', name: 'module', indent: -1, className: null }]
  const headersById = new Map<string, string>()
  const lastContentLine = (): number => {
    for (let idx = lineCount - 1; idx >= 0; idx -= 1) {
      if ((lines[idx] ?? '').trim() !== '') return idx + 1
    }
    return 1
  }

  let decoratorStart: number | null = null
  let index = 0
  while (index < lineCount) {
    const raw = lines[index] ?? ''
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    if (trimmed.startsWith('@')) {
      if (decoratorStart === null) decoratorStart = index + 1
      index += 1
      continue
    }
    const indent = indentWidth(raw)
    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) {
      const closed = stack.pop()!
      const block = drafts.find((item) => item.id === closed.id)
      if (block && block.lineEnd < index) block.lineEnd = Math.max(block.lineStart, index)
    }
    const parent = stack[stack.length - 1]!
    const blockStart = decoratorStart ?? index + 1
    decoratorStart = null
    const endIndex = logicalStatementEnd(lines, index)
    const logicalLines = lines.slice(index, endIndex + 1)
    const logicalText = logicalLines.map((line) => stripComment(line)).join('\n')
    const header = logicalText.trim()
    const firstLine = header.split('\n')[0]!.trim()
    const code = logicalLines.join('\n')
    const slug = (name: string): string => name.replace(/[^A-Za-z0-9_]+/g, '-').replace(/^-+|-+$/g, '') || 'block'
    const apis = detectApis(code)

    const makeBlock = (
      kind: BlockKind,
      name: string,
      title: string,
      category: BlockCategory,
      explanation: Pick<BlockDraft, 'summary' | 'purpose' | 'design'> & { watches?: string[] },
      container: boolean
    ): { id: string; draft: BlockDraft } => {
      const id = `block-${blockStart}-${slug(kind)}-${slug(name)}`
      headersById.set(id, header)
      const draft: BlockDraft = {
        id,
        parentId: parent.id,
        kind,
        name,
        title,
        lineStart: blockStart,
        lineEnd: Math.max(endIndex + 1, blockStart),
        depth: stack.length,
        category,
        summary: explanation.summary,
        purpose: explanation.purpose,
        design: explanation.design,
        apis,
        watches: explanation.watches ?? [],
        snippet: compactSnippet(code)
      }
      drafts.push(draft)
      if (container) {
        stack.push({
          id,
          kind,
          name,
          indent,
          className: kind === 'class' ? name : parent.kind === 'class' ? parent.name : parent.className
        })
      }
      return { id, draft }
    }

    if (/^class\s+[A-Za-z_]\w*/.test(firstLine)) {
      const info = classInfoFromHeader(header) ?? { name: firstLine.split(/\s+/)[1]?.replace(/[:(].*$/, '') ?? 'Model', bases: '' }
      makeBlock('class', info.name, `模型類別 ${info.name}`, 'model', explainHeaderClass(info.name, info.bases, code), true)
      index = endIndex + 1
      continue
    }

    if (/^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/.test(firstLine)) {
      const name = methodNameFromHeader(header) ?? 'function'
      const owner = parent.kind === 'class' ? parent.name : parent.className
      const isMethod = stack.some((entry) => entry.kind === 'class')
      const kind: BlockKind = isMethod ? 'method' : 'function'
      const base = explainMethod(name, owner, code, header)
      let explanation = base
      if (kind === 'function' && /^build_/.test(name)) {
        explanation = {
          ...base,
          title: `模型工廠 ${name}()`,
          category: 'builder',
          summary: `提供工廠函式 ${name}()，依 config 參數建立模型實例，讓訓練與評估流程可用同一介面重建架構。`,
          purpose: '把超參數預設值與模型建構集中在一處，利於 experiment config、checkpoint 重建與測試。',
          design: `接收參數後轉呼叫模型類別；預設值與 config 覆寫邏輯（如 int(config.get(...))）會影響實際網路寬度與卷積核。`
        }
      }
      makeBlock(kind, name, explanation.title, explanation.category, {
        ...explanation,
        watches: base.watches ?? []
      }, true)
      index = endIndex + 1
      continue
    }

    if (CONTROL_RE.test(firstLine)) {
      const keyword = (firstLine.match(CONTROL_RE) ?? [])[1]?.replace(/\s+/g, ' ') ?? 'if'
      const explanation = explainControl(keyword, header)
      makeBlock('control', `${keyword}-${blockStart}`, explanation.title, 'other', explanation, true)
      index = endIndex + 1
      continue
    }

    if (/^(?:from\s+[\w.]+\s+import|import\s+[\w.]+)/.test(trimmed)) {
      // Group adjacent top-level import lines into one explanatory block.
      let groupEnd = index
      while (groupEnd + 1 < lineCount) {
        const next = (lines[groupEnd + 1] ?? '').trim()
        if (/^(?:from\s+[\w.]+\s+import|import\s+[\w.]+)/.test(next) && indentWidth(lines[groupEnd + 1] ?? '') === indent) {
          groupEnd += 1
        } else break
      }
      const importCode = lines.slice(index, groupEnd + 1).join('\n')
      const expl = explainImport(importCode)
      const groupStart = index + 1
      const id = `block-${groupStart}-import-${groupStart}`
      drafts.push({
        id,
        parentId: parent.id,
        kind: 'import',
        name: 'imports',
        title: expl.title,
        lineStart: groupStart,
        lineEnd: groupEnd + 1,
        depth: stack.length,
        category: 'utility',
        summary: expl.summary,
        purpose: expl.purpose,
        design: expl.design,
        apis: detectApis(importCode),
        watches: [],
        snippet: compactSnippet(importCode)
      })
      index = groupEnd + 1
      continue
    }

    const isModuleDocstring =
      parent.kind === 'module' &&
      index === 0 &&
      /^(?:"""|''')/.test(trimmed) &&
      logicalText.trim().endsWith(trimmed.slice(0, 3)) &&
      logicalText.trim().length >= 6
    if (isModuleDocstring) {
      index = endIndex + 1
      continue
    }

    const statementExplanation = explainStatement(header, parent, code)
    const kind: BlockKind = endIndex > index || /=/.test(firstLine) ? 'statement' : 'expression'
    const category = categoryFor(kind, parent.name, code)
    const rawName = (firstLine.match(/^(?:self\.)?([A-Za-z_]\w*)/) ?? [])[1] ?? 'statement'
    makeBlock(kind, rawName, statementExplanation.title, category, {
      ...statementExplanation,
      watches: [...(statementExplanation.watches ?? []), ...baseWatches(code, kind, parent.name)]
    }, false)
    index = endIndex + 1
  }

  while (stack.length > 1) {
    const closed = stack.pop()!
    const block = drafts.find((item) => item.id === closed.id)
    if (block) block.lineEnd = Math.max(block.lineStart, lastContentLine())
  }
  root.lineEnd = Math.max(1, lineCount)

  // De-duplicate blocks by id and keep the widest span if the parser produced duplicates.
  const byId = new Map<string, BlockDraft>()
  for (const draft of drafts) {
    const existing = byId.get(draft.id)
    if (!existing || draft.lineEnd - draft.lineStart > existing.lineEnd - existing.lineStart) {
      byId.set(draft.id, draft)
    }
  }
  const uniqueDrafts = [...byId.values()]
  const draftById = new Map(uniqueDrafts.map((draft) => [draft.id, draft]))
  for (const draft of uniqueDrafts) {
    const fullCode =
      draft.kind === 'module'
        ? normalized
        : lines.slice(draft.lineStart - 1, draft.lineEnd).join('\n')
    draft.apis = detectApis(fullCode)
    if (draft.kind === 'class') {
      const headerText = (headersById.get(draft.id) ?? '').replace(/\s+/g, ' ')
      const info = classInfoFromHeader(headerText) ?? { name: draft.name, bases: '' }
      const expl = explainHeaderClass(info.name, info.bases, fullCode)
      draft.title = expl.title
      draft.category = expl.category
      draft.summary = expl.summary
      draft.purpose = expl.purpose
      draft.design = expl.design
      draft.snippet = compactSnippet(fullCode)
    } else if (draft.kind === 'method' || draft.kind === 'function') {
      let owner: string | null = null
      let parent = draft.parentId ? draftById.get(draft.parentId) : undefined
      while (parent) {
        if (parent.kind === 'class') {
          owner = parent.name
          break
        }
        parent = parent.parentId ? draftById.get(parent.parentId) : undefined
      }
      const headerText = headersById.get(draft.id) ?? draft.name
      const expl = explainMethod(draft.name, owner, fullCode, headerText)
      let finalExpl: Pick<BlockDraft, 'title' | 'category' | 'summary' | 'purpose' | 'design'> & { watches?: string[] } = expl
      if (draft.kind === 'function' && /^build_/.test(draft.name)) {
        finalExpl = {
          ...expl,
          title: `模型工廠 ${draft.name}()`,
          category: 'builder',
          summary: `提供工廠函式 ${draft.name}()，依 config 參數建立模型實例，讓訓練與評估流程可用同一介面重建架構。`,
          purpose: '把超參數預設值與模型建構集中在一處，利於 experiment config、checkpoint 重建與測試。',
          design: '接收參數後轉呼叫模型類別；預設值與 config 覆寫邏輯（如 int(config.get(...))）會影響實際網路寬度與卷積核。'
        }
      }
      draft.title = finalExpl.title
      draft.category = finalExpl.category
      draft.summary = finalExpl.summary
      draft.purpose = finalExpl.purpose
      draft.design = finalExpl.design
      draft.watches = [...(expl.watches ?? []), ...(finalExpl.watches ?? [])]
      draft.snippet = compactSnippet(fullCode)
    }
  }
  for (const draft of uniqueDrafts) {
    if (draft.kind !== 'class' && draft.watches.length === 0) {
      draft.watches.push(...baseWatches(lines.slice(draft.lineStart - 1, draft.lineEnd).join('\n'), draft.kind, draft.name))
    }
    draft.watches = unique(draft.watches)
  }

  const moduleClasses = uniqueDrafts.filter((block) => block.kind === 'class' && block.category === 'model')
  if (moduleClasses.length === 0) {
    warnings.push('找不到繼承 nn.Module 的模型類別；後端交付訓練需要至少一個 nn.Module 模型類別。')
  }
  for (const cls of moduleClasses) {
    const hasForward = uniqueDrafts.some((block) => block.kind === 'method' && block.name === 'forward' && block.parentId === cls.id)
    if (!hasForward) warnings.push(`模型類別 ${cls.name} 缺少 forward() 方法，無法執行前向推論。`)
  }
  const bracketState = { tripleQuote: null as string | null, depth: 0 }
  for (let i = 0; i < lineCount; i += 1) scanBracketDelta(lines[i] ?? '', bracketState)
  if (bracketState.depth !== 0 || bracketState.tripleQuote !== null) {
    warnings.push('括號或三引號字串似乎未閉合，儲存前請檢查語法。')
  }
  if (/nn\.Linear\s*\([^)]*pooled_samples/.test(normalized) && !/pooled_samples\s*=/.test(normalized)) {
    warnings.push('classifier 使用 pooled_samples，但檔案中找不到 pooled_samples 的定義。')
  }

  const blocks: PyTorchCodeBlock[] = uniqueDrafts.map((draft) => ({
    ...draft,
    docs: docsForPyTorchApis(draft.apis)
  }))
  const lineToBlockId: Array<string | null> = new Array<string | null>(lineCount + 1).fill(null)
  for (let line = 1; line <= lineCount; line += 1) {
    const candidates = blocks.filter((block) => block.lineStart <= line && block.lineEnd >= line)
    candidates.sort((a, b) => {
      const spanA = a.lineEnd - a.lineStart
      const spanB = b.lineEnd - b.lineStart
      if (spanA !== spanB) return spanA - spanB
      if (a.depth !== b.depth) return b.depth - a.depth
      return b.lineStart - a.lineStart
    })
    lineToBlockId[line] = candidates[0]?.id ?? null
  }

  return {
    analyzerVersion: PYTORCH_ANALYZER_VERSION,
    blocks,
    lineToBlockId,
    apiUsage: countApis(normalized),
    warnings,
    lineCount
  }
}

export function findBlockForLine(blocks: PyTorchCodeBlock[], blockId: string | null): PyTorchCodeBlock | null {
  if (!blockId) return null
  return blocks.find((block) => block.id === blockId) ?? null
}

export function isPythonKeyword(value: string): boolean {
  return PYTHON_KEYWORDS.has(value)
}
