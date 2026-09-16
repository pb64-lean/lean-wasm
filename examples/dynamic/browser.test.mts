import assert from "node:assert/strict";
import test from "node:test";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

for (const engine of ["chromium", "firefox", "webkit"] as const) test(`${engine}: separately deployed Lean text and binary modules`, { timeout: 180000 }, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url), { crossOriginIsolated: true });
  const browser = await (await browserTools())[engine].launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(String(error)));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.goto(`${server.origin}/examples/dynamic/`);
    const settled = page.locator("#result[data-ready], #result[data-error]");
    await settled.waitFor({ state: "visible", timeout: 120000 });
    const output = page.locator("#result");
    assert.equal(await output.getAttribute("data-error"), null, `${await output.textContent()}\n${errors.join("\n")}`);
    assert.deepEqual(JSON.parse((await output.textContent()) ?? ""), {
      host: "host:ready",
      first: "side:1:alpha",
      second: "side:2:beta",
      binaryRoundTrip: true,
      unicode: "動態已初始化 λ:輸入",
      initializedOnce: true,
      reused: true,
      mainMismatchRejected: true,
      digestMismatchRejected: true,
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
