// @vitest-environment node
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LocalLlmError, LocalLlmStore } from '../../src/main/pytorch/local-llm'
import type { PyTorchCodeBlock } from '../../src/shared/types'

function block(overrides: Partial<PyTorchCodeBlock> = {}): PyTorchCodeBlock {
  return {
    id: 'block-1-module',
    parentId: null,
    kind: 'module',
    name: 'module',
    title: '模組總覽',
    lineStart: 1,
    lineEnd: 10,
    depth: 0,
    category: 'other',
    summary: '摘要',
    purpose: '用途',
    design: '設計',
    apis: ['nn.Conv2d'],
    docs: [{ name: 'nn.Conv2d', url: 'https://pytorch.org/docs/stable/generated/torch.nn.Conv2d.html' }],
    watches: ['留意'],
    snippet: 'class M(nn.Module): pass',
    ...overrides
  }
}

describe('LocalLlmStore', () => {
  it('validates loopback endpoints, persists config and requires enable/endpoint/model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-llm-'))
    const store = new LocalLlmStore({ configPath: join(dir, 'llm.json'), cacheDir: join(dir, 'cache'), env: {} })
    expect(store.getConfig().configured).toBe(false)
    expect(() => store.saveConfig({ enabled: true, endpoint: null, model: null })).toThrow(LocalLlmError)
    expect(() =>
      store.saveConfig({ enabled: true, endpoint: 'http://example.com/v1', model: 'x' })
    ).toThrow(/loopback/)
    expect(() =>
      store.saveConfig({ enabled: true, endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: null })
    ).toThrow(/endpoint 與 model/)
    const saved = store.saveConfig({
      enabled: true,
      endpoint: ' http://127.0.0.1:11434/v1/chat/completions ',
      model: ' qwen2.5:3b '
    })
    expect(saved.enabled).toBe(true)
    expect(saved.endpoint).toBe('http://127.0.0.1:11434/v1/chat/completions')
    expect(saved.model).toBe('qwen2.5:3b')
    expect(saved.configured).toBe(true)
    expect(saved.guidance).toContain('AI 生成')
    const reloaded = new LocalLlmStore({ configPath: join(dir, 'llm.json'), cacheDir: join(dir, 'cache'), env: {} })
    expect(reloaded.getConfig().configured).toBe(true)
  })

  it('sends bounded OpenAI-compatible request to loopback and caches guides by source/block/model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-llm-'))
    const http = vi.fn(async (_options: {
      url: string
      method: string
      headers: Record<string, string>
      body: string
      timeoutMs: number
      maxBytes: number
    }) => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ choices: [{ message: { content: '白話導讀內容' } }] }))
    }))
    const store = new LocalLlmStore({
      configPath: join(dir, 'llm.json'),
      cacheDir: join(dir, 'cache'),
      env: {},
      http
    })
    await expect(
      store.guide({ block: block(), modelId: 'eegnet', sourcePath: 'models/eegnet/model.py', sourceSha256: 'a'.repeat(64) })
    ).rejects.toMatchObject({ code: 'LOCAL_LLM_NOT_CONFIGURED' })
    store.saveConfig({ enabled: true, endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'local-qwen' })
    const first = await store.guide({
      block: block(),
      modelId: 'eegnet',
      sourcePath: 'models/eegnet/model.py',
      sourceSha256: 'a'.repeat(64)
    })
    expect(first.aiGenerated).toBe(true)
    expect(first.cached).toBe(false)
    expect(first.guide).toBe('白話導讀內容')
    expect(first.model).toBe('local-qwen')
    expect(first.disclaimer).toContain('AI 生成')
    expect(http).toHaveBeenCalledTimes(1)
    const call = http.mock.calls[0]?.[0] as unknown as {
      url: string
      method: string
      body: string
      timeoutMs: number
      maxBytes: number
    }
    expect(call.url).toBe('http://127.0.0.1:11434/v1/chat/completions')
    expect(call.method).toBe('POST')
    expect(call.timeoutMs).toBe(20000)
    expect(call.maxBytes).toBeLessThanOrEqual(512 * 1024)
    const body = JSON.parse(call.body) as { model: string; messages: Array<{ role: string; content: string }> }
    expect(body.model).toBe('local-qwen')
    expect(body.messages[0]?.content).toContain('研究用途')
    expect(body.messages[1]?.content).toContain('nn.Conv2d')
    expect(body.messages[1]?.content).toContain('pytorch.org')

    const second = await store.guide({
      block: block(),
      modelId: 'eegnet',
      sourcePath: 'models/eegnet/model.py',
      sourceSha256: 'a'.repeat(64)
    })
    expect(second.cached).toBe(true)
    expect(http).toHaveBeenCalledTimes(1)
    expect(readdirSync(join(dir, 'cache')).length).toBe(1)
    // Different source hash creates a different cache key.
    await store.guide({
      block: block(),
      modelId: 'eegnet',
      sourcePath: 'models/eegnet/model.py',
      sourceSha256: 'b'.repeat(64)
    })
    expect(http).toHaveBeenCalledTimes(2)
  })

  it('reports readable errors for transport, HTTP, invalid JSON and empty content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-llm-'))
    const make = (http: () => Promise<{ status: number; body: Buffer }>) => {
      const store = new LocalLlmStore({
        configPath: join(dir, 'llm.json'),
        cacheDir: join(dir, 'cache'),
        env: {},
        http: http as never
      })
      store.saveConfig({ enabled: true, endpoint: 'http://localhost:11434/v1/chat/completions', model: 'm' })
      return store
    }
    const input = { block: block(), modelId: 'm', sourcePath: 'p', sourceSha256: 'c'.repeat(64) }
    await expect(make(async () => Promise.reject(new Error('ECONNREFUSED'))).guide(input)).rejects.toMatchObject({
      code: 'LOCAL_LLM_REQUEST_FAILED'
    })
    await expect(make(async () => ({ status: 500, body: Buffer.from('x') })).guide(input)).rejects.toMatchObject({
      code: 'LOCAL_LLM_REQUEST_FAILED'
    })
    await expect(make(async () => ({ status: 200, body: Buffer.from('not json') })).guide(input)).rejects.toMatchObject({
      code: 'LOCAL_LLM_INVALID_RESPONSE'
    })
    await expect(
      make(async () => ({ status: 200, body: Buffer.from(JSON.stringify({ choices: [] })) })).guide(input)
    ).rejects.toMatchObject({ code: 'LOCAL_LLM_INVALID_RESPONSE' })
  })

  it('supports environment override for endpoint and model', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mia-llm-'))
    const store = new LocalLlmStore({
      configPath: join(dir, 'llm.json'),
      cacheDir: join(dir, 'cache'),
      env: { MIA_LOCAL_LLM_ENDPOINT: 'http://127.0.0.1:8080/v1/chat/completions', MIA_LOCAL_LLM_MODEL: 'env-model' }
    })
    const config = store.getConfig()
    expect(config.configured).toBe(true)
    expect(config.envOverride).toBe(true)
    expect(config.model).toBe('env-model')
    expect(config.endpoint).toContain('127.0.0.1:8080')
  })
})
