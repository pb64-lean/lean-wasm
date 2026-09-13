import {
  installRuntimeWorker,
  loadLeanWasm,
  ResourceScope,
  workerGlobalTransport,
} from "../../runtime/index.mjs";
import type { WorkerGlobalEndpoint } from "../../runtime/index.mjs";

const WORKER_STATUS_PROTOCOL = "lean-wasm.counter/worker-status/1" as const;
const endpoint = globalThis as unknown as WorkerGlobalEndpoint;
const scope = new ResourceScope();

interface WorkerInitialization {
  readonly manifest: Record<string, unknown>;
  readonly baseUrl: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function waitForInitialization(): Promise<WorkerInitialization> {
  return new Promise((resolve, reject) => {
    const receive = (event: MessageEvent<unknown>): void => {
      if (!object(event.data) || event.data.protocol !== WORKER_STATUS_PROTOCOL) return;
      endpoint.removeEventListener("message", receive);
      if (event.data.kind !== "initialize" || !object(event.data.manifest) ||
          typeof event.data.baseUrl !== "string") {
        reject(new Error("runtime worker received an invalid initialization message"));
        return;
      }
      try {
        const baseUrl = new URL(event.data.baseUrl);
        resolve({ manifest: event.data.manifest, baseUrl: baseUrl.href });
      } catch (error) {
        reject(new Error("runtime worker received an invalid manifest base URL", { cause: error }));
      }
    };
    endpoint.addEventListener("message", receive);
  });
}

try {
  const initialization = await waitForInitialization();
  const loaded = await loadLeanWasm(initialization.manifest, {
    baseUrl: initialization.baseUrl,
    expected: { profile: "application", threads: false },
    signal: scope.signal,
  });
  const glueSha256 = loaded.manifest.sha256?.glue;
  const wasmSha256 = loaded.manifest.sha256?.wasm;
  if (glueSha256 === undefined || wasmSha256 === undefined) throw new Error("application manifest has no bundle digests");
  installRuntimeWorker(scope, workerGlobalTransport(endpoint), loaded.runtime);
  endpoint.postMessage({
    protocol: WORKER_STATUS_PROTOCOL,
    kind: "ready",
    manifestId: loaded.manifest.id,
    glueSha256,
    wasmSha256,
    memoryBytes: loaded.runtime.memoryByteLength,
  });
} catch (error) {
  await scope.dispose(error).catch(() => undefined);
  throw error;
}
