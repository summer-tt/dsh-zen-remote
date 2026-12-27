import type { WorkspaceAdderProps } from './session-host-provider.ts';
import { type ClientContext } from './compat/types.ts';
export declare function ZenWorkspaceAdder({ ctx, hostId, signal, renderTarget, renderFactorySlot, onAdded }: WorkspaceAdderProps & {
    ctx: ClientContext;
    hostId: string;
    signal: AbortSignal;
}): import("react").JSX.Element;
export declare function mountNewConversation(ctx: ClientContext, nativeDesktopUi: boolean): ((workspaceId?: string) => boolean) | undefined;
//# sourceMappingURL=new-conversation-wiring.d.ts.map