// Bounded GIOP 1.2 framing, request encoding, reply/exception decoding, and fragment reassembly.
import { CdrReader, CdrWriter } from './cdr.ts';
import { FmsWireError } from './errors.ts';

export const GIOP_HEADER_BYTES = 12;

export const GIOP_MSG = Object.freeze({
  Request: 0,
  Reply: 1,
  CancelRequest: 2,
  LocateRequest: 3,
  LocateReply: 4,
  CloseConnection: 5,
  MessageError: 6,
  Fragment: 7,
});

export const GIOP_REPLY_STATUS = Object.freeze({
  NO_EXCEPTION: 0,
  USER_EXCEPTION: 1,
  SYSTEM_EXCEPTION: 2,
  LOCATION_FORWARD: 3,
  LOCATION_FORWARD_PERM: 4,
  NEEDS_ADDRESSING_MODE: 5,
});

export interface GiopHeader {
  major: number;
  minor: number;
  flags: number;
  type: number;
  le: boolean;
  moreFragments: boolean;
  bodySize: number;
}

export interface GiopReply {
  requestId: number;
  status: number;
  le: boolean;
  body: Buffer;
  bodyOffset: number;
  systemException?: { repoId: string; minor: number; completed: number };
}

export function parseGiopHeader(buf: Buffer, maxFrameBytes: number): GiopHeader {
  if (buf.length < GIOP_HEADER_BYTES) {
    throw new FmsWireError('protocol-malformed', 'Truncated GIOP header');
  }
  if (buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x4f || buf[3] !== 0x50) {
    throw new FmsWireError('protocol-unsupported', 'Remote host did not respond with GIOP magic');
  }
  const major = buf[4];
  const minor = buf[5];
  if (major !== 1 || minor !== 2) {
    throw new FmsWireError('protocol-unsupported', `Unsupported GIOP version ${major}.${minor} (expected 1.2)`);
  }
  const flags = buf[6];
  const type = buf[7];
  const le = (flags & 0x01) === 1;
  const moreFragments = (flags & 0x02) !== 0;
  const bodySize = le ? buf.readUInt32LE(8) : buf.readUInt32BE(8);
  if (bodySize > maxFrameBytes) {
    throw new FmsWireError('resource-limit', `GIOP frame body (${bodySize} bytes) exceeds limit (${maxFrameBytes})`);
  }
  return { major, minor, flags, type, le, moreFragments, bodySize };
}

export function encodeGiopRequest(params: {
  requestId: number;
  objectKey: Buffer;
  operation: string;
  responseFlags?: number;
  writeBody?: (w: CdrWriter) => void;
  maxFrameBytes?: number;
}): Buffer {
  const maxBytes = params.maxFrameBytes ?? 16 * 1024 * 1024;
  const w = new CdrWriter(1024, maxBytes);
  // Reserve 12-byte GIOP header
  w.bytes(Buffer.alloc(GIOP_HEADER_BYTES));
  w.u32(params.requestId);
  w.u8(params.responseFlags ?? 3); // SYNC_WITH_TARGET
  w.bytes(Buffer.alloc(3)); // reserved
  w.u16(0); // KeyAddr disposition
  w.octets(params.objectKey);
  w.str(params.operation);
  w.u32(0); // empty service context list
  if (params.writeBody) {
    w.align(8);
    params.writeBody(w);
  }
  const out = w.done();
  out.write('GIOP', 0, 'latin1');
  out[4] = 1;
  out[5] = 2;
  out[6] = 1; // little-endian, no more fragments
  out[7] = GIOP_MSG.Request;
  out.writeUInt32LE(out.length - GIOP_HEADER_BYTES, 8);
  return out;
}

export function parseGiopReply(frame: Buffer, le: boolean, maxFrameBytes: number): GiopReply {
  const r = new CdrReader(frame, le, GIOP_HEADER_BYTES, maxFrameBytes);
  const requestId = r.u32();
  const status = r.u32();
  const contextCount = r.u32();
  if (contextCount > 64) {
    throw new FmsWireError('protocol-malformed', `GIOP reply service context count ${contextCount} exceeds limit`);
  }
  for (let i = 0; i < contextCount; i++) {
    r.u32();
    r.octets();
  }
  if (r.remaining() > 0) r.align(8);
  const bodyOffset = r.pos;
  const body = frame.subarray(bodyOffset);

  if (status === GIOP_REPLY_STATUS.SYSTEM_EXCEPTION) {
    const er = new CdrReader(frame, le, bodyOffset, maxFrameBytes);
    const repoId = er.str();
    const minor = er.u32();
    const completed = er.u32();
    return { requestId, status, le, body, bodyOffset, systemException: { repoId, minor, completed } };
  }
  return { requestId, status, le, body, bodyOffset };
}
