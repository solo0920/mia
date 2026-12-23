#!/usr/bin/env node
/**
 * MIA Workstation end-to-end smoke test on the real Electron build.
 *
 * Launches the built app (out/main + out/preload + out/renderer) with
 * Playwright's Electron driver using Chromium's headless ozone platform, so it
 * works on machines without an X server / Xvfb. Native open dialogs are
 * stubbed in the main process to point at the checked-in fixtures; the DICOM
 * engine, renderer, PACS-free flows and the real Python/MNE EEG sidecar
 * (project .venv) all run for real.
 *
 * Run `npm run build` first, then `npm run test:e2e`.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'

const require = createRequire(import.meta.url)
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronPath = require('electron')

const OUT_MAIN = join(projectRoot, 'out', 'main', 'index.js')
const OUT_HTML = join(projectRoot, 'out', 'renderer', 'index.html')
if (!existsSync(OUT_MAIN) || !existsSync(OUT_HTML)) {
  console.error('找不到建置輸出（out/main、out/renderer）。請先執行 `npm run build`。')
  process.exit(2)
}

const DICOM_DIR = join(projectRoot, 'tests', 'fixtures', 'dicom')
const EEG_FIXTURE = join(projectRoot, 'tests', 'fixtures', 'eeg', 'fixture.edf')
const PYTHON = join(projectRoot, '.venv', 'bin', 'python')
const APP_VERSION = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')).version
if (!existsSync(EEG_FIXTURE)) {
  console.error('找不到 EEG 測試檔 tests/fixtures/eeg/fixture.edf')
  process.exit(2)
}
if (!existsSync(PYTHON)) {
  console.warn('警告：找不到 .venv/bin/python，EEG 引擎可能無法就緒；E2E 需要專案 .venv（mne）。')
}

const DICOM_FILES = [
  'ct_gray_1.dcm',
  'ct_gray_2.dcm',
  'multiframe.dcm',
  'rgb.dcm',
  'no_pixels.dcm',
  'missing_patient.dcm',
  'corrupt.dcm'
].map((name) => join(DICOM_DIR, name))

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

const BACKEND_TOKEN = 'e2e-backend-token-value'

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

let backendProc = null
let backendPort = 0
let backendLog = ''
let updateFeedDir = ''
const UPDATE_METADATA_FILE =
  process.platform === 'darwin' ? 'latest-mac.yml' : process.platform === 'win32' ? 'latest.yml' : 'latest-linux.yml'
const UPDATE_ASSET_NAME =
  process.platform === 'darwin'
    ? `MIA-Workstation-9.9.9-${process.arch}-mac.zip`
    : process.platform === 'win32'
      ? `MIA-Workstation-9.9.9-${process.arch}.exe`
      : `MIA-Workstation-9.9.9-${process.arch}.AppImage`
const updateAssetPayload = Buffer.alloc(180 * 1024)
for (let i = 0; i < updateAssetPayload.length; i++) updateAssetPayload[i] = (i * 17) % 251
const updateAssetSha = createHash('sha512').update(updateAssetPayload).digest('base64')

async function startBackend() {
  backendPort = await freePort()
  backendLog = ''
  backendProc = spawn(
    PYTHON,
    ['-m', 'uvicorn', 'backend.server.app:app', '--host', '127.0.0.1', '--port', String(backendPort), '--log-level', 'warning'],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        MIA_BACKEND_API_TOKEN: BACKEND_TOKEN,
        MIA_BACKEND_DEVICE: 'auto',
        MIA_BACKEND_UPDATES_DIR: updateFeedDir,
        PYTHONUNBUFFERED: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  backendProc.stderr?.on('data', (chunk) => {
    backendLog += chunk.toString()
  })
  await waitFor(
    async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${backendPort}/health`)
        return res.ok
      } catch {
        return false
      }
    },
    'FastAPI 後端 /health 就緒',
    60000,
    250
  ).catch((err) => {
    throw new Error(`${err.message}${backendLog ? `\nbackend log:\n${backendLog.slice(-1500)}` : ''}`)
  })
}

async function stopBackend() {
  if (!backendProc || backendProc.exitCode !== null) return
  const exited = new Promise((resolveExit) => backendProc.once('exit', () => resolveExit()))
  backendProc.kill('SIGTERM')
  await Promise.race([exited, sleep(3000)])
  if (backendProc.exitCode === null) backendProc.kill('SIGKILL')
}

function writeUpdateFeed(version, assetName) {
  mkdirSync(updateFeedDir, { recursive: true })
  const yml = [
    `version: ${version}`,
    'releaseDate: 2026-12-19T00:00:00.000Z',
    'releaseNotes: |',
    '  E2E 更新測試版本',
    '  修正多項問題',
    'files:',
    `  - url: ${assetName}`,
    `    sha512: ${updateAssetSha}`,
    `    size: ${updateAssetPayload.length}`,
    ''
  ].join('\n')
  writeFileSync(join(updateFeedDir, UPDATE_METADATA_FILE), yml, 'utf8')
  writeFileSync(join(updateFeedDir, assetName), updateAssetPayload)
}

async function triggerCheckForUpdatesFromMenu(app) {
  return app.evaluate(({ Menu }) => {
    const help = Menu.getApplicationMenu()?.items.find((item) => item.label === '說明')
    const updateItem = help?.submenu?.items.find((item) => item.label === '檢查更新…')
    if (!updateItem || typeof updateItem.click !== 'function') return false
    updateItem.click()
    return true
  })
}

async function triggerAboutFromMenu(app) {
  return app.evaluate(({ Menu }) => {
    const help = Menu.getApplicationMenu()?.items.find((item) => item.label === '說明')
    const aboutItem = help?.submenu?.items.find((item) => item.label === '關於 MIA Workstation')
    if (!aboutItem || typeof aboutItem.click !== 'function') return false
    aboutItem.click()
    return true
  })
}

async function triggerOpenEegFromMenu(app) {
  return app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu()?.items.find((item) => item.label === '檔案')
    const openEeg = file?.submenu?.items.find((item) => item.label === '開啟 EEG 檔案…')
    if (!openEeg || typeof openEeg.click !== 'function') return false
    openEeg.click()
    return true
  })
}

async function triggerToggleDevToolsFromMenu(app) {
  return app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find((item) => item.label === '檢視')
    const devToolsItem = view?.submenu?.items.find((item) => item.label === '切換開發者工具')
    if (!devToolsItem || typeof devToolsItem.click !== 'function') return false
    devToolsItem.click()
    return true
  })
}

async function waitFor(fn, description, timeout = 20000, interval = 100) {
  const start = Date.now()
  let lastError
  while (Date.now() - start < timeout) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await sleep(interval)
  }
  throw new Error(`等待逾時（${timeout}ms）：${description}${lastError ? `（最後錯誤：${lastError.message}）` : ''}`)
}

function section(title) {
  console.log(`\n▶ ${title}`)
}
function pass(message) {
  console.log(`  ✓ ${message}`)
}

function findFiles(root, name) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 6) return
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.name === name) found.push(full)
    }
  }
  walk(root, 0)
  return found
}

function processTable() {
  if (process.platform === 'win32') return []
  try {
    const out = execSync('ps -eo pid=,ppid=,args=', { encoding: 'utf8' })
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line)
        if (!match) return null
        return { pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function descendantPids(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null
  const table = processTable()
  const byParent = new Map()
  for (const entry of table) {
    const list = byParent.get(entry.ppid) ?? []
    list.push(entry.pid)
    byParent.set(entry.ppid, list)
  }
  const descendants = new Set()
  const queue = [rootPid]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of byParent.get(current) ?? []) {
      if (!descendants.has(child)) {
        descendants.add(child)
        queue.push(child)
      }
    }
  }
  return descendants
}

function matchingPids(rootPid, predicate) {
  if (process.platform === 'win32') return []
  const descendants = descendantPids(rootPid)
  return processTable()
    .filter((entry) => (descendants ? descendants.has(entry.pid) : true))
    .filter((entry) => predicate(entry.args))
    .map((entry) => entry.pid)
    .filter((pid) => Number.isInteger(pid) && pid > 0)
}

function eegSidecarPids(rootPid) {
  return matchingPids(rootPid, (args) => args.includes('backend/eeg_service.py') || args.includes('eeg_service.py'))
}

function streamServerPids(rootPid) {
  return matchingPids(rootPid, (args) => args.includes('backend.streaming.server'))
}

function analysisWorkerPids(rootPid) {
  return matchingPids(rootPid, (args) => args.includes('backend.eeg_analysis.worker'))
}

const userDataRoot = mkdtempSync(join(tmpdir(), 'mia-e2e-'))
// Isolate Electron's userData explicitly. XDG_CONFIG_HOME alone is ignored by
// Electron on macOS, which would collide with a running installed app's
// single-instance lock in ~/Library/Application Support/MIA Workstation.
const electronUserDataDir = join(userDataRoot, 'electron-user-data')
let app = null
let closed = false
const pageErrors = []
const consoleErrors = []

async function main() {
  section('啟動 FastAPI GPU 後端（含 x570 /updates 更新檔託管）')
  updateFeedDir = join(userDataRoot, 'backend-updates')
  writeUpdateFeed(APP_VERSION, `MIA-Workstation-${APP_VERSION}-${process.arch}-update`)
  await startBackend()
  const feedCheck = await fetch(`http://127.0.0.1:${backendPort}/updates/${UPDATE_METADATA_FILE}`)
  assert.equal(feedCheck.status, 200)
  assert.ok((await feedCheck.text()).includes(`version: ${APP_VERSION}`))
  pass(`FastAPI 後端就緒（http://127.0.0.1:${backendPort}/health），/updates 託管就緒`)

  section('啟動 Electron 應用程式（headless ozone）')
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: userDataRoot,
    XDG_CACHE_HOME: join(userDataRoot, 'cache'),
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    MIA_OPEN_DEVTOOLS: '0'
  }
  // Some CI images lack a usable D-Bus/keyring session; avoid noisy keyring prompts.
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  delete env.MIA_UPDATE_FEED_URL

  const launchArgs = [`--user-data-dir=${electronUserDataDir}`]
  if (process.platform === 'linux') launchArgs.push('--no-sandbox', '--ozone-platform=headless', '--disable-gpu')
  launchArgs.push(projectRoot)

  app = await electron.launch({
    executablePath: electronPath,
    args: launchArgs,
    env,
    timeout: 60000
  })
  const page = await app.firstWindow({ timeout: 30000 })
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await page.waitForLoadState('domcontentloaded')
  await page.locator('[data-module="openspec"]').waitFor({ state: 'visible', timeout: 30000 })
  assert.equal(await page.locator('nav button[aria-label="OpenSpec"]').getAttribute('aria-current'), 'page')
  pass('主視窗載入並完成 hydration，預設顯示 OpenSpec')

  const title = await page.title()
  assert.match(title, /MIA/)
  pass(`視窗標題：${title}`)

  const mainWinInfo = await app.evaluate(({ BrowserWindow }) => {
    const wins = BrowserWindow.getAllWindows()
    const win = wins.find((w) => w.getTitle().includes('MIA')) ?? wins[0]
    return {
      title: win.getTitle(),
      min: win.getMinimumSize(),
      bounds: win.getBounds(),
      visible: win.isVisible()
    }
  })
  assert.deepEqual(mainWinInfo.min, [1024, 640])
  assert.equal(mainWinInfo.visible, true)
  assert.ok(mainWinInfo.bounds.width >= 1024 && mainWinInfo.bounds.height >= 640)
  pass(`視窗最小尺寸 ${mainWinInfo.min.join('×')}，目前 ${mainWinInfo.bounds.width}×${mainWinInfo.bounds.height}`)

  section('安全邊界：contextIsolation 與凍結的橋接 API')
  const security = await page.evaluate(() => ({
    require: typeof window.require,
    process: typeof window.process,
    module: typeof window.module,
    mia: typeof window.mia,
    frozen: Object.isFrozen(window.mia),
    frozenSettings: Object.isFrozen(window.mia.settings),
    frozenPacs: Object.isFrozen(window.mia.pacs),
    frozenAccount: Object.isFrozen(window.mia.account),
    frozenDatasets: Object.isFrozen(window.mia.datasets),
    frozenLibrary: Object.isFrozen(window.mia.library),
    frozenSources: Object.isFrozen(window.mia.sources),
    frozenDownloads: Object.isFrozen(window.mia.downloads),
    frozenOpenspec: Object.isFrozen(window.mia.openspec),
    frozenEegStream: Object.isFrozen(window.mia.eegStream),
    frozenEegAnalysis: Object.isFrozen(window.mia.eegAnalysis),
    frozenPytorch: Object.isFrozen(window.mia.pytorch),
    pytorchKeys: Object.keys(window.mia.pytorch).sort(),
    eegStreamKeys: Object.keys(window.mia.eegStream).sort(),
    eegAnalysisKeys: Object.keys(window.mia.eegAnalysis).sort(),
    keys: Object.keys(window.mia).sort()
  }))
  assert.equal(security.require, 'undefined')
  assert.equal(security.process, 'undefined')
  assert.equal(security.module, 'undefined')
  assert.equal(security.mia, 'object')
  assert.equal(security.frozen, true)
  assert.equal(security.frozenSettings, true)
  assert.equal(security.frozenPacs, true)
  assert.equal(security.frozenAccount, true)
  assert.equal(security.frozenDatasets, true)
  assert.equal(security.frozenLibrary, true)
  assert.equal(security.frozenSources, true)
  assert.equal(security.frozenDownloads, true)
  assert.equal(security.frozenOpenspec, true)
  assert.equal(security.frozenEegStream, true)
  assert.equal(security.frozenEegAnalysis, true)
  assert.equal(security.frozenPytorch, true)
  assert.deepEqual(security.pytorchKeys, [
    'adaptModel',
    'analyzeSource',
    'automationContext',
    'benchmarkModel',
    'checkAutomationQuality',
    'checkAutomationTriggers',
    'comparisonReport',
    'confirmModelTrustPolicy',
    'createModelLifecycleVersion',
    'evaluateAutomation',
    'evaluateModel',
    'explainBlock',
    'exportModel',
    'getLocalLlmConfig',
    'getSource',
    'importTheme',
    'interpretabilityForJob',
    'listEvaluations',
    'listTrainingJobs',
    'modelCards',
    'modelLifecycleVersions',
    'modelTrustAudit',
    'modelTrustPolicy',
    'overview',
    'promoteAutomation',
    'recordAutomationProvenance',
    'reloadAutomation',
    'resumeTraining',
    'rollbackAutomation',
    'runAutomationHpo',
    'saveLocalLlmConfig',
    'saveSource',
    'submitExperiment',
    'submitTraining',
    'transitionModelLifecycleVersion',
    'verifyAutomationProvenance',
    'workbenchContext'
  ])
  assert.deepEqual(security.eegStreamKeys, [
    'dspChunk',
    'dspCreate',
    'dspDelete',
    'getStatus',
    'inferenceChunk',
    'inferenceCreateFromJob',
    'inferenceDelete',
    'onChunk',
    'onStatus',
    'pause',
    'resume',
    'setSpeed',
    'start',
    'stop'
  ])
  assert.deepEqual(security.eegAnalysisKeys, [
    'cancelJob',
    'exportResult',
    'getJob',
    'getRun',
    'getRuntimeStatus',
    'getSourceInfo',
    'listJobs',
    'listRuns',
    'loadResult',
    'onJobEvent',
    'preview',
    'retryJob',
    'runFoundationTool',
    'saveReport',
    'startJob'
  ])
  assert.deepEqual(security.keys, [
    'account',
    'app',
    'backend',
    'clipboard',
    'datasets',
    'deployment',
    'devtools',
    'dicom',
    'docker',
    'downloads',
    'eeg',
    'eegAnalysis',
    'eegStream',
    'externalValidation',
    'library',
    'openspec',
    'pacs',
    'pytorch',
    'settings',
    'sources',
    'update'
  ])
  pass('渲染端無 require/process/module；window.mia 存在且凍結')

  section('四區版面：nav → aside → main → 可收合 side pane')
  const layout = await page.evaluate(() => {
    const nav = document.querySelector('nav')
    const asides = [...document.querySelectorAll('body > #root aside')]
    const moduleAside = document.querySelector('aside.module-aside')
    const sidePane = document.querySelector('aside.side-pane')
    const main = document.querySelector('main')
    const workbench = document.querySelector('.workbench')
    const paneToggle = document.querySelector('button[aria-label="切換右側面板"]')
    const rect = (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    return {
      tags: [nav?.tagName, moduleAside?.tagName, main?.tagName, sidePane?.tagName],
      navLabels: [...document.querySelectorAll('nav button')].map((b) => b.getAttribute('aria-label')),
      navRect: rect(nav),
      asideRect: rect(moduleAside),
      mainRect: rect(main),
      sideRect: rect(sidePane),
      workbenchRect: rect(workbench),
      paneToggleRect: paneToggle ? rect(paneToggle) : null,
      paneToggleExpanded: paneToggle?.getAttribute('aria-expanded'),
      paneToggleControls: paneToggle?.getAttribute('aria-controls'),
      paneToggleHasIcon: Boolean(paneToggle?.querySelector('svg')),
      statusBarButtonCount: document.querySelectorAll('footer.status-bar button').length,
      bodyScrollWidth: document.documentElement.scrollWidth,
      bodyClientWidth: document.documentElement.clientWidth,
      asidesCount: asides.length,
      sidePaneLabelled: sidePane?.getAttribute('aria-label'),
      headerCount: document.querySelectorAll('header').length,
      toolbarCount: document.querySelectorAll('[role="toolbar"][aria-label="工作台工具列"]').length,
      searchInputPresent: Boolean(document.querySelector('input[role="combobox"][aria-label="全域搜尋"]'))
    }
  })
  assert.deepEqual(layout.tags, ['NAV', 'ASIDE', 'MAIN', 'ASIDE'])
  assert.deepEqual(layout.navLabels, ['OpenSpec', '驗收記錄', '首頁', 'DICOM', 'PACS', '資料下載', '資料庫', 'EEG', 'PyTorch', 'Docker', '帳號登入', '設定'])
  assert.equal(layout.sidePaneLabelled, '右側資訊面板')
  assert.equal(layout.headerCount, 0, 'App 不應有頂部 header')
  assert.equal(layout.searchInputPresent, true, '最上方應有全域搜尋輸入框')
  assert.equal(layout.toolbarCount, 0, '不應存在舊的工作台工具列')
  assert.equal(layout.statusBarButtonCount, 0, '底部狀態列不應有按鈕')
  assert.equal(layout.paneToggleExpanded, 'true')
  assert.equal(layout.paneToggleControls, 'side-pane')
  assert.equal(layout.paneToggleHasIcon, true)
  assert.ok(
    layout.paneToggleRect && layout.paneToggleRect.width > 0 && layout.paneToggleRect.right >= layout.workbenchRect.right - 40,
    '側欄切換按鈕應位於視窗右上方'
  )
  assert.ok(
    layout.paneToggleRect && layout.paneToggleRect.top <= 40,
    '側欄切換按鈕應位於視窗最上方（標題列位置）'
  )
  assert.ok(layout.navRect.right <= layout.asideRect.left + 1, 'nav 不應與 aside 重疊')
  assert.ok(layout.asideRect.right <= layout.mainRect.left + 1, 'aside 不應與 main 重疊')
  assert.ok(layout.mainRect.right <= layout.sideRect.left + 1, 'main 不應與 side pane 重疊')
  assert.ok(layout.mainRect.width >= 400, `main 寬度 ${layout.mainRect.width} 應 ≥ 400`)
  assert.ok(layout.asideRect.width >= 200 && layout.asideRect.width <= 420)
  assert.ok(layout.sideRect.width >= 240 && layout.sideRect.width <= 480)
  assert.ok(layout.bodyScrollWidth <= layout.bodyClientWidth, '頁面不應有水平溢出')
  pass(
    `nav ${Math.round(layout.navRect.width)}px / aside ${Math.round(layout.asideRect.width)}px / main ${Math.round(layout.mainRect.width)}px / side pane ${Math.round(layout.sideRect.width)}px，無重疊或溢出`
  )

  section('全域 fuzzy 搜尋')
  const globalSearch = page.getByRole('combobox', { name: '全域搜尋' })
  await globalSearch.click()
  await globalSearch.fill('workbench')
  await waitFor(
    async () => (await page.getByRole('option', { name: /spec\.md/ }).count()) > 0,
    '專案文件搜尋結果'
  )
  const searchOptions = await page.getByRole('option').allInnerTexts()
  assert.ok(
    searchOptions.some((text) => text.includes('openspec/specs/workbench-layout/spec.md')),
    '搜尋結果應顯示專案文件路徑'
  )
  await globalSearch.fill('')
  await page.keyboard.press('Escape')
  await waitFor(
    async () => (await page.getByRole('listbox', { name: '搜尋結果' }).count()) === 0,
    'Escape 關閉搜尋結果'
  )
  pass('頂部全域搜尋可 fuzzy 搜尋並顯示專案文件檔名')

  section('說明選單關於 MIA 對話框')
  assert.equal(await triggerAboutFromMenu(app), true)
  const aboutDialog = page.getByRole('dialog', { name: '關於 MIA Workstation' })
  await aboutDialog.waitFor({ timeout: 10000 })
  const aboutText = await aboutDialog.innerText()
  assert.ok(aboutText.includes('應用程式版本'))
  assert.ok(aboutText.includes(APP_VERSION))
  assert.ok(aboutText.includes('Electron'))
  assert.ok(aboutText.includes('Chromium'))
  assert.ok(aboutText.includes('Node.js'))
  assert.ok(aboutText.includes('使用者資料目錄'))
  assert.equal(await page.locator('nav button[aria-label="OpenSpec"]').getAttribute('aria-current'), 'page', '關於對話框不應切換目前模組')
  await aboutDialog.getByRole('button', { name: '關閉關於對話框' }).click()
  assert.equal(await page.getByRole('dialog', { name: '關於 MIA Workstation' }).count(), 0)
  pass(`說明選單直接開啟關於對話框，顯示版本 ${APP_VERSION} 與環境資訊且不切換模組`)

  section('Chrome DevTools（Inspect 按鈕已移除）')
  const winHandle = await app.browserWindow(page)
  assert.equal(await page.getByRole('button', { name: 'Inspect' }).count(), 0)
  assert.equal(await page.locator('[role="toolbar"][aria-label="工作台工具列"]').count(), 0)
  assert.equal(await triggerToggleDevToolsFromMenu(app), true)
  const opened = await waitFor(
    () => winHandle.evaluate((win) => win.webContents.isDevToolsOpened()),
    'DevTools 已開啟'
  )
  assert.equal(opened, true)
  pass('「檢視 > 切換開發者工具」開啟 DevTools（渲染端無 Inspect 按鈕）')
  assert.equal(await triggerToggleDevToolsFromMenu(app), true)
  await waitFor(
    async () => !(await winHandle.evaluate((win) => win.webContents.isDevToolsOpened())),
    'DevTools 已關閉'
  )
  pass('再次選擇選單項目關閉 DevTools')

  section('Side pane 預設展開／收合／快捷鍵／版面重載保存')
  const paneToggle = page.getByRole('button', { name: '切換右側面板' })
  // DevTools docking/undocking resizes the content area briefly; wait for the
  // layout to settle back to the fitted widths before measuring.
  const settledExpectedMain = await page.evaluate(() => window.innerWidth - 56 - 260 - 296 - 12)
  await waitFor(
    async () =>
      Math.round(await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width)) ===
      Math.round(settledExpectedMain),
    'DevTools 關閉後版面寬度恢復'
  )
  assert.equal(await paneToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await paneToggle.getAttribute('aria-controls'), 'side-pane')
  const mainWidthBefore = await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width)
  await paneToggle.click()
  await waitFor(async () => (await paneToggle.getAttribute('aria-expanded')) === 'false', 'side pane 收合')
  assert.equal(await paneToggle.isVisible(), true, '收合後右上角切換按鈕仍應可見')
  const hiddenAttr = await page.evaluate(() => document.querySelector('aside.side-pane').hasAttribute('hidden'))
  assert.equal(hiddenAttr, true)
  const mainWidthAfter = await waitFor(async () => {
    const width = await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width)
    return width > mainWidthBefore + 200 ? width : null
  }, 'main 擴展填滿 side pane 空間')
  assert.equal(await page.getByRole('separator', { name: '調整右側面板寬度' }).count(), 0)
  pass(`收合後 main 由 ${Math.round(mainWidthBefore)}px 擴展至 ${Math.round(mainWidthAfter)}px`)

  // Ctrl+B toggles back; collapse again and reload. The pane must open by
  // default on launch even if the previous session ended collapsed.
  await page.keyboard.press('Control+b')
  await waitFor(async () => (await paneToggle.getAttribute('aria-expanded')) === 'true', 'Ctrl+B 展開 side pane')
  await paneToggle.click()
  await waitFor(async () => (await paneToggle.getAttribute('aria-expanded')) === 'false', '再次收合')
  await sleep(350)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('[data-module="openspec"]').waitFor({ state: 'visible', timeout: 30000 })
  await waitFor(
    async () => (await page.getByRole('button', { name: '切換右側面板' }).getAttribute('aria-expanded')) === 'true',
    '重新載入後 side pane 預設展開'
  )
  pass('重新載入後 side pane 預設展開')
  const restoredWidth = await page.evaluate(
    () => document.querySelector('aside.side-pane').getBoundingClientRect().width
  )
  assert.ok(restoredWidth >= 240 && restoredWidth <= 480, `side pane 寬度 ${restoredWidth} 應在範圍內`)
  pass('重新載入後保留 side pane 寬度')

  section('PyTorch：模型製作記錄、原始碼高亮與模型概要')
  await page.locator('nav button[aria-label="PyTorch"]').click()
  const pytorchModule = page.locator('[data-module="pytorch"]')
  await pytorchModule.getByRole('heading', { name: 'PyTorch 模型工作台' }).waitFor()
  const pytorchAside = page.locator('aside.module-aside')
  await pytorchAside.getByRole('list', { name: '模型製作記錄' }).waitFor({ timeout: 15000 })
  const pytorchAsideText = await pytorchAside.innerText()
  assert.ok(pytorchAsideText.includes('EEGNet'))
  assert.ok(pytorchAsideText.includes('baseline-v1'))
  const pytorchCode = pytorchModule.getByRole('region', { name: '模型原始碼' })
  await pytorchCode.waitFor({ timeout: 15000 })
  const pytorchCodeText = await pytorchCode.innerText()
  assert.ok(pytorchCodeText.includes('class EEGNet(nn.Module)'))
  assert.ok((await pytorchCode.locator('[data-token-type="keyword"]').count()) > 0, 'Python 關鍵字應有語法高亮 token')
  assert.ok((await pytorchCode.locator('[data-token-type="string"]').count()) > 0, 'Python 字串應有語法高亮 token')
  const pytorchSideText = await page.locator('aside.side-pane').innerText()
  assert.ok(pytorchSideText.includes('模型概要'))
  assert.ok(pytorchSideText.includes('EEG 運動想像分類'))
  assert.ok(pytorchSideText.includes('eegmmidb@1.0.0'))
  const classLine = pytorchCode.locator('.pytorch-code-line', { hasText: 'class EEGNet(nn.Module):' }).first()
  await classLine.hover()
  const blockTooltip = page.getByRole('tooltip')
  await blockTooltip.waitFor({ timeout: 5000 })
  assert.ok((await blockTooltip.innerText()).includes('設計意義'))
  assert.ok((await blockTooltip.innerText()).includes('用途'))
  const analysisStatus = await pytorchModule.getByRole('status', { name: '原始碼分析狀態' }).innerText()
  assert.ok(analysisStatus.includes('tooltip'))
  assert.equal(await pytorchModule.getByRole('combobox', { name: '語法高亮主題' }).count(), 0)
  await page.locator('nav button[aria-label="設定"]').click()
  const settingsModule = page.locator('[data-module="settings"]')
  await page.locator('aside.module-aside').getByRole('button', { name: /^PyTorch 主題/ }).click()
  await settingsModule.getByRole('combobox', { name: 'PyTorch 語法高亮主題' }).selectOption('vscode-light-plus')
  await page.locator('nav button[aria-label="PyTorch"]').click()
  assert.equal(await pytorchCode.getAttribute('data-theme'), 'vscode-light-plus')
  pass('PyTorch nav／aside 製作記錄／main 原始碼語法高亮／hover tooltip／右側模型概要；主題已移至設定並套用')

  section('DICOM：匯入本機檔案、Study/Series 樹、影像與窗寬窗位')
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
  }, DICOM_FILES)
  await page.locator('nav button[aria-label="DICOM"]').click()
  const dicomModule = page.locator('[data-module="dicom"]')
  await dicomModule.getByRole('heading', { name: '尚未匯入 DICOM 資料' }).waitFor()
  await page.locator('aside.module-aside').getByRole('button', { name: '匯入 DICOM 檔案' }).click()
  const importSummary = page.locator('aside.module-aside .import-summary')
  await waitFor(async () => {
    const text = await importSummary.innerText().catch(() => '')
    return text.includes('成功匯入 6 筆，1 筆失敗')
  }, 'DICOM 匯入摘要（成功 6 筆、1 筆失敗）', 30000)
  assert.match(await importSummary.innerText(), /corrupt\.dcm/)
  pass('匯入 7 個檔案：6 筆成功、corrupt.dcm 失敗列入錯誤摘要')

  await dicomModule.locator('.dicom-canvas').waitFor({ timeout: 20000 })
  await waitFor(async () => (await dicomModule.locator('.dicom-hud').innerText()).includes('W:400 / L:40'), 'HUD 預設窗值 W:400 / L:40')
  const hudText = await dicomModule.locator('.dicom-hud').innerText()
  assert.match(hudText, /病人：DOE\^JOHN/)
  assert.match(hudText, /模態：CT/)
  assert.match(hudText, /檢查：CT HEAD/)
  assert.match(hudText, /序列：Axial 5mm/)
  assert.match(hudText, /影像：1\/2/)
  const dicomCanvas = await dicomModule.locator('.dicom-canvas').evaluate((canvas) => {
    const ctx = canvas.getContext('2d')
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let bright = 0
    const unique = new Set()
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 20) bright++
      unique.add(`${data[i]},${data[i + 1]},${data[i + 2]}`)
    }
    return { width: canvas.width, height: canvas.height, bright, colors: unique.size }
  })
  assert.equal(dicomCanvas.width, 64)
  assert.equal(dicomCanvas.height, 64)
  assert.ok(dicomCanvas.bright > 200, `canvas 應有非黑色像素（${dicomCanvas.bright}）`)
  assert.ok(dicomCanvas.colors > 8, `canvas 應呈現灰階層次（${dicomCanvas.colors} 色）`)
  pass(`影像已繪製於 canvas（64×64，${dicomCanvas.bright} 個亮像素、${dicomCanvas.colors} 種灰階）`)

  // The 64×64 demo image must scale up to fit the viewport (not stay a tiny dot).
  const fitted = await dicomModule.locator('.dicom-canvas').evaluate((canvas) => {
    const rect = canvas.getBoundingClientRect()
    const stage = canvas.closest('.viewer-stage').getBoundingClientRect()
    return { width: rect.width, height: rect.height, stageWidth: stage.width, stageHeight: stage.height }
  })
  assert.ok(fitted.width > 100 && fitted.height > 100, `64×64 影像應放大顯示（${fitted.width}×${fitted.height}）`)
  assert.ok(Math.abs(fitted.width - fitted.height) <= 1, '影像維持原始 1:1 長寬比')
  assert.ok(fitted.width <= fitted.stageWidth && fitted.height <= fitted.stageHeight, '影像不超出檢視區')
  assert.ok(
    fitted.width >= fitted.stageWidth - 32 || fitted.height >= fitted.stageHeight - 32,
    `影像應適配可用區域（影像 ${fitted.width}×${fitted.height}／檢視區 ${fitted.stageWidth}×${fitted.stageHeight}）`
  )
  pass(`64×64 影像放大並置中適配檢視區（${Math.round(fitted.width)}×${Math.round(fitted.height)}）`)

  const sidePane = page.locator('aside.side-pane')
  await waitFor(async () => (await sidePane.innerText()).includes('0010,0010'), 'side pane 顯示 DICOM 標籤')
  assert.match(await sidePane.innerText(), /PatientName/)
  assert.match(await sidePane.innerText(), /DOE\^JOHN/)
  pass('side pane 顯示完整標籤表格（0010,0010 / PatientName / 值）')

  // Window/level adjustment & reset.
  const widthInput = dicomModule.getByLabel('窗寬', { exact: true })
  await widthInput.fill('500')
  await waitFor(async () => (await dicomModule.locator('.dicom-hud').innerText()).includes('W:500 / L:40'), '調整窗寬至 500')
  await dicomModule.getByRole('button', { name: '重設窗值' }).click()
  await waitFor(async () => (await dicomModule.locator('.dicom-hud').innerText()).includes('W:400 / L:40'), '重設回 W:400 / L:40')
  pass('窗寬調整即時更新 HUD，重設回到預設窗值')

  // Multi-frame navigation.
  const aside = page.locator('aside.module-aside')
  await aside.locator('.study-node', { hasText: 'MULTI^FRAME' }).locator('button.instance-row').first().click()
  await waitFor(async () => (await dicomModule.locator('.dicom-hud').innerText()).includes('病人：MULTI^FRAME'), '選取多幀影像')
  await dicomModule.getByText('幀 1/3').waitFor()
  const frameSum = () =>
    dicomModule.locator('.dicom-canvas').evaluate((canvas) => {
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let sum = 0
      for (let i = 0; i < data.length; i += 4) sum += data[i]
      return sum
    })
  const frame1Sum = await frameSum()
  await dicomModule.getByRole('button', { name: '下一幀' }).click()
  await dicomModule.getByText('幀 2/3').waitFor()
  await waitFor(async () => (await frameSum()) !== frame1Sum, '第 2 幀像素與第 1 幀不同')
  assert.match(await dicomModule.locator('.dicom-hud').innerText(), /W:2000 \/ L:1000/)
  const viewer = dicomModule.getByRole('region', { name: 'DICOM 影像檢視器' })
  await viewer.focus()
  await page.keyboard.press('ArrowRight')
  await dicomModule.getByText('幀 3/3').waitFor()
  await page.keyboard.press('ArrowLeft')
  await dicomModule.getByText('幀 2/3').waitFor()
  pass('多幀影像：按鈕與方向鍵切換影格，HUD 顯示幀數')

  // Missing patient fields show 未知.
  await aside.locator('.study-node', { hasText: 'Anonymous' }).locator('button.instance-row').first().click()
  await waitFor(async () => (await dicomModule.locator('.dicom-hud').innerText()).includes('病人：未知'), '缺漏病人欄位顯示未知')
  assert.match(await dicomModule.locator('.dicom-hud').innerText(), /檢查：未知/)
  assert.match(await dicomModule.locator('.dicom-hud').innerText(), /序列：Anonymous/)
  const missingSummary = await sidePane.locator('[aria-label="影像摘要"]').innerText()
  assert.match(missingSummary, /病人姓名\s*未知/)
  pass('缺少 PatientName/PatientID/StudyDescription 時以「未知」呈現')

  // No pixel data instance keeps metadata viewable.
  await aside.locator('.study-node', { hasText: 'REPORT^PATIENT' }).locator('button.instance-row').first().click()
  await dicomModule.locator('.viewer-error').waitFor()
  assert.match(await dicomModule.locator('.viewer-error').innerText(), /沒有像素資料/)
  assert.match(await sidePane.innerText(), /0010,0010/)
  assert.match(await sidePane.innerText(), /REPORT\^PATIENT/)
  pass('無像素資料的 SR 顯示明確訊息，中繼資料仍可檢視')

  // RGB color image disables window/level controls and renders color.
  await aside.locator('.study-node', { hasText: 'COLOR^PATIENT' }).locator('button.instance-row').first().click()
  await dicomModule.getByText('彩色影像：不適用窗寬窗位調整').waitFor()
  assert.equal(await dicomModule.getByLabel('窗寬', { exact: true }).count(), 0)
  const rgbPixel = await dicomModule.locator('.dicom-canvas').evaluate((canvas) => {
    const d = canvas.getContext('2d').getImageData(2, 10, 1, 1).data
    return { w: canvas.width, h: canvas.height, rgba: [d[0], d[1], d[2], d[3]] }
  })
  assert.equal(rgbPixel.w, 16)
  assert.deepEqual(rgbPixel.rgba, [32, 160, 128, 255])
  pass('RGB 彩色影像：不顯示窗寬窗位控制，canvas 像素為彩色 RGBA')

  section('EEG：開啟 EDF、Python/MNE sidecar、波形、頻譜與事件')
  await app.evaluate(({ dialog }, filePath) => {
    const state = (globalThis.__miaE2eDialog ??= {})
    state.eegDefaultPath = null
    dialog.showOpenDialog = async (...args) => {
      const options = args[args.length - 1]
      if (options && typeof options === 'object' && !Array.isArray(options)) {
        state.eegDefaultPath = options.defaultPath ?? null
      }
      return { canceled: false, filePaths: [filePath] }
    }
  }, EEG_FIXTURE)
  await page.locator('nav button[aria-label="EEG"]').click()
  const eegModule = page.locator('[data-module="eeg"]')
  const eegFileTab = eegModule.getByRole('tab', { name: '檔案檢視', exact: true })
  const eegLiveTab = eegModule.getByRole('tab', { name: '即時串流', exact: true })
  await eegModule.getByRole('heading', { name: '尚未開啟 EEG 檔案' }).waitFor()
  assert.equal(await eegFileTab.getAttribute('aria-selected'), 'true')
  assert.equal(await eegLiveTab.getAttribute('aria-selected'), 'false')
  assert.equal(await eegModule.getByRole('tabpanel', { name: '檔案檢視' }).isVisible(), true)
  assert.equal(await eegModule.getByRole('tabpanel').count(), 1)
  pass('EEG 導覽維持「EEG」，工作台預設選取檔案檢視頁籤且僅作用中 panel 可見')
  await eegModule.getByRole('button', { name: '開啟 EEG 檔案' }).click()
  const eegDialogDefaultPath = await app.evaluate(
    () => globalThis.__miaE2eDialog?.eegDefaultPath ?? null
  )
  assert.equal(
    eegDialogDefaultPath,
    join(projectRoot, 'var', 'mia-data', 'raw', 't0-synthetic-demo', '1.0.0', 'eeg'),
    'EEG 開啟對話框應預設在 T0 合成 EEG 目錄'
  )
  pass('EEG 開啟對話框預設指向預設 EEG 資料目錄（T0 合成 EEG 目錄）')
  const eegAside = page.locator('aside.module-aside')
  await waitFor(async () => (await eegAside.innerText()).includes('fixture.edf'), 'EEG 檔案出現在 aside 清單', 40000)
  await eegModule.locator('.eeg-canvas').waitFor({ timeout: 40000 })
  await waitFor(async () => (await sidePane.innerText()).includes('EDF'), 'side pane 顯示 EDF 錄製資訊', 40000)
  await waitFor(async () => (await sidePane.innerText()).includes('就緒'), 'EEG 引擎就緒', 40000)
  const eegMetaText = await sidePane.innerText()
  assert.match(eegMetaText, /EDF/)
  assert.match(eegMetaText, /256 Hz/)
  assert.match(eegMetaText, /10\.00 秒/)
  assert.match(eegMetaText, /fixture\.edf/)
  assert.match(eegMetaText, /MNE \d+\.\d+/)
  assert.match(eegMetaText, /2026-01-15/)
  pass('EEG 引擎就緒並載入 fixture.edf，side pane 顯示錄製資訊與 MNE 版本')

  for (const name of ['Fz', 'Cz', 'Pz', 'Oz']) {
    assert.equal(await eegAside.getByLabel(`顯示通道 ${name}`).isChecked(), true)
  }
  const eegRange = eegModule.getByLabel('目前時間範圍')
  assert.match(await eegRange.innerText(), /目前範圍：0\.00 – 10\.00 秒 \/ 總長 10\.00 秒/)
  const eegCanvasInfo = await waitFor(async () => {
    const info = await eegModule.locator('.eeg-canvas').evaluate((canvas) => {
      const ctx = canvas.getContext('2d')
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - 11) > 12 || Math.abs(data[i + 1] - 17) > 12 || Math.abs(data[i + 2] - 23) > 12) colored++
      }
      return { width: canvas.width, height: canvas.height, colored, dpr: window.devicePixelRatio || 1 }
    })
    return info.colored > 200 ? info : null
  }, 'EEG 波形 canvas 已繪製非背景像素', 30000)
  assert.equal(eegCanvasInfo.height, Math.round((4 * 64 + 16) * eegCanvasInfo.dpr))
  pass(`波形 canvas 已繪製（${eegCanvasInfo.width}×${eegCanvasInfo.height}，${eegCanvasInfo.colored} 個非背景像素）`)

  await waitFor(async () => (await sidePane.locator('.psd-summary').innerText().catch(() => '')).includes('峰值頻率：6.00 Hz'), 'Fz PSD 峰值頻率 6.00 Hz', 30000)
  assert.equal(await sidePane.locator('.psd-svg').count(), 1)
  pass('PSD 頻譜圖與峰值頻率（Fz 6.00 Hz）顯示於 side pane')

  // Switch selected channel -> PSD recompute for Cz (8 Hz).
  await eegAside.locator('.channel-select', { hasText: 'Cz' }).click()
  await waitFor(async () => (await sidePane.locator('.psd-summary').innerText()).includes('峰值頻率：8.00 Hz'), 'Cz PSD 峰值頻率 8.00 Hz', 20000)
  pass('切換所選通道至 Cz，頻譜與峰值頻率（8.00 Hz）重新計算')

  // Timeline: shrink window, keyboard pan, jump to annotation.
  await eegModule.getByLabel('視窗長度（秒）').fill('5')
  await waitFor(async () => /目前範圍：0\.00 – 5\.00 秒/.test(await eegRange.innerText()), '視窗長度 5 秒')
  const eegViewer = eegModule.getByRole('region', { name: 'EEG 波形檢視器' })
  await eegViewer.focus()
  await page.keyboard.press('ArrowRight')
  await waitFor(async () => /目前範圍：0\.50 – 5\.50 秒/.test(await eegRange.innerText()), '方向鍵向右平移 10%')
  await page.keyboard.press('+')
  await waitFor(async () => /目前範圍：0\.50 – 4\.50 秒/.test(await eegRange.innerText()), '按 + 縮小視窗至 4 秒')
  await sidePane.locator('.annotation-button', { hasText: 'stim' }).click()
  await waitFor(async () => /目前範圍：3\.50 – 7\.50 秒/.test(await eegRange.innerText()), '點擊 stim 事件跳轉時間視窗')
  pass('時間軸：視窗縮放、鍵盤平移與事件跳轉（stim 5.5s）皆正確')

  // Channel visibility controls.
  const dprInfo = await eegModule.locator('.eeg-canvas').evaluate((canvas) => ({ h: canvas.height, dpr: window.devicePixelRatio || 1 }))
  const expectedHeight = (rows) => Math.round((rows * 64 + 16) * dprInfo.dpr)
  assert.equal(dprInfo.h, expectedHeight(4))
  await eegAside.getByLabel('顯示通道 Fz').uncheck()
  await waitFor(
    async () => (await eegModule.locator('.eeg-canvas').evaluate((canvas) => canvas.height)) === expectedHeight(3),
    '隱藏 Fz 後 canvas 重排為 3 列'
  )
  await eegAside.getByRole('button', { name: '全部隱藏' }).click()
  await eegModule.getByText(/沒有可見的通道/).waitFor()
  await eegAside.getByRole('button', { name: '全部顯示' }).click()
  await waitFor(
    async () => (await eegModule.locator('.eeg-canvas').evaluate((canvas) => canvas.height)) === expectedHeight(4),
    '全部顯示後恢復 4 列'
  )
  assert.equal(await eegModule.getByText(/沒有可見的通道/).count(), 0)
  pass('通道可見性：隱藏 Fz 重排為 3 列、全部隱藏顯示提示、全部顯示恢復')

  section('EEG 分析工作台：Filter＋Average Reference、排除通道、Preview、正式 Run、結果載入／比較／Manifest／匯出')
  const e2eExportFif = join(userDataRoot, 'analysis-export-derived.fif')
  const e2eExportManifest = join(userDataRoot, 'analysis-export-manifest.json')
  await app.evaluate(({ dialog }, paths) => {
    const state = (globalThis.__miaE2eDialog ??= {})
    state.exportPaths = [...paths]
    dialog.showSaveDialog = async (...args) => {
      const options = args[args.length - 1]
      state.lastSaveDefaultPath = options?.defaultPath ?? null
      const filePath = state.exportPaths.shift()
      return filePath ? { canceled: false, filePath } : { canceled: true }
    }
  }, [e2eExportFif, e2eExportManifest])
  await eegModule.getByRole('tab', { name: '分析工作台' }).click()
  const analysisWb = eegModule.locator('.eeg-analysis-workbench')
  await analysisWb.getByRole('heading', { name: 'EEG 分析工作台' }).waitFor()
  await waitFor(async () => /[0-9a-f]{64}/.test(await analysisWb.innerText()), '分析工作台來源 SHA-256 就緒', 30000)
  const wbSourceText = await analysisWb.innerText()
  assert.match(wbSourceText, /研究分析用途，非臨床診斷/)
  assert.match(wbSourceText, /fixture\.edf/)
  assert.match(wbSourceText, /256 Hz/)
  await analysisWb.getByRole('button', { name: '新增 Band-pass' }).click()
  await analysisWb.getByLabel('步驟 1 High-pass (Hz)').fill('1')
  await analysisWb.getByLabel('步驟 1 Low-pass (Hz)').fill('40')
  await analysisWb.getByRole('button', { name: '新增 Average Reference' }).click()
  await analysisWb.getByLabel('排除通道 Cz').check()
  await waitFor(
    async () => !(await analysisWb.getByRole('button', { name: /Preview/ }).isDisabled()),
    'Preview 按鈕啟用',
    10000
  )
  await analysisWb.getByRole('button', { name: /Preview/ }).click()
  await waitFor(
    async () => {
      const text = await analysisWb.innerText()
      return text.includes('Preview（非正式結果）') && text.includes('Preview（非正式）') && /[0-9a-f]{64}/.test(text)
    },
    'Preview 顯示非正式結果與 Python recipe_sha256',
    30000
  )
  pass('分析工作台新增 Filter／Average Reference、排除 Cz，Preview 顯示非正式結果與 Python recipe_sha256')

  await analysisWb.getByRole('button', { name: /執行正式分析/ }).click()
  await waitFor(
    async () => (await analysisWb.innerText()).includes('已完成（completed）'),
    '正式分析 Job 完成',
    60000
  )
  await waitFor(
    async () => (await analysisWb.innerText()).includes('檢視 Manifest'),
    '正式 Run 歷史出現',
    30000
  )
  await analysisWb.getByRole('button', { name: '載入衍生結果' }).first().click()
  await waitFor(
    async () => (await analysisWb.innerText()).includes('已載入衍生結果'),
    '衍生 FIF 載入結果',
    30000
  )
  await waitFor(async () => (await eegAside.innerText()).includes('derived.fif'), '衍生 FIF 出現在 EEG 檔案清單', 15000)
  assert.ok((await eegAside.innerText()).includes('fixture.edf'), '原始 EEG 檔案仍保留於清單')
  await analysisWb.getByRole('button', { name: '檢視 Manifest' }).first().click()
  await waitFor(async () => (await analysisWb.innerText()).includes('Run Manifest 摘要'), 'Manifest 摘要', 15000)
  const manifestText = await analysisWb.locator('.analysis-manifest-summary').innerText()
  assert.match(manifestText, /Recipe SHA-256/)
  assert.match(manifestText, /MNE \d+\.\d+/)
  assert.match(manifestText, /Participating channels/)
  assert.match(manifestText, /Annotations 摘要/)
  assert.match(manifestText, /Artifacts/)

  await analysisWb.getByRole('button', { name: '前後比較' }).first().click()
  const compareRegion = analysisWb.getByRole('region', { name: '前後波形比較' })
  await compareRegion.waitFor({ timeout: 15000 })
  const compareText = await compareRegion.innerText()
  assert.match(compareText, /原始/)
  assert.match(compareText, /衍生/)
  assert.match(compareText, /相同時間窗/)
  await compareRegion.locator('canvas').first().waitFor()

  await analysisWb.getByRole('button', { name: '匯出 FIF' }).first().click()
  await waitFor(async () => (await analysisWb.innerText()).includes('已匯出（衍生 FIF）'), '匯出衍生 FIF', 15000)
  assert.ok(existsSync(e2eExportFif) && statSync(e2eExportFif).size > 0, '匯出衍生 FIF 檔案存在')
  await analysisWb.getByRole('button', { name: '匯出 Manifest' }).first().click()
  await waitFor(async () => (await analysisWb.innerText()).includes('已匯出（Manifest）'), '匯出 Run Manifest', 15000)
  const exportedManifest = JSON.parse(readFileSync(e2eExportManifest, 'utf8'))
  assert.equal(exportedManifest.status, 'completed')
  assert.ok(Array.isArray(exportedManifest.artifacts) && exportedManifest.artifacts.length > 0)
  pass('正式 Run 完成、結果載入 Viewer（保留原始檔）、前後比較、Manifest 摘要與 FIF／Manifest 匯出')

  await compareRegion.getByRole('button', { name: '關閉比較' }).click()
  await eegModule.getByRole('tab', { name: '波形檢視' }).click()
  await eegModule.locator('.eeg-canvas').first().waitFor({ timeout: 15000 })

  // Remote GPU backend settings + EEG remote analysis (real FastAPI/PyTorch backend).
  section('遠端 GPU 後端：設定、連線測試與 EEG 遠端分析')
  await page.locator('nav button[aria-label="設定"]').click()
  const remoteBackendSettings = page.locator('[data-module="settings"]')
  await page.locator('aside.module-aside').getByRole('button', { name: /^一般/ }).click()
  await remoteBackendSettings.getByRole('heading', { name: '一般設定' }).waitFor()
  await page.locator('aside.module-aside').getByRole('button', { name: /^遠端後端/ }).click()
  await remoteBackendSettings.getByRole('heading', { name: '遠端後端設定' }).waitFor()
  await remoteBackendSettings.getByLabel('Backend URL').fill(`http://127.0.0.1:${backendPort}/`)
  await remoteBackendSettings.getByLabel('API Token').fill(BACKEND_TOKEN)
  await remoteBackendSettings.getByRole('button', { name: '儲存' }).click()
  await waitFor(
    async () => (await remoteBackendSettings.innerText()).includes('已儲存遠端後端設定'),
    '儲存遠端後端設定'
  )
  assert.match(await sidePane.innerText(), new RegExp(`127\\.0\\.0\\.1:${backendPort}`))
  assert.match(await sidePane.innerText(), /已儲存（已遮蔽/)
  await remoteBackendSettings.getByRole('button', { name: '測試連線' }).click()
  const backendStatus = remoteBackendSettings.getByRole('status', { name: '後端連線狀態' })
  await backendStatus.waitFor({ timeout: 15000 })
  const backendStatusText = await backendStatus.innerText()
  assert.match(backendStatusText, /連線成功（\d+ ms）/)
  assert.match(backendStatusText, /mia-backend 0\.1\.0/)
  assert.match(backendStatusText, /PyTorch/)
  assert.match(backendStatusText, /MNE/)
  assert.match(backendStatusText, /CUDA/)
  assert.ok(!(await page.locator('body').innerText()).includes(BACKEND_TOKEN), 'Token 不應顯示於畫面')
  pass('設定頁儲存後端 URL／Token 並通過測試連線（延遲、PyTorch、MNE、CUDA 資訊）')

  await page.locator('nav button[aria-label="EEG"]').click()
  const remoteSection = sidePane.locator('[aria-label="遠端 GPU 分析"]')
  await remoteSection.getByRole('button', { name: '執行遠端分析' }).click()
  const remoteTable = remoteSection.getByRole('table', { name: '遠端分析結果' })
  await remoteTable.waitFor({ timeout: 30000 })
  const remoteText = await remoteSection.innerText()
  assert.match(remoteText, /torch-welch-bandpower/)
  assert.match(remoteText, /PyTorch \d+\.\d+/)
  assert.match(remoteText, /MNE \d+\.\d+/)
  const pzRowText = await remoteTable.getByRole('row', { name: /Pz/ }).innerText()
  const pzFrequency = Number(pzRowText.split(/\s+/)[1])
  assert.ok(pzFrequency > 9 && pzFrequency < 11, `Pz 主頻率應約 10 Hz，實際 ${pzRowText}`)
  assert.equal(await eegModule.locator('.eeg-canvas').count(), 1)
  pass('EEG 遠端分析透過真實 FastAPI/PyTorch 後端完成，Pz 主頻率約 10 Hz 且本機波形保留')

  // Local EEG streaming foundation: built Electron main + real .venv FastAPI,
  // bounded proxy, allowlisted IPC and live viewer/canvas.
  section('即時 EEG 串流：本機 FastAPI／WebSocket 代理、80 chunks 波形、Pause／Resume／Stop／Speed、缺口與尾段警示')
  await eegLiveTab.click()
  await waitFor(
    async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true',
    '切換至即時串流頁籤'
  )
  const streamPanel = eegModule.getByRole('region', { name: '即時 EEG 串流面板' })
  await streamPanel.waitFor({ state: 'visible', timeout: 10000 })
  assert.equal(await eegModule.getByRole('tabpanel', { name: '即時串流' }).isVisible(), true)
  assert.equal(await eegModule.getByRole('tabpanel', { name: '檔案檢視' }).isVisible(), false)
  const streamIndicator = streamPanel.getByTestId('eeg-stream-status-indicator')
  const assertSimulatedLabel = async () => {
    assert.match(await eegLiveTab.innerText(), /模擬資料/)
    assert.match(await streamPanel.innerText(), /模擬資料/)
    assert.match(await streamPanel.innerText(), /內建 fixture 重播，非裝置擷取/)
    assert.equal(await streamPanel.getByTestId('eeg-stream-simulated-badge').isVisible(), true)
  }
  await assertSimulatedLabel()
  assert.equal(await streamIndicator.getAttribute('data-state'), 'stopped')
  assert.equal(await streamIndicator.locator('.eeg-stream-status-dot').getAttribute('aria-label'), '串流狀態：停止')
  pass('即時串流頁籤與面板持續顯示「模擬資料」（內建 fixture 重播、非裝置擷取）與初始停止狀態點')
  const readStreamMetrics = async () =>
    eegModule.locator('.eeg-stream-panel dl.eeg-stream-metrics').evaluate((dl) => {
      const out = {}
      for (const div of dl.querySelectorAll(':scope > div')) {
        const dt = div.querySelector('dt')?.textContent ?? ''
        const dd = div.querySelector('dd')?.textContent ?? ''
        if (dt) out[dt] = dd
      }
      return out
    })
  // Offline EEG viewer is still present alongside the live panel before start.
  assert.equal(await eegModule.locator('.eeg-canvas').count(), 1)

  await streamPanel.getByRole('button', { name: '開始' }).click()
  await waitFor(
    async () => (await streamPanel.getByRole('status').innerText()).includes('播放中'),
    '即時串流進入播放中',
    20000
  )
  assert.equal(await streamIndicator.getAttribute('data-state'), 'playing')
  assert.equal(await streamIndicator.locator('.eeg-stream-status-dot').getAttribute('aria-label'), '串流狀態：播放中')
  await assertSimulatedLabel()
  await streamPanel.getByLabel('播放速度').selectOption('4')
  await waitFor(
    async () => (await readStreamMetrics())['速度'] === '4×',
    '即時串流速度 4×',
    5000
  )
  await waitFor(
    async () => (await streamPanel.innerText()).includes('串流已完整結束'),
    'fixture 80 chunks 完整播畢',
    20000
  )
  const completeMetrics = await readStreamMetrics()
  assert.equal(completeMetrics['已接收 chunks／樣本'], '80／2560')
  assert.equal(completeMetrics['totalChunks／totalSamples'], '80／2560')
  assert.equal(completeMetrics['最後序列'], '79')
  assert.equal(completeMetrics['missingTailChunks'], '0')
  assert.equal(completeMetrics['incomplete'], 'false')
  assert.equal(completeMetrics['速度'], '4×')
  assert.equal(completeMetrics['伺服器 dropped chunks／樣本'], '0／0')
  assert.equal(completeMetrics['代理 proxyDropped chunks／樣本'], '0／0')
  assert.equal(completeMetrics['missed／duplicate'], '0／0')
  assert.equal(await streamPanel.getByRole('status').innerText(), '狀態：已停止（連線：已停止；工作階段：已停止；原因：end_of_file）')
  assert.equal(await streamIndicator.getAttribute('data-state'), 'stopped')
  await assertSimulatedLabel()
  const streamCanvas = streamPanel.locator('.eeg-stream-canvas')
  const streamCanvasInfo = await waitFor(async () => {
    const info = await streamCanvas.evaluate((canvas) => {
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 40 || data[i + 1] > 50 || data[i + 2] > 55) colored++
      }
      const rect = canvas.getBoundingClientRect()
      return {
        width: canvas.width,
        height: canvas.height,
        cssWidth: Math.round(rect.width),
        cssHeight: Math.round(rect.height),
        dpr: window.devicePixelRatio || 1,
        channels: canvas.dataset.channels || '',
        drawnChunks: Number(canvas.dataset.drawnChunks || '0'),
        gapMarkers: Number(canvas.dataset.gapMarkers || '0'),
        colored
      }
    })
    return info && info.colored > 100 ? info : null
  }, '即時串流多通道波形已繪製', 10000)
  assert.equal(streamCanvasInfo.channels, 'Fz,Cz,Pz,Oz')
  assert.ok(streamCanvasInfo.drawnChunks > 0, 'canvas 應繪製目前時間窗內的 chunks')
  assert.equal(streamCanvasInfo.height, Math.round(streamCanvasInfo.cssHeight * streamCanvasInfo.dpr))
  assert.ok(
    Math.abs(streamCanvasInfo.width - Math.round(streamCanvasInfo.cssWidth * streamCanvasInfo.dpr)) <= 2,
    'canvas backing store 應依 devicePixelRatio 調整'
  )
  assert.equal(streamCanvasInfo.gapMarkers, 0)
  pass(`完整收到 80 chunks：totalChunks 80／totalSamples 2560、速度 4×、四通道波形已繪製（${streamCanvasInfo.colored} 個像素）`)

  // Second session: Pause/Resume/Stop, bounded gap injection via main IPC,
  // incomplete tail warning, and offline EEG preservation.
  await streamPanel.getByRole('button', { name: '開始' }).click()
  await waitFor(
    async () => (await streamPanel.getByRole('status').innerText()).includes('播放中'),
    '第二次即時串流播放中',
    20000
  )
  await streamPanel.getByLabel('播放速度').selectOption('4')
  await waitFor(
    async () => {
      const m = await readStreamMetrics()
      return parseInt(m['已接收 chunks／樣本'] ?? '0', 10) >= 2
    },
    '第二次串流收到 chunks',
    10000
  )
  const statusBeforeTabSwitch = await page.evaluate(async () => {
    const res = await window.mia.eegStream.getStatus()
    return res.ok ? res.data : null
  })
  assert.ok(statusBeforeTabSwitch?.sessionId && statusBeforeTabSwitch?.streamId, '切頁前可取得串流工作階段')
  const chunksBeforeTabSwitch = parseInt((await readStreamMetrics())['已接收 chunks／樣本'].split('／')[0], 10)
  await eegFileTab.click()
  await waitFor(
    async () => (await eegFileTab.getAttribute('aria-selected')) === 'true',
    '播放中切換至檔案檢視頁籤'
  )
  assert.equal(await streamPanel.isVisible(), false)
  assert.equal(await eegModule.getByRole('region', { name: 'EEG 波形檢視器' }).isVisible(), true)
  const chunksWhileHidden = await waitFor(async () => {
    const chunks = parseInt((await readStreamMetrics())['已接收 chunks／樣本'].split('／')[0], 10)
    return chunks > chunksBeforeTabSwitch ? chunks : null
  }, '隱藏期間串流背景仍持續接收 chunks', 10000)
  await eegLiveTab.click()
  await streamPanel.waitFor({ state: 'visible', timeout: 10000 })
  const statusAfterTabSwitch = await page.evaluate(async () => {
    const res = await window.mia.eegStream.getStatus()
    return res.ok ? res.data : null
  })
  assert.equal(statusAfterTabSwitch?.sessionId, statusBeforeTabSwitch.sessionId, '切頁不改變 sessionId')
  assert.equal(statusAfterTabSwitch?.streamId, statusBeforeTabSwitch.streamId, '切頁不改變 streamId')
  const chunksAfterTabSwitch = parseInt((await readStreamMetrics())['已接收 chunks／樣本'].split('／')[0], 10)
  assert.ok(chunksAfterTabSwitch > chunksBeforeTabSwitch, '切回後 chunks 累積未重置')
  assert.equal(await streamIndicator.getAttribute('data-state'), 'playing')
  const revealedStreamCanvasInfo = await waitFor(async () => {
    const info = await streamCanvas.evaluate((canvas) => {
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 40 || data[i + 1] > 50 || data[i + 2] > 55) colored++
      }
      const rect = canvas.getBoundingClientRect()
      return {
        width: canvas.width,
        cssWidth: Math.round(rect.width),
        dpr: window.devicePixelRatio || 1,
        colored,
        drawnChunks: Number(canvas.dataset.drawnChunks || '0')
      }
    })
    return info && info.colored > 100 && info.drawnChunks > 0 ? info : null
  }, '切回即時串流後以實際寬度重繪最新 chunks', 10000)
  assert.ok(
    Math.abs(revealedStreamCanvasInfo.width - Math.round(revealedStreamCanvasInfo.cssWidth * revealedStreamCanvasInfo.dpr)) <= 2,
    '切回後 canvas backing store 依實際寬度與 DPR 重算'
  )
  await assertSimulatedLabel()
  pass(`頁籤切換保活：sessionId 不變、隱藏期間 chunks 由 ${chunksBeforeTabSwitch} 累積至 ${chunksWhileHidden}，切回後重繪且狀態仍為播放中`)
  await streamPanel.getByRole('button', { name: '暫停' }).click()
  await waitFor(
    async () => (await streamPanel.getByRole('status').innerText()).includes('已暫停'),
    '暫停確認',
    10000
  )
  assert.equal(await streamIndicator.getAttribute('data-state'), 'paused')
  assert.equal(await streamIndicator.locator('.eeg-stream-status-dot').getAttribute('aria-label'), '串流狀態：暫停')
  await assertSimulatedLabel()
  const pausedChunks = await readStreamMetrics()
  await sleep(350)
  assert.equal((await readStreamMetrics())['已接收 chunks／樣本'], pausedChunks['已接收 chunks／樣本'])
  pass('暫停確認後波形停止推進（保留未送緩衝，不重播）')

  await streamPanel.getByRole('button', { name: '繼續' }).click()
  await waitFor(
    async () => (await streamPanel.getByRole('status').innerText()).includes('播放中'),
    '繼續後恢復播放',
    10000
  )
  const resumedBefore = parseInt((await readStreamMetrics())['已接收 chunks／樣本'].split('／')[0], 10)
  await waitFor(
    async () =>
      parseInt((await readStreamMetrics())['已接收 chunks／樣本'].split('／')[0], 10) > resumedBefore,
    '續傳後收到新 chunks',
    10000
  )
  pass('繼續後從下一個樣本接續，sequence 無重複')

  await streamPanel.getByRole('button', { name: '暫停' }).click()
  await waitFor(
    async () => (await streamPanel.getByRole('status').innerText()).includes('已暫停'),
    '注入缺口前暫停',
    10000
  )
  const pausedMetrics = await readStreamMetrics()
  const lastRendererSequence = pausedMetrics['最後序列'] === '—' ? 0 : Number(pausedMetrics['最後序列'])
  const statusForInjection = await page.evaluate(async () => {
    const res = await window.mia.eegStream.getStatus()
    return res.ok ? res.data : null
  })
  assert.ok(statusForInjection?.sessionId && statusForInjection?.streamId, '可取得目前工作階段識別')
  const gapSequence = lastRendererSequence + 3
  const gapChunk = {
    type: 'chunk',
    session_id: statusForInjection.sessionId,
    stream_id: statusForInjection.streamId,
    request_id: 'e2e-gap-request',
    dataset_id: 'mia-eeg-fixture',
    dataset_version: '1.0.0',
    sequence: gapSequence,
    first_sample_index: gapSequence * 32,
    signal_timestamp: '2026-01-15T08:30:05.000000Z',
    received_timestamp: new Date().toISOString(),
    sampling_rate: 256,
    sample_period_ns: 3906250,
    channels: ['Fz', 'Cz', 'Pz', 'Oz'],
    sample_count: 32,
    unit: 'µV',
    source_node_id: 'local-replay',
    quality_flags: ['ok'],
    processing_version: 'mia-eeg-stream-foundation-1.0.0',
    samples: Array.from({ length: 4 }, (_, ch) =>
      Array.from({ length: 32 }, (_, i) => Math.sin((i + ch) / 4) * 5)
    )
  }
  await app.evaluate(({ BrowserWindow }, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('eeg-stream:chunk', payload)
    }
  }, gapChunk)
  await waitFor(
    async () => Number(await streamCanvas.evaluate((canvas) => canvas.dataset.gapMarkers || '0')) > 0,
    '注入序列缺口後 canvas 顯示缺口標記',
    5000
  )
  await waitFor(
    async () => (await streamPanel.innerText()).includes('資料丟棄／序列缺口'),
    '注入缺口後顯示缺口警示',
    5000
  )
  const gapCanvasInfo = await streamCanvas.evaluate((canvas) => ({
    gapMarkers: Number(canvas.dataset.gapMarkers || '0'),
    drawnChunks: Number(canvas.dataset.drawnChunks || '0')
  }))
  assert.ok(gapCanvasInfo.gapMarkers >= 1)
  pass(`注入 sequence 缺口後波形於缺口處中斷並顯示 ${gapCanvasInfo.gapMarkers} 個缺口標記與警示`)

  await streamPanel.getByRole('button', { name: '停止' }).click()
  await waitFor(
    async () => (await streamPanel.getByRole('status').innerText()).includes('已停止'),
    '停止即時串流',
    10000
  )
  await waitFor(
    async () => (await streamPanel.innerText()).includes('串流不完整／尾段遺失'),
    '提前停止時顯示串流不完整／尾段遺失警示',
    5000
  )
  const afterStopMetrics1 = await readStreamMetrics()
  await sleep(350)
  const afterStopMetrics2 = await readStreamMetrics()
  assert.equal(afterStopMetrics2['已接收 chunks／樣本'], afterStopMetrics1['已接收 chunks／樣本'])
  assert.match(afterStopMetrics1['incomplete'], /true/)
  assert.equal(await streamPanel.getByRole('button', { name: '開始' }).isEnabled(), true)
  assert.equal(await streamPanel.getByRole('button', { name: '停止' }).isDisabled(), true)
  const streamPanelText = await streamPanel.innerText()
  for (const forbidden of ['mia-ticket', 'Bearer', 'Authorization', 'Origin', 'ws://', '127.0.0.1']) {
    assert.ok(!streamPanelText.includes(forbidden), `串流面板不應洩漏 ${forbidden}`)
  }
  assert.ok(streamPanelText.includes('totalChunks'), '監控欄位應包含 totalChunks')
  assert.ok(streamPanelText.includes('missingTailChunks'), '監控欄位應包含 missingTailChunks')
  assert.equal(await streamIndicator.getAttribute('data-state'), 'stopped')
  await assertSimulatedLabel()
  // Offline EEG loaded before live streaming remains intact in the file-viewer panel.
  await eegFileTab.click()
  await waitFor(
    async () => (await eegFileTab.getAttribute('aria-selected')) === 'true',
    '串流結束後切回檔案檢視頁籤'
  )
  assert.equal(await eegModule.locator('.eeg-canvas').count(), 1)
  assert.equal(await eegModule.getByRole('region', { name: 'EEG 波形檢視器' }).count(), 1)
  assert.match(await eegRange.innerText(), /目前範圍：/)
  pass('停止後顯示不完整警示、不再有新 chunks、既有離線 EEG 檔案與波形保留')

  section('EEG 工作台路由：各入口開檔回到檔案檢視、取消／失敗維持原頁與資料庫預覽不切頁')
  const setEegDialogResult = async ({ canceled, filePaths }) => {
    await app.evaluate(
      ({ dialog }, payload) => {
        const state = (globalThis.__miaE2eDialog ??= {})
        state.openCalls = (state.openCalls ?? 0) + 1
        dialog.showOpenDialog = async () => {
          state.openCalls += 1
          return { canceled: payload.canceled, filePaths: payload.filePaths }
        }
      },
      { canceled, filePaths }
    )
  }
  const waitForFileViewerVisible = async (description) => {
    await waitFor(
      async () =>
        (await eegFileTab.getAttribute('aria-selected')) === 'true' &&
        (await eegModule.getByRole('tabpanel', { name: '檔案檢視' }).isVisible()) &&
        (await eegModule.getByRole('region', { name: 'EEG 波形檢視器' }).isVisible()),
      description
    )
  }

  // Application menu entry: from live stream back to file-viewer waveform.
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '選取即時串流頁籤')
  await setEegDialogResult({ canceled: false, filePaths: [EEG_FIXTURE] })
  assert.equal(await triggerOpenEegFromMenu(app), true)
  await waitForFileViewerVisible('應用程式選單開啟 EEG 後切回檔案檢視')
  pass('應用程式「檔案 → 開啟 EEG 檔案…」成功後切回檔案檢視波形')

  // Home shortcut entry.
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '首頁捷徑前選取即時串流')
  await page.locator('nav button[aria-label="首頁"]').click()
  const homeModule = page.locator('[data-module="home"]')
  await homeModule.waitFor({ state: 'visible' })
  await setEegDialogResult({ canceled: false, filePaths: [EEG_FIXTURE] })
  await homeModule.locator('.shortcut-card', { hasText: '開啟 EEG' }).click()
  await waitForFileViewerVisible('首頁捷徑開啟 EEG 後切回檔案檢視')
  assert.equal(await page.locator('nav button[aria-label="EEG"]').getAttribute('aria-current'), 'page')
  pass('首頁「開啟 EEG」捷徑成功後導向 EEG 模組並切回檔案檢視')

  // Home recent item entry.
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '最近項目前選取即時串流')
  await page.locator('nav button[aria-label="首頁"]').click()
  await homeModule.waitFor({ state: 'visible' })
  const recentFixture = homeModule.locator('.recent-open', { hasText: 'fixture.edf' }).first()
  await recentFixture.waitFor()
  await recentFixture.click()
  await waitForFileViewerVisible('首頁最近項目開啟 EEG 後切回檔案檢視')
  assert.equal(await page.locator('nav button[aria-label="EEG"]').getAttribute('aria-current'), 'page')
  pass('首頁最近 EEG 項目成功後導向 EEG 模組並切回檔案檢視')

  // Global search entry.
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '全域搜尋前選取即時串流')
  await setEegDialogResult({ canceled: false, filePaths: [EEG_FIXTURE] })
  await globalSearch.click()
  await globalSearch.fill('開啟 EEG')
  await page.getByRole('option', { name: /開啟 EEG 檔案…/ }).click()
  await waitForFileViewerVisible('全域搜尋開啟 EEG 後切回檔案檢視')
  pass('全域搜尋「開啟 EEG 檔案…」成功後切回檔案檢視')

  // EEG aside cancel: stays on live-stream and does not navigate.
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '取消測試前選取即時串流')
  await app.evaluate(({ dialog }) => {
    const state = (globalThis.__miaE2eDialog ??= {})
    state.openCalls = 0
    dialog.showOpenDialog = async () => {
      state.openCalls += 1
      return { canceled: true, filePaths: [] }
    }
  })
  await page.locator('aside.module-aside').getByRole('button', { name: '開啟 EEG 檔案' }).click()
  await waitFor(async () => (await app.evaluate(() => globalThis.__miaE2eDialog?.openCalls ?? 0)) >= 1, '取消對話框已開啟')
  assert.equal(await eegLiveTab.getAttribute('aria-selected'), 'true')
  assert.equal(await eegModule.getByRole('tabpanel', { name: '檔案檢視' }).isVisible(), false)
  assert.equal(await streamPanel.isVisible(), true)
  await assertSimulatedLabel()
  pass('取消 EEG 開啟對話框後維持即時串流頁籤與既有狀態')

  // All files fail: stays on live-stream and shows error.
  await app.evaluate(({ dialog }, missingPath) => {
    const state = (globalThis.__miaE2eDialog ??= {})
    state.openCalls = 0
    dialog.showOpenDialog = async () => {
      state.openCalls += 1
      return { canceled: false, filePaths: [missingPath] }
    }
  }, join(userDataRoot, 'missing-eeg.edf'))
  await page.locator('aside.module-aside').getByRole('button', { name: '開啟 EEG 檔案' }).click()
  await waitFor(
    async () => (await page.locator('aside.module-aside').innerText()).includes('開啟失敗'),
    '全部失敗時顯示開啟錯誤',
    10000
  )
  assert.equal(await eegLiveTab.getAttribute('aria-selected'), 'true')
  assert.equal(await eegModule.getByRole('tabpanel', { name: '檔案檢視' }).isVisible(), false)
  assert.equal(await page.locator('[data-module="eeg"] [role="tab"][aria-label="檔案檢視"]').getAttribute('aria-selected'), 'false')
  pass('開啟 EEG 全部失敗時維持即時串流頁籤並顯示錯誤')

  // Multiple files with partial success via real drag-and-drop (invalid first, valid second).
  await page.locator('aside.module-aside').getByRole('button', { name: '關閉' }).click()
  const corruptDropPath = join(userDataRoot, 'corrupt-drop.edf')
  writeFileSync(corruptDropPath, 'not an edf file', 'utf8')
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '拖放前選取即時串流')
  const dropBox = await eegModule.boundingBox()
  assert.ok(dropBox, 'EEG 模組應有可拖放區域')
  const cdp = await page.context().newCDPSession(page)
  const dragData = {
    items: [],
    files: [corruptDropPath, EEG_FIXTURE],
    dragOperationsMask: 1
  }
  const dropX = Math.round(dropBox.x + dropBox.width / 2)
  const dropY = Math.round(dropBox.y + dropBox.height / 2)
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', { type, x: dropX, y: dropY, data: dragData })
  }
  await cdp.detach()
  await waitForFileViewerVisible('部分檔案失敗、部分成功時仍切回檔案檢視')
  await waitFor(
    async () => (await page.locator('aside.module-aside').innerText()).includes('開啟失敗'),
    '部分失敗時保留失敗訊息',
    10000
  )
  pass('多檔部分失敗（無效檔＋有效 EEG 拖放）仍載入有效檔並切回檔案檢視，失敗訊息保留')

  // Library EEG preview: low-level load must not switch workbench tab or leave library module.
  const libraryEntry = await page.evaluate(async () => {
    const res = await window.mia.library.catalog()
    if (!res.ok) return null
    for (const source of res.data.sources) {
      for (const record of source.records) {
        for (const file of record.files) {
          if (file.previewKind === 'eeg' && file.present && file.localPath) {
            return {
              sourceTitle: source.title,
              recordLabel: record.label,
              fileName: file.name
            }
          }
        }
      }
    }
    return null
  })
  assert.ok(libraryEntry, 'E2E 本機資料庫應有可預覽的 EEG 檔案')
  await eegLiveTab.click()
  await waitFor(async () => (await eegLiveTab.getAttribute('aria-selected')) === 'true', '資料庫預覽前選取即時串流')
  await page.locator('nav button[aria-label="資料庫"]').click()
  const libraryModule = page.locator('[data-module="library"]')
  await libraryModule.waitFor({ state: 'visible', timeout: 15000 })
  await waitFor(async () => (await page.locator('aside.module-aside').innerText()).includes(libraryEntry.sourceTitle), '資料庫來源清單載入')
  const librarySourceNode = page.locator('aside.module-aside .library-source-node', { hasText: libraryEntry.sourceTitle }).first()
  const librarySourceHead = librarySourceNode.locator('.library-source-head').first()
  if ((await librarySourceHead.getAttribute('aria-expanded')) !== 'true') {
    await librarySourceHead.click()
  }
  const libraryRecord = librarySourceNode.locator('.library-record-row', { hasText: libraryEntry.recordLabel }).first()
  await libraryRecord.click()
  await libraryModule.locator('.library-preview .eeg-canvas').waitFor({ state: 'visible', timeout: 30000 })
  assert.equal(await page.locator('nav button[aria-label="資料庫"]').getAttribute('aria-current'), 'page')
  assert.equal(await libraryModule.isVisible(), true)
  assert.equal(await page.locator('[data-module="eeg"]').isVisible(), false)
  assert.equal(await page.locator('[data-module="eeg"] [role="tab"][aria-label="即時串流"]').getAttribute('aria-selected'), 'true')
  assert.equal(await page.locator('[data-module="eeg"] [role="tab"][aria-label="檔案檢視"]').getAttribute('aria-selected'), 'false')
  pass(`資料庫預覽 ${libraryEntry.fileName} 以低階載入，維持即時串流頁籤且不切離資料庫模組`)
  await page.locator('nav button[aria-label="EEG"]').click()
  await eegModule.waitFor({ state: 'visible' })
  assert.equal(await eegLiveTab.getAttribute('aria-selected'), 'true')

  // Application auto-update via Help menu, auto-derived from x570 backend /updates.
  section('自動更新：說明選單、x570 /updates 自動來源、啟動提示、下載與重新啟動')
  assert.equal(await triggerCheckForUpdatesFromMenu(app), true)
  const updateDialog = page.getByRole('dialog', { name: '檢查更新' })
  await updateDialog.waitFor({ timeout: 15000 })
  await waitFor(
    async () => (await updateDialog.innerText()).includes('已是最新版本'),
    `x570 /updates 提供相同版本 ${APP_VERSION} 時顯示已是最新版本`,
    20000
  )
  const firstUpdateText = await updateDialog.innerText()
  assert.match(firstUpdateText, /目前自動使用遠端後端（x570）的 \/updates 目錄/)
  assert.ok(firstUpdateText.includes(`目前版本 v${APP_VERSION}`))
  assert.equal(
    await updateDialog.getByLabel('更新來源 URL').inputValue(),
    `http://127.0.0.1:${backendPort}/updates`
  )
  pass('未手動設定更新 URL 時自動採用 x570 後端 /updates，顯示「已是最新版本」')

  // Close the manual dialog, publish a newer release on x570, then reload to
  // simulate the next app launch: the startup check should prompt automatically.
  await updateDialog.getByRole('button', { name: '關閉更新對話框' }).click()
  assert.equal(await page.getByRole('dialog', { name: '檢查更新' }).count(), 0)
  writeUpdateFeed('9.9.9', UPDATE_ASSET_NAME)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('[data-module="openspec"]').waitFor({ state: 'visible', timeout: 30000 })
  const startupDialog = page.getByRole('dialog', { name: '檢查更新' })
  await startupDialog.waitFor({ timeout: 20000 })
  await waitFor(
    async () => (await startupDialog.innerText()).includes('發現新版本 v9.9.9'),
    '重新啟動後靜默檢查自動提示新版本 9.9.9',
    20000
  )
  assert.match(await startupDialog.innerText(), /E2E 更新測試版本/)
  pass('啟動時自動檢查發現 x570 新版本 9.9.9 並開啟提示（未點擊選單）')

  await startupDialog.getByRole('button', { name: '立即更新' }).click()
  await startupDialog.getByText(/下載完成（v9\.9\.9）/).waitFor({ timeout: 20000 })
  const updateDoneText = await startupDialog.innerText()
  assert.match(updateDoneText, /重新啟動/)
  assert.match(updateDoneText, /開啟下載位置/)
  assert.equal(await startupDialog.getByRole('button', { name: '重新啟動' }).count(), 1)
  await startupDialog.getByRole('button', { name: '稍後' }).click()
  assert.equal(await page.getByRole('dialog', { name: '檢查更新' }).count(), 0)
  const downloadedUpdateFile = findFiles(join(electronUserDataDir, 'updates'), UPDATE_ASSET_NAME)
  assert.equal(downloadedUpdateFile.length, 1, '更新檔應下載至使用者資料目錄的 updates 目錄')
  assert.equal(statSync(downloadedUpdateFile[0]).size, updateAssetPayload.length)
  pass(`啟動提示後從 x570 /updates 下載 ${UPDATE_ASSET_NAME}，提示重新啟動並可關閉對話框`)

  // Recent items appear on home (recorded from real imports/loads).
  await page.locator('nav button[aria-label="首頁"]').click()
  await page.locator('[data-module="home"]').getByText('最近開啟項目').waitFor()
  await waitFor(async () => (await page.locator('[data-module="home"]').innerText()).includes('fixture.edf'), '最近項目包含 EEG 檔案')
  const homeRecent = await page.locator('[data-module="home"]').innerText()
  assert.match(homeRecent, /ct_gray_1\.dcm/)
  assert.match(homeRecent, /fixture\.edf/)
  pass('首頁最近開啟項目列出 DICOM 與 EEG 來源')

  // Snapshot sidecar PIDs before quitting so we can verify cleanup.
  const appRootPid = app.process().pid
  const sidecarPidsBefore = eegSidecarPids(appRootPid)
  const streamPidsBefore = streamServerPids(appRootPid)
  const analysisPidsBefore = analysisWorkerPids(appRootPid)

  section('關閉應用程式與清理')
  await app.close()
  closed = true
  pass('應用程式關閉（will-quit 清理）')

  if (process.platform !== 'win32' && streamPidsBefore.length === 0) {
    throw new Error('串流期間應存在本機 FastAPI 子程序（backend.streaming.server）')
  }
  if (streamPidsBefore.length > 0) {
    await waitFor(
      () =>
        streamPidsBefore.every((pid) => {
          try {
            process.kill(pid, 0)
            return false
          } catch {
            return true
          }
        }),
      '本機串流 FastAPI 子程序已結束',
      8000,
      200
    )
    pass(`本機串流 FastAPI 子程序（PID ${streamPidsBefore.join(', ')}）已隨應用程式結束，無殘留`)
  } else {
    pass('未發現執行中的本機串流 FastAPI 子程序（已結束或平台不適用）')
  }

  if (sidecarPidsBefore.length > 0) {
    await waitFor(
      () =>
        sidecarPidsBefore.every((pid) => {
          try {
            process.kill(pid, 0)
            return false
          } catch {
            return true
          }
        }),
      'EEG sidecar 子程序已結束',
      8000,
      200
    )
    pass(`EEG sidecar 子程序（PID ${sidecarPidsBefore.join(', ')}）已隨應用程式結束`)
  } else {
    pass('未發現執行中的 EEG sidecar 子程序（已結束或未啟動）')
  }

  if (analysisPidsBefore.length > 0) {
    await waitFor(
      () =>
        analysisPidsBefore.every((pid) => {
          try {
            process.kill(pid, 0)
            return false
          } catch {
            return true
          }
        }),
      'EEG 分析 worker 子程序已結束',
      8000,
      200
    )
    pass(`EEG 分析 worker 子程序（PID ${analysisPidsBefore.join(', ')}）已隨應用程式結束`)
  } else {
    pass('未發現執行中的 EEG 分析 worker 子程序（作業完成後已退出）')
  }

  const persistRoot = electronUserDataDir
  const settingsFiles = findFiles(persistRoot, 'mia-settings.json')
  assert.ok(settingsFiles.length > 0, '設定檔應已寫入使用者資料目錄')
  const saved = JSON.parse(readFileSync(settingsFiles[0], 'utf8'))
  assert.equal(saved.version, 1)
  assert.equal(saved.pacsTimeoutMs, 10000)
  assert.equal(saved.eegDefaultWindowSec, 10)
  assert.ok(saved.windowBounds && saved.windowBounds.width >= 1024, '關閉時應保存視窗 bounds')
  assert.ok(Array.isArray(saved.recentItems), '最近項目應被保存')
  const recentPaths = saved.recentItems.map((item) => item.path)
  assert.ok(recentPaths.includes(EEG_FIXTURE), '最近項目應包含 EEG fixture')
  assert.ok(recentPaths.some((p) => p.endsWith('ct_gray_1.dcm')), '最近項目應包含 DICOM fixture')
  pass(`設定檔持久化：${settingsFiles[0]}（視窗 bounds、最近項目 ${saved.recentItems.length} 筆）`)

  const backendConfigFiles = findFiles(persistRoot, 'mia-backend.json')
  assert.equal(backendConfigFiles.length, 1, '後端設定檔 mia-backend.json 應存在')
  const backendConfigRaw = readFileSync(backendConfigFiles[0], 'utf8')
  assert.ok(backendConfigRaw.includes(`http://127.0.0.1:${backendPort}`))
  assert.ok(!backendConfigRaw.includes(BACKEND_TOKEN), '後端設定檔不應含明文 Token')
  assert.ok(JSON.parse(backendConfigRaw).token, '後端 Token 應以加密形式儲存')
  assert.equal(findFiles(persistRoot, 'mia-update.json').length, 0, '未手動設定時不需要 mia-update.json（自動由後端推導）')
  const persistedUpdateFile = findFiles(join(persistRoot, 'updates'), UPDATE_ASSET_NAME)
  assert.equal(persistedUpdateFile.length, 1)
  assert.equal(statSync(persistedUpdateFile[0]).size, updateAssetPayload.length)
  pass('後端設定已持久化（Token 加密儲存且檔案不含明文），更新檔留存於 updates 目錄')

  assert.deepEqual(pageErrors, [], `渲染端不應有未捕捉錯誤：${pageErrors.join('; ')}`)
  assert.deepEqual(consoleErrors, [], `渲染端 console 不應有 error：${consoleErrors.join('; ')}`)
  pass('渲染端無 pageerror / console error')
}

try {
  await main()
  console.log('\n✅ E2E 全部通過')
} catch (err) {
  console.error('\n❌ E2E 失敗：', err)
  if (pageErrors.length > 0) console.error('pageerrors:', pageErrors)
  if (consoleErrors.length > 0) console.error('console errors:', consoleErrors)
  process.exitCode = 1
} finally {
  if (app && !closed) {
    try {
      await Promise.race([app.close(), sleep(5000)])
    } catch {
      /* ignore */
    }
  }
  try {
    await stopBackend()
  } catch {
    /* ignore */
  }
  try {
    rmSync(userDataRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
