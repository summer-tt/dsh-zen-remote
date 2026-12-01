import { useEffect, useState } from 'react'
import {
  IconChevronDownOutlineRegular, Menu, PermissionIconAutoReviewRegular, PermissionIconFullAccessRegular,
  PermissionIconReadOnlyRegular, PermissionIconWorkspaceWriteRegular, RiskConfirmation, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'

export interface DraftPermissionOption {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly fullAccess?: true
}

export type DraftPermissionState = 'workspace-required' | 'checking' | 'ready' | 'preset-unavailable' | 'unsupported' | 'unavailable'

export function draftPermissionMessage(state: DraftPermissionState, zh: boolean): string {
  switch (state) {
    case 'workspace-required': return zh ? '选择工作区后核对权限。' : 'Choose a workspace to check permissions.'
    case 'checking': return zh ? '正在加载 Host 权限预设…' : 'Loading Host permission presets…'
    case 'preset-unavailable': return zh ? '所选权限预设在此 Host 上不可用。请选择其他预设或 Host 默认权限。' : 'The selected preset is unavailable on this Host. Choose another preset or Host default.'
    case 'unsupported': return zh ? '此 Host 版本不支持选择权限。请更新 Zen Remote，或明确选择 Host 默认权限。' : 'This Host version cannot apply a selected preset. Update Zen Remote or choose Host default.'
    case 'unavailable': return zh ? '暂时无法加载 Host 权限预设。请确认 Host 在线。' : 'Could not load Host permission presets. Confirm the Host is online.'
    case 'ready': return zh ? '所选权限预设可用。' : 'The selected preset is available.'
  }
}

const FULL_ACCESS = 'danger-full-access'
const glyphs = new Map([
  ['read-only', PermissionIconReadOnlyRegular], ['workspace-write', PermissionIconWorkspaceWriteRegular],
  [FULL_ACCESS, PermissionIconFullAccessRegular], ['auto', PermissionIconAutoReviewRegular],
])

export function DraftPermissionPicker({ options, value, hostName, disabled, zh, onSelect, state }: {
  options: readonly DraftPermissionOption[]
  state: DraftPermissionState
  value: string | undefined
  hostName: string
  disabled: boolean
  zh: boolean
  onSelect: (value: string | undefined) => void
}) {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState<string>()
  const [acknowledged, setAcknowledged] = useState(false)
  const modes = options
  const canConfirm = !disabled && confirming !== undefined && modes.some(option => option.value === confirming)
  useEffect(() => {
    if (disabled) setOpen(false)
    if (canConfirm) return
    setConfirming(undefined)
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
  const selected = modes[index] ?? (value === undefined ? undefined : { value, name: value })
  const currentLabel = selected === undefined ? defaultLabel : label(selected)
  const Icon = selected === undefined ? undefined : glyphs.get(selected.value)
  const items: MenuEntry[] = [{ id: defaultId, label: defaultLabel }, ...modes.map((option, i) => {
    const OptionIcon = glyphs.get(option.value)
    return {
      id: String(i),
      label: <span title={option.description}>{label(option)}</span>,
      ...(OptionIcon === undefined ? {} : { icon: <OptionIcon /> }),
    }
  })]
  const closeConfirmation = () => {
    setConfirming(undefined)
    setAcknowledged(false)
  }
  return <div className="zr-newc-permissionGroup">
    <Menu open={open && !disabled} items={items} selectedId={index < 0 ? defaultId : String(index)}
      onClose={() => setOpen(false)} side="top" portal
      onSelect={id => {
        setOpen(false)
        if (disabled) return
        const option = id === defaultId ? undefined : modes[Number(id)]
        const next = option?.value
        if (next === value) return
        if (next !== undefined && (next === FULL_ACCESS || next === 'auto' || option?.fullAccess === true)) setConfirming(next)
        else onSelect(next)
      }}
      anchor={(
        <button type="button" className="zr-newc-permission" data-zen-remote="new-conversation-picker"
          data-picker="permission" aria-label={zh ? `权限模式：${currentLabel}` : `Permission mode: ${currentLabel}`}
          aria-haspopup="menu" aria-expanded={open && !disabled} title={state === 'ready' ? selected?.description ?? currentLabel : draftPermissionMessage(state, zh)}
          disabled={disabled} onClick={() => setOpen(previous => !previous)}>
          {Icon !== undefined && <Icon size={14} />}
          <span className="zr-newc-pickerLabel">{currentLabel}</span>
          <IconChevronDownOutlineRegular className="zr-newc-permissionChevron" size={12} />
        </button>
      )}
    />
    {confirming && canConfirm && <RiskConfirmation open
      title={zh ? '高风险操作' : 'High-risk action'}
      description={confirming === 'auto'
        ? (zh ? `自动审批允许代理在 ${hostName} 上不受沙箱限制地运行，由自动审查判断审批请求。` : `Auto review runs without sandbox restrictions on ${hostName} and reviews approval requests automatically.`)
        : zh
        ? `完全访问允许代理在 ${hostName} 上访问工作区以外的文件，并且不受沙箱限制。请仅在你信任该 Host 和当前任务时启用。`
        : `Full access lets the agent access files outside the workspace on ${hostName} and run without sandbox restrictions. Enable it only if you trust this Host and the task.`}
      acknowledgeLabel={zh ? '我了解启用此权限的风险' : 'I understand the risks of enabling this preset'}
      cancelLabel={zh ? '取消' : 'Cancel'} closeLabel={zh ? '关闭' : 'Close'}
      confirmLabel={confirming === 'auto' ? (zh ? '启用自动审批' : 'Enable Auto review') : (zh ? '启用完全访问' : 'Enable full access')}
      acknowledged={acknowledged} onAcknowledgedChange={setAcknowledged} onCancel={closeConfirmation}
      onConfirm={() => {
        if (!acknowledged) return
        closeConfirmation()
        onSelect(confirming)
      }}
    />}
  </div>
}
