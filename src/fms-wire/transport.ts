// Verified TLS 1.2+ transport for outbound FileMaker Server GIOP 1.2 connections (port 5003).
// Connects to the DNS-pinned IP address while sending the configured hostname as TLS SNI.
import { generateKeyPairSync, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import { FmsWireError } from './errors.ts';
import { GIOP_HEADER_BYTES, GIOP_MSG, parseGiopHeader, type GiopHeader } from './giop.ts';
import type { ValidatedDestination } from './policy.ts';
import type { FmsWireLimitsConfig } from './types.ts';

export interface GiopMessage {
  header: GiopHeader;
  frame: Buffer;
}

let cachedClientCreds: { key: string; cert: string } | null = null;

/** Build a minimal self-signed DER X.509 v3 certificate in pure Node crypto for FMS port-5003 mTLS (zero external binaries). */
function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derInt(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  const trimmed = buf.subarray(i);
  const body = trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed;
  return derTlv(0x02, body);
}
function derBitString(buf: Buffer): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
}
function derOid(oid: number[]): Buffer {
  const out = [oid[0] * 40 + oid[1]];
  for (let i = 2; i < oid.length; i++) {
    let v = oid[i];
    const parts: number[] = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      parts.unshift(0x80 | (v & 0x7f));
      v >>>= 7;
    }
    out.push(...parts);
  }
  return derTlv(0x06, Buffer.from(out));
}
function derUtcTime(d: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const s = `${pad(d.getUTCFullYear() % 100)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return derTlv(0x17, Buffer.from(s, 'ascii'));
}

function getEphemeralClientTlsCreds(): { key: string; cert: string } {
  if (cachedClientCreds) return cachedClientCreds;
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const sigAlg = derTlv(0x30, derOid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const cn = derTlv(0x30, derTlv(0x31, derTlv(0x30, Buffer.concat([derOid([2, 5, 4, 3]), derTlv(0x0c, Buffer.from('openfm-client', 'utf8'))]))));
  const now = new Date();
  const notBefore = new Date(now.getTime() - 3600_000);
  const notAfter = new Date(now.getTime() + 365 * 86400_000);
  const validity = derTlv(0x30, Buffer.concat([derUtcTime(notBefore), derUtcTime(notAfter)]));
  const tbs = derTlv(
    0x30,
    Buffer.concat([
      derTlv(0xa0, derInt(Buffer.from([2]))), // v3
      derInt(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])),
      sigAlg,
      cn,
      validity,
      cn,
      spki,
    ]),
  );
  const signer = createSign('sha256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derTlv(0x30, Buffer.concat([tbs, sigAlg, derBitString(sig)]));
  const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
  cachedClientCreds = {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
  return cachedClientCreds;
}

export class FmsTlsTransport {
  private socket: TLSSocket | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private readonly fragments = new Map<number, { header: GiopHeader; chunks: Buffer[]; totalBytes: number }>();
  private readonly waiters: Array<{
    resolve: (msg: GiopMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private readonly queued: GiopMessage[] = [];
  private closed = false;
  private closeError: Error | null = null;
  private readonly closeListeners = new Set<() => void>();

  get isOpen(): boolean {
    return !this.closed && this.socket !== null && !this.socket.destroyed;
  }

  onClose(cb: () => void): () => void {
    if (this.closed) {
      try { cb(); } catch { /* ignore */ }
      return () => undefined;
    }
    this.closeListeners.add(cb);
    return () => this.closeListeners.delete(cb);
  }

  private notifyClosed(): void {
    for (const cb of this.closeListeners) {
      try { cb(); } catch { /* ignore */ }
    }
    this.closeListeners.clear();
  }

  readonly destination: ValidatedDestination;
  readonly limits: FmsWireLimitsConfig;
  tlsProtocol: string | null = null;
  tlsAuthorized = false;

  constructor(destination: ValidatedDestination, limits: FmsWireLimitsConfig) {
    this.destination = destination;
    this.limits = limits;
  }

  async connect(acceptUntrustedTls = false): Promise<void> {
    if (this.socket || this.closed) {
      throw new FmsWireError('disconnected', 'Transport cannot be reused after connect/close');
    }
    const { entry, host, port, resolvedIp, family } = this.destination;
    const insecureAllowed = acceptUntrustedTls && entry.allowInsecureTlsOptIn === true;
    if (acceptUntrustedTls && !entry.allowInsecureTlsOptIn) {
      throw new FmsWireError('tls-untrusted', `Operator policy does not allow untrusted TLS opt-in for ${host}`);
    }

    const ca = entry.caFile ? readFileSync(entry.caFile) : undefined;
    const servername = isIP(host) === 0 ? host : undefined;
    const clientCreds = getEphemeralClientTlsCreds();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        sock.destroy();
        done(new FmsWireError('timeout', `Timed out connecting to ${host}:${port}`));
      }, this.limits.connectTimeoutMs);

      const sock = tls.connect({
        host: resolvedIp,
        port,
        family,
        servername,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        key: clientCreds.key,
        cert: clientCreds.cert,
        ca,
        rejectUnauthorized: !insecureAllowed,
      });

      sock.once('secureConnect', () => {
        this.socket = sock;
        this.tlsProtocol = sock.getProtocol();
        this.tlsAuthorized = sock.authorized;
        if (!insecureAllowed && !sock.authorized) {
          sock.destroy();
          done(new FmsWireError('tls-untrusted', `TLS certificate verification failed for ${host}:${port}`));
          return;
        }
        this.attachHandlers(sock);
        done();
      });

      sock.once('error', (err: NodeJS.ErrnoException) => {
        const msg = err.code ?? err.message;
        if (
          err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
          err.code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
          err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
          err.code === 'CERT_HAS_EXPIRED' ||
          err.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
        ) {
          done(new FmsWireError('tls-untrusted', `TLS certificate rejected for ${host}:${port} (${msg})`));
        } else {
          done(new FmsWireError('fms-unreachable', `Failed to connect to ${host}:${port} (${msg})`));
        }
      });
    });
  }

  private attachHandlers(sock: TLSSocket): void {
    sock.on('data', (chunk: Buffer) => {
      try {
        this.onData(chunk);
      } catch (err) {
        this.failAll(err instanceof Error ? err : new FmsWireError('protocol-malformed', String(err)));
        this.close();
      }
    });
    sock.on('error', (err: NodeJS.ErrnoException) => {
      this.failAll(new FmsWireError('disconnected', `FMS connection error (${err.code ?? 'error'})`));
      this.close();
    });
    sock.on('close', () => {
      this.failAll(new FmsWireError('disconnected', 'FMS connection closed'));
      this.closed = true;
      this.socket = null;
      this.notifyClosed();
    });
  }

  private onData(chunk: Buffer): void {
    const nextLen = this.rxBuf.length + chunk.length;
    if (nextLen > this.limits.maxGiopFrameBytes + GIOP_HEADER_BYTES * 2) {
      throw new FmsWireError('resource-limit', 'Inbound GIOP receive buffer exceeded maximum frame limit');
    }
    this.rxBuf = this.rxBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.rxBuf, chunk]);

    while (this.rxBuf.length >= GIOP_HEADER_BYTES) {
      const header = parseGiopHeader(this.rxBuf, this.limits.maxGiopFrameBytes);
      const total = GIOP_HEADER_BYTES + header.bodySize;
      if (this.rxBuf.length < total) break;
      const frame = Buffer.from(this.rxBuf.subarray(0, total));
      this.rxBuf = this.rxBuf.subarray(total);
      this.handleCompleteFrame(header, frame);
    }
  }

  private handleCompleteFrame(header: GiopHeader, frame: Buffer): void {
    if (header.type === GIOP_MSG.CloseConnection) {
      this.failAll(new FmsWireError('disconnected', 'FileMaker Server sent GIOP CloseConnection'));
      this.close();
      return;
    }
    if (header.type === GIOP_MSG.MessageError) {
      this.failAll(new FmsWireError('protocol-malformed', 'FileMaker Server sent GIOP MessageError'));
      this.close();
      return;
    }
    if (header.type === GIOP_MSG.Fragment) {
      if (frame.length < GIOP_HEADER_BYTES + 4) {
        throw new FmsWireError('protocol-malformed', 'Truncated GIOP 1.2 Fragment');
      }
      const reqId = header.le ? frame.readUInt32LE(GIOP_HEADER_BYTES) : frame.readUInt32BE(GIOP_HEADER_BYTES);
      const pending = this.fragments.get(reqId);
      if (!pending) {
        throw new FmsWireError('protocol-malformed', `Unexpected GIOP Fragment for unknown request ${reqId}`);
      }
      const payload = frame.subarray(GIOP_HEADER_BYTES + 4);
      pending.totalBytes += payload.length;
      if (pending.totalBytes > this.limits.maxGiopFrameBytes) {
        this.fragments.delete(reqId);
        throw new FmsWireError('resource-limit', 'Reassembled GIOP message exceeds maximum frame limit');
      }
      pending.chunks.push(payload);
      if (!header.moreFragments) {
        this.fragments.delete(reqId);
        this.deliver({ header: pending.header, frame: Buffer.concat(pending.chunks) });
      }
      return;
    }
    if (header.moreFragments) {
      if (frame.length < GIOP_HEADER_BYTES + 4) {
        throw new FmsWireError('protocol-malformed', 'Truncated fragmented GIOP initial frame');
      }
      const reqId = header.le ? frame.readUInt32LE(GIOP_HEADER_BYTES) : frame.readUInt32BE(GIOP_HEADER_BYTES);
      if (this.fragments.size >= 16) {
        throw new FmsWireError('resource-limit', 'Too many concurrent incomplete GIOP fragment streams');
      }
      this.fragments.set(reqId, { header, chunks: [frame], totalBytes: frame.length });
      return;
    }
    this.deliver({ header, frame });
  }

  private deliver(msg: GiopMessage): void {
    const w = this.waiters.shift();
    if (w) {
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      if (this.queued.length >= 64) {
        throw new FmsWireError('resource-limit', 'Inbound GIOP message queue overflow');
      }
      this.queued.push(msg);
    }
  }

  private failAll(err: Error): void {
    if (!this.closeError) this.closeError = err;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  async sendAndReceive(frame: Buffer, timeoutMs = this.limits.operationTimeoutMs): Promise<GiopMessage> {
    if (!this.socket || this.closed) {
      throw this.closeError ?? new FmsWireError('disconnected', 'FMS transport is not connected');
    }
    await new Promise<void>((resolve, reject) => {
      this.socket!.write(frame, (err) => {
        if (err) reject(new FmsWireError('disconnected', `Failed writing GIOP frame (${err.message})`));
        else resolve();
      });
    });

    const immediate = this.queued.shift();
    if (immediate) return immediate;

    return await new Promise<GiopMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((x) => x.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new FmsWireError('timeout', `Timed out waiting for FileMaker Server reply (${timeoutMs} ms)`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fragments.clear();
    this.rxBuf = Buffer.alloc(0);
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    this.failAll(new FmsWireError('disconnected', 'FMS transport closed'));
    this.notifyClosed();
  }
}
