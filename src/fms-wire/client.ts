// Outbound native FileMaker Server (port 5003 / GIOP 1.2) client state machine (Packet 1A).
import { encodeRcLoginRequest } from './auth.ts';
import { listHostedFilesNative } from './discovery.ts';
import { FmsWireError } from './errors.ts';
import { resolveAndValidateTarget } from './policy.ts';
import { DEFAULT_CLIENT_MACHINE_INFO, RcFmp12Client, RCFMP12_INTERFACE } from './rcfmp12.ts';
import {
  decodeDownloadReply,
  decodeLoginReply,
  decodeOpenReply,
  decodeUploadReply,
  encodeDownloadRequest,
  encodeTxHeader,
  encodeUpdateTableRequest,
  encodeUploadRequest,
  FM_TX_OP,
  MAX_LOCKED_UPLOAD_KEY_BYTES,
  TxStackWriter,
} from './transactions.ts';
import { FmsTlsTransport } from './transport.ts';
import type {
  FmsConnectOptions,
  FmsConnectionMetadata,
  FmsDownloadResult,
  FmsHostedFileEntry,
  FmsLoginResult,
  FmsOpenFileResult,
  FmsUploadActionMode,
  FmsUploadResult,
  FmsWireConfig,
  FmsWireState,
} from './types.ts';

export class FmsWireClient {
  private state: FmsWireState = 'disconnected';
  private transport: FmsTlsTransport | null = null;
  private rpc: RcFmp12Client | null = null;
  private connectionId = 0;
  private connectionKey: Buffer | null = null;
  private metadata: FmsConnectionMetadata | null = null;
  private openFileResult: FmsOpenFileResult | null = null;
  private nextTxId = 1n;
  private readonly sessionId = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly disconnectListeners = new Set<() => void>();
  private readonly config: FmsWireConfig;

  constructor(config: FmsWireConfig) {
    this.config = config;
  }

  get currentState(): FmsWireState {
    return this.state;
  }

  get isConnected(): boolean {
    return this.transport !== null && this.transport.isOpen && this.state !== 'closed' && this.state !== 'closing' && this.state !== 'disconnected';
  }

  onDisconnect(cb: () => void): () => void {
    if (this.state === 'closed' || this.state === 'closing') {
      try { cb(); } catch { /* ignore */ }
      return () => undefined;
    }
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  private notifyDisconnected(): void {
    for (const cb of this.disconnectListeners) {
      try { cb(); } catch { /* ignore */ }
    }
    this.disconnectListeners.clear();
  }

  get connectionMetadata(): FmsConnectionMetadata | null {
    return this.metadata;
  }

  /** Serialize native wire transactions within a single file session. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async connect(options: FmsConnectOptions): Promise<FmsConnectionMetadata> {
    if (this.state !== 'disconnected') {
      throw new FmsWireError('disconnected', `Cannot connect from state ${this.state}`);
    }
    this.state = 'resolving';
    const dest = await resolveAndValidateTarget(options.target, this.config);

    this.state = 'tls';
    const transport = new FmsTlsTransport(dest, this.config.limits);
    this.transport = transport;
    try {
      await transport.connect(options.acceptUntrustedTls === true);
      transport.onClose(() => {
        if (this.state !== 'closed' && this.state !== 'closing') {
          this.state = 'closed';
        }
        this.notifyDisconnected();
      });
      const rpc = new RcFmp12Client(transport, this.config.limits.maxGiopFrameBytes);
      this.rpc = rpc;

      const supported = await rpc.isA(RCFMP12_INTERFACE);
      if (!supported) {
        throw new FmsWireError('protocol-unsupported', `Remote host does not implement ${RCFMP12_INTERFACE}`);
      }
      this.state = 'interface-negotiated';

      const conn = await rpc.connect({
        ...DEFAULT_CLIENT_MACHINE_INFO,
        ...(options.clientHost ? { host: options.clientHost } : {}),
        ...(options.clientVersion ? { version: options.clientVersion } : {}),
      });
      this.connectionId = conn.connectionId;
      this.connectionKey = conn.connectionKey;
      this.metadata = {
        host: dest.host,
        port: dest.port,
        resolvedIp: dest.resolvedIp,
        tlsProtocol: transport.tlsProtocol,
        tlsAuthorized: transport.tlsAuthorized,
        connectionId: conn.connectionId,
        serverInfo: conn.serverInfo,
      };
      this.state = 'connected';
      return this.metadata;
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  async listHostedFiles(credentials?: { account?: string; given?: string }): Promise<FmsHostedFileEntry[]> {
    return this.serialize(async () => {
      if (!this.rpc || !this.connectionKey || this.state !== 'connected') {
        throw new FmsWireError('disconnected', `Cannot list files in state ${this.state}`);
      }
      this.state = 'listing';
      try {
        const res = await listHostedFilesNative(this.rpc, this.connectionId, this.connectionKey, this.nextTxId++, this.sessionId, credentials);
        return res.files;
      } finally {
        if (this.state === 'listing') this.state = 'connected';
      }
    });
  }

  async openFile(fileName: string): Promise<FmsOpenFileResult> {
    return this.serialize(async () => {
      if (!this.rpc || (this.state !== 'connected' && this.state !== 'file-open')) {
        throw new FmsWireError('disconnected', `Cannot open file in state ${this.state}`);
      }
      this.state = 'opening';
      const payload = new TxStackWriter()
        .raw(encodeTxHeader({ op: FM_TX_OP.RCOpen, txId: this.nextTxId++, sessionId: this.sessionId }))
        .u64(0n)
        .maskedStr('fmapp')
        .maskedStr(fileName)
        .maskedStr(fileName)
        .u16(8)
        .done();
      const rep = await this.rpc.perform(this.connectionId, payload);
      const opened = decodeOpenReply(rep.replyData);
      this.openFileResult = opened;
      this.state = 'file-open';
      return opened;
    });
  }

  async login(params: { account: string; password: string; modifiedToken?: number; extension?: string }): Promise<FmsLoginResult> {
    return this.serialize(async () => {
      if (!this.rpc || !this.connectionKey || !this.openFileResult || this.state !== 'file-open') {
        throw new FmsWireError('disconnected', `Cannot login in state ${this.state}`);
      }
      let modified = params.modifiedToken;
      if (modified === undefined) {
        const modReq = encodeDownloadRequest({
          header: { op: FM_TX_OP.RCDownloadWithLock, txId: this.nextTxId++, sessionId: this.sessionId, fileId: this.openFileResult.fileId },
          targetKey: Buffer.from([1, 2, 1, 254]),
          uploadBytes: 0,
        });
        const modRep = decodeDownloadReply((await this.rpc.perform(this.connectionId, modReq)).replyData);
        if (modRep.status !== 1 || modRep.value.length !== 4) {
          throw new FmsWireError('protocol-malformed', 'Could not read 4-byte KStatus/KModified token before RCLogin');
        }
        modified = modRep.value.readUInt32BE(0);
      }
      const payload = encodeRcLoginRequest({
        header: { op: FM_TX_OP.RCLogin, txId: this.nextTxId++, sessionId: this.sessionId, fileId: this.openFileResult.fileId },
        fileId: this.openFileResult.fileId,
        connectionKey: this.connectionKey,
        modified,
        openValue: this.openFileResult.openValue,
        account: params.account,
        password: params.password,
        extension: params.extension ?? 'fmapp',
        version: 8,
        sessionId: this.sessionId,
      });
      const rep = await this.rpc.perform(this.connectionId, payload);
      const res = decodeLoginReply(rep.replyData);
      this.state = 'authenticated';
      return res;
    });
  }

  async downloadSubtree(
    targetKey: Uint8Array,
    options?: { resumeKey?: Uint8Array; position?: bigint; copyId?: bigint; depth?: number },
  ): Promise<FmsDownloadResult> {
    return this.serialize(async () => {
      if (!this.rpc || !this.openFileResult || (this.state !== 'file-open' && this.state !== 'authenticated' && this.state !== 'ready')) {
        throw new FmsWireError('disconnected', `Cannot download subtree in state ${this.state}`);
      }
      const payload = encodeDownloadRequest({
        header: { op: FM_TX_OP.RCDownloadWithLock, txId: this.nextTxId++, sessionId: this.sessionId, fileId: this.openFileResult.fileId },
        targetKey,
        resumeKey: options?.resumeKey,
        position: options?.position,
        copyId: options?.copyId,
        depth: options?.depth,
        uploadBytes: 0,
      });
      const rep = await this.rpc.perform(this.connectionId, payload);
      return decodeDownloadReply(rep.replyData);
    });
  }

  /**
   * Execute an authenticated RCUploadWithLock (0x5b) transaction against the live FMS file:
   *  - actionMode 0: Delete targetKey + ForwardSchemaChanges
   *  - actionMode 1: Put inline leafValue at targetKey + ForwardSchemaChanges
   *  - actionMode 2: Atomic temp-position S_SlotUnpack + CopyFrom -> targetKey + ForwardSchemaChanges
   *  - actionMode 3: PutAnchor at targetKey + direct S_SlotUnpack merge into targetKey
   */
  async uploadWithLock(params: {
    targetKey: Uint8Array;
    actionMode: FmsUploadActionMode;
    leafValue?: Uint8Array;
    uploadOps?: Uint8Array;
    withLock?: boolean;
  }): Promise<FmsUploadResult> {
    return this.serialize(async () => {
      if (!this.rpc || !this.openFileResult || (this.state !== 'authenticated' && this.state !== 'ready')) {
        throw new FmsWireError('disconnected', `Cannot upload in state ${this.state}`);
      }
      const withLock = params.withLock !== false;
      const payload = encodeUploadRequest({
        header: {
          op: withLock ? FM_TX_OP.RCUploadWithLock : FM_TX_OP.RCUploadToHost,
          txId: this.nextTxId++,
          sessionId: this.sessionId,
          fileId: this.openFileResult.fileId,
        },
        targetKey: params.targetKey,
        actionMode: params.actionMode,
        leafValue: params.leafValue,
        uploadOps: params.uploadOps,
        withLock,
      });
      const rep = await this.rpc.perform(this.connectionId, payload);
      return decodeUploadReply(rep.replyData, withLock);
    });
  }

  /**
   * Put a single leaf value at `targetKey` (`actionMode=1`: HBPosition::Put + schema notification).
   * Uses RCUploadWithLock (0x5b) when `targetKey.length <= 31`, and automatically switches to
   * RCUploadToHost (0x0d, `withLock: false`) for longer keys (e.g. collation-weight name index kvlong keys)
   * to avoid overflowing FMS's `DBLockPathObj` inline `HBKey<31>` buffer.
   */
  async uploadLeaf(targetKey: Uint8Array, value: Uint8Array): Promise<FmsUploadResult> {
    return this.uploadWithLock({
      targetKey,
      actionMode: 1,
      leafValue: value,
      withLock: targetKey.length <= MAX_LOCKED_UPLOAD_KEY_BYTES,
    });
  }

  /**
   * Delete `targetKey` (`actionMode=0`: HBPosition::Delete + schema notification).
   * Automatically switches to RCUploadToHost (0x0d) when `targetKey.length > 31` (DBLockPathObj HBKey<31> limit).
   */
  async deleteKey(targetKey: Uint8Array): Promise<FmsUploadResult> {
    return this.uploadWithLock({
      targetKey,
      actionMode: 0,
      withLock: targetKey.length <= MAX_LOCKED_UPLOAD_KEY_BYTES,
    });
  }

  /** Trigger RCUpdateTable (0x49) on FMS after base-table schema changes. */
  async updateTable(tableKey: Uint8Array): Promise<void> {
    return this.serialize(async () => {
      if (!this.rpc || !this.openFileResult || (this.state !== 'authenticated' && this.state !== 'ready')) {
        throw new FmsWireError('disconnected', `Cannot update table in state ${this.state}`);
      }
      const payload = encodeUpdateTableRequest({
        header: {
          op: FM_TX_OP.RCUpdateTable,
          txId: this.nextTxId++,
          sessionId: this.sessionId,
          fileId: this.openFileResult.fileId,
        },
        tableKey,
      });
      await this.rpc.perform(this.connectionId, payload);
    });
  }

  async disconnect(): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing') return;
    this.state = 'closing';
    try {
      if (this.rpc && this.connectionId) {
        try {
          await this.rpc.disconnect(this.connectionId);
        } catch {
          /* best-effort disconnect */
        }
      }
    } finally {
      if (this.connectionKey) {
        this.connectionKey.fill(0);
        this.connectionKey = null;
      }
      this.transport?.close();
      this.transport = null;
      this.rpc = null;
      this.openFileResult = null;
      this.metadata = null;
      this.connectionId = 0;
      this.state = 'closed';
      this.notifyDisconnected();
    }
  }
}
