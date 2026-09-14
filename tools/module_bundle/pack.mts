import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { basename } from "node:path";

interface Input {
  readonly revision: string;
  readonly files: readonly { readonly source: string; readonly path: string }[];
}

const [specPath, output, manifestPath] = process.argv.slice(2);
if (!specPath || !output || !manifestPath) throw new Error("expected specification, package and manifest paths");
const spec = JSON.parse(await readFile(specPath, "utf8")) as Input;
if (!/^[a-f0-9]{40}$/.test(spec.revision)) throw new Error("module package requires an exact Lean revision");
const entries: { path: string; offset: number; size: number }[] = [];
const contents: Buffer[] = [];
const paths = new Set<string>();
let offset = 0;
for (const file of [...spec.files].sort((a, b) => a.path.localeCompare(b.path, "en"))) {
  if (!/^(?:[A-Za-z_][A-Za-z0-9_]*\/)*[A-Za-z_][A-Za-z0-9_]*\.(?:olean|ir)$/.test(file.path)) {
    throw new Error(`invalid module path: ${file.path}`);
  }
  if (paths.has(file.path)) throw new Error(`duplicate module path: ${file.path}`);
  paths.add(file.path);
  const bytes = await readFile(file.source);
  if (bytes.byteLength < 84 || bytes.subarray(0, 5).toString() !== "olean" || bytes[5] !== 2 || bytes[6] !== 0) {
    throw new Error(`module has an unsupported serialized layout: ${file.path}`);
  }
  if (bytes.subarray(40, 80).toString() !== spec.revision) {
    throw new Error(`serialized module revision mismatch: ${file.path}`);
  }
  entries.push({ path: file.path, offset, size: bytes.byteLength });
  contents.push(bytes);
  offset += bytes.byteLength;
}
for (const path of paths) {
  const paired = path.endsWith(".olean") ? path.slice(0, -6) + ".ir" : path.slice(0, -3) + ".olean";
  if (!paths.has(paired)) throw new Error(`missing paired module data: ${paired}`);
}
const header = Buffer.from(JSON.stringify({ schemaVersion: 1, revision: spec.revision, wordBits: 32, useGmp: false, files: entries }));
const length = Buffer.alloc(4);
length.writeUInt32LE(header.byteLength);
const raw = Buffer.concat([length, header, ...contents]);
const packed = gzipSync(raw, { level: 9 });
await writeFile(output, packed);
await writeFile(manifestPath, JSON.stringify({
  schemaVersion: 1,
  revision: spec.revision,
  wordBits: 32,
  useGmp: false,
  file: basename(output),
  bytes: packed.byteLength,
  uncompressedBytes: raw.byteLength,
  sha256: createHash("sha256").update(packed).digest("hex"),
  modules: entries.filter(entry => entry.path.endsWith(".olean")).length,
}) + "\n");
