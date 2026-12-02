import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Mastra } from '@mastra/core';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { createShortcutAdapter } from '@shortcut/chat-sdk-adapter';
import { TOKEN, WEBHOOK_SECRET, WORKSPACE_SLUG, sessionCreated, sessionPrompted, signedRequest, startShortcutMock } from '../../chat-sdk-adapter/test/shortcut-mock.mjs';
import { WEBHOOK_PATH, createApp } from '../src/app.ts';
import { createShortcutAgent } from '../src/mastra/agent.ts';

async function until(check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a signed session.created is answered with the model reply as the turn response', async (t) => {
  const mock = await startShortcutMock();
  t.after(mock.close);
  const adapter = createShortcutAdapter({
    webhookSecret: WEBHOOK_SECRET,
    credentials: () => ({ accessToken: TOKEN, workspaceSlug: WORKSPACE_SLUG }),
    apiBaseUrl: mock.url,
  });
  const prompts = [];
  const agent = createShortcutAgent({
    model: createMockModel({ mockText: 'This story is a 3.', version: 'v2', spyStream: ({ prompt }) => prompts.push(JSON.stringify(prompt)) }),
    tools: async () => ({}),
    adapter,
  });
  const mastra = new Mastra({ agents: { shortcut: agent }, storage: new InMemoryStore(), logger: false });
  const app = await createApp(mastra);

  const response = await app.request(signedRequest(`http://localhost${WEBHOOK_PATH}`, sessionCreated()));
  assert.equal(response.status, 200);

  const responses = () => mock.activities().filter((a) => a.content.type === 'response');
  await until(() => responses().length > 0);
  assert.deepEqual(responses().map((a) => [a.turn, a.content.body]), [[1, 'This story is a 3.']]);

  // A reply opens turn 2, and the model sees the first turn's exchange.
  const followUp = await app.request(signedRequest(`http://localhost${WEBHOOK_PATH}`, sessionPrompted({ turn: 2, body: 'Why a 3?' })));
  assert.equal(followUp.status, 200);
  await until(() => responses().length > 1);
  assert.deepEqual(responses().map((a) => a.turn), [1, 2]);
  const last = prompts.at(-1);
  assert.ok(last.includes('Please estimate this story.') && last.includes('This story is a 3.') && last.includes('Why a 3?'));
});

test('Mastra routes other than the webhook are not served', async () => {
  const adapter = createShortcutAdapter({ webhookSecret: WEBHOOK_SECRET, credentials: () => ({ accessToken: TOKEN, workspaceSlug: WORKSPACE_SLUG }) });
  const agent = createShortcutAgent({ model: createMockModel({ mockText: 'unused', version: 'v2' }), tools: async () => ({}), adapter });
  const mastra = new Mastra({ agents: { shortcut: agent }, storage: new InMemoryStore(), logger: false });
  const app = await createApp(mastra);

  const response = await app.request('http://localhost/api/agents/shortcut/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 404);
});
