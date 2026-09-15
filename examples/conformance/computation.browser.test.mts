import assert from "node:assert/strict";
import test from "node:test";
import {browserTools} from "../../testing/browser.mjs";
import {serveStatic} from "../../testing/static-server.mjs";

test("cancelling infinite Lean computations preserves the resident application in main and worker modes", {timeout: 120000}, async () => {
  const tools = await browserTools();
  const server = await serveStatic(new URL("../../", import.meta.url));
  try {
    for (const engine of [tools.chromium, tools.firefox, tools.webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(server.origin + "/examples/conformance/async-timer.html");
        const results = await page.evaluate(async () => {
          const {createWasmComputation, BrowserEffectProvider, LeanApplicationClient, connectLeanApplicationWorker, loadLeanWasm} = await import("../../runtime/index.mjs");
          const results = [];
          for (const mode of ["main", "worker"] as const) {
            let entered!: () => void;
            const running = new Promise<void>(resolve => {entered = resolve;});
            let stopped = 0;
            let created = 0;
            const executor = createWasmComputation(() => {
              created++;
              const worker = new Worker("./application-worker.mjs", {type: "module"});
              worker.addEventListener("message", event => {if (event.data?.kind === "entering-computation") entered();});
              const terminate = worker.terminate.bind(worker);
              worker.terminate = () => {stopped++; terminate();};
              return worker;
            }, new URL("./isolated_computation_wasm.manifest.json", location.href), {maxConcurrent: 1, maxQueued: 1});
            const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["computation:example.compute"], computations: new Map([["example.compute", executor]])});
            const frames: number[] = [];
            const errors: string[] = [];
            let finish!: () => void;
            const finished = new Promise<void>(resolve => {finish = resolve;});
            const options = {onFrame: (frame: {view: number}) => {frames.push(frame.view); if (frame.view === 7) finish();}, onError: (error: unknown) => errors.push(String(error))};
            let client: import("../../runtime/application-client.mjs").LeanApplicationClient<number>;
            let close: () => Promise<void>;
            if (mode === "main") {
              const loaded = await loadLeanWasm(new URL("./computation_application_wasm.manifest.json", location.href));
              client = new LeanApplicationClient({invokeBytes: bytes => loaded.runtime.invokeBytes(bytes)}, provider, options);
              close = async () => {await client.dispose(); loaded.runtime.dispose();};
            } else {
              const loaded = await connectLeanApplicationWorker(new Worker("./application-worker.mjs", {type: "module"}), new URL("./computation_application_wasm.manifest.json", location.href));
              client = loaded.createClient(provider, options);
              close = () => loaded.dispose();
            }
            await client.initialize(null);
            await client.dispatch("start");
            await running;
            const responsive = (await client.dispatch("increment")).view;
            await client.dispatch("cancel");
            const cancelledWorkers = stopped;
            await client.dispatch("quick");
            await finished;
            await close();
            await provider.dispose();
            executor.dispose();
            results.push({mode, responsive, frames, created, stopped, cancelledWorkers, errors});
          }
          return results;
        });
        for (const result of results) {
          assert.equal(result.responsive, 6, `${result.mode} resident state while CPU task is running`);
          assert.deepEqual(result.frames, [5, 5, 6, 6, 6, 7]);
          assert.equal(result.created, 2);
          assert.equal(result.cancelledWorkers, 1);
          assert.equal(result.stopped, 2);
          assert.deepEqual(result.errors, []);
        }
        assert.deepEqual(errors, []);
      } finally {await browser.close();}
    }
  } finally {await server.close();}
});
