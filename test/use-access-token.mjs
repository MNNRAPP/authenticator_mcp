import { Authenticator } from '../src/authenticator.ts';
import { getServerConfig } from '../src/config.ts';

const website = 'example.test';
const username = 'account-name';
const serverConfig = getServerConfig();
const authenticator = new Authenticator(serverConfig.accessToken);
const outcome = {
  source: serverConfig.configSources.accessToken,
  operations: {},
};
let failed = false;

const operations = [
  ['password', () => authenticator.getPassword(website, username)],
  ['code', () => authenticator.get2FACode(website, username)],
  ['accounts', () => authenticator.getAccountList(website)],
];

for (const [name, run] of operations) {
  try {
    outcome.operations[name] = await run();
  } catch {
    failed = true;
    outcome.operations[name] = null;
  }
}

process.stdout.write(JSON.stringify(outcome), () => {
  process.exit(failed ? 1 : 0);
});
