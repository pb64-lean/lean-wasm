import assert from "node:assert/strict";
import test from "node:test";
import {browserTools} from "../../testing/browser.mjs";
import {serveStatic} from "../../testing/static-server.mjs";

test("raw ByteArray calls and resident host effects preserve binary data in main and worker runtimes", {timeout: 120000}, async () => {
  const server = await serveStatic(new URL("../../", import.meta.url));
  const tools = await browserTools();
  try {
    for (const engine of [tools.chromium, tools.firefox, tools.webkit]) {
      const browser = await engine.launch();
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
        await page.goto(server.origin + "/examples/conformance/async-timer.html");
        const results = await page.evaluate(async () => {
          const {loadLeanWasm, loadLeanWasmManifest, LeanApplicationClient, BrowserEffectProvider, connectLeanApplicationWorker, decodePacket, decodeJsonPacket, encodeJsonPacket} = await import("../../runtime/index.mjs");
          const expected = Uint8Array.from({length: 1024 * 1024}, (_, index) => index % 256);
          const echo = await loadLeanWasm(new URL("./byte_echo_wasm.manifest.json", location.href));
          const echoed = echo.runtime.invokeBytes(expected);
          const pureExact = echoed.length === expected.length && echoed.every((byte, index) => byte === expected[index]);
          let textRejected = false;
          try { echo.runtime.invokeText("text"); } catch { textRejected = true; }
          echo.runtime.dispose();
          const binary = await loadLeanWasmManifest(new URL("./binary_application_wasm.manifest.json", location.href));
          const modes = [];
          for (const mode of ["main", "worker"] as const) {
            let written: Uint8Array | undefined;
            let finished!: () => void;
            const done = new Promise<void>(resolve => { finished = resolve; });
            const frames: number[] = [];
            const packets: {size: number; metadata: number; bytes: number}[] = [];
            const observe = (bytes: Uint8Array): void => {
              const packet = decodePacket(bytes);
              if (packet.attachments.length) packets.push({size: bytes.byteLength, metadata: new TextEncoder().encode(packet.metadata).length, bytes: packet.attachments.reduce((sum, item) => sum + item.length, 0)});
            };
            const provider = new BrowserEffectProvider({
              random: {bytes: count => { if (count !== expected.length) throw Error("incorrect byte request"); return expected.slice(); }},
              virtualFileSystem: {
                readFile: async () => { throw Error("unexpected read"); },
                writeFile: async (path, bytes) => { if (path !== "/bytes.bin") throw Error("incorrect path"); written = bytes.slice(); },
                removeFile: async () => { throw Error("unexpected removal"); },
              },
            }, {allowedCapabilities: binary.manifest.capabilities});
            const options = {onFrame: (frame: {view: number}) => {frames.push(frame.view); if (frames.length === 3) finished(); }};
            let close: () => Promise<void>;
            let client: import("../../runtime/application-client.mjs").LeanApplicationClient<number>;
            if (mode === "main") {
              const loaded = await loadLeanWasm(binary.manifest, {baseUrl: binary.baseUrl});
              client = new LeanApplicationClient<number>({invokeBytes: bytes => {observe(bytes); const result = loaded.runtime.invokeBytes(bytes); observe(result); return result;}}, provider, options);
              close = async () => {await client.dispose(); loaded.runtime.dispose();};
            } else {
              const worker = new Worker("./application-worker.mjs", {type: "module"});
              const post = worker.postMessage.bind(worker);
              worker.postMessage = (message: unknown, options?: StructuredSerializeOptions | Transferable[]) => {
                const request = message as {method?: string; body?: Uint8Array};
                if (request.method === "invoke" && request.body) observe(request.body);
                post(message, options as StructuredSerializeOptions);
              };
              worker.addEventListener("message", event => {
                if (event.data?.kind === "response" && event.data.ok && event.data.body?.length) observe(event.data.body);
              });
              const loaded = await connectLeanApplicationWorker(worker, binary.manifest, {baseUrl: binary.baseUrl});
              client = loaded.createClient<number>(provider, options);
              close = () => loaded.dispose();
            }
            await client.initialize(null);
            await done;
            await close();
            await provider.dispose();
            modes.push({mode, frames, exact: written?.length === expected.length && written.every((byte, index) => byte === expected[index]), packets});
          }
          const codecs = [];
          for (const mode of ["main", "worker"] as const) {
            const views: unknown[] = [];
            const outputs: unknown[] = [];
            const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
            const options = {onFrame: (frame: {view: unknown}) => { views.push(frame.view); }, onOutput: (output: unknown) => { outputs.push(output); }};
            let close: () => Promise<void>;
            let client: import("../../runtime/application-client.mjs").LeanApplicationClient<unknown, unknown>;
            if (mode === "main") {
              const loaded = await loadLeanWasm(new URL("./codec_application_wasm.manifest.json", location.href));
              client = new LeanApplicationClient({invokeBytes: bytes => loaded.runtime.invokeBytes(bytes)}, provider, options);
              close = async () => { await client.dispose(); loaded.runtime.dispose(); };
            } else {
              const loaded = await connectLeanApplicationWorker(new Worker("./application-worker.mjs", {type: "module"}), new URL("./codec_application_wasm.manifest.json", location.href));
              client = loaded.createClient(provider, options);
              close = () => loaded.dispose();
            }
            const initial = [[[], [[expected, "λ"]]], {$object: {$binary: 0}}];
            const message = [[[[new Uint8Array([255, 128, 0]), "edited"]], [], [[new Uint8Array(), "empty"]]], {$binary: 1}];
            await client.initialize(initial);
            await client.dispatch(message);
            const equal = (actual: unknown, expected: unknown): boolean => {
              if (expected instanceof Uint8Array) return actual instanceof Uint8Array && actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
              if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => equal(value, expected[index]));
              if (expected !== null && typeof expected === "object") return actual !== null && typeof actual === "object" && Object.keys(actual).length === Object.keys(expected).length && Object.entries(expected).every(([key, value]) => equal((actual as Record<string, unknown>)[key], value));
              return actual === expected;
            };
            codecs.push({mode, count: views.length, initial: equal(views[0], initial), message: equal(views[1], message), outputs: equal(outputs, [initial, message])});
            await close();
            await provider.dispose();
          }
          const extensions = [];
          for (const mode of ["main", "worker"] as const) {
            let finish!: () => void;
            const done = new Promise<void>(resolve => {finish = resolve;});
            const views: unknown[] = [];
            const outputs: unknown[] = [];
            const extensionErrors: string[] = [];
            const reversed = expected.slice().reverse();
            let exactInput = false;
            let rawPacket = false;
            let cleaned = false;
            const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:example.binary"],
              extensions: new Map([["example.binary", {bytes: (payload: Uint8Array, context: import("../../runtime/effect-provider.mjs").HostExtensionContext) => {
                context.scope.defer(() => {cleaned = true;});
                const packet = decodePacket(payload);
                rawPacket = packet.attachments.length === 1 && packet.attachments[0]!.length === expected.length && packet.metadata.length < 1024;
                const decoded = decodeJsonPacket(payload) as [Array<Array<[Uint8Array, string]>>, unknown];
                const chunk = decoded[0][0]![0]!;
                exactInput = chunk[0].length === expected.length && chunk[0].every((byte, index) => byte === expected[index]) &&
                  chunk[1] === "λ" && JSON.stringify(decoded[1]) === '{"$object":{"$binary":0}}';
                return encodeJsonPacket([[[[reversed, "processed"]]], {$binary: 42}]);
              }}]])});
            const options = {
              onFrame: (frame: {view: unknown}) => {views.push(frame.view);},
              onOutput: (output: unknown) => {outputs.push(output); finish();},
              onError: (error: unknown) => {extensionErrors.push(String(error)); finish();},
            };
            let close: () => Promise<void>;
            let client: import("../../runtime/application-client.mjs").LeanApplicationClient;
            if (mode === "main") {
              const loaded = await loadLeanWasm(new URL("./extension_application_wasm.manifest.json", location.href));
              client = new LeanApplicationClient({invokeBytes: bytes => loaded.runtime.invokeBytes(bytes)}, provider, options);
              close = async () => {await client.dispose(); loaded.runtime.dispose();};
            } else {
              const loaded = await connectLeanApplicationWorker(new Worker("./application-worker.mjs", {type: "module"}), new URL("./extension_application_wasm.manifest.json", location.href));
              client = loaded.createClient(provider, options);
              close = () => loaded.dispose();
            }
            await client.initialize([[[[expected, "λ"]]], {$object: {$binary: 0}}]);
            await done;
            const exactOutput = (value: unknown): boolean => {
              if (!Array.isArray(value) || !Array.isArray(value[0])) return false;
              const chunk = value[0][0]?.[0];
              return Array.isArray(chunk) && chunk[0] instanceof Uint8Array && chunk[0].length === reversed.length &&
                chunk[0].every((byte: number, index: number) => byte === reversed[index]) && chunk[1] === "processed" &&
                JSON.stringify(value[1]) === '{"$binary":42}';
            };
            await close();
            await provider.dispose();
            extensions.push({mode, exactInput, rawPacket, cleaned, frames: views.length,
              view: exactOutput(views[1]), output: outputs.length === 1 && exactOutput(outputs[0]), errors: extensionErrors});
          }
          return {pureExact, textRejected, modes, codecs, extensions};
        });
        assert.equal(results.pureExact, true);
        assert.equal(results.textRejected, true);
        for (const mode of results.modes) {
          assert.equal(mode.exact, true);
          assert.deepEqual(mode.frames, [0, 1048576, 1048576]);
          assert.equal(mode.packets.length, 2);
          for (const packet of mode.packets) {
            assert.equal(packet.bytes, 1048576);
            assert.equal(packet.size, packet.bytes + packet.metadata + 16);
            assert.ok(packet.metadata < 1024, "binary contents must not appear as text in metadata");
          }
        }
        for (const codec of results.codecs) {
          assert.equal(codec.count, 2);
          assert.equal(codec.initial, true, `${codec.mode} binary initialization/view`);
          assert.equal(codec.message, true, `${codec.mode} binary message/view`);
          assert.equal(codec.outputs, true, `${codec.mode} binary outputs`);
        }
        for (const extension of results.extensions) {
          assert.equal(extension.exactInput, true, `${extension.mode} typed binary extension input`);
          assert.equal(extension.rawPacket, true, `${extension.mode} custom extensions use raw byte attachments`);
          assert.equal(extension.view, true, `${extension.mode} typed binary extension result/view`);
          assert.equal(extension.output, true, `${extension.mode} typed binary extension result/output`);
          assert.equal(extension.frames, 2);
          assert.equal(extension.cleaned, true);
          assert.deepEqual(extension.errors, []);
        }
        assert.deepEqual(errors, []);
      } finally {await browser.close();}
    }
  } finally {await server.close();}
});
