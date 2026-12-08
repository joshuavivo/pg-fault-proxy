// The faults against a real PostgreSQL server, driven through node-postgres ("pg").
// Needs PGPORT. See the README for how to start a disposable server.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Config, Pool } from 'pg';
import { createProxy } from '../src/index.ts';
import type { Proxy } from '../src/index.ts';
import { until } from './helpers.ts';
import { pgTarget } from './pg-env.ts';
import { queriesForwarded, queryMessages, runExitClean, serverHasSsl } from './integration-helpers.ts';

const target = pgTarget();
const skip = typeof target === 'string' ? target : false;
const server = typeof target === 'string' ? { host: '', port: 0, user: '', database: '' } : target;

async function open(t: test.TestContext): Promise<{ proxy: Proxy; config: Config }> {
  const proxy = await createProxy({ target: server });
  t.after(() => proxy.close());
  return { proxy, config: { host: '127.0.0.1', port: proxy.port, user: server.user, database: server.database } };
}

function pool(t: test.TestContext, config: Config): Pool {
  const made = new pg.Pool({ ...config, max: 1 });
  made.on('error', () => {});
  t.after(() => made.end().catch(() => {}));
  return made;
}

test('pg: refuse() gives ECONNREFUSED, and the pool reconnects after off()', { skip }, async (t) => {
  const { proxy, config } = await open(t);
  const db = pool(t, config);
  assert.equal((await db.query('select 1 as ok')).rows[0]?.ok, 1);

  const fault = proxy.refuse();
  assert.equal(proxy.drop(), 1);
  // Let the pool notice that its idle connection is gone, so the next query has to connect.
  await until(() => db.totalCount === 0, 'the pool to discard the dropped connection');
  await assert.rejects(db.query('select 1'), { code: 'ECONNREFUSED' });
  await assert.rejects(db.query('select 1'), { code: 'ECONNREFUSED' });

  await fault.off();
  assert.equal((await db.query('select 2 as ok')).rows[0]?.ok, 2);
  assert.equal(proxy.stats().connections.accepted, 2);
});

test('pg: blackhole() runs into the connect timeout and nothing reaches the server', { skip }, async (t) => {
  const { proxy, config } = await open(t);
  const fault = proxy.blackhole();
  const client = new pg.Client({ ...config, connectionTimeoutMillis: 700 });
  client.on('error', () => {});
  t.after(() => client.end().catch(() => {}));

  const started = Date.now();
  await assert.rejects(client.connect(), Error);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 650 && elapsed < 3000, `connect failed after ${elapsed} ms`);
  const stats = proxy.stats();
  assert.equal(stats.connections.blackholed, 1);
  assert.equal(stats.toServer.bytesForwarded, 0);
  assert.equal(stats.toClient.bytesForwarded, 0);

  await fault.off();
  const db = pool(t, config);
  assert.equal((await db.query('select 1 as ok')).rows[0]?.ok, 1);
});

test('pg: drop() in the middle of a query fails it, and a later query works', { skip }, async (t) => {
  const { proxy, config } = await open(t);
  const db = pool(t, config);
  await db.query('select 1');

  const fault = proxy.refuse();
  const slow = db.query('select pg_sleep(2)');
  await proxy.waitFor((s) => queriesForwarded(s) === 2);
  proxy.drop();
  await assert.rejects(slow, Error);
  await until(() => db.totalCount === 0, 'the pool to discard the dropped connection');
  await assert.rejects(db.query('select 1'), { code: 'ECONNREFUSED' });

  await proxy.allow();
  assert.equal(fault.active, false);
  assert.equal((await db.query('select 3 as ok')).rows[0]?.ok, 3);
});

test('pg: a CancelRequest held back in the proxy leaves after the query has finished', { skip }, async (t) => {
  const { proxy, config } = await open(t);
  const client = new pg.Client(config);
  client.on('error', () => {});
  await client.connect();
  t.after(() => client.end().catch(() => {}));
  proxy.onMessage('toServer', (message) => (message.kind === 'cancel-request' ? { delayMs: 1200 } : 'pass'));

  const query = new pg.Query('select pg_sleep(0.3)');
  const settled = new Promise<string>((resolve) => {
    query.once('end', () => resolve('ended'));
    query.once('error', () => resolve('errored'));
  });
  client.query(query);
  await proxy.waitFor((s) => queriesForwarded(s) === 1);
  const openBefore = proxy.stats().connections.open;
  const canceller = new pg.Client(config);
  canceller.on('error', () => {});
  canceller.cancel(client, query);
  await proxy.waitFor((s) => s.toServer.messages.CancelRequest?.seen === 1);
  await settled;

  // What happened on the wire, from the proxy's counters only.
  const atEnd = proxy.stats();
  assert.deepEqual(atEnd.toServer.messages.CancelRequest, { seen: 1, forwarded: 0, dropped: 0 }, 'the cancel is still in the proxy');
  assert.equal(atEnd.toClient.messages.CommandComplete?.forwarded, 1, 'the server finished the query');
  assert.equal(atEnd.toClient.messages.ErrorResponse, undefined, 'the server did not cancel it');

  const later = await proxy.waitFor((s) => s.toServer.messages.CancelRequest?.forwarded === 1);
  assert.equal(later.connections.accepted, 2);
  // The server closes the cancel connection after it has signalled the backend. Wait for that, so the signal reaches the backend while it is idle, where it is ignored.
  await proxy.waitFor((s) => s.connections.open === openBefore);
  assert.equal((await client.query('select 4 as ok')).rows[0]?.ok, 4);
});

test('pg: cutting the socket right after the first DataRow fails the query', { skip }, async (t) => {
  const { proxy, config } = await open(t);
  const db = pool(t, config);
  await db.query('select 1');
  const before = proxy.stats().toClient.messages.DataRow?.forwarded ?? 0;
  const fault = proxy.onMessage('toClient', (message) => (message.name === 'DataRow' ? 'closeAfter' : 'pass'));

  await assert.rejects(db.query('select generate_series(1, 5000)'), Error);
  const stats = proxy.stats();
  assert.equal((stats.toClient.messages.DataRow?.forwarded ?? 0) - before, 1, 'exactly one row got through');
  assert.equal(stats.connections.dropped, 1);

  await fault.off();
  assert.equal((await db.query('select count(*)::int as n from generate_series(1, 5000)')).rows[0]?.n, 5000);
});

test('pg: SSLRequest refused by the server: the stream stays framed', { skip }, async (t) => {
  if (await serverHasSsl(server)) return t.skip('this server has ssl = on. The TLS tests below run instead.');
  const { proxy, config } = await open(t);
  const client = new pg.Client({ ...config, ssl: { rejectUnauthorized: false } });
  client.on('error', () => {});
  await assert.rejects(client.connect(), Error);
  const stats = proxy.stats();
  assert.deepEqual(stats.toServer.messages.SSLRequest, { seen: 1, forwarded: 1, dropped: 0 });
  assert.deepEqual(stats.toClient.messages.SSLResponse, { seen: 1, forwarded: 1, dropped: 0 });
  assert.equal(stats.connections.opaque, 0);
});

test('pg: TLS passes through untouched when no message-aware fault is on', { skip }, async (t) => {
  if (!(await serverHasSsl(server))) return t.skip('this server has ssl = off. Start it with ssl = on to run the TLS tests.');
  const { proxy, config } = await open(t);
  const client = new pg.Client({ ...config, ssl: { rejectUnauthorized: false } });
  client.on('error', () => {});
  await client.connect();
  t.after(() => client.end().catch(() => {}));
  assert.equal((await client.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()')).rows[0]?.ssl, true);

  const stats = proxy.stats();
  assert.equal(stats.connections.opaque, 1);
  assert.deepEqual(Object.keys(stats.toServer.messages), ['SSLRequest'], 'nothing after the SSLRequest is framed');
  assert.deepEqual(Object.keys(stats.toClient.messages), ['SSLResponse']);
  assert.throws(() => proxy.onMessage('toServer', () => 'pass'), /opaque \(tls\)/);

  // Byte-level faults still work on the encrypted stream.
  proxy.drop();
  await assert.rejects(client.query('select 1'), Error);
});

test('pg: TLS with a message-aware fault fails loudly', { skip }, async (t) => {
  if (!(await serverHasSsl(server))) return t.skip('this server has ssl = off. Start it with ssl = on to run the TLS tests.');
  const proxy = await createProxy({ target: server });
  // This test makes the proxy record an error on purpose, so close() must reject.
  t.after(() => assert.rejects(proxy.close(), /error\(s\) were recorded/));
  proxy.onMessage('toServer', (message) => (message.name === 'Query' ? { delayMs: 50 } : 'pass'));
  const client = new pg.Client({ host: '127.0.0.1', port: proxy.port, user: server.user, database: server.database, ssl: { rejectUnauthorized: false } });
  client.on('error', () => {});
  t.after(() => client.end().catch(() => {}));

  // How the client reports the dead connection is its business. The proxy's report is what counts.
  client.connect().catch(() => {});
  // A waitFor that is pending when the error is recorded rejects with it.
  await assert.rejects(proxy.waitFor(() => false), /the stream is opaque \(tls\) so onMessage cannot see messages/);
  const stats = proxy.stats();
  assert.equal(stats.errors.length, 1);
  assert.equal(stats.toServer.messages.StartupMessage, undefined);
  await assert.rejects(proxy.close(), /error\(s\) were recorded/);
});

test('pg: a query without parameters travels as Query, one with parameters as Parse, Bind, Execute', { skip }, async (t) => {
  const { proxy, config } = await open(t);
  const db = pool(t, config);
  await db.query('select 1');
  assert.deepEqual(queryMessages(proxy.stats()), { Query: 1, Parse: 0, Bind: 0, Execute: 0 });
  await db.query('select $1::int', [1]);
  assert.deepEqual(queryMessages(proxy.stats()), { Query: 1, Parse: 1, Bind: 1, Execute: 1 });
});

test('pg: after close() the process exits by itself', { skip }, async () => {
  const output = await runExitClean('pg', server);
  assert.match(output, /messages waiting behind a timer: [1-9]/);
  assert.match(output, /closed, open connections: 0/);
  assert.match(output, /waiter: rejected/);
  assert.match(output, /done/);
});
