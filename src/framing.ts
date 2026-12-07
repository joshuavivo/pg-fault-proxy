// Framing only. This module finds where PostgreSQL wire messages start and end.
// It never looks inside a message body and it keeps no body bytes.

export type Direction = 'toServer' | 'toClient';

export type MessageKind =
  | 'startup'
  | 'ssl-request'
  | 'gssenc-request'
  | 'cancel-request'
  | 'negotiation-reply'
  | 'message';

export type OpaqueReason = 'tls' | 'gssenc' | 'unframed';

export interface MessageInfo {
  readonly direction: Direction;
  readonly kind: MessageKind;
  /** The one-character type byte. Null for the untyped packets a client sends first. */
  readonly type: string | null;
  /** Protocol name of the message, for example "Query" or "DataRow". "Unknown" if the type byte is not in the table. */
  readonly name: string;
  /** Total bytes on the wire, including the type byte and the length field. */
  readonly length: number;
  /** Position of this message in its direction on this connection, from 0. */
  readonly seq: number;
}

/**
 * A run of bytes that belongs to one message, or to no message when the
 * stream is opaque. A message larger than one chunk arrives as several
 * segments: the first has head=true, the last has tail=true.
 */
export interface Segment {
  readonly direction: Direction;
  readonly message: MessageInfo | null;
  readonly head: boolean;
  readonly tail: boolean;
  readonly bytes: Buffer;
}

const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;

/** PostgreSQL rejects startup packets longer than this (MAX_STARTUP_PACKET_LENGTH). */
export const MAX_STARTUP_LENGTH = 10000;
/** PostgreSQL rejects messages whose length field is larger than this (1 GB - 1). */
export const MAX_MESSAGE_LENGTH = 0x3fffffff;
/** Bytes a client may send between an SSLRequest and its answer before framing gives up. */
export const MAX_PARKED_BYTES = 64 * 1024;

const FRONTEND_NAMES: Readonly<Record<string, string>> = {
  B: 'Bind',
  C: 'Close',
  d: 'CopyData',
  c: 'CopyDone',
  f: 'CopyFail',
  D: 'Describe',
  E: 'Execute',
  H: 'Flush',
  F: 'FunctionCall',
  P: 'Parse',
  p: 'PasswordMessage',
  Q: 'Query',
  S: 'Sync',
  X: 'Terminate',
};

const BACKEND_NAMES: Readonly<Record<string, string>> = {
  R: 'Authentication',
  K: 'BackendKeyData',
  '2': 'BindComplete',
  '3': 'CloseComplete',
  C: 'CommandComplete',
  d: 'CopyData',
  c: 'CopyDone',
  G: 'CopyInResponse',
  H: 'CopyOutResponse',
  W: 'CopyBothResponse',
  D: 'DataRow',
  I: 'EmptyQueryResponse',
  E: 'ErrorResponse',
  V: 'FunctionCallResponse',
  v: 'NegotiateProtocolVersion',
  n: 'NoData',
  N: 'NoticeResponse',
  A: 'NotificationResponse',
  t: 'ParameterDescription',
  S: 'ParameterStatus',
  '1': 'ParseComplete',
  s: 'PortalSuspended',
  Z: 'ReadyForQuery',
  T: 'RowDescription',
};

export function messageName(direction: Direction, type: string): string {
  const table = direction === 'toServer' ? FRONTEND_NAMES : BACKEND_NAMES;
  return table[type] ?? 'Unknown';
}

type Mode =
  /** Client side, before the startup packet: 4-byte length, 4-byte code. */
  | 'startup'
  /** Client side, after an SSLRequest or GSSENCRequest, until the server answers. */
  | 'parked'
  /** Server side: the next byte is the one-byte answer to SSLRequest or GSSENCRequest. */
  | 'reply'
  /** Either side: 1-byte type, 4-byte length, body. */
  | 'messages';

interface Lane {
  readonly direction: Direction;
  mode: Mode;
  /** Header bytes carried over from earlier chunks. At most 7 bytes. */
  carry: Buffer;
  /** Body bytes of the current message that have not arrived yet. */
  remaining: number;
  current: MessageInfo | null;
  seq: number;
  parked: Buffer[];
  parkedBytes: number;
}

function newLane(direction: Direction, mode: Mode): Lane {
  return {
    direction,
    mode,
    carry: Buffer.alloc(0),
    remaining: 0,
    current: null,
    seq: 0,
    parked: [],
    parkedBytes: 0,
  };
}

/**
 * Framing state for one client connection, both directions.
 *
 * Feed it every chunk in arrival order with push(). It returns the same
 * bytes, in the same order, cut into segments. Bytes are never dropped,
 * changed or reordered within a direction. The only bytes it keeps between
 * calls are an incomplete header (at most 7 bytes) and whatever a client
 * sends between an SSLRequest and the server's answer.
 */
export class Framing {
  /** Null while the stream is framed. Set once, never cleared. */
  opaque: OpaqueReason | null = null;

  private readonly toServer = newLane('toServer', 'startup');
  private readonly toClient = newLane('toClient', 'messages');
  private negotiating: 'ssl' | 'gssenc' | null = null;

  push(direction: Direction, chunk: Buffer): Segment[] {
    const out: Segment[] = [];
    if (chunk.length === 0) return out;
    this.consume(direction === 'toServer' ? this.toServer : this.toClient, chunk, out);
    return out;
  }

  /**
   * The sender of this direction has finished. Returns any bytes still kept
   * for it (an incomplete header, or parked bytes) so they can be forwarded
   * before the end of the stream.
   */
  end(direction: Direction): Segment[] {
    const out: Segment[] = [];
    const lane = direction === 'toServer' ? this.toServer : this.toClient;
    if (lane.carry.length > 0) {
      out.push(opaqueSegment(direction, lane.carry));
      lane.carry = Buffer.alloc(0);
    }
    if (direction === 'toServer') this.flushParked(out);
    return out;
  }

  private consume(lane: Lane, chunk: Buffer, out: Segment[]): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.opaque !== null) {
        out.push(opaqueSegment(lane.direction, chunk.subarray(offset)));
        return;
      }

      if (lane.remaining > 0) {
        const take = Math.min(lane.remaining, chunk.length - offset);
        lane.remaining -= take;
        out.push({
          direction: lane.direction,
          message: lane.current,
          head: false,
          tail: lane.remaining === 0,
          bytes: chunk.subarray(offset, offset + take),
        });
        offset += take;
        continue;
      }

      if (lane.mode === 'parked') {
        const rest = chunk.subarray(offset);
        lane.parked.push(rest);
        lane.parkedBytes += rest.length;
        if (lane.parkedBytes > MAX_PARKED_BYTES) this.goOpaque('unframed', out);
        return;
      }

      if (lane.mode === 'reply') {
        offset = this.consumeReply(lane, chunk, offset, out);
        continue;
      }

      // Collect a full header. It may straddle chunks.
      const need = lane.mode === 'startup' ? 8 : 5;
      const have = lane.carry.length;
      const take = Math.min(need - have, chunk.length - offset);
      if (have + take < need) {
        lane.carry = Buffer.concat([lane.carry, chunk.subarray(offset, offset + take)]);
        return;
      }
      const headerStart = offset;
      const header =
        have === 0 ? chunk.subarray(offset, offset + need) : Buffer.concat([lane.carry, chunk.subarray(offset, offset + take)]);
      offset += take;

      const parsed = lane.mode === 'startup' ? this.parseStartup(lane, header) : parseTyped(lane, header);
      if (typeof parsed === 'string') {
        // Not a frame we know. Hand back the header bytes untouched and stop framing.
        lane.carry = Buffer.alloc(0);
        this.opaque = parsed;
        out.push(opaqueSegment(lane.direction, header));
        this.flushParked(out);
        continue;
      }

      const bodyTotal = parsed.length - need;
      const bodyNow = Math.min(bodyTotal, chunk.length - offset);
      const bytes =
        have === 0
          ? chunk.subarray(headerStart, offset + bodyNow)
          : Buffer.concat([header, chunk.subarray(offset, offset + bodyNow)]);
      offset += bodyNow;
      lane.carry = Buffer.alloc(0);
      lane.current = parsed;
      lane.remaining = bodyTotal - bodyNow;
      lane.seq += 1;
      out.push({ direction: lane.direction, message: parsed, head: true, tail: lane.remaining === 0, bytes });

      if (parsed.kind === 'ssl-request' || parsed.kind === 'gssenc-request') {
        this.negotiating = parsed.kind === 'ssl-request' ? 'ssl' : 'gssenc';
        lane.mode = 'parked';
        this.toClient.mode = 'reply';
      } else if (lane.mode === 'startup') {
        lane.mode = 'messages';
      }
    }
  }

  /** Server side, one byte: the answer to SSLRequest or GSSENCRequest. */
  private consumeReply(lane: Lane, chunk: Buffer, offset: number, out: Segment[]): number {
    const byte = chunk[offset] as number;
    const char = String.fromCharCode(byte);
    const asked = this.negotiating;
    const accept = asked === 'ssl' ? 'S' : 'G';
    this.negotiating = null;
    lane.mode = 'messages';

    if (char === 'E') {
      // A server too old to know the request answers with an ErrorResponse.
      // Leave the byte where it is. It is the type byte of that message.
      this.toServer.mode = 'startup';
      this.unpark(out);
      return offset;
    }

    if (char !== accept && char !== 'N') {
      this.goOpaque('unframed', out, lane, chunk.subarray(offset));
      return chunk.length;
    }

    const message: MessageInfo = {
      direction: lane.direction,
      kind: 'negotiation-reply',
      type: char,
      name: asked === 'ssl' ? 'SSLResponse' : 'GSSENCResponse',
      length: 1,
      seq: lane.seq,
    };
    lane.seq += 1;
    out.push({ direction: lane.direction, message, head: true, tail: true, bytes: chunk.subarray(offset, offset + 1) });

    if (char === 'N') {
      // Refused. The client carries on in the clear with a new startup packet.
      this.toServer.mode = 'startup';
      this.unpark(out);
    } else {
      // Accepted. Every byte after this one is encrypted.
      this.opaque = asked === 'ssl' ? 'tls' : 'gssenc';
      this.flushParked(out);
    }
    return offset + 1;
  }

  private parseStartup(lane: Lane, header: Buffer): MessageInfo | OpaqueReason {
    // A TLS handshake record with no SSLRequest in front (direct TLS, PostgreSQL 17 and later).
    if (lane.seq === 0 && header[0] === 0x16 && header[1] === 0x03) return 'tls';

    const length = header.readUInt32BE(0);
    const code = header.readUInt32BE(4);
    if (length < 8 || length > MAX_STARTUP_LENGTH) return 'unframed';

    let kind: MessageKind;
    let name: string;
    if (code === SSL_REQUEST) {
      if (length !== 8) return 'unframed';
      kind = 'ssl-request';
      name = 'SSLRequest';
    } else if (code === GSSENC_REQUEST) {
      if (length !== 8) return 'unframed';
      kind = 'gssenc-request';
      name = 'GSSENCRequest';
    } else if (code === CANCEL_REQUEST) {
      if (length < 16) return 'unframed';
      kind = 'cancel-request';
      name = 'CancelRequest';
    } else if (code >>> 16 === 3) {
      kind = 'startup';
      name = 'StartupMessage';
    } else {
      return 'unframed';
    }
    return { direction: lane.direction, kind, type: null, name, length, seq: lane.seq };
  }

  private goOpaque(reason: OpaqueReason, out: Segment[], lane?: Lane, rest?: Buffer): void {
    this.opaque = reason;
    if (lane !== undefined && rest !== undefined && rest.length > 0) out.push(opaqueSegment(lane.direction, rest));
    this.flushParked(out);
  }

  /** Release parked client bytes as opaque bytes. */
  private flushParked(out: Segment[]): void {
    const lane = this.toServer;
    if (lane.parkedBytes === 0) return;
    const parked = Buffer.concat(lane.parked);
    lane.parked = [];
    lane.parkedBytes = 0;
    out.push(opaqueSegment('toServer', parked));
  }

  /** Release parked client bytes back into the framer. */
  private unpark(out: Segment[]): void {
    const lane = this.toServer;
    if (lane.parkedBytes === 0) return;
    const parked = Buffer.concat(lane.parked);
    lane.parked = [];
    lane.parkedBytes = 0;
    this.consume(lane, parked, out);
  }
}

function parseTyped(lane: Lane, header: Buffer): MessageInfo | OpaqueReason {
  const length = header.readUInt32BE(1);
  if (length < 4 || length > MAX_MESSAGE_LENGTH) return 'unframed';
  const type = String.fromCharCode(header[0] as number);
  return {
    direction: lane.direction,
    kind: 'message',
    type,
    name: messageName(lane.direction, type),
    length: length + 1,
    seq: lane.seq,
  };
}

function opaqueSegment(direction: Direction, bytes: Buffer): Segment {
  return { direction, message: null, head: false, tail: false, bytes };
}
