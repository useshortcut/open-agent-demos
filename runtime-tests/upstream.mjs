// Runs inside workerd too. Every agent fetch is routed here, including requests
// to an accidentally configured production URL. Nothing is forwarded online.
// smoke.mjs prepends a bridge's test/smoke-vendor.js, which declares `vendor`,
// or `const vendor = null;` for any other demo.
const posts = [];
const patches = [];
const requests = [];
const unexpected = [];
const origin = 'https://shortcut.mock';
const session = { id: 'sess-1', turn: 1, version: 1, external_urls: [], outcome: null };
const activities = [];
let subscription = null;
// Slowpoke: Stories it has moved to a done state.
const cancelled = new Set();

function reject(request, detail) {
  unexpected.push({ method: request.method, url: request.url, detail });
  return Response.json({ error: 'unexpected_test_request' }, { status: 500 });
}

const sessionView = () => ({ id: session.id, workspace_id: 'workspace', installation_id: 'installation', agent_member_id: 'agent-member',
  created_by: 'user', entity_type: 'story', entity_id: 123, thread_comment_id: null, status: 'active', turn: session.turn, version: session.version,
  plan: [], external_urls: session.external_urls, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
  last_agent_activity_at: null, first_delivery_at: null, last_delivery_failed_at: null, last_delivery_error: null,
  acknowledged_at: null, stop_requested_at: null, closed_reason: null });

async function agentSessions(request, url) {
  if (url.search) return reject(request, 'Agent-session endpoints take no query');
  if (url.pathname === '/api/v4/acme/agent-sessions/subscription') {
    if (request.method !== 'PUT') return reject(request, 'Unexpected method');
    const body = await request.json();
    if (body.enabled !== true || Object.keys(body).length !== 1) return reject(request, 'Invalid subscription');
    subscription = body;
    return Response.json({ workspace_id: 'workspace', installation_id: 'installation', enabled: true, enabled_at: '2026-10-01T00:00:00Z', enabled_after_t: 1 });
  }
  if (url.pathname === `/api/v4/acme/agent-sessions/${session.id}`) {
    if (request.method === 'GET') return Response.json(sessionView());
    if (request.method !== 'PATCH') return reject(request, 'Unexpected method');
    const { version, external_urls: links, ...rest } = await request.json();
    if (Object.keys(rest).length || !Array.isArray(links) || links.length > 20 ||
        new Set(links.map((link) => link.url)).size !== links.length) return reject(request, 'Invalid session update');
    if (version !== session.version) return Response.json({ message: 'Session has changed; reload before updating.' }, { status: 409 });
    session.external_urls = links;
    session.version += 1;
    return Response.json(sessionView());
  }
  if (url.pathname !== `/api/v4/acme/agent-sessions/${session.id}/activities` || request.method !== 'POST') {
    return reject(request, 'Unmocked agent-session resource');
  }
  const { idempotency_key: key, turn, content, ephemeral, ...rest } = await request.json();
  if (Object.keys(rest).length || typeof key !== 'string' || !content?.body || content.body.length > 32768 ||
      !['thought', 'elicitation', 'response', 'error'].includes(content.type) || (ephemeral && content.type !== 'thought')) {
    return reject(request, 'Invalid activity');
  }
  const activity = { key, turn, content, ephemeral: ephemeral === true };
  const existing = activities.find((item) => item.key === key);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(activity)) return reject(request, 'Idempotency key reused with different content');
    return Response.json(existing, { status: 201 });
  }
  if (turn !== session.turn) return Response.json({ message: 'Activity belongs to an outdated turn.' }, { status: 409 });
  if (session.outcome) return Response.json({ message: 'A completed turn requires a new human prompt.' }, { status: 409 });
  activities.push(activity);
  if (content.type === 'response' || content.type === 'error') session.outcome = content.type;
  return Response.json(activity, { status: 201 });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (vendor && url.origin === vendor.origin) {
      requests.push({ method: request.method, path: url.pathname, query: url.search });
      return vendor.handle(request, url, reject);
    }
    if (url.origin !== origin) return reject(request, 'Unexpected origin');
    if (url.pathname === '/results') {
      return Response.json({ posts, patches, requests, unexpected, subscription, activities, session, vendor: vendor?.results() });
    }
    if (url.pathname === '/advance-turn' && request.method === 'POST') {
      Object.assign(session, { turn: session.turn + 1, outcome: null });
      return Response.json(sessionView());
    }
    requests.push({ method: request.method, path: url.pathname, query: url.search });
    if (url.pathname === '/oauth-authorization-code-flow/token' && request.method === 'POST') {
      const body = new URLSearchParams(await request.text());
      if (body.get('code') !== 'synthetic-code' || body.get('grant_type') !== 'authorization_code' ||
          body.get('client_id') !== 'synthetic-client' || body.get('client_secret') !== 'synthetic-secret' ||
          body.get('redirect_uri') !== 'https://agent.test/oauth/callback') return reject(request, 'Invalid token exchange');
      return Response.json({
        access_token: 'synthetic-token', refresh_token: 'synthetic-refresh',
        access_token_expires_at: '2099-01-01T00:00:00Z', workspace2_id: 'workspace',
        workspace2_slug: 'acme', permission_id: 'agent-member', scope: 'read write comment-write',
      });
    }
    if (request.headers.get('Authorization') !== 'Bearer synthetic-token') return reject(request, 'Missing bearer token');
    if (url.pathname.startsWith('/api/v4/acme/agent-sessions/')) return agentSessions(request, url);
    if (!url.searchParams.has('fields')) return reject(request, 'Missing field selection');
    const search = url.pathname === '/api/v4/acme/stories/search';
    if ([...url.searchParams.keys()].some((key) => !['fields', 'cursor', 'limit', ...(search ? ['query'] : [])].includes(key))) {
      return reject(request, 'Unknown query parameter');
    }
    if (url.searchParams.has('page') || (url.searchParams.has('cursor') && url.searchParams.has('limit'))) {
      return reject(request, 'Invalid cursor pagination');
    }
    const comments = /^\/api\/v4\/acme\/(stories|epics)\/\d+\/comments$/.test(url.pathname);
    // Slowpoke reads its thread's replies through their own endpoint.
    const replies = url.pathname.match(/^\/api\/v4\/acme\/stories\/(\d+)\/comments\/(\d+)\/comments$/);
    const listed = (post, index) => ({ id: index + 1, text: post.text, external_id: post.external_id, author: { id: 'agent-member' },
      deleted: false, created_at: post.created_at, parent_comment: post.parent_comment_id ? { id: post.parent_comment_id } : null });
    const allowedFields = request.method !== 'GET' ? ['id'] :
      comments || replies ? ['id', 'text', 'author', 'deleted', 'external_id', 'created_at', 'parent_comment'] :
      url.pathname.endsWith('/workflow-states') ? ['id', 'type'] :
      url.pathname === '/api/v4/acme/workflows/7/states' ? ['id', 'name', 'type', 'position'] :
      ['team', 'estimate', 'workflow_state', 'id', 'started', 'completed', 'archived', 'started_at', 'started_at_override', 'owners',
        'workflow', 'moved_at'];
    if (url.searchParams.get('fields').split(',').some((field) => !allowedFields.includes(field))) {
      return reject(request, 'Unknown field selection');
    }
    if (comments && request.method === 'POST') {
      if (url.searchParams.get('fields') !== 'id') return reject(request, 'Write fields must be id');
      const body = await request.json();
      posts.push({ path: url.pathname, ...body, created_at: new Date().toISOString() });
      return Response.json({ entity: { id: posts.length } });
    }
    if (request.method === 'PATCH' && url.pathname === '/api/v4/acme/stories/123') {
      patches.push(await request.json());
      return Response.json({ entity: { id: 123 } });
    }
    if (request.method === 'PATCH' && url.pathname === '/api/v4/acme/stories/132') {
      const body = await request.json();
      if (url.searchParams.get('fields') !== 'id' || JSON.stringify(body) !== '{"workflow_state_id":71}') return reject(request, 'Invalid cancel');
      patches.push(body);
      cancelled.add(132);
      return Response.json({ entity: { id: 132 } });
    }
    if (request.method !== 'GET') return reject(request, 'Unexpected method');
    // Slowpoke: the workflow its Stories are in, with a cancel state.
    if (url.pathname === '/api/v4/acme/workflows/7/states') {
      return Response.json({ entities: [{ id: 70, name: 'In Progress', type: 'started', position: 0 }, { id: 71, name: 'Canceled', type: 'done', position: 1 }],
        current_page: 1, total_pages: 1 });
    }
    if (url.pathname === '/api/v4/acme/workflow-states') {
      return Response.json({ entities: [{ id: 2, type: 'started' }], current_page: 1, total_pages: 1 });
    }
    if (replies) {
      const [, story, parent] = replies;
      return Response.json({ entities: posts.filter((post) => post.path === `/api/v4/acme/stories/${story}/comments` &&
        post.parent_comment_id === Number(parent)).map(listed), current_page: 1, total_pages: 1 });
    }
    if (comments) {
      if (!url.searchParams.has('cursor')) {
        return Response.json({ entities: [], current_page: 1, total_pages: 2,
          next_page_url: `${url.origin}${url.pathname}?cursor=opaque%2Bcursor%3D&fields=${url.searchParams.get('fields')}` });
      }
      if (url.searchParams.get('cursor') !== 'opaque+cursor=') return reject(request, 'Cursor was not preserved');
      // Slowpoke: its warning 900 has been on Story 132 for eight days.
      const seeded = url.pathname !== '/api/v4/acme/stories/132/comments' ? [] : [{ id: 900, author: { id: 'agent-member' },
        deleted: false, created_at: new Date(Date.now() - 8 * 86_400_000).toISOString(), parent_comment: null,
        external_id: 'slowpoke:warn:2020-01-01T12:00:00Z' }];
      return Response.json({
        entities: [...seeded, ...posts.filter((post) => post.path === url.pathname).map(listed)], current_page: 2, total_pages: 2,
      });
    }
    // Slowpoke: Stories 130 and 132 have been in progress since 2020; Story 131 started just now.
    const started = (id) => ({ id, started: true, completed: cancelled.has(id), archived: false,
      started_at: id === 131 ? new Date().toISOString() : '2020-01-01T12:00:00Z', started_at_override: null });
    if (search) {
      if (!url.searchParams.has('cursor')) {
        if (url.searchParams.get('query') !== 'is:started') return reject(request, 'Unexpected search');
        return Response.json({ entities: [started(130)], current_page: 1, total_pages: 2,
          next_page_url: `${url.origin}${url.pathname}?cursor=opaque%2Bcursor%3D&fields=${url.searchParams.get('fields')}` });
      }
      if (url.searchParams.get('cursor') !== 'opaque+cursor=') return reject(request, 'Cursor was not preserved');
      return Response.json({ entities: [started(131), started(132)].filter((story) => !story.completed), current_page: 2, total_pages: 2 });
    }
    const slowpokeStory = url.pathname.match(/^\/api\/v4\/acme\/stories\/(130|132)$/);
    if (slowpokeStory) {
      return Response.json({ entity: { ...started(Number(slowpokeStory[1])), owners: { entities: [], current_items: 0, total_items: 0 },
        workflow: { id: 7 }, moved_at: null } });
    }
    if (url.pathname === '/api/v4/acme/stories/124') {
      return Response.json({ entity: { id: 124, team: null, estimate: 0, workflow_state: { id: 2 } } });
    }
    if (url.pathname === '/api/v4/acme/stories/123') {
      // Keep reporting started, even after a revert, so the second Guardian
      // delivery must find its existing warning instead of exiting on state.
      return Response.json({ entity: { id: 123, team: null, estimate: null, workflow_state: { id: 2 } } });
    }
    return reject(request, 'Unmocked API resource');
  },
};
