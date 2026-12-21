#!/usr/bin/env node
/**
 * Actual Electron main runtime lifecycle/reconnect scenarios against the real
 * local .venv FastAPI subprocess. Never prints API Token or ticket.
 */
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'

const ROOT = process.env.MIA_HARNESS_ROOT
const PYTHON = process.env.MIA_HARNESS_PYTHON
const FIXTURE = process.env.MIA_HARNESS_FIXTURE
const SCENARIO = process.env.MIA_HARNESS_SCENARIO || 'lifecycle'
const ORIGIN = 'mia-electron-main://eeg-stream'
let cleanupFailed = false

if (!ROOT || !PYTHON || !FIXTURE) {
  console.error('missing harness env')
  process.exit(2)
}
if (!process.versions.electron) {
  console.error('harness must run under actual Electron runtime')
  process.exit(2)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(20)
  }
  throw new Error(`timeout waiting for ${label}`)
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function run() {
  const port = await freePort()
  const token = randomBytes(32).toString('base64url')
  const proc = spawn(
    PYTHON,
    ['-u', '-m', 'backend.streaming.server', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: ROOT,
      env: { ...process.env, PYTHONUNBUFFERED: '1', MIA_STREAM_FIXTURE_PATH: FIXTURE },
      stdio: ['pipe', 'pipe', 'pipe']
    }
  )
  let stderr = ''
  proc.stderr.on('data', (chunk) => {
    if (stderr.length < 8192) stderr += chunk.toString()
  })
  proc.stdin.write(`${token}\n`)
  const sockets = []
  const cleanup = async () => {
    for (const ws of sockets) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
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
    return proc.exitCode !== null || proc.signalCode !== null
  }
  try {
    const base = `http://127.0.0.1:${port}`
    await waitFor(async () => {
      try {
        const res = await fetch(`${base}/health`)
        return res.ok
      } catch {
        return false
      }
    }, 12000, 'health')
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const created = await (
      await fetch(`${base}/api/v1/eeg/stream/sessions`, {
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
    ).json()
    const getTicket = async () =>
      (
        await (
          await fetch(`${base}/api/v1/eeg/stream/sessions/${created.session_id}/ticket`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` }
          })
        ).json()
      ).ticket

    const connect = (ticket) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/v1/eeg/stream/sessions/${created.session_id}/ws`,
        { protocols: ['mia.v1', `mia-ticket.${ticket}`], headers: { Origin: ORIGIN } }
      )
      sockets.push(ws)
      return ws
    }

    if (SCENARIO === 'reconnect') {
      const chunks = []
      let protocol = null
      const ticket1 = await getTicket()
      const ws1 = connect(ticket1)
      ws1.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data))
        if (frame.type === 'chunk') chunks.push(frame)
      })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ws1 open timeout')), 5000)
        ws1.addEventListener('open', () => {
          protocol = ws1.protocol
          ws1.send(
            JSON.stringify({
              type: 'command',
              command_id: randomUUID(),
              session_id: created.session_id,
              action: 'start'
            })
          )
          ws1.send(
            JSON.stringify({
              type: 'command',
              command_id: randomUUID(),
              session_id: created.session_id,
              action: 'set_speed',
              speed: 4.0
            })
          )
          clearTimeout(timer)
          resolve()
        })
        ws1.addEventListener('error', () => {
          clearTimeout(timer)
          reject(new Error('ws1 error'))
        })
      })
      await waitFor(() => chunks.length >= 3, 5000, 'first chunks')
      const beforeSeqs = chunks.map((c) => c.sequence)
      const lastBefore = Math.max(...beforeSeqs)
      ws1.close()
      await waitFor(async () => {
        const summary = await (
          await fetch(`${base}/api/v1/eeg/stream/sessions/${created.session_id}`, {
            headers: { Authorization: `Bearer ${token}` }
          })
        ).json()
        return summary.state === 'PAUSED' && summary.reason === 'disconnected'
      }, 5000, 'server auto paused after disconnect')

      const ticket2 = await getTicket()
      const ws2 = connect(ticket2)
      let initialStatus = null
      let pauseAck = null
      let resumeAck = null
      let terminal = null
      let chunksAfterPauseAck = 0
      let chunksAfterResume = 0
      let pausedFlag = false
      let stoppedFlag = false
      ws2.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data))
        if (frame.type === 'chunk') {
          chunks.push(frame)
          if (pausedFlag) chunksAfterPauseAck++
          if (resumeAck) chunksAfterResume++
        } else if (frame.type === 'status' && !initialStatus) {
          initialStatus = frame
        } else if (frame.type === 'ack' && frame.action === 'pause') {
          pauseAck = frame
          pausedFlag = true
        } else if (frame.type === 'ack' && frame.action === 'resume') {
          resumeAck = frame
        } else if (frame.type === 'status' && (frame.state === 'STOPPED' || frame.state === 'FAILED')) {
          terminal = frame
          stoppedFlag = true
        }
      })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ws2 open timeout')), 5000)
        ws2.addEventListener('open', () => {
          protocol = protocol === 'mia.v1' ? ws2.protocol : `${protocol},${ws2.protocol}`
          clearTimeout(timer)
          resolve()
        })
        ws2.addEventListener('error', () => {
          clearTimeout(timer)
          reject(new Error('ws2 error'))
        })
      })
      await waitFor(() => initialStatus !== null, 3000, 'initial reconnect status')
      const countAtReconnect = chunks.length
      await sleep(250)
      const autoChunks = chunks.length - countAtReconnect
      ws2.send(
        JSON.stringify({
          type: 'command',
          command_id: randomUUID(),
          session_id: created.session_id,
          action: 'pause'
        })
      )
      await waitFor(() => pauseAck !== null, 3000, 'pause ack during reconnect')
      const countAtPauseAck = chunks.length
      await sleep(150)
      const chunksDuringPause = chunks.length - countAtPauseAck
      const countBeforeResume = chunks.length
      ws2.send(
        JSON.stringify({
          type: 'command',
          command_id: randomUUID(),
          session_id: created.session_id,
          action: 'resume'
        })
      )
      await waitFor(() => resumeAck !== null && chunksAfterResume >= 3, 5000, 'resumed chunks')
      ws2.send(
        JSON.stringify({
          type: 'command',
          command_id: randomUUID(),
          session_id: created.session_id,
          action: 'stop'
        })
      )
      await waitFor(() => terminal !== null, 3000, 'terminal status')
      const allSeqs = chunks.map((c) => c.sequence)
      const afterResumeChunks = allSeqs.slice(countBeforeResume)
      const result = {
        scenario: 'reconnect',
        protocol,
        firstChunkSeqs: beforeSeqs,
        lastBefore,
        initialState: initialStatus?.state,
        initialReason: initialStatus?.reason,
        autoChunksAfterReconnect: autoChunks,
        pauseAckState: pauseAck?.state,
        chunksDuringPause: chunksDuringPause > 0,
        resumedFirstSequence: afterResumeChunks[0] ?? null,
        noReplay: afterResumeChunks.every((seq) => seq > lastBefore),
        uniqueChunks: new Set(allSeqs).size === allSeqs.length,
        terminalState: terminal?.state,
        terminalReason: terminal?.reason,
        totalChunks: terminal?.total_chunks,
        totalSamples: terminal?.total_samples
      }
      const serialized = JSON.stringify(result)
      if (serialized.includes(token) || serialized.includes(ticket1) || serialized.includes(ticket2)) {
        throw new Error('secret leaked into scenario result')
      }
      process.stdout.write(`__EEG_STREAM_SCENARIO__${serialized}\n`)
      return
    }

    // lifecycle scenario
    const chunks = []
    let protocol = null
    let pauseAck = null
    let resumeAck = null
    let stopAck = null
    let terminal = null
    let chunksAfterPauseAck = 0
    let chunksAfterStopAck = 0
    let chunksAfterTerminal = 0
    let pausedFlag = false
    let stoppedAckFlag = false
    let terminalFlag = false
    const ticket = await getTicket()
    const ws = connect(ticket)
    ws.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data))
      if (frame.type === 'chunk') {
        chunks.push(frame)
        if (pausedFlag) chunksAfterPauseAck++
        if (stoppedAckFlag) chunksAfterStopAck++
        if (terminalFlag) chunksAfterTerminal++
      } else if (frame.type === 'ack' && frame.action === 'pause') {
        pauseAck = frame
        pausedFlag = true
      } else if (frame.type === 'ack' && frame.action === 'resume') {
        resumeAck = frame
      } else if (frame.type === 'ack' && frame.action === 'stop') {
        stopAck = frame
        stoppedAckFlag = true
      } else if (frame.type === 'status' && (frame.state === 'STOPPED' || frame.state === 'FAILED')) {
        terminal = frame
        terminalFlag = true
      }
    })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout')), 5000)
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
            speed: 4.0
          })
        )
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('ws error'))
      })
    })
    await waitFor(() => chunks.length >= 4, 5000, 'initial chunks')
    ws.send(
      JSON.stringify({
        type: 'command',
        command_id: randomUUID(),
        session_id: created.session_id,
        action: 'pause'
      })
    )
    await waitFor(() => pauseAck !== null, 3000, 'pause ack')
    const pauseCount = chunks.length
    const pauseNext = pauseAck.next_sequence
    await sleep(300)
    const countAfterPauseWait = chunks.length
    pausedFlag = false
    ws.send(
      JSON.stringify({
        type: 'command',
        command_id: randomUUID(),
        session_id: created.session_id,
        action: 'resume'
      })
    )
    await waitFor(() => resumeAck !== null && chunks.length >= pauseCount + 3, 5000, 'resume chunks')
    const resumeStartIndex = pauseCount
    ws.send(
      JSON.stringify({
        type: 'command',
        command_id: randomUUID(),
        session_id: created.session_id,
        action: 'stop'
      })
    )
    await waitFor(() => terminal !== null, 3000, 'terminal status')
    const countAtTerminal = chunks.length
    await sleep(150)
    const countAfterTerminalWait = chunks.length
    const sequences = chunks.map((c) => c.sequence)
    const resumedSeqs = sequences.slice(resumeStartIndex)
    const result = {
      scenario: 'lifecycle',
      protocol,
      totalReceived: chunks.length,
      uniqueChunks: new Set(sequences).size === sequences.length,
      sequencesMonotonic: sequences.every((seq, i) => i === 0 || seq > sequences[i - 1]),
      pauseAck: {
        state: pauseAck.state,
        lastEmitted: pauseAck.last_emitted_sequence,
        nextSequence: pauseAck.next_sequence
      },
      chunksDuringPauseWait: countAfterPauseWait - pauseCount,
      chunksAfterPauseAck,
      resumedFirstSequence: resumedSeqs[0] ?? null,
      resumeAckState: resumeAck.state,
      resumedStartsAtPauseNext: resumedSeqs[0] === pauseNext,
      stopAckState: stopAck?.state,
      chunksAfterStopAck,
      chunksAfterTerminal,
      chunksAfterTerminalWait: countAfterTerminalWait - countAtTerminal,
      terminalState: terminal.state,
      terminalReason: terminal.reason,
      totalChunks: terminal.total_chunks,
      totalSamples: terminal.total_samples
    }
    const serialized = JSON.stringify(result)
    if (serialized.includes(token) || serialized.includes(ticket)) {
      throw new Error('secret leaked into scenario result')
    }
    process.stdout.write(`__EEG_STREAM_SCENARIO__${serialized}\n`)
  } finally {
    const exited = await cleanup()
    if (!exited) cleanupFailed = true
  }
}

run()
  .then(() => process.exit(cleanupFailed ? 3 : 0))
  .catch((err) => {
    console.error(`scenario failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
