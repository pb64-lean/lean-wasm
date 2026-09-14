import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { serveStatic } from "./static-server.mjs";
import type { StaticServer } from "./static-server.mjs";

interface Response {
  readonly status: number;
  readonly location?: string;
  readonly body: string;
}

function request(origin: string, path: string, method: "GET" | "HEAD" = "GET"): Promise<Response> {
  const target = new URL(origin);
  return new Promise((resolve, reject) => {
    const pending = httpRequest({
      hostname: target.hostname,
      method,
      path,
      port: target.port,
      protocol: target.protocol,
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("error", reject);
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        ...(response.headers.location === undefined ? {} : { location: response.headers.location }),
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    pending.on("error", reject);
    pending.end();
  });
}

test("the static server redirects directories without changing their origin", async () => {
  const root = await mkdtemp(join(tmpdir(), "lean-wasm-static-server-"));
  let server: StaticServer | undefined;
  try {
    await mkdir(join(root, "examples", "counter"), { recursive: true });
    await writeFile(join(root, "index.html"), "root page");
    await writeFile(join(root, "client.mjs"), "export const loaded = true;\n");
    await writeFile(join(root, "examples", "counter", "index.html"), "counter page");

    server = await serveStatic(pathToFileURL(root));

    const directory = await request(server.origin, "/examples/counter?mode=dev&next=%2F");
    assert.equal(directory.status, 308);
    assert.equal(directory.location, "/examples/counter/?mode=dev&next=%2F");
    assert.equal(directory.body, "");

    const head = await request(server.origin, "/examples/counter?mode=head", "HEAD");
    assert.equal(head.status, 308);
    assert.equal(head.location, "/examples/counter/?mode=head");
    assert.equal(head.body, "");

    const doubledSlash = await request(server.origin, "//examples/counter?mode=safe");
    assert.equal(doubledSlash.status, 308);
    assert.equal(doubledSlash.location, "/examples/counter/?mode=safe");
    assert.equal(doubledSlash.location?.startsWith("//"), false);

    const indexed = await request(server.origin, "/examples/counter/?mode=dev");
    assert.equal(indexed.status, 200);
    assert.equal(indexed.body, "counter page");

    const rootPage = await request(server.origin, "/");
    assert.equal(rootPage.status, 200);
    assert.equal(rootPage.body, "root page");

    const file = await request(server.origin, "/client.mjs");
    assert.equal(file.status, 200);
    assert.equal(file.location, undefined);
    assert.equal(file.body, "export const loaded = true;\n");

    const missing = await request(server.origin, "/missing");
    assert.equal(missing.status, 404);
    assert.equal(missing.body, "Not found");
  } finally {
    if (server !== undefined) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
