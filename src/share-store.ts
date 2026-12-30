import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, renameSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { isManagedConversation } from './new-conversation/journal.js'
import { isVirtual } from './virtual-id.js'
import { ensureSharesMigrated, readStateFile, STATE_FILE_NAME, writeStateFile, type ZenRemoteStateFile } from './state-store.js'
import { isPlainObject } from './plain-object.js'

/** One row of the table, as `list()` reports it. */
export interface ShareEntry {
  sessionId: string
  /** When remote was first enabled (repeat `share` does not move it). */
  sharedAt: number
  /** Last activity the caller announced via `touch()` (or busy-end). */
  lastActivityAt: number
  /** Memory-only: never persisted, always false after a restart. */
  busy: boolean
}

/** Why a session left the table. `manual` = server-side close, `client` =
 * desktop-client close, `idle` = automatic idle shutdown. */
export type UnshareReason = 'manual' | 'client' | 'idle'

export type ShareEvent =
  | { type: 'shared'; sessionId: string }
  | { type: 'unshared'; sessionId: string; reason: UnshareReason }

export interface ShareStoreOptions {
  /** Absolute path of the persistence file. */
  file: string
  /** Idle budget in hours; must be 0 < x ≤ 8760, anything else falls back
   * to 48. Changeable later via `setIdleHours`. */
  idleHours: number
  /** Injectable clock; defaults to Date.now. */
  now?: () => number
}

export interface ShareStore {
  /** Continuity of the persisted sharing grants, independent of transport restarts. */
  historyEpoch(): string
  /** Enable remote for a session. True when newly shared; false when it was
   * already shared (sharedAt stays put, lastActivityAt refreshes to now). */
  share(sessionId: string): boolean
  /** Persist an initial share once, including a marker that survives revocation. */
  shareNewConversation(sessionId: string): boolean
  /** Confirm a previous receipt against disk without granting access again. */
  confirmConversationShare(sessionId: string): boolean
  /** Remove a session from the table. True when it was actually removed. */
  unshare(sessionId: string, reason: UnshareReason): boolean
  /** Whether the session itself is in the table (inheritance NOT applied). */
  isShared(sessionId: string): boolean
  /** Whether the session is reachable for remote access: itself shared, or
   * some ancestor within 16 `parentOf` hops shared. */
  isAccessible(sessionId: string, parentOf: (id: string) => string | undefined): boolean
  /** Announce activity. No-op for sessions not in the table. */
  touch(sessionId: string): void
  /** Advance shared clocks to the last observed event time after a reload. */
  restoreActivity(times: ReadonlyMap<string, number>): void
  /** Announce running/waiting state. No-op for sessions not in the table.
   * busy true→false restarts the idle clock from now. */
  setBusy(sessionId: string, busy: boolean): void
  /** Close every expired session now. Returns the closed ids, sorted. */
  sweep(): string[]
  /** undefined when not shared; Infinity while busy; otherwise how many ms
   * are left before this session would idle out (never negative). */
  remainingMs(sessionId: string): number | undefined
  /** Snapshot of the table, sharedAt ascending (ties broken by id). */
  list(): ShareEntry[]
  /** Replace the idle budget. Invalid values are ignored; takes effect
   * immediately for subsequent sweep/remainingMs calls. */
  setIdleHours(hours: number): void
  /** Observe share/unshare events. Listener errors are swallowed. Returns
   * an unsubscribe function. */
  subscribe(listener: (event: ShareEvent) => void): () => void
  /** Stop observing revocations from overlapping plugin instances. */
  dispose(): void
}

const FILE_VERSION = 1

const DEFAULT_IDLE_HOURS = 48

const MAX_IDLE_HOURS = 8760

const HOUR_MS = 3_600_000

const MAX_ID_LENGTH = 200

const MAX_ANCESTOR_DEPTH = 16

const ACTIVITY_FLUSH_INTERVAL_MS = 60_000

// A module reload can leave the previous relay serving streams until its disposer runs.
// Keep only weak references across module copies, and notify on committed revocations.
interface RevocationTarget {
  file: string
  revoke(sessionId: string, reason: UnshareReason): (() => void) | undefined
}
const revocationKey = Symbol.for('dsh-zen-remote.shareRevocations.v1')
const host = globalThis as typeof globalThis & { [revocationKey]?: Set<WeakRef<RevocationTarget>> }
const revocationTargets = host[revocationKey] ??= new Set<WeakRef<RevocationTarget>>()

function notifyRevocation(source: RevocationTarget, sessionId: string, reason: UnshareReason): void {
  // Invalidate every table before a listener can re-enter another relay.
  const notify: (() => void)[] = []
  for (const ref of revocationTargets) {
    const target = ref.deref()
    if (!target) revocationTargets.delete(ref)
    else if (target.file === source.file) {
      const emit = target.revoke(sessionId, reason)
      if (emit) notify.push(emit)
    }
  }
  for (const emit of notify) emit()
}

interface PersistedRow {
  sharedAt: number
  lastActivityAt: number
}

interface Row extends PersistedRow {
  busy: boolean
}

function isValidId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

// External edits must not silently narrow a previously authorized table. Activity
// timestamps can advance without changing grants, but malformed rows are rejected.
function membership(rows: ZenRemoteStateFile['sessions']): string | undefined {
  if (!rows) return undefined
  const hash = createHash('sha256')
  for (const id of Object.keys(rows).sort()) {
    const row = rows[id]
    if (!isValidId(id) || !isPlainObject(row) || !isFiniteNumber(row.sharedAt) || !isFiniteNumber(row.lastActivityAt)) return undefined
    hash.update(JSON.stringify([id, row.sharedAt]))
  }
  return hash.digest('hex')
}

function persistedEpoch(state: ZenRemoteStateFile): string | undefined {
  const proof = state.shareContinuity
  return proof && proof.members === membership(state.sessions) ? proof.epoch : undefined
}

function withShares(state: ZenRemoteStateFile, sessions: Record<string, PersistedRow>, revoked = false): ZenRemoteStateFile {
  const members = membership(sessions)
  const epoch = (!revoked && persistedEpoch(state)) || randomBytes(16).toString('hex')
  return { ...state, sessions, shareContinuity: members ? { members, epoch } : undefined }
}

function normalizeIdleHours(hours: unknown): number {
  return typeof hours === 'number' && Number.isFinite(hours) && hours > 0 && hours <= MAX_IDLE_HOURS
    ? hours
    : DEFAULT_IDLE_HOURS
}

export function createShareStore(options: ShareStoreOptions): ShareStore {
  const file = options.file
  const now = options.now ?? Date.now
  let idleHours = normalizeIdleHours(options.idleHours)

  const sessions = new Map<string, Row>()

  const activityFlushedAt = new Map<string, number>()

  const listeners = new Set<(event: ShareEvent) => void>()

  let lastWriteError: unknown

  const isStateFile = basename(file) === STATE_FILE_NAME
  if (isStateFile) {
    try {
      ensureSharesMigrated(file)
    } catch {
    }
    const state = readStateFile(file)
    if (state.sessions !== undefined) {
      for (const [id, value] of Object.entries(state.sessions)) {
        if (!isValidId(id) || !isPlainObject(value)) continue
        const { sharedAt, lastActivityAt } = value
        if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt)) continue
        sessions.set(id, { sharedAt, lastActivityAt, busy: false })
      }
    }
  } else {
    let raw: string | null = null
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      raw = null
    }
    if (raw !== null) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = undefined
      }
      if (isPlainObject(parsed) && parsed.version === FILE_VERSION && isPlainObject(parsed.sessions)) {
        for (const [id, value] of Object.entries(parsed.sessions)) {
          if (!isValidId(id) || !isPlainObject(value)) continue
          const { sharedAt, lastActivityAt } = value
          if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt)) continue
          sessions.set(id, { sharedAt, lastActivityAt, busy: false })
        }
      } else {
        try {
          renameSync(file, `${file}.corrupt-${now()}`)
        } catch {
        }
      }
    }
  }

  function emit(event: ShareEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
      }
    }
  }

  const target: RevocationTarget = {
    file: resolve(file),
    revoke(sessionId, reason) {
      if (!sessions.delete(sessionId)) return undefined
      activityFlushedAt.delete(sessionId)
      return () => emit({ type: 'unshared', sessionId, reason })
    },
  }
  const registration = new WeakRef(target)
  revocationTargets.add(registration)

  function persist(change?: { share: string } | { unshare: string }): void {
    try {
      writeStateFile(file, current => {
        // During reload two instances can hold different snapshots. Only an
        // explicit share or unshare may change membership on disk.
        const rows: Record<string, PersistedRow> = Object.assign(Object.create(null), current.sessions)
        if (change && 'unshare' in change) {
          delete rows[change.unshare]
          // A manual share can precede Zen's first automatic confirmation.
          // Publish the tombstone in the same atomic write as the removal.
          const markers = current.conversationShares ?? []
          if (isManagedConversation(change.unshare) && !markers.includes(change.unshare)) {
            current = { ...current, conversationShares: [...markers, change.unshare] }
          }
        }
        for (const [id, row] of sessions) {
          const previous = rows[id]
          if (previous === undefined && change && 'share' in change && change.share === id) {
            rows[id] = { sharedAt: row.sharedAt, lastActivityAt: row.lastActivityAt }
          } else if (previous?.sharedAt === row.sharedAt && previous.lastActivityAt < row.lastActivityAt) {
            rows[id] = { sharedAt: row.sharedAt, lastActivityAt: row.lastActivityAt }
          }
        }
        return withShares(current, rows, !!change && 'unshare' in change)
      })
      lastWriteError = undefined
    } catch (error) {
      lastWriteError = error
    }
  }

  function flushActivity(id: string, t: number): void {
    const flushedAt = activityFlushedAt.get(id)
    if (flushedAt !== undefined && t - flushedAt < ACTIVITY_FLUSH_INTERVAL_MS) return
    activityFlushedAt.set(id, t)
    persist()
  }

  function confirmShare(sessionId: string, allowInitial: boolean): boolean {
    if (!revocationTargets.has(registration) || !isValidId(sessionId) || isVirtual(sessionId)) return false
    const t = now()
    let persisted: PersistedRow | undefined
    writeStateFile(file, current => {
      const markers = current.conversationShares ?? []
      const existing = Object.hasOwn(current.sessions ?? {}, sessionId) ? current.sessions?.[sessionId] : undefined
      if (existing !== undefined && (!isPlainObject(existing) || !isFiniteNumber(existing.sharedAt) || !isFiniteNumber(existing.lastActivityAt))) return current
      if (!allowInitial || markers.includes(sessionId)) {
        persisted = existing
        return current
      }
      persisted = existing ?? { sharedAt: t, lastActivityAt: t }
      return withShares({ ...current, conversationShares: [...markers, sessionId] },
        { ...current.sessions, [sessionId]: persisted })
    })
    if (persisted === undefined) {
      notifyRevocation(target, sessionId, 'manual')
      return false
    }
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { ...persisted, busy: false })
      activityFlushedAt.set(sessionId, t)
      emit({ type: 'shared', sessionId })
    }
    return true
  }

  const store: ShareStore = {
    historyEpoch() {
      let state = readStateFile(file)
      if (!persistedEpoch(state)) {
        // Adopt legacy tables only after the atomic write succeeds. A missing,
        // unreadable or stale table cannot attest an in-memory grant.
        persist()
        state = readStateFile(file)
      }
      const epoch = persistedEpoch(state)
      if (epoch && state.shareContinuity?.members === membership(Object.fromEntries(sessions))) return epoch
      return randomBytes(16).toString('hex')
    },
    shareNewConversation: id => confirmShare(id, true),
    confirmConversationShare: id => confirmShare(id, false),
    share(sessionId) {
      if (!revocationTargets.has(registration) || !isValidId(sessionId) || isVirtual(sessionId)) return false
      const t = now()
      const existing = sessions.get(sessionId)
      if (existing !== undefined) {
        existing.lastActivityAt = t
        activityFlushedAt.set(sessionId, t)
        persist({ share: sessionId })
        return false
      }
      sessions.set(sessionId, { sharedAt: t, lastActivityAt: t, busy: false })
      activityFlushedAt.set(sessionId, t)
      persist({ share: sessionId })
      emit({ type: 'shared', sessionId })
      return true
    },

    unshare(sessionId, reason) {
      if (!isValidId(sessionId) || !sessions.has(sessionId)) return false
      persist({ unshare: sessionId })
      if (lastWriteError !== undefined) return false
      notifyRevocation(target, sessionId, reason)
      return true
    },

    isShared(sessionId) {
      return isValidId(sessionId) && sessions.has(sessionId)
    },

    isAccessible(sessionId, parentOf) {
      if (!isValidId(sessionId)) return false
      if (sessions.has(sessionId)) return true
      const seen = new Set<string>([sessionId])
      let current = sessionId
      for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
        let parent: string | undefined
        try {
          parent = parentOf(current)
        } catch {
          return false
        }
        if (parent === undefined || !isValidId(parent)) return false
        if (seen.has(parent)) return false
        seen.add(parent)
        if (sessions.has(parent)) return true
        current = parent
      }
      return false
    },

    touch(sessionId) {
      const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined
      if (row === undefined) return
      const t = now()
      row.lastActivityAt = t
      flushActivity(sessionId, t)
    },

    restoreActivity(times) {
      const t = now()
      let changed = false
      for (const [id, time] of times) {
        const row = sessions.get(id)
        if (!row || !isFiniteNumber(time) || time <= row.lastActivityAt || time > t) continue
        row.lastActivityAt = time
        activityFlushedAt.set(id, t)
        changed = true
      }
      if (changed) persist()
    },

    setBusy(sessionId, busy) {
      const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined
      if (row === undefined || row.busy === busy) return
      row.busy = busy
      if (!busy) {
        const t = now()
        row.lastActivityAt = t
        flushActivity(sessionId, t)
      }
    },

    sweep() {
      const t = now()
      const idleMs = idleHours * HOUR_MS
      const expired: string[] = []
      for (const [id, row] of sessions) {
        if (!row.busy && t - row.lastActivityAt >= idleMs) expired.push(id)
      }
      expired.sort()
      for (const id of expired) store.unshare(id, 'idle')
      return expired
    },

    remainingMs(sessionId) {
      const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined
      if (row === undefined) return undefined
      if (row.busy) return Infinity
      return Math.max(0, row.lastActivityAt + idleHours * HOUR_MS - now())
    },

    list() {
      return [...sessions.entries()]
        .map(([id, row]) => ({
          sessionId: id,
          sharedAt: row.sharedAt,
          lastActivityAt: row.lastActivityAt,
          busy: row.busy,
        }))
        .sort((a, b) => a.sharedAt - b.sharedAt || (a.sessionId < b.sessionId ? -1 : 1))
    },

    setIdleHours(hours) {
      if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > MAX_IDLE_HOURS) {
        return
      }
      idleHours = hours
    },

    subscribe(listener) {
      if (!revocationTargets.has(registration)) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    dispose() {
      revocationTargets.delete(registration)
      listeners.clear()
      sessions.clear()
      activityFlushedAt.clear()
    },
  }

  Object.defineProperty(store, 'lastWriteError', {
    get: () => lastWriteError,
    enumerable: false,
  })

  return store
}
