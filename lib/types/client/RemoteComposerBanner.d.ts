/**
 * The composer dock entry observes remote session status and sets a block
 * for outages, revoked tokens, unpaired devices and closed remote access.
 * A banner-capable Core renders the reason in its own composer card. Older
 * Core versions use the dock's visible status and the legacy block contract.
 * Local sessions do not subscribe to remote status or mount a banner.
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { RemoteStatusStore } from '../client-data/remote-status.ts';
import { NS } from './locales.ts';
export interface RemoteComposerBannerProps extends PropsRuntime<'conversation.input.dock'>, PropsLocale<typeof NS> {
    /** The shared remote-status store, bound through the registration's inject
     * face. */
    status: RemoteStatusStore;
    supportsComposerBanner: () => boolean;
    /** Raise this session's composer block and return this occurrence's cleanup. */
    holdComposerBlock: (reason: string, allowOfflineStaging?: true) => (() => void) | undefined;
}
export declare function RemoteComposerBanner({ sessionId, status, t, supportsComposerBanner, holdComposerBlock }: RemoteComposerBannerProps): import("react").JSX.Element | null;
//# sourceMappingURL=RemoteComposerBanner.d.ts.map