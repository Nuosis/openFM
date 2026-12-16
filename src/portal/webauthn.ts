// Zero-dependency WebAuthn (Passkey) attestation & assertion verification using Node 26 built-in node:crypto.
// Supports ES256 (COSE alg -7, P-256) and RS256 (COSE alg -257, RSA).
import { createHash, createPublicKey, verify } from 'node:crypto';

function decodeCborValue(buf: Buffer, offset: number): { value: unknown; next: number } {
  if (offset >= buf.length) throw new Error('Unexpected end of CBOR');
  const first = buf[offset++];
  const major = first >> 5;
  const info = first & 0x1f;
  const readUint = (): number => {
    if (info < 24) return info;
    if (info === 24) { const v = buf[offset]; offset += 1; return v; }
    if (info === 25) { const v = buf.readUInt16BE(offset); offset += 2; return v; }
    if (info === 26) { const v = buf.readUInt32BE(offset); offset += 4; return v; }
    throw new Error(`Unsupported CBOR length info ${info}`);
  };
  if (major === 0) return { value: readUint(), next: offset };
  if (major === 1) return { value: -1 - readUint(), next: offset };
  if (major === 2) {
    const len = readUint();
    const out = buf.subarray(offset, offset + len);
    return { value: Buffer.from(out), next: offset + len };
  }
  if (major === 3) {
    const len = readUint();
    const out = buf.subarray(offset, offset + len).toString('utf8');
    return { value: out, next: offset + len };
  }
  if (major === 4) {
    const len = readUint();
    const arr: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const r = decodeCborValue(buf, offset);
      arr.push(r.value);
      offset = r.next;
    }
    return { value: arr, next: offset };
  }
  if (major === 5) {
    const len = readUint();
    const map = new Map<unknown, unknown>();
    for (let i = 0; i < len; i++) {
      const k = decodeCborValue(buf, offset);
      const v = decodeCborValue(buf, k.next);
      map.set(k.value, v.value);
      offset = v.next;
    }
    return { value: map, next: offset };
  }
  if (major === 7) {
    if (info === 20) return { value: false, next: offset };
    if (info === 21) return { value: true, next: offset };
    if (info === 22) return { value: null, next: offset };
  }
  throw new Error(`Unsupported CBOR major type ${major}`);
}

function coseToSpkiBase64(cose: Map<unknown, unknown>): { spkiBase64: string; alg: number } {
  const kty = cose.get(1);
  const alg = Number(cose.get(3));
  if (kty === 2 && alg === -7) {
    // EC2 P-256
    const x = cose.get(-2) as Buffer;
    const y = cose.get(-3) as Buffer;
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y)) throw new Error('Invalid EC2 COSE key');
    const key = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') },
      format: 'jwk',
    });
    return { spkiBase64: (key.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64'), alg };
  }
  if (kty === 3 && alg === -257) {
    // RSA RS256
    const n = cose.get(-1) as Buffer;
    const e = cose.get(-2) as Buffer;
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('Invalid RSA COSE key');
    const key = createPublicKey({
      key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') },
      format: 'jwk',
    });
    return { spkiBase64: (key.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64'), alg };
  }
  throw new Error(`Unsupported WebAuthn key type/alg (${String(kty)}/${String(alg)})`);
}

export function verifyRegistration(params: {
  clientDataJSON: string;
  attestationObject: string;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
}): { credentialId: string; publicKeySpkiBase64: string; alg: number; signCount: number } {
  const clientDataBuf = Buffer.from(params.clientDataJSON, 'base64url');
  const clientData = JSON.parse(clientDataBuf.toString('utf8')) as { type?: string; challenge?: string; origin?: string };
  if (clientData.type !== 'webauthn.create') throw new Error('Invalid clientData type');
  if (clientData.challenge !== params.expectedChallenge) throw new Error('Challenge mismatch');
  if (clientData.origin !== params.expectedOrigin) throw new Error('Origin mismatch');

  const attBuf = Buffer.from(params.attestationObject, 'base64url');
  const att = decodeCborValue(attBuf, 0).value as Map<unknown, unknown>;
  const authData = att.get('authData') as Buffer;
  if (!Buffer.isBuffer(authData) || authData.length < 55) throw new Error('Invalid authenticator data');

  const rpHash = createHash('sha256').update(params.expectedRpId, 'utf8').digest();
  if (!authData.subarray(0, 32).equals(rpHash)) throw new Error('RP ID hash mismatch');
  const flags = authData[32];
  if ((flags & 0x01) === 0 || (flags & 0x40) === 0) throw new Error('Missing UP or AT flag');
  const signCount = authData.readUInt32BE(33);
  const credLen = authData.readUInt16BE(53);
  const credId = authData.subarray(55, 55 + credLen);
  const coseKey = decodeCborValue(authData, 55 + credLen).value as Map<unknown, unknown>;
  const { spkiBase64, alg } = coseToSpkiBase64(coseKey);

  return {
    credentialId: credId.toString('base64url'),
    publicKeySpkiBase64: spkiBase64,
    alg,
    signCount,
  };
}

export function verifyAssertion(params: {
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  publicKeySpkiBase64: string;
  alg: number;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  prevSignCount: number;
}): { signCount: number } {
  const clientDataBuf = Buffer.from(params.clientDataJSON, 'base64url');
  const clientData = JSON.parse(clientDataBuf.toString('utf8')) as { type?: string; challenge?: string; origin?: string };
  if (clientData.type !== 'webauthn.get') throw new Error('Invalid clientData type');
  if (clientData.challenge !== params.expectedChallenge) throw new Error('Challenge mismatch');
  if (clientData.origin !== params.expectedOrigin) throw new Error('Origin mismatch');

  const authData = Buffer.from(params.authenticatorData, 'base64url');
  if (authData.length < 37) throw new Error('Invalid authenticator data');
  const rpHash = createHash('sha256').update(params.expectedRpId, 'utf8').digest();
  if (!authData.subarray(0, 32).equals(rpHash)) throw new Error('RP ID hash mismatch');
  if ((authData[32] & 0x01) === 0) throw new Error('User presence flag missing');

  const signCount = authData.readUInt32BE(33);
  if (params.prevSignCount > 0 && signCount > 0 && signCount <= params.prevSignCount) {
    throw new Error('Passkey signCount regression');
  }

  const clientDataHash = createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  const sigBuf = Buffer.from(params.signature, 'base64url');
  const pubKey = createPublicKey({ key: Buffer.from(params.publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' });
  const ok = verify('sha256', signedData, pubKey, sigBuf);
  if (!ok) throw new Error('Invalid passkey signature');
  return { signCount };
}
