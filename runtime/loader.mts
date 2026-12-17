import { abortReason, ManifestError, WasmAbiError, WasmCallError, WasmInputLimitError } from "./errors.mjs";
import { RUNTIME_ABI_VERSION, validateManifest } from "./manifest.mjs";
import type { DispatchType, LeanWasmManifest, ManifestExpectations } from "./manifest.mjs";
import { sha256HexAsync } from "./sha256.mjs";
import { hasUnpairedUtf16Surrogate, parseStrictJson, StrictJsonError } from "./strict-json.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export interface RuntimeLimits {
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
}

export interface EmscriptenModuleOptions {
  readonly noInitialRun?: boolean;
  readonly locateFile?: (path: string, scriptDirectory: string) => string;
  readonly wasmBinary?: BufferSource;
  readonly print?: (text: string) => void;
  readonly printErr?: (text: string) => void;
  readonly onAbort?: (reason: unknown) => void;
  readonly onExit?: (status: number) => void;
  readonly mainScriptUrlOrBlob?: string;
  readonly pthreadWorkerConstructor?: new (scriptURL: string | URL, options?: WorkerOptions) => Worker;
}

/** The stable adapter surface exported by a lean_wasm_binary module. */
export interface EmscriptenLeanWasmModule {
  readonly HEAPU8: Uint8Array;
  readonly _lean_wasm_abi_version: () => number;
  readonly _lean_wasm_dispatch_type?: () => number;
  readonly _lean_wasm_initialize: () => number;
  readonly _lean_wasm_alloc: (size: number) => number;
  readonly _lean_wasm_free: (pointer: number) => void;
  readonly _lean_wasm_invoke: (pointer: number, size: number) => number;
  readonly _lean_wasm_result_status: (handle: number) => number;
  readonly _lean_wasm_result_ptr: (handle: number) => number;
  readonly _lean_wasm_result_len: (handle: number) => number;
  readonly _lean_wasm_result_drop: (handle: number) => void;
  readonly _lean_wasm_finalize: () => void;
  readonly PThread?: { terminateAllThreads(): void };
  readonly FS?: {
    mkdirTree(path: string): void;
    writeFile(path: string, data: Uint8Array): void;
  };
}

export type EmscriptenModuleFactory = (
  options?: EmscriptenModuleOptions,
) => EmscriptenLeanWasmModule | Promise<EmscriptenLeanWasmModule>;

/**
 * Imports generated Emscripten glue. When `verifiedSource` is present, an override must evaluate
 * those exact manifest-bound bytes rather than fetching `specifier` again.
 */
export type ModuleImporter = (specifier: string, verifiedSource?: Uint8Array) => Promise<unknown>;

export interface EmscriptenInstantiateOptions extends RuntimeLimits {
  readonly signal?: AbortSignal;
  readonly moduleOptions?: Omit<EmscriptenModuleOptions, "noInitialRun">;
  readonly requiredExports?: readonly string[];
  readonly sharedMemory?: boolean;
  readonly dispatchType?: DispatchType;
  /** Release module resources after shutdown, including partially failed initialization. */
  readonly onDispose?: () => void;
  /** Populate a virtual filesystem or register bindings before Lean module initialization. */
  readonly prepareModule?: (module: EmscriptenLeanWasmModule) => void | Promise<void>;
}

export interface RawInstantiateOptions extends RuntimeLimits {
  readonly imports?: WebAssembly.Imports;
  readonly fetch?: typeof globalThis.fetch;
}

export interface ManifestLoadOptions {
  readonly expected?: ManifestExpectations;
  readonly baseUrl?: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  /** Maximum downloaded deployment-manifest size; defaults to 1 MiB. */
  readonly maxManifestBytes?: number;
}

export interface LoadOptions extends RuntimeLimits, ManifestLoadOptions {
  readonly importModule?: ModuleImporter;
  readonly moduleOptions?: Omit<EmscriptenModuleOptions, "locateFile" | "noInitialRun" | "wasmBinary">;
  /** Maximum downloaded Emscripten module-factory size; defaults to 64 MiB. */
  readonly maxGlueBytes?: number;
  /** Maximum downloaded WebAssembly module size; defaults to 512 MiB. */
  readonly maxWasmBytes?: number;
  readonly prepareModule?: (module: EmscriptenLeanWasmModule) => void | Promise<void>;
}

export type WasmSource = WebAssembly.Module | ArrayBuffer | ArrayBufferView | Response | URL | string;
export type ManifestSource = LeanWasmManifest | Record<string, unknown> | Response | URL | string;

export interface LoadedLeanWasm {
  readonly manifest: LeanWasmManifest;
  readonly runtime: LeanWasmRuntime;
}

/** A validated manifest and the URL against which its relative artifacts resolve. */
export interface LoadedLeanWasmManifest {
  readonly manifest: LeanWasmManifest;
  readonly baseUrl?: URL;
}

interface RuntimeAdapter {
  readonly heap: () => Uint8Array;
  readonly abiVersion: () => number;
  readonly dispatchType: () => number;
  readonly initialize: () => number;
  readonly alloc: (size: number) => number;
  readonly free: (pointer: number) => void;
  readonly invoke: (pointer: number, size: number) => number;
  readonly resultStatus: (handle: number) => number;
  readonly resultPointer: (handle: number) => number;
  readonly resultLength: (handle: number) => number;
  readonly resultDrop: (handle: number) => void;
  readonly finalize?: () => void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const defaultLimit = 64 * 1024 * 1024;
const defaultManifestLimit = 1024 * 1024;
const defaultGlueLimit = 64 * 1024 * 1024;
const defaultWasmLimit = 512 * 1024 * 1024;

function requireWellFormedUtf16(value: string, label: string): void {
  if (hasUnpairedUtf16Surrogate(value)) {
    throw new WasmAbiError("call", `${label} contains an unpaired UTF-16 surrogate`);
  }
}

function positiveLimit(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 0xffffffff) {
    throw new RangeError(`${label} must be a positive wasm32 byte count`);
  }
  return result;
}

function functionExport(exports: WebAssembly.Exports, name: string): (...args: number[]) => unknown {
  const value = exports[name];
  if (typeof value !== "function") throw new WasmAbiError("instantiation", `WebAssembly module does not export ${name}`);
  return value as (...args: number[]) => unknown;
}

function moduleFunction(module: object, name: keyof EmscriptenLeanWasmModule): (...args: number[]) => unknown {
  const value = (module as unknown as Record<string, unknown>)[name];
  if (typeof value !== "function") throw new WasmAbiError("instantiation", `Emscripten module does not export ${name}`);
  return value.bind(module) as (...args: number[]) => unknown;
}

function i32(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new WasmAbiError("call", `${name} did not return an i32`);
  return value;
}

function u32(value: unknown, name: string): number {
  return i32(value, name) >>> 0;
}

function rawRuntimeAdapter(instance: WebAssembly.Instance): RuntimeAdapter {
  const exports = instance.exports;
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new WasmAbiError("instantiation", "standalone WebAssembly module does not export memory");
  }
  const optionalFinalize = exports.lean_wasm_finalize;
  if (optionalFinalize !== undefined && typeof optionalFinalize !== "function") {
    throw new WasmAbiError("instantiation", "lean_wasm_finalize must be a function when exported");
  }
  return {
    heap: () => new Uint8Array(memory.buffer),
    abiVersion: functionExport(exports, "lean_wasm_abi_version") as () => number,
    dispatchType: exports.lean_wasm_dispatch_type === undefined ? () => 0 : functionExport(exports, "lean_wasm_dispatch_type") as () => number,
    initialize: functionExport(exports, "lean_wasm_initialize") as () => number,
    alloc: functionExport(exports, "lean_wasm_alloc") as (size: number) => number,
    free: functionExport(exports, "lean_wasm_free") as (pointer: number) => void,
    invoke: functionExport(exports, "lean_wasm_invoke") as (pointer: number, size: number) => number,
    resultStatus: functionExport(exports, "lean_wasm_result_status") as (handle: number) => number,
    resultPointer: functionExport(exports, "lean_wasm_result_ptr") as (handle: number) => number,
    resultLength: functionExport(exports, "lean_wasm_result_len") as (handle: number) => number,
    resultDrop: functionExport(exports, "lean_wasm_result_drop") as (handle: number) => void,
    ...(optionalFinalize === undefined ? {} : { finalize: optionalFinalize as () => void }),
  };
}

function emscriptenRuntimeAdapter(module: EmscriptenLeanWasmModule): RuntimeAdapter {
  if (module === null || typeof module !== "object") {
    throw new WasmAbiError("instantiation", "Emscripten factory did not return a module object");
  }
  const heap = (): Uint8Array => {
    const value = (module as unknown as Record<string, unknown>).HEAPU8;
    if (!isUint8Array(value)) throw new WasmAbiError("memory", "Emscripten module HEAPU8 is unavailable");
    return value;
  };
  // Emscripten replaces HEAPU8 when linear memory grows. Do not retain it.
  heap();
  return {
    heap,
    abiVersion: moduleFunction(module, "_lean_wasm_abi_version") as () => number,
    dispatchType: module._lean_wasm_dispatch_type === undefined ? () => 0 : moduleFunction(module, "_lean_wasm_dispatch_type") as () => number,
    initialize: moduleFunction(module, "_lean_wasm_initialize") as () => number,
    alloc: moduleFunction(module, "_lean_wasm_alloc") as (size: number) => number,
    free: moduleFunction(module, "_lean_wasm_free") as (pointer: number) => void,
    invoke: moduleFunction(module, "_lean_wasm_invoke") as (pointer: number, size: number) => number,
    resultStatus: moduleFunction(module, "_lean_wasm_result_status") as (handle: number) => number,
    resultPointer: moduleFunction(module, "_lean_wasm_result_ptr") as (handle: number) => number,
    resultLength: moduleFunction(module, "_lean_wasm_result_len") as (handle: number) => number,
    resultDrop: moduleFunction(module, "_lean_wasm_result_drop") as (handle: number) => void,
    finalize: () => {
      try { moduleFunction(module, "_lean_wasm_finalize")(); }
      finally { module.PThread?.terminateAllThreads(); }
    },
  };
}

function requireModuleExports(module: EmscriptenLeanWasmModule, exports: readonly string[]): void {
  for (const name of exports) {
    if (typeof (module as unknown as Record<string, unknown>)[name] !== "function") {
      throw new WasmAbiError("instantiation", `Emscripten module does not provide declared export ${name}`);
    }
  }
}

function checkSpan(heap: Uint8Array, pointer: number, length: number, label: string): Uint8Array {
  const size = heap.byteLength;
  if (pointer > size || length > size - pointer) {
    throw new WasmAbiError("memory", `${label} [${pointer}, ${pointer + length}) is outside ${size} bytes of WebAssembly memory`);
  }
  return heap.subarray(pointer, pointer + length);
}

async function instantiateResponse(response: Response, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
  if (!response.ok) throw new WasmAbiError("instantiation", `WebAssembly fetch failed with HTTP ${response.status}`);
  let module: WebAssembly.Module | undefined;
  if (typeof WebAssembly.compileStreaming === "function") {
    try {
      module = await WebAssembly.compileStreaming(response.clone());
    } catch {
      // Static hosts frequently serve .wasm without application/wasm.
    }
  }
  module ??= await WebAssembly.compile(await response.arrayBuffer());
  // Instantiation can run a start function with irreversible host side effects.
  return WebAssembly.instantiate(module, imports);
}

async function instantiateRawSource(source: WasmSource, options: RawInstantiateOptions): Promise<WebAssembly.Instance> {
  const imports = options.imports ?? {};
  if (source instanceof WebAssembly.Module) return WebAssembly.instantiate(source, imports);
  if (source instanceof Response) return instantiateResponse(source, imports);
  if (typeof source === "string" || source instanceof URL) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new WasmAbiError("instantiation", "fetch is unavailable for the WebAssembly URL");
    return instantiateResponse(await fetchImpl(source), imports);
  }
  const result = await WebAssembly.instantiate(source as BufferSource, imports);
  return result.instance;
}

export class LeanWasmRuntime {
  readonly dispatchType: DispatchType;
  readonly #adapter: RuntimeAdapter;
  readonly #maxInputBytes: number;
  readonly #maxOutputBytes: number;
  #closed = false;
  #onDispose?: () => void;

  private constructor(adapter: RuntimeAdapter, limits: RuntimeLimits) {
    this.#adapter = adapter;
    this.#maxInputBytes = positiveLimit(limits.maxInputBytes, defaultLimit, "maxInputBytes");
    this.#maxOutputBytes = positiveLimit(limits.maxOutputBytes, defaultLimit, "maxOutputBytes");
    const dispatchType = u32(this.#adapter.dispatchType(), "lean_wasm_dispatch_type");
    if (dispatchType > 1) throw new WasmAbiError("instantiation", "unsupported Lean dispatcher type");
    this.dispatchType = dispatchType === 1 ? "bytes" : "text";
    const version = u32(this.#adapter.abiVersion(), "lean_wasm_abi_version");
    if (version !== RUNTIME_ABI_VERSION) {
      throw new WasmAbiError("instantiation", `runtime ABI mismatch: expected ${RUNTIME_ABI_VERSION}, received ${version}`);
    }
    try {
      const initialized = this.#consumeResult(u32(this.#adapter.initialize(), "lean_wasm_initialize"), "initialization");
      if (initialized.status !== 0) {
        throw new WasmCallError("initialization", initialized.status, this.#decode(initialized.body, "initialization error"));
      }
    } catch (error) {
      // Initialization may have started the task manager before a malformed result or allocation
      // failure became observable. Give the adapter one chance to release that partial runtime.
      try { this.#adapter.finalize?.(); } catch {}
      throw error;
    }
  }

  static async instantiateFactory(
    factory: EmscriptenModuleFactory,
    options: EmscriptenInstantiateOptions = {},
  ): Promise<LeanWasmRuntime> {
    if (typeof factory !== "function") throw new TypeError("factory must be an Emscripten module factory");
    try {
      options.signal?.throwIfAborted();
      const module = await factory({ ...options.moduleOptions, noInitialRun: true });
      try {
        options.signal?.throwIfAborted();
        requireModuleExports(module, options.requiredExports ?? []);
        const shared = typeof SharedArrayBuffer === "function" && module.HEAPU8.buffer instanceof SharedArrayBuffer;
        if (options.sharedMemory !== undefined && shared !== options.sharedMemory) {
          throw new WasmAbiError("instantiation", "WebAssembly shared memory does not match the manifest");
        }
        await options.prepareModule?.(module);
        options.signal?.throwIfAborted();
        const runtime = new LeanWasmRuntime(emscriptenRuntimeAdapter(module), options);
        if (options.dispatchType !== undefined && runtime.dispatchType !== options.dispatchType) {
          runtime.dispose();
          throw new WasmAbiError("instantiation", "Lean dispatcher type does not match the manifest");
        }
        runtime.#onDispose = options.onDispose;
        return runtime;
      } catch (error) {
        module.PThread?.terminateAllThreads();
        throw error;
      }
    } catch (error) {
      options.onDispose?.();
      options.signal?.throwIfAborted();
      if (error instanceof WasmAbiError || error instanceof WasmCallError) throw error;
      throw new WasmAbiError("instantiation", "could not instantiate the Lean Emscripten module", error);
    }
  }

  static fromEmscriptenModule(module: EmscriptenLeanWasmModule, limits: RuntimeLimits = {}): LeanWasmRuntime {
    try {
      return new LeanWasmRuntime(emscriptenRuntimeAdapter(module), limits);
    } catch (error) {
      if (error instanceof WasmAbiError || error instanceof WasmCallError) throw error;
      throw new WasmAbiError("instantiation", "could not initialize the Lean Emscripten module", error);
    }
  }

  static async instantiateRaw(source: WasmSource, options: RawInstantiateOptions = {}): Promise<LeanWasmRuntime> {
    try {
      return new LeanWasmRuntime(rawRuntimeAdapter(await instantiateRawSource(source, options)), options);
    } catch (error) {
      if (error instanceof WasmAbiError || error instanceof WasmCallError) throw error;
      throw new WasmAbiError("instantiation", "could not instantiate the standalone Lean WebAssembly module", error);
    }
  }

  /** Current linear-memory size without exposing mutable application memory. */
  get memoryByteLength(): number { return this.#adapter.heap().byteLength; }
  get sharedMemory(): boolean {
    const buffer = this.#adapter.heap().buffer;
    return typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer;
  }
  get closed(): boolean { return this.#closed; }

  /** Invoke the selected Lean dispatcher; text dispatchers require strict UTF-8 input. */
  invokeBytes(input: Uint8Array): Uint8Array {
    if (this.#closed) throw new WasmAbiError("call", "the Lean WebAssembly runtime is closed");
    if (!isUint8Array(input)) throw new TypeError("input must be a Uint8Array");
    if (input.byteLength > this.#maxInputBytes) throw new WasmInputLimitError(this.#maxInputBytes);
    // The caller may have obtained `input` from this module through a separate binding. Allocation
    // may grow memory and detach that view, so take ownership of the bytes before calling Wasm.
    const request = Uint8Array.from(input);
    // The generated C adapter constructs a Lean String. Validate before crossing the ABI so invalid
    // byte sequences cannot be replaced with U+FFFD by Lean's recovery-oriented constructor.
    if (this.dispatchType === "text") this.#decode(request, "Lean call input");
    const allocationSize = Math.max(1, request.byteLength);
    const pointer = u32(this.#adapter.alloc(allocationSize), "lean_wasm_alloc");
    if (pointer === 0) throw new WasmAbiError("memory", `could not allocate ${allocationSize} bytes in WebAssembly memory`);
    checkSpan(this.#adapter.heap(), pointer, allocationSize, "input allocation").set(request);
    try {
      const handle = u32(this.#adapter.invoke(pointer, request.byteLength), "lean_wasm_invoke");
      const result = this.#consumeResult(handle, "call");
      if (result.status !== 0) throw new WasmCallError("call", result.status, this.#decode(result.body, "Lean call error"));
      return result.body;
    } finally {
      this.#adapter.free(pointer);
    }
  }

  /** Invoke the dispatcher without TextEncoder's lossy replacement of lone UTF-16 surrogates. */
  invokeText(input: string): string {
    if (this.dispatchType !== "text") throw new WasmAbiError("call", "invokeText requires a text dispatcher");
    if (typeof input !== "string") throw new TypeError("input must be a string");
    requireWellFormedUtf16(input, "Lean call input");
    return this.#decode(this.invokeBytes(encoder.encode(input)), "Lean call result");
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#adapter.finalize?.(); }
    finally { this.#onDispose?.(); }
  }

  #consumeResult(handle: number, phase: "initialization" | "call"): { status: number; body: Uint8Array } {
    try {
      const status = u32(this.#adapter.resultStatus(handle), "lean_wasm_result_status");
      const pointer = u32(this.#adapter.resultPointer(handle), "lean_wasm_result_ptr");
      const length = u32(this.#adapter.resultLength(handle), "lean_wasm_result_len");
      if (length > this.#maxOutputBytes) throw new WasmAbiError("memory", `result exceeds ${this.#maxOutputBytes} bytes`);
      return { status, body: Uint8Array.from(checkSpan(this.#adapter.heap(), pointer, length, "result")) };
    } finally {
      this.#adapter.resultDrop(handle);
    }
  }

  #decode(value: Uint8Array, label: string): string {
    try {
      return decoder.decode(value);
    } catch (error) {
      throw new WasmAbiError("call", `${label} is not valid UTF-8`, error);
    }
  }
}

function manifestBase(source: Response | URL | string, override?: string | URL): URL | undefined {
  if (override !== undefined) return new URL(override, globalThis.location?.href);
  if (source instanceof URL) return source;
  if (source instanceof Response && source.url !== "") return new URL(source.url);
  if (typeof source === "string") {
    try { return new URL(source, globalThis.location?.href); } catch { return undefined; }
  }
  return undefined;
}

async function boundedResponseBytes(
  response: Response,
  maximum: number,
  label: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (signal?.aborted) {
    void response.body?.cancel(abortReason(signal)).catch(() => undefined);
    throw abortReason(signal);
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && /^(0|[1-9][0-9]*)$/.test(declared) && BigInt(declared) > BigInt(maximum)) {
    void response.body?.cancel().catch(() => undefined);
    throw new ManifestError(`${label} exceeds ${maximum} bytes`);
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
  try {
    for (;;) {
      const result = await reader.read();
      if (aborted) throw abortReason(signal!);
      if (result.done) break;
      if (!isUint8Array(result.value)) {
        throw new ManifestError(`${label} response produced a non-byte chunk`);
      }
      if (result.value.byteLength > maximum - length) {
        throw new ManifestError(`${label} exceeds ${maximum} bytes`);
      }
      const chunk = Uint8Array.from(result.value);
      chunks.push(chunk);
      length += chunk.byteLength;
    }
  } catch (error) {
    if (aborted) throw abortReason(signal!);
    void reader.cancel(error).catch(() => undefined);
    if (error instanceof ManifestError) throw error;
    throw new ManifestError(`could not read ${label}`, error);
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

async function fetchManifest(
  source: ManifestSource,
  options: ManifestLoadOptions,
): Promise<{ manifest: LeanWasmManifest; base?: URL }> {
  if (options.signal?.aborted) throw abortReason(options.signal);
  if (!(source instanceof Response) && !(source instanceof URL) && typeof source !== "string") {
    return { manifest: validateManifest(source, options.expected), ...(options.baseUrl === undefined ? {} : { base: new URL(options.baseUrl, globalThis.location?.href) }) };
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new ManifestError("fetch is unavailable for the manifest URL");
  const response = source instanceof Response ? source : await fetchImpl(source, { signal: options.signal });
  if (!response.ok) throw new ManifestError(`manifest fetch failed with HTTP ${response.status}`);
  let value: unknown;
  try {
    const bytes = await boundedResponseBytes(
      response,
      positiveLimit(options.maxManifestBytes, defaultManifestLimit, "maxManifestBytes"),
      "deployment manifest",
      options.signal,
    );
    value = parseStrictJson(decoder.decode(bytes));
  } catch (error) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (error instanceof ManifestError) throw error;
    if (error instanceof StrictJsonError) {
      throw new ManifestError(`deployment manifest ${error.message}`, error);
    }
    throw new ManifestError("manifest is not valid UTF-8 JSON", error);
  }
  // Resolve artifacts beside the final redirected manifest unless baseUrl overrides it.
  const base = manifestBase(response, options.baseUrl) ?? manifestBase(source, options.baseUrl);
  return { manifest: validateManifest(value, options.expected), ...(base === undefined ? {} : { base }) };
}

/** Fetches at most the configured byte limit and strictly validates a deployment manifest. */
export async function loadLeanWasmManifest(
  source: ManifestSource,
  options: ManifestLoadOptions = {},
): Promise<LoadedLeanWasmManifest> {
  const { manifest, base } = await fetchManifest(source, options);
  return { manifest, ...(base === undefined ? {} : { baseUrl: base }) };
}

function artifactUrl(path: string, base: URL | undefined, label: string): string {
  try {
    return new URL(path, base).href;
  } catch (error) {
    throw new ManifestError(`a baseUrl is required for the relative ${label} path`, error);
  }
}

async function sha256(bytes: BufferSource, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw abortReason(signal);
  const subtle = globalThis.crypto?.subtle;
  if (subtle !== undefined) {
    const digest = await subtle.digest("SHA-256", bytes);
    if (signal?.aborted) throw abortReason(signal);
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
  }
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  return sha256HexAsync(view, signal);
}

async function waitForImport(pending: Promise<unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!signal) return pending;
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(abortReason(signal));
    // A custom importer can abort synchronously before returning its promise.
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, {once: true});
  });
  try {
    // The race also observes a late rejection if cancellation wins.
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function importGlue(specifier: string, verifiedSource: Uint8Array | undefined, options: LoadOptions): Promise<unknown> {
  const {importModule, signal} = options;
  if (importModule) return waitForImport(importModule(specifier, verifiedSource), signal);
  if (verifiedSource === undefined) return waitForImport(import(/* @vite-ignore */ specifier), signal);

  let source: string;
  try {
    source = decoder.decode(verifiedSource);
  } catch (error) {
    throw new ManifestError("verified Emscripten glue is not valid UTF-8", error);
  }
  // Node needs a data URL because it cannot import the browser's temporary blob URL.
  const processLike = (globalThis as { process?: { versions?: { node?: unknown } } }).process;
  if (processLike?.versions?.node === undefined && typeof URL.createObjectURL === "function") {
    const verifiedUrl = URL.createObjectURL(new Blob([Uint8Array.from(verifiedSource)], { type: "text/javascript" }));
    try {
      return await waitForImport(import(/* @vite-ignore */ verifiedUrl), signal);
    } finally {
      URL.revokeObjectURL(verifiedUrl);
    }
  }
  const verifiedUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`;
  return waitForImport(import(/* @vite-ignore */ verifiedUrl), signal);
}

function importedFactory(namespace: unknown): EmscriptenModuleFactory {
  if (namespace === null || (typeof namespace !== "object" && typeof namespace !== "function")) {
    throw new WasmAbiError("instantiation", "Emscripten glue did not evaluate to an ES module");
  }
  const factory = (namespace as { default?: unknown }).default;
  if (typeof factory !== "function") {
    throw new WasmAbiError("instantiation", "Emscripten glue has no default module factory export");
  }
  return factory as EmscriptenModuleFactory;
}

export async function loadLeanWasm(source: ManifestSource, options: LoadOptions = {}): Promise<LoadedLeanWasm> {
  const { manifest, baseUrl: base } = await loadLeanWasmManifest(source, options);
  if (manifest.profile !== "application" && options.expected?.profile !== manifest.profile) {
    throw new ManifestError(`the AOT runtime loader does not support the ${manifest.profile} deployment profile`);
  }
  if (manifest.features.threads) {
    if (globalThis.crossOriginIsolated !== true || typeof globalThis.document !== "undefined" ||
        typeof globalThis.Worker !== "function") {
      throw new ManifestError("threaded applications must load in a cross-origin isolated browser worker");
    }
  }
  const glueUrl = artifactUrl(manifest.files.glue, base, "Emscripten glue");
  const wasmUrl = artifactUrl(manifest.files.wasm, base, "WebAssembly module");

  let glueSource: Uint8Array | undefined;
  let wasmBinary: ArrayBuffer | undefined;
  if (manifest.sha256 !== undefined) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new WasmAbiError("instantiation", "fetch is unavailable for bundle verification");
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const artifact = async (url: string, label: string, limit: number, expected: string) => {
      signal.throwIfAborted();
      const response = await fetchImpl(url, {signal});
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new WasmAbiError("instantiation", `${label} fetch failed with HTTP ${response.status}`);
      }
      const bytes = await boundedResponseBytes(response, limit, label, signal);
      const actual = await sha256(bytes, signal);
      if (actual !== expected) {
        throw new ManifestError(`${label} SHA-256 mismatch: expected ${expected}, received ${actual}`);
      }
      return bytes;
    };
    const glueLimit = positiveLimit(options.maxGlueBytes, defaultGlueLimit, "maxGlueBytes");
    const wasmLimit = positiveLimit(options.maxWasmBytes, defaultWasmLimit, "maxWasmBytes");
    try {
      const [glue, wasm] = await Promise.all([
        artifact(glueUrl, "Emscripten glue", glueLimit, manifest.sha256.glue),
        artifact(wasmUrl, "WebAssembly module", wasmLimit, manifest.sha256.wasm),
      ]);
      glueSource = glue;
      wasmBinary = wasm.buffer;
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  }
  // Pthreads load the same module in additional workers. Keep the verified source URL alive
  // until every thread has stopped; using the network URL could mix deployment revisions.
  const threadScript = manifest.features.threads && glueSource !== undefined
    ? URL.createObjectURL(new Blob([Uint8Array.from(glueSource)], { type: "text/javascript" }))
    : undefined;
  const releaseThreadScript = (): void => {
    if (threadScript !== undefined) URL.revokeObjectURL(threadScript);
  };
  let factory: EmscriptenModuleFactory;
  try {
    options.signal?.throwIfAborted();
    const namespace = await importGlue(glueUrl, glueSource, options);
    options.signal?.throwIfAborted();
    factory = importedFactory(namespace);
  } catch (error) {
    releaseThreadScript();
    options.signal?.throwIfAborted();
    throw error;
  }

  const locateFile = (path: string, scriptDirectory: string): string => {
    if (path.endsWith(".wasm")) return wasmUrl;
    try { return new URL(path, scriptDirectory || glueUrl).href; }
    catch { return path; }
  };
  const runtime = await LeanWasmRuntime.instantiateFactory(factory, {
    signal: options.signal,
    maxInputBytes: options.maxInputBytes,
    maxOutputBytes: options.maxOutputBytes,
    requiredExports: manifest.exports,
    sharedMemory: manifest.features.threads,
    dispatchType: manifest.dispatchType ?? "text",
    onDispose: releaseThreadScript,
    prepareModule: options.prepareModule,
    moduleOptions: {
      ...options.moduleOptions,
      locateFile,
      ...(wasmBinary === undefined ? {} : { wasmBinary }),
      ...(threadScript === undefined ? {} : { mainScriptUrlOrBlob: threadScript }),
    },
  });
  if (options.signal?.aborted) {
    runtime.dispose();
    throw abortReason(options.signal);
  }
  return Object.freeze({ manifest, runtime });
}
