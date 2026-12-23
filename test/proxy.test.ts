// Fault behaviour against a stand-in server, so each test controls every byte.
// No PostgreSQL needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createProxy } from '../src/index.ts';
import type { Proxy, ProxyMessage } from '../src/index.ts';
import { cancelRequest, connect, gssencRequest, query, sleep, sslRequest, startUpstream, startup, typed, until } from './helpers.ts';
import type { Peer, Upstream } from './helpers.ts';

interface Rig {
  upstream: Upstream;
  proxy: Proxy;
}

/** A stand-in server plus a proxy in front of it. Both are closed when the test ends. */
async function rig(t: test.TestContext, onPeer?: (peer: Peer) => void): Promise<Rig> {
  const upstream = await startUpstream(onPeer);
  const proxy = await createProxy({ target: { port: upstream.port } });
  // close() rejects if the proxy recorded an error, so a test that did not expect one fails here.
  t.after(async () => {
    try {
      await proxy.close();
    } finally {
      await upstream.close();
    }
  });
  return { upstream, proxy };
}

/** For tests that make the proxy record errors on purpose. They assert on close() themselves. */
async function rigWithErrors(t: test.TestContext, onPeer?: (peer: Peer) => void): Promise<Rig> {
  const upstream = await startUpstream(onPeer);
  const proxy = await createProxy({ target: { port: upstream.port } });
  t.after(async () => {
    try {
      await assert.rejects(proxy.close(), /error\(s\) were recorded/);
    } finally {
      await upstream.close();
    }
  });
  return { upstream, proxy };
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const peerAt = (upstream: Upstream, index: number): Peer => {
  const peer = upstream.peers[index];
  assert.ok(peer, `the target has no connection ${index}`);
  return peer;
};

test('passes bytes both ways unchanged and counts them', async (t) => {
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.write(Buffer.concat([typed('R', Buffer.alloc(4)), typed('Z', 'I')]));
  });
  const client = await connect(proxy.port);
  const sent = Buffer.concat([startup(), query('select 1'), typed('X')]);
  client.socket.write(sent);

  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === sent.length, 'bytes at target');
  await until(() => client.received().length === 15, 'bytes at client');
  assert.deepEqual(peerAt(upstream, 0).received(), sent);
  assert.deepEqual(client.received(), Buffer.concat([typed('R', Buffer.alloc(4)), typed('Z', 'I')]));

  const stats = proxy.stats();
  assert.deepEqual(stats.connections, {
    accepted: 1,
    open: 1,
    blackholed: 0,
    dropped: 0,
    upstreamFailed: 0,
    opaque: 0,
  });
  assert.equal(stats.toServer.bytesReceived, sent.length);
  assert.equal(stats.toServer.bytesForwarded, sent.length);
  assert.equal(stats.toClient.bytesForwarded, 15);
  assert.deepEqual(stats.toServer.messages, {
    StartupMessage: { seen: 1, forwarded: 1, dropped: 0 },
    Query: { seen: 1, forwarded: 1, dropped: 0 },
    Terminate: { seen: 1, forwarded: 1, dropped: 0 },
  });
  assert.deepEqual(stats.toClient.messages, {
    Authentication: { seen: 1, forwarded: 1, dropped: 0 },
    ReadyForQuery: { seen: 1, forwarded: 1, dropped: 0 },
  });
  assert.deepEqual(stats.errors, []);
});

test('stats() returns a copy', async (t) => {
  const { proxy } = await rig(t);
  const stats = proxy.stats();
  stats.connections.accepted = 99;
  stats.toServer.messages.Query = { seen: 9, forwarded: 9, dropped: 9 };
  assert.equal(proxy.stats().connections.accepted, 0);
  assert.equal(proxy.stats().toServer.messages.Query, undefined);
});

test('listens on 127.0.0.1 by default and refuses other addresses unless told', async (t) => {
  const { proxy } = await rig(t);
  assert.equal(proxy.host, '127.0.0.1');
  assert.ok(proxy.port > 0);

  // If the guard were broken these would listen. Close whatever comes back before asserting.
  const attempts = await Promise.allSettled([
    createProxy({ target: { port: 1 }, listen: { host: '0.0.0.0' } }),
    createProxy({ target: { port: 1 }, listen: { host: '192.168.1.10' } }),
    createProxy({ target: { port: 1 }, listen: { host: '::' } }),
    createProxy({ target: { port: 0 } }),
  ]);
  for (const attempt of attempts) if (attempt.status === 'fulfilled') await attempt.value.close();
  const reasons = attempts.map((a) => (a.status === 'rejected' ? String(a.reason) : 'listening'));
  assert.match(reasons[0] ?? '', /refusing to listen on 0\.0\.0\.0: not a loopback address/);
  assert.match(reasons[1] ?? '', /not a loopback address/);
  assert.match(reasons[2] ?? '', /not a loopback address/);
  assert.match(reasons[3] ?? '', /target\.port/);

  const open = await createProxy({ target: { port: 1 }, listen: { host: '0.0.0.0' }, allowNonLoopback: true });
  t.after(() => open.close());
  assert.equal(open.host, '0.0.0.0');
});

test('listens on ::1 when asked', async (t) => {
  const { upstream } = await rig(t);
  let proxy: Proxy;
  try {
    proxy = await createProxy({ target: { port: upstream.port }, listen: { host: '::1' } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRNOTAVAIL') return t.skip('this machine has no ::1 address');
    throw error;
  }
  t.after(() => proxy.close());
  const socket = net.connect({ host: '::1', port: proxy.port });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.write(startup());
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === startup().length, 'bytes at target');
});

test('refuse(): connect is refused, then accepted again on the same port after off()', async (t) => {
  const { upstream, proxy } = await rig(t);
  const port = proxy.port;
  const fault = proxy.refuse();
  assert.equal(fault.active, true);

  await assert.rejects(connect(port), { code: 'ECONNREFUSED' });
  await assert.rejects(connect(port), { code: 'ECONNREFUSED' });
  assert.equal(upstream.peers.length, 0);

  await fault.off();
  assert.equal(fault.active, false);
  assert.equal(proxy.port, port);
  const client = await connect(port);
  client.socket.write(startup());
  await until(() => upstream.peers.length === 1, 'connection at target');
});

test('refuse() leaves open connections alone', async (t) => {
  const { upstream, proxy } = await rig(t);
  const client = await connect(proxy.port);
  await until(() => upstream.peers.length === 1, 'connection at target');
  proxy.refuse();
  client.socket.write(startup());
  await until(() => peerAt(upstream, 0).received().length === startup().length, 'bytes at target');
  assert.equal(client.closed, false);
});

test('refuse(): if another process takes the port, off() rejects and a later off() can retry', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.refuse();
  const squatter = net.createServer((socket) => socket.destroy());
  squatter.listen(proxy.port, '127.0.0.1');
  await once(squatter, 'listening');
  await assert.rejects(fault.off(), { code: 'EADDRINUSE' });

  squatter.close();
  await once(squatter, 'close');
  await assert.rejects(connect(proxy.port), { code: 'ECONNREFUSED' });
  // The port is free again. A new refuse() and off() reopens it.
  await proxy.refuse().off();
  const client = await connect(proxy.port);
  await until(() => upstream.peers.length === 1, 'connection at target');
  client.socket.destroy();
});

test('listen.port: the proxy listens where it is told', async (t) => {
  const { upstream, proxy } = await rig(t);
  // Borrow a port number the OS just handed out, then free it.
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as net.AddressInfo).port;
  probe.close();
  await once(probe, 'close');

  const fixed = await createProxy({ target: { port: upstream.port }, listen: { port } });
  t.after(() => fixed.close());
  assert.equal(fixed.port, port);
  assert.notEqual(fixed.port, proxy.port);
  (await connect(port)).socket.destroy();
});

test('two refuse() faults: the port opens only when both are off', async (t) => {
  const { proxy } = await rig(t);
  const first = proxy.refuse();
  const second = proxy.refuse();
  await first.off();
  await assert.rejects(connect(proxy.port), { code: 'ECONNREFUSED' });
  await second.off();
  (await connect(proxy.port)).socket.destroy();
});

test('blackhole(): the client connects, nothing reaches the target, nothing comes back', async (t) => {
  const { upstream, proxy } = await rig(t, (peer) => peer.socket.write(typed('Z', 'I')));
  const fault = proxy.blackhole();

  const client = await connect(proxy.port);
  client.socket.write(startup());
  await proxy.waitFor((s) => s.connections.blackholed === 1);
  await sleep(150);
  assert.equal(upstream.peers.length, 0);
  assert.equal(client.received().length, 0);
  assert.equal(client.closed, false);
  assert.equal(proxy.stats().toServer.bytesForwarded, 0);

  // off() connects the held client through, with the bytes it already sent.
  await fault.off();
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length > 0, 'held bytes at target');
  assert.deepEqual(peerAt(upstream, 0).received(), startup());
  await until(() => client.received().length === 6, 'answer at client');
});

test('blackhole(): a held client that closes or half-closes is dropped, and off() does not connect it through', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.blackhole();

  const closer = await connect(proxy.port);
  closer.socket.write(startup());
  await proxy.waitFor((s) => s.connections.open === 1);
  closer.socket.destroy();
  await proxy.waitFor((s) => s.connections.open === 0);

  const halfCloser = net.connect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true });
  t.after(() => halfCloser.destroy());
  const gone = new Promise<void>((resolve) => halfCloser.once('close', () => resolve()));
  await once(halfCloser, 'connect');
  halfCloser.resume();
  halfCloser.end(startup());
  await gone;
  await proxy.waitFor((s) => s.connections.open === 0);

  await fault.off();
  await sleep(100);
  assert.equal(upstream.peers.length, 0, 'the bytes those clients sent never reach the target');
  assert.equal(proxy.stats().toServer.bytesForwarded, 0);
  assert.equal(proxy.stats().connections.blackholed, 2);
});

test('drop(): destroys every open connection on both sides and returns the count', async (t) => {
  const { upstream, proxy } = await rig(t);
  const a = await connect(proxy.port);
  const b = await connect(proxy.port);
  await until(() => upstream.peers.length === 2, 'two connections at target');

  assert.equal(proxy.drop(), 2);
  await until(() => a.closed && b.closed, 'clients closed');
  await until(() => upstream.peers.every((p) => p.closed), 'target sockets closed');
  assert.equal(proxy.stats().connections.open, 0);
  assert.equal(proxy.stats().connections.dropped, 2);
  assert.equal(a.error, null);

  // The proxy still accepts.
  const c = await connect(proxy.port);
  c.socket.write(startup());
  await until(() => upstream.peers.length === 3 && peerAt(upstream, 2).received().length > 0, 'new connection works');
  assert.equal(proxy.drop(), 1);
});

test('drop({ reset: true }): the client sees ECONNRESET', async (t) => {
  const { upstream, proxy } = await rig(t);
  const client = await connect(proxy.port);
  await until(() => upstream.peers.length === 1, 'connection at target');
  proxy.drop({ reset: true });
  await until(() => client.closed, 'client closed');
  assert.equal(client.error?.code, 'ECONNRESET');
});

test('delay(): bytes arrive late, in order, in the chosen direction only', async (t) => {
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.on('data', () => peer.socket.write(typed('Z', 'I')));
  });
  const fault = proxy.delay({ ms: 250, direction: 'toServer' });
  const client = await connect(proxy.port);
  const started = Date.now();
  client.socket.write(startup());
  await sleep(20);
  client.socket.write(query('select 1'));

  await sleep(120);
  assert.equal(upstream.peers[0]?.received().length ?? 0, 0, 'nothing arrives before the delay');
  await until(() => client.received().length > 0, 'answer at client');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 240, `first answer after ${elapsed} ms`);
  await until(() => peerAt(upstream, 0).received().length === startup().length + 14, 'all bytes at target');
  assert.deepEqual(peerAt(upstream, 0).received(), Buffer.concat([startup(), query('select 1')]));

  // Bytes already waiting when the fault is turned off still wait out their time.
  const lateStart = Date.now();
  const beforeLate = peerAt(upstream, 0).received().length;
  client.socket.write(typed('H'));
  await proxy.waitFor((st) => st.toServer.messages.Flush?.seen === 1);
  await fault.off();
  await until(() => peerAt(upstream, 0).received().length === beforeLate + 5, 'the late bytes');
  assert.ok(Date.now() - lateStart >= 240, 'off() does not flush delayed bytes early');
  await sleep(50);

  // With the fault off a round trip is fast.
  await fault.off();
  const before = client.received().length;
  client.socket.write(typed('S'));
  await until(() => client.received().length > before, 'second answer');
  assert.equal(proxy.stats().toServer.messages.Sync?.forwarded, 1);
});

test('faults validate their input', async (t) => {
  const { proxy } = await rig(t);
  assert.throws(() => proxy.delay({ ms: -1 }), RangeError);
  assert.throws(() => proxy.delay({ ms: Number.NaN }), TypeError);
  assert.throws(() => proxy.delay({ ms: '5' as unknown as number }), TypeError);
  assert.throws(() => proxy.delay({ ms: 1, direction: 'sideways' as 'both' }), /direction must be/);
  assert.throws(() => proxy.delay({ ms: 1, scope: 'current' as 'all' }), /scope must be "all" or "new"/);
  assert.throws(() => proxy.stallAfter({} as { bytes: number }), /bytes must be a non-negative integer/);
  assert.throws(() => proxy.stallAfter({ bytes: 1.5 }), /non-negative integer/);
  assert.throws(() => proxy.stallAfter({ bytes: -1 }), /non-negative integer/);
  assert.throws(() => proxy.onMessage('toServer', 'drop' as unknown as () => 'drop'), /handler function/);
  assert.throws(() => proxy.onMessage('up' as 'both', () => 'pass'), /direction must be/);
  assert.equal(proxy.stats().errors.length, 0);
});

test('stallAfter({ bytes }): exactly that many bytes arrive, the rest after off()', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.stallAfter({ bytes: 10, direction: 'toServer' });
  const client = await connect(proxy.port);
  const sent = Buffer.concat([startup(), query('select 1')]);
  client.socket.write(sent);

  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === 10, '10 bytes at target');
  await sleep(100);
  assert.deepEqual(peerAt(upstream, 0).received(), sent.subarray(0, 10));
  assert.equal(proxy.stats().toServer.bytesForwarded, 10);
  assert.equal(proxy.stats().toServer.bytesReceived, sent.length);
  assert.equal(client.closed, false, 'a stall keeps the connection open');

  await fault.off();
  await until(() => peerAt(upstream, 0).received().length === sent.length, 'the rest at target');
  assert.deepEqual(peerAt(upstream, 0).received(), sent);
});

test('stallAfter({ bytes: 0 }) in one direction leaves the other direction flowing', async (t) => {
  const { upstream, proxy } = await rig(t);
  proxy.stallAfter({ bytes: 0, direction: 'toClient' });
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length > 0, 'bytes at target');
  peerAt(upstream, 0).socket.write(typed('Z', 'I'));
  await proxy.waitFor((s) => s.toClient.bytesReceived === 6);
  await sleep(100);
  assert.equal(client.received().length, 0);
  assert.equal(proxy.stats().toClient.bytesForwarded, 0);
});

test('onMessage "drop": the message is removed and its neighbours arrive intact', async (t) => {
  const { upstream, proxy } = await rig(t);
  const seen: ProxyMessage[] = [];
  proxy.onMessage('toServer', (message) => {
    seen.push(message);
    return message.name === 'Query' && message.seq === 2 ? 'drop' : 'pass';
  });
  const client = await connect(proxy.port);
  // Sent in small pieces so the dropped message spans several chunks.
  const sent = Buffer.concat([startup(), query('select 1'), query('select 2'), query('select 3')]);
  for (let at = 0; at < sent.length; at += 7) {
    client.socket.write(sent.subarray(at, at + 7));
    await sleep(2);
  }

  const expected = Buffer.concat([startup(), query('select 1'), query('select 3')]);
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === expected.length, 'bytes at target');
  assert.deepEqual(peerAt(upstream, 0).received(), expected);
  assert.deepEqual(proxy.stats().toServer.messages.Query, { seen: 3, forwarded: 2, dropped: 1 });
  assert.deepEqual(
    seen.map((m) => [m.connection, m.direction, m.kind, m.type, m.name, m.length, m.seq]),
    [
      [1, 'toServer', 'startup', null, 'StartupMessage', startup().length, 0],
      [1, 'toServer', 'message', 'Q', 'Query', 14, 1],
      [1, 'toServer', 'message', 'Q', 'Query', 14, 2],
      [1, 'toServer', 'message', 'Q', 'Query', 14, 3],
    ],
  );
  // The handler is given framing only. No payload field exists.
  assert.deepEqual(Object.keys(seen[1] ?? {}).sort(), ['connection', 'direction', 'kind', 'length', 'name', 'seq', 'type']);
});

test('onMessage "hold": the message and everything behind it wait for release()', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.onMessage('toServer', (message) => (message.name === 'Query' ? 'hold' : 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1'), typed('X')]));

  await proxy.waitFor((s) => s.toServer.messages.Terminate?.seen === 1);
  await sleep(100);
  assert.deepEqual(peerAt(upstream, 0).received(), startup());
  assert.deepEqual(proxy.stats().toServer.messages.Query, { seen: 1, forwarded: 0, dropped: 0 });

  assert.equal(fault.release(), 1);
  await until(() => peerAt(upstream, 0).received().length === startup().length + 19, 'held bytes at target');
  assert.deepEqual(peerAt(upstream, 0).received(), Buffer.concat([startup(), query('select 1'), typed('X')]));
  assert.equal(fault.active, true);

  // Still on: the next Query is held too, and off() lets it go.
  client.socket.write(query('select 2'));
  await proxy.waitFor((s) => s.toServer.messages.Query?.seen === 2);
  await sleep(50);
  assert.equal(proxy.stats().toServer.messages.Query?.forwarded, 1);
  await fault.off();
  await proxy.waitFor((s) => s.toServer.messages.Query?.forwarded === 2);
});

test('onMessage { delayMs }: a CancelRequest is held back for that long', async (t) => {
  const { upstream, proxy } = await rig(t);
  proxy.onMessage('toServer', (message) => (message.kind === 'cancel-request' ? { delayMs: 300 } : 'pass'));

  const main = await connect(proxy.port);
  main.socket.write(Buffer.concat([startup(), query('select pg_sleep(1)')]));
  const cancel = await connect(proxy.port);
  const sentAt = Date.now();
  // Like a real client: write the request, then finish the socket straight away.
  cancel.socket.end(cancelRequest());

  await until(() => upstream.peers.length === 2, 'both connections at target');
  await until(() => peerAt(upstream, 0).received().length > startup().length, 'query at target');
  assert.equal(peerAt(upstream, 1).received().length, 0, 'the query is not delayed, the cancel is');
  assert.deepEqual(proxy.stats().toServer.messages.CancelRequest, { seen: 1, forwarded: 0, dropped: 0 });

  await proxy.waitFor((s) => s.toServer.messages.CancelRequest?.forwarded === 1);
  const elapsed = Date.now() - sentAt;
  assert.ok(elapsed >= 290, `cancel forwarded after ${elapsed} ms`);
  await until(() => peerAt(upstream, 1).received().length === 16, 'cancel bytes at target');
  assert.deepEqual(peerAt(upstream, 1).received(), cancelRequest());
  // The client's end of stream arrives after the delayed bytes, not before.
  await until(() => peerAt(upstream, 1).ended, 'end of stream at target');
});

test('onMessage "close": the connection is cut before the message is forwarded', async (t) => {
  const { upstream, proxy } = await rig(t);
  proxy.onMessage('toClient', (message) => (message.name === 'DataRow' ? 'close' : 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await until(() => upstream.peers.length === 1, 'connection at target');
  peerAt(upstream, 0).socket.write(Buffer.concat([typed('T', 'head'), typed('D', 'row1'), typed('D', 'row2')]));

  await until(() => client.closed, 'client closed');
  assert.deepEqual(client.received(), typed('T', 'head'));
  await until(() => peerAt(upstream, 0).closed, 'target socket closed');
  assert.deepEqual(proxy.stats().toClient.messages.DataRow, { seen: 1, forwarded: 0, dropped: 0 });
  assert.equal(proxy.stats().connections.dropped, 1);
});

test('onMessage "closeAfter": the message arrives whole, then the connection is cut', async (t) => {
  const { upstream, proxy } = await rig(t);
  proxy.onMessage('toClient', (message) => (message.name === 'DataRow' ? 'closeAfter' : 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await until(() => upstream.peers.length === 1, 'connection at target');
  const big = typed('D', Buffer.alloc(300_000, 0x62));
  peerAt(upstream, 0).socket.write(Buffer.concat([typed('T', 'head'), big, typed('D', 'row2'), typed('C', 'done')]));

  await until(() => client.closed, 'client closed');
  // Compared by length and hash: a failed deepEqual on 300 KB takes a minute to print.
  const wanted = Buffer.concat([typed('T', 'head'), big]);
  assert.equal(client.received().length, wanted.length);
  assert.equal(sha256(client.received()), sha256(wanted));
  assert.deepEqual(proxy.stats().toClient.messages.DataRow, { seen: 1, forwarded: 1, dropped: 0 });
  assert.equal(proxy.stats().toClient.messages.CommandComplete, undefined);
  assert.equal(proxy.stats().connections.dropped, 1);
});

test('the first handler that does not pass decides', async (t) => {
  const { upstream, proxy } = await rig(t);
  const calls: string[] = [];
  proxy.onMessage('toServer', (m) => (calls.push(`a:${m.name}`), 'pass'));
  proxy.onMessage('toServer', (m) => (calls.push(`b:${m.name}`), m.name === 'Query' ? 'drop' : 'pass'));
  proxy.onMessage('toServer', (m) => (calls.push(`c:${m.name}`), 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1')]));
  await proxy.waitFor((s) => s.toServer.messages.Query?.dropped === 1);
  assert.deepEqual(calls, ['a:StartupMessage', 'b:StartupMessage', 'c:StartupMessage', 'a:Query', 'b:Query']);
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length > 0, 'bytes at target');
  assert.deepEqual(peerAt(upstream, 0).received(), startup());
});

test('scope: "new" covers connections accepted after the call, not the ones already open', async (t) => {
  const { upstream, proxy } = await rig(t);
  const old = await connect(proxy.port);
  await until(() => upstream.peers.length === 1, 'first connection at target');

  const dropper = proxy.onMessage('toServer', () => 'drop', { scope: 'new' });
  const stall = proxy.stallAfter({ bytes: 0, direction: 'toServer', scope: 'new' });
  const young = await connect(proxy.port);
  await until(() => upstream.peers.length === 2, 'second connection at target');
  old.socket.write(startup());
  young.socket.write(startup());
  await until(() => peerAt(upstream, 0).received().length === startup().length, 'old connection passes');
  await proxy.waitFor((s) => s.toServer.messages.StartupMessage?.dropped === 1);
  assert.equal(peerAt(upstream, 1).received().length, 0);

  // With the handler off, the stall still holds the new connection and not the old one.
  await dropper.off();
  old.socket.write(query('select 1'));
  young.socket.write(query('select 2'));
  await until(() => peerAt(upstream, 0).received().length === startup().length + 14, 'old connection still passes');
  await proxy.waitFor((s) => s.toServer.messages.Query?.seen === 2);
  await sleep(50);
  assert.equal(peerAt(upstream, 1).received().length, 0);
  await stall.off();
  await until(() => peerAt(upstream, 1).received().length === 14, 'held bytes at target');
});

test('a handler added inside a handler does not see the message that was being handled', async (t) => {
  const { upstream, proxy } = await rig(t);
  const seen: string[] = [];
  proxy.onMessage('toServer', (message) => {
    if (message.name === 'StartupMessage') {
      proxy.onMessage('toServer', (inner) => (seen.push(inner.name), 'pass'));
    }
    return 'pass';
  });
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1')]));
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === startup().length + 14, 'bytes at target');
  assert.deepEqual(seen, ['Query']);
});

test('a handler may call drop(): the connection goes and the proxy keeps working', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.onMessage('toServer', (message) => {
    if (message.name === 'Query') proxy.drop();
    return 'pass';
  });
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1'), typed('X')]));
  await until(() => client.closed, 'client closed');
  assert.deepEqual(proxy.stats().toServer.messages.Query, { seen: 1, forwarded: 0, dropped: 0 });
  assert.equal(proxy.stats().toServer.messages.Terminate, undefined, 'nothing after the drop is looked at');
  await fault.off();
  const next = await connect(proxy.port);
  next.socket.write(startup());
  await until(() => upstream.peers.some((peer) => peer.received().length === startup().length), 'a new connection works');
});

test('allow() turns every fault off and releases what they held', async (t) => {
  const { upstream, proxy } = await rig(t);
  const refuse = proxy.refuse();
  const hold = proxy.onMessage('toServer', () => 'hold', { scope: 'new' });
  const stall = proxy.stallAfter({ bytes: 0 });
  await refuse.off();
  proxy.refuse();
  const hole = proxy.blackhole();

  await proxy.allow();
  assert.deepEqual([refuse.active, hold.active, stall.active, hole.active], [false, false, false, false]);
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === startup().length, 'bytes at target');
});

test('TLS: with no message-aware fault the encrypted stream passes through untouched', async (t) => {
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.once('data', () => peer.socket.write('S'));
  });
  const delayed = proxy.delay({ ms: 30 });
  const client = await connect(proxy.port);
  client.socket.write(sslRequest());
  await until(() => client.received().length === 1, 'S at client');
  const hello = Buffer.from([0x16, 0x03, 0x01, 0, 4, 9, 9, 9, 9]);
  client.socket.write(hello);
  await until(() => peerAt(upstream, 0).received().length === 8 + hello.length, 'handshake bytes at target');
  assert.deepEqual(peerAt(upstream, 0).received(), Buffer.concat([sslRequest(), hello]));

  const stats = proxy.stats();
  assert.equal(stats.connections.opaque, 1);
  assert.deepEqual(Object.keys(stats.toServer.messages), ['SSLRequest']);
  assert.deepEqual(stats.errors, []);
  await delayed.off();

  // Asking for onMessage now is an error at the call, not a silent no-op.
  assert.throws(() => proxy.onMessage('toServer', () => 'pass'), /connection 1: its stream is opaque \(tls\)/);
  // Byte-level faults and scope "new" are still fine.
  await proxy.stallAfter({ bytes: 5 }).off();
  await proxy.onMessage('toServer', () => 'pass', { scope: 'new' }).off();
});

test('TLS: onMessage on an encrypted connection fails loudly', async (t) => {
  const { proxy } = await rigWithErrors(t, (peer) => {
    peer.socket.once('data', () => peer.socket.write('S'));
  });
  let calls = 0;
  proxy.onMessage('toClient', () => {
    calls += 1;
    return 'pass';
  });
  // 1. Whoever is waiting on the proxy hears about it at once.
  const waiting = assert.rejects(proxy.waitFor(() => false), /connection 1: the stream is opaque \(tls\)/);

  const client = await connect(proxy.port);
  client.socket.write(sslRequest());
  // 2. The connection is destroyed instead of carrying on with the fault doing nothing.
  await until(() => client.closed, 'client closed');
  await waiting;
  // 3. stats() says why.
  const stats = proxy.stats();
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0] ?? '', /connection 1: the stream is opaque \(tls\) so onMessage cannot see messages/);
  assert.equal(calls, 0, 'the handler is not called for a stream it cannot frame');
  assert.equal(client.received().length, 0, 'the S answer is not passed on');
  // 4. close() rejects, so a test that never looks at stats still fails.
  await assert.rejects(proxy.close(), /1 error\(s\) were recorded[\s\S]*opaque \(tls\)/);
  // The proxy is closed all the same.
  await assert.rejects(connect(proxy.port), { code: 'ECONNREFUSED' });
});

test('onMessage on a GSSAPI-encrypted connection fails loudly', async (t) => {
  const { proxy } = await rigWithErrors(t, (peer) => {
    peer.socket.once('data', () => peer.socket.write('G'));
  });
  proxy.onMessage('toServer', () => 'pass');
  const client = await connect(proxy.port);
  client.socket.write(gssencRequest());
  await until(() => client.closed, 'client closed');
  assert.match(proxy.stats().errors[0] ?? '', /the stream is opaque \(gssenc\) so onMessage cannot see messages/);
});

test('onMessage on bytes that are not the protocol fails loudly', async (t) => {
  const { proxy } = await rigWithErrors(t);
  proxy.onMessage('toServer', () => 'pass');
  const client = await connect(proxy.port);
  client.socket.write('GET / HTTP/1.1\r\n\r\n');
  await until(() => client.closed, 'client closed');
  assert.match(proxy.stats().errors[0] ?? '', /the stream is opaque \(unframed\) so onMessage cannot see messages/);
});

test('bytes that are not the protocol pass through when no handler is on', async (t) => {
  const { upstream, proxy } = await rig(t);
  const client = await connect(proxy.port);
  client.socket.write('GET / HTTP/1.1\r\n\r\n');
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === 18, 'bytes at target');
  assert.equal(peerAt(upstream, 0).received().toString(), 'GET / HTTP/1.1\r\n\r\n');
  assert.equal(proxy.stats().connections.opaque, 1);
  assert.deepEqual(proxy.stats().toServer.messages, {});
});

test('a handler that throws or returns nonsense is reported and skipped, and later handlers still decide', async (t) => {
  const { upstream, proxy } = await rigWithErrors(t);
  proxy.onMessage('toServer', (message) => {
    if (message.name === 'StartupMessage') throw new Error('boom');
    return 'sideways' as 'pass';
  });
  proxy.onMessage('toServer', (message) => (message.name === 'Sync' ? 'drop' : 'pass'));
  const client = await connect(proxy.port);
  const sent = Buffer.concat([startup(), query('select 1')]);
  client.socket.write(Buffer.concat([sent, typed('S')]));
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === sent.length, 'bytes at target');
  await proxy.waitFor((s) => s.toServer.messages.Sync?.dropped === 1);
  assert.deepEqual(peerAt(upstream, 0).received(), sent);
  const errors = proxy.stats().errors;
  assert.equal(errors.length, 3);
  assert.match(errors[0] ?? '', /handler threw on StartupMessage: boom\. This handler was skipped\./);
  assert.match(errors[1] ?? '', /unknown action on Query\. This handler was skipped\./);
  assert.match(errors[2] ?? '', /unknown action on Sync/);
  await assert.rejects(proxy.close(), /3 error\(s\) were recorded/);
});

test('a client that retries in a loop cannot flood the error list', async (t) => {
  const { proxy } = await rigWithErrors(t, (peer) => {
    peer.socket.once('data', () => peer.socket.write('S'));
  });
  proxy.onMessage('both', () => 'pass');
  for (let i = 0; i < 25; i++) {
    const client = await connect(proxy.port);
    client.socket.write(sslRequest());
    await until(() => client.closed, 'client closed');
  }
  assert.equal(proxy.stats().errors.length, 20);
  await assert.rejects(proxy.close(), /^Error: 25 error\(s\) were recorded[\s\S]*\(first 20 shown\)$/);
});

test('blackhole(): the proxy stops reading from a held client after about 64 KB', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.blackhole();
  const client = await connect(proxy.port);
  const big = Buffer.alloc(32 * 1024 * 1024, 0x61);
  client.socket.write(big);
  await sleep(300);
  // The kernel takes a few MB at most. The rest is still in the client, because the proxy is not reading.
  assert.ok(client.socket.writableLength > 16 * 1024 * 1024, `client still holds ${client.socket.writableLength} bytes`);
  assert.equal(upstream.peers.length, 0);

  await fault.off();
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === big.length, 'every byte at target', 20_000);
});

/** What one direction may hold: the documented 1 MB, with room for the chunk that crosses the line. */
const HELD_BOUND = 2 * 1024 * 1024;
const heldForServer = (proxy: Proxy): number => proxy.stats().toServer.bytesReceived - proxy.stats().toServer.bytesForwarded;

test('a target that is slow to accept: the proxy holds about 1 MB, and every byte arrives in order once it connects', async (t) => {
  const worker = new Worker(new URL('./fixtures/slow-accept-server.ts', import.meta.url));
  const reports: { bytes: number; sha256: string }[] = [];
  let targetPort = 0;
  let blocking = false;
  worker.on('message', (message: { port?: number; blocking?: boolean; bytes?: number; sha256?: string }) => {
    if (message.port !== undefined) targetPort = message.port;
    if (message.blocking === true) blocking = true;
    if (message.bytes !== undefined && message.sha256 !== undefined) reports.push({ bytes: message.bytes, sha256: message.sha256 });
  });
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const wake = (): void => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  const fillers: net.Socket[] = [];
  t.after(async () => {
    wake();
    for (const filler of fillers) filler.destroy();
    worker.postMessage({ stop: true });
    await once(worker, 'exit');
  });
  await until(() => targetPort > 0, 'the target to listen');

  // Stop the target accepting, then fill its queue so that the next connect has to wait.
  worker.postMessage({ block: gate });
  await until(() => blocking, 'the target to stop accepting');
  let connected = 0;
  let failed = 0;
  for (let i = 0; i < 16; i++) {
    const filler = net.connect({ host: '127.0.0.1', port: targetPort });
    filler.on('error', () => (failed += 1));
    filler.once('connect', () => (connected += 1));
    fillers.push(filler);
  }
  await sleep(300);
  if (connected === fillers.length) return t.skip('this system completed every connect while the target was not accepting');
  if (failed > 0) return t.skip('this system refuses connects to a full queue, so a target cannot be slow to accept here');

  const proxy = await createProxy({ target: { port: targetPort } });
  t.after(() => proxy.close());
  const payload = typed('d', Buffer.alloc(24 * 1024 * 1024));
  for (let i = 5; i < payload.length; i += 4096) payload.writeUInt32LE(i, i);
  const sent = Buffer.concat([startup(), payload]);
  const client = await connect(proxy.port);
  client.socket.end(sent);

  // The connect to the target is still pending. The proxy must have stopped reading from the client.
  await until(() => proxy.stats().toServer.bytesReceived >= 1024 * 1024, 'the first megabyte at the proxy');
  await sleep(500);
  const before = proxy.stats();
  assert.equal(before.toServer.bytesForwarded, 0, 'nothing is forwarded before the target connects');
  assert.equal(before.connections.upstreamFailed, 0);
  assert.ok(heldForServer(proxy) < HELD_BOUND, `the proxy holds ${heldForServer(proxy)} bytes while the target is not connected`);

  // Let the target accept. Everything arrives, in order.
  wake();
  await until(() => reports.some((r) => r.bytes === sent.length), 'every byte at the target', 25_000);
  assert.equal(reports.find((r) => r.bytes === sent.length)?.sha256, sha256(sent));
  assert.deepEqual(proxy.stats().toServer.messages.CopyData, { seen: 1, forwarded: 1, dropped: 0 });
});

test('a closed "hold" gate after connect: the proxy holds about 1 MB, and every byte arrives in order after release()', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.onMessage('toServer', (message) => (message.name === 'CopyData' ? 'hold' : 'pass'));
  const payload = typed('d', Buffer.alloc(24 * 1024 * 1024));
  for (let i = 5; i < payload.length; i += 4096) payload.writeUInt32LE(i, i);
  const sent = Buffer.concat([startup(), payload]);
  const client = await connect(proxy.port);
  client.socket.write(sent);

  await proxy.waitFor((s) => s.toServer.bytesReceived >= 1024 * 1024);
  await sleep(300);
  assert.equal(proxy.stats().toServer.bytesForwarded, startup().length);
  assert.ok(heldForServer(proxy) < HELD_BOUND, `the proxy holds ${heldForServer(proxy)} bytes behind the gate`);

  assert.equal(fault.release(), 1);
  await until(() => peerAt(upstream, 0).received().length === sent.length, 'every byte at target', 20_000);
  assert.equal(sha256(peerAt(upstream, 0).received()), sha256(sent));
});

test('a TCP reset from the client discards what the proxy was holding for the server', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.onMessage('toServer', (message) => (message.name === 'Query' ? 'hold' : 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1')]));
  await proxy.waitFor((s) => s.toServer.messages.Query?.seen === 1);
  // Wait until the target has the connection and the startup packet. Otherwise the reset can win the race
  // against the proxy's own connect, and there is no target socket to look at.
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === startup().length, 'startup at target');
  client.socket.resetAndDestroy();
  await proxy.waitFor((s) => s.connections.open === 0);
  fault.release();
  await until(() => peerAt(upstream, 0).closed, 'target socket closed');
  assert.deepEqual(peerAt(upstream, 0).received(), startup());
  assert.deepEqual(proxy.stats().toServer.messages.Query, { seen: 1, forwarded: 0, dropped: 0 });
  // The server is not told about the reset. It sees a normal end of stream.
  assert.equal(peerAt(upstream, 0).ended, true);
  assert.equal(peerAt(upstream, 0).error, null);
});

test('a TCP reset from the server, after the proxy has read the data, discards what it was holding for the client, who sees a normal close', async (t) => {
  const answer = typed('E', 'FATAL the server is going away');
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.once('data', () => peer.socket.write(answer));
  });
  proxy.delay({ ms: 300, direction: 'toClient' });
  const client = await connect(proxy.port);
  client.socket.write(startup());
  // The proxy has counted the answer as received, and the delay still holds it. Only now does the server reset.
  await proxy.waitFor((s) => s.toClient.bytesReceived >= answer.length);
  peerAt(upstream, 0).socket.resetAndDestroy();
  await until(() => client.closed, 'client closed');
  await until(() => peerAt(upstream, 0).closed, 'target socket closed');
  assert.equal(client.received().length, 0, 'the held answer is discarded');
  assert.equal(client.ended, true, 'the client sees an end of stream');
  assert.equal(client.error, null, 'and no reset');
  assert.equal(proxy.stats().toClient.messages.ErrorResponse?.forwarded ?? 0, 0);
});

// Linux with libuv before 1.52.0 reports a reset that arrives together with unread data as a normal end of
// stream (libuv #4997, commit 2e2114ed89, "unix: fix partial read handling after POLLHUP"), so the proxy,
// correctly, delivers the held bytes. The assertions below are what Node reports on every other setup.
const resetWithDataSkip =
  process.platform === 'linux' && compareVersions(process.versions.uv, '1.52.0') < 0
    ? `libuv ${process.versions.uv} on Linux reports a reset that arrives with unread data as a normal end (fixed in libuv 1.52.0, libuv #4997)`
    : false;

function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

test('a TCP reset from the server arriving together with data discards what the proxy was holding for the client, who sees a normal close', { skip: resetWithDataSkip }, async (t) => {
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.once('data', () => {
      peer.socket.write(typed('E', 'FATAL the server is going away'), () => peer.socket.resetAndDestroy());
    });
  });
  proxy.delay({ ms: 300, direction: 'toClient' });
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await until(() => client.closed, 'client closed');
  await until(() => peerAt(upstream, 0).closed, 'target socket closed');
  assert.equal(client.received().length, 0, 'the held answer is discarded');
  assert.equal(client.ended, true, 'the client sees an end of stream');
  assert.equal(client.error, null, 'and no reset');
  assert.equal(proxy.stats().toClient.messages.ErrorResponse?.forwarded ?? 0, 0);
});

test('a normal close from the client delivers what the proxy was holding for the server, then the close', async (t) => {
  const { upstream, proxy } = await rig(t);
  const fault = proxy.onMessage('toServer', (message) => (message.name === 'Query' ? 'hold' : 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1')]));
  await proxy.waitFor((s) => s.toServer.messages.Query?.seen === 1);
  await until(() => upstream.peers.length === 1 && peerAt(upstream, 0).received().length === startup().length, 'startup at target');
  client.socket.destroy();
  await sleep(50);
  assert.equal(peerAt(upstream, 0).ended, false, 'the close waits behind the held message');
  fault.release();
  await until(() => peerAt(upstream, 0).ended, 'end of stream at target');
  assert.deepEqual(peerAt(upstream, 0).received(), Buffer.concat([startup(), query('select 1')]));
});

test('large transfers survive a stall and backpressure with every byte intact', async (t) => {
  const { upstream, proxy } = await rig(t);
  const body = Buffer.alloc(24 * 1024 * 1024);
  for (let i = 0; i < body.length; i += 4096) body.writeUInt32LE(i, i);
  const message = typed('d', body);
  const wanted = createHash('sha256').update(message).digest('hex');

  const fault = proxy.stallAfter({ bytes: 1_000_000, direction: 'toClient' });
  const hash = createHash('sha256');
  let got = 0;
  const socket = net.connect({ host: '127.0.0.1', port: proxy.port });
  t.after(() => socket.destroy());
  socket.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    got += chunk.length;
  });
  await once(socket, 'connect');
  await until(() => upstream.peers.length === 1, 'connection at target');
  peerAt(upstream, 0).socket.write(message);

  await until(() => got === 1_000_000, 'the first million bytes');
  await sleep(200);
  assert.equal(got, 1_000_000);
  // The proxy stopped reading from the sender. It did not buffer all 24 MB.
  const held = proxy.stats().toClient.bytesReceived - proxy.stats().toClient.bytesForwarded;
  assert.ok(held < 4 * 1024 * 1024, `proxy holds ${held} bytes`);

  await fault.off();
  await until(() => got === message.length, 'every byte', 20_000);
  assert.equal(hash.digest('hex'), wanted);
  assert.deepEqual(proxy.stats().toClient.messages.CopyData, { seen: 1, forwarded: 1, dropped: 0 });
});

test('half close: the client finishes writing and still gets the answer', async (t) => {
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.on('end', () => peer.socket.end(typed('Z', 'I')));
  });
  const socket = net.connect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true });
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  await once(socket, 'connect');
  socket.end(startup());
  await once(socket, 'end');
  assert.deepEqual(Buffer.concat(chunks), typed('Z', 'I'));
  assert.deepEqual(peerAt(upstream, 0).received(), startup());
  await proxy.waitFor((s) => s.connections.open === 0);
});

// The client finishes writing, the server answers and closes. Whatever fault is
// holding the answer, the answer must still arrive before the end of stream.
for (const [label, arm] of [
  ['delay()', (proxy: Proxy) => void proxy.delay({ ms: 200, direction: 'toClient' })],
  ['onMessage { delayMs }', (proxy: Proxy) => void proxy.onMessage('toClient', () => ({ delayMs: 200 }))],
  [
    'onMessage "hold", released later',
    (proxy: Proxy) => {
      const fault = proxy.onMessage('toClient', () => 'hold');
      setTimeout(() => fault.release(), 200);
    },
  ],
] as const) {
  test(`half close with ${label} on the answer: the answer arrives, then the end of stream`, async (t) => {
    const answer = typed('E', 'FATAL');
    const { upstream, proxy } = await rig(t, (peer) => {
      peer.socket.on('end', () => peer.socket.end(answer));
    });
    arm(proxy);
    const socket = net.connect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true });
    t.after(() => socket.destroy());
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise<void>((resolve) => socket.once('end', () => resolve()));
    await once(socket, 'connect');
    const started = Date.now();
    socket.end(startup());
    await ended;

    assert.deepEqual(Buffer.concat(chunks), answer);
    assert.ok(Date.now() - started >= 190, 'the answer was held back first');
    assert.deepEqual(peerAt(upstream, 0).received(), startup());
    assert.deepEqual(proxy.stats().toClient.messages.ErrorResponse, { seen: 1, forwarded: 1, dropped: 0 });
    await proxy.waitFor((s) => s.connections.open === 0);
  });
}

test('half close: a large answer is not cut short when the server closes before the client has read it', async (t) => {
  const answer = typed('d', Buffer.alloc(8 * 1024 * 1024, 0x63));
  const { proxy } = await rig(t, (peer) => {
    peer.socket.on('end', () => peer.socket.end(answer));
  });
  const socket = net.connect({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true });
  t.after(() => socket.destroy());
  const hash = createHash('sha256');
  let got = 0;
  socket.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    got += chunk.length;
  });
  const ended = new Promise<void>((resolve) => socket.once('end', () => resolve()));
  await once(socket, 'connect');
  // A slow reader: the proxy holds most of the answer when the server's socket closes.
  socket.pause();
  socket.end(startup());
  await proxy.waitFor((s) => s.toClient.messages.CopyData?.seen === 1);
  await sleep(300);
  socket.resume();
  await ended;
  assert.equal(got, answer.length);
  assert.equal(hash.digest('hex'), sha256(answer));
});

test('the server says its last word and closes: a delayed answer survives the client writing afterwards', async (t) => {
  const answer = typed('E', 'FATAL terminating connection');
  const { upstream, proxy } = await rig(t, (peer) => {
    peer.socket.once('data', () => {
      peer.socket.write(answer);
      peer.socket.destroy();
    });
  });
  proxy.delay({ ms: 250, direction: 'toClient' });
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await proxy.waitFor((s) => s.toClient.messages.ErrorResponse?.seen === 1);
  await until(() => peerAt(upstream, 0).closed, 'target socket closed');
  // The client does not know yet and keeps talking to a server that is gone.
  client.socket.write(query('select 1'));
  await sleep(20);
  client.socket.write(query('select 2'));
  await until(() => client.ended, 'end of stream at client');
  assert.deepEqual(client.received(), answer);
  assert.deepEqual(proxy.stats().toClient.messages.ErrorResponse, { seen: 1, forwarded: 1, dropped: 0 });
  await proxy.waitFor((s) => s.connections.open === 0);
});

test('durations above the timer limit of 2147483647 ms are rejected, not turned into 1 ms', async (t) => {
  const { upstream, proxy } = await rigWithErrors(t);
  const limit = 2_147_483_647;
  const month = 30 * 24 * 3600 * 1000;
  assert.throws(() => proxy.delay({ ms: limit + 1 }), RangeError);
  assert.throws(() => proxy.delay({ ms: month }), /at most 2147483647 ms/);
  assert.throws(() => proxy.delay({ ms: Infinity }), RangeError);
  await assert.rejects(proxy.waitFor(() => false, { timeoutMs: month }), RangeError);
  await assert.rejects(proxy.waitFor(() => false, { timeoutMs: Infinity }), RangeError);

  // A handler that returns a delay above the limit is reported, and the message is not delayed by 1 ms in silence.
  proxy.onMessage('toServer', (message) => (message.name === 'Query' ? { delayMs: month } : 'pass'));
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1')]));
  await until(() => proxy.stats().errors.length === 1, 'the error to be recorded');
  assert.match(proxy.stats().errors[0] ?? '', /returned an unknown action on Query/);
  await until(() => upstream.peers.length === 1, 'connection at target');
  await assert.rejects(proxy.close(), /unknown action on Query/);

  // The limit itself is accepted.
  const other = await createProxy({ target: { port: upstream.port } });
  t.after(() => other.close());
  await other.delay({ ms: limit }).off();
});

test('target unreachable: the client is closed and the failure is counted', async (t) => {
  const upstream = await startUpstream();
  const deadPort = upstream.port;
  await upstream.close();
  const proxy = await createProxy({ target: { port: deadPort } });
  t.after(() => proxy.close());
  const client = await connect(proxy.port);
  client.socket.write(startup());
  await until(() => client.closed, 'client closed');
  const stats = proxy.stats();
  assert.equal(stats.connections.upstreamFailed, 1);
  assert.equal(stats.connections.open, 0);
  // Nothing is counted as forwarded when there was nowhere to forward it to.
  assert.equal(stats.toServer.bytesForwarded, 0);
  assert.equal(stats.toServer.messages.StartupMessage?.forwarded ?? 0, 0);
  assert.deepEqual(stats.errors, []);
});

test('waitFor resolves on the change, and rejects on timeout with the stats in the message', async (t) => {
  const { proxy } = await rig(t);
  const waiting = proxy.waitFor((s) => s.connections.accepted === 1);
  const client = await connect(proxy.port);
  assert.equal((await waiting).connections.accepted, 1);
  client.socket.destroy();
  await assert.rejects(
    proxy.waitFor((s) => s.connections.accepted === 5, { timeoutMs: 50 }),
    /waitFor timed out after 50 ms\. Stats: \{"connections":\{"accepted":1/,
  );
});

test('close(): destroys every socket, rejects waiters, is safe to call twice, and faults then throw', async (t) => {
  const { upstream, proxy } = await rig(t);
  const bridged = await connect(proxy.port);
  await until(() => upstream.peers.length === 1, 'connection at target');
  proxy.blackhole();
  const held = await connect(proxy.port);
  proxy.onMessage('toServer', () => ({ delayMs: 60_000 }));
  bridged.socket.write(startup());
  await proxy.waitFor((s) => s.toServer.messages.StartupMessage?.seen === 1);
  const waiter = proxy.waitFor(() => false, { timeoutMs: 60_000 });
  const waiterResult = assert.rejects(waiter, /the proxy is closed/);

  const first = proxy.close();
  assert.equal(proxy.close(), first);
  await first;
  await waiterResult;
  await until(() => bridged.closed && held.closed, 'clients closed');
  await until(() => peerAt(upstream, 0).closed, 'target socket closed');
  assert.equal(proxy.stats().connections.open, 0);
  await assert.rejects(connect(proxy.port), { code: 'ECONNREFUSED' });
  assert.throws(() => proxy.refuse(), /the proxy is closed/);
  assert.throws(() => proxy.delay({ ms: 1 }), /the proxy is closed/);
  await assert.rejects(proxy.waitFor(() => true), /the proxy is closed/);
});
