# Slowpoke

A Shortcut agent that warns on Stories that have been **in progress for more than three weeks**:

> @ada This Story has been in progress for 22 days, since Nov 16, 2026. Slowpoke will move it to Cancelled on Dec 15, 2026. Reply here if it's still needed and that pushes the date back a week.

At four weeks, it **moves the Story to its workflow's cancelled state** and says so in the warning's thread:

> @ada Moved to Cancelled after 29 days in progress. Move it back if it's still needed.

Slowpoke changes Stories. It moves each one it cancels to a done state in the Story's own workflow, and changes nothing else. To undo a cancel, move the Story back to the state it was in. Slowpoke sees that a person moved it back after the cancel and never cancels it again for that start. To keep a Story from being cancelled, reply to the warning. Each reply from a person pushes the cancel back a week.

Each warning and notice starts by @-mentioning the Story's owners who are people, so they get an alert. Owners that are agents or disabled members are left out, and a Story with no such owner gets the text alone. The comment also notifies the Story's followers, which include its requester by default. For agents that react to webhooks, see [Team Cop](../team-cop) and [Estimate Guardian](../estimate-guardian). For the platform itself, see [docs/open-agents.md](../docs/open-agents.md).

## How it works

Time passing sends no webhook, so a Cloudflare Cron Trigger drives Slowpoke instead. It has no `/webhook` endpoint.

- When a workspace installs Slowpoke, it checks that workspace right away. After that, once a day (`0 14 * * *`, 14:00 UTC), it searches each connected workspace for `is:started` Stories and reads every page of the results. Search has no operator for a start date, so Slowpoke filters the results itself.
- A Story is in progress when it is started, not completed, and not archived. Its start is `started_at_override` when that is set, and `started_at` otherwise. A Story whose start is more than `WARN_AFTER_DAYS` days ago is stale.
- Each stale Story and start goes into a queue in a SQLite Durable Object. The search index can lag, so a Durable Object alarm re-reads each Story before acting. If the Story is finished, archived, deleted, or has a new start, Slowpoke drops it.
- The comments are the record. Slowpoke marks each comment it writes with an `external_id` such as `slowpoke:warn:<start>`, and finds its comments by that marker and its own author id. Before each step it reads its warning, a top-level comment, and the replies in the warning's thread. A failed read never counts as "no comment".
- With no warning for this start, Slowpoke reads the states of the Story's own workflow and posts a warning that names the cancel state. The cancel is then due at the latest of three times: `CANCEL_AFTER_DAYS` after the start, `CANCEL_AFTER_DAYS - WARN_AFTER_DAYS` days after the warning, and the same number of days after the latest reply in the thread from a person. With the defaults, that grace period is a week. On the first run in a workspace with many old Stories, each one gets a warning and is cancelled a week later, never on the spot.
- Replies from Slowpoke and from agents do not postpone the cancel. To find the latest reply from a person, Slowpoke reads reply authors newest first, up to five, and stops at the first person.
- When the cancel is due, Slowpoke reads the states of the Story's own workflow. It never moves a Story to another workflow. The cancel state is the done-type state whose name matches the earliest of `CANCEL_STATE_NAMES`, compared without regard to case or surrounding spaces. If none matches, it is the furthest-right done-type state on the workflow's board. Slowpoke posts the cancel notice in the warning's thread, then moves the Story. The notice comes first, as in Estimate Guardian. If the move fails, the retry finds the notice and only moves the Story.
- If the workflow has no done-type state at all, Slowpoke posts no warning. It says so once, in a top-level comment, and leaves the Story as it is for this start.
- Without the Create Stories scope, Slowpoke still warns, but when the cancel is due it posts nothing and moves nothing. It logs `Slowpoke cannot move Stories: click Activate again to grant Create Stories` and checks again the next day.
- If the notice exists and the Story is in progress again, Slowpoke compares the Story's `moved_at` with the notice. A later move means a person reopened the Story, and Slowpoke stops for this start. An earlier one means its own move never happened, and it moves the Story again.
- If someone deletes the warning, the next check posts a new one, and the cancel waits a week from that.
- If restarting a Story resets its start, the new start gets its own warning once it is stale. If not, the Story keeps one thread.
- Before it posts, Slowpoke reads the member record of each owner on the re-read Story, up to five. Agents built on webhooks take an @-handle from the delivery's actor, but Slowpoke has no delivery, and a Story's `owners` list can't tell a person from an agent. Each alarm reads a member once, however many Stories share it, and keeps nothing.
- One alarm handles at most two Stories and schedules the rest. The Workers free plan allows 50 subrequests per invocation. A cancel takes up to 16: read the Story, list its comments, list the warning's replies, five reply-author reads, read the workflow's states, five owner reads, post the notice, and move the Story. A possible token refresh makes 17.
- A failed check is retried up to five times with backoff. After that the Story waits for the next daily sweep, which gives it a fresh set of attempts if it is still in progress. An outage delays a warning or a cancel by a day at most.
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
   - **OAuth Scopes**: Read, Create Stories (to move Stories to the cancelled state), and Create Comments.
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

4. Click **Activate** under **Activation** on the agent app page. On the consent screen, allow Read, **Create and update stories**, and **Create and update story comments**.

5. Run `npm run tail` and look for `Slowpoke connected` with `scopes: ['read', 'story-write', 'comment-write']`, then `Slowpoke sweep` for the check at install. `GET /` is only a health check. Workspace and queue details are in the logs.

A workspace that connected Slowpoke before it cancelled Stories granted only Read and Create Comments. Click **Activate** again in that workspace to grant Create Stories. Until then, Slowpoke warns but does not cancel: when a cancel is due, it logs that the scope is missing and checks again the next day. A grant that never reported its scopes is treated as unknown, and Slowpoke tries the move.

Three settings in `wrangler.toml` control the rule:

- `WARN_AFTER_DAYS` (default 21) is how long a Story is in progress before the warning.
- `CANCEL_AFTER_DAYS` (default 28) is how long it is in progress before the cancel. It must be greater than `WARN_AFTER_DAYS`. The difference is the grace period after the warning and after each reply from a person.
- `CANCEL_STATE_NAMES` (default `Cancelled,Canceled`) lists the names of the cancel state in order of preference, separated by commas. The first name that matches a done-type state in the Story's workflow wins. With no match, Slowpoke uses the furthest-right done-type state on the workflow's board, so check which state that is in each workflow. For example, add `Won't Fix` if the last done state in a workflow is one you don't want, such as `Can't Reproduce`.

To change a setting, edit it and deploy again. If a day count is not a positive whole number, `CANCEL_AFTER_DAYS` is not greater than `WARN_AFTER_DAYS`, or `CANCEL_STATE_NAMES` names no state, Slowpoke logs an error and skips the run, including the check at install, though the install itself still succeeds. Warnings and cancels that come due wait until a run with good settings.

## Try it

Slowpoke checks a workspace as soon as you activate it, so stale Stories get their warning right away. The first cancels come a week later. After that it runs daily at 14:00 UTC. To run it again sooner, activate it again, change `crons` in `wrangler.toml` and deploy again, or run it locally as shown below. Activating again never posts a second warning.

To try a cancel without waiting a week, deploy to a test workspace with lower settings, such as `WARN_AFTER_DAYS = "1"` and `CANCEL_AFTER_DAYS = "2"`.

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

The tests cover the warning threshold and the start override, one warning per start across runs and restarts, the three times that bound the cancel, postponing by a reply from a person and not by one from Slowpoke or an agent, the cancel notice before the move and in the thread, the choice of cancel state, a workflow with none, a move that failed after its notice, a Story a person reopened, Stories that change or finish between checks, which owners are mentioned and the five-owner cap, search pagination and a failed page, the retry cap, the two-Story batch, bad settings, token refresh, the OAuth callback, and the check at install. `test:runtime` runs the real install check and cron handler in local `workerd`, including a warning, a cancel notice, and the move. The deploy check bundles the Worker without publishing it.

## Logging

A failed API call is logged as `Shortcut API request rejected` with its method, endpoint path, status, and a provider error code when there is one. Bodies, query strings, tokens, and comment text are never logged. Each run logs `Slowpoke sweep` with the number of started and stale Stories per workspace. Each warning, cancel, and stop is logged with its workspace, Story, and start.
