import { hideBin } from 'yargs/helpers';
import { config } from 'dotenv';
import yargs from 'yargs';

config();

interface ServerConfig {
  accessToken: string;
  configSources: {
    accessToken: 'env';
  };
}

interface CliArgs {
  'access-token'?: string;
}

export function getServerConfig(): ServerConfig {
  // Parse command line arguments
  const argv = yargs(hideBin(process.argv))
    .options({
      'access-token': {
        type: 'string',
        description:
          'Deprecated and ignored: process arguments are readable by other local users. Set AUTHENTICATOR_ACCESS_TOKEN instead.',
        hidden: true,
      },
    })
    .help()
    .parseSync() as CliArgs;

  // The token is never taken from argv: other local accounts can read a
  // process's command line, but not its environment.
  if (argv['access-token'] !== undefined) {
    console.error(
      'Ignoring --access-token: command-line arguments are visible to other local users. ' +
        'Set AUTHENTICATOR_ACCESS_TOKEN in the environment (e.g. the MCP client "env" field) or a .env file instead, ' +
        'and regenerate the access token in the Authenticator App if it was previously passed on the command line.'
    );
  }

  const config: ServerConfig = {
    accessToken: process.env.AUTHENTICATOR_ACCESS_TOKEN || '',
    configSources: {
      accessToken: 'env',
    },
  };

  // Validate configuration
  if (!config.accessToken) {
    console.error(
      'AUTHENTICATOR_ACCESS_TOKEN is required (via the environment or a .env file)'
    );
    process.exit(1);
  }
  return config;
}
