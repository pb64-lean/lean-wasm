import { DevelopmentCompilerClient } from "../../runtime/development.mjs";

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`missing #${id}`);
  return value as T;
}

const source = element<HTMLTextAreaElement>("source");
const compile = element<HTMLButtonElement>("compile");
const reset = element<HTMLButtonElement>("reset");
const clear = element<HTMLButtonElement>("clear");
const mode = element<HTMLSelectElement>("mode");
const session = element<HTMLInputElement>("session");
const stop = element<HTMLButtonElement>("stop");
const status = element("status");
const output = element("diagnostics");
let client: DevelopmentCompilerClient | undefined;
let generation = 0;

async function start(): Promise<void> {
  const version = ++generation;
  status.textContent = "Loading compiler and module data…";
  compile.disabled = true;
  clear.disabled = true;
  reset.disabled = true;
  stop.disabled = true;
  try {
    const worker = new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" });
    const libraries = new URLSearchParams(location.search).get("libraries");
    const modules = libraries === "full"
      ? ["init_modules", "std_modules", "lean_modules"] : ["init_modules"];
    const moduleManifestUrls = modules.map(name => new URL(`../../lean/LeanWasm/Development/${name}.json`, import.meta.url).href);
    if (libraries === "user") moduleManifestUrls.push(new URL("./user_modules.json", import.meta.url).href);
    const loaded = await DevelopmentCompilerClient.create(worker, {
      compilerManifestUrl: new URL("../../lean/LeanWasm/Development/compiler_wasm.manifest.json", import.meta.url).href,
      moduleManifestUrls,
      deadlineMs: 120000,
    });
    if (version !== generation) { loaded.dispose(); return; }
    client = loaded;
    status.textContent = "Ready";
    compile.disabled = false;
    clear.disabled = false;
    reset.disabled = false;
    stop.disabled = false;
  } catch (error) {
    if (version !== generation) return;
    status.textContent = "Compiler unavailable";
    output.textContent = error instanceof Error ? error.message : String(error);
    reset.disabled = false;
  }
}

compile.addEventListener("click", () => {
  if (!client) return;
  const version = generation;
  const active = client;
  compile.disabled = true;
  clear.disabled = true;
  reset.disabled = true;
  status.textContent = "Checking…";
  output.textContent = "";
  const request = { source: source.value, fileName: "Main.lean", deadlineMs: 120000 };
  const response = mode.value === "session"
    ? active.execute({ ...request, session: session.value }) : active.compile(request);
  void response.then(result => {
    if (version !== generation) return;
    status.textContent = result.accepted ? "Accepted" : "Rejected";
    output.textContent = result.diagnostics.map(d => `${d.severity} ${d.line}:${d.column + 1}\n${d.message}`).join("\n\n") || result.error;
    status.dataset.revision = String(result.revision);
    status.dataset.environments = String(result.cachedEnvironments);
  }).catch(error => {
    if (version !== generation) return;
    status.textContent = "Compiler stopped";
    output.textContent = error instanceof Error ? error.message : String(error);
  }).finally(() => {
    if (version !== generation) return;
    compile.disabled = active.closed;
    clear.disabled = active.closed;
    reset.disabled = false;
    stop.disabled = active.closed;
    if (active.closed) client = undefined;
  });
});

clear.addEventListener("click", () => {
  if (!client) return;
  const version = generation;
  const active = client;
  compile.disabled = true;
  clear.disabled = true;
  reset.disabled = true;
  void active.reset().then(() => {
    if (version !== generation) return;
    status.textContent = "Ready";
    output.textContent = "";
  }).catch(error => {
    if (version !== generation) return;
    status.textContent = "Compiler stopped";
    output.textContent = error instanceof Error ? error.message : String(error);
  }).finally(() => {
    if (version !== generation) return;
    compile.disabled = active.closed;
    clear.disabled = active.closed;
    reset.disabled = false;
  });
});

stop.addEventListener("click", async () => {
  const version = ++generation;
  const closing = client?.dispose();
  client = undefined;
  status.textContent = "Stopping…";
  compile.disabled = true;
  clear.disabled = true;
  reset.disabled = false;
  stop.disabled = true;
  await closing;
  if (version === generation) status.textContent = "Stopped";
});

reset.addEventListener("click", async () => {
  reset.disabled = true;
  await client?.dispose();
  client = undefined;
  output.textContent = "";
  void start();
});

window.addEventListener("pagehide", () => client?.dispose(), { once: true });
void start();
