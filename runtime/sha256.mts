import { abortReason } from "./errors.mjs";

const roundConstants = Uint32Array.of(
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
);

const blockBytes = 64;
const bytesPerYield = 256 * 1024;

const rotateRight = (value: number, amount: number): number =>
  (value >>> amount) | (value << (32 - amount));

function requireBytes(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("SHA-256 input must be a Uint8Array");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

async function yieldToHost(): Promise<void> {
  const hostScheduler = (globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  }).scheduler;
  if (typeof hostScheduler?.yield === "function") {
    await hostScheduler.yield();
    return;
  }
  await new Promise<void>(resolve => globalThis.setTimeout(resolve, 0));
}

class Sha256State {
  #h0 = 0x6a09e667;
  #h1 = 0xbb67ae85;
  #h2 = 0x3c6ef372;
  #h3 = 0xa54ff53a;
  #h4 = 0x510e527f;
  #h5 = 0x9b05688c;
  #h6 = 0x1f83d9ab;
  #h7 = 0x5be0cd19;
  readonly #schedule = new Uint32Array(64);

  compress(block: Uint8Array, offset: number): void {
    const schedule = this.#schedule;
    for (let index = 0; index < 16; index += 1) {
      const base = offset + index * 4;
      schedule[index] = (
        (block[base]! << 24) |
        (block[base + 1]! << 16) |
        (block[base + 2]! << 8) |
        block[base + 3]!
      ) >>> 0;
    }
    for (let index = 16; index < 64; index += 1) {
      const before15 = schedule[index - 15]!;
      const before2 = schedule[index - 2]!;
      const sigma0 = rotateRight(before15, 7) ^ rotateRight(before15, 18) ^ (before15 >>> 3);
      const sigma1 = rotateRight(before2, 17) ^ rotateRight(before2, 19) ^ (before2 >>> 10);
      schedule[index] = (
        schedule[index - 16]! + sigma0 + schedule[index - 7]! + sigma1
      ) >>> 0;
    }

    let a = this.#h0;
    let b = this.#h1;
    let c = this.#h2;
    let d = this.#h3;
    let e = this.#h4;
    let f = this.#h5;
    let g = this.#h6;
    let h = this.#h7;
    for (let index = 0; index < 64; index += 1) {
      const sigma1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temporary1 = (h + sigma1 + choose + roundConstants[index]! + schedule[index]!) >>> 0;
      const sigma0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temporary2 = (sigma0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temporary1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temporary1 + temporary2) >>> 0;
    }

    this.#h0 = (this.#h0 + a) >>> 0;
    this.#h1 = (this.#h1 + b) >>> 0;
    this.#h2 = (this.#h2 + c) >>> 0;
    this.#h3 = (this.#h3 + d) >>> 0;
    this.#h4 = (this.#h4 + e) >>> 0;
    this.#h5 = (this.#h5 + f) >>> 0;
    this.#h6 = (this.#h6 + g) >>> 0;
    this.#h7 = (this.#h7 + h) >>> 0;
  }

  finish(bytes: Uint8Array, completeBytes: number): string {
    const remaining = bytes.byteLength - completeBytes;
    const finalLength = remaining < 56 ? 64 : 128;
    const finalBlocks = new Uint8Array(finalLength);
    finalBlocks.set(bytes.subarray(completeBytes));
    finalBlocks[remaining] = 0x80;
    const lengthView = new DataView(finalBlocks.buffer);
    const bitLengthHigh = Math.floor(bytes.byteLength / 0x20000000);
    const bitLengthLow = (bytes.byteLength * 8) >>> 0;
    lengthView.setUint32(finalLength - 8, bitLengthHigh, false);
    lengthView.setUint32(finalLength - 4, bitLengthLow, false);
    for (let offset = 0; offset < finalLength; offset += blockBytes) this.compress(finalBlocks, offset);

    return [this.#h0, this.#h1, this.#h2, this.#h3, this.#h4, this.#h5, this.#h6, this.#h7]
      .map(value => value.toString(16).padStart(8, "0"))
      .join("");
  }
}

function completeLength(bytes: Uint8Array): number {
  return bytes.byteLength - (bytes.byteLength % blockBytes);
}

/** Computes a lowercase SHA-256 digest without depending on host cryptography APIs. */
export function sha256Hex(bytes: Uint8Array): string {
  requireBytes(bytes);
  const state = new Sha256State();
  const completeBytes = completeLength(bytes);
  for (let offset = 0; offset < completeBytes; offset += blockBytes) state.compress(bytes, offset);
  return state.finish(bytes, completeBytes);
}

/**
 * Computes SHA-256 cooperatively when host cryptography is unavailable.
 *
 * Large inputs are divided into bounded batches so rendering, input, and abort delivery can run
 * between them. The bytes remain borrowed until the returned promise settles and must not be
 * mutated by the caller in the meantime.
 */
export async function sha256HexAsync(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  requireBytes(bytes);
  throwIfAborted(signal);

  const state = new Sha256State();
  const completeBytes = completeLength(bytes);
  for (let batchStart = 0; batchStart < completeBytes; batchStart += bytesPerYield) {
    const batchEnd = Math.min(batchStart + bytesPerYield, completeBytes);
    for (let offset = batchStart; offset < batchEnd; offset += blockBytes) state.compress(bytes, offset);
    if (batchEnd < completeBytes) {
      throwIfAborted(signal);
      await yieldToHost();
      throwIfAborted(signal);
    }
  }

  throwIfAborted(signal);
  return state.finish(bytes, completeBytes);
}
