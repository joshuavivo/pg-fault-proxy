import test from 'node:test';
import assert from 'node:assert/strict';
import { Framing, MAX_PARKED_BYTES } from '../src/framing.ts';
import type { Direction, Segment } from '../src/framing.ts';
import { cancelRequest, gssencRequest, query, sslRequest, startup, typed } from './helpers.ts';

/** "name:length" for each message head, in order. */
function heads(segments: Segment[]): string[] {
  return segments.filter((s) => s.head).map((s) => `${s.message?.name}:${s.message?.length}`);
}

function bytesOf(segments: Segment[], direction: Direction): Buffer {
  return Buffer.concat(segments.filter((s) => s.direction === direction).map((s) => s.bytes));
}

test('startup packet, then typed messages, in one chunk', () => {
  const framing = new Framing();
  const stream = Buffer.concat([startup(), query('select 1'), typed('S'), typed('X')]);
  const segments = framing.push('toServer', stream);

  assert.deepEqual(heads(segments), [`StartupMessage:${startup().length}`, 'Query:14', 'Sync:5', 'Terminate:5']);
  assert.deepEqual(
    segments.map((s) => [s.message?.kind, s.message?.type, s.message?.seq, s.head, s.tail]),
    [
      ['startup', null, 0, true, true],
      ['message', 'Q', 1, true, true],
      ['message', 'S', 2, true, true],
      ['message', 'X', 3, true, true],
    ],
  );
  assert.deepEqual(bytesOf(segments, 'toServer'), stream);
  assert.equal(framing.opaque, null);
});

test('the same type byte has a different name in each direction', () => {
  const framing = new Framing();
  framing.push('toServer', startup());
  assert.deepEqual(heads(framing.push('toServer', Buffer.concat([typed('D', 'Sx\0'), typed('S'), typed('E', 'ab')]))), [
    'Describe:8',
    'Sync:5',
    'Execute:7',
  ]);
  assert.deepEqual(heads(framing.push('toClient', Buffer.concat([typed('D', 'abc'), typed('S', 'k\0v\0'), typed('E', 'x')]))), [
    'DataRow:8',
    'ParameterStatus:9',
    'ErrorResponse:6',
  ]);
});

test('a type byte that is not in the table is still framed', () => {
  const framing = new Framing();
  const segments = framing.push('toClient', Buffer.concat([typed('~', 'abcd'), typed('Z', 'I')]));
  assert.deepEqual(heads(segments), ['Unknown:9', 'ReadyForQuery:6']);
  assert.equal(segments[0]?.message?.type, '~');
  assert.equal(framing.opaque, null);
});

test('every split point of a stream gives the same messages and the same bytes', () => {
  const toServer = Buffer.concat([startup(), query('select 1'), typed('P', 'x'.repeat(40)), typed('S'), typed('X')]);
  const whole = heads(new Framing().push('toServer', toServer));
  assert.equal(whole.length, 5);

  for (let cut = 1; cut < toServer.length; cut++) {
    const framing = new Framing();
    const segments = [...framing.push('toServer', toServer.subarray(0, cut)), ...framing.push('toServer', toServer.subarray(cut))];
    assert.deepEqual(heads(segments), whole, `cut at ${cut}`);
    assert.deepEqual(bytesOf(segments, 'toServer'), toServer, `cut at ${cut}`);
    assert.equal(segments.filter((s) => s.tail).length, 5, `cut at ${cut}`);
  }
});

test('one byte at a time', () => {
  const stream = Buffer.concat([typed('R', Buffer.alloc(4)), typed('S', 'a\0b\0'), typed('K', Buffer.alloc(8)), typed('Z', 'I')]);
  const framing = new Framing();
  const segments: Segment[] = [];
  for (const byte of stream) segments.push(...framing.push('toClient', Buffer.from([byte])));
  assert.deepEqual(heads(segments), ['Authentication:9', 'ParameterStatus:9', 'BackendKeyData:13', 'ReadyForQuery:6']);
  assert.deepEqual(bytesOf(segments, 'toClient'), stream);
  // A head segment is never emitted before the whole 5-byte header is known.
  for (const segment of segments.filter((s) => s.head)) assert.ok(segment.bytes.length >= 5);
});

test('a message larger than a chunk arrives as head, middle and tail segments', () => {
  const body = Buffer.alloc(100_000, 0x61);
  const stream = Buffer.concat([typed('d', body), typed('c')]);
  const framing = new Framing();
  const segments: Segment[] = [];
  for (let at = 0; at < stream.length; at += 30_000) segments.push(...framing.push('toClient', stream.subarray(at, at + 30_000)));

  assert.deepEqual(heads(segments), ['CopyData:100005', 'CopyDone:5']);
  const copy = segments.filter((s) => s.message?.name === 'CopyData');
  assert.deepEqual(
    copy.map((s) => [s.head, s.tail, s.bytes.length]),
    [
      [true, false, 30_000],
      [false, false, 30_000],
      [false, false, 30_000],
      [false, true, 10_005],
    ],
  );
  assert.deepEqual(bytesOf(segments, 'toClient'), stream);
});

test('oversize length: framing stops and every byte still passes', () => {
  const bad = Buffer.from([0x44, 0x7f, 0xff, 0xff, 0xff, 1, 2, 3]);
  const stream = Buffer.concat([typed('T', 'ab'), bad, typed('Z', 'I')]);
  const framing = new Framing();
  const segments = framing.push('toClient', stream);

  assert.deepEqual(heads(segments), ['RowDescription:7']);
  assert.equal(framing.opaque, 'unframed');
  assert.deepEqual(bytesOf(segments, 'toClient'), stream);
  // Once opaque, later chunks pass through with no message attached, in both directions.
  const later = framing.push('toServer', query('select 1'));
  assert.deepEqual(later.map((s) => s.message), [null]);
  assert.deepEqual(bytesOf(later, 'toServer'), query('select 1'));
});

test('a length below 4 is not a message', () => {
  const framing = new Framing();
  const stream = Buffer.from([0x5a, 0, 0, 0, 3, 0x49]);
  const segments = framing.push('toClient', stream);
  assert.equal(framing.opaque, 'unframed');
  assert.deepEqual(heads(segments), []);
  assert.deepEqual(bytesOf(segments, 'toClient'), stream);
});

test('startup packet limits: too long, too short, unknown code', () => {
  for (const [length, code] of [
    [10_001, 196608],
    [7, 196608],
    [16, 0x00020000],
    [12, 80877103],
  ] as const) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(length, 0);
    head.writeUInt32BE(code, 4);
    const framing = new Framing();
    const segments = framing.push('toServer', head);
    assert.equal(framing.opaque, 'unframed', `length ${length} code ${code}`);
    assert.deepEqual(bytesOf(segments, 'toServer'), head);
  }
});

test('the first client packet is never read as a typed message', () => {
  // A startup packet whose length bytes would be a huge typed message if misread.
  const framing = new Framing();
  const segments = framing.push('toServer', Buffer.concat([startup(), query('x')]));
  assert.deepEqual(heads(segments).map((h) => h.split(':')[0]), ['StartupMessage', 'Query']);
});

test('CancelRequest is recognised and is 16 bytes', () => {
  const framing = new Framing();
  const segments = framing.push('toServer', cancelRequest());
  assert.deepEqual(
    segments.map((s) => [s.message?.kind, s.message?.name, s.message?.length, s.message?.type, s.tail]),
    [['cancel-request', 'CancelRequest', 16, null, true]],
  );
});

test('protocol 3.2: the newer startup version and a long cancel key are framed', () => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + 5, 0);
  head.writeUInt32BE(196610, 4);
  const framing = new Framing();
  assert.deepEqual(heads(framing.push('toServer', Buffer.concat([head, Buffer.from('a\0b\0\0'), query('x')]))), [
    'StartupMessage:13',
    'Query:7',
  ]);

  const cancel = Buffer.alloc(12 + 256);
  cancel.writeUInt32BE(cancel.length, 0);
  cancel.writeUInt32BE(80877102, 4);
  const other = new Framing();
  const segments = other.push('toServer', cancel);
  assert.deepEqual(heads(segments), ['CancelRequest:268']);
  assert.equal(other.opaque, null);
});

test('SSLRequest refused with N: the client continues in the clear and stays framed', () => {
  const framing = new Framing();
  assert.deepEqual(heads(framing.push('toServer', sslRequest())), ['SSLRequest:8']);
  const reply = framing.push('toClient', Buffer.from('N'));
  assert.deepEqual(
    reply.map((s) => [s.message?.kind, s.message?.name, s.message?.type]),
    [['negotiation-reply', 'SSLResponse', 'N']],
  );
  assert.deepEqual(heads(framing.push('toServer', Buffer.concat([startup(), query('select 1')]))), [
    `StartupMessage:${startup().length}`,
    'Query:14',
  ]);
  // N right after the reply is a NoticeResponse again, not a second reply.
  assert.deepEqual(heads(framing.push('toClient', typed('N', 'warn'))), ['NoticeResponse:9']);
  assert.equal(framing.opaque, null);
});

test('SSLRequest accepted with S: everything after it is opaque (tls)', () => {
  const framing = new Framing();
  framing.push('toServer', sslRequest());
  const hello = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]);
  const reply = framing.push('toClient', Buffer.concat([Buffer.from('S'), hello]));

  assert.equal(framing.opaque, 'tls');
  assert.deepEqual(reply.map((s) => s.message?.name ?? null), ['SSLResponse', null]);
  assert.deepEqual(bytesOf(reply, 'toClient'), Buffer.concat([Buffer.from('S'), hello]));
  const after = framing.push('toServer', hello);
  assert.deepEqual(after.map((s) => s.message), [null]);
  assert.deepEqual(bytesOf(after, 'toServer'), hello);
});

test('bytes a client sends before the SSL answer are kept, then released in order', () => {
  // Refused: the parked bytes are framed.
  const refused = new Framing();
  assert.deepEqual(heads(refused.push('toServer', Buffer.concat([sslRequest(), startup()]))), ['SSLRequest:8']);
  const afterN = refused.push('toClient', Buffer.from('N'));
  assert.deepEqual(heads(afterN), ['SSLResponse:1', `StartupMessage:${startup().length}`]);
  assert.deepEqual(bytesOf(afterN, 'toServer'), startup());

  // Accepted: the parked bytes are released untouched as opaque bytes.
  const accepted = new Framing();
  const early = Buffer.from([0x16, 0x03, 0x01, 9, 9]);
  accepted.push('toServer', Buffer.concat([sslRequest(), early]));
  const afterS = accepted.push('toClient', Buffer.from('S'));
  assert.deepEqual(bytesOf(afterS, 'toServer'), early);
  assert.equal(afterS.find((s) => s.direction === 'toServer')?.message, null);
});

test('bytes kept before the SSL answer are capped: past the cap framing stops and the bytes are released', () => {
  const framing = new Framing();
  framing.push('toServer', sslRequest());
  const first = Buffer.alloc(MAX_PARKED_BYTES, 1);
  assert.deepEqual(framing.push('toServer', first), [], 'up to the cap the bytes are kept');
  assert.equal(framing.opaque, null);
  const released = framing.push('toServer', Buffer.from([2]));
  assert.equal(framing.opaque, 'unframed');
  assert.deepEqual(bytesOf(released, 'toServer'), Buffer.concat([first, Buffer.from([2])]));
  assert.deepEqual(released.map((s) => s.message), [null]);
});

test('GSSENCRequest accepted with G: opaque (gssenc)', () => {
  const framing = new Framing();
  assert.deepEqual(heads(framing.push('toServer', gssencRequest())), ['GSSENCRequest:8']);
  const reply = framing.push('toClient', Buffer.from('G'));
  assert.deepEqual(heads(reply), ['GSSENCResponse:1']);
  assert.equal(framing.opaque, 'gssenc');
});

test('an old server answers SSLRequest with an ErrorResponse: it is framed as one', () => {
  const framing = new Framing();
  framing.push('toServer', sslRequest());
  const error = typed('E', 'SFATAL\0\0');
  const segments = framing.push('toClient', error);
  assert.deepEqual(heads(segments), [`ErrorResponse:${error.length}`]);
  assert.equal(framing.opaque, null);
});

test('any other answer to SSLRequest stops framing', () => {
  const framing = new Framing();
  framing.push('toServer', sslRequest());
  const segments = framing.push('toClient', Buffer.from('Xyz'));
  assert.equal(framing.opaque, 'unframed');
  assert.deepEqual(bytesOf(segments, 'toClient'), Buffer.from('Xyz'));
});

test('direct TLS with no SSLRequest is detected from the first bytes', () => {
  const framing = new Framing();
  const hello = Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03]);
  const segments = framing.push('toServer', hello);
  assert.equal(framing.opaque, 'tls');
  assert.deepEqual(bytesOf(segments, 'toServer'), hello);
});

test('end() hands back an incomplete header so no byte is lost', () => {
  const framing = new Framing();
  assert.deepEqual(framing.push('toClient', Buffer.from([0x5a, 0, 0])), []);
  const left = framing.end('toClient');
  assert.deepEqual(bytesOf(left, 'toClient'), Buffer.from([0x5a, 0, 0]));
  assert.deepEqual(framing.end('toClient'), []);
});
