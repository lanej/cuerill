const web = globalThis as typeof globalThis & {
  readonly TextEncoder: new () => { encode(input: string): Uint8Array };
  readonly TextDecoder: new (label: string, options: { ignoreBOM: boolean }) => { decode(input: Uint8Array): string };
  btoa(data: string): string;
};
const utf8 = new web.TextEncoder();
const utf8Decoder = new web.TextDecoder("utf-8", { ignoreBOM: true });

/** A sequence of octets stored as an immutable string of code units 0–255. */
export class CueBytes {
  constructor(readonly data: string) {
    Object.freeze(this);
  }

  get length(): number {
    return this.data.length;
  }

  static from(value: Uint8Array): CueBytes {
    const chunks: string[] = [];
    for (let offset = 0; offset < value.length; offset += 8192) {
      chunks.push(String.fromCharCode(...value.subarray(offset, offset + 8192)));
    }

    return new CueBytes(chunks.join(""));
  }

  static fromText(text: string): CueBytes {
    return CueBytes.from(utf8.encode(text));
  }

  toText(): string {
    return utf8Decoder.decode(this.toUint8Array());
  }

  toBase64(): string {
    return web.btoa(this.data);
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.data, (byte) => byte.charCodeAt(0));
  }
}

export function isByteInput(input: unknown): input is Uint8Array {
  return input instanceof Uint8Array && ArrayBuffer.isView(input);
}

export function compareByteInput(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const order = (left[index] ?? 0) - (right[index] ?? 0);
    if (order !== 0) return order;
  }

  return left.length - right.length;
}
