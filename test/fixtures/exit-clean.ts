// Run as a child process by the integration tests.
// It leaves the proxy busy (a query waiting behind a 10 minute delay timer,
// a hold, a stall, a blackholed client, a pending waitFor), then
// calls close(). It never calls process.exit(). If close() leaves a socket or
// a timer behind, this process stays alive and the parent test fails.
import pg from 'pg';
import postgres4 from 'postgres';
import postgres3 from 'postgres3';
import { createProxy } from '../../src/index.ts';

const [library, host, port, user, database] = process.argv.slice(2);
if (library !== 'pg' && library !== 'postgres' && library !== 'postgres3') throw new Error('usage: exit-clean.ts pg|postgres|postgres3 host port user database');
const target = { host: host ?? '127.0.0.1', port: Number(port) };
const base = { host: '127.0.0.1', user: user ?? 'postgres', database: database ?? 'postgres' };

const proxy = await createProxy({ target });
let endClient: () => Promise<unknown>;
let slow: Promise<unknown>;

const sent = (): number => {
  const m = proxy.stats().toServer.messages;
  return (m.Query?.seen ?? 0) + (m.Parse?.seen ?? 0);
};
const arrived = (): number => {
  const m = proxy.stats().toServer.messages;
  return (m.Query?.forwarded ?? 0) + (m.Parse?.forwarded ?? 0);
};

// Connect first. Then a 10 minute delay, so the query below sits in the proxy behind a live timer.
if (library === 'pg') {
  const client = new pg.Client({ ...base, port: proxy.port });
  client.on('error', () => {});
  await client.connect();
  proxy.delay({ ms: 600_000, direction: 'toServer' });
  slow = client.query('select pg_sleep(2)').catch(() => 'failed');
  endClient = () => client.end().catch(() => {});
} else {
  const postgres = library === 'postgres3' ? (postgres3 as unknown as typeof postgres4) : postgres4;
  const sql = postgres({ ...base, port: proxy.port, max: 1, fetch_types: false, onnotice: () => {} });
  await sql`select 1`;
  const before = sent();
  proxy.delay({ ms: 600_000, direction: 'toServer' });
  slow = sql`select pg_sleep(2)`.catch(() => 'failed');
  await proxy.waitFor(() => sent() > before);
  endClient = () => sql.end({ timeout: 0 });
}
await proxy.waitFor(() => sent() > arrived());
console.log(`messages waiting behind a timer: ${sent() - arrived()}`);

// A hold that is never released and a stalled answer, for whatever comes next.
proxy.onMessage('toClient', () => 'hold');
proxy.stallAfter({ bytes: 0, direction: 'toClient' });
// A blackholed second client.
proxy.blackhole();
const held = new pg.Client({ ...base, port: proxy.port });
held.on('error', () => {});
const heldConnect = held.connect().catch(() => 'failed');
await proxy.waitFor((s) => s.connections.blackholed === 1);
// A waiter that would otherwise sit for 10 minutes.
const waiter = proxy.waitFor(() => false, { timeoutMs: 600_000 }).catch(() => 'rejected');

await proxy.close();
console.log(`closed, open connections: ${proxy.stats().connections.open}`);
console.log(`slow query: ${String(await slow)}, held connect: ${String(await heldConnect)}, waiter: ${String(await waiter)}`);
await endClient();
await held.end().catch(() => {});
console.log('done');
