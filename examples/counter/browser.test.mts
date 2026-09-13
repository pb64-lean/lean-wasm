import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

test("Chromium executes the Lean counter through the generated Wasm runtime", async context => {
  const server = await serveStatic(new URL("./site/", import.meta.url));
  context.after(() => server.close());
  assert.equal((await fetch(server.origin + "/README.md")).status, 404);
  assert.equal((await fetch(server.origin + "/examples/counter/Counter.lean")).status, 404);
  assert.equal((await fetch(server.origin + "/examples/counter/counter_wasm.d.mts")).status, 404);
  assert.equal((await fetch(server.origin + "/runtime/index.mts")).status, 404);
  const applicationRequestOffset = server.requests.length;
  const tools = await browserTools();
  const browser = await tools.chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));

  const navigation = await page.goto(server.origin + "/examples/counter/");
  assert.equal(navigation?.status(), 200);
  await page.locator('#application[data-ready="true"]').waitFor();
  assert.equal(await page.locator("#runtime-status").textContent(), "Lean runtime ready");
  assert.equal(await page.locator("#application").getAttribute("data-runtime"), "worker");
  assert.equal(await page.locator("#application").getAttribute("data-host-effect"), "true");
  assert.equal(await page.locator("#count").textContent(), "0");
  assert.match(await page.locator("#target").textContent() ?? "", /^wasm32-emscripten \/ 32-bit$/);
  assert.equal(await page.locator("#threads").textContent(), "single-threaded");
  assert.equal(await page.locator("#conformance").textContent(), "passed");
  assert.equal(await page.locator("#host-bridge").textContent(), "Lean + DOM round trip passed");
  assert.match(await page.locator("#trace").textContent() ?? "", /initialize → Count 0; step 1/);

  await page.locator("#increment").click();
  await page.locator("#increment").click();
  await page.locator('#application[data-count="2"]').waitFor();
  assert.equal(await page.locator("#count").textContent(), "2");
  await page.locator("#step").fill("7");
  await page.locator("#step").press("Enter");
  await page.locator("#step").blur();
  await page.locator('#application[data-step="7"]').waitFor();
  await page.locator("#decrement").click();
  await page.locator('#application[data-count="-5"]').waitFor();
  assert.equal(await page.locator("#count").textContent(), "-5");
  assert.equal(await page.locator("#summary").textContent(), "Count -5; step 7");
  await page.locator("#reset").click();
  await page.locator('#application[data-count="0"]').waitFor();
  assert.equal(await page.locator("#count").textContent(), "0");
  assert.equal(await page.locator("#reset").isDisabled(), true);

  const runtimeWorkers = page.workers().filter(worker => worker.url().endsWith("/examples/counter/worker.mjs"));
  assert.equal(runtimeWorkers.length, 1);
  const workerResources = await runtimeWorkers[0]!.evaluate(() =>
    performance.getEntriesByType("resource").map(entry => entry.name));
  assert.ok(workerResources.some(url => url.endsWith("/examples/counter/counter_wasm.wasm")));

  assert.deepEqual(errors, []);
  const applicationRequests = server.requests.slice(applicationRequestOffset);
  assert.equal(applicationRequests.some(path => /\.(lean|olean|ir|c)$/.test(path)), false);
  assert.equal(
    applicationRequests.filter(path => path.endsWith("/counter_wasm.manifest.json")).length,
    1,
    "the main page must pass its validated manifest to the worker",
  );
  assert.ok(applicationRequests.some(path => path.endsWith("counter_wasm.wasm")));
  assert.ok(applicationRequests.some(path => path.endsWith("counter_wasm.mjs")));
  assert.ok(applicationRequests.some(path => path.endsWith("worker.mjs")));
  console.log(`Chromium ${browser.version()}, Playwright ${tools.configuration.playwright}`);
});
