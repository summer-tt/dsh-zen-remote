import type { ClientContext, SessionId } from './compat/types.ts'
import { fromVirtual } from '../virtual-id.ts'

const PATH = '/_dsh/zen-remote/client/compact'
const LOCALE = 'zenRemoteCompact'
const zh = {
  accepted: 'Host 已接收压缩请求。结果将显示在对话中。',
  refused: 'Host 未接收压缩请求（{code}）。',
  unknown: '未能确认 Host 是否已接收压缩请求。请先查看对话中的压缩记录，再决定是否重试。',
  failed: '压缩未能开始（{code}）。',
}
const en: Record<keyof typeof zh, string> = {
  accepted: 'The Host accepted the compact request. Its result will appear in the conversation.',
  refused: 'The Host did not accept the compact request ({code}).',
  unknown: 'Could not confirm whether the Host accepted the compact request. Check the conversation before trying again.',
  failed: 'Compaction could not start ({code}).',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    zenRemoteCompact: keyof typeof zh
  }
}

type SessionContext = { sessionId: SessionId }
type CommandUi = {
  decorate(decoration: {
    name: string
    available(session: SessionContext): boolean
    ui: { kind: 'action'; run(session: SessionContext): void }
  }): () => void
}
type CompactInput = {
  // Optional on purpose: an older Core publishes the input facade without a
  // state store, and that build must decline the decoration, not throw.
  state?: { getSnapshot?(): { attachmentIds?: readonly unknown[] } }
  notify(level: 'info' | 'error', text: string): void
}
type NativeResult = { ok: true; value?: { result: { kind: string; text?: string } } } |
  { ok: false; error: { code: string } }
type NativeCommands = { execute(sessionId: SessionId, line: string, attachments: readonly never[]): Promise<NativeResult> }
type Receipt = { operationId: string; accepted?: unknown; status?: unknown; commandId?: unknown; code?: unknown }
type CompactReply = { kind: 'value'; receipt: Receipt } | { kind: 'failure'; status: number; code: string } | { kind: 'unknown' }

function newRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  // Insecure LAN HTTP contexts can provide getRandomValues without randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

async function requestCompact(sessionId: SessionId, requestId: string, lifetime: AbortSignal, action?: 'status'): Promise<CompactReply> {
  try {
    const response = await fetch(PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, requestId, ...(action === undefined ? {} : { action }) }),
      redirect: 'error',
      signal: AbortSignal.any([lifetime, AbortSignal.timeout(40_000)]),
    })
    const body = await response.json() as { ok?: unknown; error?: { code?: unknown }; value?: Receipt } | null
    if (response.ok && body?.ok === true && body.value?.operationId === requestId) {
      return { kind: 'value', receipt: body.value }
    }
    const code = body?.error?.code
    if (body?.ok === false && typeof code === 'string') return { kind: 'failure', status: response.status, code }
  } catch {
    // A broken connection or unreadable reply does not establish non-admission.
  }
  return { kind: 'unknown' }
}

function waitForStatus(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

/** Replace a bare remote /compact only when the Host UI provides its decoration API. */
export function registerAsyncCompact(ctx: ClientContext): void {
  ctx.inject(['commandUi', 'remote.commands'], (scope: ClientContext) => {
    const commandUi = scope.get('commandUi') as CommandUi | undefined
    if (typeof commandUi?.decorate !== 'function') return
    const sessions = scope.get('sessions') as { scope?(id: SessionId): ClientContext | undefined } | undefined
    const remote = scope.get('remote') as { commands?: NativeCommands } | undefined
    if (typeof sessions?.scope !== 'function' || remote?.commands === undefined) return
    const native = remote.commands
    scope.effect(() => scope.locale.register(LOCALE, { zh, en }), 'zen-remote: compact locale')
    const t = scope.locale.bind(LOCALE)
    const lifetime = new AbortController()
    scope.effect(() => () => lifetime.abort(), 'zen-remote: compact requests')
    const pending = new Set<SessionId>()
    const inputFor = (id: SessionId): CompactInput | undefined => {
      const actx = sessions.scope?.(id)
      if (actx === undefined) return undefined
      const conversation = actx.get('conversation') as { input?: { for?(ctx: ClientContext): CompactInput } } | undefined
      return conversation?.input?.for?.(actx)
    }
    const notify = (id: SessionId, level: 'info' | 'error', text: string): void => {
      if (!lifetime.signal.aborted) inputFor(id)?.notify(level, text)
    }
    const readStatus = async (id: SessionId, requestId: string): Promise<Receipt | undefined> => {
      if (lifetime.signal.aborted) return undefined
      const status = await requestCompact(id, requestId, lifetime.signal, 'status')
      if (status.kind !== 'value') return undefined
      switch (status.receipt.status) {
        case 'running': case 'succeeded': case 'failed': case 'cancelled': return status.receipt
        default: return undefined
      }
    }
    const reportStatus = (id: SessionId, receipt: Receipt): void => {
      if ((receipt.status === 'failed' || receipt.status === 'cancelled') && typeof receipt.commandId !== 'string') {
        notify(id, 'error', t('failed', { code: typeof receipt.code === 'string' ? receipt.code : String(receipt.status) }))
      }
    }
    const observeAdmission = async (id: SessionId, requestId: string): Promise<void> => {
      // Cold sessions can take longer to enter Core. Poll at a bounded rate
      // for refusals before command/run while Core events present actual work.
      for (const delayMs of [500, 1_000, 2_000, 4_000, 8_000, 15_000]) {
        if (lifetime.signal.aborted) return
        await waitForStatus(delayMs, lifetime.signal)
        const status = await readStatus(id, requestId)
        if (status === undefined || status.status === 'running') continue
        reportStatus(id, status)
        return
      }
    }
    const submit = async (id: SessionId): Promise<void> => {
      const requestId = newRequestId()
      const reply = await requestCompact(id, requestId, lifetime.signal)
      if (lifetime.signal.aborted) return
      if (reply.kind === 'failure' && reply.status === 409 && reply.code === 'async-compact-unsupported') {
        const result = await native.execute(id, '/compact', [])
        if (!result.ok) notify(id, 'error', t('refused', { code: result.error.code }))
        else if (result.value === undefined) notify(id, 'error', t('refused', { code: 'command-unavailable' }))
        return
      }
      if (reply.kind === 'failure' && reply.status >= 400 && reply.status < 500) {
        notify(id, 'error', t('refused', { code: reply.code }))
        return
      }
      if (reply.kind === 'value' && reply.receipt.accepted === true) {
        notify(id, 'info', t('accepted'))
        await observeAdmission(id, requestId)
        return
      }
      // Only read after an ambiguous submit. A new Host instance may have
      // lost its deduplication state, so even an identical POST could run twice.
      const status = await readStatus(id, requestId)
      if (status === undefined) notify(id, 'error', t('unknown'))
      else {
        notify(id, 'info', t('accepted'))
        if (status.status === 'running') await observeAdmission(id, requestId)
        else reportStatus(id, status)
      }
    }
    /**
     * The draft's attachment count, or `undefined` when this Core build's
     * input facade has no readable state store. Absence is a SHAPE verdict,
     * not an error to swallow: the caller then declines the decoration and
     * the native `/compact` keeps its own behaviour.
     */
    const attachmentCount = (id: SessionId): number | undefined => {
      const snapshot = inputFor(id)?.state?.getSnapshot?.()
      const ids = snapshot?.attachmentIds
      return Array.isArray(ids) ? ids.length : undefined
    }
    scope.effect(() => commandUi.decorate({
      name: 'compact',
      available: ({ sessionId }) => {
        if (fromVirtual(sessionId) === undefined) return false
        // Core's action decoration bypasses its attachment check. Decline
        // while attachments are present to preserve native draft semantics,
        // and decline too when the shape cannot be read at all — claiming the
        // command while the count is unknown would strip that check.
        return attachmentCount(sessionId) === 0
      },
      ui: {
        kind: 'action',
        run: ({ sessionId }) => {
          if (lifetime.signal.aborted || pending.has(sessionId)) return
          pending.add(sessionId)
          void submit(sessionId).catch(() => notify(sessionId, 'error', t('unknown'))).finally(() => pending.delete(sessionId))
        },
      },
    }), 'zen-remote: remote compact command')
  })
}
