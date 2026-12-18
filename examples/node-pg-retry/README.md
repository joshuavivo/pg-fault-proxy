# Retrying after a COMMIT whose answer was lost

This is a test, not production code. It runs a made-up ledger on a disposable PostgreSQL server; there are no real payments or accounts in it.

`retry-after-commit.test.ts` is a `node:test` file that uses [pg](https://node-postgres.com/) and the public API of `pg-fault-proxy`. It runs one transaction (`begin`, an insert into a ledger table, `commit`) through the proxy, closes the connection at one chosen message, and afterwards asks the server directly how many rows the table holds.

| Test | Cut | Client | Rows |
| --- | --- | --- | --- |
| 1, first half | `toServer` `Query` number 3, the `commit`, before it reaches the server | `Connection terminated unexpectedly` | 0 |
| 1, second half | `toClient` `CommandComplete` number 3, the server's answer to `commit`, before it reaches the client | `Connection terminated unexpectedly` | 1 |
| 2 | the second cut, then the code tries the same insert once more | first attempt raises, second succeeds | 2 |
| 3 | the second cut, then the same retry, with one key per payment | first attempt raises, second succeeds | 1 |

Test 1 shows that `pg` raises the same error in both cases. Test 2 shows what a retry on that error does to an insert that has nothing to identify the payment: one payment, two rows. The test asserts 2 so that it documents the fault and still passes in CI. In test 3 the caller makes one key before the first attempt, the column is `unique`, and the insert says `on conflict (payment_key) do nothing`, so the second attempt adds nothing. The test checks that the retry's insert reported 0 rows, so it fails if the first attempt had not committed.

`pg` sends `begin`, an insert without parameters and `commit` as three `Query` messages, and the server answers each with a `CommandComplete`. That is why the cuts are the third of each. An insert with parameters travels as `Parse`, `Bind`, `Execute`, so `commit` is then no longer the third `Query` to the server, and another driver sends its own sequence. The count runs over every connection through the proxy, so other traffic through the same proxy (a pool with more than one client busy) shifts it too. Trace the messages of your own client before you pick a number. The key in test 3 is written into the SQL text only because it is a UUID made in the test file; with real input, use a parameter.

To run it, from a clone of this repository:

```sh
npm install
# start a disposable PostgreSQL as shown in the main README, then:
PGPORT=55483 npm run example
```

`npm run example` also runs `examples/drop-mid-query.test.ts`. The output of this file alone (`PGPORT=55483 node --test "examples/node-pg-retry/*.test.ts"` after `npm run build`), with the timings removed:

```
✔ the client gets the same error whether or not the server committed
✔ a retry on that error writes the payment twice
✔ with one key per payment, the same retry leaves one row
ℹ tests 3
ℹ suites 0
ℹ pass 3
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

The file imports `pg-fault-proxy` by name, which resolves inside this repository once it is built. To use it elsewhere, install `pg-fault-proxy` and `pg` next to it, and save the file as `.mts` (or set `"type": "module"` in `package.json`): in a project made with `npm init -y`, which sets `"type": "commonjs"`, the import fails.

It drops and creates the table `retry_example_ledger` in the database of the server on `PGPORT`, and each test drops the table when it ends. `PGHOST`, `PGUSER` and `PGDATABASE` are honoured and default to `127.0.0.1`, `postgres` and `postgres`. It refuses port 5432, but that check looks at the port number only, so do not set `PGHOST` to a server you care about. Without `PGPORT` its three tests are skipped.

What it does not show: that any particular application retries this way, or what another driver raises. The key in test 3 stops the second row. In this test, the retry reporting 0 inserted rows is how the caller learns that the first attempt committed; the plain insert in test 2 gives no such sign. Whether a duplicate matters, and where the key comes from, depend on the application.

It was run twenty times in a row on one machine with the same result each time. The versions: PostgreSQL 16.14, Node 26.3.0, pg 8.23.1, macOS. The CI test job runs `npm run example`, which includes this file, on Linux, on Node 22, 24 and 26 against a `postgres:16` container.
