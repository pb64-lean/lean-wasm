import {
  BrowserEffectProvider,
  browserWorkerTransport,
  createBrowserCapabilities,
  loadLeanWasmManifest,
  ResourceScope,
  WorkerClient,
} from "../../runtime/index.mjs";

interface CounterModel {
  readonly count: string;
  readonly step: string;
}

interface CounterView {
  readonly countText: string;
  readonly summary: string;
  readonly canReset: boolean;
}

interface CounterSuccess {
  readonly ok: true;
  readonly protocolVersion: 1;
  readonly model: CounterModel;
  readonly view: CounterView;
}

interface CounterFailure {
  readonly ok: false;
  readonly protocolVersion: 1;
  readonly error: string;
}

interface WorkerReady {
  readonly manifestId: string;
  readonly glueSha256: string;
  readonly wasmSha256: string;
  readonly memoryBytes: number;
}

interface WorkerInitialization {
  readonly protocol: typeof workerStatusProtocol;
  readonly kind: "initialize";
  readonly manifest: unknown;
  readonly baseUrl: string;
}

interface ClockSuccess {
  readonly ok: true;
  readonly protocolVersion: 1;
  readonly requestId: "1";
  readonly nanoseconds: string;
}

interface DomHandleSuccess {
  readonly ok: true;
  readonly protocolVersion: 1;
  readonly requestId: "2";
  readonly handle: { readonly slot: number; readonly generation: number };
}

interface UnitSuccess {
  readonly ok: true;
  readonly protocolVersion: 1;
  readonly requestId: "3";
}

type CounterResponse = CounterSuccess | CounterFailure;

const initializationOperation = "lean-wasm.counter.v1/initialize";
const conformanceOperation = "lean-wasm.v1/conformance";
const clockRequestOperation = "lean-wasm.counter.v1/clock-request";
const clockCompletionOperation = "lean-wasm.counter.v1/clock-completion";
const domQueryRequestOperation = "lean-wasm.counter.v1/dom-query-request";
const domQueryCompletionOperation = "lean-wasm.counter.v1/dom-query-completion";
const domMutationRequestOperation = "lean-wasm.counter.v1/dom-mutation-request";
const domMutationCompletionOperation = "lean-wasm.counter.v1/dom-mutation-completion";
const workerStatusProtocol = "lean-wasm.counter/worker-status/1";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const required = <ElementType extends HTMLElement>(id: string): ElementType => {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`missing required element #${id}`);
  return element as ElementType;
};

const application = required<HTMLElement>("application");
const runtimeStatus = required<HTMLElement>("runtime-status");
const count = required<HTMLOutputElement>("count");
const summary = required<HTMLElement>("summary");
const step = required<HTMLInputElement>("step");
const increment = required<HTMLButtonElement>("increment");
const decrement = required<HTMLButtonElement>("decrement");
const reset = required<HTMLButtonElement>("reset");
const errorOutput = required<HTMLElement>("application-error");
const trace = required<HTMLOListElement>("trace");
const scope = new ResourceScope();

let model: CounterModel | undefined;
let transitionQueue = Promise.resolve();

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseResponse(text: string): CounterResponse {
  const value: unknown = JSON.parse(text);
  if (!object(value) || typeof value.ok !== "boolean" || value.protocolVersion !== 1) {
    throw new Error("Lean returned an invalid counter response");
  }
  if (!value.ok) {
    if (typeof value.error !== "string") throw new Error("Lean returned an invalid counter error");
    return { ok: false, protocolVersion: 1, error: value.error };
  }
  if (!object(value.model) || !object(value.view) ||
      typeof value.model.count !== "string" || typeof value.model.step !== "string" ||
      typeof value.view.countText !== "string" || typeof value.view.summary !== "string" ||
      typeof value.view.canReset !== "boolean") {
    throw new Error("Lean returned an invalid counter state");
  }
  return {
    ok: true,
    protocolVersion: 1,
    model: { count: value.model.count, step: value.model.step },
    view: {
      countText: value.view.countText,
      summary: value.view.summary,
      canReset: value.view.canReset,
    },
  };
}

function parseClockResponse(text: string): ClockSuccess | CounterFailure {
  const value: unknown = JSON.parse(text);
  if (!object(value) || typeof value.ok !== "boolean" || value.protocolVersion !== 1) {
    throw new Error("Lean returned an invalid host-clock response");
  }
  if (!value.ok) {
    if (typeof value.error !== "string") throw new Error("Lean returned an invalid host-clock error");
    return { ok: false, protocolVersion: 1, error: value.error };
  }
  if (value.requestId !== "1" || typeof value.nanoseconds !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(value.nanoseconds) || BigInt(value.nanoseconds) > ((1n << 64n) - 1n)) {
    throw new Error("Lean returned an invalid host-clock observation");
  }
  return { ok: true, protocolVersion: 1, requestId: "1", nanoseconds: value.nanoseconds };
}

function parseDomHandleResponse(text: string): DomHandleSuccess | CounterFailure {
  const value: unknown = JSON.parse(text);
  if (!object(value) || typeof value.ok !== "boolean" || value.protocolVersion !== 1) {
    throw new Error("Lean returned an invalid DOM handle response");
  }
  if (!value.ok) {
    if (typeof value.error !== "string") throw new Error("Lean returned an invalid DOM query error");
    return { ok: false, protocolVersion: 1, error: value.error };
  }
  if (value.requestId !== "2" || !object(value.handle) ||
      !Number.isInteger(value.handle.slot) || (value.handle.slot as number) < 0 ||
      (value.handle.slot as number) > 0xffffffff ||
      !Number.isInteger(value.handle.generation) || (value.handle.generation as number) < 0 ||
      (value.handle.generation as number) > 0xffffffff) {
    throw new Error("Lean returned an invalid DOM handle");
  }
  return {
    ok: true,
    protocolVersion: 1,
    requestId: "2",
    handle: { slot: value.handle.slot as number, generation: value.handle.generation as number },
  };
}

function parseUnitResponse(text: string): UnitSuccess | CounterFailure {
  const value: unknown = JSON.parse(text);
  if (!object(value) || typeof value.ok !== "boolean" || value.protocolVersion !== 1) {
    throw new Error("Lean returned an invalid DOM mutation response");
  }
  if (!value.ok) {
    if (typeof value.error !== "string") throw new Error("Lean returned an invalid DOM mutation error");
    return { ok: false, protocolVersion: 1, error: value.error };
  }
  if (value.requestId !== "3") throw new Error("Lean returned an invalid DOM mutation request ID");
  return { ok: true, protocolVersion: 1, requestId: "3" };
}

function waitForWorker(worker: Worker): Promise<WorkerReady> {
  return new Promise<WorkerReady>((resolve, reject) => {
    const cleanup = (): void => {
      worker.removeEventListener("message", receive);
      worker.removeEventListener("error", fail);
      scope.signal.removeEventListener("abort", abort);
    };
    const receive = (event: MessageEvent<unknown>): void => {
      if (!object(event.data) || event.data.protocol !== workerStatusProtocol) return;
      if (event.data.kind !== "ready" || typeof event.data.manifestId !== "string" ||
          typeof event.data.glueSha256 !== "string" || !/^[0-9a-f]{64}$/.test(event.data.glueSha256) ||
          typeof event.data.wasmSha256 !== "string" || !/^[0-9a-f]{64}$/.test(event.data.wasmSha256) ||
          !Number.isSafeInteger(event.data.memoryBytes) || (event.data.memoryBytes as number) <= 0) {
        cleanup();
        reject(new Error("runtime worker returned an invalid ready message"));
        return;
      }
      cleanup();
      resolve({
        manifestId: event.data.manifestId,
        glueSha256: event.data.glueSha256,
        wasmSha256: event.data.wasmSha256,
        memoryBytes: event.data.memoryBytes as number,
      });
    };
    const fail = (event: ErrorEvent): void => {
      cleanup();
      reject(event.error ?? new Error(event.message || "runtime worker failed to load"));
    };
    const abort = (): void => {
      cleanup();
      reject(scope.signal.reason ?? new DOMException("runtime worker was disposed", "AbortError"));
    };
    worker.addEventListener("message", receive);
    worker.addEventListener("error", fail);
    scope.signal.addEventListener("abort", abort, { once: true });
  });
}

function record(message: string): void {
  if (trace.firstElementChild?.textContent === "Waiting for runtime") trace.replaceChildren();
  const item = document.createElement("li");
  item.textContent = message;
  trace.prepend(item);
  while (trace.childElementCount > 6) trace.lastElementChild?.remove();
}

function render(response: CounterSuccess, command: string): void {
  model = Object.freeze({ ...response.model });
  count.value = response.view.countText;
  count.textContent = response.view.countText;
  summary.textContent = response.view.summary;
  step.value = response.model.step;
  reset.disabled = !response.view.canReset;
  errorOutput.hidden = true;
  application.dataset.count = response.model.count;
  application.dataset.step = response.model.step;
  record(`${command} → ${response.view.summary}`);
}

function showRejected(command: string, error: unknown): void {
  if (!scope.active) return;
  errorOutput.textContent = error instanceof Error ? error.message : String(error);
  errorOutput.hidden = false;
  record(`rejected ${command}`);
}

globalThis.addEventListener("pagehide", event => {
  if (!event.persisted) {
    void scope.dispose(new DOMException("page was hidden", "AbortError")).catch(() => undefined);
  }
});

try {
  const manifestUrl = new URL("./counter_wasm.manifest.json", import.meta.url);
  // Resolve policy and artifact identity once. Passing this validated value into the worker keeps
  // the main-thread capability allowlist and worker bundle on one deployment during rolling updates.
  const loadedManifest = await loadLeanWasmManifest(manifestUrl, {
    expected: { profile: "application", threads: false },
    signal: scope.signal,
  });
  const manifest = loadedManifest.manifest;
  if (manifest.sha256 === undefined) throw new Error("application manifest has no bundle digests");

  const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
    type: "module",
    name: "lean-wasm-counter-runtime",
  });
  const unregisterWorker = scope.defer(() => worker.terminate());
  const readyPromise = waitForWorker(worker);
  const initialization: WorkerInitialization = {
    protocol: workerStatusProtocol,
    kind: "initialize",
    manifest,
    baseUrl: (loadedManifest.baseUrl ?? manifestUrl).href,
  };
  worker.postMessage(initialization);
  const ready = await readyPromise;
  const client = WorkerClient.scoped(scope, browserWorkerTransport(worker), { ownWorker: true });
  unregisterWorker();
  const invokeText = async (input: string): Promise<string> =>
    decoder.decode(await client.call("invoke", encoder.encode(input), { signal: scope.signal }));

  const conformanceText = await invokeText(conformanceOperation);
  if (ready.manifestId !== manifest.id) {
    throw new Error(`runtime worker loaded ${ready.manifestId}, expected ${manifest.id}`);
  }
  if (ready.glueSha256 !== manifest.sha256?.glue) {
    throw new Error("runtime worker and main page loaded different Emscripten glue artifacts");
  }
  if (ready.wasmSha256 !== manifest.sha256?.wasm) {
    throw new Error("runtime worker and main page loaded different WebAssembly artifacts");
  }

  const conformance: unknown = JSON.parse(conformanceText);
  if (!object(conformance) || conformance.passed !== true || !object(conformance.usize) ||
      conformance.usize.bits !== 32 || conformance.stdHashMapValue !== 32 ||
      conformance.leanJsonRoundTrip !== true || conformance.exceptionCatchResult !== 21) {
    throw new Error("the compiled Lean runtime failed its browser conformance checks");
  }

  const provider = scope.use(new BrowserEffectProvider(createBrowserCapabilities(), {
    allowedCapabilities: manifest.capabilities,
  }));
  const effectScope = provider.openScope();
  const hostRequest = await invokeText(
    `${clockRequestOperation}|${effectScope.slot}|${effectScope.generation}`,
  );
  const hostCompletion = await provider.handleJson(hostRequest);
  const clock = parseClockResponse(
    await invokeText(`${clockCompletionOperation}|${hostCompletion}`),
  );
  if (!clock.ok) throw new Error(clock.error);

  const domQuery = await provider.handleJson(await invokeText(
    `${domQueryRequestOperation}|${effectScope.slot}|${effectScope.generation}`,
  ));
  const domHandle = parseDomHandleResponse(
    await invokeText(`${domQueryCompletionOperation}|${domQuery}`),
  );
  if (!domHandle.ok) throw new Error(domHandle.error);
  const domMutation = await provider.handleJson(await invokeText(
    `${domMutationRequestOperation}|${effectScope.slot}|${effectScope.generation}|` +
      `${domHandle.handle.slot}|${domHandle.handle.generation}`,
  ));
  const domMutationResult = parseUnitResponse(
    await invokeText(`${domMutationCompletionOperation}|${domMutation}`),
  );
  if (!domMutationResult.ok) throw new Error(domMutationResult.error);

  const initial = parseResponse(await invokeText(initializationOperation));
  if (!initial.ok) throw new Error(initial.error);
  render(initial, "initialize");

  const enqueue = (command: string): void => {
    transitionQueue = transitionQueue.then(async () => {
      if (model === undefined) throw new Error("counter was used before Lean initialized it");
      const input = `${model.count}|${model.step}|${command}`;
      const response = parseResponse(await invokeText(input));
      if (!response.ok) throw new Error(response.error);
      render(response, command);
    }).catch(error => showRejected(command, error));
  };

  increment.addEventListener("click", () => enqueue("increment"));
  decrement.addEventListener("click", () => enqueue("decrement"));
  reset.addEventListener("click", () => enqueue("reset"));
  step.addEventListener("change", () => enqueue(`step=${step.value}`));

  required("lean-version").textContent = manifest.leanVersion;
  required("target").textContent = `${manifest.target} / ${manifest.wordBits}-bit`;
  required("memory").textContent = `${Math.round(ready.memoryBytes / 1048576)} MiB`;
  required("threads").textContent = manifest.features.threads ? "shared" : "single-threaded";
  required("conformance").textContent = "passed";
  required("modules").textContent = String(manifest.modules.length);
  required("revision").textContent = manifest.leanRevision.slice(0, 12);
  runtimeStatus.textContent = "Lean runtime ready";
  runtimeStatus.parentElement?.classList.add("ready");
  application.setAttribute("aria-busy", "false");
  application.dataset.ready = "true";
  application.dataset.runtime = "worker";
  application.dataset.hostEffect = "true";
  increment.disabled = false;
  decrement.disabled = false;
  step.disabled = false;
  record("runtime initialized in worker");
} catch (error) {
  await scope.dispose(error).catch(() => undefined);
  runtimeStatus.textContent = `Runtime failed: ${error instanceof Error ? error.message : String(error)}`;
  runtimeStatus.parentElement?.classList.add("failed");
  application.setAttribute("aria-busy", "false");
  application.dataset.ready = "false";
  throw error;
}
