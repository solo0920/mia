import net from 'node:net'
import { Client, Dataset, Scp, Server, constants, log as dimseLog, requests, responses } from 'dcmjs-dimse'

const { Status, PresentationContextResult, SopClass, StorageClass, TransferSyntax, RejectResult, RejectSource, RejectReason } =
  constants
const { CFindResponse, CGetResponse, CStoreResponse, CEchoResponse } = responses

export type MockGetMode = 'success' | 'partial' | 'fail' | 'hang' | 'warning'

export interface MockScpConfig {
  rejectAssociation?: boolean
  echoStatus?: number | 'hang'
  findStudies?: Record<string, unknown>[]
  findSeries?: Record<string, unknown>[]
  findInstances?: Record<string, unknown>[]
  /** When set, C-FIND responds only this many pending rows then fails with ProcessingFailure. */
  findFailAfter?: number
  findHang?: boolean
  /** Extra delay before the final C-FIND response. */
  findDelayMs?: number
  getFixtures?: string[]
  getMode?: MockGetMode
  getDelayMs?: number
  /** When true, every C-STORE sub-operation is rejected with ProcessingFailure. */
  getRejectStores?: boolean
}

export interface MockScpRecord {
  associations: number
  rejectedAssociations: number
  echoCalls: number
  findCalls: Array<{ level: string; elements: Record<string, unknown> }>
  getCalls: Array<{ level: string; elements: Record<string, unknown> }>
  cStoreRequests: number
  cStoreResponsesOk: number
  aborted: number
  released: number
}

export interface RunningMockScp {
  port: number
  record: MockScpRecord
  close(): Promise<void>
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function makeCGetResponses(request: InstanceType<typeof requests.CGetRequest>) {
  const pending = (completed: number, remaining: number, failures = 0, warnings = 0) => {
    const r = CGetResponse.fromRequest(request)
    r.setStatus(Status.Pending)
    r.setCompleted(completed)
    r.setRemaining(remaining)
    r.setFailures(failures)
    r.setWarnings(warnings)
    return r
  }
  const final = (status: number, completed: number, failures: number, warnings: number, remaining = 0) => {
    const r = CGetResponse.fromRequest(request)
    r.setStatus(status)
    r.setCompleted(completed)
    r.setRemaining(remaining)
    r.setFailures(failures)
    r.setWarnings(warnings)
    return r
  }
  return { pending, final }
}

export async function startMockScp(config: MockScpConfig = {}, existingPort?: number): Promise<RunningMockScp> {
  try {
    dimseLog.disableAll()
  } catch {
    /* ignore */
  }
  const port = existingPort ?? (await freePort())
  const record: MockScpRecord = {
    associations: 0,
    rejectedAssociations: 0,
    echoCalls: 0,
    findCalls: [],
    getCalls: [],
    cStoreRequests: 0,
    cStoreResponsesOk: 0,
    aborted: 0,
    released: 0
  }

  class MockScp extends Scp {
    override associationRequested(association: {
      getPresentationContexts(): Array<{ id: number }>
      getPresentationContext(id: number): {
        getAbstractSyntaxUid(): string
        getTransferSyntaxUids(): string[]
        setResult(result: number, transferSyntax?: string): void
      }
    }): void {
      record.associations++
      if (config.rejectAssociation) {
        record.rejectedAssociations++
        // sendAssociationReject is defined on the base Scp class.
        ;(this as unknown as { sendAssociationReject(r: number, s: number, why: number): void }).sendAssociationReject(
          RejectResult.Permanent,
          RejectSource.ServiceUser,
          RejectReason.CalledAeNotRecognized
        )
        return
      }
      for (const c of association.getPresentationContexts()) {
        const context = association.getPresentationContext(c.id)
        const uid = context.getAbstractSyntaxUid()
        const supported =
          uid === SopClass.Verification ||
          uid === SopClass.StudyRootQueryRetrieveInformationModelFind ||
          uid === SopClass.StudyRootQueryRetrieveInformationModelGet ||
          Object.values(StorageClass as Record<string, string>).includes(uid)
        if (!supported) {
          context.setResult(PresentationContextResult.RejectAbstractSyntaxNotSupported)
          continue
        }
        let accepted = false
        for (const ts of context.getTransferSyntaxUids()) {
          if (ts === TransferSyntax.ImplicitVRLittleEndian || ts === TransferSyntax.ExplicitVRLittleEndian) {
            context.setResult(PresentationContextResult.Accept, ts)
            accepted = true
            break
          }
        }
        if (!accepted) context.setResult(PresentationContextResult.RejectTransferSyntaxesNotSupported)
      }
      ;(this as unknown as { sendAssociationAccept(): void }).sendAssociationAccept()
    }

    override associationReleaseRequested(): void {
      record.released++
      ;(this as unknown as { sendAssociationReleaseResponse(): void }).sendAssociationReleaseResponse()
    }

    override cEchoRequest(
      request: requests.CEchoRequest,
      callback: (response: responses.CEchoResponse) => void
    ): void {
      record.echoCalls++
      if (config.echoStatus === 'hang') return
      const response = CEchoResponse.fromRequest(request)
      response.setStatus(config.echoStatus ?? Status.Success)
      callback(response)
    }

    override cFindRequest(
      request: requests.CFindRequest,
      callback: (responses: responses.CFindResponse[]) => void
    ): void {
      const elements = (request.getDataset()?.getElements() ?? {}) as Record<string, unknown>
      const level = String(elements.QueryRetrieveLevel ?? '')
      record.findCalls.push({ level, elements })
      if (config.findHang) return
      const rows =
        level === 'SERIES'
          ? (config.findSeries ?? [])
          : level === 'IMAGE'
            ? (config.findInstances ?? [])
            : (config.findStudies ?? [])
      const limit = config.findFailAfter ?? rows.length
      const out: responses.CFindResponse[] = []
      for (let i = 0; i < Math.min(limit, rows.length); i++) {
        const pending = CFindResponse.fromRequest(request)
        pending.setDataset(new Dataset(rows[i] as Record<string, unknown>))
        pending.setStatus(Status.Pending)
        out.push(pending)
      }
      const final = CFindResponse.fromRequest(request)
      const failed = config.findFailAfter !== undefined && config.findFailAfter < rows.length
      final.setStatus(failed ? Status.ProcessingFailure : Status.Success)
      out.push(final)
      if (config.findDelayMs) setTimeout(() => callback(out), config.findDelayMs)
      else callback(out)
    }

    override cGetRequest(
      request: requests.CGetRequest,
      callback: (responses: responses.CGetResponse[]) => void
    ): void {
      const elements = (request.getDataset()?.getElements() ?? {}) as Record<string, unknown>
      const level = String(elements.QueryRetrieveLevel ?? '')
      record.getCalls.push({ level, elements})
      const mode = config.getMode ?? 'success'
      const { pending, final } = makeCGetResponses(request)
      const fixtures = config.getFixtures ?? []
      if (mode === 'hang') return
      if (mode === 'fail') {
        callback([final(Status.ProcessingFailure, 0, fixtures.length, 0, 0)])
        return
      }
      const total = fixtures.length
      // Pending progression (0/N .. N-1/N) followed by the final response.
      const pendingList: responses.CGetResponse[] = []
      for (let done = 0; done <= Math.max(0, total - 1); done++) {
        pendingList.push(pending(done, total - done))
      }
      if (total === 0) {
        callback([final(Status.Success, 0, 0, 0, 0)])
        return
      }
      let index = 0
      let succeeded = 0
      let failed = 0
      let finished = false
      const finish = (): void => {
        if (finished) return
        finished = true
        let response: responses.CGetResponse
        if (mode === 'partial' || failed > 0) {
          const okCount = succeeded
          const failCount = mode === 'partial' ? Math.max(failed, 1) : failed
          const warning = okCount > 0
          response = final(warning ? 0xb000 : Status.ProcessingFailure, okCount, failCount, 0, 0)
        } else if (mode === 'warning') {
          response = final(0xb000, succeeded, 0, 1, 0)
        } else {
          response = final(Status.Success, succeeded, failed, 0, 0)
        }
        const send = (): void => callback([...pendingList, response])
        if (config.getDelayMs) setTimeout(send, config.getDelayMs)
        else send()
      }
      const sendNext = (): void => {
        if (index >= total) {
          finish()
          return
        }
        const fixture = fixtures[index++]
        if (!fixture) {
          failed++
          sendNext()
          return
        }
        let request_: InstanceType<typeof requests.CStoreRequest>
        try {
          const dataset = Dataset.fromFile(fixture)
          if (!dataset) throw new Error(`unable to read ${fixture}`)
          request_ = new requests.CStoreRequest(dataset)
        } catch {
          failed++
          sendNext()
          return
        }
        request_.on('response', (resp: { getStatus(): number }) => {
          if (resp.getStatus() === Status.Success) succeeded++
          else failed++
          sendNext()
        })
        ;(this as unknown as { sendRequests(r: requests.CStoreRequest): void }).sendRequests(request_)
      }
      if (config.getRejectStores) {
        // Client will reject every store; still send them to observe the result.
        setTimeout(sendNext, 10)
      } else {
        setTimeout(sendNext, 10)
      }
    }

    override cStoreRequest(
      request: requests.CStoreRequest,
      callback: (response: responses.CStoreResponse) => void
    ): void {
      record.cStoreRequests++
      const response = CStoreResponse.fromRequest(request)
      const accept = !config.getRejectStores
      if (accept) record.cStoreResponsesOk++
      response.setStatus(accept ? Status.Success : Status.ProcessingFailure)
      callback(response)
    }

    override abort(source?: number, reason?: number): void {
      record.aborted++
      super.abort(source as never, reason as never)
    }
  }

  const server = new Server(MockScp as unknown as typeof Scp)
  ;(server as unknown as { on(event: string, listener: (...args: unknown[]) => void): void }).on(
    'networkError',
    () => {
      /* tests inspect client-side errors */
    }
  )
  server.listen(port)
  // Give the server a moment to bind its listening socket.
  await new Promise((resolve) => setTimeout(resolve, 80))

  return {
    port,
    record,
    async close() {
      try {
        server.close()
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
}

/** Send a C-STORE directly to a listening SCP (used to test the local receive SCP). */
export function sendCStore(
  port: number,
  fixturePath: string,
  opts: { timeoutMs?: number; calledAeTitle?: string; callingAeTitle?: string } = {}
): Promise<{ status: number; response: responses.CStoreResponse | null }> {
  return new Promise((resolve, reject) => {
    const client = new Client()
    const dataset = Dataset.fromFile(fixturePath)
    if (!dataset) {
      reject(new Error(`unable to read ${fixturePath}`))
      return
    }
    const request = new requests.CStoreRequest(dataset)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        client.abort()
      } catch {
        /* ignore */
      }
      reject(new Error('C-STORE timeout'))
    }, opts.timeoutMs ?? 4000)
    const finish = (status: number, response: responses.CStoreResponse | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      setTimeout(() => {
        try {
          client.abort()
        } catch {
          /* ignore */
        }
      }, 100)
      resolve({ status, response })
    }
    request.on('response', (resp: responses.CStoreResponse) => finish(resp.getStatus(), resp))
    client.on('networkError', (err: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    })
    client.on('abort', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('C-STORE association aborted'))
    })
    client.on('associationRejected', () => finish(-1, null))
    client.addRequest(request)
    client.send('127.0.0.1', port, opts.callingAeTitle ?? 'MIA-SCU', opts.calledAeTitle ?? 'ANY-SCP', {
      connectTimeout: opts.timeoutMs ?? 4000,
      associationTimeout: opts.timeoutMs ?? 4000,
      pduTimeout: opts.timeoutMs ?? 4000,
      associationLingerTimeout: 0
    })
  })
}
