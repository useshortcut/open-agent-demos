import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Chat } from 'chat';
import { createMemoryState } from '@chat-adapter/state-memory';
import { createShortcutAdapter } from '../dist/index.js';
import {
  TOKEN,
  WEBHOOK_SECRET,
  WORKSPACE_ID,
  WORKSPACE_SLUG,
  sessionCreated,
  sessionPrompted,
  signedRequest,
  startShortcutMock,
} from './shortcut-mock.mjs';

const ACTIVITIES_PATH = `/api/v4/${WORKSPACE_SLUG}/agent-sessions/session-1/activities`;

let cleanup = [];
afterEach(async () => {
  await Promise.all(cleanup.map((close) => close()));
  cleanup = [];
});

/** A real Chat with the adapter, wired to a fresh mock Shortcut API. */
async function setup({ onMention, respond, concurrency } = {}) {
  const mock = await startShortcutMock({ respond });
  cleanup.push(mock.close);
  const adapter = createShortcutAdapter({
    webhookSecret: WEBHOOK_SECRET,
    credentials: (workspaceId) => {
      assert.equal(workspaceId, WORKSPACE_ID);
      return { accessToken: TOKEN, workspaceSlug: WORKSPACE_SLUG };
    },
    apiBaseUrl: mock.url,
  });
  const chat = new Chat({
    adapters: { shortcut: adapter },
    state: createMemoryState(),
    userName: 'shortcut-agent',
    logger: 'silent',
    ...(concurrency ? { concurrency } : {}),
  });
  if (onMention) chat.onNewMention(onMention);
  const tasks = [];
  const deliver = (payload, secret) =>
    chat.webhooks.shortcut(signedRequest('https://agent.example/webhook', payload, secret), { waitUntil: (task) => tasks.push(task) });
  // Waits for every handler the adapter handed to waitUntil, including ones added while waiting.
  const settled = async () => {
    for (let seen = 0; seen < tasks.length; seen = tasks.length) await Promise.all(tasks);
  };
  return { mock, deliver, settled };
}

function gate() {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  return { open, opened };
}

test('two posts become a thought, then the response, on the event turn', async () => {
  const { mock, deliver, settled } = await setup({
    onMention: async (thread) => {
      await thread.post('First look.');
      await thread.post('It is a 3.');
    },
  });

  assert.equal((await deliver(sessionCreated())).status, 200);
  await settled();

  const writes = mock.requests.filter((r) => r.method === 'POST');
  assert.deepEqual(writes.map((r) => r.path), [ACTIVITIES_PATH, ACTIVITIES_PATH]);
  assert.ok(writes.every((r) => r.authorization === `Bearer ${TOKEN}`));
  const [thought, response] = mock.activities();
  assert.deepEqual([thought.turn, thought.content], [1, { type: 'thought', body: 'First look.' }]);
  assert.deepEqual([response.turn, response.content], [1, { type: 'response', body: 'It is a 3.' }]);
  assert.notEqual(thought.idempotency_key, response.idempotency_key);
});

test('a stream with a task becomes a thought, two actions, and the response', async () => {
  const { mock, deliver, settled } = await setup({
    onMention: async (thread) => {
      await thread.post(
        (async function* () {
          yield 'Looking it up.';
          yield { type: 'task_update', id: 'search', title: 'Search stories', details: 'dark mode', status: 'in_progress' };
          yield { type: 'task_update', id: 'search', title: 'Search stories', details: 'dark mode', status: 'complete', output: '3 found' };
          yield { type: 'reasoning', text: 'private thoughts' };
          yield 'Three stories match.';
        })(),
      );
    },
  });

  await deliver(sessionCreated());
  await settled();

  assert.deepEqual(
    mock.activities().map(({ content, ephemeral }) => ({ content, ephemeral: ephemeral ?? false })),
    [
      { content: { type: 'thought', body: 'Looking it up.' }, ephemeral: false },
      { content: { type: 'action', action: 'Search stories', parameter: 'dark mode' }, ephemeral: true },
      { content: { type: 'action', action: 'Search stories', parameter: 'dark mode', result: '3 found' }, ephemeral: false },
      { content: { type: 'response', body: 'Three stories match.' }, ephemeral: false },
    ],
  );
});

test('a handler that posts nothing still answers the turn', async () => {
  const { mock, deliver, settled } = await setup({ onMention: async () => {} });

  await deliver(sessionCreated());
  await settled();

  assert.deepEqual(mock.activities().map((a) => [a.turn, a.content]), [[1, { type: 'response', body: 'Done.' }]]);
});

test('a handler that throws before posting ends the turn with an error', async () => {
  const { mock, deliver, settled } = await setup({
    onMention: async () => {
      throw new Error('model unavailable');
    },
  });

  await deliver(sessionCreated());
  await settled();

  assert.deepEqual(mock.activities().map((a) => [a.turn, a.content]), [[1, { type: 'error', body: 'The agent failed before it replied.' }]]);
});

test('a stop answers at once, aborts the turn, and drops the late reply', async () => {
  const release = gate();
  const started = gate();
  let aborted;
  const { mock, deliver, settled } = await setup({
    onMention: async (thread) => {
      started.open();
      await release.opened;
      aborted = thread.signal.aborted;
      await thread.post('Too late.');
    },
  });

  await deliver(sessionCreated());
  await started.opened;
  assert.equal((await deliver(sessionPrompted({ turn: 1, signal: 'stop' }))).status, 200);

  assert.deepEqual(mock.activities().map((a) => [a.turn, a.content]), [[1, { type: 'response', body: 'Stopped.' }]]);

  release.open();
  await settled();
  assert.equal(aborted, true);
  assert.equal(mock.activities().length, 1);
});

test('a redelivered session.created runs the handler once', async () => {
  let runs = 0;
  const { mock, deliver, settled } = await setup({
    onMention: async (thread) => {
      runs++;
      await thread.post('Hello.');
    },
  });
  const event = sessionCreated();

  assert.equal((await deliver(event)).status, 200);
  await settled();
  assert.equal((await deliver(event)).status, 200);
  await settled();

  assert.equal(runs, 1);
  assert.equal(mock.activities().length, 1);
});

test('a prompt that arrives mid-run is answered on the newer turn, once', async () => {
  const release = gate();
  const started = gate();
  const { mock, deliver, settled } = await setup({
    // Mastra's setting: a second message reaches the handler while the first still runs.
    concurrency: 'concurrent',
    onMention: async (thread, message) => {
      // Like Mastra, the follow-up joins the running loop and its own handler returns at once.
      if (message.text === 'Also check the epic.') return;
      started.open();
      await release.opened;
      await thread.post('Checked the story and the epic.');
    },
  });

  await deliver(sessionCreated());
  await started.opened;
  await deliver(sessionPrompted({ turn: 2, body: 'Also check the epic.' }));
  release.open();
  await settled();

  assert.deepEqual(mock.activities().map((a) => [a.turn, a.content]), [[2, { type: 'response', body: 'Checked the story and the epic.' }]]);
});

test('a bad signature is refused before any handler runs', async () => {
  let runs = 0;
  const { mock, deliver } = await setup({ onMention: async () => void runs++ });

  const response = await deliver(sessionCreated(), 'wrong-secret');

  assert.equal(response.status, 401);
  assert.equal(runs, 0);
  assert.equal(mock.requests.length, 0);
});

test('a 409 on the response is swallowed', async () => {
  const { mock, deliver, settled } = await setup({
    respond: (request) => (request.method === 'POST' ? { status: 409, body: { message: 'A completed turn requires a new human prompt.' } } : undefined),
    onMention: async (thread) => {
      await thread.post('Answer.');
    },
  });

  await deliver(sessionCreated());
  await settled();

  assert.deepEqual(mock.activities().map((a) => a.content), [{ type: 'response', body: 'Answer.' }]);
});

test('a 409 on a thought ends the turn: the reply after it is not written', async () => {
  let finished = false;
  const { mock, deliver, settled } = await setup({
    respond: (request) => (request.method === 'POST' ? { status: 409, body: { message: 'Stop requested; only a final response or error is accepted.' } } : undefined),
    onMention: async (thread) => {
      await thread.post('Working on it.');
      await thread.post('Answer.');
      finished = true;
    },
  });

  await deliver(sessionCreated());
  await settled();

  assert.equal(finished, true);
  assert.deepEqual(mock.activities().map((a) => a.content), [{ type: 'thought', body: 'Working on it.' }]);
});
