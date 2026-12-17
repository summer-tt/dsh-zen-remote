import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from '../locales.ts'
import { isStale, readSessionSync, requestSessionSync, type SyncServer } from '../session-sync.ts'

/** Both settings surfaces use the same lightweight status route. The list itself stays in Core. */
export function SessionSyncPanel({ t }: PropsLocale<typeof NS>) {
  const [servers, setServers] = useState<SyncServer[] | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState<string | undefined>()
  const [receipt, setReceipt] = useState<{ target: string, count: number | 'error' }>()
  const submit = useRef<(id?: string) => void>(() => {})

  useEffect(() => {
    const life = new AbortController()
    let timer: number | undefined
    let reading: AbortController | undefined
    let sending = false
    const cancelRead = () => {
      window.clearTimeout(timer)
      reading?.abort()
    }
    const hide = () => {
      life.abort()
      cancelRead()
      setServers(null)
      setUnavailable(false)
    }
    async function load() {
      cancelRead()
      if (life.signal.aborted || document.hidden || sending) return
      const controller = new AbortController()
      reading = controller
      try {
        const rows = await readSessionSync(controller.signal)
        if (controller.signal.aborted) return
        if (rows === null) return hide()
        setServers(rows)
        setUnavailable(false)
      } catch {
        if (!controller.signal.aborted) setUnavailable(true)
      }
      if (!controller.signal.aborted) timer = window.setTimeout(load, 15_000)
    }
    submit.current = async (serverId) => {
      if (sending || life.signal.aborted) return
      cancelRead()
      sending = true
      setBusy(serverId ?? '')
      setReceipt(undefined)
      try {
        const count = await requestSessionSync(life.signal, 'manual', serverId)
        if (life.signal.aborted) return
        if (typeof count !== 'number') return hide()
        setReceipt({ target: serverId ?? '', count })
      } catch {
        if (!life.signal.aborted) setReceipt({ target: serverId ?? '', count: 'error' })
      } finally {
        sending = false
        if (!life.signal.aborted) {
          setBusy(undefined)
          // The POST only acknowledges scheduling. Give the first status read time to observe the result.
          if (!document.hidden) timer = window.setTimeout(load, 1000)
        }
      }
    }
    document.addEventListener('visibilitychange', load)
    void load()
    return () => {
      life.abort()
      cancelRead()
      document.removeEventListener('visibilitychange', load)
    }
  }, [])

  if (!servers?.length && !unavailable) return null
  const now = Date.now()
  const stale = servers?.filter(row => isStale(row, now)).length ?? 0
  const time = (ms: number) => new Date(ms).toLocaleString()
  const feedback = (target: string) => receipt?.target !== target ? null : (
    <span className="zr-settings-hint" role="status" data-invalid={receipt.count === 'error' || undefined}>
      {receipt.count === 'error' ? t('sync.error') : receipt.count === 0 ? t('sync.none')
        : target ? t('sync.accepted') : t('sync.requested', { count: receipt.count })}
    </span>
  )
  return (
    <div data-zen-remote="settings">
      <details className="zr-settings-card zr-session-sync">
        <summary>
          {t('sync.title')}
          {stale > 0 && <span className="zr-settings-badge" data-warn="true">{t('sync.staleCount', { count: stale })}</span>}
        </summary>
        {unavailable && <p className="zr-settings-hint" role="status">{t('sync.unavailable')}</p>}
        {servers && servers.length > 0 && <>
          <div className="zr-settings-row">
            <button type="button" disabled={busy !== undefined} onClick={() => submit.current()}>
              {busy === '' ? t('sync.sending') : t('sync.all')}
            </button>
            {feedback('')}
          </div>
          {servers.map(row => {
            const name = row.displayName || row.serverId
            const windows = row.windows ?? []
            const applied = windows.filter(window => window.application === 'applied').length
            const authorized = windows.filter(window => window.authorization === 'ready').length
            const verified = windows.filter(window => window.authorization !== 'legacy').length
            const readOnly = row.state === 'ready' && !windows.length
            return (
              <div className="zr-settings-field" key={row.serverId}>
                <div className="zr-settings-head">
                  <strong className="zr-settings-head-title">{name}</strong>
                  <span className="zr-settings-badge" data-warn={isStale(row, now) || undefined}>{readOnly ? t('sync.listRead') : t(`sync.state.${row.state}`)}</span>
                  <button type="button" disabled={busy !== undefined} aria-label={t('sync.host', { name })} onClick={() => submit.current(row.serverId)}>
                    {busy === row.serverId ? t('sync.sending')
                      : row.failedSince !== undefined && now - row.failedSince >= 120_000 ? t('sync.retryNow') : t('sync.one')}
                  </button>
                </div>
                {feedback(row.serverId)}
                {row.transport && <p className="zr-settings-hint">
                  {row.transport === 'online' ? t('sync.connected') : t('sync.disconnected')}
                  {row.readState === 'ready' && <> · {t('sync.listRead')}</>}
                  {verified > 0 && <> · {t('sync.authorized', { count: authorized, total: verified })}</>}
                  {windows.length > 0 && <> · {t('sync.applied', { count: applied, total: windows.length })}</>}
                </p>}
                <p className="zr-settings-hint">
                  {row.lastSuccessAt === undefined ? t('sync.never') : t('sync.last', { time: time(row.lastSuccessAt) })}
                  {row.count !== undefined && <> · {t('sync.count', { count: row.count })}</>}
                </p>
                {row.failedSince !== undefined && <p className="zr-settings-hint">{t('sync.since', { time: time(row.failedSince) })}</p>}
                {row.lastError && <p className="zr-settings-hint">{t('sync.reason', { code: row.lastError })}</p>}
                {row.nextRetryAt !== undefined && <p className="zr-settings-hint">{t('sync.retry', { time: time(row.nextRetryAt) })}</p>}
              </div>
            )
          })}
        </>}
      </details>
    </div>
  )
}
