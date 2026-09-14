import { abortReason, CapabilityError } from "./errors.mjs";
import { createDomCapability } from "./dom.mjs";
import type { DomCapability } from "./dom.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import type { ResourceScope } from "./scope.mjs";
import type { VirtualFileSystemCapability } from "./vfs.mjs";

export interface CapabilityContext {
  readonly signal?: AbortSignal;
  readonly scope?: ResourceScope;
}

export interface FetchRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: readonly (readonly [string, string])[];
  readonly body?: Uint8Array;
  readonly credentials?: RequestCredentials;
  readonly redirect?: RequestRedirect;
}

export interface FetchReply {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
}

export interface FetchCapability {
  request(input: FetchRequest, context?: CapabilityContext): Promise<FetchReply>;
}

export interface TimerCapability {
  sleep(milliseconds: number, context?: CapabilityContext): Promise<void>;
}

export interface MonotonicClockCapability {
  nowNanoseconds(): bigint;
}

export interface RandomCapability {
  bytes(count: number): Uint8Array;
}

export type StorageArea = "local" | "session";

export interface StorageCapability {
  get(area: StorageArea, key: string): Promise<string | null>;
  set(area: StorageArea, key: string, value: string): Promise<void>;
  remove(area: StorageArea, key: string): Promise<void>;
}

export type ConsoleLevel = "debug" | "info" | "warn" | "error";

export interface ConsoleCapability {
  write(level: ConsoleLevel, message: string, details?: readonly unknown[]): Promise<void>;
}

export interface WorkerCapability {
  call(method: string, body: Uint8Array, context?: CapabilityContext): Promise<Uint8Array>;
}

export interface BrowserCapabilities {
  readonly fetch?: FetchCapability;
  readonly monotonicClock?: MonotonicClockCapability;
  readonly timer?: TimerCapability;
  readonly storage?: StorageCapability;
  readonly console?: ConsoleCapability;
  readonly random?: RandomCapability;
  readonly worker?: WorkerCapability;
  readonly virtualFileSystem?: VirtualFileSystemCapability;
  readonly dom?: DomCapability;
}

export type BrowserOperation =
  | { readonly kind: "fetch"; readonly request: FetchRequest }
  | { readonly kind: "monotonic-clock" }
  | { readonly kind: "timer"; readonly milliseconds: number }
  | { readonly kind: "storage.get"; readonly area: StorageArea; readonly key: string }
  | { readonly kind: "storage.set"; readonly area: StorageArea; readonly key: string; readonly value: string }
  | { readonly kind: "storage.remove"; readonly area: StorageArea; readonly key: string }
  | { readonly kind: "console"; readonly level: ConsoleLevel; readonly message: string; readonly details?: readonly unknown[] }
  | { readonly kind: "random"; readonly count: number }
  | { readonly kind: "worker"; readonly method: string; readonly body: Uint8Array }
  | { readonly kind: "virtual-filesystem.read"; readonly path: string }
  | { readonly kind: "virtual-filesystem.write"; readonly path: string; readonly contents: Uint8Array }
  | { readonly kind: "virtual-filesystem.remove"; readonly path: string }
  | { readonly kind: "dom.query"; readonly selector: string }
  | { readonly kind: "dom.create"; readonly tagName: string }
  | { readonly kind: "dom.set-text"; readonly target: OpaqueHandle; readonly value: string }
  | { readonly kind: "dom.set-attribute"; readonly target: OpaqueHandle; readonly name: string; readonly value: string }
  | { readonly kind: "dom.append"; readonly parent: OpaqueHandle; readonly child: OpaqueHandle }
  | { readonly kind: "dom.remove"; readonly target: OpaqueHandle };

export type BrowserOperationResult = FetchReply | Uint8Array | OpaqueHandle | bigint | string | null | void;

export interface BrowserCapabilityOptions {
  readonly fetch?: typeof globalThis.fetch | null;
  readonly localStorage?: Storage | null;
  readonly sessionStorage?: Storage | null;
  readonly console?: Pick<Console, ConsoleLevel> | null;
  readonly monotonicClock?: MonotonicClockCapability | null;
  readonly performance?: Pick<Performance, "now"> | null;
  readonly random?: RandomCapability | null;
  readonly crypto?: Pick<Crypto, "getRandomValues"> | null;
  readonly worker?: WorkerCapability;
  readonly virtualFileSystem?: VirtualFileSystemCapability;
  readonly dom?: DomCapability | null;
  readonly document?: Document | null;
  readonly handles?: OpaqueHandleTable;
  readonly maxFetchBytes?: number;
  readonly maxRandomBytes?: number;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
}

export function createMonotonicClockCapability(clock: Pick<Performance, "now">): MonotonicClockCapability {
  if (clock === null || typeof clock.now !== "function") {
    throw new CapabilityError("monotonic-clock", "unavailable", "a monotonic clock is unavailable");
  }
  let last = 0n;
  return Object.freeze({
    nowNanoseconds(): bigint {
      const milliseconds = clock.now.call(clock);
      if (!Number.isFinite(milliseconds) || milliseconds < 0) {
        throw new CapabilityError("monotonic-clock", "failed", "the monotonic clock returned an invalid value");
      }
      const measured = BigInt(Math.floor(milliseconds * 1_000_000));
      if (measured > last) last = measured;
      return last;
    },
  });
}

export function createRandomCapability(
  source: Pick<Crypto, "getRandomValues">,
  maxBytes = 1024 * 1024,
): RandomCapability {
  if (source === null || typeof source.getRandomValues !== "function") {
    throw new CapabilityError("random", "unavailable", "cryptographic randomness is unavailable");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("maxRandomBytes must be a positive safe integer");
  return Object.freeze({
    bytes(count: number): Uint8Array {
      if (!Number.isSafeInteger(count) || count < 0 || count > maxBytes) {
        throw new CapabilityError("random", "invalid-input", `random byte count must be between 0 and ${maxBytes}`);
      }
      const output = new Uint8Array(count);
      // Web Crypto limits each getRandomValues call to 65,536 bytes.
      for (let offset = 0; offset < output.byteLength; offset += 65536) {
        source.getRandomValues(output.subarray(offset, Math.min(offset + 65536, output.byteLength)));
      }
      return output;
    },
  });
}

function validByteLimit(value: number | undefined): number {
  const result = value ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError("maxFetchBytes must be a positive safe integer");
  return result;
}

function storageFromGlobal(name: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return (globalThis as typeof globalThis & { localStorage?: Storage; sessionStorage?: Storage })[name] ?? null;
  } catch {
    return null;
  }
}

async function readBoundedResponseBody(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) throw abortReason(signal);
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declaredLength = Number(declaredHeader);
    if (Number.isSafeInteger(declaredLength) && declaredLength >= 0 && declaredLength > limit) {
      try { await response.body?.cancel(); } catch {}
      throw new CapabilityError("fetch", "limit", `fetch response exceeds ${limit} bytes`);
    }
  }
  if (response.body === null) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let aborted = false;
  const abort = (): void => {
    aborted = true;
    void reader.cancel(abortReason(signal!)).catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    for (;;) {
      if (aborted) throw abortReason(signal!);
      const result = await reader.read();
      if (aborted) throw abortReason(signal!);
      if (result.done) break;
      if (!(result.value instanceof Uint8Array)) {
        throw new CapabilityError("fetch", "failed", "fetch response stream returned a non-byte chunk");
      }
      if (result.value.byteLength > limit - length) {
        try { await reader.cancel(); } catch {}
        throw new CapabilityError("fetch", "limit", `fetch response exceeds ${limit} bytes`);
      }
      const chunk = Uint8Array.from(result.value);
      chunks.push(chunk);
      length += chunk.byteLength;
    }
  } catch (error) {
    if (aborted || signal?.aborted) throw abortReason(signal!);
    if (error instanceof CapabilityError) throw error;
    // A rejected reader is a transport failure just like a rejected `fetch` call.  Keep
    // representation and size failures above non-retryable, while allowing an explicitly safe
    // retry policy to restart a response whose connection failed mid-body.
    throw new CapabilityError("fetch", "network", "could not read the fetch response body", error);
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function createFetchCapability(fetchImpl: typeof globalThis.fetch, maxBytes?: number): FetchCapability {
  if (typeof fetchImpl !== "function") throw new CapabilityError("fetch", "unavailable", "fetch is unavailable");
  const limit = validByteLimit(maxBytes);
  return Object.freeze({
    async request(input: FetchRequest, context: CapabilityContext = {}): Promise<FetchReply> {
      if (typeof input?.url !== "string" || input.url.length === 0) {
        throw new CapabilityError("fetch", "invalid-input", "fetch URL must be a non-empty string");
      }
      if (context.signal?.aborted) throw abortReason(context.signal);
      const headers = new Headers();
      for (const [name, value] of input.headers ?? []) headers.append(name, value);
      const method = input.method ?? "GET";
      if (typeof method !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) {
        throw new CapabilityError("fetch", "invalid-input", "fetch method must be a non-empty HTTP token");
      }
      const normalizedMethod = method.toUpperCase();
      if (normalizedMethod === "CONNECT" || normalizedMethod === "TRACE" || normalizedMethod === "TRACK") {
        throw new CapabilityError("fetch", "invalid-input", `${normalizedMethod} is forbidden by browser Fetch`);
      }
      const bodyForbidden = normalizedMethod === "GET" || normalizedMethod === "HEAD";
      if (bodyForbidden && input.body !== undefined && input.body.byteLength !== 0) {
        throw new CapabilityError("fetch", "invalid-input", `${normalizedMethod} requests cannot contain a body`);
      }
      const body = input.body === undefined || bodyForbidden ? undefined : Uint8Array.from(input.body).buffer;
      let response: Response;
      try {
        response = await fetchImpl(input.url, {
          method,
          headers,
          body,
          credentials: input.credentials,
          redirect: input.redirect,
          signal: context.signal,
        });
      } catch (error) {
        if (context.signal?.aborted) throw abortReason(context.signal);
        throw new CapabilityError("fetch", "network", `fetch failed for ${input.url}`, error);
      }
      const bytes = await readBoundedResponseBody(response, limit, context.signal);
      return Object.freeze({
        url: response.url,
        status: response.status,
        statusText: response.statusText,
        headers: Object.freeze([...response.headers.entries()].map(([name, value]) => Object.freeze([name, value] as const))),
        body: bytes,
      });
    },
  });
}

export function createTimerCapability(
  setTimer: typeof globalThis.setTimeout = globalThis.setTimeout.bind(globalThis),
  clearTimer: typeof globalThis.clearTimeout = globalThis.clearTimeout.bind(globalThis),
): TimerCapability {
  return Object.freeze({
    sleep(milliseconds: number, context: CapabilityContext = {}): Promise<void> {
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || milliseconds > 0x7fffffff) {
        return Promise.reject(new CapabilityError("timer", "invalid-input", "timer duration must be an integer from 0 through 2147483647"));
      }
      const signal = context.signal;
      if (signal?.aborted) return Promise.reject(abortReason(signal));
      return new Promise<void>((resolve, reject) => {
        let done = false;
        const finish = (failure?: unknown) => {
          if (done) return;
          done = true;
          if (signal !== undefined) signal.removeEventListener("abort", aborted);
          if (failure === undefined) resolve(); else reject(failure);
        };
        const timer = setTimer(() => finish(), milliseconds);
        const aborted = () => {
          clearTimer(timer);
          finish(abortReason(signal!));
        };
        if (signal !== undefined) signal.addEventListener("abort", aborted, { once: true });
      });
    },
  });
}

export function createStorageCapability(local: Storage | null, session: Storage | null): StorageCapability {
  const area = (name: StorageArea): Storage => {
    const value = name === "local" ? local : session;
    if (value === null) throw new CapabilityError("storage", "unavailable", `${name} storage is unavailable`);
    return value;
  };
  const invoke = async <Result,>(name: StorageArea, action: (storage: Storage) => Result): Promise<Result> => {
    try { return action(area(name)); }
    catch (error) {
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError("storage", "failed", `${name} storage operation failed`, error);
    }
  };
  return Object.freeze({
    get: (name: StorageArea, key: string) => invoke(name, storage => storage.getItem(key)),
    set: (name: StorageArea, key: string, value: string) => invoke(name, storage => storage.setItem(key, value)),
    remove: (name: StorageArea, key: string) => invoke(name, storage => storage.removeItem(key)),
  });
}

export function createConsoleCapability(consoleImpl: Pick<Console, ConsoleLevel>): ConsoleCapability {
  return Object.freeze({
    async write(level: ConsoleLevel, message: string, details: readonly unknown[] = []): Promise<void> {
      const method = consoleImpl[level];
      if (typeof method !== "function") throw new CapabilityError("console", "unavailable", `console.${level} is unavailable`);
      method.call(consoleImpl, message, ...details);
    },
  });
}

export function createBrowserCapabilities(options: BrowserCapabilityOptions = {}): BrowserCapabilities {
  const fetchImpl = options.fetch === undefined ? globalThis.fetch?.bind(globalThis) : options.fetch;
  const consoleImpl = options.console === undefined ? globalThis.console : options.console;
  const local = options.localStorage === undefined ? storageFromGlobal("localStorage") : options.localStorage;
  const session = options.sessionStorage === undefined ? storageFromGlobal("sessionStorage") : options.sessionStorage;
  const performanceImpl = options.performance === undefined ? globalThis.performance : options.performance;
  const monotonicClock = options.monotonicClock === undefined
    ? (performanceImpl === null || performanceImpl === undefined ? undefined : createMonotonicClockCapability(performanceImpl))
    : (options.monotonicClock ?? undefined);
  const cryptoImpl = options.crypto === undefined ? globalThis.crypto : options.crypto;
  const random = options.random === undefined
    ? (cryptoImpl === null || cryptoImpl === undefined ? undefined : createRandomCapability(cryptoImpl, options.maxRandomBytes))
    : (options.random ?? undefined);
  const documentImpl = options.document === undefined
    ? (typeof globalThis.document === "undefined" ? null : globalThis.document)
    : options.document;
  const dom = options.dom === undefined
    ? (documentImpl === null ? undefined : createDomCapability(documentImpl, options.handles ?? new OpaqueHandleTable()))
    : (options.dom ?? undefined);
  return Object.freeze({
    ...(fetchImpl === null || fetchImpl === undefined ? {} : { fetch: createFetchCapability(fetchImpl, options.maxFetchBytes) }),
    ...(monotonicClock === undefined ? {} : { monotonicClock }),
    timer: createTimerCapability(options.setTimeout, options.clearTimeout),
    storage: createStorageCapability(local, session),
    ...(consoleImpl === null ? {} : { console: createConsoleCapability(consoleImpl) }),
    ...(random === undefined ? {} : { random }),
    ...(options.worker === undefined ? {} : { worker: options.worker }),
    ...(options.virtualFileSystem === undefined ? {} : { virtualFileSystem: options.virtualFileSystem }),
    ...(dom === undefined ? {} : { dom }),
  });
}

function required<Name extends keyof BrowserCapabilities>(available: BrowserCapabilities, name: Name): NonNullable<BrowserCapabilities[Name]> {
  const capability = available[name];
  if (capability === undefined) throw new CapabilityError(name, "unavailable", `${name} capability is unavailable`);
  return capability as NonNullable<BrowserCapabilities[Name]>;
}

export async function dispatchBrowserOperation(
  available: BrowserCapabilities,
  operation: BrowserOperation,
  context: CapabilityContext = {},
): Promise<BrowserOperationResult> {
  const scope = (): ResourceScope => {
    if (context.scope === undefined) throw new CapabilityError("dom", "invalid-input", "DOM allocation requires a resource scope");
    return context.scope;
  };
  switch (operation.kind) {
    case "fetch": return required(available, "fetch").request(operation.request, context);
    case "monotonic-clock": return required(available, "monotonicClock").nowNanoseconds();
    case "timer": return required(available, "timer").sleep(operation.milliseconds, context);
    case "storage.get": return required(available, "storage").get(operation.area, operation.key);
    case "storage.set": return required(available, "storage").set(operation.area, operation.key, operation.value);
    case "storage.remove": return required(available, "storage").remove(operation.area, operation.key);
    case "console": return required(available, "console").write(operation.level, operation.message, operation.details);
    case "random": return required(available, "random").bytes(operation.count);
    case "worker": return required(available, "worker").call(operation.method, operation.body, context);
    case "virtual-filesystem.read": return required(available, "virtualFileSystem").readFile(operation.path, context);
    case "virtual-filesystem.write": return required(available, "virtualFileSystem").writeFile(operation.path, operation.contents, context);
    case "virtual-filesystem.remove": return required(available, "virtualFileSystem").removeFile(operation.path, context);
    case "dom.query": return required(available, "dom").querySelector(operation.selector, scope());
    case "dom.create": return required(available, "dom").createElement(operation.tagName, scope());
    case "dom.set-text": return required(available, "dom").setText(operation.target, operation.value);
    case "dom.set-attribute": return required(available, "dom").setAttribute(operation.target, operation.name, operation.value);
    case "dom.append": return required(available, "dom").appendChild(operation.parent, operation.child);
    case "dom.remove": return required(available, "dom").remove(operation.target);
  }
}
