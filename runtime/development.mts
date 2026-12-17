import { DEVELOPMENT_MODULE_PACK_SCHEMA, moduleArtifactBase, moduleArtifactSuffixes, moduleArtifactHeaderError } from "./module-artifacts.mjs";
import { abortReason } from "./errors.mjs";
import type {
  EmscriptenLeanWasmModule,
  LoadOptions,
  LoadedLeanWasm,
  ManifestSource,
} from "./loader.mjs";
import { loadLeanWasm, loadLeanWasmManifest } from "./loader.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { sha256HexAsync } from "./sha256.mjs";
import { ResourceScope } from "./scope.mjs";
import { installRuntimeWorker } from "./runtime-worker.mjs";
import { WorkerClient } from "./worker-client.mjs";
import type { WorkerGlobalEndpoint } from "./worker-transport.mjs";
import { createBrokeredWorkerConstructor } from "./worker-broker.mjs";
import { browserWorkerTransport, workerGlobalTransport } from "./worker-transport.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export const DEVELOPMENT_PROTOCOL = "lean-wasm/development/1" as const;
export { DEVELOPMENT_MODULE_PACK_SCHEMA } from "./module-artifacts.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface DevelopmentModulePackManifest {
  readonly schemaVersion: typeof DEVELOPMENT_MODULE_PACK_SCHEMA;
  readonly revision: string;
  readonly wordBits: 32;
  readonly useGmp: false;
  readonly file: string;
  readonly bytes: number;
  readonly uncompressedBytes: number;
  readonly sha256: string;
  readonly modules: number;
}

export interface DevelopmentModuleFile {
  readonly path: string;
  readonly size: number;
}

interface StoredModuleFile extends DevelopmentModuleFile { readonly contents: Uint8Array<ArrayBuffer>; }

let createDevelopmentModulePack:
  (manifest: DevelopmentModulePackManifest, files: readonly StoredModuleFile[]) => DevelopmentModulePack;

export interface DevelopmentModulePackLimits {
  readonly maxManifestBytes?: number;
  readonly maxCompressedBytes?: number;
  readonly maxUncompressedBytes?: number;
  readonly maxHeaderBytes?: number;
  readonly maxFiles?: number;
}

export interface DevelopmentModulePackLoadOptions extends DevelopmentModulePackLimits {
  readonly baseUrl?: string | URL;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly expectedRevision?: string;
}

interface ResolvedPackLimits {
  readonly maxManifestBytes: number;
  readonly maxCompressedBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxHeaderBytes: number;
  readonly maxFiles: number;
}

export class DevelopmentRuntimeError extends Error {
  readonly code: "pack" | "protocol" | "deadline" | "disposed" | "worker";

  constructor(code: DevelopmentRuntimeError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DevelopmentRuntimeError";
    this.code = code;
  }
}

function positive(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 0xffffffff) {
    throw new RangeError(`${label} must be a positive 32-bit byte count`);
  }
  return result;
}

function packLimits(options: DevelopmentModulePackLimits): ResolvedPackLimits {
  return {
    maxManifestBytes: positive(options.maxManifestBytes, 1024 * 1024, "maxManifestBytes"),
    maxCompressedBytes: positive(options.maxCompressedBytes, 512 * 1024 * 1024, "maxCompressedBytes"),
    maxUncompressedBytes: positive(options.maxUncompressedBytes, 1536 * 1024 * 1024, "maxUncompressedBytes"),
    maxHeaderBytes: positive(options.maxHeaderBytes, 16 * 1024 * 1024, "maxHeaderBytes"),
    maxFiles: positive(options.maxFiles, 200000, "maxFiles"),
  };
}

function exactObject(
  value: unknown,
  label: string,
  fields: readonly string[],
  code: DevelopmentRuntimeError["code"] = "pack",
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new DevelopmentRuntimeError(code, `${label} must be an object`);
  }
  const result = value as Record<string, unknown>;
  const allowed = new Set(fields);
  for (const key of Object.keys(result)) {
    if (!allowed.has(key)) throw new DevelopmentRuntimeError(code, `${label} contains unknown field ${key}`);
  }
  for (const field of fields) {
    if (!Object.hasOwn(result, field)) throw new DevelopmentRuntimeError(code, `${label}.${field} is required`);
  }
  return result;
}

function boundedInteger(
  value: unknown,
  label: string,
  maximum = Number.MAX_SAFE_INTEGER,
  code: DevelopmentRuntimeError["code"] = "pack",
): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw new DevelopmentRuntimeError(code, `${label} must be a non-negative safe integer`);
  }
  return value as number;
}

function nonemptyText(value: unknown, label: string, maximum = 1024): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    throw new DevelopmentRuntimeError("pack", `${label} must be a non-empty bounded string`);
  }
  return value;
}

export function validateDevelopmentModulePackManifest(
  value: unknown,
  options: DevelopmentModulePackLimits & { readonly expectedRevision?: string } = {},
): DevelopmentModulePackManifest {
  const resolved = packLimits(options);
  const input = exactObject(value, "module pack manifest", [
    "schemaVersion", "revision", "wordBits", "useGmp", "file", "bytes",
    "uncompressedBytes", "sha256", "modules",
  ]);
  if (input.schemaVersion !== DEVELOPMENT_MODULE_PACK_SCHEMA) {
    throw new DevelopmentRuntimeError("pack", `unsupported module pack schema ${String(input.schemaVersion)}`);
  }
  const revision = nonemptyText(input.revision, "module pack manifest.revision", 40).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new DevelopmentRuntimeError("pack", "module pack revision must be a 40-character Git revision");
  }
  if (options.expectedRevision !== undefined && revision !== options.expectedRevision.toLowerCase()) {
    throw new DevelopmentRuntimeError("pack", `module pack revision mismatch: expected ${options.expectedRevision}, received ${revision}`);
  }
  if (input.wordBits !== 32 || input.useGmp !== false) {
    throw new DevelopmentRuntimeError("pack", "module pack must contain 32-bit non-GMP Lean artifacts");
  }
  const file = nonemptyText(input.file, "module pack manifest.file", 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(file)) {
    throw new DevelopmentRuntimeError("pack", "module pack manifest.file is not a safe sibling path");
  }
  const bytes = boundedInteger(input.bytes, "module pack manifest.bytes", resolved.maxCompressedBytes);
  const uncompressedBytes = boundedInteger(
    input.uncompressedBytes, "module pack manifest.uncompressedBytes", resolved.maxUncompressedBytes,
  );
  if (bytes === 0 || uncompressedBytes < 4) {
    throw new DevelopmentRuntimeError("pack", "module pack sizes are empty or too small");
  }
  const sha256 = nonemptyText(input.sha256, "module pack manifest.sha256", 64).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new DevelopmentRuntimeError("pack", "module pack SHA-256 must contain 64 hexadecimal characters");
  }
  const modules = boundedInteger(input.modules, "module pack manifest.modules", Math.floor(resolved.maxFiles / moduleArtifactSuffixes.length));
  return Object.freeze({
    schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA,
    revision, wordBits: 32, useGmp: false, file, bytes, uncompressedBytes, sha256, modules,
  });
}

async function boundedResponse(
  response: Response,
  maximum: number,
  label: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (signal?.aborted) throw abortReason(signal);
  if (!response.ok) throw new DevelopmentRuntimeError("pack", `${label} fetch failed with HTTP ${response.status}`);
  const declared = response.headers.get("content-length");
  if (declared !== null && /^(0|[1-9][0-9]*)$/.test(declared) && BigInt(declared) > BigInt(maximum)) {
    try { await response.body?.cancel(); } catch {}
    throw new DevelopmentRuntimeError("pack", `${label} exceeds ${maximum} bytes`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = (): void => { void reader.cancel(abortReason(signal!)).catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      const next = await reader.read();
      if (signal?.aborted) throw abortReason(signal);
      if (next.done) break;
      if (next.value.byteLength > maximum - size) {
        try { await reader.cancel(); } catch {}
        throw new DevelopmentRuntimeError("pack", `${label} exceeds ${maximum} bytes`);
      }
      chunks.push(Uint8Array.from(next.value));
      size += next.value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

async function decompressGzip(
  compressed: Uint8Array<ArrayBuffer>,
  maximum: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream !== "function") {
    throw new DevelopmentRuntimeError("pack", "gzip DecompressionStream is unavailable");
  }
  try {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await boundedResponse(new Response(stream), maximum, "decompressed module pack", signal);
  } catch (cause) {
    if (cause instanceof DevelopmentRuntimeError || signal?.aborted) throw cause;
    throw new DevelopmentRuntimeError("pack", "module pack is not valid gzip data", { cause });
  }
}

function parseManifestBytes(bytes: Uint8Array, maximum: number): unknown {
  if (bytes.byteLength > maximum) throw new DevelopmentRuntimeError("pack", `module pack manifest exceeds ${maximum} bytes`);
  try { return parseStrictJson(decoder.decode(bytes)); }
  catch (cause) { throw new DevelopmentRuntimeError("pack", "module pack manifest is not strict UTF-8 JSON", { cause }); }
}

interface HeaderEntry { readonly path: string; readonly offset: number; readonly size: number; }

function parsePackFiles(
  raw: Uint8Array<ArrayBuffer>,
  manifest: DevelopmentModulePackManifest,
  resolved: ResolvedPackLimits,
): readonly StoredModuleFile[] {
  if (raw.byteLength !== manifest.uncompressedBytes) {
    throw new DevelopmentRuntimeError("pack", `module pack expanded to ${raw.byteLength} bytes, expected ${manifest.uncompressedBytes}`);
  }
  if (raw.byteLength < 4) throw new DevelopmentRuntimeError("pack", "module pack has no header length");
  const headerLength = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, true);
  if (headerLength === 0 || headerLength > resolved.maxHeaderBytes || headerLength > raw.byteLength - 4) {
    throw new DevelopmentRuntimeError("pack", "module pack header length is invalid");
  }
  let headerValue: unknown;
  try { headerValue = parseStrictJson(decoder.decode(raw.subarray(4, 4 + headerLength))); }
  catch (cause) { throw new DevelopmentRuntimeError("pack", "module pack header is not strict UTF-8 JSON", { cause }); }
  const header = exactObject(headerValue, "module pack header", ["schemaVersion", "revision", "wordBits", "useGmp", "files", "legacyModules"]);
  if (header.schemaVersion !== manifest.schemaVersion || header.revision !== manifest.revision ||
      header.wordBits !== manifest.wordBits || header.useGmp !== manifest.useGmp) {
    throw new DevelopmentRuntimeError("pack", "module pack header does not match its authenticated manifest");
  }
  if (!Array.isArray(header.files) || header.files.length > resolved.maxFiles || header.files.length !== manifest.modules * moduleArtifactSuffixes.length) {
    throw new DevelopmentRuntimeError("pack", "module pack file count does not match its manifest");
  }
  const entries: HeaderEntry[] = [];
  const paths = new Set<string>();
  let expectedOffset = 0;
  let priorPath = "";
  for (let index = 0; index < header.files.length; index += 1) {
    const input = exactObject(header.files[index], `module pack header.files[${index}]`, ["path", "offset", "size"]);
    const path = nonemptyText(input.path, `module pack header.files[${index}].path`, 4096);
    if (moduleArtifactBase(path) === undefined) throw new DevelopmentRuntimeError("pack", `invalid module path ${path}`);
    if (paths.has(path)) throw new DevelopmentRuntimeError("pack", `duplicate module path ${path}`);
    if (priorPath !== "" && priorPath >= path) {
      throw new DevelopmentRuntimeError("pack", "module pack paths are not in canonical order");
    }
    paths.add(path);
    priorPath = path;
    const offset = boundedInteger(input.offset, `module pack header.files[${index}].offset`);
    const size = boundedInteger(input.size, `module pack header.files[${index}].size`);
    if (offset !== expectedOffset || size > raw.byteLength - 4 - headerLength - offset) {
      throw new DevelopmentRuntimeError("pack", "module pack entries overlap, have gaps, or exceed the payload");
    }
    const contents = raw.subarray(4 + headerLength + offset, 4 + headerLength + offset + size);
    if (size !== 0 || path.endsWith(".olean")) {
      const error = moduleArtifactHeaderError(contents, manifest.revision);
      if (error) throw new DevelopmentRuntimeError("pack", `${error}: ${path}`);
    }
    expectedOffset += size;
    entries.push({ path, offset, size });
  }
  if (expectedOffset !== raw.byteLength - 4 - headerLength) {
    throw new DevelopmentRuntimeError("pack", "module pack payload contains unclaimed bytes");
  }
  const modules = new Set([...paths].map(path => moduleArtifactBase(path)!));
  if (!Array.isArray(header.legacyModules) || header.legacyModules.some(name => typeof name !== "string" || !modules.has(name)) ||
      new Set(header.legacyModules).size !== header.legacyModules.length) {
    throw new DevelopmentRuntimeError("pack", "invalid legacy module metadata");
  }
  const legacyModules = new Set(header.legacyModules as string[]);
  const sidecarSizes = new Map<string, number[]>();
  for (const entry of entries) {
    if (!entry.path.endsWith(".olean")) {
      const name = moduleArtifactBase(entry.path)!;
      const sizes = sidecarSizes.get(name) ?? [];
      sizes.push(entry.size);
      sidecarSizes.set(name, sizes);
    }
  }
  for (const module of modules) {
    for (const suffix of moduleArtifactSuffixes) {
      const path = module + suffix;
      if (!paths.has(path)) throw new DevelopmentRuntimeError("pack", `missing module artifact ${path}`);
    }
    const sizes = sidecarSizes.get(module) ?? [];
    if (sizes.some(size => legacyModules.has(module) ? size !== 0 : size === 0)) {
      throw new DevelopmentRuntimeError("pack", `module sidecars disagree with compiled legacy/module metadata: ${module}`);
    }
  }
  if (modules.size !== manifest.modules) throw new DevelopmentRuntimeError("pack", "module count is inconsistent");
  const payloadStart = 4 + headerLength;
  return Object.freeze(entries.map(entry => Object.freeze({
    path: entry.path,
    size: entry.size,
    contents: raw.slice(payloadStart + entry.offset, payloadStart + entry.offset + entry.size),
  })));
}

export class DevelopmentModulePack {
  readonly manifest: DevelopmentModulePackManifest;
  readonly files: readonly DevelopmentModuleFile[];
  readonly #stored: readonly StoredModuleFile[];

  private constructor(manifest: DevelopmentModulePackManifest, files: readonly StoredModuleFile[]) {
    this.manifest = manifest;
    this.#stored = files;
    this.files = Object.freeze(files.map(file => Object.freeze({ path: file.path, size: file.size })));
    Object.freeze(this);
  }

  static {
    createDevelopmentModulePack = (manifest, files) => new DevelopmentModulePack(manifest, files);
  }

  mount(module: EmscriptenLeanWasmModule, libraryRoot = "/lean"): void {
    const fs = module.FS;
    if (fs === undefined) throw new DevelopmentRuntimeError("pack", "compiler module does not expose Emscripten FS");
    const root = validateLibraryRoot(libraryRoot);
    const destinationRoot = `${root}/lib/lean`;
    fs.mkdirTree(destinationRoot);
    for (const file of this.#stored) {
      // Source rules represent absent legacy sidecars with empty outputs. Lean
      // must see those files as absent, rather than try to import empty data.
      if (file.size === 0) continue;
      const slash = file.path.lastIndexOf("/");
      if (slash >= 0) fs.mkdirTree(`${destinationRoot}/${file.path.slice(0, slash)}`);
      fs.writeFile(`${destinationRoot}/${file.path}`, Uint8Array.from(file.contents));
    }
  }
}

export async function decodeDevelopmentModulePack(
  manifestValue: unknown,
  compressed: Uint8Array,
  options: DevelopmentModulePackLoadOptions = {},
): Promise<DevelopmentModulePack> {
  if (!isUint8Array(compressed)) throw new TypeError("module pack must be a Uint8Array");
  const resolved = packLimits(options);
  const manifest = validateDevelopmentModulePackManifest(manifestValue, options);
  if (compressed.byteLength !== manifest.bytes || compressed.byteLength > resolved.maxCompressedBytes) {
    throw new DevelopmentRuntimeError("pack", `module pack has ${compressed.byteLength} bytes, expected ${manifest.bytes}`);
  }
  const owned = new Uint8Array(compressed);
  const actual = await sha256HexAsync(owned, options.signal);
  if (actual !== manifest.sha256) {
    throw new DevelopmentRuntimeError("pack", `module pack SHA-256 mismatch: expected ${manifest.sha256}, received ${actual}`);
  }
  const raw = await decompressGzip(owned, resolved.maxUncompressedBytes, options.signal);
  return createDevelopmentModulePack(manifest, parsePackFiles(raw, manifest, resolved));
}

function sourceBase(source: ManifestSource, override?: string | URL): URL | undefined {
  if (override !== undefined) return new URL(override, globalThis.location?.href);
  if (source instanceof URL) return source;
  if (source instanceof Response && source.url !== "") return new URL(source.url);
  if (typeof source === "string") {
    try { return new URL(source, globalThis.location?.href); } catch { return undefined; }
  }
  return undefined;
}

export async function loadDevelopmentModulePack(
  source: ManifestSource,
  options: DevelopmentModulePackLoadOptions = {},
): Promise<DevelopmentModulePack> {
  const resolved = packLimits(options);
  if (options.signal?.aborted) throw abortReason(options.signal);
  let base = sourceBase(source, options.baseUrl);
  let manifestValue: unknown;
  if (source instanceof Response) {
    manifestValue = parseManifestBytes(
      await boundedResponse(source, resolved.maxManifestBytes, "module pack manifest", options.signal),
      resolved.maxManifestBytes,
    );
  } else if (source instanceof URL || typeof source === "string") {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new DevelopmentRuntimeError("pack", "fetch is unavailable for module pack loading");
    const response = await fetchImpl(source, { signal: options.signal });
    // Resolve the pack beside the final redirected manifest unless baseUrl overrides it.
    base = sourceBase(response, options.baseUrl) ?? base;
    manifestValue = parseManifestBytes(
      await boundedResponse(response, resolved.maxManifestBytes, "module pack manifest", options.signal),
      resolved.maxManifestBytes,
    );
  } else {
    manifestValue = source;
  }
  const manifest = validateDevelopmentModulePackManifest(manifestValue, options);
  if (base === undefined) throw new DevelopmentRuntimeError("pack", "a base URL is required for the module pack path");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new DevelopmentRuntimeError("pack", "fetch is unavailable for module pack loading");
  const response = await fetchImpl(new URL(manifest.file, base), { signal: options.signal });
  const compressed = await boundedResponse(response, resolved.maxCompressedBytes, "module pack", options.signal);
  return decodeDevelopmentModulePack(manifest, compressed, options);
}

function validateLibraryRoot(value: string): string {
  if (typeof value !== "string" || !/^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/.test(value) ||
      value.includes("/../") || value.endsWith("/..") || value.includes("/./") || value.endsWith("/.")) {
    throw new DevelopmentRuntimeError("protocol", "libraryRoot must be a canonical absolute path");
  }
  return value === "/" ? "" : value;
}

/** Build the loader callback that mounts authenticated Lean module data before Lean initializes. */
export function prepareDevelopmentModulePacks(
  packs: readonly DevelopmentModulePack[],
  options: { readonly libraryRoot?: string } = {},
): NonNullable<LoadOptions["prepareModule"]> {
  const root = validateLibraryRoot(options.libraryRoot ?? "/lean");
  const snapshot = Object.freeze([...packs]);
  const paths = new Set<string>();
  let revision: string | undefined;
  for (const pack of snapshot) {
    if (!(pack instanceof DevelopmentModulePack)) throw new TypeError("module packs must be DevelopmentModulePack values");
    revision ??= pack.manifest.revision;
    if (pack.manifest.revision !== revision) throw new DevelopmentRuntimeError("pack", "module packs use different Lean revisions");
    for (const file of pack.files) {
      if (paths.has(file.path)) throw new DevelopmentRuntimeError("pack", `module path ${file.path} occurs in more than one pack`);
      paths.add(file.path);
    }
  }
  return module => { for (const pack of snapshot) pack.mount(module, root || "/"); };
}

export interface DevelopmentDiagnostic {
  readonly severity: "error" | "warning" | "information";
  readonly message: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface DevelopmentResponse {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly revision: number;
  readonly cachedEnvironments: number;
  readonly diagnostics: readonly DevelopmentDiagnostic[];
  readonly error: string;
}

export interface DevelopmentCompileRequest {
  readonly source: string;
  readonly fileName?: string;
  readonly maxHeartbeats?: number;
  readonly maxRecDepth?: number;
  readonly deadlineMs?: number;
}

export interface DevelopmentExecuteRequest extends DevelopmentCompileRequest {
  readonly session?: string;
}

export interface DevelopmentCompilerClientOptions {
  readonly compilerManifestUrl: string | URL;
  readonly moduleManifestUrls: readonly (string | URL)[];
  readonly libraryRoot?: string;
  readonly deadlineMs?: number;
  readonly initializationDeadlineMs?: number;
  readonly maxMessageBytes?: number;
}

interface DevelopmentWorkerInitialize {
  readonly protocol: typeof DEVELOPMENT_PROTOCOL;
  readonly kind: "initialize";
  readonly compilerManifestUrl: string;
  readonly moduleManifestUrls: readonly string[];
  readonly libraryRoot: string;
}

interface DevelopmentWorkerReady {
  readonly protocol: typeof DEVELOPMENT_PROTOCOL;
  readonly kind: "ready";
  readonly manifestId: string;
  readonly leanRevision: string;
  readonly modules: number;
}

interface DevelopmentWorkerFailed {
  readonly protocol: typeof DEVELOPMENT_PROTOCOL;
  readonly kind: "failed";
  readonly message: string;
}

function absoluteUrl(value: string | URL, label: string): string {
  try { return new URL(value, globalThis.location?.href).href; }
  catch (cause) { throw new DevelopmentRuntimeError("protocol", `${label} must be an absolute or resolvable URL`, { cause }); }
}

function deadline(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0 || result > 10 * 60 * 1000) {
    throw new RangeError(`${label} must be between 1 and 600000 milliseconds`);
  }
  return result;
}

function response(source: string): DevelopmentResponse {
  let parsed: unknown;
  try { parsed = parseStrictJson(source); }
  catch (cause) { throw new DevelopmentRuntimeError("protocol", "compiler response is not strict JSON", { cause }); }
  const input = exactObject(parsed, "compiler response", [
    "ok", "accepted", "revision", "cachedEnvironments", "diagnostics", "error",
  ], "protocol");
  if (typeof input.ok !== "boolean" || typeof input.accepted !== "boolean" || typeof input.error !== "string") {
    throw new DevelopmentRuntimeError("protocol", "compiler response has invalid status fields");
  }
  const revision = boundedInteger(input.revision, "compiler response.revision", Number.MAX_SAFE_INTEGER, "protocol");
  const cachedEnvironments = boundedInteger(input.cachedEnvironments, "compiler response.cachedEnvironments", 1000000, "protocol");
  if (!Array.isArray(input.diagnostics) || input.diagnostics.length > 100000) {
    throw new DevelopmentRuntimeError("protocol", "compiler response diagnostics are invalid");
  }
  const diagnostics = Object.freeze(input.diagnostics.map((value, index): DevelopmentDiagnostic => {
    const item = exactObject(value, `compiler response.diagnostics[${index}]`, [
      "severity", "message", "line", "column", "endLine", "endColumn",
    ], "protocol");
    if (item.severity !== "error" && item.severity !== "warning" && item.severity !== "information") {
      throw new DevelopmentRuntimeError("protocol", `compiler diagnostic ${index} has an invalid severity`);
    }
    if (typeof item.message !== "string" || item.message.length > 1024 * 1024) {
      throw new DevelopmentRuntimeError("protocol", `compiler diagnostic ${index} has an invalid message`);
    }
    return Object.freeze({
      severity: item.severity,
      message: item.message,
      line: boundedInteger(item.line, `compiler diagnostic ${index}.line`, Number.MAX_SAFE_INTEGER, "protocol"),
      column: boundedInteger(item.column, `compiler diagnostic ${index}.column`, Number.MAX_SAFE_INTEGER, "protocol"),
      endLine: boundedInteger(item.endLine, `compiler diagnostic ${index}.endLine`, Number.MAX_SAFE_INTEGER, "protocol"),
      endColumn: boundedInteger(item.endColumn, `compiler diagnostic ${index}.endColumn`, Number.MAX_SAFE_INTEGER, "protocol"),
    });
  }));
  if (input.ok && input.error !== "") throw new DevelopmentRuntimeError("protocol", "successful compiler response contains an error");
  return Object.freeze({
    ok: input.ok, accepted: input.accepted, revision, cachedEnvironments, diagnostics, error: input.error,
  });
}

function serviceRequest(operation: string, fields: Record<string, unknown> = {}): Uint8Array<ArrayBuffer> {
  // Derived `FromJson` requires fields that have Lean construction defaults.
  return encoder.encode(JSON.stringify({
    operation,
    source: "",
    fileName: "<browser>",
    session: "default",
    libraryRoot: "/lean",
    maxHeartbeats: 200000,
    maxRecDepth: 1000,
    ...fields,
  }));
}

/** Typed compiler client. Deadlines request hard worker termination; browser support varies. */
export class DevelopmentCompilerClient {
  readonly #client: WorkerClient;
  readonly #libraryRoot: string;
  readonly #defaultDeadline: number;
  #initialization?: Promise<DevelopmentResponse>;
  #tail: Promise<void> = Promise.resolve();
  #closed = false;
  #terminated = false;
  #activeRequests = 0;
  #disposal?: Promise<void>;

  private constructor(client: WorkerClient, libraryRoot: string, defaultDeadline: number) {
    this.#client = client;
    this.#libraryRoot = libraryRoot;
    this.#defaultDeadline = defaultDeadline;
  }

  static async create(worker: Worker, options: DevelopmentCompilerClientOptions): Promise<DevelopmentCompilerClient> {
    if (worker === null || typeof worker !== "object") throw new TypeError("compiler worker is required");
    const libraryRoot = validateLibraryRoot(options.libraryRoot ?? "/lean") || "/";
    if (!Array.isArray(options.moduleManifestUrls) || options.moduleManifestUrls.length === 0 ||
        options.moduleManifestUrls.length > 1024) {
      throw new DevelopmentRuntimeError("protocol", "moduleManifestUrls must contain between 1 and 1024 URLs");
    }
    // The default accommodates a cold full-environment import while retaining a hard deadline.
    const defaultDeadline = deadline(options.deadlineMs, 120000, "deadlineMs");
    const initializationDeadline = deadline(
      options.initializationDeadlineMs, 120000, "initializationDeadlineMs",
    );
    const initialization: DevelopmentWorkerInitialize = {
      protocol: DEVELOPMENT_PROTOCOL,
      kind: "initialize",
      compilerManifestUrl: absoluteUrl(options.compilerManifestUrl, "compilerManifestUrl"),
      moduleManifestUrls: Object.freeze(options.moduleManifestUrls.map((value, index) =>
        absoluteUrl(value, `moduleManifestUrls[${index}]`))),
      libraryRoot,
    };
    const transport = browserWorkerTransport(worker);
    const ready = new Promise<DevelopmentWorkerReady>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = (): void => {
        clearTimeout(timer);
        worker.removeEventListener("message", receive);
        worker.removeEventListener("error", failed);
        worker.removeEventListener("messageerror", malformed);
      };
      const receive = (event: MessageEvent<unknown>): void => {
        if (event.data === null || typeof event.data !== "object" || Array.isArray(event.data)) return;
        const value = event.data as Record<string, unknown>;
        if (value.protocol !== DEVELOPMENT_PROTOCOL) return;
        cleanup();
        if (value.kind === "failed" && typeof value.message === "string") {
          reject(new DevelopmentRuntimeError("worker", value.message));
          return;
        }
        if (value.kind !== "ready" || typeof value.manifestId !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.manifestId) ||
            typeof value.leanRevision !== "string" || !/^[0-9a-f]{40}$/.test(value.leanRevision) ||
            !Number.isSafeInteger(value.modules) || (value.modules as number) < 1) {
          reject(new DevelopmentRuntimeError("protocol", "compiler worker returned an invalid ready message"));
          return;
        }
        resolve(value as unknown as DevelopmentWorkerReady);
      };
      const failed = (event: ErrorEvent): void => {
        cleanup();
        reject(new DevelopmentRuntimeError("worker", event.message || "compiler worker failed", { cause: event.error }));
      };
      const malformed = (): void => {
        cleanup();
        reject(new DevelopmentRuntimeError("protocol", "compiler worker sent an unserializable message"));
      };
      worker.addEventListener("message", receive);
      worker.addEventListener("error", failed);
      worker.addEventListener("messageerror", malformed);
      timer = setTimeout(() => {
        cleanup();
        transport.terminate?.();
        reject(new DevelopmentRuntimeError("deadline", "compiler worker initialization exceeded its deadline"));
      }, initializationDeadline);
      try { worker.postMessage(initialization); }
      catch (error) { cleanup(); reject(error); }
    });
    try {
      await ready;
      const client = new WorkerClient(transport, {
        maxMessageBytes: options.maxMessageBytes,
        ownWorker: true,
      });
      return new DevelopmentCompilerClient(client, libraryRoot, defaultDeadline);
    } catch (error) { try { transport.terminate?.(); } catch {} throw error; }
  }

  get closed(): boolean { return this.#closed; }

  initialize(): Promise<DevelopmentResponse> {
    if (this.#initialization === undefined) {
      this.#initialization = this.#schedule(() => this.#request(
        serviceRequest("initialize", { libraryRoot: this.#libraryRoot }), this.#defaultDeadline,
      ));
    }
    return this.#initialization;
  }

  /** Replace a whole document, reusing unchanged commands from its preceding version. */
  async compile(request: DevelopmentCompileRequest): Promise<DevelopmentResponse> {
    return this.#compile("compile", request);
  }

  /** Retain an error-free cell's environment in its session. Executed IO is not rolled back. */
  async execute(request: DevelopmentExecuteRequest): Promise<DevelopmentResponse> {
    const session = request.session ?? "default";
    this.#validateName(session, "session");
    return this.#compile("execute", request, session);
  }

  async closeDocument(fileName: string): Promise<DevelopmentResponse> {
    this.#validateName(fileName, "fileName");
    await this.initialize();
    return this.#schedule(() => this.#request(serviceRequest("closeDocument", { fileName }), this.#defaultDeadline));
  }

  async closeSession(session = "default"): Promise<DevelopmentResponse> {
    this.#validateName(session, "session");
    await this.initialize();
    return this.#schedule(() => this.#request(serviceRequest("closeSession", { session }), this.#defaultDeadline));
  }

  #validateName(value: string, label: string): void {
    if (typeof value !== "string" || value.length === 0 || encoder.encode(value).byteLength > 4096) {
      throw new DevelopmentRuntimeError("protocol", `${label} must contain between 1 and 4096 UTF-8 bytes`);
    }
  }

  async #compile(operation: "compile" | "execute", request: DevelopmentCompileRequest, session = "default"):
      Promise<DevelopmentResponse> {
    if (typeof request.source !== "string" || encoder.encode(request.source).byteLength > 1024 * 1024) {
      throw new DevelopmentRuntimeError("protocol", "compiler source must be a string of at most 1 MiB UTF-8");
    }
    const fileName = request.fileName ?? "<browser>";
    this.#validateName(fileName, "fileName");
    const maxHeartbeats = request.maxHeartbeats ?? 200000;
    const maxRecDepth = request.maxRecDepth ?? 1000;
    if (!Number.isSafeInteger(maxHeartbeats) || maxHeartbeats < 1 || maxHeartbeats > 2000000) {
      throw new DevelopmentRuntimeError("protocol", "maxHeartbeats must be between 1 and 2000000");
    }
    if (!Number.isSafeInteger(maxRecDepth) || maxRecDepth < 1 || maxRecDepth > 2000) {
      throw new DevelopmentRuntimeError("protocol", "maxRecDepth must be between 1 and 2000");
    }
    await this.initialize();
    return this.#schedule(() => this.#request(serviceRequest(operation, {
      source: request.source, fileName, session, maxHeartbeats, maxRecDepth,
    }), deadline(request.deadlineMs, this.#defaultDeadline, "deadlineMs")));
  }

  async status(): Promise<DevelopmentResponse> {
    await this.initialize();
    return this.#schedule(() => this.#request(serviceRequest("status"), this.#defaultDeadline));
  }

  /** Drop documents and sessions. Imported modules stay cached until the worker is disposed. */
  async reset(): Promise<DevelopmentResponse> {
    await this.initialize();
    return this.#schedule(() => this.#request(serviceRequest("reset"), this.#defaultDeadline));
  }

  dispose(): Promise<void> {
    if (this.#disposal !== undefined) return this.#disposal;
    if (this.#closed) return Promise.resolve();
    this.#closed = true;
    if (this.#activeRequests !== 0) {
      this.#terminate();
      return Promise.resolve();
    }
    // Idle runtimes can release their task manager and nested pthreads before
    // terminating the worker. Never wait indefinitely for an unresponsive host.
    this.#disposal = new Promise<void>(resolve => {
      const finish = (): void => { clearTimeout(timer); this.#terminate(); resolve(); };
      const timer = setTimeout(finish, 1000);
      void this.#client.call("dispose", new Uint8Array()).then(finish, finish);
    });
    return this.#disposal;
  }

  #schedule<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  #request(body: Uint8Array, timeout: number): Promise<DevelopmentResponse> {
    if (this.#closed) return Promise.reject(new DevelopmentRuntimeError("disposed", "compiler worker is closed"));
    this.#activeRequests += 1;
    return new Promise<DevelopmentResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new DevelopmentRuntimeError("deadline", `compiler command exceeded ${timeout} milliseconds`);
        reject(error);
        this.#terminate();
      }, timeout);
      void this.#client.call("invoke", body).then(bytes => {
        clearTimeout(timer);
        try {
          const result = response(decoder.decode(bytes));
          if (!result.ok) reject(new DevelopmentRuntimeError("worker", result.error || "compiler command failed"));
          else resolve(result);
        }
        catch (error) { reject(error); }
      }, error => {
        clearTimeout(timer);
        reject(error);
      });
    }).finally(() => { this.#activeRequests -= 1; });
  }

  #terminate(): void {
    this.#closed = true;
    if (this.#terminated) return;
    this.#terminated = true;
    this.#client.dispose();
  }
}

export interface DevelopmentWorkerInstallOptions
    extends Omit<LoadOptions, "expected" | "baseUrl" | "prepareModule">,
      DevelopmentModulePackLimits {
  readonly initializationDeadlineMs?: number;
}

export interface DevelopmentWorkerInstallation {
  readonly loaded: LoadedLeanWasm;
  readonly packs: readonly DevelopmentModulePack[];
  dispose(): Promise<void>;
}

function waitForWorkerInitialization(
  endpoint: WorkerGlobalEndpoint,
  timeout: number,
): Promise<DevelopmentWorkerInitialize> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = (): void => { clearTimeout(timer); endpoint.removeEventListener("message", receive); };
    const receive = (event: MessageEvent<unknown>): void => {
      if (event.data === null || typeof event.data !== "object" || Array.isArray(event.data)) return;
      const value = event.data as Record<string, unknown>;
      if (value.protocol !== DEVELOPMENT_PROTOCOL) return;
      cleanup();
      if (value.kind !== "initialize" || typeof value.compilerManifestUrl !== "string" ||
          !Array.isArray(value.moduleManifestUrls) || !value.moduleManifestUrls.every(item => typeof item === "string") ||
          typeof value.libraryRoot !== "string") {
        reject(new DevelopmentRuntimeError("protocol", "compiler worker initialization message is invalid"));
        return;
      }
      try {
        resolve({
          protocol: DEVELOPMENT_PROTOCOL,
          kind: "initialize",
          compilerManifestUrl: absoluteUrl(value.compilerManifestUrl, "compilerManifestUrl"),
          moduleManifestUrls: value.moduleManifestUrls.map((item, index) => absoluteUrl(item, `moduleManifestUrls[${index}]`)),
          libraryRoot: validateLibraryRoot(value.libraryRoot) || "/",
        });
      } catch (error) { reject(error); }
    };
    endpoint.addEventListener("message", receive);
    timer = setTimeout(() => {
      cleanup();
      reject(new DevelopmentRuntimeError("deadline", "compiler worker received no initialization message"));
    }, timeout);
  });
}

function developmentWorkerEndpoint(value: object): WorkerGlobalEndpoint {
  const endpoint = value as Partial<WorkerGlobalEndpoint>;
  if (typeof endpoint.postMessage !== "function" || typeof endpoint.addEventListener !== "function" ||
      typeof endpoint.removeEventListener !== "function") {
    throw new DevelopmentRuntimeError("protocol", "compiler worker endpoint is invalid");
  }
  return endpoint as WorkerGlobalEndpoint;
}

/** Complete worker-side installation: verify packs, mount them, initialize Wasm, then serve calls. */
export async function installDevelopmentCompilerWorker(
  endpointValue: object,
  options: DevelopmentWorkerInstallOptions = {},
): Promise<DevelopmentWorkerInstallation> {
  const endpoint = developmentWorkerEndpoint(endpointValue);
  const scope = new ResourceScope();
  try {
    const initialization = await waitForWorkerInitialization(
      endpoint, deadline(options.initializationDeadlineMs, 120000, "initializationDeadlineMs"),
    );
    const compilerManifest = await loadLeanWasmManifest(initialization.compilerManifestUrl, {
      fetch: options.fetch,
      signal: options.signal,
      maxManifestBytes: options.maxManifestBytes,
      expected: { profile: "development", threads: true, capabilities: ["virtual-filesystem"] },
    });
    const packs = await Promise.all(initialization.moduleManifestUrls.map(url => loadDevelopmentModulePack(url, {
      fetch: options.fetch,
      signal: options.signal,
      expectedRevision: compilerManifest.manifest.leanRevision,
      maxManifestBytes: options.maxManifestBytes,
      maxCompressedBytes: options.maxCompressedBytes,
      maxUncompressedBytes: options.maxUncompressedBytes,
      maxHeaderBytes: options.maxHeaderBytes,
      maxFiles: options.maxFiles,
    })));
    const loaded = await loadLeanWasm(compilerManifest.manifest, {
      baseUrl: compilerManifest.baseUrl,
      fetch: options.fetch,
      signal: options.signal,
      importModule: options.importModule,
      moduleOptions: {
        ...options.moduleOptions,
        pthreadWorkerConstructor: createBrokeredWorkerConstructor(endpoint),
      },
      maxGlueBytes: options.maxGlueBytes ?? 256 * 1024 * 1024,
      maxWasmBytes: options.maxWasmBytes,
      maxInputBytes: options.maxInputBytes,
      maxOutputBytes: options.maxOutputBytes,
      prepareModule: prepareDevelopmentModulePacks(packs, { libraryRoot: initialization.libraryRoot }),
      expected: {
        profile: "development",
        threads: true,
        leanRevision: compilerManifest.manifest.leanRevision,
        capabilities: ["virtual-filesystem"],
      },
    });
    installRuntimeWorker(scope, workerGlobalTransport(endpoint), loaded.runtime);
    const ready: DevelopmentWorkerReady = {
      protocol: DEVELOPMENT_PROTOCOL,
      kind: "ready",
      manifestId: loaded.manifest.id,
      leanRevision: loaded.manifest.leanRevision,
      modules: packs.reduce((sum, pack) => sum + pack.manifest.modules, 0),
    };
    endpoint.postMessage(ready);
    return Object.freeze({
      loaded,
      packs: Object.freeze(packs),
      dispose: () => scope.dispose(),
    });
  } catch (error) {
    const failed: DevelopmentWorkerFailed = {
      protocol: DEVELOPMENT_PROTOCOL,
      kind: "failed",
      message: error instanceof Error ? error.message.slice(0, 8192) : String(error).slice(0, 8192),
    };
    try { endpoint.postMessage(failed); } catch {}
    await scope.dispose(error).catch(() => undefined);
    throw error;
  }
}
