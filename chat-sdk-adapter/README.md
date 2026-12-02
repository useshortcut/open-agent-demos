# Chat SDK Adapter

A [Vercel Chat SDK](https://chat-sdk.dev) adapter that turns Shortcut agent sessions into Chat SDK threads. Any Chat SDK bot can then be a Shortcut agent: its mention and message handlers receive each session prompt, and what they post shows up in the session's Activity Feed. [Mastra Agent](../mastra-agent) uses it.

The package is `@shortcut/chat-sdk-adapter`. It is private for now, so depend on it from this repository with `"@shortcut/chat-sdk-adapter": "file:../chat-sdk-adapter"`.

For the session protocol itself, see [docs/open-agents.md](../docs/open-agents.md).

## Use it

```ts
import { Chat } from 'chat';
import { createMemoryState } from '@chat-adapter/state-memory';
import { createShortcutAdapter } from '@shortcut/chat-sdk-adapter';

const shortcut = createShortcutAdapter({
  webhookSecret: process.env.WEBHOOK_SECRET,
  // Called before every API call, so your code owns storage and token refresh.
  credentials: async (workspaceId) => {
    const { token, slug } = await loadCredentials(workspaceId);
    return { accessToken: token, workspaceSlug: slug };
  },
});

const chat = new Chat({ adapters: { shortcut }, state: createMemoryState(), userName: 'my-agent' });

chat.onNewMention(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});

// Your webhook route:
//   return chat.webhooks.shortcut(request, { waitUntil });
// Your OAuth callback, after storing the credentials:
//   await shortcut.enableSessions(workspaceId);
```

The thread id is `shortcut:{workspaceId}:{sessionId}`.

## How a turn maps to activities

Shortcut wants exactly one `response` or `error` per turn, and Chat SDK has no call that says a turn is done. So the adapter holds each reply instead of writing it:

| The handler | Shortcut gets |
|---|---|
| Posts a reply | Nothing yet. The reply is held. |
| Posts another reply | The held reply as a `thought`. The new one is held. |
| Streams text | The text, held as one reply when the stream ends |
| Streams a `task_update` | The text so far as a `thought`, then an `action`. It is ephemeral until the task is `complete` or `error`. |
| Sets a typing status | An ephemeral `thought`, when the status changed |
| Finishes, and no other handler for the session is running | The held reply as the `response`. `Done.` if nothing was held. |
| Throws before posting anything | `error`: `The agent failed before it replied.` |

The first message of a session carries the opening prompt, a line naming the Story or Epic, and the context Shortcut sent with it. Later messages carry the person's reply.

A stop writes `response` `Stopped.` at once and calls `chat.abortTurn`. Anything the handler posts after that is dropped. A 409 from Shortcut means Shortcut ended the turn on its own, so the adapter drops the turn's later writes and does not throw.

Every write carries the session's current turn. When a person replies while a handler is still running, the reply opens a new turn, and the running handler's output answers it.

## Limits

- **One process.** The state of each turn lives in memory. A restart forgets it, and the next prompt starts fresh. Run one instance.
- **No retries.** A failed write is logged with `summarizeShortcutV4Error` and rethrown to the caller. A 429 is not retried.
- **No elicitations, plans, or links.** Replies become `thought` and `response`; questions to the person are plain replies.
- Reactions and deletes throw `NotImplementedError`.

## Test

```bash
npm install
npm test          # builds, then runs the tests against a real Chat and a mock Shortcut API
npx tsc --noEmit
```
