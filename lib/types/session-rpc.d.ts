/**
 * Zen 的会话 RPC 声明注册表（Z1）。
 *
 * 独立插件把自己的 Typert Remote 服务声明给 Zen，Zen 才知道哪些端点可以转发、
 * 哪些按会话授权。这里是唯一的登记入口：`createSessionRpcRegistry(ctx, isReserved)`
 * 返回 `{ service, lookup }`，由 index.ts 在 apply() 内调用并
 * `ctx.provide('zenSessionRpc', registry.service)`。
 *
 * 归属不靠自报：注册时的调用方必须由 Cordis 追踪得到（`Symbol.for('cordis.caller')`），
 * 且其 fiber 必须是绑定该 wire namespace 的真实 provider 的 fiber 或其注入后代；
 * provider 必须自带冻结的 `typertRemote` binding，声明清单必须与 provider 实例自有
 * 只读数据属性 `zenSessionRpcMethods` 逐项一致；清单可以是 provider 原型上 Typert
 * Remote 方法的子集，但每个声明方法都必须有对应的 Remote 元数据。任一条不满足即抛出
 * {@link SessionRpcRegistrationError}，不产生任何登记。
 *
 * 每个注册表实例独立持有自己的登记，不与任何其他实例或 root context 共享状态。
 * 实例的 service 一旦不再被提供即永久退役：登记全部丢弃，`lookup` 此后一律返回
 * `undefined`，`register` 一律拒绝，因此旧 `lookup` 永远看不到替换者登记的规则。
 * 替换者由 Cordis 重新注入 provider 后自行登记，返回新的规则对象。
 *
 * 本模块不导入 Cordis 运行值：只用 `import type` 取类型，符号按 `Symbol.for` 绑定，
 * 避免构建产物在运行期依赖本包 dev 副本里的 Cordis。
 */
import type { Context } from '@deepseek-ai/cordis';
/** One declared endpoint rule: served locally, or forwarded for one authorized session. */
export type SessionRpcRule = {
    readonly kind: 'local';
} | {
    readonly kind: 'session';
    readonly field: 'request.sessionId';
};
/** Endpoint (`namespace/method`) → rule, or `undefined` when nothing valid is registered. */
export type SessionRpcLookup = (endpoint: string) => SessionRpcRule | undefined;
/** What a provider passes to {@link SessionRpcService.register}. */
export interface SessionRpcDeclaration {
    /** Wire namespace the provider itself binds through Typert. */
    readonly namespace: string;
    /** Endpoint methods keyed by method name; must equal the provider's own manifest. */
    readonly methods: Readonly<Record<string, SessionRpcRule>>;
}
/** The `zenSessionRpc` service face. Cordis traces its callers through `this`. */
export interface SessionRpcService {
    /**
     * Register one provider's own RPC declarations.
     * @param declaration - namespace and the complete method manifest of that provider.
     * @returns an idempotent disposer that drops this registration.
     * @throws {SessionRpcRegistrationError} when the declaration is malformed, reserved,
     * undeclared by the real provider, registered by an outside caller, or duplicated.
     */
    register(declaration: SessionRpcDeclaration): () => void;
}
/** The registry handed to index.ts: the providable service plus a `this`-free lookup. */
export interface SessionRpcRegistry {
    readonly service: SessionRpcService;
    readonly lookup: SessionRpcLookup;
}
/** Every refusal of {@link SessionRpcService.register}; `reason` is machine-readable. */
export declare class SessionRpcRegistrationError extends TypeError {
    /** Stable refusal reason, e.g. `'reserved-endpoint'`. */
    readonly reason: string;
    /**
     * @param reason - stable machine-readable refusal reason.
     * @param detail - what was refused, with the endpoint or namespace named.
     */
    constructor(reason: string, detail: string);
}
/**
 * Create the session RPC declaration registry for one Zen plugin context.
 * @param ctx - the context index.ts provides `zenSessionRpc` from; its reflect store
 * decides which provider currently owns each service key.
 * @param isReserved - reports whether an endpoint is one of Zen's own built-in methods;
 * a declared endpoint that collides with one is refused.
 * @returns the providable {@link SessionRpcService} and the `this`-free {@link SessionRpcLookup}.
 * @throws {TypeError} when `isReserved` is not a function.
 */
export declare function createSessionRpcRegistry(ctx: Context, isReserved: (endpoint: string) => boolean): SessionRpcRegistry;
//# sourceMappingURL=session-rpc.d.ts.map