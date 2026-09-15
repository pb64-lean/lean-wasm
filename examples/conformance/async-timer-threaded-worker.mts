import { loadLeanWasm } from "../../runtime/loader.mjs";

const delay = (milliseconds: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

const loaded = await loadLeanWasm(new URL("./async_timer_threaded_wasm.manifest.json", import.meta.url));
try {
  const invoke = (input: string): string => loaded.runtime.invokeText(input);
  const waitFor = async (operation: string, expected: string): Promise<void> => {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      if (invoke(operation) === expected) return;
      await delay(1);
    }
    throw new Error(`${operation} did not become ${expected}`);
  };

  const sleepStart = invoke("sleep:200");
  const sleepImmediate = invoke("sleep-status");
  await delay(10);
  const sleepEarly = invoke("sleep-status");
  await waitFor("sleep-status", "completed");

  const cancellableStart = invoke("cancellable:2147483648");
  await waitFor("cancellable-status", "pending");
  await delay(10);
  const cancellableEarly = invoke("cancellable-status");
  const stopped = invoke("stop");
  await waitFor("cancellable-status", "cancelled");

  const intervalStart = invoke("interval");
  await waitFor("interval-status", "completed:3");
  await delay(30);
  const intervalDone = invoke("interval-status");

  loaded.runtime.dispose();
  globalThis.postMessage({
    sleepStart,
    sleepImmediate,
    sleepEarly,
    sleepDone: "completed",
    cancellableStart,
    cancellableEarly,
    stopped,
    cancellableDone: "cancelled",
    intervalStart,
    intervalDone,
    closed: loaded.runtime.closed,
  });
} catch (error) {
  loaded.runtime.dispose();
  globalThis.postMessage({ error: String(error) });
}
