#!/usr/bin/env node
/**
 * Actual Electron main runtime (ELECTRON_RUN_AS_NODE=1) integration harness.
 * Starts the real .venv FastAPI subprocess and consumes all 80 fixture chunks
 * over loopback WebSocket using the Electron runtime's built-in WebSocket with
 * protocols + Origin init. Never prints the API token or ticket.
 */
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'

const ROOT = process.env.MIA_HARNESS_ROOT
const PYTHON = process.env.MIA_HARNESS_PYTHON
const FIXTURE = process.env.MIA_HARNESS_FIXTURE
const ORIGIN = 'mia-electron-main://eeg-stream'

if (!ROOT || !PYTHON || !FIXTURE) {
  console.error('missing harness env')
  process.exit(2)
}
if (!process.versions.electron) {
  console.error('harness must run under the actual Electron runtime')
  process.exit(2)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function main() {
  const port = await freePort()
  const token = randomBytes(32).toString('base64url')
  const proc = spawn(
    PYTHON,
    ['-u', '-m', 'backend.streaming.server', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        MIA_STREAM_FIXTURE_PATH: FIXTURE
      },
      stdio: ['pipe', 'pipe', 'pipe']
    }
  )
  let stderr = ''
  proc.stderr.on('data', (chunk) => {
    if (stderr.length < 8192) stderr += chunk.toString()
  })
  proc.stdin.write(`${token}\n`)
  let ws = null
  const cleanup = async () => {
    try {
      ws?.close()
    } catch {
      /* ignore */
    }
    try {
      proc.stdin.end()
    } catch {
      /* ignore */
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM')
      const deadline = Date.now() + 1500
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) await sleep(25)
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      const killDeadline = Date.now() + 1000
      while (proc.exitCode === null && proc.signalCode === null && Date.now() < killDeadline) await sleep(25)
    }
  }
  try {
    // Wait for /health without token.
    let health = null
    const healthDeadline = Date.now() + 12000
    while (Date.now() < healthDeadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        if (res.ok) {
          health = await res.json()
          break
        }
      } catch {
        /* retry */
      }
      await sleep(50)
    }
    if (!health || health.status !== 'ok' || health.service !== 'mia-eeg-stream') {
      throw new Error(`health check failed: ${stderr.slice(-500)}`)
    }
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const createRes = await fetch(`http://127.0.0.1:${port}/api/v1/eeg/stream/sessions`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        request_id: randomUUID(),
        source_kind: 'fixture',
        dataset_id: 'mia-eeg-fixture',
        dataset_version: '1.0.0',
        destination: 'local'
      })
    })
    if (createRes.status !== 201) throw new Error(`create failed ${createRes.status}`)
    const created = await createRes.json()
    const ticketRes = await fetch(
      `http://127.0.0.1:${port}/api/v1/eeg/stream/sessions/${created.session_id}/ticket`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` } }
    )
    if (!ticketRes.ok) throw new Error(`ticket failed ${ticketRes.status}`)
    const ticketData = await ticketRes.json()
    const ticket = ticketData.ticket
    const wsUrl = `ws://127.0.0.1:${port}/api/v1/eeg/stream/sessions/${created.session_id}/ws`
    if (wsUrl.includes(ticket) || wsUrl.includes(token) || wsUrl.includes('?')) {
      throw new Error('secret leaked into WebSocket URL')
    }
    if (typeof WebSocket !== 'function') throw new Error('runtime WebSocket missing')

    const chunks = []
    let terminalStatus = null
    let protocol = null
    const wsDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('websocket timeout')), 20000)
      try {
        ws = new WebSocket(wsUrl, {
          protocols: ['mia.v1', `mia-ticket.${ticket}`],
          headers: { Origin: ORIGIN }
        })
      } catch (err) {
        clearTimeout(timer)
        reject(err)
        return
      }
      const finish = (err) => {
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
      ws.addEventListener('open', () => {
        protocol = ws.protocol
        ws.send(
          JSON.stringify({
            type: 'command',
            command_id: randomUUID(),
            session_id: created.session_id,
            action: 'start'
          })
        )
        ws.send(
          JSON.stringify({
            type: 'command',
            command_id: randomUUID(),
            session_id: created.session_id,
            action: 'set_speed',
            speed: 8.0
          })
        )
      })
      ws.addEventListener('message', (event) => {
        let frame
        try {
          frame = JSON.parse(String(event.data))
        } catch {
          finish(new Error('malformed frame'))
          return
        }
        if (frame.type === 'chunk') chunks.push(frame)
        else if (frame.type === 'status' && (frame.state === 'STOPPED' || frame.state === 'FAILED')) {
          terminalStatus = frame
          finish()
        } else if (frame.type === 'error') {
          finish(new Error(`server error ${frame.code}`))
        }
      })
      ws.addEventListener('error', () => finish(new Error('websocket error')))
      ws.addEventListener('close', () => {
        if (!terminalStatus) finish(new Error(`websocket closed before terminal (chunks=${chunks.length})`))
      })
    })
    await wsDone
    await sleep(100)
    // Confirm no duplicate sequence among the 80 received chunks.
    const unique = new Set(chunks.map((c) => c.sequence))
    const result = {
      electron: process.versions.electron,
      node: process.versions.node,
      protocol,
      origin: ORIGIN,
      ticketInUrl: wsUrl.includes('ticket'),
      tokenInUrl: wsUrl.includes(token),
      health: {
        status: health.status,
        service: health.service,
        version: health.version,
        server_instance_id: health.server_instance_id
      },
      created: {
        session_id: created.session_id,
        stream_id: created.stream_id,
        request_id: created.request_id,
        total_chunks: created.total_chunks,
        total_samples: created.total_samples,
        source_sha256: created.source_sha256,
        channels: created.channels,
        state: created.state
      },
      chunks,
      uniqueCount: unique.size,
      terminalStatus,
      cleanup: { cleaned: true }
    }
    // Ensure no secret value appears in the serialized result.
    const serialized = JSON.stringify(result)
    if (serialized.includes(token) || serialized.includes(ticket)) {
      throw new Error('secret leaked into result')
    }
    process.stdout.write(`__EEG_STREAM_RESULT__${serialized}\n`)
  } finally {
    await cleanup()
  }
}

main().catch((err) => {
  console.error(`harness failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})
