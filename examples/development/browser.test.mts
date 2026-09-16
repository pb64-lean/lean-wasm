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

    const modeEnvironments: string[] = [];
    for (const source of ["module\npublic import Init\n#check Nat", "import Init\n#check Nat", "module\npublic import Init\n#check Nat"]) {
      await page.locator("#source").fill(source);
      await page.locator("#compile").click();
      await waitForStatus(page, "Accepted", 120000);
      modeEnvironments.push((await page.locator("#status").getAttribute("data-environments"))!);
    }
    assert.equal(Number(modeEnvironments[1]), Number(modeEnvironments[0]) + 1);
    assert.equal(modeEnvironments[2], modeEnvironments[1]);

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

    await page.goto(`${server.origin}/examples/development/?libraries=user`);
    await waitForStatus(page, "Ready", 180000);
    await page.locator("#source").fill('module\npublic meta import UserConsumer\npublic meta import UserPackage.«數值»\npublic meta import UserPackage.«帶.點»\n#eval UserConsumer.answer\n#eval UserConsumer.message\n#eval UserPackage.dotted');
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /\b43\b/);
    assert.match(await page.locator("#diagnostics").innerText(), /使用者 λ 🦀 42/);
    await page.locator("#source").fill("module\npublic import LegacyUser\n#check Nat");
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /cannot import non-`module` LegacyUser/);
    await page.locator("#source").fill("import LegacyUser\n#eval LegacyUser.answer\nexample : LegacyUser.answer = 73 := rfl");
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /73/);
    await page.locator("#stop").click();

    await page.goto(`${server.origin}/examples/development/?libraries=full`);
    await waitForStatus(page, "Ready", 180000);
    await page.locator("#source").fill('import Lean\nmacro "browser_rfl" : tactic => `(tactic| rfl)\ntheorem reflection (n : Nat) : n = n := by browser_rfl\n#eval (Lean.mkConst ``Nat).isConst');
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /true/);
    await page.locator("#source").fill(`import Lean
unsafe def roundtrip : IO Nat := do
  let _ ← Lean.CompactedRegion.save "/tmp/data.olean" \`data (123 : Nat) #[] none
  let (value, region) ← Lean.CompactedRegion.read (α := Nat) "/tmp/data.olean" #[]
  region.free
  return value
#eval roundtrip`);
    await page.locator("#compile").click();
    await waitForStatus(page, "Accepted", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /123/);
    await page.locator("#source").fill(`import Lean
unsafe def persistClosure : IO Unit := do
  let _ ← Lean.CompactedRegion.save "/tmp/closure.olean" \`closure Nat.succ #[] none true
  pure ()
#eval persistClosure`);
    await page.locator("#compile").click();
    await waitForStatus(page, "Rejected", 120000);
    assert.match(await page.locator("#diagnostics").innerText(), /closure function pointer does not belong to any loaded library/);
    await page.locator("#stop").click();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
