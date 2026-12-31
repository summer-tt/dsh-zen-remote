import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import { bareSessionOnlyCommand, updateDraftFileReferences, type DraftFileCandidate, type DraftTitlePolicy, type ResolveDraftTitlePolicy } from './new-conversation/completion.ts'
import { createElement, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { WorkspaceAdderProps } from './session-host-provider.ts'
import { NativeRemoteWorkspaceDialog } from './new-conversation/NativeRemoteWorkspaceDialog.tsx'
import { mainSessionIdOf, type ClientContext, type SessionId } from './compat/types.ts'
import { fromVirtual } from '../virtual-id.js'
import { DraftTarget, draftKey, hostSelectable, hostWorkspace, nativeLocalWorkspace, type HostDirectorySnapshot, type HostId, type Source } from './new-conversation/target.ts'
import { browserDraftStorage, createDraftStore } from './new-conversation/draft-store.ts'
import { readRecentTargets, rememberTarget } from './new-conversation/recent-targets.ts'
import { isDesktopShell } from './compat/desktop.ts'
import { draftCompletionSessions } from './new-conversation/completion-sessions.ts'
import { peerSessionOpenAddress, peerSessionTarget, type SessionTargetHost } from './new-conversation/session-target.ts'
import { createDraftImageStore, createPendingImageStorage, encodeDraftImage, type DraftImageFailure, type DraftImageFile } from './new-conversation/draft-images.ts'
import { NativeDraftComposer, NativeDraftTarget, NewConversationPanel, type ModelSelection, type NewConversationView, type SubmitInput, type SubmitResult } from './new-conversation/NewConversationPanel.tsx'
import type { RemoteDirectoryListing, RemoteWorkspaceActions } from './new-conversation/RemoteWorkspaceDialog.tsx'
import type { WorkspaceHostOperation } from '../client-data/workspace-host.ts'
import type { DraftSkillCandidate } from '../client-data/draft-skills.ts'
import type { DraftImagePart } from '../client-data/draft-images.ts'
import { parseDraftControlSelection, parseDraftModelControls, type DraftControlSelection, type DraftModelControls } from '../new-conversation/model-controls.ts'
import { NewConversationTrigger } from './new-conversation/NewConversationTrigger.tsx'
import { draftPermissionMessage, type DraftPermissionOption, type DraftPermissionState } from './new-conversation/DraftPermissionPicker.tsx'
import { NEW_CONVERSATION_PANEL_ID, registerNewConversation, type NativeDraftNavigation } from './new-conversation/register.ts'

const CREATE = '/_dsh/zen-remote/new-conversation'
const HOSTS = '/_dsh/zen-remote/client/session-hosts'
const HOST = '/_dsh/zen-remote/client/session-host'
const SESSION_OPEN_TIMEOUT_MS = 15_000

interface HostRow extends SessionTargetHost {
  displayName: string
  state: string
  supportsCreateDraft?: true
  supportsCreateDraftImages?: true
  supportsDraftSessionReferences?: true
  supportsWorkspaceAdd?: true
}
interface StoredSubmission {
  workspaceId: string
  text: string
  model: ModelSelection | null
  modelControls?: DraftControlSelection
  clientTimeZone: string
  agentPreset?: string
  permissionPreset?: string
  creationRequestId: string
  requestId: string
  imageIds?: readonly string[]
}
interface Favorite { provider: string; model: string }
interface Preset { id: string; name?: string; description?: string; isDefault?: boolean; broken?: string }
const modeNames: Record<string, readonly [string, string]> = {
  standard: ['标准模式', 'Standard mode'], ptc: ['PTC 模式', 'PTC mode'],
  minimal: ['极简模式', 'Minimal mode'], cordis: ['创造模式', 'Creator mode'],
}
interface Catalog { default: ModelSelection | null; groups: readonly { id: string; name: string; models: readonly { id: string; name?: string }[] }[]; routableProviders?: readonly string[] }
interface ControlsRequest { key: string; controller: AbortController; value: DraftModelControls | undefined }
interface PermissionCatalogRequest {
  generation: number
  controller: AbortController
  options?: readonly DraftPermissionOption[]
  defaultPreset?: string | undefined
  error?: 'unsupported' | 'unavailable'
}
interface PickerProps {
  hostId: string; catalog: Catalog | null; selection: ModelSelection | null
  onSelect(model: ModelSelection): void; openerRef: { current: (() => void) | null }
  modelControls?: DraftModelControls
  modelControlSelection?: DraftControlSelection
  onSelectModelControl?(field: 'speed' | 'contextWindow', value: string | number): void
  favorites?: readonly Favorite[]; setFavorite?(favorite: Favorite & { favorite: boolean }): Promise<void>
  catalogError?: string; favoritesError?: string; onReload?(): void; onReloadFavorites?(): void; disabled?: boolean
}

function source<T>(initial: T): Source<T> & { set(value: T): void } {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(value) { current = value; for (const listener of listeners) listener() },
  }
}

class HostRequestError extends Error {}

const rejectedBeforeCreation = new Set([
  'bad-request', 'body-too-large', 'origin-rejected', 'remote-mismatch', 'remote-unsupported',
  'references-require-session', 'draft-reference-not-shared', 'workspace-not-found', 'model-unavailable', 'draft-images-unsupported',
  'draft-model-controls-rejected', 'draft-model-controls-unsupported', 'preset-unavailable',
  'draft-permissions-unsupported', 'first-prompt-unsupported',
])

async function call<T>(url: string, input?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, input === undefined ? undefined : {
    signal: signal ?? null, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  })
  const data = await response.json() as { ok: true; value: T } | { ok: false; error: { code: string } }
  if (!data.ok) throw new HostRequestError(data.error.code)
  return data.value
}

function copy(zh: boolean): NewConversationView['copy'] {
  return zh ? {
    imageUnsupported: '仅支持 PNG、JPG、WebP 和 GIF 格式的图片',
    imageLimit: '一条消息最多添加 {count} 张图片，合计不超过 {mib} MiB',
    imageEmpty: '图片内容为空，未能添加',
    imagePreviewFailed: '无法生成图片预览',
    imagesUnavailable: '所选 Host 的 Zen Remote 版本不支持首条消息附图。请移除图片或升级该 Host。',
    ariaOpenFiles: '文件', ariaImages: '草稿图片', ariaRemoveImage: '移除图片 {name}',
    ariaImageScrollLeft: '向左滚动图片', ariaImageScrollRight: '向右滚动图片',
    ariaImagePreviewDialog: '原图预览', ariaImagePreviewClose: '关闭原图预览', ariaOpenOriginal: '查看原图',
    writeOrPasteFirst: '输入消息，使用 / 查看指令，使用 @ 引用',
    addressUnavailable: '地址不可用',
    resumeImagesHint: '重试会继续提交上次发送的文字、图片和模型。',
    title: '新会话', hostLabel: 'Host', workspaceLabel: '工作区', localHost: '本机', chooseWorkspace: '选择工作区', noWorkspaces: '这个 Host 没有可用工作区', loadingHosts: '正在加载 Host', directoryFailed: '无法读取 Host 列表', retry: '重试', offlineHost: '离线', unpairedNotice: '上次使用的 Host 已解除配对，已预选本机。', modelUnset: '选择模型', openModelPicker: '打开模型面板', retrySubmission: '重试上一次提交', resumeHint: '重试会继续提交上次发送的文字和模型。', submit: '发送', submitting: '正在发送', pickWorkspaceFirst: '请先选择工作区', pickHostFirst: '请先选择 Host', writeFirstMessage: '请输入问题', pickModelFirst: '请先选择模型', hostOffline: '所选 Host 当前不可用', ariaHostPicker: '选择 Host', ariaWorkspacePicker: '选择工作区', ariaOpenModelPicker: '选择模型',
  } : {
    imageUnsupported: 'Only PNG, JPG, WebP, and GIF images are supported',
    imageLimit: 'Add up to {count} images and {mib} MiB total per message',
    imageEmpty: 'The image is empty and could not be added',
    imagePreviewFailed: 'Could not preview the image',
    imagesUnavailable: 'This Host’s version of Zen Remote cannot send images in the first message. Remove the images or update the Host.',
    ariaOpenFiles: 'File', ariaImages: 'Draft images', ariaRemoveImage: 'Remove image {name}',
    ariaImageScrollLeft: 'Scroll images left', ariaImageScrollRight: 'Scroll images right',
    ariaImagePreviewDialog: 'Original image preview', ariaImagePreviewClose: 'Close original image preview', ariaOpenOriginal: 'View original',
    writeOrPasteFirst: 'Write a message, use / for commands or @ for references',
    addressUnavailable: 'Address unavailable',
    resumeImagesHint: 'Retry uses the text, images, and model from the previous submission.',
    title: 'New conversation', hostLabel: 'Host', workspaceLabel: 'Workspace', localHost: 'Local', chooseWorkspace: 'Choose a workspace', noWorkspaces: 'No workspaces on this Host', loadingHosts: 'Loading Hosts', directoryFailed: 'Could not load Hosts', retry: 'Retry', offlineHost: 'Offline', unpairedNotice: 'The previous Host was unpaired. Local is selected.', modelUnset: 'Select a model', openModelPicker: 'Open model picker', retrySubmission: 'Retry previous submission', resumeHint: 'Retry uses the text and model from the previous submission.', submit: 'Send', submitting: 'Sending', pickWorkspaceFirst: 'Choose a workspace first', pickHostFirst: 'Choose a Host first', writeFirstMessage: 'Enter your question first', pickModelFirst: 'Choose a model first', hostOffline: 'The selected Host is unavailable', ariaHostPicker: 'Choose Host', ariaWorkspacePicker: 'Choose workspace', ariaOpenModelPicker: 'Choose model',
  }
}

function matches(catalog: Catalog | null, selection: ModelSelection): boolean {
  return catalog?.groups.some(group => group.id === selection.provider && group.models.some(model => model.id === selection.model)) === true
}

function matchesFrozenImages(files: readonly DraftImageFile[] | undefined, ids: readonly string[]): files is readonly DraftImageFile[] {
  return files !== undefined && files.length === ids.length && files.every((image, index) => image.id === ids[index])
}

const strings = () => copy(document.documentElement.lang.toLowerCase().startsWith('zh'))

// Core's Host registry reports changes, but only the authenticated Zen roster
// binds a presentation route (including legacy aliases) to a peer fingerprint.
interface WorkspaceTargets {
  subscribe(listener: () => void): () => void
  workspaceHost(hostId: string): HostRow | undefined
}

const noSubscription = () => () => {}

export function ZenWorkspaceAdder({ ctx, hostId, signal, renderTarget, renderFactorySlot, onAdded }: WorkspaceAdderProps & {
  ctx: ClientContext; hostId: string; signal: AbortSignal
}) {
  const targets = ctx.get('zenSessionTargets') as WorkspaceTargets | undefined
  const host = useSyncExternalStore(targets?.subscribe ?? noSubscription, () => targets?.workspaceHost(hostId))
  const available = !!host && !signal.aborted
  const [dialog, setDialog] = useState<{ signal: AbortSignal; actions: RemoteWorkspaceActions }>()
  const current = useRef<RemoteWorkspaceActions | undefined>(undefined)
  useLayoutEffect(() => {
    setDialog(undefined)
    return () => { current.current = undefined }
  }, [signal, available, targets])
  const open = () => {
    const actions = workspaceActions(hostId, () => !signal.aborted && current.current === actions && !!targets?.workspaceHost(hostId), onAdded)
    current.current = actions
    setDialog({ signal, actions })
  }
  return <>
    {renderTarget(available ? open : undefined)}
    {dialog?.signal === signal && available && <NativeRemoteWorkspaceDialog host={host.displayName} zh={strings().title === '新会话'}
      renderFactorySlot={renderFactorySlot} actions={dialog.actions} available onClose={() => { current.current = undefined; setDialog(undefined) }} />}
  </>
}

function workspaceActions(hostId: string, isCurrent: () => boolean, onAdded: (id: string, title: string) => void): RemoteWorkspaceActions {
  const request = <T,>(operation: WorkspaceHostOperation, signal?: AbortSignal) => {
    if (!isCurrent()) return Promise.reject(new HostRequestError('draft-changed'))
    return call<T>(HOST, operation, signal)
  }
  return {
    list: (path, signal) => request<RemoteDirectoryListing>({ operation: 'listDirectories', hostId, ...(path === undefined ? {} : { path }) }, signal),
    createDirectory: (path, name) => request<string>({ operation: 'createDirectory', hostId, path, name }),
    async add(path) {
      const { workspace } = await request<{ workspace: { workspaceId: string; title: string } }>({ operation: 'createWorkspace', hostId, path })
      if (isCurrent()) onAdded(workspace.workspaceId, workspace.title)
    },
  }
}

function mountSessionTargets(ctx: ClientContext, updateDraftHosts?: (rows: HostRow[] | undefined) => void) {
  const listeners = new Set<() => void>()
  let hosts: HostRow[] = []
  let disposed = false
  let request: { controller: AbortController; promise: Promise<void> } | undefined
  let refreshedAt = -Infinity

  function publish(rows: HostRow[] | undefined) {
    hosts = rows?.filter(row => row.state !== 'revoked' && row.state !== 'unpaired') ?? []
    updateDraftHosts?.(rows)
    for (const listener of [...listeners]) listener()
  }

  async function readHosts(signal: AbortSignal) {
    let rows: HostRow[] | undefined
    try {
      const response = await fetch(HOSTS, { signal, cache: 'no-store' })
      if (response.status === 404) rows = []
      else if (response.ok !== false) {
        const result = await response.json() as { ok: boolean; value?: HostRow[] }
        if (result.ok && Array.isArray(result.value) && result.value.every(row => typeof row?.hostId === 'string')) rows = result.value
      }
    } catch { /* A failed read withdraws the previous routes. */ }
    if (!signal.aborted) publish(rows)
  }

  function reloadHosts(): Promise<void> {
    if (disposed) return Promise.resolve()
    request?.controller.abort()
    const controller = new AbortController()
    const promise = readHosts(controller.signal).finally(() => {
      if (controller.signal.aborted) return
      request = undefined
      refreshedAt = Date.now()
    })
    request = { controller, promise }
    return promise
  }

  function refreshTargetHosts(): Promise<void> {
    return request?.promise ?? (Date.now() - refreshedAt < 1000 ? Promise.resolve() : reloadHosts())
  }

  const locateSessionTarget = (hostId: HostId, sessionId: string) => peerSessionTarget(hosts, hostId, sessionId)
  ctx.effect(() => {
    const unregister = ctx.provide('zenSessionTargets', {
      workspaceHost: (hostId: string) => hosts.find(row => row.hostId === hostId && row.state === 'online' && row.supportsWorkspaceAdd === true),
      locate: (composerId: string, sessionId: string) => locateSessionTarget(fromVirtual(composerId)?.serverId ?? 'local', sessionId),
      openAddress: (peerNodeId: string, nativeSessionId: string, peerFingerprint?: string) =>
        peerSessionOpenAddress(hosts, peerNodeId, nativeSessionId, peerFingerprint),
      subscribe(listener: () => void) {
        if (!disposed) listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      hostLabel(sessionId: string) {
        const hostId = fromVirtual(sessionId)?.serverId ?? 'local'
        return hosts.find(row => row.hostId === hostId)?.displayName ?? (hostId === 'local' ? strings().localHost : hostId)
      },
      refresh: refreshTargetHosts,
    })
    return () => {
      disposed = true
      request?.controller.abort()
      request = undefined
      hosts = []
      listeners.clear()
      unregister()
    }
  }, 'zen-remote: session target directory')
  if (!updateDraftHosts) {
    // The registry can arrive after uiWorkspace or be replaced independently.
    ctx.inject(['sessionHosts'], scope => {
      const { directory } = scope.get('sessionHosts') as { directory: Source<unknown> }
      scope.effect(() => directory.subscribe(() => {
        void reloadHosts()
        if (hosts.length) publish(undefined)
      }), 'zen-remote: session host changes')
    })
    void reloadHosts()
  }
  return { locateSessionTarget, refreshTargetHosts, reloadHosts }
}

export function mountNewConversation(ctx: ClientContext, nativeDesktopUi: boolean): ((workspaceId?: string) => boolean) | undefined {
  // The native allocator owns navigation and the first prompt on new Core versions.
  if (typeof (ctx.sessions as { allocateBlank?: unknown })?.allocateBlank === 'function') {
    mountSessionTargets(ctx)
    return
  }
  const availableStorage = browserDraftStorage()
  if (availableStorage === undefined) return
  const storage = availableStorage
  const desktop = nativeDesktopUi && isDesktopShell(window)
  const drafts = createDraftStore(storage)
  const draftImages = createDraftImageStore()
  const pendingImages = createPendingImageStorage()
  const imageFailures = new Map<string, DraftImageFailure>()
  const inFlight = new Set<string>()
  const imageRestores = new Set<string>()
  const resolvePolicy: ResolveDraftTitlePolicy = request => {
    try {
      const bail = (ctx as unknown as { bail?: (name: string, request: unknown) => unknown }).bail
      if (typeof bail !== 'function') return undefined
      const selected = bail.call(ctx, 'reference/search-policy', request)
      if (typeof selected !== 'object' || selected === null) return undefined
      const score = (selected as { score?: unknown }).score
      return typeof score === 'function' ? selected as DraftTitlePolicy : undefined
    } catch {
      ctx.logger?.warn?.('dsh-zen-remote: reference search policy failed; using literal draft title matching')
      return undefined
    }
  }
  let creationForbidden = false
  let legacyLastHost: HostId | undefined
  async function preference(): Promise<{ lastHost: string }> {
    try {
      const result = await call<{ lastHost: string }>(CREATE)
      legacyLastHost = result.lastHost
      return result
    } catch (error) {
      if (error instanceof HostRequestError && error.message === 'forbidden') {
        creationForbidden = true
        if (isOpen() && draftNavigation !== undefined) {
          active.set(false)
          workspace?.startSession?.()
        }
      }
      throw error
    }
  }
  const target = new DraftTarget({
    readLastHost: async () => (desktop ? readRecentTargets(storage)?.lastHost : undefined) ?? (await preference()).lastHost,
    saveLastHost: async () => {},
  })
  const directory = source<HostDirectorySnapshot>({ phase: 'pending' })
  const stopDirectory = target.registerHostDirectory(directory)
  const label = source('New conversation')
  const pendingKey = (hostId: string, workspaceId: string | undefined) => `dsh.zen.newConversation.submit.${draftKey(hostId, workspaceId)}`
  function readPending(hostId: string, workspaceId: string | undefined): StoredSubmission | null {
    try { return JSON.parse(storage.getItem(pendingKey(hostId, workspaceId)) ?? 'null') as StoredSubmission | null }
    catch { return null }
  }
  const enabled = source(false)
  const active = source(false)
  const workspace = ctx.get('uiWorkspace') as (Partial<NativeDraftNavigation> & {
    openSession(id: SessionId): void
    startSession(workspaceId?: string): void
  }) | undefined
  const navigation = typeof workspace?.registerNewSessionDraft === 'function' && typeof workspace.openSessionDraft === 'function'
    ? workspace as NativeDraftNavigation : undefined
  let draftNavigation: AbortSignal | undefined
  let panelGeneration = 0
  const lifetime = new AbortController()
  const mainSource = () => (ctx.get('uiSession') as {
    current?: { value?: { key?: SessionId }; subscribe?: (listener: () => void) => () => void }
  } | undefined)?.current
  const mainSession = () => {
    const current = mainSource()
    return current === undefined ? mainSessionIdOf(ctx.sessions.list.getSnapshot().byId) : current.value?.key
  }
  // A window can resume its unfinished composer without changing the profile's last successful target.
  type DraftOwner = { hostId: HostId; workspaceId: string | undefined }
  let unfinished: DraftOwner | { sessionId: SessionId } | undefined
  let restoreWorkspace: { hostId: HostId | undefined; legacy: boolean; workspaceId?: string } | undefined
  function hasDraft({ hostId, workspaceId }: DraftOwner): boolean {
    return drafts.read(hostId, workspaceId).trim() !== '' || draftImages.read(draftKey(hostId, workspaceId)).length > 0
  }
  function trackDraft({ hostId, workspaceId }: DraftOwner): void {
    if (!desktop) return
    const owner = { hostId, workspaceId }
    if (hasDraft(owner)) unfinished = owner
    else if (unfinished && 'hostId' in unfinished && unfinished.hostId === hostId && unfinished.workspaceId === workspaceId) unfinished = undefined
  }
  const editedHostDrafts = new Set<HostId>()
  let pendingLocal: AbortSignal | undefined
  let localBlank: SessionId | undefined
  let localInput: { id: SessionId; stop: () => void } | undefined

  function watchLocalDraft(id: SessionId | undefined): void {
    if (localInput?.id === id) return
    localInput?.stop()
    localInput = undefined
    if (id === undefined) return
    const scope = ctx.sessions.scope?.(id)
    if (scope === undefined) return
    type Input = { state: Source<{ draft: string; attachmentIds: readonly string[] }> }
    const conversation = scope.get('conversation') as { input?: { for?(ctx: ClientContext): Input } } | undefined
    const state = conversation?.input?.for?.(scope)?.state
    if (state === undefined) return
    const update = () => {
      const { draft, attachmentIds } = state.getSnapshot()
      if (draft.trim() !== '' || attachmentIds.length > 0) unfinished = { sessionId: id }
      else if (unfinished && 'sessionId' in unfinished && unfinished.sessionId === id) unfinished = undefined
    }
    localInput = { id, stop: state.subscribe(update) }
    update()
  }

  function observeLocalCreation() {
    if (!desktop) return
    const sessions = ctx.sessions.list.getSnapshot().byId
    if (localBlank !== undefined && sessions[localBlank]?.blank === false) {
      const created = localBlank
      const row = ctx.workspaces.list.getSnapshot().items.find(item =>
        fromVirtual(item.workspaceId) === undefined && item.sessionIds.includes(created))
      if (row !== undefined) {
        localBlank = undefined
        rememberTarget(storage, 'local', row.workspaceId)
      }
    }
    const current = mainSession()
    const blank = current !== undefined && fromVirtual(current) === undefined && sessions[current]?.blank === true ? current : undefined
    if (blank !== undefined) localBlank = blank
    watchLocalDraft(blank)
  }
  const isOpen = () => navigation === undefined
    ? ctx.layout.panelInfo.getSnapshot().activePanelId === NEW_CONVERSATION_PANEL_ID
    : draftNavigation?.aborted === false
  const openerRef: PickerProps['openerRef'] = { current: null }
  let nativePicker: HTMLSelectElement | null = null
  let view: ReturnType<typeof source<NewConversationView>>
  let hosts: HostRow[] = []
  let generation = -1
  let catalogRequest = 0
  let favoritesRequest = 0
  let catalog: Catalog | null = null
  let presetRequest = 0
  let presetRows: readonly Preset[] = []
  let chosenPreset: string | undefined
  let presetHost: string | undefined
  let permissionCatalog: PermissionCatalogRequest | undefined
  let permissionPreset: string | undefined
  let fileTargetGeneration = target.state.getSnapshot().generation
  let fileCandidatesRevision = 0
  let fileCandidatesScope = new AbortController()
  let favorites: Favorite[] = []
  let selection: ModelSelection | null = null
  let controlsRequest: ControlsRequest | undefined
  let controlsSelection: { key: string; workspaceId: string | undefined; value: DraftControlSelection } | undefined
  let catalogError: string | undefined
  let favoritesError: string | undefined
  let picker: ComponentType<PickerProps> | undefined
  let disposed = false
  const textRevision = new Map<string, number>()
  // A registration response can arrive ahead of the workspace/follow upsert.
  let addedWorkspace: { hostId: HostId; workspaceId: string; label: string } | undefined
  const model = () => selection ?? (catalog?.default != null && matches(catalog, catalog.default) ? catalog.default : null)
  const selectedPreset = () => chosenPreset ?? presetRows.find(row => row.isDefault)?.id

  function controlsTarget() {
    const current = model()
    const { hostId, workspaceId } = target.state.getSnapshot()
    if (current === null) return undefined
    const { provider, model: name } = current
    const agentPreset = selectedPreset()
    const key = JSON.stringify([hostId, agentPreset, provider, name])
    return { key, requestKey: JSON.stringify([key, workspaceId]), hostId, workspaceId, address: { provider, model: name, agentPreset, workspaceId } }
  }

  function reconcileControlSelection(controls: DraftModelControls | undefined): void {
    if (controlsSelection === undefined) return
    const { speed, contextWindow } = controlsSelection.value
    const keepSpeed = speed !== undefined && controls?.speed?.options.includes(speed)
    const keepWindow = contextWindow !== undefined && controls?.contextWindow?.options.includes(contextWindow)
    if ((speed === undefined || keepSpeed) && (contextWindow === undefined || keepWindow)) return
    // Drop withdrawn options from the editable draft only. Retries use the frozen request.
    const value = parseDraftControlSelection({ speed: keepSpeed ? speed : undefined, contextWindow: keepWindow ? contextWindow : undefined })
    controlsSelection = value === undefined ? undefined : { ...controlsSelection, value }
  }

  function loadModelControls(mode: 'ensure' | 'refresh' | 'invalidate' = 'ensure'): void {
    const current = controlsTarget()
    if (controlsSelection !== undefined) {
      if (current?.key !== controlsSelection.key || (controlsSelection.workspaceId !== undefined &&
        controlsSelection.workspaceId !== current.workspaceId)) controlsSelection = undefined
      else if (controlsSelection.workspaceId === undefined && current.workspaceId !== undefined) {
        // Adopt the no-Workspace choice once, like the initial draft target.
        controlsSelection = { ...controlsSelection, workspaceId: current.workspaceId }
      }
    }
    const active = current !== undefined && isOpen() && picker !== undefined &&
      (current.hostId === 'local' || hosts.some(host => host.hostId === current.hostId && host.state === 'online'))
    const previous = controlsRequest
    if (active && mode === 'ensure' && previous?.key === current.requestKey) return
    previous?.controller.abort()
    controlsRequest = undefined
    if (!active) return
    const controller = new AbortController()
    // Opening the picker refreshes the catalog. Keep the last controls on screen
    // only for that same target, never after the Host rejected a submission.
    const value = mode === 'refresh' && previous?.key === current.requestKey ? previous.value : undefined
    const request: ControlsRequest = { key: current.requestKey, controller, value }
    controlsRequest = request
    void call<unknown>(CREATE, { hostId: current.hostId, modelControls: current.address }, controller.signal)
      .then(parseDraftModelControls, () => undefined)
      .then(next => {
        if (disposed || controlsRequest !== request) return
        reconcileControlSelection(next)
        if (next === request.value) return
        request.value = next
        publish()
      })
  }

  function invalidateFileCandidates(): void {
    fileCandidatesScope.abort()
    fileCandidatesScope = new AbortController()
    fileCandidatesRevision++
  }

  function selectPermission(value: string | undefined): void {
    if (permissionPreset === value) return
    permissionPreset = value
    invalidateFileCandidates()
  }

  function loadPermissionCatalog(force = false): void {
    const { hostId, workspaceId, generation } = target.state.getSnapshot()
    const available = !disposed && isOpen() && hostId !== 'local' && workspaceId !== undefined
      && directory.getSnapshot().phase === 'ready'
      && hosts.some(host => host.hostId === hostId && host.state === 'online' && host.supportsCreateDraft === true)
    if (available && !force && permissionCatalog?.generation === generation) return
    permissionCatalog?.controller.abort()
    permissionCatalog = undefined
    if (!available) return
    const controller = new AbortController()
    const request: PermissionCatalogRequest = { generation, controller }
    permissionCatalog = request
    void call<{ options: readonly DraftPermissionOption[]; defaultPreset?: string }>(CREATE, {
      hostId, permissionCatalog: { workspaceId },
    }, controller.signal).then(result => {
      if (permissionCatalog !== request) return
      request.options = Array.isArray(result?.options) ? result.options : []
      request.defaultPreset = request.options.find(option => option.value === result?.defaultPreset)?.value
      invalidateFileCandidates()
      publish()
    }, error => {
      if (permissionCatalog !== request) return
      const code = error instanceof Error ? error.message : ''
      request.error = ['draft-permissions-unsupported', 'bad-request', 'unsupported', 'forbidden-method'].includes(code) ? 'unsupported' : 'unavailable'
      invalidateFileCandidates()
      publish()
    })
  }

  function effectivePermission(): string | undefined {
    return permissionPreset ?? permissionCatalog?.defaultPreset
  }

  function permissionState(preset: string | undefined): DraftPermissionState {
    const { hostId, workspaceId, generation } = target.state.getSnapshot()
    if (hostId === 'local') return 'ready'
    if (workspaceId === undefined) return 'workspace-required'
    if (hosts.some(host => host.hostId === hostId && host.state === 'online' && host.supportsCreateDraft !== true)) return 'unsupported'
    if (permissionCatalog?.generation !== generation) return 'unavailable'
    if (permissionCatalog.error !== undefined) return permissionCatalog.error
    if (permissionCatalog.options === undefined) return 'checking'
    return preset === undefined || permissionCatalog.options.some(option => option.value === preset) ? 'ready' : 'preset-unavailable'
  }

  type DraftWorkspace = NewConversationView['workspaces'][number]
  let remoteWorkspaceCatalog: { hostId: HostId; controller: AbortController; rows?: readonly DraftWorkspace[] } | undefined

  function clearRemoteWorkspaceCatalog(): void {
    remoteWorkspaceCatalog?.controller.abort()
    remoteWorkspaceCatalog = undefined
  }

  function loadRemoteWorkspaces(): void {
    if (disposed) return
    const { hostId } = target.state.getSnapshot()
    const available = isOpen() && hostId !== 'local'
      && hosts.some(host => host.hostId === hostId && host.state === 'online' && host.supportsCreateDraft === true)
      && !ctx.workspaces.list.getSnapshot().items.some(row => hostWorkspace(row.workspaceId).hostId === hostId)
    if (available && remoteWorkspaceCatalog?.hostId === hostId) return
    clearRemoteWorkspaceCatalog()
    if (!available) return
    const request: NonNullable<typeof remoteWorkspaceCatalog> = { hostId, controller: new AbortController() }
    remoteWorkspaceCatalog = request
    void call<readonly DraftWorkspace[]>(HOST, { operation: 'workspaces', hostId }, request.controller.signal).then(rows => {
      if (remoteWorkspaceCatalog !== request) return
      request.rows = rows
      if (!restoreSelectedWorkspace()) publish()
    }, () => {
      if (remoteWorkspaceCatalog !== request) return
      clearRemoteWorkspaceCatalog()
      publish()
    })
  }

  function closeDraftRequests(): void {
    clearRemoteWorkspaceCatalog()
    loadModelControls()
    loadPermissionCatalog()
    permissionPreset = undefined
    invalidateFileCandidates()
  }

  let completionCache: {
    generation: number
    workspaces: ReturnType<typeof ctx.workspaces.list.getSnapshot>
    sessions: ReturnType<typeof ctx.sessions.list.getSnapshot>
    rows: ReturnType<typeof draftCompletionSessions>
  } | undefined

  const snap = (): NewConversationView => {
    const state = target.state.getSnapshot()
    const words = strings()
    const key = draftKey(state.hostId, state.workspaceId)
    const images = draftImages.read(key)
    const pending = readPending(state.hostId, state.workspaceId)
    const controls = controlsTarget()
    const preset = selectedPreset()
    const capability = controls !== undefined && controlsRequest?.key === controls.requestKey ? controlsRequest.value : undefined
    const imageFailure = imageFailures.get(key)
    const workspaceSnapshot = ctx.workspaces.list.getSnapshot()
    const sessionSnapshot = ctx.sessions.list.getSnapshot()
    if (completionCache?.generation !== state.generation || completionCache.workspaces !== workspaceSnapshot || completionCache.sessions !== sessionSnapshot) {
      completionCache = {
        generation: state.generation, workspaces: workspaceSnapshot, sessions: sessionSnapshot,
        rows: draftCompletionSessions(state, workspaceSnapshot.items, sessionSnapshot, workspaceSnapshot.archivedSessionIds),
      }
    }
    const workspaces: NewConversationView['workspaces'][number][] = workspaceSnapshot.items.flatMap(row => {
      const ws = hostWorkspace(row.workspaceId)
      const hostName = hosts.find(host => host.hostId === ws.hostId)?.displayName
      const prefix = hostName === undefined ? undefined : `${hostName} · `
      const original = (row as { originalTitle?: string }).originalTitle
      const label = original ?? (prefix !== undefined && row.title.startsWith(prefix) ? row.title.slice(prefix.length) : row.title)
      return ws.hostId === state.hostId ? [{ workspaceId: ws.workspaceId, displayId: row.workspaceId, label, path: row.path }] : []
    })
    if (workspaces.length === 0 && remoteWorkspaceCatalog?.hostId === state.hostId) {
      workspaces.push(...remoteWorkspaceCatalog.rows ?? [])
    }
    if (addedWorkspace?.hostId === state.hostId && addedWorkspace.workspaceId === state.workspaceId) {
      const added = addedWorkspace
      if (workspaces.some(row => row.workspaceId === added.workspaceId)) addedWorkspace = undefined
      else workspaces.push({ workspaceId: added.workspaceId, label: added.label })
    }
    // Translate after resolving all sources, including the temporary creation row.
    // Keep raw titles in the catalogs so a locale change can re-render the draft.
    const defaultName = ctx.locale?.bind('common')('workspace.defaultName')
    const displayWorkspaces = !defaultName || defaultName === 'workspace.defaultName' ? workspaces
      : workspaces.map(row => ({ ...row, label: workspaceDisplayTitle(row.label, defaultName) }))
    const pickerNode = picker === undefined ? createElement('select', {
      'aria-label': words.ariaOpenModelPicker,
      ref: (node: HTMLSelectElement | null) => { nativePicker = node },
      value: model() === null ? '' : JSON.stringify([model()?.provider, model()?.model]),
      disabled: catalog === null,
      onChange: (event: { currentTarget: { value: string } }) => {
        const [provider, name] = JSON.parse(event.currentTarget.value) as [string, string]
        selection = { provider, model: name }
        publish()
      },
    }, createElement('option', { value: '', disabled: true }, catalogError ?? words.modelUnset),
    ...((catalog?.groups ?? []).map(group => createElement('optgroup', { key: group.id, label: group.name },
      ...group.models.map(row => createElement('option', { key: row.id, value: JSON.stringify([group.id, row.id]) }, row.name ?? row.id))))))
      : createElement(picker, {
        key: state.hostId, hostId: state.hostId, catalog, selection: model(), openerRef,
        onSelect: next => {
          if (target.state.getSnapshot().generation !== state.generation || selectedPreset() !== preset || !matches(catalog, next)) return
          selection = next
          publish()
        },
        ...(controls === undefined || capability === undefined ? {} : {
          modelControls: capability,
          ...(controlsSelection?.key === controls.key ? { modelControlSelection: controlsSelection.value } : {}),
          onSelectModelControl: (field: 'speed' | 'contextWindow', value: string | number) => {
            if (controlsRequest?.key !== controls.requestKey || controlsRequest.value !== capability ||
              controlsTarget()?.requestKey !== controls.requestKey) return
            const allowed = field === 'speed'
              ? capability.speed?.options.some(option => option === value)
              : capability.contextWindow?.options.some(option => option === value)
            if (!allowed) return
            const prior = controlsSelection?.key === controls.key ? controlsSelection.value : undefined
            const next = parseDraftControlSelection({ ...prior, [field]: value })
            if (next === undefined) return
            controlsSelection = { key: controls.key, workspaceId: controls.workspaceId, value: next }
            publish()
          },
        }),
        ...(state.hostId === 'local' ? {} : { favorites, setFavorite: (change: Favorite & { favorite: boolean }) => updateFavorite(state.hostId, state.catalogGeneration, change) }),
        ...(catalogError === undefined ? {} : { catalogError }), ...(favoritesError === undefined ? {} : { favoritesError }),
        onReload: () => { void loadCatalog() }, onReloadFavorites: () => { void loadFavorites() },
      })
    const roster = directory.getSnapshot()
    const host = hosts.find(row => row.hostId === state.hostId)
    const incompatible = host?.state === 'incompatible' || (host?.state === 'online' && host.supportsCreateDraft !== true)
    const zh = words.title === '新会话'
    const hostOffline = host?.state === 'connecting'
      ? (zh ? '正在连接所选 Host' : 'Connecting to the selected Host')
      : incompatible ? (zh ? '此 Host 的版本不支持新会话' : 'This Host version does not support new conversations')
        : words.hostOffline
    const presets = presetRows.map(row => ({
      id: row.id, label: row.name ?? modeNames[row.id]?.[zh ? 0 : 1] ?? row.id,
      ...(row.name === undefined ? {} : { name: row.name }),
      ...(row.description === undefined ? {} : { description: row.description }),
    }))
    return { target: state, directory: roster, directoryError: roster.phase === 'error' ? roster.message : undefined,
      workspaces: displayWorkspaces, canAddRemoteWorkspace: host?.state === 'online' && host.supportsWorkspaceAdd === true, presets, agentPreset: preset,
      ...drafts.readRecord(state.hostId, state.workspaceId), selection: model(), modelPicker: pickerNode,
      copy: { ...words, hostOffline },
      mainSessionId: mainSession(), images, completionSessions: completionCache.rows,
      ...(imageFailure === undefined ? {} : { imageFailure }),
      imageSubmitUnavailable: state.hostId !== 'local' && host?.state === 'online' && host.supportsCreateDraftImages !== true,
      permissionOptions: permissionCatalog?.options,
      permissionState: permissionState(pending === null ? effectivePermission() : pending.permissionPreset),
      permissionPreset: pending === null ? effectivePermission() : pending.permissionPreset,
      fileCandidatesRevision,
      pendingSubmission: pending !== null,
      pendingImages: pending?.imageIds !== undefined,
      submitting: inFlight.has(key) }
  }
  const publish = () => {
    if (disposed) return
    loadModelControls()
    loadPermissionCatalog()
    const current = snap()
    view.set(current)
    label.set(current.copy.title)
  }

  const { locateSessionTarget, refreshTargetHosts, reloadHosts } = mountSessionTargets(ctx, rows => {
    if (disposed) return
    if (rows === undefined) directory.set({ phase: 'error', message: strings().directoryFailed })
    else {
      const selectedHost = target.state.getSnapshot().hostId
      const wasOnline = hosts.some(row => row.hostId === selectedHost && row.state === 'online')
      hosts = rows
      directory.set({ phase: 'ready', hosts: rows.filter(row => row.hostId !== 'local').map(row => ({
        hostId: row.hostId, label: row.displayName,
        status: row.state === 'revoked' || row.state === 'unpaired' ? 'unpaired' : row.state === 'online' && row.supportsCreateDraft === true ? 'paired' : 'offline',
        ...(row.supportsDraftSessionReferences === true ? { supportsDraftSessionReferences: true as const } : {}),
      })) })
      loadRemoteWorkspaces()
      if (!wasOnline && rows.some(row => row.hostId === selectedHost && row.state === 'online')) {
        if (selectedHost === target.state.getSnapshot().hostId) {
          void loadCatalog()
          void loadFavorites()
          void loadPresets()
        }
      }
    }
    publish()
  })

  let lastMentionRefresh = -Infinity

  async function loadCatalog() {
    const request = ++catalogRequest
    const { hostId } = target.state.getSnapshot()
    try {
      const remote = ctx.get('remote') as { models?: { catalog(): Promise<{ ok: boolean; value: Catalog }> } } | undefined
      const result = hostId === 'local' ? await remote?.models?.catalog() : { ok: true, value: await call<Catalog>(HOST, { operation: 'modelCatalog', hostId }) }
      if (!result?.ok) throw new Error('model-catalog-unavailable')
      if (disposed || request !== catalogRequest) return
      catalog = hostId !== 'local' ? result.value : { ...result.value, groups: result.value.groups.filter(group => fromVirtual(group.id) === undefined) }
      if (selection !== null && !matches(catalog, selection)) selection = null
      catalogError = undefined
      loadModelControls('refresh')
    } catch (error) {
      if (disposed || request !== catalogRequest) return
      catalog = null
      catalogError = error instanceof Error ? error.message : 'model-catalog-unavailable'
    }
    publish()
  }

  async function loadPresets() {
    const request = ++presetRequest
    const { hostId } = target.state.getSnapshot()
    try {
      const remote = ctx.get('remote') as { agentPresets?: { list(): Promise<{ ok: boolean; value?: { presets: Preset[] } }> } } | undefined
      const result = hostId === 'local' ? await remote?.agentPresets?.list() : {
        ok: true, value: await call<{ presets: Preset[] }>(HOST, { operation: 'agentPresets', hostId }),
      }
      if (disposed || request !== presetRequest) return
      if (!result?.ok || result.value === undefined) return
      presetRows = result.value.presets.filter(row => !row.broken && fromVirtual(row.id) === undefined)
      if (!presetRows.some(row => row.id === chosenPreset)) chosenPreset = undefined
      publish()
    } catch { /* The target Host can still choose its default preset. */ }
  }

  async function loadFavorites() {
    const request = ++favoritesRequest
    const { hostId } = target.state.getSnapshot()
    if (hostId === 'local' || picker === undefined) return
    try {
      const result = await call<{ favorites: Favorite[] }>(HOST, { operation: 'getFavorites', hostId })
      if (disposed || request !== favoritesRequest) return
      favorites = result.favorites
      favoritesError = undefined
    } catch (error) {
      if (disposed || request !== favoritesRequest) return
      favoritesError = error instanceof Error ? error.message : 'favorites-unavailable'
    }
    publish()
  }

  async function updateFavorite(hostId: string, activeGeneration: number, change: Favorite & { favorite: boolean }) {
    if (target.state.getSnapshot().catalogGeneration !== activeGeneration) return
    await call<{ favorites: Favorite[] }>(HOST, { operation: 'setFavorite', hostId, ...change })
    if (target.state.getSnapshot().catalogGeneration === activeGeneration) await loadFavorites()
  }

  function restorePendingImages() {
    const { hostId, workspaceId } = target.state.getSnapshot()
    const key = draftKey(hostId, workspaceId)
    const pending = readPending(hostId, workspaceId)
    const imageIds = pending?.imageIds
    if (pending === null || imageIds === undefined || draftImages.read(key).length > 0 || imageRestores.has(key)) return
    imageRestores.add(key)
    void pendingImages.read(pending.creationRequestId).then(files => {
      if (disposed || readPending(hostId, workspaceId)?.creationRequestId !== pending.creationRequestId) return
      if (!matchesFrozenImages(files, imageIds) || !draftImages.restore(key, files)) imageFailures.set(key, 'preview')
      else if (imageFailures.get(key) === 'preview') imageFailures.delete(key)
      publish()
    }).catch(() => {
      if (disposed || readPending(hostId, workspaceId)?.creationRequestId !== pending.creationRequestId) return
      imageFailures.set(key, 'preview')
      publish()
    }).finally(() => { imageRestores.delete(key) })
  }

  function restoreSelectedWorkspace(): boolean {
    const intent = restoreWorkspace
    if (intent === undefined || !isOpen()) return false
    const state = target.state.getSnapshot()
    const recent = readRecentTargets(storage)
    const preferredHost = intent.hostId ?? recent?.lastHost ?? legacyLastHost ?? 'local'
    if (state.phase !== 'ready' || preferredHost !== state.hostId) return false
    if (state.hostId === 'local') {
      startNativeLocal()
      return true
    }
    const snapshot = ctx.workspaces.list.getSnapshot()
    const rows = snapshot.items.filter(row => hostWorkspace(row.workspaceId).hostId === state.hostId)
    let id = intent.workspaceId ?? recent?.workspaces[state.hostId]
    if (id === undefined && intent.legacy && recent === undefined) {
      const { byId } = ctx.sessions.list.getSnapshot()
      let latest = Number.NEGATIVE_INFINITY
      for (const row of rows) {
        for (const sessionId of row.sessionIds) {
          const session = byId[sessionId]
          if (session === undefined || session.blank || snapshot.archivedSessionIds.includes(sessionId)
            || session.updatedAt <= latest) continue
          latest = session.updatedAt
          id = hostWorkspace(row.workspaceId).workspaceId
        }
      }
    }
    const available = rows.length > 0
      ? rows.some(row => hostWorkspace(row.workspaceId).workspaceId === id)
      : remoteWorkspaceCatalog?.hostId === state.hostId && remoteWorkspaceCatalog.rows?.some(row => row.workspaceId === id)
    if (id === undefined || !available) return false
    restoreWorkspace = undefined
    const hostDraft = draftKey(state.hostId, undefined)
    if (editedHostDrafts.has(state.hostId) && (drafts.read(state.hostId, undefined) !== '' || draftImages.read(hostDraft).length > 0)) return false
    target.selectWorkspace(id, false)
    return true
  }

  function targetChanged() {
    loadRemoteWorkspaces()
    if (restoreSelectedWorkspace()) return
    const state = target.state.getSnapshot()
    if (state.generation !== fileTargetGeneration) {
      fileTargetGeneration = state.generation
      if (state.hostId !== presetHost) permissionPreset = undefined
      invalidateFileCandidates()
    }
    if (state.hostId !== presetHost) {
      presetHost = state.hostId
      presetRows = []
      chosenPreset = undefined
      void loadPresets()
    }
    if (state.catalogGeneration !== generation) {
      generation = state.catalogGeneration
      catalog = null; selection = null; favorites = []; catalogError = undefined; favoritesError = undefined
      void loadCatalog(); void loadFavorites()
    }
    restorePendingImages()
    publish()
  }

  function selectWorkspace(id: string, expected?: { hostId: HostId; generation: number }) {
    const current = target.state.getSnapshot()
    if (expected !== undefined && (!isOpen() || current.hostId !== expected.hostId || current.generation !== expected.generation)) return
    restoreWorkspace = undefined
    if (current.workspaceId === undefined && drafts.read(current.hostId, id) === ''
      && draftImages.read(draftKey(current.hostId, id)).length === 0 && readPending(current.hostId, id) === null) {
      drafts.adoptHostDraft(current.hostId, id)
      draftImages.adopt(current.hostId, id)
    }
    target.selectWorkspace(id)
    trackDraft(target.state.getSnapshot())
  }

  function remoteWorkspace(hostId: HostId, generation: number): RemoteWorkspaceActions {
    const navigationAtOpen = draftNavigation
    const isCurrent = () => !disposed && isOpen() && draftNavigation === navigationAtOpen &&
      target.state.getSnapshot().generation === generation && target.state.getSnapshot().hostId === hostId
    return workspaceActions(hostId, isCurrent, (workspaceId, label) => {
      addedWorkspace = { hostId, workspaceId, label }
      selectWorkspace(workspaceId)
    })
  }

  async function openCreatedSession(
    id: SessionId, hostId: HostId, isCurrent: () => boolean, signal?: AbortSignal,
  ): Promise<SubmitResult> {
    const accepted = { ok: true } as const
    if (!isCurrent()) return accepted
    const zh = strings().title === '新会话'
    const unavailable = { ...accepted, navigationMessage: zh
      ? '首条消息已发送，暂时无法自动打开会话。会话出现在侧栏后，可从侧栏打开。'
      : 'Your first message was sent. Open the conversation from the sidebar when it appears.' }
    if ((fromVirtual(id)?.serverId ?? 'local') !== hostId || workspace === undefined) return unavailable
    const { sessions, layout } = ctx
    const isKnown = () => {
      const binding = sessions.binding?.(id)
      return binding === undefined ? Object.hasOwn(sessions.list.getSnapshot().byId, id)
        : !binding.session.getSnapshot().removed
    }
    if (!isKnown()) {
      let finish!: () => void
      const ready = new Promise<void>(resolve => { finish = resolve })
      const check = () => {
        if (!isCurrent() || isKnown()) finish()
      }
      const stopList = sessions.list.subscribe(check)
      const stopTarget = target.state.subscribe(check)
      const stopPanel = signal === undefined ? layout.panelInfo.subscribe(check) : undefined
      signal?.addEventListener('abort', finish, { once: true })
      lifetime.signal.addEventListener('abort', finish, { once: true })
      const timer = window.setTimeout(finish, SESSION_OPEN_TIMEOUT_MS)
      try {
        check()
        // The receipt and list events travel separately. A read-only catalog
        // refresh can supply the row while the event stream is catching up.
        void Promise.resolve().then(() => {
          if (isCurrent() && !isKnown()) return sessions.refresh?.()
        }).catch(() => {})
        await ready
      } finally {
        stopList()
        stopTarget()
        stopPanel?.()
        signal?.removeEventListener('abort', finish)
        lifetime.signal.removeEventListener('abort', finish)
        window.clearTimeout(timer)
      }
    }
    if (!isCurrent()) return accepted
    if (!isKnown()) return unavailable
    try { workspace.openSession(id) } catch { return unavailable }
    return accepted
  }

  async function submit(input: SubmitInput): Promise<SubmitResult> {
    const current = target.state.getSnapshot()
    const submittedFrom = draftNavigation
    const submittedPanel = panelGeneration
    const isCurrent = () => !disposed && isOpen() && submittedFrom === draftNavigation && submittedPanel === panelGeneration
      && input.generation === target.state.getSnapshot().generation
    const { hostId, workspaceId } = current
    const words = strings()
    const zh = words.title === '新会话'
    if (input.generation !== current.generation || (input.hostId !== undefined && input.hostId !== hostId)
      || (input.workspaceId !== undefined && input.workspaceId !== workspaceId)) {
      return { ok: false as const, message: zh ? '草稿目标已变更' : 'The draft target changed' }
    }
    if (workspaceId === undefined) return { ok: false as const, message: words.pickWorkspaceFirst }
    const host = hosts.find(row => row.hostId === hostId)
    if (hostId !== 'local' && (host?.state !== 'online' || host.supportsCreateDraft !== true)) {
      return { ok: false as const, message: words.hostOffline }
    }
    const key = draftKey(hostId, workspaceId)
    if (inFlight.has(key)) return { ok: false as const, message: words.submitting }
    const storageKey = pendingKey(hostId, workspaceId)
    const existing = readPending(hostId, workspaceId)
    const requestedPermission = existing === null ? effectivePermission() : existing.permissionPreset
    const authority = permissionState(requestedPermission)
    if (requestedPermission !== undefined && authority !== 'ready') {
      return { ok: false as const, message: draftPermissionMessage(authority, zh) }
    }
    if (input.resume && existing === null) return { ok: false as const, message: words.writeFirstMessage }
    const text = existing?.text ?? input.text ?? drafts.read(hostId, workspaceId)
    const sessionCommand = existing === null ? bareSessionOnlyCommand(text) : undefined
    if (sessionCommand !== undefined) return { ok: false as const, message: zh
      ? `请打开会话后再使用 /${sessionCommand}。`
      : `Open a session before using /${sessionCommand}.` }
    const staged = input.selection ?? model()
    if (existing === null && (staged === null || !matches(catalog, staged))) {
      return { ok: false as const, message: words.pickModelFirst }
    }
    const currentImages = draftImages.read(key)
    const hasImages = existing === null ? currentImages.length > 0 : existing.imageIds !== undefined
    const imagesUnavailable = existing?.imageIds === undefined ? words.imagesUnavailable
      : (zh ? '请恢复支持首条消息附图的 Host 版本，再重试上次提交。'
        : 'Restore a Host version that supports images in the first message, then retry the previous submission.')
    if (hasImages && hostId !== 'local' && host?.supportsCreateDraftImages !== true) {
      return { ok: false as const, message: imagesUnavailable }
    }
    const revision = textRevision.get(key) ?? 0
    const controls = controlsTarget()
    const stagedControls = controlsSelection
    const modelControls = controls !== undefined && stagedControls?.key === controls.key &&
      staged?.provider === controls.address.provider && staged.model === controls.address.model ? stagedControls.value : undefined
    const preset = modelControls === undefined ? chosenPreset : selectedPreset()
    const frozen: StoredSubmission = existing ?? {
      workspaceId, text, model: staged,
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(preset === undefined ? {} : { agentPreset: preset }),
      ...(requestedPermission === undefined ? {} : { permissionPreset: requestedPermission }),
      ...(modelControls === undefined ? {} : { modelControls }),
      ...(currentImages.length === 0 ? {} : { imageIds: currentImages.map(image => image.id) }),
      creationRequestId: crypto.randomUUID(), requestId: crypto.randomUUID(),
    }
    const { imageIds, ...request } = frozen
    const stored = JSON.stringify(frozen)
    const releasePending = () => {
      if (readPending(hostId, workspaceId)?.creationRequestId !== frozen.creationRequestId) return
      storage.removeItem(storageKey)
      if (imageIds !== undefined) void pendingImages.remove(frozen.creationRequestId).catch(() => {})
    }
    inFlight.add(key)
    try {
      publish()
      let images: DraftImagePart[] | undefined
      if (imageIds !== undefined) {
        let files: readonly DraftImageFile[] | undefined
        try {
          files = draftImages.matches(key, imageIds)
            ? currentImages.map(({ id, name, mediaType, file }) => ({ id, name, mediaType, file }))
            : await pendingImages.read(frozen.creationRequestId)
          if (!matchesFrozenImages(files, imageIds)) {
            // A missing record cannot be reconstructed. Leave the current draft intact and never send it with the old IDs.
            releasePending()
            imageFailures.delete(key)
            return { ok: false as const, message: zh
              ? '浏览器中已找不到上次提交的图片。请先检查会话列表，再决定是否重新添加图片发送。'
              : 'The previous submission’s images are missing from the browser. Check the session list before attaching the images and sending again.' }
          }
          images = await Promise.all(files.map(encodeDraftImage))
          if (existing === null) await pendingImages.write(frozen.creationRequestId, files)
          else if (!disposed && draftImages.read(key).length === 0) draftImages.restore(key, files)
        } catch {
          return { ok: false as const, message: zh ? '浏览器无法读取或保存此次提交的图片' : 'The browser could not read or save the images for this submission' }
        }
      }
      const latest = readPending(hostId, workspaceId)
      if (existing === null) {
        if (latest !== null) {
          if (imageIds !== undefined) void pendingImages.remove(frozen.creationRequestId).catch(() => {})
          return { ok: false as const, message: words.retrySubmission }
        }
        try { storage.setItem(storageKey, stored) } catch (error) {
          if (imageIds !== undefined) void pendingImages.remove(frozen.creationRequestId).catch(() => {})
          throw error
        }
      } else if (latest?.creationRequestId !== frozen.creationRequestId) {
        // Another tab may have finished this request while its images were being encoded.
        return { ok: false as const, message: zh ? '上次提交的状态已更新，请检查会话列表。' : 'The previous submission changed. Check the session list.' }
      }
      const result = await call<{ sessionId: SessionId; preferenceSaved: boolean }>(CREATE, {
        hostId, request: { ...request, ...(images === undefined ? {} : { images }) },
      })
      if (desktop) rememberTarget(storage, hostId, frozen.workspaceId)
      if (readPending(hostId, workspaceId)?.creationRequestId === frozen.creationRequestId) {
        if ((textRevision.get(key) ?? 0) === revision && drafts.read(hostId, workspaceId) === frozen.text) drafts.clear(hostId, workspaceId)
        if (imageIds !== undefined) {
          draftImages.clearSent(key, imageIds)
          imageFailures.delete(key)
        }
      }
      releasePending()
      if (controlsSelection === stagedControls && frozen.modelControls !== undefined) controlsSelection = undefined
      return await openCreatedSession(result.sessionId, hostId, isCurrent, submittedFrom)
    } catch (error) {
      const code = error instanceof Error ? error.message : 'create-failed'
      if (error instanceof HostRequestError) {
        if (code === 'draft-model-no-images' || code === 'draft-image-invalid') {
          releasePending()
          const message = code === 'draft-model-no-images'
            ? (zh ? '所选模型不支持图片。请选择支持图片的模型后再发送。' : 'The selected model does not support images. Choose a model that accepts images and send again.')
            : (zh ? '所选 Host 拒绝了图片。请移除或更换图片后再发送。' : 'The selected Host rejected an image. Remove or replace the image and send again.')
          return { ok: false as const, message }
        }
        if (existing === null && rejectedBeforeCreation.has(code)) releasePending()
        if (code === 'first-prompt-unsupported') return { ok: false as const, message: zh
          ? '所选 Host 的 DSH Core 不支持提交首条消息。请升级该 Host 的 DSH Core 后重试。'
          : 'This Host cannot accept the first message. Upgrade DSH Core on the selected Host and retry.' }
        if (code === 'draft-permission-denied' || code === 'draft-permissions-unsupported') {
          const rejected = existing === null && code === 'draft-permissions-unsupported'
          if (isCurrent()) {
            loadPermissionCatalog(true)
            invalidateFileCandidates()
            publish()
          }
          const message = rejected
            ? (zh ? '所选 Host 无法应用该权限。请选择该 Host 支持的权限后再发送。' : 'This Host could not apply the selected permission. Choose a preset supported by this Host before sending again.')
            : (zh ? '上次提交的权限当前不可用。请在所选 Host 恢复该权限后重试。' : 'Restore the permission from the previous submission on this Host, then retry.')
          return { ok: false as const, message }
        }
        if (code === 'draft-permission-changed') return { ok: false as const, message: zh
          ? '保留会话的权限已变更。请在所选 Host 恢复上次提交的权限后重试。'
          : 'The reserved session’s permission changed. Restore the permission from the previous submission on this Host, then retry.' }
        if (code === 'draft-reference-not-shared' || code === 'not-shared') {
          const message = existing === null && code === 'draft-reference-not-shared'
            ? (zh ? '草稿引用了未共享的会话。请移除该引用后重试。'
              : 'A referenced session is no longer shared. Remove that reference and try again.')
            : (zh ? '上次提交引用的会话未共享。请在所选 Host 重新共享该会话后重试。'
              : 'A session cited in the previous submission is no longer shared. Share it again on the selected Host before retrying.')
          return { ok: false as const, message }
        }
        if (code === 'draft-model-controls-unsupported' || (code === 'draft-model-controls-rejected' && existing === null)) {
          if (isCurrent() && controls !== undefined && controlsTarget()?.requestKey === controls.requestKey &&
            frozen.model?.provider === controls.address.provider && frozen.model.model === controls.address.model &&
            frozen.agentPreset === controls.address.agentPreset) {
            if (existing === null && controlsSelection === stagedControls) controlsSelection = undefined
            loadModelControls('invalidate')
          }
          if (code === 'draft-model-controls-unsupported') return { ok: false as const, message: zh
            ? '所选 Host 当前不支持随首条消息应用模型控件。'
            : 'This Host cannot apply model controls with the first message.' }
          return { ok: false as const, message: zh
            ? '所选 Host 的模型控件已变更，请重新选择窗口和速度后发送。'
            : 'Model controls changed on this Host. Review the window and speed settings, then send again.' }
        }
        if (code === 'draft-model-controls-invalid') return { ok: false as const, message: zh
          ? '会话的模型设置已变更。请在所选 Host 恢复上次提交的窗口和速度后重试。'
          : 'The session’s model controls changed. Restore the previous window and speed on this Host and retry.' }
        if (code === 'draft-model-controls-unavailable') return { ok: false as const, message: zh
          ? '所选 Host 无法确认会话的模型设置。请检查 Magpie 是否可用后重试。'
          : 'This Host could not confirm the session’s model controls. Check that Magpie is available and retry.' }
        if (code === 'draft-images-unsupported') {
          // A retry can reach this branch after the Host loses image support.
          // Release the frozen request so the visible images become removable,
          // matching the recovery message returned to the user.
          releasePending()
          if (existing?.imageIds !== undefined) return { ok: false as const, message: zh
            ? '所选 Host 不支持首条消息附图。请先检查会话列表。若上次未创建会话，可移除图片后重新发送。'
            : 'This Host cannot send images in the first message. Check the session list first. If no session was created, remove the images and send again.' }
          return { ok: false as const, message: words.imagesUnavailable }
        }
      }
      return { ok: false as const, message: code }
    } finally {
      inFlight.delete(key)
      publish()
    }
  }

  function selectDraftHost(hostId: HostId): void {
    if (!hostSelectable(directory.getSnapshot(), hostId)) return
    restoreWorkspace = desktop ? { hostId, legacy: false } : undefined
    target.selectHost(hostId)
    restoreSelectedWorkspace()
  }

  function open(workspaceId?: string, hostId?: HostId, resume?: DraftOwner): boolean {
    if (creationForbidden || (navigation === undefined && !enabled.getSnapshot())) return false
    editedHostDrafts.clear()
    if (resume !== undefined) {
      restoreWorkspace = resume.workspaceId === undefined ? undefined : {
        hostId: resume.hostId, workspaceId: resume.workspaceId, legacy: false,
      }
      target.selectHost(resume.hostId)
    } else if (hostId !== undefined) {
      if (!hostSelectable(directory.getSnapshot(), hostId)) return false
      selectDraftHost(hostId)
    } else if (workspaceId === undefined) {
      restoreWorkspace = desktop ? { hostId: undefined, legacy: true } : undefined
      target.resetToPreferredHost()
    } else {
      const item = hostWorkspace(workspaceId)
      if (item.hostId !== 'local' && !hosts.some(host => host.hostId === item.hostId && host.supportsCreateDraft === true)) return false
      if (!hostSelectable(directory.getSnapshot(), item.hostId)) return false
      restoreWorkspace = undefined
      target.selectHost(item.hostId)
      target.selectWorkspace(item.workspaceId)
    }
    if (navigation === undefined) ctx.layout.selectPanel(NEW_CONVERSATION_PANEL_ID)
    else {
      const signal = navigation.openSessionDraft()
      draftNavigation = signal
      signal.addEventListener('abort', () => { active.set(false); closeDraftRequests() }, { once: true })
      active.set(true)
      restoreSelectedWorkspace()
      restorePendingImages()
      publish()
      void reloadHosts(); void loadCatalog(); void loadFavorites(); void loadPresets()
    }
    return true
  }

  const hasRemoteWorkspace = () => ctx.workspaces.list.getSnapshot().items.some(row => fromVirtual(row.workspaceId) !== undefined)
  function nativeLocalTarget(): string | undefined {
    const { items } = ctx.workspaces.list.getSnapshot()
    const { byId } = ctx.sessions.list.getSnapshot()
    const remembered = desktop ? readRecentTargets(storage)?.workspaces.local : undefined
    return remembered === undefined ? nativeLocalWorkspace(items, byId, mainSession())
      : items.find(item => item.workspaceId === remembered)?.workspaceId
  }
  function startNativeLocal(): void {
    restoreWorkspace = undefined
    pendingLocal = undefined
    const workspaceId = nativeLocalTarget()
    if (workspaceId !== undefined) workspace?.startSession(workspaceId)
    else if (!desktop) navigation?.openSessionDraft()
    else {
      active.set(false)
      pendingLocal = navigation?.openSessionDraft()
    }
  }
  function restoreNativeLocal(): void {
    if (pendingLocal?.aborted !== false || ctx.workspaces.list.getSnapshot().phase === 'pending') return
    const workspaceId = nativeLocalTarget()
    if (workspaceId === undefined) return
    pendingLocal = undefined
    workspace?.startSession(workspaceId)
  }
  const openFromNativeAction = (workspaceId?: string): boolean => {
    if (!nativeDesktopUi) return open(workspaceId)
    if (workspaceId !== undefined) return fromVirtual(workspaceId) !== undefined && open(workspaceId)
    if (desktop) {
      if (unfinished && 'sessionId' in unfinished) {
        const { sessionId } = unfinished
        const row = ctx.workspaces.list.getSnapshot().items.find(item =>
          fromVirtual(item.workspaceId) === undefined && item.sessionIds.includes(sessionId))
        if (row && ctx.sessions.list.getSnapshot().byId[sessionId]?.blank) {
          workspace?.startSession(row.workspaceId)
          return true
        }
      }
      if (unfinished && 'hostId' in unfinished && !creationForbidden && hasDraft(unfinished)
        && hostSelectable(directory.getSnapshot(), unfinished.hostId)) return open(undefined, undefined, unfinished)
      const preferredHost = readRecentTargets(storage)?.lastHost ?? legacyLastHost
      if (preferredHost !== 'local' && !creationForbidden) return open()
      startNativeLocal()
      return true
    }
    if (!hasRemoteWorkspace()) return false
    startNativeLocal()
    return true
  }
  const selectNativeOrDraftHost = (hostId: HostId, select: () => void): void => {
    if (nativeDesktopUi && navigation !== undefined && hostId === 'local') startNativeLocal()
    else select()
  }

  view = source(snap())
  registerNewConversation(ctx, NewConversationPanel, NewConversationTrigger, {
    view, label, enabled, onBeforeOpen: () => target.resetToPreferredHost(),
    ...(navigation === undefined ? {} : {
      native: { navigation, active, open: openFromNativeAction, target: NativeDraftTarget, composer: NativeDraftComposer },
    }),
    actions: {
    onSelectHost: hostId => selectNativeOrDraftHost(hostId, () => selectDraftHost(hostId)),
    onOpenHostDraft: (hostId, workspaceId) => selectNativeOrDraftHost(hostId, () => {
      if (workspaceId === undefined) open(undefined, hostId)
      else if (hostWorkspace(workspaceId).hostId === hostId && ctx.workspaces.list.getSnapshot().items.some(row => row.workspaceId === workspaceId)) open(workspaceId)
    }),
    onSelectWorkspace: selectWorkspace,
    remoteWorkspace,
    onSelectPreset: id => {
      if (!presetRows.some(row => row.id === id)) return
      if (selectedPreset() !== id && selection !== null) selection = { provider: selection.provider, model: selection.model }
      chosenPreset = id
      publish()
    },
    onSelectPermission: (value, generation) => {
      const current = target.state.getSnapshot()
      if (disposed || !isOpen() || current.hostId === 'local' || current.generation !== generation
        || (value !== undefined && permissionState(value) !== 'ready')
        || inFlight.has(draftKey(current.hostId, current.workspaceId)) || readPending(current.hostId, current.workspaceId) !== null) return
      selectPermission(value)
      publish()
    },
    onTextChange: (text, expectedGeneration, expectedText, fileReferences, expectedFileCandidatesRevision) => {
      const current = target.state.getSnapshot()
      const previous = drafts.readRecord(current.hostId, current.workspaceId)
      if (disposed || (expectedGeneration !== undefined && (!isOpen() || current.generation !== expectedGeneration))
        || (expectedText !== undefined && previous.text !== expectedText)
        || (expectedFileCandidatesRevision !== undefined && expectedFileCandidatesRevision !== fileCandidatesRevision)) return false
      const key = draftKey(current.hostId, current.workspaceId)
      textRevision.set(key, (textRevision.get(key) ?? 0) + 1)
      if (desktop && current.workspaceId === undefined) editedHostDrafts.add(current.hostId)
      drafts.write(current.hostId, current.workspaceId, text, fileReferences ?? updateDraftFileReferences(previous.fileReferences, previous.text, text))
      trackDraft(current)
      publish()
      return true
    },
    async loadSkillCandidates(generation, preset, signal) {
      const requested = target.state.getSnapshot()
      const navigationAtRequest = draftNavigation
      const choice = chosenPreset
      const isCurrent = () => !disposed && isOpen() && draftNavigation === navigationAtRequest
        && target.state.getSnapshot().generation === generation
        && target.state.getSnapshot().catalogGeneration === requested.catalogGeneration
        && (chosenPreset ?? presetRows.find(row => row.isDefault)?.id) === preset
      if (!isCurrent()) return []
      const candidates = await call<readonly DraftSkillCandidate[]>(CREATE, {
        hostId: requested.hostId,
        skillCandidates: {
          ...(requested.workspaceId === undefined ? {} : { workspaceId: requested.workspaceId }),
          ...(choice === undefined ? {} : { agentPreset: choice }),
        },
      }, signal)
      signal.throwIfAborted()
      return isCurrent() ? candidates : []
    },
    refreshSessionCandidates() {
      // Keep rendering the subscribed catalog while the user edits or reopens a mention.
      const now = Date.now()
      if (now >= lastMentionRefresh && now - lastMentionRefresh < 30_000 &&
        directory.getSnapshot().phase === 'ready' && ctx.sessions.list.getSnapshot().phase === 'ready') return
      lastMentionRefresh = now
      void Promise.allSettled([refreshTargetHosts(), ctx.sessions.refresh()])
    },
    resolvePolicy,
    locateSessionTarget,
    async loadFileCandidates(generation, query, signal, expectedRevision) {
      const requested = target.state.getSnapshot()
      if (disposed || !isOpen() || requested.generation !== generation || requested.workspaceId === undefined
        || (expectedRevision !== undefined && expectedRevision !== fileCandidatesRevision)) return []
      const preset = effectivePermission()
      if (preset !== undefined && permissionState(preset) !== 'ready') return []
      const requestSignal = AbortSignal.any([signal, fileCandidatesScope.signal])
      requestSignal.throwIfAborted()
      const candidates = await call<readonly DraftFileCandidate[]>(CREATE, {
        hostId: requested.hostId,
        fileCandidates: { workspaceId: requested.workspaceId, query, ...(preset === undefined ? {} : { permissionPreset: preset }) },
      }, requestSignal)
      requestSignal.throwIfAborted()
      return candidates
    },
    onPasteImages: (generation, files) => {
      const current = target.state.getSnapshot()
      if (disposed || !isOpen() || current.generation !== generation) return
      const key = draftKey(current.hostId, current.workspaceId)
      if (inFlight.has(key) || readPending(current.hostId, current.workspaceId) !== null) return
      const failure = draftImages.add(current, generation, files)
      if (desktop && current.workspaceId === undefined) editedHostDrafts.add(current.hostId)
      if (failure === undefined) imageFailures.delete(key)
      else imageFailures.set(key, failure)
      if (failure === undefined) trackDraft(current)
      publish()
    },
    onRemoveImage: (generation, id) => {
      const current = target.state.getSnapshot()
      if (disposed || !isOpen() || current.generation !== generation) return
      const key = draftKey(current.hostId, current.workspaceId)
      if (inFlight.has(key) || readPending(current.hostId, current.workspaceId)?.imageIds !== undefined) return
      draftImages.remove(current, generation, id)
      trackDraft(current)
      imageFailures.delete(key)
      publish()
    },
    onRetryDirectory: () => { loadPermissionCatalog(true); void reloadHosts(); void loadCatalog(); void loadFavorites(); void loadPresets() },
    onOpenModelPicker: () => {
      if (openerRef.current !== null) openerRef.current()
      else if (nativePicker !== null) {
        nativePicker.focus()
        try { nativePicker.showPicker?.() } catch { /* Focus supports browsers without a picker API. */ }
      }
    },
    onSubmit: submit,
  } })
  ctx.inject(['contextMenus'], scope => {
    const menus = scope.get('contextMenus') as { register(contribution: {
      id: string; target: 'workspace'; order: number;
      resolve(item: { workspaceId: string }): readonly { id: string; label: string; run(): void }[]
    }): () => void }
    scope.effect(() => menus.register({
      id: 'zen-remote.new-conversation', target: 'workspace', order: 70,
      resolve: item => {
        const selected = hostWorkspace(item.workspaceId)
        if (!enabled.getSnapshot() || (selected.hostId !== 'local' && !hosts.some(host => host.hostId === selected.hostId && host.supportsCreateDraft === true))) return []
        return [{ id: 'new', label: strings().title, run() {
          if (nativeDesktopUi && selected.hostId === 'local') workspace?.startSession(item.workspaceId)
          else open(item.workspaceId)
        } }]
      },
    }))
  })
  ctx.inject(['t3ModelPicker'], scope => {
    scope.effect(() => {
      picker = (scope.get('t3ModelPicker') as { DraftPicker: ComponentType<PickerProps> }).DraftPicker
      publish(); void loadFavorites()
      return () => { picker = undefined; publish() }
    })
  })
  ctx.effect(() => {
    const stopLocale = ctx.locale?.subscribe(publish)
    const stopTarget = target.state.subscribe(targetChanged)
    const catalogChanged = () => {
      observeLocalCreation()
      restoreNativeLocal()
      if (!restoreSelectedWorkspace()) publish()
    }
    const stopSessions = ctx.sessions.list.subscribe(catalogChanged)
    const stopWorkspaces = ctx.workspaces.list.subscribe(() => { loadRemoteWorkspaces(); catalogChanged() })
    const stopMain = desktop ? mainSource()?.subscribe?.(observeLocalCreation) : undefined
    observeLocalCreation()
    const stopPanel = ctx.layout.panelInfo.subscribe(() => {
      if (navigation !== undefined) return
      if (!isOpen()) { panelGeneration++; closeDraftRequests(); return }
      restorePendingImages()
      publish()
      void reloadHosts(); void loadCatalog(); void loadFavorites(); void loadPresets()
    })
    const interval = window.setInterval(() => {
      if (isOpen() || (mainSession() !== undefined && directory.getSnapshot().phase === 'error')) void reloadHosts()
    }, 5000)
    void preference().then(() => { if (!disposed) enabled.set(true) }, () => {})
    void reloadHosts()
    return () => {
      disposed = true
      lifetime.abort()
      clearRemoteWorkspaceCatalog()
      controlsRequest?.controller.abort()
      permissionCatalog?.controller.abort()
      permissionCatalog = undefined
      fileCandidatesScope.abort()
      window.clearInterval(interval)
      localInput?.stop()
      stopLocale?.()
      stopTarget(); stopSessions(); stopWorkspaces(); stopMain?.(); stopPanel(); stopDirectory(); target.dispose(); draftImages.dispose()
    }
  })
  return open
}
