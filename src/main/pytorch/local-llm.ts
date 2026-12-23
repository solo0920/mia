import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { httpRequest } from '../pacs/http'
import type {
  PyTorchCodeBlock,
  PyTorchLocalLlmConfig,
  PyTorchLocalLlmConfigInput,
  PyTorchLocalLlmGuide
} from '../../shared/types'

const MAX_ENDPOINT_LENGTH = 2048
const MAX_MODEL_LENGTH = 256
const MAX_PROMPT_CHARS = 12000
const MAX_RESPONSE_BYTES = 512 * 1024
const MAX_GUIDE_CHARS = 6000
const MAX_CACHE_ENTRIES = 64
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export class LocalLlmError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = 'LocalLlmError'
  }
}

interface StoredConfig {
  version: 1
  endpoint: string | null
  model: string | null
  enabled: boolean
}

export interface LocalLlmFetchOptions {
  url: string
  method: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
  maxBytes: number
}

export type LocalLlmHttp = (options: LocalLlmFetchOptions) => Promise<{ status: number; body: Buffer }>

function defaultHttp(options: LocalLlmFetchOptions): Promise<{ status: number; body: Buffer }> {
  return httpRequest({
    url: options.url,
    method: options.method,
    headers: options.headers,
    body: options.body,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes
  }).then((response) => ({ status: response.status, body: response.body }))
}

function validateEndpoint(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') throw new LocalLlmError('VALIDATION_ERROR', 'LLM endpoint 必須是字串或 null')
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.length > MAX_ENDPOINT_LENGTH) throw new LocalLlmError('VALIDATION_ERROR', 'LLM endpoint 過長')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new LocalLlmError('VALIDATION_ERROR', 'LLM endpoint 必須是有效 URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LocalLlmError('VALIDATION_ERROR', 'LLM endpoint 只支援 http:// 或 https://')
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new LocalLlmError('VALIDATION_ERROR', '本機 LLM 導讀只允許 loopback（127.0.0.1／localhost／::1）端點')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new LocalLlmError('VALIDATION_ERROR', 'LLM endpoint 不可包含帳密')
  }
  return parsed.toString()
}

function validateModel(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') throw new LocalLlmError('VALIDATION_ERROR', 'LLM model 必須是字串或 null')
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.length > MAX_MODEL_LENGTH) throw new LocalLlmError('VALIDATION_ERROR', 'LLM model 過長')
  return trimmed
}

export class LocalLlmStore {
  private readonly configPath: string
  private readonly cacheDir: string
  private readonly httpImpl: LocalLlmHttp

  constructor(options: {
    configPath: string
    cacheDir?: string
    http?: LocalLlmHttp
    env?: Record<string, string | undefined>
  }) {
    this.configPath = resolve(options.configPath)
    this.cacheDir = resolve(options.cacheDir ?? resolve(dirname(this.configPath), 'pytorch-llm-cache'))
    this.httpImpl = options.http ?? defaultHttp
    this.env = options.env ?? process.env
  }

  private readonly env: Record<string, string | undefined>

  private loadStored(): StoredConfig {
    const empty: StoredConfig = { version: 1, endpoint: null, model: null, enabled: false }
    if (!existsSync(this.configPath)) return empty
    try {
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Record<string, unknown>
      if (!raw || raw.version !== 1) return empty
      const endpoint = typeof raw.endpoint === 'string' ? validateEndpoint(raw.endpoint) : null
      const model = typeof raw.model === 'string' ? validateModel(raw.model) : null
      return { version: 1, endpoint, model, enabled: raw.enabled === true }
    } catch {
      return empty
    }
  }

  private effective(): { endpoint: string | null; model: string | null; enabled: boolean } {
    const stored = this.loadStored()
    const envEndpoint = this.env.MIA_LOCAL_LLM_ENDPOINT?.trim()
    const envModel = this.env.MIA_LOCAL_LLM_MODEL?.trim()
    if (envEndpoint || envModel) {
      let endpoint: string | null = null
      try {
        endpoint = validateEndpoint(envEndpoint ?? stored.endpoint)
      } catch {
        endpoint = stored.endpoint
      }
      return {
        endpoint,
        model: (envModel ?? stored.model) || null,
        enabled: true
      }
    }
    return { endpoint: stored.endpoint, model: stored.model, enabled: stored.enabled }
  }

  getConfig(): PyTorchLocalLlmConfig {
    const state = this.effective()
    const configured = Boolean(state.enabled && state.endpoint && state.model)
    return {
      enabled: state.enabled,
      endpoint: state.endpoint,
      model: state.model,
      configured,
      envOverride: Boolean(this.env.MIA_LOCAL_LLM_ENDPOINT?.trim() || this.env.MIA_LOCAL_LLM_MODEL?.trim()),
      guidance: configured
        ? '本機 LLM 導讀已啟用；僅會把目前程式碼區塊與規則摘要送到指定 loopback 端點，產出會標示 AI 生成並快取。'
        : '選填：填入本機 OpenAI 相容端點（例如 Ollama http://127.0.0.1:11434/v1/chat/completions）與模型名稱後，可在 tooltip 要求本機 LLM 導讀。未設定時不影響規則式 tooltip。'
    }
  }

  saveConfig(raw: PyTorchLocalLlmConfigInput): PyTorchLocalLlmConfig {
    if (!raw || typeof raw !== 'object') throw new LocalLlmError('VALIDATION_ERROR', 'LLM 設定必須是物件')
    const endpoint = validateEndpoint(raw.endpoint)
    const model = validateModel(raw.model)
    const enabled = raw.enabled === true
    if (enabled && (!endpoint || !model)) {
      throw new LocalLlmError('VALIDATION_ERROR', '啟用本機 LLM 需要同時設定 endpoint 與 model')
    }
    const payload: StoredConfig = { version: 1, endpoint, model, enabled }
    mkdirSync(dirname(this.configPath), { recursive: true })
    const tmp = `${this.configPath}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.configPath)
    return this.getConfig()
  }

  private cachePath(key: string): string {
    return resolve(this.cacheDir, `${key}.json`)
  }

  private readCache(key: string): PyTorchLocalLlmGuide | null {
    const path = this.cachePath(key)
    if (!existsSync(path)) return null
    try {
      const payload = JSON.parse(readFileSync(path, 'utf8')) as PyTorchLocalLlmGuide
      if (
        payload &&
        payload.schemaVersion === 1 &&
        payload.sourceSha256 &&
        typeof payload.guide === 'string' &&
        typeof payload.model === 'string'
      ) {
        return { ...payload, cached: true, aiGenerated: true }
      }
    } catch {
      /* ignore corrupt cache */
    }
    return null
  }

  private writeCache(key: string, guide: PyTorchLocalLlmGuide): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true })
      const path = this.cachePath(key)
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(guide, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, path)
      // prune oldest files beyond MAX_CACHE_ENTRIES
      const files = readdirSync(this.cacheDir)
        .filter((name) => /^[0-9a-f]{64}\.json$/.test(name))
        .map((name) => {
          const full = resolve(this.cacheDir, name)
          let mtime = 0
          try {
            mtime = statSync(full).mtimeMs
          } catch {
            mtime = 0
          }
          return { full, mtime }
        })
        .sort((a, b) => b.mtime - a.mtime)
      for (const stale of files.slice(MAX_CACHE_ENTRIES)) {
        try {
          unlinkSync(stale.full)
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* cache write must not break guide */
    }
  }

  async guide(input: {
    block: PyTorchCodeBlock
    modelId: string
    sourcePath: string
    sourceSha256: string
  }): Promise<PyTorchLocalLlmGuide> {
    const state = this.effective()
    if (!state.enabled || !state.endpoint || !state.model) {
      throw new LocalLlmError(
        'LOCAL_LLM_NOT_CONFIGURED',
        '尚未啟用本機 LLM 導讀；請在「設定 → PyTorch 主題」填入本機 OpenAI 相容 endpoint 與 model。'
      )
    }
    const key = createHash('sha256')
      .update(`${state.model}:${input.sourceSha256}:${input.block.id}:${input.block.title}`)
      .digest('hex')
    const cached = this.readCache(key)
    if (cached) return cached
    const block = input.block
    const docs = (block.docs ?? []).map((doc) => `${doc.name}: ${doc.url}`).join('\n')
    const userContent = [
      `模型：${input.modelId}（檔案 ${input.sourcePath}，SHA-256 ${input.sourceSha256}）`,
      `區塊：${block.kind} ${block.name}（${block.title}，行 ${block.lineStart}–${block.lineEnd}）`,
      `規則設計摘要：${block.summary}`,
      `用途：${block.purpose}`,
      `PyTorch 解析：${block.design}`,
      `使用 API：${block.apis.join(', ') || '無'}${docs ? `\n官方文件：\n${docs}` : ''}`,
      `注意事項：${block.watches.join(' ') || '無'}`,
      `程式碼片段：\n${block.snippet.slice(0, 2500)}`
    ]
      .join('\n\n')
      .slice(0, MAX_PROMPT_CHARS)
    const requestBody = JSON.stringify({
      model: state.model,
      messages: [
        {
          role: 'system',
          content:
            '你是 PyTorch 研究模型程式碼的教學助理解說員。請用繁體中文，以白話解釋此區塊的設計目的、資料流、常見陷阱與對應官方文件；不要捏造臨床效果或準確度，不要提供醫療建議。標示僅為研究用途。'
        },
        { role: 'user', content: userContent }
      ],
      stream: false,
      temperature: 0.2
    })
    let response
    try {
      response = await this.httpImpl({
        url: state.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: requestBody,
        timeoutMs: 20000,
        maxBytes: MAX_RESPONSE_BYTES
      })
    } catch (err) {
      throw new LocalLlmError(
        'LOCAL_LLM_REQUEST_FAILED',
        `本機 LLM 連線失敗：${err instanceof Error ? err.message : String(err)}`
      )
    }
    if (response.status < 200 || response.status >= 300) {
      throw new LocalLlmError('LOCAL_LLM_REQUEST_FAILED', `本機 LLM 回應 HTTP ${response.status}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(response.body.toString('utf8'))
    } catch {
      throw new LocalLlmError('LOCAL_LLM_INVALID_RESPONSE', '本機 LLM 回應不是有效 JSON')
    }
    const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    const choices = Array.isArray(record.choices) ? record.choices : []
    const firstChoice = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : null
    const message = firstChoice?.message && typeof firstChoice.message === 'object'
      ? (firstChoice.message as Record<string, unknown>)
      : null
    const rawContent =
      typeof message?.content === 'string'
        ? message.content
        : typeof record.response === 'string'
          ? record.response
          : ''
    const guide = rawContent.trim().slice(0, MAX_GUIDE_CHARS)
    if (guide === '') {
      throw new LocalLlmError('LOCAL_LLM_INVALID_RESPONSE', '本機 LLM 回應缺少文字導讀內容')
    }
    const result: PyTorchLocalLlmGuide = {
      schemaVersion: 1,
      aiGenerated: true,
      cached: false,
      model: state.model,
      blockId: block.id,
      blockTitle: block.title,
      sourceSha256: input.sourceSha256,
      guide,
      generatedAt: new Date().toISOString(),
      disclaimer: 'AI 生成導讀（本機模型）僅供教學參考，可能出錯；請以原始碼、官方文件與研究治理邊界為準，非臨床診斷。'
    }
    this.writeCache(key, result)
    return result
  }
}
