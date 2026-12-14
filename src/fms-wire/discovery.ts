// Native FileMaker Server file discovery via RCGetFileList (opcode 0x4d).
// Verified live against FileMaker Server 21.1.1 (184.71.24.34:5003).
import { decodePayload, decodeText } from '../../vendor/fmp12-reader/src/index.ts';
import { connectionPasswordHash, encodeScsuCredential, obscureBytes } from './auth.ts';
import { mapFmErrorCode } from './errors.ts';
import type { RcFmp12Client } from './rcfmp12.ts';
import { encodeTxHeader, FM_TX_OP, TxStackReader, TxStackWriter } from './transactions.ts';
import type { FmsHostedFileEntry } from './types.ts';

export async function listHostedFilesNative(
  rpc: RcFmp12Client,
  connectionId: number,
  connectionKey: Buffer,
  txId: bigint,
  sessionId = 1,
  credentials?: { account?: string; given?: string },
): Promise<{ serverName: string; files: FmsHostedFileEntry[] }> {
  const hash = connectionPasswordHash(connectionKey, 0, 0);
  const enc = (s: string) => {
    const raw = encodeScsuCredential(s);
    try {
      for (let i = 0; i < raw.length; i++) raw[i] ^= 0x5a;
      return obscureBytes(raw, connectionKey, hash);
    } finally {
      raw.fill(0);
    }
  };
  let payload: Buffer;
  try {
    payload = new TxStackWriter()
      .raw(encodeTxHeader({ op: FM_TX_OP.RCGetFileList, txId, sessionId }))
      .u32(0) // uploadLen
      .u64(0n) // copyId
      .u64(0n) // position
      .u16(0xffff) // depth -1
      .key(Buffer.alloc(0)) // KNull
      .raw(Buffer.alloc(0))
      .u16(0) // NT auth len 0
      .field(enc('fmapp'))
      .field(enc(credentials?.account ?? ''))
      .field(enc(credentials?.given ?? ''))
      .maskedStr('')
      .u16(0)
      .u16(0)
      .done();
  } finally {
    hash.fill(0);
  }

  const rep = await rpc.perform(connectionId, payload);
  const s = new TxStackReader(rep.replyData);
  const err = s.u16();
  if (err !== 0) throw mapFmErrorCode(err, 'RCGetFileList');
  const serverName = s.maskedStr();
  s.u16(); // flag
  s.key(); // resumeKey
  s.u16(); // more
  s.u64(); // position
  s.u64(); // copyId
  const opsLen = s.u32();
  const ops = s.take(opsLen);

  // Decode native HBAM file-list entries (kv 16 holds each file's SCSU-encoded Unicode filename).
  const { chunks, error } = decodePayload(ops);
  if (error) {
    throw mapFmErrorCode(0, `RCGetFileList decode failed: ${error.message}`);
  }
  const seen = new Set<string>();
  const files: FmsHostedFileEntry[] = [];
  for (const chunk of chunks) {
    if (chunk.type !== 'kv' || chunk.key !== 16) continue;
    const rawName = decodeText(chunk.data).trim();
    if (!rawName || !rawName.toLowerCase().endsWith('.fmp12')) continue;
    const key = rawName.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      files.push({ name: rawName });
    }
  }
  return { serverName, files };
}
