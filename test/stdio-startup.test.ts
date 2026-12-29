/**
 * stdio mode: the MCP handshake is answered while the GLPI login is still
 * pending, and a session opened during shutdown is closed.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

test('stdio handshake does not wait for the GLPI login', { timeout: 30_000 }, async () => {
  let killed = 0;
  let loginArrived!: (res: ServerResponse) => void;
  const login = new Promise<ServerResponse>((resolve) => (loginArrived = resolve));
  const glpi = createServer((req, res) => {
    if (req.url?.includes('initSession')) {
      loginArrived(res); // held until the test answers it
      return;
    }
    if (req.url?.includes('killSession')) killed++;
    res.setHeader('Content-Type', 'application/json');
    res.end('true');
  });
  await new Promise<void>((resolve) => glpi.listen(0, '127.0.0.1', resolve));

  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: {
      PATH: process.env.PATH,
      GLPI_URL: `http://127.0.0.1:${(glpi.address() as AddressInfo).port}`,
      GLPI_USER_TOKEN: 'test',
      GLPI_MAX_RETRIES: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  try {
    const answered = new Promise<string>((resolve) => child.stdout.once('data', (d) => resolve(String(d))));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }) + '\n'
    );
    const pendingLogin = await login;
    assert.match(await answered, /"serverInfo"/);
    assert.doesNotMatch(stderr, /session initialized/);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.stdin.end();
    while (!stderr.includes('Shutting down')) await new Promise((resolve) => setTimeout(resolve, 10));
    pendingLogin.setHeader('Content-Type', 'application/json');
    pendingLogin.end(JSON.stringify({ session_token: 'late' }));

    assert.equal(await exited, 0, stderr);
    assert.equal(killed, 1, 'the late session must be closed');
  } finally {
    child.kill('SIGKILL');
    glpi.closeAllConnections();
    glpi.close();
  }
});
