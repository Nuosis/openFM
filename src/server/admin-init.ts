// Bootstrap or rotate openFM Server Admin credentials (never plaintext in git; 0600 scrypt file).
// Usage:
//   node --no-warnings src/server/admin-init.ts --config runtime/config.json --username admin [--password-stdin]
// Or set OPENFM_ADMIN_INIT_PASSWORD in the environment.
import { dirname, resolve } from 'node:path';
import { loadConfig } from './config.ts';
import { writeAdminCredentialsFile } from '../admin/auth.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

async function readPasswordFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function promptHidden(prompt: string): Promise<string> {
  return new Promise((res, rej) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume();
    let buf = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (typeof stdin.setRawMode === 'function') stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (ch: Buffer) => {
      const s = ch.toString('utf8');
      if (s === '\r' || s === '\n' || s === '\u0004') {
        cleanup();
        res(buf);
      } else if (s === '\u0003') {
        cleanup();
        rej(new Error('cancelled'));
      } else if (s === '\u007f' || s === '\b') {
        buf = buf.slice(0, -1);
      } else {
        buf += s;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  const configPath = resolve(arg('--config') ?? 'runtime/config.json');
  const username = arg('--username') ?? process.env.OPENFM_ADMIN_INIT_USERNAME;
  const credsPathArg = arg('--credentials-file');
  if (!username) {
    console.error('Usage: node --no-warnings src/server/admin-init.ts --config <config.json> --username <user> [--password-stdin]');
    process.exit(2);
  }

  let credsFile: string;
  if (credsPathArg) {
    credsFile = resolve(credsPathArg);
  } else {
    const cfg = loadConfig(configPath);
    credsFile = resolve(cfg.admin.credentialsFile ?? resolve(dirname(configPath), 'admin.json'));
  }

  let password = process.env.OPENFM_ADMIN_INIT_PASSWORD;
  if (hasFlag('--password-stdin')) {
    password = await readPasswordFromStdin();
  } else if (password === undefined) {
    if (!process.stdin.isTTY) {
      console.error('error: provide password via --password-stdin, OPENFM_ADMIN_INIT_PASSWORD, or an interactive TTY');
      process.exit(2);
    }
    const p1 = await promptHidden(`New admin password for ${username}: `);
    const p2 = await promptHidden('Confirm admin password: ');
    if (p1 !== p2) {
      console.error('error: passwords do not match');
      process.exit(1);
    }
    password = p1;
  }

  const record = writeAdminCredentialsFile(credsFile, username, password);
  console.log(JSON.stringify({ ok: true, username: record.username, credentialsFile: credsFile, updatedAt: record.updatedAt }, null, 2));
}

main().catch((e) => {
  console.error(`openfm admin-init: ${(e as Error).message}`);
  process.exit(1);
});
