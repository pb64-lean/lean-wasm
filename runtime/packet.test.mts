import assert from "node:assert/strict";
import test from "node:test";
import {decodeJsonPacket, decodePacket, encodeJsonPacket, encodePacket, packetBytes, restorePacketValue} from "./packet.mjs";

test("binary packets preserve raw bytes and resolve only explicitly typed references", () => {
  const bytes = Uint8Array.from({length: 1024 * 1024}, (_, index) => index % 256);
  const encoded = encodeJsonPacket({bytes, ordinary: {$binary: 99}, empty: new Uint8Array()});
  assert.equal(encoded.byteLength, bytes.length + 103);
  const packet = decodePacket(encoded);
  const metadata = JSON.parse(packet.metadata);
  assert.deepEqual(packetBytes(metadata.bytes, packet.attachments, bytes.length), bytes);
  assert.deepEqual(metadata.ordinary, {$object: {$binary: 99}});
  assert.deepEqual(restorePacketValue(metadata, packet.attachments), {bytes, ordinary: {$binary: 99}, empty: new Uint8Array()});
  assert.deepEqual(packetBytes(metadata.empty, packet.attachments, 0), new Uint8Array());
  assert.throws(() => packetBytes(metadata.ordinary, packet.attachments, bytes.length));
  assert.throws(() => packetBytes(metadata.bytes, packet.attachments, bytes.length - 1));
});

test("binary packets reject malformed framing, lengths, references and metadata", () => {
  const valid = encodePacket({metadata: "λ", attachments: [new Uint8Array([0, 255, 128])]});
  assert.deepEqual(decodePacket(valid), {metadata: "λ", attachments: [new Uint8Array([0, 255, 128])]});
  for (let size = 0; size < valid.length; size++) assert.throws(() => decodePacket(valid.subarray(0, size)));
  assert.throws(() => decodePacket(new Uint8Array([...valid, 0])));
  assert.throws(() => decodePacket(valid, {maxBytes: valid.length - 1}));
  assert.throws(() => decodePacket(valid, {maxAttachments: 0}));
  const badUtf8 = valid.slice(); badUtf8[16] = 255;
  assert.throws(() => decodePacket(badUtf8));
  const badCount = valid.slice(); new DataView(badCount.buffer).setUint32(8, 0xffffffff, true);
  assert.throws(() => decodePacket(badCount));
  assert.throws(() => encodePacket({metadata: String.fromCharCode(0xd800), attachments: []}));
  for (const value of [null, {$binary: -1}, {$binary: 0.5}, {$binary: 0, extra: true}]) {
    assert.throws(() => packetBytes(value, [new Uint8Array()], 1));
  }
});

function nest(depth: number, value: unknown): unknown {
  for (let index = 0; index < depth; index++) value = [value];
  return value;
}

test("packet encoding and decoding count the same 128 containers, including attachment and escape wrappers", () => {
  for (const [depth, leaf] of [[128, 0], [127, {}], [127, Uint8Array.of(42)], [126, {$binary: 0}]] as const) {
    const atLimit = nest(depth, leaf);
    assert.deepEqual(decodeJsonPacket(encodeJsonPacket(atLimit)), atLimit);
    assert.throws(() => encodeJsonPacket([atLimit]), /nest/);
    const packet = decodePacket(encodeJsonPacket(atLimit));
    assert.throws(() => decodeJsonPacket(encodePacket({...packet, metadata: `[${packet.metadata}]`})), /nest/);
  }
  const date = new Date(0);
  assert.deepEqual(decodeJsonPacket(encodeJsonPacket(nest(128, date))), nest(128, date.toISOString()));
  const recursive = (): unknown => ({toJSON: recursive});
  assert.throws(() => encodeJsonPacket(recursive()), /nest/);
});

test("packet encoding validates callable toJSON replacements and rejects lone surrogates", () => {
  const callable = (value: unknown) => Object.assign(() => {}, {toJSON: () => value});
  const nested = nest(128, 0);
  assert.deepEqual(decodeJsonPacket(encodeJsonPacket(callable(nested))), nested);
  assert.throws(() => encodeJsonPacket(callable([nested])), /nest/);
  assert.deepEqual(decodeJsonPacket(encodeJsonPacket(callable({$binary: 1}))), {$binary: 1});
  assert.throws(() => encodeJsonPacket("\ud800"), /surrogate/);
  assert.throws(() => encodeJsonPacket({"\udfff": 1}), /surrogate/);
});

test("packet values distinguish bytes from every reserved ordinary object shape", () => {
  const value = {nested: [{$binary: 0}, {$object: {$binary: 0}}, {$object: {$object: null}}], bytes: new Uint8Array([0, 255])};
  const packet = decodePacket(encodeJsonPacket(value));
  assert.deepEqual(decodeJsonPacket(encodeJsonPacket(value)), value);
  assert.throws(() => decodeJsonPacket(encodePacket({metadata: '{"duplicate":1,"duplicate":2}', attachments: []})), /duplicate/i);
  assert.deepEqual(restorePacketValue(JSON.parse(packet.metadata), packet.attachments), value);
  assert.throws(() => restorePacketValue({$binary: 1}, packet.attachments));
  assert.throws(() => restorePacketValue({$object: 1}, packet.attachments));
  const cyclic: {self?: unknown} = {}; cyclic.self = cyclic;
  assert.throws(() => encodeJsonPacket(cyclic), /cycle/);
});
