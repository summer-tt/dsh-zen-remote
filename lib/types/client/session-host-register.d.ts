import type { ClientContext, SessionId } from './compat/types.ts';
import type { HostAppearanceStore } from '../client-data/session-host-appearance.ts';
import type { HeaderSessionHostIconProps, SidebarSessionHostHoverProps, SidebarSessionHostIconProps, WorkspaceHostIdentityProps } from './SessionHostIcon.tsx';
declare module '@deepseek-ai/dsh-client-ui-slots' {
    interface SlotMap {
        'better-session-topbar.workspace.icon': {
            kind: 'single';
            scope: 'root';
            owner: {
                readonly sessionId: string;
                readonly fallback: import('react').ReactNode;
            };
        };
        'sidebar.session.row.trailing': {
            kind: 'list';
            scope: 'root';
            inline: true;
            owner: {
                readonly sessionId: SessionId;
                readonly workspaceGroupId?: string;
            };
        };
        'sidebar.workspace.row.identity': {
            kind: 'single';
            scope: 'root';
            owner: {
                readonly workspaceId: string;
                readonly title: string;
                readonly originalTitle?: string;
                readonly statusLabel?: string;
                readonly expanded: boolean;
                readonly active: boolean;
            };
        };
        'sidebar.session.row.hover': {
            kind: 'list';
            scope: 'root';
            owner: {
                readonly sessionId: SessionId;
            };
        };
    }
}
type HostIconComponent = (props: HeaderSessionHostIconProps) => import('react').ReactNode;
export declare function registerSessionHostIcons(ctx: ClientContext, appearance: HostAppearanceStore, sidebar: (props: SidebarSessionHostIconProps) => import('react').ReactNode, header: HostIconComponent, hover: (props: SidebarSessionHostHoverProps) => import('react').ReactNode, workspace: (props: WorkspaceHostIdentityProps) => import('react').ReactNode): void;
export {};
//# sourceMappingURL=session-host-register.d.ts.map