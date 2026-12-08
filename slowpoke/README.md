# Slowpoke

A Shortcut agent that comments on Stories that have been **in progress for more than four weeks**:

> @ada This Story has been in progress for 41 days, since Oct 28, 2026. If it's still moving, a quick update here helps; if it's stuck, consider splitting it or noting what's blocking it.

Then, **every week** while the Story stays in progress, it replies in that comment's thread:

> @ada Still in progress: 48 days since Oct 28, 2026.

It never changes the Story. Each comment and reply starts by @-mentioning the Story's owners who are people, so they get an alert. Owners that are agents or disabled members are left out, and a Story with no such owner gets the text alone. The comment also notifies the Story's followers, which include its requester by default. For agents that react to webhooks, see [Team Cop](../team-cop) and [Estimate Guardian](../estimate-guardian). For the platform itself, see [docs/open-agents.md](../docs/open-agents.md).

## How it works

Time passing sends no webhook, so a Cloudflare Cron Trigger drives Slowpoke instead. It has no `/webhook` endpoint.

- When a workspace installs Slowpoke, it checks that workspace right away. After that, once a day (`0 14 * * *`, 14:00 UTC), it searches each connected workspace for `is:started` Stories and reads every page of the results. Search has no operator for a start date, so Slowpoke filters the results itself.
- A Story is in progress when it is started, not completed, and not archived. Its start is `started_at_override` when that is set, and `started_at` otherwise. A Story whose start is more than `STALE_AFTER_DAYS` days ago is stale. `STALE_AFTER_DAYS` is set in `wrangler.toml` and defaults to 28.
- Each stale Story and start goes into a queue in a SQLite Durable Object. The search index can lag, so a Durable Object alarm re-reads each Story before acting. If the Story is finished, archived, deleted, or has a new start, Slowpoke drops it.
- The comments are the record. Before it posts, Slowpoke reads every comment on the Story and looks for its own earliest top-level comment posted at or after the start. That comment starts its thread. With no thread, Slowpoke posts the first comment. With one, it reads the thread's replies, and it replies when its own latest comment in the thread is at least `FOLLOW_UP_DAYS` days old. Replies from other people do not reset that clock. A failed read never counts as "no comment".
- After each check the Story stays queued, due again `FOLLOW_UP_DAYS` days after Slowpoke's latest comment in the thread. The daily search drops it once it is no longer stale, and so does the alarm if it sees the change first.
- If someone deletes Slowpoke's first comment, the next check starts a new thread.
- If restarting a Story resets its start, the new start gets its own thread once it is stale. If not, the Story keeps one thread.
- Before it posts, Slowpoke reads the member record of each owner on the re-read Story, up to five. Agents built on webhooks take an @-handle from the delivery's actor, but Slowpoke has no delivery, and a Story's `owners` list can't tell a person from an agent. Each alarm reads a member once, however many Stories share it, and keeps nothing.
- One alarm handles at most five Stories and schedules the rest. The Workers free plan allows 50 subrequests per invocation. Each Story takes up to four (read it, list its comments, list the thread's replies, post), five member reads, and a possible token refresh.
- A failed check is retried up to five times with backoff. After that the Story waits for the next daily sweep, which gives it a fresh set of attempts if it is still in progress. An outage costs at most a day of follow-ups.
- If one workspace's search fails, Slowpoke logs the failure and leaves that workspace's queue unchanged. The other workspaces still run.
- Slowpoke is TypeScript on one SQLite Durable Object, with no Hono and no KV. It uses `@shortcut/client` for API calls, pagination, and token refresh through its `refresh.run` callback.

## Setup

Requires Node 22.13 or newer and a Cloudflare account. From this directory:

1. Install, log in, and deploy. Wrangler creates the Durable Object and the cron trigger on first deploy. There are no KV IDs to copy.

   ```sh
   npm ci
   npx wrangler login
   npm test
   npm run deploy
   ```

   Note the URL that Wrangler prints, in the form `https://shortcut-slowpoke-agent.<your-subdomain>.workers.dev`.

2. In Shortcut, open **Agents** in the sidebar and click **Add an agent** under **Agents Built By Your Organization**:

   - **Name**: Slowpoke. **Handle**: `slowpoke`.
   - **OAuth Scopes**: Read and Create Comments.
   - **Capabilities**: none. Nobody needs to assign or mention Slowpoke.
   - **Redirect URIs**: `https://<your-worker>.workers.dev/oauth/callback`
   - **Webhook URL**: leave it empty. Slowpoke does not receive events, and activation does not need a webhook.

   Keep the client ID and client secret for the next step.

3. Push the secrets. Wrangler prompts for each value:

   ```sh
   npx wrangler secret put CLIENT_ID
   npx wrangler secret put CLIENT_SECRET
   npx wrangler secret put REDIRECT_URI
   ```

   `REDIRECT_URI` must match the redirect URI saved in Shortcut. Until all three are set, `/oauth/callback` returns 503 and the cron run is skipped.

4. Click **Activate** under **Activation** on the agent app page. On the consent screen, allow Read and **Create and update story comments**.

5. Run `npm run tail` and look for `Slowpoke connected` with `scopes: ['read', 'comment-write']`, then `Slowpoke sweep` for the check at install. `GET /` is only a health check. Workspace and queue details are in the logs.

Two settings in `wrangler.toml` control the timing. `STALE_AFTER_DAYS` (default 28) is how long a Story is in progress before the first comment. `FOLLOW_UP_DAYS` (default 7) is the time between replies. To change either, edit it and deploy again. If either value is not a positive whole number, Slowpoke logs an error and skips the run, including the check at install, though the install itself still succeeds. Follow-ups that come due wait until a run with good values.

## Try it

Slowpoke checks a workspace as soon as you activate it, so stale Stories get their first comment right away. After that it runs daily at 14:00 UTC. To run it again sooner, activate it again, change `crons` in `wrangler.toml` and deploy again, or run it locally as shown below. Activating again never posts a second first comment.

## Local development

```sh
cp .dev.vars.example .dev.vars   # fill in the app credentials and your tunnel's /oauth/callback URL
npm run dev
```

`npm run dev` runs `wrangler dev --local --test-scheduled` on port 8787. Point a tunnel at it, register the tunnel's redirect URL on the agent app, and activate once. Then start a run:

```sh
curl "http://localhost:8787/__scheduled?cron=0+14+*+*+*"
```

Local Durable Object state in `.wrangler/` is separate from deployed state. Set `SHORTCUT_API_BASE` only when you deliberately test another environment.

## Checks

```sh
npm test
npx tsc --noEmit
npm run test:runtime
npm run deploy:check
```

The tests cover the stale rule and its threshold, the start override, one thread per start across runs and restarts, which existing comments count, weekly replies and the comment that sets their clock, a deleted first comment, which owners are mentioned and the five-owner cap, search pagination and a failed page, Stories that change or finish between checks, the retry cap, the five-Story batch, bad settings, token refresh, the OAuth callback, and the check at install. `test:runtime` runs the real install check and cron handler in local `workerd`, including a threaded reply. The deploy check bundles the Worker without publishing it.

## Logging

A failed API call is logged as `Shortcut API request rejected` with its method, endpoint path, status, and a provider error code when there is one. Bodies, query strings, tokens, and comment text are never logged. Each run logs `Slowpoke sweep` with the number of started and stale Stories per workspace.
