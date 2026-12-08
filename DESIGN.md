# Design

This file explains how the proxy works and what was left out. The code is two files: `src/framing.ts` (where messages start and end) and `src/proxy.ts` (sockets, faults, counters).

## Where it comes from

The same small pass-through proxy kept being written by hand to reproduce connection bugs in PostgreSQL clients. Four patterns covered almost every case:

1. Close the path so that reconnects are refused.
2. Accept the connection and never answer.
3. Hold one message back for a while, so that something else overtakes it.
4. Cut the socket between two protocol messages.

Patterns 1 and 2 need no knowledge of the protocol. Patterns 3 and 4 need to know where one message ends and the next begins, and nothing more. That set the scope: a TCP proxy that knows PostgreSQL framing and stops there.

## Why in-process

A fault test has three steps: put the connection into a state, break it at a chosen moment, assert on what the client did. All three are easier when the proxy is an object in the test:

- The test turns a fault on and reads counters with a function call. There is no HTTP round trip between "the query was sent" and "now cut it", so there is less room for a race.
- `waitFor` can resolve on the same event loop turn in which the proxy forwarded a message.
- A handler is a plain function that closes over the test's variables.
- There is nothing to install, start, or wait for in CI.
- `close()` can be held to a strict rule: when it resolves, no socket and no timer of the proxy is left.

The cost is real. The proxy shares an event loop with the client under test. A client that blocks the loop also blocks the proxy, and timings include that. It only serves tests written for Node. A separate proxy process has neither problem. See "When to use something else" in the README.

## Framing

`Framing` holds the state for one client connection, both directions. It is fed every chunk in arrival order and returns the same bytes cut into segments. A segment is a run of bytes that belongs to one message, or to none.

It never keeps message bodies. It keeps at most 7 bytes of an incomplete header per direction. The one exception is described under "Negotiation".

### States, client side (`toServer`)

```
            +---------+   SSLRequest or GSSENCRequest    +--------+
  start --> | startup | -------------------------------> | parked |
            +---------+                                  +--------+
             |   ^  |                                     |      |
             |   |  +-- StartupMessage or CancelRequest   |      |
             |   |           |                            |      |
             |   +-----------|------- server says N ------+      |
             |               v                                   |
             |          +----------+                             |
             |          | messages |                    server says S or G
             |          +----------+                             |
             |               |                                   |
             +--- bad frame -+--------> OPAQUE <-----------------+
```

- **startup**: the first packet has no type byte. It is a 4-byte length (which counts itself) and a 4-byte code. The code decides what it is: `80877103` SSLRequest, `80877104` GSSENCRequest, `80877102` CancelRequest, or a protocol version with major number 3 for a StartupMessage. The length must be between 8 and 10000, the limit the server itself enforces. SSLRequest and GSSENCRequest must be exactly 8 bytes. A CancelRequest must be at least 16.
- **messages**: every later message is a 1-byte type, a 4-byte length (which counts itself but not the type byte) and a body. The length must be between 4 and 1 GB minus 1, the server's own limit.
- **parked**: see "Negotiation".

### States, server side (`toClient`)

The server side starts in **messages**. It moves to **reply** when the client side sees an SSLRequest or GSSENCRequest, reads exactly one byte there, and moves back.

### Negotiation

After an SSLRequest the server answers with one byte that is not framed like anything else: `S` (go ahead with TLS) or `N` (no). The two directions therefore depend on each other for a moment:

- The client side goes to **parked**. Bytes the client sends before the answer are kept and not parsed, because the proxy cannot know yet whether they are a TLS handshake or a StartupMessage. Well-behaved clients send nothing here. The buffer is capped at 64 KB. Beyond that the stream is declared opaque and the bytes are released.
- The server side goes to **reply** and reads one byte.
  - `N`: the client side returns to **startup** and the parked bytes are parsed.
  - `S` (or `G` for GSSENCRequest): the stream is **opaque** from the next byte on. Parked bytes are released untouched.
  - `E`: an old server that does not know the request sends a normal ErrorResponse. The byte is left in place and parsed as the start of that message.
  - Anything else: opaque.

A client may also start TLS with no SSLRequest (direct TLS, PostgreSQL 17 and later). The first bytes are then a TLS record header, `0x16 0x03`. As a startup packet that would be a length of over 300 million, so there is no ambiguity. The stream is declared opaque.

### Opaque

Opaque is a final state for the whole connection, with a reason: `tls`, `gssenc` or `unframed`. Bytes still pass, in order, with no message attached.

A frame that breaks the rules above is treated the same way. The proxy does not close the connection for it and does not guess. It forwards the bytes and stops claiming to know where messages are. What happens next depends on which faults are on, and that decision belongs to the proxy, not the framer. See "Failing loudly".

### What the framer promises

- Every byte pushed in comes out, once, in order, per direction. `end()` hands back an incomplete header when the sender closes.
- A message is announced (`head`) only when its whole header is known, so the handler always has the type and the length.
- It reads header bytes only. Body bytes are never inspected. They are passed on as slices of the chunk they arrived in. The two exceptions copy bytes without reading them: a chunk whose header started in the previous chunk, and parked bytes.

The unit tests check the first promise by cutting one stream at every possible position and comparing bytes and messages.

## Data path

Each connection has two lanes, one per direction. A lane is a queue of items between a source socket and a destination socket:

- **data**: bytes to write.
- **gate**: nothing behind it is written until it opens. A gate opens by timer (`delay`, `delayMs`) or by its owner (`hold`, `stallAfter`, opened by `release()` or `off()`). A gate is never added to a connection that is already destroyed, so no timer can outlive its connection.
- **end**: the sender finished. Finish the destination too, after everything ahead of it.
- **cut**: a `close` or `closeAfter` action. Flush what is ahead, then destroy both sockets.

A chunk arrives, the framer cuts it into segments, each segment is checked against the faults that cover this connection and direction, and the result is appended to the queue. Then the lane is pumped: items are written in order until the queue is empty, a closed gate is at the front, or the destination socket is full.

Everything a fault does is one of four moves on that queue: put a gate in front of something, leave bytes out, cut, or nothing. That is why order within a direction can never change, and why a held message blocks what is behind it.

Sockets are opened with `allowHalfOpen`, so a client that writes and then closes its side (as some clients do after a CancelRequest) still has its delayed bytes delivered before the close is passed on.

### When a socket goes away

A lane can still hold bytes when the socket that sent them closes. The rule: if that socket finished sending before it went (a normal end of stream), what it sent is still owed to the other side. The connection is kept, the lane is written out in order, its gates included, then the destination is finished and the connection is destroyed. The other lane, whose destination is the socket that is gone, is emptied and ignored. If the socket went with an error before finishing (a TCP reset), the connection is destroyed at once and what was held is discarded. This depends on Node reporting the reset. On Linux with a libuv older than 1.52 (Node 22.23.5 with libuv 1.51.0 in CI), a reset that arrives together with data not yet read is reported as a normal end of stream, so the socket takes the first branch and the held bytes are delivered. The proxy sees what that libuv reports. It was fixed in libuv 1.52.0 (libuv #4997).

Destroying a socket throws away what Node has not yet handed to the OS. So the proxy never destroys a destination it has just written to. It finishes it and destroys the connection when the finish is confirmed. `drop()` and `close()` are the exceptions: they are meant to be abrupt.

Bytes for the server are not written until the connection to the server is established. If it never is, the client is closed and nothing is counted as forwarded.

### Backpressure

If the destination is full, or more than about 1 MB is queued in a lane, the proxy stops reading from the source socket and resumes when the queue drains. A stalled connection therefore holds a bounded amount of memory, and a large `COPY` behind a stall does not end up in the proxy's heap. The same bound covers bytes that wait for the connection to the target to be established. Three tests push 24 MB at a lane that cannot move (a stall, a closed hold gate, a target that is slow to accept) and check both the bound and a hash of what arrives.

### Counters

Counters change in two places only: `seen` when the framer announces a message, `forwarded` when the last bytes of a message are handed to the destination socket (not when the other side has read them). A message sitting behind a gate is seen and not forwarded. That gap is what lets a test assert "the CancelRequest was still in the proxy when the query finished" without asking the client library anything.

### Failing loudly

`onMessage` on an opaque stream cannot work. The dangerous outcome is a test that passes because the fault silently did nothing. So:

- If the stream becomes opaque while a handler covers the connection, the connection is destroyed and the reason is recorded.
- If a handler is added while an opaque connection is open and covered, the call throws.
- A recorded error rejects any pending `waitFor`, appears in `stats().errors`, and makes `close()` reject.

Rejecting from `close()` is unusual. It was chosen because `close()` is the one call every test makes, and because a client with `sslmode=prefer` may quietly retry without TLS after its first connection is destroyed, which would otherwise hide the problem. Rejecting the pending `waitFor` puts the error where the test is standing when it happens. There is one channel on purpose: no callback, no event.

The same rule is why durations above 2147483647 ms are rejected. Node would run such a timer after 1 ms, and a delay that silently does not delay is the failure this tool exists to prevent.

### Shutdown

`close()` marks every fault inactive, closes the listening socket, destroys every connection (which clears the timers of every gate in its queues), rejects pending `waitFor` calls, and waits for every listening socket it ever opened to report closed.

This is tested with child processes that never call `process.exit()` and must end by themselves. Three need no PostgreSQL: one leaves a message behind a ten-minute delay timer, a hold, a stall, a blackholed client and a pending `waitFor`; two have a handler that calls `drop()` or `close()` and then asks for a ten-minute delay. Three more do the first scenario against a real server: one through `pg` and one through each postgres.js major (4 and 3).

## Safety choices

- Listens on `127.0.0.1` unless told otherwise, and refuses a non-loopback address unless `allowNonLoopback` is set.
- Never logs. The only text it produces is error messages and `stats()`, and neither contains bytes from the wire. Message names come from a fixed table.
- Handlers receive a new object with the header fields. There is no reference to the buffer.
- No `eval`, no child processes, no file access, no dependencies at runtime.

## Left out, and why

- **Payload access** (match on SQL text, read an error code). Useful, and one of the hand-written proxies did match on query text. It was left out because it changes the promise from "never looks at your data" to "sometimes does", and because it needs whole messages buffered. A handler can usually pick its message by name and `seq` instead.
- **Editing or injecting messages.** That turns a proxy into a fake server, which is a different tool with a different risk: tests that pass against behaviour no real server has.
- **Tracking protocol state** (in a transaction, in COPY, which query a row belongs to). It needs payload parsing and would be wrong in subtle ways with pipelining.
- **Jitter, bandwidth limits, slicing, random faults with a seed.** Toxiproxy has them and does them well. A deterministic test rarely wants randomness.
- **TLS termination.** It would make `onMessage` work under TLS, at the cost of certificates, a second TLS stack between client and server, and a client that is no longer talking to the server's TLS. Out of scope for a small core.
- **A command line or HTTP interface.** The point is to live in the test process.
- **Unix domain sockets, several targets, connection limits.** Not needed by any of the cases this came from.
- **`stallAfter` by message count, `scope: 'current'`, a reset mode for `refuse`, an `onError` callback.** All four were built, then removed before the first release. None had a case that needed it. A handler that returns `'hold'` at a chosen `seq` does what the first did, `drop({ reset: true })` covers the third, and one error channel is easier to trust than three.
- **The framer as public API.** `src/framing.ts` is internal. Exporting it would freeze its shape.
- **Per-connection fault handles.** A handler receives `connection`, and `scope: 'new'` covers the common "only connections from now on" case. More than that has not been needed yet.
