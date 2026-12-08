// Bundles the real Worker and drives it through its public entry points: the
// fetch handler, the cron handler, and the Durable Object's alarm. Shortcut is
// a mock behind `fetch`; SQLite is node:sqlite; the clock is mocked.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
// Node has no `cloudflare:workers`; the base class only keeps ctx and env.
const workers = { name: 'cloudflare-workers', setup(bundle) {
  bundle.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', namespace: 'stub' }));
  bundle.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
    contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' }));
} };
const compiled = await build({ stdin: { contents: source, resolveDir: new URL('../src', import.meta.url).pathname, loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, plugins: [workers] });
const mod = await import(`data:text/javascript;base64,${Buffer.from(`${compiled.outputFiles[0].text}\n//# sourceURL=slowpoke-test-bundle.mjs`).toString('base64')}`);

export const API = 'https://api.example.com';
export const AGENT = 'agent-member';
export const DAY = 24 * 60 * 60 * 1_000;
export const NOW = Date.parse('2026-12-08T12:00:00Z');
export const SECRETS = { CLIENT_ID: 'client', CLIENT_SECRET: 'private-client', REDIRECT_URI: 'https://slowpoke.example/oauth/callback' };
export const daysAgo = (days) => new Date(NOW - days * DAY).toISOString();

const json = (body, status = 200) => Response.json(body, { status });

function mockShortcut(requests) {
  const s = {
    // id -> { id, started, completed, archived, started_at, started_at_override, owners, workflow, moved_at, workflow_state_id }
    stories: new Map(),
    // id -> [{ id, author: { id }, deleted, created_at, parent_comment, external_id }], replies included
    comments: new Map(),
    // id -> [{ id, name, type }]. Every Story is in workflow 500 unless it says otherwise.
    workflows: new Map([[500, [
      { id: 5001, name: 'In Progress', type: 'started' },
      { id: 5002, name: 'Done', type: 'done' },
      { id: 5003, name: 'Cancelled', type: 'done' },
    ]]]),
    // id -> { id, agent, mention_name, disabled }
    members: new Map(),
    pageSize: 100,
    failSearchPage: null, // 2 fails the second page
    fail: {}, // 'getStory' | 'post' | 'comments' | 'move' -> HTTP status, every time
    expiresAt: '2099-01-01T00:00:00Z', // of the token a code exchange returns; a refreshed one lasts
    tokens: 0,
    scope: 'read story-write comment-write', // what a code exchange or refresh grants
    posts: [],
    moves: [],
    // Posts and moves, in the order Shortcut received them.
    writes: [],
  };
  // `owners` is a list of member ids here, and the nested list v4 returns in the Story.
  const story = ({ owners = [], workflow = 500, ...fields }) => ({ completed: false, archived: false, started: true, started_at_override: null,
    owners: { entities: owners.map((id) => ({ id })) }, workflow: { id: workflow }, workflow_state_id: 5001, moved_at: null, ...fields });
  s.add = (id, fields) => { s.stories.set(id, story({ id, ...fields })); return s.stories.get(id); };
  // A person with the @-handle `id`, unless the fields say otherwise.
  s.member = (id, fields = {}) => s.members.set(id, { id, agent: null, mention_name: id, disabled: false, ...fields });
  // Returns the new comment's id. A deleted comment lists with a null id.
  s.comment = (storyId, author, createdAt, { deleted = false, parent = null, externalId = null } = {}) => {
    const list = s.comments.get(storyId) ?? [];
    const id = list.length + 1;
    list.push({ id: deleted ? null : id, author: { id: author }, deleted, created_at: createdAt, parent_comment: parent ? { id: parent } : null,
      external_id: externalId });
    s.comments.set(storyId, list);
    return id;
  };
  s.postedOn = (id) => s.posts.filter((post) => post.storyId === id);
  // Slowpoke's warning on a Story, as an earlier run would have left it.
  s.warning = (storyId, createdAt) => s.comment(storyId, AGENT, createdAt,
    { externalId: `slowpoke:warn:${s.stories.get(storyId).started_at_override ?? s.stories.get(storyId).started_at}` });

  s.handle = async (url, init) => {
    const method = init.method ?? 'GET';
    requests.push({ method, path: url.pathname, query: url.search, auth: init.headers?.Authorization });
    if (url.pathname === '/oauth-authorization-code-flow/token') {
      const body = new URLSearchParams(String(init.body));
      s.tokens++;
      const grant = body.get('grant_type');
      // 'good-code' installs the workspace every test uses; 'beta-code' installs a second, empty one.
      const workspace = { 'good-code': ['workspace', 'acme'], 'beta-code': ['beta', 'beta'] }[body.get('code')];
      if (grant === 'authorization_code' && !workspace) return json({ error: 'invalid_grant', error_description: 'private detail' }, 400);
      return json({
        access_token: `access-${s.tokens}`, refresh_token: `refresh-${s.tokens}`,
        access_token_expires_at: grant === 'authorization_code' ? s.expiresAt : '2099-01-01T00:00:00Z',
        ...(grant === 'authorization_code' ? { permission_id: AGENT, workspace2_id: workspace[0], workspace2_slug: workspace[1] } : {}),
        scope: s.scope,
      });
    }
    const fields = url.searchParams.get('fields');
    assert.ok(fields, `${method} ${url.pathname} must select fields`);
    if (url.pathname === '/api/v4/beta/stories/search') return json({ entities: [], current_page: 1, total_pages: 1 });
    if (url.pathname === '/api/v4/acme/stories/search') {
      const page = url.searchParams.has('cursor') ? Number(url.searchParams.get('cursor')) : 1;
      if (page === 1) assert.equal(url.searchParams.get('query'), 'is:started');
      if (page === s.failSearchPage) return json({ message: 'Unavailable' }, 503);
      // The index nominates every started Story, finished or not, as a lagging index might.
      const all = [...s.stories.values()].filter((item) => item.started);
      const entities = all.slice((page - 1) * s.pageSize, page * s.pageSize);
      const more = page * s.pageSize < all.length;
      return json({ entities, current_page: page, total_pages: Math.max(1, Math.ceil(all.length / s.pageSize)),
        ...(more ? { next_page_url: `${API}/api/v4/acme/stories/search?cursor=${page + 1}&fields=${fields}` } : {}) });
    }
    const workflow = url.pathname.match(/^\/api\/v4\/acme\/workflows\/(\d+)\/states$/);
    if (workflow) {
      assert.equal(fields, 'id,name,type,position');
      // Board order is a state's index unless the test gives a position.
      return json({ entities: (s.workflows.get(Number(workflow[1])) ?? []).map((state, index) => ({ position: index, ...state })), current_page: 1, total_pages: 1 });
    }
    const member = url.pathname.match(/^\/api\/v4\/acme\/members\/([^/]+)$/);
    if (member) {
      const found = s.members.get(decodeURIComponent(member[1]));
      return found ? json({ entity: found }) : json({ message: 'Not found' }, 404);
    }
    const match = url.pathname.match(/^\/api\/v4\/acme\/stories\/(\d+)(\/comments(?:\/(\d+)\/comments)?)?$/);
    assert.ok(match, `unexpected request ${method} ${url.pathname}`);
    const id = Number(match[1]);
    if (match[3]) {
      assert.equal(method, 'GET', 'Replies are posted to the Story with parent_comment_id');
      const replies = (s.comments.get(id) ?? []).filter((item) => item.parent_comment?.id === Number(match[3]));
      return json({ entities: replies, current_page: 1, total_pages: 1 });
    }
    if (match[2] && method === 'POST') {
      if (s.fail.post) return json({ message: 'private failure' }, s.fail.post);
      assert.equal(fields, 'id');
      const { text, parent_comment_id: parent, external_id: externalId } = JSON.parse(String(init.body));
      const commentId = s.comment(id, AGENT, new Date(Date.now()).toISOString(), { parent, externalId });
      const post = { storyId: id, text, parent, externalId, at: Date.now() };
      s.posts.push(post);
      s.writes.push({ kind: 'post', ...post });
      return json({ entity: { id: commentId } });
    }
    if (match[2]) {
      if (s.fail.comments) return json({ message: 'private failure' }, s.fail.comments);
      // Whether v4 lists replies here is undocumented; list them, as the harder case.
      return json({ entities: s.comments.get(id) ?? [], current_page: 1, total_pages: 1 });
    }
    if (method === 'PATCH') {
      if (s.fail.move) return json({ message: 'private failure' }, s.fail.move);
      assert.equal(fields, 'id');
      const { workflow_state_id: stateId, ...rest } = JSON.parse(String(init.body));
      assert.deepEqual(rest, {}, 'Slowpoke changes only the workflow state');
      const target = s.stories.get(id);
      const state = s.workflows.get(target.workflow.id).find((item) => item.id === stateId);
      assert.ok(state, 'The state must be in the Story\'s own workflow');
      Object.assign(target, { workflow_state_id: stateId, moved_at: new Date(Date.now()).toISOString(), completed: state.type === 'done' });
      const move = { storyId: id, stateId, at: Date.now() };
      s.moves.push(move);
      s.writes.push({ kind: 'move', ...move });
      return json({ entity: { id } });
    }
    if (s.fail.getStory) return json({ message: 'private failure' }, s.fail.getStory);
    const found = s.stories.get(id);
    return found ? json({ entity: found }) : json({ message: 'Not found' }, 404);
  };
  return s;
}

// Cloudflare's SQL exec runs at once; node:sqlite runs on all().
function storage(db) {
  return {
    alarmAt: null,
    sql: { exec(query, ...args) { const rows = db.prepare(query).all(...args); return { toArray: () => rows }; } },
    async setAlarm(at) { this.alarmAt = at; },
    async deleteAlarm() { this.alarmAt = null; },
  };
}

export function setup(t, vars = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const requests = [];
  const logs = [];
  const shortcut = mockShortcut(requests);
  for (const level of ['log', 'warn', 'error', 'info']) t.mock.method(console, level, (...args) => logs.push([level, ...args]));
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, API);
    return shortcut.handle(url, init);
  });
  const store = storage(db);
  const env = { ...SECRETS, SHORTCUT_API_BASE: API, WARN_AFTER_DAYS: '21', CANCEL_AFTER_DAYS: '28', CANCEL_STATE_NAMES: 'Cancelled,Canceled,Finished', ...vars };
  let object = null;
  env.SLOWPOKE = { idFromName: (name) => name, get: () => (object ??= new mod.Slowpoke({ storage: store }, env)) };
  const h = {
    env, shortcut, requests, logs, storage: store,
    // Settles the work the response handed to waitUntil, as the runtime would.
    async request(path) {
      const pending = [];
      const response = await mod.default.fetch(new Request(`https://slowpoke.example${path}`), env, { waitUntil: (promise) => pending.push(promise) });
      await Promise.all(pending);
      return response;
    },
    async connect(code = 'good-code') {
      const response = await h.request(`/oauth/callback?code=${code}&state=private-state`);
      assert.equal(response.status, 200, await response.text());
    },
    cron: () => mod.default.scheduled({ cron: '0 14 * * *', scheduledTime: Date.now() }, env),
    // Fires the pending alarm at its time, as the runtime would.
    async alarm() {
      const at = store.alarmAt;
      assert.notEqual(at, null, 'no alarm is scheduled');
      if (at > Date.now()) t.mock.timers.tick(at - Date.now());
      store.alarmAt = null; // a fired alarm is gone unless the handler sets another
      await env.SLOWPOKE.get().alarm();
    },
    // Fires every alarm due within `horizon`: retries and the rest of a batch, not a cancel a week out.
    async drain(horizon = DAY) {
      const until = Date.now() + horizon;
      while (store.alarmAt !== null && store.alarmAt <= until) await h.alarm();
    },
    // Drops the object, keeping its storage, as an eviction or deploy would.
    restart() { object = null; },
    count: (method, pattern) => requests.filter((r) => r.method === method && pattern.test(r.path)).length,
  };
  return h;
}
