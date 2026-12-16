import {
  ShortcutOAuth,
  ShortcutOAuthError,
  ShortcutV4Client,
  grantedScopes,
  summarizeShortcutV4Error,
  type ShortcutAgentCapabilities,
  type ShortcutOAuthTokens,
  type ShortcutWorkspaceApi,
} from '@shortcut/client/v4';
import { marker } from './stale';

export type Credentials = {
  accessToken: string;
  expiresAt: string;
  memberId: string; // the agent's own permission_id: comments it authored carry it
  refreshToken: string;
  scopes?: string[]; // absent when the grant did not report scopes
  slug: string;
};

/** Where refreshed tokens go. The Durable Object owns the table. */
export type CredentialStore = {
  setWorkspace(workspaceId: string, credentials: Credentials): void;
};

/** A rejected Shortcut request, reduced to its status. The body is never kept. */
export class ShortcutApiError extends Error {
  constructor(readonly status: number) {
    super(`Shortcut request failed with HTTP ${status}`);
    this.name = 'ShortcutApiError';
  }
}

// Every v4 endpoint takes `fields`; unknown names are a 400, so each constant
// is the exact list for the type under it. Change one, change the other.

const STORY_FIELDS = 'id,started,completed,archived,started_at,started_at_override';
export type Story = {
  id: number;
  started: boolean;
  completed: boolean;
  archived: boolean;
  started_at: string | null;
  started_at_override: string | null;
};

// The search leaves the rest out: the alarm takes it from its own re-read.
// `workflow` is the Story's own workflow, where its cancel state must be.
// `moved_at` is when the Story last changed workflow state.
const STORY_DETAIL_FIELDS = `${STORY_FIELDS},owners,workflow,moved_at`;
// `owners` is a nested list whose inline page may not hold every owner; Slowpoke mentions only the first few anyway.
export type StoryDetail = Story & {
  owners: { entities: { id: string }[] };
  workflow: { id: number };
  moved_at: string | null;
};

// `owners` can't tell a person from an agent; the member record can. `agent` is null for a person.
const MEMBER_FIELDS = 'id,agent,mention_name,disabled';
export type Member = {
  id: string;
  agent: object | null;
  mention_name: string | null;
  disabled: boolean;
};

const WORKFLOW_STATE_FIELDS = 'id,name,type,position';
export type WorkflowState = { id: number; name: string; type: string; position: number };

// v4 lists deleted comments "with minimal information": `deleted` is true and the id may be null.
const COMMENT_FIELDS = 'id,author,deleted,created_at,parent_comment,external_id';
type StoryComment = {
  id: number | null;
  author: { id: string } | null;
  deleted: boolean;
  created_at: string;
  parent_comment: { id: number | null } | null; // null on a top-level comment
  external_id: string | null;
};

const live = (comment: StoryComment) => comment.id != null && !comment.deleted;

/** Slowpoke's thread for one start: its warning, a top-level comment, and what is in the replies under it. */
/**
 * Whether the grant lets Slowpoke change a Story's workflow state. A grant
 * that did not report its scopes is unknown, never missing: try the move.
 */
export function canMoveStories(credentials: Credentials): boolean {
  return credentials.scopes === undefined || credentials.scopes.some((scope) => scope === 'story-write' || scope === 'write');
}

export type Thread = {
  warningId: number;
  warnedAt: number;
  cancelNoticeAt: number | null;
  noCancelStateNotice: boolean;
  // Live replies by anyone but Slowpoke, newest first.
  replies: { authorId: string; at: number }[];
};

const ID_ONLY_FIELDS = 'id';

// The library aborts each request, including reading its body, after this long.
const REQUEST_TIMEOUT_MS = 15_000;

const OAUTH_HINTS: Record<string, string> = {
  invalid_client: 'Verify the credentials match this agent app and the API environment.',
  invalid_grant: 'The code may be expired or already used, or REDIRECT_URI may not exactly match the saved URI.',
};

type ClientOptions = {
  apiBase: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  store: CredentialStore;
};

export class ShortcutClient {
  constructor(private readonly options: ClientOptions) {}

  #oauth() {
    const { apiBase, clientId, clientSecret, redirectUri } = this.options;
    return new ShortcutOAuth({ baseUrl: apiBase, clientId, clientSecret, redirectUri, timeoutMs: REQUEST_TIMEOUT_MS });
  }

  async #tokenRequest<T>(grantType: 'authorization_code' | 'refresh_token', request: (oauth: ShortcutOAuth) => Promise<T>): Promise<T> {
    try {
      return await request(this.#oauth());
    } catch (error) {
      if (!(error instanceof ShortcutOAuthError)) throw error;
      // The status and the identifier-shaped code only: never the description.
      const code = /^[a-z_]+$/.test(error.error) ? error.error : undefined;
      console.error('Shortcut OAuth token request rejected', {
        grantType, status: error.status, code, hint: code ? OAUTH_HINTS[code] : undefined,
      });
      throw new ShortcutApiError(error.status);
    }
  }

  async exchangeAuthorizationCode(code: string): Promise<{ workspaceId: string; credentials: Credentials; capabilities: ShortcutAgentCapabilities | null }> {
    const token: ShortcutOAuthTokens = await this.#tokenRequest('authorization_code', (oauth) => oauth.exchangeAuthorizationCode(code));
    const credentials: Credentials = {
      accessToken: token.access_token,
      expiresAt: token.access_token_expires_at,
      memberId: token.permission_id,
      refreshToken: token.refresh_token,
      scopes: grantedScopes(token),
      slug: token.workspace2_slug,
    };
    this.options.store.setWorkspace(token.workspace2_id, credentials);
    return { workspaceId: token.workspace2_id, credentials, capabilities: token.capabilities ?? null };
  }

  // Runs `operation` with a client that rotates the token itself: before a
  // request within five minutes of expiry, and once more after a 401. Each
  // rotation is persisted before the retried request goes out.
  async #authorized<T>(workspaceId: string, credentials: Credentials,
    operation: (ws: ShortcutWorkspaceApi, client: ShortcutV4Client) => Promise<T>): Promise<T> {
    const client = new ShortcutV4Client({
      baseUrl: this.options.apiBase,
      timeoutMs: REQUEST_TIMEOUT_MS,
      token: credentials.accessToken,
      refresh: {
        expiresAt: credentials.expiresAt,
        run: async () => {
          const token = await this.#tokenRequest('refresh_token', (oauth) => oauth.refreshAccessToken(credentials.refreshToken));
          Object.assign(credentials, {
            accessToken: token.access_token,
            expiresAt: token.access_token_expires_at,
            refreshToken: token.refresh_token,
            // An older grant may not report its scopes; never forget the known ones.
            scopes: typeof token.scope === 'string' ? grantedScopes(token) : credentials.scopes,
          });
          this.options.store.setWorkspace(workspaceId, credentials);
          return { token: credentials.accessToken, expiresAt: credentials.expiresAt };
        },
      },
    });
    try {
      return await operation(client.workspace(credentials.slug), client);
    } catch (error) {
      // Method, pathname, status, and identifier-shaped codes only: never the
      // body, the query (search text, cursors), or headers.
      const summary = summarizeShortcutV4Error(error);
      if (!summary) throw error;
      console.error('Shortcut API request rejected', summary);
      throw new ShortcutApiError(summary.status);
    }
  }

  /** Every started, unfinished Story the search index knows of. A failed page rejects; never a partial list. */
  async searchStartedStories(workspaceId: string, credentials: Credentials): Promise<Story[]> {
    return this.#authorized(workspaceId, credentials, async (ws, client) => {
      const stories: Story[] = [];
      const pages = client.paginate(ws.searchStories({ query: 'is:started', fields: STORY_FIELDS, limit: 100 }));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the type names the fields the call requested, which the library types as optional.
      for await (const story of pages) stories.push(story as Story);
      return stories;
    });
  }

  /** The Story as it is now, or null when it was deleted or this agent cannot see it. */
  async getStory(workspaceId: string, credentials: Credentials, storyId: number): Promise<StoryDetail | null> {
    try {
      const { entity } = await this.#authorized(workspaceId, credentials, (ws) => ws.getStory(storyId, { fields: STORY_DETAIL_FIELDS }));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the type names the fields the call requested, which the library types as optional.
      return entity as StoryDetail;
    } catch (error) {
      if (error instanceof ShortcutApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** The member, or null when it was deleted or this agent cannot see it. */
  async getMember(workspaceId: string, credentials: Credentials, memberId: string): Promise<Member | null> {
    try {
      const { entity } = await this.#authorized(workspaceId, credentials, (ws) => ws.getMember(memberId, { fields: MEMBER_FIELDS }));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the type names the fields the call requested, which the library types as optional.
      return entity as Member;
    } catch (error) {
      if (error instanceof ShortcutApiError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * This agent's thread on the Story for one start, or null when it has not
   * warned. Its comments are found by the markers it wrote and its own
   * author id. The comments are the durable record: every page of both lists
   * is read, and a failed page rejects rather than answer from part.
   */
  // 'left-alone': no warning, but a top-level note that the workflow has no cancel state.
  async readThread(workspaceId: string, credentials: Credentials, storyId: number, start: string): Promise<Thread | 'left-alone' | null> {
    if (!credentials.memberId) throw new Error('Missing Slowpoke member ID; cannot check prior comments');
    const own = (comment: StoryComment, kind: Parameters<typeof marker>[0]) =>
      live(comment) && comment.author?.id === credentials.memberId && comment.external_id === marker(kind, start);
    return this.#authorized(workspaceId, credentials, async (ws, client) => {
      let warning: { id: number; at: number } | null = null;
      let leftAlone = false;
      // The docs don't say whether this list includes replies, so skip any that it does.
      for await (const item of client.paginate(ws.listStoryComments(storyId, { fields: COMMENT_FIELDS, limit: 100 }))) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the type names the fields the call requested, which the library types as optional.
        const comment = item as StoryComment;
        const at = Date.parse(comment.created_at);
        // If there are several, the earliest is the thread.
        if (comment.id != null && comment.parent_comment == null && own(comment, 'warn') && !(warning && warning.at <= at)) {
          warning = { id: comment.id, at };
        }
        if (comment.parent_comment == null && own(comment, 'no-cancel-state')) leftAlone = true;
      }
      if (!warning) return leftAlone ? 'left-alone' : null;
      const thread: Thread = { warningId: warning.id, warnedAt: warning.at, cancelNoticeAt: null, noCancelStateNotice: false, replies: [] };
      for await (const item of client.paginate(ws.listStoryCommentComments(storyId, warning.id, { fields: COMMENT_FIELDS, limit: 100 }))) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the type names the fields the call requested, which the library types as optional.
        const reply = item as StoryComment;
        const at = Date.parse(reply.created_at);
        if (own(reply, 'cancel')) thread.cancelNoticeAt = Math.min(thread.cancelNoticeAt ?? at, at);
        else if (own(reply, 'no-cancel-state')) thread.noCancelStateNotice = true;
        else if (live(reply) && reply.author && reply.author.id !== credentials.memberId) thread.replies.push({ authorId: reply.author.id, at });
      }
      thread.replies.sort((a, b) => b.at - a.at);
      return thread;
    });
  }

  /** Every state in one workflow. */
  async listWorkflowStates(workspaceId: string, credentials: Credentials, workflowId: number): Promise<WorkflowState[]> {
    return this.#authorized(workspaceId, credentials, async (ws, client) => {
      const states: WorkflowState[] = [];
      for await (const state of client.paginate(ws.listWorkflowStatesWithinAWorkflow(workflowId, { fields: WORKFLOW_STATE_FIELDS, limit: 100 }))) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the type names the fields the call requested, which the library types as optional.
        states.push(state as WorkflowState);
      }
      return states;
    });
  }

  /** Posts a top-level comment, or a reply in the thread under `parentCommentId`, marked with `externalId`. */
  async postComment(workspaceId: string, credentials: Credentials, storyId: number, text: string, externalId: string, parentCommentId?: number): Promise<void> {
    const body = { text, external_id: externalId, ...(parentCommentId === undefined ? {} : { parent_comment_id: parentCommentId }) };
    await this.#authorized(workspaceId, credentials, (ws) => ws.createStoryComment(storyId, body, { fields: ID_ONLY_FIELDS }));
  }

  async moveStory(workspaceId: string, credentials: Credentials, storyId: number, workflowStateId: number): Promise<void> {
    await this.#authorized(workspaceId, credentials, (ws) => ws.updateStory(storyId, { workflow_state_id: workflowStateId }, { fields: ID_ONLY_FIELDS }));
  }
}
