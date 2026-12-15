import { decodePacket, encodeJsonPacket } from "./packet.mjs";
import { isHostErrorCode, stringifyText } from "./host-protocol.mjs";
import type { ResourceScope } from "./scope.mjs";
import type { SubscriptionEnvironment } from "./subscriptions.mjs";
import { snapshotBrowserEvent } from "./event-snapshot.mjs";
import type { BrowserEventSnapshot } from "./event-snapshot.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";
import { WorkerProtocolError } from "./errors.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import type { HostCompletionWire } from "./host-protocol.mjs";
import {
  ApplicationProtocolError,
  decodeApplicationResponse,
  encodeCompletionCommand,
  encodeDispatchCommand,
  encodeQueryCommand,
  encodeControlCommand,
  encodeDisposeCommand,
  encodeEventCommand,
  encodeSubscriptionErrorCommand,
  encodeInitializeCommand,
  encodeReleaseCommand,
} from "./application-protocol.mjs";
import type {
  ApplicationFrame,
  ApplicationProtocolLimits,
  ApplicationRemoteError,
  ApplicationResponse,
  ApplicationResourceScopeWire,
  ApplicationSubscriptionWire,
} from "./application-protocol.mjs";

export type ApplicationInvoke = ((request: string) => Promise<string>) | {
  invokeBytes(request: Uint8Array): Uint8Array | Promise<Uint8Array>;
  invokeBytesSync?(request: Uint8Array): Uint8Array;
};

export interface LeanApplicationClientOptions<View = unknown, Output = unknown>
    extends ApplicationProtocolLimits {
  readonly session?: string;
  readonly maxQueuedCommands?: number;
  /** Overflow closes local resources, rejects disposal, and queues a best-effort Lean shutdown. */
  readonly maxWaitingCompletions?: number;
  readonly root?: ParentNode;
  readonly subscriptionEnvironment?: Omit<SubscriptionEnvironment, "root">;
  readonly onFrame?: (frame: ApplicationFrame<View, Output>) => void;
  readonly recoverView?: (frame: ApplicationFrame<View, Output>, error: unknown) => {
    readonly payload: unknown;
    decode(payload: unknown): View;
  } | null;
  readonly onOutput?: (output: Output, frame: ApplicationFrame<View, Output>) => void;
  readonly onError?: (error: unknown) => void;
}

export class ApplicationQueueError extends Error {
  readonly code: "overflow" | "disposed";

  constructor(code: ApplicationQueueError["code"], message: string) {
    super(message);
    this.name = "ApplicationQueueError";
    this.code = code;
  }
}

interface QueueJob {
  readonly run: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface InstalledSubscription {
  readonly source: ApplicationSubscriptionWire & { readonly source: Extract<import("./subscriptions.mjs").SubscriptionSource, {kind: "dom"}> };
  readonly target: EventTarget;
  readonly listener: EventListener;
}

export const APPLICATION_WINDOW_SELECTOR = ":window";
export const APPLICATION_DOCUMENT_SELECTOR = ":document";

let sessionCounter = 0;

function newSession(): string {
  sessionCounter += 1;
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  return randomUUID === undefined
    ? `lean-wasm-${Date.now().toString(36)}-${sessionCounter.toString(36)}`
    : randomUUID();
}

function sameHandle(left: OpaqueHandle, right: OpaqueHandle): boolean {
  return left.slot === right.slot && left.generation === right.generation;
}

function remoteError(response: ApplicationRemoteError): ApplicationProtocolError {
  return new ApplicationProtocolError("remote", `${response.code}: ${response.message}`);
}

function sameSubscription(left: ApplicationSubscriptionWire, right: ApplicationSubscriptionWire): boolean {
  return left.key === right.key && left.resourceScope === right.resourceScope &&
    JSON.stringify(left.source) === JSON.stringify(right.source);
}

export function snapshotApplicationEvent(event: Event, target?: Element): BrowserEventSnapshot {
  return snapshotBrowserEvent(event, target);
}

/**
 * Serializes application commands. Effects run concurrently, but their completions re-enter this
 * queue; DOM listeners carry only generation-tagged IDs.
 */
export class LeanApplicationClient<View = unknown, Output = unknown> {
  readonly #invoke: ApplicationInvoke;
  readonly #encode: (value: unknown) => string | Uint8Array;
  readonly #provider: BrowserEffectProvider;
  readonly #options: LeanApplicationClientOptions<View, Output>;
  readonly #session: string;
  readonly #scope: OpaqueHandle;
  readonly #maxQueuedCommands: number;
  readonly #maxWaitingCompletions: number;
  readonly #queue: QueueJob[] = [];
  readonly #waitingCompletions: QueueJob[] = [];
  readonly #effects = new Map<string, symbol>();
  readonly #effectScopes = new Map<string, { readonly key: string | null; readonly handle: OpaqueHandle }>();
  readonly #resourceScopes = new Map<string, { readonly parent: string | null; readonly handle: OpaqueHandle }>();
  readonly #hostSubscriptions = new Map<string, { source: ApplicationSubscriptionWire; scope: ResourceScope; targets: readonly (Element | null)[] }>();
  readonly #subscriptions = new Map<string, InstalledSubscription>();
  readonly #failedSubscriptions = new Map<string, ApplicationSubscriptionWire>();
  readonly #consumedSubscriptions = new Map<string, ApplicationSubscriptionWire>();
  #running?: QueueJob;
  #mayHaveSession = false;
  #initialized = false;
  #disposing = false;
  #disposed = false;
  #disposal?: Promise<void>;
  #revision = -1n;

  constructor(
    invoke: ApplicationInvoke,
    provider: BrowserEffectProvider,
    options: LeanApplicationClientOptions<View, Output> = {},
  ) {
    if (typeof invoke !== "function" && (invoke === null || typeof invoke !== "object" || typeof invoke.invokeBytes !== "function")) {
      throw new TypeError("application invoke must be a text function or a byte dispatcher");
    }
    this.#maxQueuedCommands = options.maxQueuedCommands ?? 1024;
    this.#maxWaitingCompletions = options.maxWaitingCompletions ?? 1024;
    if (!Number.isSafeInteger(this.#maxQueuedCommands) || this.#maxQueuedCommands <= 0) {
      throw new RangeError("maxQueuedCommands must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.#maxWaitingCompletions) || this.#maxWaitingCompletions <= 0) {
      throw new RangeError("maxWaitingCompletions must be a positive safe integer");
    }
    this.#invoke = invoke;
    this.#encode = typeof invoke === "function" ? stringifyText : encodeJsonPacket;
    this.#provider = provider;
    this.#options = options;
    this.#session = options.session ?? newSession();
    if (this.#session.length === 0 || this.#session.length > 256) {
      throw new TypeError("application session must contain between 1 and 256 characters");
    }
    this.#scope = provider.openScope();
  }

  get session(): string { return this.#session; }
  get initialized(): boolean { return this.#initialized; }
  get disposed(): boolean { return this.#disposed; }
  get queuedCommands(): number { return this.#queue.length; }
  get activeEffects(): number { return this.#effects.size; }
  get canRetainFiles(): boolean { return this.#provider.allows("files"); }
  get canControl(): boolean { return this.#initialized && !this.#disposing && !this.#disposed && this.#queue.length < this.#maxQueuedCommands; }
  get canQuerySync(): boolean { return typeof this.#invoke !== "function" && typeof this.#invoke.invokeBytesSync === "function"; }

  querySync(payload: unknown): unknown {
    if (!this.#initialized || this.#disposing || this.#disposed) {
      throw new ApplicationQueueError("disposed", "application cannot be queried in its current state");
    }
    if (typeof this.#invoke === "function" || typeof this.#invoke.invokeBytesSync !== "function") {
      throw new ApplicationProtocolError("malformed", "synchronous application queries are unavailable for this transport");
    }
    const request = encodeQueryCommand(this.#session, payload, encodeJsonPacket);
    if (decodePacket(request).attachments.length) throw new ApplicationProtocolError("malformed", "application queries do not accept binary attachments");
    const packet = decodePacket(this.#invoke.invokeBytesSync(request));
    const response = decodeApplicationResponse(packet.metadata, {...this.#options, attachments: packet.attachments});
    if (response.kind === "error") throw remoteError(response);
    if (response.kind !== "query" || response.session !== this.#session) {
      throw new ApplicationProtocolError("malformed", "Lean returned an incompatible application query response");
    }
    return response.payload;
  }

  #controlCommand(payload: unknown): string | Uint8Array {
    const packet = encodeControlCommand(this.#session, payload, encodeJsonPacket);
    if (decodePacket(packet).attachments.length) throw new ApplicationProtocolError("malformed", "application controls do not accept binary attachments");
    return encodeControlCommand(this.#session, payload, this.#encode);
  }

  async #sendControl(command: string | Uint8Array): Promise<unknown> {
    const response = await this.#call(command);
    if (response.kind !== "control" || response.session !== this.#session) {
      throw new ApplicationProtocolError("malformed", "Lean returned an incompatible application control response");
    }
    return response.payload;
  }

  control(payload: unknown): Promise<unknown> {
    if (!this.#initialized || this.#disposing || this.#disposed) {
      return Promise.reject(new ApplicationQueueError("disposed", "application cannot accept controls in its current state"));
    }
    let command: string | Uint8Array;
    try { command = this.#controlCommand(payload); }
    catch (error) { return Promise.reject(error); }
    return this.#enqueue(() => this.#sendControl(command));
  }

  retainFile(file: File, resourceScope?: string | null): OpaqueHandle {
    const scope = resourceScope == null ? this.#scope : this.#resourceScopes.get(resourceScope)?.handle;
    if (scope === undefined) throw new ApplicationProtocolError("malformed", `unknown resource scope ${resourceScope}`);
    return this.#provider.retainFile(scope, file);
  }

  initialize(payload: unknown): Promise<ApplicationFrame<View, Output>> {
    if (this.#initialized || this.#disposing || this.#disposed) {
      return Promise.reject(new ApplicationQueueError("disposed", "application cannot be initialized in its current state"));
    }
    let command: string | Uint8Array;
    try { command = encodeInitializeCommand(this.#session, this.#scope, payload, this.#encode); }
    catch (error) { return Promise.reject(error); }
    return this.#enqueue(async () => {
      if (this.#initialized) throw new ApplicationProtocolError("malformed", "application is already initialized");
      // A transport or decoding failure can hide a successful remote commit.
      const previous = this.#mayHaveSession;
      this.#mayHaveSession = true;
      const response = await this.#exchange(command);
      if (response.kind === "error") {
        this.#mayHaveSession = previous;
        throw remoteError(response);
      }
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "initialize did not return a frame");
      this.#initialized = true;
      await this.#acceptFrame(response);
      return response;
    });
  }

  dispatch(payload: unknown): Promise<ApplicationFrame<View, Output>> {
    if (!this.#initialized || this.#disposing || this.#disposed) {
      return Promise.reject(new ApplicationQueueError("disposed", "application is not accepting messages"));
    }
    let command: string | Uint8Array;
    try { command = encodeDispatchCommand(this.#session, payload, this.#encode); }
    catch (error) { return Promise.reject(error); }
    return this.#enqueue(async () => {
      const response = await this.#call(command);
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "dispatch did not return a frame");
      await this.#acceptFrame(response);
      return response;
    });
  }

  dispose(reason: unknown = new Error("application was disposed")): Promise<void> {
    return this.#beginDisposal(reason, false);
  }

  #beginDisposal(reason: unknown, overflow: boolean): Promise<void> {
    if (this.#disposal !== undefined) return this.#disposal;
    this.#disposing = true;
    // Abort handlers can call dispose synchronously. Publish the shared promise first.
    this.#disposal = Promise.resolve().then(() => this.#finishDisposal(reason, overflow));
    const cancellation = new ApplicationQueueError("disposed", "application was disposed");
    if (overflow) this.#running?.reject(cancellation);
    for (const job of this.#queue.splice(0)) job.reject(cancellation);
    for (const job of this.#waitingCompletions.splice(0)) job.reject(cancellation);
    this.#removeSubscriptions();
    // Lean may return an empty cancellation list to keep its disposal reply within the frame limit.
    for (const requestId of this.#effects.keys()) this.#cancelEffect(requestId, reason);
    return this.#disposal;
  }

  async #disposeRemote(): Promise<void> {
    if (!this.#mayHaveSession) return;
    const response = await this.#exchange(encodeDisposeCommand(this.#session, this.#encode));
    if (response.kind === "error") {
      if (!this.#initialized && response.code === "application" && response.message === "application is not initialized") return;
      throw remoteError(response);
    }
    if (response.kind !== "disposed") {
      throw new ApplicationProtocolError("malformed", "dispose did not return a disposed response");
    }
  }

  async #finishDisposal(reason: unknown, overflow: boolean): Promise<void> {
    this.#resourceScopes.clear();
    this.#consumedSubscriptions.clear();
    this.#failedSubscriptions.clear();
    try {
      const local = this.#provider.closeScope(this.#scope, reason);
      const remote = this.#enqueue(() => this.#disposeRemote(), true);
      if (overflow) {
        // Keep Lean calls serialized, but don't strand callers behind a stalled invocation.
        void remote.catch(error => this.#report(error));
        await local;
        throw reason;
      }
      for (const result of await Promise.allSettled([local, remote])) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      this.#initialized = false;
      this.#disposed = true;
      this.#disposing = false;
    }
  }

  #enqueue<Result>(run: () => Promise<Result>, completion = false): Promise<Result> {
    if (this.#disposed || (!completion && this.#disposing)) {
      return Promise.reject(new ApplicationQueueError("disposed", "application command queue is closed"));
    }
    return new Promise<Result>((resolve, reject) => {
      const job: QueueJob = {
        run,
        resolve: value => resolve(value as Result),
        reject,
      };
      if (this.#queue.length >= this.#maxQueuedCommands) {
        if (!completion) {
          reject(new ApplicationQueueError("overflow", `application command queue exceeds ${this.#maxQueuedCommands} entries`));
          return;
        }
        if (this.#waitingCompletions.length >= this.#maxWaitingCompletions) {
          const error = new ApplicationQueueError("overflow", `application completion backlog exceeds ${this.#maxWaitingCompletions} entries`);
          reject(error);
          void this.#beginDisposal(error, true).catch(failure => {
            if (failure !== error) this.#report(failure);
          });
          return;
        }
        this.#waitingCompletions.push(job);
      } else {
        this.#queue.push(job);
        this.#pump();
      }
    });
  }

  #pump(): void {
    if (this.#running) return;
    const job = this.#queue.shift();
    if (job === undefined) return;
    const waiting = this.#waitingCompletions.shift();
    if (waiting !== undefined) this.#queue.push(waiting);
    this.#running = job;
    void job.run().then(value => {
      this.#running = undefined;
      this.#pump();
      job.resolve(value);
    }, error => {
      this.#running = undefined;
      this.#pump();
      job.reject(error);
    });
  }

  async #call(request: string | Uint8Array): Promise<ApplicationResponse<View, Output>> {
    const response = await this.#exchange(request);
    if (response.kind === "error") throw remoteError(response);
    return response;
  }

  async #exchange(request: string | Uint8Array): Promise<ApplicationResponse<View, Output>> {
    let source: string;
    let attachments: readonly Uint8Array[] | undefined;
    if (typeof this.#invoke === "function") {
      if (typeof request !== "string") throw new TypeError("text application received a binary command");
      source = await this.#invoke(request);
    } else {
      if (!(request instanceof Uint8Array)) throw new TypeError("binary application received a text command");
      const packet = decodePacket(await this.#invoke.invokeBytes(request));
      source = packet.metadata;
      attachments = packet.attachments;
    }
    const response = decodeApplicationResponse<View, Output>(source, {...this.#options,
      ...(attachments === undefined ? {} : {attachments})});
    if (response.kind !== "error" && response.session !== this.#session) {
      throw new ApplicationProtocolError("malformed", "Lean returned a frame for another application session");
    }
    return response;
  }

  async #reconcileResourceScopes(frame: ApplicationFrame<View, Output>): Promise<readonly unknown[]> {
    const declared = new Map(frame.resourceScopes.map(scope => [scope.key, scope]));
    for (const scope of frame.resourceScopes) {
      const existing = this.#resourceScopes.get(scope.key);
      if (existing !== undefined && existing.parent !== scope.parent) {
        throw new ApplicationProtocolError("malformed", `resource scope ${scope.key} changed parent`);
      }
    }
    const removed = new Set([...this.#resourceScopes.keys()].filter(key => !declared.has(key)));
    for (const [requestId, {key}] of this.#effectScopes) {
      if (key !== null && removed.has(key)) {
        this.#cancelEffect(requestId);
      }
    }
    const owners = [...removed].map(key => this.#resourceScopes.get(key)!)
      .filter(scope => scope.parent === null || !removed.has(scope.parent));
    for (const key of removed) this.#resourceScopes.delete(key);
    const failures = await Promise.allSettled(owners.map(scope => this.#provider.closeScope(scope.handle)));
    this.#assertActive();
    // Resolve arbitrary declaration order without recursive calls for deep trees.
    for (const source of frame.resourceScopes) {
      const path: (typeof frame.resourceScopes)[number][] = [];
      let current: string | null = source.key;
      while (current !== null && !this.#resourceScopes.has(current)) {
        const owner: ApplicationResourceScopeWire = declared.get(current)!;
        path.push(owner);
        current = owner.parent;
      }
      for (const owner of path.reverse()) {
        const parent = owner.parent === null ? this.#scope : this.#resourceScopes.get(owner.parent)!.handle;
        this.#resourceScopes.set(owner.key, { parent: owner.parent, handle: this.#provider.openScope(parent) });
      }
    }
    return failures.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  }

  #assertActive(): void {
    if (this.#disposing || this.#disposed) throw new ApplicationQueueError("disposed", "application was disposed");
  }

  async #acceptFrame(frame: ApplicationFrame<View, Output>): Promise<void> {
    this.#assertActive();
    const revision = BigInt(frame.revision);
    if (revision <= this.#revision) throw new ApplicationProtocolError("malformed", "application frame revision did not increase");
    for (const effect of frame.effects) {
      if (!sameHandle(effect.scope, this.#scope)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} belongs to another host scope`);
      }
      if (this.#effects.has(effect.requestId) && !frame.cancellations.includes(effect.requestId)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} is already active`);
      }
    }
    const cleanupErrors = await this.#reconcileResourceScopes(frame);
    this.#assertActive();
    this.#revision = revision;

    for (const requestId of frame.cancellations) {
      this.#cancelEffect(requestId);
    }
    const retiredBindings = this.#removeSubscriptions(frame.subscriptions);
    try {
      this.#assertActive();
      try { this.#options.onFrame?.(frame); }
      catch (error) {
        this.#assertActive();
        const recovery = this.#options.recoverView?.(frame, error);
        this.#assertActive();
        if (!recovery) throw error;
        const payload = await this.#sendControl(this.#controlCommand(recovery.payload));
        this.#assertActive();
        frame = {...frame, view: recovery.decode(payload)};
        this.#assertActive();
        this.#options.onFrame?.(frame);
      }
      this.#assertActive();
      this.#installSubscriptions(frame.subscriptions);
    } finally {
      // A custom subscription or EventTarget can dispose the client during registration.
      if (this.#disposing || this.#disposed) this.#removeSubscriptions();
      this.#releaseBindings(retiredBindings);
    }
    this.#assertActive();
    for (const output of frame.outputs) {
      this.#options.onOutput?.(output, frame);
      this.#assertActive();
    }

    for (const effect of frame.effects) {
      this.#assertActive();
      if (!sameHandle(effect.scope, this.#scope)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} belongs to another host scope`);
      }
      if (this.#effects.has(effect.requestId)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} is already active`);
      }
      const token = Symbol(effect.requestId);
      this.#effects.set(effect.requestId, token);
      const { resourceScope, ...request } = effect;
      const scope = resourceScope === null ? this.#scope : this.#resourceScopes.get(resourceScope)!.handle;
      this.#effectScopes.set(effect.requestId, {key: resourceScope, handle: scope});
      void this.#provider.handle({ ...request, scope }).then(completion => this.#completeEffect(effect.requestId, token, completion))
        .catch(error => this.#report(error));
    }
    for (const error of cleanupErrors) this.#report(error);
  }

  #cancelEffect(requestId: string, reason?: unknown): void {
    const scope = this.#effectScopes.get(requestId);
    this.#effects.delete(requestId);
    this.#effectScopes.delete(requestId);
    if (scope !== undefined) this.#provider.cancel(scope.handle, requestId, reason);
  }

  async #completeEffect(requestId: string, token: symbol, completion: HostCompletionWire): Promise<void> {
    if (this.#effects.get(requestId) !== token || this.#disposing || this.#disposed) return;
    await this.#enqueue(async () => {
      if (this.#effects.get(requestId) !== token || this.#disposing || this.#disposed) return;
      this.#effects.delete(requestId);
      this.#effectScopes.delete(requestId);
      const response = await this.#call(encodeCompletionCommand(this.#session, completion, this.#encode));
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "completion did not return a frame");
      await this.#acceptFrame(response);
    }, true);
  }

  #releaseBindings(bindingIds: readonly string[]): void {
    if (bindingIds.length === 0 || this.#disposing || this.#disposed) return;
    void this.#enqueue(async () => {
      const response = await this.#call(encodeReleaseCommand(this.#session, bindingIds, this.#encode));
      if (response.kind !== "released") {
        throw new ApplicationProtocolError("malformed", "binding release did not return an acknowledgement");
      }
    }, true).catch(error => this.#report(error));
  }

  #installSubscriptions(sources: readonly ApplicationSubscriptionWire[]): void {
    for (const [key, consumed] of this.#consumedSubscriptions) {
      if (!sources.some(source => sameSubscription(source, consumed))) this.#consumedSubscriptions.delete(key);
    }
    const root = this.#options.root ?? globalThis.document;
    for (const [key, failed] of this.#failedSubscriptions) {
      if (!sources.some(source => sameSubscription(source, failed))) this.#failedSubscriptions.delete(key);
    }
    for (const source of sources) {
      if (source.source.kind !== "dom") {
        const selectors = source.source.kind === "resize" ? [source.source.selector]
          : source.source.kind === "intersection" ? [source.source.selector, ...(source.source.rootSelector === null ? [] : [source.source.rootSelector])] : [];
        const targets = selectors.map(selector => {
          try { return root?.querySelector(selector) ?? null; } catch { return null; }
        });
        const existing = this.#hostSubscriptions.get(source.key);
        if (existing !== undefined) {
          if (targets.length === existing.targets.length && targets.every((target, index) => target === existing.targets[index])) continue;
          this.#hostSubscriptions.delete(source.key);
          void existing.scope.dispose().catch(error => this.#report(error));
        }
        const previous = this.#failedSubscriptions.get(source.key);
        if (previous !== undefined && sameSubscription(previous, source)) {
          this.#failedSubscriptions.set(source.key, source);
          continue;
        }
        this.#assertActive();
        try {
          const owner = source.resourceScope === null ? this.#scope : this.#resourceScopes.get(source.resourceScope)!.handle;
          let installed: {source: ApplicationSubscriptionWire; scope: ResourceScope; targets: readonly (Element | null)[]};
          const scope = this.#provider.subscribe(owner, source.source,
            { ...this.#options.subscriptionEnvironment, root },
            payload => this.#subscriptionEvent(installed.source, payload),
            error => this.#subscriptionError(installed.source, error));
          installed = {source, scope, targets};
          this.#hostSubscriptions.set(source.key, installed);
          this.#failedSubscriptions.delete(source.key);
        } catch (error) {
          this.#failedSubscriptions.set(source.key, source);
          this.#subscriptionError(source, error);
        }
        continue;
      }
      const dom = source.source;
      let target: EventTarget;
      let element: Element | undefined;
      try {
        if (root === undefined) throw new Error("DOM subscriptions require a ParentNode root");
        const candidate = root as ParentNode & { readonly nodeType?: number; readonly ownerDocument?: Document | null };
        const document = candidate.nodeType === 9 ? root as Document : candidate.ownerDocument ?? globalThis.document;
        if (dom.selector === APPLICATION_DOCUMENT_SELECTOR) {
          if (document === undefined) throw new Error(`subscription ${source.key} has no document`);
          target = document;
        } else if (dom.selector === APPLICATION_WINDOW_SELECTOR) {
          const window = document?.defaultView ?? globalThis.window;
          if (window === undefined) throw new Error(`subscription ${source.key} has no window`);
          target = window;
        } else {
          const found = root.querySelector(dom.selector);
          if (found === null) throw new Error(`subscription ${source.key} matched no element`);
          target = element = found;
        }
      } catch (error) {
        const previous = this.#failedSubscriptions.get(source.key);
        this.#failedSubscriptions.set(source.key, source);
        if (previous === undefined || !sameSubscription(previous, source)) this.#subscriptionError(source, error);
        continue;
      }
      this.#assertActive();
      this.#failedSubscriptions.delete(source.key);
      const listener: EventListener = event => {
        if (dom.options.once) {
          if (this.#consumedSubscriptions.has(source.key)) return;
          this.#consumedSubscriptions.set(source.key, source);
        }
        if (dom.options.preventDefault) event.preventDefault();
        if (dom.options.stopPropagation) event.stopPropagation();
        let snapshot: BrowserEventSnapshot;
        try {
          snapshot = snapshotBrowserEvent(event, element, {reads: dom.options.reads, ...(this.canRetainFiles
            ? { retainFile: (file: File) => this.retainFile(file, source.resourceScope) } : {})});
        } catch (error) {
          this.#report(error);
          return;
        }
        void this.#enqueue(async () => {
          const response = await this.#call(encodeEventCommand(
            this.#session, source.bindingId, source.generation, snapshot, this.#encode,
          ));
          if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "event did not return a frame");
          await this.#acceptFrame(response);
        }).catch(error => this.#report(error));
      };
      if (!this.#consumedSubscriptions.has(source.key)) {
        try {
          target.addEventListener(dom.eventType, listener, {
            capture: dom.options.capture,
            passive: dom.options.passive,
            once: dom.options.once,
          });
        } catch (error) {
          this.#failedSubscriptions.set(source.key, source);
          this.#subscriptionError(source, error);
          continue;
        }
      }
      this.#subscriptions.set(source.key, { source: { ...source, source: dom }, target, listener });
    }
  }

  #removeSubscriptions(next: readonly ApplicationSubscriptionWire[] = []): readonly string[] {
    const bindingIds: string[] = [...this.#failedSubscriptions.values()].map(source => source.bindingId);
    for (const installed of this.#subscriptions.values()) {
      bindingIds.push(installed.source.bindingId);
      installed.target.removeEventListener(installed.source.source.eventType, installed.listener, {
        capture: installed.source.source.options.capture,
      });
    }
    this.#subscriptions.clear();
    for (const [key, installed] of this.#hostSubscriptions) {
      bindingIds.push(installed.source.bindingId);
      const replacement = next.find(source => sameSubscription(source, installed.source));
      if (replacement !== undefined) installed.source = replacement;
      else {
        this.#hostSubscriptions.delete(key);
        void installed.scope.dispose().catch(error => this.#report(error));
      }
    }
    return bindingIds;
  }

  #subscriptionEvent(source: ApplicationSubscriptionWire, payload: unknown): void {
    let command: string | Uint8Array;
    try { command = encodeEventCommand(this.#session, source.bindingId, source.generation, payload, this.#encode); }
    catch (error) { this.#subscriptionError(source, error); return; }
    void this.#enqueue(async () => {
      const response = await this.#call(command);
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "subscription event did not return a frame");
      await this.#acceptFrame(response);
    }).catch(error => this.#report(error));
  }

  #subscriptionError(source: ApplicationSubscriptionWire, error: unknown): void {
    const detail = error !== null && typeof error === "object" ? error : undefined;
    void this.#enqueue(async () => {
      const response = await this.#call(encodeSubscriptionErrorCommand(
        this.#session, source.bindingId, source.generation, {
          code: detail && "code" in detail && isHostErrorCode(detail.code) ? detail.code : "unavailable",
          message: detail && "message" in detail && typeof detail.message === "string" ? detail.message : String(error),
        },
        this.#encode,
      ));
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "subscription failure did not return a frame");
      await this.#acceptFrame(response);
    }).catch(error => this.#report(error));
  }

  #report(error: unknown): void {
    if ((this.#disposing || this.#disposed) &&
        ((error instanceof ApplicationQueueError && error.code === "disposed") ||
         (error instanceof WorkerProtocolError && error.code === "closed"))) return;
    if (this.#options.onError !== undefined) this.#options.onError(error);
    else queueMicrotask(() => { throw error; });
  }
}
