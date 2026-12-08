// The faults against a real PostgreSQL server, driven through postgres.js ("postgres").
// Every test runs twice: once with postgres.js 4 and once with postgres.js 3, installed side by side as "postgres3".
// Needs PGPORT. See the README for how to start a disposable server.
import test from 'node:test';
import assert from 'node:assert/strict';
import postgres4 from 'postgres';
import postgres3 from 'postgres3';
import { createProxy } from '../src/index.ts';
import type { Proxy } from '../src/index.ts';
import { sleep, until } from './helpers.ts';
import { pgTarget } from './pg-env.ts';
import { queriesForwarded, queryMessages, runExitClean, serverHasSsl } from './integration-helpers.ts';

const target = pgTarget();
const skip = typeof target === 'string' ? target : false;
const server = typeof target === 'string' ? { host: '', port: 0, user: '', database: '' } : target;

type Sql = ReturnType<typeof postgres4>;

interface Rig {
  proxy: Proxy;
  sql: Sql;
  /** How many of the client's connections have closed so far. */
  closes: () => number;
}

// postgres.js 3 has its own types. The options and calls used here are the same in both, so one type covers both.
const clients = [
  { label: 'postgres.js 4', library: 'postgres', postgres: postgres4 },
  { label: 'postgres.js 3', library: 'postgres3', postgres: postgres3 as unknown as typeof postgres4 },
] as const;

for (const { label, library, postgres } of clients) {
  async function open(t: test.TestContext, options: Record<string, unknown> = {}): Promise<Rig> {
    const proxy = await createProxy({ target: server });
    const { expectErrors: _expectErrors, ...clientOptions } = options;
    let closes = 0;
    const sql = postgres({
      host: '127.0.0.1',
      port: proxy.port,
      user: server.user,
      database: server.database,
      max: 1,
      fetch_types: false,
      backoff: () => 0.01,
      onnotice: () => {},
      onclose: () => {
        closes += 1;
      },
      ...clientOptions,
    });
    t.after(async () => {
      await sql.end({ timeout: 0 });
      if (options.expectErrors === true) await assert.rejects(proxy.close(), /error\(s\) were recorded/);
      else await proxy.close();
    });
    return { proxy, sql, closes: () => closes };
  }

  test(`${label}: refuse() gives ECONNREFUSED, and the client reconnects after off()`, { skip }, async (t) => {
    const { proxy, sql, closes } = await open(t);
    assert.equal((await sql`select 1 as ok`)[0]?.ok, 1);

    const fault = proxy.refuse();
    assert.equal(proxy.drop(), 1);
    // Let the client notice that its idle connection is gone, so the next query has to connect.
    await until(() => closes() === 1, 'the client to see the dropped connection');
    await assert.rejects(sql`select 1`, { code: 'ECONNREFUSED' });
    await assert.rejects(sql`select 1`, { code: 'ECONNREFUSED' });

    await fault.off();
    // After two failed connects, postgres.js 4 rejects a query at once with the last connect error, without
    // connecting, until its backoff has passed. postgres.js 3 holds a query until the backoff since the last
    // failed connect has passed, and then connects. So ask until a query gets through.
    const deadline = Date.now() + 5000;
    let ok: unknown;
    while (ok === undefined) {
      assert.ok(Date.now() <= deadline, 'no query got through in 5 s after off()');
      ok = await sql`select 2 as ok`.then(
        (rows) => rows[0]?.ok,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ECONNREFUSED') throw error;
        },
      );
      if (ok === undefined) await sleep(5);
    }
    assert.equal(ok, 2);
    assert.equal(proxy.stats().connections.accepted, 2, 'one connection before refuse() and exactly one after off()');
  });

  test(`${label}: blackhole() runs into the connect timeout and nothing reaches the server`, { skip }, async (t) => {
    const { proxy, sql } = await open(t, { connect_timeout: 1 });
    const fault = proxy.blackhole();

    const started = Date.now();
    await assert.rejects(sql`select 1`, Error);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 950 && elapsed < 4000, `connect failed after ${elapsed} ms`);
    const stats = proxy.stats();
    assert.ok(stats.connections.blackholed >= 1);
    assert.equal(stats.toServer.bytesForwarded, 0);
    assert.equal(stats.toClient.bytesForwarded, 0);

    // Drop what is held, so the client's next connect goes straight through.
    proxy.drop();
    await fault.off();
    assert.equal((await sql`select 1 as ok`)[0]?.ok, 1);
  });

  test(`${label}: drop() in the middle of a query fails it, and a later query works`, { skip }, async (t) => {
    const { proxy, sql, closes } = await open(t);
    await sql`select 1`;

    const fault = proxy.refuse();
    // postgres.js sends a query when it is awaited or executed, not when it is built.
    const slow = sql`select pg_sleep(2)`.execute();
    await proxy.waitFor((s) => queriesForwarded(s) === 2);
    proxy.drop();
    await assert.rejects(slow, Error);
    await until(() => closes() === 1, 'the client to see the dropped connection');
    await assert.rejects(sql`select 1`, { code: 'ECONNREFUSED' });

    await proxy.allow();
    assert.equal(fault.active, false);
    assert.equal((await sql`select 3 as ok`)[0]?.ok, 3);
  });

  test(`${label}: a CancelRequest held back in the proxy leaves after the query has finished`, { skip }, async (t) => {
    const { proxy, sql } = await open(t);
    await sql`select 1`;
    proxy.onMessage('toServer', (message) => (message.kind === 'cancel-request' ? { delayMs: 1200 } : 'pass'));
    const before = proxy.stats().toClient.messages.CommandComplete?.forwarded ?? 0;

    const query = sql`select pg_sleep(0.3)`;
    const settled = query.then(
      () => 'resolved',
      () => 'rejected',
    );
    await proxy.waitFor((s) => queriesForwarded(s) === 2);
    const openBefore = proxy.stats().connections.open;
    query.cancel();
    await proxy.waitFor((s) => s.toServer.messages.CancelRequest?.seen === 1);
    await proxy.waitFor((s) => (s.toClient.messages.CommandComplete?.forwarded ?? 0) === before + 1);

    // What happened on the wire, from the proxy's counters only.
    const atEnd = proxy.stats();
    assert.deepEqual(atEnd.toServer.messages.CancelRequest, { seen: 1, forwarded: 0, dropped: 0 }, 'the cancel is still in the proxy');
    assert.equal(atEnd.toClient.messages.ErrorResponse, undefined, 'the server did not cancel the query');

    const later = await proxy.waitFor((s) => s.toServer.messages.CancelRequest?.forwarded === 1);
    assert.equal(later.connections.accepted, 2);
    // The server closes the cancel connection after it has signalled the backend. Wait for that, so the signal reaches the backend while it is idle, where it is ignored.
    await proxy.waitFor((s) => s.connections.open === openBefore);
    await settled;
    assert.equal((await sql`select 4 as ok`)[0]?.ok, 4);
  });

  test(`${label}: cutting the socket right after the first DataRow fails the query`, { skip }, async (t) => {
    const { proxy, sql } = await open(t);
    await sql`select 1`;
    const before = proxy.stats().toClient.messages.DataRow?.forwarded ?? 0;
    const fault = proxy.onMessage('toClient', (message) => (message.name === 'DataRow' ? 'closeAfter' : 'pass'));

    await assert.rejects(sql`select generate_series(1, 5000)`, Error);
    const stats = proxy.stats();
    assert.equal((stats.toClient.messages.DataRow?.forwarded ?? 0) - before, 1, 'exactly one row got through');
    assert.equal(stats.connections.dropped, 1);

    await fault.off();
    // Read the last row. This test is about the proxy, not about how the client numbers rows after a cut.
    assert.equal((await sql`select count(*)::int as n from generate_series(1, 5000)`).at(-1)?.n, 5000);
  });

  test(`${label}: SSLRequest refused by the server: the client continues in the clear and stays framed`, { skip }, async (t) => {
    if (await serverHasSsl(server)) return t.skip('this server has ssl = on. The TLS tests below run instead.');
    const { proxy, sql } = await open(t, { ssl: 'prefer' });
    let queries = 0;
    proxy.onMessage('toServer', (message) => {
      if (message.name === 'Parse' || message.name === 'Query') queries += 1;
      return 'pass';
    });
    assert.equal((await sql`select 1 as ok`)[0]?.ok, 1);
    const stats = proxy.stats();
    assert.deepEqual(stats.toServer.messages.SSLRequest, { seen: 1, forwarded: 1, dropped: 0 });
    assert.deepEqual(stats.toClient.messages.SSLResponse, { seen: 1, forwarded: 1, dropped: 0 });
    assert.equal(stats.toServer.messages.StartupMessage?.forwarded, 1);
    assert.equal(stats.connections.opaque, 0);
    assert.equal(queries, 1);
  });

  test(`${label}: TLS passes through untouched when no message-aware fault is on`, { skip }, async (t) => {
    if (!(await serverHasSsl(server))) return t.skip('this server has ssl = off. Start it with ssl = on to run the TLS tests.');
    const { proxy, sql } = await open(t, { ssl: { rejectUnauthorized: false } });
    assert.equal((await sql`select ssl from pg_stat_ssl where pid = pg_backend_pid()`)[0]?.ssl, true);

    const stats = proxy.stats();
    assert.equal(stats.connections.opaque, 1);
    assert.deepEqual(Object.keys(stats.toServer.messages), ['SSLRequest'], 'nothing after the SSLRequest is framed');
    assert.deepEqual(Object.keys(stats.toClient.messages), ['SSLResponse']);
    assert.throws(() => proxy.onMessage('toServer', () => 'pass'), /opaque \(tls\)/);

    // Byte-level faults still work on the encrypted stream.
    const stall = proxy.stallAfter({ bytes: 0, direction: 'toClient' });
    const outcome = await Promise.race([sql`select 1`.then(() => 'answered'), new Promise((r) => setTimeout(() => r('no answer'), 300))]);
    assert.equal(outcome, 'no answer');
    await stall.off();
  });

  test(`${label}: TLS with a message-aware fault fails loudly`, { skip }, async (t) => {
    if (!(await serverHasSsl(server))) return t.skip('this server has ssl = off. Start it with ssl = on to run the TLS tests.');
    const { proxy, sql } = await open(t, { ssl: { rejectUnauthorized: false }, connect_timeout: 2, expectErrors: true });
    proxy.onMessage('toServer', (message) => (message.name === 'Query' ? { delayMs: 50 } : 'pass'));

    // The client may fail the query or keep reconnecting. That is its business. The proxy's report is what counts.
    sql`select 1`.catch(() => {});
    // A waitFor that is pending when the error is recorded rejects with it.
    await assert.rejects(proxy.waitFor(() => false), /the stream is opaque \(tls\) so onMessage cannot see messages/);
    assert.equal(proxy.stats().toServer.messages.Query, undefined);
    await sql.end({ timeout: 0 });
    await assert.rejects(proxy.close(), /error\(s\) were recorded/);
  });

  test(`${label}: a tagged query travels as Parse, Bind, Execute; unsafe() without parameters, simple() and begin as Query`, { skip }, async (t) => {
    const { proxy, sql } = await open(t);
    const sent = () => queryMessages(proxy.stats());
    await sql`select 1`;
    assert.deepEqual(sent(), { Query: 0, Parse: 1, Bind: 1, Execute: 1 });
    await sql`select ${1}::int`;
    assert.deepEqual(sent(), { Query: 0, Parse: 2, Bind: 2, Execute: 2 });
    // The client prepared the first query, so running it again on the same connection sends no second Parse.
    await sql`select 1`;
    assert.deepEqual(sent(), { Query: 0, Parse: 2, Bind: 3, Execute: 3 });
    await sql.unsafe('select 1');
    assert.deepEqual(sent(), { Query: 1, Parse: 2, Bind: 3, Execute: 3 });
    await sql.unsafe('select $1::int', [1]);
    assert.deepEqual(sent(), { Query: 1, Parse: 3, Bind: 4, Execute: 4 });
    await sql`select 1`.simple();
    assert.deepEqual(sent(), { Query: 2, Parse: 3, Bind: 4, Execute: 4 });

    // A transaction with nothing in it: begin travels as Query on both majors. postgres.js 4 sends commit as Query
    // too. postgres.js 3 sends commit as Parse, Bind, Execute.
    await sql.begin(async () => {});
    const after = library === 'postgres' ? { Query: 4, Parse: 3, Bind: 4, Execute: 4 } : { Query: 3, Parse: 4, Bind: 5, Execute: 5 };
    assert.deepEqual(sent(), after);
  });

  test(`${label}: after close() the process exits by itself`, { skip }, async () => {
    const output = await runExitClean(library, server);
    assert.match(output, /messages waiting behind a timer: [1-9]/);
    assert.match(output, /closed, open connections: 0/);
    assert.match(output, /waiter: rejected/);
    assert.match(output, /done/);
  });
}
