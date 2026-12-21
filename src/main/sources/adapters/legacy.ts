import type { SourceAdapter, SourceHealth } from './types'

/** Legacy manifest adapter placeholder for registry health checks in this phase. */
export class LegacyManifestAdapter implements SourceAdapter {
  readonly adapterId = 'legacy-manifest'
  readonly adapterVersion = '1.0.0'

  constructor(private readonly workspaceRoot: string) {}

  async discover(): Promise<{ sourceIds: string[] }> {
    return { sourceIds: ['legacy-manifest'] }
  }

  async checkAvailability(): Promise<SourceHealth> {
    const { existsSync } = await import('node:fs')
    const path = await import('node:path')
    const root = path.join(this.workspaceRoot, 'datasets', 'manifests')
    return existsSync(root)
      ? { status: 'available', checkedAt: new Date().toISOString(), message: '本機 datasets/manifests 可用' }
      : { status: 'unavailable', checkedAt: new Date().toISOString(), message: '找不到 datasets/manifests' }
  }

  search(): never {
    throw new Error('legacy-manifest adapter 不支援外部搜尋')
  }

  describe(): never {
    throw new Error('legacy-manifest adapter 不支援 describe')
  }

  listEntries(): never {
    throw new Error('legacy-manifest adapter 不支援 listEntries')
  }

  resolveSelection(): never {
    throw new Error('legacy-manifest adapter 不支援 resolveSelection')
  }

  resolveDependencies(): never {
    throw new Error('legacy-manifest adapter 不支援 resolveDependencies')
  }

  estimateSize(): never {
    throw new Error('legacy-manifest adapter 不支援 estimateSize')
  }

  async *download(): AsyncIterable<never> {
    throw new Error('legacy-manifest adapter 不支援 download')
  }
}
