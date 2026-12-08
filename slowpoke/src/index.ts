import { parseStaleAfterDays } from './stale';
import type { Env } from './slowpoke';

export { Slowpoke } from './slowpoke';

const json = (body: unknown, status = 200) => Response.json(body, { status });

// OAuth is refused until every secret is set.
const REQUIRED_SECRETS = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI'] as const;
const configured = (env: Env) => REQUIRED_SECRETS.every((key) => typeof env[key] === 'string' && env[key].trim() !== '');

// One instance holds every workspace, so refresh and writes stay serialized.
const slowpoke = (env: Env) => env.SLOWPOKE.get(env.SLOWPOKE.idFromName('slowpoke'));

export default {
  // No webhook: time passing produces no delivery. The cron trigger drives the agent.
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') return json({ service: 'Slowpoke', status: 'ok' });
    if (request.method !== 'GET' || url.pathname !== '/oauth/callback') return json({ error: 'not found' }, 404);
    if (!configured(env)) return json({ error: "Configure Slowpoke's Cloudflare secrets first." }, 503);
    console.log('Slowpoke OAuth callback received', { hasCode: url.searchParams.has('code'), hasState: url.searchParams.has('state') });
    if (url.searchParams.has('error')) return json({ error: 'OAuth authorization denied' }, 400);
    const code = url.searchParams.get('code');
    if (!code) return json({ error: 'missing authorization code' }, 400);
    if (!await slowpoke(env).authorize(code)) return json({ error: 'Token exchange failed. Check Worker logs.' }, 502);
    return new Response('Slowpoke connected. You can close this tab.', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const days = parseStaleAfterDays(env.STALE_AFTER_DAYS);
    if (days === null) {
      console.error('STALE_AFTER_DAYS must be a positive whole number of days; skipping this run', { value: env.STALE_AFTER_DAYS ?? null });
      return;
    }
    if (!configured(env)) {
      console.error("Configure Slowpoke's Cloudflare secrets first; skipping this run");
      return;
    }
    await slowpoke(env).sweep(days);
  },
} satisfies ExportedHandler<Env>;
