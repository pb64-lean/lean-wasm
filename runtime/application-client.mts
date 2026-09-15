import { snapshotBrowserEvent } from "./event-snapshot.mjs";
import type { BrowserEventSnapshot } from "./event-snapshot.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import type { HostCompletionWire } from "./host-protocol.mjs";
import {
  ApplicationProtocolError,
  decodeApplicationResponse,
  encodeCompletionCommand,
  encodeDispatchCommand,
  encodeDisposeCommand,
  encodeEventCommand,
  encodeInitializeCommand,
  encodeReleaseCommand,
} from "./application-protocol.mjs";
import type {
  ApplicationDisposed,
  ApplicationFrame,
  ApplicationProtocolLimits,
  ApplicationResponse,
  ApplicationResourceScopeWire,
  ApplicationSubscriptionWire,
} from "./application-protocol.mjs";

export type ApplicationInvoke = (request: string) => Promise<string>;

export interface LeanApplicationClientOptions<View = unknown, Output = unknown>
    extends ApplicationProtocolLimits {
  readonly session?: string;
  readonly maxQueuedCommands?: number;
  readonly maxWaitingCompletions?: number;
  readonly root?: ParentNode;
  readonly onFrame?: (frame: ApplicationFrame<View, Output>) => void;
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
  readonly source: ApplicationSubscriptionWire;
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

function sameSubscription(left: ApplicationSubscriptionWire, right: ApplicationSubscriptionWire): boolean {
  return left.key === right.key && left.selector === right.selector && left.eventType === right.eventType &&
    left.resourceScope === right.resourceScope &&
    left.options.capture === right.options.capture && left.options.passive === right.options.passive &&
    left.options.once === right.options.once && left.options.preventDefault === right.options.preventDefault &&
    left.options.stopPropagation === right.options.stopPropagation;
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
  readonly #provider: BrowserEffectProvider;
  readonly #options: LeanApplicationClientOptions<View, Output>;
  readonly #session: string;
  readonly #scope: OpaqueHandle;
  readonly #maxQueuedCommands: number;
  readonly #maxWaitingCompletions: number;
  readonly #queue: QueueJob[] = [];
  readonly #waitingCompletions: QueueJob[] = [];
  readonly #effects = new Map<string, symbol>();
  readonly #effectScopes = new Map<string, string | null>();
  readonly #resourceScopes = new Map<string, { readonly parent: string | null; readonly handle: OpaqueHandle }>();
  readonly #subscriptions = new Map<string, InstalledSubscription>();
  readonly #consumedSubscriptions = new Map<string, ApplicationSubscriptionWire>();
  #running = false;
  #initialized = false;
  #disposing = false;
  #disposed = false;
  #revision = -1n;

  constructor(
    invoke: ApplicationInvoke,
    provider: BrowserEffectProvider,
    options: LeanApplicationClientOptions<View, Output> = {},
  ) {
    if (typeof invoke !== "function") throw new TypeError("application invoke must be a function");
    this.#maxQueuedCommands = options.maxQueuedCommands ?? 1024;
    this.#maxWaitingCompletions = options.maxWaitingCompletions ?? 1024;
    if (!Number.isSafeInteger(this.#maxQueuedCommands) || this.#maxQueuedCommands <= 0) {
      throw new RangeError("maxQueuedCommands must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.#maxWaitingCompletions) || this.#maxWaitingCompletions <= 0) {
      throw new RangeError("maxWaitingCompletions must be a positive safe integer");
    }
    this.#invoke = invoke;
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

  retainFile(file: File, resourceScope?: string | null): OpaqueHandle {
    const scope = resourceScope == null ? this.#scope : this.#resourceScopes.get(resourceScope)?.handle;
    if (scope === undefined) throw new ApplicationProtocolError("malformed", `unknown resource scope ${resourceScope}`);
    return this.#provider.retainFile(scope, file);
  }

  initialize(payload: unknown): Promise<ApplicationFrame<View, Output>> {
    if (this.#initialized || this.#disposing || this.#disposed) {
      return Promise.reject(new ApplicationQueueError("disposed", "application cannot be initialized in its current state"));
    }
    return this.#enqueue(async () => {
      if (this.#initialized) throw new ApplicationProtocolError("malformed", "application is already initialized");
      const response = await this.#call(encodeInitializeCommand(this.#session, this.#scope, payload));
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
    return this.#enqueue(async () => {
      const response = await this.#call(encodeDispatchCommand(this.#session, payload));
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "dispatch did not return a frame");
      await this.#acceptFrame(response);
      return response;
    });
  }

  async dispose(reason: unknown = new Error("application was disposed")): Promise<void> {
    if (this.#disposed || this.#disposing) return;
    this.#disposing = true;
    this.#removeSubscriptions();
    try {
      if (this.#initialized) {
        await this.#enqueue(async () => {
          const response = await this.#call(encodeDisposeCommand(this.#session));
          if (response.kind !== "disposed") {
            throw new ApplicationProtocolError("malformed", "dispose did not return a disposed response");
          }
          this.#acceptDisposed(response, reason);
        }, true);
      }
    } finally {
      this.#effects.clear();
      this.#effectScopes.clear();
      this.#resourceScopes.clear();
      this.#consumedSubscriptions.clear();
      try { await this.#provider.closeScope(this.#scope, reason); }
      finally {
        this.#initialized = false;
        this.#disposed = true;
        this.#disposing = false;
        const error = new ApplicationQueueError("disposed", "application was disposed");
        for (const job of this.#queue.splice(0)) job.reject(error);
        for (const job of this.#waitingCompletions.splice(0)) job.reject(error);
      }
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
          reject(new ApplicationQueueError("overflow", `application completion backlog exceeds ${this.#maxWaitingCompletions} entries`));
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
    this.#running = true;
    void job.run().then(value => {
      this.#running = false;
      this.#pump();
      job.resolve(value);
    }, error => {
      this.#running = false;
      this.#pump();
      job.reject(error);
    });
  }

  async #call(request: string): Promise<ApplicationResponse<View, Output>> {
    const source = await this.#invoke(request);
    const response = decodeApplicationResponse<View, Output>(source, this.#options);
    if (response.kind === "error") {
      throw new ApplicationProtocolError("remote", `${response.code}: ${response.message}`);
    }
    if (response.session !== this.#session) {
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
    for (const [requestId, key] of this.#effectScopes) {
      if (key !== null && removed.has(key)) {
        this.#effects.delete(requestId);
        this.#effectScopes.delete(requestId);
        this.#provider.cancel(requestId);
      }
    }
    const owners = [...removed].map(key => this.#resourceScopes.get(key)!)
      .filter(scope => scope.parent === null || !removed.has(scope.parent));
    for (const key of removed) this.#resourceScopes.delete(key);
    const failures = await Promise.allSettled(owners.map(scope => this.#provider.closeScope(scope.handle)));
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

  async #acceptFrame(frame: ApplicationFrame<View, Output>): Promise<void> {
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
    this.#revision = revision;

    for (const requestId of frame.cancellations) {
      this.#effects.delete(requestId);
      this.#effectScopes.delete(requestId);
      this.#provider.cancel(requestId);
    }
    const retiredBindings = this.#removeSubscriptions();
    try {
      this.#options.onFrame?.(frame);
      this.#installSubscriptions(frame.subscriptions);
    } finally {
      this.#releaseBindings(retiredBindings);
    }
    for (const output of frame.outputs) this.#options.onOutput?.(output, frame);

    for (const effect of frame.effects) {
      if (!sameHandle(effect.scope, this.#scope)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} belongs to another host scope`);
      }
      if (this.#effects.has(effect.requestId)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} is already active`);
      }
      const token = Symbol(effect.requestId);
      this.#effects.set(effect.requestId, token);
      this.#effectScopes.set(effect.requestId, effect.resourceScope);
      const { resourceScope, ...request } = effect;
      const scope = resourceScope === null ? this.#scope : this.#resourceScopes.get(resourceScope)!.handle;
      void this.#provider.handle({ ...request, scope }).then(completion => this.#completeEffect(effect.requestId, token, completion))
        .catch(error => this.#report(error));
    }
    for (const error of cleanupErrors) this.#report(error);
  }

  #acceptDisposed(response: ApplicationDisposed, reason: unknown): void {
    for (const requestId of response.cancellations) {
      this.#effects.delete(requestId);
      this.#effectScopes.delete(requestId);
      this.#provider.cancel(requestId, reason);
    }
    this.#removeSubscriptions();
  }

  async #completeEffect(requestId: string, token: symbol, completion: HostCompletionWire): Promise<void> {
    if (this.#effects.get(requestId) !== token || this.#disposing || this.#disposed) return;
    await this.#enqueue(async () => {
      if (this.#effects.get(requestId) !== token || this.#disposing || this.#disposed) return;
      this.#effects.delete(requestId);
      this.#effectScopes.delete(requestId);
      const response = await this.#call(encodeCompletionCommand(this.#session, completion));
      if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "completion did not return a frame");
      await this.#acceptFrame(response);
    }, true);
  }

  #releaseBindings(bindingIds: readonly string[]): void {
    if (bindingIds.length === 0 || this.#disposing || this.#disposed) return;
    void this.#enqueue(async () => {
      const response = await this.#call(encodeReleaseCommand(this.#session, bindingIds));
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
    if (root === undefined) {
      if (sources.length > 0) throw new ApplicationProtocolError("malformed", "DOM subscriptions require a ParentNode root");
      return;
    }
    const resolved = sources.map(source => {
      const candidate = root as ParentNode & { readonly nodeType?: number; readonly ownerDocument?: Document | null };
      const document = candidate.nodeType === 9 ? root as Document : candidate.ownerDocument ?? globalThis.document;
      if (source.selector === APPLICATION_DOCUMENT_SELECTOR) {
        if (document === undefined) {
          throw new ApplicationProtocolError("malformed", `subscription ${source.key} has no document`);
        }
        return { source, target: document as EventTarget, element: undefined };
      }
      if (source.selector === APPLICATION_WINDOW_SELECTOR) {
        const window = document?.defaultView ?? globalThis.window;
        if (window === undefined) {
          throw new ApplicationProtocolError("malformed", `subscription ${source.key} has no window`);
        }
        return { source, target: window as EventTarget, element: undefined };
      }
      let target: Element | null;
      try { target = root.querySelector(source.selector); }
      catch (cause) { throw new ApplicationProtocolError("malformed", `invalid selector for subscription ${source.key}`, { cause }); }
      if (target === null) throw new ApplicationProtocolError("malformed", `subscription ${source.key} matched no element`);
      return { source, target: target as EventTarget, element: target };
    });
    for (const { source, target, element } of resolved) {
      const listener: EventListener = event => {
        if (source.options.once) {
          if (this.#consumedSubscriptions.has(source.key)) return;
          this.#consumedSubscriptions.set(source.key, source);
        }
        if (source.options.preventDefault) event.preventDefault();
        if (source.options.stopPropagation) event.stopPropagation();
        let snapshot: BrowserEventSnapshot;
        try {
          snapshot = snapshotBrowserEvent(event, element, this.canRetainFiles
            ? { retainFile: file => this.retainFile(file, source.resourceScope) } : {});
        } catch (error) {
          this.#report(error);
          return;
        }
        void this.#enqueue(async () => {
          const response = await this.#call(encodeEventCommand(
            this.#session, source.bindingId, source.generation, snapshot,
          ));
          if (response.kind !== "frame") throw new ApplicationProtocolError("malformed", "event did not return a frame");
          await this.#acceptFrame(response);
        }).catch(error => this.#report(error));
      };
      if (!this.#consumedSubscriptions.has(source.key)) {
        target.addEventListener(source.eventType, listener, {
          capture: source.options.capture,
          passive: source.options.passive,
          once: source.options.once,
        });
      }
      this.#subscriptions.set(source.key, { source, target, listener });
    }
  }

  #removeSubscriptions(): readonly string[] {
    const bindingIds: string[] = [];
    for (const installed of this.#subscriptions.values()) {
      bindingIds.push(installed.source.bindingId);
      installed.target.removeEventListener(installed.source.eventType, installed.listener, {
        capture: installed.source.options.capture,
      });
    }
    this.#subscriptions.clear();
    return bindingIds;
  }

  #report(error: unknown): void {
    if (this.#options.onError !== undefined) this.#options.onError(error);
    else queueMicrotask(() => { throw error; });
  }
}
