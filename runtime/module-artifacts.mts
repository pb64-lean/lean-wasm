export const DEVELOPMENT_MODULE_PACK_SCHEMA = 2 as const;

export const moduleArtifactSuffixes = [
  ".olean", ".olean.server", ".olean.private", ".ir.sig", ".ir",
] as const;

/** Module names may contain Unicode and quoted Lean identifiers. Only canonical
 * relative filesystem paths are accepted; no normalization changes their names. */
export function moduleArtifactBase(path: string): string | undefined {
  if (path.length > 4096 || /[\\\u0000-\u001f\u007f\ud800-\udfff]/u.test(path)) return undefined;
  const suffix = moduleArtifactSuffixes.find(suffix => path.endsWith(suffix));
  if (!suffix) return undefined;
  const base = path.slice(0, -suffix.length);
  if (base.split("/").some(segment => segment === "" || segment === "." || segment === "..")) return undefined;
  return base;
}

const headerDecoder = new TextDecoder();

/** The v2 artifact header has the same first 80 bytes on both word sizes.
 * Word size comes from the producer provenance, since the header does not encode it. */
export function moduleArtifactHeaderError(bytes: Uint8Array, revision: string): string | undefined {
  if (bytes.byteLength < 84 || headerDecoder.decode(bytes.subarray(0, 5)) !== "olean" || bytes[5] !== 2 || bytes[6] !== 0) {
    return "unsupported serialized layout";
  }
  if (headerDecoder.decode(bytes.subarray(40, 80)) !== revision) return "serialized module revision mismatch";
  return undefined;
}
