# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed
- The postgres.js integration tests run against postgres.js 4.2 and postgres.js 3.4, side by side. Until now they ran against 3.4 only. No change to the package's code.
- The reconnect test no longer assumes that the first query after `off()` connects. After two failed connects, postgres.js 4 rejects a query at once, without connecting, until its backoff has passed.
- The package is built with TypeScript 7.0 (was 5.9). The built JavaScript differs only in the quote style of two lines (one re-export, one import), and the type declarations are the same. CI checks the published types with TypeScript 7.0, 6.0, 5.9 and 5.1.

### Fixed
- README: the oldest TypeScript for the types is 5.1, not 5.0. With TypeScript 5.0.4 and `@types/node` 22.20.7 a consumer's type check fails with two errors inside `@types/node`, unless `skipLibCheck` is on. The package's own declarations did not change.
- README: it said every query sent by postgres.js travels as `Parse`, `Bind`, `Execute` and never as `Query`. That holds for tagged queries. `sql.unsafe()` without parameters, `.simple()` and the `begin` of `sql.begin()` send `Query`; on postgres.js 4 so does its `commit`. Tests now check which messages `pg`, postgres.js 4 and postgres.js 3 send.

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

[0.1.1]: https://github.com/joshuavivo/pg-fault-proxy/releases/tag/v0.1.1
[0.1.0]: https://github.com/joshuavivo/pg-fault-proxy/releases/tag/v0.1.0
