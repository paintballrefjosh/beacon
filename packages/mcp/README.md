# @beacon/mcp

`beacon-mcp` is a small bridge that lets any MCP client that speaks **stdio** use a running
Beacon. Beacon itself serves MCP over Streamable HTTP at `/mcp`; clients that support that
directly can connect without this package.

## What you need

1. A running Beacon (for example `http://beacon.local:3000`).
2. An API token. In Beacon open **Admin > API tokens**, create one and choose a role. The
   Programmer role is a good fit for an AI that builds looks: it can program and record cues,
   but not change users, tokens or the patch. The token is shown once; copy it.

Beacon must have the MCP server enabled (it is on by default; setting `mcp.enabled`).

## Usage

```sh
BEACON_URL=http://beacon.local:3000 BEACON_TOKEN=bcn_... beacon-mcp
# or
beacon-mcp --url http://beacon.local:3000 --token bcn_...
```

| Option            | Environment    | Default                 |
| ----------------- | -------------- | ----------------------- |
| `--url <url>`     | `BEACON_URL`   | `http://localhost:3000` |
| `--token <token>` | `BEACON_TOKEN` | none (required)         |

The `/mcp` path is added to the URL when missing. Prefer the environment variable for the
token: command-line arguments can be seen by other users of the computer. The token is never
printed or logged. Diagnostics go to stderr; stdout carries only protocol messages.

## Client configuration

Most MCP clients take a JSON block like this (the exact file depends on the client):

```json
{
  "mcpServers": {
    "beacon": {
      "command": "beacon-mcp",
      "env": {
        "BEACON_URL": "http://beacon.local:3000",
        "BEACON_TOKEN": "bcn_replace_with_your_token"
      }
    }
  }
}
```

If `beacon-mcp` is not installed on the PATH, run it from a checkout of Beacon:

```json
{
  "mcpServers": {
    "beacon": {
      "command": "node",
      "args": ["/path/to/beacon/packages/mcp/dist/main.js"],
      "env": {
        "BEACON_URL": "http://beacon.local:3000",
        "BEACON_TOKEN": "bcn_replace_with_your_token"
      }
    }
  }
}
```

A client that speaks Streamable HTTP can skip the shim and connect straight to
`http://beacon.local:3000/mcp` with the header `Authorization: Bearer bcn_...`.

## What the AI can do

The tools offered depend on the token's permissions. Besides one tool per Beacon command
(`beacon_cuelist_go`, `beacon_group_create`, ...) there are tools made for conversation:
`describe_rig`, `find_fixtures`, `create_look`, `record_cue`, `get_cue_state`, `go`, `undo` and
more, plus resources (`beacon://show`, `beacon://fixtures`, ...) and prompts
(`build-look-for-song`, `service-cuelist-from-order`, `diagnose-fixtures`).

Safety is built in and does not depend on the AI behaving:

- The AI works in a **blind** programmer: building a look never changes what the audience sees.
- **Show Lock** blocks every change from the AI, including playback.
- Cues the AI records are marked **pending review**. A person previews and approves them in
  Beacon; the AI cannot approve its own work. Rejecting restores the cue as it was.
- Every call is attributed to the token in the audit log, and `undo` only reverses that token's
  own changes.
- Administration (users, tokens, settings) is never offered to AI clients.

## Reconnecting

The shim keeps the MCP session with Beacon, follows its event stream and resumes it when the
connection drops. If Beacon restarts, the shim starts a new session by itself and repeats the
request, so the client does not need to be restarted.
