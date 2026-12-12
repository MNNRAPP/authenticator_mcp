import http from 'node:http';
import { connectToOwnedLoopbackPeer } from './local-peer.js';

// --- Type Definitions (Keep relevant ones) ---
interface Get2FACodeParams {
  website: string;
  username: string;
}

interface GetPasswordParams {
  website: string;
  username: string;
}

interface GetAccountListParams {
  website: string;
}

export interface Get2FACodeResponse {
  code: string;
  valid_for: number;
}

export interface GetPasswordResponse {
  password: string;
}

export interface GetAccountListResponse {
  accounts: string[];
}

export class Authenticator {
  private readonly accessToken: string;
  private readonly host = '127.0.0.1';
  private readonly port = 43457;
  private readonly basePath = '/mcp/v1';

  constructor(accessToken: string) {
    this.accessToken = accessToken;
  }

  private async get(path: string): Promise<{ ok: boolean; status: number; body: string }> {
    const socket = await connectToOwnedLoopbackPeer(this.host, this.port);
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: this.host,
          port: this.port,
          path,
          method: 'GET',
          agent: false,
          createConnection: () => socket,
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            Connection: 'close',
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            const status = response.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          response.on('error', reject);
        }
      );
      request.on('error', (error) => {
        socket.destroy();
        reject(error);
      });
      request.end();
    });
  }

  async get2FACode(website: string, username: string): Promise<Get2FACodeResponse> {
    const url = `${this.basePath}/code?website=${encodeURIComponent(website)}&username=${encodeURIComponent(username)}`;
    const response = await this.get(url);

    if (!response.ok) {
      const errorBody = response.body;
      console.error(`HTTP error ${response.status} from ${url}: ${errorBody}`);
      throw new Error(`HTTP error ${response.status}: ${errorBody}`); // Include body in error
    }
    return JSON.parse(response.body) as Get2FACodeResponse;
  }

  async getPassword(website: string, username: string): Promise<GetPasswordResponse> {
    const url = `${this.basePath}/password?website=${encodeURIComponent(website)}&username=${encodeURIComponent(username)}`;
    const response = await this.get(url);

    if (!response.ok) {
      const errorBody = response.body;
      console.error(`HTTP error ${response.status} from ${url}: ${errorBody}`);
      throw new Error(`HTTP error ${response.status}: ${errorBody}`);
    }
    return JSON.parse(response.body) as GetPasswordResponse;
  }

  async getAccountList(website: string): Promise<GetAccountListResponse> {
    const url = `${this.basePath}/account_list?website=${encodeURIComponent(website)}`;
    const response = await this.get(url);

    if (!response.ok) {
      const errorBody = response.body;
      console.error(`HTTP error ${response.status} from ${url}: ${errorBody}`);
      throw new Error(`HTTP error ${response.status}: ${errorBody}`);
    }
    // Assuming the backend returns a string array directly
    const accounts = JSON.parse(response.body) as string[];
    return { accounts };
  }
}
