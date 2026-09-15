import { installLeanApplicationWorker } from "../../runtime/application-worker.mjs";
import type { WorkerGlobalEndpoint } from "../../runtime/worker-transport.mjs";
import { decodePacket } from "../../runtime/packet.mjs";
import { WORKER_PROTOCOL } from "../../runtime/worker-protocol.mjs";

const endpoint = globalThis as unknown as WorkerGlobalEndpoint;
endpoint.addEventListener("message", event => {
  const message = event.data as {protocol?: string; kind?: string; method?: string; body?: unknown};
  if (message.protocol !== WORKER_PROTOCOL || message.kind !== "request" ||
      message.method !== "invoke" || !(message.body instanceof Uint8Array)) return;
  const command = JSON.parse(message.body[0] === 76 ? decodePacket(message.body).metadata : new TextDecoder().decode(message.body));
  if (command === true) endpoint.postMessage({kind: "entering-computation"});
  if (command.kind === "dispatch" && command.payload === "hang") endpoint.postMessage({kind: "entering-hang"});
});
await installLeanApplicationWorker(endpoint);
