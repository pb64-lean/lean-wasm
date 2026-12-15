import { DEVELOPMENT_MODULE_PACK_SCHEMA, moduleArtifactBase, moduleArtifactSuffixes, moduleArtifactHeaderError } from "../../runtime/module-artifacts.mjs";
import { parseStrictJson } from "../../runtime/strict-json.mjs";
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

interface ProducerMetadata {
  readonly revision: string;
  readonly wordBits: 32;
  readonly useGmp: false;
  readonly legacyModules: readonly string[];
}

interface CacheManifest extends ProducerMetadata {
  readonly schemaVersion: 1;
  readonly files: readonly { readonly path: string; readonly bytes: number; readonly sha256: string }[];
}

const args = process.argv.slice(2);
const mode = args[0]?.startsWith("--") ? args.shift() : "--pack";
const [specPath, output, manifestPath] = args;
if (!specPath || !output || (mode === "--pack" && !manifestPath)) throw new Error("expected specification, output and (for packs) manifest paths");
if (!["--pack", "--cache-index", "--cache-import"].includes(mode!)) throw new Error(`unknown module artifact operation: ${mode}`);
const spec = parseStrictJson(await readFile(specPath, "utf8")) as Input;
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
const manifests: CacheManifest[] = [];
const legacyModules = new Set<string>();
function checkProducer(producer: ProducerMetadata) {
  const {revision, wordBits, useGmp} = producer;
  if (revision !== spec.revision || wordBits !== 32 || useGmp !== false) {
    throw new Error("module provenance does not match the wasm32 compiler revision/layout");
  }
  if (!Array.isArray(producer.legacyModules) || producer.legacyModules.some(name => !modules.has(name))) {
    throw new Error("invalid legacy module metadata");
  }
  for (const name of producer.legacyModules) legacyModules.add(name);
  return {revision, wordBits, useGmp};
}

// Only the compiler's indexing action can create a new manifest. Packaging
// and cache imports require manifests covering the exact artifacts supplied.
let provenance: ReturnType<typeof checkProducer> | undefined;
if (mode === "--cache-index") {
  if (!spec.metadata) throw new Error("module indexing requires compiler metadata");
  provenance = checkProducer(parseStrictJson(await readFile(spec.metadata, "utf8")) as ProducerMetadata);
} else {
  const sources = mode === "--pack" ? spec.moduleManifests : [spec.manifest];
  for (const source of sources ?? []) {
    if (!source) throw new Error("module artifacts require a producer manifest");
    const manifest = parseStrictJson(await readFile(source, "utf8")) as CacheManifest;
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) throw new Error("invalid module manifest");
    provenance = checkProducer(manifest);
    manifests.push(manifest);
  }
}
if (!provenance) throw new Error("module artifacts require a producer manifest");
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
  schemaVersion: 1, ...provenance,
  legacyModules: [...legacyModules].sort(),
  files: entries.map((entry, index) => ({path: entry.path, bytes: entry.size, sha256: digest(contents[index]!)})),
};
if (manifests.length) {
  const actual = new Map(cache.files.map(file => [file.path, file]));
  const covered = new Set<string>();
  for (const manifest of manifests) {
    // Producer manifests are sorted and unique. Different packages may
    // legitimately share the same transitive dependency.
    let previous = "";
    for (const file of manifest.files) {
      const current = actual.get(file.path);
      if (file.path <= previous || !current || file.bytes !== current.bytes || file.sha256 !== current.sha256) {
        throw new Error("module content does not match its producer manifest: " + file.path);
      }
      previous = file.path;
      covered.add(file.path);
    }
  }
  if (covered.size !== actual.size) throw new Error("module artifacts missing from producer manifests");
}
if (mode === "--cache-import") {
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
  const header = Buffer.from(JSON.stringify({ schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA, ...provenance, legacyModules: cache.legacyModules, files: entries }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.byteLength);
  const raw = Buffer.concat([length, header, ...contents]);
  const packed = gzipSync(raw, { level: 9 });
  await writeFile(output, packed);
  await writeFile(manifestPath!, JSON.stringify({
    schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA,
    ...provenance,
    file: basename(output), bytes: packed.byteLength, uncompressedBytes: raw.byteLength,
    sha256: digest(packed), modules: modules.size,
  }) + "\n");
}
