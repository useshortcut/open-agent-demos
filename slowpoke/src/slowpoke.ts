import { DurableObject } from 'cloudflare:workers';
import { ShortcutApiError, ShortcutClient, type Credentials, type Member } from './shortcut';
import { commentText, followUpAt, inProgress, isStale, mentionPrefix, parseDays, replyText, storyStart } from './stale';

export type Env = {
  SLOWPOKE: DurableObjectNamespace<Slowpoke>;
  CLIENT_ID: string;
  CLIENT_SECRET: string;
  REDIRECT_URI: string;
  STALE_AFTER_DAYS: string;
  FOLLOW_UP_DAYS: string;
  SHORTCUT_API_BASE?: string; // for local testing; defaults to production
};

export type Settings = { staleAfterDays: number; followUpDays: number };

/**
 * The day counts from wrangler.toml `[vars]`, or null after logging each bad
 * one. Every entry point reads them here, the alarm included, because the
 * runtime calls the alarm with no arguments.
 */
export function readSettings(env: Env): Settings | null {
  const staleAfterDays = parseDays(env.STALE_AFTER_DAYS);
  const followUpDays = parseDays(env.FOLLOW_UP_DAYS);
  for (const [name, days] of [['STALE_AFTER_DAYS', staleAfterDays], ['FOLLOW_UP_DAYS', followUpDays]] as const) {
    if (days === null) console.error(`${name} must be a positive whole number of days; skipping this run`, { value: env[name] ?? null });
  }
  return staleAfterDays === null || followUpDays === null ? null : { staleAfterDays, followUpDays };
}

// One initial attempt plus five retries.
const MAX_ATTEMPTS = 6;
// Each post mentions at most this many owners, so it reads at most this many members.
const OWNERS_PER_STORY = 5;
// Workers on the free plan allow 50 subrequests per invocation. A Story costs
// up to four (read it, list its comments, list the thread's replies, post),
// one page each, plus one member read per owner and a possible token refresh:
// 5 × (4 + 5 + 1) = 50 at most. One alarm takes five and leaves the rest for the next.
const STORIES_PER_ALARM = 5;

type Nudge = {
  workspace_id: string;
  story_id: number;
  started_at: string;
  attempts: number;
};

/**
 * One instance for the whole deployment. It owns the credentials, so token
 * refresh and writes stay serialized, and a queue of nudges: one row per
 * Story and start that the daily sweep found stale. A row stays pending,
 * due at its next follow-up, for as long as the Story stays stale.
 */
export class Slowpoke extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly client: ShortcutClient;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, credentials TEXT NOT NULL)');
    // status: 'pending' (due at next_attempt_at), 'exhausted' (retries ran out; the next sweep restarts it if the Story is still stale).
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

  /** Completes the OAuth install. Returns the workspace id, or null when the exchange failed. */
  async authorize(code: string): Promise<string | null> {
    return this.exclusive(async () => {
      try {
        const { workspaceId, credentials, capabilities } = await this.client.exchangeAuthorizationCode(code);
        console.log('Slowpoke connected', { workspaceId, slug: credentials.slug, scopes: credentials.scopes, capabilities: capabilities ?? 'unknown' });
        return workspaceId;
      } catch (error) {
        console.error('Slowpoke OAuth failed', { name: error instanceof Error ? error.name : typeof error,
          status: error instanceof ShortcutApiError ? error.status : undefined });
        return null;
      }
    });
  }

  /**
   * Finds every Story in progress for more than `days` days, in one workspace
   * or in all of them, and queues one row per Story and start. The search
   * index can lag, so it only nominates: the alarm re-reads each Story before
   * it posts.
   */
  async sweep(days: number, workspaceId?: string): Promise<void> {
    return this.exclusive(async () => {
      for (const { id, credentials } of this.workspaces().filter((workspace) => workspaceId === undefined || workspace.id === workspaceId)) {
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
          // A Story still stale after its retries ran out gets a fresh set each
          // day, so an outage costs a day of follow-ups, not all of them.
          this.sql.exec("UPDATE nudges SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE workspace_id = ? AND story_id = ? AND started_at = ? AND status = 'exhausted'",
            now, id, storyId, start);
        }
        // Keep only what is stale today. A row for a Story still stale keeps its
        // next_attempt_at, so a sweep never brings a follow-up forward.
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
      const settings = readSettings(this.env);
      // No new alarm: the next sweep with good settings schedules one.
      if (!settings) return;
      try {
        const due = this.sql.exec<Nudge>(
          "SELECT workspace_id, story_id, started_at, attempts FROM nudges WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?",
          Date.now(), STORIES_PER_ALARM).toArray();
        const workspaces = new Map(this.workspaces().map(({ id, credentials }) => [id, credentials]));
        // Members read in this run, by workspace and id; null when not found. Never stored.
        const members = new Map<string, Member | null>();
        for (const nudge of due) await this.attempt(nudge, workspaces.get(nudge.workspace_id), settings.followUpDays, members);
      } finally {
        await this.schedule();
      }
    });
  }

  private async attempt(nudge: Nudge, credentials: Credentials | undefined, followUpDays: number, members: Map<string, Member | null>) {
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
      // Owners come from this re-read, not the search. Each is a member read:
      // `owners` can't tell an agent from a person, and with no webhook
      // delivery there is no @-handle to take.
      const mentions = async () => {
        const owners: (Member | null)[] = [];
        for (const { id } of story.owners.entities.slice(0, OWNERS_PER_STORY)) {
          const cached = `${nudge.workspace_id}:${id}`;
          if (!members.has(cached)) members.set(cached, await this.client.getMember(nudge.workspace_id, credentials, id));
          owners.push(members.get(cached) ?? null);
        }
        return mentionPrefix(owners);
      };
      // The thread is read right before every post, so a rerun posts nothing twice.
      const thread = await this.client.findThread(nudge.workspace_id, credentials, nudge.story_id, nudge.started_at);
      // Shortcut stamps a comment while handling the post, so the time after
      // the response is never earlier than its created_at: no early wake-up.
      let lastPostedAt: number;
      if (!thread) {
        await this.client.postComment(nudge.workspace_id, credentials, nudge.story_id, await mentions() + commentText(nudge.started_at, Date.now()));
        lastPostedAt = Date.now();
        console.log('Slowpoke nudged a Story', log);
      } else if (Date.now() >= followUpAt(thread.lastPostedAt, followUpDays)) {
        await this.client.postComment(nudge.workspace_id, credentials, nudge.story_id, await mentions() + replyText(nudge.started_at, Date.now()), thread.rootId);
        lastPostedAt = Date.now();
        console.log('Slowpoke followed up on a Story', log);
      } else {
        lastPostedAt = thread.lastPostedAt;
      }
      set("status = 'pending', attempts = 0, next_attempt_at = ?", followUpAt(lastPostedAt, followUpDays));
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
