import { Hono } from 'hono';
import type { Mastra } from '@mastra/core';
import { MastraServer, type HonoBindings, type HonoVariables } from '@mastra/hono';

export const WEBHOOK_PATH = '/api/agents/shortcut/channels/shortcut/webhook';

export async function createApp(mastra: Mastra) {
  const app = new Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>();
  // Mastra's other /api routes run the agent for anyone who calls them, with your model key and the
  // agent's Shortcut token. Only Shortcut's webhook gets through.
  app.use('/api/*', async (c, next) => (c.req.path === WEBHOOK_PATH ? next() : c.json({ error: 'Not found' }, 404)));
  await new MastraServer({ app, mastra }).init();
  return app;
}
