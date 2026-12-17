import type {ComputationExecutor} from "./computation.mjs";
import { startBrowserSubscription, sendWebSocket, closeWebSocket } from "./subscriptions.mjs";
import type { HostSubscriptionExtension, SubscriptionEnvironment, SubscriptionSource } from "./subscriptions.mjs";
import { BrowserFiles } from "./file-capability.mjs";
import type {
  BrowserCapabilities,
  BrowserCapabilityOptions,
  CapabilityContext,
  ConsoleLevel,
  FetchReply,
  FetchReplyHead,
  FetchRequest,
  FetchTransaction,
  WorkerCapability,
} from "./capabilities.mjs";
import { createBrowserCapabilities } from "./capabilities.mjs";
import type { DomCapability } from "./dom.mjs";
import { abortReason, CapabilityError, HandleError, HostProtocolError } from "./errors.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import type { HandleCleanup, OpaqueHandle } from "./handles.mjs";
import {
  DEFAULT_HOST_BINARY_LIMIT,
  HOST_PROTOCOL_VERSION,
  decodeHostCompletion,
  decodeHostRequest,
  encodeHostCompletion,
  parseDecimal,
  parseUInt64,
  tryReadRequestId,
} from "./host-protocol.mjs";
import type {
  HostCompletionWire,
  HostDomCallWire,
  HostErrorCode,
  HostFetchPolicyWire,
  HostFetchRequestWire,
  HostOperationWire,
  HostProtocolLimits,
  HostRequestWire,
  HostValueWire,
} from "./host-protocol.mjs";
import type { BrowserCapabilityName } from "./manifest.mjs";
import { isBrowserCapabilityName, isHostExtensionName } from "./manifest.mjs";
import { ResourceScope } from "./scope.mjs";
import type { ScopedResource } from "./scope.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export interface BrowserEffectProviderOptions extends HostProtocolLimits {
  readonly allowedCapabilities: readonly BrowserCapabilityName[];
  readonly parentScope?: ResourceScope;
  /** A caller-owned table shared with worker handles or a custom DOM capability. */
  readonly handles?: OpaqueHandleTable;
  readonly extensions?: ReadonlyMap<string, HostExtension>;
  readonly computations?: ReadonlyMap<string, ComputationExecutor>;
  readonly subscriptions?: ReadonlyMap<string, HostSubscriptionExtension>;
  readonly setTimeout?: (callback: () => void, milliseconds: number) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeout?: (timer: ReturnType<typeof globalThis.setTimeout>) => void;
}

export interface HostExtensionContext extends CapabilityContext {
  readonly scope: ResourceScope;
  readonly handles: OpaqueHandleTable;
}

export type TextHostExtension = (payload: string, context: HostExtensionContext) => string | Promise<string>;
export type BinaryHostExtension = (payload: Uint8Array, context: HostExtensionContext) => Uint8Array | Promise<Uint8Array>;

/** Named extensions can accept text, bytes, or both, with matching result types. */
export type HostExtension = TextHostExtension | {
  readonly text?: TextHostExtension;
  readonly bytes?: BinaryHostExtension;
};

function validExtension(value: HostExtension): boolean {
  if (typeof value === "function") return true;
  return value !== null && typeof value === "object" &&
    (value.text === undefined || typeof value.text === "function") &&
    (value.bytes === undefined || typeof value.bytes === "function") &&
    (value.text !== undefined || value.bytes !== undefined);
}

export interface BrowserHostModule {
  readonly browserOptions?: BrowserCapabilityOptions;
  readonly capabilities?: BrowserCapabilities;
  readonly extensions?: ReadonlyMap<string, HostExtension>;
  readonly computations?: ReadonlyMap<string, ComputationExecutor>;
  readonly subscriptions?: ReadonlyMap<string, HostSubscriptionExtension>;
}

export function combineBrowserHostModules(modules: readonly BrowserHostModule[]): {
  capabilities: BrowserCapabilities;
  extensions: ReadonlyMap<string, HostExtension>;
  computations: ReadonlyMap<string, ComputationExecutor>;
  subscriptions: ReadonlyMap<string, HostSubscriptionExtension>;
} {
  const supplied = new Set<string>();
  const browserOptions: BrowserCapabilityOptions = {};
  const optionNames = new Set<string>();
  for (const module of modules) {
    for (const [name, value] of Object.entries(module.browserOptions ?? {})) {
      if (optionNames.has(name)) throw new TypeError(`duplicate browser option ${name}`);
      optionNames.add(name);
      Object.assign(browserOptions, { [name]: value });
    }
  }
  const capabilities = { ...createBrowserCapabilities(browserOptions) };
  const extensions = new Map<string, HostExtension>();
  const computations = new Map<string, ComputationExecutor>();
  const subscriptions = new Map<string, HostSubscriptionExtension>();
  for (const module of modules) {
    for (const [name, capability] of Object.entries(module.capabilities ?? {})) {
      if (supplied.has(name)) throw new TypeError(`duplicate browser capability ${name}`);
      supplied.add(name);
      Object.assign(capabilities, { [name]: capability });
    }
    for (const [name, computation] of module.computations ?? []) {
      if (computations.has(name)) throw new TypeError(`duplicate computation ${name}`);
      if (!isHostExtensionName(name) || typeof computation.run !== "function") throw new TypeError(`invalid computation ${name}`);
      computations.set(name, computation);
    }
    for (const [name, subscription] of module.subscriptions ?? []) {
      if (subscriptions.has(name)) throw new TypeError(`duplicate subscription extension ${name}`);
      if (!isHostExtensionName(name) || typeof subscription !== "function") throw new TypeError(`invalid subscription extension ${name}`);
      subscriptions.set(name, subscription);
    }
    for (const [name, extension] of module.extensions ?? []) {
      if (extensions.has(name)) throw new TypeError(`duplicate host extension ${name}`);
      if (!isHostExtensionName(name) || !validExtension(extension)) throw new TypeError(`invalid host extension ${name}`);
      extensions.set(name, extension);
    }
  }
  return { capabilities, extensions, computations, subscriptions };
}

interface PendingEffect {
  readonly controller: AbortController;
  readonly scope: ResourceScope;
  readonly removeScopeAbort: () => void;
}

interface RetainedFetchTransaction {
  readonly transaction: FetchTransaction;
  readonly controller: AbortController;
  dispose(reason?: unknown): Promise<void>;
}

const u64Maximum = (1n << 64n) - 1n;

function success(requestId: string, value: HostValueWire): HostCompletionWire {
  return Object.freeze({ version: HOST_PROTOCOL_VERSION, requestId, kind: "success", value });
}

function failure(requestId: string, code: HostErrorCode, message: string): HostCompletionWire {
  return Object.freeze({ version: HOST_PROTOCOL_VERSION, requestId, kind: "failure", error: Object.freeze({ code, message }) });
}

function requestKey(scope: OpaqueHandle, requestId: string): string {
  return `${scope.slot}:${scope.generation}:${requestId}`;
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1024 * 1024);
  return String(error).slice(0, 1024 * 1024);
}

function abortError(messageText: string): Error {
  if (typeof DOMException === "function") return new DOMException(messageText, "AbortError");
  const error = new Error(messageText);
  error.name = "AbortError";
  return error;
}

/** Executes Lean's explicit asynchronous browser effects outside synchronous Wasm calls. */
export class BrowserEffectProvider implements ScopedResource {
  readonly #capabilities: BrowserCapabilities;
  readonly #allowed: ReadonlySet<BrowserCapabilityName>;
  readonly #limits: HostProtocolLimits;
  readonly #maxBinaryBytes: number;
  readonly #maxTextScalars: number;
  readonly #root: ResourceScope;
  readonly #scopeHandles: OpaqueHandleTable;
  readonly #handles: OpaqueHandleTable;
  readonly #files: BrowserFiles;
  readonly #extensions: ReadonlyMap<string, HostExtension>;
  readonly #computations: ReadonlyMap<string, ComputationExecutor>;
  readonly #subscriptions: ReadonlyMap<string, HostSubscriptionExtension>;
  readonly #setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof globalThis.setTimeout>;
  readonly #clearTimeout: (timer: ReturnType<typeof globalThis.setTimeout>) => void;
  readonly #pending = new Map<string, PendingEffect>();
  #closed = false;

  constructor(capabilities: BrowserCapabilities, options: BrowserEffectProviderOptions) {
    if (options === undefined || !Array.isArray(options.allowedCapabilities)) {
      throw new TypeError("allowedCapabilities must be supplied explicitly");
    }
    const allowed = new Set<BrowserCapabilityName>();
    for (const capability of options.allowedCapabilities) {
      if (!isBrowserCapabilityName(capability)) throw new TypeError(`unknown allowed capability ${String(capability)}`);
      if (allowed.has(capability)) throw new TypeError(`duplicate allowed capability ${capability}`);
      allowed.add(capability);
    }
    this.#capabilities = capabilities;
    this.#extensions = new Map(options.extensions);
    this.#computations = new Map(options.computations);
    for (const [name, computation] of this.#computations) {
      if (!isHostExtensionName(name) || typeof computation.run !== "function") throw new TypeError(`invalid computation ${name}`);
    }
    this.#subscriptions = new Map(options.subscriptions);
    for (const [name, handler] of this.#subscriptions) {
      if (!isHostExtensionName(name) || typeof handler !== "function") throw new TypeError(`invalid subscription extension ${name}`);
    }
    for (const [name, handler] of this.#extensions) {
      if (!isHostExtensionName(name) || !validExtension(handler)) throw new TypeError(`invalid host extension ${name}`);
    }
    this.#allowed = allowed;
    this.#limits = {
      ...(options.maxJsonChars === undefined ? {} : { maxJsonChars: options.maxJsonChars }),
      ...(options.maxBinaryBytes === undefined ? {} : { maxBinaryBytes: options.maxBinaryBytes }),
      ...(options.maxTextScalars === undefined ? {} : { maxTextScalars: options.maxTextScalars }),
      ...(options.maxHeaders === undefined ? {} : { maxHeaders: options.maxHeaders }),
    };
    this.#maxBinaryBytes = options.maxBinaryBytes ?? DEFAULT_HOST_BINARY_LIMIT;
    this.#maxTextScalars = options.maxTextScalars ?? 1024 * 1024;
    if (!Number.isSafeInteger(this.#maxBinaryBytes) || this.#maxBinaryBytes <= 0) throw new RangeError("maxBinaryBytes must be a positive safe integer");
    if (!Number.isSafeInteger(this.#maxTextScalars) || this.#maxTextScalars <= 0) throw new RangeError("maxTextScalars must be a positive safe integer");
    this.#root = options.parentScope === undefined ? new ResourceScope() : options.parentScope.fork();
    this.#scopeHandles = OpaqueHandleTable.scoped(this.#root);
    const domHandles = capabilities.dom?.handles;
    if (options.handles !== undefined && domHandles !== undefined && options.handles !== domHandles) {
      throw new TypeError("effect provider handles must match the DOM capability handle table");
    }
    const borrowedHandles = options.handles ?? domHandles;
    this.#handles = borrowedHandles ?? this.#root.use(new OpaqueHandleTable());
    this.#files = new BrowserFiles(this.#handles);
    this.#setTimeout = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    this.#clearTimeout = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    if (typeof this.#setTimeout !== "function" || typeof this.#clearTimeout !== "function") {
      throw new TypeError("Fetch deadline timers must be functions");
    }
  }

  get closed(): boolean { return this.#closed; }
  get pending(): number { return this.#pending.size; }

  allows(capability: BrowserCapabilityName): boolean { return this.#allowed.has(capability); }

  subscribe(scope: OpaqueHandle, source: Exclude<SubscriptionSource, {kind: "dom"}>,
    environment: SubscriptionEnvironment, emit: (payload: unknown) => void,
    fail: (error: import("./host-protocol.mjs").HostFailureWire) => void): ResourceScope {
    this.#requireAllowed(source.kind === "extension" ? `extension:${source.name}` : source.kind === "webSocket" ? "websocket" : "dom");
    const owner = this.#scopeHandles.get<ResourceScope>(scope, "host-object");
    return startBrowserSubscription(source, owner, this.#handles, this.#subscriptions, environment,
      this.#maxBinaryBytes, emit, fail);
  }

  retainFile(scope: OpaqueHandle, file: File): OpaqueHandle {
    this.#requireAllowed("files");
    return this.#files.retain(this.#scopeHandles.get<ResourceScope>(scope, "host-object"), file);
  }

  /** Opens a request scope and returns its generation-tagged wire handle. */
  openScope(parent?: OpaqueHandle): OpaqueHandle {
    this.#assertOpen();
    const owner = parent === undefined ? this.#root : this.#scopeHandles.get<ResourceScope>(parent, "host-object");
    const child = owner.fork();
    return this.#scopeHandles.retain(owner, "host-object", child, scope => scope.dispose());
  }

  /** Aborts in-flight effects in the scope, releases its resources, and invalidates its wire handle. */
  async closeScope(scope: OpaqueHandle, reason: unknown = abortError("host scope was disposed")): Promise<void> {
    if (this.#closed) return this.#root.dispose(reason);
    const resource = this.#scopeHandles.get<ResourceScope>(scope, "host-object");
    try {
      await resource.dispose(reason);
    } finally {
      if (this.#scopeHandles.has(scope)) await this.#scopeHandles.release(scope);
    }
  }

  retainDomNode(scope: OpaqueHandle, node: Element, removeOnDispose = false): OpaqueHandle {
    this.#requireAllowed("dom");
    const resourceScope = this.#scopeHandles.get<ResourceScope>(scope, "host-object");
    const dom = this.#required("dom", this.#capabilities.dom);
    return dom.handles.retain(resourceScope, "dom-node", node, removeOnDispose ? value => value.remove() : undefined);
  }

  retainWorker(
    scope: OpaqueHandle,
    worker: WorkerCapability,
    cleanup?: HandleCleanup<WorkerCapability>,
  ): OpaqueHandle {
    this.#requireAllowed("worker");
    const resourceScope = this.#scopeHandles.get<ResourceScope>(scope, "host-object");
    return this.#handles.retain(resourceScope, "worker", worker, cleanup);
  }

  /** Abort a request in its owning scope; request IDs may repeat in other scopes. */
  cancel(scope: OpaqueHandle, requestId: string, reason: unknown = abortError("host request was cancelled")): boolean {
    parseUInt64(requestId, "requestId");
    if (!this.#scopeHandles.has(scope, "host-object")) return false;
    const pending = this.#pending.get(requestKey(scope, requestId));
    if (pending === undefined) return false;
    pending.controller.abort(reason);
    return true;
  }

  /** The caller may cancel until it consumes the completion, including a newly opened handle. */
  async handle(value: unknown, cancellation?: AbortSignal): Promise<HostCompletionWire> {
    let request: HostRequestWire;
    try { request = decodeHostRequest(value, this.#limits); }
    catch (error) { return failure(tryReadRequestId(value, this.#limits.maxJsonChars) ?? "0", "malformed", this.#message(error)); }
    return this.#execute(request, cancellation);
  }

  async handleJson(value: string): Promise<string> {
    const controller = new AbortController();
    const completion = await this.handle(value, controller.signal);
    try { return encodeHostCompletion(completion, this.#limits); }
    catch (error) {
      controller.abort(error);
      throw error;
    }
  }

  async dispose(): Promise<void> {
    const reason = abortError("effect provider was disposed");
    if (!this.#closed) {
      this.#closed = true;
      for (const pending of this.#pending.values()) pending.controller.abort(reason);
    }
    await this.#root.dispose(reason);
  }

  async #execute(request: HostRequestWire, cancellation?: AbortSignal): Promise<HostCompletionWire> {
    if (this.#closed) return failure(request.requestId, "disposed", "effect provider is disposed");
    let scope: ResourceScope;
    try { scope = this.#scopeHandles.get<ResourceScope>(request.scope, "host-object"); }
    catch (error) { return this.#failureFor(request.requestId, error); }
    if (!scope.active) return failure(request.requestId, "disposed", "host scope is disposed");
    const key = requestKey(request.scope, request.requestId);
    if (this.#pending.has(key)) return failure(request.requestId, "malformed", "requestId is already pending in this scope");

    const controller = new AbortController();
    const signal = cancellation ? AbortSignal.any([controller.signal, cancellation]) : controller.signal;
    if (signal.aborted) return failure(request.requestId, "cancelled", this.#message(abortReason(signal)));
    const scopeAborted = () => controller.abort(scope.signal.reason ?? abortError("host scope was disposed"));
    scope.signal.addEventListener("abort", scopeAborted, { once: true });
    const removeScopeAbort = () => scope.signal.removeEventListener("abort", scopeAborted);
    this.#pending.set(key, { controller, scope, removeScopeAbort });
    let rejectAborted!: (reason: unknown) => void;
    const aborted = new Promise<never>((_resolve, reject) => { rejectAborted = reject; });
    const onAbort = () => rejectAborted(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await Promise.race([
        this.#dispatch(request.operation, { signal, scope }),
        aborted,
      ]);
      if (signal.aborted) throw signal.reason;
      try { return decodeHostCompletion(success(request.requestId, result), this.#limits); }
      catch (error) {
        if (result.kind === "handle") controller.abort(error);
        return failure(request.requestId, "hostException", this.#message(error));
      }
    } catch (error) {
      return this.#failureFor(request.requestId, error, signal, scope);
    } finally {
      signal.removeEventListener("abort", onAbort);
      removeScopeAbort();
      this.#pending.delete(key);
    }
  }

  #handleResult(handle: OpaqueHandle, signal: AbortSignal): HostValueWire {
    // Cancellation can still win while the completion waits in the application queue.
    this.#handles.releaseOnAbort(handle, signal);
    return {kind: "handle", value: handle};
  }

  async #dispatch(
    operation: HostOperationWire,
    context: { readonly scope: ResourceScope; readonly signal: AbortSignal },
  ): Promise<HostValueWire> {
    switch (operation.kind) {
      case "compute": {
        this.#requireAllowed(`computation:${operation.name}`);
        const computation = this.#computations.get(operation.name);
        if (!computation) throw new CapabilityError(`computation:${operation.name}`, "unavailable", `computation ${operation.name} is not installed`);
        const result = await computation.run(Uint8Array.from(operation.payload), context);
        return {kind: "bytes", value: this.#encodeBytes(result, "computation result")};
      }
      case "extension": {
        this.#requireAllowed(`extension:${operation.name}`);
        const extension = this.#extensions.get(operation.name);
        if (!extension) throw new CapabilityError(`extension:${operation.name}`, "unavailable", `host extension ${operation.name} is not installed`);
        const extensionContext = {...context, handles: this.#handles};
        if ("payloadType" in operation) {
          const handler = typeof extension === "function" ? undefined : extension.bytes;
          if (!handler) throw new CapabilityError(`extension:${operation.name}`, "unavailable", `host extension ${operation.name} does not accept binary payloads`);
          const bytes = await handler(Uint8Array.from(operation.payload), extensionContext);
          return {kind: "bytes", value: this.#encodeBytes(bytes, "host extension result")};
        }
        const handler = typeof extension === "function" ? extension : extension.text;
        if (!handler) throw new CapabilityError(`extension:${operation.name}`, "unavailable", `host extension ${operation.name} does not accept text payloads`);
        const value = await handler(operation.payload, extensionContext);
        return { kind: "text", value };
      }
      case "consoleWrite": {
        this.#requireAllowed("console");
        const level: ConsoleLevel = operation.level === "warning" ? "warn" : operation.level;
        await this.#required("console", this.#capabilities.console).write(level, operation.message);
        return { kind: "unit" };
      }
      case "monotonicNanos": {
        this.#requireAllowed("monotonic-clock");
        const nanoseconds = this.#required("monotonic-clock", this.#capabilities.monotonicClock).nowNanoseconds();
        if (nanoseconds < 0n || nanoseconds > u64Maximum) throw new CapabilityError("monotonic-clock", "failed", "timestamp is outside UInt64 range");
        return { kind: "timestamp", nanoseconds: nanoseconds.toString() };
      }
      case "sleep": {
        this.#requireAllowed("timer");
        const milliseconds = parseUInt64(operation.milliseconds, "sleep milliseconds");
        if (milliseconds > 0x7fffffffn) throw new HostProtocolError("sleep milliseconds exceeds the browser timer range");
        await this.#required("timer", this.#capabilities.timer).sleep(Number(milliseconds), context);
        return { kind: "unit" };
      }
      case "fetch": {
        this.#requireAllowed("fetch");
        if (operation.request.body.kind !== "buffered") throw new HostProtocolError("buffered Fetch requires a buffered request body");
        const body = Uint8Array.from(operation.request.body.bytes);
        const bodyForbidden = operation.request.method === "GET" || operation.request.method === "HEAD";
        if (bodyForbidden && body.byteLength !== 0) {
          throw new HostProtocolError(`${operation.request.method} requests cannot contain a body`);
        }
        const response = await this.#fetch(this.#fetchRequest(operation.request, bodyForbidden ? undefined : body), operation.request.policy, context);
        return { kind: "fetchResponse", value: {
          url: response.url,
          status: response.status,
          statusText: response.statusText,
          responseType: response.responseType,
          headers: response.headers.map(([name, value]) => ({ name, value })),
          body: this.#encodeBytes(response.body, "fetch response"),
        } };
      }
      case "fetchOpen": {
        this.#requireAllowed("fetch");
        const input = operation.request.body.kind === "buffered"
          ? Uint8Array.from(operation.request.body.bytes)
          : { kind: "stream" as const, ...(operation.request.body.expectedBytes === null
            ? {}
            : { expectedBytes: Number(BigInt(operation.request.body.expectedBytes)) }) };
        const retained = await this.#openFetchTransaction(this.#fetchRequest(operation.request, input), operation.request.policy, context);
        const {signal, scope} = context;
        try {
          signal.throwIfAborted();
          const handle = this.#handles.retain(scope, "fetch", retained, value => value.dispose());
          return this.#handleResult(handle, signal);
        } catch (error) {
          await retained.dispose(error);
          throw error;
        }
      }
      case "fetchWrite": {
        const retained = this.#fetchTransaction(context.scope, operation.transaction);
        const chunk = Uint8Array.from(operation.chunk);
        await this.#fetchTransactionCall(retained, context, transactionContext =>
          retained.transaction.write(chunk, transactionContext));
        return { kind: "unit" };
      }
      case "fetchFinish": {
        const retained = this.#fetchTransaction(context.scope, operation.transaction);
        const response = await this.#fetchTransactionCall(retained, context, transactionContext =>
          retained.transaction.finish(transactionContext));
        return { kind: "fetchResponseHead", value: this.#fetchHead(response) };
      }
      case "fetchRead": {
        const retained = this.#fetchTransaction(context.scope, operation.transaction);
        const bytes = await this.#fetchTransactionCall(retained, context, transactionContext =>
          retained.transaction.read(Number(BigInt(operation.maximumBytes)), transactionContext));
        return bytes === null ? { kind: "unit" } : { kind: "bytes", value: this.#encodeBytes(bytes, "fetch response chunk") };
      }
      case "fetchClose": {
        this.#fetchTransaction(context.scope, operation.transaction);
        await this.#handles.release(operation.transaction);
        return { kind: "unit" };
      }
      case "webSocketSend": {
        this.#requireAllowed("websocket");
        const data = operation.data.kind === "text" ? operation.data.value : operation.data.value;
        sendWebSocket(this.#handles, context.scope, operation.socket, data, this.#maxBinaryBytes);
        return {kind: "unit"};
      }
      case "webSocketClose": {
        this.#requireAllowed("websocket");
        closeWebSocket(this.#handles, context.scope, operation.socket, operation.code, operation.reason);
        return {kind: "unit"};
      }
      case "storageGet": {
        this.#requireAllowed("storage");
        const value = await this.#required("storage", this.#capabilities.storage).get(operation.area, operation.key);
        return value === null ? { kind: "unit" } : { kind: "text", value };
      }
      case "storageSet": {
        this.#requireAllowed("storage");
        await this.#required("storage", this.#capabilities.storage).set(operation.area, operation.key, operation.value);
        return { kind: "unit" };
      }
      case "storageRemove": {
        this.#requireAllowed("storage");
        await this.#required("storage", this.#capabilities.storage).remove(operation.area, operation.key);
        return { kind: "unit" };
      }
      case "randomBytes": {
        this.#requireAllowed("random");
        const count = parseDecimal(operation.count, "random byte count");
        if (count > BigInt(Number.MAX_SAFE_INTEGER)) throw new HostProtocolError("random byte count exceeds the JavaScript safe-integer range");
        if (count > BigInt(this.#maxBinaryBytes)) throw new HostProtocolError(`random byte count exceeds ${this.#maxBinaryBytes}`);
        return { kind: "bytes", value: this.#encodeBytes(this.#required("random", this.#capabilities.random).bytes(Number(count)), "random result") };
      }
      case "workerCall": {
        this.#requireAllowed("worker");
        const worker = this.#handles.get<WorkerCapability>(operation.worker, "worker", context.scope);
        const result = await worker.call("invoke", Uint8Array.from(operation.payload), context);
        return { kind: "bytes", value: this.#encodeBytes(result, "worker result") };
      }
      case "fileRead": {
        this.#requireAllowed("files");
        const bytes = await this.#files.read(context.scope, operation.file,
          parseUInt64(operation.offset, "file offset"),
          parseUInt64(operation.maximumBytes, "file read size"), this.#maxBinaryBytes);
        return { kind: "bytes", value: this.#encodeBytes(bytes, "file read") };
      }
      case "fileRelease": {
        this.#requireAllowed("files");
        await this.#files.release(context.scope, operation.file);
        return { kind: "unit" };
      }
      case "readFile": {
        this.#requireAllowed("virtual-filesystem");
        const result = await this.#required("virtual-filesystem", this.#capabilities.virtualFileSystem).readFile(operation.path, context);
        return { kind: "bytes", value: this.#encodeBytes(result, "file result") };
      }
      case "writeFile": {
        this.#requireAllowed("virtual-filesystem");
        const contents = Uint8Array.from(operation.contents);
        await this.#required("virtual-filesystem", this.#capabilities.virtualFileSystem).writeFile(operation.path, contents, context);
        return { kind: "unit" };
      }
      case "removeFile": {
        this.#requireAllowed("virtual-filesystem");
        await this.#required("virtual-filesystem", this.#capabilities.virtualFileSystem).removeFile(operation.path, context);
        return { kind: "unit" };
      }
      case "domQuery": {
        this.#requireAllowed("dom");
        const result = this.#required("dom", this.#capabilities.dom).querySelector(operation.selector, context.scope);
        return result === null ? { kind: "unit" } : this.#handleResult(result, context.signal);
      }
      case "domCreate": {
        this.#requireAllowed("dom");
        const result = this.#required("dom", this.#capabilities.dom).createElement(operation.tagName, context.scope);
        return this.#handleResult(result, context.signal);
      }
      case "domCall": {
        this.#requireAllowed("dom");
        const dom = this.#required("dom", this.#capabilities.dom);
        dom.handles.get(operation.target, "dom-node", context.scope);
        if (operation.operation === "appendChild") {
          dom.handles.get(operation.payload.child, "dom-node", context.scope);
        }
        return this.#dispatchDom(dom, operation);
      }
    }
  }

  async #dispatchDom(dom: DomCapability, call: HostDomCallWire): Promise<HostValueWire> {
    switch (call.operation) {
      case "read": case "write": case "invoke": case "getSelection": case "setSelection": {
        if (!dom.access) throw new CapabilityError("dom", "unavailable", "DOM property, method, and selection access is unavailable");
        const value = await dom.access(call.target, call);
        return call.operation === "write" || call.operation === "setSelection" ? {kind: "unit"} : {kind: "text", value: JSON.stringify(value)};
      }
      case "setText": {
        dom.setText(call.target, call.payload.value);
        return {kind: "unit"};
      }
      case "setAttribute": {
        dom.setAttribute(call.target, call.payload.name, call.payload.value);
        return {kind: "unit"};
      }
      case "appendChild": {
        dom.appendChild(call.target, call.payload.child);
        return {kind: "unit"};
      }
      case "remove":
        await dom.remove(call.target);
        return {kind: "unit"};
      case "release":
        await dom.release(call.target);
        return {kind: "unit"};
    }
  }

  #fetchRequest(
    request: HostFetchRequestWire,
    body: FetchRequest["body"],
  ): FetchRequest {
    const authentication = request.authentication.kind === "anonymous"
      ? { kind: "anonymous" as const }
      : { kind: "required" as const, permission: request.authentication.permission };
    const originPolicy = request.originPolicy.kind === "allowed"
      ? { kind: "allowed" as const, origins: request.originPolicy.origins }
      : { kind: request.originPolicy.kind } as const;
    return {
      url: request.url,
      method: request.method,
      headers: request.headers.map(header => [header.name, header.value] as const),
      ...(body === undefined ? {} : { body }),
      authentication,
      credentials: request.credentials,
      redirect: request.redirect,
      originPolicy,
      requestByteLimit: Number(BigInt(request.limits.requestBytes)),
      responseByteLimit: Number(BigInt(request.limits.responseBytes)),
      headerByteLimit: Number(BigInt(request.limits.headerBytes)),
    };
  }

  #fetchHead(response: FetchReplyHead) {
    return {
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      responseType: response.responseType,
      headers: response.headers.map(([name, value]) => ({ name, value })),
    } as const;
  }

  #fetchTransaction(scope: ResourceScope, handle: OpaqueHandle): RetainedFetchTransaction {
    this.#requireAllowed("fetch");
    return this.#handles.get<RetainedFetchTransaction>(handle, "fetch", scope);
  }

  async #fetchTransactionCall<Value>(
    retained: RetainedFetchTransaction,
    context: CapabilityContext & { readonly scope: ResourceScope },
    call: (context: CapabilityContext) => Promise<Value>,
  ): Promise<Value> {
    const controller = new AbortController();
    const abort = (signal: AbortSignal) => {
      const reason = abortReason(signal);
      controller.abort(reason);
      // The retained handle joins this same promise on close or scope disposal.
      void retained.dispose(reason).catch(() => undefined);
    };
    const transactionAborted = () => abort(retained.controller.signal);
    const commandAborted = () => abort(context.signal!);
    if (retained.controller.signal.aborted) transactionAborted();
    else retained.controller.signal.addEventListener("abort", transactionAborted, { once: true });
    if (context.signal?.aborted) commandAborted();
    else context.signal?.addEventListener("abort", commandAborted, { once: true });
    let rejectStopped!: (reason?: unknown) => void;
    const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
    const stoppedByAbort = () => rejectStopped(abortReason(controller.signal));
    controller.signal.addEventListener("abort", stoppedByAbort, { once: true });
    try {
      if (controller.signal.aborted) throw abortReason(controller.signal);
      return await Promise.race([call({ ...context, signal: controller.signal }), stopped]);
    } finally {
      retained.controller.signal.removeEventListener("abort", transactionAborted);
      context.signal?.removeEventListener("abort", commandAborted);
      controller.signal.removeEventListener("abort", stoppedByAbort);
    }
  }

  async #openFetchTransaction(
    request: FetchRequest,
    policy: HostFetchPolicyWire | undefined,
    context: CapabilityContext & { readonly scope: ResourceScope },
  ): Promise<RetainedFetchTransaction> {
    const capability = this.#required("fetch", this.#capabilities.fetch);
    if (capability.open === undefined) {
      throw new CapabilityError("fetch", "unavailable", "streaming fetch transactions are unavailable");
    }
    if (policy !== undefined && (policy.retry !== "never" || policy.attempts !== 1)) {
      throw new HostProtocolError("streaming fetch transactions do not support replay retries");
    }
    const controller = new AbortController();
    const propagate = () => controller.abort(abortReason(context.signal!));
    if (context.signal?.aborted) propagate();
    else context.signal?.addEventListener("abort", propagate, { once: true });
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    if (policy !== undefined) {
      const timeout = new CapabilityError("fetch", "timeout", `fetch timed out after ${policy.timeoutMs} milliseconds`);
      timer = this.#setTimeout(() => controller.abort(timeout), Number(BigInt(policy.timeoutMs)));
    }
    let transaction: FetchTransaction | undefined;
    let disposal: Promise<void> | undefined;
    const dispose = (reason: unknown = abortError("fetch transaction was closed")): Promise<void> => {
      if (disposal) return disposal;
      disposal = Promise.resolve().then(() => transaction?.dispose(reason));
      context.signal?.removeEventListener("abort", propagate);
      if (timer !== undefined) this.#clearTimeout(timer);
      controller.abort(reason);
      return disposal;
    };
    try {
      let rejectStopped!: (reason?: unknown) => void;
      const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
      const aborted = () => rejectStopped(abortReason(controller.signal));
      controller.signal.addEventListener("abort", aborted, { once: true });
      try {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        const opening = Promise.resolve().then(() => capability.open!(request, { ...context, signal: controller.signal }));
        try {
          transaction = await Promise.race([opening, stopped]);
        } catch (error) {
          // Only an open that lost the race needs separate late cleanup.
          void opening.then(value => value.dispose(error)).catch(() => undefined);
          throw error;
        }
        if (controller.signal.aborted) throw abortReason(controller.signal);
      } finally {
        controller.signal.removeEventListener("abort", aborted);
      }
      return { transaction, controller, dispose };
    } catch (error) {
      await dispose(error);
      throw error;
    } finally {
      context.signal?.removeEventListener("abort", propagate);
    }
  }

  async #fetch(
    request: FetchRequest,
    policy: HostFetchPolicyWire | undefined,
    context: CapabilityContext & { readonly scope: ResourceScope },
  ): Promise<FetchReply> {
    const capability = this.#required("fetch", this.#capabilities.fetch);
    if (policy === undefined) {
      try {
        return await capability.request(request, context);
      } catch (error) {
        // The precise network code belongs to the opt-in retry policy.
        if (error instanceof CapabilityError && error.code === "network") {
          throw new CapabilityError("fetch", "failed", error.message, error);
        }
        throw error;
      }
    }

    const controller = new AbortController();
    const propagateCancellation = (): void => controller.abort(abortReason(context.signal!));
    if (context.signal?.aborted) propagateCancellation();
    else context.signal?.addEventListener("abort", propagateCancellation, { once: true });

    const timeout = new CapabilityError(
      "fetch",
      "timeout",
      `fetch timed out after ${policy.timeoutMs} milliseconds`,
    );
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let rejectStopped: (() => void) | undefined;
    try {
      if (controller.signal.aborted) throw abortReason(controller.signal);
      let stop!: (reason: unknown) => void;
      const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
      rejectStopped = (): void => stop(abortReason(controller.signal));
      controller.signal.addEventListener("abort", rejectStopped, { once: true });
      timer = this.#setTimeout(() => controller.abort(timeout), Number(BigInt(policy.timeoutMs)));
      for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        try {
          return await Promise.race([
            capability.request(request, { ...context, signal: controller.signal }),
            stopped,
          ]);
        } catch (error) {
          if (controller.signal.aborted) throw abortReason(controller.signal);
          if (!(error instanceof CapabilityError) || error.code !== "network") throw error;
          if (attempt === policy.attempts) {
            throw error;
          }
        }
      }
      throw new CapabilityError("fetch", "network", "fetch exhausted its bounded attempts");
    } finally {
      if (timer !== undefined) this.#clearTimeout(timer);
      if (rejectStopped !== undefined) controller.signal.removeEventListener("abort", rejectStopped);
      context.signal?.removeEventListener("abort", propagateCancellation);
    }
  }

  #requireAllowed(capability: BrowserCapabilityName): void {
    if (!this.#allowed.has(capability)) throw new CapabilityError(capability, "unavailable", `capability ${capability} was not declared`);
  }

  #required<Name extends string, Value>(name: Name, value: Value | undefined): Value {
    if (value === undefined) throw new CapabilityError(name, "unavailable", `${name} capability is unavailable`);
    return value;
  }

  #failureFor(requestId: string, error: unknown, signal?: AbortSignal, scope?: ResourceScope): HostCompletionWire {
    if (scope !== undefined && !scope.active) return failure(requestId, "disposed", "host scope is disposed");
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return failure(requestId, "cancelled", this.#message(error));
    if (error instanceof HostProtocolError) return failure(requestId, "malformed", this.#message(error));
    if (error instanceof HandleError) return failure(requestId, error.code === "table-disposed" ? "disposed" : "invalidHandle", this.#message(error));
    if (error instanceof CapabilityError) {
      if (error.code === "unavailable") return failure(requestId, "unavailable", this.#message(error));
      if (error.code === "invalid-input") return failure(requestId, "malformed", this.#message(error));
      if (error.code === "timeout") return failure(requestId, "timeout", this.#message(error));
      if (error.code === "network") return failure(requestId, "network", this.#message(error));
      if (error.code === "limit") return failure(requestId, "limit", this.#message(error));
    }
    return failure(requestId, "hostException", this.#message(error));
  }

  #encodeBytes(value: Uint8Array, label: string): Uint8Array {
    if (!isUint8Array(value)) throw new CapabilityError(label, "failed", `${label} must be a Uint8Array`);
    if (value.byteLength > this.#maxBinaryBytes) throw new CapabilityError(label, "limit", `${label} exceeds ${this.#maxBinaryBytes} bytes`);
    return Uint8Array.from(value);
  }

  #message(error: unknown): string {
    const validUnicode = new TextDecoder().decode(new TextEncoder().encode(message(error)));
    return [...validUnicode].slice(0, this.#maxTextScalars).join("");
  }

  #assertOpen(): void {
    if (this.#closed) throw new HandleError("table-disposed", "effect provider is disposed");
  }
}
