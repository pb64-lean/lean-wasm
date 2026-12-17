import { abortReason, WorkerProtocolError } from "./errors.mjs";
import type { CapabilityContext, WorkerCapability } from "./capabilities.mjs";
import type { ResourceScope, ScopedResource } from "./scope.mjs";
import { cancelMessage, DEFAULT_WORKER_MESSAGE_LIMIT, isUint8Array, isWorkerRequestId, parseWorkerMessage, requestMessage, validateWorkerMethod } from "./worker-protocol.mjs";
import type { WorkerTransport } from "./worker-transport.mjs";

export interface WorkerClientOptions {
  readonly maxMessageBytes?: number;
  readonly ownWorker?: boolean;
}

interface PendingRequest {
  readonly resolve: (body: Uint8Array) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  readonly aborted?: () => void;
}

// Every module copy in this realm advances the same positive 53-bit sequence.
// Independent realms start at random offsets, even when they borrow the same wrapper.
const realmCounter = Symbol.for("lean-wasm.workerClientNextRequestId");

function allocateRequestId(): number {
  const realm = globalThis as { [realmCounter]?: number };
  const next = realm[realmCounter] ??
    1 + Number(crypto.getRandomValues(new BigUint64Array(1))[0] % BigInt(Number.MAX_SAFE_INTEGER));
  if (!isWorkerRequestId(next)) throw new WorkerProtocolError("id-exhausted", "invalid worker request counter");
  realm[realmCounter] = next === Number.MAX_SAFE_INTEGER ? 1 : next + 1;
  return next;
}

export class WorkerClient implements ScopedResource, WorkerCapability {
  readonly #transport: WorkerTransport;
  readonly #limit: number;
  readonly #ownWorker: boolean;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #removeMessageListener: () => void;
  readonly #removeErrorListener?: () => void;
  #closed = false;
  #notifyClosed!: (reason: unknown) => void;
  readonly whenClosed = new Promise<unknown>(resolve => { this.#notifyClosed = resolve; });

  constructor(transport: WorkerTransport, options: WorkerClientOptions = {}) {
    this.#transport = transport;
    this.#limit = options.maxMessageBytes ?? DEFAULT_WORKER_MESSAGE_LIMIT;
    if (!Number.isSafeInteger(this.#limit) || this.#limit <= 0) throw new RangeError("maxMessageBytes must be a positive safe integer");
    this.#ownWorker = options.ownWorker ?? false;
    this.#removeMessageListener = transport.onMessage(message => this.#receive(message));
    const removeErrorListener = transport.onError?.(error => this.#break(
      new WorkerProtocolError("transport-failed", "worker transport failed", error),
    ));
    this.#removeErrorListener = removeErrorListener;
    if (this.#closed) removeErrorListener?.();
  }

  static scoped(scope: ResourceScope, transport: WorkerTransport, options: WorkerClientOptions = {}): WorkerClient {
    scope.throwIfDisposed();
    return scope.use(new WorkerClient(transport, options));
  }

  get closed(): boolean { return this.#closed; }
  get pending(): number { return this.#pending.size; }

  call(method: string, body: Uint8Array, context: CapabilityContext = {}): Promise<Uint8Array> {
    if (this.#closed) return Promise.reject(new WorkerProtocolError("closed", "worker client is closed"));
    try { validateWorkerMethod(method); }
    catch (error) { return Promise.reject(error); }
    if (!isUint8Array(body)) return Promise.reject(new WorkerProtocolError("invalid-body", "worker request body must be a Uint8Array"));
    if (body.byteLength > this.#limit) return Promise.reject(new WorkerProtocolError("request-message-limit", `worker request exceeds ${this.#limit} bytes`));
    if (context.signal?.aborted) return Promise.reject(abortReason(context.signal));
    return new Promise<Uint8Array>((resolve, reject) => {
      const requestId = allocateRequestId();
      if (this.#pending.has(requestId)) throw new WorkerProtocolError("id-exhausted", "worker request IDs exhausted");
      const copy = Uint8Array.from(body);
      const signal = context.signal;
      const aborted = signal === undefined ? undefined : () => {
        if (!this.#pending.delete(requestId)) return;
        signal.removeEventListener("abort", aborted!);
        try { this.#transport.post(cancelMessage(requestId)); }
        catch (error) {
          this.#break(new WorkerProtocolError("send-failed", "could not cancel worker request", error));
        }
        reject(abortReason(signal));
      };
      this.#pending.set(requestId, { resolve, reject, ...(signal === undefined ? {} : { signal, aborted }) });
      if (signal !== undefined) signal.addEventListener("abort", aborted!, { once: true });
      try {
        this.#transport.post(requestMessage(requestId, method, copy), [copy.buffer as ArrayBuffer]);
      } catch (error) {
        this.#break(new WorkerProtocolError("send-failed", "could not send worker request", error));
      }
    });
  }

  dispose(): void {
    this.#break(new WorkerProtocolError("closed", "worker client was disposed"));
  }

  #receive(value: unknown): void {
    if (this.#closed) return;
    let message;
    try {
      // Other borrowers may accept larger replies than this client.
      if (value !== null && typeof value === "object" && "id" in value &&
          isWorkerRequestId(value.id) && !this.#pending.has(value.id)) return;
      message = parseWorkerMessage(value, this.#limit);
    } catch (error) { this.#break(error); return; }
    if (message === null || message.kind !== "response") return;
    this.#settle(message.id, pending => {
      if (message.ok) pending.resolve(Uint8Array.from(message.body));
      else pending.reject(new WorkerProtocolError(message.error.code, message.error.message));
    });
  }

  #settle(requestId: number, action: (pending: PendingRequest) => void): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    if (pending.signal !== undefined && pending.aborted !== undefined) pending.signal.removeEventListener("abort", pending.aborted);
    action(pending);
  }

  #fail(error: unknown): void {
    for (const requestId of [...this.#pending.keys()]) this.#settle(requestId, pending => pending.reject(error));
  }

  #break(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#notifyClosed(error);
    if (!this.#ownWorker) {
      for (const requestId of this.#pending.keys()) {
        try { this.#transport.post(cancelMessage(requestId)); } catch {}
      }
    }
    this.#removeMessageListener();
    this.#removeErrorListener?.();
    this.#fail(error);
    if (this.#ownWorker) {
      try { this.#transport.terminate?.(); } catch {}
    }
  }
}
