// Outbound CORBA/GIOP 1.2 client for FileMaker's IDL:RCFMP12:1.0 interface.
// Object key and method shapes grounded in filemaker-reader/docs/fms-rea-findings.md & server/server.mjs.
import { CdrReader, decodeMachineInfo, encodeMachineInfo } from './cdr.ts';
import { FmsWireError } from './errors.ts';
import { encodeGiopRequest, GIOP_MSG, GIOP_REPLY_STATUS, parseGiopReply } from './giop.ts';
import type { FmsTlsTransport } from './transport.ts';
import type { FmsMachineInfo } from './types.ts';

export const RCFMP12_INTERFACE = 'IDL:RCFMP12:1.0';
/** Observed omniORB object key for FileMaker Server RPO: ff "omniINSPOA" ff "FMPOA" 00 "FMRPO". */
export const RCFMP12_OBJECT_KEY = Buffer.concat([
  Buffer.from([0xff]),
  Buffer.from('omniINSPOA', 'latin1'),
  Buffer.from([0xff]),
  Buffer.from('FMPOA', 'latin1'),
  Buffer.from([0x00]),
  Buffer.from('FMRPO', 'latin1'),
]);

export const DEFAULT_CLIENT_MACHINE_INFO: FmsMachineInfo = Object.freeze({
  exec: 2,
  app: 6, // FileMaker Go client class (verified live against FMS 21.1.1; no install code required)
  host: 'openfm-client',
  installCode: '',
  version: 'Go_iPhone 21.1.1',
  macs: '',
  language: 0,
  protocol: 30,
  persistentId: '00000000000000000000000000000000',
  webServices: '',
  extra: '',
});

export interface RcConnectReply {
  connectionId: number;
  connectionKey: Buffer;
  serverInfo: FmsMachineInfo;
  extra: string;
}

export interface RcPerformReply {
  replyData: Buffer;
  backChannel: Buffer;
}

export class RcFmp12Client {
  private nextRequestId = 1;
  private readonly transport: FmsTlsTransport;
  private readonly maxFrameBytes: number;

  constructor(transport: FmsTlsTransport, maxFrameBytes: number) {
    this.transport = transport;
    this.maxFrameBytes = maxFrameBytes;
  }

  private async invoke(operation: string, writeBody?: (w: import('./cdr.ts').CdrWriter) => void) {
    const requestId = this.nextRequestId++;
    const req = encodeGiopRequest({
      requestId,
      objectKey: RCFMP12_OBJECT_KEY,
      operation,
      writeBody,
      maxFrameBytes: this.maxFrameBytes,
    });
    const msg = await this.transport.sendAndReceive(req);
    if (msg.header.type !== GIOP_MSG.Reply) {
      throw new FmsWireError('protocol-unsupported', `Expected GIOP Reply for ${operation}, got type ${msg.header.type}`);
    }
    const rep = parseGiopReply(msg.frame, msg.header.le, this.maxFrameBytes);
    if (rep.requestId !== requestId) {
      throw new FmsWireError('protocol-malformed', `GIOP reply requestId mismatch (expected ${requestId}, got ${rep.requestId})`);
    }
    if (rep.status === GIOP_REPLY_STATUS.SYSTEM_EXCEPTION) {
      const se = rep.systemException;
      throw new FmsWireError('corba-exception', `CORBA system exception on ${operation}: ${se?.repoId ?? 'unknown'} (minor ${se?.minor ?? 0})`);
    }
    if (rep.status === GIOP_REPLY_STATUS.LOCATION_FORWARD || rep.status === GIOP_REPLY_STATUS.LOCATION_FORWARD_PERM) {
      // Never blindly follow server-supplied IOR forwarding targets (SSRF boundary).
      throw new FmsWireError('protocol-unsupported', `Refusing unvalidated GIOP LocationForward on ${operation}`);
    }
    if (rep.status !== GIOP_REPLY_STATUS.NO_EXCEPTION) {
      throw new FmsWireError('corba-exception', `GIOP reply status ${rep.status} on ${operation}`);
    }
    return new CdrReader(msg.frame, rep.le, rep.bodyOffset, this.maxFrameBytes);
  }

  async isA(interfaceId = RCFMP12_INTERFACE): Promise<boolean> {
    const r = await this.invoke('_is_a', (w) => w.str(interfaceId));
    return r.bool();
  }

  async connect(clientInfo: FmsMachineInfo = DEFAULT_CLIENT_MACHINE_INFO): Promise<RcConnectReply> {
    const infoBytes = encodeMachineInfo(clientInfo);
    const r = await this.invoke('Connect', (w) => {
      w.nilIor();
      w.str('');
      w.str('');
      w.octets(infoBytes);
    });
    const connectionId = r.u32();
    const outOctets = r.octets();
    const extra = r.str();
    if (outOctets.length < 18) {
      throw new FmsWireError('protocol-malformed', `Connect reply octets too short (${outOctets.length} bytes)`);
    }
    const connectionKey = Buffer.from(outOctets.subarray(0, 16));
    const serverInfo = decodeMachineInfo(outOctets, 16);
    return { connectionId, connectionKey, serverInfo, extra };
  }

  async perform(connectionId: number, payload: Buffer, replyCapacity = 0x100000): Promise<RcPerformReply> {
    const r = await this.invoke('Perform', (w) => {
      w.u32(connectionId);
      w.str('');
      w.u32(replyCapacity);
      w.octets(payload);
    });
    const replyData = Buffer.from(r.octets());
    const backChannel = Buffer.from(r.octets());
    return { replyData, backChannel };
  }

  async tickle(connectionId: number): Promise<Buffer> {
    const r = await this.invoke('Tickle', (w) => {
      w.u32(connectionId);
    });
    return Buffer.from(r.octets());
  }

  async disconnect(connectionId: number): Promise<void> {
    await this.invoke('Disconnect', (w) => {
      w.u32(connectionId);
      w.str('');
    });
  }
}
