import { DurableObject } from 'cloudflare:workers';
import { ShortcutApiError, ShortcutClient, type Credentials } from './shortcut';
import { commentText, inProgress, isStale, storyStart } from './stale';

export type Env = {
  SLOWPOKE: DurableObjectNamespace<Slowpoke>;
  CLIENT_ID: string;
  CLIENT_SECRET: string;
  REDIRECT_URI: string;
  STALE_AFTER_DAYS: string;
  SHORTCUT_API_BASE?: string; // for local testing; defaults to production
};

// One initial attempt plus five retries.
const MAX_ATTEMPTS = 6;
// Workers on the free plan allow 50 subrequests per invocation. A Story costs
// up to three (read it, scan its comments, post) plus a possible token
// refresh, so one alarm takes at most ten and leaves the rest for the next.
const STORIES_PER_ALARM = 10;

type Nudge = {
  workspace_id: string;
  story_id: number;
  started_at: string;
  attempts: number;
};

/**
 * One instance for the whole deployment. It owns the credentials, so token
 * refresh and writes stay serialized, and a queue of nudges: one row per
 * Story and start that the daily sweep found stale.
 */
export class Slowpoke extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly client: ShortcutClient;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, credentials TEXT NOT NULL)');
    // status: 'pending' (due at next_attempt_at), 'done' (commented, or already
    // had a comment for this start), 'exhausted' (gave up; kept, never retried).
    this.sql.exec(`CREATE TABLE IF NOT EXISTS nudges (
      workspace_id TEXT NOT NULL, story_id INTEGER NOT NULL, started_at TEXT NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt_at INTEGER,
      PRIMARY KEY (workspace_id, story_id, started_at)
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS nudges_due ON nudges (status, next_attempt_at)');
    this.client = new ShortcutClient({
      apiBase: env.SHORTCUT_API_BASE || 'https://api.app.shortcut.com',
      clientId: env.CLIENT_ID,
      clientSecret: env.CLIENT_SECRET,
      redirectUri: env.REDIRECT_URI,
      store: { setWorkspace: (id, credentials) => this.saveWorkspace(id, credentials) },
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.serial.then(fn);
    this.serial = result.catch(() => {});
    return result;
  }

  private saveWorkspace(id: string, credentials: Credentials) {
    this.sql.exec('INSERT OR REPLACE INTO workspaces VALUES (?, ?)', id, JSON.stringify(credentials));
  }

  private workspaces(): { id: string; credentials: Credentials }[] {
    return this.sql.exec<{ id: string; credentials: string }>('SELECT id, credentials FROM workspaces').toArray()
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only saveWorkspace writes this column.
      .map(({ id, credentials }) => ({ id, credentials: JSON.parse(credentials) as Credentials }));
  }

  /** Completes the OAuth install. Returns false when the exchange failed. */
  async authorize(code: string): Promise<boolean> {
    return this.exclusive(async () => {
      try {
        const { workspaceId, credentials, capabilities } = await this.client.exchangeAuthorizationCode(code);
        console.log('Slowpoke connected', { workspaceId, slug: credentials.slug, scopes: credentials.scopes, capabilities: capabilities ?? 'unknown' });
        return true;
      } catch (error) {
        console.error('Slowpoke OAuth failed', { name: error instanceof Error ? error.name : typeof error,
          status: error instanceof ShortcutApiError ? error.status : undefined });
        return false;
      }
    });
  }

  /**
   * Finds every Story in progress for more than `days` days and queues one
   * nudge per Story and start. The search index can lag, so it only nominates:
   * the alarm re-reads each Story before it posts.
   */
  async sweep(days: number): Promise<void> {
    return this.exclusive(async () => {
      for (const { id, credentials } of this.workspaces()) {
        let stories;
        try {
          stories = await this.client.searchStartedStories(id, credentials);
        } catch (error) {
          // Leave this workspace's queue as it was; the next sweep tries again.
          console.error('Slowpoke search failed', { workspaceId: id, name: error instanceof Error ? error.name : typeof error,
            status: error instanceof ShortcutApiError ? error.status : undefined });
          continue;
        }
        const now = Date.now();
        const stale = new Map<string, [storyId: number, start: string]>();
        for (const story of stories) {
          const start = storyStart(story);
          if (start !== null && isStale(story, now, days)) stale.set(`${story.id}:${start}`, [story.id, start]);
        }
        for (const [storyId, start] of stale.values()) {
          this.sql.exec("INSERT OR IGNORE INTO nudges VALUES (?, ?, ?, 'pending', 0, ?)", id, storyId, start, now);
        }
        // Keep only what is stale today. A done row for a Story that is still
        // stale stays, so that Story is never checked again for this start.
        for (const row of this.sql.exec<{ story_id: number; started_at: string }>(
          'SELECT story_id, started_at FROM nudges WHERE workspace_id = ?', id).toArray()) {
          if (!stale.has(`${row.story_id}:${row.started_at}`)) {
            this.sql.exec('DELETE FROM nudges WHERE workspace_id = ? AND story_id = ? AND started_at = ?', id, row.story_id, row.started_at);
          }
        }
        console.log('Slowpoke sweep', { workspaceId: id, started: stories.length, stale: stale.size });
      }
      await this.schedule();
    });
  }

  async alarm(): Promise<void> {
    return this.exclusive(async () => {
      try {
        const due = this.sql.exec<Nudge>(
          "SELECT workspace_id, story_id, started_at, attempts FROM nudges WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
          Date.now(), STORIES_PER_ALARM).toArray();
        const workspaces = new Map(this.workspaces().map(({ id, credentials }) => [id, credentials]));
        for (const nudge of due) await this.attempt(nudge, workspaces.get(nudge.workspace_id));
      } finally {
        await this.schedule();
      }
    });
  }

  private async attempt(nudge: Nudge, credentials: Credentials | undefined) {
    const key = [nudge.workspace_id, nudge.story_id, nudge.started_at];
    const set = (assignments: string, ...values: (string | number | null)[]) =>
      this.sql.exec(`UPDATE nudges SET ${assignments} WHERE workspace_id = ? AND story_id = ? AND started_at = ?`, ...values, ...key);
    // An attempt interrupted after its reservation still counts.
    if (nudge.attempts >= MAX_ATTEMPTS) {
      set("status = 'exhausted', next_attempt_at = NULL");
      return;
    }
    // Reserve the attempt before any API call, so a crash cannot retry forever.
    const attempts = nudge.attempts + 1;
    set('attempts = ?, next_attempt_at = ?', attempts, Date.now() + 60_000);
    await this.schedule();
    const log = { workspaceId: nudge.workspace_id, storyId: nudge.story_id, startedAt: nudge.started_at, attempts };
    try {
      if (!credentials) throw new Error('No credentials for workspace');
      const story = await this.client.getStory(nudge.workspace_id, credentials, nudge.story_id);
      // Deleted, finished, archived, or restarted since the sweep: this nudge is moot.
      if (!story || !inProgress(story) || storyStart(story) !== nudge.started_at) {
        this.sql.exec('DELETE FROM nudges WHERE workspace_id = ? AND story_id = ? AND started_at = ?', ...key);
        console.log('Slowpoke skipped a Story no longer stale', log);
        return;
      }
      // The comment scan runs right before every post, so a rerun posts nothing twice.
      if (await this.client.hasOwnCommentSince(nudge.workspace_id, credentials, nudge.story_id, nudge.started_at)) {
        console.log('Story already nudged for this start', log);
      } else {
        await this.client.postComment(nudge.workspace_id, credentials, nudge.story_id, commentText(nudge.started_at, Date.now()));
        console.log('Slowpoke nudged a Story', log);
      }
      set("status = 'done', next_attempt_at = NULL");
    } catch (error) {
      const exhausted = attempts >= MAX_ATTEMPTS;
      set('status = ?, next_attempt_at = ?', exhausted ? 'exhausted' : 'pending',
        exhausted ? null : Date.now() + Math.min(60_000, 1_000 * 2 ** attempts));
      console.error(exhausted ? `Slowpoke gave up after ${MAX_ATTEMPTS} attempts` : 'Slowpoke nudge failed; retry scheduled', {
        ...log, name: error instanceof Error ? error.name : typeof error,
        status: error instanceof ShortcutApiError ? error.status : undefined,
      });
    }
  }

  private async schedule() {
    const [{ at }] = this.sql.exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM nudges WHERE status = 'pending'").toArray();
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now() + 100, at));
  }
}
