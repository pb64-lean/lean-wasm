import { abortReason, ManifestError, WasmAbiError, WasmCallError, WasmInputLimitError } from "./errors.mjs";
import { loadLeanWasm } from "./loader.mjs";
import type {
  EmscriptenLeanWasmModule,
  LeanWasmRuntime,
  LoadOptions,
  ManifestSource,
  RuntimeLimits,
} from "./loader.mjs";
import type { DispatchType, LeanWasmManifest } from "./manifest.mjs";
import { RUNTIME_ABI_VERSION } from "./manifest.mjs";
import { sha256HexAsync } from "./sha256.mjs";
import { hasUnpairedUtf16Surrogate, parseStrictJson, StrictJsonError } from "./strict-json.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

const SIDE_MANIFEST_SCHEMA_VERSION = 1 as const;
const defaultManifestLimit = 1024 * 1024;
const defaultModuleLimit = 128 * 1024 * 1024;
const defaultCallLimit = 64 * 1024 * 1024;
export const LEAN_WASM_SIDE_EXPORTS = Object.freeze([
  "lean_wasm_side_abi_version",
  "lean_wasm_side_alloc",
  "lean_wasm_side_dispose",
  "lean_wasm_side_free",
  "lean_wasm_side_initialize",
  "lean_wasm_side_invoke",
  "lean_wasm_side_result_drop",
  "lean_wasm_side_result_len",
  "lean_wasm_side_result_ptr",
  "lean_wasm_side_result_status",
] as const);

export interface LeanWasmSideManifest {
  readonly schemaVersion: typeof SIDE_MANIFEST_SCHEMA_VERSION;
  readonly runtimeAbi: typeof RUNTIME_ABI_VERSION;
  readonly id: string;
  readonly leanVersion: string;
  readonly leanRevision: string;
  readonly emscriptenVersion: string;
  readonly target: "wasm32-emscripten";
  readonly wordBits: 32;
  readonly profile: "dynamic";
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly main: { readonly id: string; readonly wasmSha256: string };
  readonly features: { readonly threads: true; readonly exceptions: "wasm"; readonly useGmp: false };
  readonly entryModule: string;
  readonly modules: readonly string[];
  readonly exports: typeof LEAN_WASM_SIDE_EXPORTS;
  readonly dispatchMode: "pure" | "io";
  readonly dispatchType?: DispatchType;
}

export type SideManifestSource = LeanWasmSideManifest | Record<string, unknown> | Response | URL | string;

export interface SideModuleLoadOptions extends RuntimeLimits {
  readonly baseUrl?: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly maxManifestBytes?: number;
  readonly maxModuleBytes?: number;
}

interface DynamicFileSystem {
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array): void;
  unlink(path: string): void;
}

interface DynamicEmscriptenModule extends EmscriptenLeanWasmModule {
  readonly FS: DynamicFileSystem;
  readonly loadDynamicLibrary: (
    path: string,
    flags: { readonly loadAsync: true; readonly global: false; readonly nodelete: true },
    localScope: Record<string, unknown>,
  ) => boolean | Promise<boolean>;
}

type SideFunction = (...arguments_: number[]) => unknown;

interface SideAdapter {
  readonly abiVersion: () => unknown;
  readonly initialize: () => unknown;
  readonly alloc: (size: number) => unknown;
  readonly free: (pointer: number) => unknown;
  readonly invoke: (pointer: number, length: number) => unknown;
  readonly resultStatus: (handle: number) => unknown;
  readonly resultPointer: (handle: number) => unknown;
  readonly resultLength: (handle: number) => unknown;
  readonly resultDrop: (handle: number) => unknown;
  readonly dispose: () => unknown;
}

interface LoadedSideManifest {
  readonly manifest: LeanWasmSideManifest;
  readonly baseUrl?: URL;
}

export interface LoadedLeanWasmDevelopment {
  readonly manifest: LeanWasmManifest;
  readonly host: LeanWasmDynamicHost;
}

export type LoadedLeanWasmDynamic = LoadedLeanWasmDevelopment;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ManifestError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactObject(value: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  const result = object(value, label);
  const allowed = new Set(fields);
  for (const key of Object.keys(result)) {
    if (!allowed.has(key)) throw new ManifestError(`${label} contains unknown field ${key}`);
  }
  return result;
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new ManifestError(`${label} must be a non-empty string`);
  if (hasUnpairedUtf16Surrogate(value)) throw new ManifestError(`${label} contains an unpaired UTF-16 surrogate`);
  return value;
}

function digest(value: unknown, label: string): string {
  const result = nonemptyString(value, label).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(result)) throw new ManifestError(`${label} must contain 64 hexadecimal characters`);
  return result;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new ManifestError(`${label} must be an array`);
  return value.map((item, index) => nonemptyString(item, `${label}[${index}]`));
}

function positiveLimit(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 0xffffffff) {
    throw new RangeError(`${label} must be a positive wasm32 byte count`);
  }
  return result;
}

function u32(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new WasmAbiError("call", `${label} did not return an i32`);
  return value >>> 0;
}

function decode(bytes: Uint8Array, label: string): string {
  try { return decoder.decode(bytes); }
  catch (error) { throw new WasmAbiError("call", `${label} is not valid UTF-8`, error); }
}

export function validateLeanWasmSideManifest(value: unknown, main: LeanWasmManifest): LeanWasmSideManifest {
  const input = exactObject(value, "side manifest", [
    "schemaVersion", "runtimeAbi", "id", "leanVersion", "leanRevision", "emscriptenVersion",
    "target", "wordBits", "profile", "file", "bytes", "sha256", "main", "features",
    "entryModule", "modules", "exports", "dispatchMode", "dispatchType",
  ]);
  if (input.schemaVersion !== SIDE_MANIFEST_SCHEMA_VERSION) {
    throw new ManifestError(`unsupported side-manifest schema ${String(input.schemaVersion)}`);
  }
  if (input.runtimeAbi !== RUNTIME_ABI_VERSION) {
    throw new ManifestError(`unsupported side-module runtime ABI ${String(input.runtimeAbi)}`);
  }
  const id = nonemptyString(input.id, "side manifest.id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new ManifestError("side manifest.id contains unsupported characters");
  const leanVersion = nonemptyString(input.leanVersion, "side manifest.leanVersion");
  const leanRevision = nonemptyString(input.leanRevision, "side manifest.leanRevision").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(leanRevision)) throw new ManifestError("side manifest.leanRevision must be a 40-character Git revision");
  const emscriptenVersion = nonemptyString(input.emscriptenVersion, "side manifest.emscriptenVersion");
  if (input.target !== "wasm32-emscripten" || input.wordBits !== 32 || input.profile !== "dynamic") {
    throw new ManifestError("side manifest has an unsupported WebAssembly target or profile");
  }
  const file = nonemptyString(input.file, "side manifest.file");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.side\.wasm$/.test(file)) {
    throw new ManifestError("side manifest.file must be a local .side.wasm basename");
  }
  if (!Number.isSafeInteger(input.bytes) || (input.bytes as number) <= 0 || (input.bytes as number) > 0xffffffff) {
    throw new ManifestError("side manifest.bytes must be a positive wasm32 byte count");
  }
  const sha256 = digest(input.sha256, "side manifest.sha256");
  const mainInput = exactObject(input.main, "side manifest.main", ["id", "wasmSha256"]);
  const requiredMain = Object.freeze({
    id: nonemptyString(mainInput.id, "side manifest.main.id"),
    wasmSha256: digest(mainInput.wasmSha256, "side manifest.main.wasmSha256"),
  });
  const featuresInput = exactObject(input.features, "side manifest.features", ["threads", "exceptions", "useGmp"]);
  if (featuresInput.threads !== true || featuresInput.exceptions !== "wasm" || featuresInput.useGmp !== false) {
    throw new ManifestError("side manifest has an unsupported runtime feature profile");
  }
  const entryModule = nonemptyString(input.entryModule, "side manifest.entryModule");
  const modules = stringArray(input.modules, "side manifest.modules");
  if (new Set(modules).size !== modules.length || !modules.includes(entryModule)) {
    throw new ManifestError("side manifest.modules must be unique and include entryModule");
  }
  const exports = stringArray(input.exports, "side manifest.exports");
  if (exports.length !== LEAN_WASM_SIDE_EXPORTS.length || exports.some((name, index) => name !== LEAN_WASM_SIDE_EXPORTS[index])) {
    throw new ManifestError("side manifest does not declare the exact dynamic adapter ABI");
  }
  if (input.dispatchMode !== "pure" && input.dispatchMode !== "io") {
    throw new ManifestError("side manifest.dispatchMode must be pure or io");
  }
  if (input.dispatchType !== undefined && input.dispatchType !== "text" && input.dispatchType !== "bytes") {
    throw new ManifestError("side manifest.dispatchType must be text or bytes");
  }
  if ((main.profile !== "dynamic" && main.profile !== "development") || main.features.threads !== true || main.useGmp !== false) {
    throw new ManifestError("side modules require a compatible dynamic runtime");
  }
  if (main.profile === "development" && main.checksOleanRevision !== true) {
    throw new ManifestError("side modules require development compilers to check loaded-module revisions");
  }
  if (main.sha256 === undefined || requiredMain.id !== main.id || requiredMain.wasmSha256 !== main.sha256.wasm) {
    throw new ManifestError("side module was built for a different main runtime artifact");
  }
  if (leanVersion !== main.leanVersion || leanRevision !== main.leanRevision || emscriptenVersion !== main.emscriptenVersion) {
    throw new ManifestError("side module and main runtime compiler identities differ");
  }
  return Object.freeze({
    schemaVersion: SIDE_MANIFEST_SCHEMA_VERSION,
    runtimeAbi: RUNTIME_ABI_VERSION,
    id,
    leanVersion,
    leanRevision,
    emscriptenVersion,
    target: "wasm32-emscripten",
    wordBits: 32,
    profile: "dynamic",
    file,
    bytes: input.bytes as number,
    sha256,
    main: requiredMain,
    features: Object.freeze({ threads: true, exceptions: "wasm", useGmp: false }),
    entryModule,
    modules: Object.freeze(modules),
    exports: LEAN_WASM_SIDE_EXPORTS,
    dispatchMode: input.dispatchMode,
    ...(input.dispatchType === undefined ? {} : { dispatchType: input.dispatchType }),
  });
}

async function boundedBytes(response: Response, maximum: number, label: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (signal?.aborted) throw abortReason(signal);
  if (!response.ok) throw new ManifestError(`${label} fetch failed with HTTP ${response.status}`);
  const declared = response.headers.get("content-length");
  if (declared !== null && /^(0|[1-9][0-9]*)$/.test(declared) && BigInt(declared) > BigInt(maximum)) {
    try { await response.body?.cancel(); } catch {}
    throw new ManifestError(`${label} exceeds ${maximum} bytes`);
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const abort = (): void => { void reader.cancel(abortReason(signal!)).catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const result = await reader.read();
      if (signal?.aborted) throw abortReason(signal);
      if (result.done) break;
      if (result.value.byteLength > maximum - length) {
        try { await reader.cancel(); } catch {}
        throw new ManifestError(`${label} exceeds ${maximum} bytes`);
      }
      chunks.push(Uint8Array.from(result.value));
      length += result.value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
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

async function loadSideManifest(
  source: SideManifestSource,
  main: LeanWasmManifest,
  options: SideModuleLoadOptions,
): Promise<LoadedSideManifest> {
  if (options.signal?.aborted) throw abortReason(options.signal);
  if (!(source instanceof Response) && !(source instanceof URL) && typeof source !== "string") {
    const base = options.baseUrl === undefined ? undefined : new URL(options.baseUrl, globalThis.location?.href);
    return { manifest: validateLeanWasmSideManifest(source, main), ...(base === undefined ? {} : { baseUrl: base }) };
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new ManifestError("fetch is unavailable for the side manifest URL");
  const response = source instanceof Response ? source : await fetchImpl(source, { signal: options.signal });
  let parsed: unknown;
  try {
    const bytes = await boundedBytes(response, positiveLimit(options.maxManifestBytes, defaultManifestLimit, "maxManifestBytes"), "side manifest", options.signal);
    parsed = parseStrictJson(decode(bytes, "side manifest"));
  } catch (error) {
    if (error instanceof ManifestError || error instanceof WasmAbiError) throw error;
    if (error instanceof StrictJsonError) throw new ManifestError(`side manifest ${error.message}`, error);
    throw new ManifestError("side manifest is not valid UTF-8 JSON", error);
  }
  const base = options.baseUrl === undefined
    ? (manifestBase(response) ?? manifestBase(source))
    : new URL(options.baseUrl, globalThis.location?.href);
  return { manifest: validateLeanWasmSideManifest(parsed, main), ...(base === undefined ? {} : { baseUrl: base }) };
}

function dynamicModule(module: EmscriptenLeanWasmModule): DynamicEmscriptenModule {
  const candidate = module as Partial<DynamicEmscriptenModule>;
  if (typeof candidate.loadDynamicLibrary !== "function") {
    throw new WasmAbiError("instantiation", "development runtime does not export loadDynamicLibrary");
  }
  if (candidate.FS === undefined || typeof candidate.FS.mkdirTree !== "function" ||
      typeof candidate.FS.writeFile !== "function" || typeof candidate.FS.unlink !== "function") {
    throw new WasmAbiError("instantiation", "development runtime does not expose the required virtual filesystem operations");
  }
  return candidate as DynamicEmscriptenModule;
}

function exportedFunction(scope: Record<string, unknown>, name: string): SideFunction {
  const value = scope[name];
  if (typeof value !== "function") throw new WasmAbiError("instantiation", `side module does not export ${name}`);
  return value as SideFunction;
}

function adapter(scope: Record<string, unknown>): SideAdapter {
  return {
    abiVersion: exportedFunction(scope, "lean_wasm_side_abi_version"),
    initialize: exportedFunction(scope, "lean_wasm_side_initialize"),
    alloc: exportedFunction(scope, "lean_wasm_side_alloc"),
    free: exportedFunction(scope, "lean_wasm_side_free"),
    invoke: exportedFunction(scope, "lean_wasm_side_invoke"),
    resultStatus: exportedFunction(scope, "lean_wasm_side_result_status"),
    resultPointer: exportedFunction(scope, "lean_wasm_side_result_ptr"),
    resultLength: exportedFunction(scope, "lean_wasm_side_result_len"),
    resultDrop: exportedFunction(scope, "lean_wasm_side_result_drop"),
    dispose: exportedFunction(scope, "lean_wasm_side_dispose"),
  };
}

export class LeanWasmSideModule {
  readonly manifest: LeanWasmSideManifest;
  readonly #module: DynamicEmscriptenModule;
  readonly #adapter: SideAdapter;
  readonly #maxInputBytes: number;
  readonly #maxOutputBytes: number;
  #closed = false;

  constructor(
    manifest: LeanWasmSideManifest,
    module: DynamicEmscriptenModule,
    scope: Record<string, unknown>,
    limits: RuntimeLimits,
  ) {
    this.manifest = manifest;
    this.#module = module;
    this.#adapter = adapter(scope);
    this.#maxInputBytes = positiveLimit(limits.maxInputBytes, defaultCallLimit, "maxInputBytes");
    this.#maxOutputBytes = positiveLimit(limits.maxOutputBytes, defaultCallLimit, "maxOutputBytes");
    const version = u32(this.#adapter.abiVersion(), "lean_wasm_side_abi_version");
    if (version !== RUNTIME_ABI_VERSION) {
      throw new WasmAbiError("instantiation", `side-module runtime ABI mismatch: expected ${RUNTIME_ABI_VERSION}, received ${version}`);
    }
    try {
      const initialized = this.#consume(u32(this.#adapter.initialize(), "lean_wasm_side_initialize"), "initialization");
      if (initialized.status !== 0) {
        throw new WasmCallError("initialization", initialized.status, decode(initialized.body, "side-module initialization error"));
      }
    } catch (error) {
      // Native initialization may have run even if the result could not be allocated or read.
      try { this.closeWithHost(); } catch {}
      throw error;
    }
  }

  get closed(): boolean { return this.#closed; }

  invokeBytes(input: Uint8Array): Uint8Array {
    if (this.#closed) throw new WasmAbiError("call", "the Lean WebAssembly side module is closed");
    if (!isUint8Array(input)) throw new TypeError("input must be a Uint8Array");
    if (input.byteLength > this.#maxInputBytes) throw new WasmInputLimitError(this.#maxInputBytes);
    const request = Uint8Array.from(input);
    if (this.manifest.dispatchType !== "bytes") decode(request, "side-module call input");
    const allocationSize = Math.max(1, request.byteLength);
    const pointer = u32(this.#adapter.alloc(allocationSize), "lean_wasm_side_alloc");
    if (pointer === 0) throw new WasmAbiError("memory", `could not allocate ${allocationSize} bytes in WebAssembly memory`);
    const heap = this.#module.HEAPU8;
    if (pointer > heap.byteLength || allocationSize > heap.byteLength - pointer) {
      this.#adapter.free(pointer);
      throw new WasmAbiError("memory", "side-module input allocation is outside WebAssembly memory");
    }
    heap.subarray(pointer, pointer + allocationSize).set(request);
    try {
      const result = this.#consume(u32(this.#adapter.invoke(pointer, request.byteLength), "lean_wasm_side_invoke"), "call");
      if (result.status !== 0) throw new WasmCallError("call", result.status, decode(result.body, "side-module call error"));
      return result.body;
    } finally {
      this.#adapter.free(pointer);
    }
  }

  invokeText(input: string): string {
    if (this.manifest.dispatchType === "bytes") throw new WasmAbiError("call", "invokeText requires a text dispatcher");
    if (typeof input !== "string") throw new TypeError("input must be a string");
    if (hasUnpairedUtf16Surrogate(input)) throw new WasmAbiError("call", "side-module call input contains an unpaired UTF-16 surrogate");
    return decode(this.invokeBytes(encoder.encode(input)), "side-module call result");
  }

  /** Called by the owning development host; Emscripten keeps the code resident until that host exits. */
  closeWithHost(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#adapter.dispose();
  }

  #consume(handle: number, phase: "initialization" | "call"): { status: number; body: Uint8Array } {
    try {
      const status = u32(this.#adapter.resultStatus(handle), "lean_wasm_side_result_status");
      const pointer = u32(this.#adapter.resultPointer(handle), "lean_wasm_side_result_ptr");
      const length = u32(this.#adapter.resultLength(handle), "lean_wasm_side_result_len");
      if (length > this.#maxOutputBytes) throw new WasmAbiError("memory", `side-module result exceeds ${this.#maxOutputBytes} bytes`);
      const heap = this.#module.HEAPU8;
      if (pointer > heap.byteLength || length > heap.byteLength - pointer) {
        throw new WasmAbiError("memory", `side-module ${phase} result is outside WebAssembly memory`);
      }
      return { status, body: Uint8Array.from(heap.subarray(pointer, pointer + length)) };
    } finally {
      this.#adapter.resultDrop(handle);
    }
  }
}

export class LeanWasmDynamicHost {
  readonly manifest: LeanWasmManifest;
  readonly #runtime: LeanWasmRuntime;
  readonly #module: DynamicEmscriptenModule;
  readonly #modules = new Map<string, Promise<LeanWasmSideModule> | LeanWasmSideModule>();
  #linking = 0;
  #closed = false;

  constructor(manifest: LeanWasmManifest, runtime: LeanWasmRuntime, module: EmscriptenLeanWasmModule) {
    if (manifest.profile !== "dynamic" && manifest.profile !== "development") {
      throw new ManifestError("dynamic host requires a dynamic or development manifest");
    }
    this.manifest = manifest;
    this.#runtime = runtime;
    this.#module = dynamicModule(module);
  }

  get closed(): boolean { return this.#closed; }
  get memoryByteLength(): number { return this.#runtime.memoryByteLength; }
  invokeBytes(input: Uint8Array): Uint8Array { this.#open(); return this.#runtime.invokeBytes(input); }
  invokeText(input: string): string { this.#open(); return this.#runtime.invokeText(input); }

  async loadSideModule(source: SideManifestSource, options: SideModuleLoadOptions = {}): Promise<LeanWasmSideModule> {
    this.#open();
    const loaded = await loadSideManifest(source, this.manifest, options);
    this.#open();
    const previous = this.#modules.get(loaded.manifest.id);
    if (previous !== undefined) {
      const module = await previous;
      if (module.manifest.sha256 !== loaded.manifest.sha256) {
        throw new ManifestError(`side-module identity ${loaded.manifest.id} is already loaded with different bytes`);
      }
      return module;
    }
    const promise = this.#loadVerified(loaded, options);
    this.#modules.set(loaded.manifest.id, promise);
    try { return await promise; }
    catch (error) { this.#modules.delete(loaded.manifest.id); throw error; }
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    const failures: unknown[] = [];
    for (const module of this.#modules.values()) {
      if (module instanceof LeanWasmSideModule) {
        try { module.closeWithHost(); } catch (error) { failures.push(error); }
      }
    }
    this.#modules.clear();
    // Fetching can finish independently, but the linker still needs the runtime and its filesystem.
    if (this.#linking === 0) this.#runtime.dispose();
    if (failures.length) throw new AggregateError(failures, "side-module cleanup failed");
  }

  async #loadVerified(loaded: LoadedSideManifest, options: SideModuleLoadOptions): Promise<LeanWasmSideModule> {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new ManifestError("fetch is unavailable for the side-module URL");
    let url: URL;
    try { url = new URL(loaded.manifest.file, loaded.baseUrl); }
    catch (error) { throw new ManifestError("a baseUrl is required for the relative side-module file", error); }
    const bytes = await boundedBytes(
      await fetchImpl(url, { signal: options.signal }),
      positiveLimit(options.maxModuleBytes, defaultModuleLimit, "maxModuleBytes"),
      "side WebAssembly module",
      options.signal,
    );
    if (bytes.byteLength !== loaded.manifest.bytes) {
      throw new ManifestError(`side-module size mismatch: expected ${loaded.manifest.bytes}, received ${bytes.byteLength}`);
    }
    const actual = await sha256HexAsync(bytes, options.signal);
    if (actual !== loaded.manifest.sha256) {
      throw new ManifestError(`side-module SHA-256 mismatch: expected ${loaded.manifest.sha256}, received ${actual}`);
    }
    this.#open();
    const directory = "/tmp/lean-wasm-side-modules";
    const path = `${directory}/${actual}.side.wasm`;
    const scope: Record<string, unknown> = {};
    this.#linking++;
    try {
      this.#module.FS.mkdirTree(directory);
      this.#module.FS.writeFile(path, bytes);
      try {
        await this.#module.loadDynamicLibrary(path, { loadAsync: true, global: false, nodelete: true }, scope);
      } catch (error) {
        throw new WasmAbiError("instantiation", `could not dynamically link side module ${loaded.manifest.id}: ${String(error)}`, error);
      } finally {
        try { this.#module.FS.unlink(path); } catch {}
      }
      this.#open(() => exportedFunction(scope, "lean_wasm_side_dispose")());
      const module = new LeanWasmSideModule(loaded.manifest, this.#module, scope, options);
      this.#open(() => module.closeWithHost());
      this.#modules.set(loaded.manifest.id, module);
      return module;
    } finally {
      this.#linking--;
      if (this.#closed && this.#linking === 0) this.#runtime.dispose();
    }
  }

  #open(onClosed?: () => void): void {
    if (!this.#closed && !this.#runtime.closed) return;
    onClosed?.();
    throw new WasmAbiError("call", "the Lean WebAssembly development host is closed");
  }
}

async function loadDynamicProfile(
  source: ManifestSource,
  profile: "dynamic" | "development",
  options: LoadOptions,
): Promise<LoadedLeanWasmDevelopment> {
  let module: EmscriptenLeanWasmModule | undefined;
  const callerPrepare = options.prepareModule;
  const loaded = await loadLeanWasm(source, {
    ...options,
    expected: { ...options.expected, profile, threads: true },
    prepareModule: async candidate => {
      await callerPrepare?.(candidate);
      module = candidate;
    },
  });
  if (module === undefined) {
    loaded.runtime.dispose();
    throw new WasmAbiError("instantiation", "development loader did not retain the Emscripten module");
  }
  try {
    return Object.freeze({ manifest: loaded.manifest, host: new LeanWasmDynamicHost(loaded.manifest, loaded.runtime, module) });
  } catch (error) {
    loaded.runtime.dispose();
    throw error;
  }
}

export function loadLeanWasmDynamic(source: ManifestSource, options: LoadOptions = {}): Promise<LoadedLeanWasmDynamic> {
  return loadDynamicProfile(source, "dynamic", options);
}

export function loadLeanWasmDevelopment(source: ManifestSource, options: LoadOptions = {}): Promise<LoadedLeanWasmDevelopment> {
  return loadDynamicProfile(source, "development", options);
}
