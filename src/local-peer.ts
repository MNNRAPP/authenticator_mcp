import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LINUX_TCP_TIME_WAIT = '06';

/**
 * Connects to a loopback TCP port and resolves only once the socket on the
 * other end of this exact connection is confirmed to belong to the current OS
 * user. Nothing is written to the socket before that check, so a listener run
 * by another local user never sees a request.
 */
export async function connectToOwnedLoopbackPeer(host: string, port: number): Promise<net.Socket> {
  const socket = net.connect({ host, port, family: 4 });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    await assertPeerOwnedByCurrentUser(socket);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function assertPeerOwnedByCurrentUser(socket: net.Socket): Promise<void> {
  const { localAddress, localPort, remoteAddress, remotePort } = socket;
  if (!localAddress || !localPort || !remoteAddress || !remotePort) {
    throw new Error('Authenticator connection has no address');
  }
  const conn: Connection = {
    localAddress: stripV4Mapped(localAddress),
    localPort,
    remoteAddress: stripV4Mapped(remoteAddress),
    remotePort,
  };
  if (!net.isIPv4(conn.localAddress) || !net.isIPv4(conn.remoteAddress)) {
    throw new Error('Authenticator connection is not IPv4 loopback');
  }

  let owned: boolean;
  switch (process.platform) {
    case 'linux':
      owned = await linuxPeerOwned(conn);
      break;
    case 'darwin':
      owned = await darwinPeerOwned(conn);
      break;
    case 'win32':
      owned = await windowsPeerOwned(conn);
      break;
    default:
      throw new Error(
        `Cannot verify the Authenticator app's process owner on platform ${process.platform}`
      );
  }
  if (!owned) {
    throw new Error(
      `The process listening on ${conn.remoteAddress}:${conn.remotePort} is not the Authenticator app run by the current user; refusing to send the access token`
    );
  }
}

interface Connection {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
}

function stripV4Mapped(address: string): string {
  return address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : address;
}

function currentUid(): number {
  if (typeof process.getuid !== 'function') {
    throw new Error('Cannot determine the current user id');
  }
  return process.getuid();
}

// /proc/net/tcp stores an IPv4 address as one host-order 32-bit word.
function procIPv4(address: string): string {
  const bytes = address.split('.').map(Number);
  const word = Buffer.from(bytes).readUInt32LE(0);
  return word.toString(16).toUpperCase().padStart(8, '0');
}

// /proc/net/tcp6 stores an address as four host-order 32-bit words; a socket
// accepted by a dual-stack listener shows the IPv4-mapped form.
function procIPv4Mapped(address: string): string {
  const bytes = Buffer.from([
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0xff,
    0xff,
    ...address.split('.').map(Number),
  ]);
  let out = '';
  for (let i = 0; i < 16; i += 4) {
    out += bytes.readUInt32LE(i).toString(16).toUpperCase().padStart(8, '0');
  }
  return out;
}

function procEndpoint(addressHex: string, port: number): string {
  return `${addressHex}:${port.toString(16).toUpperCase().padStart(4, '0')}`;
}

async function linuxPeerOwned(conn: Connection): Promise<boolean> {
  const uid = currentUid();
  const wanted = [
    {
      file: '/proc/net/tcp',
      local: procEndpoint(procIPv4(conn.remoteAddress), conn.remotePort),
      remote: procEndpoint(procIPv4(conn.localAddress), conn.localPort),
    },
    {
      file: '/proc/net/tcp6',
      local: procEndpoint(procIPv4Mapped(conn.remoteAddress), conn.remotePort),
      remote: procEndpoint(procIPv4Mapped(conn.localAddress), conn.localPort),
    },
  ];

  let matched = 0;
  for (const { file, local, remote } of wanted) {
    let table: string;
    try {
      table = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of table.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8) {
        continue;
      }
      const [, entryLocal, entryRemote, state, , , , entryUid] = fields;
      if (entryLocal.toUpperCase() !== local || entryRemote.toUpperCase() !== remote) {
        continue;
      }
      if (state === LINUX_TCP_TIME_WAIT) {
        continue;
      }
      if (Number(entryUid) !== uid) {
        return false;
      }
      matched++;
    }
  }
  return matched > 0;
}

// Without root, lsof on macOS only reports sockets held by the caller's own
// processes, so the peer end is listed only when the current user owns it.
async function darwinPeerOwned(conn: Connection): Promise<boolean> {
  const uid = currentUid();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('/usr/sbin/lsof', [
      '-nP',
      '-w',
      `-iTCP@${conn.localAddress}:${conn.localPort}`,
      '-Fpun',
    ]));
  } catch {
    return false;
  }
  const peerNames = new Set([
    `${conn.remoteAddress}:${conn.remotePort}->${conn.localAddress}:${conn.localPort}`,
    `[::ffff:${conn.remoteAddress}]:${conn.remotePort}->[::ffff:${conn.localAddress}]:${conn.localPort}`,
  ]);
  let processUid: number | null = null;
  let processId: number | null = null;
  let matched = false;
  for (const line of stdout.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      processId = Number(value);
      processUid = null;
    } else if (tag === 'u') {
      processUid = Number(value);
    } else if (tag === 'n' && peerNames.has(value)) {
      if (processId === process.pid || processUid !== uid) {
        return false;
      }
      matched = true;
    }
  }
  return matched;
}

async function windowsPeerOwned(conn: Connection): Promise<boolean> {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  let netstat: string;
  try {
    ({ stdout: netstat } = await execFileAsync(`${systemRoot}\\System32\\netstat.exe`, [
      '-ano',
      '-p',
      'TCP',
    ]));
  } catch {
    return false;
  }
  const peerLocal = `${conn.remoteAddress}:${conn.remotePort}`;
  const peerRemote = `${conn.localAddress}:${conn.localPort}`;
  const pids = new Set<number>();
  for (const line of netstat.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (
      fields.length === 5 &&
      fields[0] === 'TCP' &&
      fields[1] === peerLocal &&
      fields[2] === peerRemote
    ) {
      pids.add(Number(fields[4]));
    }
  }
  if (pids.size !== 1) {
    return false;
  }
  const [pid] = pids;
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }

  let tasklist: string;
  try {
    ({ stdout: tasklist } = await execFileAsync(`${systemRoot}\\System32\\tasklist.exe`, [
      '/FI',
      `PID eq ${pid}`,
      '/V',
      '/FO',
      'CSV',
      '/NH',
    ]));
  } catch {
    return false;
  }
  const row = tasklist.split(/\r?\n/).find((line) => line.startsWith('"'));
  if (!row) {
    return false;
  }
  const columns = row.slice(1, -1).split('","');
  if (Number(columns[1]) !== pid) {
    return false;
  }
  const owner = (columns[6] || '').toLowerCase();
  const domain = process.env.USERDOMAIN;
  const user = os.userInfo().username;
  if (!domain || !user) {
    return false;
  }
  return owner === `${domain}\\${user}`.toLowerCase();
}
