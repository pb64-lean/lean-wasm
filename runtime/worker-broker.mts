import type { WorkerGlobalEndpoint } from "./worker-transport.mjs";

const protocol = "lean-wasm.worker-broker.v1";

export interface WorkerBrokerHostOptions {
  readonly maxWorkers?: number;
  readonly createWorker?: (url: string, options: WorkerOptions) => Worker;
}

export interface BrokeredWorkerOptions {
  readonly baseUrl?: string | URL;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorDetails(error: unknown): { message: string; filename: string; lineno: number; colno: number } {
  if (object(error)) return {
    message: typeof error.message === "string" ? error.message : String(error),
    filename: typeof error.filename === "string" ? error.filename : "",
    lineno: typeof error.lineno === "number" ? error.lineno : 0,
    colno: typeof error.colno === "number" ? error.colno : 0,
  };
  return { message: String(error), filename: "", lineno: 0, colno: 0 };
}

function failure(port: MessagePort, error: unknown): void {
  port.postMessage({ kind: "error", ...errorDetails(error) });
}

// Incoming Worker events do not expose their original transfer list. Move owned
// buffers and ports onward; shared memories and compiled Wasm modules stay shared.
function messageTransfers(data: unknown, ports: readonly MessagePort[]): Transferable[] {
  const transfers = new Set<Transferable>(ports);
  const visited = new Set<object>();
  const pending: unknown[] = [data];
  const transferableNames = ["MessagePort", "ImageBitmap", "OffscreenCanvas", "AudioData", "VideoFrame",
    "ReadableStream", "WritableStream", "TransformStream", "MediaSourceHandle"];
  const constructors = transferableNames.flatMap(name => {
    const constructor = (globalThis as unknown as Record<string, unknown>)[name];
    return typeof constructor === "function" ? [constructor] : [];
  });
  while (pending.length > 0) {
    const value = pending.pop();
    if (!object(value) || visited.has(value)) continue;
    visited.add(value);
    if (value instanceof ArrayBuffer) { transfers.add(value); continue; }
    if (ArrayBuffer.isView(value)) { pending.push(value.buffer); continue; }
    if (constructors.some(constructor => value instanceof constructor)) {
      transfers.add(value as unknown as Transferable);
      continue;
    }
    if (value instanceof Map) {
      for (const [key, item] of value) pending.push(key, item);
    } else if (value instanceof Set) {
      for (const item of value) pending.push(item);
    } else if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
      for (const key of Object.keys(value)) pending.push(value[key]);
    }
  }
  return [...transfers];
}

/** Owns child workers on the browser host, so a blocked outer worker cannot strand them. */
export class WorkerBrokerHost {
  readonly #createWorker: (url: string, options: WorkerOptions) => Worker;
  readonly #maxWorkers: number;
  readonly #children = new Set<() => void>();
  #creating = 0;
  #disposed = false;

  constructor(outer: Worker, options: WorkerBrokerHostOptions = {}) {
    this.#maxWorkers = options.maxWorkers ?? 64;
    if (!Number.isSafeInteger(this.#maxWorkers) || this.#maxWorkers < 1) {
      throw new RangeError("maxWorkers must be a positive safe integer");
    }
    this.#createWorker = options.createWorker ?? ((url, settings) => new Worker(url, settings));
    outer.addEventListener("message", this.#receive);
  }

  readonly #receive = (event: MessageEvent<unknown>): void => {
    const input = event.data;
    if (!object(input) || input.protocol !== protocol || input.kind !== "spawn") return;
    event.stopImmediatePropagation();
    const port = input.port;
    if (!(port instanceof MessagePort)) return;
    if (this.#disposed || this.#children.size + this.#creating >= this.#maxWorkers) {
      failure(port, new Error(this.#disposed ? "worker owner is closed" : "child worker limit exceeded"));
      port.close();
      return;
    }
    let worker: Worker;
    this.#creating += 1;
    try {
      if (typeof input.url !== "string" || !object(input.options)) throw new TypeError("invalid child worker request");
      worker = this.#createWorker(input.url, input.options as WorkerOptions);
    } catch (error) {
      failure(port, error);
      port.close();
      return;
    } finally {
      this.#creating -= 1;
    }
    if (this.#disposed) {
      worker.terminate();
      port.close();
      return;
    }
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      this.#children.delete(close);
      worker.removeEventListener("message", message);
      worker.removeEventListener("error", error);
      worker.removeEventListener("messageerror", messageerror);
      port.onmessage = null;
      port.close();
      worker.terminate();
    };
    const message = (event: MessageEvent<unknown>): void => {
      if (closed) return;
      try {
        port.postMessage({ kind: "message", data: event.data, ports: [...event.ports] }, messageTransfers(event.data, event.ports));
      } catch (error) { failure(port, error); }
    };
    const error = (event: ErrorEvent): void => { if (!closed) failure(port, event); };
    const messageerror = (): void => { if (!closed) port.postMessage({ kind: "messageerror" }); };
    this.#children.add(close);
    worker.addEventListener("message", message);
    worker.addEventListener("error", error);
    worker.addEventListener("messageerror", messageerror);
    port.onmessage = event => {
      if (closed || !object(event.data)) return;
      if (event.data.kind === "terminate") close();
      else if (event.data.kind === "post") {
        try { worker.postMessage(event.data.data, event.data.transfer as Transferable[]); }
        catch (error) { failure(port, error); }
      }
    };
    port.onmessageerror = messageerror;
  };

  /** Terminates every child. The caller then terminates the outer worker itself. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    // Keep rejecting queued creation messages until the caller terminates the
    // outer worker, so their transferred ports are closed as well.
    for (const close of this.#children) close();
  }
}

/** Worker operations used by Emscripten, relayed to workers owned by the browser host. */
export function createBrokeredWorkerConstructor(endpointValue: object, options: BrokeredWorkerOptions = {}): typeof Worker {
  if (typeof (endpointValue as Partial<WorkerGlobalEndpoint>).postMessage !== "function") {
    throw new TypeError("worker endpoint must support postMessage");
  }
  const endpoint = endpointValue as WorkerGlobalEndpoint;
  class BrokeredWorker extends EventTarget {
    readonly #port: MessagePort;
    #closed = false;
    onmessage: ((this: Worker, event: MessageEvent) => unknown) | null = null;
    onmessageerror: ((this: Worker, event: MessageEvent) => unknown) | null = null;
    onerror: ((this: AbstractWorker, event: ErrorEvent) => unknown) | null = null;

    constructor(scriptURL: string | URL, settings: WorkerOptions = {}) {
      super();
      const url = new URL(String(scriptURL), options.baseUrl ?? globalThis.location?.href).href;
      const channel = new MessageChannel();
      this.#port = channel.port1;
      this.addEventListener("message", event => this.onmessage?.call(this as unknown as Worker, event as MessageEvent));
      this.addEventListener("messageerror", event => this.onmessageerror?.call(this as unknown as Worker, event as MessageEvent));
      this.addEventListener("error", event => this.onerror?.call(this as unknown as Worker, event as ErrorEvent));
      this.#port.onmessage = event => {
        if (this.#closed || !object(event.data)) return;
        const input = event.data;
        if (input.kind === "message") {
          this.dispatchEvent(new MessageEvent("message", { data: input.data, ports: input.ports as MessagePort[] }));
        } else if (input.kind === "messageerror") {
          this.dispatchEvent(new MessageEvent("messageerror"));
        } else if (input.kind === "error") {
          const details = errorDetails(input);
          const error = typeof ErrorEvent === "function"
            ? new ErrorEvent("error", { ...details, error: new Error(details.message), cancelable: true })
            : Object.assign(new Event("error", { cancelable: true }), details, { error: new Error(details.message) });
          this.dispatchEvent(error);
        }
      };
      this.#port.onmessageerror = () => { if (!this.#closed) this.dispatchEvent(new MessageEvent("messageerror")); };
      try {
        endpoint.postMessage({ protocol, kind: "spawn", url, options: {
          ...(settings.name === undefined ? {} : { name: settings.name }),
          ...(settings.type === undefined ? {} : { type: settings.type }),
          ...(settings.credentials === undefined ? {} : { credentials: settings.credentials }),
        }, port: channel.port2 }, [channel.port2]);
      } catch (error) {
        channel.port1.close();
        channel.port2.close();
        throw error;
      }
    }

    postMessage(message: unknown, transferOrOptions: Transferable[] | StructuredSerializeOptions = []): void {
      if (this.#closed) return;
      const transfer = Array.isArray(transferOrOptions) ? transferOrOptions : transferOrOptions.transfer ?? [];
      this.#port.postMessage({ kind: "post", data: message, transfer }, transfer);
    }

    terminate(): void {
      if (this.#closed) return;
      this.#closed = true;
      this.#port.postMessage({ kind: "terminate" });
      this.#port.close();
    }
  }
  return BrokeredWorker as unknown as typeof Worker;
}
