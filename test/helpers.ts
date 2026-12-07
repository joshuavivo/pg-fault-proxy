import net from 'node:net';
import { once } from 'node:events';

// ---- wire builders: just enough bytes to look like the protocol -----------

export function typed(type: string, body: Buffer | string = Buffer.alloc(0)): Buffer {
  const payload = typeof body === 'string' ? Buffer.from(body) : body;
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeUInt32BE(payload.length + 4, 1);
  return Buffer.concat([head, payload]);
}

export function startup(parameters = 'user\0postgres\0database\0postgres\0\0'): Buffer {
  const body = Buffer.from(parameters);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.writeUInt32BE(196608, 4);
  return Buffer.concat([head, body]);
}

function request(code: number, extra = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + extra.length, 0);
  head.writeUInt32BE(code, 4);
  return Buffer.concat([head, extra]);
}

export const sslRequest = (): Buffer => request(80877103);
export const gssencRequest = (): Buffer => request(80877104);
export const cancelRequest = (): Buffer => request(80877102, Buffer.from([0, 0, 0, 1, 0, 0, 0, 2]));
export const query = (sql: string): Buffer => typed('Q', sql + '\0');

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until check() is true. Fails with a clear message instead of hanging. */
export async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await sleep(5);
  }
}

// ---- a stand-in server that records what reaches it ------------------------

export interface Upstream {
  readonly port: number;
  /** One entry per accepted connection, in accept order. */
  readonly peers: Peer[];
  close(): Promise<void>;
}

export interface Peer {
  readonly socket: net.Socket;
  /** Everything received so far. */
  received(): Buffer;
  ended: boolean;
  closed: boolean;
  /** The last socket error, if any. */
  error: NodeJS.ErrnoException | null;
}

export async function startUpstream(onPeer?: (peer: Peer) => void): Promise<Upstream> {
  const peers: Peer[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    const chunks: Buffer[] = [];
    const peer: Peer = { socket, received: () => Buffer.concat(chunks), ended: false, closed: false, error: null };
    sockets.add(socket);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => {
      peer.ended = true;
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      peer.error = error;
    });
    socket.on('close', () => {
      peer.closed = true;
      sockets.delete(socket);
    });
    peers.push(peer);
    onPeer?.(peer);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as net.AddressInfo;
  return {
    port: address.port,
    peers,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

// ---- a raw client -----------------------------------------------------------

export interface RawClient {
  readonly socket: net.Socket;
  received(): Buffer;
  ended: boolean;
  closed: boolean;
  error: NodeJS.ErrnoException | null;
}

/** Connect and resolve once connected. Rejects with the connect error. */
export async function connect(port: number): Promise<RawClient> {
  const socket = net.connect({ host: '127.0.0.1', port });
  const chunks: Buffer[] = [];
  const client: RawClient = { socket, received: () => Buffer.concat(chunks), ended: false, closed: false, error: null };
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('end', () => {
    client.ended = true;
  });
  socket.on('close', () => {
    client.closed = true;
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.on('error', (error: NodeJS.ErrnoException) => {
    client.error = error;
  });
  return client;
}
