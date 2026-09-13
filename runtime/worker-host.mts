import { WorkerProtocolError } from "./errors.mjs";
import type { ResourceScope, ScopedResource } from "./scope.mjs";
import { DEFAULT_WORKER_MESSAGE_LIMIT, failureMessage, parseWorkerMessage, successMessage } from "./worker-protocol.mjs";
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
  readonly #handlers: WorkerHandlers;
  readonly #limit: number;
  readonly #running = new Map<number, AbortController>();
  readonly #removeMessageListener: () => void;
  #disposed = false;

  constructor(transport: WorkerTransport, handlers: WorkerHandlers, options: WorkerHostOptions = {}) {
    this.#transport = transport;
    this.#handlers = Object.freeze({ ...handlers });
    this.#limit = options.maxMessageBytes ?? DEFAULT_WORKER_MESSAGE_LIMIT;
    if (!Number.isSafeInteger(this.#limit) || this.#limit <= 0) throw new RangeError("maxMessageBytes must be a positive safe integer");
    this.#removeMessageListener = transport.onMessage(message => this.#receive(message));
  }

  static scoped(scope: ResourceScope, transport: WorkerTransport, handlers: WorkerHandlers, options: WorkerHostOptions = {}): WorkerHost {
    return scope.use(new WorkerHost(transport, handlers, options));
  }

  get running(): number { return this.#running.size; }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#removeMessageListener();
    for (const controller of this.#running.values()) controller.abort(new WorkerProtocolError("closed", "worker host was disposed"));
    this.#running.clear();
  }

  #receive(value: unknown): void {
    if (this.#disposed) return;
    let message;
    try { message = parseWorkerMessage(value, this.#limit); }
    catch { return; }
    if (message === null || message.kind === "response") return;
    if (message.kind === "cancel") {
      this.#running.get(message.id)?.abort(new WorkerProtocolError("cancelled", "worker request was cancelled"));
      this.#running.delete(message.id);
      return;
    }
    if (this.#running.has(message.id)) {
      this.#transport.post(failureMessage(message.id, "duplicate-id", "worker request id is already running"));
      return;
    }
    const handler = this.#handlers[message.method];
    if (handler === undefined) {
      this.#transport.post(failureMessage(message.id, "unknown-method", `unknown worker method ${message.method}`));
      return;
    }
    const controller = new AbortController();
    this.#running.set(message.id, controller);
    void this.#run(message.id, message.method, Uint8Array.from(message.body), handler, controller);
  }

  async #run(id: number, method: string, body: Uint8Array, handler: WorkerHandler, controller: AbortController): Promise<void> {
    try {
      const response = await handler(body, { id, method, signal: controller.signal });
      if (!(response instanceof Uint8Array)) throw new WorkerProtocolError("invalid-result", "worker handler must return a Uint8Array");
      if (response.byteLength > this.#limit) throw new WorkerProtocolError("message-limit", `worker response exceeds ${this.#limit} bytes`);
      if (this.#running.get(id) !== controller || this.#disposed) return;
      const copy = Uint8Array.from(response);
      this.#transport.post(successMessage(id, copy), [copy.buffer as ArrayBuffer]);
    } catch (error) {
      if (this.#running.get(id) !== controller || this.#disposed || controller.signal.aborted) return;
      const failure = error instanceof WorkerProtocolError ? error : new WorkerProtocolError("handler-failed", error instanceof Error ? error.message : String(error), error);
      this.#transport.post(failureMessage(id, failure.code, failure.message));
    } finally {
      if (this.#running.get(id) === controller) this.#running.delete(id);
    }
  }
}
