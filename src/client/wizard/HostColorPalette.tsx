import { useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HostHexColor } from '../../client-data/session-host-appearance.ts'
import { NS } from '../locales.ts'

const INITIAL_POINT = { saturation: 55, brightness: 75 }
const clampPercent = (value: number): number => Math.min(100, Math.max(0, Math.round(value)))

function hsvToHex(hue: number, saturation: number, brightness: number): HostHexColor {
  const value = brightness / 100
  const chroma = value * saturation / 100
  const middle = chroma * (1 - Math.abs(hue / 60 % 2 - 1))
  const sectors = [[chroma, middle, 0], [middle, chroma, 0], [0, chroma, middle], [0, middle, chroma], [middle, 0, chroma], [chroma, 0, middle]]
  const channels = sectors[Math.floor(hue / 60)]!
  return `#${channels.map(channel => Math.round(255 * (channel + value - chroma)).toString(16).padStart(2, '0')).join('')}`
}

export function HostColorPalette({ disabled, onChoose, t }: PropsLocale<typeof NS> & {
  disabled: boolean
  onChoose(color: HostHexColor): Promise<boolean>
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const plane = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [hue, setHue] = useState(270)
  const [{ saturation, brightness }, setPoint] = useState(INITIAL_POINT)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'failed'>('idle')
  const saving = saveStatus === 'saving'
  const color = hsvToHex(hue, saturation, brightness)

  const pickFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    setPoint({
      saturation: clampPercent(100 * (event.clientX - rect.left) / rect.width),
      brightness: clampPercent(100 * (rect.bottom - event.clientY) / rect.height),
    })
  }
  const pickFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 2
    switch (event.key) {
      case 'ArrowLeft': setPoint(point => ({ ...point, saturation: clampPercent(point.saturation - step) })); break
      case 'ArrowRight': setPoint(point => ({ ...point, saturation: clampPercent(point.saturation + step) })); break
      case 'ArrowUp': setPoint(point => ({ ...point, brightness: clampPercent(point.brightness + step) })); break
      case 'ArrowDown': setPoint(point => ({ ...point, brightness: clampPercent(point.brightness - step) })); break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }
  const add = async () => {
    if (disabled || saving) return
    setSaveStatus('saving')
    try {
      if (await onChoose(color)) {
        setSaveStatus('idle')
        dialog.current?.close()
        return
      }
    } catch {
      // Keep the selected point and let the user retry a failed save.
    }
    setSaveStatus('failed')
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="zr-host-pickerToggle"
        aria-label={t('hostAppearance.moreColors')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={id}
        aria-disabled={disabled || saving}
        disabled={!open && disabled}
        onClick={() => {
          if (disabled || saving) return
          dialog.current?.showModal()
          setOpen(true)
          setSaveStatus('idle')
          plane.current?.focus()
        }}
      >{t('hostAppearance.more')}</button>
      <dialog
        ref={dialog}
        id={id}
        className="zr-host-paletteDialog"
        aria-labelledby={`${id}-title`}
        onKeyDown={event => {
          // Escape belongs to the native dialog, before the outer wizard's document listener.
          if (event.key === 'Escape') event.stopPropagation()
        }}
        onCancel={event => {
          if (saving) event.preventDefault()
        }}
        onClose={() => {
          setOpen(false)
          trigger.current?.focus()
        }}
      >
        <h3 id={`${id}-title`}>{t('hostAppearance.paletteTitle')}</h3>
        <div
          ref={plane}
          className="zr-host-colorPlane"
          style={{ '--zr-host-hue': hue } as CSSProperties}
          role="group"
          tabIndex={0}
          aria-label={t('hostAppearance.colorPlane')}
          aria-describedby={`${id}-keys ${id}-point`}
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary) return
            event.currentTarget.setPointerCapture(event.pointerId)
            pickFromPointer(event)
          }}
          onPointerMove={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) pickFromPointer(event)
          }}
          onKeyDown={pickFromKeyboard}
        >
          <span className="zr-host-planeMarker" style={{ left: `${saturation}%`, top: `${100 - brightness}%` }} aria-hidden="true" />
        </div>
        <div id={`${id}-point`} className="zr-host-visuallyHidden" aria-live="polite">
          {t('hostAppearance.colorPoint', { saturation: String(saturation), brightness: String(brightness) })}
        </div>
        <label className="zr-wizard-field zr-wizard-label">
          {t('hostAppearance.hue')}
          <input className="zr-host-hueSlider" type="range" min="0" max="359" value={hue} onChange={event => setHue(event.currentTarget.valueAsNumber)} />
        </label>
        <div className="zr-wizard-labelRow">
          <span className="zr-host-colorDot" style={{ backgroundColor: color }} aria-hidden="true" />
          <span className="zr-wizard-label">{t('hostAppearance.currentColor')}</span>
        </div>
        <p id={`${id}-keys`} className="zr-wizard-hint">{t('hostAppearance.colorPlaneKeys')}</p>
        <div className="zr-host-paletteActions">
          <button type="button" className="zr-wizard-btn" disabled={saving} onClick={() => dialog.current?.close()}>{t('hostAppearance.cancelColor')}</button>
          <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" aria-disabled={saving || disabled} onClick={() => void add()}>
            {saving ? t('settings.saving') : t('hostAppearance.addColor')}
          </button>
        </div>
        {saveStatus === 'failed' && <p className="zr-wizard-hint" role="alert">{t('hostAppearance.addColorFailed')}</p>}
      </dialog>
    </>
  )
}
