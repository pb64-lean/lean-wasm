import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import type { Page } from "playwright-core";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

async function waitForStatus(page: Page, expected: string, timeout = 30000): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const actual = await page.locator("#status").innerText();
    if (actual === expected) return;
    if (Date.now() >= deadline || actual === "Compiler unavailable" || actual === "Compiler stopped" ||
        (expected === "Accepted" && actual === "Rejected")) {
      assert.fail(`expected ${expected}, received ${actual}: ${await page.locator("#diagnostics").innerText()}`);
    }
    await setTimeout(100);
  }
}

for (const engine of ["chromium", "firefox", "webkit"] as const) test(`${engine}: resident Lean documents and sessions`, { timeout: 600000 }, async () => {
  const server = await serveStatic(new URL("./site/", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  const browser = await tools[engine].launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") console.error(message.text()); });
    await page.goto(`${server.origin}/examples/development/`);
    await waitForStatus(page, "Ready", 180000);
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /\b5\b/);
    assert.equal(await page.locator("#status").getAttribute("data-environments"), "1");

    await page.locator("#source").fill("theorem wrong : (1 : Nat) = 2 := rfl");
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected");
    assert.match(await page.locator("#diagnostics").innerText(), /error/);
    assert.equal(await page.locator("#status").getAttribute("data-environments"), "1");

    await page.locator("#source").fill("def twice (n : Nat) := n * 2\n#eval twice 9007199254740993\n#eval \"Lean λ 🦀\"");
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted");
    const diagnostics = await page.locator("#diagnostics").innerText();
    assert.match(diagnostics, /18014398509481986/);
    assert.match(diagnostics, /Lean λ 🦀/);

    await page.locator("#mode").selectOption("session");
    await page.locator("#source").fill("def saved := 9007199254740993");
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted");
    await page.locator("#source").fill("#eval saved + 1");
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted");
    assert.match(await page.locator("#diagnostics").innerText(), /9007199254740994/);
    await page.locator("#session").fill("other");
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected");
    await page.locator("#session").fill("default");
    await page.locator("#source").fill("def tentative := 7\ntheorem wrong : (1 : Nat) = 2 := rfl");
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected");
    await page.locator("#source").fill("#check tentative");
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected");
    await page.locator("#source").fill("#eval saved");
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted");
    await page.locator("#clear").click();
    await waitForStatus(page, "Ready");
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected");
    await page.locator("#mode").selectOption("document");

    await page.locator("#source").fill("set_option maxHeartbeats 0\npartial def busy (n : Nat) : Nat := busy (n + 1)\n#eval busy 0");
    await page.locator("#compile").click();
    await setTimeout(500);
    assert.equal(await page.locator("#status").innerText(), "Checking…");
    await page.locator("#stop").click();
    assert.equal(await page.locator("#status").innerText(), "Stopped");
    assert.equal(await page.locator("#compile").isDisabled(), true);

    await page.goto(`${server.origin}/examples/development/?libraries=full`);
    await waitForStatus(page, "Ready", 180000);
    await page.locator("#source").fill('import Lean\nmacro "browser_rfl" : tactic => `(tactic| rfl)\ntheorem reflection (n : Nat) : n = n := by browser_rfl\n#eval (Lean.mkConst ``Nat).isConst');
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /true/);
    await page.locator("#stop").click();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
