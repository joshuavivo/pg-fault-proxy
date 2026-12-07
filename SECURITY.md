# Security

This is a test tool. It forwards database traffic in the clear between two
sockets and has no authentication of its own. Do not put it in front of a
server that holds real data, and do not expose it beyond the machine that
runs the tests.

## Reporting a problem

Please report security problems in private. Use "Report a vulnerability" under
the Security tab of the repository on GitHub (GitHub security advisories).
Do not open a public issue for a security problem. If that button is missing,
open an issue that says only that you have a security report, with no details,
and you will be contacted.

Useful things to include: the version or commit, the Node.js version, what
you did, what happened, and what you expected.

## What counts

- The proxy listening on a non-loopback address without `allowNonLoopback: true`.
- The proxy writing message payload bytes to a log, an error message or `stats()`.
- A way for bytes on the wire to make the proxy run code, read files or start processes.
- `close()` leaving a socket or a timer behind.

Bugs that only make a test fail or hang are ordinary issues. Please report
those in the open.
