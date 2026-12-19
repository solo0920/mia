import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..')
const read = (name: string): string => readFileSync(join(ROOT, name), 'utf8')

describe('electron-builder release configuration', () => {
  it('extends the base config with a GitHub publish provider that publishes releases', () => {
    const release = read('electron-builder.release.yml')
    expect(release).toMatch(/^extends:\s*\.\/electron-builder\.yml\s*$/m)
    expect(release).toMatch(/provider:\s*github/)
    expect(release).toMatch(/releaseType:\s*release/)
    expect(release).not.toContain('provider: generic')
    expect(release).not.toContain('MIA_UPDATE_FEED_URL')

    const base = read('electron-builder.yml')
    expect(base).not.toMatch(/^publish:/m)
    // Base targets required for platform metadata / artifacts.
    expect(base).toContain('nsis')
    expect(base).toContain('AppImage')
    expect(base).toMatch(/mac:[\s\S]*- dmg[\s\S]*- zip/)
    expect(base).toMatch(/mac:[\s\S]*identity:\s*['"]-['"]/)
  })

  it('defines local release scripts without direct electron-builder publishing', () => {
    const pkg = JSON.parse(read('package.json')) as {
      scripts: Record<string, string>
      dependencies: Record<string, string>
    }
    for (const [platform, flag] of [
      ['mac', '--mac'],
      ['win', '--win'],
      ['linux', '--linux']
    ] as const) {
      const script = pkg.scripts[`release:${platform}`]
      expect(script).toBeTruthy()
      expect(script).toContain('npm run build')
      expect(script).toContain('--config electron-builder.release.yml')
      expect(script).toContain(flag)
      expect(script).toContain('--publish never')
    }
    const releaseMacArm64 = pkg.scripts['release:mac:arm64']
    expect(releaseMacArm64).toBeTruthy()
    expect(releaseMacArm64).toContain('npm run build')
    expect(releaseMacArm64).toContain('--config electron-builder.release.yml')
    expect(releaseMacArm64).toContain('--mac')
    expect(releaseMacArm64).toContain('--arm64')
    expect(releaseMacArm64).toContain('--publish never')
    expect(pkg.scripts['publish:mac']).toBeUndefined()
    expect(pkg.dependencies['electron-updater']).toMatch(/^\d+\.\d+\.\d+/)
    expect(pkg.dependencies.yaml).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('configures the macOS release workflow for version tags and manual dispatch', () => {
    const workflow = read('.github/workflows/release-macos.yml')
    expect(workflow).toMatch(/tags:\s*\n\s*-\s*['"]?v\*['"]?/)
    expect(workflow).toMatch(/^\s+workflow_dispatch:\s*$/m)
    expect(workflow).toContain('permissions:')
    expect(workflow).toContain('contents: write')
    expect(workflow).toContain('runs-on: macos-latest')
    expect(workflow).toContain('node-version: 22')
    expect(workflow).toContain('cache: npm')
    expect(workflow).toContain('persist-credentials: false')
    expect(workflow).toContain('package.json')
    expect(workflow).toContain('npm ci')
    expect(workflow).toContain('npm run build')
    expect(workflow).toContain('electron-builder.release.yml')
    expect(workflow).toContain('--mac')
    expect(workflow).toContain('--arm64')
    expect(workflow).toContain('--publish never')
    expect(workflow).toContain('--config.mac.identity=')
    expect(workflow).toContain('codesign --verify --deep --strict')
    expect(workflow).not.toContain('npm run publish:mac')
    expect(workflow).toContain('Clean duplicate GitHub Releases')
    expect(workflow).toContain('gh release create')
    expect(workflow).toContain('gh release upload')
    expect(workflow).toContain('--clobber')
    expect(workflow).toContain('secrets.GITHUB_TOKEN')
    expect(workflow).toContain('Configure optional code signing')
    expect(workflow).toContain('write_env CSC_LINK')
    // Empty optional secrets must not be exported into the publish step:
    // electron-builder treats an empty CSC_LINK as a certificate path.
    expect(workflow).not.toMatch(/^\s+CSC_LINK:\s*\$\{\{\s*secrets\.CSC_LINK\s*\}\}/m)
    expect(workflow).not.toMatch(/^\s+CSC_KEY_PASSWORD:\s*\$\{\{\s*secrets\.CSC_KEY_PASSWORD\s*\}\}/m)
    for (const secret of [
      'CSC_LINK',
      'CSC_KEY_PASSWORD',
      'APPLE_ID',
      'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID'
    ]) {
      expect(workflow).toContain(`secrets.${secret}`)
    }
  })
})
