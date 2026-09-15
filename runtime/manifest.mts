import { ManifestError } from "./errors.mjs";
import { hasUnpairedUtf16Surrogate } from "./strict-json.mjs";

export const MANIFEST_SCHEMA_VERSION = 1 as const;
export const RUNTIME_ABI_VERSION = 1 as const;

export type DispatchType = "text" | "bytes";
export type DeploymentProfile = "application" | "dynamic" | "development";
export type BrowserCapabilityName =
  | "console"
  | "monotonic-clock"
  | "timer"
  | "fetch"
  | "websocket"
  | "storage"
  | "random"
  | "worker"
  | "virtual-filesystem"
  | "files"
  | "dom"
  | `extension:${string}`
  | `computation:${string}`;

export interface LeanWasmManifest {
  readonly schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  readonly runtimeAbi: typeof RUNTIME_ABI_VERSION;
  readonly id: string;
  readonly leanVersion: string;
  readonly leanRevision: string;
  readonly target: "wasm32-emscripten";
  readonly wordBits: 32;
  readonly profile: DeploymentProfile;
  readonly dispatchType?: DispatchType;
  readonly emscriptenVersion?: string;
  readonly checksOleanRevision?: boolean;
  readonly useGmp?: boolean;
  readonly files: {
    readonly glue: string;
    readonly wasm: string;
    readonly types: string;
  };
  readonly sha256?: {
    readonly glue: string;
    readonly wasm: string;
  };
  readonly features: {
    readonly memoryGrowth: boolean;
    readonly threads: boolean;
    readonly exceptions: "wasm";
  };
  readonly capabilities: readonly BrowserCapabilityName[];
  readonly entryModule?: string;
  readonly modules: readonly string[];
  readonly exports: readonly string[];
  readonly moduleData?: readonly string[];
}

export interface ManifestExpectations {
  readonly leanRevision?: string;
  readonly profile?: DeploymentProfile;
  readonly threads?: boolean;
  readonly capabilities?: readonly BrowserCapabilityName[];
}

const capabilities = new Set<BrowserCapabilityName>([
  "console",
  "monotonic-clock",
  "timer",
  "fetch",
  "websocket",
  "storage",
  "random",
  "worker",
  "virtual-filesystem",
  "files",
  "dom",
]);
const profiles = new Set<DeploymentProfile>(["application", "dynamic", "development"]);

export function isHostExtensionName(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(value);
}

export function isBrowserCapabilityName(value: string): value is BrowserCapabilityName {
  return capabilities.has(value as BrowserCapabilityName) ||
    (value.startsWith("extension:") && isHostExtensionName(value.slice(10))) ||
    (value.startsWith("computation:") && isHostExtensionName(value.slice(12)));
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ManifestError(`${label} must be an object`);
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

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new ManifestError(`${label} must be a non-empty string`);
  if (hasUnpairedUtf16Surrogate(value)) throw new ManifestError(`${label} contains an unpaired UTF-16 surrogate`);
  return value;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ManifestError(`${label} must be a boolean`);
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new ManifestError(`${label} must be an array`);
  return value.map((item, index) => string(item, `${label}[${index}]`));
}

export function validateManifest(value: unknown, expected: ManifestExpectations = {}): LeanWasmManifest {
  const input = exactObject(value, "manifest", [
    "schemaVersion", "runtimeAbi", "id", "leanVersion", "leanRevision", "target", "wordBits",
    "profile", "files", "sha256", "features", "capabilities", "entryModule", "modules", "exports",
    "moduleData", "emscriptenVersion", "checksOleanRevision", "useGmp", "dispatchType",
  ]);
  if (input.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new ManifestError(`unsupported manifest schema ${String(input.schemaVersion)}`);
  }
  if (input.runtimeAbi !== RUNTIME_ABI_VERSION) {
    throw new ManifestError(`unsupported runtime ABI ${String(input.runtimeAbi)}`);
  }
  const id = string(input.id, "manifest.id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new ManifestError("manifest.id contains unsupported characters");
  const leanVersion = string(input.leanVersion, "manifest.leanVersion");
  const leanRevision = string(input.leanRevision, "manifest.leanRevision").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(leanRevision)) throw new ManifestError("manifest.leanRevision must be a 40-character Git revision");
  if (input.target !== "wasm32-emscripten") throw new ManifestError(`unsupported target ${String(input.target)}`);
  if (input.wordBits !== 32) throw new ManifestError(`wasm32 manifests must declare wordBits 32`);
  if (typeof input.profile !== "string" || !profiles.has(input.profile as DeploymentProfile)) {
    throw new ManifestError(`unsupported deployment profile ${String(input.profile)}`);
  }
  const profile = input.profile as DeploymentProfile;
  if (input.dispatchType !== undefined && input.dispatchType !== "text" && input.dispatchType !== "bytes") throw new ManifestError("manifest.dispatchType must be text or bytes");
  const dispatchType = input.dispatchType as DispatchType | undefined;
  const emscriptenVersion = input.emscriptenVersion === undefined ? undefined : string(input.emscriptenVersion, "manifest.emscriptenVersion");
  const checksOleanRevision = input.checksOleanRevision === undefined ? undefined : boolean(input.checksOleanRevision, "manifest.checksOleanRevision");
  const useGmp = input.useGmp === undefined ? undefined : boolean(input.useGmp, "manifest.useGmp");
  if (profile === "development" && (!emscriptenVersion || checksOleanRevision !== true || useGmp !== false)) {
    throw new ManifestError("development manifests require an Emscripten version, checked module revisions and non-GMP object layouts");
  }
  const filesInput = exactObject(input.files, "manifest.files", ["glue", "wasm", "types"]);
  const files = Object.freeze({
    glue: string(filesInput.glue, "manifest.files.glue"),
    wasm: string(filesInput.wasm, "manifest.files.wasm"),
    types: string(filesInput.types, "manifest.files.types"),
  });
  const featuresInput = exactObject(input.features, "manifest.features", ["memoryGrowth", "threads", "exceptions"]);
  if (featuresInput.exceptions !== "wasm") {
    throw new ManifestError(`unsupported exception model ${String(featuresInput.exceptions)}`);
  }
  const features = Object.freeze({
    memoryGrowth: boolean(featuresInput.memoryGrowth, "manifest.features.memoryGrowth"),
    threads: boolean(featuresInput.threads, "manifest.features.threads"),
    exceptions: "wasm" as const,
  });
  if (profile === "development" && !features.threads) throw new ManifestError("development manifests require the threaded compiler runtime");
  const declaredCapabilities = stringArray(input.capabilities, "manifest.capabilities") as BrowserCapabilityName[];
  if (new Set(declaredCapabilities).size !== declaredCapabilities.length) throw new ManifestError("manifest.capabilities contains duplicates");
  for (const capability of declaredCapabilities) {
    if (!isBrowserCapabilityName(capability)) throw new ManifestError(`unsupported browser capability ${capability}`);
  }
  let sha256: Readonly<{ glue: string; wasm: string }> | undefined;
  if (input.sha256 !== undefined) {
    const checksums = exactObject(input.sha256, "manifest.sha256", ["glue", "wasm"]);
    const glue = string(checksums.glue, "manifest.sha256.glue").toLowerCase();
    const wasm = string(checksums.wasm, "manifest.sha256.wasm").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(glue)) throw new ManifestError("manifest.sha256.glue must contain 64 hexadecimal characters");
    if (!/^[0-9a-f]{64}$/.test(wasm)) throw new ManifestError("manifest.sha256.wasm must contain 64 hexadecimal characters");
    sha256 = Object.freeze({ glue, wasm });
  }
  if (sha256 === undefined) {
    throw new ManifestError("manifests must authenticate both Emscripten glue and WebAssembly");
  }
  const entryModule = input.entryModule === undefined ? undefined : string(input.entryModule, "manifest.entryModule");
  const modules = Object.freeze(stringArray(input.modules, "manifest.modules"));
  if (new Set(modules).size !== modules.length) throw new ManifestError("manifest.modules contains duplicates");
  const exports = Object.freeze(stringArray(input.exports, "manifest.exports"));
  if (new Set(exports).size !== exports.length) throw new ManifestError("manifest.exports contains duplicates");
  for (const name of exports) {
    if (!/^_[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ManifestError(`manifest.exports contains invalid Emscripten export ${name}`);
    }
  }
  if (entryModule !== undefined && !modules.includes(entryModule)) {
    throw new ManifestError("manifest.entryModule must name a module in manifest.modules");
  }
  let moduleData: readonly string[] | undefined;
  if (input.moduleData !== undefined) moduleData = Object.freeze(stringArray(input.moduleData, "manifest.moduleData"));
  if (moduleData !== undefined && new Set(moduleData).size !== moduleData.length) {
    throw new ManifestError("manifest.moduleData contains duplicates");
  }
  if (profile === "application" && moduleData !== undefined && moduleData.length !== 0) {
    throw new ManifestError("application manifests cannot ship Lean module data");
  }
  if (expected.leanRevision !== undefined && leanRevision !== expected.leanRevision.toLowerCase()) {
    throw new ManifestError(`Lean revision mismatch: expected ${expected.leanRevision}, received ${leanRevision}`);
  }
  if (expected.profile !== undefined && profile !== expected.profile) {
    throw new ManifestError(`deployment profile mismatch: expected ${expected.profile}, received ${profile}`);
  }
  if (expected.threads !== undefined && features.threads !== expected.threads) {
    throw new ManifestError(`thread profile mismatch: expected ${String(expected.threads)}, received ${String(features.threads)}`);
  }
  if (expected.capabilities !== undefined) {
    const declared = new Set(declaredCapabilities);
    for (const capability of expected.capabilities) {
      if (!declared.has(capability)) throw new ManifestError(`required capability ${capability} is not declared`);
    }
  }
  return Object.freeze({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    runtimeAbi: RUNTIME_ABI_VERSION,
    id,
    leanVersion,
    leanRevision,
    target: "wasm32-emscripten",
    wordBits: 32,
    profile,
    ...(dispatchType === undefined ? {} : { dispatchType }),
    ...(emscriptenVersion === undefined ? {} : { emscriptenVersion }),
    ...(checksOleanRevision === undefined ? {} : { checksOleanRevision }),
    ...(useGmp === undefined ? {} : { useGmp }),
    files,
    ...(sha256 === undefined ? {} : { sha256 }),
    features,
    capabilities: Object.freeze([...declaredCapabilities]),
    ...(entryModule === undefined ? {} : { entryModule }),
    modules,
    exports,
    ...(moduleData === undefined ? {} : { moduleData }),
  });
}
