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
  readonly body?: Uint8Array | FetchStreamingBody;
  readonly authentication?: FetchAuthentication;
  readonly credentials: RequestCredentials;
  readonly redirect: RequestRedirect;
  readonly originPolicy: FetchOriginPolicy;
  readonly requestByteLimit: number;
  readonly responseByteLimit: number;
  readonly headerByteLimit: number;
}

export interface FetchStreamingBody {
  readonly kind: "stream";
  readonly expectedBytes?: number;
}

export type FetchAuthentication =
  | { readonly kind: "anonymous" }
  | { readonly kind: "required"; readonly permission: string };

export type FetchOriginPolicy =
  | { readonly kind: "same-origin" }
  | { readonly kind: "allowed"; readonly origins: readonly string[] }
  | { readonly kind: "any" };

export type FetchResponseType = ResponseType | "default";

export interface FetchReplyHead {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly responseType: FetchResponseType;
  readonly headers: readonly (readonly [string, string])[];
}

export interface FetchReply extends FetchReplyHead {
  readonly body: Uint8Array;
}

export interface FetchTransaction {
  write(chunk: Uint8Array, context?: CapabilityContext): Promise<void>;
  finish(context?: CapabilityContext): Promise<FetchReplyHead>;
  read(maximumBytes: number, context?: CapabilityContext): Promise<Uint8Array | null>;
  dispose(reason?: unknown): Promise<void>;
}

export interface FetchCapability {
  request(input: FetchRequest, context?: CapabilityContext): Promise<FetchReply>;
  open?(input: FetchRequest, context?: CapabilityContext): Promise<FetchTransaction>;
}

export interface FetchAuthenticationDetail {
  readonly url: string;
  readonly method: string;
  readonly permission: string;
  readonly credentials: RequestCredentials;
  readonly headers: readonly (readonly [string, string])[];
  readonly signal?: AbortSignal;
}

export type FetchAuthenticator = (
  detail: FetchAuthenticationDetail,
) => readonly (readonly [string, string])[] | PromiseLike<readonly (readonly [string, string])[]>;

export interface FetchCapabilityOptions {
  readonly maxBytes?: number;
  readonly baseUrl?: string | URL;
  readonly allowedOrigins?: readonly string[];
  readonly authenticate?: FetchAuthenticator;
  readonly requestStreams?: boolean;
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
  readonly fetchBaseUrl?: string | URL;
  readonly fetchAllowedOrigins?: readonly string[];
  readonly fetchAuthenticator?: FetchAuthenticator;
  readonly fetchRequestStreams?: boolean;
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

const httpToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const fetchResponseTypes = new Set<FetchResponseType>(["basic", "cors", "default", "error", "opaque", "opaqueredirect"]);

const forbiddenRequestHeaders = new Set(["accept-charset", "accept-encoding", "access-control-request-headers",
  "access-control-request-method", "connection", "content-length", "cookie", "cookie2", "date", "dnt", "expect",
  "host", "keep-alive", "origin", "referer", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade", "via",
  "permissions-policy", "user-agent"]);

function appendRequestHeader(headers: Headers, name: string, value: string): void {
  const lower = name.toLowerCase();
  if (forbiddenRequestHeaders.has(lower) || lower.startsWith("sec-") || lower.startsWith("proxy-") ||
      ["x-http-method", "x-http-method-override", "x-method-override"].includes(lower) &&
        value.split(",").some(method => ["CONNECT", "TRACE", "TRACK"].includes(method.trim().toUpperCase()))) {
    throw new CapabilityError("fetch", "invalid-input", `request header ${name} is forbidden by browser Fetch`);
  }
  headers.append(name, value);
}

function safePositive(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new CapabilityError("fetch", "invalid-input", `${label} must be between 1 and ${maximum}`);
  }
  return value;
}

function byteLength(value: string): number { return new TextEncoder().encode(value).byteLength; }

function headersByteLength(headers: Iterable<readonly [string, string]>): number {
  let total = 0;
  for (const [name, value] of headers) total += byteLength(name) + byteLength(value) + 4;
  return total;
}

function canonicalOrigin(value: string, label: string): string {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== value ||
        url.username !== "" || url.password !== "") throw new Error();
    return url.origin;
  } catch {
    throw new CapabilityError("fetch", "invalid-input", `${label} must be a canonical HTTP origin`);
  }
}

function abortable<Value>(operation: PromiseLike<Value>, signal?: AbortSignal): Promise<Value> {
  const pending = Promise.resolve(operation);
  if (signal === undefined) return pending;
  if (signal.aborted) {
    void pending.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<Value>((resolve, reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(
      value => { signal.removeEventListener("abort", abort); if (signal.aborted) reject(abortReason(signal)); else resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

function defaultBaseUrl(): string | undefined {
  const location = (globalThis as typeof globalThis & { location?: Location }).location;
  return location?.href;
}

function requestStreamSupport(): boolean {
  if (typeof Request !== "function" || typeof ReadableStream !== "function") return false;
  try {
    let read = false;
    const init = {
      method: "POST",
      body: new ReadableStream<Uint8Array>(),
      get duplex() { read = true; return "half"; },
    } as RequestInit & { readonly duplex: "half" };
    void new Request("https://lean-wasm.invalid/", init);
    return read;
  } catch {
    return false;
  }
}

interface PreparedFetch {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Uint8Array | FetchStreamingBody | undefined;
  readonly credentials: RequestCredentials;
  readonly redirect: RequestRedirect;
  readonly mode: RequestMode;
  readonly requestByteLimit: number;
  readonly responseByteLimit: number;
  readonly headerByteLimit: number;
}

async function prepareFetch(
  input: FetchRequest,
  context: CapabilityContext,
  maximumBytes: number,
  baseUrl: string | undefined,
  hostOrigins: ReadonlySet<string> | undefined,
  authenticate: FetchAuthenticator | undefined,
): Promise<PreparedFetch> {
  if (typeof input?.url !== "string" || input.url.length === 0) {
    throw new CapabilityError("fetch", "invalid-input", "fetch URL must be a non-empty string");
  }
  if (context.signal?.aborted) throw abortReason(context.signal);
  let url: URL;
  try { url = new URL(input.url, baseUrl); }
  catch { throw new CapabilityError("fetch", "invalid-input", "fetch URL is invalid"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    throw new CapabilityError("fetch", "invalid-input", "fetch URL must be HTTP without embedded credentials");
  }
  if (!input.originPolicy || !["same-origin", "allowed", "any"].includes(input.originPolicy.kind)) {
    throw new CapabilityError("fetch", "invalid-input", "fetch origin policy is invalid");
  }
  const baseOrigin = baseUrl === undefined ? undefined : new URL(baseUrl).origin;
  if (input.originPolicy.kind === "same-origin") {
    if (baseOrigin === undefined || url.origin !== baseOrigin) {
      throw new CapabilityError("fetch", "invalid-input", "fetch URL is outside the same-origin policy");
    }
  } else if (input.originPolicy.kind === "allowed") {
    if (!Array.isArray(input.originPolicy.origins) || input.originPolicy.origins.length === 0 ||
        !input.originPolicy.origins.map((origin, index) => canonicalOrigin(origin, `allowed origin ${index}`)).includes(url.origin)) {
      throw new CapabilityError("fetch", "invalid-input", "fetch URL is outside the allowed-origin policy");
    }
  }
  if (hostOrigins !== undefined && !hostOrigins.has(url.origin)) {
    throw new CapabilityError("fetch", "unavailable", "fetch URL is outside the host origin policy");
  }
  if (input.redirect === "follow" && (input.originPolicy.kind !== "any" || hostOrigins !== undefined)) {
    throw new CapabilityError("fetch", "invalid-input", "redirect follow requires unrestricted request and host origin policies");
  }
  if (!["omit", "same-origin", "include"].includes(input.credentials)) {
    throw new CapabilityError("fetch", "invalid-input", "fetch credentials mode is invalid");
  }
  if (!["follow", "error", "manual"].includes(input.redirect)) {
    throw new CapabilityError("fetch", "invalid-input", "fetch redirect mode is invalid");
  }
  const requestByteLimit = safePositive(input.requestByteLimit, "request byte limit", maximumBytes);
  const responseByteLimit = safePositive(input.responseByteLimit, "response byte limit", maximumBytes);
  const headerByteLimit = safePositive(input.headerByteLimit, "header byte limit", maximumBytes);
  const method = input.method ?? "GET";
  if (typeof method !== "string" || !httpToken.test(method)) {
    throw new CapabilityError("fetch", "invalid-input", "fetch method must be a non-empty HTTP token");
  }
  const normalizedMethod = ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"].includes(method.toUpperCase()) ? method.toUpperCase() : method;
  if (["CONNECT", "TRACE", "TRACK"].includes(method.toUpperCase())) {
    throw new CapabilityError("fetch", "invalid-input", `${normalizedMethod} is forbidden by browser Fetch`);
  }
  const streamBody = input.body !== undefined && !(input.body instanceof Uint8Array);
  const bufferedLength = input.body instanceof Uint8Array ? input.body.byteLength : 0;
  if ((normalizedMethod === "GET" || normalizedMethod === "HEAD") && (streamBody || bufferedLength !== 0)) {
    throw new CapabilityError("fetch", "invalid-input", `${normalizedMethod} requests cannot contain a body`);
  }
  if (bufferedLength > requestByteLimit || (streamBody && input.body.expectedBytes !== undefined &&
      (!Number.isSafeInteger(input.body.expectedBytes) || input.body.expectedBytes < 0 || input.body.expectedBytes > requestByteLimit))) {
    throw new CapabilityError("fetch", "limit", `fetch request exceeds ${requestByteLimit} bytes`);
  }
  const headers = new Headers();
  try { for (const [name, value] of input.headers ?? []) appendRequestHeader(headers, name, value); }
  catch (error) { throw new CapabilityError("fetch", "invalid-input", "fetch request contains an invalid header", error); }
  if (headersByteLength(headers) > headerByteLimit) {
    throw new CapabilityError("fetch", "limit", `fetch request headers exceed ${headerByteLimit} bytes`);
  }
  const authentication = input.authentication ?? { kind: "anonymous" };
  if (authentication.kind === "required") {
    if (typeof authentication.permission !== "string" || authentication.permission.length === 0) {
      throw new CapabilityError("fetch", "invalid-input", "fetch authentication permission must be non-empty");
    }
    if (authenticate === undefined) {
      throw new CapabilityError("fetch", "unavailable", "the fetch request requires an authentication provider");
    }
    let additions: readonly (readonly [string, string])[];
    try {
      additions = await abortable(Promise.resolve().then(() => authenticate(Object.freeze({
        url: url.href,
        method: normalizedMethod,
        permission: authentication.permission,
        credentials: input.credentials,
        headers: Object.freeze([...headers.entries()].map(pair => Object.freeze(pair) as readonly [string, string])),
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      }))), context.signal);
    } catch (error) {
      if (context.signal?.aborted) throw abortReason(context.signal);
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError("fetch", "failed", "fetch authentication failed", error);
    }
    if (!Array.isArray(additions) || additions.length > 64) {
      throw new CapabilityError("fetch", "invalid-input", "fetch authentication returned invalid headers");
    }
    try {
      for (const pair of additions) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string" || headers.has(pair[0])) {
          throw new Error();
        }
        appendRequestHeader(headers, pair[0], pair[1]);
      }
    } catch (error) {
      throw new CapabilityError("fetch", "invalid-input", "fetch authentication returned conflicting or invalid headers", error);
    }
    if (headersByteLength(headers) > headerByteLimit) {
      throw new CapabilityError("fetch", "limit", `fetch request headers exceed ${headerByteLimit} bytes`);
    }
  } else if (authentication.kind !== "anonymous") {
    throw new CapabilityError("fetch", "invalid-input", "fetch authentication policy is invalid");
  }
  if (context.signal?.aborted) throw abortReason(context.signal);
  return Object.freeze({
    url: url.href,
    method: normalizedMethod,
    headers,
    body: input.body,
    credentials: input.credentials,
    redirect: input.redirect,
    mode: input.originPolicy.kind === "same-origin" ? "same-origin" : "cors",
    requestByteLimit,
    responseByteLimit,
    headerByteLimit,
  });
}

class UploadSource {
  readonly stream: ReadableStream<Uint8Array>;
  #waitingPull: { controller: ReadableStreamDefaultController<Uint8Array>; resolve: () => void; reject: (reason?: unknown) => void } | undefined;
  #waitingWrite: { chunk: Uint8Array; resolve: () => void; reject: (reason?: unknown) => void } | undefined;
  #closed = false;
  #failure: unknown;

  constructor() {
    this.stream = new ReadableStream<Uint8Array>({
      pull: controller => this.pull(controller),
      cancel: reason => this.cancel(reason),
    }, { highWaterMark: 0 });
  }

  pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> | void {
    if (this.#failure !== undefined) { controller.error(this.#failure); return; }
    if (this.#waitingWrite !== undefined) {
      const write = this.#waitingWrite;
      this.#waitingWrite = undefined;
      controller.enqueue(write.chunk);
      write.resolve();
      return;
    }
    if (this.#closed) { controller.close(); return; }
    return new Promise<void>((resolve, reject) => { this.#waitingPull = { controller, resolve, reject }; });
  }

  cancel(reason?: unknown): void { this.fail(reason ?? new Error("fetch upload was cancelled")); }

  write(chunk: Uint8Array): Promise<void> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    if (this.#closed) return Promise.reject(new CapabilityError("fetch", "invalid-input", "fetch upload is closed"));
    if (this.#waitingWrite !== undefined) return Promise.reject(new CapabilityError("fetch", "invalid-input", "a fetch upload write is already pending"));
    if (this.#waitingPull !== undefined) {
      const pull = this.#waitingPull;
      this.#waitingPull = undefined;
      pull.controller.enqueue(Uint8Array.from(chunk));
      pull.resolve();
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.#waitingWrite = { chunk: Uint8Array.from(chunk), resolve, reject };
    });
  }

  close(): void {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#closed) return;
    if (this.#waitingWrite !== undefined) {
      throw new CapabilityError("fetch", "invalid-input", "cannot finish fetch upload while a write is pending");
    }
    this.#closed = true;
    if (this.#waitingPull !== undefined) {
      const pull = this.#waitingPull;
      this.#waitingPull = undefined;
      pull.controller.close();
      pull.resolve();
    }
  }

  fail(reason: unknown): void {
    if (this.#failure !== undefined) return;
    this.#failure = reason;
    const write = this.#waitingWrite;
    this.#waitingWrite = undefined;
    write?.reject(reason);
    const pull = this.#waitingPull;
    this.#waitingPull = undefined;
    if (pull !== undefined) {
      try { pull.controller.error(reason); } catch {}
      pull.reject(reason);
    }
  }
}

class BrowserFetchTransaction implements FetchTransaction {
  readonly #controller = new AbortController();
  readonly #prepared: PreparedFetch;
  readonly #upload: UploadSource | undefined;
  readonly #response: Promise<Response>;
  readonly #removeParentAbort: () => void;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #remainder: Uint8Array | undefined;
  #responseBytes = 0;
  #requestBytes = 0;
  #finished = false;
  #readBusy = false;
  #writeBusy = false;
  #disposed = false;

  constructor(fetchImpl: typeof globalThis.fetch, prepared: PreparedFetch, parentSignal: AbortSignal | undefined, streams: boolean) {
    this.#prepared = prepared;
    const abort = () => this.#controller.abort(abortReason(parentSignal!));
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener("abort", abort, { once: true });
    this.#removeParentAbort = () => parentSignal?.removeEventListener("abort", abort);
    const streaming = prepared.body !== undefined && !(prepared.body instanceof Uint8Array);
    if (streaming && !streams) {
      this.#removeParentAbort();
      throw new CapabilityError("fetch", "unavailable", "streaming fetch request bodies are unavailable in this browser");
    }
    this.#upload = streaming ? new UploadSource() : undefined;
    const body = this.#upload?.stream ?? (prepared.body instanceof Uint8Array && prepared.body.byteLength !== 0
      ? Uint8Array.from(prepared.body).buffer
      : undefined);
    const init: RequestInit & { duplex?: "half" } = {
      method: prepared.method,
      headers: prepared.headers,
      body,
      credentials: prepared.credentials,
      redirect: prepared.redirect,
      mode: prepared.mode,
      cache: "no-store",
      referrerPolicy: "strict-origin-when-cross-origin",
      signal: this.#controller.signal,
    } as RequestInit & { duplex?: "half" };
    if (streaming) init.duplex = "half";
    this.#response = Promise.resolve().then(() => fetchImpl(prepared.url, init)).catch(error => {
      const failure = this.#controller.signal.aborted ? abortReason(this.#controller.signal)
        : new CapabilityError("fetch", "network", `fetch failed for ${prepared.url}`, error);
      this.#upload?.fail(failure);
      throw failure;
    });
    void this.#response.catch(() => undefined);
  }

  async write(chunk: Uint8Array, context: CapabilityContext = {}): Promise<void> {
    this.#assertActive();
    if (this.#upload === undefined) throw new CapabilityError("fetch", "invalid-input", "fetch request body is not streaming");
    if (!(chunk instanceof Uint8Array)) throw new CapabilityError("fetch", "invalid-input", "fetch upload chunk must be bytes");
    if (this.#finished) throw new CapabilityError("fetch", "invalid-input", "fetch upload is finished");
    if (this.#writeBusy) throw new CapabilityError("fetch", "invalid-input", "a fetch upload write is already pending");
    this.#writeBusy = true;
    try {
      const next = this.#requestBytes + chunk.byteLength;
      const expected = this.#prepared.body instanceof Uint8Array ? undefined : this.#prepared.body?.expectedBytes;
      if (next > this.#prepared.requestByteLimit || (expected !== undefined && next > expected)) {
        const error = new CapabilityError("fetch", "limit", `fetch request exceeds ${this.#prepared.requestByteLimit} bytes`);
        await this.dispose(error);
        throw error;
      }
      await this.#race(this.#upload.write(chunk), context.signal);
      this.#requestBytes = next;
    } finally {
      this.#writeBusy = false;
    }
  }

  async finish(context: CapabilityContext = {}): Promise<FetchReplyHead> {
    this.#assertActive();
    if (this.#writeBusy) throw new CapabilityError("fetch", "invalid-input", "cannot finish fetch upload while a write is pending");
    if (!this.#finished) {
      const expected = this.#prepared.body instanceof Uint8Array ? undefined : this.#prepared.body?.expectedBytes;
      if (expected !== undefined && this.#requestBytes !== expected) {
        const error = new CapabilityError("fetch", "invalid-input", `fetch upload produced ${this.#requestBytes} bytes instead of ${expected}`);
        await this.dispose(error);
        throw error;
      }
      this.#upload?.close();
      this.#finished = true;
    }
    const response = await this.#race(this.#response, context.signal);
    const responseType = response.type as FetchResponseType;
    if (!fetchResponseTypes.has(responseType)) {
      throw new CapabilityError("fetch", "failed", "fetch returned an unsupported response type");
    }
    const filtered = responseType === "error" || responseType === "opaque" || responseType === "opaqueredirect";
    if ((response.status === 0) !== filtered) {
      throw new CapabilityError("fetch", "failed", "fetch returned inconsistent response visibility metadata");
    }
    const headers = Object.freeze([...response.headers.entries()].map(([name, value]) => Object.freeze([name, value] as const)));
    if (headersByteLength(headers) > this.#prepared.headerByteLimit) {
      await response.body?.cancel();
      throw new CapabilityError("fetch", "limit", `fetch response headers exceed ${this.#prepared.headerByteLimit} bytes`);
    }
    const encoding = response.headers.get("content-encoding");
    const declared = responseType === "cors" || (encoding !== null && encoding.trim().toLowerCase() !== "identity") ||
      this.#prepared.method === "HEAD" || [204, 205, 304].includes(response.status)
      ? null : response.headers.get("content-length");
    if (declared !== null && /^(0|[1-9][0-9]*)$/.test(declared) && BigInt(declared) > BigInt(this.#prepared.responseByteLimit)) {
      await response.body?.cancel();
      throw new CapabilityError("fetch", "limit", `fetch response exceeds ${this.#prepared.responseByteLimit} bytes`);
    }
    return Object.freeze({
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      responseType,
      headers,
    });
  }

  async read(maximumBytes: number, context: CapabilityContext = {}): Promise<Uint8Array | null> {
    this.#assertActive();
    if (!this.#finished) throw new CapabilityError("fetch", "invalid-input", "fetch upload must be finished before reading the response");
    safePositive(maximumBytes, "response chunk limit", this.#prepared.responseByteLimit);
    if (this.#readBusy) throw new CapabilityError("fetch", "invalid-input", "a fetch response read is already pending");
    this.#readBusy = true;
    try {
      if (this.#remainder !== undefined) {
        const result = this.#remainder.subarray(0, maximumBytes);
        this.#remainder = result.byteLength === this.#remainder.byteLength ? undefined : this.#remainder.subarray(result.byteLength);
        return Uint8Array.from(result);
      }
      const response = await this.#race(this.#response, context.signal);
      if (response.body === null) return null;
      this.#reader ??= response.body.getReader();
      let result: ReadableStreamReadResult<Uint8Array>;
      try { result = await this.#race(this.#reader.read(), context.signal); }
      catch (error) {
        if (context.signal?.aborted || this.#controller.signal.aborted) throw error;
        throw new CapabilityError("fetch", "network", "could not read the fetch response body", error);
      }
      if (result.done) {
        const reader = this.#reader;
        this.#reader = undefined;
        try { reader?.releaseLock(); } catch {}
        return null;
      }
      if (!(result.value instanceof Uint8Array)) {
        throw new CapabilityError("fetch", "failed", "fetch response stream returned a non-byte chunk");
      }
      if (result.value.byteLength > this.#prepared.responseByteLimit - this.#responseBytes) {
        const error = new CapabilityError("fetch", "limit", `fetch response exceeds ${this.#prepared.responseByteLimit} bytes`);
        await this.dispose(error);
        throw error;
      }
      this.#responseBytes += result.value.byteLength;
      const output = result.value.subarray(0, maximumBytes);
      if (output.byteLength < result.value.byteLength) this.#remainder = Uint8Array.from(result.value.subarray(output.byteLength));
      return Uint8Array.from(output);
    } finally {
      this.#readBusy = false;
    }
  }

  async dispose(reason: unknown = new DOMException("fetch transaction was closed", "AbortError")): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#removeParentAbort();
    this.#upload?.fail(reason);
    this.#controller.abort(reason);
    const reader = this.#reader;
    this.#reader = undefined;
    try { await reader?.cancel(reason); } catch {}
    try { reader?.releaseLock(); } catch {}
  }

  #assertActive(): void {
    if (this.#disposed) throw new CapabilityError("fetch", "invalid-input", "fetch transaction is closed");
    if (this.#controller.signal.aborted) throw abortReason(this.#controller.signal);
  }

  async #race<Value>(operation: Promise<Value>, signal?: AbortSignal): Promise<Value> {
    try {
      return await abortable(abortable(operation, this.#controller.signal), signal);
    } catch (error) {
      if (signal?.aborted || this.#controller.signal.aborted) {
        await this.dispose(signal?.aborted ? abortReason(signal) : abortReason(this.#controller.signal));
      }
      throw error;
    }
  }

}

export function createFetchCapability(
  fetchImpl: typeof globalThis.fetch,
  optionsInput: number | FetchCapabilityOptions = {},
): FetchCapability {
  if (typeof fetchImpl !== "function") throw new CapabilityError("fetch", "unavailable", "fetch is unavailable");
  const options = typeof optionsInput === "number" ? { maxBytes: optionsInput } : optionsInput;
  const maximumBytes = validByteLimit(options.maxBytes);
  const baseUrl = options.baseUrl === undefined ? defaultBaseUrl() : new URL(options.baseUrl).href;
  const hostOrigins = options.allowedOrigins === undefined ? undefined : new Set(options.allowedOrigins.map((origin, index) => canonicalOrigin(origin, `host allowed origin ${index}`)));
  const streams = options.requestStreams ?? requestStreamSupport();
  const open = async (input: FetchRequest, context: CapabilityContext = {}): Promise<FetchTransaction> => {
    const prepared = await prepareFetch(input, context, maximumBytes, baseUrl, hostOrigins, options.authenticate);
    return new BrowserFetchTransaction(fetchImpl, prepared, context.signal, streams);
  };
  return Object.freeze({
    open,
    async request(input: FetchRequest, context: CapabilityContext = {}): Promise<FetchReply> {
      if (input.body !== undefined && !(input.body instanceof Uint8Array)) {
        throw new CapabilityError("fetch", "invalid-input", "buffered Fetch cannot consume a streaming request body");
      }
      const transaction = await open(input, context);
      try {
        const head = await transaction.finish(context);
        const chunks: Uint8Array[] = [];
        let length = 0;
        for (;;) {
          const chunk = await transaction.read(Math.min(input.responseByteLimit, 64 * 1024), context);
          if (chunk === null) break;
          chunks.push(chunk);
          length += chunk.byteLength;
        }
        const body = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
        return Object.freeze({ ...head, body });
      } finally {
        await transaction.dispose();
      }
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
    ...(fetchImpl === null || fetchImpl === undefined ? {} : { fetch: createFetchCapability(fetchImpl, {
      maxBytes: options.maxFetchBytes,
      baseUrl: options.fetchBaseUrl,
      allowedOrigins: options.fetchAllowedOrigins,
      authenticate: options.fetchAuthenticator,
      requestStreams: options.fetchRequestStreams,
    }) }),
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
