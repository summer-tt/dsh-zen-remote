import { type ReactNode } from 'react';
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import { type HostAppearanceStore, type HostHexColor, type HostStyle } from '../../client-data/session-host-appearance.ts';
import type { ZenRemoteSettingsForm } from '../../client-data/settings-form.ts';
import { NS } from '../locales.ts';
type Copy = PropsLocale<typeof NS>;
type SettingsProps = Copy & {
    appearance: HostAppearanceStore;
    form: ZenRemoteSettingsForm;
    disabled?: boolean;
};
export declare function HostAppearanceFields({ style, preview, hostName, customColors, onAddColor, onChange, disabled, actions, readOnlyIcon, pendingDefaultColor, t }: Copy & {
    style: HostStyle;
    preview: Required<Pick<HostStyle, 'icon' | 'color'>>;
    hostName: string;
    customColors?: readonly HostHexColor[];
    onAddColor?(color: HostHexColor): Promise<boolean>;
    onChange(style: HostStyle, field: keyof HostStyle): void;
    disabled: boolean;
    /** Editor actions (save / restore) that share the preview row when there is room. */
    actions?: ReactNode;
    /**
     * The host is not paired yet and its color is unknown: `preview.color` is only a
     * stand-in (the real color is assigned when the pairing confirms). No swatch is
     * selected and the bar says so, instead of showing a gray that will not hold.
     * An explicit `style.color` always wins over this flag.
     */
    pendingDefaultColor?: boolean;
    readOnlyIcon?: boolean;
}): import("react").JSX.Element;
export declare function HostAppearanceEditor({ appearance, form, hostId, hostName, title, disabled, t }: SettingsProps & {
    hostId: string;
    hostName?: string;
    title?: string;
}): import("react").JSX.Element;
export declare function LocalHostAppearance({ appearance, form, t }: SettingsProps): import("react").JSX.Element;
export {};
//# sourceMappingURL=HostAppearanceFields.d.ts.map