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

const FULL_ACCESS = 'danger-full-access'
const glyphs = new Map([
  ['read-only', PermissionIconReadOnlyRegular], ['workspace-write', PermissionIconWorkspaceWriteRegular],
  [FULL_ACCESS, PermissionIconFullAccessRegular], ['auto', PermissionIconAutoReviewRegular],
])

export function DraftPermissionPicker({ options, value, hostName, disabled, zh, onSelect }: {
  options: readonly DraftPermissionOption[]
  value: string | undefined
  hostName: string
  disabled: boolean
  zh: boolean
  onSelect: (value: string | undefined) => void
}) {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const canConfirm = !disabled && options.some(option => option.value === FULL_ACCESS)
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
      case FULL_ACCESS: return option.name === option.value || option.name === 'Full access' ? (zh ? '完全权限' : 'Full access') : option.name
      default: return option.name
    }
  }
  const index = options.findIndex(option => option.value === value)
  const selected = options[index]
  const currentLabel = selected === undefined ? defaultLabel : label(selected)
  const Icon = selected === undefined ? undefined : glyphs.get(selected.value)
  const items: MenuEntry[] = [{ id: defaultId, label: defaultLabel }, ...options.map((option, i) => {
    const OptionIcon = glyphs.get(option.value)
    return {
      id: String(i),
      label: <span title={option.description}>{label(option)}</span>,
      ...(OptionIcon === undefined ? {} : { icon: <OptionIcon /> }),
    }
  })]
  const closeConfirmation = () => {
    setConfirming(false)
    setAcknowledged(false)
  }
  return <>
    <Menu open={open && !disabled} items={items} selectedId={index < 0 ? defaultId : String(index)}
      onClose={() => setOpen(false)} side="top" portal
      onSelect={id => {
        setOpen(false)
        if (disabled) return
        const next = id === defaultId ? undefined : options[Number(id)]?.value
        if (next === value) return
        if (next === FULL_ACCESS) setConfirming(true)
        else onSelect(next)
      }}
      anchor={(
        <button type="button" className="zr-newc-picker zr-newc-permission" data-zen-remote="new-conversation-picker"
          data-picker="permission" aria-label={zh ? `权限模式：${currentLabel}` : `Permission mode: ${currentLabel}`}
          aria-haspopup="menu" aria-expanded={open && !disabled} title={selected?.description ?? currentLabel}
          disabled={disabled} onClick={() => setOpen(previous => !previous)}>
          {Icon !== undefined && <Icon size={14} />}
          <span className="zr-newc-pickerLabel">{currentLabel}</span>
          <IconChevronDownOutlineRegular size={12} />
        </button>
      )}
    />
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
  </>
}
