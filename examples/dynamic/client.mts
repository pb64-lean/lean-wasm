import { browserWorkerTransport } from "../../runtime/worker-transport.mjs";

const output = document.querySelector("#result");
if (!(output instanceof HTMLOutputElement)) throw new Error("missing output");
const worker = new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" });
const transport = browserWorkerTransport(worker);
worker.onmessage = event => {
  if (typeof event.data !== "string") throw new Error("dynamic worker returned a non-string result");
  output.value = event.data;
  output.dataset.ready = "true";
  transport.terminate?.();
};
worker.onerror = event => {
  output.value = `${event.message} (${event.filename}:${event.lineno}:${event.colno})`;
  output.dataset.error = "true";
  transport.terminate?.();
};
