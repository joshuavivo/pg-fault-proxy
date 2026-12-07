// The README must stay true: its example is a real file that runs, and it
// cleans up after itself whether it passes or fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pgTarget } from './pg-env.ts';

const root = new URL('../', import.meta.url);
const examplePath = fileURLToPath(new URL('examples/drop-mid-query.test.ts', root));
const built = existsSync(new URL('dist/index.js', root));
const needsBuild = built ? false : 'dist/ is missing. Run "npm run build" (npm test does it for you).';

/** Run the example file with the given PGPORT. Rejects if it is still alive after timeoutMs. */
function runExample(pgport: number, timeoutMs: number): Promise<{ code: number | null; output: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', examplePath], {
      cwd: fileURLToPath(root),
      env: { ...process.env, PGPORT: String(pgport), NODE_TEST_CONTEXT: undefined },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the example was still running after ${timeoutMs} ms. Output:\n${output}`));
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (signal !== 'SIGKILL') resolve({ code, output, ms: Date.now() - started });
    });
  });
}

test('the README example is the file in examples/, byte for byte', () => {
  const readme = readFileSync(new URL('README.md', root), 'utf8');
  const example = readFileSync(examplePath, 'utf8');
  const block = /```ts\n([\s\S]*?)```/.exec(readme);
  assert.ok(block, 'README.md has a ts code block');
  assert.equal(block[1], example);
});

test('every npm script the README names exists', () => {
  const readme = readFileSync(new URL('README.md', root), 'utf8');
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { scripts: Record<string, string> };
  const named = new Set([...readme.matchAll(/npm run ([a-z]+)|npm (test)\b/g)].map((m) => (m[1] ?? m[2]) as string));
  assert.deepEqual([...named].sort(), ['build', 'example', 'test', 'typecheck']);
  for (const script of named) assert.ok(manifest.scripts[script], `package.json has no "${script}" script`);
});

test('the example fails fast and exits when the server is not there', { skip: needsBuild }, async () => {
  // A port with nothing listening: bind one, note it, free it.
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const deadPort = (probe.address() as net.AddressInfo).port;
  probe.close();
  await once(probe, 'close');

  const result = await runExample(deadPort, 10_000);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /fail 1/);
  assert.ok(result.ms < 8000, `the failing example took ${result.ms} ms to exit`);
});

const target = pgTarget();
const skipPassing = needsBuild !== false ? needsBuild : typeof target === 'string' ? target : false;

test('the example passes against a real server and exits', { skip: skipPassing }, async () => {
  const port = typeof target === 'string' ? 0 : target.port;
  const result = await runExample(port, 15_000);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /pass 1/);
});
