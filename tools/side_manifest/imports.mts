import { readFile, writeFile } from "node:fs/promises";

const [wasmPath, symbolsPath, exportsPath] = process.argv.slice(2);
if (!wasmPath || !symbolsPath || !exportsPath) {
  throw new Error("expected side WebAssembly, symbol output and export output paths");
}

const module = new WebAssembly.Module(await readFile(wasmPath));
const ownExports = new Set(WebAssembly.Module.exports(module).map(entry => entry.name));
const symbols = [...new Set(WebAssembly.Module.imports(module)
  .filter(entry => (entry.module === "env" && entry.kind === "function") ||
    ((entry.module === "GOT.mem" || entry.module === "GOT.func") && !ownExports.has(entry.name)))
  .map(entry => entry.name)
  .filter(symbol => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(symbol)))].sort();
if (symbols.length === 0) throw new Error("linked side module has no named imports; its dynamic ABI could not be derived");
await Promise.all([
  writeFile(symbolsPath, `${symbols.join("\n")}\n`),
  writeFile(exportsPath, `${JSON.stringify(symbols.map(symbol => `_${symbol}`))}\n`),
]);
