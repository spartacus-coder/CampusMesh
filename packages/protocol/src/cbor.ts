/**
 * Strict, minimal, zero-dependency RFC 8949 CBOR encoder & decoder.
 * Supports: unsigned/negative integers, byte strings (Uint8Array), UTF-8 text strings,
 * arrays, plain string-keyed maps, booleans, and null.
 * Pure TypeScript — safe in browsers, Web Workers, Node.js, and Cloudflare Workers.
 */

export type CborValue =
  | number
  | bigint
  | boolean
  | null
  | string
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

class ByteWriter {
  private chunks: Uint8Array[] = [];
  private total = 0;

  writeByte(b: number): void {
    this.chunks.push(new Uint8Array([b & 0xff]));
    this.total += 1;
  }

  writeBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.chunks.push(bytes);
    this.total += bytes.byteLength;
  }

  writeTypeAndLength(majorType: number, length: number | bigint): void {
    const major = majorType << 5;
    if (typeof length === "bigint") {
      if (length < 0n) throw new Error("CBOR negative length unsupported");
      if (length <= 0xffffffffffffffffn) {
        if (length < 24n) {
          this.writeByte(major | Number(length));
        } else if (length <= 0xffn) {
          this.writeByte(major | 24);
          this.writeByte(Number(length));
        } else if (length <= 0xffffn) {
          const buf = new Uint8Array(3);
          buf[0] = major | 25;
          new DataView(buf.buffer).setUint16(1, Number(length), false);
          this.writeBytes(buf);
        } else if (length <= 0xffffffffn) {
          const buf = new Uint8Array(5);
          buf[0] = major | 26;
          new DataView(buf.buffer).setUint32(1, Number(length), false);
          this.writeBytes(buf);
        } else {
          const buf = new Uint8Array(9);
          buf[0] = major | 27;
          new DataView(buf.buffer).setBigUint64(1, length, false);
          this.writeBytes(buf);
        }
        return;
      }
      throw new Error("CBOR integer exceeds 64-bit unsigned range");
    }

    if (!Number.isInteger(length) || length < 0) {
      throw new Error(`CBOR invalid non-negative integer: ${length}`);
    }
    if (length < 24) {
      this.writeByte(major | length);
    } else if (length <= 0xff) {
      this.writeByte(major | 24);
      this.writeByte(length);
    } else if (length <= 0xffff) {
      const buf = new Uint8Array(3);
      buf[0] = major | 25;
      new DataView(buf.buffer).setUint16(1, length, false);
      this.writeBytes(buf);
    } else if (length <= 0xffffffff) {
      const buf = new Uint8Array(5);
      buf[0] = major | 26;
      new DataView(buf.buffer).setUint32(1, length, false);
      this.writeBytes(buf);
    } else {
      const buf = new Uint8Array(9);
      buf[0] = major | 27;
      new DataView(buf.buffer).setBigUint64(1, BigInt(length), false);
      this.writeBytes(buf);
    }
  }

  concat(): Uint8Array {
    const out = new Uint8Array(this.total);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}

function encodeValue(writer: ByteWriter, value: CborValue): void {
  if (value === null) {
    writer.writeByte(0xf6);
    return;
  }
  if (typeof value === "boolean") {
    writer.writeByte(value ? 0xf5 : 0xf4);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`CBOR non-finite number unsupported: ${value}`);
    }
    if (!Number.isInteger(value)) {
      // IEEE 754 float64
      const buf = new Uint8Array(9);
      buf[0] = 0xfb;
      new DataView(buf.buffer).setFloat64(1, value, false);
      writer.writeBytes(buf);
      return;
    }
    if (value >= 0) {
      writer.writeTypeAndLength(0, value);
    } else {
      writer.writeTypeAndLength(1, -1 - value);
    }
    return;
  }
  if (typeof value === "bigint") {
    if (value >= 0n) {
      writer.writeTypeAndLength(0, value);
    } else {
      writer.writeTypeAndLength(1, -1n - value);
    }
    return;
  }
  if (typeof value === "string") {
    const utf8 = textEncoder.encode(value);
    writer.writeTypeAndLength(3, utf8.byteLength);
    writer.writeBytes(utf8);
    return;
  }
  if (value instanceof Uint8Array) {
    writer.writeTypeAndLength(2, value.byteLength);
    writer.writeBytes(value);
    return;
  }
  if (Array.isArray(value)) {
    writer.writeTypeAndLength(4, value.length);
    for (const item of value) {
      encodeValue(writer, item);
    }
    return;
  }
  if (typeof value === "object") {
    // Deterministic key ordering (RFC 8949 §4.2.1 byte-wise lexicographic by UTF-8 encoded key)
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => ({ keyBytes: textEncoder.encode(k), value: v }));
    entries.sort((a, b) => {
      if (a.keyBytes.byteLength !== b.keyBytes.byteLength) {
        return a.keyBytes.byteLength - b.keyBytes.byteLength;
      }
      for (let i = 0; i < a.keyBytes.byteLength; i++) {
        const diff = (a.keyBytes[i] ?? 0) - (b.keyBytes[i] ?? 0);
        if (diff !== 0) return diff;
      }
      return 0;
    });
    writer.writeTypeAndLength(5, entries.length);
    for (const entry of entries) {
      writer.writeTypeAndLength(3, entry.keyBytes.byteLength);
      writer.writeBytes(entry.keyBytes);
      encodeValue(writer, entry.value);
    }
    return;
  }
  throw new Error(`CBOR unsupported value type: ${typeof value}`);
}

export function encodeCbor(value: CborValue): Uint8Array {
  const writer = new ByteWriter();
  encodeValue(writer, value);
  return writer.concat();
}

const MAX_CBOR_DEPTH = 32;

class ByteReader {
  private view: DataView;
  public offset = 0;

  constructor(private data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  readByte(): number {
    if (this.offset >= this.data.byteLength) {
      throw new Error("CBOR unexpected end of input");
    }
    return this.data[this.offset++]!;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.byteLength) {
      throw new Error("CBOR truncated byte sequence");
    }
    const slice = this.data.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readLength(additionalInfo: number): number | bigint {
    if (additionalInfo < 24) return additionalInfo;
    if (additionalInfo === 24) return this.readByte();
    if (additionalInfo === 25) {
      if (this.offset + 2 > this.data.byteLength) {
        throw new Error("CBOR truncated uint16");
      }
      const v = this.view.getUint16(this.offset, false);
      this.offset += 2;
      return v;
    }
    if (additionalInfo === 26) {
      if (this.offset + 4 > this.data.byteLength) {
        throw new Error("CBOR truncated uint32");
      }
      const v = this.view.getUint32(this.offset, false);
      this.offset += 4;
      return v;
    }
    if (additionalInfo === 27) {
      if (this.offset + 8 > this.data.byteLength) {
        throw new Error("CBOR truncated uint64");
      }
      const v = this.view.getBigUint64(this.offset, false);
      this.offset += 8;
      if (v <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number(v);
      }
      return v;
    }
    throw new Error(`CBOR unsupported additional info: ${additionalInfo}`);
  }

  readValue(depth: number): CborValue {
    if (depth > MAX_CBOR_DEPTH) {
      throw new Error("CBOR maximum nesting depth exceeded");
    }
    const initial = this.readByte();
    const majorType = initial >> 5;
    const additionalInfo = initial & 0x1f;

    if (majorType === 0) {
      return this.readLength(additionalInfo);
    }
    if (majorType === 1) {
      const n = this.readLength(additionalInfo);
      if (typeof n === "bigint") return -1n - n;
      return -1 - n;
    }
    if (majorType === 2) {
      const len = Number(this.readLength(additionalInfo));
      return this.readBytes(len);
    }
    if (majorType === 3) {
      const len = Number(this.readLength(additionalInfo));
      const bytes = this.readBytes(len);
      return textDecoder.decode(bytes);
    }
    if (majorType === 4) {
      const len = Number(this.readLength(additionalInfo));
      const arr: CborValue[] = [];
      for (let i = 0; i < len; i++) {
        arr.push(this.readValue(depth + 1));
      }
      return arr;
    }
    if (majorType === 5) {
      const len = Number(this.readLength(additionalInfo));
      const obj: Record<string, CborValue> = {};
      for (let i = 0; i < len; i++) {
        const key = this.readValue(depth + 1);
        if (typeof key !== "string") {
          throw new Error("CBOR map key must be a UTF-8 string");
        }
        if (
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          throw new Error(`CBOR forbidden map key: ${key}`);
        }
        obj[key] = this.readValue(depth + 1);
      }
      return obj;
    }
    if (majorType === 7) {
      if (additionalInfo === 20) return false;
      if (additionalInfo === 21) return true;
      if (additionalInfo === 22) return null;
      if (additionalInfo === 27) {
        if (this.offset + 8 > this.data.byteLength) {
          throw new Error("CBOR truncated float64");
        }
        const v = this.view.getFloat64(this.offset, false);
        this.offset += 8;
        return v;
      }
      throw new Error(`CBOR unsupported simple value: ${additionalInfo}`);
    }
    throw new Error(`CBOR unsupported major type: ${majorType}`);
  }
}

export function decodeCbor(bytes: Uint8Array): CborValue {
  const reader = new ByteReader(bytes);
  const value = reader.readValue(0);
  if (reader.offset !== bytes.byteLength) {
    throw new Error(
      `CBOR trailing bytes detected: read ${reader.offset} of ${bytes.byteLength}`,
    );
  }
  return value;
}
