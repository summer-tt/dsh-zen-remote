/**
 * The multi-server relay connection pool (MS-2): up to {@link MAX_PAIRED_SERVERS}
 * `RelayClient` instances, one per paired server in the state file, replacing
 * the single row-driven client the client role used to keep. The paired
 * list itself lives in `zen-remote-state.json` (src/state-store.ts — MS-1's
 * three-in-one file); this module owns the LIVE half: start, handshake
 * bookkeeping, re-pair, unpair, and the second dedupe layer's teardown.
 *
 * Two bookkeeping paths meet here. When one client's handshake lands, the
 * handshake facts (serverId/serverName/deviceName) are persisted onto its
 * state-file record — `recordServerHandshake` also REMOVES any other record
 * that carries the same serverId (the same server re-paired under a new
 * address), and this module stops that stale entry's client and announces it
 * with `reason: 'dedupe'`. Removals the USER makes go out with
 * `reason: 'unpair'`.
 *
 * Display names: several servers report the same `serverName` (the default is
 * just the hostname), so the merged sidebar would show N identical rows.
 * {@link deriveDisplayServerNames} numbers duplicates in pairing order
 * (`home-1`, `home-2`, …) and leaves unique names bare; a rename that removes
 * the collision removes the suffixes with it, because the derivation is
 * recomputed on every `entries()` read.
 *
 * The clients themselves are the plain T23a relay clients — their getters
 * read the pool's in-memory record per request, so a re-pair only updates
 * that record and calls `credentialsChanged()`. `createClient` is injectable:
 * the tests drive the whole lifecycle without a socket.
 */

import type { ConfigSource } from './config.js'
import { createRelayClient, PEER_UPLOAD_RECOVERY_MARGIN_MS, relayCredentialsDigest } from './relay-client.js'
import type { RelayClient, RelayClock, RelayState, CreateRelayClientOptions } from './relay-client.js'
import type { PairedServerRecord } from './state-store.js'
import {
  clearPairedServers,
  ensurePairedServerPairingEpochs,
  listPairedServers,
  MAX_PAIRED_SERVERS,
  migrateLegacyClientIntoServers,
  recordServerHandshake,
  removePairedServer,
  upsertPairedServer,
} from './state-store.js'
import { generatePairingEpoch, isPairingEpoch } from './history-types.js'
import type { HistoryPairingIdentity } from './history-types.js'

/** A live pool record always carries a legal pairing epoch. */
type PoolRecord = PairedServerRecord & { pairingEpoch: string }

function withPairingEpoch(record: PairedServerRecord): PoolRecord {
  return {
    ...record,
    pairingEpoch: isPairingEpoch(record.pairingEpoch) ? record.pairingEpoch : generatePairingEpoch(),
  }
}

export interface ServerNameEntry {
  entryId: string
  serverName: string
  serverUrl: string
}

/**
 * The display name of every entry: a trimmed non-empty `serverName` is the
 * base, otherwise the server URL. Bases appearing once keep their name; bases
 * appearing twice or more are numbered `-1`, `-2`, `-3`… in `entries` order
 * (pairing order). Pure — recomputed whenever the pool is asked for entries,
 * so a rename that removes a collision removes the suffixes too.
 */
export function deriveDisplayServerNames(entries: readonly ServerNameEntry[]): Map<string, string> {
  const baseOf = (entry: ServerNameEntry): string =>
    typeof entry.serverName === 'string' && entry.serverName.trim() !== '' ? entry.serverName.trim() : entry.serverUrl
  const counts = new Map<string, number>()
  for (const entry of entries) {
    const base = baseOf(entry)
    counts.set(base, (counts.get(base) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  const out = new Map<string, string>()
  for (const entry of entries) {
    const base = baseOf(entry)
    if ((counts.get(base) ?? 0) >= 2) {
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      out.set(entry.entryId, `${base}-${n}`)
    } else {
      out.set(entry.entryId, base)
    }
  }
  return out
}

export interface RelayPoolEntryView {
  entryId: string
  serverUrl: string
  serverId: string | undefined
  /** The live pairing generation (history cache namespace segment). */
  pairingEpoch: string
  /** Device identity of the current pairing after its first confirmed handshake. */
  confirmedPairingId?: string
  pairingDeviceId?: string
  identityPending?: true
  /** In-memory identity after handshake, scoped to one pairing or virtual mount. */
  historyPairing?: HistoryPairingIdentity
  historyPairingReplacing?: true
  /** The handshake's server name; the persisted name until one lands. */
  serverName: string | undefined
  displayName: string
  client: RelayClient
  createdAt: number
}

/** Why an entry left the pool: the user removed it, a handshake proved it
 * a stale duplicate of another entry pointing at the same server — or it
 * was a peer-network virtual mount the engine unmounted (PG-8). */
export type RelayPoolRemovalReason = 'unpair' | 'dedupe' | 'virtual' | 'virtual-offline'

export interface RelayPoolOptions {
  stateFile: string
  legacySource?: () => { serverUrl?: string; deviceToken?: string } | undefined
  /** This side's own interface fingerprints (T42), handed to every client.
   * May be async (the real wiring computes against the typert registry,
   * which loads package by package); the clients await it per handshake. */
  computeOwnFingerprints: () => Record<string, string> | Promise<Record<string, string>>
  fetchImpl?: typeof fetch
  clock?: RelayClock
  requestTimeoutMs?: number
  createClient?: typeof createRelayClient
  onStateChange?: (event: { entryId: string; serverId?: string; state: RelayState; lastError?: string }) => void
  onServerRemoved?: (removed: { entryId: string; serverId?: string; reason: RelayPoolRemovalReason }) => void
  // -- PG-2: the live pairing cap ------------------------------------------
  // All three getters are read PER CALL (never snapshotted at construction):
  // `maxServers` is a volatile row field, so a config change must reach the
  // next pair()/status read without reloading the row.
  getMaxServers?: () => number
  getMaxServersSource?: () => ConfigSource | undefined
  getPeerNetworkCap?: () => number | undefined
  /** Peer mode: do not load or migrate persisted `client`-mode paired servers
   * from `zen-remote-state.json` — only virtual network mounts belong in the
   * pool while running as `peer`, so old non-network records never occupy
   * display names (`-1`/`-2`) or leave stale sidebar workspaces. */
  skipPersistedServers?: boolean
}

/** One in-memory entry: the record (mutated in place on re-pair/handshake),
 * its client and the state-listener unsubscribe handle. `virtual` entries
 * (PG-8) live ONLY in memory — the PeerEngine mounts one per joined peer
 * whose client talks to the remote peer through the E2EE mux's fetch adapter,
 * never through the disk's paired-servers list. */
interface PoolEntry {
  record: PoolRecord
  client: RelayClient
  unsubscribe: () => void
  historyPairing?: HistoryPairingIdentity
  replacingPairing?: true
  virtual?: boolean
  /** Last authenticated relay handshake serverId observed on a virtual mount. */
  virtualServerId?: string
}

export interface RelayPool {
  entries(): RelayPoolEntryView[]
  /** The EFFECTIVE pairing cap right now (PG-2): the locally configured
   * `maxServers` (its getter is live), except in peer mode under a network-
   * reported `maxPeersFromGateway`, where a default-layer config takes the
   * gateway's remote capacity (total minus self) and a user-chosen one is only
   * lowered by it. */
  maxServers(): number
  getByEntryId(entryId: string): RelayPoolEntryView | undefined
  getByServerId(serverId: string): RelayPoolEntryView | undefined
  pair(input: { serverUrl: string; token: string; deviceId?: string; deviceName?: string }): Promise<
    { ok: true; entry: RelayPoolEntryView; replaced: boolean } | { ok: false; code: 'invalid-url' | 'limit-reached' }
  >
  unpair(entryId: string): boolean
  unpairAll(): number
  /** Mount one MEMORY-ONLY virtual entry (PG-8, PeerEngine): its client
   * reaches a joined peer through the mux's `fetchImpl` — the E2EE virtual
   * HTTP adapter — and its `serverId` is the peer's nodeId, which is what
   * the `zr~<serverId>~` virtual session ids carry. Never touches the state
   * file, never runs the handshake dedupe, never counts against `pair()`'s
   * disk cap. */
  mountVirtual(input: { entryId: string; serverId: string; serverName: string; fetchImpl: typeof fetch }): RelayPoolEntryView
  unmountVirtual(entryId: string, options?: { transient?: boolean }): boolean
  updateVirtualName(entryId: string, serverName: string): boolean
  isVirtual(entryId: string): boolean
  /** One entry's immediate reconnect, or every `offline` client's. Answers
   * whether any attempt was started. */
  reconnect(entryId?: string): Promise<boolean>
  /** One authenticated ping per `offline` client; the reachable ones get
   * `networkRestored()` (the controlled fast-path back online). */
  probeAndRestoreAll(): Promise<{ reachable: boolean; reconnected: boolean }>
  /** Forward a device rename to every paired server (T59). */
  queueDeviceNameAll(name: string): void
  stop(): void
}

export function createRelayPool(options: RelayPoolOptions): RelayPool {
  const stateFile = options.stateFile
  const createClientImpl = options.createClient ?? createRelayClient

  const pool = new Map<string, PoolEntry>()
  const transientVirtuals = new Map<string, string | undefined>()

  /** The handshake id a view should report: live handshake first, then the
   * persisted record (a fresh entry that never reached the server yet).
   * Virtual peer entries always report their mounted nodeId/name rather than
   * the remote DSH host's own serverId. */
  const effectiveServerId = (entry: PoolEntry): string | undefined =>
    entry.virtual ? (entry.record.serverId ?? entry.record.id) : (entry.client.handshakeInfo?.serverId ?? entry.record.serverId)
  const effectiveServerName = (entry: PoolEntry): string | undefined =>
    entry.virtual ? entry.record.serverName : (entry.client.handshakeInfo?.serverName ?? entry.record.serverName)

  const buildView = (entry: PoolEntry, displayName: string): RelayPoolEntryView => ({
    entryId: entry.record.id,
    serverUrl: entry.record.serverUrl,
    pairingEpoch: entry.record.pairingEpoch,
    // Virtual entries (PG-8) report the MOUNTED serverId — the peer's
    // nodeId — and ignore the handshake's own serverId: the `zr~<serverId>~`
    // virtual session ids must carry the nodeId that names the peer on the
    // network, not the peer machine's independent relay identity.
    serverId: entry.virtual ? (entry.record.serverId ?? entry.record.id) : effectiveServerId(entry),
    serverName: entry.virtual ? entry.record.serverName : effectiveServerName(entry),
    ...(!entry.virtual && entry.record.deviceId ? { pairingDeviceId: entry.record.deviceId } : {}),
    ...(entry.record.identityPending === true ? { identityPending: true as const } : {}),
    ...(entry.historyPairing !== undefined ? { historyPairing: entry.historyPairing } : {}),
    ...(entry.replacingPairing === true ? { historyPairingReplacing: true } : {}),
    ...(!entry.virtual && entry.record.deviceId && entry.record.serverId && entry.record.identityPending !== true
      ? { confirmedPairingId: entry.record.deviceId } : {}),
    displayName,
    client: entry.client,
    createdAt: entry.record.createdAt,
  })

  const entries = (): RelayPoolEntryView[] => {
    const list = [...pool.values()]
    const names = deriveDisplayServerNames(
      list.map((entry) => ({ entryId: entry.record.id, serverName: effectiveServerName(entry) ?? '', serverUrl: entry.record.serverUrl })),
    )
    return list.map((entry) => buildView(entry, names.get(entry.record.id) ?? entry.record.serverUrl))
  }

  /** The client's credential getters read the CURRENT record per request, so
   * a re-pair (an in-place record swap) reaches the next attempt directly.
   * A peer-virtual mount passes the upload recovery margin (PC-05): only
   * its known-length uploads ride the peer transport's mid-flight path
   * recovery. */
  const createClientFor = (record: PairedServerRecord, fetchOverride?: typeof fetch, peerRecoveryMarginMs?: number): RelayClient => {
    const fallbackRecord = withPairingEpoch(record)
    const liveRecord = (): PoolRecord => pool.get(record.id)?.record ?? fallbackRecord
    const clientOptions: CreateRelayClientOptions = {
      getServerUrl: () => liveRecord().serverUrl,
      getToken: () => liveRecord().token,
      getPairingEpoch: () => liveRecord().pairingEpoch,
      allowPairingEpochChangeDuringHandshake: true,
      computeOwnFingerprints: options.computeOwnFingerprints,
      ...(fetchOverride !== undefined
        ? { fetchImpl: fetchOverride }
        : options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
      ...(peerRecoveryMarginMs !== undefined ? { peerRecoveryMarginMs } : {}),
    }
    return createClientImpl(clientOptions)
  }

  /** Fold one completed handshake into the record — on disk (whose dedupe
   * may retire stale same-server entries) and in memory — then stop and
   * announce the retired ones. A non-8-hex server id is not handshake
   * material; skip the whole bookkeeping for it. */
  const handleHandshake = (entry: PoolEntry): void => {
    const info = entry.client.handshakeInfo
    if (info === undefined || entry.replacingPairing === true) return
    // The TOFU-checked virtual mount owns the pairing, not the advertised
    // relay serverId. A transient disconnect keeps the mount, whereas an
    // unmount (including identity replacement) retires its pairing for good.
    if (entry.virtual) {
      const mountedServerId = entry.record.serverId ?? entry.record.id
      let epochRotated = false
      if (entry.virtualServerId !== undefined && entry.virtualServerId !== info.serverId) {
        entry.record = { ...entry.record, pairingEpoch: generatePairingEpoch() }
        delete entry.historyPairing
        epochRotated = true
      }
      entry.virtualServerId = info.serverId
      if (info.supportsVerifiedHistoryWindow === true) retainHistoryPairing(entry, mountedServerId)
      else delete entry.historyPairing
      entry.record = {
        ...entry.record,
        ...(info.deviceName !== undefined && info.deviceName !== '' ? { deviceName: info.deviceName } : {}),
      }
      if (epochRotated) scheduleCredentialsChanged(entry)
      return
    }
    if (!/^[0-9a-f]{8}$/u.test(info.serverId) ||
      entry.client.lastHandshakeDigest !== relayCredentialsDigest(entry.record.serverUrl, entry.record.token)) return
    const previousEpoch = entry.record.pairingEpoch
    const result = recordServerHandshake(stateFile, entry.record.id, {
      serverId: info.serverId,
      serverName: info.serverName,
      ...(info.deviceName !== undefined ? { deviceName: info.deviceName } : {}),
    })
    const pairingEpoch = result.pairingEpoch ?? previousEpoch
    const epochRotated = pairingEpoch !== previousEpoch
    const nextRecord: PoolRecord = {
      ...entry.record,
      pairingEpoch,
      serverId: info.serverId,
      ...(info.serverName !== '' ? { serverName: info.serverName } : {}),
      ...(info.deviceName !== undefined ? { deviceName: info.deviceName } : {}),
    }
    delete nextRecord.identityPending
    entry.record = nextRecord
    if (epochRotated) delete entry.historyPairing
    retainHistoryPairing(entry, info.serverId)
    if (epochRotated) scheduleCredentialsChanged(entry)
    for (const removedId of result.removedEntryIds) {
      const stale = pool.get(removedId)
      if (stale !== undefined) {
        stale.unsubscribe()
        stale.client.stop()
        pool.delete(removedId)
      }
      options.onServerRemoved?.({ entryId: removedId, serverId: info.serverId, reason: 'dedupe' })
    }
  }

  /** Keep the opaque history-pairing identity stable while (serverId,
   * pairingEpoch) hold, and replace it — never mutate in place — the moment
   * either segment moves. */
  const retainHistoryPairing = (entry: PoolEntry, serverId: string): void => {
    const epoch = entry.record.pairingEpoch
    const existing = entry.historyPairing
    if (existing !== undefined && existing.serverId === serverId && existing.pairingEpoch === epoch) return
    entry.historyPairing = { serverId, pairingEpoch: epoch }
  }

  /** A rotated epoch invalidates the client's admitted identity; a fresh
   * handshake binds the new epoch without re-entering the online notify. */
  const scheduleCredentialsChanged = (entry: PoolEntry): void => {
    queueMicrotask(() => {
      if (pool.get(entry.record.id) !== entry) return
      entry.client.credentialsChanged()
    })
  }

  const attach = (entry: PoolEntry): void => {
    entry.unsubscribe = entry.client.subscribe((state) => {
      if (state === 'online') handleHandshake(entry)
      options.onStateChange?.({
        entryId: entry.record.id,
        serverId: effectiveServerId(entry),
        state,
        ...(entry.client.lastError !== undefined ? { lastError: entry.client.lastError } : {}),
      })
    })
  }

  const addEntry = (input: PairedServerRecord): void => {
    const record = withPairingEpoch(input)
    const entry: PoolEntry = { record, client: createClientFor(record), unsubscribe: () => {} }
    attach(entry)
    pool.set(record.id, entry)
    void entry.client.connect().catch(() => {})
  }

  if (options.skipPersistedServers !== true) {
    const legacy = options.legacySource?.()
    if (legacy !== undefined) {
      try {
        migrateLegacyClientIntoServers(stateFile, legacy)
      } catch {
      }
    }
    for (const record of ensurePairedServerPairingEpochs(stateFile)) addEntry(record)
  }

  const detach = (entry: PoolEntry): void => {
    entry.unsubscribe()
    entry.client.stop()
    pool.delete(entry.record.id)
  }

  // PG-2: the effective cap, computed per call from the live getters. The
  // gateway cap only speaks in peer mode (a joined network); a sanitizing
  // clamp keeps a hostile `maxPeersFromGateway` inside the config's own
  // 1..64 band before it can raise anything.
  const maxServers = (): number => {
    const configured = options.getMaxServers?.() ?? MAX_PAIRED_SERVERS
    const gatewayCap = options.getPeerNetworkCap?.()
    if (typeof gatewayCap !== 'number' || !Number.isSafeInteger(gatewayCap) || gatewayCap < 2) return configured
    // The network count includes this node; pool entries are remote nodes only.
    const cap = Math.min(64, gatewayCap - 1)
    const source = options.getMaxServersSource?.() ?? 'default'
    // Source 'default' (or its absence): the network's word wins outright.
    if (source === 'default') return cap
    return Math.min(configured, cap)
  }

  return {
    entries,

    maxServers,

    getByEntryId(entryId) {
      return entries().find((view) => view.entryId === entryId)
    },

    getByServerId(serverId) {
      return entries().find((view) => view.serverId === serverId)
    },

    async pair(input) {
      // The cap pair() enforces is the pool's own live answer, so a config
      // change (or a freshly joined network) reaches the very next pairing.
      const result = upsertPairedServer(stateFile, { ...input, maxServers: maxServers() })
      if (!result.ok) return result
      const existing = pool.get(result.record.id)
      if (existing !== undefined) {
        const nextRecord = withPairingEpoch(result.record)
        const replacing = existing.historyPairing !== undefined && existing.client.handshakeInfo?.supportsVerifiedHistoryWindow === true
        delete existing.historyPairing
        if (replacing) {
          existing.replacingPairing = true
          // Retire downstream event legs before the live getters can return
          // the replacement credentials, even when the client is reused.
          options.onStateChange?.({
            entryId: existing.record.id,
            serverId: effectiveServerId(existing),
            state: existing.client.state,
          })
        }
        existing.record = nextRecord
        delete existing.replacingPairing
        // The getters read the swapped record per request; this both cancels
        // a pending retry wait and dials the new credentials immediately.
        existing.client.credentialsChanged()
        if (replacing && existing.client.state === 'online') {
          // An identical credential pair may produce no client state event.
          handleHandshake(existing)
          options.onStateChange?.({
            entryId: existing.record.id,
            serverId: effectiveServerId(existing),
            state: existing.client.state,
          })
        }
      } else {
        addEntry(result.record)
      }
      const view = entries().find((candidate) => candidate.entryId === result.record.id)
      return { ok: true, entry: view as RelayPoolEntryView, replaced: result.replaced }
    },

    unpair(entryId) {
      const entry = pool.get(entryId)
      if (entry?.virtual === true) return this.unmountVirtual(entryId)
      const removed = removePairedServer(stateFile, entryId)
      if (entry !== undefined) detach(entry)
      if (removed) {
        options.onServerRemoved?.({
          entryId,
          serverId: entry !== undefined ? effectiveServerId(entry) : undefined,
          reason: 'unpair',
        })
      }
      return removed
    },

    /** PG-8: one memory-only mount per joined peer; its entryId IS the peer
     * nodeId, its `serverId` the same, its client rides the mux's fetch. */
    mountVirtual(input) {
      transientVirtuals.delete(input.entryId)
      const existing = pool.get(input.entryId)
      if (existing !== undefined) {
        return entries().find((view) => view.entryId === input.entryId) as RelayPoolEntryView
      }
      const record: PoolRecord = {
        id: input.entryId,
        serverUrl: `http://zr-peer-${input.serverId}.virtual`,
        token: 'peer-virtual',
        serverId: input.serverId,
        serverName: input.serverName,
        pairingEpoch: generatePairingEpoch(),
        createdAt: Date.now(),
      }
      const entry: PoolEntry = {
        record,
        client: createClientFor(record, input.fetchImpl, PEER_UPLOAD_RECOVERY_MARGIN_MS),
        unsubscribe: () => {},
        virtual: true,
      }
      attach(entry)
      pool.set(record.id, entry)
      // The virtual client dials through the mux: a session that is not
      // established YET fails the handshake exactly like a dead network —
      // the client's own ladder retries until the mux path exists.
      void entry.client.connect().catch(() => {})
      const view = entries().find((candidate) => candidate.entryId === record.id)
      return view as RelayPoolEntryView
    },

    unmountVirtual(entryId, unmountOptions) {
      const entry = pool.get(entryId)
      if (entry !== undefined && entry.virtual === true) {
        detach(entry)
        if (unmountOptions?.transient === true) {
          transientVirtuals.set(entryId, entry.record.serverId)
          options.onServerRemoved?.({ entryId, serverId: entry.record.serverId, reason: 'virtual-offline' })
        } else {
          transientVirtuals.delete(entryId)
          options.onServerRemoved?.({ entryId, serverId: entry.record.serverId, reason: 'virtual' })
        }
        return true
      }
      if (unmountOptions?.transient !== true && transientVirtuals.has(entryId)) {
        const serverId = transientVirtuals.get(entryId)
        transientVirtuals.delete(entryId)
        options.onServerRemoved?.({ entryId, serverId, reason: 'virtual' })
        return true
      }
      return false
    },

    updateVirtualName(entryId, serverName) {
      const entry = pool.get(entryId)
      const trimmed = typeof serverName === 'string' ? serverName.trim() : ''
      if (entry === undefined || entry.virtual !== true || trimmed === '') return false
      if (entry.record.serverName === trimmed) return false
      entry.record = { ...entry.record, serverName: trimmed }
      options.onStateChange?.({
        entryId: entry.record.id,
        serverId: effectiveServerId(entry),
        state: entry.client.state,
        ...(entry.client.lastError !== undefined ? { lastError: entry.client.lastError } : {}),
      })
      return true
    },

    isVirtual(entryId) {
      return pool.get(entryId)?.virtual === true
    },

    unpairAll() {
      const records = listPairedServers(stateFile)
      const count = clearPairedServers(stateFile)
      const onDisk = new Set(records.map((record) => record.id))
      for (const record of records) {
        const entry = pool.get(record.id)
        if (entry !== undefined) detach(entry)
        options.onServerRemoved?.({
          entryId: record.id,
          serverId: entry !== undefined ? effectiveServerId(entry) : record.serverId,
          reason: 'unpair',
        })
      }
      for (const entry of [...pool.values()]) {
        detach(entry)
        transientVirtuals.delete(entry.record.id)
        if (!onDisk.has(entry.record.id)) {
          options.onServerRemoved?.({ entryId: entry.record.id, serverId: effectiveServerId(entry), reason: 'unpair' })
        }
      }
      for (const [entryId, serverId] of [...transientVirtuals]) {
        transientVirtuals.delete(entryId)
        options.onServerRemoved?.({ entryId, serverId, reason: 'unpair' })
      }
      transientVirtuals.clear()
      return count
    },

    async reconnect(entryId) {
      if (entryId !== undefined) {
        const entry = pool.get(entryId)
        return entry !== undefined ? entry.client.reconnect() : false
      }
      let any = false
      for (const entry of pool.values()) {
        if (entry.client.state === 'offline') any = entry.client.reconnect() || any
      }
      return any
    },

    async probeAndRestoreAll() {
      let reachable = false
      let reconnected = false
      for (const entry of pool.values()) {
        if (entry.client.state !== 'offline') continue
        if (!(await entry.client.probeHealth())) continue
        reachable = true
        reconnected = entry.client.networkRestored() || reconnected
      }
      return { reachable, reconnected }
    },

    queueDeviceNameAll(name) {
      for (const entry of pool.values()) entry.client.queueDeviceName(name)
    },

    stop() {
      for (const entry of [...pool.values()]) {
        entry.unsubscribe()
        entry.client.stop()
      }
      pool.clear()
      transientVirtuals.clear()
    },
  }
}

export { MAX_PAIRED_SERVERS }
