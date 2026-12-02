import {
  ShortcutV4Client,
  isShortcutV4RequestError,
  summarizeShortcutV4Error,
  type FullRequestParams,
} from '@shortcut/client/v4';
import {
  ShortcutWebhookClient,
  ShortcutWebhookError,
  isShortcutSessionEventPayload,
  isShortcutValidationPayload,
  type ShortcutSessionEventPayload,
  type ShortcutSessionPromptActivity,
} from '@shortcut/client/webhooks';
import {
  BaseFormatConverter,
  ConsoleLogger,
  Message,
  NotImplementedError,
  parseMarkdown,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type Logger,
  type RawMessage,
  type StreamChunk,
  type ThreadInfo,
  type WebhookOptions,
} from 'chat';

export type ShortcutCredentials = { accessToken: string; workspaceSlug: string };

export type ShortcutAdapterConfig = {
  webhookSecret: string;
  /** Called before every API call, so the caller owns storage and token refresh. */
  credentials: (workspaceId: string) => ShortcutCredentials | Promise<ShortcutCredentials>;
  /** Only for tests and local mocks. */
  apiBaseUrl?: string;
  userName?: string;
};

export type ShortcutThreadId = { workspaceId: string; sessionId: string };

/** An activity as the session API returns it. Prompts and agent activities share this envelope. */
export type ShortcutActivity = ShortcutSessionPromptActivity;

export type ShortcutRawMessage =
  | { kind: 'event'; event: ShortcutSessionEventPayload }
  | { kind: 'activity'; activity: ShortcutActivity }
  /** A reply this adapter holds or wrote. */
  | { kind: 'reply'; threadId: string; key: string; text: string };

type ActivityContent =
  | { type: 'thought' | 'response' | 'error'; body: string }
  | { type: 'action'; action: string; parameter: string; result?: string };

type Turn = {
  workspaceId: string;
  /** The session turn every write carries. */
  number: number;
  /** The event id that opened this turn; idempotency keys are `${keyBase}:${seq}`. */
  keyBase: string;
  seq: number;
  /** The newest reply, not yet written. */
  held: { id: string; text: string } | null;
  /** Chat SDK handler tasks in flight for this session. */
  running: number;
  /** A response or error is written for `number`. */
  ended: boolean;
  /** The last typing status written, so a repeat is not written again. */
  status: string;
  /** Per-session queue; every Shortcut write goes through it in order. */
  writes: Promise<void>;
};

const DEFAULT_API_BASE = 'https://api.app.shortcut.com';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const ACTIVITY_PAGE_SIZE = 100;

class MarkdownConverter extends BaseFormatConverter {
  fromAst(ast: FormattedContent): string {
    return stringifyMarkdown(ast).trim();
  }

  toAst(markdown: string): FormattedContent {
    return parseMarkdown(markdown);
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function readBody(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isStop(event: ShortcutSessionEventPayload): boolean {
  switch (event.type) {
    case 'session.created':
      return false;
    case 'session.prompted':
      return event.activity.signal === 'stop';
  }
}

function eventText(event: ShortcutSessionEventPayload): string {
  switch (event.type) {
    case 'session.prompted':
      return event.activity.content.body ?? '';
    case 'session.created': {
      const { entity_type: entityType, entity_id: entityId } = event.session;
      const context = event.prompt_context;
      const prompt = event.activity?.content.body ?? context.comment_text ?? `Work on this Shortcut ${entityType}.`;
      return [prompt, `Shortcut ${entityType} ${entityId}`, `Context from Shortcut:\n${context.text}`].join('\n\n');
    }
  }
}

function activityText(content: ShortcutActivity['content']): string {
  if (typeof content.body === 'string') return content.body;
  if (content.type !== 'action') return '';
  return [content.action, content.parameter, content.result].filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
}

type ActivityPage = { data: ShortcutActivity[]; next_cursor: string | number | null };

export class ShortcutAdapter implements Adapter<ShortcutThreadId, ShortcutRawMessage> {
  readonly name = 'shortcut';
  readonly userName: string;
  private readonly config: ShortcutAdapterConfig;
  private readonly converter = new MarkdownConverter();
  private readonly turns = new Map<string, Turn>();
  private chat: ChatInstance | null = null;
  private logger: Logger = new ConsoleLogger('info', 'shortcut');

  constructor(config: ShortcutAdapterConfig) {
    this.config = config;
    this.userName = config.userName ?? 'shortcut-agent';
  }

  initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger = chat.getLogger('shortcut');
    return Promise.resolve();
  }

  /** Turns on agent sessions for a workspace. Call it once the install completes. */
  async enableSessions(workspaceId: string): Promise<void> {
    await this.request(workspaceId, 'PUT', '/subscription', { enabled: true });
  }

  encodeThreadId({ workspaceId, sessionId }: ShortcutThreadId): string {
    return `shortcut:${workspaceId}:${sessionId}`;
  }

  decodeThreadId(threadId: string): ShortcutThreadId {
    const [platform, workspaceId, sessionId, ...rest] = threadId.split(':');
    if (platform !== 'shortcut' || !workspaceId || !sessionId || rest.length > 0) throw new Error('Not a Shortcut thread id');
    return { workspaceId, sessionId };
  }

  channelIdFromThreadId(threadId: string): string {
    return `shortcut:${this.decodeThreadId(threadId).workspaceId}`;
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const body = await readBody(request);
    if (body === null) return json({ error: 'Payload too large' }, 413);
    let payload;
    try {
      ({ payload } = await new ShortcutWebhookClient(this.config.webhookSecret).verifyBody(body, request.headers));
    } catch (error) {
      if (!(error instanceof ShortcutWebhookError)) throw error;
      this.logger.warn('Rejected a Shortcut delivery', { status: error.status });
      return json({ error: error.status === 401 ? 'Invalid signature' : 'Invalid payload' }, error.status);
    }
    if (isShortcutValidationPayload(payload)) return json({ ok: true });
    if (!isShortcutSessionEventPayload(payload)) return json({ ok: true, ignored: true });

    const sessionId = payload.session.id;
    const threadId = this.encodeThreadId({ workspaceId: payload.workspace_id, sessionId });
    const turn = this.turns.get(sessionId);
    if (isStop(payload)) {
      await this.stop(payload, threadId, turn);
      return json({ ok: true });
    }
    // Shortcut retries an event until it is acknowledged, so an event for a turn already seen is a redelivery.
    if (turn && payload.session.turn <= turn.number) return json({ ok: true, duplicate: true });

    const chat = this.requireChat();
    const current = this.startTurn(payload, turn);
    current.running++;
    const settled = chat
      .processMessage(this, threadId, this.parseMessage({ kind: 'event', event: payload }))
      .then(
        () => false,
        (error: unknown) => {
          this.logger.error('Chat SDK handler failed', { sessionId, error: error instanceof Error ? error.name : typeof error });
          return true;
        },
      )
      .then((failed) => this.settle(sessionId, current, failed));
    options?.waitUntil?.(settled);
    return json({ ok: true });
  }

  async postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage<ShortcutRawMessage>> {
    const { sessionId } = this.decodeThreadId(threadId);
    return this.hold(threadId, sessionId, this.openTurn(sessionId), this.converter.renderPostable(message));
  }

  async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage): Promise<RawMessage<ShortcutRawMessage>> {
    const { sessionId } = this.decodeThreadId(threadId);
    const turn = this.openTurn(sessionId);
    const text = this.converter.renderPostable(message);
    if (turn.held?.id !== messageId) return this.hold(threadId, sessionId, turn, text);
    turn.held.text = text;
    return this.sent(threadId, messageId, text);
  }

  async stream(threadId: string, textStream: AsyncIterable<string | StreamChunk>): Promise<RawMessage<ShortcutRawMessage>> {
    const { sessionId } = this.decodeThreadId(threadId);
    const turn = this.openTurn(sessionId);
    let text = '';
    for await (const chunk of textStream) {
      if (typeof chunk === 'string') {
        text += chunk;
        continue;
      }
      switch (chunk.type) {
        case 'markdown_text':
          text += chunk.text;
          break;
        case 'task_update': {
          // Text before a task is narration, so it is written ahead of the action instead of held.
          await this.hold(threadId, sessionId, turn, text);
          text = '';
          await this.flushHeld(sessionId, turn);
          const done = chunk.status === 'complete' || chunk.status === 'error';
          // A failed task is still an action: an `error` activity would end the whole turn.
          const content: ActivityContent = { type: 'action', action: chunk.title, parameter: chunk.details ?? '', ...(chunk.output === undefined ? {} : { result: chunk.output }) };
          await this.write(sessionId, turn, this.nextKey(turn), content, !done);
          break;
        }
        case 'plan_update':
        case 'reasoning':
          break;
      }
    }
    if (text !== '') return this.hold(threadId, sessionId, turn, text);
    return this.sent(threadId, turn.held?.id ?? this.nextKey(turn), turn.held?.text ?? '');
  }

  async startTyping(threadId: string, status?: string): Promise<void> {
    if (!status) return;
    const { sessionId } = this.decodeThreadId(threadId);
    const turn = this.openTurn(sessionId);
    if (status === turn.status) return;
    turn.status = status;
    await this.write(sessionId, turn, this.nextKey(turn), { type: 'thought', body: status }, true);
  }

  async fetchMessages(threadId: string, options: FetchOptions = {}): Promise<FetchResult<ShortcutRawMessage>> {
    const { workspaceId, sessionId } = this.decodeThreadId(threadId);
    const activities: ShortcutActivity[] = [];
    let after: string | number = 0;
    for (;;) {
      const page: ActivityPage = await this.request(workspaceId, 'GET', `/${encodeURIComponent(sessionId)}/activities`, undefined, { after, limit: ACTIVITY_PAGE_SIZE });
      activities.push(...page.data);
      if (page.next_cursor === null) break;
      after = page.next_cursor;
    }
    const limit = options.limit ?? 50;
    const cursor = options.cursor === undefined ? undefined : Number(options.cursor);
    // Cursors are activity sequence numbers: backward pages end before one, forward pages start after one.
    switch (options.direction ?? 'backward') {
      case 'backward': {
        const before = cursor === undefined ? activities : activities.filter((a) => a.sequence < cursor);
        const page = before.slice(-limit);
        return { messages: page.map((activity) => this.parseMessage({ kind: 'activity', activity })), ...(before.length > page.length && page[0] ? { nextCursor: String(page[0].sequence) } : {}) };
      }
      case 'forward': {
        const later = cursor === undefined ? activities : activities.filter((a) => a.sequence > cursor);
        const page = later.slice(0, limit);
        const last = page.at(-1);
        return { messages: page.map((activity) => this.parseMessage({ kind: 'activity', activity })), ...(later.length > page.length && last ? { nextCursor: String(last.sequence) } : {}) };
      }
    }
  }

  fetchThread(threadId: string): Promise<ThreadInfo> {
    return Promise.resolve({ id: threadId, channelId: this.channelIdFromThreadId(threadId), isDM: false, metadata: {} });
  }

  parseMessage(raw: ShortcutRawMessage): Message<ShortcutRawMessage> {
    switch (raw.kind) {
      case 'event': {
        const { event } = raw;
        const text = eventText(event);
        return new Message({
          id: event.activity?.id ?? event.id,
          threadId: this.encodeThreadId({ workspaceId: event.workspace_id, sessionId: event.session.id }),
          text,
          formatted: this.converter.toAst(text),
          author: this.person(event.activity?.author_id ?? event.session.created_by),
          isMention: true,
          metadata: { dateSent: new Date(event.activity?.created_at ?? Date.now()), edited: false },
          attachments: [],
          raw,
        });
      }
      case 'activity': {
        const { activity } = raw;
        const text = activityText(activity.content);
        const fromAgent = activity.content.type !== 'prompt';
        return new Message({
          id: activity.id,
          threadId: this.encodeThreadId({ workspaceId: activity.workspace_id, sessionId: activity.session_id }),
          text,
          formatted: this.converter.toAst(text),
          author: fromAgent
            ? { userId: activity.author_id, userName: this.userName, fullName: this.userName, isBot: true, isMe: true }
            : this.person(activity.author_id),
          metadata: { dateSent: new Date(activity.created_at), edited: false },
          attachments: [],
          raw,
        });
      }
      case 'reply':
        return new Message({
          id: raw.key,
          threadId: raw.threadId,
          text: raw.text,
          formatted: this.converter.toAst(raw.text),
          author: { userId: this.userName, userName: this.userName, fullName: this.userName, isBot: true, isMe: true },
          metadata: { dateSent: new Date(), edited: false },
          attachments: [],
          raw,
        });
    }
  }

  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  addReaction(): Promise<void> {
    return Promise.reject(new NotImplementedError('Shortcut agent sessions have no reactions', 'addReaction'));
  }

  removeReaction(): Promise<void> {
    return Promise.reject(new NotImplementedError('Shortcut agent sessions have no reactions', 'removeReaction'));
  }

  deleteMessage(): Promise<void> {
    return Promise.reject(new NotImplementedError('Shortcut session activities cannot be deleted', 'deleteMessage'));
  }

  private person(userId: string) {
    return { userId, userName: userId, fullName: userId, isBot: false, isMe: false };
  }

  private requireChat(): ChatInstance {
    if (!this.chat) throw new Error('The Shortcut adapter is not attached to a Chat instance');
    return this.chat;
  }

  private startTurn(event: ShortcutSessionEventPayload, turn: Turn | undefined): Turn {
    const fresh = { number: event.session.turn, keyBase: event.id, seq: 0, ended: false, status: '' };
    if (turn) return Object.assign(turn, fresh);
    const created: Turn = { workspaceId: event.workspace_id, ...fresh, held: null, running: 0, writes: Promise.resolve() };
    this.turns.set(event.session.id, created);
    return created;
  }

  /** The turn a reply belongs to. Sessions only reach the adapter through a webhook, which opens one. */
  private openTurn(sessionId: string): Turn {
    const turn = this.turns.get(sessionId);
    if (!turn) throw new Error('No open turn for this Shortcut session in this process');
    return turn;
  }

  private nextKey(turn: Turn): string {
    return `${turn.keyBase}:${turn.seq++}`;
  }

  private sent(threadId: string, key: string, text: string): RawMessage<ShortcutRawMessage> {
    return { id: key, threadId, raw: { kind: 'reply', threadId, key, text } };
  }

  /** Holds a reply as the turn's candidate response; the reply it replaces is written as a thought. */
  private async hold(threadId: string, sessionId: string, turn: Turn, text: string): Promise<RawMessage<ShortcutRawMessage>> {
    const key = this.nextKey(turn);
    if (text === '') return this.sent(threadId, key, text);
    const previous = turn.held;
    turn.held = turn.ended ? null : { id: key, text };
    if (previous) await this.write(sessionId, turn, previous.id, { type: 'thought', body: previous.text });
    return this.sent(threadId, key, text);
  }

  private async flushHeld(sessionId: string, turn: Turn): Promise<void> {
    const held = turn.held;
    turn.held = null;
    if (held) await this.write(sessionId, turn, held.id, { type: 'thought', body: held.text });
  }

  /** Runs when a handler task settles. The last one to finish answers the turn. */
  private async settle(sessionId: string, turn: Turn, failed: boolean): Promise<void> {
    turn.running--;
    if (turn.running > 0 || turn.ended) return;
    const held = turn.held;
    turn.held = null;
    let write;
    if (held) write = this.write(sessionId, turn, held.id, { type: 'response', body: held.text });
    else if (failed) write = this.write(sessionId, turn, this.nextKey(turn), { type: 'error', body: 'The agent failed before it replied.' });
    else write = this.write(sessionId, turn, this.nextKey(turn), { type: 'response', body: 'Done.' });
    // The failure is already logged, and nothing waits on this write but `waitUntil`.
    await write.catch(() => undefined);
  }

  private async stop(event: ShortcutSessionEventPayload, threadId: string, turn: Turn | undefined): Promise<void> {
    const current = turn ?? this.startTurn(event, undefined);
    current.held = null;
    // The write marks the turn ended before the abort, so nothing the handler posts afterwards is written.
    const written = event.session.turn === current.number ? this.write(event.session.id, current, `${event.id}:stopped`, { type: 'response', body: 'Stopped.' }) : Promise.resolve();
    await this.requireChat().abortTurn(threadId);
    await written.catch(() => undefined);
  }

  /**
   * Queues one activity on the session. The turn number is read now, so a run
   * that absorbed a newer prompt answers the newer turn. A write that ends the
   * turn marks it ended at once, so later replies are dropped without a call.
   */
  private write(sessionId: string, turn: Turn, key: string, content: ActivityContent, ephemeral = false): Promise<void> {
    if (turn.ended) return Promise.resolve();
    const number = turn.number;
    const ends = content.type === 'response' || content.type === 'error';
    if (ends) turn.ended = true;
    const previous = turn.writes;
    const run = (async () => {
      await previous;
      if (turn.number !== number) return;
      try {
        await this.request(turn.workspaceId, 'POST', `/${encodeURIComponent(sessionId)}/activities`, {
          idempotency_key: key,
          turn: number,
          content,
          ...(ephemeral ? { ephemeral } : {}),
        });
      } catch (error) {
        // Shortcut already ended this turn: it went stale, a stop was requested, or delivery failed.
        if (isShortcutV4RequestError(error) && error.status === 409) {
          if (turn.number === number) turn.ended = true;
          return;
        }
        throw error;
      }
    })();
    turn.writes = run.catch(() => undefined);
    return run;
  }

  private async request<T>(workspaceId: string, method: string, path: string, body?: unknown, query?: Record<string, string | number>): Promise<T> {
    const { accessToken, workspaceSlug } = await this.config.credentials(workspaceId);
    const client = new ShortcutV4Client({ token: accessToken, baseUrl: this.config.apiBaseUrl ?? DEFAULT_API_BASE, timeoutMs: REQUEST_TIMEOUT_MS });
    try {
      return await client.request<T>({
        path: `/api/v4/${encodeURIComponent(workspaceSlug)}/agent-sessions${path}`,
        method,
        body,
        query,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unsafe-enum-assignment -- the library takes this string as its ContentType enum and does not export the enum.
        type: 'application/json' as FullRequestParams['type'],
        secure: true,
        format: 'json',
      });
    } catch (error) {
      const summary = summarizeShortcutV4Error(error);
      if (summary?.status === 409) throw error;
      if (summary) this.logger.error('Shortcut request rejected', summary);
      else this.logger.error('Shortcut request failed', { method, error: error instanceof Error ? error.name : typeof error });
      throw error;
    }
  }
}

export function createShortcutAdapter(config: ShortcutAdapterConfig): ShortcutAdapter {
  return new ShortcutAdapter(config);
}
