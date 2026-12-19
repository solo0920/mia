import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..')
const read = (name: string): string => readFileSync(join(ROOT, name), 'utf8')

describe('Docker backend configuration', () => {
  it('uses a CUDA PyTorch runtime base with a secure healthcheck and non-root user', () => {
    const dockerfile = read('backend/Dockerfile')
    expect(dockerfile).toMatch(/^FROM pytorch\/pytorch:[\w.-]*cuda[\w.-]*runtime/m)
    expect(dockerfile).toContain('requirements-server.txt')
    expect(dockerfile).toContain('pip install')
    expect(dockerfile).toContain('COPY backend/server')
    expect(dockerfile).toContain('useradd')
    expect(dockerfile).toMatch(/^USER mia\s*$/m)
    expect(dockerfile).toContain('EXPOSE 8787')
    expect(dockerfile).toContain('HEALTHCHECK')
    expect(dockerfile).toContain('127.0.0.1:8787/health')
    expect(dockerfile).toContain('uvicorn')
    expect(dockerfile).toContain('backend.server.app:app')
    expect(dockerfile).toContain('8787')
  })

  it('defines a GPU Compose service with env settings, data volume, healthcheck and restart policy', () => {
    const compose = read('docker-compose.yml')
    expect(compose).toContain('dockerfile: backend/Dockerfile')
    expect(compose).toContain('context: .')
    expect(compose).toMatch(/MIA_BACKEND_BIND:-0\.0\.0\.0\}:\$\{MIA_BACKEND_PORT:-8787\}:8787/)
    expect(compose).toContain('MIA_BACKEND_API_TOKEN')
    expect(compose).toContain('MIA_BACKEND_MAX_UPLOAD_MB')
    expect(compose).toContain('MIA_BACKEND_MAX_ANALYZE_SECONDS')
    expect(compose).toContain('MIA_BACKEND_MAX_CHANNELS')
    expect(compose).toContain('MIA_BACKEND_DEVICE')
    expect(compose).toContain('NVIDIA_VISIBLE_DEVICES')
    expect(compose).toContain('NVIDIA_DRIVER_CAPABILITIES')
    expect(compose).toContain('driver: nvidia')
    expect(compose).toContain('capabilities:')
    expect(compose).toContain('gpu')
    expect(compose).toContain('mia-data:/data')
    expect(compose).toContain('./updates:/data/updates:ro')
    expect(compose).toMatch(/healthcheck:[\s\S]*127\.0\.0\.1:8787\/health/)
    expect(compose).toContain('restart: unless-stopped')
  })

  it('provides a dev override that bind-mounts backend sources with reload', () => {
    const dev = read('docker-compose.dev.yml')
    expect(dev).toContain('--reload')
    expect(dev).toContain('--reload-dir')
    expect(dev).toContain('/app/backend')
    expect(dev).toContain('./backend:/app/backend:ro')
    expect(dev).toContain('mia-data:/data')
    expect(dev).toContain('./updates:/data/updates:ro')
  })

  it('ignores heavy and local-only paths in the Docker build context', () => {
    const ignore = read('.dockerignore')
    for (const entry of ['node_modules', 'out', 'dist', '.venv', '.git', 'openspec', 'tests', 'src', 'backend/tests']) {
      expect(ignore.split(/\r?\n/)).toContain(entry)
    }
  })

  it('declares backend and Docker npm scripts', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts['backend:dev']).toContain('uvicorn')
    expect(pkg.scripts['backend:dev']).toContain('backend.server.app:app')
    expect(pkg.scripts['backend:test']).toContain('pytest')
    expect(pkg.scripts['docker:up']).toBe('docker compose up -d --build')
    expect(pkg.scripts['docker:dev']).toContain('docker-compose.dev.yml')
    expect(pkg.scripts['docker:down']).toBe('docker compose down')
    expect(pkg.scripts['docker:logs']).toContain('logs')
    expect(pkg.scripts['dist:mac:x64']).toContain('--mac --x64')
    expect(pkg.scripts['dist:mac:arm64']).toContain('--mac --arm64')
  })
})
