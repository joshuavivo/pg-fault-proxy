import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Stats } from '../src/index.ts';
import type { PgTarget } from './pg-env.ts';

/** Queries the server has been asked to run, whichever protocol the client used. */
export function queriesForwarded(stats: Stats): number {
  return (stats.toServer.messages.Query?.forwarded ?? 0) + (stats.toServer.messages.Execute?.forwarded ?? 0);
}

/** How many Query, Parse, Bind and Execute messages have gone to the server. The README says which client sends which. */
export function queryMessages(stats: Stats): { Query: number; Parse: number; Bind: number; Execute: number } {
  const m = stats.toServer.messages;
  return {
    Query: m.Query?.forwarded ?? 0,
    Parse: m.Parse?.forwarded ?? 0,
    Bind: m.Bind?.forwarded ?? 0,
    Execute: m.Execute?.forwarded ?? 0,
  };
}

/** Does the server accept TLS? Asked on a direct connection, not through the proxy. */
export async function serverHasSsl(target: PgTarget): Promise<boolean> {
  const client = new pg.Client(target);
  await client.connect();
  try {
    return (await client.query('show ssl')).rows[0]?.ssl === 'on';
  } finally {
    await client.end();
  }
}

/** Run the exit-clean fixture. Resolves with its output, or rejects if it is still alive after timeoutMs. */
export function runExitClean(library: 'pg' | 'postgres' | 'postgres3', target: PgTarget, timeoutMs = 15_000): Promise<string> {
  const script = fileURLToPath(new URL('./fixtures/exit-clean.ts', import.meta.url));
  const args = [script, library, target.host, String(target.port), target.user, target.database];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the process was still alive ${timeoutMs} ms after start, so something kept a handle open. Output:\n${output}`));
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGKILL') return;
      if (code === 0) resolve(output);
      else reject(new Error(`exit code ${code}. Output:\n${output}`));
    });
  });
}
