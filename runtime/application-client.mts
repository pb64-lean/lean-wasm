import { decodePacket, encodeJsonPacket } from "./packet.mjs";
import { decodeHostCompletion, DEFAULT_HOST_JSON_LIMIT, isHostErrorCode, stringifyText } from "./host-protocol.mjs";
import type { ResourceScope } from "./scope.mjs";
import type { SubscriptionEnvironment } from "./subscriptions.mjs";
import { snapshotBrowserEvent } from "./event-snapshot.mjs";
import type { BrowserEventSnapshot } from "./event-snapshot.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";
import { HostProtocolError, WasmInputLimitError, WorkerProtocolError } from "./errors.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import type { HostCompletionWire } from "./host-protocol.mjs";
import {
  APPLICATION_INPUT_LIMIT,
  ApplicationProtocolError,
  decodeApplicationResponse,
  encodeCompletionCommand,
  encodeCompletionLimitCommand,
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
import { isUint8Array } from "./worker-protocol.mjs";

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
  readonly bindingId?: string;
  readonly run: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface SubscriptionLifetime {
  readonly lifetimeId: bigint;
  source: ApplicationSubscriptionWire;
  host?: { readonly scope: ResourceScope; readonly targets: readonly (Element | null)[] };
  dom?: { readonly target: EventTarget; readonly listener: EventListener };
  failed?: boolean;
  consumed?: boolean;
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

function isInputLimit(error: unknown): boolean {
  return WasmInputLimitError.is(error) || (WorkerProtocolError.is(error) &&
    (error.code === "input-limit" || error.code === "request-message-limit"));
}

function residentCompletion(completion: HostCompletionWire, binary: boolean): HostCompletionWire | undefined {
  // The provider's configurable limits may exceed Browser.Wire.CompletionDecodeLimits.
  try {
    completion = decodeHostCompletion(completion);
  } catch (error) {
    if (!(error instanceof HostProtocolError)) throw error;
    if (completion.kind === "success") return;
    return decodeHostCompletion({...completion, error: {
      code: completion.error.code, message: "Host error message exceeds the wire limit",
    }});
  }
  if (completion.kind !== "success" ||
      (completion.value.kind !== "fetchResponse" && completion.value.kind !== "fetchResponseHead")) return completion;

  // Only Fetch can exceed the aggregate JSON limit with individually valid fields.
  // Application.Wire.Command.decode re-encodes with Wire.jsonString before checking it.
  // Count string contents separately to avoid allocating escaped headers or base64.
  let contents = 0;
  const structure = JSON.stringify(completion, (_key, value: unknown) => {
    if (isUint8Array(value)) {
      if (binary) return {$binary: 0};
      contents += Math.ceil(value.byteLength * 4 / 3);
      return "";
    }
    if (typeof value !== "string") return value;
    for (const c of value) {
      if (contents > DEFAULT_HOST_JSON_LIMIT) break;
      if ('"\\\n\r\t'.includes(c)) contents += 2;
      else if (c < " " || "<>&'".includes(c)) contents += 6;
      else contents++;
    }
    return "";
  });
  return structure.length + contents <= DEFAULT_HOST_JSON_LIMIT ? completion : undefined;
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
  #pendingReleaseIds: Set<string>[] = [];
  readonly #effects = new Map<string, { readonly key: string | null; readonly controller: AbortController }>();
  readonly #resourceScopes = new Map<string, { readonly parent: string | null; readonly handle: OpaqueHandle }>();
  readonly #subscriptions = new Map<string, SubscriptionLifetime>();
  #nextLifetimeId = 1n;
  #running?: QueueJob;
  #mayHaveSession = false;
  #initialized = false;
  #disposing = false;
  #disposed = false;
  #disposal?: Promise<void>;
  #revision = 0n;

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
    const response = await this.#exchange(command);
    if (response.kind === "error") throw remoteError(response);
    if (response.kind !== "control") {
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
    return this.#enqueue(() => this.#sendFrameCommand(command));
  }

  dispose(reason: unknown = new Error("application was disposed")): Promise<void> {
    return this.#beginDisposal(reason, false);
  }

  /** Release the local session after its transport has already closed. */
  disconnect(reason: unknown): Promise<void> {
    this.#mayHaveSession = false;
    return this.dispose(reason);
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
    this.#pendingReleaseIds.length = 0;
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
    try {
      const local = this.#provider.closeScope(this.#scope, reason);
      const remote = this.#enqueue(() => this.#disposeRemote(), {completion: true});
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

  #enqueue<Result>(run: () => Promise<Result>, {completion, bindingId}: {
    completion?: boolean; bindingId?: string;
  } = {}): Promise<Result> {
    if (this.#disposed || (!completion && this.#disposing)) {
      return Promise.reject(new ApplicationQueueError("disposed", "application command queue is closed"));
    }
    return new Promise<Result>((resolve, reject) => {
      const job: QueueJob = {
        bindingId,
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

  #nextRelease(): QueueJob | undefined {
    if (!this.#pendingReleaseIds.length) return;
    this.#pendingReleaseIds = this.#pendingReleaseIds.filter(batch => batch.size > 0);
    // Keep releases within one frame's subscription limit. A captured event
    // holds only its own decoder, not the rest of that frame's bindings.
    const captured = new Set(this.#queue.map(job => job.bindingId));
    for (const batch of this.#pendingReleaseIds) {
      const ids = [...batch].filter(id => !captured.has(id));
      if (!ids.length) continue;
      for (const id of ids) batch.delete(id);
      return {
        run: () => this.#releaseBatch(ids).catch(error => this.#failDelivery(error)),
        resolve: () => {},
        reject: error => this.#report(error),
      };
    }
  }

  #pump(): void {
    if (this.#running) return;
    let job = this.#nextRelease();
    if (!job) {
      job = this.#queue.shift();
      if (!job) return;
      const waiting = this.#waitingCompletions.shift();
      if (waiting) this.#queue.push(waiting);
    }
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

  async #sendFrameCommand(command: string | Uint8Array): Promise<ApplicationFrame<View, Output>> {
    const response = await this.#exchange(command).catch(error => {
      // Only a rejected input is known not to have reached Lean. A lost reply
      // can hide a subscription removal even if the next frame looks identical.
      if (isInputLimit(error)) throw error;
      this.#failDelivery(error);
    });
    if (response.kind === "error") throw remoteError(response);
    if (response.kind !== "frame") {
      this.#failDelivery(new ApplicationProtocolError("malformed", "application command did not return a frame"));
    }
    await this.#acceptFrame(response);
    return response;
  }

  async #exchange(request: string | Uint8Array): Promise<ApplicationResponse<View, Output>> {
    let source: string;
    let attachments: readonly Uint8Array[] | undefined;
    if (typeof this.#invoke === "function") {
      if (typeof request !== "string") throw new TypeError("text application received a binary command");
      source = await this.#invoke(request);
    } else {
      if (!isUint8Array(request)) throw new TypeError("binary application received a text command");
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
    for (const [requestId, {key}] of this.#effects) {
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
    if (revision !== this.#revision + 1n) {
      this.#failDelivery(new ApplicationProtocolError("malformed",
        `expected application frame revision ${this.#revision + 1n}, received ${revision}`));
    }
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
    try {
      await this.#presentFrame(frame);
    } finally {
      // The effects were committed in Lean, even if presenting the view failed.
      if (!this.#disposing && !this.#disposed) this.#startEffects(frame);
      for (const error of cleanupErrors) this.#report(error);
    }
  }

  async #presentFrame(frame: ApplicationFrame<View, Output>): Promise<void> {
    const retiredBindings = this.#removeSubscriptions(frame.subscriptions);
    try {
      this.#assertActive();
      this.#options.onFrame?.(frame);
    } catch (error) {
      this.#assertActive();
      const recovery = this.#options.recoverView?.(frame, error);
      this.#assertActive();
      if (!recovery) throw error;
      const payload = await this.#sendControl(this.#controlCommand(recovery.payload));
      this.#assertActive();
      frame = {...frame, view: recovery.decode(payload)};
      this.#assertActive();
      this.#options.onFrame?.(frame);
    } finally {
      if (retiredBindings.size && !this.#disposing && !this.#disposed) {
        this.#pendingReleaseIds.push(retiredBindings);
      }
      try {
        if (!this.#disposing && !this.#disposed) this.#installSubscriptions(frame.subscriptions);
      } finally {
        // An EventTarget can dispose the client during registration.
        if (this.#disposing || this.#disposed) this.#removeSubscriptions();
      }
    }
    this.#assertActive();
    for (const output of frame.outputs) {
      this.#options.onOutput?.(output, frame);
      this.#assertActive();
    }
  }

  #startEffects(frame: ApplicationFrame<View, Output>): void {
    for (const effect of frame.effects) {
      this.#assertActive();
      if (!sameHandle(effect.scope, this.#scope)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} belongs to another host scope`);
      }
      if (this.#effects.has(effect.requestId)) {
        throw new ApplicationProtocolError("malformed", `effect ${effect.requestId} is already active`);
      }
      const controller = new AbortController();
      const { resourceScope, ...request } = effect;
      const scope = resourceScope === null ? this.#scope : this.#resourceScopes.get(resourceScope)!.handle;
      this.#effects.set(effect.requestId, {key: resourceScope, controller});
      void this.#provider.handle({ ...request, scope }, controller.signal)
        .then(completion => this.#completeEffect(effect.requestId, controller.signal, completion))
        .catch(error => this.#report(error));
    }
  }

  #cancelEffect(requestId: string, reason?: unknown): void {
    const effect = this.#effects.get(requestId);
    this.#effects.delete(requestId);
    effect?.controller.abort(reason);
  }

  /** Only an input limit is safe to retry. Other failures may hide a committed transition. */
  async #tryInternal(encode: () => string | Uint8Array): Promise<ApplicationResponse<View, Output> | undefined> {
    this.#assertActive();
    let command: string | Uint8Array;
    try { command = encode(); }
    catch (error) {
      if (error instanceof RangeError) return; // Packet too large to encode.
      throw error;
    }
    try {
      const response = await this.#exchange(command);
      if (response.kind === "error" && response.code === APPLICATION_INPUT_LIMIT) return;
      return response;
    } catch (error) {
      if (isInputLimit(error)) return;
      throw error;
    }
  }

  async #completeEffect(requestId: string, signal: AbortSignal, completion: HostCompletionWire): Promise<void> {
    if (signal.aborted || this.#disposing || this.#disposed) return;
    await this.#enqueue(async () => {
      if (signal.aborted || this.#disposing || this.#disposed) return;
      const response = await this.#deliverCompletion(requestId, completion).catch(error => this.#failDelivery(error));
      if (response.kind === "error") throw remoteError(response);
      await this.#acceptFrame(response);
    }, {completion: true});
  }

  async #deliverCompletion(requestId: string, completion: HostCompletionWire):
      Promise<ApplicationFrame<View, Output> | ApplicationRemoteError> {
    const checked = residentCompletion(completion, typeof this.#invoke !== "function");
    let response = checked === undefined ? undefined
      : await this.#tryInternal(() => encodeCompletionCommand(this.#session, checked, this.#encode));
    if (!response) {
      // Discard the undeliverable result now, but track the continuation until Lean replies.
      this.#effects.get(requestId)?.controller.abort();
      response = await this.#tryInternal(() => encodeCompletionLimitCommand(this.#session, requestId, this.#encode));
      if (!response) throw new ApplicationProtocolError("remote", "input limit prevents effect completion");
    }
    if (response.kind !== "frame" && response.kind !== "error") {
      throw new ApplicationProtocolError("malformed", "completion did not return a frame");
    }
    // Lean consumes the continuation even when user code returns an application error.
    if (response.kind === "frame") this.#effects.delete(requestId);
    else this.#cancelEffect(requestId);
    return response;
  }

  async #releaseBatch(bindingIds: readonly string[]): Promise<void> {
    const response = await this.#tryInternal(() => encodeReleaseCommand(this.#session, bindingIds, this.#encode));
    if (!response) {
      if (bindingIds.length === 1) throw new ApplicationProtocolError("remote", "input limit prevents binding release");
      // Keep both halves in this queue job until Lean acknowledges each one.
      const middle = Math.floor(bindingIds.length / 2);
      await this.#releaseBatch(bindingIds.slice(0, middle));
      return this.#releaseBatch(bindingIds.slice(middle));
    }
    if (response.kind === "error") throw remoteError(response);
    if (response.kind !== "released") {
      throw new ApplicationProtocolError("malformed", "binding release did not return an acknowledgement");
    }
  }

  #failDelivery(error: unknown): never {
    // An unacknowledged command leaves the resident state uncertain.
    // Close it before the queue can start another transition.
    void this.dispose(error).catch(failure => this.#report(failure));
    throw error;
  }

  #startLifetime(source: ApplicationSubscriptionWire): SubscriptionLifetime {
    const lifetime = {lifetimeId: this.#nextLifetimeId++, source};
    this.#subscriptions.set(source.key, lifetime);
    return lifetime;
  }

  #installSubscriptions(sources: readonly ApplicationSubscriptionWire[]): void {
    const root = this.#options.root ?? globalThis.document;
    for (const source of sources) {
      let lifetime = this.#subscriptions.get(source.key) ?? this.#startLifetime(source);
      if (source.source.kind !== "dom") {
        const selectors = source.source.kind === "resize" ? [source.source.selector]
          : source.source.kind === "intersection" ? [source.source.selector, ...(source.source.rootSelector === null ? [] : [source.source.rootSelector])] : [];
        const targets = selectors.map(selector => {
          try { return root?.querySelector(selector) ?? null; } catch { return null; }
        });
        const existing = lifetime.host;
        if (existing !== undefined) {
          if (targets.length === existing.targets.length && targets.every((target, index) => target === existing.targets[index])) continue;
          lifetime = this.#startLifetime(source);
          void existing.scope.dispose().catch(error => this.#report(error));
        }
        if (lifetime.failed) continue;
        this.#assertActive();
        try {
          const owner = source.resourceScope === null ? this.#scope : this.#resourceScopes.get(source.resourceScope)!.handle;
          const scope = this.#provider.subscribe(owner, source.source,
            { ...this.#options.subscriptionEnvironment, root },
            payload => this.#subscriptionEvent(lifetime, payload),
            error => this.#subscriptionError(lifetime, error));
          lifetime.host = {scope, targets};
        } catch (error) {
          lifetime.failed = true;
          this.#subscriptionError(lifetime, error);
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
        if (!lifetime.failed) this.#subscriptionError(lifetime, error);
        lifetime.failed = true;
        continue;
      }
      this.#assertActive();
      const listener: EventListener = event => {
        // A target may have kept the listener after throwing during cleanup.
        if (lifetime.dom?.listener !== listener) return;
        if (dom.options.once) {
          if (lifetime.consumed) return;
          lifetime.consumed = true;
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
        this.#subscriptionEvent(lifetime, snapshot);
      };
      if (!lifetime.consumed) {
        try {
          target.addEventListener(dom.eventType, listener, {
            capture: dom.options.capture,
            passive: dom.options.passive,
            once: dom.options.once,
          });
          lifetime.failed = false;
        } catch (error) {
          const alreadyFailed = lifetime.failed;
          lifetime.failed = true;
          if (!alreadyFailed) this.#subscriptionError(lifetime, error);
          continue;
        }
        if (this.#disposing || this.#disposed) {
          target.removeEventListener(dom.eventType, listener, {capture: dom.options.capture});
          return;
        }
        lifetime.dom = {target, listener};
      }
    }
  }

  #removeSubscriptions(next: readonly ApplicationSubscriptionWire[] = []): Set<string> {
    const replacements = new Map(next.map(source => [source.key, source]));
    const bindingIds = new Set<string>();
    for (const [key, lifetime] of this.#subscriptions) {
      const {source, dom, host} = lifetime;
      bindingIds.add(source.bindingId);
      if (dom && source.source.kind === "dom") {
        lifetime.dom = undefined;
        try {
          dom.target.removeEventListener(source.source.eventType, dom.listener, {capture: source.source.options.capture});
        } catch (error) {
          // Finish retiring every lifetime before invoking application error handlers.
          queueMicrotask(() => this.#report(error));
        }
      }
      const replacement = replacements.get(key);
      if (replacement && sameSubscription(source, replacement)) {
        lifetime.source = replacement;
      } else {
        this.#subscriptions.delete(key);
        if (host) void host.scope.dispose().catch(error => this.#report(error));
      }
    }
    return bindingIds;
  }

  #subscriptionEvent(lifetime: SubscriptionLifetime, payload: unknown): void {
    const {bindingId, generation} = lifetime.source;
    // Capture mutable extension payloads (including byte buffers) at emission.
    let command: string | Uint8Array;
    try { command = encodeEventCommand(this.#session, bindingId, generation, payload, this.#encode); }
    catch (error) { this.#subscriptionError(lifetime, error); return; }
    void this.#enqueue(() => this.#sendFrameCommand(command), {bindingId}).catch(error => this.#report(error));
  }

  #subscriptionError(lifetime: SubscriptionLifetime, error: unknown): void {
    if (this.#disposing || this.#disposed) return;
    const {lifetimeId, source: {key}} = lifetime;
    const detail = error !== null && typeof error === "object" ? error : undefined;
    void this.#enqueue(async () => {
      const live = this.#subscriptions.get(key);
      if (live?.lifetimeId !== lifetimeId) return;
      const current = live.source;
      await this.#sendFrameCommand(encodeSubscriptionErrorCommand(
        this.#session, current.bindingId, current.generation, {
          code: detail && "code" in detail && isHostErrorCode(detail.code) ? detail.code : "unavailable",
          message: detail && "message" in detail && typeof detail.message === "string" ? detail.message : String(error),
        },
        this.#encode,
      ));
    }, {completion: true}).catch(error => this.#report(error));
  }

  #report(error: unknown): void {
    if ((this.#disposing || this.#disposed) &&
        ((error instanceof ApplicationQueueError && error.code === "disposed") ||
         (WorkerProtocolError.is(error) && error.code === "closed"))) return;
    if (this.#options.onError !== undefined) this.#options.onError(error);
    else queueMicrotask(() => { throw error; });
  }
}
