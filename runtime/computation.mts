import {connectLeanApplicationWorker} from "./application-worker.mjs";
import type {ConnectLeanApplicationWorkerOptions, LeanApplicationWorkerConnection} from "./application-worker.mjs";
import type {CapabilityContext} from "./capabilities.mjs";
import {abortReason, CapabilityError} from "./errors.mjs";
import {loadLeanWasmManifest} from "./loader.mjs";
import type {LoadedLeanWasmManifest, ManifestSource} from "./loader.mjs";
import {isUint8Array} from "./worker-protocol.mjs";

export interface ComputationExecutor {
  run(input: Uint8Array, context?: CapabilityContext): Promise<Uint8Array>;
}

/** Each worker belongs to one invocation; terminate requests cleanup of every worker it owns. */
export interface ComputationWorker {
  invoke(input: Uint8Array): Promise<Uint8Array>;
  terminate(): void;
}

export interface ComputationOptions {
  readonly maxConcurrent?: number;
  readonly maxQueued?: number;
  readonly maxBytes?: number;
  /** Includes time waiting for a slot, module startup, and execution. */
  readonly timeoutMs?: number;
}

interface Job {
  readonly input: Uint8Array;
  readonly signal: AbortSignal;
  readonly abort: (reason: unknown) => void;
  readonly resolve: (output: Uint8Array) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
  started: boolean;
}

function bound(value: number | undefined, fallback: number, minimum: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < minimum || result > 0x7fffffff) throw new RangeError(`${label} is outside its supported range`);
  return result;
}

/** Isolated jobs cannot block the resident application and cancellation discards only their worker. */
export class IsolatedComputation implements ComputationExecutor {
  readonly #create: () => ComputationWorker;
  readonly #concurrency: number;
  readonly #queueLimit: number;
  readonly #byteLimit: number;
  readonly #timeout: number;
  readonly #queue: Job[] = [];
  readonly #active = new Set<Job>();
  readonly #lifetime = new AbortController();

  constructor(create: () => ComputationWorker, options: ComputationOptions = {}) {
    this.#create = create;
    this.#concurrency = bound(options.maxConcurrent, 2, 1, "maxConcurrent");
    this.#queueLimit = bound(options.maxQueued, 32, 0, "maxQueued");
    this.#byteLimit = bound(options.maxBytes, 8 * 1024 * 1024, 1, "maxBytes");
    this.#timeout = bound(options.timeoutMs, 30000, 1, "timeoutMs");
  }

  get running(): number { return this.#active.size; }
  get queued(): number { return this.#queue.length; }
  /** Shared resources outlive individual jobs and are cancelled on executor disposal. */
  get signal(): AbortSignal { return this.#lifetime.signal; }

  run(input: Uint8Array, context: CapabilityContext = {}): Promise<Uint8Array> {
    if (this.signal.aborted) return Promise.reject(new CapabilityError("computation", "unavailable", "computation executor is disposed"));
    if (!isUint8Array(input) || input.byteLength > this.#byteLimit) return Promise.reject(new CapabilityError("computation", "limit", "computation input exceeds its byte limit"));
    if (context.signal?.aborted) return Promise.reject(abortReason(context.signal));
    if (this.running >= this.#concurrency && this.queued >= this.#queueLimit) return Promise.reject(new CapabilityError("computation", "limit", "computation queue is full"));
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const propagate = (): void => controller.abort(abortReason(context.signal!));
      const timer = setTimeout(() => controller.abort(new CapabilityError("computation", "timeout", "computation exceeded its deadline")), this.#timeout);
      const job: Job = {
        input: Uint8Array.from(input), signal: controller.signal, abort: reason => controller.abort(reason), resolve, reject, started: false,
        cleanup: () => { clearTimeout(timer); context.signal?.removeEventListener("abort", propagate); controller.signal.removeEventListener("abort", cancelled); },
      };
      const cancelled = (): void => {
        if (job.started) return;
        const index = this.#queue.indexOf(job);
        if (index >= 0) this.#queue.splice(index, 1);
        job.cleanup();
        reject(abortReason(job.signal));
      };
      context.signal?.addEventListener("abort", propagate, {once: true});
      controller.signal.addEventListener("abort", cancelled, {once: true});
      this.#queue.push(job);
      if (context.signal?.aborted) propagate();
      this.#pump();
    });
  }

  dispose(): void {
    if (this.signal.aborted) return;
    const reason = new DOMException("computation executor was disposed", "AbortError");
    this.#lifetime.abort(reason);
    for (const job of [...this.#queue, ...this.#active]) job.abort(reason);
  }

  #pump(): void {
    while (!this.signal.aborted && this.running < this.#concurrency && this.#queue.length) {
      const job = this.#queue.shift()!;
      if (job.signal.aborted) continue;
      job.started = true;
      this.#active.add(job);
      void this.#execute(job);
    }
  }

  async #execute(job: Job): Promise<void> {
    let worker: ComputationWorker | undefined;
    let output: Uint8Array | undefined;
    let failure: unknown;
    let rejectStopped!: (reason: unknown) => void;
    const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
    void stopped.catch(() => {});
    const terminate = (): void => { const current = worker; worker = undefined; current?.terminate(); };
    const cancelled = (): void => {
      try { terminate(); } catch (error) { rejectStopped(error); return; }
      rejectStopped(abortReason(job.signal));
    };
    job.signal.addEventListener("abort", cancelled, {once: true});
    try {
      worker = this.#create();
      if (job.signal.aborted) { cancelled(); throw abortReason(job.signal); }
      const result = await Promise.race([worker.invoke(job.input), stopped]);
      if (job.signal.aborted) throw abortReason(job.signal);
      if (!isUint8Array(result) || result.byteLength > this.#byteLimit) throw new CapabilityError("computation", "limit", "computation result exceeds its byte limit");
      output = Uint8Array.from(result);
    } catch (error) { failure = error; }
    finally {
      job.signal.removeEventListener("abort", cancelled);
      try { terminate(); } catch (error) { failure ??= error; }
      job.cleanup();
      this.#active.delete(job);
      this.#pump();
    }
    if (output === undefined || failure !== undefined) job.reject(failure);
    else job.resolve(output);
  }

}

export interface WasmComputationOptions extends ComputationOptions,
    Omit<ConnectLeanApplicationWorkerOptions, "signal"> {}

/** The supplied module worker installs installLeanApplicationWorker once. */
export function createWasmComputation(createWorker: () => Worker, manifest: ManifestSource,
    options: WasmComputationOptions = {}): IsolatedComputation {
  // A Response has a single reader. Share its parse and final URL independently of any one job.
  let shared: Promise<LoadedLeanWasmManifest> | undefined;
  const source = manifest instanceof Response
    ? () => shared ??= loadLeanWasmManifest(manifest, {...options, signal: executor.signal})
    : manifest;
  const executor: IsolatedComputation = new IsolatedComputation(() => {
    const worker = createWorker();
    const controller = new AbortController();
    let connection: LeanApplicationWorkerConnection | undefined;
    const ready = connectLeanApplicationWorker(worker, source, {...options, signal: controller.signal}).then(value => {
      connection = value;
      if (controller.signal.aborted) { value.terminate(); throw abortReason(controller.signal); }
      if (value.manifest.dispatchType !== "bytes") throw new CapabilityError("computation", "invalid-input", "computations require a byte dispatcher");
      return value;
    });
    return {
      invoke: async input => (await ready).invokeBytes(input),
      terminate: () => {
        controller.abort(new DOMException("computation worker was terminated", "AbortError"));
        connection?.terminate();
      },
    };
  }, options);
  return executor;
}
