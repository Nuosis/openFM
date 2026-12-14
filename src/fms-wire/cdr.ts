// Bounds-checked CDR (Common Data Representation) reader/writer for GIOP 1.2 (little- and big-endian).
// Rejects truncated or oversized advertised lengths before allocating any buffers.
import { FmsWireError } from './errors.ts';
import type { FmsMachineInfo } from './types.ts';

const MASK = 0x5a;

export class CdrReader {
  readonly buf: Buffer;
  readonly le: boolean;
  pos: number;
  readonly maxAllocBytes: number;

  constructor(buf: Buffer, le: boolean, start = 0, maxAllocBytes = 16 * 1024 * 1024) {
    this.buf = buf;
    this.le = le;
    this.pos = start;
    this.maxAllocBytes = maxAllocBytes;
  }

  remaining(): number {
    return this.buf.length - this.pos;
  }

  private require(n: number): void {
    if (!Number.isInteger(n) || n < 0 || n > this.remaining()) {
      throw new FmsWireError('protocol-malformed', `CDR read out of bounds (need ${n}, have ${this.remaining()})`);
    }
  }

  align(n: number): void {
    const r = this.pos % n;
    if (r) {
      const pad = n - r;
      this.require(pad);
      this.pos += pad;
    }
  }

  u8(): number {
    this.require(1);
    return this.buf[this.pos++];
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  u16(): number {
    this.align(2);
    this.require(2);
    const v = this.le ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  u32(): number {
    this.align(4);
    this.require(4);
    const v = this.le ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  bytes(n: number): Buffer {
    if (n > this.maxAllocBytes) {
      throw new FmsWireError('resource-limit', `CDR octet sequence (${n} bytes) exceeds limit (${this.maxAllocBytes})`);
    }
    this.require(n);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  octets(): Buffer {
    const len = this.u32();
    return this.bytes(len);
  }

  str(): string {
    const raw = this.octets();
    if (raw.length === 0) return '';
    const end = raw[raw.length - 1] === 0 ? raw.length - 1 : raw.length;
    return raw.subarray(0, end).toString('latin1');
  }

  skipIor(): string {
    const typeId = this.str();
    const profileCount = this.u32();
    if (profileCount > 64) {
      throw new FmsWireError('protocol-malformed', `IOR profile count ${profileCount} exceeds limit`);
    }
    for (let i = 0; i < profileCount; i++) {
      this.u32();
      this.octets();
    }
    return typeId;
  }
}

export class CdrWriter {
  private buf: Buffer;
  private pos = 0;
  readonly maxBytes: number;

  constructor(initialCapacity = 1024, maxBytes = 16 * 1024 * 1024) {
    this.buf = Buffer.alloc(initialCapacity);
    this.maxBytes = maxBytes;
  }

  private ensure(n: number): void {
    const needed = this.pos + n;
    if (needed > this.maxBytes) {
      throw new FmsWireError('resource-limit', `CDR write (${needed} bytes) exceeds limit (${this.maxBytes})`);
    }
    if (needed > this.buf.length) {
      const next = Buffer.alloc(Math.min(this.maxBytes, Math.max(needed * 2, this.buf.length * 2)));
      this.buf.copy(next, 0, 0, this.pos);
      this.buf = next;
    }
  }

  align(n: number): this {
    const r = this.pos % n;
    if (r) {
      const pad = n - r;
      this.ensure(pad);
      this.buf.fill(0, this.pos, this.pos + pad);
      this.pos += pad;
    }
    return this;
  }

  u8(v: number): this {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  u16(v: number): this {
    this.align(2);
    this.ensure(2);
    this.buf.writeUInt16LE(v & 0xffff, this.pos);
    this.pos += 2;
    return this;
  }

  u32(v: number): this {
    this.align(4);
    this.ensure(4);
    this.buf.writeUInt32LE(v >>> 0, this.pos);
    this.pos += 4;
    return this;
  }

  bytes(data: Uint8Array): this {
    this.ensure(data.length);
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(this.buf, this.pos);
    this.pos += data.length;
    return this;
  }

  octets(data: Uint8Array): this {
    this.u32(data.length);
    this.bytes(data);
    return this;
  }

  str(s: string): this {
    const raw = Buffer.from(`${s}\0`, 'latin1');
    return this.octets(raw);
  }

  /** Write a nil CORBA object reference (empty type_id and 0 tagged profiles). */
  nilIor(): this {
    this.str('');
    this.u32(0);
    return this;
  }

  done(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.pos));
  }
}

export function encodeMaskedString(s: string): Buffer {
  const raw = Buffer.from(s, 'latin1');
  if (raw.length > 255) {
    throw new FmsWireError('protocol-malformed', `Masked string exceeds 255 bytes (${raw.length})`);
  }
  const out = Buffer.allocUnsafe(1 + raw.length);
  out[0] = raw.length;
  for (let i = 0; i < raw.length; i++) out[1 + i] = raw[i] ^ MASK;
  return out;
}

export function decodeMaskedString(buf: Buffer, at: number): { value: string; next: number } {
  if (at >= buf.length) throw new FmsWireError('protocol-malformed', 'Truncated masked string length');
  const len = buf[at];
  if (at + 1 + len > buf.length) throw new FmsWireError('protocol-malformed', 'Truncated masked string body');
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) out[i] = buf[at + 1 + i] ^ MASK;
  return { value: out.toString('latin1'), next: at + 1 + len };
}

export function encodeMachineInfo(info: FmsMachineInfo): Buffer {
  return Buffer.concat([
    Buffer.from([info.exec & 0xff, info.app & 0xff]),
    encodeMaskedString(info.host),
    encodeMaskedString(info.installCode),
    encodeMaskedString(info.version),
    encodeMaskedString(info.macs),
    Buffer.from([info.language & 0xff, info.protocol & 0xff]),
    encodeMaskedString(info.persistentId),
    encodeMaskedString(info.webServices),
    encodeMaskedString(info.extra),
  ]);
}

export function decodeMachineInfo(buf: Buffer, at = 0): FmsMachineInfo {
  if (at + 2 > buf.length) throw new FmsWireError('protocol-malformed', 'Truncated machine info header');
  const exec = buf[at];
  const app = buf[at + 1];
  let p = at + 2;
  const fields: Record<string, string> = {};
  for (const key of ['host', 'installCode', 'version', 'macs']) {
    const r = decodeMaskedString(buf, p);
    fields[key] = r.value;
    p = r.next;
  }
  if (p + 2 > buf.length) throw new FmsWireError('protocol-malformed', 'Truncated machine info language/protocol');
  const language = buf[p];
  const protocol = buf[p + 1];
  p += 2;
  for (const key of ['persistentId', 'webServices', 'extra']) {
    const r = decodeMaskedString(buf, p);
    fields[key] = r.value;
    p = r.next;
  }
  return {
    exec,
    app,
    host: fields.host,
    installCode: fields.installCode,
    version: fields.version,
    macs: fields.macs,
    language,
    protocol,
    persistentId: fields.persistentId,
    webServices: fields.webServices,
    extra: fields.extra,
  };
}
