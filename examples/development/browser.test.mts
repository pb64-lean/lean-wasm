import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import type { Page } from "playwright-core";
import { browserTools } from "../../testing/browser.mjs";
import { serveStatic } from "../../testing/static-server.mjs";

async function waitForStatus(page: Page, expected: string, timeout = 30000): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const actual = await page.locator("#status").innerText({ timeout: Math.max(1, deadline - Date.now()) });
    if (actual === expected) return;
    if (Date.now() >= deadline || actual === "Compiler unavailable" || actual === "Compiler stopped" ||
        (expected === "Accepted" && actual === "Rejected")) {
      assert.fail(`expected ${expected}, received ${actual}: ${await page.locator("#diagnostics").innerText()}`);
    }
    await setTimeout(100);
  }
}

for (const engine of ["chromium", "firefox", "webkit"] as const) {
test(`${engine}: resident Lean documents and sessions`, { timeout: 600000 }, async () => {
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
    await waitForStatus(page, "Stopped");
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
    await waitForStatus(page, "Stopped");

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

// A separate browser keeps the documented non-yielding termination defect from
// contaminating full compiler import/evaluation acceptance.
test(`${engine}: full Lean compiler imports, macros, and compacted data`, { timeout: 360000 }, async () => {
  const server = await serveStatic(new URL("./site/", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  const browser = await tools[engine].launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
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
    await waitForStatus(page, "Stopped");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test(`${engine}: direct termination of non-yielding Wasm follows browser support`, { timeout: 30000 }, async context => {
  const server = await serveStatic(new URL("./site/", import.meta.url), { crossOriginIsolated: true });
  const tools = await browserTools();
  const browser = await tools[engine].launch();
  try {
    const page = await browser.newPage();
    await page.route("**/termination-probe", route => route.fulfill({
      contentType: "text/html", body: "<!doctype html><title>Worker termination probe</title>",
      headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
    }));
    await page.goto(`${server.origin}/termination-probe`);
    const stopped = await page.evaluate(async () => {
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
      const words = new Int32Array(memory.buffer);
      const text = (value: string): number[] => [value.length, ...new TextEncoder().encode(value)];
      const section = (id: number, bytes: number[]): number[] => [id, bytes.length, ...bytes];
      // A tight Wasm loop increments memory[1]; memory[0] is an explicit probe
      // cleanup flag, set only after observing whether termination worked.
      const body = [0, 3, 0x40, 0x41, 4, 0x41, 1, 0xfe, 0x1e, 2, 0, 0x1a,
        0x41, 0, 0xfe, 0x10, 2, 0, 0x45, 0x0d, 0, 0x0b, 0x0b];
      const bytes = [0, 97, 115, 109, 1, 0, 0, 0,
        ...section(1, [1, 0x60, 0, 0]),
        ...section(2, [1, ...text("env"), ...text("memory"), 2, 3, 1, 1]),
        ...section(3, [1, 0]), ...section(7, [1, ...text("run"), 0, 0]),
        ...section(10, [1, body.length, ...body])];
      const childUrl = URL.createObjectURL(new Blob([`onmessage = async ({data: memory}) => {
        const {instance} = await WebAssembly.instantiate(new Uint8Array(${JSON.stringify(bytes)}), {env:{memory}});
        postMessage("started"); instance.exports.run();
      };`], { type: "text/javascript" }));
      const owner = new Worker(childUrl);
      try {
        await new Promise<void>((resolve, reject) => {
          owner.onmessage = () => resolve(); owner.onerror = event => reject(new Error(event.message));
          owner.postMessage(memory);
        });
        while (Atomics.load(words, 1) === 0) await new Promise<void>(resolve => globalThis.setTimeout(resolve, 1));
        owner.terminate();
        await new Promise<void>(resolve => globalThis.setTimeout(resolve, 100));
        const before = Atomics.load(words, 1);
        await new Promise<void>(resolve => globalThis.setTimeout(resolve, 100));
        return Atomics.load(words, 1) === before;
      } finally {
        Atomics.store(words, 0, 1);
        owner.terminate(); URL.revokeObjectURL(childUrl);
      }
    });
    if (!stopped && (engine === "webkit" || engine === "chromium")) {
      context.todo(`${engine}: direct Worker.terminate can leave non-yielding Wasm active; the test explicitly releases its loop`);
    }
    assert.equal(stopped, true, "a directly terminated Wasm worker continued modifying shared memory");
  } finally {
    await browser.close();
    await server.close();
  }
});
}
