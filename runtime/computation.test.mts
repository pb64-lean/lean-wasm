import assert from "node:assert/strict";
import test from "node:test";
import {IsolatedComputation} from "./computation.mjs";
import {BrowserEffectProvider, combineBrowserHostModules} from "./effect-provider.mjs";

test("isolated computations bound concurrency, cancel queued jobs, and terminate only running jobs", async () => {
  const workers: {finish: (bytes: Uint8Array) => void; stopped: boolean; input?: Uint8Array}[] = [];
  const executor = new IsolatedComputation(() => {
    let finish!: (bytes: Uint8Array) => void;
    const promise = new Promise<Uint8Array>(resolve => {finish = resolve;});
    const state: (typeof workers)[number] = {finish, stopped: false};
    workers.push(state);
    return {invoke: async input => {state.input = input; return promise;}, terminate: () => {state.stopped = true;}};
  }, {maxConcurrent: 1, maxQueued: 1});
  const firstSignal = new AbortController();
  const first = executor.run(new Uint8Array([1]), {signal: firstSignal.signal});
  const queuedSignal = new AbortController();
  const queued = executor.run(new Uint8Array([2]), {signal: queuedSignal.signal});
  await assert.rejects(executor.run(new Uint8Array([3])), /queue is full/);
  assert.equal(workers.length, 1);
  queuedSignal.abort();
  await assert.rejects(queued, /aborted/);
  assert.equal(executor.queued, 0);
  assert.equal(workers[0]!.stopped, false);
  firstSignal.abort();
  await assert.rejects(first, /aborted/);
  assert.equal(workers[0]!.stopped, true);
  const input = new Uint8Array([4]);
  const next = executor.run(input);
  input[0] = 99;
  assert.deepEqual(workers[1]!.input, new Uint8Array([4]));
  const result = new Uint8Array([5]);
  workers[1]!.finish(result);
  assert.deepEqual(await next, new Uint8Array([5]));
  assert.equal(workers[1]!.stopped, true);
  assert.equal(executor.running, 0);
  executor.dispose();
  await assert.rejects(executor.run(input), /disposed/);
});

test("computation deadlines terminate uncooperative work and disposal cancels every queue entry", async () => {
  let terminated = 0;
  const create = () => ({invoke: () => new Promise<Uint8Array>(() => {}), terminate: () => {terminated++;}});
  const executor = new IsolatedComputation(create, {maxConcurrent: 1, timeoutMs: 15});
  await assert.rejects(executor.run(new Uint8Array()), /deadline/);
  assert.equal(terminated, 1);
  const active = executor.run(new Uint8Array());
  const queued = executor.run(new Uint8Array());
  executor.dispose();
  await assert.rejects(active, /disposed/);
  await assert.rejects(queued, /disposed/);
  assert.equal(terminated, 2);
  assert.equal(executor.running, 0);
  assert.equal(executor.queued, 0);
});

test("named computations preserve raw bytes, declared capabilities, and request cancellation", async () => {
  let terminated = false;
  const executor = new IsolatedComputation(() => ({
    invoke: () => new Promise<Uint8Array>(() => {}), terminate: () => {terminated = true;},
  }));
  const modules = combineBrowserHostModules([{computations: new Map([["example.work", executor]])}]);
  assert.throws(() => combineBrowserHostModules([{computations: modules.computations}, {computations: modules.computations}]), /duplicate computation/);
  const denied = new BrowserEffectProvider({}, {allowedCapabilities: [], computations: modules.computations});
  const call = {version: 2 as const, requestId: "1", scope: denied.openScope(), operation: {kind: "compute" as const, name: "example.work", payload: new Uint8Array([0, 255])}};
  const failure = await denied.handle(call);
  assert.equal(failure.kind, "failure");
  if (failure.kind === "failure") assert.equal(failure.error.code, "unavailable");
  await denied.dispose();
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["computation:example.work"], computations: modules.computations});
  const scope = provider.openScope();
  const pending = provider.handle({...call, scope});
  provider.cancel(scope, "1");
  const completion = await pending;
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "cancelled");
  assert.equal(terminated, true);
  await provider.dispose();
});
