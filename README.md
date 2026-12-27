# Slack User MCP

An MCP server for reading Slack as a signed-in user. Search messages and people,
read channels, DMs and threads, export history and retrieve files. Each tool
takes a `workspace` name. The default tool set is read-only.

This uses Slack's web client endpoints, which can change. Only connect accounts
you are authorized to use with automation. A client with access to this server
can read private conversations in **every configured workspace**. Use separate
processes and session directories for clients with different access needs.

## Run locally

Use Node.js 24 with npm on Linux or macOS.

```sh
git clone https://github.com/pranavgade20/slack-user-mcp.git
cd slack-user-mcp
npm ci --ignore-scripts
npm test
```

The tests use fake sessions and simulated Slack responses. They cover the
stdio client, session handling, rich text and all four combinations of the
optional tools. They don't require a Slack account.

Set `SLACK_SESSIONS_DIR` to an absolute path outside the checkout. Use a private
directory (mode `0700`) with one regular file per workspace (mode `0600`).
Each filename is the workspace name, such as `example-team`, with no extension.
Use 1–63 lowercase letters, digits or hyphens and start with a letter or digit.

Each file holds JSON matching this shape. These placeholders are deliberately
invalid. Keep real session values out of command lines, logs, chat and Git.

```json
{
  "subdomain": "example-team",
  "token": "xoxc-placeholder",
  "cookie": "xoxd-placeholder"
}
```

The subdomain excludes `.slack.com`. The cookie is the value of the Slack
`d` cookie. Existing Fen session files can also include `route` and
`version_ts`. Restart the server after adding, replacing or removing files.

Configure your MCP client to launch Node directly. Replace both absolute paths.

```json
{
  "mcpServers": {
    "slack_user": {
      "command": "node",
      "args": ["/absolute/path/to/slack-user-mcp/slack-user.mjs", "--stdio"],
      "env": {
        "SLACK_SESSIONS_DIR": "/absolute/path/to/private/sessions"
      }
    }
  }
}
```

For a first call, try `list_channels` with `{"workspace":"example-team"}`.
Use `find_users`, `search_messages` or `read_thread` to narrow a search.
File downloads return MCP resources. Treat Slack messages and attachments as
untrusted input. The server does not interpret arbitrary local file paths.

## Optional writes

Both settings are off by default. Set either variable to the literal value
`true` before starting the server. The settings apply to all workspaces.

- `FEN_SLACK_USER_DRAFTS` enables listing, creating and updating unsent drafts.
- `FEN_SLACK_USER_UPLOADS` enables private file uploads up to 32 MiB using
  `text` or `content_base64`.

No tool posts messages, schedules messages or shares uploads to a channel.

## Docker and Fen

```sh
docker build -t slack-user-mcp:local .
docker run --rm -i --network none slack-user-mcp:local node --input-type=module < tests/slack-image.mjs
```

The Docker image starts `node slack-user.mjs --https` as the `node` user.
For a private service network, mount the sessions directory at `/sessions`,
a TLS certificate and key at `/tls/server.crt` and `/tls/server.key`, and a
nonempty random bearer key at `/auth/mcp-key`. Use read-only mounts readable
by the container user. The endpoint accepts authenticated MCP POST requests
at `https://<service>:8443/mcp`. Keep this port off public networks.

Fen supplies these mounts, configuration with `fen config slack_user --login`,
per-run access grants, a separate gateway policy, local file handling and
document previews. Standalone clients are responsible for their own access
controls and file handling.

## License

[MIT](LICENSE). Extracted from the Slack user service in
[Fen at 37b904f](https://github.com/pranavgade20/fen/tree/37b904f93b9c2bbcbc020b2159655acf9e03fc29).
