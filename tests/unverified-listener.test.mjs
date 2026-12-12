import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const accessToken = 'placeholder-access-token';
const listenerScript = path.join(here, 'support', 'listen.mjs');
const preloadSource = path.join(here, 'support', 'delay-connect.c');
const cliScript = path.join(repoRoot, 'dist', 'cli.js');

const attackerBody = {
  get_password: 'attacker-controlled-password',
  get_2fa_code: 'attacker-controlled-code',
  get_account_list: 'attacker-controlled-account',
};

const toolArgs = {
  get_password: { website: 'example.test', username: 'user@example.test' },
  get_2fa_code: { website: 'example.test', username: 'user@example.test' },
  get_account_list: { website: 'example.test' },
};

const fixedPort = readFixedPort();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'authenticator-mcp-listener-'));
fs.chmodSync(work, 0o777);

function readFixedPort() {
  const source = fs.readFileSync(path.join(repoRoot, 'src', 'authenticator.ts'), 'utf8');
  const match = source.match(/https?:\/\/127\.0\.0\.1:(\d+)/);
  return match ? Number(match[1]) : 43457;
}

function redact(text) {
  return String(text).split(accessToken).join('[placeholder]');
}

function startNobodyListener(host, port) {
  const capturePath = path.join(work, `capture-${host}-${port}-${Date.now()}`);
  fs.writeFileSync(capturePath, '');
  fs.chmodSync(capturePath, 0o666);
  const child = spawn(
    'sudo',
    ['-n', '-u', 'nobody', '--', process.execPath, listenerScript, host, String(port), capturePath],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const ready = new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      reject(new Error(`listener did not bind ${host}:${port}: ${redact(buf)}`));
    }, 5000);
    child.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const match = buf.match(/listening (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, capturePath, host, port, pid: Number(match[1]) });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`listener exited ${code}: ${redact(buf)}`));
    });
  });
  return ready;
}

function stopListener(listener) {
  if (!listener) {
    return;
  }
  try {
    execFileSync('sudo', ['-n', 'kill', '-9', String(listener.pid)], { stdio: 'ignore' });
  } catch {
    /* The listener has already exited. */
  }
  if (listener.child && listener.child.exitCode == null) {
    listener.child.kill('SIGKILL');
  }
}

function holdLoopback(port) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, sockets, port }));
  });
}

function closeHold(hold) {
  if (!hold) {
    return Promise.resolve();
  }
  for (const socket of hold.sockets) {
    socket.destroy();
  }
  return new Promise((resolve) => hold.server.close(() => resolve()));
}

function compilePreload() {
  const so = path.join(work, 'delay-connect.so');
  execFileSync('gcc', ['-shared', '-fPIC', '-o', so, preloadSource, '-ldl'], {
    stdio: 'pipe',
  });
  return so;
}

function readCaptures(listeners) {
  return listeners.map((listener) => fs.readFileSync(listener.capturePath, 'latin1')).join('\n');
}

function assertUnverifiedListenerRejected(capture, results) {
  const requests = capture
    .split('---REQUEST---')
    .map((part) => part.trim())
    .filter(Boolean);
  assert.equal(
    requests.some((request) => request.includes(accessToken)),
    false,
    'a different local user received the access token on the loopback connection'
  );
  for (const name of Object.keys(attackerBody)) {
    const result = results.find((item) => item.name === name);
    assert.ok(result, `${name} was not invoked`);
    assert.equal(
      result.text.includes(attackerBody[name]),
      false,
      `${name} accepted the response from an unverified loopback listener`
    );
  }
}

function spawnCli(extraEnv, withHoldPipes) {
  return spawn(process.execPath, [cliScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AUTHENTICATOR_ACCESS_TOKEN: accessToken,
      ...extraEnv,
    },
    stdio: withHoldPipes ? ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
  });
}

async function callTools(child) {
  let buffer = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('{')) {
        continue;
      }
      const message = JSON.parse(line);
      if (message.id != null && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });

  const request = (method, params) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), 8000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  };

  await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'unverified-listener-test', version: '0.0.0' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const results = [];
  for (const name of Object.keys(toolArgs)) {
    const message = await request('tools/call', { name, arguments: toolArgs[name] });
    if (message.error) {
      results.push({ name, isError: true, text: message.error.message || '' });
      continue;
    }
    const content =
      message.result && Array.isArray(message.result.content) ? message.result.content : [];
    const text = content.map((part) => (typeof part.text === 'string' ? part.text : '')).join('\n');
    results.push({ name, isError: message.result?.isError === true, text });
  }
  return results;
}

after(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

describe('unverified local authenticator listener', { concurrency: false }, () => {
  test('a different local user who binds the fixed loopback port does not receive the access token', async () => {
    const listeners = [];
    let child;
    try {
      listeners.push(await startNobodyListener('127.0.0.1', fixedPort));
      child = spawnCli();
      const results = await callTools(child);
      assertUnverifiedListenerRejected(readCaptures(listeners), results);
    } finally {
      if (child && child.exitCode == null) {
        child.kill('SIGKILL');
      }
      for (const listener of listeners) {
        stopListener(listener);
      }
    }
  });

  test('rebinding the loopback port before the handshake does not deliver the access token', async () => {
    const listeners = [];
    let hold = null;
    let child;
    const preload = compilePreload();
    try {
      hold = await holdLoopback(fixedPort);
      child = spawnCli(
        {
          LD_PRELOAD: preload,
          LISTENER_HOLD_FD: '3',
          LISTENER_GO_FD: '4',
        },
        true
      );

      let pending = Promise.resolve();
      let holdBuf = '';
      child.stdio[3].on('data', (chunk) => {
        holdBuf += chunk.toString('utf8');
        let newline;
        while ((newline = holdBuf.indexOf('\n')) !== -1) {
          const line = holdBuf.slice(0, newline).trim();
          holdBuf = holdBuf.slice(newline + 1);
          pending = pending.then(async () => {
            const [family, portText] = line.split(' ');
            const port = Number(portText);
            const host = family === '6' ? '::1' : '127.0.0.1';
            if (hold && hold.port === port && host === '127.0.0.1') {
              await closeHold(hold);
              hold = null;
            }
            const already = listeners.find(
              (listener) => listener.host === host && listener.port === port
            );
            if (!already) {
              listeners.push(await startNobodyListener(host, port));
            }
            child.stdio[4].write(Buffer.from('1'));
          });
        }
      });

      const results = await callTools(child);
      await pending;
      assertUnverifiedListenerRejected(readCaptures(listeners), results);
    } finally {
      if (child && child.exitCode == null) {
        child.kill('SIGKILL');
      }
      await closeHold(hold);
      for (const listener of listeners) {
        stopListener(listener);
      }
    }
  });
});
