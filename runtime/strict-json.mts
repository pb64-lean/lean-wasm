/** Errors for JSON constraints that `JSON.parse` does not enforce. */
export class StrictJsonError extends SyntaxError {
  readonly code: "duplicate-key" | "nesting-limit" | "unicode";

  constructor(code: StrictJsonError["code"], message: string) {
    super(message);
    this.name = "StrictJsonError";
    this.code = code;
  }
}

export function hasUnpairedUtf16Surrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Parses JSON while rejecting duplicate object keys, excessive nesting, and
 * strings that decode to ill-formed UTF-16. Escaped and literal object keys
 * are compared after JSON string decoding.
 */
export function parseStrictJson(source: string): unknown {
  if (typeof source !== "string") throw new TypeError("JSON source must be a string");
  let index = 0;
  const syntax = (message: string): never => {
    throw new SyntaxError(`${message} at character ${index}`);
  };
  const whitespace = (value: string | undefined): boolean =>
    value === " " || value === "\t" || value === "\n" || value === "\r";
  const skipWhitespace = (): void => {
    while (whitespace(source[index])) index += 1;
  };
  const stringToken = (): string => {
    if (source[index] !== '"') syntax("expected a JSON string");
    const start = index;
    index += 1;
    for (;;) {
      const character = source[index];
      if (character === undefined) syntax("unterminated JSON string");
      index += 1;
      if (character === '"') {
        const decoded: unknown = JSON.parse(source.slice(start, index));
        if (typeof decoded !== "string") return syntax("invalid JSON string");
        if (hasUnpairedUtf16Surrogate(decoded)) {
          throw new StrictJsonError("unicode", "contains an unpaired UTF-16 surrogate");
        }
        return decoded;
      }
      if (character === "\\") {
        if (source[index] === undefined) syntax("unterminated JSON escape");
        index += 1;
      }
    }
  };
  const value = (depth: number): void => {
    if (depth > 128) {
      throw new StrictJsonError("nesting-limit", "exceeds 128 nested JSON containers");
    }
    skipWhitespace();
    const first = source[index];
    if (first === "{") {
      index += 1;
      skipWhitespace();
      if (source[index] === "}") { index += 1; return; }
      const keys = new Set<string>();
      for (;;) {
        const key = stringToken();
        if (keys.has(key)) {
          throw new StrictJsonError("duplicate-key", "contains a duplicate object key");
        }
        keys.add(key);
        skipWhitespace();
        if (source[index] !== ":") syntax("expected ':' after an object key");
        index += 1;
        value(depth + 1);
        skipWhitespace();
        if (source[index] === "}") { index += 1; return; }
        if (source[index] !== ",") syntax("expected ',' or '}' in an object");
        index += 1;
        skipWhitespace();
      }
    }
    if (first === "[") {
      index += 1;
      skipWhitespace();
      if (source[index] === "]") { index += 1; return; }
      for (;;) {
        value(depth + 1);
        skipWhitespace();
        if (source[index] === "]") { index += 1; return; }
        if (source[index] !== ",") syntax("expected ',' or ']' in an array");
        index += 1;
      }
    }
    if (first === '"') { stringToken(); return; }
    const start = index;
    while (index < source.length) {
      const character = source[index];
      if (whitespace(character) || character === "," || character === "]" || character === "}") break;
      index += 1;
    }
    if (index === start) syntax("expected a JSON value");
  };

  value(0);
  skipWhitespace();
  if (index !== source.length) syntax("trailing JSON input");
  return JSON.parse(source) as unknown;
}
