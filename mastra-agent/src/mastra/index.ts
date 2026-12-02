import { anthropic } from '@ai-sdk/anthropic';
import { Mastra } from '@mastra/core';
import { registerApiRoute } from '@mastra/core/server';
import { InMemoryStore } from '@mastra/core/storage';
import { MCPClient } from '@mastra/mcp';
import { createShortcutAdapter } from '@shortcut/chat-sdk-adapter';
import { ShortcutOAuth, ShortcutOAuthError } from '@shortcut/client/v4';
import { createCredentialStore } from '../credentials.js';
import { createShortcutAgent } from './agent.js';

const optional = (name: string) => process.env[name]?.trim() || undefined;

function required(name: string): string {
  const value = optional(name);
  if (!value) throw new Error(`Set ${name}; see .env.example`);
  return value;
}

const env = {
  clientId: required('CLIENT_ID'),
  clientSecret: required('CLIENT_SECRET'),
  redirectUri: required('REDIRECT_URI'),
  webhookSecret: required('WEBHOOK_SECRET'),
  workspaceId: required('ALLOWED_WORKSPACE_ID'),
  apiBase: optional('SHORTCUT_API_BASE') ?? 'https://api.app.shortcut.com',
  model: optional('MODEL') ?? 'claude-sonnet-5-5',
  credentialsFile: optional('CREDENTIALS_FILE') ?? '.credentials.json',
};

const oauth = new ShortcutOAuth({ clientId: env.clientId, clientSecret: env.clientSecret, redirectUri: env.redirectUri, baseUrl: env.apiBase, timeoutMs: 15_000 });
const store = await createCredentialStore(env.credentialsFile, oauth);

const adapter = createShortcutAdapter({
  webhookSecret: env.webhookSecret,
  credentials: (workspaceId) => store.credentials(workspaceId),
  apiBaseUrl: env.apiBase,
});

// One MCP client holds one token, which is why the demo serves one workspace.
const mcp = new MCPClient({
  id: 'shortcut-mcp',
  servers: {
    shortcut: {
      url: new URL('https://mcp.shortcut.com/mcp'),
      allowedHosts: ['mcp.shortcut.com'],
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${(await store.credentials(env.workspaceId)).accessToken}`);
        return fetch(url, { ...init, headers });
      },
    },
  },
});

const agent = createShortcutAgent({ model: anthropic(env.model), tools: () => mcp.listTools(), adapter });

const page = (title: string, body: string) => `<h2>${title}</h2><p>${body}</p>`;

const oauthCallback = registerApiRoute('/oauth/callback', {
  method: 'GET',
  handler: async (c) => {
    if (c.req.query('error')) return c.html(page('Authorization failed', 'Close this tab and connect again.'), 400);
    const code = c.req.query('code');
    if (!code) return c.text('Missing code', 400);

    let tokens;
    try {
      tokens = await oauth.exchangeAuthorizationCode(code);
    } catch (error) {
      if (error instanceof ShortcutOAuthError) console.error('Shortcut rejected the code exchange', { status: error.status });
      else console.error('The code exchange failed', { error: error instanceof Error ? error.name : typeof error });
      return c.text('Token exchange failed. Check the server logs.', 500);
    }

    const workspaceId = tokens.workspace2_id;
    if (workspaceId !== env.workspaceId) {
      console.warn('Refused a workspace that is not ALLOWED_WORKSPACE_ID', { workspaceId });
      return c.html(page('This workspace is not allowed', `Set ALLOWED_WORKSPACE_ID to <code>${encodeURIComponent(workspaceId)}</code> to serve it.`), 403);
    }
    await store.save(tokens);
    try {
      await adapter.enableSessions(workspaceId);
    } catch {
      return c.html(page('Connected, but agent sessions are not enabled', 'Check the server logs, then activate the agent again.'), 502);
    }
    console.log('Connected', { workspaceId });
    return c.html(page('Connected', 'Agent sessions are enabled. You can close this tab.'));
  },
});

export const mastra = new Mastra({
  agents: { shortcut: agent },
  // Channel state and conversation memory live in this process, like the adapter's turns.
  storage: new InMemoryStore(),
  server: { apiRoutes: [oauthCallback] },
});
