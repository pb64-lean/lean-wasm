import { WasmInputLimitError, WorkerProtocolError } from "./errors.mjs";
import type { ResourceScope, ScopedResource } from "./scope.mjs";
import { DEFAULT_WORKER_MESSAGE_LIMIT, failureMessage, isUint8Array, isWorkerRequestId, parseWorkerMessage, successMessage, WORKER_PROTOCOL } from "./worker-protocol.mjs";
import type { WorkerTransport } from "./worker-transport.mjs";

export interface WorkerHandlerContext {
  readonly id: number;
  readonly method: string;
  readonly signal: AbortSignal;
}

export type WorkerHandler = (body: Uint8Array, context: WorkerHandlerContext) => Uint8Array | Promise<Uint8Array>;
export type WorkerHandlers = Readonly<Record<string, WorkerHandler>>;

export interface WorkerHostOptions {
  readonly maxMessageBytes?: number;
}

export class WorkerHost implements ScopedResource {
  readonly #transport: WorkerTransport;
  readonly #handlers: ReadonlyMap<string, WorkerHandler>;
  readonly #limit: number;
  readonly #running = new Map<number, AbortController>();
  readonly #removeMessageListener: () => void;
  readonly #removeErrorListener?: () => void;
  #disposed = false;

  constructor(transport: WorkerTransport, handlers: WorkerHandlers, options: WorkerHostOptions = {}) {
    this.#transport = transport;
    this.#handlers = new Map(Object.entries(handlers));
    this.#limit = options.maxMessageBytes ?? DEFAULT_WORKER_MESSAGE_LIMIT;
    if (!Number.isSafeInteger(this.#limit) || this.#limit <= 0) throw new RangeError("maxMessageBytes must be a positive safe integer");
    this.#removeMessageListener = transport.onMessage(message => this.#receive(message));
    const removeErrorListener = transport.onError?.(() => this.dispose());
    this.#removeErrorListener = removeErrorListener;
    if (this.#disposed) removeErrorListener?.();
  }

  static scoped(scope: ResourceScope, transport: WorkerTransport, handlers: WorkerHandlers, options: WorkerHostOptions = {}): WorkerHost {
    scope.throwIfDisposed();
    return scope.use(new WorkerHost(transport, handlers, options));
  }

  get running(): number { return this.#running.size; }
  get disposed(): boolean { return this.#disposed; }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#removeMessageListener();
    this.#removeErrorListener?.();
    for (const controller of this.#running.values()) controller.abort(new WorkerProtocolError("closed", "worker host was disposed"));
    this.#running.clear();
  }

  #receive(value: unknown): void {
    if (this.#disposed) return;
    let message;
    try { message = parseWorkerMessage(value, this.#limit); }
    catch (error) {
      const id = this.#malformedRequestId(value);
      if (id !== undefined) {
        const failure = error instanceof WorkerProtocolError
          ? error
          : new WorkerProtocolError("invalid-message", "worker request is malformed", error);
        this.#postFailure(id, failure.code, failure.message);
      }
      return;
    }
    if (message === null || message.kind === "response") return;
    if (message.kind === "cancel") {
      this.#running.get(message.id)?.abort(new WorkerProtocolError("cancelled", "worker request was cancelled"));
      this.#running.delete(message.id);
      return;
    }
    if (this.#running.has(message.id)) {
      this.#postFailure(message.id, "duplicate-id", "worker request id is already running");
      return;
    }
    const handler = this.#handlers.get(message.method);
    if (handler === undefined) {
      this.#postFailure(message.id, "unknown-method", `unknown worker method ${message.method}`);
      return;
    }
    const controller = new AbortController();
    this.#running.set(message.id, controller);
    void this.#run(message.id, message.method, Uint8Array.from(message.body), handler, controller);
  }

  async #run(id: number, method: string, body: Uint8Array, handler: WorkerHandler, controller: AbortController): Promise<void> {
    try {
      const response = await handler(body, { id, method, signal: controller.signal });
      if (!isUint8Array(response)) throw new WorkerProtocolError("invalid-result", "worker handler must return a Uint8Array");
      if (response.byteLength > this.#limit) throw new WorkerProtocolError("response-message-limit", `worker response exceeds ${this.#limit} bytes`);
      if (this.#running.get(id) !== controller || this.#disposed) return;
      const copy = Uint8Array.from(response);
      this.#post(successMessage(id, copy), [copy.buffer as ArrayBuffer]);
    } catch (error) {
      if (this.#running.get(id) !== controller || this.#disposed || controller.signal.aborted) return;
      // A nested worker call can reject its own request after this handler ran.
      // Only a direct Wasm input rejection is still safe to retry here.
      const failure = WasmInputLimitError.is(error) ||
          (error instanceof WorkerProtocolError && error.code !== "request-message-limit" && error.code !== "input-limit")
        ? error : new WorkerProtocolError("handler-failed", error instanceof Error ? error.message : String(error), error);
      this.#postFailure(id, failure.code, failure.message);
    } finally {
      if (this.#running.get(id) === controller) this.#running.delete(id);
    }
  }

  #post(message: unknown, transfer: readonly Transferable[] = []): boolean {
    try {
      this.#transport.post(message, transfer);
      return true;
    } catch {
      this.dispose();
      return false;
    }
  }

  #postFailure(id: number, code: string, message: string): void {
    const safeCode = code.length > 0 && code.length <= 128 ? code : "worker-failed";
    this.#post(failureMessage(id, safeCode, message.slice(0, 8192)));
  }

  #malformedRequestId(value: unknown): number | undefined {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const input = value as Record<string, unknown>;
    if (input.protocol !== WORKER_PROTOCOL || input.kind !== "request") return undefined;
    return isWorkerRequestId(input.id) ? input.id : undefined;
  }
}
