import { useEffect, useState } from 'react'
import {
  IconChevronDownOutlineRegular, Menu, PermissionIconAutoReviewRegular, PermissionIconFullAccessRegular,
  PermissionIconReadOnlyRegular, PermissionIconWorkspaceWriteRegular, RiskConfirmation, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'

export interface DraftPermissionOption {
  readonly value: string
  readonly name: string
  readonly description?: string
}

export type DraftPermissionState = 'workspace-required' | 'checking' | 'ready' | 'not-granted' | 'unsupported' | 'unavailable'

export function draftPermissionMessage(state: DraftPermissionState, zh: boolean): string {
  switch (state) {
    case 'workspace-required': return zh ? '选择工作区后核对权限。' : 'Choose a workspace to check permissions.'
    case 'checking': return zh ? '正在核对 Host 授权…' : 'Checking Host grants…'
    case 'not-granted': return zh ? '请让 Host 所有者在 zen-remote-draft-permission-grants.json 中为此设备和工作区授权，然后重新核对。' : 'Ask the Host owner to grant the preset to this device and workspace in zen-remote-draft-permission-grants.json, then check again.'
    case 'unsupported': return zh ? '此 Host 版本不支持选择权限。请更新 Zen Remote，或明确选择 Host 默认权限。' : 'This Host version cannot apply a selected preset. Update Zen Remote or choose Host default.'
    case 'unavailable': return zh ? '暂时无法核对 Host 授权。请确认 Host 在线，然后重新核对。' : 'Host grants could not be checked. Confirm the Host is online, then check again.'
    case 'ready': return zh ? 'Host 已授权所选权限。' : 'The Host grants the selected preset.'
  }
}

const FULL_ACCESS = 'danger-full-access'
const glyphs = new Map([
  ['read-only', PermissionIconReadOnlyRegular], ['workspace-write', PermissionIconWorkspaceWriteRegular],
  [FULL_ACCESS, PermissionIconFullAccessRegular], ['auto', PermissionIconAutoReviewRegular],
])

export function DraftPermissionPicker({ options, value, hostName, disabled, zh, onSelect, state, onRefresh }: {
  options: readonly DraftPermissionOption[]
  state: DraftPermissionState
  onRefresh?: (() => void) | undefined
  value: string | undefined
  hostName: string
  disabled: boolean
  zh: boolean
  onSelect: (value: string | undefined) => void
}) {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const canConfirm = !disabled
  const known = new Set(['read-only', 'workspace-write', FULL_ACCESS, ...(value === undefined ? [] : [value])])
  const modes: readonly DraftPermissionOption[] = [...options, ...[...known]
    .filter(name => !options.some(option => option.value === name)).map(name => ({ value: name, name }))]
  useEffect(() => {
    if (disabled) setOpen(false)
    if (canConfirm) return
    setConfirming(false)
    setAcknowledged(false)
  }, [canConfirm, disabled])

  // Numeric menu IDs leave the protocol's permission values opaque, including custom names.
  const defaultId = 'host-default'
  const defaultLabel = zh ? 'Host 默认权限' : 'Host default'
  const label = (option: DraftPermissionOption) => {
    switch (option.value) {
      case 'read-only': return option.name === option.value || option.name === 'Read Only' ? (zh ? '仅可查看' : 'Read Only') : option.name
      case 'workspace-write': return option.name === option.value || option.name === 'Workspace Write' ? (zh ? '工作区内修改' : 'Workspace Write') : option.name
      case FULL_ACCESS: return option.name === option.value || option.name === 'Full access' ? (zh ? '完全访问' : 'Full access') : option.name
      default: return option.name
    }
  }
  const index = modes.findIndex(option => option.value === value)
  const selected = modes[index]
  const currentLabel = selected === undefined ? defaultLabel : label(selected)
  const Icon = selected === undefined ? undefined : glyphs.get(selected.value)
  const items: MenuEntry[] = [{ id: defaultId, label: defaultLabel }, ...modes.map((option, i) => {
    const OptionIcon = glyphs.get(option.value)
    return {
      id: String(i),
      label: <span title={option.description}>{label(option)}{!options.some(granted => granted.value === option.value) &&
        <small className="zr-newc-permissionStatus"> {zh ? '· 待授权' : '· Needs grant'}</small>}</span>,
      ...(OptionIcon === undefined ? {} : { icon: <OptionIcon /> }),
    }
  })]
  const refreshId = 'refresh-grants'
  const canRefresh = onRefresh !== undefined && (state === 'not-granted' || state === 'unavailable' || state === 'unsupported')
  const refreshLabel = zh ? '重新核对授权' : 'Check grants again'
  const status = draftPermissionMessage(state, zh)
  const closeConfirmation = () => {
    setConfirming(false)
    setAcknowledged(false)
  }
  return <div className="zr-newc-permissionGroup">
    <Menu open={open && !disabled} items={items} selectedId={index < 0 ? defaultId : String(index)}
      {...(canRefresh ? { footer: [{ id: refreshId, label: <span>{refreshLabel}<br />
        <small className="zr-newc-permissionStatus">{status}</small></span> }] } : {})}
      onClose={() => setOpen(false)} side="top" portal
      onSelect={id => {
        setOpen(false)
        if (disabled) return
        if (id === refreshId) { onRefresh?.(); return }
        const next = id === defaultId ? undefined : modes[Number(id)]?.value
        if (next === value) return
        if (next === FULL_ACCESS) setConfirming(true)
        else onSelect(next)
      }}
      anchor={(
        <button type="button" className="zr-newc-permission" data-zen-remote="new-conversation-picker"
          data-picker="permission" aria-label={zh ? `权限模式：${currentLabel}` : `Permission mode: ${currentLabel}`}
          aria-haspopup="menu" aria-expanded={open && !disabled} title={selected?.description ?? currentLabel}
          disabled={disabled} onClick={() => setOpen(previous => !previous)}>
          {Icon !== undefined && <Icon size={14} />}
          <span className="zr-newc-pickerLabel">{currentLabel}</span>
          <IconChevronDownOutlineRegular className="zr-newc-permissionChevron" size={12} />
        </button>
      )}
    />
    {value !== undefined && state !== 'ready' && <>
      {canRefresh && <button type="button" className="zr-newc-picker" onClick={onRefresh}>{refreshLabel}</button>}
    </>}
    {confirming && canConfirm && <RiskConfirmation open
      title={zh ? '高风险操作' : 'High-risk action'}
      description={zh
        ? `完全访问允许代理在 ${hostName} 上访问工作区以外的文件，并且不受沙箱限制。请仅在你信任该 Host 和当前任务时启用。`
        : `Full access lets the agent access files outside the workspace on ${hostName} and run without sandbox restrictions. Enable it only if you trust this Host and the task.`}
      acknowledgeLabel={zh ? '我了解启用完全访问的风险' : 'I understand the risks of enabling full access'}
      cancelLabel={zh ? '取消' : 'Cancel'} closeLabel={zh ? '关闭' : 'Close'}
      confirmLabel={zh ? '启用完全访问' : 'Enable full access'}
      acknowledged={acknowledged} onAcknowledgedChange={setAcknowledged} onCancel={closeConfirmation}
      onConfirm={() => {
        if (!acknowledged) return
        closeConfirmation()
        onSelect(FULL_ACCESS)
      }}
    />}
  </div>
}
