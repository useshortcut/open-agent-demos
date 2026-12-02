# Mastra Agent

A Shortcut agent whose loop runs in your own process, built with [Mastra](https://mastra.ai). Shortcut's agent sessions reach the agent through the [Chat SDK Adapter](../chat-sdk-adapter), which Mastra mounts as a channel. The agent's tools come from [Shortcut's MCP server](https://mcp.shortcut.com/mcp), called with the agent's own OAuth token, so it reads and changes the workspace as itself.

For the platform itself (OAuth, webhooks, app review), see [docs/open-agents.md](../docs/open-agents.md).

## What it does

When someone assigns the agent a Story or Epic, mentions it, or replies to it, Shortcut opens an agent session and sends `session.created`. The adapter turns it into a Chat SDK message, and Mastra runs the agent on it: the opening prompt, the Story or Epic, and the context Shortcut sent. The agent's reply becomes the turn's `response`. Each tool call shows as an ephemeral `thought` while it runs. A reply in Shortcut (`session.prompted`) continues the same conversation, and Mastra's memory keeps the earlier turns.

| File | What it holds |
|---|---|
| `src/mastra/agent.ts` | The agent: instructions, model, tools, memory, and the Shortcut channel |
| `src/mastra/index.ts` | Configuration, the MCP client, the OAuth callback, and the `Mastra` instance |
| `src/credentials.ts` | The credential file, with token refresh |
| `src/app.ts`, `src/server.ts` | The HTTP server, through Mastra's Hono adapter |

The server answers two routes. `POST /api/agents/shortcut/channels/shortcut/webhook` takes Shortcut's deliveries, and `GET /oauth/callback` completes the install. Every other Mastra route under `/api` answers 404, because those routes run the agent for any caller with your model key and the agent's Shortcut token.

## Set up

1. Create an agent app in Shortcut from the **Agents** page. Note its client id, client secret, and webhook secret.
2. Set the app's webhook URL to `{base}/api/agents/shortcut/channels/shortcut/webhook` and its OAuth redirect URL to `{base}/oauth/callback`, where `{base}` is the public URL of this server. Locally, expose port 4111 with a tunnel such as `cloudflared tunnel --url http://localhost:4111`.
3. Build the adapter, then install this demo. The adapter is installed as a copy of its built `dist/` (see `.npmrc`), so run `npm ci` here again after you change the adapter.

   ```bash
   (cd ../chat-sdk-adapter && npm ci && npm run build)
   npm ci
   ```

4. Copy `.env.example` to `.env` and fill it in. `ALLOWED_WORKSPACE_ID` is the one workspace the agent serves.
5. Start the server with `npm start` (or `npm run dev` to restart on changes).
6. Activate the app in your workspace from the **Activation** section of its page. The OAuth callback stores the credentials in `.credentials.json` and turns on agent sessions.

The model is Anthropic's `claude-sonnet-5-5`. Set `MODEL` to use another Anthropic model.

## Test

```bash
npm test          # a signed session.created through Mastra's webhook route, with a mock model and a mock Shortcut API
npx tsc --noEmit
```

## Limits

- **One process.** The adapter keeps each session's turn in memory, and Mastra's storage and memory are in memory too. A restart forgets them; the next prompt in a session starts a fresh turn and conversation. Run one instance.
- **One workspace.** One MCP client holds one token, so the OAuth callback refuses any workspace but `ALLOWED_WORKSPACE_ID`.
- **Approvals.** Shortcut has no approval buttons, so the channel hides tool cards, and Mastra then approves any tool that requires approval without asking.
- **Stop.** A stop answers `Stopped.` at once, but Mastra does not abort the run. It keeps going until it ends, and the adapter drops what it posts.
- **Failures.** When the run fails, the turn's `response` says so and points to the server logs. Mastra logs the failure itself, and its log of a model API error includes the request it sent, so treat the logs as holding conversation content.
