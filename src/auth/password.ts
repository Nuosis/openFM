// FileMaker account credential verification (PBKDF2-HMAC-SHA1 over a legacy UTF-16 decomposition).
// Implementation: vendor/fm-auth/password.mjs (Marcus's prior work in filemaker-reader server/, see vendor/MANIFEST.json).
// Verified 2026-12-10 against FMDeveloperTool 21.1.1 sign-in outcomes on NativeCore/NativeOther (evidence/oracle/).
// @ts-ignore -- untyped .mjs
import { verifyPassword as verify, validVerifier as valid } from '../../vendor/fm-auth/password.mjs';

export const verifyPassword: (password: string, verifier: Uint8Array) => boolean = verify;
export const validVerifier: (verifier: Uint8Array) => boolean = valid;

/** A well-formed verifier for a random secret, so unknown accounts cost the same PBKDF2 work. */
export const DUMMY_VERIFIER = Uint8Array.from(Buffer.from('01' + '5a'.repeat(10) + '00'.repeat(20), 'hex'));
