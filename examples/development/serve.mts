import { serveStatic } from "../../testing/static-server.mjs";

const server = await serveStatic(new URL("./site/", import.meta.url), {
  host: "0.0.0.0",
  port: process.env.PORT === undefined ? 8081 : Number(process.env.PORT),
  crossOriginIsolated: true,
});
console.log(`Lean compiler: ${server.origin.replace("0.0.0.0", "127.0.0.1")}/examples/development/`);
process.once("SIGINT", () => { void server.close(); });
process.once("SIGTERM", () => { void server.close(); });
