import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import type { Browser, Page } from "playwright-core";
import { browserTools } from "../../testing/browser.mjs";

interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface RunningExample {
  readonly applicationUrl: URL;
  readonly output: () => string;
  stop(): Promise<ProcessExit>;
}

const appendBounded = (current: string, chunk: string): string =>
  (current + chunk).slice(-64 * 1024);

async function startExample(): Promise<RunningExample> {
  const configured = process.env.LEAN_WASM_COUNTER_SERVER;
  if (configured === undefined) {
    throw new Error("LEAN_WASM_COUNTER_SERVER is not set; run this test through Bazel");
  }

  const child: ChildProcess = spawn(resolve(configured), [], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { stdout = appendBounded(stdout, chunk); });
  child.stderr?.on("data", (chunk: string) => { stderr = appendBounded(stderr, chunk); });
  const output = (): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  const closed = new Promise<ProcessExit>(accept => {
    child.once("close", (code, signal) => accept({ code, signal }));
  });

  let applicationUrl: URL;
  try {
    applicationUrl = await new Promise<URL>((accept, reject) => {
      const timeout = setTimeout(() => reject(new Error(`example server did not become ready\n${output()}`)), 15_000);
      const finish = (result: () => void): void => {
        clearTimeout(timeout);
        child.off("error", failed);
        child.off("close", ended);
        child.stdout?.off("data", inspect);
        result();
      };
      const failed = (error: Error): void => finish(() => reject(new Error(`could not start example server\n${output()}`, { cause: error })));
      const ended = (code: number | null, signal: NodeJS.Signals | null): void =>
        finish(() => reject(new Error(`example server exited before readiness (code ${code}, signal ${signal})\n${output()}`)));
      const inspect = (): void => {
        const matched = stdout.match(/Lean\/Wasm example: (http:\/\/127\.0\.0\.1:[0-9]+\/examples\/counter\/)\s/);
        if (matched?.[1] !== undefined) finish(() => accept(new URL(matched[1])));
      };
      child.once("error", failed);
      child.once("close", ended);
      child.stdout?.on("data", inspect);
    });
  } catch (error) {
    child.kill("SIGKILL");
    await closed;
    throw error;
  }

  let stopping: Promise<ProcessExit> | undefined;
  const stop = (): Promise<ProcessExit> => stopping ??= (async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    let forced = false;
    const result = await new Promise<ProcessExit>((accept, reject) => {
      const timeout = setTimeout(() => {
        forced = true;
        child.kill("SIGKILL");
        void closed.then(accept, reject);
      }, 5_000);
      timeout.unref();
      void closed.then(value => {
        clearTimeout(timeout);
        accept(value);
      }, reject);
    });
    if (forced) throw new Error(`example server required SIGKILL\n${output()}`);
    return result;
  })();

  return { applicationUrl, output, stop };
}

async function assertReady(page: Page): Promise<void> {
  await page.locator('#application[data-ready="true"]').waitFor();
  assert.equal(await page.locator("#runtime-status").textContent(), "Lean runtime ready");
  assert.equal(await page.locator("#application").getAttribute("aria-busy"), "false");
  assert.equal(await page.locator("#application").getAttribute("data-runtime"), "worker");
  assert.equal(await page.locator("#application").getAttribute("data-host-effect"), "true");
  assert.equal(await page.locator("#count").textContent(), "0");
  assert.match(await page.locator("#target").textContent() ?? "", /^wasm32-emscripten \/ 32-bit$/);
  assert.equal(await page.locator("#threads").textContent(), "single-threaded");
  assert.equal(await page.locator("#conformance").textContent(), "passed");
  assert.equal(await page.locator("#host-bridge").textContent(), "Lean + DOM round trip passed");
  assert.match(await page.locator("#trace").textContent() ?? "", /initialize → Count 0; step 1/);
  assert.equal(await page.locator(".inspection dt").evaluateAll(labels =>
    labels.every(label => label.scrollWidth <= label.clientWidth)), true);
  assert.equal(await page.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
}

async function exerciseCounter(page: Page): Promise<void> {
  await page.locator("#increment").click();
  await page.locator("#increment").click();
  await page.locator('#application[data-count="2"]').waitFor();
  assert.equal(await page.locator("#count").textContent(), "2");
  await page.locator("#step").fill("0");
  await page.locator("#step").press("Enter");
  await page.locator("#step").blur();
  await page.locator("#application-error").waitFor({ state: "visible" });
  assert.match(await page.locator("#application-error").textContent() ?? "",
    /step must be between 1 and 1000/);
  assert.equal(await page.locator("#application").getAttribute("data-count"), "2");
  assert.equal(await page.locator("#application").getAttribute("data-step"), "1");
  assert.equal(await page.locator("#summary").textContent(), "Count 2; step 1");
  await page.locator("#step").fill("7");
  await page.locator("#step").press("Enter");
  await page.locator("#step").blur();
  await page.locator('#application[data-step="7"]').waitFor();
  await page.locator("#application-error").waitFor({ state: "hidden" });
  await page.locator("#decrement").click();
  await page.locator('#application[data-count="-5"]').waitFor();
  assert.equal(await page.locator("#count").textContent(), "-5");
  assert.equal(await page.locator("#summary").textContent(), "Count -5; step 7");
  await page.locator("#reset").click();
  await page.locator('#application[data-count="0"]').waitFor();
  assert.equal(await page.locator("#count").textContent(), "0");
  assert.equal(await page.locator("#reset").isDisabled(), true);
}

const requestsFor = (requests: readonly string[], hostname: string, suffix: string): string[] =>
  requests.filter(value => {
    const url = new URL(value);
    return url.hostname === hostname && url.pathname.endsWith(suffix);
  });

const manifestResponse = (page: Page) => page.waitForResponse(response =>
  new URL(response.url()).pathname.endsWith("/counter_wasm.manifest.json"));

function observeManifestResponse(page: Page): ReturnType<typeof manifestResponse> {
  const response = manifestResponse(page);
  // The caller awaits the original promise. This immediate branch only prevents a navigation
  // failure from turning its later response timeout into an unrelated unhandled rejection.
  void response.catch(() => undefined);
  return response;
}

function externalIPv4Hostname(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  throw new Error("counter browser test requires a non-internal IPv4 interface for insecure HTTP");
}

async function assertManifestTransferFinished(responsePromise: ReturnType<typeof manifestResponse>): Promise<void> {
  const response = await responsePromise;
  assert.equal(response.status(), 200);
  assert.equal(await response.finished(), null,
    "the manifest response body must finish before the page and its abort scope are closed");
}

async function navigateFromSlashless(page: Page, applicationUrl: URL, engine: string): Promise<void> {
  const requested = new URL(applicationUrl);
  requested.pathname = requested.pathname.replace(/\/$/, "");
  requested.searchParams.set("engine", engine.toLowerCase());
  const expected = new URL(applicationUrl);
  expected.search = requested.search;
  const navigation = await page.goto(requested.href, { waitUntil: "load" });
  assert.equal(navigation?.status(), 200);
  assert.equal(page.url(), expected.href);
  const redirectedRequest = navigation?.request().redirectedFrom();
  assert.equal(redirectedRequest?.url(), requested.href);
  const redirect = await redirectedRequest?.response();
  assert.equal(redirect?.status(), 308);
  const location = redirect?.headers()["location"];
  assert.equal(location === undefined ? undefined : new URL(location, requested).href, expected.href,
    "the directory redirect must preserve the query and add the canonical trailing slash");
}

async function exerciseEngine(
  name: string,
  launch: () => Promise<Browser>,
  applicationUrl: URL,
  insecureHostname: string,
  diagnostic: (message: string) => void,
): Promise<void> {
  const browser = await launch();
  const requests: string[] = [];
  const errors: string[] = [];
  try {
    const browserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    browserContext.on("request", request => requests.push(request.url()));
    browserContext.on("requestfailed", request => {
      const message = `${name}: ${request.url()}: ${request.failure()?.errorText ?? "request failed"}`;
      errors.push(message);
      diagnostic(message);
    });
    browserContext.on("response", response => {
      if (response.status() < 400) return;
      const message = `${name}: HTTP ${response.status()} for ${response.url()}`;
      errors.push(message);
      diagnostic(message);
    });

    const observeErrors = (page: Page): void => {
      page.on("pageerror", error => {
        errors.push(error.message);
        diagnostic(`${name}: ${error.stack ?? error.message}`);
      });
      page.on("console", message => {
        if (message.type() !== "error") return;
        const error = `${name} browser console: ${message.text()}`;
        errors.push(error);
        diagnostic(error);
      });
    };

    const trustedPage = await browserContext.newPage();
    trustedPage.setDefaultTimeout(20_000);
    observeErrors(trustedPage);
    const trustedManifest = observeManifestResponse(trustedPage);
    await navigateFromSlashless(trustedPage, applicationUrl, name);
    await assertReady(trustedPage);
    await exerciseCounter(trustedPage);
    await assertManifestTransferFinished(trustedManifest);
    const runtimeWorkers = trustedPage.workers().filter(worker =>
      worker.url().endsWith("/examples/counter/worker.mjs"));
    assert.equal(runtimeWorkers.length, 1, `${name} did not keep exactly one runtime worker`);
    const workerResources = await runtimeWorkers[0]!.evaluate(() =>
      performance.getEntriesByType("resource").map(entry => entry.name));
    assert.equal(workerResources.filter(url =>
      url.endsWith("/examples/counter/counter_wasm.wasm")).length, 1);
    await trustedPage.close();

    const insecureUrl = new URL(applicationUrl.href);
    insecureUrl.hostname = insecureHostname;
    const insecurePage = await browserContext.newPage();
    await insecurePage.setViewportSize({ width: 375, height: 812 });
    insecurePage.setDefaultTimeout(20_000);
    observeErrors(insecurePage);
    const insecureManifest = observeManifestResponse(insecurePage);
    await navigateFromSlashless(insecurePage, insecureUrl, name);
    assert.equal(await insecurePage.evaluate(() => globalThis.isSecureContext), false);
    assert.equal(await insecurePage.evaluate(() => globalThis.crypto?.subtle === undefined), true);
    await assertReady(insecurePage);
    const insecureWorkers = insecurePage.workers().filter(worker =>
      worker.url().endsWith("/examples/counter/worker.mjs"));
    assert.equal(insecureWorkers.length, 1);
    assert.equal(await insecureWorkers[0]!.evaluate(() => globalThis.crypto?.subtle === undefined), true,
      "the runtime worker must exercise the portable SHA-256 fallback");
    await exerciseCounter(insecurePage);
    await assertManifestTransferFinished(insecureManifest);
    await insecurePage.close();

    assert.deepEqual(errors, []);
    assert.equal(requests.some(url => /\.(lean|olean|ir|c)$/.test(new URL(url).pathname)), false);
    for (const hostname of ["127.0.0.1", insecureHostname]) {
      assert.equal(requestsFor(requests, hostname, "/counter_wasm.manifest.json").length, 1);
      assert.equal(requestsFor(requests, hostname, "/counter_wasm.wasm").length, 1,
        "verified Wasm bytes must be reused for instantiation");
      assert.equal(requestsFor(requests, hostname, "/counter_wasm.mjs").length, 1);
      assert.equal(requestsFor(requests, hostname, "/worker.mjs").length, 1);
    }
    console.log(`${name} ${browser.version()}`);
  } finally {
    await browser.close();
  }
}

test("the runnable server executes the Lean counter in Chromium, Firefox, and WebKit", async context => {
  const server = await startExample();
  context.after(async () => { await server.stop(); });
  const origin = server.applicationUrl.origin;
  assert.equal((await fetch(origin + "/README.md")).status, 404);
  assert.equal((await fetch(origin + "/examples/counter/Counter.lean")).status, 404);
  assert.equal((await fetch(origin + "/examples/counter/counter_wasm.d.mts")).status, 404);
  assert.equal((await fetch(origin + "/runtime/index.mts")).status, 404);

  const tools = await browserTools();
  const insecureHostname = externalIPv4Hostname();
  const diagnostic = (message: string): void => context.diagnostic(message);
  await exerciseEngine("Chromium", () => tools.chromium.launch({ headless: true }),
    server.applicationUrl, insecureHostname, diagnostic);
  await exerciseEngine("Firefox", () => tools.firefox.launch({ headless: true }),
    server.applicationUrl, insecureHostname, diagnostic);
  await exerciseEngine("WebKit", () => tools.webkit.launch({ headless: true }),
    server.applicationUrl, insecureHostname, diagnostic);

  const processExit = await server.stop();
  assert.deepEqual(processExit, { code: 0, signal: null }, server.output());
  console.log(`Playwright ${tools.configuration.playwright}`);
});
