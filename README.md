# pg-fault-proxy

[![tests](https://github.com/joshuavivo/pg-fault-proxy/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/joshuavivo/pg-fault-proxy/actions/workflows/test.yml)
[![release](https://img.shields.io/github/v/release/joshuavivo/pg-fault-proxy)](https://github.com/joshuavivo/pg-fault-proxy/releases)
[![npm](https://img.shields.io/npm/v/pg-fault-proxy)](https://www.npmjs.com/package/pg-fault-proxy)
[![node](https://img.shields.io/badge/node-%E2%89%A522.18-informational)](package.json)
[![license: MIT](https://img.shields.io/badge/license-MIT-informational)](LICENSE)

**The database connection drops mid-save and your app gets an error. Was the payment saved or not?** This cuts the connection at the exact moment you pick, so a test can show you.

![The connection to the database is cut mid-payment. Cut just before the save: an error and 0 rows. Cut just after: the same error, but 1 row.](https://raw.githubusercontent.com/joshuavivo/pg-fault-proxy/main/docs/demo.gif)

*Real output of the [psycopg example](examples/python-psycopg/), slowed down. Drawings and captions added.*

```sh
npm install --save-dev pg-fault-proxy
```

- **Refuse, go silent, cut, delay or stall** a connection.
- **Pick the moment:** before the commit, after it, or in the middle of a query.
- **See what crossed:** it counts the Postgres messages each way.

A test tool, not for production traffic. Counting messages, and cutting at a chosen one, need an unencrypted connection. See [Limits](#limits).

No runtime dependencies. Node.js 22.18+. Bring a disposable PostgreSQL server.

## More detail

Click a line to open it.

<details>
<summary><a name="example"></a><b>Example</b></summary>

A complete `node:test` file. It is [examples/drop-mid-query.test.ts](examples/drop-mid-query.test.ts).

```ts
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
```

</details>

<details>
<summary><a name="other-languages"></a><b>Other languages</b></summary>

It works with clients in other languages over TCP; Python is the one tested. Counting messages and cutting at a chosen one both need an unencrypted connection (TLS off).

</details>

<details>
<summary><a name="background"></a><b>Background</b></summary>

Put a PostgreSQL connection into an exact bad state from inside a Node test. It is an in-process TCP proxy between any PostgreSQL client and a real server that can refuse, blackhole, cut, delay or stall, at a chosen protocol message, and tells you what crossed the wire.

It has no runtime dependencies and starts no extra process.

</details>

<details>
<summary><a name="what-it-shows-you"></a><b>What it shows you</b></summary>

A client library can report the same error whether or not the server committed. Here a Node script using this package cuts a psycopg 3 connection at one chosen message, and a direct query then shows what the server holds. This is the output of [examples/python-psycopg](examples/python-psycopg), which runs the same insert-and-commit twice and cuts the connection at a different message each time; psycopg raises `OperationalError` both times:

```
before the server gets COMMIT: client saw OperationalError, rows in ledger: 0
after the server committed, before the client hears it: client saw OperationalError, rows in ledger: 1
```

To run that example you need a clone of this repository built with `npm run build`, Python 3 with psycopg 3, Node.js 22.18 or later and a disposable PostgreSQL server; the setup is in [its README](examples/python-psycopg/README.md). A Node test needs Node.js, the package, a PostgreSQL client such as pg, and the server; a complete one is under [Example](#example).

</details>

<details>
<summary><a name="install"></a><b>Install</b></summary>

```sh
npm install --save-dev pg-fault-proxy
```

The package on npm is already compiled, so the install runs no scripts and works with `--ignore-scripts`. The npm package is the same file that is attached to the GitHub release, and the release notes give its SHA-256:

```sh
npm install --save-dev https://github.com/joshuavivo/pg-fault-proxy/releases/download/v0.1.3/pg-fault-proxy-0.1.3.tgz
```

Installing from that release URL with npm 11.16.0 prints a warning, `pg-fault-proxy@0.1.3 (prepare: npm run build)` under "install scripts not yet covered by allowScripts". The warning is about the `prepare` script in this package's `package.json`, which is there for the install straight from the repository below. npm does not run it for the tarball, because `dist/` is already compiled, and the install succeeds. `--ignore-scripts` hides the warning. The install from the npm registry printed no warning when I tried it.

You can also install straight from the repository:

```sh
npm install --save-dev github:joshuavivo/pg-fault-proxy
```

This compiles the package on your machine through the `prepare` script, so it takes longer, and it does not work where dependency scripts are blocked. With `npm install --ignore-scripts` the install succeeds and `dist/` is missing, and `bun add` (1.3.11) blocks the script by default.

Requirements:

- Node.js 22.18 or later. The package is ESM only.
- TypeScript 5.1 or later, if you use the types.
- A PostgreSQL server to point it at. The proxy does not start one. Use a disposable server.

</details>

<details>
<summary><a name="running-the-example"></a><b>Running the example</b></summary>

You need a PostgreSQL server to point it at. If `initdb` and `pg_ctl` are on your `PATH`, this starts a disposable one on port 55483 (tested with PostgreSQL 16 on macOS), and the second command stops it again:

```sh
initdb -D .pgdata -U postgres -A trust
pg_ctl -D .pgdata -o "-p 55483 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l .pgdata.log -w start
# when you are done:
pg_ctl -D .pgdata -m fast -w stop
```

To run it in your own project, install `pg` next to this package (`npm install --save-dev pg-fault-proxy pg`) and save the file as `drop.test.mts`. Save it as `.mts` rather than `.ts` because a fresh `npm init -y` (npm 11.16.0) writes `"type": "commonjs"`, and Node then loads a `.ts` file as CommonJS and fails with `Cannot use import statement outside a module`. Setting `"type": "module"` in `package.json` fixes that too. With a disposable server listening on port 55483:

```sh
PGPORT=55483 node --test drop.test.mts
```

To run it from a clone of this repository, start a disposable server as shown under [Running the tests](#running-the-tests), then:

```sh
PGPORT=55483 npm run example
```

Two things in it matter in every test:

- **Register `t.after(() => proxy.close())` right after `createProxy`.** The proxy holds a listening socket. If a test fails before it closes the proxy, the test file never exits. Do not add `.catch()` to it: `close()` rejects when the proxy recorded an error, and that is how you find out. See [Errors](#errors).
- **Wait on a counter, not on a sleep.** `waitFor` resolves when the proxy has done the thing you are waiting for.

A query without parameters sent by `pg` travels as one `Query` message, and one with parameters as `Parse`, `Bind`, `Execute`. A tagged query sent by postgres.js (``sql`...` ``) travels as `Parse`, `Bind`, `Execute`, with or without parameters. postgres.js prepares it by default, so when the same query runs again on the same connection there is no second `Parse`. `sql.unsafe()` without parameters and `.simple()` travel as `Query`. So does the `begin` that `sql.begin()` sends, and on postgres.js 4 its `commit`. Wait on the message your client actually sends, for example `stats.toServer.messages.Execute?.forwarded === 1`.

`npm run example` also runs [examples/node-pg-retry](examples/node-pg-retry), which cuts a `pg` connection around `COMMIT` on a made-up ledger and shows what a retry on the resulting error does to the table, with and without a key per payment.

</details>

<details>
<summary><a name="a-client-that-is-not-written-in-node"></a><b>A client that is not written in Node</b></summary>

The proxy frames the PostgreSQL messages and does not look at which client sent them, so a client in another language connects to `proxy.port` as it would to a server over TCP. For `onMessage`, turn TLS off in the client (libpq clients default to `sslmode=prefer`, see [TLS](#tls)). Only the side that arms the fault has to be Node. [examples/python-psycopg](examples/python-psycopg) is the one case that was run: a Python script starts a small Node script, [control.mjs](examples/python-psycopg/control.mjs), which cuts the connection at a message named on its command line. psycopg 3 runs one transaction through the proxy, then the script asks the server directly what it holds. After the setup in the [example's README](examples/python-psycopg/README.md) (build, psycopg, a disposable server):

```sh
venv/bin/python examples/python-psycopg/run.py 55483
```

```
before the server gets COMMIT: client saw OperationalError, rows in ledger: 0
after the server committed, before the client hears it: client saw OperationalError, rows in ledger: 1
```

The client gets the same error in both cases. Only asking the server shows that in the second one the transaction committed. Six runs gave the same output. The cuts are chosen by message number, and the numbers are for the way psycopg sends this one transaction; the example's README has the versions and what changes the numbers. No other language or driver was run.

</details>

<details>
<summary><a name="api"></a><b>API</b></summary>

```
const proxy = await createProxy({ target: { host, port } })
```

| Option | Default | Meaning |
| --- | --- | --- |
| `target.port` | required | Port of the real server. Point it only at a disposable server. |
| `target.host` | `127.0.0.1` | Host of the real server. |
| `listen.host` | `127.0.0.1` | Address the proxy listens on. |
| `listen.port` | `0` | Port the proxy listens on. `0` lets the OS pick one. Read it from `proxy.port`. |
| `allowNonLoopback` | `false` | Must be `true` to listen on an address that is not loopback. Without it `createProxy` rejects. |

`listen.host` accepts `127.x.x.x`, `::1` and the name `localhost` without `allowNonLoopback`. The name `localhost` may resolve to `::1` only. Clients that connect to `127.0.0.1` will then not reach the proxy, so prefer the address.

Two directions are used everywhere: `toServer` (bytes from the client) and `toClient` (bytes from the server). Where a direction is optional the default is `both`.

### Faults

Every fault method returns a handle with `active` and `off()`. `off()` returns a promise. `proxy.allow()` turns every fault off.

| Call | What it does |
| --- | --- |
| `proxy.refuse()` | Closes the listening port. New connections get `ECONNREFUSED`. Open connections are left alone. `off()` listens on the same port again. |
| `proxy.blackhole()` | Accepts new connections and forwards nothing, so the client runs into its connect timeout. `off()` connects the clients that are still held through to the server with the bytes they already sent. Call `drop()` first if you want them gone instead. |
| `proxy.drop()` | Destroys every open connection now, on both sides. Returns how many. Not a handle: there is nothing to turn off. `drop({ reset: true })` sends a TCP reset to the client, so it sees `ECONNRESET` and not a clean close, if its runtime reports the reset (see the limit "Closes, resets and held bytes" below). |
| `proxy.delay({ ms, direction, scope })` | Every chunk waits `ms` before it is forwarded. Order is kept. Chunks already waiting when you call `off()` still wait out their time. |
| `proxy.stallAfter({ bytes, direction, scope })` | Per connection and per direction: forwards exactly that many bytes, then nothing. The connection stays open. `off()` forwards what was held. The count starts when the fault is turned on. |
| `proxy.onMessage(direction, handler, { scope })` | Calls `handler(message)` once per protocol message, before any of it is forwarded. The return value decides what happens. See below. |

`scope` chooses the connections a fault covers: `all` (default) or `new` (only connections accepted after the call).

Durations (`ms`, `delayMs`, `timeoutMs`) must be between 0 and 2147483647 ms, about 24.8 days. That is the longest a Node timer can hold. A larger value would fire after 1 ms, so it is rejected with a `RangeError`. There is no "forever": to hold something until you say so, use `'hold'` or `stallAfter`.

### onMessage

The handler gets framing information and nothing else:

| Field | Meaning |
| --- | --- |
| `connection` | Id of the client connection, from 1 in accept order. |
| `direction` | `toServer` or `toClient`. |
| `kind` | `startup`, `ssl-request`, `gssenc-request`, `cancel-request`, `negotiation-reply` or `message`. |
| `type` | The type byte as one character (`Q`, `D`, `Z`, ...). `null` for the untyped packets a client sends first. |
| `name` | The protocol name: `Query`, `Parse`, `DataRow`, `ReadyForQuery`, `StartupMessage`, `CancelRequest`, `SSLRequest` and so on. `Unknown` if the type byte is not in the table. |
| `length` | Bytes on the wire for this message, type byte and length field included. |
| `seq` | Position of the message in its direction on its connection, from 0. |

It must return one of these, synchronously:

| Return | Effect |
| --- | --- |
| `'pass'` | Forward the message. |
| `'drop'` | Remove the message from the stream. The connection stays open. |
| `'hold'` | Keep the message until `release()` or `off()` is called on the handle. |
| `{ delayMs: 300 }` | Keep the message for that long. |
| `'close'` | Destroy the connection just before this message. Everything ahead of it in the same direction still arrives. |
| `'closeAfter'` | Destroy the connection just after this message. The message arrives whole. |

A TCP stream has one order. A held or delayed message therefore also holds back everything behind it in the same direction on the same connection. The other direction keeps flowing.

A `CancelRequest` that is held or delayed and then let through is acted on by the server when it arrives. It cancels whatever the connection it targets is running at that moment, which can be a later query. (No test in this repository covers this.)

With several handlers, they run in the order they were added and the first one that does not return `'pass'` decides. A handler may call `proxy.drop()`. A handler added from inside a handler starts with the next message.

```js
// Hold every CancelRequest for 300 ms.
proxy.onMessage('toServer', (m) => (m.kind === 'cancel-request' ? { delayMs: 300 } : 'pass'));

// Cut the socket right after the first DataRow.
proxy.onMessage('toClient', (m) => (m.name === 'DataRow' ? 'closeAfter' : 'pass'));

// Let two messages from the server through on each connection, then hold the rest.
const fault = proxy.onMessage('toClient', (m) => (m.seq === 2 ? 'hold' : 'pass'));
```

### Looking at what happened

`proxy.stats()` returns a fresh object each time:

```
{
  connections: { accepted, open, blackholed, dropped, upstreamFailed, opaque },
  toServer: { bytesReceived, bytesForwarded, messages: { Query: { seen, forwarded, dropped }, ... } },
  toClient: { bytesReceived, bytesForwarded, messages: { DataRow: { seen, forwarded, dropped }, ... } },
  errors: [ ... ]
}
```

`seen` counts a message when its header reaches the proxy. `forwarded` counts it when the proxy has handed its last byte to the socket of the other side. Bytes for the server are not handed over, and not counted, until the connection to the server is established. `messages` is keyed by `name`.

`proxy.waitFor(predicate, { timeoutMs })` resolves with the stats as soon as `predicate(stats)` is true. It rejects after `timeoutMs` (default 5000) with the stats in the message, and it rejects at once if the proxy records an error while it is waiting.

`proxy.close()` stops listening, destroys every socket on both sides, clears every timer and rejects pending `waitFor` calls. It can be called twice.

### Errors

A fault that cannot do its job must not look like a fault that did nothing. The proxy records an error when:

1. `onMessage` covers a connection whose stream the proxy cannot frame: TLS, GSSAPI encryption, or bytes that are not the protocol. The connection is destroyed.
2. A handler throws, or returns something that is not an action. That handler is skipped for that message. Later handlers still run.
3. The listening socket fails after it was opened. (No test covers this case.)

A recorded error shows up in three places, in this order: a `waitFor` that is pending rejects with it, `stats().errors` lists it (the first 20 are kept), and `close()` rejects with the list after it has finished closing. That last one is why `t.after(() => proxy.close())` with no `.catch()` is the right cleanup: a test that never looked still fails.

Do not call `close()` in a `finally` block. A rejection there replaces the test's own failure.

Calling `onMessage` while an unframed connection is already open throws at the call, unless you pass `scope: 'new'`.

### TLS

TLS is passed through and never terminated. Once the server accepts an `SSLRequest`, the proxy sees only encrypted bytes on that connection. `refuse`, `blackhole`, `drop`, `delay` and `stallAfter` keep working. `onMessage` cannot work and fails as described under [Errors](#errors). To use it, turn TLS off for the test, for example with `sslmode=disable` or `ssl: false`.

A client may react to the destroyed connection by reconnecting. postgres.js 3.4 was seen to reconnect in a tight loop in that situation (several hundred connections in a second); postgres.js 4.2 waited longer between attempts (4 or 5 connections in the first second). Both ran with their default options. Other clients were not checked.

If the server refuses the `SSLRequest` and the client carries on without TLS, the connection stays framed and everything works.

</details>

<details>
<summary><a name="when-to-use-something-else"></a><b>When to use something else</b></summary>

- **[Toxiproxy](https://github.com/Shopify/toxiproxy)** is the established tool for this job, and with Testcontainers it is what most Node teams already reach for. It is a separate Go program driven over HTTP, with client libraries for many languages. It works for any TCP protocol and has faults this package does not, among others latency with jitter, bandwidth limits, slow close, slicing data into small pieces, closing after a byte limit, dropping chunks at random, and a probability on every fault. Two of its faults overlap with this package: `timeout` is close to `blackhole`, and `reset_peer` is close to `drop({ reset: true })`. Use it when your tests are not in Node and you do not want a Node process next to them (see [A client that is not written in Node](#a-client-that-is-not-written-in-node) for what that takes), when one proxy must serve several services or several test processes, or when you need those faults. It does not know PostgreSQL messages, so it cannot hold "the CancelRequest" or cut "after the first DataRow", and it needs a binary or a container next to your tests.
- **[pg-server](https://www.npmjs.com/package/pg-server)** is a Node proxy that parses the protocol and lets a callback see, rewrite or reject each SQL query. Use it when you need to match on the SQL text. This package never looks at it.
- **Stopping or signalling the real server** (`pg_ctl stop -m immediate`, `pg_terminate_backend`) is better when the client should see what a real failing server sends, such as a `FATAL` error before the close. No proxy can produce that.
- **A scripted fake server** is better when the server must say something a real server will not say on demand. This proxy never invents or edits a message. A fake server for one test is often 30 lines of `node:net`. For Go there is [jackc/pgmock](https://github.com/jackc/pgmock).
- **Kernel-level tools** (`tc netem`, `iptables`, [Chaos Mesh](https://github.com/chaos-mesh/chaos-mesh)) are the only way to get loss or reordering at the packet level, or a silently dead peer. They need root, Linux or containers.

Use this package when the test is a Node test, or can start a small Node script, the fault is about a PostgreSQL connection, and you want to set it up and assert on it in a few lines in the same file.

</details>

<details>
<summary><a name="limits"></a><b>Limits</b></summary>

- **TLS and GSSAPI encryption are opaque.** See [TLS](#tls).
- **Framing only.** The proxy reads the type byte and the length of each message and nothing else. A handler cannot match on SQL text, row contents or error codes.
- **It removes and delays. It does not edit or invent.** Dropping a message leaves the client and the server in whatever state that produces. That is the point of the fault, and it is your test's job to expect it.
- **One order per direction.** `hold` and `delayMs` block everything behind the message in that direction on that connection.
- **Loopback only by default.** There is no authentication and no encryption of the proxy's own. `allowNonLoopback` exists for containers. Do not use it on a shared network.
- **`refuse()` gives the port back to the OS.** If another process takes the port before `off()`, `off()` rejects and the proxy stays closed to new connections. Calling `refuse()` and `off()` again retries. When `refuse()` is called, the listening socket is closed in the same call, and a connection that is accepted anyway is reset by the proxy instead of being forwarded. (No test in this repository covers that reset. An attempt to provoke it, 200 connects in the same tick as `refuse()`, gave only `ECONNREFUSED` in 10 runs with the reset code and 10 runs with it removed, on macOS with Node 26. So on that setup the path was not reached. Linux was not tried.)
- **`delay` is per chunk as read from the socket**, not per packet on the wire, and is as precise as Node timers. A close with no bytes ahead of it is passed on at once and is not delayed. (That last sentence is from reading the code. No test covers it.)
- **A stalled or held direction buffers about 1 MB**, then the proxy stops reading from the sender. The same limit covers bytes that wait for a target that is slow to accept the connection. While it is not reading, it does not notice the sender closing. (No test in this repository covers the second sentence.)
- **Closes, resets and held bytes.** When one side finishes sending and closes normally, bytes the proxy is still holding from it are delivered first, then the close. A TCP reset is different, from either side: bytes the proxy was still holding from the side that reset are discarded, and the other side sees a normal close, not a reset. This depends on Node reporting the reset. On Linux with a Node whose libuv is older than 1.52 (Node 22.23.5 with libuv 1.51.0 in CI), a reset that arrives together with data the proxy has not read yet is reported as a normal end of stream, so the held bytes are delivered and the other side sees a normal close. Node 24.22.3 and Node 26.13.1 (libuv 1.52.1) did not do this in CI, and neither did macOS. The test for that case is skipped on the older libuv, and a second test, where the reset comes after the proxy has read the data, runs everywhere. To make the client see a reset, use `drop({ reset: true })`. A client that closes or half-closes while it is blackholed is dropped; `off()` does not connect it through.
- **TCP only.** No Unix domain sockets. One target per proxy.
- **Tested on macOS and on Linux CI.** Locally on macOS: PostgreSQL 16.14, Node 22.23.1 and Node 26.3.0. In CI on Linux (GitHub's ubuntu-latest): Node 22.23.5, 24.22.3 and 26.13.1 against a `postgres:16` service container, and a TLS job on Node 22.23.5 against the runner's own PostgreSQL (18.7 when this was written). A macOS job runs the tests that need no server, in its own workflow (`macos.yml`), so the badge above does not include it. The two Linux jobs use the `pg` 8 version in `package-lock.json`, and run every postgres.js test twice: with postgres.js 4.2 and with postgres.js 3.4. Windows and PostgreSQL versions other than 16 and 18 have not been run. PostgreSQL 17 direct TLS and protocol 3.2 are handled by the framing code and covered by unit tests with hand-built bytes, not by a real server of that version.
- **Not for production traffic.** It is a test tool. It has no connection limits and no access control.

</details>

<details>
<summary><a name="running-the-tests"></a><b>Running the tests</b></summary>

The unit tests need nothing:

```sh
npm install
npm run typecheck
npm test
```

`npm test` compiles `src/` to `dist/` first (`npm run build`), because one test runs the README example against the built package. Each test has a 30 second timeout.

Without `PGPORT` the integration tests are skipped and say so. To run them, start a disposable PostgreSQL 16. With its `bin` directory on your `PATH`:

```sh
initdb -D .pgdata -U postgres -A trust
pg_ctl -D .pgdata -o "-p 55483 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l .pgdata.log -w start
PGPORT=55483 npm test
```

The integration tests cut connections and leave short queries running. They refuse to run with `PGPORT=5432` unless `ALLOW_PGPORT_5432=1` is set. That check looks at the port number only, so do not set `PGHOST` to a server you care about. `PGHOST`, `PGUSER` and `PGDATABASE` are honoured, by the tests and by the examples they run, and default to `127.0.0.1`, `postgres` and `postgres`. One run opens a few dozen connections, so many runs at once against one server can hit its `max_connections`.

The TLS tests run only when the server has `ssl = on`, and the test for a refused `SSLRequest` runs only when it has not. To cover both, run the suite once more with TLS on:

```sh
openssl req -new -x509 -days 30 -nodes -subj "/CN=localhost" -keyout .pgdata/server.key -out .pgdata/server.crt
chmod 600 .pgdata/server.key
pg_ctl -D .pgdata -o "-p 55483 -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c ssl=on" -l .pgdata.log -w restart
PGPORT=55483 npm test
```

Stop the server when you are done:

```sh
pg_ctl -D .pgdata -m fast -w stop
```

</details>

<details>
<summary><a name="design"></a><b>Design</b></summary>

[DESIGN.md](DESIGN.md) describes the framing state machine, the data path, and what was left out and why.

</details>

<details>
<summary><a name="security"></a><b>Security</b></summary>

See [SECURITY.md](SECURITY.md).

</details>

## Credit

Architected and directed by Joshua Vivo (Shadow Vivo LLC), built with AI assistance (Claude). The design and the judgment are mine.

If you want your own system checked for this kind of failure, my Postgres and payments reliability review is described at https://shadowvivo.com/reliability-review/.

## License

MIT. See [LICENSE](LICENSE).
