import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

test("Std.Async timers run in supported browsers", { timeout: 120000 }, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  try {
    for (const [name, engine] of [
      ["Chromium", tools.chromium],
      ["Firefox", tools.firefox],
      ["WebKit", tools.webkit],
    ] as const) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("console", message => {
          if (message.type() === "error") errors.push(message.text());
        });
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(`${server.origin}/examples/conformance/async-timer.html`);
        const result = await page.evaluate(async () => {
          const { default: createLeanWasmModule } = await import("./async_timer_wasm.mjs");
          const wasmBinary = await (await fetch("./async_timer_wasm.wasm")).arrayBuffer();
          const module = await createLeanWasmModule({ noInitialRun: true, wasmBinary });
          const encoder = new TextEncoder();
          const decoder = new TextDecoder();
          const consume = (handle: number): { status: number; body: string } => {
            try {
              const status = module._lean_wasm_result_status(handle);
              const pointer = module._lean_wasm_result_ptr(handle);
              const length = module._lean_wasm_result_len(handle);
              return { status, body: decoder.decode(module.HEAPU8.subarray(pointer, pointer + length)) };
            } finally {
              module._lean_wasm_result_drop(handle);
            }
          };
          const invoke = (input: string): string => {
            const bytes = encoder.encode(input);
            const pointer = module._lean_wasm_alloc(bytes.byteLength);
            try {
              module.HEAPU8.set(bytes, pointer);
              const response = consume(module._lean_wasm_invoke(pointer, bytes.byteLength));
              if (response.status !== 0) throw new Error(response.body);
              return response.body;
            } finally {
              module._lean_wasm_free(pointer);
            }
          };
          const delay = (milliseconds: number) =>
            new Promise<void>(resolve => setTimeout(resolve, milliseconds));
          const waitFor = async (operation: string, expected: string): Promise<void> => {
            for (let attempt = 0; attempt < 1000; attempt += 1) {
              if (invoke(operation) === expected) return;
              await delay(1);
            }
            throw new Error(`${operation} did not become ${expected}`);
          };

          const initialized = consume(module._lean_wasm_initialize());
          try {
            const nativeErrors = invoke("native-errors").split("\n");
            if (nativeErrors.length !== 34 || nativeErrors.some(result =>
              !/^[a-z-]+:native (TCP sockets|UDP sockets|DNS operations|process signals|system operations) are unavailable in the browser$/.test(result))) {
              throw new Error(`native IO errors did not remain recoverable: ${nativeErrors.join("; ")}`);
            }
            const sleepStart = invoke("sleep:200");
            const sleepImmediate = invoke("sleep-status");
            await delay(10);
            const sleepEarly = invoke("sleep-status");
            await waitFor("sleep-status", "completed");
            const sleepDone = "completed";

            const cancellableStart = invoke("cancellable:40");
            await waitFor("cancellable-status", "pending");
            const stopped = invoke("stop");
            await waitFor("cancellable-status", "cancelled");
            const cancellableDone = "cancelled";

            const longStart = invoke("cancellable:2147483648");
            await waitFor("cancellable-status", "pending");
            await delay(10);
            const longEarly = invoke("cancellable-status");
            const longStopped = invoke("stop");
            await waitFor("cancellable-status", "cancelled");
            const longDone = invoke("cancellable-status");
            const intervalStart = invoke("interval");
            await waitFor("interval-status", "completed:3");
            await delay(30);
            const intervalDone = invoke("interval-status");
            return {
              initialized,
              sleepStart,
              sleepImmediate,
              sleepEarly,
              sleepDone,
              cancellableStart,
              stopped,
              cancellableDone,
              longStart,
              longEarly,
              longStopped,
              longDone,
              intervalStart,
              intervalDone,
            };
          } finally {
            module._lean_wasm_finalize();
          }
        });

        assert.deepEqual(result, {
          initialized: { status: 0, body: "" },
          sleepStart: "started",
          sleepImmediate: "pending",
          sleepEarly: "pending",
          sleepDone: "completed",
          cancellableStart: "started",
          stopped: "stopped",
          cancellableDone: "cancelled",
          longStart: "started",
          longEarly: "pending",
          longStopped: "stopped",
          longDone: "cancelled",
          intervalStart: "started",
          intervalDone: "completed:3",
        }, name);
        assert.deepEqual(errors, [], name);
      } finally {
        await browser.close();
      }
    }

    const browser = await tools.chromium.launch();
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("console", message => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${server.origin}/examples/conformance/async-timer.html`);
      assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true);
      const response = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
        const worker = new Worker("./async-timer-threaded-worker.mjs", { type: "module" });
        const timeout = setTimeout(() => {
          worker.terminate();
          reject(new Error("threaded timer runtime timed out"));
        }, 90000);
        worker.onmessage = event => {
          clearTimeout(timeout);
          worker.terminate();
          resolve(event.data);
        };
        worker.onerror = event => {
          clearTimeout(timeout);
          worker.terminate();
          reject(new Error(event.message));
        };
      }));
      assert.deepEqual(response, {
        sleepStart: "started",
        sleepImmediate: "pending",
        sleepEarly: "pending",
        sleepDone: "completed",
        cancellableStart: "started",
        cancellableEarly: "pending",
        stopped: "stopped",
        cancellableDone: "cancelled",
        intervalStart: "started",
        intervalDone: "completed:3",
        closed: true,
      });
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
});
