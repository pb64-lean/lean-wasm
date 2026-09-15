import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

test("real Lean application shutdown handles pending frames, rejected startup, and an infinite computation", {timeout: 120000}, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url));
  const tools = await browserTools();
  try {
    for (const engine of [tools.chromium, tools.firefox, tools.webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
        await page.goto(server.origin + "/examples/conformance/async-timer.html");
        const results = await page.evaluate(async () => {
          const {BrowserEffectProvider, connectLeanApplicationWorker} = await import("../../runtime/index.mjs");
          const results: unknown[] = [];
          for (const mode of ["pending", "rejected", "hang"] as const) {
            const worker = new Worker("./application-worker.mjs", {type: "module"});
            const entered = new Promise<void>(resolve => worker.addEventListener("message", event => {
              if (event.data?.kind === "entering-hang") resolve();
            }));
            let terminated = 0;
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => { terminated++; terminate(); };
            const loaded = await connectLeanApplicationWorker(worker, new URL("./application_wasm.manifest.json", location.href), {shutdownDeadlineMs: 100});
            const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
            const frames: unknown[] = [];
            const errors: string[] = [];
            const client = loaded.createClient(provider, {onFrame: frame => frames.push(frame.view), onError: error => errors.push(String(error))});
            let result: unknown;
            if (mode === "rejected") {
              const failure = await client.initialize(true).then(() => "accepted", error => error.message);
              await Promise.all([client.dispose(), loaded.dispose()]);
              result = {mode, failure, frames};
            } else {
              await client.initialize(false);
              await client.dispatch("increment");
              const pending = client.dispatch(mode === "hang" ? "hang" : "increment")
                .then(() => "accepted", error => error.code);
              if (mode === "hang") await entered;
              const start = performance.now();
              if (mode === "pending") await Promise.all([client.dispose(), loaded.dispose()]);
              else await loaded.dispose();
              const failure = await pending;
              await client.dispose().catch(error => { if (mode !== "hang" || error.code !== "closed") throw error; });
              result = {mode, failure, frames, bounded: performance.now() - start < 3000};
            }
            await provider.dispose();
            results.push({...result as object, terminated, disposed: client.disposed, errors});
          }
          return results;
        });
        assert.deepEqual(results, [
          {mode: "pending", failure: "disposed", frames: [0, 1], bounded: true, terminated: 1, disposed: true, errors: []},
          {mode: "rejected", failure: "application: requested initialization failure", frames: [], terminated: 1, disposed: true, errors: []},
          {mode: "hang", failure: "closed", frames: [0, 1], bounded: true, terminated: 1, disposed: true, errors: []},
        ]);
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});
