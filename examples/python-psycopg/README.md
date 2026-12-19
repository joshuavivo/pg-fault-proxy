# Cutting a psycopg connection around COMMIT

`run.py` is a Python script that uses [psycopg](https://www.psycopg.org/) 3. For each of two cases it starts `control.mjs`, a small Node script that uses the public API of `pg-fault-proxy`. `control.mjs` puts a proxy in front of the server and closes the connection at one chosen message. `run.py` then runs one transaction (an insert into a table that `run.py` creates, see below) through the proxy, and afterwards asks the server directly how many rows the table holds.

| Case | Cut | Client | Rows |
| --- | --- | --- | --- |
| 1 | `toServer` `Query` number 2, the `COMMIT`, before it reaches the server | `OperationalError` | 0 |
| 2 | `toClient` `CommandComplete` number 3, the server's answer to `COMMIT`, before it reaches the client | `OperationalError` | 1 |

In psycopg 3 the transaction sends `BEGIN` (a `Query`), then the insert (`Parse`, `Bind`, `Describe`, `Execute`, `Sync`) and `COMMIT` (a `Query`). The server answers each statement with a `CommandComplete`, so those are the second `Query` and the third `CommandComplete`.

These numbers depend on how the driver sends the statements. With an insert that has no parameters, or with a `ClientCursor`, the insert is itself a `Query`, so `Query` number 2 is the insert and case 1 prints the same line for a different cut. In pipeline mode psycopg sends no `Query` at all. `control.mjs` counts messages across all connections, so a pool would shift the numbers too. Trace the messages of your own client before you pick a number.

To run it, from a clone of this repository:

```sh
npm install && npm run build
python3 -m venv venv && venv/bin/pip install "psycopg[binary]"
# start a disposable PostgreSQL as shown in the main README, then:
venv/bin/python examples/python-psycopg/run.py 55483
```

The output:

```
before the server gets COMMIT: client saw OperationalError, rows in ledger: 0
after the server committed, before the client hears it: client saw OperationalError, rows in ledger: 1
```

`control.mjs` imports `pg-fault-proxy` by name, which resolves inside this repository once it is built. To use the two files elsewhere, install the package next to `control.mjs`.

`run.py` drops and creates the table `pg_fault_proxy_example_ledger` in the database of the server it is given, and drops it again at the end, also when a case fails. The output lines say `ledger` as a label. It refuses port 5432. It reads `PGHOST`, `PGUSER` and `PGDATABASE` (defaults 127.0.0.1, `postgres`, `postgres`), the same as the Node examples, and `control.mjs` reads `PGHOST` for the proxy's target. The port is the argument, so `PGPORT` is not used. The connection string also sets `sslmode=disable`, so `PGSSLMODE` is not used. libpq still reads other `PG*` variables that are set, for example `PGHOSTADDR`, `PGPASSWORD` and `PGOPTIONS`, so unset them first. If the script is killed (not an exit through an error), the table stays behind.

It was run six times on one machine with the same output each time. The versions: PostgreSQL 16.14, Node 26.3.0, Python 3.14.6, psycopg 3.3.10 (binary build, libpq 18.7), macOS. CI also runs it on Linux, on Node 22, 24 and 26 against a `postgres:16` container, with psycopg pinned to 3.3.10.
