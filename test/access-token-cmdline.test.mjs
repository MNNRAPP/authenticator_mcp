import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

// These tests describe the safe behavior. They fail while the access token is
// accepted from the command line or a launch config places it there.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperPath = path.join(root, 'test', 'use-access-token.mjs');
const replayPath = path.join(root, 'test', 'replay-as-other-user.mjs');
const cliPath = path.join(root, 'src', 'cli.ts');

const FROM_ENVIRONMENT = 'placeholder-from-environment';
const FROM_COMMAND_LINE = 'placeholder-from-command-line';
const FROM_DOTENV = 'placeholder-from-dotenv';
const FROM_LAUNCH = 'placeholder-from-launch-config';

const children = new Set();
const seenAuthorization = [];
let server;
let acceptedBearer = '';

function track(child) {
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}

function baseEnv(extra = {}) {
  return { ...getDefaultEnvironment(), ...extra };
}

function readProcAsNobody(pid, entry) {
  return new Promise((resolve) => {
    const child = spawn(
      'sudo',
      ['-n', '-u', 'nobody', 'cat', `/proc/${pid}/${entry}`],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => {
      resolve({ status: status ?? 1, stdout, stderr });
    });
  });
}

function runHelper({ args = [], env = {}, cwd = root }) {
  return new Promise((resolve, reject) => {
    const child = track(
      spawn(process.execPath, ['--experimental-strip-types', helperPath, ...args], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('helper timed out'));
    }, 10000);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      let parsed = null;
      if (stdout) {
        try {
          parsed = JSON.parse(stdout);
        } catch {
          parsed = null;
        }
      }
      resolve({ exitCode, parsed, stderr });
    });
  });
}

async function startCli(args, env) {
  const child = track(
    spawn(process.execPath, ['--experimental-strip-types', cliPath, ...args], {
      cwd: root,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  );
  await once(child, 'spawn');
  if (child.exitCode !== null) {
    throw new Error(`server exited early with status ${child.exitCode}`);
  }
  return child;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const closed = once(child, 'exit');
  const timeout = new Promise((resolve) => setTimeout(resolve, 500));
  await Promise.race([closed, timeout]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

function loadSmitheryCommand(yaml) {
  const marker = '|-\n';
  const start = yaml.indexOf(marker);
  if (start < 0) throw new Error('smithery commandFunction block not found');
  let body = yaml.slice(start + marker.length);
  const end = body.search(/\n[ \t]*exampleConfig:/);
  if (end >= 0) body = body.slice(0, end);
  const lines = body.split('\n').filter((line) => line.trim().length > 0);
  const indent = lines[0].match(/^\s*/)[0].length;
  const source = lines.map((line) => line.slice(indent)).join('\n');
  return new Function('config', 'return (' + source + ')(config)');
}

function readmeServers(markdown) {
  const blocks = [...markdown.matchAll(/```json\s*([\s\S]*?)```/g)];
  const servers = [];
  for (const block of blocks) {
    const parsed = JSON.parse(block[1]);
    if (!parsed.mcpServers) continue;
    for (const server of Object.values(parsed.mcpServers)) {
      servers.push(server);
    }
  }
  return servers;
}

function materializeDocumentedLaunch(server, placeholder) {
  const args = [...(server.args || [])];
  const env = { ...(server.env || {}) };
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--access-token=')) {
      args[i] = `--access-token=${placeholder}`;
    } else if (args[i] === '--access-token' && typeof args[i + 1] === 'string') {
      args[i + 1] = placeholder;
      i += 1;
    }
  }
  if (Object.prototype.hasOwnProperty.call(env, 'AUTHENTICATOR_ACCESS_TOKEN')) {
    env.AUTHENTICATOR_ACCESS_TOKEN = placeholder;
  }
  return { command: server.command, args, env };
}

function assertBearerUsed(token) {
  assert.deepEqual(
    seenAuthorization.map((entry) => `${entry.pathname} ${entry.authorization}`),
    [
      `/mcp/v1/password Bearer ${token}`,
      `/mcp/v1/code Bearer ${token}`,
      `/mcp/v1/account_list Bearer ${token}`,
    ]
  );
}

function serverArgs(command, args) {
  const packageIndex = args.findIndex(
    (arg) => arg === 'authenticator-mcp' || arg === 'dist/cli.js' || arg.endsWith('/cli.js')
  );
  if (packageIndex >= 0) return args.slice(packageIndex + 1);
  if (command === 'node') return args.filter((arg) => arg !== 'dist/cli.js');
  return args.filter((arg) => arg.startsWith('--access-token'));
}

async function replayStolenToken(token) {
  if (!token) {
    return { obtainedPassword: false, obtainedCode: false, obtainedAccounts: false };
  }
  const result = await new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', '-u', 'nobody', process.execPath, replayPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(JSON.stringify({ token }));
    child.on('close', (status) => {
      if (status !== 0) {
        reject(new Error(`replay exited ${status}: ${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout));
    });
  });
  return {
    obtainedPassword: result.statuses[0] === 200,
    obtainedCode: result.statuses[1] === 200,
    obtainedAccounts: result.statuses[2] === 200,
  };
}

async function assertLaunchHidesToken(launchArgs, launchEnv) {
  acceptedBearer = FROM_LAUNCH;
  const env = baseEnv(launchEnv);
  const cli = await startCli(launchArgs, env);
  let cmdline = '';
  try {
    const read = await readProcAsNobody(cli.pid, 'cmdline');
    assert.equal(read.status, 0);
    cmdline = read.stdout;
    const environ = await readProcAsNobody(cli.pid, 'environ');
    assert.notEqual(
      environ.status,
      0,
      'another local account could read the process environment'
    );
  } finally {
    await stopChild(cli);
  }

  const stolen = cmdline.includes(FROM_LAUNCH) ? FROM_LAUNCH : null;
  const attack = await replayStolenToken(stolen);
  seenAuthorization.length = 0;
  const legitimate = await runHelper({ args: launchArgs, env });
  assert.deepEqual(
    [attack.obtainedPassword, attack.obtainedCode, attack.obtainedAccounts],
    [false, false, false],
    'another local account used the server command line to retrieve password, 2FA code, and account list'
  );
  assert.deepEqual(
    seenAuthorization.map((entry) => `${entry.pathname} ${entry.authorization}`),
    [
      `/mcp/v1/password Bearer ${FROM_LAUNCH}`,
      `/mcp/v1/code Bearer ${FROM_LAUNCH}`,
      `/mcp/v1/account_list Bearer ${FROM_LAUNCH}`,
    ]
  );
  assert.equal(legitimate.exitCode, 0);
  assert.equal(
    launchArgs.some((arg) => arg.includes(FROM_LAUNCH)),
    false,
    'launch arguments still contain the access token'
  );
  assert.equal(env.AUTHENTICATOR_ACCESS_TOKEN, FROM_LAUNCH);
}

describe('access token command-line disclosure', { concurrency: false }, () => {
  before(async () => {
    server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1:43457');
      const authorization = request.headers.authorization || '';
      seenAuthorization.push({ authorization, pathname: url.pathname });
      if (authorization !== `Bearer ${acceptedBearer}`) {
        response.writeHead(401);
        response.end('unauthorized');
        return;
      }
      if (url.pathname === '/mcp/v1/password') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ password: 'placeholder-password' }));
        return;
      }
      if (url.pathname === '/mcp/v1/code') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ code: 'placeholder-code', valid_for: 30 }));
        return;
      }
      if (url.pathname === '/mcp/v1/account_list') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(['account-name']));
        return;
      }
      response.writeHead(404);
      response.end('missing');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(43457, '127.0.0.1', resolve);
    });
  });

  after(async () => {
    for (const child of children) child.kill('SIGKILL');
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('another local account can read process arguments but not the environment', async () => {
    const child = track(
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'cmdline-visibility-marker'], {
        stdio: 'ignore',
        env: baseEnv({ AUTHENTICATOR_ACCESS_TOKEN: FROM_ENVIRONMENT }),
      })
    );
    try {
      await once(child, 'spawn');
      const cmdline = await readProcAsNobody(child.pid, 'cmdline');
      const environ = await readProcAsNobody(child.pid, 'environ');
      const mode = fs.statSync(`/proc/${child.pid}/cmdline`).mode & 0o777;
      assert.equal(cmdline.status, 0);
      assert.equal(cmdline.stdout.includes('cmdline-visibility-marker'), true);
      assert.equal(mode & 0o004, 0o004);
      assert.notEqual(environ.status, 0);
    } finally {
      await stopChild(child);
    }
  });

  for (const args of [
    ['--access-token', FROM_COMMAND_LINE],
    [`--access-token=${FROM_COMMAND_LINE}`],
  ]) {
    test(`environment token is the bearer when argv is ${JSON.stringify(args)}`, async () => {
      acceptedBearer = FROM_ENVIRONMENT;
      seenAuthorization.length = 0;
      const result = await runHelper({
        args,
        env: baseEnv({ AUTHENTICATOR_ACCESS_TOKEN: FROM_ENVIRONMENT }),
      });
      assertBearerUsed(FROM_ENVIRONMENT);
      assert.equal(result.exitCode, 0);
      assert.equal(result.parsed.operations.password.password, 'placeholder-password');
      assert.equal(result.parsed.operations.code.code, 'placeholder-code');
      assert.deepEqual(result.parsed.operations.accounts.accounts, ['account-name']);
    });

    test(`dotenv token is the bearer when argv is ${JSON.stringify(args)}`, async () => {
      acceptedBearer = FROM_DOTENV;
      seenAuthorization.length = 0;
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'authenticator-dotenv-'));
      fs.writeFileSync(
        path.join(cwd, '.env'),
        `AUTHENTICATOR_ACCESS_TOKEN=${FROM_DOTENV}\n`,
        { mode: 0o600 }
      );
      const result = await runHelper({
        args,
        env: baseEnv(),
        cwd,
      });
      assertBearerUsed(FROM_DOTENV);
      assert.equal(result.exitCode, 0);
      assert.equal(result.parsed.operations.password.password, 'placeholder-password');
      assert.equal(result.parsed.operations.code.code, 'placeholder-code');
      assert.deepEqual(result.parsed.operations.accounts.accounts, ['account-name']);
    });

    test(`command-line token alone is rejected when argv is ${JSON.stringify(args)}`, async () => {
      acceptedBearer = FROM_ENVIRONMENT;
      seenAuthorization.length = 0;
      const result = await runHelper({
        args,
        env: baseEnv(),
      });
      const sentCommandLineToken = seenAuthorization.some((entry) =>
        entry.authorization.endsWith(FROM_COMMAND_LINE)
      );
      assert.equal(
        sentCommandLineToken,
        false,
        'a command-line access token was sent as the bearer'
      );
      assert.notEqual(result.exitCode, 0);
    });
  }

  test('smithery start command does not expose the access token on the command line', async () => {
    const yaml = fs.readFileSync(path.join(root, 'smithery.yaml'), 'utf8');
    const commandFunction = loadSmitheryCommand(yaml);
    const launch = commandFunction({ accessToken: FROM_LAUNCH });
    const args = serverArgs(launch.command, launch.args || []);
    await assertLaunchHidesToken(args, launch.env || {});
  });

  for (const fileName of ['README.md', 'README.zh.md']) {
    const servers = readmeServers(fs.readFileSync(path.join(root, fileName), 'utf8'));
    assert.ok(servers.length >= 2, `${fileName} is missing documented launch configs`);
    for (const [index, server] of servers.entries()) {
      test(`${fileName} launch ${index} (${server.command}) does not expose the access token on the command line`, async () => {
        const launch = materializeDocumentedLaunch(server, FROM_LAUNCH);
        const args = serverArgs(launch.command, launch.args);
        await assertLaunchHidesToken(args, launch.env);
      });
    }
  }
});
