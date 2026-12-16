// DSH renders the navigation button outside the feature's own slot.
// Match its language-independent icon and also cover direct section opens.
export const PWA_REMOTE_CONNECTION_CSS = `
[data-shortcut-modal="settings"] nav button:has([data-icon^="dsw-icon-remote-connection-"]),
[data-plugin="@deepseek-ai/dsh-client-remote-connection"],
[data-slot="settings.remoteConnection.content"],
[data-slot="settings.remoteConnection.extensions"] {
  display: none !important;
}
`

export const SETTINGS_CSS = `
.zr-session-host-glyph {
  display: inline-flex;
  flex: none;
  vertical-align: middle;
  color: var(--zr-host-light);
}
[data-ds-dark-theme] .zr-session-host-glyph {
  color: var(--zr-host-dark);
}
.zr-workspace-host-identity {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  line-height: 20px;
  font-size: 14px;
}
.zr-workspace-host-title, .zr-workspace-host-status {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.zr-workspace-host-status {
  flex: 0 0 auto;
  max-inline-size: 70%;
  padding-inline: 4px;
  border-radius: 3px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.zr-workspace-host-corner {
  position: absolute;
  z-index: 1;
  inset-inline-start: calc(-1 * var(--dsh-sidebar-label-gap) - 6px);
  inset-block-start: 12px;
  display: grid;
  place-items: center;
  inline-size: 10px;
  block-size: 10px;
  border-radius: 3px;
  background: var(--dsw-alias-bg-module-platform);
  box-shadow: 0 0 0 1px var(--dsw-alias-bg-module-platform);
}
.zr-workspace-host-accessible {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.zr-workspace-host-tooltip {
  display: none;
  position: fixed;
  inset: auto;
  margin: 0;
  inline-size: max-content;
  max-inline-size: min(240px, calc(100vw - 8px));
  overflow-wrap: anywhere;
  padding: 3px 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 16px;
  pointer-events: none;
}
.zr-workspace-host-tooltip:popover-open { display: block; }
@supports not selector(:popover-open) {
  [data-workspace-row-identity]:focus-visible .zr-workspace-host-tooltip {
    display: block;
    position: absolute;
    inset: auto auto 100% 0;
    max-inline-size: 100%;
    z-index: 3;
  }
}
.zr-session-host-hover {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  overflow-wrap: anywhere;
}
[data-zen-remote="settings"] {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 760px;
}
[data-zen-remote="settings"] .zr-settings-summary {
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
}
[data-zen-remote="settings"] .zr-settings-notice {
  font-size: 13px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 8px 12px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  margin: 0;
}
[data-zen-remote="settings"] .zr-settings-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
  padding: 4px 16px;
}
[data-zen-remote="settings"] .zr-session-sync {
  min-width: 0;
  overflow-wrap: anywhere;
}
[data-zen-remote="settings"] .zr-session-sync summary {
  cursor: pointer;
  padding-block: 10px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-session-sync summary .zr-settings-badge {
  margin-inline-start: 8px;
  display: inline-block;
}
[data-zen-remote="settings"] .zr-session-sync :is(.zr-settings-head, .zr-settings-row) {
  flex-wrap: wrap;
}
[data-zen-remote="settings"] .zr-session-sync .zr-settings-head-title {
  flex-basis: 8em;
  min-width: 0;
}
[data-zen-remote="settings"] .zr-session-sync button {
  cursor: pointer;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-module-platform);
  font-size: 13px;
  min-height: 32px;
}
[data-zen-remote="settings"] .zr-session-sync button:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-3);
}
[data-zen-remote="settings"] .zr-session-sync button:disabled { opacity: 0.6; cursor: default; }
@media (pointer: coarse) {
  [data-zen-remote="settings"] .zr-session-sync button { min-height: 44px; }
}
[data-zen-remote="settings"] .zr-settings-card-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 12px 0 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="settings"] .zr-settings-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-field + .zr-settings-field {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-field[data-disabled="true"] {
  opacity: 0.5;
}
[data-zen-remote="settings"] .zr-settings-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* The head's title text: real labels (they name the select/checkbox below)
   and the two .zr-settings-head-title spans whose text names no form control
   (the pairing code readout, the push-test button) share the look. */
[data-zen-remote="settings"] .zr-settings-head label,
[data-zen-remote="settings"] .zr-settings-head .zr-settings-head-title {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-badge {
  font-size: 11px;
  border-radius: 999px;
  padding: 2px 8px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="settings"] .zr-settings-badge[data-warn="true"] {
  color: var(--dsw-alias-state-warning-primary, #b8860b);
}
[data-zen-remote="settings"] .zr-settings-reset {
  font-size: 12px;
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="settings"] .zr-settings-reset:hover {
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] input.zr-settings-input,
[data-zen-remote="settings"] select.zr-settings-input {
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  padding: 0 10px;
}
[data-zen-remote="settings"] select.zr-settings-input {
  max-width: 260px;
}
[data-zen-remote="settings"] .zr-settings-hint {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
}
[data-zen-remote="settings"] .zr-settings-hint[data-invalid="true"] {
  color: var(--dsw-alias-state-error-primary, #d5304f);
}
[data-zen-remote="settings"] .zr-settings-link {
  color: var(--dsw-alias-label-secondary);
  text-decoration: underline;
}
[data-zen-remote="settings"] .zr-settings-link:hover {
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="settings"] .zr-settings-check-row input[type="checkbox"] {
  width: 16px;
  height: 16px;
  accent-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
[data-zen-remote="settings"] .zr-settings-status-line {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  padding: 10px 0 12px;
}
[data-zen-remote="settings"] .zr-settings-status-line[data-down="true"] {
  color: var(--dsw-alias-state-error-primary, #d5304f);
}
[data-zen-remote="settings"] .zr-settings-role-cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-role-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: pointer;
  background: none;
  text-align: left;
  font: inherit;
  color: inherit;
}
[data-zen-remote="settings"] .zr-settings-role-card[data-active="true"] {
  border-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-role-card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-role-card-title input[type="radio"] {
  width: 15px;
  height: 15px;
  accent-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-code-input {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 4px;
  text-transform: uppercase;
  max-width: 220px;
}
[data-zen-remote="settings"] .zr-settings-pair-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 28px;
  letter-spacing: 4px;
  color: var(--dsw-alias-label-primary);
  margin: 4px 0 0;
}
[data-zen-remote="settings"] .zr-settings-device {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-device + .zr-settings-device {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-device-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="settings"] .zr-settings-device-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-device-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
[data-zen-remote="settings"] .zr-settings-device-actions select.zr-settings-input {
  height: 28px;
  max-width: 170px;
}
[data-zen-remote="settings"] .zr-settings-share-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 0;
}
[data-zen-remote="settings"] .zr-settings-share-row + .zr-settings-share-row {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-share-row .zr-settings-device-head {
  flex: 1;
  min-width: 0;
}
[data-zen-remote="settings"] .zr-settings-badge[data-live="true"] {
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
[data-zen-remote="settings"] .zr-settings-badge[data-invalid="true"] {
  color: var(--dsw-alias-state-error-primary, #d5304f);
}
/* MS-7: the full-pool alert must be impossible to miss — red, bold, framed. */
[data-zen-remote="settings"] .zr-settings-limit-alert,
[data-zen-remote="settings"] .zr-settings-limit-alert[data-invalid="true"] {
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
  color: var(--dsw-alias-state-error-primary, #d5304f);
  border: 1px solid var(--dsw-alias-state-error-primary, #d5304f);
  border-radius: 8px;
  padding: 8px 12px;
  margin: 8px 0 4px;
}
[data-zen-remote="settings"] .zr-settings-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-version-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--dsw-alias-state-warning-primary, #b45309);
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.35);
}
body[data-ds-dark-theme] [data-zen-remote="settings"] .zr-settings-version-pill {
  color: var(--dsw-alias-state-warning-primary, #fbbf24);
  background: rgba(245, 158, 11, 0.14);
  border-color: rgba(245, 158, 11, 0.4);
}
[data-zen-remote="settings"] .zr-settings-version-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
[data-zen-remote="settings"] .zr-settings-version-link {
  font-size: 12px;
  font-weight: 500;
  color: inherit;
  text-decoration: underline;
}
[data-zen-remote="settings"] .zr-settings-ticket {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding-top: 8px;
}
[data-zen-remote="settings"] .zr-settings-modalBackdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
[data-zen-remote="settings"] .zr-settings-modal {
  width: 680px;
  max-width: 100%;
  max-height: 82vh;
  overflow: auto;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  padding: 18px 20px;
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
[data-zen-remote="settings"] .zr-settings-modalHead {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="settings"] .zr-settings-pre {
  margin: 4px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1, rgba(0, 0, 0, 0.14));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre;
}
`
