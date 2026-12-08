# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## What this repo is

Reference implementations for Shortcut Open Agents — web services that receive signed webhooks from a Shortcut workspace and call back into the Shortcut v4 API. Each demo lives in its own top-level directory with its own `package.json` and README, and is meant to be small, readable end to end, and focused on one idea (per the root README's contributing note).

- `estimate-guardian/` — observer-only agent: blocks stories from being started without an Estimate (comments at the mover, reverts the state).
- `quote-agent/` — interaction-triggered agent: posts a random quote when assigned, @-mentioned, or replied to. Shows the full lifecycle including threaded replies.
- `docs/open-agents.md` — the platform reference: payload shapes (observer vs. interaction envelopes), trigger semantics, review lifecycle. Read this before touching webhook-handling code.
- `devin-bridge/` — agent-session agent: relays each Shortcut agent session (`session.created`, `session.prompted`, stop) to a Devin v3 session and publishes progress, questions, and outcomes as idempotent activities. A `Workspace` SQLite Durable Object owns credentials and serializes refresh. A `Session` object per Shortcut session runs an inbox, an outbox, and an alarm loop over the pure state machine in `src/core/bridge.ts`. No KV. See its README.
- `claude-bridge/` — agent-session agent on the same `src/core/` as Devin Bridge: relays each Shortcut agent session to a Claude Managed Agents session through `@anthropic-ai/sdk`. The session opens empty and the opening request is its first message; `ask_user` custom tool calls become elicitations and replies go back as their results; a stop sends `user.interrupt` and keeps the session. `src/backend.ts` is the adapter. `npm run setup` creates the agent from `agent.json`. See its README.
- `openai-bridge/` — agent-session agent on the same `src/core/` as `devin-bridge/`. `npm run core:sync` keeps the copies identical, so never edit one copy alone. `src/backend.ts` relays each Shortcut session to an OpenAI Agents API session through the `openai` SDK wrapper in `src/agents.ts`. The create carries the opening text, a stop cancels the turn and keeps the session, and the agent's `ask_user` function (in `agent.json`, saved with `npm run setup`) is answered as a function result. No card link. Its README lists the assumptions no live run has checked yet.
- `chat-sdk-adapter/` — `@shortcut/chat-sdk-adapter`, a Vercel Chat SDK adapter that turns agent sessions into Chat SDK threads. Plain Node, no Workers. Chat SDK has no "turn done" call, so it holds each reply and writes the last one as the turn's `response` when the session's last handler settles; earlier replies become `thought`s. Turn state lives in memory, one process. `npm test` builds `dist/` and drives a real `Chat` against a mock Shortcut API in `test/shortcut-mock.mjs`. See its README.
- `mastra-agent/` — a Mastra agent served by Mastra's Hono adapter, with the Chat SDK adapter as its channel and tools from Shortcut's MCP server. One workspace (`ALLOWED_WORKSPACE_ID`), credentials in a gitignored JSON file. It installs `../chat-sdk-adapter` as a copy of its built `dist/` (`install-links` in `.npmrc`), so build the adapter before `npm ci` and reinstall after changing it. See its README.
- `slowpoke/` — cron-driven agent with no webhook: a daily Cron Trigger, and each install for its own workspace, searches `is:started` Stories, and a SQLite Durable Object queues each one in progress for more than `STALE_AFTER_DAYS` (28) days. Its alarm re-reads the Story and comments once per start (`started_at_override ?? started_at`), then replies in that comment's thread every `FOLLOW_UP_DAYS` (7) days while the Story stays in progress. Before every post it reads its own thread: its earliest top-level comment since that start, then that comment's replies. Each post @-mentions the Story's owners who are people. With no delivery to take a handle from, Slowpoke is the one demo that reads members: up to five per Story, each read at most once per alarm. TypeScript, no Hono or KV. See its README.
- `team-cop/` — observer agent that comments when stories are created or started without a Team. Uses a SQLite Durable Object for credentials, receipts, and capped alarm retries. Plain JavaScript, no Hono or KV; run `npm test`, `npm run dev`, and `npm run deploy:check` from its directory. The Hono/KV conventions below apply to Quote Agent and Estimate Guardian. Devin Bridge uses Hono but no KV, and its README documents its commands, secrets, and state machine.

## General principles

- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Validate unknown values once, at the boundary that owns them (API input, config, external data). Pass typed values inward. Do not defensively revalidate values already guaranteed by a schema, constructor, or type.
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear name that makes the caller easier to read.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.
- In tests, exercise the actual implementation. Do not duplicate the code's logic in the test to compute expected values.

## Commands

For Quote Agent and Estimate Guardian, run everything from inside the demo directory you're working on (`estimate-guardian/` or `quote-agent/`). Devin Bridge adds `npm run test:runtime` and has no KV namespace; see `devin-bridge/README.md`.

```bash
npm install
npm run dev          # wrangler dev --local, serves http://localhost:8787
npm run deploy       # wrangler deploy
npm test             # regression tests with mock Shortcut responses
npx tsc --noEmit     # strict type check
```

Local dev needs `.dev.vars` (copy from `.dev.vars.example`). Webhook signatures are always required, including locally; there is no bypass flag. `SHORTCUT_API_BASE` overrides the API host for local testing and should not be set in production.

Deployment also requires a KV namespace (`npx wrangler kv namespace create TOKENS`, ids go in `wrangler.toml`) and secrets pushed via `npx wrangler secret put` (CLIENT_ID, CLIENT_SECRET, WEBHOOK_SECRET, REDIRECT_URI). See each demo's README for the full sequence.
Quote Agent additionally declares a SQLite Durable Object for serialized interaction delivery receipts; deploy its updated Wrangler configuration along with its code. Existing OAuth credentials remain in `TOKENS`.
Estimate Guardian also declares a SQLite Durable Object per workspace/Story for warning/revert progress and bounded recovery alarms. Deploy its `ESTIMATE_GUARDIAN_STORIES` binding and `v1` migration with the code; OAuth credentials stay in `TOKENS`.

## Lint

`.oxlintrc.json` at the root holds the rules for every demo's `src/`, and `lint/` holds the linter and three rules of this repo's own: `switch-on-discriminant`, `paginate-v4-lists`, and `log-only-summaries`. Run `npm ci && npm run lint` in `lint/`, after `npm ci` in the demos. See `lint/README.md`. When a mistake could have been caught by a rule, add the rule with a fixture of the mistake instead of adding a sentence here.

## Architecture

Estimate Guardian reads `estimate,workflow_state`, treats zero as estimated, and reacts to workflow-state or estimate updates (not Team-only changes). Team Cop independently handles Team membership reminders without changing workflow state.

Quote Agent and Estimate Guardian are Cloudflare Workers with Hono entrypoints (`src/index.ts`), and share the same OAuth/KV skeleton:

- **Endpoints**: `GET /oauth/callback` (token exchange), `POST /webhook` (delivery receiver), `GET /` (health only; it is unauthenticated, so it never lists connected workspaces). In these two demos both handlers return 503 until all four secrets are set, and the webhook caps bodies at 2 MB. Each bridge has its own secrets and its own rule, in its README.
- **Storage**: one KV namespace bound as `TOKENS`. Credentials are stored per workspace at `creds:{workspace_id}` as `{token, slug, refreshToken, expiresAt, memberId, scopes?, capabilities?}`. `memberId` is the agent's own `permission_id` from the OAuth token response; `scopes` is absent for records saved before scopes were reported, and `capabilities` (`{assignable, mentionable}`, Quote Agent only) is absent for records saved before it was reported. Absent means unknown, never off.
- **Shortcut client**: every demo uses `@shortcut/client` (3.6.0+). `ShortcutV4Client` from `@shortcut/client/v4` makes the API calls (`client.workspace(slug)` binds the slug; a failed request rejects with the `Response`, narrowed by `isShortcutV4RequestError`), `ShortcutOAuth` does the code exchange and refresh, and `ShortcutWebhookClient.verifyBody` from `@shortcut/client/webhooks` verifies the signature and validates the delivery envelope. Pass `timeoutMs: 15_000` to `ShortcutV4Client` and `ShortcutOAuth`; the library aborts each request, including refresh waits, retries, and reading its body, with a `TimeoutError`, reads every body exactly once, and URL-encodes path parameters, so hand it raw ids. Pass `refresh: { expiresAt, run }` to `ShortcutV4Client` and it rotates the token itself (before a request within five minutes of expiry and once more on a 401, then retries); `run` refreshes with `ShortcutOAuth`, persists, and returns the new token. A rejected request's `error` is the parsed body, the raw text of a non-JSON body, or `null`, and its `request` names the method and pathname; log `summarizeShortcutV4Error(error)` and nothing else from it.
- **Auth**: OAuth authorization-code flow against `/oauth-authorization-code-flow/token`, via `ShortcutOAuth`. The demos own credential storage and the `refresh.run` callback; the client owns when to refresh and the retry.
- **Webhook verification**: `Shortcut-Signature` is the hex HMAC-SHA256 of `{Shortcut-Timestamp}.{Shortcut-Delivery}.{body}`, and a timestamp more than 300 seconds off is rejected. Since 3.6.0 the client rejects a delivery signed only with the deprecated `Payload-Signature` with a 401 by default, and Shortcut no longer sends that header. Don't pass `allowLegacySignature: true`. The demos read the body with their own size cap (413 before verifying) and hand the bytes and request headers to `verifyBody`, which rejects bad or stale signatures (401) and payloads missing the delivery envelope (400). Validation pings `{ "type": "validation" }` pass through it.
- **API base**: `https://api.app.shortcut.com/api/v4/{workspace_slug}/...`, overridable with `SHORTCUT_API_BASE`. Lists are cursor-paged: `client.paginate(list)` follows `next_page_url`, sends only `cursor` and `fields` on later pages, and fails closed on unsafe links, repeated cursors, and missing pages. The default page size is 10; the demos ask for 100 on the first page.

### Invariants that matter when editing

- **Only story update actions carry a diff.** `changes` (same `attribute`/`adds`/`removes` shape as v4 history entries) is on story `update` actions only. An absent key means *unavailable* (degraded delivery or uncovered entity type), never *unchanged*; `[]` means nothing tracked changed. Estimate Guardian filters on it before any API call (`couldBreachRule`) and reads the previous workflow state from it, falling back to `GET /stories/{id}/history` when absent. From either source, `removes` is only trustworthy when `adds[0].id` matches the entity's current value — otherwise it describes an older change. Current state always comes from re-reading the entity.
- **`uri` on actions is deprecated.** Read `app_url`; `uri` is frozen and not present for newer entity types.
- **Address people from the delivery.** `actor.mention_name` carries the acting member's @-handle when they have one; fall back to a sanitized `displayable_name` and never fetch the member for it.
- **Agents see their own writes.** Every write comes back as a fresh observer delivery. Two defenses, both required: drop deliveries where `actor.member_id` equals the stored `memberId`, and check for the durable effect of a past run (estimate-guardian scans for its own warning comment via `WARNING_MARKER`) so retries/restarts can't double-write.
- **`fields` query params are load-bearing.** Every v4 endpoint takes `fields`; unrequested fields are never calculated, and unknown field names are a 400 (not ignored). In estimate-guardian, each `*_FIELDS` constant sits directly above the TypeScript type it fills — change one, change the other. Writes request `fields=id` only.
- **Estimate Guardian's ordering: comment before revert.** If the comment fails, the revert is skipped. The per-Story coordinator persists the operation and alarm before posting, then records confirmed warning versus completed revert. Alarms retry only that operation (initial attempt plus five retries, within five minutes), re-reading the current Story immediately before each PATCH. Ordinary old warnings never authorize recovery. Webhooks await the coordinator so recovery is durable before acknowledgment; no `waitUntil`-only recovery.
- **Don't cache failure.** Estimate Guardian caches started-state ids in KV for an hour, but never caches an empty lookup result — that would silently disable the agent.
- **Don't use partial lists.** `client.paginate` fails closed on HTTP failures, malformed pages, unsafe continuation URLs, and loops; callers must let that rejection propagate. An incomplete comment scan must never mean "not already posted."
- **Never log library errors whole.** A rejected v4 request is a `Response` whose `error` body can echo request content; log `summarizeShortcutV4Error(error)` (method, pathname, status, identifier-shaped `tag`/`error` codes) and, for `ShortcutOAuthError`, the status and identifier-shaped `error` code. Never log free-form messages.
- **Quote Agent deduplicates interactions, not stories.** Repeated delivery of the same interaction must not post twice; a genuinely new mention, assignment, or reply should still get a quote. Serialize receipt checks and writes and use the remote comment marker to recover interrupted posts.
- **Safe diagnostics.** Bound outgoing request durations and log only the library's failure summary, so credentials, OAuth code/state, cursor values, and request content never reach a log. Persist granted OAuth scopes without treating an older credential record's missing scope as a known grant, and the same for `capabilities`: Quote Agent warns when a reported capability is off, never when it is unreported.
