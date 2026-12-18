import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createProxy } from 'pg-fault-proxy';

test('the pool recovers after its connection is cut in the middle of a query', async (t) => {
  const proxy = await createProxy({ target: { host: process.env.PGHOST ?? '127.0.0.1', port: Number(process.env.PGPORT) } });
  t.after(() => proxy.close());
  const pool = new pg.Pool({
    host: '127.0.0.1',
    port: proxy.port,
    user: process.env.PGUSER ?? 'postgres',
    database: process.env.PGDATABASE ?? 'postgres',
  });
  t.after(() => pool.end());
  pool.on('error', () => {});

  const slow = pool.query('select pg_sleep(2)');
  await proxy.waitFor((stats) => stats.toServer.messages.Query?.forwarded === 1);
  assert.equal(proxy.drop(), 1);
  await assert.rejects(slow);
  assert.equal((await pool.query('select 1 as ok')).rows[0]?.ok, 1);
});
