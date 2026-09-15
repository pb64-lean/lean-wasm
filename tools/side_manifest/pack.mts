import { createHash } from "node:crypto";
import { basename } from "node:path";
import { readFile, writeFile } from "node:fs/promises";

interface SideSpecification {
  readonly schemaVersion: 1;
  readonly runtimeAbi: number;
  readonly id: string;
  readonly leanVersion: string;
  readonly leanRevision: string;
  readonly emscriptenVersion: string;
  readonly target: "wasm32-emscripten";
  readonly wordBits: 32;
  readonly profile: "dynamic";
  readonly file: string;
  readonly features: { readonly threads: true; readonly exceptions: "wasm"; readonly useGmp: false };
  readonly entryModule: string;
  readonly modules: readonly string[];
  readonly exports: readonly string[];
  readonly dispatchMode: "pure" | "io";
  readonly dispatchType: "text" | "bytes";
}

interface MainManifest {
  readonly schemaVersion?: unknown;
  readonly runtimeAbi?: unknown;
  readonly id?: unknown;
  readonly leanVersion?: unknown;
  readonly leanRevision?: unknown;
  readonly emscriptenVersion?: unknown;
  readonly target?: unknown;
  readonly wordBits?: unknown;
  readonly profile?: unknown;
  readonly checksOleanRevision?: unknown;
  readonly useGmp?: unknown;
  readonly features?: { readonly threads?: unknown; readonly exceptions?: unknown };
  readonly sha256?: { readonly wasm?: unknown };
}

function failUnless(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const [specPath, mainManifestPath, wasmPath, outputPath] = process.argv.slice(2);
if (!specPath || !mainManifestPath || !wasmPath || !outputPath) {
  throw new Error("expected side specification, main manifest, side WebAssembly and output paths");
}
const spec = JSON.parse(await readFile(specPath, "utf8")) as SideSpecification;
const main = JSON.parse(await readFile(mainManifestPath, "utf8")) as MainManifest;
failUnless(main.schemaVersion === 1, "main development manifest has an incompatible schema");
failUnless(main.profile === "dynamic" || main.profile === "development", "side modules require a dynamic or development main bundle");
failUnless(main.id && typeof main.id === "string", "main development manifest has no identity");
failUnless(main.runtimeAbi === spec.runtimeAbi, "main and side runtime ABIs differ");
failUnless(main.leanVersion === spec.leanVersion && main.leanRevision === spec.leanRevision, "main and side Lean versions differ");
failUnless(main.emscriptenVersion === spec.emscriptenVersion, "main and side Emscripten versions differ");
failUnless(main.target === spec.target && main.wordBits === spec.wordBits, "main and side WebAssembly targets differ");
failUnless(main.useGmp === false, "main runtime does not use the supported module object layout");
if (main.profile === "development") {
  failUnless(main.checksOleanRevision === true, "development compiler does not check loaded-module revisions");
}
failUnless(main.features?.threads === true && main.features.exceptions === "wasm", "main and side runtime feature profiles differ");
failUnless(typeof main.sha256?.wasm === "string" && /^[0-9a-f]{64}$/.test(main.sha256.wasm), "main manifest has no valid WebAssembly digest");
const wasm = await readFile(wasmPath);
const sha256 = createHash("sha256").update(wasm).digest("hex");
await writeFile(outputPath, JSON.stringify({
  ...spec,
  file: basename(spec.file),
  bytes: wasm.byteLength,
  sha256,
  main: {
    id: main.id,
    wasmSha256: main.sha256.wasm,
  },
}) + "\n");
