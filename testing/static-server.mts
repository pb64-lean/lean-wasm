import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, stat } from "node:fs/promises";

export interface StaticServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly contentSecurityPolicy?: string;
  readonly crossOriginIsolated?: boolean;
}

export interface StaticServer {
  readonly origin: string;
  close(): Promise<void>;
}

const contentTypes: Readonly<Record<string, string>> = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
});

const defaultCsp = [
  "default-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "script-src 'self' blob: 'wasm-unsafe-eval'",
  "style-src 'self'",
].join("; ");

function requestPath(root: string, url: URL): string | undefined {
  let decoded: string;
  try { decoded = decodeURIComponent(url.pathname); }
  catch { return undefined; }
  if (decoded.includes("\0")) return undefined;
  const candidate = resolve(root, "." + decoded);
  return candidate === root || candidate.startsWith(root + sep) ? candidate : undefined;
}

function requestUrl(target: string | undefined): URL | undefined {
  if (target === undefined || !target.startsWith("/")) return undefined;
  try { return new URL("http://localhost" + target); }
  catch { return undefined; }
}

function directoryLocation(url: URL): string {
  const pathname = "/" + url.pathname.replace(/^\/+/, "");
  return pathname + "/" + url.search;
}

export async function serveStatic(rootUrl: URL, options: StaticServerOptions = {}): Promise<StaticServer> {
  const root = resolve(fileURLToPath(rootUrl));
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new RangeError("port must be from 0 through 65535");
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }
      const url = requestUrl(request.url);
      if (url === undefined) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      let path = requestPath(root, url);
      if (path === undefined) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      if ((await stat(path)).isDirectory()) {
        if (!url.pathname.endsWith("/")) {
          response.writeHead(308, {
            "Cache-Control": "no-store",
            "Content-Length": 0,
            Location: directoryLocation(url),
          }).end();
          return;
        }
        path = resolve(path, "index.html");
      }
      const body = await readFile(path);
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Length": body.byteLength,
        "Content-Security-Policy": options.contentSecurityPolicy ?? defaultCsp,
        "Content-Type": contentTypes[extname(path)] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        ...(options.crossOriginIsolated ? {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
        } : {}),
      });
      response.end(request.method === "HEAD" ? undefined : body);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
    }
  });
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(port, host, accept);
  });
  const address = server.address() as AddressInfo;
  return Object.freeze({
    origin: `http://${address.address.includes(":") ? `[${address.address}]` : address.address}:${address.port}`,
    close: () => new Promise<void>((accept, reject) => {
      server.close(error => error === undefined ? accept() : reject(error));
      server.closeAllConnections();
    }),
  });
}
