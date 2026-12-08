# Shortcut Open Agent Demos

[![CI](https://github.com/useshortcut/agent-demos/actions/workflows/ci.yml/badge.svg)](https://github.com/useshortcut/agent-demos/actions/workflows/ci.yml)

Reference implementations for [Shortcut Open Agents](https://shortcut.com), the platform for building agents that live inside a Shortcut workspace.

An agent is a web service you own. Shortcut sends it signed webhooks when something happens in the workspace, or when someone assigns it a story, @-mentions it, or replies to one of its comments. The agent calls back into the Shortcut API to do its work. These demos are small, complete examples of that loop.

Here is our internal Triage Agent automatically calling [Devin Bridge](./devin-bridge) to fix a bug:

![A Story comment thread in Shortcut. Triage Agent @-mentions Devin Bridge and asks it to implement the Story and open a PR. Devin Bridge replies in the thread with the PR link, a correction to the Story, and the fix it made.](./docs/images/devin-bridge-session.png)

## Demos

| Demo | Stack | What it shows |
|---|---|---|
| [Quote Agent](./quote-agent) | Workers, Hono, Durable Object | The interaction lifecycle: install, verified webhooks, threaded replies, and deduplicated deliveries. Posts a random quote when assigned, mentioned, or replied to. |
| [Estimate Guardian](./estimate-guardian) | Workers, Hono, Durable Object | Enforcing a rule from observer webhooks. Bounces stories started without an estimate, using the action's `changes` diff and durable recovery. |
| [Team Cop](./team-cop) | Workers, SQLite Durable Object | The same observer pattern in plain JavaScript. Comments when a story is created or started without a Team, with durable retries. |
| [Slowpoke](./slowpoke) | Workers, SQLite Durable Object, Cron Trigger | An agent with no webhook. At install and then daily, it warns on Stories in progress for more than three weeks and moves them to their workflow's cancelled state at four weeks. A reply to the warning postpones the cancel by a week. |
| [Devin Bridge](./devin-bridge) | Workers, Hono, SQLite Durable Objects | A third-party agent on agent sessions. Relays each Shortcut session to a Devin session: progress, questions, answers, follow-ups, and stop. |
| [Claude Bridge](./claude-bridge) | Workers, Hono, SQLite Durable Objects | Devin Bridge's shared core on Claude Managed Agents. A general agent defined in `agent.json`: questions through an `ask_user` tool, and a stop that keeps the session. |
| [OpenAI Bridge](./openai-bridge) | Workers, Hono, SQLite Durable Objects | The same agent-session bridge on Devin Bridge's shared core, relaying to the OpenAI Agents API. A stop cancels the turn and keeps the session. |
| [Chat SDK Adapter](./chat-sdk-adapter) | Node, Vercel Chat SDK | Turns agent sessions into Chat SDK threads, so any Chat SDK bot can be a Shortcut agent. Each turn's last reply becomes its response. |
| [Mastra Agent](./mastra-agent) | Node, Mastra, Chat SDK adapter | A Mastra agent in your own process, with tools from Shortcut's MCP server. |

## Docs

- [Shortcut Open Agents overview](./docs/open-agents.md): concepts, payload shapes, interaction triggers, and the app review lifecycle.
- [`@shortcut/client`](https://github.com/useshortcut/shortcut-client-js): the official JavaScript client. `@shortcut/client/v4` covers the API, the agent OAuth flow, and token refresh; `@shortcut/client/webhooks` verifies deliveries and types their payloads. Every demo uses it.
- [Shortcut REST API](https://developer.shortcut.com/api/rest/v3): the full API reference.

## Building your own

1. Create an agent app in Shortcut from the **Agents** page (**Add an agent** under **Agents Built By Your Organization**). You get a client id, a client secret, and a webhook secret.
2. Stand up a service with two public endpoints, an OAuth redirect target and a webhook receiver, and register their URLs on the app.
3. Activate the app in your workspace from the **Activation** section of its page and complete the OAuth flow.
4. Verify the `Shortcut-Signature` header, which covers `Shortcut-Timestamp`, `Shortcut-Delivery`, and the body, on every delivery before acting on it.

`@shortcut/client` does the mechanical parts of steps 2 to 4: `ShortcutOAuth` completes the install and refreshes tokens, `ShortcutV4Client` calls the API and walks cursor-paged lists, and `ShortcutWebhookClient` verifies and parses each delivery. What is left for your service is storing credentials and the rule itself.

Quote Agent implements all four steps. Start there.

## Contributing

Each demo is self-contained in its own directory with its own README and dependencies. Keep them small and focused on one idea, so each one reads end to end.

CI runs each demo's tests, its TypeScript check where it has one, the [local Cloudflare runtime smoke tests](./runtime-tests/README.md), and a deploy dry run. The two Node projects, Chat SDK Adapter and Mastra Agent, get their tests, lint, and TypeScript check. Run `npm run test:runtime` inside a demo to exercise its real Worker configuration against a mock Shortcut API.

## License

[MIT](./LICENSE). Use these as a starting point for your own agents.
