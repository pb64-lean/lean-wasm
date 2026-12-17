import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

test("real Lean applications roll back invalid frames and shut down after rejected startup or blocked work", {timeout: 120000}, async () => {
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
          const {BrowserEffectProvider, connectLeanApplicationWorker, decodeHostRequest} = await import("../../runtime/index.mjs");
          const results: unknown[] = [];
          for (const mode of ["limits", "completion", "pending", "rejected", "hang"] as const) {
            const worker = new Worker("./application-worker.mjs", {type: "module"});
            const entered = new Promise<void>(resolve => worker.addEventListener("message", event => {
              if (event.data?.kind === "entering-hang") resolve();
            }));
            let terminated = 0;
            const terminate = worker.terminate.bind(worker);
            worker.terminate = () => { terminated++; terminate(); };
            const loaded = await connectLeanApplicationWorker(worker, new URL("./application_wasm.manifest.json", location.href), {shutdownDeadlineMs: 100});
            const provider = new BrowserEffectProvider({fetch: {async request({url}) {
              const headers = url.endsWith("/sparse-headers") ? new Array<[string, string]>(1)
                : url.endsWith("/oversized-headers") ? Array.from({length: 257}, (_, i) => [`x-${i}`, "ok"] as const)
                : [["x-large", "x".repeat(1048577)] as const];
              return {url, status: 200, statusText: "OK", responseType: "basic", headers, body: new Uint8Array()};
            }}}, mode === "completion" ? {
              allowedCapabilities: ["extension:large", "fetch"], maxTextScalars: 2097152, maxHeaders: 512,
              extensions: new Map([["large", () => "x".repeat(1048577)]]),
            } : {allowedCapabilities: []});
            const frames: unknown[] = [];
            const errors: string[] = [];
            let finish: (() => void) | undefined;
            const client = loaded.createClient(provider, {
              onFrame: frame => { frames.push(frame.view); if (!frame.effects.length) finish?.(); },
              onError: error => { errors.push(String(error)); finish?.(); },
            });
            let result: unknown;
            if (mode === "limits") {
              await client.initialize(false);
              for (const [message, reason] of [
                ["long-origin", "browser Fetch allowed origin exceeds"],
                ["empty-url", "browser Fetch URL has an invalid length"],
                ["many-headers", "browser Fetch request exceeds 256 headers"],
                ["large-read", "browser Fetch read limit"],
                ["long-key", "resource scope key has an invalid length"],
              ]) {
                const failure = await client.dispatch(message).then(() => undefined, error => error);
                if (failure?.code !== "remote" || !failure.message.startsWith("application: " + reason)) {
                  throw new Error(`Expected Lean to reject ${message}, got ${failure ?? "a frame"}`);
                }
              }
              const {revision} = await client.dispatch("increment");
              await Promise.all([client.dispose(), loaded.dispose()]);
              result = {mode, revision, frames};
            } else if (mode === "completion") {
              await client.initialize(false);
              const duplicates: string[] = [];
              for (const message of ["oversized-result", "oversized-headers", "oversized-header-value", "sparse-headers", "oversized-failure"]) {
                if (message === "oversized-failure") {
                  provider.handle = async request => ({version: 2, kind: "failure", requestId: decodeHostRequest(request).requestId,
                    error: {code: "network", message: "x".repeat(1048577)}});
                }
                const completed = new Promise<void>(resolve => { finish = resolve; });
                const {effects} = await client.dispatch(message);
                await completed;
                if (errors.length) throw new Error(`${message}: ${errors[0]}`);
                const duplicate = JSON.parse(await loaded.invokeText(JSON.stringify({
                  version: 2, kind: "completeLimit", session: client.session, requestId: effects[0].requestId,
                })));
                duplicates.push(duplicate.message);
              }
              result = {mode, frames, duplicates, active: client.activeEffects};
              await Promise.all([client.dispose(), loaded.dispose()]);
            } else if (mode === "rejected") {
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
          {mode: "limits", revision: "2", frames: [0, 1], terminated: 1, disposed: true, errors: []},
          {mode: "completion", frames: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5],
            duplicates: Array(5).fill("effect completion is stale, duplicate, or unknown"),
            active: 0, terminated: 1, disposed: true, errors: []},
          {mode: "pending", failure: "disposed", frames: [0, 1], bounded: true, terminated: 1, disposed: true, errors: []},
          {mode: "rejected", failure: "application: requested initialization failure", frames: [], terminated: 1, disposed: true, errors: []},
          {mode: "hang", failure: "closed", frames: [0, 1], bounded: true, terminated: 1, disposed: true, errors: []},
        ]);
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});
