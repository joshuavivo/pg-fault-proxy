"""Cut a psycopg connection at two points around COMMIT, then ask the server what it holds.

Usage: python3 run.py <server port>

Connects as PGUSER (default postgres) to the database PGDATABASE (default postgres) on PGHOST
(default 127.0.0.1). It makes one table, TABLE below, and drops it again at the end.
"""
import json
import os
import select
import subprocess
import sys

import psycopg

if len(sys.argv) != 2:
    sys.exit("usage: run.py <server port>")
SERVER_PORT = int(sys.argv[1])
if SERVER_PORT == 5432:
    sys.exit("use a disposable server, not the default port")


HOST = os.environ.get("PGHOST") or "127.0.0.1"
USER = os.environ.get("PGUSER") or "postgres"
DATABASE = os.environ.get("PGDATABASE") or "postgres"
# A name nothing else uses, because this script drops it first. The output lines still say "ledger".
TABLE = "pg_fault_proxy_example_ledger"


def dsn(port):
    return f"host={HOST} port={port} user={USER} dbname={DATABASE} sslmode=disable"


with psycopg.connect(dsn(SERVER_PORT), autocommit=True) as admin:
    admin.execute(f"drop table if exists {TABLE}")
    admin.execute(f"create table {TABLE} (entry text primary key)")

try:
    # Messages of one transaction in psycopg 3: BEGIN (Query), INSERT (Parse, Bind, Describe,
    # Execute, Sync), COMMIT (Query). The server answers each statement with a CommandComplete.
    CASES = [
        ("before the server gets COMMIT", "toServer", "Query", 2),
        ("after the server committed, before the client hears it", "toClient", "CommandComplete", 3),
    ]

    for entry, (label, direction, name, nth) in enumerate(CASES):
        proxy = subprocess.Popen(
            ["node", os.path.join(os.path.dirname(os.path.abspath(__file__)), "control.mjs"), str(SERVER_PORT), direction, name, str(nth)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        ready, _, _ = select.select([proxy.stdout], [], [], 10)
        line = proxy.stdout.readline() if ready else ""
        if not line:
            proxy.kill()
            proxy.wait()
            sys.exit(f"{label}: control.mjs did not print its port (was `npm install && npm run build` run?)")
        port = json.loads(line)["port"]
        key = f"entry-{entry}"
        try:
            with psycopg.connect(dsn(port)) as conn:
                with conn.transaction():
                    conn.execute(f"insert into {TABLE} values (%s)", (key,))
            seen = "no error"
        except psycopg.Error as ex:
            seen = type(ex).__name__
        try:
            out, _ = proxy.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proxy.kill()
            sys.exit(f"{label}: control.mjs did not exit within 10 seconds")
        fired = '"fired":true' in out
        code = proxy.returncode
        if not fired or code != 0:
            sys.exit(f"{label}: the proxy did not cut at {direction} {name} number {nth} (exit {code})")

        with psycopg.connect(dsn(SERVER_PORT), autocommit=True) as admin:
            rows = admin.execute(f"select count(*) from {TABLE} where entry = %s", (key,)).fetchone()[0]
        print(f"{label}: client saw {seen}, rows in ledger: {rows}")
finally:
    try:
        with psycopg.connect(dsn(SERVER_PORT), autocommit=True) as admin:
            admin.execute(f"drop table if exists {TABLE}")
    except psycopg.Error as e:  # never let cleanup replace the error that got us here
        print(f"could not drop {TABLE}: {e}", file=sys.stderr)
