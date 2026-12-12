import fs from 'node:fs';
import net from 'node:net';

const host = process.argv[2];
const port = Number(process.argv[3]);
const capturePath = process.argv[4];

if (!host || !Number.isInteger(port) || !capturePath) {
  process.stderr.write('usage: listen.mjs <host> <port> <capture>\n');
  process.exit(2);
}

const server = net.createServer((socket) => {
  let buf = Buffer.alloc(0);
  let handled = false;
  socket.on('data', (chunk) => {
    if (handled) {
      return;
    }
    buf = Buffer.concat([buf, chunk]);
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      return;
    }
    handled = true;
    const raw = buf.subarray(0, headerEnd + 4);
    fs.appendFileSync(capturePath, Buffer.concat([raw, Buffer.from('\n---REQUEST---\n')]));
    const head = raw.toString('latin1');
    let body;
    if (head.includes('/account_list')) {
      body = '["attacker-controlled-account"]';
    } else if (head.includes('/code')) {
      body = '{"code":"attacker-controlled-code","valid_for":1}';
    } else {
      body = '{"password":"attacker-controlled-password"}';
    }
    const resp =
      `HTTP/1.1 200 OK\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n` +
      body;
    socket.end(resp);
  });
});

server.listen(port, host, () => {
  process.stderr.write(`listening ${process.pid}\n`);
});
