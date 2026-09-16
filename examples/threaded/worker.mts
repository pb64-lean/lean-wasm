import { createBrokeredWorkerConstructor } from "../../runtime/worker-broker.mjs";
import { loadLeanWasm } from "../../runtime/loader.mjs";

const loaded = await loadLeanWasm(new URL("./threads_wasm.manifest.json", import.meta.url), {
  moduleOptions: { pthreadWorkerConstructor: createBrokeredWorkerConstructor(globalThis) },
});
try {
  if (!loaded.runtime.sharedMemory) throw new Error("threaded runtime did not allocate shared memory");
  const first = loaded.runtime.invokeText("1000");
  const second = loaded.runtime.invokeText("100");
  loaded.runtime.dispose();
  globalThis.postMessage({ first, second, closed: loaded.runtime.closed });
} catch (error) {
  loaded.runtime.dispose();
  globalThis.postMessage({ error: String(error) });
}
