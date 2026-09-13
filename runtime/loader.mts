import { ManifestError, WasmAbiError, WasmCallError } from "./errors.mjs";
import { RUNTIME_ABI_VERSION, validateManifest } from "./manifest.mjs";
import type { LeanWasmManifest, ManifestExpectations } from "./manifest.mjs";

export interface RuntimeLimits {
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
}

/** Options for the generated Emscripten ES-module factory. */
export interface EmscriptenModuleOptions {
  readonly noInitialRun?: boolean;
  readonly locateFile?: (path: string, scriptDirectory: string) => string;
  readonly wasmBinary?: BufferSource;
  readonly print?: (text: string) => void;
  readonly printErr?: (text: string) => void;
  readonly onAbort?: (reason: unknown) => void;
  readonly onExit?: (status: number) => void;
}

/** The stable adapter surface exported by a lean_wasm_binary module. */
export interface EmscriptenLeanWasmModule {
  readonly HEAPU8: Uint8Array;
  readonly _lean_wasm_abi_version: () => number;
  readonly _lean_wasm_initialize: () => number;
  readonly _lean_wasm_alloc: (size: number) => number;
  readonly _lean_wasm_free: (pointer: number) => void;
  readonly _lean_wasm_invoke: (pointer: number, size: number) => number;
  readonly _lean_wasm_result_status: (handle: number) => number;
  readonly _lean_wasm_result_ptr: (handle: number) => number;
  readonly _lean_wasm_result_len: (handle: number) => number;
  readonly _lean_wasm_result_drop: (handle: number) => void;
  readonly _lean_wasm_finalize: () => void;
}

export type EmscriptenModuleFactory = (
  options?: EmscriptenModuleOptions,
) => EmscriptenLeanWasmModule | Promise<EmscriptenLeanWasmModule>;

export type ModuleImporter = (specifier: string) => Promise<unknown>;

export interface EmscriptenInstantiateOptions extends RuntimeLimits {
  readonly moduleOptions?: Omit<EmscriptenModuleOptions, "noInitialRun">;
}

/** Options for the deliberately low-level standalone WebAssembly path. */
export interface RawInstantiateOptions extends RuntimeLimits {
  readonly imports?: WebAssembly.Imports;
  readonly fetch?: typeof globalThis.fetch;
}

export interface LoadOptions extends RuntimeLimits {
  readonly expected?: ManifestExpectations;
  readonly baseUrl?: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  readonly importModule?: ModuleImporter;
  readonly moduleOptions?: Omit<EmscriptenModuleOptions, "locateFile" | "noInitialRun" | "wasmBinary">;
}

export type WasmSource = WebAssembly.Module | ArrayBuffer | ArrayBufferView | Response | URL | string;
export type ManifestSource = LeanWasmManifest | Record<string, unknown> | Response | URL | string;

export interface LoadedLeanWasm {
  readonly manifest: LeanWasmManifest;
  readonly runtime: LeanWasmRuntime;
}

interface RuntimeAdapter {
  readonly heap: () => Uint8Array;
  readonly abiVersion: () => number;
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
    if (!(value instanceof Uint8Array)) throw new WasmAbiError("memory", "Emscripten module HEAPU8 is unavailable");
    return value;
  };
  // Emscripten replaces HEAPU8 when linear memory grows. Do not retain it.
  heap();
  return {
    heap,
    abiVersion: moduleFunction(module, "_lean_wasm_abi_version") as () => number,
    initialize: moduleFunction(module, "_lean_wasm_initialize") as () => number,
    alloc: moduleFunction(module, "_lean_wasm_alloc") as (size: number) => number,
    free: moduleFunction(module, "_lean_wasm_free") as (pointer: number) => void,
    invoke: moduleFunction(module, "_lean_wasm_invoke") as (pointer: number, size: number) => number,
    resultStatus: moduleFunction(module, "_lean_wasm_result_status") as (handle: number) => number,
    resultPointer: moduleFunction(module, "_lean_wasm_result_ptr") as (handle: number) => number,
    resultLength: moduleFunction(module, "_lean_wasm_result_len") as (handle: number) => number,
    resultDrop: moduleFunction(module, "_lean_wasm_result_drop") as (handle: number) => void,
    finalize: moduleFunction(module, "_lean_wasm_finalize") as () => void,
  };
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
  if (typeof WebAssembly.instantiateStreaming === "function") {
    try {
      return (await WebAssembly.instantiateStreaming(response.clone(), imports)).instance;
    } catch {
      // Static hosts frequently serve .wasm without application/wasm.
    }
  }
  return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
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
  readonly #adapter: RuntimeAdapter;
  readonly #maxInputBytes: number;
  readonly #maxOutputBytes: number;
  #closed = false;

  private constructor(adapter: RuntimeAdapter, limits: RuntimeLimits) {
    this.#adapter = adapter;
    this.#maxInputBytes = positiveLimit(limits.maxInputBytes, defaultLimit, "maxInputBytes");
    this.#maxOutputBytes = positiveLimit(limits.maxOutputBytes, defaultLimit, "maxOutputBytes");
    const version = u32(this.#adapter.abiVersion(), "lean_wasm_abi_version");
    if (version !== RUNTIME_ABI_VERSION) {
      throw new WasmAbiError("instantiation", `runtime ABI mismatch: expected ${RUNTIME_ABI_VERSION}, received ${version}`);
    }
    const initialized = this.#consumeResult(u32(this.#adapter.initialize(), "lean_wasm_initialize"), "initialization");
    if (initialized.status !== 0) {
      throw new WasmCallError("initialization", initialized.status, this.#decode(initialized.body, "initialization error"));
    }
  }

  static async instantiateFactory(
    factory: EmscriptenModuleFactory,
    options: EmscriptenInstantiateOptions = {},
  ): Promise<LeanWasmRuntime> {
    if (typeof factory !== "function") throw new TypeError("factory must be an Emscripten module factory");
    try {
      const module = await factory({ ...options.moduleOptions, noInitialRun: true });
      return new LeanWasmRuntime(emscriptenRuntimeAdapter(module), options);
    } catch (error) {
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

  /** A fresh view of linear memory; callers must not retain it across calls. */
  get memory(): Uint8Array { return this.#adapter.heap(); }
  get closed(): boolean { return this.#closed; }

  invokeBytes(input: Uint8Array): Uint8Array {
    if (this.#closed) throw new WasmAbiError("call", "the Lean WebAssembly runtime is closed");
    if (!(input instanceof Uint8Array)) throw new TypeError("input must be a Uint8Array");
    if (input.byteLength > this.#maxInputBytes) throw new WasmAbiError("memory", `input exceeds ${this.#maxInputBytes} bytes`);
    const allocationSize = Math.max(1, input.byteLength);
    const pointer = u32(this.#adapter.alloc(allocationSize), "lean_wasm_alloc");
    if (pointer === 0) throw new WasmAbiError("memory", `could not allocate ${allocationSize} bytes in WebAssembly memory`);
    checkSpan(this.#adapter.heap(), pointer, allocationSize, "input allocation").set(input);
    try {
      const handle = u32(this.#adapter.invoke(pointer, input.byteLength), "lean_wasm_invoke");
      const result = this.#consumeResult(handle, "call");
      if (result.status !== 0) throw new WasmCallError("call", result.status, this.#decode(result.body, "Lean call error"));
      return result.body;
    } finally {
      this.#adapter.free(pointer);
    }
  }

  invokeText(input: string): string {
    if (typeof input !== "string") throw new TypeError("input must be a string");
    return this.#decode(this.invokeBytes(encoder.encode(input)), "Lean call result");
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#adapter.finalize?.();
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

async function fetchManifest(source: ManifestSource, options: LoadOptions): Promise<{ manifest: LeanWasmManifest; base?: URL }> {
  if (!(source instanceof Response) && !(source instanceof URL) && typeof source !== "string") {
    return { manifest: validateManifest(source, options.expected), ...(options.baseUrl === undefined ? {} : { base: new URL(options.baseUrl, globalThis.location?.href) }) };
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new ManifestError("fetch is unavailable for the manifest URL");
  const response = source instanceof Response ? source : await fetchImpl(source);
  if (!response.ok) throw new ManifestError(`manifest fetch failed with HTTP ${response.status}`);
  let value: unknown;
  try { value = await response.json(); } catch (error) { throw new ManifestError("manifest is not valid JSON", error); }
  const base = manifestBase(source, options.baseUrl) ?? manifestBase(response, options.baseUrl);
  return { manifest: validateManifest(value, options.expected), ...(base === undefined ? {} : { base }) };
}

function artifactUrl(path: string, base: URL | undefined, label: string): string {
  try {
    return new URL(path, base).href;
  } catch (error) {
    throw new ManifestError(`a baseUrl is required for the relative ${label} path`, error);
  }
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  if (globalThis.crypto?.subtle === undefined) throw new ManifestError("SHA-256 verification is unavailable in this host");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

async function defaultImportModule(specifier: string): Promise<unknown> {
  return import(/* @vite-ignore */ specifier);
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
  const { manifest, base } = await fetchManifest(source, options);
  if (manifest.profile !== "application") {
    throw new ManifestError(`the AOT runtime loader does not support the ${manifest.profile} deployment profile`);
  }
  const glueUrl = artifactUrl(manifest.files.glue, base, "Emscripten glue");
  const wasmUrl = artifactUrl(manifest.files.wasm, base, "WebAssembly module");
  const namespace = await (options.importModule ?? defaultImportModule)(glueUrl);
  const factory = importedFactory(namespace);

  let wasmBinary: ArrayBuffer | undefined;
  if (manifest.sha256 !== undefined) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new WasmAbiError("instantiation", "fetch is unavailable for WebAssembly verification");
    const response = await fetchImpl(wasmUrl);
    if (!response.ok) throw new WasmAbiError("instantiation", `WebAssembly fetch failed with HTTP ${response.status}`);
    wasmBinary = await response.arrayBuffer();
    const actual = await sha256(wasmBinary);
    if (actual !== manifest.sha256.wasm) {
      throw new ManifestError(`WebAssembly SHA-256 mismatch: expected ${manifest.sha256.wasm}, received ${actual}`);
    }
  }

  const locateFile = (path: string, scriptDirectory: string): string => {
    if (path.endsWith(".wasm")) return wasmUrl;
    try { return new URL(path, scriptDirectory || glueUrl).href; }
    catch { return path; }
  };
  const runtime = await LeanWasmRuntime.instantiateFactory(factory, {
    maxInputBytes: options.maxInputBytes,
    maxOutputBytes: options.maxOutputBytes,
    moduleOptions: {
      ...options.moduleOptions,
      locateFile,
      ...(wasmBinary === undefined ? {} : { wasmBinary }),
    },
  });
  const shared = typeof SharedArrayBuffer === "function" && runtime.memory.buffer instanceof SharedArrayBuffer;
  if (manifest.features.threads !== shared) {
    runtime.dispose();
    throw new WasmAbiError("instantiation", `thread manifest requires shared memory to be ${String(manifest.features.threads)}`);
  }
  return Object.freeze({ manifest, runtime });
}
