import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { HostHexColor } from '../../client-data/session-host-appearance.ts';
import { NS } from '../locales.ts';
export declare function HostColorPalette({ disabled, onChoose, t }: PropsLocale<typeof NS> & {
    disabled: boolean;
    onChoose(color: HostHexColor): Promise<boolean>;
}): import("react").JSX.Element;
//# sourceMappingURL=HostColorPalette.d.ts.map