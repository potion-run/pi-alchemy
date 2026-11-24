# agent-mcp

One agent definition, two published surfaces: MCP tools over stdio and a
terminal CLI. Both call the same `AgentApi`; neither hand-writes a second
protocol.

This example uses one-shot **writes**, so it needs no model provider. Add a
provider to `src/agent.ts` when you want input runs.

```sh
pnpm install
pnpm --dir ../.. build   # once, so the workspace package resolves from lib/
```

## MCP

```sh
pnpm --silent mcp
```

The process speaks newline-delimited JSON-RPC on stdin/stdout. `--silent` keeps
pnpm's script header out of stdout, so the first line the client reads is a
JSON-RPC frame. Point an MCP client at it; for example, in Claude Desktop's
config:

```json
{
  "mcpServers": {
    "pi-alchemy-example": {
      "command": "node",
      "args": ["/absolute/path/to/examples/agent-mcp/src/mcp.ts"]
    }
  }
}
```

The server publishes only the calls listed in `src/agent.ts`:

- `Agent_Submit` — admit a write or input.
- `Agent_Submission_wait` — wait for a submission to settle.
- `Agent_Entries_list` — read a page of the transcript.
- `Agent_Conversations_list` — list this Harness's conversations.

A stream tag such as `Conversation.watch` fails `agentMcp` at construction,
because one MCP tool result cannot hold a stream open.

## CLI

Start the local server (it keeps the conversation in `MemoryHost` for its
lifetime), then run commands in another terminal:

```sh
pnpm server
```

```sh
pnpm --silent cli --help
pnpm --silent cli submit \
  --conversation-id 1 \
  --command-id note-1 \
  --draft '{"type":"write","entry":{"kind":"app.note","data":{"text":"hello"}}}'
pnpm --silent cli entries-list --conversation-id 1 --take 10
```

`--silent` keeps pnpm's script header out of stdout, so the JSON output pipes
cleanly into another command.

The CLI reads `AGENT_URL` (default `http://localhost:8787/api/agent`). For a
deployed agent, point it at the deployed origin; the subcommands and JSON output
stay the same.

## What this proves

- `agentMcp(AgentApi.clientInProcess(agent), { expose })` publishes exactly the
  named one-shot calls, with the `AgentApi` descriptions and schemas.
  `agentCli(AgentApi.clientHttp(url), { expose })` generates one subcommand per
  call.
- Both surfaces call the same handlers. A write through MCP is the same durable
  entry a write through the CLI or `AgentApi.clientHttp` would produce.
- `commandId` is the submission's durable `requestId`, so a retried MCP call or
  CLI command is the same submission, not a second entry.
- An `AgentApiError` comes back as an MCP tool error and a CLI failure, never as
  a thrown defect.

## Where to look

- [`src/agent.ts`](./src/agent.ts) — the definition and the exposed tags.
- [`src/mcp.ts`](./src/mcp.ts) — the stdio MCP server.
- [`src/server.ts`](./src/server.ts) — the local HTTP server the CLI calls.
- [`src/cli.ts`](./src/cli.ts) — the generated CLI.
- [`test/handler-client.ts`](./test/handler-client.ts) — the fetch-style
  transport the CLI test uses, so it needs no port.
- [`test/mcp.test.ts`](./test/mcp.test.ts) and
  [`test/cli.test.ts`](./test/cli.test.ts) — both surfaces against a real
  Harness.

## Next

[`../hello-agent`](../hello-agent) is the minimal handle, and
[`../domain-tools`](../domain-tools) gives the agent a domain Api as its tools.
