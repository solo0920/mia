import { INVOKE_CHANNELS } from '../shared/channels'
import { fail, toAppError } from '../shared/errors'
import type { Result } from '../shared/types'
import type { IpcHandler } from './ipc-handlers'

export interface IpcRegistry {
  removeHandler(channel: string): void
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export function isAllowedInvokeChannel(channel: string): boolean {
  return INVOKE_CHANNELS.includes(channel)
}

/**
 * Register every allowlisted invoke channel. Handlers are wrapped so an
 * unexpected throw always becomes a `{ ok:false, error }` Result instead of
 * crashing the main process, and no channel outside the allowlist is exposed.
 */
export function registerIpcHandlers(
  registry: IpcRegistry,
  handlers: Record<string, IpcHandler>,
  options: { isTrustedSender?: (event: unknown) => boolean } = {}
): string[] {
  const registered: string[] = []
  for (const channel of INVOKE_CHANNELS) {
    registry.removeHandler(channel)
    registry.handle(channel, async (event: unknown, ...args: unknown[]): Promise<Result<unknown>> => {
      if (options.isTrustedSender && !options.isTrustedSender(event)) {
        return fail('UNTRUSTED_SENDER', '拒絕來自非應用程式內容的 IPC 呼叫')
      }
      const handler = handlers[channel]
      if (!handler) return fail('UNKNOWN_CHANNEL', `未實作的 IPC 通道：${channel}`)
      try {
        return await handler(...args)
      } catch (err) {
        return { ok: false, error: toAppError(err) }
      }
    })
    registered.push(channel)
  }
  return registered
}
