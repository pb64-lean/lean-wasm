import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { sha256Hex, sha256HexAsync } from "./sha256.mjs";

const encoder = new TextEncoder();

test("SHA-256 matches the FIPS 180-4 example vectors", () => {
  const vectors = [
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ] as const;
  for (const [message, digest] of vectors) assert.equal(sha256Hex(encoder.encode(message)), digest);
  assert.equal(
    sha256Hex(new Uint8Array(1_000_000).fill("a".charCodeAt(0))),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
});

test("SHA-256 handles the empty input and every padding boundary", () => {
  assert.equal(
    sha256Hex(new Uint8Array()),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  for (const length of [1, 7, 31, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1024]) {
    const storage = new Uint8Array(length + 19);
    for (let index = 0; index < storage.length; index += 1) {
      storage[index] = (index * 131 + length * 17) & 0xff;
    }
    const input = storage.subarray(11, 11 + length);
    const expected = createHash("sha256").update(input).digest("hex");
    assert.equal(sha256Hex(input), expected, `input length ${length}`);
  }
});

test("SHA-256 rejects values outside its byte-oriented interface", () => {
  assert.throws(() => sha256Hex("abc" as unknown as Uint8Array), TypeError);
});

test("asynchronous SHA-256 yields to the host and matches the synchronous digest", async () => {
  const input = new Uint8Array(2 * 1024 * 1024 + 17);
  for (let index = 0; index < input.byteLength; index += 1) input[index] = (index * 37 + 11) & 0xff;

  let hostTaskRan = false;
  setTimeout(() => { hostTaskRan = true; }, 0);
  const actual = await sha256HexAsync(input);

  assert.equal(actual, sha256Hex(input));
  assert.equal(actual, createHash("sha256").update(input).digest("hex"));
  assert.equal(hostTaskRan, true);
});

test("asynchronous SHA-256 observes cancellation between bounded batches", async () => {
  const controller = new AbortController();
  const reason = new Error("hashing cancelled");
  setTimeout(() => controller.abort(reason), 0);

  await assert.rejects(
    () => sha256HexAsync(new Uint8Array(2 * 1024 * 1024), controller.signal),
    error => error === reason,
  );

  const alreadyAborted = new AbortController();
  alreadyAborted.abort(reason);
  await assert.rejects(
    () => sha256HexAsync(new Uint8Array(), alreadyAborted.signal),
    error => error === reason,
  );
});
