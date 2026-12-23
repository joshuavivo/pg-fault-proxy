// A worker thread that listens with a tiny backlog and can be told to stop
// accepting for a while. While it is blocked, the kernel's queue of finished
// handshakes fills up and further connects to its port stay pending. (macOS 27.2.1 resets them
// instead, and the test then skips itself.) That is the only way to get a slow-to-accept target on loopback.
//
// Messages in:  { block: Int32Array }  block this thread until the array's first element is set to 1
// Messages out: { port }               once, when listening
//               { blocking: true }     just before blocking
//               { bytes, sha256 }      for each connection that sent data and ended
import net from 'node:net';
import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';

if (parentPort === null) throw new Error('run this file as a worker thread');
const port = parentPort;

const sockets = new Set<net.Socket>();
const server = net.createServer((socket) => {
  const hash = createHash('sha256');
  let bytes = 0;
  sockets.add(socket);
  socket.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    bytes += chunk.length;
  });
  socket.on('end', () => {
    if (bytes > 0) port.postMessage({ bytes, sha256: hash.digest('hex') });
  });
  socket.on('error', () => {});
  socket.on('close', () => sockets.delete(socket));
});

server.listen({ port: 0, host: '127.0.0.1', backlog: 1 }, () => {
  port.postMessage({ port: (server.address() as net.AddressInfo).port });
});

port.on('message', (message: { block?: Int32Array; stop?: boolean }) => {
  if (message.block !== undefined) {
    port.postMessage({ blocking: true });
    Atomics.wait(message.block, 0, 0, 20_000);
  }
  if (message.stop === true) {
    for (const socket of sockets) socket.destroy();
    server.close(() => port.close());
  }
});
