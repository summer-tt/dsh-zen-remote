import { useId, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  COMMON_HOST_ICONS, HOST_APPEARANCE_FIELD, HOST_COLORS, HOST_ICONS, hostColorHex, isHostPresetColor, parseHostAppearance, resolveHostStyle,
  type HostAppearanceStore, type HostHexColor, type HostStyle, type SelectableHostIcon,
} from '../../client-data/session-host-appearance.ts'
import { HOST_GLYPHS } from '../../client-data/host-glyphs.ts'
import { DEFAULT_SERVER_ICON, parseHostIcon } from '../../host-icons.ts'
import { getRemoteStatusStore } from '../../client-data/remote-status.ts'
import type { SettingsFormOp, ZenRemoteSettingsForm } from '../../client-data/settings-form.ts'
import { hostStyleOps } from '../../client-data/paired-host-appearance.ts'
import { NS } from '../locales.ts'
import { HostGlyph } from '../SessionHostIcon.tsx'
import { HostColorPalette } from './HostColorPalette.tsx'

type Copy = PropsLocale<typeof NS>
type SettingsProps = Copy & { appearance: HostAppearanceStore; form: ZenRemoteSettingsForm; disabled?: boolean }

function HostIconPicker({ label, selectedIcon, onPick, disabled, allowSameChoice = false, t }: Copy & {
  label: string
  selectedIcon: SelectableHostIcon
  onPick(icon: SelectableHostIcon): void
  disabled: boolean
  allowSameChoice?: boolean
}) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const common: readonly SelectableHostIcon[] = COMMON_HOST_ICONS
  // A legacy `monitor` or any other non-common selection takes the last slot so it stays visible and changeable.
  const icons = expanded ? HOST_ICONS : common.some(icon => icon === selectedIcon)
    ? common
    : [...common.slice(0, -1), selectedIcon]
  return (
    <fieldset className="zr-host-picker" disabled={disabled}>
      <legend className="zr-wizard-label">{label}</legend>
      <div id={`${id}-icons`} className="zr-host-iconGrid">
        {icons.map(icon => {
          const label = t(`hostAppearance.icon.${icon}`)
          const checked = selectedIcon === icon
          return (
            <label className="zr-host-pickerOption" key={icon}>
              <input type="radio" name={`${id}-icon`} aria-label={label} checked={checked}
                onChange={() => onPick(icon)}
                onClick={() => { if (checked && allowSameChoice) onPick(icon) }} />
              <span className="zr-host-iconTile" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d={HOST_GLYPHS[icon]} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <span className="zr-host-tooltip" aria-hidden="true">{label}</span>
            </label>
          )
        })}
      </div>
      <button type="button" className="zr-host-pickerToggle" aria-expanded={expanded} aria-controls={`${id}-icons`}
        aria-label={t(expanded ? 'hostAppearance.lessIcons' : 'hostAppearance.moreIcons')}
        onClick={() => setExpanded(value => !value)}>{t(expanded ? 'hostAppearance.less' : 'hostAppearance.more')}</button>
    </fieldset>
  )
}

export function HostAppearanceFields({ style, preview, hostName, customColors = [], onAddColor, onChange, disabled, actions, readOnlyIcon = false, pendingDefaultColor = false, t }: Copy & {
  style: HostStyle
  preview: Required<Pick<HostStyle, 'icon' | 'color'>>
  hostName: string
  customColors?: readonly HostHexColor[]
  onAddColor?(color: HostHexColor): Promise<boolean>
  onChange(style: HostStyle, field: keyof HostStyle): void
  disabled: boolean
  /** Editor actions (save / restore) that share the preview row when there is room. */
  actions?: ReactNode
  /**
   * The host is not paired yet and its color is unknown: `preview.color` is only a
   * stand-in (the real color is assigned when the pairing confirms). No swatch is
   * selected and the bar says so, instead of showing a gray that will not hold.
   * An explicit `style.color` always wins over this flag.
   */
  pendingDefaultColor?: boolean
  readOnlyIcon?: boolean
}) {
  const id = useId()
  const selectedIcon = readOnlyIcon ? preview.icon : style.icon ?? preview.icon
  const pendingColor = pendingDefaultColor && style.color === undefined
  const selectedColor = hostColorHex(style.color ?? preview.color)
  const custom = new Set(customColors)
  // A host can reference a valid custom color even if its profile palette was edited separately.
  if (!pendingColor) custom.add(selectedColor)
  for (const color of HOST_COLORS) custom.delete(hostColorHex(color))
  const colors = [...HOST_COLORS, ...custom]
  const previewName = style.alias?.trim() || hostName

  return (
    <div className="zr-wizard-formStack zr-host-appearanceFields">
      <div className="zr-wizard-field">
        <label className="zr-wizard-label" htmlFor={`${id}-alias`}>{t('hostAppearance.alias')}</label>
        <input
          type="text"
          id={`${id}-alias`}
          className="zr-wizard-input"
          value={style.alias ?? ''}
          placeholder={t('hostAppearance.aliasPlaceholder')}
          aria-describedby={`${id}-aliasHint`}
          disabled={disabled}
          onChange={event => onChange({ ...style, alias: event.currentTarget.value }, 'alias')}
        />
        <p id={`${id}-aliasHint`} className="zr-wizard-hint">{t('hostAppearance.aliasHint')}</p>
      </div>
      <fieldset className="zr-host-picker" disabled={disabled} aria-describedby={pendingColor ? `${id}-pendingColor` : undefined}>
        <legend className="zr-wizard-label">{t('hostAppearance.color')}</legend>
        <div className="zr-host-swatches">
          {colors.map(color => {
            const hex = hostColorHex(color)
            const label = isHostPresetColor(color) ? t(`hostAppearance.color.${color}`) : t('hostAppearance.customColor', { color: hex.toUpperCase() })
            // While the color is pending nothing is checked: the stand-in must not read as the host's color.
            const checked = !pendingColor && selectedColor === hex
            return (
              <label className="zr-host-pickerOption" key={hex}>
                <input type="radio" name={`${id}-color`} aria-label={label} checked={checked}
                  onChange={() => onChange({ ...style, color }, 'color')}
                  onClick={() => { if (checked && style.color === undefined) onChange({ ...style, color }, 'color') }} />
                <span className="zr-host-swatch" aria-hidden="true"><span className="zr-host-colorDot" style={{ backgroundColor: hex }} /></span>
                <span className="zr-host-tooltip" aria-hidden="true">{label}</span>
              </label>
            )
          })}
        </div>
      </fieldset>
      {onAddColor && (
        <HostColorPalette disabled={disabled} t={t} onChoose={async color => {
          const builtin = HOST_COLORS.find(candidate => hostColorHex(candidate) === color)
          if (builtin === undefined && !customColors.includes(color) && !await onAddColor(color)) return false
          onChange({ ...style, color: builtin ?? color }, 'color')
          return true
        }} />
      )}
      {!readOnlyIcon && <HostIconPicker label={t('hostAppearance.icon')} selectedIcon={selectedIcon}
        allowSameChoice={style.icon === undefined} disabled={disabled} onPick={icon => onChange({ ...style, icon }, 'icon')} t={t} />}
      <div className="zr-host-editorBar">
        <div className="zr-wizard-labelRow zr-host-preview" data-pending-color={pendingColor || undefined}>
          <span className="zr-wizard-label">{t('hostAppearance.preview')}</span>
          <HostGlyph icon={selectedIcon} color={style.color ?? preview.color} size={16} label={t(`hostAppearance.icon.${selectedIcon}`)} />
          <span>{previewName}</span>
        </div>
        {actions}
        {pendingColor && <p id={`${id}-pendingColor`} className="zr-wizard-hint zr-host-pendingHint">{t('hostAppearance.colorAssignedAfterPairing')}</p>}
      </div>
    </div>
  )
}

function useAppearanceSave(form: ZenRemoteSettingsForm, disabled = false) {
  const snapshot = useSyncExternalStore(cb => form.subscribe(cb), () => form.getSnapshot())
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const [failedOps, setFailedOps] = useState<readonly SettingsFormOp[]>()
  const blocked = disabled || !snapshot.writable || snapshot.scopeStatus !== 'ready' || snapshot.saving || status === 'saving'
  const save = async (ops: readonly SettingsFormOp[]) => {
    if (blocked) return false
    setStatus('saving')
    const saved = await form.writeHostAppearanceFields(ops)
    setFailedOps(saved ? undefined : ops)
    setStatus(saved ? 'saved' : 'failed')
    return saved
  }
  return { blocked, save, status, failedOps, writable: snapshot.writable }
}

export function HostAppearanceEditor({ appearance, form, hostId, hostName, title, disabled, t }: SettingsProps & {
  hostId: string
  hostName?: string
  title?: string
}) {
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const current = config.hosts[hostId] ?? {}
  const [draft, setDraft] = useState<HostStyle>()
  const { blocked, save, status, failedOps, writable } = useAppearanceSave(form, disabled)
  const style = { ...current, ...draft }
  const remoteStatus = getRemoteStatusStore()
  const publishedIcon = useSyncExternalStore(remoteStatus.subscribe, () => {
    const view = remoteStatus.getSnapshot().view
    return hostId === 'local' ? view?.localServerIcon : view?.servers[hostId]?.serverIcon
  })
  const preview = { ...resolveHostStyle(config, hostId), ...(publishedIcon === undefined ? {} : { icon: publishedIcon }) }
  const rowStyle = parseHostAppearance(form.rowUser()[HOST_APPEARANCE_FIELD]).hosts[hostId]
  const resetOps = hostStyleOps(hostId, { alias: rowStyle?.alias ?? '' }, rowStyle)
  const changes = hostStyleOps(hostId, style, current)
  const changeEditor = <Field extends keyof HostStyle>(next: HostStyle, field: Field) => {
    // Overlay edits field by field so the latest profile values survive on untouched fields.
    const value = next[field]
    const saved = appearance.getSnapshot().hosts[hostId]?.[field]
    setDraft(previous => {
      const edits = { ...previous }
      if (value === undefined || value === saved || (field === 'alias' && value === '' && saved === undefined)) delete edits[field]
      else edits[field] = value
      return edits
    })
  }
  const saveEditor = async (ops: readonly SettingsFormOp[]) => {
    if (await save(ops)) setDraft(undefined)
  }
  return (
    <details className="zr-wizard-hostAppearance" onToggle={event => { if (!event.currentTarget.open) setDraft(undefined) }}>
      <summary className="zr-wizard-label">{title ?? t('hostAppearance.edit')}</summary>
      <HostAppearanceFields
        style={style}
        preview={preview}
        readOnlyIcon={hostId === 'local' || publishedIcon !== undefined}
        hostName={hostName ?? hostId}
        customColors={config.customColors}
        onAddColor={color => form.addHostAppearanceColor(color)}
        disabled={blocked}
        onChange={changeEditor}
        actions={
          <div className="zr-wizard-deviceActions">
            <button type="button" className="zr-wizard-btn" disabled={blocked || changes.length === 0} onClick={() => void saveEditor(changes)}>
              {t('settings.save')}
            </button>
            <button type="button" className="zr-wizard-linkBtn" disabled={blocked || resetOps.length === 0} onClick={() => void saveEditor(resetOps)}>
              {t('hostAppearance.resetHost')}
            </button>
          </div>
        }
        t={t}
      />
      {!writable && <p className="zr-wizard-hint">{t('hostAppearance.readOnly')}</p>}
      {failedOps !== undefined && <button type="button" className="zr-wizard-linkBtn" disabled={blocked} onClick={() => void saveEditor(failedOps)}>{t('hostAppearance.retry')}</button>}
      <p role="status" className="zr-wizard-hint">{status === 'idle' ? null : t(`hostAppearance.${status}`)}</p>
    </details>
  )
}

function PublishedHostIcon({ form, disabled, t }: Copy & { form: ZenRemoteSettingsForm; disabled: boolean }) {
  const remoteStatus = getRemoteStatusStore()
  const publishedIcon = useSyncExternalStore(remoteStatus.subscribe, () => remoteStatus.getSnapshot().view?.localServerIcon)
  const icon = parseHostIcon(form.rowValue('serverIcon')) ?? publishedIcon ?? DEFAULT_SERVER_ICON
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  return (
    <div className="zr-wizard-field">
      <HostIconPicker label={t('hostAppearance.publishedIcon')} selectedIcon={icon}
        disabled={disabled || status === 'saving'} onPick={next => {
          setStatus('saving')
          void form.writeServerIcon(next).then(saved => setStatus(saved ? 'saved' : 'failed'), () => setStatus('failed'))
        }} t={t} />
      <p className="zr-wizard-hint">{t('hostAppearance.publishedIconHint')}</p>
      {status !== 'idle' && <p className="zr-wizard-hint" role="status">{t(`hostAppearance.${status}`)}</p>}
    </div>
  )
}

export function LocalHostAppearance({ appearance, form, t }: SettingsProps) {
  const config = useSyncExternalStore(appearance.subscribe, appearance.getSnapshot)
  const { blocked, save, status, failedOps, writable } = useAppearanceSave(form)
  return (
    <div className="zr-wizard-formStack">
      <PublishedHostIcon form={form} disabled={blocked} t={t} />
      <p className="zr-wizard-hint">{t('hostAppearance.hint')}</p>
      {(['enabled', 'sidebar', 'header'] as const).map(field => (
        <label key={field} className="zr-wizard-checkRow">
          <input type="checkbox" checked={config[field]} disabled={blocked || (field !== 'enabled' && !config.enabled)} onChange={event => {
            void save([{ op: 'set', path: [field], value: event.currentTarget.checked }])
          }} />
          <span>{t(`hostAppearance.${field}`)}</span>
        </label>
      ))}
      <HostAppearanceEditor appearance={appearance} form={form} hostId="local" hostName={t('hostAppearance.local')} title={t('hostAppearance.localEdit')} t={t} />
      <div className="zr-wizard-deviceActions">
        <button type="button" className="zr-wizard-linkBtn" disabled={blocked || !Object.hasOwn(form.rowUser(), HOST_APPEARANCE_FIELD)} onClick={() => void save([{ op: 'unset', path: [] }])}>
          {t('hostAppearance.resetAll')}
        </button>
      </div>
      {!writable && <p className="zr-wizard-hint">{t('hostAppearance.readOnly')}</p>}
      {failedOps !== undefined && <button type="button" className="zr-wizard-linkBtn" disabled={blocked} onClick={() => void save(failedOps)}>{t('hostAppearance.retry')}</button>}
      <p role="status" className="zr-wizard-hint">{status === 'idle' ? null : t(`hostAppearance.${status}`)}</p>
    </div>
  )
}
