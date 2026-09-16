import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

for (const engine of ["chromium", "firefox", "webkit"] as const) {
test(`${engine}: Lean tasks run on owned pthreads and shut down`, { timeout: 120000 }, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  const browser = await tools[engine].launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${server.origin}/examples/threaded/`);
    assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true);
    const response = await page.evaluate(async () => {
      const { browserWorkerTransport } = await import("../../runtime/worker-transport.mjs");
      return new Promise<unknown>((resolve, reject) => {
      const worker = new Worker("./worker.mjs", { type: "module" });
      const transport = browserWorkerTransport(worker);
      const timeout = setTimeout(() => { transport.terminate?.(); reject(new Error("threaded runtime timed out")); }, 90000);
      worker.onmessage = event => { clearTimeout(timeout); transport.terminate?.(); resolve(event.data); };
      worker.onerror = event => { clearTimeout(timeout); transport.terminate?.(); reject(new Error(event.message)); };
      });
    });
    assert.deepEqual(response, { first: "8:3996028", second: "8:39628", closed: true });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test(`${engine}: host disposes pthread children while their owner is blocked`, { timeout: 30000 }, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  const browser = await tools[engine].launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${server.origin}/examples/threaded/`);
    const result = await page.evaluate(async () => {
      const { browserWorkerTransport } = await import("../../runtime/worker-transport.mjs");
      const memory = new SharedArrayBuffer(8);
      const words = new Int32Array(memory);
      const childUrl = URL.createObjectURL(new Blob([`
        onmessage = ({data}) => {
          const words = new Int32Array(data);
          setInterval(() => Atomics.add(words, 1, 1), 1);
          postMessage("started");
        };
      `], { type: "text/javascript" }));
      const brokerUrl = new URL("../../runtime/worker-broker.mjs", location.href).href;
      const ownerUrl = URL.createObjectURL(new Blob([`
        import { createBrokeredWorkerConstructor } from ${JSON.stringify(brokerUrl)};
        const OwnedWorker = createBrokeredWorkerConstructor(globalThis);
        const child = new OwnedWorker(${JSON.stringify(childUrl)});
        onmessage = ({data}) => {
          child.onmessage = () => {
            postMessage("blocked");
            Atomics.wait(new Int32Array(data), 0, 0);
          };
          child.postMessage(data);
        };
      `], { type: "text/javascript" }));
      const owner = new Worker(ownerUrl, { type: "module" });
      const transport = browserWorkerTransport(owner);
      try {
        await new Promise<void>((resolve, reject) => {
          owner.onmessage = event => { if (event.data === "blocked") resolve(); };
          owner.onerror = event => reject(new Error(event.message));
          owner.postMessage(memory);
        });
        while (Atomics.load(words, 1) === 0) await new Promise<void>(resolve => globalThis.setTimeout(resolve, 1));
        transport.terminate?.();
        await new Promise<void>(resolve => globalThis.setTimeout(resolve, 100));
        const before = Atomics.load(words, 1);
        await new Promise<void>(resolve => globalThis.setTimeout(resolve, 100));
        return before === Atomics.load(words, 1);
      } finally {
        Atomics.store(words, 0, 1); Atomics.notify(words, 0);
        transport.terminate?.();
        URL.revokeObjectURL(childUrl); URL.revokeObjectURL(ownerUrl);
      }
    });
    assert.equal(result, true, "owned child continued after its transport terminated");
  } finally {
    await browser.close();
    await server.close();
  }
});

}
