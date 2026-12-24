import { isUtf8 } from "node:buffer";

/**
 * Decodes a file so that `encodeText` restores it byte for byte. When the bytes
 * are not UTF-8, each non-ASCII byte becomes one lone surrogate (U+DC80–U+DCFF),
 * which valid UTF-8 never produces.
 */
export function decodeText(bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString("utf8");
  const units = Uint16Array.from(bytes, (byte) => (byte < 0x80 ? byte : 0xdc00 + byte));
  return Buffer.from(units.buffer).toString("utf16le");
}

export function encodeText(text: string): Buffer {
  return Buffer.concat(
    text
      .split(/(\p{Surrogate}+)/u)
      .map((part, index) =>
        index % 2 === 0 ? Buffer.from(part, "utf8") : Buffer.from(part, "latin1"),
      ),
  );
}
