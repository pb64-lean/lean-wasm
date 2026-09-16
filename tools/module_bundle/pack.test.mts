import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { decodeDevelopmentModulePack, prepareDevelopmentModulePacks } from "../../runtime/development.mjs";
import type { EmscriptenLeanWasmModule } from "../../runtime/loader.mjs";

const execute = promisify(execFile);
const revision = "293d5d0c0c3f3dded4688b3ccd6a33939ac5102b";
const suffixes = [".olean", ".olean.server", ".olean.private", ".ir.sig", ".ir"];
const command = fileURLToPath(new URL("./pack.mjs", import.meta.url));

async function fixture(directory: string) {
  const files: { source: string; path: string }[] = [];
  const contents = new Map<string, Uint8Array>();
  for (const module of ["使用者/數值", "Example"]) {
    for (const suffix of suffixes) {
      const path = module + suffix;
      const bytes = Buffer.alloc(84 + Buffer.byteLength(path));
      bytes.write("olean");
      bytes[5] = 2;
      bytes.write("4.34.0", 7);
      bytes.write(revision, 40);
      bytes.write(path, 84);
      const source = join(directory, `artifact-${files.length}`);
      await writeFile(source, bytes);
      files.push({source, path});
      contents.set(path, bytes);
    }
  }
  return {files, contents};
}

test("module pack CLI preserves all five artifacts through browser mounting", async t => {
  const directory = await mkdtemp(join(tmpdir(), "lean-wasm-module-pack-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const {files, contents} = await fixture(directory);
  const spec = join(directory, "input.json");
  const output = join(directory, "modules.gz");
  const manifestPath = join(directory, "modules.json");
  await writeFile(spec, JSON.stringify({revision, files}));
  await execute(process.execPath, [command, spec, output, manifestPath]);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.modules, 2);
  const pack = await decodeDevelopmentModulePack(manifest, Uint8Array.from(await readFile(output)), {expectedRevision: revision});
  assert.equal(pack.files.length, 10);
  const writes = new Map<string, Uint8Array>();
  await prepareDevelopmentModulePacks([pack])({FS: {
    mkdirTree() {},
    writeFile(path: string, bytes: Uint8Array) { writes.set(path, bytes); },
  }} as unknown as EmscriptenLeanWasmModule);
  for (const [path, bytes] of contents) {
    assert.deepEqual(writes.get(`/lean/lib/lean/${path}`), Uint8Array.from(bytes), path);
  }
});

test("module pack CLI rejects incomplete modules and mismatched sidecar revisions", async t => {
  const directory = await mkdtemp(join(tmpdir(), "lean-wasm-module-pack-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const {files} = await fixture(directory);
  const spec = join(directory, "input.json");
  const args = [command, spec, join(directory, "modules.gz"), join(directory, "modules.json")];
  for (const suffix of suffixes) {
    const path = `Example${suffix}`;
    await writeFile(spec, JSON.stringify({revision, files: files.filter(file => file.path !== path)}));
    await assert.rejects(execute(process.execPath, args), error =>
      String((error as {stderr: string}).stderr).includes(`missing module artifact: ${path}`), path);
  }
  const sidecar = files.find(file => file.path === "Example.ir.sig")!;
  const bytes = await readFile(sidecar.source);
  bytes.write("b".repeat(40), 40);
  await writeFile(sidecar.source, bytes);
  await writeFile(spec, JSON.stringify({revision, files}));
  await assert.rejects(execute(process.execPath, args), /serialized module revision mismatch: Example.ir.sig/);
});

test("cached packages verify provenance and all content before restoring importable artifacts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "lean-wasm-module-cache-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const {files, contents} = await fixture(directory);
  const spec = join(directory, "input.json");
  const producer = join(directory, "producer.json");
  const restored = join(directory, "restored.json");
  await writeFile(spec, JSON.stringify({revision, files}));
  await execute(process.execPath, [command, "--cache-index", spec, producer]);
  const manifest = JSON.parse(await readFile(producer, "utf8"));
  const outputs = files.map(file => ({...file, destination: join(directory, "restored", file.path)}));
  await writeFile(spec, JSON.stringify({revision, files: outputs, manifest: producer}));
  for (const incompatible of [{wordBits: 64}, {useGmp: true}, {revision: "0".repeat(40)}]) {
    await writeFile(producer, JSON.stringify({...manifest, ...incompatible}));
    await assert.rejects(execute(process.execPath, [command, "--cache-import", spec, restored]), /provenance/);
  }
  await writeFile(producer, JSON.stringify(manifest));
  const original = await readFile(files[0]!.source);
  const modified = Buffer.from(original);
  modified[modified.length - 1]! ^= 1;
  await writeFile(files[0]!.source, modified);
  await assert.rejects(execute(process.execPath, [command, "--cache-import", spec, restored]), /content does not match/);
  await assert.rejects(readFile(outputs[0]!.destination), /ENOENT/);
  await writeFile(files[0]!.source, original);
  await execute(process.execPath, [command, "--cache-import", spec, restored]);
  for (const file of outputs) assert.deepEqual(Uint8Array.from(await readFile(file.destination)), Uint8Array.from(contents.get(file.path)!));
  assert.deepEqual(JSON.parse(await readFile(restored, "utf8")), manifest);
});

test("legacy artifacts require compiled legacy metadata rather than absent modern sidecars", async t => {
  const directory = await mkdtemp(join(tmpdir(), "lean-wasm-legacy-pack-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const {files} = await fixture(directory);
  for (const file of files) if (file.path.startsWith("Example.") && !file.path.endsWith(".olean")) await writeFile(file.source, new Uint8Array());
  const spec = join(directory, "input.json");
  const output = join(directory, "modules.gz");
  const manifestPath = join(directory, "modules.json");
  await writeFile(spec, JSON.stringify({revision, files}));
  await assert.rejects(execute(process.execPath, [command, spec, output, manifestPath]), /disagree with compiled legacy\/module metadata/);
  const metadata = join(directory, "metadata.json");
  await writeFile(metadata, JSON.stringify(["Example"]));
  await writeFile(spec, JSON.stringify({revision, files, metadata}));
  await execute(process.execPath, [command, spec, output, manifestPath]);
  const pack = await decodeDevelopmentModulePack(JSON.parse(await readFile(manifestPath, "utf8")), Uint8Array.from(await readFile(output)));
  const paths: string[] = [];
  pack.mount({FS: {mkdirTree() {}, writeFile(path: string) { paths.push(path); }}} as unknown as EmscriptenLeanWasmModule);
  assert.ok(paths.includes("/lean/lib/lean/Example.olean"));
  assert.equal(paths.some(path => path.startsWith("/lean/lib/lean/Example.") && !path.endsWith(".olean")), false);
});
