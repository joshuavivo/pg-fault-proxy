// A test, not production code: a made-up ledger on a disposable PostgreSQL server.
//
// The connection is cut around COMMIT. With pg and these two cuts, the client gets
// the same error whether or not the server committed, so code that retries on that
// error can write the payment twice. The last test shows one way to stop the retry
// from adding a second row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createProxy, type Proxy } from 'pg-fault-proxy';

const raw = process.env.PGPORT;
const skip = raw ? false : 'PGPORT is not set. Start a disposable PostgreSQL and set PGPORT.';
const serverPort = Number(raw);
if (serverPort === 5432) throw new Error('PGPORT is 5432, the default port. Use a disposable server on another port.');
const server = { host: '127.0.0.1', port: serverPort, user: 'postgres', database: 'postgres' };

/** Ask the server directly, not through the proxy. */
async function direct(sql: string): Promise<Record<string, unknown>[]> {
  const client = new pg.Client(server);
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

async function resetLedger(): Promise<void> {
  await direct('drop table if exists retry_example_ledger');
  await direct(
    'create table retry_example_ledger (id serial primary key, payment_key text unique, account text not null, amount_cents int not null)',
  );
}

async function ledgerRows(): Promise<number> {
  return Number((await direct('select count(*)::int as n from retry_example_ledger'))[0]?.n);
}

/** One transaction through the proxy. pg sends begin, the insert and commit as three Query messages. */
async function inTransaction(proxyPort: number, insert: string): Promise<void> {
  const client = new pg.Client({ ...server, port: proxyPort });
  client.on('error', () => {});
  await client.connect();
  try {
    await client.query('begin');
    await client.query(insert);
    await client.query('commit');
  } finally {
    await client.end().catch(() => {});
  }
}

/** Every call inserts a new row. */
const payPlain = (proxyPort: number): Promise<void> =>
  inTransaction(proxyPort, "insert into retry_example_ledger (account, amount_cents) values ('acct-example-001', 4900)");

/**
 * The caller makes one key per payment before the first attempt. The column is unique, so a second insert adds nothing.
 * The key is a UUID made in this file, which is the only reason it is safe to put it in the SQL text. Never build SQL
 * like this from input: use a parameter.
 */
const payKeyed = (proxyPort: number, key: string): Promise<void> =>
  inTransaction(
    proxyPort,
    `insert into retry_example_ledger (payment_key, account, amount_cents) values ('${key}', 'acct-example-001', 4900) on conflict (payment_key) do nothing`,
  );

/** Close the connection just before the nth message of that name in that direction. Fires once. */
function cutBefore(proxy: Proxy, direction: 'toServer' | 'toClient', name: string, nth: number) {
  let seen = 0;
  let fired = false;
  return proxy.onMessage(direction, (m) => {
    if (fired || m.name !== name) return 'pass';
    seen += 1;
    if (seen < nth) return 'pass';
    fired = true;
    return 'close';
  });
}

/**
 * What code does when it reads an error as "it did not happen": try once more. Both attempts carry the same key.
 * Returns the message of the error the first attempt raised, or null if it raised nothing.
 */
async function payWithOneRetry(pay: (proxyPort: number, key: string) => Promise<void>, proxyPort: number): Promise<string | null> {
  const key = `pay-${randomUUID()}`;
  try {
    await pay(proxyPort, key);
    return null;
  } catch (error) {
    await pay(proxyPort, key);
    return (error as Error).message;
  }
}

const dropLedger = (): Promise<unknown> => direct('drop table if exists retry_example_ledger');
const LOST = 'Connection terminated unexpectedly';

test('the client gets the same error whether or not the server committed', { skip }, async (t) => {
  const proxy = await createProxy({ target: { host: server.host, port: server.port } });
  t.after(() => proxy.close());
  t.after(dropLedger);

  // The third Query to the server is the COMMIT. Cut before it: the server never gets it.
  await resetLedger();
  let fault = cutBefore(proxy, 'toServer', 'Query', 3);
  const before = await inTransactionError(() => payPlain(proxy.port));
  await fault.off();
  assert.equal(await ledgerRows(), 0);

  // The third CommandComplete to the client is the answer to COMMIT. Cut before it: the server committed, the client never hears.
  await resetLedger();
  fault = cutBefore(proxy, 'toClient', 'CommandComplete', 3);
  const after = await inTransactionError(() => payPlain(proxy.port));
  await fault.off();
  assert.equal(await ledgerRows(), 1);

  assert.equal(before, LOST);
  assert.equal(after, before);
});

test('a retry on that error writes the payment twice', { skip }, async (t) => {
  const proxy = await createProxy({ target: { host: server.host, port: server.port } });
  t.after(() => proxy.close());
  t.after(dropLedger);
  await resetLedger();

  const fault = cutBefore(proxy, 'toClient', 'CommandComplete', 3);
  assert.equal(await payWithOneRetry(payPlain, proxy.port), LOST, 'the first attempt raised the lost-connection error');
  await fault.off();

  assert.equal(await ledgerRows(), 2, 'one payment, two rows: this is the fault the test is here to show');
});

// Same cut as the test above, where the first attempt committed (2 rows without a key).
test('with one key per payment, the same retry leaves one row', { skip }, async (t) => {
  const proxy = await createProxy({ target: { host: server.host, port: server.port } });
  t.after(() => proxy.close());
  t.after(dropLedger);
  await resetLedger();

  const fault = cutBefore(proxy, 'toClient', 'CommandComplete', 3);
  assert.equal(await payWithOneRetry(payKeyed, proxy.port), LOST, 'the first attempt raised the lost-connection error');
  await fault.off();

  assert.equal(await ledgerRows(), 1);
});

/** Runs the call and returns the message of the error it must raise. */
async function inTransactionError(call: () => Promise<void>): Promise<string> {
  try {
    await call();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('the call did not raise');
}
