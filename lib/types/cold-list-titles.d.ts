/** One limiter per serving relay. Never share titles, readers or queued work across devices. */
export declare class ColdListTitles {
    private active;
    private readonly devices;
    fill(list: unknown, device: string, lifetime: AbortSignal, allowed: (id: string) => boolean, read: (id: string, signal: AbortSignal) => Promise<unknown>): Promise<unknown>;
}
//# sourceMappingURL=cold-list-titles.d.ts.map