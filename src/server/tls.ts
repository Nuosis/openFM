// TLS options: TLS 1.2+ only, certificate and key from files referenced by the config.
import { readFileSync } from 'node:fs';
import type { ServerOptions } from 'node:https';

export function tlsOptions(cfg: { cert: string; key: string }): ServerOptions {
  return {
    cert: readFileSync(cfg.cert),
    key: readFileSync(cfg.key),
    minVersion: 'TLSv1.2',
    honorCipherOrder: true,
  };
}
