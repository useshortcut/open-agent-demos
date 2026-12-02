import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { mastra } from './mastra/index.js';

const app = await createApp(mastra);
const port = Number(process.env.PORT ?? 4111);
serve({ fetch: app.fetch, port }, (info) => console.log(`Mastra Agent listening on http://localhost:${info.port}`));
