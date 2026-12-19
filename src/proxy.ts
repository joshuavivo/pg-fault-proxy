import net from 'node:net';
import { Framing } from './framing.ts';
import type { Direction, MessageInfo, Segment } from './framing.ts';

export interface ProxyOptions {
  /** The real PostgreSQL server. Point it only at a disposable one. host defaults to 127.0.0.1. */
  target: { host?: string; port: number };
  /** Where the proxy listens. Defaults to 127.0.0.1 on a port picked by the OS. */
  listen?: { host?: string; port?: number };
  /** Must be true to listen on anything other than a loopback address. */
  allowNonLoopback?: boolean;
}

export type FaultDirection = 'toServer' | 'toClient' | 'both';

/**
 * Which connections a fault covers.
 * "all": every connection. "new": only connections accepted after the fault
 * was turned on.
 */
export type Scope = 'all' | 'new';

export type Action =
  /** Forward the message. */
  | 'pass'
  /** Remove the message from the stream. The connection stays open. */
  | 'drop'
  /** Keep the message, and everything behind it in the same direction, until release() or off(). */
  | 'hold'
  /** Destroy the connection just before this message. Everything ahead of it in the same direction still arrives. */
  | 'close'
  /** Destroy the connection just after this message. The message arrives whole. Nothing behind it does. */
  | 'closeAfter'
  /** Keep the message, and everything behind it in the same direction, for this long. At most 2147483647. */
  | { delayMs: number };

/** What a handler is told about a message: framing only, never the body. */
export interface ProxyMessage {
  /** Id of the client connection, counted from 1 in accept order. */
  readonly connection: number;
  readonly direction: 'toServer' | 'toClient';
  readonly kind: 'startup' | 'ssl-request' | 'gssenc-request' | 'cancel-request' | 'negotiation-reply' | 'message';
  /** The one-character type byte. Null for the untyped packets a client sends first. */
  readonly type: string | null;
  /** Protocol name of the message, for example "Query" or "DataRow". "Unknown" if the type byte is not in the table. */
  readonly name: string;
  /** Total bytes on the wire, including the type byte and the length field. */
  readonly length: number;
  /** Position of this message in its direction on this connection, from 0. */
  readonly seq: number;
}

export type MessageHandler = (message: ProxyMessage) => Action;

export interface Fault {
  readonly active: boolean;
  /** Turn the fault off. Bytes it was holding or had stalled are forwarded. Chunks that delay() already has waiting still wait out their time. */
  off(): Promise<void>;
}

export interface MessageFault extends Fault {
  /** Forward everything this fault is holding. The fault stays on. Returns how many holds were opened. */
  release(): number;
}

export interface MessageCount {
  /** Messages whose header reached the proxy. */
  seen: number;
  /** Messages whose last byte the proxy handed to the socket of the other side. */
  forwarded: number;
  /** Messages removed by an onMessage handler that returned "drop". */
  dropped: number;
}

export interface DirectionStats {
  bytesReceived: number;
  /** Bytes the proxy handed to the socket of the other side. */
  bytesForwarded: number;
  /** Keyed by protocol message name, for example "Query", "DataRow", "CancelRequest". */
  messages: Record<string, MessageCount>;
}

export interface Stats {
  connections: {
    /** Client connections accepted, including blackholed ones. */
    accepted: number;
    /** Client connections open right now. */
    open: number;
    /** Connections accepted while blackhole() was on. */
    blackholed: number;
    /** Connections destroyed by drop() or by a "close" or "closeAfter" action. */
    dropped: number;
    /** Connections closed because the target could not be reached. */
    upstreamFailed: number;
    /** Connections whose stream stopped being framed (TLS, GSSAPI encryption, or bytes that are not the protocol). */
    opaque: number;
  };
  toServer: DirectionStats;
  toClient: DirectionStats;
  /** What went wrong while the proxy was open. Only the first 20 are kept. See "Errors" in the README. */
  errors: string[];
}

export interface Proxy {
  readonly host: string;
  readonly port: number;
  /** Close the listening port, so new connections are refused. off() listens on the same port again. */
  refuse(): Fault;
  /** Accept new connections and forward nothing. off() connects them through. */
  blackhole(): Fault;
  /** Destroy every open connection now. Returns how many. reset: true sends a TCP reset to the client. */
  drop(options?: { reset?: boolean }): number;
  /** Delay every chunk by ms (at most 2147483647). Order is kept. off() stops delaying new chunks; chunks already waiting still wait out their time. */
  delay(options: { ms: number; direction?: FaultDirection; scope?: Scope }): Fault;
  /** Forward this many bytes per connection and direction, then forward nothing more until off(). */
  stallAfter(options: { bytes: number; direction?: FaultDirection; scope?: Scope }): Fault;
  /** Decide per message. The handler sees framing only: kind, type, name, length. */
  onMessage(direction: FaultDirection, handler: MessageHandler, options?: { scope?: Scope }): MessageFault;
  /** Turn every fault off. */
  allow(): Promise<void>;
  stats(): Stats;
  /**
   * Resolve with the stats once predicate(stats) is true. Reject after
   * timeoutMs (default 5000, at most 2147483647), or as soon as the proxy
   * records an error.
   */
  waitFor(predicate: (stats: Stats) => boolean, options?: { timeoutMs?: number }): Promise<Stats>;
  /** Stop listening, destroy every socket, clear every timer. Safe to call twice. Rejects if errors were recorded. */
  close(): Promise<void>;
}

/** Bytes queued in one direction before the proxy stops reading from the sender. */
const HIGH_WATER_BYTES = 1024 * 1024;
/** Errors kept for stats() and close(). A client that reconnects in a loop can produce thousands. */
const MAX_ERRORS_KEPT = 20;
/** Bytes kept from a blackholed client before the proxy stops reading from it. */
const BLACKHOLE_BUFFER_BYTES = 64 * 1024;
/** The longest delay a Node timer can hold. Anything above it would fire after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

interface Gate {
  open: boolean;
  timer: NodeJS.Timeout | null;
  owner: GateOwner | null;
  lane: Lane;
}

interface GateOwner {
  gates: Set<Gate>;
}

type Item =
  | { kind: 'data'; bytes: Buffer; message: MessageInfo | null }
  | { kind: 'gate'; gate: Gate }
  /** The sender finished. Finish the other side too. */
  | { kind: 'end' }
  /** A "close" or "closeAfter" action. Destroy the connection once everything before this is written. */
  | { kind: 'cut' };

/** One direction of one connection: what arrived and has not been written yet. */
class Lane {
  readonly direction: Direction;
  readonly conn: Conn;
  source: net.Socket | null = null;
  dest: net.Socket | null = null;
  queue: Item[] = [];
  queuedBytes = 0;
  waitingDrain = false;
  paused = false;
  /** The current message is being removed. */
  discarding = false;
  /** The current message ends the connection once written. */
  closeAfter = false;
  /** Nothing that arrives from now on is looked at: a cut is queued, or the destination is gone. */
  sealed = false;
  /** The sender finished cleanly. Everything it sent is in the queue or already written. */
  ended = false;
  /** The sender's socket is gone. What is queued is still owed to the other side. */
  sourceGone = false;
  /** The destination is being finished. The connection is destroyed when that is done. */
  finishing = false;

  constructor(direction: Direction, conn: Conn) {
    this.direction = direction;
    this.conn = conn;
  }

  /** Forget everything queued and cancel its timers. */
  clear(): void {
    for (const item of this.queue) {
      if (item.kind !== 'gate') continue;
      if (item.gate.timer !== null) clearTimeout(item.gate.timer);
      item.gate.timer = null;
      item.gate.owner?.gates.delete(item.gate);
    }
    this.queue = [];
    this.queuedBytes = 0;
  }
}

class Conn {
  readonly id: number;
  readonly born: number;
  readonly client: net.Socket;
  upstream: net.Socket | null = null;
  /** The connection to the target is established. Nothing is written to it before that. */
  connected = false;
  readonly framing = new Framing();
  readonly toServer: Lane;
  readonly toClient: Lane;
  /** Client bytes kept while blackholed. */
  pending: Buffer[] = [];
  pendingBytes = 0;
  opaqueCounted = false;
  closed = false;

  constructor(id: number, born: number, client: net.Socket) {
    this.id = id;
    this.born = born;
    this.client = client;
    this.toServer = new Lane('toServer', this);
    this.toClient = new Lane('toClient', this);
    this.toServer.source = client;
    this.toClient.dest = client;
  }
}

interface RuleBase extends GateOwner {
  active: boolean;
  readonly born: number;
  readonly scope: Scope;
  readonly direction: FaultDirection;
}

interface DelayRule extends RuleBase {
  readonly ms: number;
}

interface StallRule extends RuleBase {
  readonly limit: number;
  readonly progress: WeakMap<Lane, { remaining: number; tripped: boolean }>;
}

interface MessageRule extends RuleBase {
  readonly handler: MessageHandler;
}

interface AcceptRule {
  active: boolean;
  readonly type: 'refuse' | 'blackhole';
}

interface Waiter {
  predicate: (stats: Stats) => boolean;
  resolve: (stats: Stats) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isLoopback(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true;
  return net.isIPv4(host) && host.startsWith('127.');
}

function checkPort(value: unknown, what: string, allowZero: boolean): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 65535) {
    throw new TypeError(`${what} must be an integer port number`);
  }
  return value;
}

function checkCount(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${what} must be a non-negative integer`);
  }
  return value;
}

function isTimerMs(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= MAX_TIMER_MS;
}

function checkMs(value: unknown, what: string): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new TypeError(`${what} must be a number of milliseconds`);
  }
  if (!isTimerMs(value)) {
    throw new RangeError(
      `${what} must be at least 0 and at most ${MAX_TIMER_MS} ms (about 24.8 days, the longest a timer can hold). Got ${value}.`,
    );
  }
  return value;
}

function checkDirection(value: unknown): FaultDirection {
  if (value !== 'toServer' && value !== 'toClient' && value !== 'both') {
    throw new TypeError('direction must be "toServer", "toClient" or "both"');
  }
  return value;
}

function checkScope(value: unknown): Scope {
  if (value !== 'all' && value !== 'new') {
    throw new TypeError('scope must be "all" or "new"');
  }
  return value;
}

function emptyDirectionStats(): DirectionStats {
  return { bytesReceived: 0, bytesForwarded: 0, messages: {} };
}

class FaultProxy implements Proxy {
  readonly host: string;
  port = 0;

  private readonly targetHost: string;
  private readonly targetPort: number;

  private server: net.Server | null = null;
  private readonly retiring = new Set<Promise<void>>();
  private chain: Promise<void> = Promise.resolve();
  private closing: Promise<void> | null = null;
  private closed = false;

  private clock = 0;
  private nextId = 1;
  private readonly conns = new Set<Conn>();
  private readonly acceptRules = new Set<AcceptRule>();
  private readonly delayRules = new Set<DelayRule>();
  private readonly stallRules = new Set<StallRule>();
  private readonly messageRules = new Set<MessageRule>();
  private readonly faults = new Set<Fault>();
  private readonly waiters = new Set<Waiter>();
  private readonly errors: Error[] = [];
  private reported = 0;

  private readonly counts = {
    connections: { accepted: 0, open: 0, blackholed: 0, dropped: 0, upstreamFailed: 0, opaque: 0 },
    toServer: emptyDirectionStats(),
    toClient: emptyDirectionStats(),
  };

  constructor(options: ProxyOptions) {
    if (options === null || typeof options !== 'object' || options.target === null || typeof options.target !== 'object') {
      throw new TypeError('createProxy needs { target: { port } }');
    }
    this.targetHost = options.target.host ?? '127.0.0.1';
    this.targetPort = checkPort(options.target.port, 'target.port', false);
    this.host = options.listen?.host ?? '127.0.0.1';
    this.port = checkPort(options.listen?.port ?? 0, 'listen.port', true);
    if (!isLoopback(this.host) && options.allowNonLoopback !== true) {
      throw new Error(
        `refusing to listen on ${this.host}: not a loopback address. Pass allowNonLoopback: true if you mean it.`,
      );
    }
  }

  start(): Promise<void> {
    return this.reconcile();
  }

  // ---- listening ---------------------------------------------------------

  private has(type: AcceptRule['type']): boolean {
    for (const rule of this.acceptRules) if (rule.active && rule.type === type) return true;
    return false;
  }

  private wantListening(): boolean {
    return !this.closed && !this.has('refuse');
  }

  /** Open or close the listening socket to match the faults. Calls run one after another. */
  private reconcile(): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.wantListening()) {
        if (this.server === null) await this.openListener();
      } else {
        this.closeListener();
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private async openListener(): Promise<void> {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => this.onConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => this.report(new Error(`the listening socket failed: ${error.message}`)));
    const address = server.address();
    if (address !== null && typeof address === 'object') this.port = address.port;
    this.server = server;
    // A fault or close() may have arrived while the port was opening.
    if (!this.wantListening()) this.closeListener();
  }

  private closeListener(): void {
    const server = this.server;
    if (server === null) return;
    this.server = null;
    const done = new Promise<void>((resolve) => server.close(() => resolve()));
    this.retiring.add(done);
    void done.then(() => this.retiring.delete(done));
  }

  // ---- connections -------------------------------------------------------

  private onConnection(client: net.Socket): void {
    client.on('error', () => {});
    // A connection that slipped in while the port was closing is reset, like the ones after it are refused.
    if (this.closed || this.has('refuse')) {
      client.resetAndDestroy();
      return;
    }

    client.setNoDelay(true);
    const conn = new Conn(this.nextId++, this.clock++, client);

    this.conns.add(conn);
    this.counts.connections.accepted += 1;
    this.counts.connections.open += 1;

    client.on('close', (hadError) => this.socketGone(conn, conn.toServer, hadError));
    client.on('data', (chunk: Buffer) => {
      if (conn.upstream !== null) {
        this.ingest(conn.toServer, chunk);
        return;
      }
      // Blackholed: keep a bounded amount, then stop reading.
      conn.pending.push(chunk);
      conn.pendingBytes += chunk.length;
      if (conn.pendingBytes > BLACKHOLE_BUFFER_BYTES) client.pause();
    });
    client.on('end', () => {
      if (conn.upstream !== null) this.ingestEnd(conn.toServer);
      else this.destroyConn(conn);
    });

    if (this.has('blackhole')) this.counts.connections.blackholed += 1;
    else this.bridge(conn);
    this.notify();
  }

  /** Connect a client through to the target. */
  private bridge(conn: Conn): void {
    if (conn.closed || conn.upstream !== null) return;
    const upstream = net.connect({ host: this.targetHost, port: this.targetPort, allowHalfOpen: true });
    upstream.setNoDelay(true);
    conn.upstream = upstream;
    conn.toServer.dest = upstream;
    conn.toClient.source = upstream;

    upstream.on('connect', () => {
      conn.connected = true;
      this.pump(conn.toServer);
    });
    upstream.on('error', () => {
      if (!conn.connected && !conn.closed) this.counts.connections.upstreamFailed += 1;
    });
    upstream.on('close', (hadError) => this.socketGone(conn, conn.toClient, hadError));
    upstream.on('data', (chunk: Buffer) => this.ingest(conn.toClient, chunk));
    upstream.on('end', () => this.ingestEnd(conn.toClient));

    if (conn.pendingBytes > 0) {
      const pending = Buffer.concat(conn.pending);
      conn.pending = [];
      conn.pendingBytes = 0;
      this.ingest(conn.toServer, pending);
    }
    if (!conn.closed && !conn.toServer.paused) conn.client.resume();
  }

  /**
   * One of the two sockets has closed. `fed` is the lane that socket was the
   * source of. If the socket finished sending before it went, whatever it
   * sent is still owed to the other side: keep the connection until that lane
   * is written out. Otherwise the connection is over.
   */
  private socketGone(conn: Conn, fed: Lane, hadError: boolean): void {
    if (conn.closed) return;
    const dest = fed.dest;
    const complete = fed.ended || !hadError;
    if (!complete || fed.sealed || dest === null || dest.destroyed) {
      this.destroyConn(conn);
      return;
    }
    // Nothing more can be written to the socket that is gone.
    const other = fed === conn.toServer ? conn.toClient : conn.toServer;
    other.sealed = true;
    other.clear();
    fed.sourceGone = true;
    this.pump(fed);
  }

  private destroyConn(conn: Conn, options: { reset?: boolean; counted?: boolean } = {}): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.toServer.clear();
    conn.toClient.clear();
    if (options.reset === true) conn.client.resetAndDestroy();
    else conn.client.destroy();
    conn.upstream?.destroy();
    this.conns.delete(conn);
    this.counts.connections.open -= 1;
    if (options.counted === true) this.counts.connections.dropped += 1;
    this.notify();
  }

  // ---- data path ---------------------------------------------------------

  private applies(rule: RuleBase, conn: Conn, direction?: Direction): boolean {
    if (!rule.active) return false;
    if (direction !== undefined && rule.direction !== 'both' && rule.direction !== direction) return false;
    if (rule.scope === 'new') return conn.born > rule.born;
    return true;
  }

  /** Is an onMessage fault on for this connection? */
  private hasMessageRule(conn: Conn): boolean {
    for (const rule of this.messageRules) if (this.applies(rule, conn)) return true;
    return false;
  }

  private ingest(lane: Lane, chunk: Buffer): void {
    const conn = lane.conn;
    if (conn.closed) return;
    this.counts[lane.direction].bytesReceived += chunk.length;
    this.route(lane, conn.framing.push(lane.direction, chunk));
  }

  private ingestEnd(lane: Lane): void {
    const conn = lane.conn;
    if (conn.closed) return;
    lane.ended = true;
    this.route(lane, conn.framing.end(lane.direction));
    if (conn.closed || lane.sealed) return;
    lane.queue.push({ kind: 'end' });
    this.pump(lane);
  }

  private route(lane: Lane, segments: Segment[]): void {
    const conn = lane.conn;

    if (conn.framing.opaque !== null && !conn.opaqueCounted) {
      conn.opaqueCounted = true;
      this.counts.connections.opaque += 1;
      if (this.hasMessageRule(conn)) {
        this.report(
          new Error(
            `connection ${conn.id}: the stream is opaque (${conn.framing.opaque}) so onMessage cannot see messages. ` +
              'The connection was destroyed. Turn TLS off for this test (sslmode=disable) or use only byte-level faults.',
          ),
        );
        this.destroyConn(conn);
        return;
      }
    }

    let delayMs = 0;
    for (const rule of this.delayRules) if (this.applies(rule, conn, lane.direction)) delayMs += rule.ms;
    if (delayMs > 0 && segments.length > 0) this.pushGate(lane, null, Math.min(delayMs, MAX_TIMER_MS));

    let other = false;
    for (const segment of segments) {
      if (conn.closed) return;
      const target = segment.direction === 'toServer' ? conn.toServer : conn.toClient;
      if (target !== lane) other = true;
      this.accept(target, segment);
    }
    if (conn.closed) return;
    this.pump(lane);
    if (other) this.pump(lane === conn.toServer ? conn.toClient : conn.toServer);
  }

  private count(direction: Direction, name: string): MessageCount {
    const table = this.counts[direction].messages;
    let entry = table[name];
    if (entry === undefined) {
      entry = { seen: 0, forwarded: 0, dropped: 0 };
      table[name] = entry;
    }
    return entry;
  }

  /** Decide what happens to one segment and queue what should be forwarded. */
  private accept(lane: Lane, segment: Segment): void {
    if (lane.sealed) return;
    const message = segment.message;

    if (message !== null && segment.head) {
      this.count(lane.direction, message.name).seen += 1;
      lane.discarding = false;
      lane.closeAfter = false;

      const { action, rule } = this.decide(lane, message);
      // The handler may have dropped this connection or closed the proxy.
      if (lane.conn.closed) return;
      if (action === 'drop') {
        lane.discarding = true;
        this.count(lane.direction, message.name).dropped += 1;
      } else if (action === 'hold') {
        this.pushGate(lane, rule, null);
      } else if (action === 'close') {
        this.pushCut(lane);
        return;
      } else if (action === 'closeAfter') {
        lane.closeAfter = true;
      } else if (action !== 'pass') {
        this.pushGate(lane, null, action.delayMs);
      }
    }

    if (message !== null && lane.discarding) return;
    this.enqueue(lane, segment.bytes, message !== null && segment.tail ? message : null);
    if (message !== null && segment.tail && lane.closeAfter) this.pushCut(lane);
  }

  /** Everything queued so far in this direction is still delivered, in order. Then the connection is destroyed. */
  private pushCut(lane: Lane): void {
    lane.sealed = true;
    lane.queue.push({ kind: 'cut' });
  }

  private decide(lane: Lane, message: MessageInfo): { action: Action; rule: MessageRule | null } {
    // A copy: a handler that adds or removes handlers does not change who sees this message.
    for (const rule of [...this.messageRules]) {
      if (!this.applies(rule, lane.conn, lane.direction)) continue;
      const info: ProxyMessage = {
        connection: lane.conn.id,
        direction: message.direction,
        kind: message.kind,
        type: message.type,
        name: message.name,
        length: message.length,
        seq: message.seq,
      };
      let action: unknown;
      try {
        action = rule.handler(info);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.report(new Error(`an onMessage handler threw on ${message.name}: ${reason}. This handler was skipped.`));
        continue;
      }
      if (action === 'pass') continue;
      if (action === 'drop' || action === 'hold' || action === 'close' || action === 'closeAfter') {
        return { action, rule };
      }
      if (action !== null && typeof action === 'object') {
        const delayMs = (action as { delayMs?: unknown }).delayMs;
        if (isTimerMs(delayMs)) return { action: { delayMs }, rule };
      }
      this.report(
        new Error(
          `an onMessage handler returned an unknown action on ${message.name}. This handler was skipped. ` +
            `Actions are "pass", "drop", "hold", "close", "closeAfter" and { delayMs } from 0 to ${MAX_TIMER_MS}.`,
        ),
      );
    }
    return { action: 'pass', rule: null };
  }

  private progress(rule: StallRule, lane: Lane): { remaining: number; tripped: boolean } {
    let progress = rule.progress.get(lane);
    if (progress === undefined) {
      progress = { remaining: rule.limit, tripped: false };
      rule.progress.set(lane, progress);
    }
    return progress;
  }

  /** Queue bytes, cutting them where a stallAfter limit falls. */
  private enqueue(lane: Lane, bytes: Buffer, completes: MessageInfo | null): void {
    let rest = bytes;
    for (;;) {
      const live: { rule: StallRule; progress: { remaining: number; tripped: boolean } }[] = [];
      let cut = rest.length;
      for (const rule of this.stallRules) {
        if (!this.applies(rule, lane.conn, lane.direction)) continue;
        const progress = this.progress(rule, lane);
        if (progress.tripped) continue;
        live.push({ rule, progress });
        if (progress.remaining < cut) cut = progress.remaining;
      }
      for (const entry of live) entry.progress.remaining -= cut;

      if (cut === rest.length) {
        if (rest.length > 0) this.pushData(lane, rest, completes);
        return;
      }
      if (cut > 0) this.pushData(lane, rest.subarray(0, cut), null);
      for (const entry of live) {
        if (entry.progress.remaining === 0) {
          entry.progress.tripped = true;
          this.pushGate(lane, entry.rule, null);
        }
      }
      rest = rest.subarray(cut);
    }
  }

  private pushData(lane: Lane, bytes: Buffer, completes: MessageInfo | null): void {
    lane.queue.push({ kind: 'data', bytes, message: completes });
    lane.queuedBytes += bytes.length;
  }

  /** Block the lane behind a gate. With ms the gate opens by itself. With an owner it opens on release() or off(). */
  private pushGate(lane: Lane, owner: GateOwner | null, ms: number | null): void {
    // Never arm a timer for a connection that is already gone: nothing would clear it.
    if (lane.conn.closed) return;
    const gate: Gate = { open: false, timer: null, owner, lane };
    if (ms !== null) {
      gate.timer = setTimeout(() => {
        gate.timer = null;
        gate.open = true;
        this.pump(lane);
      }, ms);
    }
    owner?.gates.add(gate);
    lane.queue.push({ kind: 'gate', gate });
  }

  private openGates(owner: GateOwner): number {
    const gates = [...owner.gates];
    owner.gates.clear();
    for (const gate of gates) {
      gate.open = true;
      this.pump(gate.lane);
    }
    return gates.length;
  }

  /** Write queued bytes to the other side until a closed gate or a full socket. */
  private pump(lane: Lane): void {
    const conn = lane.conn;
    const dest = lane.dest;
    if (conn.closed || dest === null || lane.finishing) return;
    // Bytes for the target wait until the target is reachable, so "forwarded" never counts bytes that went nowhere.
    if (lane === conn.toServer && !conn.connected) {
      // What waits here is bounded like everything else: past the limit the proxy stops reading from the client.
      this.throttle(lane);
      this.notify();
      return;
    }

    while (lane.queue.length > 0 && !lane.waitingDrain) {
      const item = lane.queue[0] as Item;
      if (item.kind === 'gate') {
        if (!item.gate.open) break;
        lane.queue.shift();
        continue;
      }
      lane.queue.shift();
      if (item.kind === 'end') {
        dest.end();
        continue;
      }
      if (item.kind === 'cut') {
        // end() flushes what was written before it, in order. Then both sockets go.
        lane.finishing = true;
        dest.end(() => this.destroyConn(conn, { counted: true }));
        return;
      }

      lane.queuedBytes -= item.bytes.length;
      this.counts[lane.direction].bytesForwarded += item.bytes.length;
      if (item.message !== null) this.count(lane.direction, item.message.name).forwarded += 1;

      if (!dest.write(item.bytes)) {
        lane.waitingDrain = true;
        dest.once('drain', () => {
          lane.waitingDrain = false;
          this.pump(lane);
        });
      }
    }

    if (lane.sourceGone && lane.queue.length === 0 && !lane.waitingDrain) {
      // The sender is gone and everything it sent has been written. Flush, then let go.
      lane.finishing = true;
      dest.end(() => this.destroyConn(conn));
      this.notify();
      return;
    }

    this.throttle(lane);
    this.notify();
  }

  /** Backpressure: stop reading from the sender while too much is waiting, and start again when it is not. */
  private throttle(lane: Lane): void {
    const shouldPause = lane.waitingDrain || lane.queuedBytes > HIGH_WATER_BYTES;
    if (shouldPause !== lane.paused) {
      lane.paused = shouldPause;
      if (shouldPause) lane.source?.pause();
      else lane.source?.resume();
    }
  }

  // ---- faults ------------------------------------------------------------

  private track<T extends Fault>(fault: T): T {
    this.faults.add(fault);
    return fault;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('the proxy is closed');
  }

  private acceptFault(type: AcceptRule['type']): Fault {
    this.assertOpen();
    const rule: AcceptRule = { active: true, type };
    this.acceptRules.add(rule);
    if (type === 'refuse') {
      // Close the port now, so the very next connect is refused.
      this.closeListener();
      void this.reconcile().catch(() => {});
    }
    const fault: Fault = {
      get active() {
        return rule.active;
      },
      off: async () => {
        if (!rule.active) return;
        rule.active = false;
        this.acceptRules.delete(rule);
        this.faults.delete(fault);
        if (type === 'blackhole') {
          // The held connections go through, unless another blackhole is still on.
          if (this.has('blackhole')) return;
          for (const conn of [...this.conns]) if (conn.upstream === null) this.bridge(conn);
          return;
        }
        if (!this.closed) await this.reconcile();
      },
    };
    return this.track(fault);
  }

  refuse(): Fault {
    return this.acceptFault('refuse');
  }

  blackhole(): Fault {
    return this.acceptFault('blackhole');
  }

  drop(options: { reset?: boolean } = {}): number {
    const conns = [...this.conns];
    for (const conn of conns) this.destroyConn(conn, { reset: options.reset === true, counted: true });
    return conns.length;
  }

  private ruleBase(direction: FaultDirection, scope: Scope): RuleBase {
    return { active: true, born: this.clock++, scope, direction, gates: new Set() };
  }

  private ruleFault<R extends RuleBase>(rule: R, set: Set<R>): MessageFault {
    set.add(rule);
    const fault: MessageFault = {
      get active() {
        return rule.active;
      },
      release: () => this.openGates(rule),
      off: async () => {
        if (!rule.active) return;
        rule.active = false;
        set.delete(rule);
        this.faults.delete(fault);
        this.openGates(rule);
      },
    };
    return this.track(fault);
  }

  delay(options: { ms: number; direction?: FaultDirection; scope?: Scope }): Fault {
    this.assertOpen();
    const ms = checkMs(options?.ms, 'ms');
    const direction = checkDirection(options.direction ?? 'both');
    const scope = checkScope(options.scope ?? 'all');
    const rule: DelayRule = { ...this.ruleBase(direction, scope), ms };
    return this.ruleFault(rule, this.delayRules);
  }

  stallAfter(options: { bytes: number; direction?: FaultDirection; scope?: Scope }): Fault {
    this.assertOpen();
    const limit = checkCount(options?.bytes, 'bytes');
    const direction = checkDirection(options.direction ?? 'both');
    const scope = checkScope(options.scope ?? 'all');
    const rule: StallRule = { ...this.ruleBase(direction, scope), limit, progress: new WeakMap() };
    return this.ruleFault(rule, this.stallRules);
  }

  onMessage(direction: FaultDirection, handler: MessageHandler, options: { scope?: Scope } = {}): MessageFault {
    this.assertOpen();
    checkDirection(direction);
    if (typeof handler !== 'function') throw new TypeError('onMessage needs a handler function');
    const scope = checkScope(options.scope ?? 'all');
    // A handler cannot cover a connection that has no message boundaries. Say so now.
    if (scope === 'all') {
      for (const conn of this.conns) {
        if (conn.framing.opaque === null) continue;
        throw new Error(
          `onMessage cannot cover connection ${conn.id}: its stream is opaque (${conn.framing.opaque}). ` +
            'Use scope: "new", or drop() the connection first.',
        );
      }
    }
    const rule: MessageRule = { ...this.ruleBase(direction, scope), handler };
    return this.ruleFault(rule, this.messageRules);
  }

  async allow(): Promise<void> {
    await Promise.all([...this.faults].map((fault) => fault.off()));
  }

  // ---- observation -------------------------------------------------------

  stats(): Stats {
    const copy = (direction: DirectionStats): DirectionStats => {
      const messages: Record<string, MessageCount> = {};
      for (const [name, entry] of Object.entries(direction.messages)) messages[name] = { ...entry };
      return { bytesReceived: direction.bytesReceived, bytesForwarded: direction.bytesForwarded, messages };
    };
    return {
      connections: { ...this.counts.connections },
      toServer: copy(this.counts.toServer),
      toClient: copy(this.counts.toClient),
      errors: this.errors.map((error) => error.message),
    };
  }

  waitFor(predicate: (stats: Stats) => boolean, options: { timeoutMs?: number } = {}): Promise<Stats> {
    return new Promise<Stats>((resolve, reject) => {
      const timeoutMs = checkMs(options.timeoutMs ?? 5000, 'timeoutMs');
      if (this.closed) {
        reject(new Error('the proxy is closed'));
        return;
      }
      const first = this.stats();
      if (predicate(first)) {
        resolve(first);
        return;
      }
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`waitFor timed out after ${timeoutMs} ms. Stats: ${JSON.stringify(this.stats())}`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  private settle(waiter: Waiter): void {
    this.waiters.delete(waiter);
    clearTimeout(waiter.timer);
  }

  private notify(): void {
    if (this.waiters.size === 0) return;
    const stats = this.stats();
    for (const waiter of [...this.waiters]) {
      let done: boolean;
      try {
        done = waiter.predicate(stats);
      } catch (error) {
        this.settle(waiter);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      if (!done) continue;
      this.settle(waiter);
      waiter.resolve(stats);
    }
  }

  /** Record that something went wrong. Whoever is waiting hears about it now, and close() will reject. */
  private report(error: Error): void {
    this.reported += 1;
    if (this.errors.length < MAX_ERRORS_KEPT) this.errors.push(error);
    for (const waiter of [...this.waiters]) {
      this.settle(waiter);
      waiter.reject(error);
    }
  }

  // ---- shutdown ----------------------------------------------------------

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    for (const rule of this.acceptRules) rule.active = false;
    for (const set of [this.delayRules, this.stallRules, this.messageRules]) {
      for (const rule of set) {
        rule.active = false;
        rule.gates.clear();
      }
      set.clear();
    }
    this.acceptRules.clear();
    this.faults.clear();

    this.closeListener();
    for (const conn of [...this.conns]) this.destroyConn(conn);
    for (const waiter of [...this.waiters]) {
      this.settle(waiter);
      waiter.reject(new Error('the proxy is closed'));
    }

    // A port that was reopening when close() was called gets closed here.
    await this.reconcile().catch(() => {});
    await Promise.all([...this.retiring]);

    if (this.reported > 0) {
      const lines = this.errors.map((error) => `- ${error.message}`).join('\n');
      const more = this.reported > this.errors.length ? `\n(first ${this.errors.length} shown)` : '';
      throw new Error(`${this.reported} error(s) were recorded while the proxy was open:\n${lines}${more}`);
    }
  }
}

/**
 * Start a proxy in front of a PostgreSQL server. Point the client under test
 * at proxy.port, then turn faults on and off from the test.
 */
export async function createProxy(options: ProxyOptions): Promise<Proxy> {
  const proxy = new FaultProxy(options);
  await proxy.start();
  return proxy;
}
