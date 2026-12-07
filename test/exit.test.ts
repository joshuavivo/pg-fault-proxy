// close() must leave nothing behind: no socket, no timer. Each test runs a
// child process that never calls process.exit() and must end by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function run(scenario: string, timeoutMs = 8000): Promise<string> {
  const script = fileURLToPath(new URL('./fixtures/exit-net.ts', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, scenario], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`still alive after ${timeoutMs} ms, so close() left a socket or a timer. Output:\n${output}`));
    }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGKILL') return;
      if (code === 0) resolve(output);
      else reject(new Error(`exit code ${code}. Output:\n${output}`));
    });
  });
}

test('close() with a pending delay timer, a hold, a stall, a blackholed client and a waiter: the process exits', async () => {
  assert.match(await run('busy'), /closed, open connections: 0/);
});

test('a handler that calls drop() and then returns { delayMs } leaves no timer behind', async () => {
  assert.match(await run('drop-in-handler'), /closed, open connections: 0/);
});

test('a handler that calls close() and then returns { delayMs } leaves no timer behind', async () => {
  assert.match(await run('close-in-handler'), /closed, open connections: 0/);
});
