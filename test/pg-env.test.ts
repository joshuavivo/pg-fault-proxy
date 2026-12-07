// The rules that decide whether the integration tests may run, and against what.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pgTarget } from './pg-env.ts';

test('no PGPORT: the integration tests are skipped with a reason', () => {
  const reason = pgTarget({});
  assert.equal(typeof reason, 'string');
  assert.match(String(reason), /PGPORT is not set/);
  assert.match(String(pgTarget({ PGPORT: '' })), /PGPORT is not set/);
});

test('PGPORT=5432 is refused unless ALLOW_PGPORT_5432=1', () => {
  assert.throws(() => pgTarget({ PGPORT: '5432' }), /PGPORT is 5432, the default port/);
  assert.throws(() => pgTarget({ PGPORT: '5432', ALLOW_PGPORT_5432: 'yes' }), /PGPORT is 5432/);
  assert.deepEqual(pgTarget({ PGPORT: '5432', ALLOW_PGPORT_5432: '1' }), {
    host: '127.0.0.1',
    port: 5432,
    user: 'postgres',
    database: 'postgres',
  });
});

test('PGPORT must be a port number', () => {
  assert.throws(() => pgTarget({ PGPORT: 'abc' }), /not a port number/);
  assert.throws(() => pgTarget({ PGPORT: '70000' }), /not a port number/);
  assert.deepEqual(pgTarget({ PGPORT: '55483', PGHOST: 'localhost', PGUSER: 'u', PGDATABASE: 'd' }), {
    host: 'localhost',
    port: 55483,
    user: 'u',
    database: 'd',
  });
});
