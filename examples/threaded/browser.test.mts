import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

test("Lean tasks run on pthreads in an isolated browser worker and shut down", { timeout: 120000 }, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  const browser = await tools.chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${server.origin}/examples/threaded/`);
    assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true);
    const response = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
      const worker = new Worker("./worker.mjs", { type: "module" });
      const timeout = setTimeout(() => { worker.terminate(); reject(new Error("threaded runtime timed out")); }, 90000);
      worker.onmessage = event => { clearTimeout(timeout); worker.terminate(); resolve(event.data); };
      worker.onerror = event => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)); };
    }));
    assert.deepEqual(response, { first: "8:3996028", second: "8:39628", closed: true });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
