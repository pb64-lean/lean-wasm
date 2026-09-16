import type { LeanWasmRuntime } from "./loader.mjs";
import type { ResourceScope } from "./scope.mjs";
import { WorkerHost } from "./worker-host.mjs";
import type { WorkerHostOptions } from "./worker-host.mjs";
import type { WorkerTransport } from "./worker-transport.mjs";

export function installRuntimeWorker(
  scope: ResourceScope,
  transport: WorkerTransport,
  runtime: LeanWasmRuntime,
  options: WorkerHostOptions = {},
): WorkerHost {
  scope.defer(() => runtime.dispose());
  return WorkerHost.scoped(scope, transport, {
    invoke: body => runtime.invokeBytes(body),
    // Acknowledge only after Lean's task manager and Emscripten pthreads stop.
    // Disposing the whole scope here would remove the host before its reply.
    dispose: () => { runtime.dispose(); return new Uint8Array(); },
  }, options);
}
