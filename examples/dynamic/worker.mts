import { createBrokeredWorkerConstructor, loadLeanWasmDynamic } from "../../runtime/index.mjs";

const mainUrl = new URL("./host_wasm.manifest.json", import.meta.url);
const loaded = await loadLeanWasmDynamic(mainUrl, {
  moduleOptions: { pthreadWorkerConstructor: createBrokeredWorkerConstructor(globalThis) },
});
try {
  const sideUrl = new URL("./side_module.side.manifest.json", import.meta.url);
  const manifestValue: unknown = await (await fetch(sideUrl)).json();
  if (manifestValue === null || typeof manifestValue !== "object" || Array.isArray(manifestValue)) {
    throw new Error("side manifest is not an object");
  }
  const manifest = manifestValue as Record<string, unknown>;
  const originalMain = manifest.main;
  if (originalMain === null || typeof originalMain !== "object" || Array.isArray(originalMain)) {
    throw new Error("side manifest main identity is not an object");
  }
  const rejection = async (candidate: Record<string, unknown>): Promise<string> => {
    try {
      await loaded.host.loadSideModule(candidate, { baseUrl: sideUrl });
      return "accepted";
    } catch (error) {
      return String(error);
    }
  };
  const mainMismatch = await rejection({
    ...manifest,
    main: { ...(originalMain as Record<string, unknown>), wasmSha256: "0".repeat(64) },
  });
  const digestMismatch = await rejection({ ...manifest, sha256: "0".repeat(64) });
  const side = await loaded.host.loadSideModule(manifest, { baseUrl: sideUrl });
  const first = side.invokeText("alpha");
  const same = await loaded.host.loadSideModule(manifest, { baseUrl: sideUrl });
  const second = same.invokeText("beta");
  const binary = await loaded.host.loadSideModule(new URL("./byte_module.side.manifest.json", import.meta.url));
  const input = Uint8Array.from({length: 1024 * 1024}, (_, index) => index % 256);
  const output = binary.invokeBytes(input);
  let textRejected = false;
  try { binary.invokeText("not a byte request"); } catch { textRejected = true; }
  const binaryRoundTrip = output.length === input.length &&
    output.every((value, index) => value === (input[index]! ^ 255)) &&
    input.every((value, index) => value === index % 256) &&
    binary.invokeBytes(new Uint8Array()).length === 0 && textRejected;
  const unicode = await loaded.host.loadSideModule(new URL("./unicode_module.side.manifest.json", import.meta.url));
  globalThis.postMessage(JSON.stringify({
    host: loaded.host.invokeText("ready"),
    first,
    second,
    binaryRoundTrip,
    unicode: unicode.invokeText("輸入"),
    initializedOnce: first === "side:1:alpha" && second === "side:2:beta",
    reused: side === same,
    mainMismatchRejected: mainMismatch.includes("different main runtime artifact"),
    digestMismatchRejected: digestMismatch.includes("side-module SHA-256 mismatch"),
  }));
} finally {
  loaded.host.dispose();
}
