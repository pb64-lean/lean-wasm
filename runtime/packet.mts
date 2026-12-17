import { hasUnpairedUtf16Surrogate, MAX_JSON_DEPTH, parseStrictJson } from "./strict-json.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export const DEFAULT_PACKET_BYTE_LIMIT = 64 * 1024 * 1024;

export interface BinaryPacket {
  readonly metadata: string;
  readonly attachments: readonly Uint8Array[];
}

export interface PacketLimits {
  readonly maxBytes?: number;
  readonly maxAttachments?: number;
}

const magic = [76, 87, 80, 1] as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

function limits(options: PacketLimits): {maxBytes: number; maxAttachments: number} {
  const maxBytes = options.maxBytes ?? DEFAULT_PACKET_BYTE_LIMIT;
  const maxAttachments = options.maxAttachments ?? 4096;
  for (const value of [maxBytes, maxAttachments]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError("invalid binary packet limit");
  }
  return {maxBytes, maxAttachments};
}

export function encodePacket(packet: BinaryPacket, options: PacketLimits = {}): Uint8Array<ArrayBuffer> {
  const {maxBytes, maxAttachments} = limits(options);
  if (hasUnpairedUtf16Surrogate(packet.metadata)) throw new TypeError("packet metadata contains malformed Unicode");
  if (packet.attachments.length > maxAttachments) throw new RangeError("packet has too many attachments");
  const metadata = encoder.encode(packet.metadata);
  let size = 12 + 4 * packet.attachments.length + metadata.byteLength;
  for (const bytes of packet.attachments) {
    if (!isUint8Array(bytes)) throw new TypeError("packet attachments must be Uint8Array values");
    size += bytes.byteLength;
  }
  if (size > maxBytes) throw new RangeError("binary packet exceeds its byte limit");
  const output = new Uint8Array(size);
  output.set(magic);
  const view = new DataView(output.buffer);
  view.setUint32(4, metadata.byteLength, true);
  view.setUint32(8, packet.attachments.length, true);
  packet.attachments.forEach((bytes, index) => view.setUint32(12 + 4 * index, bytes.byteLength, true));
  let offset = 12 + 4 * packet.attachments.length;
  output.set(metadata, offset);
  offset += metadata.byteLength;
  for (const bytes of packet.attachments) { output.set(bytes, offset); offset += bytes.byteLength; }
  return output;
}

export function decodePacket(input: Uint8Array, options: PacketLimits = {}): BinaryPacket {
  const {maxBytes, maxAttachments} = limits(options);
  if (!isUint8Array(input) || input.byteLength < 12 || input.byteLength > maxBytes ||
      magic.some((byte, index) => input[index] !== byte)) throw new TypeError("invalid binary packet header or size");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const metadataLength = view.getUint32(4, true);
  const count = view.getUint32(8, true);
  if (count > maxAttachments || count > (input.byteLength - 12) / 4) throw new RangeError("invalid binary packet attachment count");
  let offset = 12 + count * 4;
  if (metadataLength > input.byteLength - offset) throw new TypeError("truncated binary packet metadata");
  const metadata = decoder.decode(input.subarray(offset, offset + metadataLength));
  offset += metadataLength;
  const attachments: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const size = view.getUint32(12 + index * 4, true);
    if (size > input.byteLength - offset) throw new TypeError("truncated binary packet attachment");
    attachments.push(new Uint8Array(input.buffer, input.byteOffset + offset, size));
    offset += size;
  }
  if (offset !== input.byteLength) throw new TypeError("binary packet contains trailing bytes");
  return {metadata, attachments};
}

export function encodeJsonPacket(value: unknown, options: PacketLimits = {}): Uint8Array<ArrayBuffer> {
  const attachments: Uint8Array[] = [];
  const ancestors = new Set<object>();
  const visit = (item: unknown, key: string, depth: number): unknown => {
    if (item === null || (typeof item !== "object" && typeof item !== "function")) return item;
    if (ancestors.has(item)) throw new TypeError("packet metadata contains a cycle");
    ancestors.add(item);
    try {
      const binary = isUint8Array(item);
      if (!binary && "toJSON" in item && typeof item.toJSON === "function") {
        // Replacements add no wire containers, but a chain of fresh replacements must still terminate.
        if (ancestors.size - depth > MAX_JSON_DEPTH) throw new RangeError("packet toJSON exceeds its nesting limit");
        return visit(item.toJSON(key), key, depth);
      }
      if (typeof item === "function") return undefined;
      if (depth >= MAX_JSON_DEPTH) throw new RangeError("packet metadata exceeds its nesting limit");
      if (binary) {
        const index = attachments.length;
        attachments.push(item);
        return {$binary: index};
      }
      if (Array.isArray(item)) return item.map((entry, index) => visit(entry, String(index), depth + 1));
      const result = Object.fromEntries(Object.entries(item).map(([name, entry]) => [name, visit(entry, name, depth + 1)]));
      const keys = Object.keys(result).filter(name => result[name] !== undefined && typeof result[name] !== "symbol");
      return keys.length === 1 && (keys[0] === "$binary" || keys[0] === "$object") ? {$object: result} : result;
    } finally { ancestors.delete(item); }
  };
  const metadata = JSON.stringify(visit(value, "", 0));
  if (metadata === undefined) throw new TypeError("packet metadata must be JSON serializable");
  // Validate the final wrappers and any lone surrogates escaped by JSON.stringify.
  parseStrictJson(metadata);
  return encodePacket({metadata, attachments}, options);
}

export function decodeJsonPacket(input: Uint8Array, options: PacketLimits = {}): unknown {
  const packet = decodePacket(input, options);
  return restorePacketValue(parseStrictJson(packet.metadata), packet.attachments);
}

/** Restore application values, including nested byte arrays and escaped ordinary objects. */
export function restorePacketValue(value: unknown, attachments: readonly Uint8Array[]): unknown {
  if (Array.isArray(value)) return value.map(item => restorePacketValue(item, attachments));
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && "$binary" in value) return Uint8Array.from(packetBytes(value, attachments, 0xffffffff));
  let members = value;
  if (keys.length === 1 && "$object" in value) {
    if (value.$object === null || typeof value.$object !== "object" || Array.isArray(value.$object)) throw new TypeError("invalid escaped packet object");
    members = value.$object;
  }
  return Object.fromEntries(Object.entries(members).map(([key, item]) => [key, restorePacketValue(item, attachments)]));
}

/** Resolve only byte-typed fields, so ordinary JSON objects retain their meaning. */
export function packetBytes(value: unknown, attachments: readonly Uint8Array[], maximum: number): Uint8Array {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 1 || !("$binary" in value)) throw new TypeError("expected binary attachment reference");
  const index = value.$binary;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= attachments.length) throw new TypeError("invalid binary attachment reference");
  const bytes = attachments[index];
  if (!isUint8Array(bytes)) throw new TypeError("packet attachments must be Uint8Array values");
  if (bytes.byteLength > maximum) throw new RangeError("binary attachment exceeds its byte limit");
  return bytes;
}
