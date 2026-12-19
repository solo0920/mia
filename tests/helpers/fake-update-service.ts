import { join } from 'node:path'
import { UpdateConfigStore } from '../../src/main/update/config-store'
import type { UpdateEngine } from '../../src/main/update/engine'
import { UpdateService } from '../../src/main/update/update-service'

export function makeFakeUpdateEngine(overrides: Partial<UpdateEngine> = {}): UpdateEngine {
  return {
    check: async () => ({ status: 'up-to-date' }),
    download: async () => ({ version: '0.0.0', downloadedPath: '', manualInstall: true }),
    install: () => {},
    onProgress: () => () => {},
    ...overrides
  }
}

/** Build a real UpdateService with a stub engine for tests that only need the IPC deps. */
export function makeTestUpdateService(dir: string, engine: UpdateEngine = makeFakeUpdateEngine()): UpdateService {
  const config = new UpdateConfigStore(join(dir, 'mia-update.json'), {}, join(dir, 'missing-app-update.yml'))
  config.load()
  return new UpdateService({
    engine,
    config,
    currentVersion: '0.1.0',
    platform: 'linux',
    arch: 'x64',
    manualReason: 'not-packaged',
    showItemInFolder: () => {}
  })
}
