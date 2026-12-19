// Starts a proxy in front of a PostgreSQL server and cuts one connection at a chosen message.
// Usage: node control.mjs <server port> <direction> <message name> <nth>
// Prints {"port":N} when the proxy is listening, then {"fired":true} when the cut has happened.
// It runs until its stdin closes.
import { createProxy } from 'pg-fault-proxy';

const [serverPort, direction, name, nth] = process.argv.slice(2);
const proxy = await createProxy({ target: { host: process.env.PGHOST || '127.0.0.1', port: Number(serverPort) } });

let seen = 0;
proxy.onMessage(direction, (m) => {
  if (m.name !== name) return 'pass';
  seen += 1;
  if (seen !== Number(nth)) return 'pass';
  console.log(JSON.stringify({ fired: true }));
  return 'close';
});

console.log(JSON.stringify({ port: proxy.port }));
process.stdin.resume();
process.stdin.on('close', () => proxy.close().then(() => process.exit(0), () => process.exit(1)));
