import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type * as Playwright from "playwright-core";

interface BrowserConfiguration {
  readonly browsers: string;
  readonly driver: string;
  readonly mesa?: string;
  readonly playwright: string;
}

export type BrowserTools = typeof Playwright & {
  readonly configuration: BrowserConfiguration;
};

export async function browserTools(): Promise<BrowserTools> {
  const path = process.env.LEAN_WASM_BROWSER_TOOLS;
  if (path === undefined) throw new Error("LEAN_WASM_BROWSER_TOOLS is not set; use the browser_test Bazel macro");
  const configuration = JSON.parse(await readFile(path, "utf8")) as BrowserConfiguration;
  process.env.PLAYWRIGHT_BROWSERS_PATH = configuration.browsers;
  process.env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "1";
  if (process.platform === "linux") {
    process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = `ubuntu24.04-${process.arch === "arm64" ? "arm64" : "x64"}`;
  }
  if (configuration.mesa !== undefined && configuration.mesa !== "") {
    process.env.LIBGL_ALWAYS_SOFTWARE = "1";
    process.env.__EGL_VENDOR_LIBRARY_FILENAMES = configuration.mesa + "/share/glvnd/egl_vendor.d/50_mesa.json";
    process.env.LD_LIBRARY_PATH = configuration.mesa + "/lib";
  }
  const driver = await import(pathToFileURL(configuration.driver).href) as typeof Playwright;
  return { ...driver, configuration } as BrowserTools;
}
