import { type ReactNode } from 'react';
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { type HostAppearanceStore, type HostColor, type HostIcon } from '../client-data/session-host-appearance.ts';
import { NS } from './locales.ts';
export declare function HostGlyph({ icon, color, size, label, surface }: {
    icon: HostIcon;
    color: HostColor;
    size: 8 | 14 | 16 | 22;
    label?: string;
    surface?: 'sidebar' | 'header';
}): import("react").JSX.Element;
export type SessionHostIconProps = PropsLocale<typeof NS> & {
    appearance: HostAppearanceStore;
    sessionId: string;
};
export declare function MenuHostIcon({ appearance, hostId }: {
    appearance: HostAppearanceStore;
    hostId: string;
}): import("react").JSX.Element;
export type SidebarSessionHostIconProps = SessionHostIconProps & PropsRuntime<'sidebar.session.row.trailing'> & {
    workspaceIdentityActive?: {
        subscribe(listener: () => void): () => void;
        getSnapshot(): boolean;
    };
};
export declare function SidebarSessionHostIcon({ workspaceGroupId, workspaceIdentityActive, appearance, sessionId, t }: SidebarSessionHostIconProps): import("react").JSX.Element | null;
export type WorkspaceHostIdentityProps = PropsLocale<typeof NS> & PropsRuntime<'sidebar.workspace.row.identity'> & {
    appearance: HostAppearanceStore;
};
export declare function WorkspaceHostIdentity({ appearance, workspaceId, title, originalTitle, statusLabel, t }: WorkspaceHostIdentityProps): import("react").JSX.Element | null;
export type HeaderSessionHostIconProps = SessionHostIconProps & {
    fallback?: ReactNode;
    workspaceIconActive?: {
        subscribe(listener: () => void): () => void;
        getSnapshot(): boolean;
    };
};
export declare function HeaderSessionHostIcon({ appearance, sessionId, t, fallback, workspaceIconActive }: HeaderSessionHostIconProps): string | number | bigint | boolean | import("react").JSX.Element | Iterable<ReactNode> | Promise<string | number | bigint | boolean | import("react").ReactPortal | import("react").ReactElement<unknown, string | import("react").JSXElementConstructor<any>> | Iterable<ReactNode> | null | undefined> | null;
export type SidebarSessionHostHoverProps = SessionHostIconProps & PropsRuntime<'sidebar.session.row.hover'>;
export declare function SidebarSessionHostHover({ appearance, sessionId, useSessions, t }: SidebarSessionHostHoverProps): import("react").JSX.Element | null;
//# sourceMappingURL=SessionHostIcon.d.ts.map