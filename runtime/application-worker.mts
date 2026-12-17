import { LeanApplicationClient } from "./application-client.mjs";
import type { LeanApplicationClientOptions } from "./application-client.mjs";
import type { BrowserEffectProvider } from "./effect-provider.mjs";
import { abortReason, LeanWasmError, WasmAbiError, WorkerProtocolError } from "./errors.mjs";
import { loadLeanWasm, loadLeanWasmManifest } from "./loader.mjs";
import type {
  LoadedLeanWasm,
  LoadedLeanWasmManifest,
  LoadOptions,
  ManifestLoadOptions,
  ManifestSource,
} from "./loader.mjs";
import type { LeanWasmManifest, ManifestExpectations } from "./manifest.mjs";
import { DEFAULT_PACKET_BYTE_LIMIT } from "./packet.mjs";
import { ResourceScope } from "./scope.mjs";
import { hasUnpairedUtf16Surrogate } from "./strict-json.mjs";
import { WorkerClient } from "./worker-client.mjs";
import { WorkerHost } from "./worker-host.mjs";
import { createBrokeredWorkerConstructor } from "./worker-broker.mjs";
import { browserWorkerTransport, workerGlobalTransport } from "./worker-transport.mjs";
import type { WorkerGlobalEndpoint } from "./worker-transport.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export const APPLICATION_WORKER_PROTOCOL = "lean-wasm/application-worker/1" as const;

export interface WasmApplicationRuntimeInfo {
  readonly leanVersion: string;
  readonly target: string;
  readonly wordBits: number;
  readonly memoryBytes: number;
  readonly threads: boolean;
  readonly moduleCount: number;
  readonly revision: string;
  readonly execution: "main" | "worker";
}

export interface ConnectLeanApplicationWorkerOptions
    extends Omit<ManifestLoadOptions, "expected"> {
  readonly expected?: Omit<ManifestExpectations, "profile">;
  readonly startupDeadlineMs?: number;
  readonly shutdownDeadlineMs?: number;
  readonly maxMessageBytes?: number;
}

export interface InstallLeanApplicationWorkerOptions
    extends Omit<LoadOptions, "baseUrl" | "expected" | "signal"> {
  readonly initializationDeadlineMs?: number;
  readonly maxMessageBytes?: number;
}

export interface LeanApplicationWorkerInstallation {
  readonly loaded: LoadedLeanWasm;
  readonly host: WorkerHost;
  readonly runtimeInfo: WasmApplicationRuntimeInfo;
  dispose(reason?: unknown): Promise<void>;
}

interface WorkerInitialization {
  readonly protocol: typeof APPLICATION_WORKER_PROTOCOL;
  readonly kind: "initialize";
  readonly token: string;
  readonly manifest: LeanWasmManifest;
  readonly baseUrl: string | null;
}

interface WorkerReady {
  readonly protocol: typeof APPLICATION_WORKER_PROTOCOL;
  readonly kind: "ready";
  readonly token: string;
  readonly manifestId: string;
  readonly glueSha256: string;
  readonly wasmSha256: string;
  readonly runtimeInfo: WasmApplicationRuntimeInfo;
}

interface WorkerFailure {
  readonly protocol: typeof APPLICATION_WORKER_PROTOCOL;
  readonly kind: "failure";
  readonly token: string;
  readonly code: string;
  readonly message: string;
}

type WorkerStartupResponse = WorkerReady | WorkerFailure;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const defaultStartupDeadline = 120000;
const defaultShutdownDeadline = 2000;
let tokenCounter = 0;

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError(`${label} must be a positive safe integer`);
  return result;
}

async function withinStartupDeadline<Result>(
  timeout: number,
  signal: AbortSignal | undefined,
  action: (signal: AbortSignal) => Promise<Result>,
): Promise<Result> {
  if (signal?.aborted) throw abortReason(signal);
  const controller = new AbortController();
  let rejectDeadline!: (reason: unknown) => void;
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const stop = (reason: unknown): void => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    rejectDeadline(reason);
  };
  const aborted = (): void => stop(abortReason(signal!));
  const timer = setTimeout(() => stop(new WorkerProtocolError(
    "startup-timeout", "application worker initialization exceeded its deadline",
  )), timeout);
  signal?.addEventListener("abort", aborted, { once: true });
  if (signal?.aborted) aborted();
  try {
    return await Promise.race([action(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", aborted);
  }
}

function plain(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkerProtocolError("invalid-startup", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exact(value: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  const result = plain(value, label);
  const allowed = new Set(fields);
  for (const key of Object.keys(result)) {
    if (!allowed.has(key)) throw new WorkerProtocolError("invalid-startup", `${label} contains unknown field ${key}`);
  }
  return result;
}

function startupToken(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw new WorkerProtocolError("invalid-startup", "application worker token is invalid");
  }
  return value;
}

function nonemptyText(value: unknown, label: string, maximum = 8192): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    throw new WorkerProtocolError("invalid-startup", `${label} is invalid`);
  }
  return value;
}

function safeInteger(value: unknown, label: string, positive = false): number {
  if (!Number.isSafeInteger(value) || (value as number) < (positive ? 1 : 0)) {
    throw new WorkerProtocolError("invalid-startup", `${label} must be ${positive ? "a positive" : "a nonnegative"} safe integer`);
  }
  return value as number;
}

function runtimeInfo(
  manifest: LeanWasmManifest,
  memoryBytes: number,
  execution: WasmApplicationRuntimeInfo["execution"],
): WasmApplicationRuntimeInfo {
  return Object.freeze({
    leanVersion: manifest.leanVersion,
    target: manifest.target,
    wordBits: safeInteger(manifest.wordBits, "runtime wordBits"),
    memoryBytes: safeInteger(memoryBytes, "runtime memoryBytes", true),
    threads: manifest.features.threads,
    moduleCount: safeInteger(manifest.modules.length, "runtime moduleCount"),
    revision: manifest.leanRevision,
    execution,
  });
}

export function mainThreadApplicationRuntimeInfo(
  loaded: LoadedLeanWasm,
): WasmApplicationRuntimeInfo {
  return runtimeInfo(loaded.manifest, loaded.runtime.memoryByteLength, "main");
}

function parseRuntimeInfo(value: unknown): WasmApplicationRuntimeInfo {
  const input = exact(value, "application worker runtimeInfo", [
    "leanVersion", "target", "wordBits", "memoryBytes", "threads", "moduleCount", "revision", "execution",
  ]);
  if (typeof input.threads !== "boolean" || input.execution !== "worker") {
    throw new WorkerProtocolError("invalid-startup", "application worker runtimeInfo has invalid execution fields");
  }
  return Object.freeze({
    leanVersion: nonemptyText(input.leanVersion, "runtime leanVersion", 256),
    target: nonemptyText(input.target, "runtime target", 256),
    wordBits: safeInteger(input.wordBits, "runtime wordBits"),
    memoryBytes: safeInteger(input.memoryBytes, "runtime memoryBytes", true),
    threads: input.threads,
    moduleCount: safeInteger(input.moduleCount, "runtime moduleCount"),
    revision: nonemptyText(input.revision, "runtime revision", 256),
    execution: "worker",
  });
}

function parseStartupResponse(value: unknown, token: string): WorkerStartupResponse | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.protocol !== APPLICATION_WORKER_PROTOCOL) return null;
  if (startupToken(candidate.token) !== token) {
    throw new WorkerProtocolError("invalid-startup", "application worker returned another startup token");
  }
  if (candidate.kind === "failure") {
    const input = exact(candidate, "application worker failure", ["protocol", "kind", "token", "code", "message"]);
    return Object.freeze({
      protocol: APPLICATION_WORKER_PROTOCOL,
      kind: "failure",
      token,
      code: nonemptyText(input.code, "application worker failure code", 128),
      message: typeof input.message === "string" && input.message.length <= 8192
        ? input.message
        : (() => { throw new WorkerProtocolError("invalid-startup", "application worker failure message is invalid"); })(),
    });
  }
  if (candidate.kind !== "ready") {
    throw new WorkerProtocolError("invalid-startup", `unknown application worker startup kind ${String(candidate.kind)}`);
  }
  const input = exact(candidate, "application worker ready message", [
    "protocol", "kind", "token", "manifestId", "glueSha256", "wasmSha256", "runtimeInfo",
  ]);
  return Object.freeze({
    protocol: APPLICATION_WORKER_PROTOCOL,
    kind: "ready",
    token,
    manifestId: nonemptyText(input.manifestId, "application worker manifestId", 128),
    glueSha256: nonemptyText(input.glueSha256, "application worker glue digest", 64),
    wasmSha256: nonemptyText(input.wasmSha256, "application worker Wasm digest", 64),
    runtimeInfo: parseRuntimeInfo(input.runtimeInfo),
  });
}

function sameRuntimeInfo(
  actual: WasmApplicationRuntimeInfo,
  manifest: LeanWasmManifest,
): boolean {
  return actual.leanVersion === manifest.leanVersion && actual.target === manifest.target &&
    actual.wordBits === manifest.wordBits && actual.threads === manifest.features.threads &&
    actual.moduleCount === manifest.modules.length && actual.revision === manifest.leanRevision &&
    actual.execution === "worker";
}

function newToken(): string {
  tokenCounter += 1;
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  return randomUUID === undefined
    ? `worker:${Date.now().toString(36)}:${tokenCounter.toString(36)}`
    : randomUUID();
}

export class LeanApplicationWorkerConnection {
  readonly manifest: LeanWasmManifest;
  readonly runtimeInfo: WasmApplicationRuntimeInfo;
  readonly #client: WorkerClient;
  readonly #shutdownDeadline: number;
  #applicationCreated = false;
  #application?: { dispose(): Promise<void> };
  #disposal?: Promise<void>;

  constructor(
    manifest: LeanWasmManifest,
    info: WasmApplicationRuntimeInfo,
    client: WorkerClient,
    shutdownDeadlineMs = defaultShutdownDeadline,
  ) {
    this.manifest = manifest;
    this.runtimeInfo = info;
    this.#client = client;
    this.#shutdownDeadline = positiveInteger(shutdownDeadlineMs, defaultShutdownDeadline, "shutdownDeadlineMs");
  }

  get closed(): boolean { return this.#disposal !== undefined || this.#client.closed; }

  invokeText(source: string): Promise<string> {
    if (this.manifest.dispatchType === "bytes") return Promise.reject(new WasmAbiError("call", "invokeText requires a text dispatcher"));
    if (typeof source !== "string") return Promise.reject(new TypeError("application worker input must be text"));
    if (hasUnpairedUtf16Surrogate(source)) {
      return Promise.reject(new WasmAbiError("call", "Lean call input contains an unpaired UTF-16 surrogate"));
    }
    return this.#client.call("invoke", encoder.encode(source)).then(bytes => decoder.decode(bytes));
  }

  invokeBytes(source: Uint8Array): Promise<Uint8Array> {
    if (!isUint8Array(source)) return Promise.reject(new TypeError("worker input must be Uint8Array"));
    return this.#client.call("invoke", source);
  }

  /** Immediately terminate this entire isolated runtime and reject its outstanding calls. */
  terminate(): void { this.#client.dispose(); }

  createClient<View = unknown, Output = unknown>(
    provider: BrowserEffectProvider,
    options: LeanApplicationClientOptions<View, Output> = {},
  ): LeanApplicationClient<View, Output> {
    if (this.#applicationCreated || this.closed) {
      throw new WorkerProtocolError("application-created", "application worker accepts one resident application client");
    }
    this.#applicationCreated = true;
    const application = new LeanApplicationClient<View, Output>(this.manifest.dispatchType === "bytes"
      ? {invokeBytes: source => this.invokeBytes(source)} : source => this.invokeText(source), provider, options);
    this.#application = application;
    void this.#client.whenClosed.then(reason => {
      if (this.#disposal === undefined) {
        // Preserve local cleanup failures for a subsequent dispose() call.
        this.#disposal = application.disconnect(reason);
        void this.#disposal.catch(() => undefined);
      }
    });
    return application;
  }

  dispose(): Promise<void> {
    if (this.#disposal !== undefined) return this.#disposal;
    this.#disposal = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new WorkerProtocolError("shutdown-timeout", "application worker shutdown exceeded its deadline"));
        this.#client.dispose();
      }, this.#shutdownDeadline);
      try {
        // The deadline breaks stalled remote calls, but local cleanup must finish.
        await this.#application?.dispose();
        await this.#client.call("dispose", new Uint8Array(), { signal: controller.signal });
      } catch (error) {
        if (!(error instanceof WorkerProtocolError && error.code === "closed") &&
            error !== controller.signal.reason) throw error;
      } finally {
        clearTimeout(timer);
        this.#client.dispose();
      }
    })();
    return this.#disposal;
  }
}

function waitForWorkerReady(
  worker: Worker,
  token: string,
  timeout: number,
  send: () => void,
  signal?: AbortSignal,
): Promise<WorkerStartupResponse> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      worker.removeEventListener("message", receive);
      worker.removeEventListener("error", failed);
      worker.removeEventListener("messageerror", malformed);
      signal?.removeEventListener("abort", aborted);
    };
    const settle = (action: () => void): void => { cleanup(); action(); };
    const receive = (event: MessageEvent<unknown>): void => {
      try {
        const response = parseStartupResponse(event.data, token);
        if (response !== null) settle(() => resolve(response));
      } catch (error) { settle(() => reject(error)); }
    };
    const failed = (event: ErrorEvent): void => settle(() => reject(new WorkerProtocolError(
      "startup-failed", event.message || "application worker failed to start", event.error,
    )));
    const malformed = (): void => settle(() => reject(new WorkerProtocolError(
      "startup-message", "application worker sent an unserializable startup message",
    )));
    const aborted = (): void => settle(() => reject(abortReason(signal!)));
    const timer = setTimeout(() => settle(() => reject(new WorkerProtocolError(
      "startup-timeout", "application worker initialization exceeded its deadline",
    ))), timeout);
    worker.addEventListener("message", receive);
    worker.addEventListener("error", failed);
    worker.addEventListener("messageerror", malformed);
    signal?.addEventListener("abort", aborted, { once: true });
    try { send(); }
    catch (error) { settle(() => reject(new WorkerProtocolError(
      "startup-send", "could not initialize application worker", error,
    ))); }
  });
}

export async function connectLeanApplicationWorker(
  worker: Worker,
  source: ManifestSource | (() => Promise<LoadedLeanWasmManifest>),
  options: ConnectLeanApplicationWorkerOptions = {},
): Promise<LeanApplicationWorkerConnection> {
  if (worker === null || typeof worker !== "object" || typeof worker.postMessage !== "function" ||
      typeof worker.terminate !== "function") throw new TypeError("application worker is invalid");
  const transport = browserWorkerTransport(worker);
  try {
    const timeout = positiveInteger(options.startupDeadlineMs, defaultStartupDeadline, "startupDeadlineMs");
    return await withinStartupDeadline(timeout, options.signal, async signal => {
      const stop = (): void => transport.terminate?.();
      signal.addEventListener("abort", stop, { once: true });
      try {
        // Waiting for a shared manifest still counts against this worker's startup deadline.
        const resolved = typeof source === "function" ? await source() : { manifest: source, baseUrl: options.baseUrl };
        const loadedManifest = await loadLeanWasmManifest(resolved.manifest, {
          baseUrl: resolved.baseUrl ?? options.baseUrl,
          fetch: options.fetch,
          signal,
          maxManifestBytes: options.maxManifestBytes,
          expected: { ...options.expected, profile: "application" },
        });
        const manifest = loadedManifest.manifest;
        const token = newToken();
        const initialization: WorkerInitialization = {
          protocol: APPLICATION_WORKER_PROTOCOL,
          kind: "initialize",
          token,
          manifest,
          baseUrl: loadedManifest.baseUrl?.href ?? null,
        };
        const response = await waitForWorkerReady(
          worker,
          token,
          timeout,
          () => worker.postMessage(initialization),
          signal,
        );
        if (response.kind === "failure") {
          throw new WorkerProtocolError(response.code, response.message);
        }
        const digests = manifest.sha256!;
        if (response.manifestId !== manifest.id || response.glueSha256 !== digests.glue ||
            response.wasmSha256 !== digests.wasm || !sameRuntimeInfo(response.runtimeInfo, manifest)) {
          throw new WorkerProtocolError("startup-mismatch", "application worker loaded a different runtime bundle");
        }
        return new LeanApplicationWorkerConnection(
          manifest,
          response.runtimeInfo,
          new WorkerClient(transport, {
            // The worker counts only the body, which is the entire UTF-8 or binary packet.
            maxMessageBytes: options.maxMessageBytes ?? DEFAULT_PACKET_BYTE_LIMIT,
            ownWorker: true,
          }),
          options.shutdownDeadlineMs,
        );
      } finally { signal.removeEventListener("abort", stop); }
    });
  } catch (error) {
    try { transport.terminate?.(); } catch {}
    throw error;
  }
}

function parseInitialization(value: unknown): WorkerInitialization | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.protocol !== APPLICATION_WORKER_PROTOCOL) return null;
  const input = exact(candidate, "application worker initialization", [
    "protocol", "kind", "token", "manifest", "baseUrl",
  ]);
  if (input.kind !== "initialize") {
    throw new WorkerProtocolError("invalid-startup", "application worker expected an initialize message");
  }
  if (input.baseUrl !== null && typeof input.baseUrl !== "string") {
    throw new WorkerProtocolError("invalid-startup", "application worker baseUrl must be text or null");
  }
  const baseUrl = input.baseUrl === null ? null : new URL(input.baseUrl as string).href;
  return {
    protocol: APPLICATION_WORKER_PROTOCOL,
    kind: "initialize",
    token: startupToken(input.token),
    manifest: plain(input.manifest, "application worker manifest") as unknown as LeanWasmManifest,
    baseUrl,
  };
}

function waitForInitialization(
  endpoint: WorkerGlobalEndpoint,
  timeout: number,
): Promise<WorkerInitialization> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => { clearTimeout(timer); endpoint.removeEventListener("message", receive); };
    const receive = (event: MessageEvent<unknown>): void => {
      try {
        const value = parseInitialization(event.data);
        if (value !== null) { cleanup(); resolve(value); }
      } catch (error) { cleanup(); reject(error); }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new WorkerProtocolError("startup-timeout", "application worker did not receive initialization"));
    }, timeout);
    endpoint.addEventListener("message", receive);
  });
}

export async function installLeanApplicationWorker(
  endpoint: WorkerGlobalEndpoint,
  options: InstallLeanApplicationWorkerOptions = {},
): Promise<LeanApplicationWorkerInstallation> {
  const initialization = await waitForInitialization(
    endpoint,
    positiveInteger(options.initializationDeadlineMs, defaultStartupDeadline, "initializationDeadlineMs"),
  );
  const scope = new ResourceScope();
  try {
    const loaded = await loadLeanWasm(initialization.manifest, {
      importModule: options.importModule,
      moduleOptions: {
        ...options.moduleOptions,
        ...(initialization.manifest.features.threads ? {
          pthreadWorkerConstructor: createBrokeredWorkerConstructor(endpoint),
        } : {}),
      },
      maxGlueBytes: options.maxGlueBytes,
      maxWasmBytes: options.maxWasmBytes,
      maxInputBytes: options.maxInputBytes,
      maxOutputBytes: options.maxOutputBytes,
      maxManifestBytes: options.maxManifestBytes,
      fetch: options.fetch,
      prepareModule: options.prepareModule,
      baseUrl: initialization.baseUrl ?? undefined,
      expected: { profile: "application" },
      signal: scope.signal,
    });
    scope.defer(() => loaded.runtime.dispose());
    const transport = workerGlobalTransport(endpoint);
    const host = WorkerHost.scoped(scope, transport, {
      invoke: body => loaded.runtime.invokeBytes(body),
      dispose: () => { loaded.runtime.dispose(); return new Uint8Array(); },
    }, { maxMessageBytes: options.maxMessageBytes ?? DEFAULT_PACKET_BYTE_LIMIT });
    const info = runtimeInfo(loaded.manifest, loaded.runtime.memoryByteLength, "worker");
    endpoint.postMessage({
      protocol: APPLICATION_WORKER_PROTOCOL,
      kind: "ready",
      token: initialization.token,
      manifestId: loaded.manifest.id,
      glueSha256: loaded.manifest.sha256!.glue,
      wasmSha256: loaded.manifest.sha256!.wasm,
      runtimeInfo: info,
    } satisfies WorkerReady);
    return Object.freeze({
      loaded,
      host,
      runtimeInfo: info,
      dispose: (reason?: unknown) => scope.dispose(reason),
    });
  } catch (error) {
    const code = error instanceof LeanWasmError ? error.phase : "startup-failed";
    try {
      endpoint.postMessage({
        protocol: APPLICATION_WORKER_PROTOCOL,
        kind: "failure",
        token: initialization.token,
        code,
        message: (error instanceof Error ? error.message : String(error)).slice(0, 8192),
      } satisfies WorkerFailure);
    } catch {}
    await scope.dispose(error).catch(() => undefined);
    throw error;
  }
}
