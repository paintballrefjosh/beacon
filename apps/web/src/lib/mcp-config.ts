/**
 * Connection details for an AI assistant (SPEC §11.1): the Streamable HTTP endpoint `/mcp`
 * and the stdio shim `npx @beacon/mcp`. The builders take the token as text, so the dialog can
 * show a placeholder until a token has just been created and never holds any other secret.
 */

/** What stands in for the secret until one has just been created. */
export const TOKEN_PLACEHOLDER = '<your-token>';

/** The server origin without a trailing slash (`http://192.168.1.20:8080`). */
export function serverOrigin(origin: string): string {
  return origin.replace(/\/+$/, '');
}

/** The MCP endpoint of a server. */
export function mcpUrl(origin: string): string {
  return `${serverOrigin(origin)}/mcp`;
}

/** (a) Clients that speak remote HTTP MCP: the URL plus an `Authorization: Bearer` header. */
export function remoteConfig(origin: string, token: string = TOKEN_PLACEHOLDER): string {
  return JSON.stringify(
    {
      mcpServers: {
        beacon: {
          type: 'http',
          url: mcpUrl(origin),
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}

/** Claude Code's one-line form of (a). */
export function remoteCommand(origin: string, token: string = TOKEN_PLACEHOLDER): string {
  return `claude mcp add --transport http beacon ${mcpUrl(origin)} --header "Authorization: Bearer ${token}"`;
}

/** (b) Clients that only start local programs (stdio): the `@beacon/mcp` shim. */
export function stdioConfig(origin: string, token: string = TOKEN_PLACEHOLDER): string {
  return JSON.stringify(
    {
      mcpServers: {
        beacon: {
          command: 'npx',
          args: ['@beacon/mcp', '--url', serverOrigin(origin), '--token', token],
        },
      },
    },
    null,
    2,
  );
}
