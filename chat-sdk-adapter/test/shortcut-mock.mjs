// A local stand-in for the Shortcut session API, plus signed session deliveries.
// mastra-agent's test imports it too.
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const WEBHOOK_SECRET = 'test-webhook-secret';
export const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
export const WORKSPACE_SLUG = 'acme';
export const TOKEN = 'agent-token';

/**
 * Starts the mock. `respond(request)` may return `{ status, body }` to override
 * the default answer for one request.
 */
export async function startShortcutMock({ respond } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://mock');
      const text = Buffer.concat(chunks).toString('utf8');
      const request = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        authorization: req.headers.authorization,
        body: text ? JSON.parse(text) : undefined,
      };
      requests.push(request);
      const answer = respond?.(request) ?? defaultAnswer(request);
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** The bodies of every activity the agent published, in order. */
    activities: () => requests.filter((r) => r.method === 'POST' && r.path.endsWith('/activities')).map((r) => r.body),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function defaultAnswer(request) {
  if (request.method === 'POST' && request.path.endsWith('/activities')) {
    return { status: 201, body: { id: randomUUID(), ...request.body } };
  }
  if (request.method === 'GET' && request.path.endsWith('/activities')) return { status: 200, body: { data: [], next_cursor: null } };
  if (request.method === 'PUT' && request.path.endsWith('/agent-sessions/subscription')) return { status: 200, body: { enabled: true } };
  return { status: 404, body: { message: 'not found' } };
}

/** A delivery signed the way `ShortcutWebhookClient.verifyBody` checks it. */
export function signedRequest(url, payload, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const delivery = payload.id ?? randomUUID();
  const signature = createHmac('sha256', secret).update(`${timestamp}.${delivery}.${body}`).digest('hex');
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Shortcut-Timestamp': timestamp,
      'Shortcut-Delivery': delivery,
      'Shortcut-Signature': signature,
    },
    body,
  });
}

function session(sessionId, turn) {
  return {
    id: sessionId,
    workspace_id: WORKSPACE_ID,
    installation_id: 'installation-1',
    agent_member_id: 'agent-member',
    created_by: 'member-1',
    entity_type: 'story',
    entity_id: 123,
    thread_comment_id: null,
    status: 'pending',
    turn,
    version: 1,
    plan: [],
    external_urls: [],
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    last_agent_activity_at: null,
    first_delivery_at: null,
    last_delivery_failed_at: null,
    last_delivery_error: null,
    acknowledged_at: null,
    stop_requested_at: null,
    closed_reason: null,
  };
}

function prompt(sessionId, turn, body, signal = null) {
  return {
    id: randomUUID(),
    workspace_id: WORKSPACE_ID,
    session_id: sessionId,
    sequence: 1,
    turn,
    author_id: 'member-1',
    in_reply_to: null,
    content: { type: 'prompt', body },
    signal,
    signal_metadata: null,
    ephemeral: false,
    superseded: false,
    created_at: '2026-12-01T00:00:00Z',
  };
}

export function sessionCreated({ sessionId = 'session-1', body = 'Please estimate this story.', id = randomUUID() } = {}) {
  return {
    id,
    version: 'v1',
    type: 'session.created',
    workspace_id: WORKSPACE_ID,
    installation_id: 'installation-1',
    session: session(sessionId, 1),
    prompt_context: { text: 'Story: Add dark mode', truncated: false, comment_text: body },
    activity: prompt(sessionId, 1, body),
  };
}

export function sessionPrompted({ sessionId = 'session-1', turn, body = 'And another thing.', signal = null, id = randomUUID() }) {
  return {
    id,
    version: 'v1',
    type: 'session.prompted',
    workspace_id: WORKSPACE_ID,
    installation_id: 'installation-1',
    session: session(sessionId, turn),
    activity: prompt(sessionId, turn, signal === 'stop' ? '' : body, signal),
  };
}
