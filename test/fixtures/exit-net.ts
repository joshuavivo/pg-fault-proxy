// Run as a child process by test/exit.test.ts. No PostgreSQL needed.
// Each scenario leaves the proxy with work pending, calls close(), and then
// returns without calling process.exit(). If close() leaves a socket or a
// timer behind, this process stays alive and the parent test fails.
import { createProxy } from '../../src/index.ts';
import { connect, query, startUpstream, startup } from '../helpers.ts';

const scenario = process.argv[2];
const upstream = await startUpstream();
const proxy = await createProxy({ target: { port: upstream.port } });

if (scenario === 'busy') {
  // A message behind a 10 minute timer, a hold, a stall, a blackholed client, a pending waitFor.
  const client = await connect(proxy.port);
  proxy.delay({ ms: 600_000, direction: 'toServer' });
  proxy.onMessage('toClient', () => 'hold');
  proxy.stallAfter({ bytes: 0, direction: 'toClient' });
  client.socket.write(startup());
  await proxy.waitFor((s) => s.toServer.messages.StartupMessage?.seen === 1);
  proxy.blackhole();
  await connect(proxy.port);
  await proxy.waitFor((s) => s.connections.blackholed === 1);
  proxy.waitFor(() => false, { timeoutMs: 600_000 }).catch(() => {});
} else if (scenario === 'drop-in-handler' || scenario === 'close-in-handler') {
  // The handler destroys the connection and then asks for a long delay on it.
  proxy.onMessage('toServer', (message) => {
    if (message.name !== 'Query') return 'pass';
    if (scenario === 'drop-in-handler') proxy.drop();
    else void proxy.close();
    return { delayMs: 600_000 };
  });
  const client = await connect(proxy.port);
  client.socket.write(Buffer.concat([startup(), query('select 1')]));
  await proxy.waitFor((s) => s.toServer.messages.Query?.seen === 1).catch(() => {});
} else {
  throw new Error('usage: exit-net.ts busy|drop-in-handler|close-in-handler');
}

await proxy.close();
await upstream.close();
console.log(`closed, open connections: ${proxy.stats().connections.open}`);
