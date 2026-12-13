// Client API JSON envelope and typed values. Numbers stay decimal strings end-to-end (never a JS Number).
import type { NativeValue } from '../native/types.ts';

export const API_VERSION = '1';

export interface Envelope {
  apiVersion: string;
  requestId: string;
  generation?: number;
  data?: unknown;
  capabilities?: unknown;
  error?: { code: string; message: string };
}

export function envelope(requestId: string, data: unknown, extra: { generation?: number; capabilities?: unknown } = {}): Envelope {
  return { apiVersion: API_VERSION, requestId, ...(extra.generation !== undefined ? { generation: extra.generation } : {}), data, ...(extra.capabilities !== undefined ? { capabilities: extra.capabilities } : {}) };
}

export function errorEnvelope(requestId: string, code: string, message: string): Envelope {
  return { apiVersion: API_VERSION, requestId, error: { code, message } };
}

/** A typed native value for the client: {status:'value', type, value} or an explicit error status. */
export function typedValue(v: NativeValue | undefined): Record<string, unknown> {
  if (!v || v.t === 'null') return { status: 'value', type: 'null', value: null };
  if (v.t === 'unparsed') return { status: 'error', reason: 'undecodable-stored-text', type: v.type };
  return { status: 'value', type: v.t, value: v.v };
}

export function json(body: unknown): string {
  return JSON.stringify(body);
}
