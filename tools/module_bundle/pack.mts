import { DEVELOPMENT_MODULE_PACK_SCHEMA, moduleArtifactBase, moduleArtifactSuffixes, moduleArtifactHeaderError } from "../../runtime/module-artifacts.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { basename, dirname } from "node:path";

interface Input {
  readonly revision: string;
  readonly manifest?: string;
  readonly metadata?: string;
  readonly moduleManifests?: readonly string[];
  readonly files: readonly { readonly source: string; readonly path: string; readonly destination?: string }[];
}

interface CacheManifest {
  readonly schemaVersion: 1;
  readonly revision: string;
  readonly wordBits: 32;
  readonly useGmp: false;
  readonly files: readonly { readonly path: string; readonly bytes: number; readonly sha256: string }[];
  readonly legacyModules: readonly string[];
}

const args = process.argv.slice(2);
const mode = args[0]?.startsWith("--") ? args.shift() : "--pack";
const [specPath, output, manifestPath] = args;
if (!specPath || !output || (mode === "--pack" && !manifestPath)) throw new Error("expected specification, output and (for packs) manifest paths");
if (!["--pack", "--cache-index", "--cache-import"].includes(mode!)) throw new Error(`unknown module artifact operation: ${mode}`);
const spec = JSON.parse(await readFile(specPath, "utf8")) as Input;
if (!/^[a-f0-9]{40}$/.test(spec.revision)) throw new Error("module package requires an exact Lean revision");
const entries: { path: string; offset: number; size: number }[] = [];
const contents: Buffer[] = [];
const paths = new Set<string>();
const files = [...spec.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
let offset = 0;
for (const file of files) {
  if (moduleArtifactBase(file.path) === undefined) throw new Error(`invalid module path: ${file.path}`);
  if (paths.has(file.path)) throw new Error(`duplicate module path: ${file.path}`);
  paths.add(file.path);
  const bytes = await readFile(file.source);
  if (bytes.byteLength !== 0 || file.path.endsWith(".olean")) {
    const error = moduleArtifactHeaderError(bytes, spec.revision);
    if (error) throw new Error(`${error}: ${file.path}`);
  }
  entries.push({ path: file.path, offset, size: bytes.byteLength });
  contents.push(bytes);
  offset += bytes.byteLength;
}
const modules = new Set([...paths].map(path => moduleArtifactBase(path)!));
let prior: CacheManifest | undefined;
if (mode === "--cache-import") {
  if (!spec.manifest) throw new Error("cached modules require their producer manifest");
  prior = JSON.parse(await readFile(spec.manifest, "utf8")) as CacheManifest;
}
const legacyModules = new Set<string>();
function addLegacy(value: unknown): void {
  if (!Array.isArray(value) || value.some(name => typeof name !== "string" || !modules.has(name))) {
    throw new Error("invalid legacy module metadata");
  }
  for (const name of value as string[]) legacyModules.add(name);
}
if (spec.metadata) addLegacy(JSON.parse(await readFile(spec.metadata, "utf8")));
if (prior) addLegacy(prior.legacyModules);
for (const path of spec.moduleManifests ?? []) {
  const manifest = JSON.parse(await readFile(path, "utf8")) as CacheManifest;
  if (manifest.schemaVersion !== 1 || manifest.revision !== spec.revision || manifest.wordBits !== 32 || manifest.useGmp !== false) {
    throw new Error("module manifest provenance does not match the wasm32 compiler revision/layout");
  }
  addLegacy(manifest.legacyModules);
}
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
    if (!paths.has(path)) throw new Error(`missing module artifact: ${path}`);
  }
  const sizes = sidecarSizes.get(module) ?? [];
  if (sizes.some(size => legacyModules.has(module) ? size !== 0 : size === 0)) {
    throw new Error(`module sidecars disagree with compiled legacy/module metadata: ${module}`);
  }
}
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cache: CacheManifest = {
  schemaVersion: 1, revision: spec.revision, wordBits: 32, useGmp: false,
  legacyModules: [...legacyModules].sort(),
  files: entries.map((entry, index) => ({path: entry.path, bytes: entry.size, sha256: digest(contents[index]!)})),
};
if (mode === "--cache-import") {
  if (!prior) throw new Error("cached modules require their producer manifest");
  if (prior.schemaVersion !== 1 || prior.revision !== cache.revision || prior.wordBits !== 32 || prior.useGmp !== false) {
    throw new Error("cached module provenance does not match the wasm32 compiler revision/layout");
  }
  if (!Array.isArray(prior.files) || prior.files.length !== cache.files.length || prior.files.some((file, index) => {
    const current = cache.files[index]!;
    return file.path !== current.path || file.bytes !== current.bytes || file.sha256 !== current.sha256;
  })) throw new Error("cached module content does not match its producer manifest");
  // Validate the complete cache before making any artifacts available to dependents.
  for (const [index, file] of files.entries()) {
    if (!file.destination) throw new Error(`missing cache destination: ${file.path}`);
    await mkdir(dirname(file.destination), {recursive: true});
    await writeFile(file.destination, contents[index]!);
  }
}
if (mode !== "--pack") {
  await writeFile(output, JSON.stringify(cache) + "\n");
} else {
  const header = Buffer.from(JSON.stringify({ schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA, revision: spec.revision, wordBits: 32, useGmp: false, legacyModules: [...legacyModules].sort(), files: entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.byteLength);
  const raw = Buffer.concat([length, header, ...contents]);
  const packed = gzipSync(raw, { level: 9 });
  await writeFile(output, packed);
  await writeFile(manifestPath!, JSON.stringify({
    schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA,
    revision: spec.revision, wordBits: 32, useGmp: false,
    file: basename(output), bytes: packed.byteLength, uncompressedBytes: raw.byteLength,
    sha256: digest(packed), modules: modules.size,
  }) + "\n");
}
