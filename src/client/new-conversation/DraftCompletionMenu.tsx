import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import {
  IconChevronRightOutlineRegular, IconDataOutlineRegular, IconPaperclipOutlineRegular, IconSkillOutlineRegular, MenuSurface, ReferenceIconRegular,
  relativeTime, useAnchoredMaxHeight,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  detectDraftCompletion, draftFileReference, replaceDraftFileReferences, formatDraftFileMention, formatDraftSessionMention, matchDraftCompletionSessions,
  replaceDraftCompletion, replaceDraftSkill, SESSION_ONLY_COMMANDS, type DraftCompletionToken, type DraftFileCandidate,
} from './completion.ts'
import type { NewConversationPanelActions, NewConversationView } from './NewConversationPanel.tsx'
import type { DraftSkillCandidate } from '../../client-data/draft-skills.ts'
import { draftSessionReferenceAvailability } from './completion-sessions.ts'
import { formatSessionTarget } from './session-target.ts'
import type { DraftEditorHandle } from './register.ts'
import { LOCAL_HOST } from './target.ts'

const copy = (zh: boolean) => zh ? {
  model: '模型', modelDescription: '选择新会话使用的模型', commands: '命令', suggestions: '补全建议',
  files: '文件与文件夹', sessions: '会话', drill: '进入文件夹', loading: '正在搜索文件…',
  chooseWorkspace: '选择工作区后即可搜索文件。', fileError: '无法搜索所选工作区的文件。', empty: '没有匹配的引用。',
  remotePathEmpty: '没有匹配的路径。可浏览范围由所选工作区和 Host 授权决定。',
  offline: '主机离线，恢复连接后可搜索文件。',
  remoteSessions: '发送首条消息后，可在远程会话中引用已共享的会话。',
  remoteSessionsOffline: 'Host 恢复连接后可搜索已共享的会话。',
  remoteReferencesOffline: 'Host 恢复连接后可搜索文件和已共享的会话。',
  add: '添加', openFiles: '文件', fileDescription: '选择 PNG、JPG、WebP 或 GIF',
  noCommands: '没有匹配的指令。', noSessions: '没有匹配的本机会话。', noSharedSessions: '没有匹配的共享会话。',
  conversationOnly: '打开会话后可用', skillsUnavailable: '无法读取所选 Host 的技能。',
  userSkills: '用户全局技能', projectSkills: '项目技能', skillLoading: '正在读取技能…',
} : {
  model: 'Model', modelDescription: 'Choose a model for the new session', commands: 'Commands', suggestions: 'Completion suggestions',
  files: 'Files & folders', sessions: 'Sessions', drill: 'Open folder', loading: 'Searching files…',
  chooseWorkspace: 'Choose a workspace to search its files.', fileError: 'Could not search files in this workspace.', empty: 'No matching references.',
  remotePathEmpty: 'No matching paths. Browsing is limited to the selected workspace and paths authorized by the Host.',
  offline: 'The host is offline. File search will resume when it reconnects.',
  remoteSessions: 'After sending the first message, you can cite shared sessions in the remote conversation.',
  remoteSessionsOffline: 'Shared session search will resume when the host reconnects.',
  remoteReferencesOffline: 'File and shared session search will resume when the host reconnects.',
  add: 'Add', openFiles: 'File', fileDescription: 'Choose PNG, JPG, WebP, or GIF',
  noCommands: 'No matching commands.', noSessions: 'No matching local sessions.', noSharedSessions: 'No matching shared sessions.',
  conversationOnly: 'Available in an open session', skillsUnavailable: 'Could not load skills for the selected Host.',
  userSkills: 'User Global skills', projectSkills: 'Project skills', skillLoading: 'Loading skills…',
}

type CompletionCopy = ReturnType<typeof copy>

type Row = {
  readonly id: string
  readonly section: 'add' | 'commands' | 'files' | 'sessions' | 'userSkills' | 'projectSkills'
  readonly label: string
  readonly description?: string
} & (
  | { readonly kind: 'model' }
  | { readonly kind: 'attach' }
  | { readonly kind: 'skill'; readonly name: string }
  | { readonly kind: 'file' | 'folder' | 'session'; readonly mention: string; readonly drill?: string; readonly browseOnly?: true }
  | { readonly kind: 'session-target'; readonly sessionId: string }
)

interface EditorSnapshot {
  readonly text: string
  readonly caret: number
  readonly generation: number
  readonly catalogGeneration: number
}

interface FileRequest { readonly snapshot: EditorSnapshot }

interface FileResult {
  readonly request: FileRequest
  readonly rows: readonly DraftFileCandidate[] | null
}

function sameEditor(left: EditorSnapshot | null, right: EditorSnapshot): boolean {
  return left !== null && left.text === right.text && left.caret === right.caret
    && left.generation === right.generation && left.catalogGeneration === right.catalogGeneration
}

function fileRows(rows: readonly DraftFileCandidate[], token: DraftCompletionToken): Row[] {
  return rows.flatMap((candidate): Row[] => {
    const mention = formatDraftFileMention(candidate, token.quoted)
    if (mention === undefined) return []
    const slash = candidate.path.lastIndexOf('/')
    const directory = candidate.kind === 'directory'
    const drill = directory ? formatDraftFileMention(candidate, token.quoted, true) : undefined
    return [{
      id: `${candidate.kind}:${candidate.path}`, section: 'files', kind: directory ? 'folder' : 'file',
      label: candidate.path.slice(slash + 1) + (directory ? '/' : ''),
      ...(slash < 0 ? {} : { description: candidate.path.slice(0, slash) }), mention,
      ...(drill === undefined ? {} : { drill }),
      ...(candidate.browseOnly === true ? { browseOnly: true } : {}),
    }]
  })
}

function sessionAge(at: number | undefined, zh: boolean): string | undefined {
  if (at === undefined) return undefined
  const { n, unit } = relativeTime(at, Date.now())
  if (unit === 'now') return zh ? '刚刚' : 'now'
  const units = zh
    ? { minutes: '分钟', hours: '小时', days: '天', months: '个月', years: '年' }
    : { minutes: 'min', hours: 'h', days: 'd', months: 'mo', years: 'y' }
  return `${n}${units[unit]}`
}

export function useDraftCompletion(
  view: NewConversationView, actions: NewConversationPanelActions, editor: RefObject<DraftEditorHandle | null>, disabled: boolean,
  legacy: boolean, skillRows: readonly DraftSkillCandidate[] | null | undefined, pickImages?: () => void,
) {
  const { target, text } = view
  const { generation, catalogGeneration } = target
  const zh = view.copy.title === '新会话'
  const words = copy(zh)
  const id = useId()
  const composing = useRef(false)
  const pickedWithEnter = useRef(false)
  const [launcher, setLauncher] = useState<EditorSnapshot | null>(null)
  const [snapshot, setSnapshot] = useState<EditorSnapshot | null>(null)
  const [dismissed, setDismissed] = useState<EditorSnapshot | null>(null)
  const [highlight, setHighlight] = useState<{ request: EditorSnapshot; id: string } | null>(null)
  const [result, setResult] = useState<FileResult | null>(null)
  const [restore, setRestore] = useState<(EditorSnapshot & { readonly keepOpen: boolean }) | null>(null)
  const launched = !disabled && launcher?.text === text && launcher.generation === generation
    && launcher.catalogGeneration === catalogGeneration ? launcher : null
  const active = launched ?? (!disabled && snapshot !== dismissed && snapshot?.text === text
    && snapshot.generation === generation && snapshot.catalogGeneration === catalogGeneration ? snapshot : null)
  const token: DraftCompletionToken | null = launched !== null
    ? { trigger: '/', query: '', quoted: false, position: launched.text.slice(0, launched.caret).trim() === '' ? 'leading' : 'inline',
      span: { start: launched.caret, end: launched.caret } }
    : active === null ? null : detectDraftCompletion(active.text, active.caret, view.fileReferences)
  const query = token?.query ?? ''
  const online = target.hostId === LOCAL_HOST || (view.directory.phase === 'ready'
    && view.directory.hosts.find(host => host.hostId === target.hostId)?.status === 'paired')
  const fileActive = token?.trigger === '@' && target.workspaceId !== undefined && online ? active : null
  const { fileCandidatesRevision } = view
  const fileRequest = useMemo<FileRequest | null>(() => fileActive === null ? null : { snapshot: fileActive }, [fileActive, fileCandidatesRevision])
  const currentFiles = result?.request === fileRequest ? result?.rows : undefined
  const skillActive = online && (launched === null || target.workspaceId !== undefined)
  const { loadFileCandidates, refreshSessionCandidates } = actions
  const sessionActive = token?.trigger === '@' && !token.quoted && query !== '~' && !/[\\/]/u.test(query)
  useEffect(() => {
    if (sessionActive) refreshSessionCandidates()
  }, [sessionActive, generation, refreshSessionCandidates])

  useEffect(() => {
    if (fileRequest === null) return
    const controller = new AbortController()
    const fetchFiles = async () => {
      try {
        const rows = await loadFileCandidates(fileRequest.snapshot.generation, query, controller.signal, fileCandidatesRevision)
        if (!controller.signal.aborted) setResult({ request: fileRequest, rows })
      } catch {
        if (!controller.signal.aborted) setResult({ request: fileRequest, rows: null })
      }
    }
    const timer = setTimeout(() => { void fetchFiles() }, 120)
    return () => { clearTimeout(timer); controller.abort() }
  }, [fileRequest, loadFileCandidates, query, fileCandidatesRevision])

  useLayoutEffect(() => {
    if (disabled) setSnapshot(null)
    setLauncher(null)
  }, [disabled, generation, catalogGeneration])

  useLayoutEffect(() => {
    if (restore === null) return
    setRestore(null)
    const handle = editor.current
    const live = handle?.read()
    if (disabled || restore.text !== text || restore.generation !== generation || restore.catalogGeneration !== catalogGeneration
      || live?.focused !== true || live.text !== restore.text) return
    handle?.select(restore.caret)
    setSnapshot(restore)
    setDismissed(restore.keepOpen ? null : restore)
  }, [restore, text, generation, catalogGeneration, disabled, editor])

  const slashActions = [
    ...(pickImages === undefined ? [] : [{ name: 'file', label: words.openFiles, description: words.fileDescription, kind: 'attach', section: 'add' } as const]),
    { name: 'model', label: words.model, description: words.modelDescription, kind: 'model', section: 'commands' },
  ] as const
  const slashRows = (value: string) => rankByName(slashActions, value)
  const sessionCommands = token?.trigger === '/' ? rankByName(SESSION_ONLY_COMMANDS.map(command => ({
    name: command.name, label: 'alias' in command ? command.alias : command.name,
  })), query) : []
  const rows: Row[] = []
  const statuses: string[] = []
  if (token?.trigger === '/') {
    rows.push(...slashRows(query).map(row => ({ ...row, id: row.name })))
    if (sessionCommands.length > 0) statuses.push(`${words.conversationOnly} · ${sessionCommands.map(row => `/${zh && query !== '' && row.label.includes(query) ? row.label : row.name}`).join(' · ')}`)
    if (!skillActive) {
      if (!online) statuses.push(words.skillsUnavailable)
    } else if (skillRows === null) statuses.push(words.skillsUnavailable)
    else if (skillRows === undefined) statuses.push(words.skillLoading)
    else {
      const ranked = rankByName(skillRows, query)
      for (const scope of ['user', 'project'] as const) {
        for (const skill of ranked.filter(row => row.scope === scope).slice(0, 50)) {
          rows.push({ id: `skill:${skill.name}`, kind: 'skill', section: scope === 'user' ? 'userSkills' : 'projectSkills',
            name: skill.name, label: `/${skill.name}` })
        }
      }
      if (rows.length === 0 && sessionCommands.length === 0) statuses.push(words.noCommands)
    }
  } else if (token?.trigger === '@') {
    const availability = sessionActive ? draftSessionReferenceAvailability(view.directory, target.hostId) : undefined
    if (target.workspaceId === undefined) statuses.push(words.chooseWorkspace)
    else if (!online) statuses.push(availability === 'offline' ? words.remoteReferencesOffline : words.offline)
    else if (currentFiles === null) statuses.push(words.fileError)
    else if (currentFiles === undefined) statuses.push(words.loading)
    else rows.push(...fileRows(currentFiles, token))

    if (availability === 'unsupported') statuses.push(words.remoteSessions)
    if (availability === 'offline' && target.workspaceId === undefined) statuses.push(words.remoteSessionsOffline)
    if (availability !== undefined) {
      const hosts = view.directory.phase === 'ready' ? view.directory.hosts : undefined
      const matchingSessions = matchDraftCompletionSessions(view.completionSessions.filter(session => {
        const hostId = session.hostId ?? LOCAL_HOST
        if (hostId === target.hostId) return availability === 'available'
        return hostId === LOCAL_HOST || hosts === undefined || hosts.some(host => host.hostId === hostId && host.status !== 'unpaired')
      }), query)
      if (availability === 'available' && target.workspaceId === undefined && matchingSessions.length === 0) {
        statuses.push(target.hostId === LOCAL_HOST ? words.noSessions : words.noSharedSessions)
      }
      for (const session of matchingSessions) {
        const hostId = session.hostId ?? LOCAL_HOST
        const foreign = hostId !== target.hostId
        const host = foreign ? hostId === LOCAL_HOST ? view.copy.localHost : hosts?.find(row => row.hostId === hostId)?.label ?? hostId : undefined
        const age = sessionAge(session.updatedAt, zh)
        const cwd = foreign || target.workspaceId === undefined ? session.cwd : undefined
        const description = [host, cwd, age].filter(Boolean).join(' · ')
        const row = { id: `session:${session.id}`, section: 'sessions' as const, label: session.label,
          ...(description === '' ? {} : { description }) }
        rows.push(foreign ? { ...row, kind: 'session-target', sessionId: session.id }
          : { ...row, kind: 'session', mention: formatDraftSessionMention(session) })
      }
    }
    if (rows.length === 0 && statuses.length === 0) {
      const remotePath = target.hostId !== LOCAL_HOST && (query.startsWith('/') || query === '~' || query.startsWith('~/'))
      statuses.push(remotePath ? words.remotePathEmpty : words.empty)
    }
  }

  const exactQuery = query.toLowerCase()
  const exact = token?.trigger === '/' && exactQuery !== ''
    ? rows.find(row => row.id === exactQuery || (row.kind === 'skill' && row.name === exactQuery)) : undefined
  const activeRow = highlight?.request === active ? rows.find(row => row.id === highlight.id) : exact ?? rows[0]
  const activeIndex = activeRow === undefined ? -1 : rows.indexOf(activeRow)
  useLayoutEffect(() => {
    if (sessionActive && active !== null && activeRow !== undefined && highlight?.request !== active) {
      setHighlight({ request: active, id: activeRow.id })
    }
  }, [active, activeRow, highlight, sessionActive])
  const readCaret = (): void => {
    const live = editor.current?.read()
    if (disabled || composing.current || live?.focused !== true || live.start === null || live.start !== live.end) {
      setSnapshot(null)
      return
    }
    const next = { text: live.text, caret: live.start, generation, catalogGeneration }
    setSnapshot(previous => sameEditor(previous, next) ? previous : next)
  }
  const toggleCommandMenu = (): void => {
    if (disabled) return
    if (launched !== null) { setLauncher(null); setDismissed(snapshot); return }
    const handle = editor.current
    if (handle === null) return
    handle.focus()
    const live = handle.read()
    // A selection belongs to the user. A menu action inserts at its end.
    const caret = live.end ?? live.text.length
    handle.select(caret)
    setLauncher({ text: live.text, caret, generation, catalogGeneration })
    setHighlight(null)
  }
  const pick = (row: Row, drill: boolean): boolean => {
    const live = editor.current?.read()
    if (active === null || token === null || composing.current || live?.focused !== true
      || live.text !== active.text || live.start !== active.caret || live.end !== active.caret) return false
    const descent = row.kind === 'folder' && (drill || row.browseOnly === true) ? row.drill : undefined
    const action = row.kind === 'attach' || row.kind === 'model'
    const next = row.kind === 'skill'
      ? replaceDraftSkill(active.text, token, row.name)
      : replaceDraftCompletion(active.text, token, action ? '' : row.kind === 'session-target'
        ? formatSessionTarget(row.label, actions.locateSessionTarget(target.hostId, row.sessionId))
        : descent ?? row.mention, !action && descent === undefined)
    const { start, end } = token.span
    const files = row.kind === 'skill' ? undefined : replaceDraftFileReferences(view.fileReferences ?? [], start, end, next.caret - start)
    if (files !== undefined && descent === undefined && (row.kind === 'file' || row.kind === 'folder')) {
      files.push(draftFileReference(start, row.label, row.mention, row.kind))
      files.sort((a, b) => a.offset - b.offset)
    }
    const fileRevision = row.kind === 'file' || row.kind === 'folder' ? fileCandidatesRevision : undefined
    // Toolbar commands such as File and Model do not rewrite the draft.
    if (!(launched !== null && action) && !actions.onTextChange(next.text, active.generation, active.text, files, fileRevision)) return false
    setLauncher(null)
    setDismissed(snapshot ?? active)
    setRestore({ ...next, generation, catalogGeneration, keepOpen: descent !== undefined })
    if (row.kind === 'model') actions.onOpenModelPicker()
    if (row.kind === 'attach') pickImages?.()
    return true
  }
  const select = (row: Row): void => {
    if (active !== null) setHighlight({ request: active, id: row.id })
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): boolean => {
    if (event.key === 'Enter') {
      // Holding the key that settled a row must not send on its next repeat.
      if (event.repeat && pickedWithEnter.current) return true
      pickedWithEnter.current = false
    }
    if (event.altKey || event.metaKey || event.ctrlKey) return false
    if (event.key === 'Escape' && active !== null && token !== null) {
      setLauncher(null)
      setDismissed(snapshot ?? active)
      return true
    }
    if (disabled || event.shiftKey) return false
    if ((event.key === 'Enter' || event.key === 'Tab') && token?.trigger === '/' && query !== '' &&
      skillActive && skillRows === undefined && exact === undefined && highlight?.request !== active) return true
    if (event.key === 'Enter') {
      if (activeRow !== undefined && pick(activeRow, false)) {
        pickedWithEnter.current = true
        return true
      }
      const current = editor.current?.read()
      // Selection can change before React paints the menu. Keep a live completion
      // from falling through to first send even if its row has not rendered yet.
      if (activeRow !== undefined) return true
      if (current === undefined || current.start === null || current.start !== current.end) return false
      const live = { text: current.text, caret: current.start, generation, catalogGeneration }
      if (sameEditor(dismissed, live)) return false
      const liveToken = detectDraftCompletion(live.text, live.caret, view.fileReferences)
      return liveToken?.trigger === '@' || (liveToken?.trigger === '/' && (slashRows(liveToken.query).length > 0 || (skillActive && skillRows === undefined)))
    }
    if (active === null || token === null) return false
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (rows.length === 0) return false
      const offset = event.key === 'ArrowDown' ? 1 : -1
      const row = activeIndex < 0 ? rows[offset === 1 ? 0 : rows.length - 1]
        : rows[(activeIndex + offset + rows.length) % rows.length]
      if (row !== undefined) select(row)
      return true
    }
    return event.key === 'Tab' && activeRow !== undefined && pick(activeRow, true)
  }

  const open = token !== null
  return {
    readCaret,
    toggleCommandMenu,
    commandMenuOpen: launched !== null,
    onKeyDown,
    onBlur: () => { composing.current = false; pickedWithEnter.current = false; setSnapshot(null); setLauncher(null) },
    onCompositionStart: () => { composing.current = true; setSnapshot(null); setLauncher(null) },
    onCompositionEnd: () => { composing.current = false; readCaret() },
    listId: open ? id : undefined,
    activeId: open && activeIndex >= 0 ? optionId(id, activeIndex) : undefined,
    menu: open ? <DraftCompletionMenu id={id} rows={rows} activeIndex={activeIndex} statuses={statuses}
      words={words} anchorSignal={view} legacy={legacy} onPick={pick} onHighlight={select} /> : null,
  }
}

function optionId(id: string, index: number): string { return `${id}-${index}` }

function DraftCompletionMenu({ id, rows, activeIndex, statuses, words, anchorSignal, legacy, onPick, onHighlight }: {
  id: string
  rows: readonly Row[]
  activeIndex: number
  statuses: readonly string[]
  words: CompletionCopy
  anchorSignal: unknown
  legacy: boolean
  onPick: (row: Row, drill: boolean) => boolean
  onHighlight: (row: Row) => void
}) {
  const surface = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const aboveHeight = useAnchoredMaxHeight(surface, 400, anchorSignal, 84)
  const [belowHeight, setBelowHeight] = useState(400)
  useLayoutEffect(() => {
    const el = surface.current
    const panel = el?.closest('.zr-newc')
    if (!legacy || el === null || el === undefined || panel === null || panel === undefined) return
    const fit = () => setBelowHeight(Math.min(400, Math.max(0, panel.getBoundingClientRect().bottom - el.getBoundingClientRect().top - 8)))
    fit()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit)
    observer?.observe(panel)
    window.addEventListener('resize', fit)
    return () => { observer?.disconnect(); window.removeEventListener('resize', fit) }
  }, [legacy, anchorSignal])
  const maxHeight = legacy ? belowHeight : aboveHeight
  const activeId = activeIndex < 0 ? undefined : rows[activeIndex]?.id
  useLayoutEffect(() => {
    const list = viewport.current
    const option = list?.querySelector('[aria-selected="true"]')
    if (list === null || option === undefined || option === null) return
    const bounds = list.getBoundingClientRect()
    const row = option.getBoundingClientRect()
    if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom
    else if (row.top < bounds.top) list.scrollTop -= bounds.top - row.top
  }, [activeId, activeIndex, maxHeight])

  return (
    <MenuSurface ref={surface} className="zr-newc-completion" style={{ maxHeight }}
      data-placement={legacy ? 'below' : 'above'} data-zen-remote="new-conversation-completion">
      <div className="zr-newc-completionScroll" ref={viewport}>
        <div id={id} role="listbox" aria-label={words.suggestions}>
          {rows.map((row, index) => (
            <div key={row.id} role="presentation">
              {row.section !== rows[index - 1]?.section && (
                <div className="zr-newc-completionCaption" role="presentation">{words[row.section]}</div>
              )}
              <div className="zr-newc-completionLine">
                <button type="button" tabIndex={-1} role="option" aria-selected={index === activeIndex}
                  id={optionId(id, index)} className="zr-newc-completionOption"
                  onMouseDown={event => { event.preventDefault() }}
                  onMouseMove={index === activeIndex ? undefined : () => { onHighlight(row) }}
                  onClick={() => { onPick(row, false) }}>
                  {row.kind === 'model' ? <IconDataOutlineRegular size={14} /> : row.kind === 'attach' ? <IconPaperclipOutlineRegular size={14} /> : row.kind === 'skill' ? <IconSkillOutlineRegular size={14} /> : <ReferenceIconRegular kind={row.kind === 'session-target' ? 'session' : row.kind} size={14} />}
                  <span className="zr-newc-completionLabel" title={row.label}>{row.label}</span>
                  {(row.kind === 'model' || row.kind === 'attach') && <span className="zr-newc-completionAlias">{row.kind === 'model' ? '/model' : '/file'}</span>}
                  {row.description !== undefined && <span className="zr-newc-completionDetail" title={row.description}>{row.description}</span>}
                </button>
                {row.kind === 'folder' && row.drill !== undefined && <button type="button" tabIndex={-1}
                  className="zr-newc-completionDrill" aria-label={`${words.drill} ${row.label}`} title={words.drill}
                  onMouseDown={event => { event.preventDefault() }} onClick={() => { onPick(row, true) }}>
                  <kbd aria-hidden>Tab</kbd><IconChevronRightOutlineRegular size={12} />
                </button>}
              </div>
            </div>
          ))}
        </div>
        {statuses.length > 0 && <div role="status" className="zr-newc-completionCaption">
          {statuses.map(status => <div key={status}>{status}</div>)}
        </div>}
      </div>
    </MenuSurface>
  )
}

// DSH 0.2.2 exports the native ranker. Later UI packages moved it out of primitives.
function rankByName<T extends { readonly name: string; readonly label?: string }>(items: readonly T[], query: string): readonly T[] {
  const native = (primitives as { rankByName?: (items: readonly T[], query: string) => readonly T[] }).rankByName
  if (native) return native(items, query)
  const needle = query.trim().toLowerCase()
  if (!needle) return items
  const rank = (item: T) => Math.min(...[item.name, item.label ?? ''].map(text => {
    const index = text.toLowerCase().indexOf(needle)
    return index < 0 ? Infinity : index
  }))
  return items.filter(item => Number.isFinite(rank(item))).sort((a, b) => rank(a) - rank(b))
}
