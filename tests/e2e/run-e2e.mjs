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
const UPDATE_ASSET_NAME = 'MIA-Workstation-9.9.9-x86_64.AppImage'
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
  writeFileSync(join(updateFeedDir, 'latest-linux.yml'), yml, 'utf8')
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

function eegSidecarPids() {
  if (process.platform === 'win32') return []
  try {
    const out = execSync('ps -eo pid=,args=', { encoding: 'utf8' })
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('backend/eeg_service.py') || line.includes('eeg_service.py'))
      .map((line) => Number(line.split(/\s+/)[0]))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    return []
  }
}

const userDataRoot = mkdtempSync(join(tmpdir(), 'mia-e2e-'))
let app = null
let closed = false
const pageErrors = []
const consoleErrors = []

async function main() {
  section('啟動 FastAPI GPU 後端（含 x570 /updates 更新檔託管）')
  updateFeedDir = join(userDataRoot, 'backend-updates')
  writeUpdateFeed(APP_VERSION, `MIA-Workstation-${APP_VERSION}-x86_64.AppImage`)
  await startBackend()
  const feedCheck = await fetch(`http://127.0.0.1:${backendPort}/updates/latest-linux.yml`)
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

  const launchArgs = []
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
  await page.getByRole('heading', { name: '歡迎使用 MIA 工作台' }).waitFor({ timeout: 30000 })
  pass('主視窗載入並完成 hydration，首頁顯示')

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
    keys: Object.keys(window.mia).sort()
  }))
  assert.equal(security.require, 'undefined')
  assert.equal(security.process, 'undefined')
  assert.equal(security.module, 'undefined')
  assert.equal(security.mia, 'object')
  assert.equal(security.frozen, true)
  assert.equal(security.frozenSettings, true)
  assert.equal(security.frozenPacs, true)
  assert.deepEqual(security.keys, ['app', 'backend', 'clipboard', 'devtools', 'dicom', 'eeg', 'pacs', 'settings', 'update'])
  pass('渲染端無 require/process/module；window.mia 存在且凍結')

  section('四區版面：nav → aside → main → 可收合 side pane')
  const layout = await page.evaluate(() => {
    const nav = document.querySelector('nav')
    const asides = [...document.querySelectorAll('body > #root aside')]
    const moduleAside = document.querySelector('aside.module-aside')
    const sidePane = document.querySelector('aside.side-pane')
    const main = document.querySelector('main')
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
      bodyScrollWidth: document.documentElement.scrollWidth,
      bodyClientWidth: document.documentElement.clientWidth,
      asidesCount: asides.length,
      sidePaneLabelled: sidePane?.getAttribute('aria-label'),
      headerCount: document.querySelectorAll('header').length,
      toolbarCount: document.querySelectorAll('[role="toolbar"][aria-label="工作台工具列"]').length
    }
  })
  assert.deepEqual(layout.tags, ['NAV', 'ASIDE', 'MAIN', 'ASIDE'])
  assert.deepEqual(layout.navLabels, ['首頁', 'DICOM', 'PACS', 'EEG', '設定'])
  assert.equal(layout.sidePaneLabelled, '右側資訊面板')
  assert.equal(layout.headerCount, 0, 'App 不應有頂部 header')
  assert.equal(layout.toolbarCount, 1, '底部狀態列應有工作台工具列')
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
  assert.ok(await page.getByRole('heading', { name: '歡迎使用 MIA 工作台' }).count() >= 1, '關於對話框不應切換目前模組')
  await aboutDialog.getByRole('button', { name: '關閉關於對話框' }).click()
  assert.equal(await page.getByRole('dialog', { name: '關於 MIA Workstation' }).count(), 0)
  pass(`說明選單直接開啟關於對話框，顯示版本 ${APP_VERSION} 與環境資訊且不切換模組`)

  section('Chrome DevTools Inspect 按鈕')
  const winHandle = await app.browserWindow(page)
  const inspectButton = page.getByRole('button', { name: 'Inspect' })
  assert.equal(await inspectButton.getAttribute('aria-pressed'), 'false')
  await inspectButton.click()
  await waitFor(async () => (await inspectButton.getAttribute('aria-pressed')) === 'true', 'Inspect 按鈕 aria-pressed=true')
  const opened = await waitFor(
    () => winHandle.evaluate((win) => win.webContents.isDevToolsOpened()),
    'DevTools 已開啟'
  )
  assert.equal(opened, true)
  pass('點擊 Inspect 開啟 DevTools，aria-pressed=true')
  await inspectButton.click()
  await waitFor(async () => (await inspectButton.getAttribute('aria-pressed')) === 'false', 'Inspect 按鈕 aria-pressed=false')
  const openedAfter = await winHandle.evaluate((win) => win.webContents.isDevToolsOpened())
  assert.equal(openedAfter, false)
  pass('再次點擊關閉 DevTools，aria-pressed=false')
  // Open externally (not via the button) then close from the main process; the button must resync.
  await winHandle.evaluate((win) => win.webContents.openDevTools({ mode: 'right' }))
  await waitFor(async () => (await inspectButton.getAttribute('aria-pressed')) === 'true', '外部開啟後按鈕同步')
  await winHandle.evaluate((win) => win.webContents.closeDevTools())
  await waitFor(async () => (await inspectButton.getAttribute('aria-pressed')) === 'false', '外部關閉後按鈕同步')
  pass('DevTools 外部開啟/關閉時按鈕 aria-pressed 同步')

  section('Side pane 收合／快捷鍵／版面重載保存')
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
  const mainWidthBefore = await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width)
  await paneToggle.click()
  await waitFor(async () => (await paneToggle.getAttribute('aria-expanded')) === 'false', 'side pane 收合')
  const hiddenAttr = await page.evaluate(() => document.querySelector('aside.side-pane').hasAttribute('hidden'))
  assert.equal(hiddenAttr, true)
  const mainWidthAfter = await waitFor(async () => {
    const width = await page.evaluate(() => document.querySelector('main').getBoundingClientRect().width)
    return width > mainWidthBefore + 200 ? width : null
  }, 'main 擴展填滿 side pane 空間')
  assert.equal(await page.getByRole('separator', { name: '調整右側面板寬度' }).count(), 0)
  pass(`收合後 main 由 ${Math.round(mainWidthBefore)}px 擴展至 ${Math.round(mainWidthAfter)}px`)

  // Ctrl+B toggles back; collapse again and wait for debounced persistence before reloading.
  await page.keyboard.press('Control+b')
  await waitFor(async () => (await paneToggle.getAttribute('aria-expanded')) === 'true', 'Ctrl+B 展開 side pane')
  await paneToggle.click()
  await waitFor(async () => (await paneToggle.getAttribute('aria-expanded')) === 'false', '再次收合')
  await sleep(350)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { name: '歡迎使用 MIA 工作台' }).waitFor({ timeout: 30000 })
  await waitFor(
    async () => (await page.getByRole('button', { name: '切換右側面板' }).getAttribute('aria-expanded')) === 'false',
    '重新載入後 side pane 維持收合'
  )
  pass('重新載入後 side pane 收合狀態保留')
  await page.keyboard.press('Control+b')
  await waitFor(
    async () => (await page.getByRole('button', { name: '切換右側面板' }).getAttribute('aria-expanded')) === 'true',
    '重新展開 side pane'
  )
  pass('Ctrl+B 重新展開並恢復寬度')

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
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, EEG_FIXTURE)
  await page.locator('nav button[aria-label="EEG"]').click()
  const eegModule = page.locator('[data-module="eeg"]')
  await eegModule.getByRole('heading', { name: '尚未開啟 EEG 檔案' }).waitFor()
  await eegModule.getByRole('button', { name: '開啟 EEG 檔案' }).click()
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
  const eegRange = eegModule.locator('.range-label')
  assert.match(await eegRange.innerText(), /目前範圍：0\.00 – 10\.00 秒 \/ 總長 10\.00 秒/)
  const eegCanvasInfo = await waitFor(async () => {
    const info = await eegModule.locator('.eeg-canvas').evaluate((canvas) => {
      const ctx = canvas.getContext('2d')
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - 11) > 12 || Math.abs(data[i + 1] - 17) > 12 || Math.abs(data[i + 2] - 23) > 12) colored++
      }
      return { width: canvas.width, height: canvas.height, colored }
    })
    return info.colored > 200 ? info : null
  }, 'EEG 波形 canvas 已繪製非背景像素', 30000)
  assert.equal(eegCanvasInfo.height, 4 * 64 + 16)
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

  // Remote GPU backend settings + EEG remote analysis (real FastAPI/PyTorch backend).
  section('遠端 GPU 後端：設定、連線測試與 EEG 遠端分析')
  await page.locator('nav button[aria-label="設定"]').click()
  const settingsModule = page.locator('[data-module="settings"]')
  await settingsModule.getByRole('heading', { name: '一般設定' }).waitFor()
  await page.locator('aside.module-aside').getByRole('button', { name: /^遠端後端/ }).click()
  await settingsModule.getByRole('heading', { name: '遠端後端設定' }).waitFor()
  await settingsModule.getByLabel('Backend URL').fill(`http://127.0.0.1:${backendPort}/`)
  await settingsModule.getByLabel('API Token').fill(BACKEND_TOKEN)
  await settingsModule.getByRole('button', { name: '儲存' }).click()
  await waitFor(
    async () => (await settingsModule.innerText()).includes('已儲存遠端後端設定'),
    '儲存遠端後端設定'
  )
  assert.match(await sidePane.innerText(), new RegExp(`127\\.0\\.0\\.1:${backendPort}`))
  assert.match(await sidePane.innerText(), /已儲存（已遮蔽/)
  await settingsModule.getByRole('button', { name: '測試連線' }).click()
  const backendStatus = settingsModule.getByRole('status', { name: '後端連線狀態' })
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
  await page.getByRole('heading', { name: '歡迎使用 MIA 工作台' }).waitFor({ timeout: 30000 })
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
  const downloadedUpdateFile = findFiles(join(userDataRoot, 'MIA Workstation', 'updates'), UPDATE_ASSET_NAME)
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
  const sidecarPidsBefore = eegSidecarPids()

  section('關閉應用程式與清理')
  await app.close()
  closed = true
  pass('應用程式關閉（will-quit 清理）')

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

  const persistRoot = join(userDataRoot, 'MIA Workstation')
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
