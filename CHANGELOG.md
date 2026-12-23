# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- The README opens with a recording of the psycopg example; the detail is folded below it.

### Changed
- Tests: the "slow to accept" test failed on macOS 27.2.1, which resets connects to a full queue instead of leaving them waiting. The test now sees that and skips with the reason. The proxy is unchanged.
- CI: a macOS job runs the test suite, without PostgreSQL. It has its own workflow, so a shortage of GitHub's Macs does not fail the others.
- CI: the package job's consumer check installs `@types/node` 22.20.8, the version in `package-lock.json`. It still said 22.20.7 after the lockfile moved.
- README: the Credits section now says where to reach the author for this kind of work.
- README, Install: says what the warning from installing the release tarball with npm 11.16.0 means (the `prepare` script is listed, not run). README, Example: shows how to start a disposable PostgreSQL right after the first example.

## [0.1.3] - 2026-12-19

### Added
- `examples/python-psycopg`: a Python script (psycopg 3) and a small Node control script that cut one connection before `COMMIT` reaches the server, and again before the server's reply to `COMMIT` reaches the client. The client gets `OperationalError` in both cases; the table holds 0 rows in the first and 1 in the second. The example is in the repository, not in the npm package.
- README: a section, "A client that is not written in Node", with the command and the output. It says that `onMessage` needs TLS off in the client, and that the message numbers are for the way psycopg sends that one transaction.
- CI runs the Python example in the test job and checks both output lines.
- `examples/node-pg-retry`: a `node:test` file that cuts a `pg` connection before `COMMIT` reaches the server, and again before the server's reply reaches the client. `pg` raises `Connection terminated unexpectedly` both times; the table holds 0 rows in the first case and 1 in the second. Two more tests retry once on that error: an insert with nothing to identify the payment leaves 2 rows, and an insert with a unique key made before the first attempt leaves 1. It is a test on a made-up ledger, and it is in the repository, not in the npm package.

### Changed
- `examples/python-psycopg/run.py`: if the server is gone by the time the script drops its table, the cleanup error no longer replaces the error that stopped the script. It prints one line saying the table could not be dropped and the original error is the one reported.
- `examples/python-psycopg/run.py` made a table called `ledger` and left it behind, and it ran `drop table if exists ledger` first, which would drop a real table of that name on the wrong server. The table is now `pg_fault_proxy_example_ledger` and is dropped at the end, also when a case fails. The output lines still say `ledger`. The script also reads `PGHOST`, `PGUSER` and `PGDATABASE` (same defaults as the Node examples), as the README said the examples do; before it always used 127.0.0.1, `postgres` and `postgres`. `control.mjs` reads `PGHOST` for the proxy's target.
- README, Limits: now says that the reset of a connection that slips in while the port is closing is covered by no test. An attempt to provoke it, 200 connects in the same tick as `refuse()`, saw only `ECONNREFUSED` in 10 runs with the reset code present and 10 with it removed (macOS, Node 26), so a test built that way could not tell the two apart and none was added. Linux was not tried.
- The doc comment on `Fault.off()` said that anything the fault was holding back is forwarded. That is not true for `delay()`: chunks already waiting still wait out their time, as the README says and a test checks. The comment now says so, and the one on `proxy.delay()` says the same. No behaviour changed.
- The two Node examples (`examples/drop-mid-query.test.ts`, which is also the README example, and `examples/node-pg-retry`) read `PGHOST`, `PGUSER` and `PGDATABASE`, with the same defaults as the integration tests. Before, they always connected as `postgres` to the `postgres` database on 127.0.0.1, so `npm test` failed its README-example test on a server with no `postgres` role even when `PGUSER` was set, although the README said these variables are honoured.
- `npm run example` also runs test files one directory down (`examples/*/*.test.ts`), so the CI step that runs `npm run example` picks up the new example.
- README: the Toxiproxy comparison now points at that section for tests that are not in Node.
- README: a short section near the top, "What it shows you", with the two output lines of the psycopg example and what you need to try it.
- README: how to run the Example in your own project: install `pg` too, and save the file as `.mts` (or set `"type": "module"`), because `npm init -y` in npm 11.16.0 writes `"type": "commonjs"` and the import then fails.

## [0.1.2] - 2026-12-08

The proxy's source code is the same as 0.1.1. This version carries corrected documentation, wider tests and a newer compiler.

### Changed
- The postgres.js integration tests run against postgres.js 4.2 and postgres.js 3.4, side by side. Until now they ran against 3.4 only.
- The reconnect test no longer assumes that the first query after `off()` connects. After two failed connects, postgres.js 4 rejects a query at once, without connecting, until its backoff has passed.
- The package is built with TypeScript 7.0 (was 5.9). The built JavaScript differs only in the quote style of two lines (one re-export, one import), and the type declarations are the same. CI checks the published types with TypeScript 7.0, 6.0, 5.9 and 5.1.
- README: the note on clients that reconnect after a destroyed connection now covers postgres.js 4.2 (4 or 5 connections in the first second, where 3.4 made several hundred), and the tested-versions line names postgres.js 4.2 and 3.4.
- DESIGN.md: three exit tests run against a real server (`pg`, postgres.js 4 and postgres.js 3), not two.

### Fixed
- README: the oldest TypeScript for the types is 5.1, not 5.0. With TypeScript 5.0.4 and `@types/node` 22.20.7 a consumer's type check fails with two errors inside `@types/node`, unless `skipLibCheck` is on. The package's own declarations did not change.
- README: it said every query sent by postgres.js travels as `Parse`, `Bind`, `Execute` and never as `Query`. That holds for tagged queries. `sql.unsafe()` without parameters, `.simple()` and the `begin` of `sql.begin()` send `Query`; on postgres.js 4 so does its `commit`. Tests now check which messages `pg`, postgres.js 4 and postgres.js 3 send. The paragraph also says that postgres.js prepares tagged queries by default, so a repeated query sends no second `Parse`.

## [0.1.1] - 2026-12-07

### Changed
- The package is published to the npm registry, and the README installs it from there. The code is the same as 0.1.0.

## [0.1.0] - 2026-12-07

First public version.

### Added
- An in-process TCP proxy for PostgreSQL clients, created with `createProxy`. It sits between a client and a real server and has no runtime dependencies.
- Faults: `refuse()`, `blackhole()`, `drop()` (with `reset: true` for a TCP reset), `delay()`, `stallAfter()` and `onMessage()`, which can pass, drop, hold, delay or cut at a chosen protocol message. `allow()` turns every fault off.
- `stats()` and `waitFor()`, so a test can read what crossed the wire and wait for it.

### Known limits
- On Linux with a libuv older than 1.52 (Node 22.23.5 with libuv 1.51.0 in CI), a TCP reset that arrives together with data the proxy has not read yet is reported by Node as a normal end of stream. The held bytes are then delivered and the other side sees a normal close. In the same way, `drop({ reset: true })` shows the client `ECONNRESET` only if its runtime reports the reset.
- A `CancelRequest` that is held or delayed and then let through is acted on by the server when it arrives, so it can cancel a later query on the connection it targets.

[0.1.3]: https://github.com/joshuavivo/pg-fault-proxy/releases/tag/v0.1.3
[0.1.2]: https://github.com/joshuavivo/pg-fault-proxy/releases/tag/v0.1.2
[0.1.1]: https://github.com/joshuavivo/pg-fault-proxy/releases/tag/v0.1.1
[0.1.0]: https://github.com/joshuavivo/pg-fault-proxy/releases/tag/v0.1.0
