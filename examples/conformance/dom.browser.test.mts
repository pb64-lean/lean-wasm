import assert from "node:assert/strict";
import test from "node:test";
import {browserTools} from "../../testing/browser.mjs";
import {serveStatic} from "../../testing/static-server.mjs";

test("Lean DOM effects and event reads work in main and worker applications", {timeout: 120000}, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url));
  const tools = await browserTools();
  try {
    for (const engine of [tools.chromium, tools.firefox, tools.webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(server.origin + "/examples/conformance/async-timer.html");
        const results = await page.evaluate(async () => {
          const {loadLeanWasm, LeanApplicationClient, BrowserEffectProvider, connectLeanApplicationWorker, createDomCapability} = await import("../../runtime/index.mjs");
          const results = [];
          for (const mode of ["main", "worker"] as const) for (const editable of [false, true]) {
            const element = document.createElement(editable ? "div" : "textarea");
            element.id = editable ? "dom-editable" : "dom-textarea";
            element.style.width = "200px";
            element.style.height = "40px";
            element.style.overflow = "auto";
            element.style.whiteSpace = "pre-wrap";
            if (editable) element.setAttribute("contenteditable", "true");
            document.body.append(element);
            const dom = createDomCapability(document);
            const provider = new BrowserEffectProvider({dom}, {allowedCapabilities: ["dom"]});
            let finish!: () => void;
            let eventFinished!: () => void;
            const done = new Promise<void>(resolve => {finish = resolve;});
            const eventDone = new Promise<void>(resolve => {eventFinished = resolve;});
            let view: readonly string[] = [];
            const errors: string[] = [];
            const options = {root: document,
              onFrame: (frame: {view: readonly string[]}) => {
                view = frame.view;
                if (view.length === 11) finish();
                if (view.length === 12) eventFinished();
              }, onError: (error: unknown) => {errors.push(String(error)); finish(); eventFinished();}};
            let client: import("../../runtime/application-client.mjs").LeanApplicationClient<readonly string[]>;
            let close: () => Promise<void>;
            if (mode === "main") {
              const loaded = await loadLeanWasm(new URL("./dom_application_wasm.manifest.json", location.href));
              client = new LeanApplicationClient({invokeBytes: bytes => loaded.runtime.invokeBytes(bytes),
                invokeBytesSync: bytes => loaded.runtime.invokeBytes(bytes)}, provider, options);
              close = async () => {await client.dispose(); loaded.runtime.dispose();};
            } else {
              const loaded = await connectLeanApplicationWorker(new Worker("./application-worker.mjs", {type: "module"}), new URL("./dom_application_wasm.manifest.json", location.href));
              client = loaded.createClient(provider, options);
              close = () => loaded.dispose();
            }
            await client.initialize(editable);
            await done;
            const properties = view.slice();
            let query: unknown;
            if (client.canQuerySync) query = client.querySync({$binary: 3});
            else {
              try { client.querySync(null); query = "accepted"; }
              catch { query = "unavailable"; }
            }
            const detail = {selected: {id: "row-7", labels: ["λ", "🙂"]}};
            element.scrollTop = 55;
            element.dispatchEvent(new CustomEvent("state-change", {detail}));
            detail.selected.labels.push("changed after dispatch");
            await eventDone;
            const snapshot = JSON.parse(view[11] ?? "null");
            await close();
            await provider.dispose();
            results.push({mode, editable, properties, query, event: snapshot?.properties, errors, handles: dom.handles.size});
            element.remove();
          }
          return results;
        });
        for (const result of results) {
          assert.deepEqual(result.errors, [], `${engine.name()} ${result.mode}`);
          assert.deepEqual(result.query, result.mode === "main" ? {count: 11, input: {$binary: 3}} : "unavailable");
          assert.deepEqual(JSON.parse(result.properties[3]!), {enabled: true, names: ["λ", "🙂"]});
          assert.deepEqual(JSON.parse(result.properties[5]!), {anchor: {path: result.editable ? [0] : [], offset: 4}, focus: {path: result.editable ? [0] : [], offset: 1}});
          assert.equal(JSON.parse(result.properties[7]!), 120);
          const rect = JSON.parse(result.properties[8]!);
          assert.ok(rect.width >= 200 && rect.height >= 40, JSON.stringify({rect, mode: result.mode, editable: result.editable}));
          assert.equal(JSON.parse(result.properties[9]!), null);
          assert.ok(JSON.parse(result.properties[10]!) > 40);
          assert.deepEqual(result.event.chosen, {id: "row-7", labels: ["λ", "🙂"]});
          assert.equal(result.event.scroll, 55);
          assert.ok(result.event.height >= 40);
          assert.equal(result.handles, 0);
        }
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    }
  } finally { await server.close(); }
});
