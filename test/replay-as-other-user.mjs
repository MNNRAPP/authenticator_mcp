// Other local account, presenting a bearer it read from a process command line.
const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const { token } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const paths = [
  '/mcp/v1/password?website=example.test&username=account-name',
  '/mcp/v1/code?website=example.test&username=account-name',
  '/mcp/v1/account_list?website=example.test',
];
const statuses = [];
for (const path of paths) {
  const response = await fetch(`http://127.0.0.1:43457${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  statuses.push(response.status);
}
process.stdout.write(JSON.stringify({ statuses }));
