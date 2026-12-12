import type { ClientContext } from './compat/types.ts';
declare const zh: {
    accepted: string;
    refused: string;
    unknown: string;
    failed: string;
};
declare module '@deepseek-ai/dsh-client-ui-slots' {
    interface LocaleNamespaceMap {
        zenRemoteCompact: keyof typeof zh;
    }
}
/** Replace a bare remote /compact only when the Host UI provides its decoration API. */
export declare function registerAsyncCompact(ctx: ClientContext): void;
export {};
//# sourceMappingURL=async-compact.d.ts.map