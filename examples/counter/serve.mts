import { serveStatic } from "../../testing/static-server.mjs";

const requestedPort = process.env.PORT === undefined ? 8080 : Number(process.env.PORT);
const server = await serveStatic(new URL("./site/", import.meta.url), {
  host: "0.0.0.0",
  port: requestedPort,
});

const shownOrigin = server.origin.replace("0.0.0.0", "127.0.0.1").replace("[::]", "127.0.0.1");
console.log(`Lean/Wasm example: ${shownOrigin}/examples/counter/`);

let closing = false;
const close = async (): Promise<void> => {
  if (closing) return;
  closing = true;
  await server.close();
};
process.once("SIGINT", () => { void close(); });
process.once("SIGTERM", () => { void close(); });
await new Promise<void>(accept => process.once("beforeExit", accept));
